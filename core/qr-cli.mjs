#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn, spawnSync } from 'node:child_process';
import { DRIVES, QR_HINTS, QR_SCANNED } from './meta.mjs';
import { exportCreds, loadCredsWithMeta } from './store.mjs';
import { pwdLogin, qrPoll, qrStart } from './upstream-bridge.mjs';
import { renderTerminalQr } from './qrcode.mjs';

const SUPPORTED = DRIVES.filter((d) => d.qr || d.pwdLogin);

function copyToClipboardWindows(text) {
  if (process.platform !== 'win32') return false;
  try {
    const r = spawnSync('clip.exe', [], { input: String(text), encoding: 'utf8' });
    return r.status === 0;
  } catch {
    return false;
  }
}

async function openQrImageFile(imgUrl, drive) {
  const resp = await fetch(imgUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    },
  });
  if (!resp.ok) throw new Error(`下载二维码图片失败 (HTTP ${resp.status})`);
  const buf = Buffer.from(await resp.arrayBuffer());
  const tmpFile = path.join(os.tmpdir(), `ympan-qr-${drive}-${Date.now()}.png`);
  fs.writeFileSync(tmpFile, buf);
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', tmpFile], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  }
  return tmpFile;
}

async function runQrFlow(drive) {
  const info = SUPPORTED.find((d) => d.id === drive);
  if (!info) {
    console.error(`不支持的网盘代号: ${drive}`);
    return;
  }
  console.log(`\n[*] 正在向 ${info.name} 申请登录二维码…`);
  const { data: start } = await qrStart(drive);
  if (!start.ok) {
    console.error(`[!] 生成失败: ${start.error || '未知错误'}`);
    return;
  }

  if (start.qr) {
    console.log('\n' + renderTerminalQr(start.qr) + '\n');
  } else if (start.qrImg) {
    console.log(`[*] ${info.name} 返回的是官方图片二维码，正在自动用图片查看器打开…`);
    try {
      const file = await openQrImageFile(start.qrImg, drive);
      console.log(`[*] 二维码图片路径: ${file}`);
    } catch (err) {
      console.log(`[*] 请在浏览器打开二维码地址: ${start.qrImg} (${err.message})`);
    }
  }
  console.log(`[*] ${QR_HINTS[drive] || '请用对应 App 扫码并确认登录'}`);

  const deadline = Date.now() + 4 * 60 * 1000;
  let lastState = '';
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, drive === 'baidu' ? 700 : 2200));
    const { data: pd } = await qrPoll(drive, start.params || {});
    if (!pd.ok && pd.error) {
      console.error(`\n[!] 登录失败: ${pd.error}`);
      return;
    }
    if (pd.state === 'scanned' && lastState !== 'scanned') {
      lastState = 'scanned';
      console.log(`[+] ${QR_SCANNED[drive] || '已扫码！请在手机上点击「确认登录」…'}`);
    } else if (pd.state === 'expired') {
      console.log('\n[!] 二维码已过期，请重新执行。');
      return;
    } else if (pd.state === 'done') {
      const entries = Object.entries(pd.creds || {});
      console.log(`\n[√] ${info.name} 获取成功，已自动保存到 data/creds.json！\n`);
      for (const [k, v] of entries) {
        console.log(`  ${k}: ${v}`);
      }
      const primaryVal = entries[0]?.[1];
      if (primaryVal && copyToClipboardWindows(primaryVal)) {
        console.log('\n[√] 主凭证已自动复制到系统剪贴板！');
      }
      return;
    }
  }
  console.log('\n[!] 等待超时。');
}

async function main() {
  const directArg = (process.argv[2] || '').trim().toLowerCase();
  if (directArg && SUPPORTED.some((d) => d.id === directArg && d.qr)) {
    await runQrFlow(directArg);
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const store = loadCredsWithMeta();
      console.log('\n================================================');
      console.log('   YM-Pan 独立扫码取 Cookie 命令行工具 (CLI)');
      console.log('================================================');
      SUPPORTED.forEach((d, idx) => {
        const st = store.drives.find((x) => x.id === d.id);
        const flag = st?.ready ? '[已保存]' : '[未配置]';
        const mode = d.qr ? '扫码' : '账密';
        console.log(`  ${String(idx + 1).padStart(2, ' ')}. ${d.name.padEnd(8, '　')} ${flag} (${mode})  [${d.id}]`);
      });
      console.log('   e. 导出全部凭证 (.env / JSON 预览)');
      console.log('   q. 退出');
      console.log('------------------------------------------------');

      const ans = (await rl.question('请输入序号或网盘英文代号: ')).trim().toLowerCase();
      if (!ans || ans === 'q' || ans === 'exit') break;
      if (ans === 'e') {
        console.log('\n' + exportCreds('env').content);
        continue;
      }

      const num = Number(ans);
      const picked =
        Number.isInteger(num) && num >= 1 && num <= SUPPORTED.length
          ? SUPPORTED[num - 1]
          : SUPPORTED.find((d) => d.id === ans);
      if (!picked) {
        console.log('未识别的选项，请重新输入。');
        continue;
      }

      if (picked.pwdLogin) {
        const username = (await rl.question('请输入小飞机账号: ')).trim();
        const password = (await rl.question('请输入小飞机密码: ')).trim();
        const { data } = await pwdLogin('feijipan', username, password);
        if (data.ok && data.state === 'done') {
          console.log('\n[√] 小飞机令牌已保存到 data/creds.json:', data.creds);
          const tok = data.creds?.fjToken;
          if (tok && copyToClipboardWindows(tok)) console.log('[√] 已自动复制到剪贴板！');
        } else {
          console.log('[!] 登录失败:', data.error || '未知错误');
        }
      } else {
        await runQrFlow(picked.id);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('运行出错:', err);
  process.exit(1);
});
