import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CREDS, DRIVES, QR_HINTS, QR_SCANNED, childCtx } from './core/meta.mjs';
import {
  DATA_DIR,
  clearDriveCreds,
  clearHistory,
  exportCreds,
  loadConfig,
  loadCredsWithMeta,
  loadHistory,
  mergeCreds,
  pushHistory,
  saveConfig,
} from './core/store.mjs';
import { parseHealth, parseShare, pwdLogin, qrPoll, qrStart } from './core/upstream-bridge.mjs';
import { downloadManager, openInExplorer } from './core/downloader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ALLOWED_QR_IMG_HOSTS = [
  /\.baidu\.com$/i,
  /\.189\.cn$/i,
  /\.quark\.cn$/i,
  /\.uc\.cn$/i,
  /\.aliyundrive\.com$/i,
  /\.alipan\.com$/i,
  /\.139\.com$/i,
  /\.123pan\.(com|cn)$/i,
  /\.xunlei\.com$/i,
  /\.guangyapan\.com$/i,
];

function sendJson(res, obj, status = 200) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' || ext === '.css' || ext === '.js' ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function pickFolderWindows(initialDir) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: '仅 Windows 支持原生文件夹选择弹窗，请直接输入路径' });
      return;
    }
    const safeInit = String(initialDir || '').replace(/'/g, "''");
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择云盘直下盒下载保存目录'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
if (Test-Path '${safeInit}') { $dlg.SelectedPath = '${safeInit}' }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => resolve({ ok: false, error: err.message }));
    child.on('close', () => {
      const picked = stdout.trim();
      if (!picked) {
        resolve({ ok: true, canceled: true });
      } else {
        resolve({ ok: true, canceled: false, path: picked });
      }
    });
  });
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // ignore
  }
}

