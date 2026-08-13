'use strict';

// DSH 服务管理：自动探测 dsh 安装 → 以子进程启动 `dsh web --port 0` →
// 解析 stdout 中的 `dsh web:` URL 行 → 托管生命周期（重启 / 进程树清理）。
//
// 注意：VSCode 扩展宿主里 process.execPath 指向 VSCode 的 Electron 可执行文件
// （Code.exe），不是独立 Node，因此这里必须自行解析真正的 node 二进制来运行
// dsh 的 bin.js。

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// web-app 组合包在 Loader 树结算后打印 `dsh web:` URL 行（printUrl 默认开启）。
// 若该行格式变化，则回退到任何 127.0.0.1 回环 URL。
const URL_LINE_RE = /dsh web:\s*(https?:\/\/[^\s]+)/i;
const URL_LOOPBACK_RE = /(https?:\/\/127\.0\.0\.1:\d+)/;

class DshServer {
  /**
   * @param {string|null} workspaceRoot  VSCode 工作区根目录；DSH 的 workspace 根取此值
   * @param {{onStatus?: (s: string) => void, onUrl?: (url: string) => void, onOutput?: (text: string) => void, onError?: (msg: string) => void}} hooks
   */
  constructor(workspaceRoot, hooks = {}) {
    this.workspaceRoot = workspaceRoot;
    this.hooks = hooks;
    this.child = null;
    this.url = null;
    this.restarting = false;
  }

  getUrl() {
    return this.url;
  }

  /** 启动（或幂等复用已运行实例）。URL 通过 onUrl 回调异步交付。 */
  async start() {
    if (this.child && this.child.exitCode === null) {
      return this.url;
    }
    this.url = null;
    this._status('starting…');

    const launch = resolveLaunch(this.workspaceRoot);
    if (!launch) {
      this._error('找不到 dsh 安装（工作区 / npx 缓存 / 全局 npm / PATH 都没有）。');
      return null;
    }

    const cwd = this.workspaceRoot || os.homedir();
    // --port 0 → 由 OS 分配空闲端口，避免与用户已开的 dsh web (:3080) 冲突。
    const args = ['web', '--port', '0'];

    let child = null;
    let description = '';

    if (launch.kind === 'script') {
      // 优先用解析到的真实 node 直接运行 bin.js；找不到 node 时回退为
      // 从 PATH 解析 `node` 命令（Windows 上经 shell 解析 node.cmd）。
      const nodeExe = resolveNode();
      if (nodeExe) {
        description = `node=${nodeExe} script=${launch.script}`;
        child = spawn(nodeExe, [launch.script, ...args], {
          cwd,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
      } else {
        description = `node from PATH, script=${launch.script}`;
        child = spawn('node', [launch.script, ...args], {
          cwd,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: process.platform === 'win32',
          detached: process.platform !== 'win32',
        });
      }
    } else {
      description = `command=${launch.command} ${launch.args.join(' ')}`;
      child = spawn(launch.command, [...launch.args, ...args], {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32',
        detached: process.platform !== 'win32',
      });
    }
    this.child = child;
    this._output(`[launch] ${description}`);
    if (launch.kind === 'npx') {
      this._status('first run: installing dsh via npx (can take a while)…');
    }

    let buf = '';
    let stderrTail = '';

    child.stdout.on('data', (chunk) => {
      buf = (buf + chunk.toString()).slice(-65536);
      if (!this.url) {
        const m = buf.match(URL_LINE_RE) || buf.match(URL_LOOPBACK_RE);
        if (m) {
          this.url = m[1];
          let port = '';
          try { port = ` (port ${new URL(this.url).port})`; } catch {}
          this._status(`ready${port}`);
          this._output(`[url] ${this.url}`);
          if (this.hooks.onUrl) this.hooks.onUrl(this.url);
        }
      }
      if (this.hooks.onOutput) this.hooks.onOutput(tailLines(buf));
    });

    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-8192);
      if (this.hooks.onOutput) this.hooks.onOutput(stderrTail);
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this._error(`启动 dsh 子进程失败: ${err.message}（${description}）`);
    });

