import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDS, CRED_BY_KEY, DRIVES } from './meta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.YMPAN_DATA_DIR
  ? path.resolve(process.env.YMPAN_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

const CREDS_FILE = path.join(DATA_DIR, 'creds.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function getDefaultDownloadDir() {
  const userDownloads = path.join(os.homedir(), 'Downloads', 'CloudPanDirect');
  return userDownloads;
}

export function loadConfig() {
  const saved = readJson(CONFIG_FILE, {});
  const cfg = {
    downloadDir: saved.downloadDir || getDefaultDownloadDir(),
    concurrency: Number(saved.concurrency) > 0 ? Math.min(8, Math.max(1, Number(saved.concurrency))) : 3,
    segments: Number(saved.segments) > 0 ? Math.min(64, Math.max(1, Number(saved.segments))) : 24,
    chunkSizeMB: [2, 4, 8].includes(Number(saved.chunkSizeMB)) ? Number(saved.chunkSizeMB) : 4,
    autoDownloadOnClick: saved.autoDownloadOnClick !== false,
    keepFolderStructure: saved.keepFolderStructure !== false,
  };
  return cfg;
}

export function saveConfig(patch = {}) {
  const cur = loadConfig();
  const next = { ...cur };
  if (typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) {
    next.downloadDir = path.resolve(patch.downloadDir.trim());
  }
  if (patch.concurrency !== undefined) {
    const n = Number(patch.concurrency);
    if (Number.isFinite(n)) next.concurrency = Math.min(8, Math.max(1, Math.round(n)));
  }
  if (patch.segments !== undefined) {
    const n = Number(patch.segments);
    if (Number.isFinite(n)) next.segments = Math.min(64, Math.max(1, Math.round(n)));
  }
  if (patch.chunkSizeMB !== undefined) {
    const n = Number(patch.chunkSizeMB);
    if ([2, 4, 8].includes(n)) next.chunkSizeMB = n;
  }
  if (patch.autoDownloadOnClick !== undefined) {
    next.autoDownloadOnClick = Boolean(patch.autoDownloadOnClick);
  }
  if (patch.keepFolderStructure !== undefined) {
    next.keepFolderStructure = Boolean(patch.keepFolderStructure);
  }
  writeJsonAtomic(CONFIG_FILE, next);
  return next;
}

function loadRawCredStore() {
  const raw = readJson(CREDS_FILE, null);
  if (!raw || typeof raw !== 'object') return { values: {}, meta: {} };
  if (!raw.values || typeof raw.values !== 'object') {
    // Legacy flat object compatibility
    return { values: { ...raw }, meta: {} };
  }
  return {
    values: { ...(raw.values || {}) },
    meta: { ...(raw.meta || {}) },
  };
}

export function loadCreds() {
  const { values } = loadRawCredStore();
  const clean = {};
  for (const c of CREDS) {
    const v = values[c.key];
    if (typeof v === 'string' && v.trim()) clean[c.key] = v.trim();
  }
  return clean;
}

export function loadCredsWithMeta() {
  const store = loadRawCredStore();
  const values = loadCreds();
  const drives = DRIVES.map((d) => {
    const fields = CREDS.filter((c) => c.drive === d.id);
    const primary = fields.find((c) => c.primary) || fields[0];
    const filledCount = fields.filter((c) => Boolean(values[c.key])).length;
    const ready = primary ? Boolean(values[primary.key]) : true;
    const meta = store.meta[d.id] || {};
    return {
      id: d.id,
      name: d.name,
      short: d.short,
      qr: Boolean(d.qr),
      pwdLogin: Boolean(d.pwdLogin),
      needsCred: fields.length > 0,
      ready,
      filledCount,
      updatedAt: meta.updatedAt || null,
      source: meta.source || null,
    };
  });
  return { values, meta: store.meta, drives, filePath: CREDS_FILE };
}

export function mergeCreds(patch = {}, { source = 'manual', replaceAll = false } = {}) {
  const store = replaceAll ? { values: {}, meta: {} } : loadRawCredStore();
  const touchedDrives = new Set();
  const now = new Date().toISOString();

  for (const [k, rawVal] of Object.entries(patch || {})) {
    const def = CRED_BY_KEY[k];
    if (!def) continue;
    const val = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (val) {
      store.values[k] = val;
      touchedDrives.add(def.drive);
    } else if (replaceAll || rawVal === '' || rawVal === null) {
      delete store.values[k];
      touchedDrives.add(def.drive);
    }
  }

  for (const drive of touchedDrives) {
    const fields = CREDS.filter((c) => c.drive === drive);
    const anyFilled = fields.some((c) => Boolean(store.values[c.key]));
    if (anyFilled) {
      store.meta[drive] = { updatedAt: now, source };
    } else {
      delete store.meta[drive];
    }
  }

  writeJsonAtomic(CREDS_FILE, store);
  return loadCredsWithMeta();
}

export function clearDriveCreds(driveId) {
  const store = loadRawCredStore();
  if (!driveId || driveId === 'all') {
    writeJsonAtomic(CREDS_FILE, { values: {}, meta: {} });
    return loadCredsWithMeta();
  }
  for (const c of CREDS) {
    if (c.drive === driveId) delete store.values[c.key];
  }
  delete store.meta[driveId];
  writeJsonAtomic(CREDS_FILE, store);
  return loadCredsWithMeta();
}

export function applyCredUpdate(drive, upd) {
  if (!upd || typeof upd !== 'object') return null;
  const patch = {};
  if (upd.fields && typeof upd.fields === 'object') {
    for (const [k, v] of Object.entries(upd.fields)) {
      if (typeof v === 'string' && v.trim()) patch[k] = v.trim();
    }
  }
  if (upd.cookie && (drive === 'quark' || drive === 'uc')) {
    patch[drive === 'quark' ? 'quarkCookie' : 'ucCookie'] = String(upd.cookie).trim();
  }
  if (!Object.keys(patch).length) return null;
  return mergeCreds(patch, { source: 'auto-refresh' });
}

export function exportCreds(format = 'json') {
  const values = loadCreds();
  if (format === 'env') {
    const lines = ['# 云盘直下盒 (CloudPan Direct) 凭证导出', `# 导出时间: ${new Date().toISOString()}`];
    for (const c of CREDS) {
      const v = values[c.key];
      if (!v) continue;
      const envKey = `YMPAN_${c.key.replace(/([A-Z])/g, '_$1').toUpperCase()}`;
      const escaped = v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      lines.push(`${envKey}="${escaped}"`);
    }
    return { contentType: 'text/plain; charset=utf-8', filename: 'cloudpan-creds.env', content: lines.join('\n') + '\n' };
  }
  if (format === 'ympan-script') {
    const lines = [
      '// 在 https://ym-pan-460.pages.dev/ 页面打开 F12 控制台粘贴回车，即可一键导入全部本机扫码拿到的凭证',
      '(() => {',
      `  const creds = ${JSON.stringify(values, null, 2)};`,
      '  for (const [k, v] of Object.entries(creds)) { if (v) localStorage.setItem("ympan_cred_" + k, v); }',
      '  alert("已导入 " + Object.keys(creds).length + " 项凭证，即将刷新页面");',
      '  location.reload();',
      '})();',
    ];
    return { contentType: 'text/javascript; charset=utf-8', filename: 'import-to-ympan.js', content: lines.join('\n') + '\n' };
  }
  if (format === 'txt') {
    const lines = [];
    for (const c of CREDS) {
      const v = values[c.key];
      if (!v) continue;
      lines.push(`[${c.label}] (${c.key})\n${v}\n`);
    }
    return { contentType: 'text/plain; charset=utf-8', filename: 'cloudpan-creds.txt', content: lines.join('\n') || '# 暂无已保存凭证\n' };
  }
  return {
    contentType: 'application/json; charset=utf-8',
    filename: 'cloudpan-creds.json',
    content: JSON.stringify({ exportedAt: new Date().toISOString(), creds: values }, null, 2) + '\n',
  };
}

export function loadHistory() {
  const list = readJson(HISTORY_FILE, []);
  return Array.isArray(list) ? list : [];
}

export function pushHistory(entry) {
  if (!entry || !entry.url) return loadHistory();
  const list = loadHistory().filter((x) => !(x.drive === entry.drive && x.url === entry.url));
  list.unshift({
    drive: entry.drive,
    url: entry.url,
    pwd: entry.pwd || '',
    label: entry.label || entry.url,
    ts: Date.now(),
  });
  const next = list.slice(0, 50);
  writeJsonAtomic(HISTORY_FILE, next);
  return next;
}

export function clearHistory() {
  writeJsonAtomic(HISTORY_FILE, []);
  return [];
}