const sseClients = new Set();
downloadManager.on('update', (tasks) => {
  const payload = `data: ${JSON.stringify({ tasks })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
});

// Keep-alive ping for SSE connections
const sseKeepAlive = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 20000);
sseKeepAlive.unref();

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // Bootstrap all initial state in 1 round-trip
  if (method === 'GET' && p === '/api/bootstrap') {
    return sendJson(res, {
      ok: true,
      appName: 'cloudpan-direct',
      buildId: process.env.CLOUDPAN_BUILD_ID || 'dev',
      drives: DRIVES.map(({ re, ...rest }) => ({ ...rest, pattern: re.source })),
      credsDef: CREDS,
      qrHints: QR_HINTS,
      qrScanned: QR_SCANNED,
      credStore: loadCredsWithMeta(),
      config: loadConfig(),
      history: loadHistory(),
      downloads: downloadManager.list(),
    });
  }

  // Config
  if (method === 'GET' && p === '/api/config') {
    return sendJson(res, { ok: true, config: loadConfig() });
  }
  if (method === 'POST' && p === '/api/config') {
    const body = await readJsonBody(req);
    const config = saveConfig(body);
    return sendJson(res, { ok: true, config });
  }
  if (method === 'POST' && p === '/api/pick-folder') {
    const cfg = loadConfig();
    const result = await pickFolderWindows(cfg.downloadDir);
    if (result.ok && !result.canceled && result.path) {
      const nextCfg = saveConfig({ downloadDir: result.path });
      return sendJson(res, { ok: true, canceled: false, path: result.path, config: nextCfg });
    }
    return sendJson(res, result);
  }
  if (method === 'POST' && p === '/api/open-explorer') {
    const body = await readJsonBody(req);
    let target = body.path;
    if (body.target === 'downloadDir') target = loadConfig().downloadDir;
    else if (body.target === 'credsFile') target = path.join(DATA_DIR, 'creds.json');
    if (!target) return sendJson(res, { ok: false, error: '缺少目标路径' }, 400);
    if (!fs.existsSync(target) && body.target === 'downloadDir') {
      fs.mkdirSync(target, { recursive: true });
    }
    const r = openInExplorer(target, { selectFile: Boolean(body.selectFile || body.target === 'credsFile') });
    return sendJson(res, r);
  }

  // QR Login + Password Login
  if (method === 'GET' && p === '/api/qrlogin') {
    const drive = url.searchParams.get('drive') || '';
    const action = url.searchParams.get('action') || 'start';
    if (action !== 'start') return sendJson(res, { ok: false, error: 'GET 只支持 action=start' }, 400);
    const { status, data } = await qrStart(drive);
    return sendJson(res, data, status);
  }
  if (method === 'POST' && p === '/api/qrlogin') {
    const body = await readJsonBody(req);
    if (body.action === 'login') {
      const { status, data } = await pwdLogin(body.drive, body.username, body.password);
      return sendJson(res, data, status);
    }
    const { status, data } = await qrPoll(body.drive, body.params || {});
    return sendJson(res, data, status);
  }
  if (method === 'GET' && p === '/api/qr-img') {
    const rawUrl = url.searchParams.get('url') || '';
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return sendJson(res, { ok: false, error: '无效图片地址' }, 400);
    }
    if (parsed.protocol !== 'https:' || !ALLOWED_QR_IMG_HOSTS.some((re) => re.test(parsed.hostname))) {
      return sendJson(res, { ok: false, error: '不允许的二维码图片来源' }, 403);
    }
    const upstream = await fetch(parsed.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        Referer: `${parsed.origin}/`,
      },
    });
    if (!upstream.ok) {
      res.writeHead(upstream.status);
      res.end();
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/png',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return;
  }

  // Credentials CRUD + Export
  if (method === 'GET' && p === '/api/creds') {
    return sendJson(res, { ok: true, credStore: loadCredsWithMeta() });
  }
  if (method === 'POST' && p === '/api/creds') {
    const body = await readJsonBody(req);
    const patch = body.patch || body.creds || {};
    const credStore = mergeCreds(patch, {
      source: body.source || 'manual',
      replaceAll: Boolean(body.replaceAll),
    });
    return sendJson(res, { ok: true, credStore });
  }
  if (method === 'DELETE' && p === '/api/creds') {
    const drive = url.searchParams.get('drive') || 'all';
    const credStore = clearDriveCreds(drive);
    return sendJson(res, { ok: true, credStore });
  }
  if (method === 'GET' && p === '/api/creds/export') {
    const format = url.searchParams.get('format') || 'json';
    const asDownload = url.searchParams.get('download') === '1';
    const out = exportCreds(format);
    const headers = {
      'Content-Type': out.contentType,
      'Cache-Control': 'no-store',
    };
    if (asDownload) {
      headers['Content-Disposition'] = `attachment; filename="${out.filename}"`;
    }
    res.writeHead(200, headers);
    res.end(out.content);
    return;
  }

  // Share Parsing & Folder Browsing
  if (method === 'GET' && p === '/api/health') {
    const { status, data } = await parseHealth();
    return sendJson(res, data, status);
  }
  if (method === 'POST' && p === '/api/parse') {
    const body = await readJsonBody(req);
    const { status, data } = await parseShare(body);
    if (data?.ok && body.action === 'list' && !body.ctx && body.url) {
      const label =
        data.kind === 'link'
          ? data.name || '单文件直链'
          : (data.files && data.files[0] ? `${data.files[0].name} 等 ` : '') + `共 ${(data.files || []).length} 项`;
      data.history = pushHistory({ drive: body.drive, url: body.url, pwd: body.pwd || '', label });
    }
    if (data?.credAutoUpdated) {
      data.credStore = loadCredsWithMeta();
    }
    return sendJson(res, data, status);
  }
  if (method === 'POST' && p === '/api/parse/recursive') {
    const body = await readJsonBody(req);
    const { drive, url: shareUrl, pwd = '', ctx, files = [], baseSubdir = '' } = body;
    const MAXF = 200;
    const MAXD = 5;
    const MAXREQ = 60;
    let reqs = 0;
    const found = [];
    const failedDirs = [];

    async function walk(curCtx, curFiles, prefix, depth) {
      for (const f of curFiles || []) {
        if (f.dir) {
          if (depth >= MAXD || reqs >= MAXREQ || found.length >= MAXF) continue;
          reqs++;
          const nextPrefix = prefix ? `${prefix}/${f.name}` : f.name;
          try {
            const { data } = await parseShare({
              drive,
              action: 'list',
              url: shareUrl,
              pwd,
              ctx: childCtx(drive, curCtx, f),
            });
            if (!data?.ok) {
              failedDirs.push(nextPrefix);
              continue;
            }
            await walk(data.ctx, data.files || [], nextPrefix, depth + 1);
          } catch {
            failedDirs.push(nextPrefix);
          }
        } else if (found.length < MAXF) {
          found.push({
            file: f,
            ctx: curCtx,
            subdir: [baseSubdir, prefix].filter(Boolean).join('/'),
            label: prefix ? `${prefix}/${f.name}` : f.name,
          });
        }
      }
    }

    await walk(ctx, files, '', 0);
    return sendJson(res, {
      ok: true,
      items: found,
      failedDirs,
      credStore: loadCredsWithMeta(),
    });
  }
  if (method === 'DELETE' && p === '/api/history') {
    return sendJson(res, { ok: true, history: clearHistory() });
  }

  // Downloads + Live SSE
  if (method === 'GET' && p === '/api/downloads') {
    return sendJson(res, { ok: true, tasks: downloadManager.list() });
  }
  if (method === 'GET' && p === '/api/downloads/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ tasks: downloadManager.list() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  if (method === 'POST' && p === '/api/downloads') {
    const body = await readJsonBody(req);
    const items = Array.isArray(body.items) ? body.items : [body];
    if (!items.length) return sendJson(res, { ok: false, error: '没有可加入下载的文件' }, 400);
    const created = items.map((it) =>
      downloadManager.enqueue({
        drive: it.drive || '',
        fileName: it.fileName || it.name || '',
        subdir: it.subdir || '',
        url: it.url || '',
        headers: it.headers || {},
        expectedSize: it.expectedSize || it.size || 0,
        note: it.note || '',
        sourceMeta: it.sourceMeta || null,
        saveDir: it.saveDir || '',
      })
    );
    return sendJson(res, { ok: true, tasks: created });
  }
  if (method === 'POST' && p === '/api/downloads/clear-finished') {
    return sendJson(res, { ok: true, tasks: downloadManager.clearFinished() });
  }

  const dlMatch = p.match(/^\/api\/downloads\/([^/]+)(?:\/(pause|resume|retry|open))?$/);
  if (dlMatch) {
    const id = decodeURIComponent(dlMatch[1]);
    const act = dlMatch[2] || '';
    if (method === 'DELETE' && !act) {
      const deleteFiles = url.searchParams.get('deleteFiles') === '1';
      const ok = await downloadManager.remove(id, { deleteFiles });
      return sendJson(res, { ok, tasks: downloadManager.list() });
    }
    if (method === 'POST' && act === 'pause') {
      const task = downloadManager.pause(id);
      return sendJson(res, { ok: Boolean(task), task });
    }
    if (method === 'POST' && act === 'resume') {
      const task = downloadManager.resume(id);
      return sendJson(res, { ok: Boolean(task), task });
    }
    if (method === 'POST' && act === 'retry') {
      const task = downloadManager.retryWithFreshLink(id);
      return sendJson(res, { ok: Boolean(task), task });
    }
    if (method === 'POST' && act === 'open') {
      const task = downloadManager.getTask(id);
      if (!task) return sendJson(res, { ok: false, error: '任务不存在' }, 404);
      const selectFile = task.status === 'done' && fs.existsSync(task.targetPath);
      const r = openInExplorer(selectFile ? task.targetPath : task.saveDir, { selectFile });
      return sendJson(res, r);
    }
  }

  return sendJson(res, { ok: false, error: `未知接口: ${method} ${p}` }, 404);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }

    // Static routes
    let relPath = url.pathname;
    if (relPath === '/' || relPath === '/index.html') relPath = '/index.html';
    else if (relPath === '/cookie' || relPath === '/cookie/') relPath = '/cookie.html';

    const safeFile = path.resolve(PUBLIC_DIR, '.' + relPath);
    if (!safeFile.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    sendFile(res, safeFile);
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendJson(res, { ok: false, error: String(err?.message || err) }, 500);
    }
  }
});

// CLI args: --port=3721 --page=cookie --no-open
const args = process.argv.slice(2);
const argVal = (name, def = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const initialPort = Number(argVal('port', process.env.PORT || '3721')) || 3721;
const startPage = argVal('page', '');
const shouldOpen = !args.includes('--no-open');
const strictPort = args.includes('--strict-port');

function startListen(port, attemptsLeft = 10) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && !strictPort && attemptsLeft > 0) {
      startListen(port + 1, attemptsLeft - 1);
    } else {
      console.error('启动服务失败:', err);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const targetUrl = startPage === 'cookie' ? `${baseUrl}/cookie` : baseUrl;
    console.log('');
    console.log('=======================================================');
    console.log('  云盘直下盒 (CloudPan Direct) · 扫码取 Cookie 与高速直下');
    console.log('=======================================================');
    console.log(`  主工作台:         ${baseUrl}/`);
    console.log(`  独立扫码取Cookie: ${baseUrl}/cookie`);
    console.log(`  下载保存目录:     ${loadConfig().downloadDir}`);
    console.log(`  本地凭证文件:     ${path.join(DATA_DIR, 'creds.json')}`);
    console.log('  按 Ctrl+C 停止服务');
    console.log('=======================================================');
    console.log('');
    if (shouldOpen) {
      openBrowserUrl(targetUrl);
    }
  });
}

startListen(initialPort);
