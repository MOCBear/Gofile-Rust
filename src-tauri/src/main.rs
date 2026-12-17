// GoFile 桌面客户端：Rust + Tauri 外壳，内嵌并管理 Go 核心子进程。
//
// 启动流程：
//   - 创建窗口并显示本地启动页；
//   - 在后台线程中分配回环端口、启动随包分发的 gofile-server 子进程；
//   - 轮询 /api/health，就绪后把窗口导航到 GoFile 页面；
//   - 出错时在启动页展示原因和日志路径；
//   - 退出时先让 Go 后端优雅关闭，再结束进程。
//
// 窗口导航到 GoFile 页面后不开放任何 Tauri IPC 权限；下载沿用 WebView 的
// 默认行为保存到系统“下载”目录，外部链接交给系统浏览器打开。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    env,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::json;
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

const WINDOW_LABEL: &str = "main";
const APP_TITLE: &str = "GoFile";
/// 默认固定端口：让页面 origin 在多次启动间保持一致，浏览器 localStorage 中的
/// 主题、视图、引导状态等本地偏好才能跨启动保留。被占用时回退到随机端口。
const DEFAULT_PORT: u16 = 17808;
/// 启动 Go 后端时轮询健康检查的最长时间。
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// 错误页最多展示的日志尾部字符数。
const ERROR_LOG_CHARS: usize = 1500;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct BackendState {
    child: Mutex<Option<Child>>,
    exiting: AtomicBool,
}

impl BackendState {
    fn new() -> Self {
        Self {
            child: Mutex::new(None),
            exiting: AtomicBool::new(false),
        }
    }

    fn store(&self, child: Child) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut previous) = guard.replace(child) {
                let _ = previous.kill();
                let _ = previous.wait();
            }
        }
    }

    fn take(&self) -> Option<Child> {
        self.child.lock().ok().and_then(|mut guard| guard.take())
    }

    /// 停止子进程：Unix 先发送 SIGTERM 让 Go 服务优雅关闭，超时或 Windows
    /// 直接终止进程。重复调用安全。
    fn stop(&self) {
        let Some(mut child) = self.take() else {
            return;
        };
        #[cfg(unix)]
        {
            // 子进程由本进程创建，pid 有效；SIGTERM 触发 Go 侧的优雅关闭流程。
            unsafe {
                libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) if Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(50))
                    }
                    _ => break,
                }
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for BackendState {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 轻量日志写入器：桌面外壳与 Go 后端共享同一个日志文件。
#[derive(Clone)]
struct Logger {
    path: PathBuf,
}

impl Logger {
    fn new(app: &AppHandle) -> Self {
        let dir = app
            .path()
            .app_log_dir()
            .unwrap_or_else(|_| env::temp_dir().join("GoFile-Desktop"));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("gofile-desktop.log");
        // 每次启动重新开始日志，避免无限增长；子进程之后以追加方式写入。
        let _ = File::create(&path);
        Self { path }
    }

    fn log(&self, message: &str) {
        let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        else {
            return;
        };
        let unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{unix}] {message}");
    }
}

fn main() {
    let builder = tauri::Builder::default()
        // 单实例插件应按官方建议第一个注册；第二次启动时聚焦已有窗口。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let logger = Logger::new(&handle);

            app.manage(BackendState::new());

            let nav_handle = handle.clone();
            let new_window_handle = handle.clone();
            let download_logger = logger.clone();

            let builder =
                WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("index.html".into()))
                    .title(APP_TITLE)
                    .inner_size(1280.0, 860.0)
                    .min_inner_size(760.0, 520.0)
                    .center()
                    .disable_drag_drop_handler()
                    .on_navigation(move |url| {
                        if is_local_url(url) {
                            return true;
                        }
                        open_external(&nav_handle, url);
                        false
                    })
                    .on_new_window(move |url, _features| {
                        open_external(&new_window_handle, &url);
                        NewWindowResponse::Deny
                    })
                    .on_download(move |_webview, event| {
                        match event {
                            DownloadEvent::Requested { url, destination } => {
                                download_logger.log(&format!(
                                    "download requested: {url} -> {}",
                                    destination.display()
                                ));
                            }
                            DownloadEvent::Finished { url, path, success } => {
                                download_logger.log(&format!(
                                    "download finished: {url} success={success} path={}",
                                    path.map(|p| p.display().to_string())
                                        .unwrap_or_else(|| "unknown".to_string())
                                ));
                            }
                            _ => {}
                        }
                        true
                    })
                    .on_document_title_changed(|window, title| {
                        if !title.trim().is_empty() {
                            let _ = window.set_title(&title);
                        }
                    });
            let _window = builder.build()?;

            let start_handle = handle.clone();
            let start_logger = logger.clone();
            thread::spawn(move || match launch_backend(&start_handle, &start_logger) {
                Ok(url) => {
                    start_logger.log(&format!("GoFile backend ready at {url}"));
                    match Url::parse(&url) {
                        Ok(parsed) => {
                            if let Some(window) = start_handle.get_webview_window(WINDOW_LABEL) {
                                if let Err(error) = window.navigate(parsed) {
                                    report_start_failure(
                                        &start_handle,
                                        &start_logger,
                                        &format!("无法打开 GoFile 页面：{error}"),
                                    );
                                }
                            }
                        }
                        Err(error) => report_start_failure(
                            &start_handle,
                            &start_logger,
                            &format!("GoFile 页面地址无效：{error}"),
                        ),
                    }
                }
                Err(message) => report_start_failure(&start_handle, &start_logger, &message),
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // 桌面客户端只有一个主窗口，关闭它就结束整个应用（包括 macOS）。
            if window.label() == WINDOW_LABEL {
                if let WindowEvent::Destroyed = event {
                    if let Some(state) = window.app_handle().try_state::<BackendState>() {
                        if !state.exiting.swap(true, Ordering::SeqCst) {
                            window.app_handle().exit(0);
                        }
                    }
                }
            }
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("failed to build GoFile desktop application");
    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                state.stop();
            }
        }
    });
}

