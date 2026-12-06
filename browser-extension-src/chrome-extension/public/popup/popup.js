'use strict';

(function initPopup() {
  const STORAGE_KEY_DISPLAY_MODE = 'mcp_sidebar_display_mode';

  const els = {
    versionLabel: document.getElementById('version-label'),
    statusBadge: document.getElementById('status-badge'),
    statusText: document.getElementById('status-text'),
    contextBar: document.getElementById('context-bar'),
    contextText: document.getElementById('context-text'),
    toggleSidebarBtn: document.getElementById('toggle-sidebar-btn'),
    ctaIconShow: document.getElementById('cta-icon-show'),
    ctaIconHide: document.getElementById('cta-icon-hide'),
    ctaLabel: document.getElementById('cta-label'),
    ctaPill: document.getElementById('cta-pill'),
    modeAlwaysBtn: document.getElementById('mode-always-btn'),
    modeOnClickBtn: document.getElementById('mode-onclick-btn'),
    layoutPushBtn: document.getElementById('layout-push-btn'),
    layoutOverlayBtn: document.getElementById('layout-overlay-btn'),
    layoutHint: document.getElementById('layout-hint'),
    openOptionsBtn: document.getElementById('open-options-btn'),
  };

  /** @type {{ supported: boolean, host: string, sidebarVisible: boolean, displayMode: 'always' | 'on-click', isPushMode: boolean, serverStatus: string, enabledTools: number, totalTools: number }} */
  let state = {
    supported: false,
    host: '',
    sidebarVisible: false,
    displayMode: 'always',
    isPushMode: true,
    serverStatus: 'standby',
    enabledTools: 0,
    totalTools: 0,
  };

  /** @type {number | null} */
  let activeTabId = null;
  let busy = false;

  function normalizeDisplayMode(value) {
    return value === 'on-click' ? 'on-click' : 'always';
  }

  async function readStoredDisplayMode() {
    try {
      if (!chrome?.storage?.local) return 'always';
      const data = await chrome.storage.local.get(STORAGE_KEY_DISPLAY_MODE);
      return normalizeDisplayMode(data?.[STORAGE_KEY_DISPLAY_MODE]);
    } catch {
      return 'always';
    }
  }

  async function saveStoredDisplayMode(mode) {
    try {
      if (!chrome?.storage?.local) return;
      await chrome.storage.local.set({ [STORAGE_KEY_DISPLAY_MODE]: normalizeDisplayMode(mode) });
    } catch {
      // Ignore storage errors if context is unavailable.
    }
  }

  async function queryActiveTabId() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs?.[0];
      if (!tab || typeof tab.id !== 'number') return null;
      const url = typeof tab.url === 'string' ? tab.url : '';
      if (url && !/^https?:\/\//i.test(url)) return null;
      return tab.id;
    } catch {
      return null;
    }
  }

  async function sendToActiveTab(message) {
    if (activeTabId === null) return null;
    try {
      const response = await chrome.tabs.sendMessage(activeTabId, message);
      if (response && typeof response === 'object') {
        return response;
      }
      return null;
    } catch {
      return null;
    }
  }

  function applyTabState(response) {
    if (!response || response.supported !== true) {
      state.supported = false;
      state.host = '';
      state.sidebarVisible = false;
      state.serverStatus = 'standby';
      return false;
    }

    state = {
      supported: true,
      host: typeof response.host === 'string' ? response.host : '',
      sidebarVisible: Boolean(response.sidebarVisible),
      displayMode: normalizeDisplayMode(response.displayMode),
      isPushMode: response.isPushMode !== false,
      serverStatus: typeof response.serverStatus === 'string' ? response.serverStatus : 'disconnected',
      enabledTools: typeof response.enabledTools === 'number' ? response.enabledTools : 0,
      totalTools: typeof response.totalTools === 'number' ? response.totalTools : 0,
    };
    return true;
  }

  function renderStatusBadge() {
    const badge = els.statusBadge;
    const text = els.statusText;
    if (!badge || !text) return;

    badge.classList.remove('status-connected', 'status-connecting', 'status-disconnected', 'status-standby');

    if (!state.supported) {
      badge.classList.add('status-standby');
      text.textContent = 'Standby';
      return;
    }

    const normalized = String(state.serverStatus || '').toLowerCase();
    if (normalized === 'connected') {
      badge.classList.add('status-connected');
      const count = state.totalTools > 0 ? state.enabledTools : 0;
      text.textContent = state.totalTools > 0 ? `Connected \u00b7 ${count}` : 'Connected';
    } else if (normalized === 'connecting' || normalized === 'reconnecting' || normalized === 'initializing') {
      badge.classList.add('status-connecting');
      text.textContent = 'Connecting';
    } else {
      badge.classList.add('status-disconnected');
      text.textContent = 'Disconnected';
    }
  }

  function render() {
    renderStatusBadge();

    // Context bar
    if (els.contextBar && els.contextText) {
      els.contextBar.classList.toggle('context-active', state.supported);
      els.contextBar.classList.toggle('context-inactive', !state.supported);
      if (state.supported) {
        const visibilityLabel = state.sidebarVisible ? 'Đang hiện' : 'Đang ẩn';
        els.contextText.textContent = state.host ? `${state.host} \u00b7 ${visibilityLabel}` : visibilityLabel;
      } else {
        els.contextText.textContent = 'Tab hiện tại chưa chạy extension';
      }
    }

    // Primary Sidebar CTA
    if (els.toggleSidebarBtn && els.ctaLabel && els.ctaPill && els.ctaIconShow && els.ctaIconHide) {
      els.toggleSidebarBtn.disabled = !state.supported || busy;
      els.toggleSidebarBtn.classList.toggle('is-visible', state.supported && state.sidebarVisible);
      els.toggleSidebarBtn.setAttribute('aria-pressed', String(state.supported && state.sidebarVisible));

      if (state.supported && state.sidebarVisible) {
        els.ctaLabel.textContent = 'Ẩn Sidebar';
        els.ctaPill.textContent = 'ON';
        els.ctaIconShow.classList.add('is-hidden');
        els.ctaIconHide.classList.remove('is-hidden');
      } else {
        els.ctaLabel.textContent = 'Hiện Sidebar';
        els.ctaPill.textContent = state.supported ? 'OFF' : '--';
        els.ctaIconShow.classList.remove('is-hidden');
        els.ctaIconHide.classList.add('is-hidden');
      }
    }

    // Persistent Display Mode segmented control (always enabled!)
    if (els.modeAlwaysBtn && els.modeOnClickBtn) {
      const isAlways = state.displayMode === 'always';
      els.modeAlwaysBtn.setAttribute('aria-checked', String(isAlways));
      els.modeOnClickBtn.setAttribute('aria-checked', String(!isAlways));
    }

    // Page Layout segmented control (tab-specific)
    if (els.layoutPushBtn && els.layoutOverlayBtn && els.layoutHint) {
      els.layoutPushBtn.disabled = !state.supported || busy;
      els.layoutOverlayBtn.disabled = !state.supported || busy;
      els.layoutPushBtn.setAttribute('aria-checked', String(state.isPushMode));
      els.layoutOverlayBtn.setAttribute('aria-checked', String(!state.isPushMode));
      els.layoutHint.textContent = state.isPushMode ? 'Đẩy gọn nội dung' : 'Nổi bên trên trang';
    }
  }

  async function refreshState() {
    const storedMode = await readStoredDisplayMode();
    state.displayMode = storedMode;

    activeTabId = await queryActiveTabId();
    const response = await sendToActiveTab({ type: 'mcp:popup-get-state' });
    if (!applyTabState(response)) {
      state.displayMode = storedMode;
    }
    render();
  }

  async function handleToggleSidebar() {
    if (!state.supported || busy) return;
    busy = true;
    render();
    try {
      const nextVisible = !state.sidebarVisible;
      const response = await sendToActiveTab({ type: 'mcp:popup-set-visible', visible: nextVisible });
      if (!applyTabState(response)) {
        state.supported = false;
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function handleSetDisplayMode(mode) {
    const nextMode = normalizeDisplayMode(mode);
    if (busy) return;
    busy = true;
    state.displayMode = nextMode;
    render();

    try {
      if (state.supported && activeTabId !== null) {
        const response = await sendToActiveTab({ type: 'mcp:popup-set-display-mode', mode: nextMode });
        if (!applyTabState(response)) {
          await saveStoredDisplayMode(nextMode);
          state.displayMode = nextMode;
        }
      } else {
        await saveStoredDisplayMode(nextMode);
        state.displayMode = nextMode;
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function handleSetPushMode(enabled) {
    if (!state.supported || busy) return;
    busy = true;
    state.isPushMode = Boolean(enabled);
    render();

    try {
      const response = await sendToActiveTab({ type: 'mcp:popup-set-push-mode', enabled: Boolean(enabled) });
      if (!applyTabState(response)) {
        state.supported = false;
      }
    } finally {
      busy = false;
      render();
    }
  }

  function handleOpenOptions() {
    try {
      if (chrome?.runtime?.openOptionsPage) {
        chrome.runtime.openOptionsPage();
        window.close();
      }
    } catch {
      // Ignore if options page cannot be opened.
    }
  }

  function hydrateVersion() {
    if (!els.versionLabel) return;
    try {
      const manifest = chrome?.runtime?.getManifest?.();
      const version = manifest?.version_name || (manifest?.version ? `v${manifest.version}` : '');
      els.versionLabel.textContent = version;
    } catch {
      els.versionLabel.textContent = '';
    }
  }

  // Wire listeners (zero inline handlers for strict MV3 CSP)
  els.toggleSidebarBtn?.addEventListener('click', handleToggleSidebar);
  els.modeAlwaysBtn?.addEventListener('click', () => handleSetDisplayMode('always'));
  els.modeOnClickBtn?.addEventListener('click', () => handleSetDisplayMode('on-click'));
  els.layoutPushBtn?.addEventListener('click', () => handleSetPushMode(true));
  els.layoutOverlayBtn?.addEventListener('click', () => handleSetPushMode(false));
  els.openOptionsBtn?.addEventListener('click', handleOpenOptions);

  try {
    chrome?.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY_DISPLAY_MODE]) return;
      state.displayMode = normalizeDisplayMode(changes[STORAGE_KEY_DISPLAY_MODE].newValue);
      render();
    });
  } catch {
    // Ignore if chrome.storage is unavailable.
  }

  hydrateVersion();
  render();
  void refreshState();
})();
