import { EventEmitter } from 'node:events';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { loadConfig } from './store.mjs';
import { parseShare } from './upstream-bridge.mjs';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const WRITE_BUFFER_BYTES = 512 * 1024; // 512 KB buffered disk writes
const SOCKET_IDLE_TIMEOUT_MS = 15000;
const STALL_RECYCLE_MS = 12000;

export function sanitizeFileName(name, fallback = 'download.bin') {
  let s = String(name || '')
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s) s = fallback;
  const ext = path.extname(s);
  const base = ext ? s.slice(0, -ext.length) : s;
  if (RESERVED_WIN_NAMES.test(base)) s = `_${s}`;
  if (s.length > 200) {
    s = base.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

export function sanitizeRelativeSubdir(relPath = '') {
  const parts = String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => sanitizeFileName(p, 'folder'));
  return parts.join(path.sep);
}

function canResumeExistingCheckpoint(candidate, expectedSize, reservedPaths) {
  if (reservedPaths.has(candidate.toLowerCase())) return false;
  if (fs.existsSync(candidate)) return false;
  const partPath = candidate + '.part';
  const metaPath = candidate + '.ymmeta.json';
  if (!fs.existsSync(partPath) || !fs.existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta || meta.v !== 2 || !Array.isArray(meta.pieces) || !meta.totalSize) return false;
    if (expectedSize > 0 && Number(meta.totalSize) !== Number(expectedSize)) return false;
    return true;
  } catch {
    return false;
  }
}

function getUniqueTargetPath(dir, fileName, reservedPaths, expectedSize = 0) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  const firstCandidate = path.join(dir, fileName);
  // Seamless cross-restart resume: if an unfinished .part + .ymmeta.json matches this file, resume it!
  if (canResumeExistingCheckpoint(firstCandidate, expectedSize, reservedPaths)) {
    return firstCandidate;
  }
  let candidate = firstCandidate;
  let i = 1;
  while (
    reservedPaths.has(candidate.toLowerCase()) ||
    fs.existsSync(candidate) ||
    fs.existsSync(candidate + '.part')
  ) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i++;
  }
  return candidate;
}

function parseContentDispositionFileName(headerVal) {
  if (!headerVal) return '';
  const utf8Match = headerVal.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^"|"$/g, '');
    }
  }
  const plainMatch = headerVal.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (plainMatch) return plainMatch[1].trim();
  return '';
}

function registrableDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (/^(com|net|org|gov|edu)\.cn$/.test(last2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return last2;
}

function shouldKeepCookieOnRedirect(fromHost, toHost) {
  const d1 = registrableDomain(fromHost);
  const d2 = registrableDomain(toHost);
  if (d1 === d2) return true;
  if ((d1 === 'baidu.com' && d2 === 'baidupcs.com') || (d1 === 'baidupcs.com' && d2 === 'baidu.com')) {
    return true;
  }
  if ((d1 === 'quark.cn' || d1 === 'uc.cn') && (d2 === 'quark.cn' || d2 === 'uc.cn')) {
    return true;
  }
  if ((d1 === '189.cn' || d1 === 'ctyun.cn') && (d2 === '189.cn' || d2 === 'ctyun.cn')) {
    return true;
  }
  return false;
}

function normalizeHeaders(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (v === undefined || v === null || String(v).trim() === '') continue;
    out[k] = String(v).trim();
  }
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'user-agent')) {
    out['User-Agent'] = DEFAULT_UA;
  }
  return out;
}

function buildHopHeaders(baseHeaders, fromHost, toHost, extra = {}) {
  const next = {};
  const keepCookie = !fromHost || shouldKeepCookieOnRedirect(fromHost, toHost);
  const sameHost = !fromHost || fromHost.toLowerCase() === toHost.toLowerCase();
  for (const [k, v] of Object.entries(baseHeaders)) {
    const lk = k.toLowerCase();
    if (lk === 'cookie' && !keepCookie) continue;
    if (lk === 'authorization' && !sameHost) continue;
    next[k] = v;
  }
  return { ...next, ...extra };
}

