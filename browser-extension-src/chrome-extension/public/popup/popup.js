'use strict';

(function initPopup() {
  const api =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime
      ? globalThis.browser
      : globalThis.chrome;
  const extApi = api;
  const usesPromiseApi =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime === api?.runtime;
  const i18n = globalThis.GeUiI18n || null;

  function t(key, vars) {
    if (i18n && typeof i18n.t === 'function') {
      return i18n.t(key, vars);
    }
    return String(key);
  }

  function callExtApi(fn, ...args) {
    return new Promise((resolve, reject) => {
      if (typeof fn !== 'function') {
        resolve(undefined);
        return;
      }
      let settled = false;
      const done = (val, err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };
      try {
        if (usesPromiseApi) {
          Promise.resolve(fn(...args)).then(
            val => done(val, null),
            err => done(null, err),
          );
          return;
        }
        const maybePromise = fn(...args, result => {
          const lastErr = extApi?.runtime?.lastError;
          if (lastErr) done(null, new Error(lastErr.message || String(lastErr)));
          else done(result, null);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            val => done(val, null),
            err => done(null, err),
          );
        }
      } catch (err) {
        done(null, err);
      }
    });
  }

  function sendRuntimeMessage(message) {
    if (!extApi?.runtime?.sendMessage) {
      return Promise.resolve({ ok: false, error: 'Extension runtime API unavailable' });
    }
    return callExtApi(extApi.runtime.sendMessage.bind(extApi.runtime), message).catch(err => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  }

  const STORAGE_KEY_DISPLAY_MODE = 'mcp_sidebar_display_mode';
  const STORAGE_KEY_FLOATING_ORB_POS = 'mcp_floating_orb_pos';
  const STORAGE_KEY_AUTO_LAUNCH_VSCODE = 'mcp_auto_launch_vscode';
  const STORAGE_KEY_USAGE = 'mcp_ge_usage_v1';
  const STORAGE_KEY_DASHBOARD_TAB = 'mcp_dashboard_initial_tab';
  const STORAGE_KEY_AUTOMATION_PROFILE = 'mcp_automation_profile';
  const STORAGE_KEY_CHAT_LAYOUT_MODE = 'mcp_chat_layout_mode';
  const STORAGE_KEY_AI_CURSOR_MODE = 'mcp_ai_cursor_mode';
  const STORAGE_KEY_BROWSER_BACKGROUND_MODE = 'mcp_browser_background_mode';
  const STORAGE_KEY_SWARM_WINDOW_MODE = 'mcp_swarm_window_mode';
  const STORAGE_KEY_SWARM_STATE = 'mcp_ge_swarm_v1';

  const SPEED_ORDER = ['hyper', 'turbo', 'balanced', 'careful'];
  const LAYOUT_ORDER = ['pro-wide', 'ultra-wide', 'native'];
  const CURSOR_ORDER = ['fast', 'normal', 'off'];

  const els = {
    versionLabel: document.getElementById('version-label'),
    popupLangToggle: document.getElementById('popup-lang-toggle'),
    statusBadge: document.getElementById('status-badge'),
    statusText: document.getElementById('status-text'),
    contextBar: document.getElementById('context-bar'),
    contextText: document.getElementById('context-text'),
    toggleSidebarBtn: document.getElementById('toggle-sidebar-btn'),
    openDashboardBtn: document.getElementById('open-dashboard-btn'),
    dashboardUsageBadge: document.getElementById('dashboard-usage-badge'),
    openBusinessGeminiBtn: document.getElementById('open-business-gemini-btn'),
    openPublicGeminiBtn: document.getElementById('open-public-gemini-btn'),
    popupSpeedPill: document.getElementById('popup-speed-pill'),
    popupSpeedText: document.getElementById('popup-speed-text'),
    popupLayoutPill: document.getElementById('popup-layout-pill'),
    popupLayoutText: document.getElementById('popup-layout-text'),
    popupCursorPill: document.getElementById('popup-cursor-pill'),
    popupCursorText: document.getElementById('popup-cursor-text'),
    popupBgBrowserPill: document.getElementById('popup-bg-browser-pill'),
    popupBgBrowserText: document.getElementById('popup-bg-browser-text'),
    popupWindowModePill: document.getElementById('popup-window-mode-pill'),
    popupWindowModeText: document.getElementById('popup-window-mode-text'),
    popupSwarmPill: document.getElementById('popup-swarm-pill'),
    popupSwarmCount: document.getElementById('popup-swarm-count'),
    ctaIconOpen: document.getElementById('cta-icon-open'),
    ctaIconCollapse: document.getElementById('cta-icon-collapse'),
    ctaLabel: document.getElementById('cta-label'),
    ctaPill: document.getElementById('cta-pill'),
    modeOnClickBtn: document.getElementById('mode-onclick-btn'),
    modeAlwaysBtn: document.getElementById('mode-always-btn'),
    vscodeHeading: document.getElementById('vscode-heading'),
    hostOsBadge: document.getElementById('host-os-badge'),
    hubModeHint: document.getElementById('hub-mode-hint'),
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

  let state = {
    supported: false,
    host: '',
    sidebarVisible: false,
    displayMode: 'on-click',
    autoLaunchVsCode: false,
    serverStatus: 'standby',
    enabledTools: 0,
    totalTools: 0,
    accountLabel: '',
    turns5h: 0,
    todayTurns: 0,
    hostMode: null,
    platform: null,
    arch: null,
    activeEditor: null,
    browserFamily: null,
    automationProfile: 'hyper',
    chatLayoutMode: 'pro-wide',
    aiCursorMode: 'fast',
    browserBackgroundMode: true,
    swarmWindowMode: 'background-pool',
    swarmBrowserActive: 0,
    swarmCliActive: 0,
    swarmAuthRequired: 0,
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

  function normalizeAutomationProfile(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return SPEED_ORDER.includes(raw) ? raw : 'hyper';
  }

  function normalizeChatLayoutMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return LAYOUT_ORDER.includes(raw) ? raw : 'pro-wide';
  }

  function normalizeAiCursorMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return CURSOR_ORDER.includes(raw) ? raw : 'fast';
  }

  function normalizeSwarmWindowMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return raw === 'collapsed-group' ? 'collapsed-group' : 'background-pool';
  }

  function formatPlatformShort(platform) {
    switch (String(platform || '').toLowerCase()) {
      case 'win32':
        return 'Win';
      case 'darwin':
        return 'macOS';
      case 'linux':
        return 'Linux';
      default:
        return '';
    }
  }

  function formatHostModeLabel(hostMode) {
    if (hostMode === 'daemon') return 'Daemon';
    if (hostMode === 'vscode') return 'VS Code';
    return '';
  }

  function detectClientBrowserFamily() {
    if (typeof globalThis.browser !== 'undefined' && typeof globalThis.browser?.runtime?.getBrowserInfo === 'function') {
      return 'Firefox';
    }
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    return /firefox/i.test(ua) ? 'Firefox' : 'Chromium';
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
      return { accountLabel: '', turns5h: 0, todayTurns: 0 };
    }

    const accountLabel =
      (typeof accounts[targetAccountId]?.label === 'string' && accounts[targetAccountId].label.trim()) || '';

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
    const defaults = {
      displayMode: 'on-click',
      autoLaunchVsCode: false,
      accountLabel: '',
      turns5h: 0,
      todayTurns: 0,
      automationProfile: 'hyper',
      chatLayoutMode: 'pro-wide',
      aiCursorMode: 'fast',
      browserBackgroundMode: true,
      swarmWindowMode: 'background-pool',
    };
    try {
      if (!api?.storage?.local?.get) {
        return defaults;
      }
      const data = await callExtApi(api.storage.local.get.bind(api.storage.local), [
        STORAGE_KEY_DISPLAY_MODE,
        STORAGE_KEY_AUTO_LAUNCH_VSCODE,
        STORAGE_KEY_USAGE,
        STORAGE_KEY_AUTOMATION_PROFILE,
        STORAGE_KEY_CHAT_LAYOUT_MODE,
        STORAGE_KEY_AI_CURSOR_MODE,
        STORAGE_KEY_BROWSER_BACKGROUND_MODE,
        STORAGE_KEY_SWARM_WINDOW_MODE,
      ]);
      const usageSummary = summarizeUsageStore(data?.[STORAGE_KEY_USAGE]);
      return {
        displayMode: normalizeDisplayMode(data?.[STORAGE_KEY_DISPLAY_MODE]),
        autoLaunchVsCode: Boolean(data?.[STORAGE_KEY_AUTO_LAUNCH_VSCODE]),
        accountLabel: usageSummary.accountLabel,
        turns5h: usageSummary.turns5h,
        todayTurns: usageSummary.todayTurns,
        automationProfile: normalizeAutomationProfile(data?.[STORAGE_KEY_AUTOMATION_PROFILE]),
        chatLayoutMode: normalizeChatLayoutMode(data?.[STORAGE_KEY_CHAT_LAYOUT_MODE]),
        aiCursorMode: normalizeAiCursorMode(data?.[STORAGE_KEY_AI_CURSOR_MODE]),
        browserBackgroundMode: data?.[STORAGE_KEY_BROWSER_BACKGROUND_MODE] !== false,
        swarmWindowMode: normalizeSwarmWindowMode(data?.[STORAGE_KEY_SWARM_WINDOW_MODE]),
      };
    } catch {
      return defaults;
    }
  }

  async function saveLocalPreference(key, value) {
    try {
      if (!api?.storage?.local?.set) return;
      await callExtApi(api.storage.local.set.bind(api.storage.local), { [key]: value });
    } catch {
      // Ignore storage errors if context is unavailable.
    }
  }

  async function loadSwarmActiveCounts() {
    const [tabOutcome, cliOutcome] = await Promise.allSettled([
      (async () => {
        let res = await sendRuntimeMessage({ type: 'mcp:get-swarm-dashboard-state' });
        if (!res || !res.ok) {
          const fallback = await sendRuntimeMessage({ type: 'mcp:swarm-get-state' });
          if (fallback && fallback.ok) res = fallback;
        }
        return res;
      })(),
      sendRuntimeMessage({ type: 'mcp:swarm-hub-agents' }),
    ]);

    const tabRes = tabOutcome.status === 'fulfilled' ? tabOutcome.value : null;
    const cliRes = cliOutcome.status === 'fulfilled' ? cliOutcome.value : null;
    const cliData = cliRes && cliRes.data && typeof cliRes.data === 'object' ? cliRes.data : cliRes;

    state.swarmBrowserActive = tabRes && tabRes.ok ? Math.max(0, Number(tabRes.activeCount) || 0) : 0;
    const rawWorkers = Array.isArray(tabRes?.workers)
      ? tabRes.workers
      : tabRes?.workers && typeof tabRes.workers === 'object'
        ? Object.values(tabRes.workers)
        : [];
    state.swarmAuthRequired =
      tabRes && tabRes.ok
        ? rawWorkers.filter(w => w && String(w.status || '').toLowerCase() === 'auth_required').length
        : 0;
    if (cliRes && cliRes.ok && cliData) {
      const running = Number(cliData.running) || 0;
      const queued = Number(cliData.queued) || 0;
      state.swarmCliActive = Math.max(0, running + queued);
    } else {
      state.swarmCliActive = 0;
    }
  }

  async function saveStoredDisplayMode(mode) {
    try {
      if (!extApi?.storage?.local?.set) return;
      await callExtApi(extApi.storage.local.set.bind(extApi.storage.local), {
        [STORAGE_KEY_DISPLAY_MODE]: normalizeDisplayMode(mode),
      });
    } catch {
      // Ignore storage errors if context is unavailable.
    }
  }

  async function saveAutoLaunchVsCode(enabled) {
    try {
      if (!extApi?.storage?.local?.set) return;
      await callExtApi(extApi.storage.local.set.bind(extApi.storage.local), {
        [STORAGE_KEY_AUTO_LAUNCH_VSCODE]: Boolean(enabled),
      });
    } catch {
      // Ignore storage errors if context is unavailable.
    }
  }

  async function queryActiveTabId() {
    try {
      if (!extApi?.tabs?.query) return null;
      const tabs = await callExtApi(extApi.tabs.query.bind(extApi.tabs), { active: true, currentWindow: true });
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
    if (activeTabId === null || !extApi?.tabs?.sendMessage) return null;
    try {
      const response = await callExtApi(extApi.tabs.sendMessage.bind(extApi.tabs), activeTabId, message);
      if (response && typeof response === 'object') {
        return response;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function loadHubRuntimeInfo() {
    const res = await sendRuntimeMessage({ type: 'mcp:get-hub-health' });
    const h = res && res.ok && res.health && typeof res.health === 'object' ? res.health : null;
    if (!h) {
      state.hostMode = null;
      state.platform = null;
      state.arch = null;
      state.activeEditor = null;
      state.browserFamily = detectClientBrowserFamily();
      return;
    }
    state.hostMode = h.hostMode === 'daemon' || h.hostMode === 'vscode' ? h.hostMode : null;
    state.platform = typeof h.platform === 'string' && h.platform ? h.platform : null;
    state.arch = typeof h.arch === 'string' && h.arch ? h.arch : null;
    state.activeEditor = typeof h.activeEditor === 'string' && h.activeEditor ? h.activeEditor : null;
    state.browserFamily =
      h.browserFamily === 'firefox'
        ? 'Firefox'
        : h.browserFamily === 'chromium'
          ? 'Chromium'
          : detectClientBrowserFamily();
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
      text.textContent = t('popup.statusStandby');
      return;
    }

    const normalized = String(state.serverStatus || '').toLowerCase();
    if (normalized === 'connected') {
      badge.classList.add('status-connected');
      const count = state.totalTools > 0 ? state.enabledTools : 0;
      text.textContent =
        state.totalTools > 0 ? t('popup.statusConnectedTools', { count }) : t('popup.statusConnected');
    } else if (normalized === 'connecting' || normalized === 'reconnecting' || normalized === 'initializing') {
      badge.classList.add('status-connecting');
      text.textContent = t('popup.statusConnecting');
    } else {
      badge.classList.add('status-disconnected');
      text.textContent = t('popup.statusDisconnected');
    }
  }

  function renderHostOsSummary() {
    const isDaemon = state.hostMode === 'daemon';
    const hostLabel = formatHostModeLabel(state.hostMode);
    const osShort = formatPlatformShort(state.platform);
    const browserLabel = state.browserFamily || detectClientBrowserFamily();

    if (els.hostOsBadge) {
      const pillParts = [hostLabel, osShort].filter(Boolean);
      els.hostOsBadge.textContent = pillParts.length > 0 ? pillParts.join(' \u00b7 ') : `Hub :3006 \u00b7 ${browserLabel}`;
      const tooltipParts = [
        hostLabel ? `Host: ${hostLabel}` : t('popup.hubHostNotConnected'),
        osShort ? `OS: ${osShort}${state.arch ? ` (${state.arch})` : ''}` : null,
        state.activeEditor ? `Editor: ${state.activeEditor}` : null,
        `Browser: ${browserLabel}`,
      ].filter(Boolean);
      els.hostOsBadge.title = tooltipParts.join(' \u00b7 ');
    }

    if (els.vscodeHeading) {
      els.vscodeHeading.textContent = isDaemon ? t('popup.hubHeadingDaemon') : t('popup.hubHeadingVscode');
    }
    if (els.hubModeHint) {
      els.hubModeHint.textContent = isDaemon ? t('popup.hubHintDaemon') : t('popup.hubHintVscode');
    }
    if (els.openVsCodeLink && els.openVsCodeLabel && vsCodeFeedbackTimer === null) {
      if (isDaemon) {
        els.openVsCodeLink.removeAttribute('target');
        els.openVsCodeLink.setAttribute('href', '#servers');
        els.openVsCodeLink.title = t('popup.hubOpenDaemonTitle');
        els.openVsCodeLabel.textContent = t('popup.hubHeadingDaemon');
      } else {
        els.openVsCodeLink.setAttribute('target', '_blank');
        els.openVsCodeLink.setAttribute('href', 'vscode://');
        els.openVsCodeLink.title = t('popup.hubOpenVscodeTitle');
        els.openVsCodeLabel.textContent = t('popup.hubOpenVscode');
      }
    }
  }

  function render() {
    i18n?.applyTranslations?.(document);
    renderStatusBadge();
    renderHostOsSummary();

    if (els.popupLangToggle) {
      els.popupLangToggle.textContent = t('popup.langToggleLabel');
      els.popupLangToggle.title = t('popup.langToggleTitle');
    }

    // Context bar
    if (els.contextBar && els.contextText) {
      els.contextBar.classList.toggle('context-active', state.supported);
      els.contextBar.classList.toggle('context-inactive', !state.supported);
      if (state.supported) {
        const panelStateLabel = state.sidebarVisible ? t('popup.contextPanelOpen') : t('popup.contextOrb');
        els.contextText.textContent = state.host ? `${state.host} \u00b7 ${panelStateLabel}` : panelStateLabel;
      } else {
        els.contextText.textContent = t('popup.contextUnsupported');
      }
    }

    // Primary Panel / Floating Orb CTA
    if (els.toggleSidebarBtn && els.ctaLabel && els.ctaPill && els.ctaIconOpen && els.ctaIconCollapse) {
      els.toggleSidebarBtn.disabled = !state.supported || busy;
      els.toggleSidebarBtn.classList.toggle('is-visible', state.supported && state.sidebarVisible);
      els.toggleSidebarBtn.setAttribute('aria-pressed', String(state.supported && state.sidebarVisible));

      if (state.supported && state.sidebarVisible) {
        els.ctaLabel.textContent = t('popup.ctaCollapse');
        els.ctaPill.textContent = 'OPEN';
        els.ctaIconOpen.classList.add('is-hidden');
        els.ctaIconCollapse.classList.remove('is-hidden');
      } else {
        els.ctaLabel.textContent = t('popup.ctaOpen');
        els.ctaPill.textContent = state.supported ? 'ORB' : '--';
        els.ctaIconOpen.classList.remove('is-hidden');
        els.ctaIconCollapse.classList.add('is-hidden');
      }
    }

    // Persistent Display Mode segmented control
    if (els.modeOnClickBtn && els.modeAlwaysBtn) {
      const isOnClick = state.displayMode === 'on-click';
      els.modeOnClickBtn.setAttribute('aria-checked', String(isOnClick));
      els.modeAlwaysBtn.setAttribute('aria-checked', String(!isOnClick));
    }

    // Persistent Auto-Launch VS Code switch
    if (els.autoLaunchVsCodeBtn) {
      els.autoLaunchVsCodeBtn.setAttribute('aria-checked', String(state.autoLaunchVsCode));
    }

    // Powertools Dashboard per-account live summary badge
    if (els.dashboardUsageBadge) {
      const accountDisplay = state.accountLabel || t('topbar.accountCurrent');
      els.dashboardUsageBadge.textContent = t('popup.dashboardUsage', {
        account: accountDisplay,
        turns5h: state.turns5h,
        today: state.todayTurns,
      });
    }

    // v0.9.0 Quick Pills: Speed, Pro Chat Layout, AI Cursor, Zero-Focus BG Browser, Agent Window Mode, Swarm count
    if (els.popupSpeedPill && els.popupSpeedText) {
      const labelMap = { hyper: 'Hyper', turbo: 'Turbo', balanced: 'Balanced', careful: 'Careful' };
      const label = labelMap[state.automationProfile] || 'Hyper';
      els.popupSpeedText.textContent = label;
      els.popupSpeedPill.classList.toggle(
        'is-done',
        state.automationProfile === 'hyper' || state.automationProfile === 'turbo',
      );
      els.popupSpeedPill.title = t('popup.speedTitle', { label });
    }

    if (els.popupLayoutPill && els.popupLayoutText) {
      const shortMap = {
        'pro-wide': t('popup.layoutShortProWide'),
        'ultra-wide': t('popup.layoutShortUltra'),
        native: t('popup.layoutShortNative'),
      };
      const fullMap = {
        'pro-wide': t('controls.layoutProWide'),
        'ultra-wide': t('controls.layoutUltraWide'),
        native: t('controls.layoutNative'),
      };
      const shortLabel = shortMap[state.chatLayoutMode] || t('popup.layoutShortProWide');
      const fullLabel = fullMap[state.chatLayoutMode] || t('controls.layoutProWide');
      els.popupLayoutText.textContent = shortLabel;
      els.popupLayoutPill.classList.toggle('is-done', state.chatLayoutMode !== 'native');
      els.popupLayoutPill.title = t('popup.layoutTitle', { label: fullLabel });
    }

    if (els.popupCursorPill && els.popupCursorText) {
      const labelMap = { fast: 'Fast', normal: 'Normal', off: 'Off' };
      const label = labelMap[state.aiCursorMode] || 'Fast';
      els.popupCursorText.textContent = t('popup.cursorShort', { label });
      els.popupCursorPill.classList.toggle('is-done', state.aiCursorMode !== 'off');
      els.popupCursorPill.title = t('popup.cursorTitle', { label });
    }

    if (els.popupBgBrowserPill && els.popupBgBrowserText) {
      const bgOn = state.browserBackgroundMode !== false;
      els.popupBgBrowserText.textContent = bgOn ? t('popup.bgBrowserOn') : t('popup.bgBrowserOff');
      els.popupBgBrowserPill.classList.toggle('is-done', bgOn);
      els.popupBgBrowserPill.title = bgOn ? t('popup.bgBrowserTitleOn') : t('popup.bgBrowserTitleOff');
    }

    if (els.popupWindowModePill && els.popupWindowModeText) {
      const isPool = state.swarmWindowMode !== 'collapsed-group';
      els.popupWindowModeText.textContent = isPool
        ? t('popup.windowModePoolShort')
        : t('popup.windowModeGroupShort');
      els.popupWindowModePill.classList.toggle('is-done', isPool);
      els.popupWindowModePill.title = t('popup.windowModeTitle', {
        label: isPool ? t('controls.windowModePool') : t('controls.windowModeGroup'),
      });
    }

    if (els.popupSwarmPill && els.popupSwarmCount) {
      const browserCount = state.swarmBrowserActive || 0;
      const cliCount = state.swarmCliActive || 0;
      const authCount = state.swarmAuthRequired || 0;
      const total = browserCount + cliCount;
      els.popupSwarmPill.classList.remove('status-connected', 'status-connecting', 'status-standby');
      if (authCount > 0) {
        els.popupSwarmPill.classList.add('status-connecting');
        els.popupSwarmCount.textContent = `Swarm: ${total} \u00b7 ${t('popup.swarmAuthShort', { count: authCount })}`;
        els.popupSwarmPill.title = t('popup.swarmTitleAuth', {
          total,
          tabs: browserCount,
          cli: cliCount,
          auth: authCount,
        });
      } else {
        els.popupSwarmPill.classList.add(total > 0 ? 'status-connected' : 'status-standby');
        els.popupSwarmCount.textContent =
          total > 0 ? `Swarm: ${total} (${browserCount}T\u00b7${cliCount}C)` : 'Swarm: 0';
        els.popupSwarmPill.title = t('popup.swarmTitle', { total, tabs: browserCount, cli: cliCount });
      }
    }

    if (els.resetOrbLabel && resetFeedbackTimer === null) {
      els.resetOrbLabel.textContent = t('popup.orbResetBtn');
    }
  }

  async function refreshState() {
    const [prefs] = await Promise.all([readStoredPreferences(), loadHubRuntimeInfo(), loadSwarmActiveCounts()]);
    state.displayMode = prefs.displayMode;
    state.autoLaunchVsCode = prefs.autoLaunchVsCode;
    state.accountLabel = prefs.accountLabel;
    state.turns5h = prefs.turns5h;
    state.todayTurns = prefs.todayTurns;
    state.automationProfile = prefs.automationProfile;
    state.chatLayoutMode = prefs.chatLayoutMode;
    state.aiCursorMode = prefs.aiCursorMode;
    state.browserBackgroundMode = prefs.browserBackgroundMode;
    state.swarmWindowMode = prefs.swarmWindowMode;

    activeTabId = await queryActiveTabId();
    const response = await sendToActiveTab({ type: 'mcp:popup-get-state' });
    if (!applyTabState(response)) {
      state.displayMode = prefs.displayMode;
    }
    state.autoLaunchVsCode = prefs.autoLaunchVsCode;
    state.accountLabel = prefs.accountLabel;
    state.turns5h = prefs.turns5h;
    state.todayTurns = prefs.todayTurns;
    state.automationProfile = prefs.automationProfile;
    state.chatLayoutMode = prefs.chatLayoutMode;
    state.aiCursorMode = prefs.aiCursorMode;
    state.browserBackgroundMode = prefs.browserBackgroundMode;
    state.swarmWindowMode = prefs.swarmWindowMode;
    render();
  }

  async function handleToggleLanguage() {
    const current = i18n?.getLocale?.() || 'en';
    const next = current === 'vi' ? 'en' : 'vi';
    await i18n?.setLocale?.(next);
    render();
  }

  async function handleCycleSpeedPreset() {
    const idx = SPEED_ORDER.indexOf(state.automationProfile);
    const next = SPEED_ORDER[(idx + 1) % SPEED_ORDER.length];
    state.automationProfile = next;
    render();
    await saveLocalPreference(STORAGE_KEY_AUTOMATION_PROFILE, next);
  }

  async function handleCycleChatLayout() {
    const idx = LAYOUT_ORDER.indexOf(state.chatLayoutMode);
    const next = LAYOUT_ORDER[(idx + 1) % LAYOUT_ORDER.length];
    state.chatLayoutMode = next;
    render();
    await saveLocalPreference(STORAGE_KEY_CHAT_LAYOUT_MODE, next);
  }

  async function handleCycleAiCursor() {
    const idx = CURSOR_ORDER.indexOf(state.aiCursorMode);
    const next = CURSOR_ORDER[(idx + 1) % CURSOR_ORDER.length];
    state.aiCursorMode = next;
    render();
    await saveLocalPreference(STORAGE_KEY_AI_CURSOR_MODE, next);
  }

  async function handleToggleBrowserBackgroundMode() {
    const next = !(state.browserBackgroundMode !== false);
    state.browserBackgroundMode = next;
    render();
    await saveLocalPreference(STORAGE_KEY_BROWSER_BACKGROUND_MODE, next);
  }

  async function handleCycleSwarmWindowMode() {
    const next = state.swarmWindowMode === 'collapsed-group' ? 'background-pool' : 'collapsed-group';
    state.swarmWindowMode = next;
    render();
    await saveLocalPreference(STORAGE_KEY_SWARM_WINDOW_MODE, next);
  }

  async function handleOpenGeminiSite(site) {
    const isBusiness = site === 'business';
    const targetUrl = isBusiness ? 'https://business.gemini.google/' : 'https://gemini.google.com/app';
    const matchHost = isBusiness ? 'business.gemini.google' : 'gemini.google.com';
    try {
      if (extApi?.tabs?.query) {
        const allTabs = await callExtApi(extApi.tabs.query.bind(extApi.tabs), {});
        const existing = Array.isArray(allTabs)
          ? allTabs.find(tab => {
              if (typeof tab?.id !== 'number' || typeof tab?.url !== 'string') return false;
              try {
                return new URL(tab.url).hostname === matchHost;
              } catch {
                return false;
              }
            })
          : null;
        if (existing && typeof existing.id === 'number') {
          await callExtApi(extApi.tabs.update.bind(extApi.tabs), existing.id, { active: true });
          if (typeof existing.windowId === 'number' && extApi.windows?.update) {
            await callExtApi(extApi.windows.update.bind(extApi.windows), existing.windowId, { focused: true }).catch(
              () => undefined,
            );
          }
          window.close();
          return;
        }
      }
      if (extApi?.tabs?.create) {
        await callExtApi(extApi.tabs.create.bind(extApi.tabs), { url: targetUrl });
        window.close();
      }
    } catch {
      // Ignore if tab cannot be created.
    }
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

  function handleOpenVsCodeClick(event) {
    if (state.hostMode === 'daemon') {
      event.preventDefault();
      void handleOpenDashboard('servers');
      return;
    }
    if (!els.openVsCodeLink || !els.openVsCodeLabel || !els.vscodeIconDefault || !els.vscodeIconDone) return;
    els.openVsCodeLink.classList.add('is-done');
    els.vscodeIconDefault.classList.add('is-hidden');
    els.vscodeIconDone.classList.remove('is-hidden');
    els.openVsCodeLabel.textContent = t('popup.hubOpening');

    if (vsCodeFeedbackTimer !== null) {
      clearTimeout(vsCodeFeedbackTimer);
    }
    vsCodeFeedbackTimer = setTimeout(() => {
      vsCodeFeedbackTimer = null;
      els.openVsCodeLink?.classList.remove('is-done');
      els.vscodeIconDefault?.classList.remove('is-hidden');
      els.vscodeIconDone?.classList.add('is-hidden');
      renderHostOsSummary();
    }, 1600);
  }

  async function handleResetOrbPosition() {
    try {
      if (extApi?.storage?.local?.remove) {
        await callExtApi(extApi.storage.local.remove.bind(extApi.storage.local), STORAGE_KEY_FLOATING_ORB_POS);
      }
    } catch {
      // Ignore storage errors if context is unavailable.
    }

    if (els.resetOrbPosBtn && els.resetOrbLabel && els.resetIconDefault && els.resetIconDone) {
      els.resetOrbPosBtn.classList.add('is-done');
      els.resetIconDefault.classList.add('is-hidden');
      els.resetIconDone.classList.remove('is-hidden');
      els.resetOrbLabel.textContent = t('popup.orbResetDone');

      if (resetFeedbackTimer !== null) {
        clearTimeout(resetFeedbackTimer);
      }
      resetFeedbackTimer = setTimeout(() => {
        resetFeedbackTimer = null;
        els.resetOrbPosBtn?.classList.remove('is-done');
        els.resetIconDefault?.classList.remove('is-hidden');
        els.resetIconDone?.classList.add('is-hidden');
        if (els.resetOrbLabel) {
          els.resetOrbLabel.textContent = t('popup.orbResetBtn');
        }
      }, 1600);
    }
  }

  async function handleOpenDashboard(initialTab) {
    try {
      const targetTabName = typeof initialTab === 'string' && initialTab ? initialTab : null;
      if (targetTabName && extApi?.storage?.local?.set) {
        await callExtApi(extApi.storage.local.set.bind(extApi.storage.local), {
          [STORAGE_KEY_DASHBOARD_TAB]: targetTabName,
        }).catch(() => undefined);
      }
      const baseDashboardUrl = extApi?.runtime?.getURL?.('dashboard/index.html');
      if (!baseDashboardUrl || !extApi?.tabs?.query) return;
      const targetUrl = targetTabName ? `${baseDashboardUrl}#${targetTabName}` : baseDashboardUrl;
      const allTabs = await callExtApi(extApi.tabs.query.bind(extApi.tabs), {});
      const targetTab = Array.isArray(allTabs)
        ? allTabs.find(tab => typeof tab?.url === 'string' && tab.url.startsWith(baseDashboardUrl) && typeof tab.id === 'number')
        : null;
      if (targetTab && typeof targetTab.id === 'number') {
        await callExtApi(extApi.tabs.update.bind(extApi.tabs), targetTab.id, { active: true });
        if (typeof targetTab.windowId === 'number' && extApi.windows?.update) {
          await callExtApi(extApi.windows.update.bind(extApi.windows), targetTab.windowId, { focused: true }).catch(
            () => undefined,
          );
        }
      } else if (extApi.tabs.create) {
        await callExtApi(extApi.tabs.create.bind(extApi.tabs), { url: targetUrl });
      }
      window.close();
    } catch {
      // Ignore if dashboard tab cannot be opened.
    }
  }

  function handleOpenOptions() {
    try {
      if (extApi?.runtime?.openOptionsPage) {
        void callExtApi(extApi.runtime.openOptionsPage.bind(extApi.runtime)).catch(() => undefined);
        window.close();
      }
    } catch {
      // Ignore if options page cannot be opened.
    }
  }

  function hydrateVersion() {
    if (!els.versionLabel) return;
    try {
      const manifest = extApi?.runtime?.getManifest?.();
      const rawVer = manifest?.version ? String(manifest.version).trim().replace(/^v/i, '') : '';
      const version = rawVer ? `v${rawVer}` : manifest?.version_name || 'v0.11.0';
      els.versionLabel.textContent = version;
    } catch {
      els.versionLabel.textContent = 'v0.11.0';
    }
  }

  // Wire listeners (zero inline handlers for strict MV3 CSP)
  els.popupLangToggle?.addEventListener('click', () => void handleToggleLanguage());
  els.toggleSidebarBtn?.addEventListener('click', handleToggleSidebar);
  els.openDashboardBtn?.addEventListener('click', () => void handleOpenDashboard());
  els.openBusinessGeminiBtn?.addEventListener('click', () => void handleOpenGeminiSite('business'));
  els.openPublicGeminiBtn?.addEventListener('click', () => void handleOpenGeminiSite('gemini'));
  els.popupSpeedPill?.addEventListener('click', () => void handleCycleSpeedPreset());
  els.popupLayoutPill?.addEventListener('click', () => void handleCycleChatLayout());
  els.popupCursorPill?.addEventListener('click', () => void handleCycleAiCursor());
  els.popupBgBrowserPill?.addEventListener('click', () => void handleToggleBrowserBackgroundMode());
  els.popupWindowModePill?.addEventListener('click', () => void handleCycleSwarmWindowMode());
  els.popupSwarmPill?.addEventListener('click', () => void handleOpenDashboard('swarm'));
  els.modeOnClickBtn?.addEventListener('click', () => handleSetDisplayMode('on-click'));
  els.modeAlwaysBtn?.addEventListener('click', () => handleSetDisplayMode('always'));
  els.openVsCodeLink?.addEventListener('click', handleOpenVsCodeClick);
  els.autoLaunchVsCodeBtn?.addEventListener('click', handleToggleAutoLaunchVsCode);
  els.resetOrbPosBtn?.addEventListener('click', handleResetOrbPosition);
  els.openOptionsBtn?.addEventListener('click', handleOpenOptions);

  if (i18n && typeof i18n.onChange === 'function') {
    i18n.onChange(() => {
      render();
    });
  }

  try {
    api?.storage?.onChanged?.addListener((changes, areaName) => {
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
      if (changes[STORAGE_KEY_AUTOMATION_PROFILE]) {
        state.automationProfile = normalizeAutomationProfile(changes[STORAGE_KEY_AUTOMATION_PROFILE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_CHAT_LAYOUT_MODE]) {
        state.chatLayoutMode = normalizeChatLayoutMode(changes[STORAGE_KEY_CHAT_LAYOUT_MODE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_AI_CURSOR_MODE]) {
        state.aiCursorMode = normalizeAiCursorMode(changes[STORAGE_KEY_AI_CURSOR_MODE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_BROWSER_BACKGROUND_MODE]) {
        state.browserBackgroundMode = changes[STORAGE_KEY_BROWSER_BACKGROUND_MODE].newValue !== false;
        changed = true;
      }
      if (changes[STORAGE_KEY_SWARM_WINDOW_MODE]) {
        state.swarmWindowMode = normalizeSwarmWindowMode(changes[STORAGE_KEY_SWARM_WINDOW_MODE].newValue);
        changed = true;
      }
      if (changes[STORAGE_KEY_USAGE]) {
        const usageSummary = summarizeUsageStore(changes[STORAGE_KEY_USAGE].newValue);
        state.accountLabel = usageSummary.accountLabel;
        state.turns5h = usageSummary.turns5h;
        state.todayTurns = usageSummary.todayTurns;
        changed = true;
      }
      if (changes[STORAGE_KEY_SWARM_STATE]) {
        void loadSwarmActiveCounts().then(render);
      }
      if (changed) {
        render();
      }
    });
  } catch {
    // Ignore if extension storage is unavailable.
  }

  hydrateVersion();
  render();
  if (i18n && typeof i18n.ready === 'function') {
    void i18n.ready().then(() => render());
  }
  void refreshState();
})();
