'use strict';

// 侧边栏 WebviewView：外层文档只放一个铺满的 iframe 指向 DSH web 服务器。
// DSH SPA 自身的脚本 / fetch / WebSocket 由其响应头管辖（正常浏览器行为），
// 外层 CSP 只需放行 frame-src 到回环地址。
//
// iframe 必须带 allow-same-origin：否则 iframe 文档的 origin 会变成 opaque
// （Origin: null），而 DSH /api 信任栅栏要求带浏览器标记的请求 Origin 与
// Host 权威一致，WebSocket 升级会被 403 拒绝。allow-scripts 让其运行 SPA。

const vscode = require('vscode');

class DshChatViewProvider {
  constructor(server, hooks = {}) {
    this._server = server;
    this._hooks = hooks;
    this._view = null;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    // ★ 关键：必须先给 webview 设置 HTML，否则面板是纯空白。
    webviewView.webview.html = htmlFor();

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (!msg) return;
      if (msg.type === 'openUrl') {
        const url = this._server.getUrl();
        if (url) vscode.env.openExternal(vscode.Uri.parse(url));
      } else if (msg.type === 'iframeLoaded') {
        if (this._hooks.onIframeLoaded) this._hooks.onIframeLoaded();
      }
    });

    // 视图刚创建时服务器可能还没就绪；postMessage 用当前（可能为 null 的）URL
    // 初始化 webview 的占位状态，等 onUrl 触发 refresh() 再送入真实 URL。
    this.refresh();
  }

  /** 把当前服务 URL 推给 webview（服务器就绪 / 重启后调用）。 */
  refresh() {
    if (!this._view) return;
    const url = this._server.getUrl();
    this._view.webview.postMessage({ type: 'setUrl', url }).then(
      () => {},
      () => { /* 视图已销毁 */ }
    );
  }

  dispose() {
    this._view = null;
  }
}

function htmlFor() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://127.0.0.1:*; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src http://127.0.0.1:* https: data:; font-src http://127.0.0.1:*;">
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--vscode-editor-background, #1e1e1e); }
  #boot {
    display: flex; height: 100%; align-items: center; justify-content: center;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    font-family: var(--vscode-font-family, sans-serif); font-size: 13px;
    padding: 0 12px; text-align: center; line-height: 1.6;
  }
  #frame { display: none; width: 100%; height: 100%; border: 0; }
</style>
</head>
<body>
<div id="boot">DeepSeek Harness 服务启动中…</div>
<iframe id="frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" allow="clipboard-read; clipboard-write"></iframe>
<script>
  (function () {
    var boot = document.getElementById('boot');
    var frame = document.getElementById('frame');
    var loaded = false;

    frame.addEventListener('load', function () {
      loaded = true;
      // 告知扩展：iframe 已成功取到服务器页面（跨域无法读内容，只能确认加载事件）
      acquireVsCodeApi().postMessage({ type: 'iframeLoaded' });
    });

    window.addEventListener('message', function (ev) {
      var msg = ev.data;
      if (!msg || msg.type !== 'setUrl') return;
      if (!msg.url) {
        boot.style.display = 'flex';
        frame.style.display = 'none';
        boot.textContent = 'DeepSeek Harness 服务未就绪。请查看 "DSH Server" 输出面板，或点侧栏标题栏的重启按钮。';
        return;
      }
      if (frame.src === msg.url && loaded) return;
      boot.style.display = 'none';
      frame.style.display = 'block';
      frame.src = msg.url;
    });
  })();
</script>
</body>
</html>`;
}

module.exports = { DshChatViewProvider, htmlFor };