/// 启动 Go 后端并等待其就绪，返回前端可访问的地址。
fn launch_backend(app: &AppHandle, logger: &Logger) -> Result<String, String> {
    let exe_dir = env::current_exe()
        .map_err(|error| format!("无法定位应用可执行文件：{error}"))?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法定位应用可执行文件所在目录".to_string())?;

    let backend = env::var_os("GOFILE_DESKTOP_BACKEND")
        .map(PathBuf::from)
        .unwrap_or_else(|| executable_path(&exe_dir, "gofile-server"));
    if !backend.is_file() {
        return Err(format!(
            "找不到随包分发的 Go 后端 {}。请重新安装 GoFile Desktop。",
            backend.display()
        ));
    }

    let sevenzip = match env::var_os("GOFILE_DESKTOP_SEVENZIP") {
        Some(path) => PathBuf::from(path),
        None => bundled_sevenzip(app, &exe_dir)?,
    };
    if !sevenzip.is_file() {
        return Err(format!(
            "找不到随包分发的 7-Zip 程序 {}。请重新安装 GoFile Desktop。",
            sevenzip.display()
        ));
    }

    let preferred_port = env::var("GOFILE_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .unwrap_or(DEFAULT_PORT);
    let port =
        free_loopback_port(preferred_port).map_err(|error| format!("无法分配本地端口：{error}"))?;
    let address = format!("127.0.0.1:{port}");

    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&logger.path)
        .map_err(|error| format!("无法打开日志文件 {}：{error}", logger.path.display()))?;
    let log_file_err = log_file
        .try_clone()
        .map_err(|error| format!("无法打开日志文件句柄：{error}"))?;

    let mut command = Command::new(&backend);
    // 附加参数放在应用控制的参数之前，保证 -addr 与 -sevenzip 不被覆盖。
    for argument in forwarded_backend_args() {
        command.arg(argument);
    }
    command
        .arg("-addr")
        .arg(&address)
        .arg("-sevenzip")
        .arg(&sevenzip)
        // 桌面外壳自行嵌入页面并轮询上面的固定端口：关闭浏览器自动打开和
        // 端口回退，避免后端静默换端口或弹出系统浏览器。
        .arg("-open=false")
        .arg("-auto-port=false")
        // 让 Go 后端在桌面外壳异常退出后自行发现并优雅关闭，避免留下孤儿进程。
        .env("GOFILE_DESKTOP_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_file_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    logger.log(&format!(
        "starting backend {} on {address}",
        backend.display()
    ));
    let child = command
        .spawn()
        .map_err(|error| format!("无法启动 Go 后端 {}：{error}", backend.display()))?;
    app.state::<BackendState>().store(child);

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if health_check(port) {
            return Ok(format!("http://{address}/"));
        }

        enum Exit {
            Running,
            Gone,
            Exited(std::process::ExitStatus),
            Error(std::io::Error),
        }
        let exit = {
            let state = app.state::<BackendState>();
            let mut guard = state
                .child
                .lock()
                .map_err(|_| "后端进程状态锁已损坏".to_string())?;
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => Exit::Exited(status),
                    Ok(None) => Exit::Running,
                    Err(error) => Exit::Error(error),
                },
                None => Exit::Gone,
            }
        };
        match exit {
            Exit::Running => {}
            Exit::Exited(status) => {
                app.state::<BackendState>().stop();
                return Err(format!(
                    "GoFile 后端已退出（{status}）。\n\n{}",
                    read_log_tail(&logger.path)
                ));
            }
            Exit::Gone => {
                app.state::<BackendState>().stop();
                return Err(format!(
                    "GoFile 后端进程已不存在。\n\n{}",
                    read_log_tail(&logger.path)
                ));
            }
            Exit::Error(error) => {
                app.state::<BackendState>().stop();
                return Err(format!("检查 GoFile 后端状态失败：{error}"));
            }
        }

        if Instant::now() >= deadline {
            app.state::<BackendState>().stop();
            return Err(format!(
                "等待 GoFile 后端启动超时。\n\n{}",
                read_log_tail(&logger.path)
            ));
        }
        thread::sleep(Duration::from_millis(150));
    }
}

