'use strict';

(function initPopup() {
  const STORAGE_KEY_DISPLAY_MODE = 'mcp_sidebar_display_mode';
  const STORAGE_KEY_FLOATING_ORB_POS = 'mcp_floating_orb_pos';
  const STORAGE_KEY_AUTO_LAUNCH_VSCODE = 'mcp_auto_launch_vscode';
  const STORAGE_KEY_USAGE = 'mcp_ge_usage_v1';

  const els = {
    versionLabel: document.getElementById('version-label'),
    statusBadge: document.getElementById('status-badge'),
    statusText: document.getElementById('status-text'),
    contextBar: document.getElementById('context-bar'),
    contextText: document.getElementById('context-text'),
    toggleSidebarBtn: document.getElementById('toggle-sidebar-btn'),
    openDashboardBtn: document.getElementById('open-dashboard-btn'),
    dashboardUsageBadge: document.getElementById('dashboard-usage-badge'),
    ctaIconOpen: document.getElementById('cta-icon-open'),
    ctaIconCollapse: document.getElementById('cta-icon-collapse'),
    ctaLabel: document.getElementById('cta-label'),
    ctaPill: document.getElementById('cta-pill'),
    modeOnClickBtn: document.getElementById('mode-onclick-btn'),
    modeAlwaysBtn: document.getElementById('mode-always-btn'),
    openVsCodeLink: document.getElementById('open-vscode-link'),
    vscodeIconDefault: document.getElementById('vscode-icon-default'),
    vscodeIconDone: document.getElementById('vscode-icon-done'),
    openVsCodeLabel: document.getElementById('open-vscode-label'),
    autoLaunchVsCodeBtn: document.getElementById('auto-launch-vscode-btn'),
    resetOrbPosBtn: document.getElementById('reset-orb-pos-btn'),
    resetIconDefault: document.getElementById('reset-icon-default'),
    resetIconDone: document.getElementById('reset-icon-done'),
    resetOrbLabel: document.getElementById('reset-orb-label'),
    openOptionsBtn: document.getElementById('open-options-btn'),
  };

  /** @type {{ supported: boolean, host: string, sidebarVisible: boolean, displayMode: 'always' | 'on-click', autoLaunchVsCode: boolean, serverStatus: string, enabledTools: number, totalTools: number, accountLabel: string, turns5h: number, todayTurns: number }} */
  let state = {
    supported: false,
    host: '',
    sidebarVisible: false,
    displayMode: 'on-click',
    autoLaunchVsCode: false,
    serverStatus: 'standby',
    enabledTools: 0,
    totalTools: 0,
    accountLabel: 'Account hiện tại',
    turns5h: 0,
    todayTurns: 0,
  };

  /** @type {number | null} */
  let activeTabId = null;
  let busy = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let resetFeedbackTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let vsCodeFeedbackTimer = null;

  function normalizeDisplayMode(value) {
    return value === 'always' ? 'always' : 'on-click';
  }

  function summarizeUsageStore(raw) {
    const accounts = raw && typeof raw.accounts === 'object' && raw.accounts !== null ? raw.accounts : {};
    let targetAccountId = typeof raw?.activeAccountId === 'string' && raw.activeAccountId ? raw.activeAccountId : null;

    // Fallback to most recently seen non-legacy account only (never sum across accounts).
    if (!targetAccountId) {
      let bestTs = -1;
      for (const acc of Object.values(accounts)) {
        if (!acc || typeof acc.id !== 'string' || acc.id === 'legacy') continue;
        const seen = typeof acc.lastSeenAt === 'number' ? acc.lastSeenAt : 0;
        if (seen >= bestTs) {
          bestTs = seen;
          targetAccountId = acc.id;
        }
      }
    }

    if (!targetAccountId) {
      return { accountLabel: 'Account hiện tại', turns5h: 0, todayTurns: 0 };
    }

    const accountLabel =
      (typeof accounts[targetAccountId]?.label === 'string' && accounts[targetAccountId].label.trim()) ||
      'Account hiện tại';

    const events = Array.isArray(raw?.events) ? raw.events : [];
    const now = Date.now();
    const cutoff5h = now - 5 * 3600 * 1000;
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const cutoffToday = startOfToday.getTime();
    let turns5h = 0;
    let todayTurns = 0;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || typeof ev.ts !== 'number') continue;
      if ((ev.accountId || 'legacy') !== targetAccountId) continue;
      if (ev.ts >= cutoff5h) turns5h++;
      if (ev.ts >= cutoffToday) todayTurns++;
    }

    return { accountLabel, turns5h, todayTurns };
  }

  async function readStoredPreferences() {
    try {
      if (!chrome?.storage?.local) {
        return {
          displayMode: 'on-click',
          autoLaunchVsCode: false,
          accountLabel: 'Account hiện tại',
          turns5h: 0,
          todayTurns: 0,
        };
      }
      const data = await chrome.storage.local.get([
        STORAGE_KEY_DISPLAY_MODE,
        STORAGE_KEY_AUTO_LAUNCH_VSCODE,
        STORAGE_KEY_USAGE,
      ]);
      const usageSummary = summarizeUsageStore(data?.[STORAGE_KEY_USAGE]);
      return {
        displayMode: normalizeDisplayMode(data?.[STORAGE_KEY_DISPLAY_MODE]),
        autoLaunchVsCode: Boolean(data?.[STORAGE_KEY_AUTO_LAUNCH_VSCODE]),
        accountLabel: usageSummary.accountLabel,
        turns5h: usageSummary.turns5h,
        todayTurns: usageSummary.todayTurns,
      };
    } catch {
      return {
        displayMode: 'on-click',
        autoLaunchVsCode: false,
        accountLabel: 'Account hiện tại',
        turns5h: 0,
        todayTurns: 0,
      };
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

  async function saveAutoLaunchVsCode(enabled) {
    try {
      if (!chrome?.storage?.local) return;
      await chrome.storage.local.set({ [STORAGE_KEY_AUTO_LAUNCH_VSCODE]: Boolean(enabled) });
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
      ...state,
      supported: true,
      host: typeof response.host === 'string' ? response.host : '',
      sidebarVisible: Boolean(response.sidebarVisible),
      displayMode: normalizeDisplayMode(response.displayMode),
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
        const panelStateLabel = state.sidebarVisible ? 'Đang mở bảng' : 'Icon nổi';
        els.contextText.textContent = state.host ? `${state.host} \u00b7 ${panelStateLabel}` : panelStateLabel;
      } else {
        els.contextText.textContent = 'Chỉ hoạt động trên business.gemini.google';
      }
    }

    // Primary Panel / Floating Orb CTA
    if (els.toggleSidebarBtn && els.ctaLabel && els.ctaPill && els.ctaIconOpen && els.ctaIconCollapse) {
      els.toggleSidebarBtn.disabled = !state.supported || busy;
      els.toggleSidebarBtn.classList.toggle('is-visible', state.supported && state.sidebarVisible);
      els.toggleSidebarBtn.setAttribute('aria-pressed', String(state.supported && state.sidebarVisible));

      if (state.supported && state.sidebarVisible) {
        els.ctaLabel.textContent = 'Thu gọn về Icon nổi';
        els.ctaPill.textContent = 'OPEN';
        els.ctaIconOpen.classList.add('is-hidden');
        els.ctaIconCollapse.classList.remove('is-hidden');
      } else {
        els.ctaLabel.textContent = 'Mở bảng điều khiển';
        els.ctaPill.textContent = state.supported ? 'ORB' : '--';
        els.ctaIconOpen.classList.remove('is-hidden');
        els.ctaIconCollapse.classList.add('is-hidden');
      }
    }

    // Persistent Display Mode segmented control (always enabled!)
    if (els.modeOnClickBtn && els.modeAlwaysBtn) {
      const isOnClick = state.displayMode === 'on-click';
      els.modeOnClickBtn.setAttribute('aria-checked', String(isOnClick));
      els.modeAlwaysBtn.setAttribute('aria-checked', String(!isOnClick));
    }

    // Persistent Auto-Launch VS Code switch (always enabled!)
    if (els.autoLaunchVsCodeBtn) {
      els.autoLaunchVsCodeBtn.setAttribute('aria-checked', String(state.autoLaunchVsCode));
    }

    // Powertools Dashboard per-account live summary badge
    if (els.dashboardUsageBadge) {
      els.dashboardUsageBadge.textContent = `${state.accountLabel} \u00b7 5h: ${state.turns5h} \u00b7 Hôm nay: ${state.todayTurns}`;
    }
  }

  async function refreshState() {
    const prefs = await readStoredPreferences();
    state.displayMode = prefs.displayMode;
    state.autoLaunchVsCode = prefs.autoLaunchVsCode;
    state.accountLabel = prefs.accountLabel;
    state.turns5h = prefs.turns5h;
    state.todayTurns = prefs.todayTurns;

    activeTabId = await queryActiveTabId();
    const response = await sendToActiveTab({ type: 'mcp:popup-get-state' });
    if (!applyTabState(response)) {
      state.displayMode = prefs.displayMode;
    }
    state.autoLaunchVsCode = prefs.autoLaunchVsCode;
    state.accountLabel = prefs.accountLabel;
    state.turns5h = prefs.turns5h;
    state.todayTurns = prefs.todayTurns;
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

  async function handleToggleAutoLaunchVsCode() {
    const nextEnabled = !state.autoLaunchVsCode;
    state.autoLaunchVsCode = nextEnabled;
    render();
    await saveAutoLaunchVsCode(nextEnabled);
  }

  function handleOpenVsCodeFeedback() {
    if (!els.openVsCodeLink || !els.openVsCodeLabel || !els.vscodeIconDefault || !els.vscodeIconDone) return;
    els.openVsCodeLink.classList.add('is-done');
    els.vscodeIconDefault.classList.add('is-hidden');
    els.vscodeIconDone.classList.remove('is-hidden');
    els.openVsCodeLabel.textContent = 'Đang mở…';

    if (vsCodeFeedbackTimer !== null) {
      clearTimeout(vsCodeFeedbackTimer);
    }
    vsCodeFeedbackTimer = setTimeout(() => {
      vsCodeFeedbackTimer = null;
      els.openVsCodeLink?.classList.remove('is-done');
      els.vscodeIconDefault?.classList.remove('is-hidden');
      els.vscodeIconDone?.classList.add('is-hidden');
      if (els.openVsCodeLabel) {
        els.openVsCodeLabel.textContent = 'Mở VS Code';
      }
    }, 1600);
  }

  async function handleResetOrbPosition() {
    try {
      if (chrome?.storage?.local) {
        await chrome.storage.local.remove(STORAGE_KEY_FLOATING_ORB_POS);
      }
    } catch {
      // Ignore storage errors if context is unavailable.
    }

    if (els.resetOrbPosBtn && els.resetOrbLabel && els.resetIconDefault && els.resetIconDone) {
      els.resetOrbPosBtn.classList.add('is-done');
      els.resetIconDefault.classList.add('is-hidden');
      els.resetIconDone.classList.remove('is-hidden');
      els.resetOrbLabel.textContent = 'Đã đặt lại';

      if (resetFeedbackTimer !== null) {
        clearTimeout(resetFeedbackTimer);
      }
      resetFeedbackTimer = setTimeout(() => {
        resetFeedbackTimer = null;
        els.resetOrbPosBtn?.classList.remove('is-done');
        els.resetIconDefault?.classList.remove('is-hidden');
        els.resetIconDone?.classList.add('is-hidden');
        if (els.resetOrbLabel) {
          els.resetOrbLabel.textContent = 'Đặt lại vị trí';
        }
      }, 1600);
    }
  }

  async function handleOpenDashboard() {
    try {
      const dashboardUrl = chrome?.runtime?.getURL?.('dashboard/index.html');
      if (!dashboardUrl || !chrome?.tabs) return;
      const existing = await chrome.tabs.query({ url: dashboardUrl });
      const targetTab = existing?.[0];
      if (targetTab && typeof targetTab.id === 'number') {
        await chrome.tabs.update(targetTab.id, { active: true });
        if (typeof targetTab.windowId === 'number' && chrome.windows?.update) {
          await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => undefined);
        }
      } else {
        await chrome.tabs.create({ url: dashboardUrl });
      }
      window.close();
    } catch {
      // Ignore if dashboard tab cannot be opened.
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
  els.openDashboardBtn?.addEventListener('click', handleOpenDashboard);
  els.modeOnClickBtn?.addEventListener('click', () => handleSetDisplayMode('on-click'));
  els.modeAlwaysBtn?.addEventListener('click', () => handleSetDisplayMode('always'));
  els.openVsCodeLink?.addEventListener('click', handleOpenVsCodeFeedback);
  els.autoLaunchVsCodeBtn?.addEventListener('click', handleToggleAutoLaunchVsCode);
  els.resetOrbPosBtn?.addEventListener('click', handleResetOrbPosition);
  els.openOptionsBtn?.addEventListener('click', handleOpenOptions);

  try {
    chrome?.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      let changed = false;
      if (changes[STORAGE_KEY_DISPLAY_MODE]) {
        state.displayMode = normalizeDisplayMode(changes[STORAGE_KEY_DISPLAY_MODE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_AUTO_LAUNCH_VSCODE]) {
        state.autoLaunchVsCode = Boolean(changes[STORAGE_KEY_AUTO_LAUNCH_VSCODE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_USAGE]) {
        const usageSummary = summarizeUsageStore(changes[STORAGE_KEY_USAGE].newValue);
        state.accountLabel = usageSummary.accountLabel;
        state.turns5h = usageSummary.turns5h;
        state.todayTurns = usageSummary.todayTurns;
        changed = true;
      }
      if (changed) {
        render();
      }
    });
  } catch {
    // Ignore if chrome.storage is unavailable.
  }

  hydrateVersion();
  render();
  void refreshState();
})();
