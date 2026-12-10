(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];

  const state = {
    tab: 'parse',
    drives: [],
    credsDef: [],
    qrHints: {},
    qrScanned: {},
    credStore: { values: {}, meta: {}, drives: [], filePath: '' },
    config: { downloadDir: '', concurrency: 3, segments: 24, chunkSizeMB: 4, autoDownloadOnClick: true, keepFolderStructure: true },
    history: [],
    downloads: [],
    // Parse / folder browser state
    drive: 'baidu',
    shareUrl: '',
    sharePwd: '',
    ctx: null,
    files: [],
    route: '',
    truncated: false,
    stack: [],
    lastLink: null,
    // QR modal state
    qrDrive: null,
    qrTimer: null,
    qrOnSuccess: null,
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
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtSize(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let x = v;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i++;
    }
    return `${x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2)} ${units[i]}`;
  }

  function fmtSpeed(bps) {
    if (!bps || bps <= 0) return '0 B/s';
    return `${fmtSize(bps)}/s`;
  }

  function fmtEta(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return `${m}m ${s}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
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

  function maskSecret(val) {
    const s = String(val || '');
    if (!s) return '';
    if (s.length <= 18) return s.slice(0, 4) + '••••' + s.slice(-3);
    return s.slice(0, 14) + ' •••••• ' + s.slice(-8);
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

  function driveCredStatus(id) {
    return (state.credStore.drives || []).find((d) => d.id === id) || null;
  }

  function extractFromText(text) {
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

  function detectDrive(text) {
    const s = String(text || '');
    for (const d of state.drives) {
      if (d.pattern && new RegExp(d.pattern, 'i').test(s)) return d.id;
    }
    return null;
  }

  function childCtx(ctx, file) {
    const c = { ...(ctx || {}), dir: file.id };
    if (state.drive === 'baidu') c.dir = file.path;
    if (state.drive === 'pan123') c.dir = String(file.id);
    return c;
  }

  function currentSubdirPath() {
    return state.stack.map((s) => s.name).filter(Boolean).join('/');
  }

  // ==================== Architectural Ambient Interactions ====================
  // 1. Sticky Header scroll state & Top 2px progress bar
  function updateTopProgressBar() {
    const activeDl = state.downloads.filter((t) => t.status === 'downloading' && t.totalSize > 0);
    const bar = $('#topProgress');
    if (activeDl.length) {
      const done = activeDl.reduce((a, t) => a + t.downloaded, 0);
      const tot = activeDl.reduce((a, t) => a + t.totalSize, 0);
      const pct = tot > 0 ? Math.min(100, (done / tot) * 100) : 0;
      bar.style.width = `${pct.toFixed(1)}%`;
    } else {
      const doc = document.documentElement;
      const max = doc.scrollHeight - doc.clientHeight;
      const pct = max > 0 ? Math.min(100, (window.scrollY / max) * 100) : 0;
      bar.style.width = `${pct.toFixed(1)}%`;
    }
  }

  window.addEventListener(
    'scroll',
    () => {
      $('#topbar').classList.toggle('scrolled', window.scrollY > 12);
      updateTopProgressBar();
    },
    { passive: true }
  );

  // 2. Subtle CAD Pointer Crosshair (murphy.red signature, RAF throttled)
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

  // 3. Ctrl+K / Cmd+K quick focus to share URL bar
  function focusShareBar() {
    if (state.tab !== 'parse') switchTab('parse');
    const inp = $('#inShareUrl');
    inp.focus();
    inp.select();
    inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  $('#btnFocusInput').onclick = focusShareBar;
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      focusShareBar();
    } else if (e.key === 'Escape' && $('#qrModal').classList.contains('open')) {
      closeQrModal();
    }
  });

  // ==================== Tab Switching ====================
  function switchTab(tab) {
    state.tab = tab;
    $$('.nav-link').forEach((el) => el.classList.toggle('active', el.dataset.tab === tab));
    $$('.view').forEach((el) => el.classList.toggle('active', el.id === `view-${tab}`));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    refreshIcons();
  }

  $$('.nav-link').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('#brandHome').onclick = () => switchTab('parse');
  $('#btnJumpDownloads').onclick = () => switchTab('downloads');
  $('#btnJumpCookie').onclick = () => switchTab('cookie');
  $('#capGoCookie').onclick = () => switchTab('cookie');
  $('#capGoTurbo').onclick = () => switchTab('downloads');
  $('#capFocusParse').onclick = focusShareBar;

  // ==================== Drive Strip & Quick Cookie Matrix ====================
  function renderDriveBar() {
    const wrap = $('#driveBar');
    wrap.innerHTML = '';
    for (const d of state.drives) {
      const st = driveCredStatus(d.id);
      const needsCred = st ? st.needsCred : d.id !== 'lanzou';
      const ready = st ? st.ready : false;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `drive-btn${d.id === state.drive ? ' active' : ''}`;
      btn.innerHTML =
        (needsCred ? `<span class="dot${ready ? ' ready' : ''}"></span>` : '') +
        `<span>${esc(d.short)}</span>` +
        (d.tier === 2 ? `<span class="exp-tag">EXP</span>` : '');
      btn.onclick = () => {
        state.drive = d.id;
        renderDriveBar();
        updateMissingCredBanner();
      };
      wrap.appendChild(btn);
    }
    updateMissingCredBanner();
    renderCookieMatrix();
    updateNavBadges();
  }

  function renderCookieMatrix() {
    const box = $('#cookieMatrix');
    if (!box) return;
    box.innerHTML = '';
    const qrDrives = (state.credStore.drives || []).filter((d) => d.qr);
    for (const d of qrDrives) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `cm-cell${d.ready ? ' ready' : ''}`;
      b.title = d.ready ? `${d.name} 已配置，点击可重新扫码刷新` : `点击扫码获取 ${d.name} Cookie`;
      b.innerHTML = `<span>${esc(d.short)}</span><span class="dot${d.ready ? ' ready' : ''}"></span>`;
      b.onclick = () => openQrModal(d.id);
      box.appendChild(b);
    }
  }

  function updateMissingCredBanner() {
    const banner = $('#missingCredBanner');
    const st = driveCredStatus(state.drive);
    if (!st || !st.needsCred || st.ready) {
      banner.style.display = 'none';
      return;
    }
    const d = driveById(state.drive);
    const btn = $('#btnInlineQr');
    if (d.qr) {
      $('#missingCredText').textContent = `尚未保存「${d.name}」凭证（解析或取链需要）。扫码后自动落盘本机。`;
      btn.style.display = '';
      btn.innerHTML = `<i data-lucide="qr-code" class="icon-sm"></i><span>扫码获取 ${esc(d.short)} Cookie ↗</span>`;
      btn.onclick = () =>
        openQrModal(d.id, () => {
          if ($('#inShareUrl').value.trim()) parseRootShare();
        });
    } else if (d.pwdLogin) {
      $('#missingCredText').textContent = `尚未登录「${d.name}」，前往凭证库使用账密换取令牌。`;
      btn.style.display = '';
      btn.innerHTML = `<i data-lucide="key-round" class="icon-sm"></i><span>前往登录小飞机 ↗</span>`;
      btn.onclick = () => switchTab('cookie');
    } else {
      banner.style.display = 'none';
      return;
    }
    banner.style.display = 'flex';
    refreshIcons();
  }

  function updateNavBadges() {
    const needList = (state.credStore.drives || []).filter((d) => d.needsCred);
    const readyCount = needList.filter((d) => d.ready).length;
    $('#navCredBadge').textContent = `${readyCount}/${needList.length || 10}`;
    $('#kpiCredBar').style.width = needList.length ? `${Math.round((readyCount / needList.length) * 100)}%` : '0%';

    const activeCount = state.downloads.filter((t) => ['queued', 'resolving', 'downloading'].includes(t.status)).length;
    const badge = $('#navDlBadge');
    badge.textContent = activeCount > 0 ? String(activeCount) : String(state.downloads.length);
    badge.classList.toggle('live', activeCount > 0);
  }

  function setParseFeedback(kind, text) {
    const el = $('#parseFeedback');
    if (!text) {
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }
    const cls = kind === 'err' ? 'callout-err' : kind === 'ok' ? 'callout-ok' : 'callout-info';
    el.className = `callout ${cls}`;
    el.textContent = text;
    el.style.display = 'flex';
  }

  // ==================== Parse & Numbered Directory Explorer ====================
  async function parseRootShare() {
    const raw = $('#inShareUrl').value.trim();
    if (!raw) {
      toast('请先粘贴网盘分享链接');
      return;
    }
    const { url, pwd } = extractFromText(raw);
    const detected = detectDrive(url);
    if (detected) state.drive = detected;
    const usedPwd = $('#inSharePwd').value.trim() || pwd;
    if (usedPwd && !$('#inSharePwd').value.trim()) $('#inSharePwd').value = usedPwd;

    state.shareUrl = url;
    state.sharePwd = usedPwd;
    state.stack = [];
    renderDriveBar();
    setParseFeedback('info', `正在解析 ${driveById(state.drive).name} 分享链接…`);
    $('#browserCard').style.display = 'none';
    $('#linkCard').style.display = 'none';

    const btn = $('#btnParse');
    btn.disabled = true;
    try {
      const res = await apiJson('/api/parse', {
        method: 'POST',
        body: { drive: state.drive, action: 'list', url, pwd: usedPwd },
      });
      if (res.credStore) {
        state.credStore = res.credStore;
        renderDriveBar();
        renderCredCards();
      }
      if (res.history) {
        state.history = res.history;
        renderHistory();
      }
      if (!res.ok) {
        setParseFeedback('err', res.error || '解析失败');
        return;
      }
      $('#capStrip').style.display = 'none';
      if (res.kind === 'link') {
        setParseFeedback('ok', '已解析到单文件直链，可点击立即高速下载或复制');
        showLinkCard(res, null);
        return;
      }
      state.ctx = res.ctx;
      state.files = res.files || [];
      state.route = res.route || '';
      state.truncated = Boolean(res.truncated);
      setParseFeedback('', '');
      renderFileBrowser();
    } catch (err) {
      setParseFeedback('err', `请求失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  function renderFileBrowser() {
    $('#browserCard').style.display = 'block';
    $('#btnBack').style.display = state.stack.length > 0 ? '' : 'none';
    $('#chkAll').checked = false;

    const bc = $('#breadcrumbs');
    bc.innerHTML = '';
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = `crumb-btn${state.stack.length === 0 ? ' current' : ''}`;
    rootBtn.textContent = `${driveById(state.drive).short}根目录`;
    if (state.stack.length > 0) rootBtn.onclick = () => jumpToStackIndex(0);
    bc.appendChild(rootBtn);

    state.stack.forEach((frame, idx) => {
      const sep = document.createElement('span');
      sep.textContent = '/';
      sep.className = 'muted';
      bc.appendChild(sep);

      const b = document.createElement('button');
      b.type = 'button';
      const isLast = idx === state.stack.length - 1;
      b.className = `crumb-btn${isLast ? ' current' : ''}`;
      b.textContent = frame.name;
      if (!isLast) b.onclick = () => jumpToStackIndex(idx + 1);
      bc.appendChild(b);
    });

    const summaryParts = [`${state.files.length} ITEMS`];
    if (state.route) summaryParts.push(state.route);
    if (state.truncated) summaryParts.push('单页上限');
    $('#listSummary').textContent = summaryParts.join(' · ');

    const rowsWrap = $('#fileRows');
    rowsWrap.innerHTML = '';
    if (!state.files.length) {
      rowsWrap.innerHTML = `<div class="empty"><p>这个文件夹是空的</p></div>`;
      refreshIcons();
      return;
    }

    state.files.forEach((f, idx) => {
      const row = document.createElement('div');
      row.className = `srow${f.dir ? ' is-dir' : ''}`;

      const cbBox = document.createElement('div');
      if (!f.dir) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'pick-file';
        cb.dataset.id = String(f.id);
        cbBox.appendChild(cb);
      }

      const numBox = document.createElement('div');
      numBox.className = 'srow-num';
      numBox.textContent = String(idx + 1).padStart(2, '0');

      const nameBox = document.createElement('div');
      nameBox.className = 'srow-name';
      nameBox.innerHTML = `<i data-lucide="${f.dir ? 'folder' : 'file'}" class="icon ${f.dir ? 'folder-icon' : 'file-icon'}"></i><span>${esc(f.name)}</span>`;
      if (f.dir) {
        row.onclick = (e) => {
          if (e.target.closest('button')) return;
          openFolder(f);
        };
      }

      const sizeBox = document.createElement('div');
      sizeBox.className = 'srow-size';
      sizeBox.textContent = f.dir ? 'DIR' : fmtSize(f.size);

      const actBox = document.createElement('div');
      actBox.className = 'srow-actions';

      if (f.dir) {
        const btnOpen = document.createElement('button');
        btnOpen.type = 'button';
        btnOpen.className = 'btn btn-sm';
        btnOpen.innerHTML = `<span>打开</span><span class="mono">→</span>`;
        btnOpen.onclick = (e) => {
          e.stopPropagation();
          openFolder(f);
        };

        const btnDirDl = document.createElement('button');
        btnDirDl.type = 'button';
        btnDirDl.className = 'btn btn-accent-soft btn-sm';
        btnDirDl.title = '递归下载此文件夹内全部文件';
        btnDirDl.innerHTML = `<i data-lucide="folder-down" class="icon-sm"></i><span>下载</span>`;
        btnDirDl.onclick = (e) => {
          e.stopPropagation();
          downloadSpecificFolder(f, btnDirDl);
        };
        actBox.append(btnOpen, btnDirDl);
      } else {
        const btnDl = document.createElement('button');
        btnDl.type = 'button';
        btnDl.className = 'btn btn-inv btn-sm';
        btnDl.innerHTML = `<i data-lucide="download" class="icon-sm"></i><span>下载</span>`;
        btnDl.onclick = () => triggerSingleFileDownload(f, btnDl);

        const btnLink = document.createElement('button');
        btnLink.type = 'button';
        btnLink.className = 'btn btn-sm';
        btnLink.title = '仅查看直链与请求头';
        btnLink.textContent = '直链';
        btnLink.onclick = () => inspectFileLink(f, btnLink);

        actBox.append(btnDl, btnLink);
      }

      row.append(cbBox, numBox, nameBox, sizeBox, actBox);
      rowsWrap.appendChild(row);
    });

    refreshIcons();
  }

  function jumpToStackIndex(targetDepth) {
    if (targetDepth < 0 || targetDepth >= state.stack.length) return;
    const snap = state.stack[targetDepth];
    state.stack = state.stack.slice(0, targetDepth);
    state.ctx = snap.ctx;
    state.files = snap.files;
    state.route = snap.route;
    state.truncated = snap.truncated;
    setParseFeedback('', '');
    renderFileBrowser();
  }

  async function openFolder(folder) {
    state.stack.push({
      name: folder.name,
      ctx: state.ctx,
      files: state.files,
      route: state.route,
      truncated: state.truncated,
    });
    setParseFeedback('info', `正在打开文件夹「${folder.name}」…`);
    try {
      const res = await apiJson('/api/parse', {
        method: 'POST',
        body: {
          drive: state.drive,
          action: 'list',
          url: state.shareUrl,
          pwd: state.sharePwd,
          ctx: childCtx(state.ctx, folder),
        },
      });
      if (res.credStore) {
        state.credStore = res.credStore;
        renderDriveBar();
        renderCredCards();
      }
      if (!res.ok) {
        state.stack.pop();
        setParseFeedback('err', res.error || '打开文件夹失败');
        return;
      }
      state.ctx = res.ctx;
      state.files = res.files || [];
      state.route = res.route || '';
      state.truncated = Boolean(res.truncated);
      setParseFeedback('', '');
      renderFileBrowser();
    } catch (err) {
      state.stack.pop();
      setParseFeedback('err', `打开文件夹失败：${err.message}`);
    }
  }

  $('#btnBack').onclick = () => state.stack.length && jumpToStackIndex(state.stack.length - 1);
  $('#chkAll').onchange = (e) => $$('.pick-file').forEach((cb) => { cb.checked = e.target.checked; });

  async function triggerSingleFileDownload(file, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await apiJson('/api/parse', {
        method: 'POST',
        body: { drive: state.drive, action: 'download', ctx: state.ctx, file },
      });
      if (res.credStore) {
        state.credStore = res.credStore;
        renderDriveBar();
        renderCredCards();
      }
      if (!res.ok || !res.url) {
        setParseFeedback('err', res.error || '取链失败');
        return;
      }
      const dlRes = await apiJson('/api/downloads', {
        method: 'POST',
        body: {
          drive: state.drive,
          fileName: res.name || file.name,
          subdir: currentSubdirPath(),
          url: res.url,
          headers: res.headers || {},
          expectedSize: file.size || 0,
          note: res.note || '',
          sourceMeta: { drive: state.drive, ctx: state.ctx, file },
        },
      });
      if (!dlRes.ok) {
        setParseFeedback('err', dlRes.error || '加入下载队列失败');
        return;
      }
      setParseFeedback('', '');
      toast(`已开始 Turbo 下载：${res.name || file.name}`);
    } catch (err) {
      setParseFeedback('err', `下载启动失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function inspectFileLink(file, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await apiJson('/api/parse', {
        method: 'POST',
        body: { drive: state.drive, action: 'download', ctx: state.ctx, file },
      });
      if (res.credStore) {
        state.credStore = res.credStore;
        renderDriveBar();
        renderCredCards();
      }
      if (!res.ok) {
        setParseFeedback('err', res.error || '取链失败');
        return;
      }
      setParseFeedback('', '');
      showLinkCard(res, file);
    } catch (err) {
      setParseFeedback('err', `取链失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function showLinkCard(res, file) {
    state.lastLink = { ...res, _file: file, _ctx: state.ctx, _drive: state.drive };
    $('#linkFileName').textContent = res.name || file?.name || '直链详情';
    $('#linkUrlBox').textContent = res.url || '';
    const h = res.headers || {};
    const lines = Object.entries(h).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
    const hb = $('#linkHeadersBox');
    if (lines.length) {
      hb.style.display = 'block';
      hb.textContent = '附带请求头（本机自动下载会自动注入）：\n' + lines.join('\n');
    } else {
      hb.style.display = 'none';
    }
    $('#linkNoteText').textContent = res.note || '';
    $('#batchLinksOut').innerHTML = '';
    $('#linkCard').style.display = 'block';
    $('#linkCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  $('#btnCloseLinkCard').onclick = () => { $('#linkCard').style.display = 'none'; };

  $('#btnDirectDownloadNow').onclick = async () => {
    const r = state.lastLink;
    if (!r || !r.url) return;
    const dlRes = await apiJson('/api/downloads', {
      method: 'POST',
      body: {
        drive: r._drive || state.drive,
        fileName: r.name || r._file?.name || 'download.bin',
        subdir: currentSubdirPath(),
        url: r.url,
        headers: r.headers || {},
        expectedSize: r._file?.size || 0,
        note: r.note || '',
        sourceMeta: r._file ? { drive: r._drive || state.drive, ctx: r._ctx, file: r._file } : null,
      },
    });
    if (dlRes.ok) toast(`已加入 Turbo 下载队列：${r.name || r._file?.name || '文件'}`);
    else toast(dlRes.error || '加入下载失败');
  };

  function ariaCmd(res) {
    const h = res.headers || {};
    let c = `aria2c -x 16 -s 16 --check-certificate=false`;
    if (h['User-Agent']) c += ` --user-agent="${h['User-Agent']}"`;
    if (h['Cookie']) c += ` --header="Cookie: ${h['Cookie']}"`;
    if (h['Referer']) c += ` --referer="${h['Referer']}"`;
    c += ` "${res.url}"`;
    return c;
  }

  function curlCmd(res) {
    const h = res.headers || {};
    let c = `curl -L --retry 3 -C -`;
    if (res.name) c += ` -o "${String(res.name).replace(/"/g, '')}"`;
    for (const [k, v] of Object.entries(h)) {
      if (v) c += ` -H "${k}: ${String(v).replace(/"/g, '')}"`;
    }
    c += ` "${res.url}"`;
    return c;
  }

  $('#btnCopyLink').onclick = () => state.lastLink && copyText(state.lastLink.url, '直链已复制');
  $('#btnCopyAria').onclick = () => state.lastLink && copyText(ariaCmd(state.lastLink), 'aria2 命令已复制');
  $('#btnCopyCurl').onclick = () => state.lastLink && copyText(curlCmd(state.lastLink), 'cURL 命令已复制');

  $('#btnBatchDownload').onclick = async () => {
    const ids = $$('.pick-file:checked').map((x) => x.dataset.id);
    if (!ids.length) return toast('请先勾选要下载的文件');
    const picked = state.files.filter((f) => !f.dir && ids.includes(String(f.id)));
    const subdir = currentSubdirPath();
    const items = picked.map((file) => ({
      drive: state.drive,
      fileName: file.name,
      subdir,
      expectedSize: file.size || 0,
      sourceMeta: { drive: state.drive, ctx: state.ctx, file },
    }));
    const dlRes = await apiJson('/api/downloads', { method: 'POST', body: { items } });
    if (dlRes.ok) toast(`已将 ${items.length} 个文件加入下载队列`);
    else setParseFeedback('err', dlRes.error || '批量加入失败');
  };

  $('#btnBatchLinks').onclick = async () => {
    const ids = $$('.pick-file:checked').map((x) => x.dataset.id);
    if (!ids.length) return toast('请先勾选文件');
    const picked = state.files.filter((f) => !f.dir && ids.includes(String(f.id)));
    const out = $('#batchLinksOut');
    $('#linkCard').style.display = 'block';
    $('#linkFileName').textContent = `批量取链（共 ${picked.length} 项）`;
    $('#linkUrlBox').textContent = '正在逐个取链…';
    $('#linkHeadersBox').style.display = 'none';
    $('#linkNoteText').textContent = '';
    out.innerHTML = '';

    const urls = [];
    for (const f of picked) {
      try {
        const res = await apiJson('/api/parse', {
          method: 'POST',
          body: { drive: state.drive, action: 'download', ctx: state.ctx, file: f },
        });
        if (res.ok && res.url) {
          urls.push(res.url);
          out.innerHTML += `<div class="code-box mono" style="margin-top:6px;"><strong>${esc(f.name)}</strong><br/>${esc(res.url)}</div>`;
        } else {
          out.innerHTML += `<div class="code-box mono" style="margin-top:6px;color:var(--bad);"><strong>${esc(f.name)}</strong>：${esc(res.error || '失败')}</div>`;
        }
      } catch (err) {
        out.innerHTML += `<div class="code-box mono" style="margin-top:6px;color:var(--bad);"><strong>${esc(f.name)}</strong>：${esc(err.message)}</div>`;
      }
    }
    $('#linkUrlBox').textContent = urls.join('\n') || '未取到直链';
    state.lastLink = { url: urls.join('\n'), headers: {}, name: 'batch.txt' };
  };

  $('#btnRecursiveDownload').onclick = async () => {
    if (!state.files.length) return;
    const btn = $('#btnRecursiveDownload');
    btn.disabled = true;
    setParseFeedback('info', '正在扫描子文件夹目录树（最多 5 层 / 200 文件）…');
    try {
      const res = await apiJson('/api/parse/recursive', {
        method: 'POST',
        body: {
          drive: state.drive,
          url: state.shareUrl,
          pwd: state.sharePwd,
          ctx: state.ctx,
          files: state.files,
          baseSubdir: currentSubdirPath(),
        },
      });
      if (!res.ok || !res.items?.length) {
        setParseFeedback('err', res.error || '未在该目录树中找到可下载的文件');
        return;
      }
      const dlItems = res.items.map((it) => ({
        drive: state.drive,
        fileName: it.file.name,
        subdir: it.subdir,
        expectedSize: it.file.size || 0,
        sourceMeta: { drive: state.drive, ctx: it.ctx, file: it.file },
      }));
      const dlRes = await apiJson('/api/downloads', { method: 'POST', body: { items: dlItems } });
      if (dlRes.ok) {
        const failMsg = res.failedDirs?.length ? `（${res.failedDirs.length} 个子文件夹打开失败）` : '';
        setParseFeedback('ok', `已递归加入 ${dlItems.length} 个文件，按原目录结构保存${failMsg}`);
        toast(`已开始递归下载 ${dlItems.length} 个文件`);
      }
    } catch (err) {
      setParseFeedback('err', `递归下载失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  };

  async function downloadSpecificFolder(folder, btn) {
    if (btn) btn.disabled = true;
    setParseFeedback('info', `正在扫描文件夹「${folder.name}」…`);
    try {
      const res = await apiJson('/api/parse/recursive', {
        method: 'POST',
        body: {
          drive: state.drive,
          url: state.shareUrl,
          pwd: state.sharePwd,
          ctx: state.ctx,
          files: [folder],
          baseSubdir: currentSubdirPath(),
        },
      });
      if (!res.ok || !res.items?.length) {
        setParseFeedback('err', res.error || `文件夹「${folder.name}」内没有找到文件`);
        return;
      }
      const dlItems = res.items.map((it) => ({
        drive: state.drive,
        fileName: it.file.name,
        subdir: it.subdir,
        expectedSize: it.file.size || 0,
        sourceMeta: { drive: state.drive, ctx: it.ctx, file: it.file },
      }));
      const dlRes = await apiJson('/api/downloads', { method: 'POST', body: { items: dlItems } });
      if (dlRes.ok) {
        setParseFeedback('ok', `已将「${folder.name}」下共 ${dlItems.length} 个文件加入下载队列`);
        toast(`开始下载文件夹「${folder.name}」`);
      }
    } catch (err) {
      setParseFeedback('err', `扫描失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('#inShareUrl').addEventListener('input', (e) => {
    const { pwd } = extractFromText(e.target.value);
    const detected = detectDrive(e.target.value);
    if (detected && detected !== state.drive) {
      state.drive = detected;
      renderDriveBar();
    }
    if (pwd && !$('#inSharePwd').value.trim()) $('#inSharePwd').value = pwd;
  });
  $('#inShareUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') parseRootShare(); });
  $('#inSharePwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') parseRootShare(); });
  $('#btnParse').onclick = parseRootShare;

  // ==================== History ====================
  function renderHistory() {
    const card = $('#historyCard');
    const list = $('#historyList');
    if (!state.history.length) {
      card.style.display = 'none';
      return;
    }
    card.style.display = 'block';
    list.innerHTML = '';
    for (const h of state.history.slice(0, 14)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-xs';
      b.textContent = `${driveById(h.drive).short} · ${(h.label || h.url).slice(0, 34)}`;
      b.title = h.url;
      b.onclick = () => {
        state.drive = h.drive;
        $('#inShareUrl').value = h.url;
        $('#inSharePwd').value = h.pwd || '';
        renderDriveBar();
        parseRootShare();
      };
      list.appendChild(b);
    }
  }

  $('#btnClearHistory').onclick = async () => {
    const r = await apiJson('/api/history', { method: 'DELETE' });
    if (r.ok) {
      state.history = [];
      renderHistory();
      toast('历史已清空');
    }
  };

  // ==================== Live Sticky Dock & Download Manager (SSE) ====================
  function statusPillHtml(t) {
    if (t.status === 'downloading') {
      const nodes = t.edgeIpCount > 1 ? ` · ${t.edgeIpCount}节点` : '';
      return `<span class="pill pill-accent">${t.segmentsActive}/${t.segmentsTotal}线程${nodes}</span>`;
    }
    if (t.status === 'resolving') return `<span class="pill pill-accent">连接/取链</span>`;
    if (t.status === 'queued') return `<span class="pill">排队中</span>`;
    if (t.status === 'paused') return `<span class="pill pill-warn">已暂停</span>`;
    if (t.status === 'done') return `<span class="pill pill-ok">已完成</span>`;
    if (t.status === 'error') return `<span class="pill pill-bad">失败</span>`;
    return `<span class="pill">${esc(t.status)}</span>`;
  }

  function renderDockTelemetry() {
    const active = state.downloads.filter((t) => ['queued', 'resolving', 'downloading'].includes(t.status));
    const totalBps = state.downloads
      .filter((t) => t.status === 'downloading')
      .reduce((acc, t) => acc + (t.speed || 0), 0);

    if (totalBps >= 1024 * 1024) {
      $('#kpiSpeed').textContent = (totalBps / (1024 * 1024)).toFixed(2);
      $('#kpiSpeedUnit').textContent = 'MB/S 实时总速';
    } else if (totalBps > 0) {
      $('#kpiSpeed').textContent = Math.round(totalBps / 1024).toString();
      $('#kpiSpeedUnit').textContent = 'KB/S 实时总速';
    } else {
      $('#kpiSpeed').textContent = '0.0';
      $('#kpiSpeedUnit').textContent = 'MB/S 实时总速';
    }
    const speedBarPct = Math.min(100, (totalBps / (15 * 1024 * 1024)) * 100);
    $('#kpiSpeedBar').style.width = `${totalBps > 0 ? Math.max(6, speedBarPct) : 0}%`;

    $('#kpiActive').textContent = String(active.length);
    $('#kpiActiveSub').textContent = `活跃任务 / 共 ${state.downloads.length}`;
    $('#dockTaskCount').textContent = `${state.downloads.length} TASKS`;

    const dockList = $('#dockTaskList');
    if (!state.downloads.length) {
      dockList.innerHTML = `<div class="muted" style="padding: 12px 2px; font-size:12px;">暂无任务。在左侧粘贴分享链接并点「下载」，这里将实时显示多线程速度与进度。</div>`;
      return;
    }

    dockList.innerHTML = state.downloads
      .slice(0, 5)
      .map((t) => {
        const actBtn =
          t.status === 'done'
            ? `<button class="btn btn-ok btn-xs" data-dl-act="open" data-id="${esc(t.id)}" type="button">打开文件夹 ↗</button>`
            : t.status === 'error'
            ? `<button class="btn btn-accent-soft btn-xs" data-dl-act="retry" data-id="${esc(t.id)}" type="button">重试</button>`
            : t.status === 'paused'
            ? `<button class="btn btn-accent-soft btn-xs" data-dl-act="resume" data-id="${esc(t.id)}" type="button">继续</button>`
            : `<button class="btn btn-xs" data-dl-act="pause" data-id="${esc(t.id)}" type="button">暂停</button>`;

        const leftInfo =
          t.status === 'downloading'
            ? `${fmtSpeed(t.speed)} · ${t.progress}%`
            : t.status === 'done'
            ? `${fmtSize(t.totalSize)} · 已落盘`
            : t.status === 'error'
            ? '失败'
            : `${t.progress}%`;
        const rightInfo =
          t.status === 'downloading' ? `ETA ${fmtEta(t.eta)}` : fmtSize(t.downloaded);

        return `
          <div class="dock-task ${esc(t.status)}">
            <div class="row" style="justify-content:space-between;align-items:flex-start;gap:6px;">
              <div class="dock-task-name">${esc(t.fileName)}</div>
              ${actBtn}
            </div>
            <div class="dock-task-meta">
              <span style="${t.status === 'downloading' ? 'color:var(--accent);font-weight:700;' : ''}">${esc(leftInfo)}</span>
              <span>${esc(rightInfo)}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${esc(t.status)}" style="width:${t.progress || 0}%;"></div>
            </div>
            ${t.rateLimitHint ? `<div class="muted" style="margin-top:4px;font-size:11px;color:var(--warn);">${esc(t.rateLimitHint)}</div>` : ''}
          </div>`;
      })
      .join('');
  }

  function renderDownloadManager() {
    updateNavBadges();
    renderDockTelemetry();
    updateTopProgressBar();

    const list = $('#taskList');
    if (!state.downloads.length) {
      list.innerHTML = `
        <div class="empty">
          <i data-lucide="inbox" class="icon" style="width:30px;height:30px;"></i>
          <p>下载队列为空。在「解析下载」页点击任意文件即可触发 Turbo v2 多线程自动下载。</p>
        </div>`;
      refreshIcons();
      return;
    }

    list.innerHTML = state.downloads
      .map((t) => {
        const dn = t.drive ? driveById(t.drive).short : '';
        const btns = [];
        if (['downloading', 'resolving', 'queued'].includes(t.status)) {
          btns.push(`<button class="btn btn-sm" data-dl-act="pause" data-id="${esc(t.id)}" type="button">暂停</button>`);
        }
        if (t.status === 'paused') {
          btns.push(`<button class="btn btn-inv btn-sm" data-dl-act="resume" data-id="${esc(t.id)}" type="button">继续下载</button>`);
        }
        if (t.status === 'error') {
          btns.push(`<button class="btn btn-accent btn-sm" data-dl-act="retry" data-id="${esc(t.id)}" type="button">重新取链并重试</button>`);
        }
        if (t.status === 'done') {
          btns.push(`<button class="btn btn-ok btn-sm" data-dl-act="open" data-id="${esc(t.id)}" type="button"><i data-lucide="folder-open" class="icon-sm"></i><span>打开所在文件夹 ↗</span></button>`);
        } else {
          btns.push(`<button class="btn btn-sm" data-dl-act="open" data-id="${esc(t.id)}" type="button">目录</button>`);
        }
        btns.push(`<button class="btn btn-sm" data-dl-act="remove" data-id="${esc(t.id)}" type="button">移除</button>`);

        const stats = [];
        if (dn) stats.push(esc(dn));
        if (t.subdir) stats.push(esc(t.subdir));
        if (t.chunkMB && t.supportsRange) stats.push(`${t.chunkMB}MB滑窗`);
        if (t.totalSize > 0) stats.push(`${fmtSize(t.downloaded)} / ${fmtSize(t.totalSize)} (${t.progress}%)`);
        else if (t.downloaded > 0) stats.push(fmtSize(t.downloaded));
        if (t.status === 'downloading') {
          stats.push(`<span style="color:var(--accent);font-weight:700;">${fmtSpeed(t.speed)}</span>`);
          stats.push(`ETA ${fmtEta(t.eta)}`);
        }

        return `
          <div class="task-card ${esc(t.status)}">
            <div class="task-top">
              <div>
                <div class="task-name">
                  <span>${esc(t.fileName)}</span>
                  ${statusPillHtml(t)}
                </div>
                <div class="task-meta">${stats.join(' · ')}</div>
              </div>
              <div class="row">${btns.join('')}</div>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${esc(t.status)}" style="width:${t.progress || 0}%;"></div>
            </div>
            ${t.rateLimitHint ? `<div class="callout callout-warn" style="margin-top:8px;padding:6px 10px;font-size:12px;">${esc(t.rateLimitHint)}</div>` : ''}
            ${t.error ? `<div class="callout callout-err" style="margin-top:8px;padding:7px 10px;font-size:12px;">${esc(t.error)}</div>` : ''}
          </div>`;
      })
      .join('');

    refreshIcons();
  }

  async function handleDownloadAction(act, id) {
    if (!id) return;
    if (act === 'pause') await apiJson(`/api/downloads/${encodeURIComponent(id)}/pause`, { method: 'POST' });
    else if (act === 'resume') await apiJson(`/api/downloads/${encodeURIComponent(id)}/resume`, { method: 'POST' });
    else if (act === 'retry') {
      await apiJson(`/api/downloads/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      toast('正在重新取链并恢复下载…');
    } else if (act === 'open') {
      await apiJson(`/api/downloads/${encodeURIComponent(id)}/open`, { method: 'POST' });
    } else if (act === 'remove') {
      await apiJson(`/api/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dl-act]');
    if (!btn) return;
    handleDownloadAction(btn.dataset.dlAct, btn.dataset.id);
  });

  $('#btnClearFinished').onclick = async () => {
    const r = await apiJson('/api/downloads/clear-finished', { method: 'POST' });
    if (r.ok) toast('已清理完成任务');
  };

  let sseDisconnected = false;
  function connectDownloadStream() {
    const es = new EventSource('/api/downloads/events');
    es.onopen = () => {
      if (sseDisconnected) {
        sseDisconnected = false;
        toast('已重新连接到本地下载服务');
      }
    };
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (Array.isArray(payload.tasks)) {
          state.downloads = payload.tasks;
          renderDownloadManager();
        }
      } catch {
        // ignore
      }
    };
    es.onerror = () => {
      es.close();
      if (!sseDisconnected) {
        sseDisconnected = true;
        // Clear frozen stale speed values so UI never looks misleadingly stuck at old MB/s
        for (const t of state.downloads) {
          if (t.status === 'downloading') {
            t.speed = 0;
            t.rateLimitHint = '与本地后台服务断开连接，正在重连（若程序已关闭或更新，请重新打开云盘直下盒.exe）';
          }
        }
        renderDownloadManager();
        toast('本地后台服务已断开，正在尝试重连…');
      }
      setTimeout(connectDownloadStream, 2500);
    };
  }

  // Config sync across both Dock and Download Manager
  function syncConfigInputs() {
    $('#inDownloadDir').value = state.config.downloadDir || '';
    const seg = String(state.config.segments || 24);
    const chk = String(state.config.chunkSizeMB || 4);
    $('#selSegments').value = seg;
    $('#dockSegments').value = seg;
    $('#selChunkMB').value = chk;
    $('#dockChunkMB').value = chk;
    $('#selConcurrency').value = String(state.config.concurrency || 3);
  }

  async function updateConfigPatch(patch, tip) {
    const r = await apiJson('/api/config', { method: 'POST', body: patch });
    if (r.ok) {
      state.config = r.config;
      syncConfigInputs();
      if (tip) toast(tip);
    }
  }

  $('#btnSaveDir').onclick = () => {
    const dir = $('#inDownloadDir').value.trim();
    if (!dir) return toast('请输入有效目录路径');
    updateConfigPatch({ downloadDir: dir }, '下载保存目录已更新');
  };

  $('#btnPickFolder').onclick = async () => {
    const btn = $('#btnPickFolder');
    btn.disabled = true;
    try {
      const r = await apiJson('/api/pick-folder', { method: 'POST' });
      if (r.ok && !r.canceled && r.config) {
        state.config = r.config;
        syncConfigInputs();
        toast(`下载目录已设为：${r.path}`);
      }
    } finally {
      btn.disabled = false;
    }
  };

  $('#selSegments').onchange = (e) => updateConfigPatch({ segments: Number(e.target.value) }, `单文件线程已设为 ${e.target.value}`);
  $('#dockSegments').onchange = (e) => updateConfigPatch({ segments: Number(e.target.value) }, `单文件线程已设为 ${e.target.value}（暂停后继续可立即生效）`);
  $('#selChunkMB').onchange = (e) => updateConfigPatch({ chunkSizeMB: Number(e.target.value) }, `滑窗分片已设为 ${e.target.value} MB`);
  $('#dockChunkMB').onchange = (e) => updateConfigPatch({ chunkSizeMB: Number(e.target.value) }, `滑窗分片已设为 ${e.target.value} MB`);
  $('#selConcurrency').onchange = (e) => updateConfigPatch({ concurrency: Number(e.target.value) }, `同时下载数已设为 ${e.target.value}`);

  async function openDownloadDir() {
    await apiJson('/api/open-explorer', { method: 'POST', body: { target: 'downloadDir' } });
  }
  $('#btnTopOpenDir').onclick = openDownloadDir;
  $('#btnOpenDownloadDir').onclick = openDownloadDir;

  // ==================== View 3: Cookie Vault ====================
  function renderCredCards() {
    $('#credsPathHint').textContent = state.credStore.filePath || 'creds.json';
    const grid = $('#credCardsGrid');
    grid.innerHTML = '';

    const values = state.credStore.values || {};
    const ordered = [...(state.credStore.drives || [])]
      .filter((d) => d.needsCred)
      .sort((a, b) => Number(!a.qr) - Number(!b.qr));
    for (const d of ordered) {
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
          ${d.updatedAt ? `更新于 ${fmtTime(d.updatedAt)}${srcLabel ? ` · ${srcLabel}` : ''}` : d.qr ? '支持 App 官方扫码一键获取' : '官方接口账密换取令牌'}
        </div>
      `;

      const actionRow = document.createElement('div');
      actionRow.className = 'row';

      if (d.qr) {
        const btnQr = document.createElement('button');
        btnQr.type = 'button';
        btnQr.className = 'btn btn-inv btn-sm';
        btnQr.innerHTML = `<i data-lucide="qr-code" class="icon-sm"></i><span>${d.ready ? '重新扫码' : '扫码获取'}</span>`;
        btnQr.onclick = () => openQrModal(d.id);
        actionRow.appendChild(btnQr);
      }

      if (d.ready) {
        const btnCopy = document.createElement('button');
        btnCopy.type = 'button';
        btnCopy.className = 'btn btn-accent-soft btn-sm';
        btnCopy.innerHTML = `<i data-lucide="copy" class="icon-sm"></i><span>复制</span>`;
        btnCopy.onclick = () => copyText(primaryVal, `${d.name}凭证已复制`);
        actionRow.appendChild(btnCopy);
      }

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-sm';
      btnEdit.textContent = isEditing ? '收起' : '编辑';
      btnEdit.onclick = () => {
        if (state.openEditDrives.has(d.id)) state.openEditDrives.delete(d.id);
        else state.openEditDrives.add(d.id);
        renderCredCards();
      };
      actionRow.appendChild(btnEdit);

      if (d.ready) {
        const btnClr = document.createElement('button');
        btnClr.type = 'button';
        btnClr.className = 'btn btn-sm';
        btnClr.textContent = '清空';
        btnClr.onclick = async () => {
          const r = await apiJson(`/api/creds?drive=${encodeURIComponent(d.id)}`, { method: 'DELETE' });
          if (r.ok) {
            state.credStore = r.credStore;
            renderDriveBar();
            renderCredCards();
            toast(`已清空 ${d.name} 凭证`);
          }
        };
        actionRow.appendChild(btnClr);
      }
      card.appendChild(actionRow);

      if (d.pwdLogin) {
        const fjBox = document.createElement('div');
        fjBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px dashed var(--hair-strong);';
        fjBox.innerHTML = `
          <input class="input" id="fjUser" type="text" placeholder="小飞机账号（手机号/邮箱/用户名）" />
          <div class="row">
            <div class="f1"><input class="input" id="fjPass" type="password" placeholder="密码（仅换令牌，不保存）" /></div>
            <button class="btn btn-inv btn-sm" id="btnFjLogin" type="button">换取令牌</button>
          </div>
        `;
        card.appendChild(fjBox);
        fjBox.querySelector('#btnFjLogin').onclick = async () => {
          const username = fjBox.querySelector('#fjUser').value.trim();
          const password = fjBox.querySelector('#fjPass').value;
          if (!username || !password) return toast('请填写小飞机账号和密码');
          const r = await apiJson('/api/qrlogin', {
            method: 'POST',
            body: { drive: 'feijipan', action: 'login', username, password },
          });
          if (!r.ok || r.state !== 'done') return toast(r.error || '登录失败');
          if (r.credStore) state.credStore = r.credStore;
          renderDriveBar();
          renderCredCards();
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
          renderDriveBar();
          renderCredCards();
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

  $('#btnExportJson').onclick = () => window.open('/api/creds/export?format=json&download=1', '_blank');
  $('#btnExportEnv').onclick = () => window.open('/api/creds/export?format=env&download=1', '_blank');
  $('#btnCopyYmpanScript').onclick = async () => {
    const txt = await (await fetch('/api/creds/export?format=ympan-script')).text();
    await copyText(txt, '已复制 ym-pan 网页导入脚本');
  };
  $('#btnOpenCredsFile').onclick = () => apiJson('/api/open-explorer', { method: 'POST', body: { target: 'credsFile' } });

  // ==================== QR Modal ====================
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

  function stopQrPolling() {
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

  async function openQrModal(drive, onSuccess = null) {
    stopQrPolling();
    state.qrDrive = drive;
    state.qrOnSuccess = onSuccess;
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
        stopQrPolling();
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
          stopQrPolling();
          setQrPill('登录失败', 'pill-bad');
          $('#qrHintText').textContent = pd.error;
          return;
        }
        if (pd.state === 'done') {
          stopQrPolling();
          setQrPill('获取成功 · 已保存', 'pill-ok');
          if (pd.credStore) state.credStore = pd.credStore;
          renderDriveBar();
          renderCredCards();

          const primaryVal = Object.values(pd.creds || {}).filter(Boolean)[0] || '';
          state.qrLastCredText = primaryVal;
          $('#qrResultText').textContent = primaryVal;
          $('#qrResultBox').style.display = 'block';
          $('#qrHintText').textContent = `${d.name} 凭证已自动保存到本机，现在可直接解析高速下载。`;
          toast(`${d.name} 扫码登录成功！`);

          if (typeof state.qrOnSuccess === 'function') {
            const cb = state.qrOnSuccess;
            state.qrOnSuccess = null;
            cb(pd.creds);
          }
          return;
        }
        if (pd.state === 'expired') {
          stopQrPolling();
          setQrPill('二维码已过期', 'pill-warn');
          $('#qrHintText').textContent = '二维码已过期，点击下方「刷新二维码」重扫。';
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

  function closeQrModal() {
    stopQrPolling();
    $('#qrModal').classList.remove('open');
  }

  $('#btnCloseQrModal').onclick = closeQrModal;
  $('#btnDoneQrModal').onclick = closeQrModal;
  $('#qrModal').addEventListener('click', (e) => { if (e.target === $('#qrModal')) closeQrModal(); });
  $('#btnRefreshQr').onclick = () => state.qrDrive && openQrModal(state.qrDrive, state.qrOnSuccess);
  $('#btnCopyQrResult').onclick = () => state.qrLastCredText && copyText(state.qrLastCredText, '已复制刚获取的凭证');

  // ==================== Bootstrap ====================
  async function init() {
    const data = await apiJson('/api/bootstrap');
    if (!data.ok) return toast('初始化失败');
    state.drives = data.drives || [];
    state.credsDef = data.credsDef || [];
    state.qrHints = data.qrHints || {};
    state.qrScanned = data.qrScanned || {};
    state.credStore = data.credStore || state.credStore;
    state.config = data.config || state.config;
    state.history = data.history || [];
    state.downloads = data.downloads || [];

    syncConfigInputs();
    renderDriveBar();
    renderCredCards();
    renderHistory();
    renderDownloadManager();
    connectDownloadStream();
    refreshIcons();
  }

  init();
})();