/// 按平台返回随包的 7-Zip 可执行文件路径：
/// Windows 使用资源目录中的 7z.exe（同目录有 7z.dll），
/// Linux/macOS 使用与主程序同目录、经 externalBin 分发的 gofile-7zz。
fn bundled_sevenzip(app: &AppHandle, exe_dir: &Path) -> Result<PathBuf, String> {
    if cfg!(windows) {
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| format!("无法定位应用资源目录：{error}"))?;
        Ok(resource_dir.join("7zip").join("7z.exe"))
    } else {
        Ok(exe_dir.join("gofile-7zz"))
    }
}

/// 应用可执行文件名（Windows 追加 .exe）。
fn executable_path(dir: &Path, name: &str) -> PathBuf {
    if cfg!(windows) {
        dir.join(format!("{name}.exe"))
    } else {
        dir.join(name)
    }
}

/// 读取 `--` 之后的参数并原样转发给 Go 后端，便于从终端定制根目录等选项。
fn forwarded_backend_args() -> Vec<OsString> {
    let mut seen_separator = false;
    let mut args = Vec::new();
    for argument in env::args_os().skip(1) {
        if seen_separator {
            args.push(argument);
            continue;
        }
        if argument == "--" {
            seen_separator = true;
        }
    }
    args
}

fn free_loopback_port(preferred: u16) -> std::io::Result<u16> {
    if preferred != 0 {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", preferred)) {
            let port = listener.local_addr()?.port();
            return Ok(port);
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// 以最少的 HTTP 交互检查 Go 后端的 /api/health 是否返回 200 且 ok=true。
fn health_check(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    if stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    // 响应头和 JSON 正文可能分多次到达；连接带 Connection: close，持续读到
    // 正文标记出现或对端关闭为止，避免把“仅收到响应头”误判为未就绪。
    let mut response = Vec::with_capacity(768);
    let mut buffer = [0u8; 512];
    for _ in 0..4 {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                response.extend_from_slice(&buffer[..read]);
                if String::from_utf8_lossy(&response).contains("\"ok\":true") {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let response = String::from_utf8_lossy(&response);
    response.starts_with("HTTP/1.1 200") && response.contains("\"ok\":true")
}

fn read_log_tail(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else {
        return "（无法读取日志文件）".to_string();
    };
    let text = String::from_utf8_lossy(&bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "（日志为空）".to_string();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= ERROR_LOG_CHARS {
        trimmed.to_string()
    } else {
        format!(
            "…{}",
            chars[chars.len() - ERROR_LOG_CHARS..]
                .iter()
                .collect::<String>()
        )
    }
}

fn report_start_failure(app: &AppHandle, logger: &Logger, message: &str) {
    logger.log(&format!("startup failed: {message}"));
    let payload = json!({
        "message": message,
        "log": logger.path.display().to_string(),
    });
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let script = format!(
            "window.__gofileDesktopError = {payload}; \
             if (window.gofileDesktop) window.gofileDesktop.fail(window.__gofileDesktopError);"
        );
        let _ = window.eval(&script);
    }
}

/// 本地启动页与 GoFile 页面允许在窗口内导航，其余地址交给系统浏览器。
/// Tauri 的本地资源在 Linux/macOS 使用 `tauri://localhost`，在 Windows 使用
/// `http://tauri.localhost`；资源与 IPC 还使用 `asset.localhost`、`ipc.localhost`。
fn is_local_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some("127.0.0.1")
                | Some("localhost")
                | Some("::1")
                | Some("[::1]")
                | Some("tauri.localhost")
                | Some("asset.localhost")
                | Some("ipc.localhost")
        ),
        _ => false,
    }
}

fn open_external(app: &AppHandle, url: &Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    if let Err(error) = app.opener().open_url(url.as_str(), None::<&str>) {
        eprintln!("GoFile desktop: failed to open {url}: {error}");
    }
}