function parseTotalFromContentRange(cr) {
  if (!cr) return -1;
  const m = String(cr).match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (m) return Number(m[1]);
  const star = String(cr).match(/bytes\s+\*\/(\d+)/i);
  if (star) return Number(star[1]);
  return -1;
}

async function resolveAllIpv4(hostname) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname === 'localhost') {
    return [hostname === 'localhost' ? '127.0.0.1' : hostname];
  }
  try {
    const addrs = await dns.promises.lookup(hostname, { all: true, family: 4 });
    const unique = [...new Set(addrs.map((a) => a.address).filter(Boolean))];
    if (unique.length) return unique;
  } catch {
    // fallback to default lookup
  }
  return [];
}

/**
 * Raw dedicated-socket HTTP/HTTPS GET (no undici pool / no HTTP2 multiplexing).
 * Each call uses its own independent TCP socket with Connection: close and optional pinned CDN IPv4 edge.
 */
function rawGetOnce(urlStr, headers, { signal, pinnedIp = null, timeoutMs = SOCKET_IDLE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }

    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;

    const reqHeaders = {
      ...headers,
      Connection: 'close',
      'Accept-Encoding': 'identity',
    };

    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: reqHeaders,
      agent: false, // Dedicated fresh TCP socket per request!
      highWaterMark: 256 * 1024,
    };

    if (isHttps) {
      opts.servername = u.hostname; // Keep exact TLS SNI when connecting to pinned edge IP
    }

    if (pinnedIp) {
      opts.lookup = (_host, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') {
          lookupOpts(null, pinnedIp, 4);
        } else if (lookupOpts && lookupOpts.all) {
          cb(null, [{ address: pinnedIp, family: 4 }]);
        } else {
          cb(null, pinnedIp, 4);
        }
      };
    }

    let settled = false;
    const req = lib.request(opts, (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      res.socket?.setNoDelay(true);
      cleanupAbort();
      resolve({ req, res });
    });

    const onAbort = () => {
      if (!settled) {
        settled = true;
        req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      } else {
        req.destroy();
      }
    };

    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('连接超时'));
    });

    req.on('error', (err) => {
      cleanupAbort();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.end();
  });
}

async function rawGetFollowManual(initialUrl, baseHeaders, extraHeaders, { signal, pinnedIp = null, maxHops = 10 } = {}) {
  let currentUrl = initialUrl;
  let prevHost = null;
  let currentHeaders = normalizeHeaders(baseHeaders);

  for (let hop = 0; hop <= maxHops; hop++) {
    const u = new URL(currentUrl);
    const reqHeaders = buildHopHeaders(currentHeaders, prevHost, u.hostname, extraHeaders);
    // Only apply pinnedIp on the target host (hop === 0 when finalUrl already resolved)
    const ipToUse = hop === 0 ? pinnedIp : null;
    const { req, res } = await rawGetOnce(currentUrl, reqHeaders, { signal, pinnedIp: ipToUse });
    const status = res.statusCode || 0;

    if (status >= 300 && status < 400) {
      const loc = res.headers.location;
      res.resume();
      res.destroy();
      if (!loc) throw new Error(`重定向缺少 Location (HTTP ${status})`);
      prevHost = u.hostname;
      const nextUrl = new URL(loc, currentUrl);
      currentHeaders = buildHopHeaders(currentHeaders, prevHost, nextUrl.hostname);
      currentUrl = nextUrl.toString();
      continue;
    }
    return { req, res, status, finalUrl: currentUrl, effectiveHeaders: currentHeaders };
  }
  throw new Error('下载重定向次数过多');
}

