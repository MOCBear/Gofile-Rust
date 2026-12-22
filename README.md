# Gofile-Rust

Gofile-Rust 是 GoFile 的桌面客户端项目：使用 Rust + [Tauri 2](https://tauri.app) 作为外壳，窗口内嵌并自动启动随包分发的 [Gofile-Core](https://github.com/MOCBear/Gofile-Core) 核心与 7-Zip。用户不需要安装 Go、7-Zip，也不需要先打开浏览器；界面、API 与功能沿用浏览器版 GoFile。

GoFile 的共享核心位于 [MOCBear/Gofile-Core](https://github.com/MOCBear/Gofile-Core)，浏览器版启动器、容器与浏览器版发布位于 [MOCBear/Gofile-Web](https://github.com/MOCBear/Gofile-Web)。本仓库只包含桌面外壳、平台配置、资源准备脚本、构建工作流和文档。

```text
Gofile-Web  ─┐  浏览器启动器、容器镜像、浏览器版发布
             ├── Gofile-Core（后端 + 内嵌界面 + 核心 CLI）
Gofile-Rust ─┘  Rust + Tauri 桌面外壳
```

## 与 Gofile-Core 仓库的关系

- 本地开发时，本仓库默认从并列目录 `../Gofile-Core` 读取共享核心源码，因此建议把三个仓库放在同一级目录：

  ```text
  code/
    Gofile-Core/   共享核心：Go 后端、内嵌界面与核心 CLI
    Gofile-Web/    浏览器版启动器、容器与发布
    Gofile-Rust/   本仓库：Rust/Tauri 桌面客户端
  ```

- 准备脚本 `scripts/prepare.mjs` 会在核心源码中执行 `go build ./cmd/gofile`，并从该目录读取 `THIRD_PARTY_NOTICES.md` 和 `licenses/`，因此 `GOFILE_CORE_SOURCE` 指向的目录必须是一份完整的 Gofile-Core 仓库。
- 核心 CLI 是无浏览器行为的命令行，不会自动打开浏览器或切换端口。桌面外壳自行选择回环端口，在 WebView 中承载核心内嵌的页面，并通过 `GOFILE_DESKTOP_PARENT_PID` 让核心在外壳异常退出时优雅关闭。
- 如果 `GOFILE_CORE_SOURCE` 指向缺少 `app` 包或桌面父进程看护的旧核心版本，`prepare` 脚本会提前报错。

## 支持平台与产物

| 平台 | 架构（Rust 目标） | 产物 |
| --- | --- | --- |
| Windows | x86_64 (`x86_64-pc-windows-msvc`)、arm64 (`aarch64-pc-windows-msvc`) | NSIS 安装程序 `.exe` |
| macOS | Apple Silicon (`aarch64-apple-darwin`)、Intel (`x86_64-apple-darwin`) | `.dmg`（内含 `GoFile.app`） |
| Linux | x86_64 (`x86_64-unknown-linux-gnu`)、arm64 (`aarch64-unknown-linux-gnu`) | `.deb`、`.rpm`、`.AppImage` |

已构建的程序发布在本仓库的 [Releases](https://github.com/MOCBear/Gofile-Rust/releases) 页面。安装包未配置代码签名和公证。macOS 首次打开可能被 Gatekeeper 阻止（可右键“打开”，或执行 `xattr -dr com.apple.quarantine /Applications/GoFile.app`）；Windows 可能显示 SmartScreen 提示。

Linux 运行时还需要系统提供 GTK 3 和 WebKitGTK 4.1（例如 Ubuntu 22.04+ / Debian 12+ 的 `libwebkit2gtk-4.1-0`、`libgtk-3-0`）。`.deb` 与 `.rpm` 已声明对应的运行时依赖；AppImage 不内置系统 WebView，仍需要系统安装 WebKitGTK 4.1。

## 运行时结构

```text
src/                     本地启动页（启动中 / 启动失败）
src-tauri/               Rust 外壳与 Tauri 配置
  src/main.rs            后端进程管理、窗口与导航、下载与退出处理
  binaries/              prepare 脚本生成：核心 CLI 与 Unix 的 gofile-7zz
  resources/             prepare 脚本生成：许可证、Windows 的 7z.exe/7z.dll
scripts/prepare.mjs      从 Gofile-Core 源码构建核心 CLI、下载 7-Zip、准备许可证
.github/workflows/desktop.yml  GitHub Actions 构建与发布工作流
THIRD_PARTY_NOTICES.md   桌面外壳的第三方声明
LICENSE                  Business Source License 1.1
```

启动流程：

1. Tauri 创建本地启动页（`src/index.html`），并加载主窗口。
2. 后台线程分配回环端口（优先 `127.0.0.1:17808`，被占用时回退到随机端口），启动与主程序同目录的 `gofile-server`（由 Gofile-Core 构建的核心 CLI），传入 `-addr 127.0.0.1:<端口>` 与 `-sevenzip <随包 7-Zip 路径>`，并设置 `GOFILE_DESKTOP_PARENT_PID`，由外壳独占端口选择与页面承载。
3. 轮询 `GET /api/health`，成功后把窗口导航到 `http://127.0.0.1:<端口>/`，之后显示原生 GoFile 界面。
4. 启动失败时启动页显示错误原因与日志路径。
5. 关闭主窗口会结束整个应用：Unix 先向核心发送 `SIGTERM`，让服务优雅关闭；超时或 Windows 则直接终止子进程。
6. 核心通过 `GOFILE_DESKTOP_PARENT_PID` 监视桌面外壳：外壳崩溃或被强制结束时，Unix 检测父进程变化、Windows 等待父进程句柄，约 1 秒内触发同样的优雅关闭，避免留下占用端口的后台进程。该环境变量仅由桌面外壳设置，普通命令行或浏览器版运行不受影响。

运行时行为：

- **下载**：GoFile 前端使用 Blob 下载，WebView 默认把文件保存到系统“下载”目录，文件名沿用页面提供的名称，重名时由 WebView 自动编号。
- **上传与拖拽**：上传使用标准文件选择框和页面内 HTML5 拖拽；Tauri 的原生拖拽处理已禁用，避免抢占页面的 `drop` 事件。
- **外部链接**：设置页中的官网和许可证链接会在系统默认浏览器打开，不会在应用内打开新窗口。
- **单实例**：重复启动会聚焦已有窗口。
- **网络与本地偏好**：GoFile 只监听 `127.0.0.1`，默认端口 `17808`，未设置访问令牌；窗口离开本地启动页后不开放任何 Tauri IPC 权限。使用固定端口是为了让页面 origin 在多次启动间保持一致，从而保留 WebView `localStorage` 中的主题、视图、引导状态等本地偏好；端口被占用回退到随机端口时，这些本地偏好不会沿用。可用 `GOFILE_DESKTOP_PORT` 指定稳定的回环端口。
- **页面标题**：窗口标题会跟随 GoFile 页面标题变化。

## 数据与日志

核心沿用浏览器版的默认目录，与直接运行 Gofile-Web 或 Gofile-Core 时共享数据和设置：

| 内容 | 位置 |
| --- | --- |
| 设置、外观与远程配置 | 系统用户配置目录下的 `GoFile/`（macOS 为 `~/Library/Application Support/GoFile`，Windows 为 `%APPDATA%\GoFile`，Linux 为 `~/.config/GoFile`） |
| 断点续传缓存 | 系统用户缓存目录下的 `GoFile/downloads` |
| 桌面外壳日志 | macOS：`~/Library/Logs/com.mocbear.gofile/gofile-desktop.log`；Linux：`~/.local/share/com.mocbear.gofile/logs/gofile-desktop.log`；Windows：`%LOCALAPPDATA%\com.mocbear.gofile\logs\gofile-desktop.log` |

桌面外壳日志同时收集核心的 stdout/stderr，每次启动会重置。

## 本地开发

依赖：

- 一份完整的 [Gofile-Core](https://github.com/MOCBear/Gofile-Core) 源码（默认放在并列目录 `../Gofile-Core`，Go 版本见其 `go.mod`）
- Rust stable，以及当前目标对应的 target（`rustup target add <target>`）
- Node.js 20 或更新版本
- 各平台的 Tauri 构建依赖。Linux 上需要：

```bash
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libxdo-dev libssl-dev patchelf pkg-config xz-utils rpm libfuse2
```

安装依赖并启动开发模式（会先从 Gofile-Core 源码准备当前宿主目标的核心 CLI，再准备 7-Zip 和许可证）：

```bash
cd Gofile-Rust
npm ci
npm run dev
```

如果 Gofile-Core 不在并列目录，用 `GOFILE_CORE_SOURCE` 或 `--core-source` 指定：

```bash
GOFILE_CORE_SOURCE="$HOME/code/Gofile-Core" npm run dev
```

也可以分步执行：

```bash
npm run prepare:sidecar
npm run tauri -- dev
```

准备脚本会：

1. 在 Gofile-Core 源码目录以 `CGO_ENABLED=0` 交叉编译 `./cmd/gofile`，输出到本仓库的 `src-tauri/binaries/gofile-server-<target>[.exe]`；
2. 从官方 7-Zip 26.06 发布下载并校验 SHA-256：
   - Linux/macOS 解压出 `7zz`，改名为 `gofile-7zz` 后放到 `src-tauri/binaries/gofile-7zz-<target>`，作为 Tauri `externalBin` 与主程序放在一起（不占用 `/usr/bin/7zz`，避免与系统 7-Zip 软件包的文件冲突）；
   - Windows 把安装包解压为 `7z.exe` 和 `7z.dll`，放到 `src-tauri/resources/7zip/`，运行时通过资源目录定位；
3. 把本仓库的 `LICENSE`、`THIRD_PARTY_NOTICES.md` 和 Gofile-Core 的 `THIRD_PARTY_NOTICES.md`、`licenses/` 复制到 `src-tauri/resources/licenses/`。

在非 Windows 主机上准备 Windows 目标时，需要本机有可用的 `7z`/`7zz` 来解压 Windows 版 7-Zip 安装包。下载缓存位于本仓库的 `.cache/7zip/`，缓存文件会继续做摘要校验。离线时可以先把对应文件放进该目录。

构建指定目标：

```bash
node scripts/prepare.mjs --target x86_64-apple-darwin
npm run tauri -- build --target x86_64-apple-darwin
```

产物位于 `src-tauri/target/<target>/release/bundle/`。macOS 上可以从 Apple Silicon 机器交叉构建 Intel 目标；Linux arm64 和 Windows arm64 的 CI 分别使用原生 arm64 runner 或在 x64 runner 上交叉编译（Windows 只构建 NSIS）。

### 环境变量

| 环境变量 | 作用 |
| --- | --- |
| `GOFILE_CORE_SOURCE` | Gofile-Core 源码目录；优先级低于 `--core-source`，缺省为并列目录 `../Gofile-Core`。旧的 `GOFILE_SOURCE` 仍兼容 |
| `GOFILE_DESKTOP_BACKEND` | 运行时覆盖：指定核心 CLI 可执行文件路径，替代同目录的 `gofile-server` |
| `GOFILE_DESKTOP_SEVENZIP` | 运行时覆盖：指定 7-Zip 可执行文件路径（`7zz` 或含 `7z.dll` 的 `7z.exe`） |
| `GOFILE_DESKTOP_PORT` | 运行时覆盖：指定回环端口（默认 `17808`）；被占用时仍会回退到随机端口 |

例如直接运行已安装的核心 CLI 调试：

```bash
GOFILE_DESKTOP_BACKEND="$PWD/gofile" GOFILE_DESKTOP_SEVENZIP="$(command -v 7zz)" npm run tauri -- dev
```

## 启动参数

桌面应用的窗口参数由 Tauri 处理。`--` 之后的参数会原样转发给核心 CLI；应用随后追加自己的 `-addr` 与 `-sevenzip`，因此监听地址和随包 7-Zip 始终由桌面外壳控制。核心 CLI 本身不会打开浏览器或切换端口。

```bash
# macOS，限定管理目录为 ~/Files
open -a GoFile --args -- -root "$HOME/Files"
# 或直接运行 .app 内的可执行文件
/Applications/GoFile.app/Contents/MacOS/GoFile -- -root "$HOME/Files"
```

```powershell
# Windows
& "$env:LOCALAPPDATA\GoFile\GoFile.exe" -- -root "D:\Files"
```

```bash
# Linux（AppImage 示例）
./GoFile_1.0.0_amd64.AppImage -- -root "$HOME/Files"
```

不传 `-root` 时沿用 Gofile-Core 的默认值 `/`，与浏览器版一致；界面启动后会优先进入用户主目录。核心的其他启动参数（如 `-max-upload`、`-max-running-tasks`）同样可以放在 `--` 之后，详见 [Gofile-Core 启动参数](https://github.com/MOCBear/Gofile-Core#启动参数)。

## GitHub Actions

`.github/workflows/desktop.yml`：

- 推送到 `main` 或手动触发（Actions → Build desktop clients → Run workflow）会构建全部六个目标，产物作为工作流 artifact 上传；
- 推送 `desktop-v*` 标签时构建并创建同名 GitHub Release，上传各平台安装包。

矩阵包含 macOS arm64/x64、Linux x64/arm64、Windows x64/arm64。每个任务会检出本仓库，并额外把 `MOCBear/Gofile-Core` 的 `main` 分支检出到 `gofile-core` 作为共享核心源码；然后缓存 Rust 构建，在 `GOFILE_CORE_SOURCE` 指向该目录的情况下执行 `scripts/prepare.mjs --target <target>` 准备随包文件，最后执行 `tauri build`。Linux 任务额外安装 WebKitGTK、RPM 和 AppImage 所需工具，并设置 `APPIMAGE_EXTRACT_AND_RUN=1` 以便在无 FUSE 的 runner 上打包。

如果要在工作流中固定 Gofile-Core 版本，可把“Check out Gofile-Core”步骤的 `ref: main` 改为具体的提交或标签。

## 代码签名（可选）

当前工作流只构建未签名的安装包。如需启用签名，可在仓库 Secrets 中配置后为对应任务添加环境变量：macOS 使用 Tauri 支持的 `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`；Windows 需要配置代码签名证书并在 `tauri.windows.conf.json` 中设置 `bundle.windows.certificateThumbprint`。未配置时不要把这些变量设为空字符串，以免签名工具尝试读取空证书。
