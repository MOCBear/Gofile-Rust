// 启动页错误展示。Rust 侧在启动失败时写入 window.__gofileDesktopError 并调用
// window.gofileDesktop.fail()，页面晚于错误加载时也会在脚本末尾补显。
(() => {
  const byId = (id) => document.getElementById(id);

  window.gofileDesktop = {
    fail(detail) {
      const message =
        detail && detail.message ? String(detail.message) : String(detail || '未知错误');
      const logPath = detail && detail.log ? String(detail.log) : '';
      const spinner = byId('spinner');
      const status = byId('status');
      const hint = byId('hint');
      if (spinner) spinner.hidden = true;
      if (status) status.classList.add('failed');
      const statusText = byId('statusText');
      if (statusText) statusText.textContent = '启动失败';
      if (hint) hint.hidden = true;
      const error = byId('error');
      if (error) error.hidden = false;
      const errorMessage = byId('errorMessage');
      if (errorMessage) errorMessage.textContent = message;
      const errorLog = byId('errorLog');
      if (errorLog) errorLog.textContent = logPath || '（未找到日志路径）';
    },
  };

  if (window.__gofileDesktopError) {
    window.gofileDesktop.fail(window.__gofileDesktopError);
  }
})();
