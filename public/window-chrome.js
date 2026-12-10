(() => {
  const webview = window.chrome && window.chrome.webview;
  if (!webview || typeof webview.postMessage !== 'function') return;

  document.body.classList.add('is-desktop-app');

  const post = (msg) => {
    try {
      webview.postMessage(msg);
    } catch {
      // ignore
    }
  };

  // Drag & double-click maximize on empty areas of our merged topbar
  const topbar = document.querySelector('#topbar');
  if (topbar) {
    topbar.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, a, input, select, textarea, [data-no-drag]')) return;
      e.preventDefault();
      if (e.detail >= 2) {
        post({ type: 'toggle-maximize' });
      } else {
        post({ type: 'drag' });
      }
    });
  }

  // Window control buttons
  const btnMin = document.querySelector('#winMin');
  const btnMax = document.querySelector('#winMax');
  const btnClose = document.querySelector('#winClose');
  if (btnMin) btnMin.addEventListener('click', () => post({ type: 'minimize' }));
  if (btnMax) btnMax.addEventListener('click', () => post({ type: 'toggle-maximize' }));
  if (btnClose) btnClose.addEventListener('click', () => post({ type: 'close' }));

  // 8-direction invisible resize handles
  document.querySelectorAll('.rz[data-rz]').forEach((el) => {
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      post({ type: 'resize', edge: el.dataset.rz });
    });
  });

  // Receive window maximize/restore state updates from native host
  webview.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'win-state') {
      const isMax = Boolean(d.maximized);
      document.body.classList.toggle('is-maximized', isMax);
      if (btnMax) {
        btnMax.title = isMax ? '向下还原' : '最大化';
        btnMax.innerHTML = isMax
          ? '<i data-lucide="copy" class="icon-sm"></i>'
          : '<i data-lucide="square" class="icon-sm"></i>';
        if (window.lucide?.createIcons) window.lucide.createIcons();
      }
    }
  });
})();
