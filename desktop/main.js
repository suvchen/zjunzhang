// 中军帐 · 独立桌面窗口（Electron 主进程）
// 不借浏览器：自带标题栏、自绘界面，连本机 serve API。
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFile } = require('child_process');
const fs = require('fs');

// 中军帐 serve 的地址（桌面客户端连的后端）
let API_BASE = process.env.ZJZ_API || 'http://127.0.0.1:8888';

let backendProc = null;
function runNode(cli, args, home) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ZJZ_HOME: home },
      windowsHide: true,
    }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function probeHealth(baseUrl) {
  return new Promise((resolve) => {
    const req = http.get(new URL('/api/health', baseUrl), (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        try {
          const health = JSON.parse(body || '{}');
          // 只认本产品后端：8888 上可能是别的服务，接上会让所有接口返回 BAD_JSON
          resolve(!health.service || health.service === 'zjz-serve');
        } catch { resolve(false); }
      });
    });
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function ensureBackend() {
  const candidates = [
    path.join(process.resourcesPath || __dirname, 'bin', 'zjz.mjs'),
    path.join(__dirname, '..', 'bin', 'zjz.mjs'),
    path.join(__dirname, 'bin', 'zjz.mjs'),
  ];
  const cli = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  if (!cli) return { baseUrl: API_BASE, started: false, reason: '未找到 zjz.mjs' };
  const home = process.env.ZJZ_HOME || (app.isPackaged ? app.getPath('userData') : path.resolve(__dirname, '..'));
  if (process.env.ZJZ_API && await probeHealth(process.env.ZJZ_API)) {
    API_BASE = process.env.ZJZ_API;
    return { baseUrl: API_BASE, started: false };
  }
  const statusResult = await runNode(cli, ['--home', home, 'serve', 'status'], home);
  try {
    const status = JSON.parse(statusResult.stdout);
    if (status.ok && status.running && status.lease && status.lease.port) {
      API_BASE = `http://127.0.0.1:${status.lease.port}`;
      if (await probeHealth(API_BASE)) return { baseUrl: API_BASE, started: false };
    }
  } catch { }
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    backendProc = spawn(process.execPath, [cli, '--home', home, 'serve', '--port', String(port), '--detach'], {
      detached: false, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ZJZ_HOME: home },
    });
    for (let i = 0; i < 80; i += 1) {
      if (await probeHealth(baseUrl)) {
        API_BASE = baseUrl;
        return { baseUrl, started: true, cli };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // 兜底：本机可能已有后端在跑（spawn 被 ALREADY_RUNNING 拒掉）——先认自家租约端口，再认惯例端口。
    // status 输出不保证是纯 JSON：解析失败只放弃租赁端口这一路，不能让整条兜底链失效。
    let leasePort = 0;
    try {
      const statusOut = await runNode(cli, ['--home', home, 'serve', 'status'], home);
      const leaseStatus = JSON.parse(statusOut.stdout || '{}');
      leasePort = Number((leaseStatus && leaseStatus.lease && leaseStatus.lease.port) || 0);
    } catch { leasePort = 0; }
    const fallbacks = [
      leasePort ? `http://127.0.0.1:${leasePort}` : '',
      process.env.ZJZ_API || '',
      'http://127.0.0.1:8888',
      'http://127.0.0.1:8788',
    ].filter((url, idx, all) => url && all.indexOf(url) === idx);
    for (const fallback of fallbacks) {
      if (await probeHealth(fallback)) {
        API_BASE = fallback;
        return { baseUrl: fallback, started: false, attached: true };
      }
    }
    await runNode(cli, ['--home', home, 'serve', 'stop'], home);
    backendProc = null;
    return { baseUrl, started: false, reason: `后端未在 ${baseUrl} 就绪` };
  } catch (error) {
    return { baseUrl, started: false, reason: String(error.message) };
  }
}
// 简易 HTTP 客户端（主进程侧拿数据，避免渲染进程跨源/缓存坑）
function apiGet(pathname) {
  return new Promise((resolve) => {
    const url = new URL(pathname, API_BASE);
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch { resolve({ ok: false, code: 'BAD_JSON', message: body.slice(0, 200) }); }
      });
    }).on('error', (e) => resolve({ ok: false, code: 'CONN', message: String(e.message) }));
  });
}

function apiPost(pathname, data) {
  return new Promise((resolve) => {
    const url = new URL(pathname, API_BASE);
    const payload = JSON.stringify(data);
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch { resolve({ ok: false, code: 'BAD_JSON', message: body.slice(0, 200) }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, code: 'CONN', message: String(e.message) }));
    req.write(payload);
    req.end();
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 920,
    minHeight: 600,
    backgroundColor: '#0f1a2c',
    title: '中军帐 · 指挥台',
    icon: path.join(__dirname, '..', 'public', 'icon-256.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  // 外部链接用系统浏览器开，别在 app 里开（不借浏览器）
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  return win;
}

// 渲染进程通过 IPC 取数据（主进程当本地 API 网关）
ipcMain.handle('api:get', (_e, pathname) => apiGet(pathname));
ipcMain.handle('api:post', (_e, pathname, data) => apiPost(pathname, data));
ipcMain.handle('api:base', () => API_BASE);

// —— 升位/升级通道（收费入口）：查 GitHub Releases 有无新版 ——
// 免费版自带"升级位置"——以后收费版（参谋长等）通过这里推下去、按会员解锁。
const APP_VERSION = require('./package.json').version;
const REPO_API = 'https://api.github.com/repos/suvchen/zjunzhang';
// 走盘古代理（国内直连 github 不稳，见 H3 知识库）
async function ghFetch(url) {
  let agent;
  try { const { ProxyAgent } = await import('undici'); agent = new ProxyAgent('http://127.0.0.1:51081'); } catch { agent = undefined; }
  return fetch(url, { headers: { 'User-Agent': 'zjz', Accept: 'application/vnd.github+json' }, dispatcher: agent });
}
ipcMain.handle('update:check', async () => {
  try {
    const r = await ghFetch(`${REPO_API}/releases/latest`);
    const rel = await r.json();
    const latest = String(rel.tag_name || rel.name || '').replace(/^v/, '');
    const upToDate = !latest || latest === APP_VERSION;
    return {
      ok: true,
      current: APP_VERSION,
      latest: latest || APP_VERSION,
      upToDate,
      url: rel.html_url || null,
      notes: rel.body || '',
      assets: (rel.assets || []).map((a) => ({ name: a.name, size: a.size, url: a.browser_download_url })),
    };
  } catch (e) {
    return { ok: false, code: 'CHECK_FAILED', message: String(e.message), current: APP_VERSION };
  }
});
ipcMain.handle('app:version', () => APP_VERSION);
// —— 会员/付费闸口：会员状态（收费功能解锁位）——
// 现在是免费版，会员位已预留。收费版（参谋长）从这里按订阅/授权解锁。
ipcMain.handle('member:status', () => ({
  tier: 'free', // free | pro
  entitled: false,
  features: {
    rooms: true, messaging: true, agents: true, wake: true, desktop: true, // 免费版功能
    chief: false, council: false, pipeline: false, memory: false, // 会员版功能（未解锁）
  },
  upgrade_url: `${REPO_API.replace('api.github.com/repos', 'github.com')}/releases/latest`,
}));

// 单实例：双击两次不该变两个窗口（单窗口多房间是产品口径），第二次只把已有窗口顶到前台
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.whenReady().then(() => {
  ensureBackend().catch(() => {}).then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
