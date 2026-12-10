(() => {
  const $ = (s) => document.querySelector(s);

  const state = {
    drives: [],
    credsDef: [],
    qrHints: {},
    qrScanned: {},
    credStore: { values: {}, meta: {}, drives: [], filePath: '' },
    qrDrive: null,
    qrTimer: null,
    qrLastCredText: '',
    openEditDrives: new Set(),
  };

  let toastTimer = null;
  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
  }

  function refreshIcons() {
    if (window.lucide?.createIcons) window.lucide.createIcons();
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function maskSecret(val) {
    const s = String(val || '');
    if (!s) return '';
    if (s.length <= 18) return s.slice(0, 4) + '••••' + s.slice(-3);
    return s.slice(0, 14) + ' •••••• ' + s.slice(-8);
  }

  function fmtTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch {
      return '';
    }
  }

  async function copyText(text, tip = '已复制到剪贴板') {
    try {
      await navigator.clipboard.writeText(text);
      toast(tip);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(tip);
    }
  }

  async function apiJson(url, opts = {}) {
    const init = {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    const r = await fetch(url, init);
    return r.json();
  }

  function driveById(id) {
    return state.drives.find((d) => d.id === id) || { id, name: id, short: id };
  }

  // Ambient CAD crosshair & scroll progress
  const cadCross = $('#cadCross');
  let rafCross = 0;
  let mx = -100;
  let my = -100;
  window.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType !== 'mouse') return;
      mx = e.clientX;
      my = e.clientY;
      if (!rafCross) {
        rafCross = requestAnimationFrame(() => {
          rafCross = 0;
          cadCross.style.setProperty('--cx', `${mx}px`);
          cadCross.style.setProperty('--cy', `${my}px`);
          cadCross.classList.add('visible');
        });
      }
    },
    { passive: true }
  );
  document.addEventListener('mouseleave', () => cadCross.classList.remove('visible'));
  window.addEventListener(
    'scroll',
    () => {
      $('#topbar').classList.toggle('scrolled', window.scrollY > 12);
      const doc = document.documentElement;
      const max = doc.scrollHeight - doc.clientHeight;
      $('#topProgress').style.width = `${max > 0 ? Math.min(100, (window.scrollY / max) * 100).toFixed(1) : 0}%`;
    },
    { passive: true }
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#qrModal').classList.contains('open')) closeQr();
  });

  function renderCards() {
    $('#credsPathHint').textContent = state.credStore.filePath || 'creds.json';
    const needList = (state.credStore.drives || [])
      .filter((d) => d.needsCred)
      .sort((a, b) => Number(!a.qr) - Number(!b.qr));
    const readyN = needList.filter((d) => d.ready).length;
    $('#readyCountBadge').textContent = `${readyN} / ${needList.length} READY`;

    const grid = $('#credCardsGrid');
    grid.innerHTML = '';
    const values = state.credStore.values || {};

    for (const d of needList) {
      const fields = state.credsDef.filter((c) => c.drive === d.id);
      const primary = fields.find((c) => c.primary) || fields[0];
      const primaryVal = primary ? values[primary.key] || '' : '';
      const isEditing = state.openEditDrives.has(d.id);

      const card = document.createElement('div');
      card.className = `cred-card${d.ready ? ' ready' : ''}${isEditing ? ' editing' : ''}`;

      const srcLabel =
        d.source === 'qr-scan'
          ? '扫码获取'
          : d.source === 'auto-refresh'
          ? '自动续期'
          : d.source === 'pwd-login'
          ? '账密换取'
          : d.source === 'manual'
          ? '手动录入'
          : '';

      card.innerHTML = `
        <div class="cred-card-head">
          <div class="cred-drive-name">
            <span class="dot${d.ready ? ' ready' : ''}"></span>
            <span>${esc(d.name)}</span>
          </div>
          <span class="pill ${d.ready ? 'pill-ok' : ''}">${d.ready ? 'READY' : 'EMPTY'}</span>
        </div>
        <div class="cred-preview mono">${d.ready ? esc(maskSecret(primaryVal)) : '尚未获取凭证'}</div>
        <div class="muted" style="font-size:11.5px;">
          ${d.updatedAt ? `更新于 ${fmtTime(d.updatedAt)}${srcLabel ? ` · ${srcLabel}` : ''}` : d.qr ? '点击「扫码获取」弹出官方二维码' : '官方账密换取令牌'}
        </div>
      `;

      const row = document.createElement('div');
      row.className = 'row';

      if (d.qr) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-inv btn-sm';
        b.innerHTML = `<i data-lucide="qr-code" class="icon-sm"></i><span>${d.ready ? '重新扫码' : '扫码获取'}</span>`;
        b.onclick = () => openQrModal(d.id);
        row.appendChild(b);
      }
      if (d.ready) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-accent-soft btn-sm';
        b.innerHTML = `<i data-lucide="copy" class="icon-sm"></i><span>复制</span>`;
        b.onclick = () => copyText(primaryVal, `${d.name} 凭证已复制`);
        row.appendChild(b);
      }

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-sm';
      btnEdit.textContent = isEditing ? '收起' : '编辑';
      btnEdit.onclick = () => {
        if (state.openEditDrives.has(d.id)) state.openEditDrives.delete(d.id);
        else state.openEditDrives.add(d.id);
        renderCards();
      };
      row.appendChild(btnEdit);

      if (d.ready) {
        const btnClr = document.createElement('button');
        btnClr.type = 'button';
        btnClr.className = 'btn btn-sm';
        btnClr.textContent = '清空';
        btnClr.onclick = async () => {
          const r = await apiJson(`/api/creds?drive=${encodeURIComponent(d.id)}`, { method: 'DELETE' });
          if (r.ok) {
            state.credStore = r.credStore;
            renderCards();
            toast(`已清空 ${d.name} 凭证`);
          }
        };
        row.appendChild(btnClr);
      }
      card.appendChild(row);

      if (d.pwdLogin) {
        const fjBox = document.createElement('div');
        fjBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px dashed var(--hair-strong);';
        fjBox.innerHTML = `
          <input class="input" id="fjUser" type="text" placeholder="小飞机账号（手机号/邮箱/用户名）" />
          <div class="row">
            <div class="f1"><input class="input" id="fjPass" type="password" placeholder="密码（仅用于换令牌，不保存）" /></div>
            <button class="btn btn-inv btn-sm" id="btnFjLogin" type="button">换取令牌</button>
          </div>
        `;
        card.appendChild(fjBox);
        fjBox.querySelector('#btnFjLogin').onclick = async () => {
          const username = fjBox.querySelector('#fjUser').value.trim();
          const password = fjBox.querySelector('#fjPass').value;
          if (!username || !password) return toast('请填写账号和密码');
          const r = await apiJson('/api/qrlogin', {
            method: 'POST',
            body: { drive: 'feijipan', action: 'login', username, password },
          });
          if (!r.ok || r.state !== 'done') return toast(r.error || '登录失败');
          if (r.credStore) state.credStore = r.credStore;
          renderCards();
          toast('小飞机令牌已保存');
        };
      }

      const editBox = document.createElement('div');
      editBox.className = `cred-edit-box${isEditing ? ' open' : ''}`;
      for (const f of fields) {
        const w = document.createElement('div');
        w.innerHTML = `<label class="field-label">${esc(f.label)} (${esc(f.key)})</label>`;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'input mono';
        inp.placeholder = f.ph;
        inp.value = values[f.key] || '';
        inp.dataset.credKey = f.key;
        w.appendChild(inp);
        editBox.appendChild(w);
      }
      const saveRow = document.createElement('div');
      saveRow.className = 'row';
      saveRow.style.justifyContent = 'flex-end';
      const btnSave = document.createElement('button');
      btnSave.type = 'button';
      btnSave.className = 'btn btn-inv btn-xs';
      btnSave.textContent = '保存修改';
      btnSave.onclick = async () => {
        const patch = {};
        editBox.querySelectorAll('input[data-cred-key]').forEach((el) => {
          patch[el.dataset.credKey] = el.value.trim();
        });
        const r = await apiJson('/api/creds', { method: 'POST', body: { patch, source: 'manual' } });
        if (r.ok) {
          state.credStore = r.credStore;
          renderCards();
          toast(`${d.name} 凭证已保存`);
        }
      };
      saveRow.appendChild(btnSave);
      editBox.appendChild(saveRow);
      card.appendChild(editBox);

      grid.appendChild(card);
    }
    refreshIcons();
  }

  function drawQrCanvas(text) {
    const qr = window.qrcode(0, 'M');
    qr.addData(String(text));
    qr.make();
    const n = qr.getModuleCount();
    const cv = $('#qrCanvas');
    const ctx = cv.getContext('2d');
    const size = 224;
    const cell = Math.floor(size / (n + 2));
    const off = Math.floor((size - cell * n) / 2);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#0a0a0a';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
      }
    }
  }

  function stopQr() {
    if (state.qrTimer) {
      clearTimeout(state.qrTimer);
      state.qrTimer = null;
    }
  }

  function setQrPill(text, cls = 'pill-accent') {
    const p = $('#qrStatusPill');
    p.className = `pill ${cls}`;
    p.textContent = text;
  }

  async function openQrModal(drive) {
    stopQr();
    state.qrDrive = drive;
    state.qrLastCredText = '';

    const d = driveById(drive);
    $('#qrModalTitle').textContent = `${d.name} · 扫码获取凭证`;
    $('#qrCanvas').style.display = 'none';
    $('#qrImg').style.display = 'none';
    $('#qrLoadingText').style.display = 'block';
    $('#qrLoadingText').textContent = '正在向官方接口申请二维码…';
    $('#qrResultBox').style.display = 'none';
    $('#qrHintText').textContent = state.qrHints[drive] || `请使用 ${d.name} App 扫一扫并确认登录`;
    setQrPill('正在生成二维码…', 'pill-accent');
    $('#qrModal').classList.add('open');
    refreshIcons();

    let startRes;
    try {
      startRes = await apiJson(`/api/qrlogin?drive=${encodeURIComponent(drive)}&action=start`);
    } catch (err) {
      $('#qrLoadingText').textContent = `网络错误：${err.message}`;
      setQrPill('获取失败', 'pill-bad');
      return;
    }
    if (!startRes.ok) {
      $('#qrLoadingText').textContent = startRes.error || '生成二维码失败';
      setQrPill('获取失败', 'pill-bad');
      return;
    }

    $('#qrLoadingText').style.display = 'none';
    if (startRes.qrImg) {
      const img = $('#qrImg');
      img.src = `/api/qr-img?url=${encodeURIComponent(startRes.qrImg)}`;
      img.onerror = () => {
        img.onerror = null;
        img.src = startRes.qrImg;
      };
      img.style.display = 'block';
    } else if (startRes.qr) {
      drawQrCanvas(startRes.qr);
      $('#qrCanvas').style.display = 'block';
    }
    setQrPill('等待扫码', 'pill-accent');

    const deadline = Date.now() + 4 * 60 * 1000;
    const poll = async () => {
      if (!$('#qrModal').classList.contains('open') || state.qrDrive !== drive) return;
      if (Date.now() > deadline) {
        stopQr();
        setQrPill('二维码已超时', 'pill-warn');
        $('#qrHintText').textContent = '等待超时，点击下方「刷新二维码」重新生成。';
        return;
      }
      try {
        const pd = await apiJson('/api/qrlogin', {
          method: 'POST',
          body: { drive, action: 'poll', params: startRes.params || {} },
        });
        if (!pd.ok && pd.error) {
          stopQr();
          setQrPill('登录失败', 'pill-bad');
          $('#qrHintText').textContent = pd.error;
          return;
        }
        if (pd.state === 'done') {
          stopQr();
          setQrPill('获取成功 · 已保存', 'pill-ok');
          if (pd.credStore) state.credStore = pd.credStore;
          renderCards();
          const primaryVal = Object.values(pd.creds || {}).filter(Boolean)[0] || '';
          state.qrLastCredText = primaryVal;
          $('#qrResultText').textContent = primaryVal;
          $('#qrResultBox').style.display = 'block';
          $('#qrHintText').textContent = `${d.name} 凭证已保存到本机，可直接复制使用。`;
          toast(`${d.name} 凭证获取成功`);
          return;
        }
        if (pd.state === 'expired') {
          stopQr();
          setQrPill('二维码已过期', 'pill-warn');
          $('#qrHintText').textContent = '二维码已过期，请点击「刷新二维码」。';
          return;
        }
        if (pd.state === 'scanned') {
          setQrPill('已扫码 · 请在手机点确认', 'pill-warn');
          $('#qrHintText').textContent = state.qrScanned[drive] || '已扫码！请立刻在手机 App 里点「确认登录」。';
        }
      } catch {
        // continue
      }
      state.qrTimer = setTimeout(poll, drive === 'baidu' ? 700 : 2200);
    };
    state.qrTimer = setTimeout(poll, 800);
  }

  function closeQr() {
    stopQr();
    $('#qrModal').classList.remove('open');
  }

  $('#btnCloseQrModal').onclick = closeQr;
  $('#btnDoneQrModal').onclick = closeQr;
  $('#qrModal').addEventListener('click', (e) => { if (e.target === $('#qrModal')) closeQr(); });
  $('#btnRefreshQr').onclick = () => state.qrDrive && openQrModal(state.qrDrive);
  $('#btnCopyQrResult').onclick = () => state.qrLastCredText && copyText(state.qrLastCredText, '已复制凭证');

  $('#btnExportJson').onclick = () => window.open('/api/creds/export?format=json&download=1', '_blank');
  $('#btnExportEnv').onclick = () => window.open('/api/creds/export?format=env&download=1', '_blank');
  $('#btnExportTxt').onclick = () => window.open('/api/creds/export?format=txt&download=1', '_blank');
  $('#btnCopyYmpanScript').onclick = async () => {
    const txt = await (await fetch('/api/creds/export?format=ympan-script')).text();
    await copyText(txt, '已复制 ym-pan 网页导入脚本');
  };
  $('#btnOpenCredsFile').onclick = () => apiJson('/api/open-explorer', { method: 'POST', body: { target: 'credsFile' } });
  $('#btnClearAll').onclick = async () => {
    if (!confirm('确定清空本机保存的全部网盘凭证吗？')) return;
    const r = await apiJson('/api/creds?drive=all', { method: 'DELETE' });
    if (r.ok) {
      state.credStore = r.credStore;
      renderCards();
      toast('已清空全部凭证');
    }
  };

  async function init() {
    const data = await apiJson('/api/bootstrap');
    if (!data.ok) return toast('初始化失败');
    state.drives = data.drives || [];
    state.credsDef = data.credsDef || [];
    state.qrHints = data.qrHints || {};
    state.qrScanned = data.qrScanned || {};
    state.credStore = data.credStore || state.credStore;
    renderCards();
  }

  init();
})();