    child.on('exit', (code) => {
      if (this.child !== child) return; // 已被更新的实例取代（重启竞态）
      const hadUrl = !!this.url;
      this.child = null;
      this.url = null;
      if (this.restarting) return; // 重启流程会立刻拉起新实例
      if (hadUrl) {
        this._status('stopped (server exited)');
      } else {
        this._error(`dsh 服务退出，未输出地址（code ${code}）。查看 DSH Server 输出。`);
      }
    });

    // 启动兜底诊断：一段时间内仍无 URL 则提示查看输出。
    const failTimer = setTimeout(() => {
      if (this.child === child && !this.url) {
        this._error('30 秒内未打印服务地址，请查看 DSH Server 输出面板。');
      }
    }, 30000);
    child.once('exit', () => clearTimeout(failTimer));

    return this.url;
  }

  /** 重启：杀掉旧进程树，等待锁释放后重新拉起。 */
  async restart() {
    this.restarting = true;
    killProcessTree(this.child);
    await new Promise((r) => setTimeout(r, 1000)); // 给 DSH_HOME 锁一点释放时间
    this.restarting = false;
    return this.start();
  }

  dispose() {
    killProcessTree(this.child);
    this.child = null;
  }

  _status(s) {
    if (this.hooks.onStatus) this.hooks.onStatus(s);
  }

  _error(msg) {
    this._status('error');
    this._output(`[error] ${msg}`);
    if (this.hooks.onError) this.hooks.onError(msg);
  }

  _output(text) {
    if (this.hooks.onOutput) this.hooks.onOutput(text);
  }
}

// ── dsh 探测：workspace → npx 缓存 → 全局 npm 根 → PATH → npx 兜底 ──────────

function resolveLaunch(workspaceRoot) {
  if (workspaceRoot) {
    const local = path.join(workspaceRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (fs.existsSync(local)) return { kind: 'script', script: local };
  }

  const cached = findInNpxCache();
  if (cached) return { kind: 'script', script: cached };

  const g = npmGlobalRoot();
  if (g) {
    const script = path.join(g, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (fs.existsSync(script)) return { kind: 'script', script };
  }

  if (commandOnPath('dsh')) return { kind: 'command', command: 'dsh', args: [] };

  // 最后兜底：npx --yes 现场拉取（首次较慢）。
  return { kind: 'npx', command: 'npx', args: ['--yes', '@deepseek-ai/dsh'] };
}

// ── node 探测：PATH → 常见安装位置 ──────────────────────────────────────────

function resolveNode() {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout.trim()) {
      const first = r.stdout.trim().split(/\r?\n/)[0];
      if (fs.existsSync(first)) return first;
    }
  } catch {}

  const home = os.homedir();
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
    path.join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'),
    '/usr/bin/node',
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function npmGlobalRoot() {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 15000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) return r.stdout.trim().split(/\r?\n/).pop();
  } catch {}
  return null;
}

function npxCacheRoots() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(local, 'npm-cache', '_npx')];
  }
  return [path.join(home, '.npm', '_npx')];
}

function findInNpxCache() {
  let best = null;
  let bestTime = 0;
  for (const root of npxCacheRoots()) {
    let entries;
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const dir of entries) {
      const script = path.join(root, dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      try {
        const st = fs.statSync(script);
        if (st.mtimeMs > bestTime) { bestTime = st.mtimeMs; best = script; }
      } catch {}
    }
  }
  return best;
}

function commandOnPath(cmd) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    return r.status === 0 && r.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** 清理整棵进程树（Windows 用 taskkill /T，posix 用进程组信号）。 */
function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10000,
      });
    } catch {}
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

function tailLines(text, n = 4) {
  return text.split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
}

module.exports = { DshServer };
