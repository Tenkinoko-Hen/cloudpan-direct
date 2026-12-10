export const DRIVES = [
  { id: 'baidu', name: '百度网盘', short: '百度', tier: 1, qr: true, re: /pan\.baidu\.com/i },
  { id: 'aliyun', name: '阿里云盘', short: '阿里', tier: 1, qr: true, re: /(aliyundrive|alipan)\.com/i },
  { id: 'quark', name: '夸克网盘', short: '夸克', tier: 1, qr: true, re: /pan\.quark\.cn/i },
  { id: 'uc', name: 'UC 网盘', short: 'UC', tier: 1, qr: true, re: /drive\.uc\.cn|fast\.uc\.cn/i },
  { id: 'lanzou', name: '蓝奏云', short: '蓝奏', tier: 1, qr: false, re: /lanzou|ilanzou/i },
  { id: 'cmcc', name: '移动云盘', short: '移动云盘', tier: 2, qr: true, re: /yun\.139\.com/i },
  { id: 'ctyun', name: '天翼云盘', short: '天翼', tier: 2, qr: true, re: /cloud\.189\.cn/i },
  { id: 'feijipan', name: '小飞机网盘', short: '小飞机', tier: 2, qr: false, pwdLogin: true, re: /feijipan\.com/i },
  { id: 'pan123', name: '123 云盘', short: '123', tier: 2, qr: true, re: /123pan\.(com|cn)|123684\.com|123865\.com|123912\.com/i },
  { id: 'xunlei', name: '迅雷云盘', short: '迅雷', tier: 2, qr: true, re: /pan\.xunlei\.com/i },
  { id: 'guangya', name: '光鸭云盘', short: '光鸭', tier: 2, qr: true, re: /guangyapan\.com/i },
];

export const DRIVE_MAP = Object.fromEntries(DRIVES.map((d) => [d.id, d]));

export const CREDS = [
  { drive: 'baidu', key: 'bduss', primary: true, label: '百度 BDUSS', ph: '扫码自动获取，或粘贴 BDUSS 值' },
  { drive: 'baidu', key: 'stoken', primary: false, label: '百度 STOKEN（可空）', ph: '一般不用填' },
  { drive: 'aliyun', key: 'aliAuth', primary: true, label: '阿里 Authorization', ph: 'Bearer …（扫码自动获取）' },
  { drive: 'aliyun', key: 'aliRefresh', primary: false, label: '阿里刷新令牌', ph: '扫码自动保存，解析时自动续期' },
  { drive: 'quark', key: 'quarkCookie', primary: true, label: '夸克 Cookie（整段）', ph: '含 __puus 的整段 Cookie（扫码自动获取）' },
  { drive: 'uc', key: 'ucCookie', primary: true, label: 'UC Cookie（整段）', ph: '整段 Cookie（扫码自动获取）' },
  { drive: 'cmcc', key: 'cmccAuth', primary: true, label: '移动 Authorization', ph: '扫码自动获取' },
  { drive: 'ctyun', key: 'ctCookie', primary: true, label: '天翼 Cookie（整段）', ph: '整段 Cookie（扫码自动获取）' },
  { drive: 'guangya', key: 'gyToken', primary: true, label: '光鸭访问令牌', ph: '扫码自动获取' },
  { drive: 'guangya', key: 'gyRefresh', primary: false, label: '光鸭刷新令牌', ph: '扫码自动保存' },
  { drive: 'pan123', key: 'p123Token', primary: true, label: '123 Authorization', ph: 'Bearer … 或 JWT（扫码自动获取）' },
  { drive: 'xunlei', key: 'xlAuth', primary: true, label: '迅雷 Authorization', ph: 'Bearer …（扫码自动获取）' },
  { drive: 'xunlei', key: 'xlRefresh', primary: false, label: '迅雷刷新令牌', ph: '扫码自动保存，解析时自动续期' },
  { drive: 'xunlei', key: 'xlCaptchaSign', primary: false, label: '迅雷 captcha_sign（可选兜底）', ph: '抓包 captcha/init 请求里的 captcha_sign' },
  { drive: 'xunlei', key: 'xlCaptchaTs', primary: false, label: '迅雷抓包时间戳（可选）', ph: '与 captcha_sign 配套' },
  { drive: 'xunlei', key: 'xlUserId', primary: false, label: '迅雷 user_id（可选）', ph: '与抓包配套，可空' },
  { drive: 'xunlei', key: 'xlDeviceId', primary: false, label: '迅雷设备号', ph: '自动生成并回填，一般不用动' },
  { drive: 'feijipan', key: 'fjToken', primary: true, label: '小飞机 Token', ph: '通过账号密码登录自动获取' },
];

export const CRED_BY_KEY = Object.fromEntries(CREDS.map((c) => [c.key, c]));

export const QR_HINTS = {
  baidu: '用手机「百度网盘」App 扫一扫，扫完在手机上点确认登录',
  aliyun: '用手机「阿里云盘」App 扫一扫，扫完点确认登录',
  quark: '用手机「夸克」App 扫一扫，扫完立刻点确认登录',
  uc: '用手机「UC 浏览器 / UC 网盘」App 扫一扫，扫完点确认登录',
  cmcc: '用手机「中国移动云盘」App 扫一扫，扫完点确认登录',
  ctyun: '用手机「天翼云盘」App 扫一扫，扫完点确认登录',
  guangya: '用手机「光鸭」App 扫一扫，扫完点确认登录',
  pan123: '用「123 云盘」App 扫一扫（或已绑微信时用微信扫），码约 1 分钟过期，扫完立刻确认',
  xunlei: '用手机「迅雷」App 扫一扫，扫完点确认登录（约 2 分钟有效）',
};

export const QR_SCANNED = {
  pan123: '已扫码！请在扫码端点「确认登录」，不要切走',
  xunlei: '已扫码！请在迅雷 App 里点「确认登录」，不要切走',
};

export function detectDrive(text) {
  const s = String(text || '');
  for (const d of DRIVES) {
    if (d.re.test(s)) return d.id;
  }
  return null;
}

export function extractFromText(text) {
  const t = String(text || '');
  const urlM = t.match(/https?:\/\/[^\s，。；、）)】]+/);
  const url = urlM ? urlM[0] : t.trim();
  let pwd = '';
  const pm =
    t.match(/(?:提取码|访问码|密码|pwd|code)[：:\s]*([A-Za-z0-9]{4,8})/i) ||
    url.match(/[?&](?:pwd|code|passcode)=([A-Za-z0-9]+)/i);
  if (pm) pwd = pm[1];
  return { url, pwd };
}

export function childCtx(drive, ctx, file) {
  const c = { ...(ctx || {}), dir: file.id };
  if (drive === 'baidu') c.dir = file.path;
  if (drive === 'pan123') c.dir = String(file.id);
  return c;
}
