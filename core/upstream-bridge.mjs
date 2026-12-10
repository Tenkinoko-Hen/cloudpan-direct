import { onRequest as qrOnRequest } from '../upstream/qrlogin.js';
import { onRequest as parseOnRequest } from '../upstream/parse.js';
import { applyCredUpdate, loadCreds, mergeCreds } from './store.mjs';

async function callUpstream(handler, { method = 'GET', path = '/', body = null }) {
  const url = `http://127.0.0.1${path}`;
  const init = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (method !== 'GET' && body !== null) {
    init.body = JSON.stringify(body);
  }
  const resp = await handler({ request: new Request(url, init), env: {} });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { ok: false, error: `上游返回非 JSON (${resp.status}): ${text.slice(0, 160)}` };
  }
  return { status: resp.status, data };
}

export async function qrStart(drive) {
  return callUpstream(qrOnRequest, {
    method: 'GET',
    path: `/api/qrlogin?drive=${encodeURIComponent(drive)}&action=start`,
  });
}

export async function qrPoll(drive, params = {}) {
  const res = await callUpstream(qrOnRequest, {
    method: 'POST',
    path: '/api/qrlogin',
    body: { drive, action: 'poll', params },
  });
  if (res.data?.ok && res.data.state === 'done' && res.data.creds) {
    const store = mergeCreds(res.data.creds, { source: 'qr-scan' });
    res.data.savedToLocal = true;
    res.data.credStore = store;
  }
  return res;
}

export async function pwdLogin(drive, username, password) {
  const res = await callUpstream(qrOnRequest, {
    method: 'POST',
    path: '/api/qrlogin',
    body: { drive, action: 'login', username, password },
  });
  if (res.data?.ok && res.data.state === 'done' && res.data.creds) {
    const store = mergeCreds(res.data.creds, { source: 'pwd-login' });
    res.data.savedToLocal = true;
    res.data.credStore = store;
  }
  return res;
}

export async function parseShare(payload = {}) {
  const stored = loadCreds();
  const mergedCred = { ...stored, ...(payload.cred || {}) };
  const body = {
    ...payload,
    cred: mergedCred,
  };
  const res = await callUpstream(parseOnRequest, {
    method: 'POST',
    path: '/api/parse',
    body,
  });
  if (res.data?.ok && res.data.credUpdate) {
    applyCredUpdate(payload.drive, res.data.credUpdate);
    res.data.credAutoUpdated = true;
  }
  return res;
}

export async function parseHealth() {
  return callUpstream(parseOnRequest, {
    method: 'GET',
    path: '/api/parse?action=health',
  });
}
