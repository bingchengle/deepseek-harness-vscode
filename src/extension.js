'use strict';

// 入口：注册侧边栏视图 / 命令 / 状态栏，管理 DSH 子进程生命周期。
// 零运行时依赖：只用 vscode API 与 Node 内置模块。

const vscode = require('vscode');
const { DshServer } = require('./dshServer');
const { DshChatViewProvider } = require('./panel');

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const workspaceRoot =
    vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0]
      ? vscode.workspace.workspaceFolders[0].uri.fsPath
      : null;

  const output = vscode.window.createOutputChannel('DSH Server');

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.text = '$(comment-discussion) DSH: 未启动';
  statusBar.tooltip = 'DeepSeek Harness 服务状态（点击打开侧边聊天）';
  statusBar.command = 'dsh.openChat';
  statusBar.show();

  // server 的钩子惰性引用 provider：钩子只在异步事件触发时执行，
  // 那时 provider 必然已初始化，不存在 TDZ 问题。
  const server = new DshServer(workspaceRoot, {
    onStatus: (s) => {
      statusBar.text = `$(comment-discussion) DSH: ${s}`;
      output.appendLine(`[status] ${s}`);
    },
    onUrl: () => provider.refresh(),
    onOutput: (t) => output.appendLine(t),
    onError: (msg) => vscode.window.showErrorMessage(`DSH: ${msg}`),
  });

  const provider = new DshChatViewProvider(server, {
    onIframeLoaded: () => output.appendLine('[webview] DSH 页面已加载进 iframe'),
  });

  context.subscriptions.push(
    statusBar,
    output,
    server,

    vscode.window.registerWebviewViewProvider('dsh.chatView', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),

    vscode.commands.registerCommand('dsh.openChat', async () => {
      await vscode.commands.executeCommand('dsh.chatView.focus');
      if (!server.getUrl()) server.start();
    }),

    vscode.commands.registerCommand('dsh.restartServer', async () => {
      vscode.window.setStatusBarMessage('$(sync~spin) DSH: 正在重启…', 3000);
      await server.restart();
      provider.refresh();
    }),

    vscode.commands.registerCommand('dsh.openInBrowser', async () => {
      const url = server.getUrl();
      if (url) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      } else {
        vscode.window.showWarningMessage('DSH 服务尚未就绪，请稍候再试。');
      }
    }),

    // 把聊天视图移到右侧辅助侧边栏。
    // 说明：VSCode 没有公开 API 能程序化地把视图放到辅助侧边栏
    // （workbench.action.moveViewToSecondarySideBar 等内部命令不可依赖），
    // 所以这里先打开右侧辅助侧边栏作为投放目标，并给出精确的手动步骤；
    // 视图位置会被 VSCode 记住，之后每次打开都在右侧。
    vscode.commands.registerCommand('dsh.moveToRightSide', async () => {
      // 1) 打开右侧辅助侧边栏（尝试新旧两种命令命名）
      for (const cmd of [
        'workbench.action.toggleSecondarySideBarVisibility',
        'workbench.action.toggleAuxiliaryBar',
      ]) {
        try { await vscode.commands.executeCommand(cmd); } catch {}
      }
      // 2) 尝试自动移动（部分版本可用，失败则忽略）
      let moved = false;
      for (const cmd of [
        'workbench.action.moveViewToSecondarySideBar',
        'workbench.action.moveViewToAuxiliaryBar',
      ]) {
        try { await vscode.commands.executeCommand(cmd); moved = true; break; } catch {}
      }
      if (moved) {
        vscode.window.showInformationMessage('DSH 聊天视图已移到右侧辅助侧边栏（下次打开仍在右侧）。');
        return;
      }
      // 3) 手动引导（一次即可，位置会记住）
      vscode.window.showInformationMessage(
        '右侧辅助侧边栏已打开。请把 "Chat" 视图移进去（任选其一，只需一次）：\n' +
        '① 按住左侧栏里 "Chat" 的标题栏，拖到窗口右边缘，出现高亮后松手；\n' +
        '② 或在 "Chat" 标题栏上点右键 → "移动视图"(Move View) → "辅助侧边栏"(Secondary Side Bar)。'
      );
    })
  );

  // 一旦激活（用户点开侧边栏 / 执行命令），立刻拉起服务，让面板打开即可用。
  server.start();
}

function deactivate() {
  // DshServer.dispose() 通过 context.subscriptions 统一释放（杀进程树）。
}

module.exports = { activate, deactivate };