export function openInExplorer(targetPath, { selectFile = false } = {}) {
  const abs = path.resolve(targetPath);
  if (process.platform === 'win32') {
    const safeAbs = abs.replace(/"/g, '');
    if (selectFile && fs.existsSync(abs)) {
      const child = spawn('explorer.exe', [`/select,"${safeAbs}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
      child.unref();
    } else {
      const dir = fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
      const child = spawn('explorer.exe', [`"${dir.replace(/"/g, '')}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
      child.unref();
    }
    return { ok: true, path: abs };
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'darwin' && selectFile ? ['-R', abs] : [selectFile ? path.dirname(abs) : abs];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true, path: abs };
}

export class DownloadManager extends EventEmitter {
  constructor() {
    super();
    this.tasks = new Map();
    this.order = [];
    this.activeIds = new Set();
    this.emitTimer = null;
    this.speedTimer = setInterval(() => this._sampleSpeeds(), 500);
    this.speedTimer.unref();
  }

  _scheduleEmit(immediate = false) {
    if (immediate) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.emit('update', this.list());
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit('update', this.list());
    }, 250);
  }

  _sampleSpeeds() {
    let anyActive = false;
    const now = Date.now();
    for (const id of this.activeIds) {
      const t = this.tasks.get(id);
      if (!t || t.status !== 'downloading') continue;
      anyActive = true;
      const dt = Math.max(0.1, (now - (t._lastSampleTs || now)) / 1000);
      const db = Math.max(0, t.downloaded - (t._lastSampleBytes || 0));
      const instant = db / dt;
      t.speed = t._lastSampleTs ? t.speed * 0.5 + instant * 0.5 : instant;
      t._lastSampleTs = now;
      t._lastSampleBytes = t.downloaded;
      if (t.totalSize > 0 && t.speed > 0) {
        t.eta = Math.max(0, Math.round((t.totalSize - t.downloaded) / t.speed));
      } else {
        t.eta = null;
      }
    }
    if (anyActive) this._scheduleEmit(false);
  }

  _serialize(t) {
    return {
      id: t.id,
      drive: t.drive,
      fileName: t.fileName,
      subdir: t.subdir,
      targetPath: t.targetPath,
      saveDir: t.saveDir,
      url: t.url,
      status: t.status,
      error: t.error,
      note: t.note,
      totalSize: t.totalSize,
      downloaded: t.downloaded,
      progress: t.totalSize > 0 ? Math.min(100, Number(((t.downloaded / t.totalSize) * 100).toFixed(2))) : t.status === 'done' ? 100 : 0,
      speed: Math.round(t.speed || 0),
      eta: t.eta,
      segmentsTotal: t.segmentsTotal,
      segmentsActive: t.segmentsActive,
      chunkMB: t.chunkMB,
      edgeIpCount: t.edgeIpCount,
      rateLimitHint: t.rateLimitHint,
      supportsRange: t.supportsRange,
      createdAt: t.createdAt,
      finishedAt: t.finishedAt,
    };
  }

  list() {
    return this.order.map((id) => this.tasks.get(id)).filter(Boolean).map((t) => this._serialize(t));
  }

  getTask(id) {
    return this.tasks.get(id) || null;
  }

  _reservedPaths() {
    const s = new Set();
    for (const t of this.tasks.values()) {
      if (t.targetPath && t.status !== 'canceled') s.add(t.targetPath.toLowerCase());
    }
    return s;
  }

  enqueue({
    drive = '',
    fileName = '',
    subdir = '',
    url = '',
    headers = {},
    expectedSize = 0,
    note = '',
    sourceMeta = null,
    saveDir = '',
  }) {
    const cfg = loadConfig();
    const baseDir = path.resolve(saveDir || cfg.downloadDir);
    const cleanSubdir = cfg.keepFolderStructure ? sanitizeRelativeSubdir(subdir) : '';
    const finalDir = cleanSubdir ? path.join(baseDir, cleanSubdir) : baseDir;
    fs.mkdirSync(finalDir, { recursive: true });

    const safeName = sanitizeFileName(fileName || sourceMeta?.file?.name || 'download.bin');
    const resolvedSize = Number(expectedSize) > 0 ? Number(expectedSize) : Number(sourceMeta?.file?.size) || 0;
    const targetPath = getUniqueTargetPath(finalDir, safeName, this._reservedPaths(), resolvedSize);

    const id = crypto.randomUUID().slice(0, 12);
    const task = {
      id,
      drive: drive || sourceMeta?.drive || '',
      fileName: path.basename(targetPath),
      subdir: cleanSubdir,
      saveDir: finalDir,
      targetPath,
      partPath: targetPath + '.part',
      metaPath: targetPath + '.ymmeta.json',
      url: url || '',
      headers: headers ? { ...headers } : {},
      note: note || '',
      sourceMeta: sourceMeta || null,
      status: 'queued',
      error: '',
      totalSize: Number(expectedSize) > 0 ? Number(expectedSize) : Number(sourceMeta?.file?.size) || 0,
      downloaded: 0,
      speed: 0,
      eta: null,
      supportsRange: false,
      segmentsTotal: 1,
      segmentsActive: 0,
      chunkMB: cfg.chunkSizeMB || 4,
      edgeIpCount: 1,
      rateLimitHint: '',
      createdAt: Date.now(),
      finishedAt: null,
      _abort: null,
      _lastSampleTs: 0,
      _lastSampleBytes: 0,
    };

    this.tasks.set(id, task);
    this.order.unshift(id);
    this._scheduleEmit(true);
    this._pumpQueue();
    return this._serialize(task);
  }

  _pumpQueue() {
    const cfg = loadConfig();
    const maxConcurrent = cfg.concurrency || 3;
    if (this.activeIds.size >= maxConcurrent) return;

    for (let i = this.order.length - 1; i >= 0; i--) {
      if (this.activeIds.size >= maxConcurrent) break;
      const t = this.tasks.get(this.order[i]);
      if (t && t.status === 'queued') {
        this._startTask(t);
      }
    }
  }

  async _startTask(task) {
    if (this.activeIds.has(task.id)) return;
    this.activeIds.add(task.id);
    task.error = '';
    task.rateLimitHint = '';
    task.speed = 0;
    task.eta = null;
    task._lastSampleTs = Date.now();
    task._lastSampleBytes = task.downloaded;
    const ac = new AbortController();
    task._abort = ac;

    try {
      // 1. Lazily resolve direct link if empty (or after error retry)
      if (!task.url) {
        if (!task.sourceMeta) throw new Error('缺少下载链接');
        task.status = 'resolving';
        this._scheduleEmit(true);
        const { data } = await parseShare({
          drive: task.sourceMeta.drive,
          action: 'download',
          ctx: task.sourceMeta.ctx,
          file: task.sourceMeta.file,
        });
        if (!data?.ok || !data.url) {
          throw new Error(data?.error || '取链失败');
        }
        task.url = data.url;
        task.headers = data.headers || {};
        if (data.note) task.note = data.note;
        if (data.name && task.fileName === 'download.bin') {
          this._renameUninitializedTask(task, data.name);
        }
      }

      if (ac.signal.aborted) return;
      task.status = 'resolving';
      this._scheduleEmit(true);

      // 2. Probe via dedicated raw socket with Range: bytes=0-0 (resolves redirects & exact size)
      const probe = await rawGetFollowManual(
        task.url,
        task.headers,
        { Range: 'bytes=0-0' },
        { signal: ac.signal }
      );
      const { res, status, finalUrl, effectiveHeaders } = probe;

      if (status === 416 || status === 400 || status === 405 || status === 501) {
        res.resume();
        res.destroy();
        await this._downloadSingleStream(task, finalUrl, effectiveHeaders, null, ac.signal);
      } else if (status === 206) {
        const crTotal = parseTotalFromContentRange(res.headers['content-range']);
        const dispName = parseContentDispositionFileName(res.headers['content-disposition']);
        res.resume();
        res.destroy();

        if (dispName && task.fileName === 'download.bin') {
          this._renameUninitializedTask(task, dispName);
        }
        if (crTotal > 0) task.totalSize = crTotal;
        task.supportsRange = crTotal > 0;

        const cfg = loadConfig();
        const chunkBytes = Math.max(1, Math.min(16, cfg.chunkSizeMB || 4)) * 1024 * 1024;
        task.chunkMB = Math.round(chunkBytes / (1024 * 1024));
        const preferredWorkers = Math.max(1, Math.min(64, cfg.segments || 24));

        if (task.supportsRange && task.totalSize > chunkBytes && preferredWorkers > 1) {
          await this._downloadSlidingPieces(task, finalUrl, effectiveHeaders, preferredWorkers, chunkBytes, ac.signal);
        } else {
          await this._downloadSingleStream(task, finalUrl, effectiveHeaders, null, ac.signal);
        }
      } else if (status === 200) {
        const cl = Number(res.headers['content-length'] || 0);
        const dispName = parseContentDispositionFileName(res.headers['content-disposition']);
        if (dispName && task.fileName === 'download.bin') {
          this._renameUninitializedTask(task, dispName);
        }
        if (cl > 0) task.totalSize = cl;
        task.supportsRange = false;
        await this._downloadSingleStream(task, finalUrl, effectiveHeaders, res, ac.signal);
      } else {
        res.resume();
        res.destroy();
        throw new Error(
          status === 403 || status === 401
            ? `网盘拒绝下载 (HTTP ${status})，直链可能已过期或凭证失效，点「重试」可重新取链`
            : status === 429
            ? `触发网盘频率限制 (HTTP 429)，建议适当调低单文件线程数后重试`
            : `下载请求失败 (HTTP ${status})`
        );
      }

      if (ac.signal.aborted) return;

      if (fs.existsSync(task.partPath)) {
        await fsp.rename(task.partPath, task.targetPath);
      }
      await fsp.rm(task.metaPath, { force: true }).catch(() => {});

      const stat = await fsp.stat(task.targetPath).catch(() => null);
      if (stat) {
        task.totalSize = stat.size;
        task.downloaded = stat.size;
      }
      task.status = 'done';
      task.speed = 0;
      task.eta = 0;
      task.segmentsActive = 0;
      task.finishedAt = Date.now();
      this._scheduleEmit(true);
    } catch (err) {
      if (task.status === 'paused' || task.status === 'canceled') {
        task.speed = 0;
        task.eta = null;
        task.segmentsActive = 0;
        this._scheduleEmit(true);
      } else {
        task.status = 'error';
        task.error = err?.name === 'AbortError' ? '下载已中断' : String(err?.message || err);
        task.speed = 0;
        task.eta = null;
        task.segmentsActive = 0;
        this._scheduleEmit(true);
      }
    } finally {
      task._abort = null;
      this.activeIds.delete(task.id);
      this._pumpQueue();
    }
  }

  _renameUninitializedTask(task, dispName) {
    if (fs.existsSync(task.partPath)) return;
    const renamed = sanitizeFileName(dispName);
    const nextPath = getUniqueTargetPath(task.saveDir, renamed, this._reservedPaths());
    task.fileName = path.basename(nextPath);
    task.targetPath = nextPath;
    task.partPath = nextPath + '.part';
    task.metaPath = nextPath + '.ymmeta.json';
  }

  async _downloadSingleStream(task, finalUrl, effectiveHeaders, existingRes, signal) {
    task.status = 'downloading';
    task.segmentsTotal = 1;
    task.segmentsActive = 1;
    task.edgeIpCount = 1;
    task.downloaded = 0;
    this._scheduleEmit(true);

    let res = existingRes;
    if (!res) {
      const r = await rawGetFollowManual(finalUrl, effectiveHeaders, {}, { signal });
      res = r.res;
      if (r.status < 200 || r.status >= 300) {
        res.resume();
        res.destroy();
        throw new Error(`下载失败 (HTTP ${r.status})`);
      }
      const cl = Number(res.headers['content-length'] || 0);
      if (cl > 0) task.totalSize = cl;
    }

    await fsp.mkdir(task.saveDir, { recursive: true });
    const fh = await fsp.open(task.partPath, 'w');
    const pending = [];
    let pendingBytes = 0;
    let filePos = 0;

    const flush = async () => {
      if (!pendingBytes) return;
      const merged = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending.length = 0;
      pendingBytes = 0;
      await fh.write(merged, 0, merged.length, filePos);
      filePos += merged.length;
    };

    try {
      for await (const chunk of res) {
        if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        pending.push(buf);
        pendingBytes += buf.length;
        task.downloaded += buf.length;
        if (pendingBytes >= WRITE_BUFFER_BYTES) {
          await flush();
        }
      }
      await flush();
    } finally {
      res.destroy();
      await fh.close().catch(() => {});
      task.segmentsActive = 0;
    }
  }

  /**
   * Turbo v2 Sliding Piece Work-Stealing Engine:
   * - Splits file into 2-8 MB sliding pieces pulled sequentially from offset 0 upward (zero NTFS multi-GB zero-fill stall!)
   * - Dedicated raw TCP socket per piece (recaptures CDN burst speed & avoids HTTP/2 or undici pool contention)
   * - DNS IPv4 all-edge round-robin across resolved CDN edge IPs
   * - 512 KB buffered disk writes
   * - Adaptive concurrency backoff on HTTP 429/503/rate-limit drops (never fails on high thread settings!)
   * - Idle/stall watchdog that recycles stuck sockets automatically
   */
  async _downloadSlidingPieces(task, finalUrl, effectiveHeaders, preferredWorkers, chunkBytes, signal) {
    await fsp.mkdir(task.saveDir, { recursive: true });

    const targetHost = new URL(finalUrl).hostname;
    const edgeIps = await resolveAllIpv4(targetHost);
    task.edgeIpCount = Math.max(1, edgeIps.length);
    let ipCursor = 0;
    const nextEdgeIp = () => (edgeIps.length ? edgeIps[ipCursor++ % edgeIps.length] : null);

    // Load resumable piece metadata if compatible
    let pieces = null;
    if (fs.existsSync(task.partPath) && fs.existsSync(task.metaPath)) {
      try {
        const meta = JSON.parse(await fsp.readFile(task.metaPath, 'utf8'));
        if (meta && meta.v === 2 && meta.totalSize === task.totalSize && Array.isArray(meta.pieces) && meta.pieces.length > 0) {
          pieces = meta.pieces.map((p) => ({
            index: p.index,
            start: p.start,
            end: p.end,
            cursor: p.cursor,
            inFlight: false,
            retries: 0,
          }));
        }
      } catch {
        pieces = null;
      }
    }

    if (!pieces) {
      pieces = [];
      let idx = 0;
      for (let start = 0; start < task.totalSize; start += chunkBytes) {
        const end = Math.min(task.totalSize - 1, start + chunkBytes - 1);
        pieces.push({ index: idx++, start, end, cursor: start, inFlight: false, retries: 0 });
      }
      // Create empty .part file WITHOUT multi-GB truncate — pieces download sequentially from 0 upward!
      const fhInit = await fsp.open(task.partPath, 'w');
      await fhInit.close();
    }

    const totalPendingPieces = pieces.filter((p) => p.cursor <= p.end).length;
    let targetConcurrency = Math.max(1, Math.min(preferredWorkers, totalPendingPieces || 1));
    const minAdaptiveConcurrency = Math.min(4, targetConcurrency);
    let lastBackoffTs = 0;

    task.segmentsTotal = targetConcurrency;
    task.downloaded = pieces.reduce((acc, p) => acc + Math.max(0, p.cursor - p.start), 0);
    task._lastSampleBytes = task.downloaded;
    task._lastSampleTs = Date.now();
    task.status = 'downloading';
    this._scheduleEmit(true);

    const saveMeta = async () => {
      if (task.status === 'canceled') return;
      try {
        const compact = pieces.map((p) => ({ index: p.index, start: p.start, end: p.end, cursor: p.cursor }));
        await fsp.writeFile(
          task.metaPath,
          JSON.stringify({ v: 2, totalSize: task.totalSize, chunkBytes, pieces: compact }),
          'utf8'
        );
      } catch {
        // ignore transient write errors
      }
    };
    await saveMeta();

    const metaTimer = setInterval(() => {
      saveMeta();
    }, 1500);

    const fh = await fsp.open(task.partPath, 'r+');
    let activeWorkers = 0;
    let fatalError = null;
    let nextQueueIdx = 0;

    const pickNextPiece = () => {
      // Fast pointer scan first, then wrap-around for retried pieces
      for (let pass = 0; pass < 2; pass++) {
        const from = pass === 0 ? nextQueueIdx : 0;
        const to = pass === 0 ? pieces.length : nextQueueIdx;
        for (let i = from; i < to; i++) {
          const p = pieces[i];
          if (!p.inFlight && p.cursor <= p.end) {
            p.inFlight = true;
            if (pass === 0) nextQueueIdx = i + 1;
            return p;
          }
        }
      }
      return null;
    };

    const backoffConcurrency = (reason) => {
      const now = Date.now();
      if (now - lastBackoffTs < 2500) return;
      lastBackoffTs = now;
      if (targetConcurrency > minAdaptiveConcurrency) {
        targetConcurrency = Math.max(minAdaptiveConcurrency, Math.floor(targetConcurrency * 0.72));
        task.segmentsTotal = targetConcurrency;
        task.rateLimitHint = `网盘并发限制 (${reason})，已自动平滑降为 ${targetConcurrency} 线程`;
        this._scheduleEmit(true);
      }
    };

    const downloadOnePiece = async (piece) => {
      const pinnedIp = nextEdgeIp();
      const rangeVal = `bytes=${piece.cursor}-${piece.end}`;
      const pieceAc = new AbortController();
      const onParentAbort = () => pieceAc.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });

      let lastDataTs = Date.now();
      const stallTimer = setInterval(() => {
        if (Date.now() - lastDataTs > STALL_RECYCLE_MS) {
          pieceAc.abort();
        }
      }, 2000);

      let res = null;
      let req = null;
      const onPieceAbort = () => {
        try { res?.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch {}
        try { req?.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch {}
      };
      pieceAc.signal.addEventListener('abort', onPieceAbort, { once: true });

      const pendingBufs = [];
      let pendingLen = 0;
      let writeOffset = piece.cursor;

      const flushBufs = async () => {
        if (!pendingLen) return;
        const merged = pendingBufs.length === 1 ? pendingBufs[0] : Buffer.concat(pendingBufs, pendingLen);
        pendingBufs.length = 0;
        pendingLen = 0;
        await fh.write(merged, 0, merged.length, writeOffset);
        writeOffset += merged.length;
        piece.cursor = writeOffset;
      };

      try {
        const result = await rawGetFollowManual(
          finalUrl,
          effectiveHeaders,
          { Range: rangeVal },
          { signal: pieceAc.signal, pinnedIp }
        );
        req = result.req;
        res = result.res;
        const status = result.status;

        // Enforce socket-level idle timeout during body streaming so dead sockets never hang!
        res.socket?.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
          try { res.destroy(new Error('分片读取超时')); } catch {}
        });

        if (status === 429 || status === 503 || status === 509) {
          res.resume();
          res.destroy();
          const err = new Error(`HTTP ${status}`);
          err.isRateLimit = true;
          throw err;
        }
        if (status === 403 || status === 401) {
          res.resume();
          res.destroy();
          const err = new Error(`直链被拒或已过期 (HTTP ${status})，点「重新取链并重试」可继续`);
          err.isFatal = true;
          throw err;
        }
        if (status !== 206 && !(status === 200 && piece.start === 0 && piece.end === task.totalSize - 1)) {
          res.resume();
          res.destroy();
          throw new Error(`分片响应异常 (HTTP ${status})`);
        }

        for await (const rawChunk of res) {
          if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (pieceAc.signal.aborted) throw new Error('分片连接卡顿，自动重连');
          lastDataTs = Date.now();

          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          const remaining = piece.end - (writeOffset + pendingLen) + 1;
          if (remaining <= 0) break;

          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          pendingBufs.push(slice);
          pendingLen += slice.length;
          task.downloaded += slice.length;

          if (pendingLen >= WRITE_BUFFER_BYTES) {
            await flushBufs();
          }
        }
        await flushBufs();
      } catch (err) {
        if (pendingLen > 0) {
          task.downloaded = Math.max(0, task.downloaded - pendingLen);
          pendingBufs.length = 0;
          pendingLen = 0;
        }
        throw err;
      } finally {
        clearInterval(stallTimer);
        pieceAc.signal.removeEventListener('abort', onPieceAbort);
        signal.removeEventListener('abort', onParentAbort);
        if (res) res.destroy();
        if (req) req.destroy();
      }
    };

    const workerLoop = async (workerId) => {
      // Stagger worker startup slightly (15ms steps) to avoid SYN flood triggering CDN WAF
      if (workerId > 0) {
        await new Promise((r) => setTimeout(r, Math.min(workerId * 18, 600)));
      }
      while (!signal.aborted && !fatalError) {
        if (workerId >= targetConcurrency) {
          // Adaptive concurrency stepped down below this worker's slot
          break;
        }
        const piece = pickNextPiece();
        if (!piece) break;

        activeWorkers++;
        task.segmentsActive = activeWorkers;
        try {
          await downloadOnePiece(piece);
          if (piece.cursor <= piece.end && !signal.aborted) {
            // Early EOF — re-queue remaining bytes of this piece
            piece.retries++;
            if (piece.retries > 6) {
              throw new Error(`分片 #${piece.index + 1} 多次提前断开，请重试`);
            }
            await new Promise((r) => setTimeout(r, Math.min(2500, 400 * piece.retries)));
          }
        } catch (err) {
          if (signal.aborted || err?.name === 'AbortError') {
            break;
          }
          if (err?.isFatal) {
            fatalError = err;
            break;
          }
          piece.retries++;
          if (err?.isRateLimit || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up/i.test(String(err?.message || ''))) {
            backoffConcurrency(err?.isRateLimit ? err.message : '连接重置');
            await new Promise((r) => setTimeout(r, Math.min(3500, 700 * piece.retries)));
          } else {
            await new Promise((r) => setTimeout(r, Math.min(2500, 500 * piece.retries)));
          }
          if (piece.retries > 8) {
            fatalError = err;
            break;
          }
        } finally {
          piece.inFlight = false;
          activeWorkers--;
          task.segmentsActive = activeWorkers;
        }
      }
    };

    try {
      while (!signal.aborted && !fatalError) {
        const remainingCount = pieces.filter((p) => p.cursor <= p.end).length;
        if (!remainingCount) break;
        const spawnN = Math.max(1, Math.min(targetConcurrency, remainingCount));
        const workers = Array.from({ length: spawnN }, (_, i) => workerLoop(i));
        await Promise.all(workers);
      }
      if (fatalError) throw fatalError;
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });

      // Double-check every single piece completed
      const incomplete = pieces.find((p) => p.cursor <= p.end);
      if (incomplete) {
        throw new Error(`分片 #${incomplete.index + 1} 未完整写入，请点击重试继续`);
      }
    } finally {
      clearInterval(metaTimer);
      await saveMeta();
      await fh.close().catch(() => {});
    }
  }

  pause(id) {
    const t = this.tasks.get(id);
    if (!t) return null;
    if (t.status === 'downloading' || t.status === 'resolving' || t.status === 'queued') {
      t.status = 'paused';
      t.speed = 0;
      t.eta = null;
      t._abort?.abort();
      this._scheduleEmit(true);
    }
    return this._serialize(t);
  }

  resume(id) {
    const t = this.tasks.get(id);
    if (!t) return null;
    if (t.status === 'paused' || t.status === 'error') {
      if (t.status === 'error' && t.sourceMeta) {
        t.url = '';
        t.headers = {};
      }
      t.error = '';
      t.status = 'queued';
      this._scheduleEmit(true);
      this._pumpQueue();
    }
    return this._serialize(t);
  }

  retryWithFreshLink(id) {
    const t = this.tasks.get(id);
    if (!t) return null;
    t._abort?.abort();
    if (t.sourceMeta) {
      t.url = '';
      t.headers = {};
    }
    t.error = '';
    t.status = 'queued';
    this._scheduleEmit(true);
    this._pumpQueue();
    return this._serialize(t);
  }

  async remove(id, { deleteFiles = false } = {}) {
    const t = this.tasks.get(id);
    if (!t) return false;
    t.status = 'canceled';
    t._abort?.abort();
    this.tasks.delete(id);
    this.order = this.order.filter((x) => x !== id);
    await fsp.rm(t.partPath, { force: true }).catch(() => {});
    await fsp.rm(t.metaPath, { force: true }).catch(() => {});
    if (deleteFiles && fs.existsSync(t.targetPath)) {
      await fsp.rm(t.targetPath, { force: true }).catch(() => {});
    }
    this._scheduleEmit(true);
    return true;
  }

  clearFinished() {
    for (const [id, t] of [...this.tasks.entries()]) {
      if (t.status === 'done' || t.status === 'canceled') {
        this.tasks.delete(id);
      }
    }
    this.order = this.order.filter((id) => this.tasks.has(id));
    this._scheduleEmit(true);
    return this.list();
  }
}

export const downloadManager = new DownloadManager();
