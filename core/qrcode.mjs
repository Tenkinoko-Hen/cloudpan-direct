import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QR_VENDOR = path.resolve(__dirname, '..', 'public', 'vendor', 'qrcode.js');

let cachedQrcode = null;

export function getQrcodeFactory() {
  if (cachedQrcode) return cachedQrcode;
  const code = fs.readFileSync(QR_VENDOR, 'utf8');
  const mod = { exports: {} };
  const ctx = vm.createContext({ module: mod, exports: mod.exports });
  vm.runInContext(code, ctx);
  const fn = typeof mod.exports === 'function' ? mod.exports : ctx.qrcode;
  if (typeof fn !== 'function') {
    throw new Error('加载 qrcode.js 失败');
  }
  // Ensure UTF-8 support for non-ASCII URLs if ever needed
  fn.stringToBytes = fn.stringToBytesFuncs?.['UTF-8'] || fn.stringToBytes;
  cachedQrcode = fn;
  return fn;
}

export function renderTerminalQr(text) {
  const qrcode = getQrcodeFactory();
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  // cellSize = 1 uses compact Unicode half-blocks (█ ▀ ▄) which scan cleanly in Windows Terminal / PowerShell
  return qr.createASCII(1, 2);
}
