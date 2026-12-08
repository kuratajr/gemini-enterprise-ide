'use strict';

(function initPowertoolsDashboard() {
  const api =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime
      ? globalThis.browser
      : globalThis.chrome;
  const extApi = api;
  const usesPromiseApi =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime === api?.runtime;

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

  const i18n = globalThis.GeUiI18n || null;
  function t(key, vars) {
    if (i18n && typeof i18n.t === 'function') {
      return i18n.t(key, vars);
    }
    return String(key);
  }

  const DEFAULT_HEALTH_URL = 'http://localhost:3006/health';
  const USAGE_STORAGE_KEY = 'mcp_ge_usage_v1';
  const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
  const DASHBOARD_INITIAL_TAB_KEY = 'mcp_dashboard_initial_tab';
  const AUTOMATION_PROFILE_KEY = 'mcp_automation_profile';
  const CHAT_LAYOUT_MODE_KEY = 'mcp_chat_layout_mode';
  const AI_CURSOR_MODE_KEY = 'mcp_ai_cursor_mode';
  const BROWSER_CDP_ENABLED_KEY = 'mcp_browser_cdp_enabled';
  const BROWSER_BACKGROUND_MODE_KEY = 'mcp_browser_background_mode';
  const SWARM_WINDOW_MODE_KEY = 'mcp_swarm_window_mode';
  const SWARM_MAX_WORKERS_KEY = 'mcp_swarm_max_workers';
  const LATENCY_METRICS_KEY = 'mcp_latency_metrics_v1';
  const VALID_TABS = new Set(['overview', 'logs', 'servers', 'swarm']);
  const VALID_SPEED_PROFILES = new Set(['hyper', 'turbo', 'balanced', 'careful']);
  const VALID_CHAT_LAYOUT_MODES = new Set(['pro-wide', 'ultra-wide', 'native']);
  const VALID_CURSOR_MODES = new Set(['fast', 'normal', 'off']);
  const VALID_SWARM_WINDOW_MODES = new Set(['background-pool', 'collapsed-group']);
  const VALID_SWARM_FILTERS = new Set(['all', 'browser', 'cli', 'active']);
  const VALID_FANOUT_SITES = new Set(['business', 'gemini']);
  const CUSTOM_MODEL_SENTINEL = '__custom__';
  const CLI_ENGINES = ['claude', 'codex', 'gemini', 'agy'];
  const LEGACY_ACCOUNT_ID = 'legacy';
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  const DONUT_COLORS = ['#34d399', '#d9b982', '#38bdf8', '#a78bfa', '#f59e0b', '#f87171'];
  const LOG_PAGE_SIZE = 100;

  const state = {
    extVersion: '0.11.0',
    activeTab: 'overview',
    usage: {
      version: 1,
      activeAccountId: null,
      accounts: {},
      events: [],
      softCaps: {},
      softCapsByAccount: {},
      lastRateLimitByModel: {},
      lastRateLimitByAccountModel: {},
    },
    selectedAccountId: null,
    lastObservedActiveAccountId: null,
    hub: {
      endpoint: DEFAULT_HEALTH_URL,
      online: false,
      loading: false,
      data: null,
      error: null,
    },
    screenshot: null,
    controls: {
      automationProfile: 'hyper',
      chatLayoutMode: 'pro-wide',
      aiCursorMode: 'fast',
      cdpEnabled: false,
      cdpSupported: false,
      cdpPermissionGranted: false,
      browserBackgroundMode: true,
      swarmWindowMode: 'background-pool',
      swarmMaxWorkers: 8,
      latencyMetrics: [],
    },
    swarm: {
      seq: 0,
      activeCount: 0,
      maxWorkers: 8,
      workers: [],
      messages: [],
    },
    hubSwarm: {
      available: false,
      error: null,
      maxConcurrent: 6,
      queued: 0,
      running: 0,
      completed: 0,
      total: 0,
      runs: [],
      installedEngines: [],
    },
    swarmFilter: 'all',
    fanoutBusy: false,
    drawer: {
      open: false,
      mode: 'logs',
      runId: null,
      workerName: null,
      name: '',
      engine: '',
      branch: '',
      loading: false,
      meta: '',
      content: '',
      canMerge: false,
      merging: false,
      strategy: 'merge',
    },
    logFilter: {
      model: '',
      errorsOnly: false,
      query: '',
      visibleLimit: LOG_PAGE_SIZE,
    },
    selectedHeatDay: null,
    clearArmedUntil: 0,
  };

  let clearArmTimer = null;
  let pollTimer = null;
  let liveDrawerTimer = null;

  const els = {
    extVersionBadge: document.getElementById('ext-version-badge'),
    hubVersionBadge: document.getElementById('hub-version-badge'),
    langButtons: Array.from(document.querySelectorAll('[data-lang]')),
    accountBadge: document.getElementById('account-badge'),
    accountSelector: document.getElementById('account-selector'),
    globalHubPill: document.getElementById('global-hub-pill'),
    globalHubText: document.getElementById('global-hub-text'),
    globalSwarmPill: document.getElementById('global-swarm-pill'),
    globalSwarmText: document.getElementById('global-swarm-text'),
    refreshAllBtn: document.getElementById('refresh-all-btn'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    tabPanels: {
      overview: document.getElementById('panel-overview'),
      logs: document.getElementById('panel-logs'),
      servers: document.getElementById('panel-servers'),
      swarm: document.getElementById('panel-swarm'),
    },
    tabBadgeLogs: document.getElementById('tab-badge-logs'),
    tabBadgeServers: document.getElementById('tab-badge-servers'),
    tabBadgeSwarm: document.getElementById('tab-badge-swarm'),

    kpiTurns7d: document.getElementById('kpi-turns-7d'),
    kpiTurnsSub: document.getElementById('kpi-turns-sub'),
    kpiTokensTotal: document.getElementById('kpi-tokens-total'),
    kpiTokensSub: document.getElementById('kpi-tokens-sub'),
    kpiSpeedAvg: document.getElementById('kpi-speed-avg'),
    kpiTtftSub: document.getElementById('kpi-ttft-sub'),
    kpiToolRate: document.getElementById('kpi-tool-rate'),
    kpiToolSub: document.getElementById('kpi-tool-sub'),

    speedLatencyPill: document.getElementById('speed-latency-pill'),
    speedLatencyText: document.getElementById('speed-latency-text'),
    speedProfileHint: document.getElementById('speed-profile-hint'),
    speedProfileButtons: Array.from(document.querySelectorAll('[data-speed-profile]')),
    chatLayoutHint: document.getElementById('chat-layout-hint'),
    chatLayoutButtons: Array.from(document.querySelectorAll('[data-chat-layout]')),
    aiCursorHint: document.getElementById('ai-cursor-hint'),
    cursorModeButtons: Array.from(document.querySelectorAll('[data-cursor-mode]')),
    cdpControlTile: document.getElementById('cdp-control-tile'),
    cdpInputBadge: document.getElementById('cdp-input-badge'),
    cdpInputToggle: document.getElementById('cdp-input-toggle'),
    cdpInputStatus: document.getElementById('cdp-input-status'),
    swarmMaxHint: document.getElementById('swarm-max-hint'),
    swarmMaxWorkersSelect: document.getElementById('swarm-max-workers-select'),
    bgBrowserTile: document.getElementById('bg-browser-tile'),
    bgBrowserBadge: document.getElementById('bg-browser-badge'),
    bgKeepalivePill: document.getElementById('bg-keepalive-pill'),
    bgBrowserToggle: document.getElementById('bg-browser-toggle'),
    bgBrowserStatus: document.getElementById('bg-browser-status'),
    swarmWindowModeHint: document.getElementById('swarm-window-mode-hint'),
    swarmWindowModeButtons: Array.from(document.querySelectorAll('[data-swarm-window-mode]')),
    latencyExecAvg: document.getElementById('latency-exec-avg'),
    latencyInsertAvg: document.getElementById('latency-insert-avg'),
    latencySubmitAvg: document.getElementById('latency-submit-avg'),
    latencySampleCount: document.getElementById('latency-sample-count'),
    latencyLastTool: document.getElementById('latency-last-tool'),

    heatmapMonths: document.getElementById('heatmap-months'),
    heatmapGrid: document.getElementById('heatmap-grid'),
    heatmapDetail: document.getElementById('heatmap-detail'),
    modelDonutSegments: document.getElementById('model-donut-segments'),
    donutTotalTurns: document.getElementById('donut-total-turns'),
    modelDistributionList: document.getElementById('model-distribution-list'),

    modelHealthTbody: document.getElementById('model-health-tbody'),
    addSoftCapForm: document.getElementById('add-soft-cap-form'),
    newCapModel: document.getElementById('new-cap-model'),
    newCapFiveHour: document.getElementById('new-cap-five-hour'),
    newCapDaily: document.getElementById('new-cap-daily'),

    logsCountLabel: document.getElementById('logs-count-label'),
    exportLogsBtn: document.getElementById('export-logs-btn'),
    clearLogsBtn: document.getElementById('clear-logs-btn'),
    logModelFilter: document.getElementById('log-model-filter'),
    logErrorsOnly: document.getElementById('log-errors-only'),
    logSearchInput: document.getElementById('log-search-input'),
    logsTbody: document.getElementById('logs-tbody'),
    logsPagination: document.getElementById('logs-pagination'),
    logsLoadMoreBtn: document.getElementById('logs-load-more-btn'),

    hubEndpointSubtitle: document.getElementById('hub-endpoint-subtitle'),
    refreshServersBtn: document.getElementById('refresh-servers-btn'),
    hubStatusGrid: document.getElementById('hub-status-grid'),
    hubOfflineBanner: document.getElementById('hub-offline-banner'),
    extraServersCount: document.getElementById('extra-servers-count'),
    extraServersContainer: document.getElementById('extra-servers-container'),
    hubSecuritySubtitle: document.getElementById('hub-security-subtitle'),
    hubSecurityPill: document.getElementById('hub-security-pill'),
    hubSecurityPillText: document.getElementById('hub-security-pill-text'),
    hubSecurityTransport: document.getElementById('hub-security-transport'),
    hubSecurityAuth: document.getElementById('hub-security-auth'),
    hubEnvHost: document.getElementById('hub-env-host'),
    hubEnvOs: document.getElementById('hub-env-os'),
    hubEnvEditor: document.getElementById('hub-env-editor'),
    hubEnvBrowser: document.getElementById('hub-env-browser'),
    hubCounterOrigins: document.getElementById('hub-counter-origins'),
    hubCounterPaths: document.getElementById('hub-counter-paths'),
    hubCounterSecrets: document.getElementById('hub-counter-secrets'),
    hubCounterUndo: document.getElementById('hub-counter-undo'),
    hubSecurityNote: document.getElementById('hub-security-note'),
    jobsSubtitle: document.getElementById('jobs-subtitle'),
    jobsRunning: document.getElementById('jobs-running'),
    jobsQueued: document.getElementById('jobs-queued'),
    jobsTotal: document.getElementById('jobs-total'),
    jobsTbody: document.getElementById('jobs-tbody'),
    terminalsStatusPill: document.getElementById('terminals-status-pill'),
    terminalsStatusText: document.getElementById('terminals-status-text'),
    terminalsTotal: document.getElementById('terminals-total'),
    terminalsRunning: document.getElementById('terminals-running'),
    terminalsManaged: document.getElementById('terminals-managed'),
    terminalsTbody: document.getElementById('terminals-tbody'),
    refreshScreenshotBtn: document.getElementById('refresh-screenshot-btn'),
    screenshotPreviewBox: document.getElementById('screenshot-preview-box'),

    swarmSummaryMeta: document.getElementById('swarm-summary-meta'),
    swarmKeepalivePill: document.getElementById('swarm-keepalive-pill'),
    swarmKeepaliveText: document.getElementById('swarm-keepalive-text'),
    refreshSwarmBtn: document.getElementById('refresh-swarm-btn'),
    stopAllSwarmBtn: document.getElementById('stop-all-swarm-btn'),
    swarmKpiTabs: document.getElementById('swarm-kpi-tabs'),
    swarmKpiCli: document.getElementById('swarm-kpi-cli'),
    swarmInstalledEngines: document.getElementById('swarm-installed-engines'),
    swarmKpiSeq: document.getElementById('swarm-kpi-seq'),
    swarmFanoutForm: document.getElementById('swarm-fanout-form'),
    swarmFanoutHint: document.getElementById('swarm-fanout-hint'),
    swarmFanoutMode: document.getElementById('swarm-fanout-mode'),
    swarmFanoutSite: document.getElementById('swarm-fanout-site'),
    swarmFanoutWindowMode: document.getElementById('swarm-fanout-window-mode'),
    swarmFanoutModel: document.getElementById('swarm-fanout-model'),
    swarmFanoutModelCustom: document.getElementById('swarm-fanout-model-custom'),
    swarmFanoutCount: document.getElementById('swarm-fanout-count'),
    swarmFanoutWorktree: document.getElementById('swarm-fanout-worktree'),
    swarmFanoutPrompt: document.getElementById('swarm-fanout-prompt'),
    swarmFanoutSubmit: document.getElementById('swarm-fanout-submit'),
    swarmUnifiedCount: document.getElementById('swarm-unified-count'),
    swarmFilterButtons: Array.from(document.querySelectorAll('[data-swarm-filter]')),
    swarmUnifiedTbody: document.getElementById('swarm-unified-tbody'),
    swarmInspectorDrawer: document.getElementById('swarm-inspector-drawer'),
    swarmDrawerModePill: document.getElementById('swarm-drawer-mode-pill'),
    swarmDrawerTitle: document.getElementById('swarm-drawer-title'),
    swarmDrawerBranchChip: document.getElementById('swarm-drawer-branch-chip'),
    swarmDrawerStrategy: document.getElementById('swarm-drawer-strategy'),
    swarmDrawerMergeBtn: document.getElementById('swarm-drawer-merge-btn'),
    swarmDrawerRefreshBtn: document.getElementById('swarm-drawer-refresh-btn'),
    swarmDrawerCopyBtn: document.getElementById('swarm-drawer-copy-btn'),
    swarmDrawerCloseBtn: document.getElementById('swarm-drawer-close-btn'),
    swarmDrawerMeta: document.getElementById('swarm-drawer-meta'),
    swarmDrawerPre: document.getElementById('swarm-drawer-pre'),
    swarmBoardCount: document.getElementById('swarm-board-count'),
    swarmBoardFeed: document.getElementById('swarm-board-feed'),

    toastRegion: document.getElementById('toast-region'),
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        node.setAttribute(key, String(val));
      }
    }
    return node;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function showToast(message, isError) {
    if (!els.toastRegion) return;
    const item = el('div', isError ? 'toast-item toast-error' : 'toast-item', message);
    els.toastRegion.appendChild(item);
    window.setTimeout(() => {
      item.remove();
    }, 3200);
  }

  function formatCompactNumber(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
    return String(Math.round(n));
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  function formatDurationMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '--';
    const val = Number(ms);
    if (val >= 1000) return `${(val / 1000).toFixed(2)}s`;
    return `${Math.round(val)}ms`;
  }

  function formatTimestamp(ts) {
    if (!ts || !Number.isFinite(Number(ts))) return '--';
    const d = new Date(Number(ts));
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
  }

  function formatRelativeTime(ts) {
    if (!ts || !Number.isFinite(Number(ts))) return '--';
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diffSec < 60) return t('common.secAgo', { n: diffSec });
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return t('common.minAgo', { n: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return t('common.hrAgo', { n: diffHr });
    return t('common.dayAgo', { n: Math.floor(diffHr / 24) });
  }

  function toLocalDayKey(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function formatDayDisplay(dayKey) {
    const parts = dayKey.split('-');
    if (parts.length !== 3) return dayKey;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }

  function sanitizeFilenameSegment(value) {
    return String(value || 'account')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'account';
  }

  function detectClientBrowserFamily() {
    if (typeof globalThis.browser !== 'undefined' && typeof globalThis.browser?.runtime?.getBrowserInfo === 'function') {
      return 'Firefox';
    }
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    return /firefox/i.test(ua) ? 'Firefox' : 'Chromium';
  }

  function formatPlatformLong(platform, arch) {
    let name = '--';
    switch (String(platform || '').toLowerCase()) {
      case 'win32':
        name = 'Windows';
        break;
      case 'darwin':
        name = 'macOS';
        break;
      case 'linux':
        name = 'Linux';
        break;
      default:
        if (platform) name = String(platform);
    }
    return name !== '--' && arch ? `${name} · ${arch}` : name;
  }

  function formatEditorLabel(activeEditor, hostMode) {
    const raw = String(activeEditor || '').trim();
    const low = raw.toLowerCase();
    if (low === 'vscode') return 'VS Code';
    if (low === 'neovim' || low === 'nvim') return 'Neovim';
    if (low === 'jetbrains') return 'JetBrains';
    if (low === 'cli') return 'CLI';
    if (raw) return raw;
    if (hostMode === 'vscode') return 'VS Code';
    if (hostMode === 'daemon') return 'CLI';
    return '--';
  }

  async function sendRuntimeMessage(payload) {
    try {
      if (!extApi?.runtime?.sendMessage) {
        return { ok: false, error: 'Extension runtime API unavailable' };
      }
      const res = await callExtApi(extApi.runtime.sendMessage.bind(extApi.runtime), payload);
      return res || { ok: false, error: 'Empty response from background' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function copyToClipboard(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg || t('common.copied'), false);
    } catch {
      showToast(t('common.copyFailed'), true);
    }
  }

  async function resolveHealthEndpoint() {
    try {
      if (!extApi?.storage?.local?.get) return DEFAULT_HEALTH_URL;
      const stored = await callExtApi(extApi.storage.local.get.bind(extApi.storage.local), ['mcpServerUrl']);
      const rawUrl = typeof stored?.mcpServerUrl === 'string' ? stored.mcpServerUrl.trim() : '';
      if (!rawUrl) return DEFAULT_HEALTH_URL;
      const parsed = new URL(rawUrl);
      const protocol = parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
      if (protocol !== 'http:' && protocol !== 'https:') return DEFAULT_HEALTH_URL;
      return `${protocol}//${parsed.host}/health`;
    } catch {
      return DEFAULT_HEALTH_URL;
    }
  }

  function normalizeUsagePayload(raw) {
    const obj = raw && typeof raw === 'object' ? raw : {};
    return {
      version: 1,
      activeAccountId: typeof obj.activeAccountId === 'string' && obj.activeAccountId.trim() ? obj.activeAccountId.trim() : null,
      accounts: obj.accounts && typeof obj.accounts === 'object' ? obj.accounts : {},
      events: Array.isArray(obj.events) ? obj.events : [],
      softCaps: obj.softCaps && typeof obj.softCaps === 'object' ? obj.softCaps : {},
      softCapsByAccount: obj.softCapsByAccount && typeof obj.softCapsByAccount === 'object' ? obj.softCapsByAccount : {},
      lastRateLimitByModel:
        obj.lastRateLimitByModel && typeof obj.lastRateLimitByModel === 'object' ? obj.lastRateLimitByModel : {},
      lastRateLimitByAccountModel:
        obj.lastRateLimitByAccountModel && typeof obj.lastRateLimitByAccountModel === 'object'
          ? obj.lastRateLimitByAccountModel
          : {},
    };
  }

  function getLegacyAccountLabel() {
    return t('topbar.accountLegacyLabel');
  }

  function getAvailableAccounts() {
    const map = new Map();
    const accountsObj = state.usage.accounts || {};
    const legacyLabel = getLegacyAccountLabel();

    for (const [id, info] of Object.entries(accountsObj)) {
      if (!id || !info) continue;
      map.set(id, {
        id,
        label: info.label || (id === LEGACY_ACCOUNT_ID ? legacyLabel : id),
        lastSeenAt: Number(info.lastSeenAt) || 0,
      });
    }

    for (const evt of state.usage.events || []) {
      const id = evt.accountId || LEGACY_ACCOUNT_ID;
      const existing = map.get(id);
      const ts = Number(evt.ts) || 0;
      if (!existing) {
        map.set(id, {
          id,
          label: evt.accountLabel || (id === LEGACY_ACCOUNT_ID ? legacyLabel : id),
          lastSeenAt: ts,
        });
      } else if (ts > existing.lastSeenAt) {
        existing.lastSeenAt = ts;
      }
    }

    for (const id of Object.keys(state.usage.softCapsByAccount || {})) {
      if (id && !map.has(id)) {
        map.set(id, {
          id,
          label: id === LEGACY_ACCOUNT_ID ? legacyLabel : id,
          lastSeenAt: 0,
        });
      }
    }

    for (const key of Object.keys(state.usage.lastRateLimitByAccountModel || {})) {
      const sep = key.indexOf('::');
      if (sep <= 0) continue;
      const id = key.slice(0, sep);
      if (id && !map.has(id)) {
        map.set(id, {
          id,
          label: id === LEGACY_ACCOUNT_ID ? legacyLabel : id,
          lastSeenAt: 0,
        });
      }
    }

    const activeId = state.usage.activeAccountId;
    if (activeId && !map.has(activeId)) {
      map.set(activeId, { id: activeId, label: activeId, lastSeenAt: Date.now() });
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.id === activeId && b.id !== activeId) return -1;
      if (b.id === activeId && a.id !== activeId) return 1;
      const aLegacy = a.id === LEGACY_ACCOUNT_ID ? 1 : 0;
      const bLegacy = b.id === LEGACY_ACCOUNT_ID ? 1 : 0;
      if (aLegacy !== bLegacy) return aLegacy - bLegacy;
      return b.lastSeenAt - a.lastSeenAt;
    });
  }

  function syncSelectedAccount() {
    const accounts = getAvailableAccounts();
    const activeId = state.usage.activeAccountId;

    if (activeId && activeId !== state.lastObservedActiveAccountId) {
      state.lastObservedActiveAccountId = activeId;
      state.selectedAccountId = activeId;
      return accounts;
    }

    if (state.selectedAccountId && accounts.some(a => a.id === state.selectedAccountId)) {
      return accounts;
    }

    if (activeId && accounts.some(a => a.id === activeId)) {
      state.selectedAccountId = activeId;
      return accounts;
    }

    const firstReal = accounts.find(a => a.id !== LEGACY_ACCOUNT_ID);
    if (firstReal) {
      state.selectedAccountId = firstReal.id;
      return accounts;
    }

    state.selectedAccountId = accounts.length > 0 ? accounts[0].id : null;
    return accounts;
  }

  function getSelectedAccountInfo() {
    if (!state.selectedAccountId) return null;
    const accounts = getAvailableAccounts();
    return accounts.find(a => a.id === state.selectedAccountId) || {
      id: state.selectedAccountId,
      label: state.selectedAccountId,
      lastSeenAt: 0,
    };
  }

  /** Strict single-account event filter — NEVER combines multiple accounts. */
  function getSelectedAccountEvents() {
    if (!state.selectedAccountId) return [];
    return (state.usage.events || []).filter(
      evt => (evt.accountId || LEGACY_ACCOUNT_ID) === state.selectedAccountId,
    );
  }

  function getSelectedAccountSoftCaps() {
    if (!state.selectedAccountId) return {};
    const scoped = state.usage.softCapsByAccount?.[state.selectedAccountId];
    if (scoped && typeof scoped === 'object') return scoped;
    if (state.selectedAccountId === LEGACY_ACCOUNT_ID) {
      return state.usage.softCaps || {};
    }
    return {};
  }

  function getSelectedAccountRateLimits() {
    const out = {};
    if (!state.selectedAccountId) return out;
    const prefix = `${state.selectedAccountId}::`;
    for (const [key, mark] of Object.entries(state.usage.lastRateLimitByAccountModel || {})) {
      if (!key.startsWith(prefix)) continue;
      const model = key.slice(prefix.length);
      if (model && mark) out[model] = mark;
    }
    return out;
  }

  function renderAccountSelector() {
    if (!els.accountSelector || !els.accountBadge) return;
    const accounts = syncSelectedAccount();

    clearNode(els.accountSelector);
    if (accounts.length === 0) {
      const opt = el('option', '', t('topbar.accountNone'));
      opt.value = '';
      opt.disabled = true;
      opt.selected = true;
      els.accountSelector.appendChild(opt);
      els.accountSelector.disabled = true;
      els.accountBadge.textContent = t('topbar.accountNoSession');
      els.accountBadge.classList.remove('account-badge-secondary');
      els.accountBadge.classList.add('account-badge-legacy');
      return;
    }

    els.accountSelector.disabled = false;
    for (const acc of accounts) {
      const isCurrent = acc.id === state.usage.activeAccountId;
      const suffix = isCurrent
        ? t('topbar.accountSuffixCurrent')
        : acc.id === LEGACY_ACCOUNT_ID
          ? t('topbar.accountSuffixLegacy')
          : '';
      const opt = el('option', '', `${acc.label}${suffix}`);
      opt.value = acc.id;
      if (acc.id === state.selectedAccountId) {
        opt.selected = true;
      }
      els.accountSelector.appendChild(opt);
    }

    els.accountBadge.classList.remove('account-badge-secondary', 'account-badge-legacy');
    if (state.selectedAccountId === LEGACY_ACCOUNT_ID) {
      els.accountBadge.textContent = t('topbar.accountLegacy');
      els.accountBadge.classList.add('account-badge-legacy');
    } else if (state.selectedAccountId === state.usage.activeAccountId) {
      els.accountBadge.textContent = t('topbar.accountCurrent');
    } else {
      els.accountBadge.textContent = t('topbar.accountViewing');
      els.accountBadge.classList.add('account-badge-secondary');
    }
  }

  async function loadUsageData() {
    const res = await sendRuntimeMessage({ type: 'mcp:usage-get-summary' });
    if (res && res.ok && res.data) {
      state.usage = normalizeUsagePayload(res.data);
    }
    renderUsageViews();
  }

  async function loadHubHealth() {
    state.hub.loading = true;
    const endpoint = await resolveHealthEndpoint();
    state.hub.endpoint = endpoint;
    if (els.hubEndpointSubtitle) {
      els.hubEndpointSubtitle.textContent = `Endpoint: ${endpoint}`;
    }

    // Prefer background `mcp:get-hub-health` (attaches auto-paired loopback Bearer token cleanly).
    const bgRes = await sendRuntimeMessage({ type: 'mcp:get-hub-health' });
    if (bgRes && bgRes.ok && bgRes.health && typeof bgRes.health === 'object') {
      state.hub.online = true;
      state.hub.data = bgRes.health;
      state.hub.error = null;
      state.hub.loading = false;
      renderGlobalBadges();
      renderServersTab();
      return;
    }

    const bgUnsupported =
      !bgRes || /unhandled|unavailable|empty response/i.test(String(bgRes.error || ''));
    if (!bgUnsupported) {
      state.hub.online = false;
      state.hub.data = null;
      state.hub.error = bgRes.error || 'Hub offline';
      state.hub.loading = false;
      renderGlobalBadges();
      renderServersTab();
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const json = await response.json();
      state.hub.online = true;
      state.hub.data = json;
      state.hub.error = null;
    } catch (error) {
      state.hub.online = false;
      state.hub.data = null;
      state.hub.error = error instanceof Error ? error.message : String(error);
    } finally {
      window.clearTimeout(timeoutId);
      state.hub.loading = false;
    }
    renderGlobalBadges();
    renderServersTab();
  }

  function normalizeAutomationProfile(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VALID_SPEED_PROFILES.has(raw) ? raw : 'hyper';
  }

  function normalizeChatLayoutMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VALID_CHAT_LAYOUT_MODES.has(raw) ? raw : 'pro-wide';
  }

  function normalizeAiCursorMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VALID_CURSOR_MODES.has(raw) ? raw : 'fast';
  }

  function normalizeSwarmWindowMode(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VALID_SWARM_WINDOW_MODES.has(raw) ? raw : 'background-pool';
  }

  function swarmWindowModeLabel(mode) {
    return normalizeSwarmWindowMode(mode) === 'collapsed-group'
      ? t('controls.windowModeGroup')
      : t('controls.windowModePool');
  }

  function swarmWindowModeHintText(mode) {
    return normalizeSwarmWindowMode(mode) === 'collapsed-group'
      ? t('controls.windowModeHintGroup')
      : t('controls.windowModeHintPool');
  }

  function normalizeModelName(raw) {
    const cleaned = typeof raw === 'string' ? raw.trim() : '';
    if (!cleaned || cleaned.toLowerCase() === 'auto') return '';
    return cleaned;
  }

  function resolveSelectedFanoutModel() {
    const selected = els.swarmFanoutModel ? els.swarmFanoutModel.value : '';
    if (selected === CUSTOM_MODEL_SENTINEL) {
      return normalizeModelName(els.swarmFanoutModelCustom?.value);
    }
    return normalizeModelName(selected);
  }

  function normalizeFanoutSite(value) {
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VALID_FANOUT_SITES.has(raw) ? raw : 'business';
  }

  function formatFanoutSiteLabel(site) {
    return normalizeFanoutSite(site) === 'gemini' ? 'gemini.google.com' : 'business.gemini.google';
  }

  function normalizeSwarmMaxWorkers(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 8;
    return Math.min(12, Math.max(4, Math.round(n)));
  }

  function isCdpPlatformSupported() {
    if (detectClientBrowserFamily() === 'Firefox') return false;
    return Boolean(api?.debugger);
  }

  function computeLatencyStats(samples) {
    const list = Array.isArray(samples) ? samples : [];
    let totalSum = 0;
    let totalCount = 0;
    let execSum = 0;
    let execCount = 0;
    let insertSum = 0;
    let insertCount = 0;
    let submitSum = 0;
    let submitCount = 0;
    let lastSample = null;

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const execMs = Number(item.execMs);
      const insertMs = Number(item.insertMs);
      const submitMs = Number(item.submitMs);
      let sampleTotal = 0;
      let hasAny = false;

      if (item.execMs !== undefined && item.execMs !== null && Number.isFinite(execMs) && execMs >= 0) {
        execSum += execMs;
        execCount += 1;
        sampleTotal += execMs;
        hasAny = true;
      }
      if (item.insertMs !== undefined && item.insertMs !== null && Number.isFinite(insertMs) && insertMs >= 0) {
        insertSum += insertMs;
        insertCount += 1;
        sampleTotal += insertMs;
        hasAny = true;
      }
      if (item.submitMs !== undefined && item.submitMs !== null && Number.isFinite(submitMs) && submitMs >= 0) {
        submitSum += submitMs;
        submitCount += 1;
        sampleTotal += submitMs;
        hasAny = true;
      }
      if (hasAny) {
        totalSum += sampleTotal;
        totalCount += 1;
        lastSample = item;
      }
    }

    return {
      count: totalCount,
      avgTotalMs: totalCount > 0 ? totalSum / totalCount : null,
      avgExecMs: execCount > 0 ? execSum / execCount : null,
      avgInsertMs: insertCount > 0 ? insertSum / insertCount : null,
      avgSubmitMs: submitCount > 0 ? submitSum / submitCount : null,
      lastSample,
    };
  }

  function formatElapsedDuration(startTs, endTs) {
    const start = Number(startTs);
    if (!Number.isFinite(start) || start <= 0) return '--';
    const end = Number.isFinite(Number(endTs)) && Number(endTs) > 0 ? Number(endTs) : Date.now();
    const diffMs = Math.max(0, end - start);
    if (diffMs < 1000) return `${Math.round(diffMs)}ms`;
    const totalSec = diffMs / 1000;
    if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = Math.floor(totalSec % 60);
    if (mins < 60) return `${mins}m ${secs}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }

  function speedProfileHintText(profile) {
    switch (profile) {
      case 'turbo':
        return t('controls.speedHintTurbo');
      case 'balanced':
        return t('controls.speedHintBalanced');
      case 'careful':
        return t('controls.speedHintCareful');
      default:
        return t('controls.speedHintHyper');
    }
  }

  function chatLayoutHintText(mode) {
    switch (mode) {
      case 'ultra-wide':
        return t('controls.layoutHintUltraWide');
      case 'native':
        return t('controls.layoutHintNative');
      default:
        return t('controls.layoutHintProWide');
    }
  }

  function chatLayoutLabelText(mode) {
    switch (mode) {
      case 'ultra-wide':
        return t('controls.layoutUltraWide');
      case 'native':
        return t('controls.layoutNative');
      default:
        return t('controls.layoutProWide');
    }
  }

  function cursorModeHintText(mode) {
    switch (mode) {
      case 'normal':
        return t('controls.cursorHintNormal');
      case 'off':
        return t('controls.cursorHintOff');
      default:
        return t('controls.cursorHintFast');
    }
  }

  async function saveLocalStorageKeys(patch) {
    if (!api?.storage?.local?.set) return false;
    try {
      await callExtApi(api.storage.local.set.bind(api.storage.local), patch);
      return true;
    } catch {
      return false;
    }
  }

  async function loadControlPreferences() {
    const cdpSupported = isCdpPlatformSupported();
    state.controls.cdpSupported = cdpSupported;

    try {
      if (api?.storage?.local?.get) {
        const stored = await callExtApi(api.storage.local.get.bind(api.storage.local), [
          AUTOMATION_PROFILE_KEY,
          CHAT_LAYOUT_MODE_KEY,
          AI_CURSOR_MODE_KEY,
          BROWSER_CDP_ENABLED_KEY,
          BROWSER_BACKGROUND_MODE_KEY,
          SWARM_WINDOW_MODE_KEY,
          SWARM_MAX_WORKERS_KEY,
          LATENCY_METRICS_KEY,
        ]);
        state.controls.automationProfile = normalizeAutomationProfile(stored?.[AUTOMATION_PROFILE_KEY]);
        state.controls.chatLayoutMode = normalizeChatLayoutMode(stored?.[CHAT_LAYOUT_MODE_KEY]);
        state.controls.aiCursorMode = normalizeAiCursorMode(stored?.[AI_CURSOR_MODE_KEY]);
        state.controls.cdpEnabled = cdpSupported ? Boolean(stored?.[BROWSER_CDP_ENABLED_KEY]) : false;
        state.controls.browserBackgroundMode = stored?.[BROWSER_BACKGROUND_MODE_KEY] !== false;
        state.controls.swarmWindowMode = normalizeSwarmWindowMode(stored?.[SWARM_WINDOW_MODE_KEY]);
        state.controls.swarmMaxWorkers = normalizeSwarmMaxWorkers(stored?.[SWARM_MAX_WORKERS_KEY]);
        state.controls.latencyMetrics = Array.isArray(stored?.[LATENCY_METRICS_KEY])
          ? stored[LATENCY_METRICS_KEY]
          : [];
        if (els.swarmFanoutWindowMode) {
          els.swarmFanoutWindowMode.value = state.controls.swarmWindowMode;
        }
        if (!state.swarm.workers.length) {
          state.swarm.maxWorkers = state.controls.swarmMaxWorkers;
        }
      }
    } catch {
      // Keep safe defaults.
    }

    state.controls.cdpPermissionGranted = cdpSupported;

    renderSpeedAndCursorCard();
    renderGlobalBadges();
    updateFanoutHint();
    renderSwarmKeepAliveBadge();
  }

  async function handleSetAutomationProfile(profile) {
    const next = normalizeAutomationProfile(profile);
    state.controls.automationProfile = next;
    renderSpeedAndCursorCard();
    const ok = await saveLocalStorageKeys({ [AUTOMATION_PROFILE_KEY]: next });
    showToast(
      ok ? t('controls.speedToastOk', { profile: next.toUpperCase() }) : t('controls.speedToastErr'),
      !ok,
    );
  }

  async function handleSetChatLayoutMode(mode) {
    const next = normalizeChatLayoutMode(mode);
    state.controls.chatLayoutMode = next;
    renderSpeedAndCursorCard();
    const ok = await saveLocalStorageKeys({ [CHAT_LAYOUT_MODE_KEY]: next });
    showToast(
      ok ? t('controls.layoutToastOk', { mode: chatLayoutLabelText(next) }) : t('controls.layoutToastErr'),
      !ok,
    );
  }

  async function handleSetAiCursorMode(mode) {
    const next = normalizeAiCursorMode(mode);
    state.controls.aiCursorMode = next;
    renderSpeedAndCursorCard();
    const ok = await saveLocalStorageKeys({ [AI_CURSOR_MODE_KEY]: next });
    showToast(
      ok ? t('controls.cursorToastOk', { mode: next.toUpperCase() }) : t('controls.cursorToastErr'),
      !ok,
    );
  }

  async function handleToggleCdpInput() {
    if (!state.controls.cdpSupported) {
      showToast(t('controls.cdpToastUnsupported'), true);
      return;
    }

    const nextEnabled = !state.controls.cdpEnabled;
    state.controls.cdpEnabled = nextEnabled;
    state.controls.cdpPermissionGranted = true;
    renderSpeedAndCursorCard();
    const ok = await saveLocalStorageKeys({ [BROWSER_CDP_ENABLED_KEY]: nextEnabled });
    showToast(
      ok
        ? nextEnabled
          ? t('controls.cdpToastOn')
          : t('controls.cdpToastOff')
        : t('controls.cdpToastErr'),
      !ok,
    );
  }

  async function handleSetSwarmMaxWorkers(rawVal) {
    const nextMax = normalizeSwarmMaxWorkers(rawVal);
    state.controls.swarmMaxWorkers = nextMax;
    state.swarm.maxWorkers = nextMax;
    renderSpeedAndCursorCard();
    renderGlobalBadges();
    renderSwarmTab();
    const ok = await saveLocalStorageKeys({ [SWARM_MAX_WORKERS_KEY]: nextMax });
    showToast(
      ok ? t('controls.swarmMaxToastOk', { count: nextMax }) : t('controls.swarmMaxToastErr'),
      !ok,
    );
  }

  async function handleToggleBrowserBackgroundMode() {
    const nextEnabled = !state.controls.browserBackgroundMode;
    state.controls.browserBackgroundMode = nextEnabled;
    renderSpeedAndCursorCard();
    renderSwarmKeepAliveBadge();
    const ok = await saveLocalStorageKeys({ [BROWSER_BACKGROUND_MODE_KEY]: nextEnabled });
    showToast(
      ok
        ? nextEnabled
          ? t('controls.bgBrowserToastOn')
          : t('controls.bgBrowserToastOff')
        : t('controls.bgBrowserToastErr'),
      !ok,
    );
  }

  async function handleSetSwarmWindowMode(rawMode) {
    const nextMode = normalizeSwarmWindowMode(rawMode);
    state.controls.swarmWindowMode = nextMode;
    if (els.swarmFanoutWindowMode) {
      els.swarmFanoutWindowMode.value = nextMode;
    }
    renderSpeedAndCursorCard();
    updateFanoutHint();
    const ok = await saveLocalStorageKeys({ [SWARM_WINDOW_MODE_KEY]: nextMode });
    showToast(
      ok
        ? t('controls.windowModeToastOk', { mode: swarmWindowModeLabel(nextMode) })
        : t('controls.windowModeToastErr'),
      !ok,
    );
  }

  function renderSwarmKeepAliveBadge() {
    if (!els.swarmKeepalivePill || !els.swarmKeepaliveText) return;
    const enabled = state.controls.browserBackgroundMode !== false;
    els.swarmKeepalivePill.classList.remove('status-ok', 'status-neutral');
    els.swarmKeepalivePill.classList.add(enabled ? 'status-ok' : 'status-neutral');
    els.swarmKeepaliveText.textContent = enabled ? t('swarm.keepAliveActive') : t('controls.bgBrowserBadgeOff');
    els.swarmKeepalivePill.title = enabled ? t('controls.keepAliveTooltip') : t('controls.bgBrowserStatusOff');
  }

  function renderSpeedAndCursorCard() {
    const ctrl = state.controls;

    if (els.speedProfileHint) {
      els.speedProfileHint.textContent = speedProfileHintText(ctrl.automationProfile);
    }
    for (const btn of els.speedProfileButtons) {
      const isSelected = btn.dataset.speedProfile === ctrl.automationProfile;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    if (els.chatLayoutHint) {
      els.chatLayoutHint.textContent = chatLayoutHintText(ctrl.chatLayoutMode);
    }
    for (const btn of els.chatLayoutButtons) {
      const isSelected = btn.dataset.chatLayout === ctrl.chatLayoutMode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    if (els.aiCursorHint) {
      els.aiCursorHint.textContent = cursorModeHintText(ctrl.aiCursorMode);
    }
    for (const btn of els.cursorModeButtons) {
      const isSelected = btn.dataset.cursorMode === ctrl.aiCursorMode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    if (els.cdpControlTile && els.cdpInputToggle && els.cdpInputStatus && els.cdpInputBadge) {
      if (!ctrl.cdpSupported) {
        els.cdpControlTile.classList.add('is-unsupported');
        els.cdpInputToggle.disabled = true;
        els.cdpInputToggle.setAttribute('aria-checked', 'false');
        els.cdpInputToggle.classList.add('is-hidden');
        els.cdpInputBadge.textContent = t('controls.cdpBadgeFirefox');
        els.cdpInputStatus.textContent = t('controls.cdpStatusFirefox');
      } else {
        els.cdpControlTile.classList.remove('is-unsupported');
        els.cdpInputToggle.disabled = false;
        els.cdpInputToggle.classList.remove('is-hidden');
        els.cdpInputToggle.setAttribute('aria-checked', String(ctrl.cdpEnabled));
        if (ctrl.cdpEnabled) {
          els.cdpInputBadge.textContent = t('controls.cdpBadgeActive');
          els.cdpInputStatus.textContent = t('controls.cdpStatusOn');
        } else {
          els.cdpInputBadge.textContent = t('controls.cdpBadgeChromium');
          els.cdpInputStatus.textContent = t('controls.cdpStatusOff');
        }
      }
    }

    if (els.swarmMaxWorkersSelect) {
      const allowedValues = ['4', '6', '8', '10', '12'];
      const nearest = allowedValues.reduce((best, curr) =>
        Math.abs(Number(curr) - ctrl.swarmMaxWorkers) < Math.abs(Number(best) - ctrl.swarmMaxWorkers) ? curr : best,
      );
      els.swarmMaxWorkersSelect.value = nearest;
    }
    if (els.swarmMaxHint) {
      els.swarmMaxHint.textContent = t('controls.swarmMaxHint', { count: ctrl.swarmMaxWorkers });
    }

    if (els.bgBrowserToggle && els.bgBrowserStatus && els.bgBrowserBadge) {
      const bgOn = ctrl.browserBackgroundMode !== false;
      els.bgBrowserToggle.setAttribute('aria-checked', String(bgOn));
      els.bgBrowserBadge.textContent = bgOn ? t('controls.bgBrowserBadgeOn') : t('controls.bgBrowserBadgeOff');
      els.bgBrowserStatus.textContent = bgOn ? t('controls.bgBrowserStatusOn') : t('controls.bgBrowserStatusOff');
      els.bgBrowserStatus.title = t('controls.bgBrowserDesc');
      if (els.bgKeepalivePill) {
        els.bgKeepalivePill.textContent = t('controls.keepAliveBadge');
        els.bgKeepalivePill.classList.toggle('is-off', !bgOn);
        els.bgKeepalivePill.title = t('controls.keepAliveTooltip');
      }
    }

    if (els.swarmWindowModeHint) {
      els.swarmWindowModeHint.textContent = swarmWindowModeHintText(ctrl.swarmWindowMode);
    }
    for (const btn of els.swarmWindowModeButtons) {
      const isSelected = btn.dataset.swarmWindowMode === ctrl.swarmWindowMode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }
    if (els.swarmFanoutWindowMode && els.swarmFanoutWindowMode.value !== ctrl.swarmWindowMode) {
      els.swarmFanoutWindowMode.value = ctrl.swarmWindowMode;
    }

    const stats = computeLatencyStats(ctrl.latencyMetrics);
    if (els.speedLatencyPill && els.speedLatencyText) {
      els.speedLatencyPill.classList.remove('status-ok', 'status-warn', 'status-danger', 'status-neutral');
      if (stats.avgTotalMs === null) {
        els.speedLatencyPill.classList.add('status-neutral');
        els.speedLatencyText.textContent = t('controls.latencyChecking');
        els.speedLatencyPill.title = t('controls.latencyTooltipEmpty');
      } else {
        const cls =
          stats.avgTotalMs <= 1000 ? 'status-ok' : stats.avgTotalMs <= 3000 ? 'status-warn' : 'status-danger';
        els.speedLatencyPill.classList.add(cls);
        els.speedLatencyText.textContent = t('controls.latencyAvg', {
          avg: formatDurationMs(stats.avgTotalMs),
          count: stats.count,
        });
        els.speedLatencyPill.title = t('controls.latencyTooltip', {
          exec: formatDurationMs(stats.avgExecMs),
          insert: formatDurationMs(stats.avgInsertMs),
          submit: formatDurationMs(stats.avgSubmitMs),
        });
      }
    }

    if (els.latencyExecAvg) els.latencyExecAvg.textContent = formatDurationMs(stats.avgExecMs);
    if (els.latencyInsertAvg) els.latencyInsertAvg.textContent = formatDurationMs(stats.avgInsertMs);
    if (els.latencySubmitAvg) els.latencySubmitAvg.textContent = formatDurationMs(stats.avgSubmitMs);
    if (els.latencySampleCount) els.latencySampleCount.textContent = String(stats.count);
    if (els.latencyLastTool) {
      if (stats.lastSample) {
        const toolName = stats.lastSample.toolName || 'tool';
        els.latencyLastTool.textContent = t('controls.latencyLatest', {
          tool: toolName,
          rel: formatRelativeTime(stats.lastSample.ts),
        });
      } else {
        els.latencyLastTool.textContent = t('controls.latencyEmpty');
      }
    }
  }

  async function loadLastScreenshot() {
    const res = await sendRuntimeMessage({ type: 'mcp:browser-get-last-screenshot' });
    if (res && res.ok) {
      state.screenshot = res.screenshot || null;
    }
    renderScreenshotPreview();
  }

  async function fetchBrowserSwarmState() {
    let res = await sendRuntimeMessage({ type: 'mcp:get-swarm-dashboard-state' });
    if (!res || !res.ok) {
      const fallback = await sendRuntimeMessage({ type: 'mcp:swarm-get-state' });
      if (fallback && fallback.ok) res = fallback;
    }
    if (res && res.ok) {
      state.swarm = {
        seq: Number(res.seq) || 0,
        activeCount: Number(res.activeCount) || 0,
        maxWorkers: Number(res.maxWorkers) || state.controls.swarmMaxWorkers || 8,
        workers: Array.isArray(res.workers) ? res.workers : [],
        messages: Array.isArray(res.messages) ? res.messages : [],
      };
    }
  }

  async function fetchHubSwarmAgents() {
    const res = await sendRuntimeMessage({ type: 'mcp:swarm-hub-agents' });
    const data = res && res.data && typeof res.data === 'object' && Array.isArray(res.data.runs) ? res.data : res;
    if (res && res.ok && data) {
      const runs = Array.isArray(data.runs) ? data.runs : [];
      const running = Number.isFinite(Number(data.running))
        ? Number(data.running)
        : runs.filter(r => r && r.status === 'running').length;
      const queued = Number.isFinite(Number(data.queued))
        ? Number(data.queued)
        : runs.filter(r => r && r.status === 'queued').length;
      state.hubSwarm = {
        available: true,
        error: null,
        maxConcurrent: Number(data.maxConcurrent) || 6,
        queued,
        running,
        completed: Number(data.completed) || 0,
        total: Number(data.total) || runs.length,
        runs,
        installedEngines: Array.isArray(data.installedEngines) ? data.installedEngines : [],
      };
    } else {
      state.hubSwarm = {
        ...state.hubSwarm,
        available: false,
        error: res?.error || t('servers.extraOffline'),
        queued: 0,
        running: 0,
        runs: Array.isArray(state.hubSwarm.runs) ? state.hubSwarm.runs : [],
      };
    }
  }

  async function loadSwarmState() {
    await Promise.all([fetchBrowserSwarmState(), fetchHubSwarmAgents()]);
    renderGlobalBadges();
    renderSwarmTab();
    if (state.drawer.open && state.drawer.mode === 'logs' && state.drawer.runId && !state.drawer.loading) {
      const activeRun = (state.hubSwarm.runs || []).find(r => r && r.runId === state.drawer.runId);
      if (activeRun && (activeRun.status === 'running' || activeRun.status === 'queued')) {
        void refreshActiveDrawer(true);
      }
    }
  }

  function getActiveCliSwarmCount() {
    return (Number(state.hubSwarm.running) || 0) + (Number(state.hubSwarm.queued) || 0);
  }

  function renderGlobalBadges() {
    if (els.extVersionBadge) {
      els.extVersionBadge.textContent = `v${state.extVersion}`;
      els.extVersionBadge.title = t('topbar.extVersionTooltip', { ext: state.extVersion });
    }

    if (els.hubVersionBadge) {
      els.hubVersionBadge.classList.remove('is-synced', 'is-mismatch', 'is-offline');
      if (state.hub.online && state.hub.data) {
        const rawHubVer = String(state.hub.data.version || '').trim().replace(/^v/i, '');
        if (!rawHubVer) {
          els.hubVersionBadge.classList.add('is-offline');
          els.hubVersionBadge.textContent = 'Hub --';
          els.hubVersionBadge.title = '';
        } else if (rawHubVer === state.extVersion) {
          els.hubVersionBadge.classList.add('is-synced');
          els.hubVersionBadge.textContent = t('topbar.hubVersionMatch', { version: rawHubVer });
          els.hubVersionBadge.title = t('topbar.hubVersionTooltipMatch', { ext: state.extVersion, hub: rawHubVer });
        } else {
          els.hubVersionBadge.classList.add('is-mismatch');
          els.hubVersionBadge.textContent = t('topbar.hubVersionMismatch', { hub: rawHubVer, ext: state.extVersion });
          els.hubVersionBadge.title = t('topbar.hubVersionTooltipMismatch', { ext: state.extVersion, hub: rawHubVer });
        }
      } else {
        els.hubVersionBadge.classList.add('is-offline');
        els.hubVersionBadge.textContent = t('topbar.hubVersionOffline');
        els.hubVersionBadge.title = t('topbar.hubVersionTooltipOffline');
      }
    }

    if (els.globalHubPill && els.globalHubText) {
      els.globalHubPill.classList.remove('status-ok', 'status-danger', 'status-neutral');
      if (state.hub.online && state.hub.data) {
        els.globalHubPill.classList.add('status-ok');
        const toolCount = Number(state.hub.data.tools ?? 0);
        const port = state.hub.data.port ?? 3006;
        els.globalHubText.textContent = t('topbar.hubOnline', { port, tools: toolCount });
      } else {
        els.globalHubPill.classList.add('status-danger');
        els.globalHubText.textContent = t('topbar.hubOffline');
      }
    }

    if (els.tabBadgeServers) {
      if (state.hub.online && state.hub.data) {
        const extra = Array.isArray(state.hub.data.extraServers) ? state.hub.data.extraServers.length : 0;
        els.tabBadgeServers.textContent = String(1 + extra);
      } else {
        els.tabBadgeServers.textContent = 'OFF';
      }
    }

    const browserWorkers = Array.isArray(state.swarm.workers) ? state.swarm.workers : [];
    const authRequiredCount = browserWorkers.filter(
      w => w && String(w.status || '').toLowerCase() === 'auth_required',
    ).length;
    const browserActive = Number(state.swarm.activeCount) || 0;
    const browserMax = Number(state.swarm.maxWorkers) || state.controls.swarmMaxWorkers || 8;
    const cliActive = getActiveCliSwarmCount();
    const totalActive = browserActive + cliActive;

    if (els.globalSwarmPill && els.globalSwarmText) {
      els.globalSwarmPill.classList.remove('status-ok', 'status-warn', 'status-auth-required', 'status-neutral');
      els.globalSwarmPill.classList.add(
        authRequiredCount > 0 ? 'status-auth-required' : totalActive > 0 ? 'status-ok' : 'status-neutral',
      );
      const baseSwarmLabel =
        cliActive > 0
          ? t('topbar.swarmBadgeHybrid', { browser: browserActive, max: browserMax, cli: cliActive })
          : t('topbar.swarmBadge', { browser: browserActive, max: browserMax });
      els.globalSwarmText.textContent =
        authRequiredCount > 0
          ? `${baseSwarmLabel}${t('swarm.authCountPart', { auth: authRequiredCount })}`
          : baseSwarmLabel;
    }

    if (els.tabBadgeSwarm) {
      els.tabBadgeSwarm.textContent = String(totalActive);
    }
  }

  function renderUsageViews() {
    renderAccountSelector();
    const accountEvents = getSelectedAccountEvents();
    if (els.tabBadgeLogs) {
      els.tabBadgeLogs.textContent = String(accountEvents.length);
    }
    if (els.clearLogsBtn) {
      els.clearLogsBtn.disabled = !state.selectedAccountId || accountEvents.length === 0;
    }
    if (els.exportLogsBtn) {
      els.exportLogsBtn.disabled = !state.selectedAccountId;
    }
    renderKpis(accountEvents);
    renderHeatmap(accountEvents);
    renderModelDistribution(accountEvents);
    renderModelHealthTable(accountEvents);
    syncLogModelFilterOptions(accountEvents);
    renderLogsTable(accountEvents);
  }

  function renderKpis(events) {
    const now = Date.now();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const fiveHoursAgo = now - FIVE_HOURS_MS;
    const todayKey = toLocalDayKey(new Date(now));

    let turns7d = 0;
    let turnsToday = 0;
    let turns5h = 0;
    let totalIn = 0;
    let totalOut = 0;
    let speedSum = 0;
    let speedCount = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let totalToolCalls = 0;
    let totalToolErrors = 0;

    for (const evt of events) {
      const ts = Number(evt.ts) || 0;
      if (ts >= sevenDaysAgo) turns7d += 1;
      if (ts >= fiveHoursAgo) turns5h += 1;
      if (toLocalDayKey(new Date(ts)) === todayKey) turnsToday += 1;

      totalIn += Number(evt.estInTokens) || 0;
      totalOut += Number(evt.estOutTokens) || 0;

      if (evt.tokPerSec !== null && evt.tokPerSec !== undefined && Number.isFinite(Number(evt.tokPerSec)) && Number(evt.tokPerSec) > 0) {
        speedSum += Number(evt.tokPerSec);
        speedCount += 1;
      }
      if (evt.ttftMs !== null && evt.ttftMs !== undefined && Number.isFinite(Number(evt.ttftMs)) && Number(evt.ttftMs) >= 0) {
        ttftSum += Number(evt.ttftMs);
        ttftCount += 1;
      }

      totalToolCalls += Number(evt.toolCalls) || 0;
      totalToolErrors += Number(evt.toolErrors) || 0;
    }

    if (els.kpiTurns7d) els.kpiTurns7d.textContent = String(turns7d);
    if (els.kpiTurnsSub) {
      els.kpiTurnsSub.textContent = t('kpi.turnsSub', { turns5h, today: turnsToday, total: events.length });
    }

    if (els.kpiTokensTotal) els.kpiTokensTotal.textContent = formatCompactNumber(totalIn + totalOut);
    if (els.kpiTokensSub) {
      els.kpiTokensSub.textContent = t('kpi.tokensSub', {
        inTok: formatCompactNumber(totalIn),
        outTok: formatCompactNumber(totalOut),
      });
    }

    if (els.kpiSpeedAvg) {
      els.kpiSpeedAvg.textContent = speedCount > 0 ? `${(speedSum / speedCount).toFixed(1)} tok/s` : '--';
    }
    if (els.kpiTtftSub) {
      els.kpiTtftSub.textContent = t('kpi.ttftSub', {
        val: ttftCount > 0 ? formatDurationMs(ttftSum / ttftCount) : '--',
      });
    }

    if (els.kpiToolRate && els.kpiToolSub) {
      if (totalToolCalls > 0) {
        const succeeded = Math.max(0, totalToolCalls - totalToolErrors);
        const pct = (succeeded / totalToolCalls) * 100;
        els.kpiToolRate.textContent = `${pct.toFixed(1)}%`;
        els.kpiToolSub.textContent = t('kpi.toolSub', {
          ok: succeeded,
          total: totalToolCalls,
          err: totalToolErrors,
        });
      } else {
        els.kpiToolRate.textContent = '--';
        els.kpiToolSub.textContent = t('kpi.toolSubEmpty');
      }
    }
  }

  function renderHeatmap(events) {
    if (!els.heatmapGrid || !els.heatmapMonths) return;

    const byDay = new Map();
    for (const evt of events) {
      const key = toLocalDayKey(new Date(Number(evt.ts) || 0));
      const existing = byDay.get(key) || { count: 0, tokens: 0, errors: 0 };
      existing.count += 1;
      existing.tokens += (Number(evt.estInTokens) || 0) + (Number(evt.estOutTokens) || 0);
      if ((Number(evt.toolErrors) || 0) > 0 || evt.rateLimited) existing.errors += 1;
      byDay.set(key, existing);
    }

    const days = [];
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    for (let offset = 83; offset >= 0; offset -= 1) {
      const d = new Date(today);
      d.setDate(today.getDate() - offset);
      const key = toLocalDayKey(d);
      const stats = byDay.get(key) || { count: 0, tokens: 0, errors: 0 };
      days.push({ date: d, key, ...stats });
    }

    let maxCount = 0;
    for (const d of days) {
      if (d.count > maxCount) maxCount = d.count;
    }

    clearNode(els.heatmapMonths);
    els.heatmapMonths.appendChild(el('span', 'heatmap-month-label', ''));
    let lastMonth = -1;
    const monthPrefix = t('heatmap.monthPrefix');
    for (let week = 0; week < 12; week += 1) {
      const firstOfWeek = days[week * 7].date;
      const month = firstOfWeek.getMonth();
      const label = month !== lastMonth ? `${monthPrefix}${month + 1}` : '';
      lastMonth = month;
      els.heatmapMonths.appendChild(el('span', 'heatmap-month-label', label));
    }

    clearNode(els.heatmapGrid);
    for (const item of days) {
      let level = 0;
      if (item.count > 0) {
        const ratio = maxCount > 0 ? item.count / maxCount : 0;
        if (ratio >= 0.75) level = 4;
        else if (ratio >= 0.5) level = 3;
        else if (ratio >= 0.25) level = 2;
        else level = 1;
      }
      const btn = el('button', `heat-cell heat-${level}`);
      btn.type = 'button';
      btn.dataset.dayKey = item.key;
      const errPart = item.errors > 0 ? t('heatmap.dayErrors', { errors: item.errors }) : '';
      const summary = t('heatmap.daySummary', {
        day: formatDayDisplay(item.key),
        count: item.count,
        tokens: formatCompactNumber(item.tokens),
        errPart,
      });
      btn.title = summary;
      btn.setAttribute('aria-label', summary);
      if (state.selectedHeatDay === item.key) {
        btn.classList.add('is-selected');
      }
      btn.addEventListener('click', () => {
        state.selectedHeatDay = item.key;
        if (els.heatmapDetail) {
          els.heatmapDetail.textContent = summary;
        }
        renderHeatmap(getSelectedAccountEvents());
      });
      els.heatmapGrid.appendChild(btn);
    }

    if (els.heatmapDetail) {
      if (state.selectedHeatDay) {
        const match = days.find(d => d.key === state.selectedHeatDay);
        if (match) {
          const errPart = match.errors > 0 ? t('heatmap.dayErrors', { errors: match.errors }) : '';
          els.heatmapDetail.textContent = t('heatmap.daySummary', {
            day: formatDayDisplay(match.key),
            count: match.count,
            tokens: formatCompactNumber(match.tokens),
            errPart,
          });
        }
      } else {
        const acc = getSelectedAccountInfo();
        els.heatmapDetail.textContent = acc
          ? t('heatmap.detailAccount', { label: acc.label })
          : t('heatmap.detailNone');
      }
    }
  }

  function renderModelDistribution(events) {
    if (!els.modelDonutSegments || !els.modelDistributionList || !els.donutTotalTurns) return;

    const counts = new Map();
    for (const evt of events) {
      const model = evt.model || 'Auto';
      const entry = counts.get(model) || { model, turns: 0, tokens: 0 };
      entry.turns += 1;
      entry.tokens += (Number(evt.estInTokens) || 0) + (Number(evt.estOutTokens) || 0);
      counts.set(model, entry);
    }

    const sorted = Array.from(counts.values()).sort((a, b) => b.turns - a.turns);
    const total = events.length;
    els.donutTotalTurns.textContent = String(total);

    clearNode(els.modelDonutSegments);
    clearNode(els.modelDistributionList);

    if (sorted.length === 0) {
      els.modelDistributionList.appendChild(
        el('div', 'empty-callout', t('dist.empty')),
      );
      return;
    }

    const radius = 58;
    const circumference = 2 * Math.PI * radius;
    let cumulativeOffset = 0;

    sorted.slice(0, 6).forEach((entry, index) => {
      const share = total > 0 ? entry.turns / total : 0;
      const segLength = share * circumference;
      const color = DONUT_COLORS[index % DONUT_COLORS.length];

      const circle = svgEl('circle', {
        cx: 80,
        cy: 80,
        r: radius,
        fill: 'none',
        stroke: color,
        'stroke-width': 18,
        'stroke-dasharray': `${segLength.toFixed(2)} ${(circumference - segLength).toFixed(2)}`,
        'stroke-dashoffset': (-cumulativeOffset).toFixed(2),
      });
      els.modelDonutSegments.appendChild(circle);
      cumulativeOffset += segLength;

      const pct = Math.round(share * 1000) / 10;
      const item = el('div', 'dist-item');
      const row = el('div', 'dist-row');

      const nameWrap = el('span', 'dist-model-name');
      nameWrap.appendChild(el('span', `dist-swatch dist-swatch-${index % 6}`));
      nameWrap.appendChild(el('span', '', entry.model));

      const stats = el('span', 'dist-stats', `${entry.turns} (${pct}%) · ${formatCompactNumber(entry.tokens)} tok`);
      row.appendChild(nameWrap);
      row.appendChild(stats);

      const bar = el('progress', `meter-bar meter-accent-${index % 6}`);
      bar.max = 100;
      bar.value = Math.min(100, pct);

      item.appendChild(row);
      item.appendChild(bar);
      els.modelDistributionList.appendChild(item);
    });
  }

  function renderModelHealthTable(events) {
    if (!els.modelHealthTbody) return;
    clearNode(els.modelHealthTbody);

    const now = Date.now();
    const fiveHoursAgo = now - FIVE_HOURS_MS;
    const todayKey = toLocalDayKey(new Date(now));

    const accountSoftCaps = getSelectedAccountSoftCaps();
    const accountRateLimits = getSelectedAccountRateLimits();

    const modelSet = new Set([
      ...Object.keys(accountSoftCaps),
      ...Object.keys(accountRateLimits),
    ]);
    for (const evt of events) {
      modelSet.add(evt.model || 'Auto');
    }

    const models = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
    if (models.length === 0) {
      const tr = el('tr');
      const td = el(
        'td',
        'muted-meta',
        state.selectedAccountId ? t('health.emptyAccount') : t('health.emptyNoAccount'),
      );
      td.colSpan = 5;
      tr.appendChild(td);
      els.modelHealthTbody.appendChild(tr);
      return;
    }

    for (const model of models) {
      let fiveHourCount = 0;
      let dailyCount = 0;
      for (const evt of events) {
        if ((evt.model || 'Auto') !== model) continue;
        const ts = Number(evt.ts) || 0;
        if (ts >= fiveHoursAgo) fiveHourCount += 1;
        if (toLocalDayKey(new Date(ts)) === todayKey) dailyCount += 1;
      }

      const cap = accountSoftCaps[model] || {};
      const fiveHourLimit = cap.fiveHourLimit || null;
      const dailyLimit = cap.dailyLimit || null;
      const rateMark = accountRateLimits[model] || null;
      const observed5hCeiling = !fiveHourLimit && rateMark && rateMark.turnsIn5hAtLimit > 0 ? rateMark.turnsIn5hAtLimit : null;
      const effective5hLimit = fiveHourLimit || observed5hCeiling;
      const cooldownActive = Boolean(rateMark && now - rateMark.ts < FIVE_HOURS_MS);

      const tr = el('tr');

      const tdModel = el('td');
      tdModel.appendChild(el('span', 'model-chip', model));
      tr.appendChild(tdModel);

      tr.appendChild(buildCapCell(fiveHourCount, effective5hLimit, Boolean(observed5hCeiling && !fiveHourLimit)));
      tr.appendChild(buildCapCell(dailyCount, dailyLimit, false));

      const tdStatus = el('td');
      const stack = el('div', 'ceiling-stack');
      const ratio5h = effective5hLimit ? fiveHourCount / effective5hLimit : 0;
      const ratioDaily = dailyLimit ? dailyCount / dailyLimit : 0;
      const worstRatio = Math.max(ratio5h, ratioDaily);

      if (cooldownActive && rateMark) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('health.statusCooldown', { rel: formatRelativeTime(rateMark.ts) })));
        pill.title = rateMark.message;
        stack.appendChild(pill);
      } else if (worstRatio >= 1) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('health.statusHitCap')));
        stack.appendChild(pill);
      } else if (worstRatio >= 0.75) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('health.statusNearCap')));
        stack.appendChild(pill);
      } else if (rateMark) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('health.statusLimitSeen')));
        pill.title = rateMark.message;
        stack.appendChild(pill);
      } else {
        const pill = el('span', 'status-pill status-ok');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('health.statusHealthy')));
        stack.appendChild(pill);
      }

      if (rateMark) {
        const ceilingText = el(
          'span',
          'ceiling-meta',
          t('health.ceilingMeta', { turns: rateMark.turnsIn5hAtLimit, rel: formatRelativeTime(rateMark.ts) }),
        );
        ceilingText.title = rateMark.message;
        stack.appendChild(ceilingText);
      }
      tdStatus.appendChild(stack);
      tr.appendChild(tdStatus);

      const tdEdit = el('td');
      const editGroup = el('div', 'cap-edit-group');

      const input5h = el('input', 'field-input field-num-compact');
      input5h.type = 'number';
      input5h.min = '1';
      input5h.step = '1';
      input5h.placeholder = t('health.cap5hPlaceholder');
      input5h.value = fiveHourLimit ? String(fiveHourLimit) : '';
      input5h.setAttribute('aria-label', t('health.cap5hAria', { model }));

      const inputDaily = el('input', 'field-input field-num-compact');
      inputDaily.type = 'number';
      inputDaily.min = '1';
      inputDaily.step = '1';
      inputDaily.placeholder = t('health.capDailyPlaceholder');
      inputDaily.value = dailyLimit ? String(dailyLimit) : '';
      inputDaily.setAttribute('aria-label', t('health.capDailyAria', { model }));

      const saveBtn = el('button', 'btn btn-gold btn-sm', t('health.saveBtn'));
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => {
        void saveModelSoftCap(model, input5h.value, inputDaily.value);
      });

      editGroup.appendChild(input5h);
      editGroup.appendChild(inputDaily);
      editGroup.appendChild(saveBtn);
      tdEdit.appendChild(editGroup);
      tr.appendChild(tdEdit);

      els.modelHealthTbody.appendChild(tr);
    }
  }

  function buildCapCell(count, limit, isObservedCeiling) {
    const td = el('td');
    const wrap = el('div', 'cap-cell');
    const top = el('div', 'cap-numbers');
    const leftText = limit
      ? isObservedCeiling
        ? `${count} / ~${limit}`
        : `${count} / ${limit}`
      : t('health.turnsOnly', { count });
    top.appendChild(el('span', '', leftText));
    const pct = limit ? Math.min(100, Math.round((count / limit) * 100)) : 0;
    const rightText = limit
      ? isObservedCeiling
        ? t('health.pctCeiling5h', { pct })
        : `${pct}%`
      : t('health.noCap');
    top.appendChild(el('span', 'muted-meta', rightText));

    const tone = !limit ? 'meter-neutral' : pct >= 100 ? 'meter-danger' : pct >= 75 ? 'meter-warn' : 'meter-ok';
    const meter = el('progress', `meter-bar ${tone}`);
    meter.max = 100;
    meter.value = limit ? pct : count > 0 ? Math.min(100, count * 5) : 0;

    wrap.appendChild(top);
    wrap.appendChild(meter);
    td.appendChild(wrap);
    return td;
  }

  async function saveModelSoftCap(modelName, fiveHourRaw, dailyRaw) {
    const model = String(modelName || '').trim();
    if (!model) {
      showToast(t('health.toastMissingModel'), true);
      return;
    }
    const targetAccountId = state.selectedAccountId || state.usage.activeAccountId || 'default';
    const currentAccountCaps = getSelectedAccountSoftCaps();
    const nextCaps = { ...currentAccountCaps };
    const prevEntry = currentAccountCaps[model] || {};
    const fiveHour = Number(fiveHourRaw);
    const daily = Number(dailyRaw);

    const entry = {};
    if (fiveHourRaw !== '' && Number.isFinite(fiveHour) && fiveHour > 0) entry.fiveHourLimit = Math.round(fiveHour);
    if (prevEntry.hourlyLimit && Number.isFinite(Number(prevEntry.hourlyLimit)) && Number(prevEntry.hourlyLimit) > 0) {
      entry.hourlyLimit = Math.round(Number(prevEntry.hourlyLimit));
    }
    if (dailyRaw !== '' && Number.isFinite(daily) && daily > 0) entry.dailyLimit = Math.round(daily);

    if (entry.fiveHourLimit || entry.hourlyLimit || entry.dailyLimit) {
      nextCaps[model] = entry;
    } else {
      delete nextCaps[model];
    }

    const res = await sendRuntimeMessage({
      type: 'mcp:usage-set-caps',
      accountId: targetAccountId,
      softCaps: nextCaps,
    });
    if (res && res.ok && res.data) {
      state.usage = normalizeUsagePayload(res.data);
      if (!state.selectedAccountId) state.selectedAccountId = targetAccountId;
      renderUsageViews();
      const acc = getSelectedAccountInfo();
      showToast(t('health.toastSaved', { model, account: acc ? acc.label : targetAccountId }), false);
    } else {
      showToast(res?.error || t('health.toastSaveErr'), true);
    }
  }

  function syncLogModelFilterOptions(events) {
    if (!els.logModelFilter) return;
    const current = state.logFilter.model;
    const models = Array.from(new Set(events.map(e => e.model || 'Auto'))).sort((a, b) => a.localeCompare(b));

    clearNode(els.logModelFilter);
    const allOpt = el('option', '', t('logs.allModels'));
    allOpt.value = '';
    els.logModelFilter.appendChild(allOpt);

    for (const m of models) {
      const opt = el('option', '', m);
      opt.value = m;
      els.logModelFilter.appendChild(opt);
    }

    if (models.includes(current)) {
      els.logModelFilter.value = current;
    } else {
      state.logFilter.model = '';
      els.logModelFilter.value = '';
    }
  }

  function getFilteredLogs(events) {
    const modelFilter = state.logFilter.model;
    const errorsOnly = state.logFilter.errorsOnly;
    const query = state.logFilter.query.trim().toLowerCase();

    return events
      .slice()
      .reverse()
      .filter(evt => {
        const model = evt.model || 'Auto';
        if (modelFilter && model !== modelFilter) return false;
        const hasIssue = Boolean(evt.rateLimited || (Number(evt.toolErrors) || 0) > 0 || evt.errorSnippet);
        if (errorsOnly && !hasIssue) return false;
        if (query) {
          const hay = [
            model,
            evt.sessionId || '',
            ...(Array.isArray(evt.toolNames) ? evt.toolNames : []),
            evt.errorSnippet || '',
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
  }

  function renderLogsTable(events) {
    if (!els.logsTbody || !els.logsCountLabel) return;
    const filtered = getFilteredLogs(events);
    const visible = filtered.slice(0, state.logFilter.visibleLimit);
    const acc = getSelectedAccountInfo();

    els.logsCountLabel.textContent = acc
      ? t('logs.countAccount', {
          label: acc.label,
          visible: visible.length,
          filtered: filtered.length,
          total: events.length,
        })
      : t('logs.countGeneric', { visible: visible.length, filtered: filtered.length });
    clearNode(els.logsTbody);

    if (visible.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', t('logs.empty'));
      td.colSpan = 8;
      tr.appendChild(td);
      els.logsTbody.appendChild(tr);
      if (els.logsPagination) els.logsPagination.classList.add('is-hidden');
      return;
    }

    for (const evt of visible) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono-cell', formatTimestamp(evt.ts)));

      const tdModel = el('td');
      tdModel.appendChild(el('span', 'model-chip', evt.model || 'Auto'));
      tr.appendChild(tdModel);

      tr.appendChild(
        el(
          'td',
          'mono-cell',
          `${formatCompactNumber(evt.estInTokens)} / ${formatCompactNumber(evt.estOutTokens)}`,
        ),
      );
      tr.appendChild(el('td', 'mono-cell', formatDurationMs(evt.ttftMs)));
      tr.appendChild(
        el(
          'td',
          'mono-cell',
          evt.tokPerSec !== null && evt.tokPerSec !== undefined ? `${Number(evt.tokPerSec).toFixed(1)} t/s` : '--',
        ),
      );

      const tdTools = el('td');
      const toolNames = Array.isArray(evt.toolNames) ? evt.toolNames : [];
      if (toolNames.length > 0) {
        const chipWrap = el('div', 'tool-chips');
        toolNames.slice(0, 6).forEach(name => chipWrap.appendChild(el('span', 'tool-chip', name)));
        if (toolNames.length > 6) {
          chipWrap.appendChild(el('span', 'tool-chip', `+${toolNames.length - 6}`));
        }
        tdTools.appendChild(chipWrap);
      } else {
        tdTools.appendChild(el('span', 'muted-meta', evt.toolCalls > 0 ? `${evt.toolCalls} tool` : '—'));
      }
      if (evt.errorSnippet) {
        const errDiv = el('div', 'error-snippet-text', evt.errorSnippet);
        errDiv.title = evt.errorSnippet;
        tdTools.appendChild(errDiv);
      }
      tr.appendChild(tdTools);

      const tdStatus = el('td');
      const hasError = Boolean(evt.rateLimited || (Number(evt.toolErrors) || 0) > 0 || evt.errorSnippet);
      if (evt.rateLimited) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('logs.statusRateLimit')));
        tdStatus.appendChild(pill);
      } else if ((Number(evt.toolErrors) || 0) > 0) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('logs.statusToolErrors', { count: evt.toolErrors })));
        tdStatus.appendChild(pill);
      } else if (evt.errorSnippet) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('logs.statusError')));
        tdStatus.appendChild(pill);
      } else {
        const pill = el('span', 'status-pill status-ok');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', t('logs.statusOk')));
        tdStatus.appendChild(pill);
      }
      tr.appendChild(tdStatus);

      const tdActions = el('td');
      const actionWrap = el('div', 'row-actions');
      if (hasError) {
        const copyErrBtn = el('button', 'btn btn-danger-soft btn-sm', t('logs.copyErrBtn'));
        copyErrBtn.type = 'button';
        copyErrBtn.addEventListener('click', () => {
          const report = [
            `Time: ${new Date(evt.ts).toISOString()}`,
            `Account: ${evt.accountLabel || evt.accountId || '(unknown)'}`,
            `Model: ${evt.model || 'Auto'}`,
            `Session: ${evt.sessionId || '(none)'}`,
            `RateLimited: ${Boolean(evt.rateLimited)}`,
            `ToolErrors: ${evt.toolErrors || 0} / ${evt.toolCalls || 0}`,
            `Tools: ${(evt.toolNames || []).join(', ') || '(none)'}`,
            `Error: ${evt.errorSnippet || '(no error snippet recorded)'}`,
          ].join('\n');
          void copyToClipboard(report, t('logs.toastCopiedErr'));
        });
        actionWrap.appendChild(copyErrBtn);
      } else {
        const copyRowBtn = el('button', 'btn btn-ghost btn-sm', t('logs.copyBtn'));
        copyRowBtn.type = 'button';
        copyRowBtn.addEventListener('click', () => {
          void copyToClipboard(JSON.stringify(evt, null, 2), t('logs.toastCopiedRow'));
        });
        actionWrap.appendChild(copyRowBtn);
      }
      tdActions.appendChild(actionWrap);
      tr.appendChild(tdActions);

      els.logsTbody.appendChild(tr);
    }

    if (els.logsPagination) {
      els.logsPagination.classList.toggle('is-hidden', filtered.length <= visible.length);
    }
  }

  function statusMetaForJob(status) {
    switch (String(status || '').toLowerCase()) {
      case 'running':
        return { cls: 'status-ok', label: 'Running' };
      case 'queued':
        return { cls: 'status-warn', label: 'Queued' };
      case 'succeeded':
        return { cls: 'status-gold', label: 'Succeeded' };
      case 'failed':
        return { cls: 'status-danger', label: 'Failed' };
      case 'timed_out':
        return { cls: 'status-danger', label: 'Timed out' };
      case 'cancelled':
        return { cls: 'status-neutral', label: 'Cancelled' };
      default:
        return { cls: 'status-neutral', label: String(status || 'unknown') };
    }
  }

  function renderHubSecurityAndJobs(health) {
    if (els.hubSecurityPill && els.hubSecurityPillText) {
      els.hubSecurityPill.classList.remove('status-ok', 'status-warn', 'status-danger', 'status-neutral');
      if (!health) {
        els.hubSecurityPill.classList.add('status-danger');
        els.hubSecurityPillText.textContent = t('security.offline');
      } else if (health.authRequired === true) {
        els.hubSecurityPill.classList.add('status-ok');
        els.hubSecurityPillText.textContent = t('security.active');
      } else {
        els.hubSecurityPill.classList.add('status-warn');
        els.hubSecurityPillText.textContent = t('security.originOnly');
      }
    }

    const sec = health && health.security && typeof health.security === 'object' ? health.security : null;
    if (els.hubSecurityTransport) {
      els.hubSecurityTransport.textContent = !health
        ? '--'
        : health.streamableHttp === true
          ? 'Streamable HTTP /mcp + /sse'
          : 'SSE /sse';
    }
    if (els.hubSecurityAuth) {
      els.hubSecurityAuth.textContent = !health
        ? '--'
        : health.authRequired === true
          ? t('security.authBearer')
          : t('security.authOriginOnly');
    }
    if (els.hubEnvHost) {
      els.hubEnvHost.textContent = !health
        ? '--'
        : health.hostMode === 'daemon'
          ? 'Daemon'
          : health.hostMode === 'vscode'
            ? 'VS Code'
            : '--';
    }
    if (els.hubEnvOs) {
      els.hubEnvOs.textContent = health ? formatPlatformLong(health.platform, health.arch) : '--';
    }
    if (els.hubEnvEditor) {
      els.hubEnvEditor.textContent = health ? formatEditorLabel(health.activeEditor, health.hostMode) : '--';
    }
    if (els.hubEnvBrowser) {
      const bf = health && typeof health.browserFamily === 'string' ? health.browserFamily.toLowerCase() : '';
      els.hubEnvBrowser.textContent =
        bf === 'firefox' ? 'Firefox' : bf === 'chromium' ? 'Chromium' : detectClientBrowserFamily();
    }
    if (els.hubCounterOrigins) els.hubCounterOrigins.textContent = sec ? String(Number(sec.blockedOrigins) || 0) : '--';
    if (els.hubCounterPaths) els.hubCounterPaths.textContent = sec ? String(Number(sec.blockedPaths) || 0) : '--';
    if (els.hubCounterSecrets) els.hubCounterSecrets.textContent = sec ? String(Number(sec.redactedSecrets) || 0) : '--';
    if (els.hubCounterUndo) {
      els.hubCounterUndo.textContent =
        health && health.undoCount !== undefined && health.undoCount !== null ? String(Number(health.undoCount) || 0) : '--';
    }
    if (els.hubSecurityNote) {
      if (!health) {
        els.hubSecurityNote.textContent = t('security.noteOffline');
      } else if (sec) {
        const blockedAuth = Number(sec.blockedAuth) || 0;
        els.hubSecurityNote.textContent = t('security.noteActive', { count: blockedAuth });
      } else {
        els.hubSecurityNote.textContent = t('security.noteLegacy');
      }
    }

    // 2. Async Jobs Queue (FIFO)
    const jobs = health && health.jobs && typeof health.jobs === 'object' ? health.jobs : null;
    if (els.jobsRunning) els.jobsRunning.textContent = jobs ? String(Number(jobs.running) || 0) : '--';
    if (els.jobsQueued) els.jobsQueued.textContent = jobs ? String(Number(jobs.queued) || 0) : '--';
    if (els.jobsTotal) els.jobsTotal.textContent = jobs ? String(Number(jobs.total) || 0) : '--';

    if (els.jobsTbody) {
      clearNode(els.jobsTbody);
      const recent = jobs && Array.isArray(jobs.recent) ? jobs.recent : [];
      if (!health) {
        const tr = el('tr');
        const td = el('td', 'muted-meta', t('jobs.offline'));
        td.colSpan = 4;
        tr.appendChild(td);
        els.jobsTbody.appendChild(tr);
        return;
      }
      if (recent.length === 0) {
        const tr = el('tr');
        const td = el('td', 'muted-meta', t('jobs.empty'));
        td.colSpan = 4;
        tr.appendChild(td);
        els.jobsTbody.appendChild(tr);
        return;
      }

      for (const job of recent) {
        const tr = el('tr');
        const idText = typeof job.jobId === 'string' ? job.jobId : '--';
        const tdId = el('td', 'mono-cell', idText.length > 14 ? `${idText.slice(0, 14)}…` : idText);
        tdId.title = idText;
        tr.appendChild(tdId);

        const tdTool = el('td');
        tdTool.appendChild(el('span', 'model-chip', job.tool || 'unknown'));
        tr.appendChild(tdTool);

        const tdStatus = el('td');
        const meta = statusMetaForJob(job.status);
        const pill = el('span', `status-pill ${meta.cls}`);
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', meta.label));
        tdStatus.appendChild(pill);
        tr.appendChild(tdStatus);

        const durText =
          job.durationMs !== null && job.durationMs !== undefined
            ? formatDurationMs(job.durationMs)
            : job.createdAt
              ? formatRelativeTime(job.createdAt)
              : '--';
        tr.appendChild(el('td', 'mono-cell', durText));
        els.jobsTbody.appendChild(tr);
      }
    }
  }

  function statusMetaForTerminal(status) {
    switch (String(status || '').toLowerCase()) {
      case 'running':
        return { cls: 'status-ok', label: 'running' };
      case 'exited':
        return { cls: 'status-neutral', label: 'exited' };
      default:
        return { cls: 'status-warn', label: String(status || 'unknown') };
    }
  }

  function formatBufferKb(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0.0 KB';
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function renderTerminalsCard(health) {
    const terms = health && health.terminals && typeof health.terminals === 'object' ? health.terminals : null;
    const total = terms ? Number(terms.total) || 0 : 0;
    const running = terms ? Number(terms.running) || 0 : 0;
    const managed = terms ? Number(terms.managed) || 0 : 0;

    if (els.terminalsStatusPill && els.terminalsStatusText) {
      els.terminalsStatusPill.classList.remove('status-ok', 'status-warn', 'status-danger', 'status-neutral');
      if (!health) {
        els.terminalsStatusPill.classList.add('status-danger');
        els.terminalsStatusText.textContent = t('security.offline');
      } else if (!terms) {
        els.terminalsStatusPill.classList.add('status-neutral');
        els.terminalsStatusText.textContent = 'Hub < v0.5.0';
      } else if (running > 0) {
        els.terminalsStatusPill.classList.add('status-ok');
        els.terminalsStatusText.textContent = t('terms.runningCount', { count: running });
      } else if (total > 0) {
        els.terminalsStatusPill.classList.add('status-neutral');
        els.terminalsStatusText.textContent = t('terms.exitedCount', { count: total });
      } else {
        els.terminalsStatusPill.classList.add('status-neutral');
        els.terminalsStatusText.textContent = t('terms.zeroSessions');
      }
    }

    if (els.terminalsTotal) els.terminalsTotal.textContent = terms ? String(total) : '--';
    if (els.terminalsRunning) els.terminalsRunning.textContent = terms ? String(running) : '--';
    if (els.terminalsManaged) els.terminalsManaged.textContent = terms ? String(managed) : '--';

    if (!els.terminalsTbody) return;
    clearNode(els.terminalsTbody);

    if (!health) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', t('terms.offline'));
      td.colSpan = 6;
      tr.appendChild(td);
      els.terminalsTbody.appendChild(tr);
      return;
    }

    const items = terms && Array.isArray(terms.items) ? terms.items : [];
    if (items.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', t('terms.empty'));
      td.colSpan = 6;
      tr.appendChild(td);
      els.terminalsTbody.appendChild(tr);
      return;
    }

    for (const item of items) {
      const tr = el('tr');
      const rawId = typeof item.id === 'string' ? item.id : '--';
      const tdId = el('td', 'mono-cell', rawId.length > 16 ? `${rawId.slice(0, 16)}…` : rawId);
      tdId.title = rawId;
      tr.appendChild(tdId);

      const tdKind = el('td');
      const kindLow = String(item.kind || '').toLowerCase();
      const kindClass =
        kindLow === 'vscode'
          ? 'term-kind-badge term-kind-vscode'
          : kindLow === 'tmux'
            ? 'term-kind-badge term-kind-tmux'
            : 'term-kind-badge term-kind-managed';
      const kindLabel = kindLow === 'vscode' ? 'VS Code' : kindLow === 'tmux' ? 'tmux' : 'Managed';
      tdKind.appendChild(el('span', kindClass, kindLabel));
      tr.appendChild(tdKind);

      const tdName = el('td');
      const nameBox = el('div', 'term-name-cell');
      nameBox.appendChild(el('span', 'term-name-main', item.name || '(Unnamed)'));
      nameBox.appendChild(el('span', 'term-shell-sub', item.shell || 'auto'));
      if (item.cwd) nameBox.title = `cwd: ${item.cwd}`;
      tdName.appendChild(nameBox);
      tr.appendChild(tdName);

      const tdStatus = el('td');
      const st = statusMetaForTerminal(item.status);
      const pill = el('span', `status-pill ${st.cls}`);
      pill.appendChild(el('span', 'status-dot'));
      pill.appendChild(el('span', '', st.label));
      tdStatus.appendChild(pill);
      tr.appendChild(tdStatus);

      const cmdText = typeof item.lastCommand === 'string' && item.lastCommand.trim() ? item.lastCommand.trim() : '—';
      const tdCmd = el('td', 'mono-cell term-cmd-cell', cmdText);
      if (cmdText !== '—') tdCmd.title = cmdText;
      tr.appendChild(tdCmd);

      const bytes = Number(item.bufferedBytes) || 0;
      const tdBuf = el('td', 'mono-cell', formatBufferKb(bytes));
      tdBuf.title = `${bytes} bytes`;
      tr.appendChild(tdBuf);

      els.terminalsTbody.appendChild(tr);
    }
  }

  function renderServersTab() {
    if (!els.hubStatusGrid || !els.extraServersContainer || !els.hubOfflineBanner) return;
    clearNode(els.hubStatusGrid);
    clearNode(els.extraServersContainer);

    if (!state.hub.online || !state.hub.data) {
      els.hubOfflineBanner.classList.remove('is-hidden');
      const errPart = state.hub.error ? t('servers.offlineDetail', { err: state.hub.error }) : '';
      els.hubOfflineBanner.textContent = t('servers.offlineBanner', {
        endpoint: state.hub.endpoint,
        errPart,
        version: `v${state.extVersion}`,
      });
      if (els.extraServersCount) els.extraServersCount.textContent = t('servers.extraOffline');
      renderHubSecurityAndJobs(null);
      renderTerminalsCard(null);
      return;
    }

    els.hubOfflineBanner.classList.add('is-hidden');
    const h = state.hub.data;
    const builtInTools = Number(h.builtInTools ?? h.tools ?? 0);
    const aggregatedTools = Number(h.aggregatedTools ?? 0);
    const totalTools = Number(h.tools ?? builtInTools + aggregatedTools);
    const roleLabel = h.role || (h.isLeader === false ? 'standby' : 'leader');

    const tiles = [
      { label: t('servers.tileStatus'), value: t('servers.tileStatusConnected') },
      { label: t('servers.tileVersion'), value: h.version ? `v${String(h.version).replace(/^v/i, '')}` : `v${state.extVersion}` },
      { label: t('servers.tileRole'), value: String(roleLabel) },
      { label: t('servers.tilePort'), value: String(h.port ?? 3006) },
      {
        label: t('servers.tileTools'),
        value: t('servers.tileToolsValue', { total: totalTools, core: builtInTools, extra: aggregatedTools }),
      },
    ];

    for (const tile of tiles) {
      const box = el('div', 'hub-stat-tile');
      box.appendChild(el('span', 'hub-stat-label', tile.label));
      box.appendChild(el('strong', 'hub-stat-value', tile.value));
      els.hubStatusGrid.appendChild(box);
    }

    renderHubSecurityAndJobs(h);
    renderTerminalsCard(h);

    const extraServers = Array.isArray(h.extraServers) ? h.extraServers : [];
    if (els.extraServersCount) {
      const okCount = extraServers.filter(s => s && s.status === 'connected').length;
      els.extraServersCount.textContent = t('servers.extraCountConnected', { ok: okCount, total: extraServers.length });
    }

    if (extraServers.length === 0) {
      els.extraServersContainer.appendChild(el('div', 'empty-callout', t('servers.extraEmpty')));
      return;
    }

    for (const srv of extraServers) {
      const card = el('article', 'server-card');
      const head = el('div', 'server-card-head');
      head.appendChild(el('span', 'server-name', srv.name || 'unnamed'));

      const status = String(srv.status || 'error').toLowerCase();
      const pillClass =
        status === 'connected' ? 'status-ok' : status === 'connecting' ? 'status-warn' : 'status-danger';
      const pill = el('span', `status-pill ${pillClass}`);
      pill.appendChild(el('span', 'status-dot'));
      pill.appendChild(el('span', '', status));
      head.appendChild(pill);
      card.appendChild(head);

      const meta = el('div', 'server-meta-row');
      meta.appendChild(el('span', 'meta-chip', `transport: ${srv.transport || 'stdio'}`));
      meta.appendChild(el('span', 'meta-chip', `tools: ${Number(srv.toolCount) || 0}`));
      if (srv.updatedAt) {
        meta.appendChild(el('span', 'muted-meta', t('servers.updatedRel', { rel: formatRelativeTime(srv.updatedAt) })));
      }
      card.appendChild(meta);

      if (srv.lastError) {
        const errBox = el('div', 'server-error-box', srv.lastError);
        card.appendChild(errBox);
        const copyBtn = el('button', 'btn btn-danger-soft btn-sm', t('servers.copyServerErr'));
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', () => {
          void copyToClipboard(`[${srv.name}] ${srv.lastError}`, t('servers.toastCopiedServerErr', { name: srv.name }));
        });
        card.appendChild(copyBtn);
      }

      els.extraServersContainer.appendChild(card);
    }
  }

  function renderScreenshotPreview() {
    if (!els.screenshotPreviewBox) return;
    clearNode(els.screenshotPreviewBox);

    const shot = state.screenshot;
    if (!shot || typeof shot.dataUrl !== 'string' || !shot.dataUrl.startsWith('data:image/')) {
      els.screenshotPreviewBox.appendChild(el('div', 'empty-callout', t('shot.empty')));
      return;
    }

    const meta = el('div', 'screenshot-meta');
    meta.appendChild(
      el(
        'span',
        '',
        `Tab #${shot.tabId} · ${shot.title || t('shot.untitled')} · JPEG Q${shot.quality} · ${formatBytes(shot.byteLength)} · ${formatTimestamp(shot.capturedAt)}`,
      ),
    );
    const openLinkBtn = el('button', 'btn btn-ghost btn-sm', t('shot.copyUrl'));
    openLinkBtn.type = 'button';
    openLinkBtn.addEventListener('click', () => {
      void copyToClipboard(shot.url || '', t('shot.toastCopiedUrl'));
    });
    meta.appendChild(openLinkBtn);

    const img = el('img', 'screenshot-img');
    img.src = shot.dataUrl;
    img.alt = t('shot.alt', { label: shot.title || shot.tabId });

    els.screenshotPreviewBox.appendChild(meta);
    els.screenshotPreviewBox.appendChild(img);
  }

  function statusMetaForWorker(status) {
    switch (String(status || '').toLowerCase()) {
      case 'working':
        return { cls: 'status-ok', label: 'Working', active: true };
      case 'running':
        return { cls: 'status-ok', label: 'Running', active: true };
      case 'spawning':
        return { cls: 'status-warn', label: 'Spawning', active: true };
      case 'queued':
        return { cls: 'status-warn', label: 'Queued', active: true };
      case 'waiting':
        return { cls: 'status-info', label: 'Waiting', active: true };
      case 'auth_required':
        return { cls: 'status-auth-required', label: t('swarm.statusAuthRequired'), active: true };
      case 'done':
        return { cls: 'status-gold', label: 'Done', active: false };
      case 'succeeded':
        return { cls: 'status-gold', label: 'Succeeded', active: false };
      case 'error':
        return { cls: 'status-danger', label: 'Error', active: false };
      case 'failed':
        return { cls: 'status-danger', label: 'Failed', active: false };
      case 'timed_out':
        return { cls: 'status-danger', label: 'Timed Out', active: false };
      case 'cancelled':
        return { cls: 'status-neutral', label: 'Cancelled', active: false };
      default:
        return { cls: 'status-neutral', label: 'Closed', active: false };
    }
  }

  function enginePillMeta(kind, engine) {
    if (kind === 'browser') {
      return { cls: 'engine-pill engine-ge-tab', label: 'GE Tab' };
    }
    switch (String(engine || '').toLowerCase()) {
      case 'claude':
        return { cls: 'engine-pill engine-cli-claude', label: 'claude' };
      case 'codex':
        return { cls: 'engine-pill engine-cli-codex', label: 'codex' };
      case 'gemini':
        return { cls: 'engine-pill engine-cli-gemini', label: 'gemini' };
      case 'agy':
        return { cls: 'engine-pill engine-cli-agy', label: 'agy' };
      default:
        return { cls: 'engine-pill engine-cli-claude', label: String(engine || 'cli') };
    }
  }

  function parseStructuredFanoutLine(line) {
    const raw = String(line || '').trim();
    const parts = raw.split('|');
    if (parts.length < 3) return null;
    const role = parts[0].trim();
    const model = normalizeModelName(parts[1]);
    const brief = parts.slice(2).join('|').trim();
    if (!role || !brief) return null;
    return { role, model, brief };
  }

  function buildFanoutWorkers({ mode, targetSite, windowMode, model, count, worktree, prompt, installedEngines }) {
    const safeCount = Math.min(10, Math.max(1, Math.round(Number(count) || 4)));
    const safeSite = normalizeFanoutSite(targetSite);
    const safeWindowMode = normalizeSwarmWindowMode(windowMode);
    const sharedModel = normalizeModelName(model);
    const trimmed = String(prompt || '').trim();
    const rawLines = trimmed
      .split(/\r?\n+/)
      .map(line => line.trim().replace(/^([-*•]|\d+[.)])\s+/, '').trim())
      .filter(Boolean);

    const parsedLines = rawLines.map(parseStructuredFanoutLine);
    const allStructured = rawLines.length > 0 && parsedLines.every(Boolean);

    const taskSpecs = [];
    if (allStructured && (rawLines.length >= 2 || safeCount === 1)) {
      const capped = parsedLines.slice(0, 10);
      for (let i = 0; i < capped.length; i += 1) {
        const entry = capped[i];
        taskSpecs.push({
          role: entry.role,
          model: entry.model || sharedModel,
          brief: entry.brief,
        });
      }
    } else if (allStructured && rawLines.length === 1) {
      const entry = parsedLines[0];
      for (let i = 0; i < safeCount; i += 1) {
        taskSpecs.push({
          role: safeCount === 1 ? entry.role : `${entry.role}-${i + 1}`,
          model: entry.model || sharedModel,
          brief:
            safeCount === 1
              ? entry.brief
              : `[Parallel Shard ${i + 1}/${safeCount}] Focus on slice ${i + 1} of ${safeCount} without duplicating other workers:\n\n${entry.brief}`,
        });
      }
    } else if (rawLines.length >= 2) {
      const buckets = Array.from({ length: safeCount }, () => []);
      for (let i = 0; i < rawLines.length; i += 1) {
        buckets[i % safeCount].push(rawLines[i]);
      }
      for (let i = 0; i < safeCount; i += 1) {
        const bucket = buckets[i];
        if (bucket.length === 1) {
          const structured = parseStructuredFanoutLine(bucket[0]);
          if (structured) {
            taskSpecs.push({
              role: structured.role,
              model: structured.model || sharedModel,
              brief: structured.brief,
            });
            continue;
          }
        }
        if (bucket.length > 0) {
          taskSpecs.push({
            role: `shard-${i + 1}/${safeCount}`,
            model: sharedModel,
            brief: bucket.join('\n'),
          });
        } else {
          taskSpecs.push({
            role: `shard-${i + 1}/${safeCount}`,
            model: sharedModel,
            brief: `[Parallel Shard ${i + 1}/${safeCount}] Assist with review, edge cases, and verification for:\n${trimmed}`,
          });
        }
      }
    } else {
      for (let i = 0; i < safeCount; i += 1) {
        taskSpecs.push({
          role: safeCount === 1 ? 'agent' : `shard-${i + 1}/${safeCount}`,
          model: sharedModel,
          brief:
            safeCount === 1
              ? trimmed
              : `[Parallel Shard ${i + 1}/${safeCount}] Focus on slice ${i + 1} of ${safeCount} without duplicating other workers:\n\n${trimmed}`,
        });
      }
    }

    const stamp = Date.now().toString(36).slice(-4);
    if (mode === 'ge-tabs') {
      return {
        kind: 'browser',
        targetSite: safeSite,
        windowMode: safeWindowMode,
        model: sharedModel || undefined,
        workers: taskSpecs.map((spec, idx) => ({
          name: `ge-fan-${stamp}-${idx + 1}`,
          role: spec.role,
          brief: spec.brief,
          site: safeSite,
          ...(spec.model ? { model: spec.model } : {}),
        })),
      };
    }

    const availableEngines = Array.isArray(installedEngines)
      ? installedEngines.filter(item => item && item.installed && item.engine).map(item => item.engine)
      : [];
    const mixPool = availableEngines.length > 0 ? availableEngines : CLI_ENGINES;
    const explicitEngine = mode.startsWith('cli-') ? mode.slice(4) : 'claude';

    return {
      kind: 'cli',
      workers: taskSpecs.map((spec, idx) => {
        const engine = explicitEngine === 'mix' ? mixPool[idx % mixPool.length] : explicitEngine;
        return {
          name: `${engine}-${stamp}-${idx + 1}`,
          role: spec.role,
          engine,
          prompt: spec.brief,
          ...(spec.model ? { model: spec.model } : {}),
          worktree: Boolean(worktree),
        };
      }),
    };
  }

  function updateFanoutHint() {
    if (!els.swarmFanoutHint || !els.swarmFanoutMode || !els.swarmFanoutCount) return;
    const mode = els.swarmFanoutMode.value || 'ge-tabs';
    const count = Math.min(10, Math.max(1, Number(els.swarmFanoutCount.value) || 4));
    const useWorktree = Boolean(els.swarmFanoutWorktree?.checked);
    const isBrowserTabs = mode === 'ge-tabs';
    if (els.swarmFanoutSite) {
      els.swarmFanoutSite.classList.toggle('is-hidden', !isBrowserTabs);
    }
    if (els.swarmFanoutWindowMode) {
      els.swarmFanoutWindowMode.classList.toggle('is-hidden', !isBrowserTabs);
    }
    if (els.swarmFanoutModel) {
      els.swarmFanoutModel.classList.toggle('is-hidden', !isBrowserTabs);
    }
    if (els.swarmFanoutModelCustom) {
      const showCustom = isBrowserTabs && els.swarmFanoutModel?.value === CUSTOM_MODEL_SENTINEL;
      els.swarmFanoutModelCustom.classList.toggle('is-hidden', !showCustom);
    }
    if (isBrowserTabs) {
      const siteLabel = formatFanoutSiteLabel(els.swarmFanoutSite?.value);
      const windowMode = normalizeSwarmWindowMode(els.swarmFanoutWindowMode?.value || state.controls.swarmWindowMode);
      const selectedModel = resolveSelectedFanoutModel() || t('swarm.modelAuto');
      els.swarmFanoutHint.textContent = t('swarm.fanoutHintTabs', {
        count,
        site: siteLabel,
        windowMode: swarmWindowModeLabel(windowMode),
        model: selectedModel,
        wtPart: useWorktree ? t('swarm.fanoutHintWtTabs') : '',
      });
    } else {
      const target = mode === 'cli-mix' ? 'CLI Mix (auto)' : mode.replace(/^cli-/, 'CLI ');
      els.swarmFanoutHint.textContent = t('swarm.fanoutHintCli', {
        count,
        target,
        wtPart: useWorktree ? t('swarm.fanoutHintWtCli') : '',
      });
    }
  }

  function stopLiveDrawerTimer() {
    if (liveDrawerTimer) {
      window.clearInterval(liveDrawerTimer);
      liveDrawerTimer = null;
    }
  }

  function ensureLiveDrawerTimer() {
    stopLiveDrawerTimer();
    liveDrawerTimer = window.setInterval(() => {
      if (!state.drawer.open || state.drawer.mode !== 'live' || !state.drawer.workerName) {
        stopLiveDrawerTimer();
        return;
      }
      if (document.hidden || state.activeTab !== 'swarm') return;
      void fetchBrowserSwarmState().then(() => {
        renderGlobalBadges();
        renderSwarmTab();
      });
    }, 1500);
  }

  function extractBrowserPreviewLine(text, maxLen) {
    const cap = typeof maxLen === 'number' && maxLen > 0 ? maxLen : 140;
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw) return '';
    const lines = raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    const picked = lines.length > 0 ? lines[lines.length - 1] : raw;
    const compact = picked.replace(/\s+/g, ' ');
    return compact.length > cap ? `${compact.slice(0, cap - 1)}\u2026` : compact;
  }

  function getBrowserWorkerSummaryText(worker) {
    if (!worker || typeof worker !== 'object') return '';
    const status = String(worker.status || '').toLowerCase();
    const activity = typeof worker.currentActivity === 'string' ? worker.currentActivity.trim() : '';
    const lastError = typeof worker.lastError === 'string' ? worker.lastError.trim() : '';
    const previewLine = extractBrowserPreviewLine(worker.livePreview, 140);
    const snippetLine = extractBrowserPreviewLine(worker.lastReportSnippet, 140);
    const briefLine = extractBrowserPreviewLine(worker.brief, 140);
    if (status === 'auth_required') {
      return lastError || activity || t('swarm.statusAuthRequired');
    }
    if (status === 'error') {
      return lastError || activity || previewLine || snippetLine || briefLine;
    }
    return activity || previewLine || snippetLine || lastError || briefLine;
  }

  function resolveBrowserWorkerModel(worker) {
    if (!worker || typeof worker !== 'object') return 'Auto';
    const selectedModel = typeof worker.selectedModel === 'string' ? worker.selectedModel.trim() : '';
    const requestedModel = typeof worker.requestedModel === 'string' ? worker.requestedModel.trim() : '';
    const fallbackModel = typeof worker.model === 'string' ? worker.model.trim() : '';
    return selectedModel || requestedModel || fallbackModel || 'Auto';
  }

  function syncLivePreviewDrawerFromState() {
    if (!state.drawer.open || state.drawer.mode !== 'live' || !state.drawer.workerName) return;
    const workers = Array.isArray(state.swarm.workers) ? state.swarm.workers : [];
    const worker = workers.find(w => w && w.name === state.drawer.workerName);
    if (!worker) {
      state.drawer.loading = false;
      state.drawer.meta = `${state.drawer.workerName} \u00b7 ${t('swarm.livePreviewTitle')}`;
      state.drawer.content = t('swarm.drawerLiveNotFound', { name: state.drawer.workerName });
      return;
    }
    const status = String(worker.status || 'closed').toLowerCase();
    const st = statusMetaForWorker(status);
    const model = resolveBrowserWorkerModel(worker);
    const activity = typeof worker.currentActivity === 'string' ? worker.currentActivity.trim() : '';
    const preview =
      (typeof worker.livePreview === 'string' && worker.livePreview.trim()) ||
      (typeof worker.lastReportSnippet === 'string' && worker.lastReportSnippet.trim()) ||
      '';
    const lastError = typeof worker.lastError === 'string' ? worker.lastError.trim() : '';
    const brief = typeof worker.brief === 'string' ? worker.brief.trim() : '';

    state.drawer.name = worker.name || state.drawer.workerName;
    state.drawer.engine = model;
    state.drawer.branch = worker.worktreeBranch || worker.worktreePath || (worker.site ? String(worker.site) : '');
    state.drawer.loading = false;
    state.drawer.canMerge = false;
    state.drawer.merging = false;

    const metaParts = [
      `status: ${st.label}`,
      activity ? t('swarm.drawerLiveActivity', { activity }) : null,
      model ? `model: ${model}` : null,
      worker.site ? `site: ${worker.site}` : null,
      worker.updatedAt ? `updated: ${formatRelativeTime(worker.updatedAt)}` : null,
    ].filter(Boolean);
    state.drawer.meta = metaParts.join(' \u00b7 ');

    const bodyParts = [];
    if (status === 'auth_required') {
      bodyParts.push(`[${t('swarm.statusAuthRequired')}] ${lastError || t('swarm.drawerLiveAuthNotice')}`);
    }
    if (activity) {
      bodyParts.push(`\u25b8 ${activity}`);
    }
    if (preview) {
      bodyParts.push(preview);
    } else {
      if (lastError && status !== 'auth_required') {
        bodyParts.push(lastError);
      }
      if (brief) {
        bodyParts.push(`Task: ${brief}`);
      }
      bodyParts.push(t('swarm.drawerLiveWaiting'));
    }
    state.drawer.content = bodyParts.join('\n\n');
  }

  function openBrowserLiveDrawer(worker, silent) {
    if (!worker || !worker.name) return;
    state.drawer = {
      ...state.drawer,
      open: true,
      mode: 'live',
      runId: null,
      workerName: worker.name,
      name: worker.name,
      engine: resolveBrowserWorkerModel(worker),
      branch: worker.worktreeBranch || worker.worktreePath || (worker.site ? String(worker.site) : ''),
      loading: false,
      canMerge: false,
      merging: false,
    };
    syncLivePreviewDrawerFromState();
    ensureLiveDrawerTimer();
    renderSwarmDrawer();
    if (!silent) {
      renderSwarmTab();
      void fetchBrowserSwarmState().then(() => {
        renderGlobalBadges();
        renderSwarmTab();
      });
    }
  }

  function closeSwarmDrawer() {
    stopLiveDrawerTimer();
    state.drawer.open = false;
    state.drawer.runId = null;
    state.drawer.workerName = null;
    state.drawer.loading = false;
    state.drawer.merging = false;
    renderSwarmDrawer();
    renderSwarmTab();
  }

  function renderSwarmDrawer() {
    if (!els.swarmInspectorDrawer) return;
    const d = state.drawer;
    els.swarmInspectorDrawer.classList.toggle('is-hidden', !d.open);
    if (!d.open) return;

    const isDiff = d.mode === 'diff';
    const isLive = d.mode === 'live';
    if (els.swarmDrawerModePill) {
      els.swarmDrawerModePill.className = isLive
        ? 'engine-pill engine-live-preview'
        : isDiff
          ? 'engine-pill engine-ge-tab'
          : enginePillMeta('cli', d.engine).cls;
      els.swarmDrawerModePill.textContent = isLive ? t('swarm.drawerLivePill') : isDiff ? 'WORKTREE DIFF' : 'CLI LOGS';
    }
    if (els.swarmDrawerTitle) {
      els.swarmDrawerTitle.textContent = d.name
        ? `${d.name} (${d.engine || (isLive ? 'GE Tab' : 'cli')})`
        : d.workerName || d.runId || '--';
    }
    if (els.swarmDrawerBranchChip) {
      if (d.branch) {
        els.swarmDrawerBranchChip.textContent = d.branch;
        els.swarmDrawerBranchChip.title = d.branch;
        els.swarmDrawerBranchChip.classList.remove('is-hidden');
      } else {
        els.swarmDrawerBranchChip.textContent = '';
        els.swarmDrawerBranchChip.classList.add('is-hidden');
      }
    }
    if (els.swarmDrawerStrategy) {
      els.swarmDrawerStrategy.classList.toggle('is-hidden', !isDiff || !d.canMerge);
      els.swarmDrawerStrategy.value = d.strategy === 'squash' ? 'squash' : 'merge';
      els.swarmDrawerStrategy.disabled = d.merging || d.loading;
    }
    if (els.swarmDrawerMergeBtn) {
      els.swarmDrawerMergeBtn.classList.toggle('is-hidden', !isDiff || !d.canMerge);
      els.swarmDrawerMergeBtn.disabled = d.merging || d.loading;
      els.swarmDrawerMergeBtn.textContent = d.merging ? t('swarm.drawerMerging') : t('swarm.drawerMergeBtn');
    }
    if (els.swarmDrawerRefreshBtn) {
      els.swarmDrawerRefreshBtn.disabled = d.loading || d.merging;
    }
    if (els.swarmDrawerMeta) {
      els.swarmDrawerMeta.textContent = d.meta || '';
    }
    if (els.swarmDrawerPre) {
      const pre = els.swarmDrawerPre;
      const wasNearBottom = isLive && pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 48;
      const nextText = d.loading ? t('swarm.drawerLoading') : d.content || t('swarm.drawerEmpty');
      if (pre.textContent !== nextText) {
        pre.textContent = nextText;
        if (wasNearBottom) {
          pre.scrollTop = pre.scrollHeight;
        }
      }
    }
  }

  async function openCliLogsDrawer(run, silent) {
    if (!run || !run.runId) return;
    stopLiveDrawerTimer();
    state.drawer = {
      ...state.drawer,
      open: true,
      mode: 'logs',
      runId: run.runId,
      workerName: null,
      name: run.name || run.runId,
      engine: run.engine || 'cli',
      branch: run.worktreeBranch || run.worktreePath || '',
      loading: !silent,
      canMerge: false,
      merging: false,
    };
    renderSwarmDrawer();
    if (!silent) renderSwarmTab();

    const res = await sendRuntimeMessage({ type: 'mcp:swarm-hub-logs', runId: run.runId, lastLines: 80 });
    if (!state.drawer.open || state.drawer.runId !== run.runId || state.drawer.mode !== 'logs') return;

    const data = res && res.data && typeof res.data === 'object' ? res.data : res;
    state.drawer.loading = false;
    if (res && res.ok && data) {
      const output = typeof data.output === 'string' && data.output.length > 0 ? data.output : t('swarm.drawerNoLogs');
      const statusLabel = data.status || run.status || 'unknown';
      const offsetRange = `${Number(data.startOffset) || 0}..${Number(data.nextOffset) || 0} bytes`;
      state.drawer.meta = `runId: ${run.runId} · status: ${statusLabel} · ${offsetRange}${data.truncated ? ' · truncated (last 80 lines)' : ''}`;
      state.drawer.content = output;
    } else {
      state.drawer.meta = t('swarm.drawerLogsMetaErr', { id: run.runId });
      state.drawer.content = res?.error || t('swarm.drawerLogsErr');
    }
    renderSwarmDrawer();
  }

  async function openCliDiffDrawer(run, opts) {
    if (!run || !run.runId) return;
    stopLiveDrawerTimer();
    const hasWorktree = Boolean(run.worktreeBranch || run.worktreePath);
    state.drawer = {
      ...state.drawer,
      open: true,
      mode: 'diff',
      runId: run.runId,
      workerName: null,
      name: run.name || run.runId,
      engine: run.engine || 'cli',
      branch: run.worktreeBranch || run.worktreePath || '',
      loading: true,
      canMerge: hasWorktree,
      merging: false,
      meta: opts?.highlightMergeHint
        ? t('swarm.drawerDiffLoadingHint')
        : t('swarm.drawerDiffLoading', { target: run.worktreeBranch || run.runId }),
    };
    renderSwarmDrawer();
    renderSwarmTab();

    const res = await sendRuntimeMessage({
      type: 'mcp:swarm-hub-merge',
      runId: run.runId,
      action: 'review',
      strategy: state.drawer.strategy || 'merge',
      cleanup: true,
    });
    if (!state.drawer.open || state.drawer.runId !== run.runId || state.drawer.mode !== 'diff') return;

    const data = res && res.data && typeof res.data === 'object' ? res.data : res;
    state.drawer.loading = false;
    if (res && res.ok && data) {
      const branch = data.worktreeBranch || run.worktreeBranch || '';
      state.drawer.branch = branch || run.worktreePath || '';
      const isActiveRun = run.status === 'running' || run.status === 'queued';
      state.drawer.canMerge = Boolean(branch || run.worktreePath) && !isActiveRun;
      const metaParts = [
        branch ? `branch: ${branch}` : null,
        data.baseRepoDir ? `repo: ${data.baseRepoDir}` : null,
        data.truncated ? t('swarm.drawerDiffTruncated') : null,
        opts?.highlightMergeHint ? t('swarm.drawerDiffHint') : null,
      ].filter(Boolean);
      state.drawer.meta = metaParts.join(' · ');

      const sections = [];
      if (typeof data.statusShort === 'string' && data.statusShort.trim()) {
        sections.push(`=== git status --short ===\n${data.statusShort.trim()}`);
      }
      if (typeof data.diffStat === 'string' && data.diffStat.trim()) {
        sections.push(`=== git diff --stat ===\n${data.diffStat.trim()}`);
      }
      if (typeof data.diff === 'string' && data.diff.trim()) {
        sections.push(`=== git diff ===\n${data.diff}`);
      }
      state.drawer.content = sections.length > 0 ? sections.join('\n\n') : t('swarm.drawerDiffClean');
    } else {
      state.drawer.canMerge = false;
      state.drawer.meta = t('swarm.drawerDiffMetaErr', { id: run.runId });
      state.drawer.content = res?.error || data?.message || t('swarm.drawerDiffErr');
    }
    renderSwarmDrawer();
    if (opts?.highlightMergeHint && els.swarmDrawerMergeBtn && !els.swarmDrawerMergeBtn.classList.contains('is-hidden')) {
      els.swarmDrawerMergeBtn.focus();
    }
  }

  async function executeCliWorktreeMerge(runId) {
    if (!runId || state.drawer.merging) return;
    state.drawer.merging = true;
    renderSwarmDrawer();

    const strategy = state.drawer.strategy === 'squash' ? 'squash' : 'merge';
    const res = await sendRuntimeMessage({
      type: 'mcp:swarm-hub-merge',
      runId,
      action: 'merge',
      strategy,
      cleanup: true,
    });
    const data = res && res.data && typeof res.data === 'object' ? res.data : res;
    state.drawer.merging = false;

    if (res && res.ok && data?.merged) {
      state.drawer.canMerge = false;
      state.drawer.meta = t('swarm.drawerMergedMeta', {
        strategy: data.strategy || strategy,
        cleanup: data.cleanedUp ? t('swarm.drawerCleanupDone') : t('swarm.drawerCleanupKept'),
      });
      state.drawer.content = [
        t('swarm.drawerMergedBody', { name: data.name || runId }),
        `Strategy: ${data.strategy || strategy}`,
        `Cleaned up: ${Boolean(data.cleanedUp)}`,
        data.message ? `Message: ${data.message}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      showToast(t('swarm.drawerMergeOkToast', { name: data.name || runId }), false);
    } else if (data && data.conflict) {
      const files = Array.isArray(data.conflictFiles) ? data.conflictFiles : [];
      state.drawer.meta = t('swarm.drawerConflictMeta', { count: files.length });
      state.drawer.content = [
        data.message || t('swarm.drawerConflictBody'),
        files.length > 0 ? `\nConflict files:\n${files.map(f => `- ${f}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      showToast(t('swarm.drawerConflictToast'), true);
    } else {
      const errMsg = res?.error || data?.message || t('swarm.drawerMergeErrToast');
      state.drawer.meta = t('swarm.drawerMergeErrMeta', { id: runId });
      state.drawer.content = errMsg;
      showToast(errMsg, true);
    }

    renderSwarmDrawer();
    await loadSwarmState();
  }

  async function refreshActiveDrawer(silent) {
    if (!state.drawer.open) return;
    if (state.drawer.mode === 'live' && state.drawer.workerName) {
      await fetchBrowserSwarmState();
      renderGlobalBadges();
      renderSwarmTab();
      return;
    }
    if (!state.drawer.runId) return;
    const run = (state.hubSwarm.runs || []).find(r => r && r.runId === state.drawer.runId) || {
      runId: state.drawer.runId,
      name: state.drawer.name,
      engine: state.drawer.engine,
      worktreeBranch: state.drawer.branch,
    };
    if (state.drawer.mode === 'diff') {
      await openCliDiffDrawer(run, {});
    } else {
      await openCliLogsDrawer(run, Boolean(silent));
    }
  }

  async function handleStopAllSwarm() {
    if (els.stopAllSwarmBtn) els.stopAllSwarmBtn.disabled = true;
    const [tabOutcome, cliOutcome] = await Promise.allSettled([
      sendRuntimeMessage({ type: 'mcp:swarm-stop-all' }),
      sendRuntimeMessage({ type: 'mcp:swarm-hub-cancel', all: true }),
    ]);

    const tabRes = tabOutcome.status === 'fulfilled' ? tabOutcome.value : null;
    const cliRes = cliOutcome.status === 'fulfilled' ? cliOutcome.value : null;
    const closedTabs = Number(tabRes?.closedCount) || 0;
    const cliCancelledList = Array.isArray(cliRes?.cancelled)
      ? cliRes.cancelled
      : Array.isArray(cliRes?.data?.cancelled)
        ? cliRes.data.cancelled
        : [];

    if (tabRes?.ok || cliRes?.ok) {
      showToast(t('swarm.toastStoppedAll', { tabs: closedTabs, cli: cliCancelledList.length }), false);
    } else {
      showToast(tabRes?.error || cliRes?.error || t('swarm.toastStopAllErr'), true);
    }
    await loadSwarmState();
  }

  async function handleFanoutSubmit(event) {
    event.preventDefault();
    if (state.fanoutBusy) return;

    const prompt = els.swarmFanoutPrompt ? els.swarmFanoutPrompt.value.trim() : '';
    if (!prompt) {
      showToast(t('swarm.toastPromptRequired'), true);
      els.swarmFanoutPrompt?.focus();
      return;
    }

    const mode = els.swarmFanoutMode ? els.swarmFanoutMode.value : 'ge-tabs';
    const targetSite = normalizeFanoutSite(els.swarmFanoutSite?.value);
    const windowMode = normalizeSwarmWindowMode(els.swarmFanoutWindowMode?.value || state.controls.swarmWindowMode);
    const selectedModel = resolveSelectedFanoutModel();
    const count = els.swarmFanoutCount ? Number(els.swarmFanoutCount.value) : 4;
    const worktree = Boolean(els.swarmFanoutWorktree?.checked);
    const plan = buildFanoutWorkers({
      mode,
      targetSite,
      windowMode,
      model: selectedModel,
      count,
      worktree,
      prompt,
      installedEngines: state.hubSwarm.installedEngines,
    });

    state.fanoutBusy = true;
    if (els.swarmFanoutSubmit) {
      els.swarmFanoutSubmit.disabled = true;
      els.swarmFanoutSubmit.textContent = t('swarm.fanoutLaunching');
    }

    try {
      let res;
      if (plan.kind === 'browser') {
        res = await sendRuntimeMessage({
          type: 'mcp:swarm-spawn-tabs',
          workers: plan.workers,
          windowMode: plan.windowMode,
          ...(plan.model ? { model: plan.model } : {}),
          targetSite: plan.targetSite,
          dedicatedWindow: plan.windowMode !== 'collapsed-group',
          autoWorktree: worktree,
        });
      } else {
        res = await sendRuntimeMessage({
          type: 'mcp:swarm-hub-spawn',
          workers: plan.workers,
        });
      }

      if (res && res.ok !== false && res.isError !== true) {
        if (els.swarmFanoutPrompt) els.swarmFanoutPrompt.value = '';
        showToast(
          plan.kind === 'browser'
            ? t('swarm.toastTabsSpawned', {
                count: plan.workers.length,
                site: formatFanoutSiteLabel(plan.targetSite),
                windowMode: swarmWindowModeLabel(plan.windowMode),
              })
            : t('swarm.toastCliSpawned', { count: plan.workers.length }),
          false,
        );
      } else {
        let errText = res?.error || t('swarm.toastSpawnErr');
        if (!res?.error && Array.isArray(res?.content) && res.content[0]?.text) {
          errText = String(res.content[0].text).slice(0, 220);
        }
        showToast(errText, true);
      }
    } finally {
      state.fanoutBusy = false;
      if (els.swarmFanoutSubmit) {
        els.swarmFanoutSubmit.disabled = false;
        els.swarmFanoutSubmit.textContent = t('swarm.fanoutSubmit');
      }
      await loadSwarmState();
    }
  }

  function renderInstalledEnginesStrip() {
    if (!els.swarmInstalledEngines) return;
    clearNode(els.swarmInstalledEngines);

    if (!state.hubSwarm.available) {
      els.swarmInstalledEngines.appendChild(el('span', 'muted-meta', t('servers.extraOffline')));
      return;
    }

    const list =
      Array.isArray(state.hubSwarm.installedEngines) && state.hubSwarm.installedEngines.length > 0
        ? state.hubSwarm.installedEngines
        : CLI_ENGINES.map(engine => ({ engine, installed: false, path: null }));

    for (const item of list) {
      const cls = item.installed ? 'engine-avail-pill engine-avail-ok' : 'engine-avail-pill engine-avail-missing';
      const badge = el('span', cls, `${item.engine} ${item.installed ? '✓' : '×'}`);
      badge.title = item.installed
        ? t('swarm.engineInstalled', { engine: item.engine, pathPart: item.path ? ` (${item.path})` : '' })
        : t('swarm.engineMissing', { engine: item.engine });
      els.swarmInstalledEngines.appendChild(badge);
    }
  }

  function renderSwarmTab() {
    if (!els.swarmUnifiedTbody || !els.swarmBoardFeed || !els.swarmSummaryMeta) return;

    const browserWorkers = Array.isArray(state.swarm.workers) ? state.swarm.workers : [];
    const cliRuns = Array.isArray(state.hubSwarm.runs) ? state.hubSwarm.runs : [];
    const messages = Array.isArray(state.swarm.messages) ? state.swarm.messages : [];

    const browserActive = Number(state.swarm.activeCount) || 0;
    const browserMax = Number(state.swarm.maxWorkers) || state.controls.swarmMaxWorkers || 8;
    const cliRunning = Number(state.hubSwarm.running) || 0;
    const cliQueued = Number(state.hubSwarm.queued) || 0;
    const cliActive = cliRunning + cliQueued;
    const cliMax = Number(state.hubSwarm.maxConcurrent) || 6;

    const doneCount =
      browserWorkers.filter(w => w.status === 'done').length +
      cliRuns.filter(r => r.status === 'succeeded').length;
    const errorCount =
      browserWorkers.filter(w => w.status === 'error').length +
      cliRuns.filter(r => r.status === 'failed' || r.status === 'timed_out').length;
    const authRequiredCount = browserWorkers.filter(
      w => String(w.status || '').toLowerCase() === 'auth_required',
    ).length;

    const queuedPart = cliQueued > 0 ? t('swarm.queuedPart', { queued: cliQueued }) : '';
    const authPart = authRequiredCount > 0 ? t('swarm.authCountPart', { auth: authRequiredCount }) : '';
    els.swarmSummaryMeta.textContent = `${t('swarm.summaryMeta', {
      browserActive,
      browserMax,
      cliRunning,
      cliMax,
      queuedPart,
      done: doneCount,
      err: errorCount,
      seq: state.swarm.seq,
    })}${authPart}`;

    if (els.swarmKpiTabs) els.swarmKpiTabs.textContent = `${browserActive} / ${browserMax}`;
    if (els.swarmKpiCli) {
      els.swarmKpiCli.textContent = state.hubSwarm.available
        ? `${cliRunning} / ${cliMax}${cliQueued > 0 ? ` (+${cliQueued})` : ''}`
        : t('security.offline');
    }
    if (els.swarmKpiSeq) els.swarmKpiSeq.textContent = `#${state.swarm.seq}`;
    if (els.swarmBoardCount) els.swarmBoardCount.textContent = t('swarm.boardCount', { count: messages.length });
    if (els.stopAllSwarmBtn) els.stopAllSwarmBtn.disabled = browserActive + cliActive === 0;

    renderInstalledEnginesStrip();
    renderSwarmKeepAliveBadge();
    updateFanoutHint();

    for (const btn of els.swarmFilterButtons) {
      const isSelected = btn.dataset.swarmFilter === state.swarmFilter;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    const unified = [];
    for (const worker of browserWorkers) {
      if (!worker) continue;
      const st = statusMetaForWorker(worker.status);
      const selectedModel = typeof worker.selectedModel === 'string' ? worker.selectedModel.trim() : '';
      const requestedModel = typeof worker.requestedModel === 'string' ? worker.requestedModel.trim() : '';
      const fallbackModel = typeof worker.model === 'string' ? worker.model.trim() : '';
      const resolvedModel = selectedModel || requestedModel || fallbackModel || 'Auto';
      unified.push({
        kind: 'browser',
        id: `tab:${worker.name}`,
        name: worker.name || 'worker',
        role: worker.role || 'worker',
        engine: 'ge-tab',
        status: worker.status || 'closed',
        statusMeta: st,
        model: resolvedModel,
        requestedModel,
        selectedModel,
        branch: worker.worktreeBranch || worker.worktreePath || '',
        startedAt: worker.createdAt || worker.updatedAt || 0,
        finishedAt: st.active ? null : worker.updatedAt || worker.lastReportAt || null,
        diffStat: getBrowserWorkerSummaryText(worker),
        diffTooltip:
          (typeof worker.livePreview === 'string' && worker.livePreview.trim().slice(0, 600)) ||
          worker.lastError ||
          worker.currentActivity ||
          worker.lastReportSnippet ||
          worker.brief ||
          '',
        sortTs: Number(worker.updatedAt || worker.createdAt || 0),
        raw: worker,
      });
    }
    for (const run of cliRuns) {
      if (!run) continue;
      const st = statusMetaForWorker(run.status);
      const changedCount = Array.isArray(run.changedFiles) ? run.changedFiles.length : 0;
      const diffSummary =
        (typeof run.gitDiffStat === 'string' && run.gitDiffStat.trim()) ||
        (changedCount > 0 ? `${changedCount} file(s) changed` : '') ||
        (typeof run.error === 'string' && run.error.trim()) ||
        '';
      unified.push({
        kind: 'cli',
        id: `cli:${run.runId}`,
        name: run.name || run.runId || 'cli-agent',
        role: run.role || 'cli',
        engine: run.engine || 'claude',
        status: run.status || 'queued',
        statusMeta: st,
        model: run.model || 'default',
        branch: run.worktreeBranch || run.worktreePath || '',
        startedAt: run.startedAt || run.createdAt || 0,
        finishedAt: run.finishedAt || null,
        diffStat: diffSummary,
        sortTs: Number(run.finishedAt || run.startedAt || run.createdAt || 0),
        raw: run,
      });
    }

    unified.sort((a, b) => {
      const aAct = a.statusMeta.active ? 1 : 0;
      const bAct = b.statusMeta.active ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.sortTs - a.sortTs;
    });

    const filtered = unified.filter(row => {
      if (state.swarmFilter === 'browser') return row.kind === 'browser';
      if (state.swarmFilter === 'cli') return row.kind === 'cli';
      if (state.swarmFilter === 'active') return row.statusMeta.active;
      return true;
    });

    if (els.swarmUnifiedCount) {
      els.swarmUnifiedCount.textContent = `${filtered.length} / ${unified.length} agents`;
    }

    clearNode(els.swarmUnifiedTbody);
    if (filtered.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', unified.length === 0 ? t('swarm.emptyAll') : t('swarm.emptyFiltered'));
      td.colSpan = 8;
      tr.appendChild(td);
      els.swarmUnifiedTbody.appendChild(tr);
    } else {
      for (const row of filtered) {
        const isClosed = row.status === 'closed' || row.status === 'cancelled';
        const isAuthRequired = row.kind === 'browser' && String(row.status || '').toLowerCase() === 'auth_required';
        const isSelected =
          state.drawer.open &&
          ((row.kind === 'cli' && state.drawer.mode !== 'live' && state.drawer.runId === row.raw.runId) ||
            (row.kind === 'browser' && state.drawer.mode === 'live' && state.drawer.workerName === row.raw.name));
        const rowClass = [
          isClosed ? 'swarm-row-closed' : '',
          isAuthRequired ? 'swarm-row-auth-required' : '',
          isSelected ? 'swarm-row-selected' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const tr = el('tr', rowClass);

        // 1. Worker / Agent
        const tdAgent = el('td');
        const agentBox = el('div', 'swarm-agent-cell');
        agentBox.appendChild(el('span', 'swarm-agent-name', row.name));
        let subText;
        if (row.kind === 'browser') {
          const modeTag =
            row.raw.windowMode === 'collapsed-group'
              ? 'group'
              : row.raw.windowMode === 'background-pool'
                ? 'pool'
                : '';
          const siteTag = row.raw.site ? String(row.raw.site) : '';
          const tabTag = row.raw.tabId !== null && row.raw.tabId !== undefined ? `tab #${row.raw.tabId}` : '';
          subText = [row.role, siteTag, modeTag, tabTag].filter(Boolean).join(' · ');
        } else {
          subText = `${row.role} · ${String(row.raw.runId || '').slice(0, 12)}${row.raw.pid ? ` · pid ${row.raw.pid}` : ''}`;
        }
        agentBox.appendChild(el('span', 'swarm-agent-sub', subText));
        tdAgent.appendChild(agentBox);
        tr.appendChild(tdAgent);

        // 2. Engine pill
        const tdEngine = el('td');
        const eng = enginePillMeta(row.kind, row.engine);
        tdEngine.appendChild(el('span', eng.cls, eng.label));
        tr.appendChild(tdEngine);

        // 3. Status badge
        const tdStatus = el('td');
        const pill = el('span', `status-pill ${row.statusMeta.cls}`);
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', row.statusMeta.label));
        tdStatus.appendChild(pill);
        tr.appendChild(tdStatus);

        // 4. Model
        const tdModel = el('td');
        const modelChip = el('span', 'model-chip', row.model);
        if (row.kind === 'browser' && row.requestedModel && row.selectedModel && row.requestedModel !== row.selectedModel) {
          modelChip.title = t('swarm.modelRequestedTooltip', {
            requested: row.requestedModel,
            selected: row.selectedModel,
          });
        }
        tdModel.appendChild(modelChip);
        tr.appendChild(tdModel);

        // 5. Worktree / Branch
        const tdBranch = el('td', 'swarm-branch-cell', row.branch || '—');
        if (row.branch) tdBranch.title = row.raw.worktreePath || row.branch;
        tr.appendChild(tdBranch);

        // 6. Elapsed time
        const elapsedText = formatElapsedDuration(row.startedAt, row.finishedAt);
        const tdElapsed = el('td', 'mono-cell', elapsedText);
        if (row.startedAt) tdElapsed.title = t('swarm.startedAt', { ts: formatTimestamp(row.startedAt) });
        tr.appendChild(tdElapsed);

        // 7. Git Diff Stat / Snippet
        const tdDiff = el('td', 'swarm-diff-cell', row.diffStat || '—');
        if (row.diffTooltip || row.diffStat) tdDiff.title = row.diffTooltip || row.diffStat;
        tr.appendChild(tdDiff);

        // 8. Per-row Actions
        const tdActions = el('td');
        const actionsWrap = el('div', 'swarm-actions-cell');
        if (row.kind === 'browser') {
          const worker = row.raw;
          const hasSavedChatUrl = typeof worker.chatUrl === 'string' && /^https?:\/\//i.test(worker.chatUrl.trim());
          const openChatBtn = el(
            'button',
            isAuthRequired ? 'btn btn-amber btn-sm' : 'btn btn-gold btn-sm',
            isAuthRequired ? t('swarm.btnFocusSignIn') : t('swarm.btnOpenChat'),
          );
          openChatBtn.type = 'button';
          openChatBtn.disabled = !isAuthRequired && worker.status === 'closed' && !hasSavedChatUrl;
          openChatBtn.title = isAuthRequired
            ? t('swarm.tipFocusSignIn')
            : worker.status !== 'closed'
              ? t('swarm.tipOpenChatLive')
              : hasSavedChatUrl
                ? t('swarm.tipOpenChatSaved', { url: worker.chatUrl.trim() })
                : t('swarm.tipOpenChatUnavailable');
          openChatBtn.addEventListener('click', async () => {
            const res = await sendRuntimeMessage({ type: 'mcp:swarm-open-chat', name: worker.name });
            if (res?.ok) {
              if (worker.status === 'closed' || isAuthRequired) {
                showToast(t('swarm.toastOpenChatOk', { name: worker.name }), false);
                await loadSwarmState();
              }
            } else {
              showToast(res?.error || t('swarm.toastOpenChatErr'), true);
              await loadSwarmState();
            }
          });
          actionsWrap.appendChild(openChatBtn);

          const liveBtn = el(
            'button',
            isSelected ? 'btn btn-live-active btn-sm' : 'btn btn-ghost btn-sm',
            t('swarm.btnLive'),
          );
          liveBtn.type = 'button';
          liveBtn.title = t('swarm.tipLivePreview');
          liveBtn.addEventListener('click', () => {
            openBrowserLiveDrawer(worker, false);
          });
          actionsWrap.appendChild(liveBtn);

          if (worker.status !== 'closed') {
            const closeBtn = el('button', 'btn btn-danger-soft btn-sm', t('swarm.btnClose'));
            closeBtn.type = 'button';
            closeBtn.addEventListener('click', async () => {
              const res = await sendRuntimeMessage({ type: 'mcp:swarm-close-worker', name: worker.name });
              if (res?.ok) {
                showToast(t('swarm.toastClosedWorker', { name: worker.name }), false);
              } else {
                showToast(res?.error || t('swarm.toastCloseErr'), true);
              }
              await loadSwarmState();
            });
            actionsWrap.appendChild(closeBtn);
          }
        } else {
          const run = row.raw;
          const hasWorktree = Boolean(run.worktreeBranch || run.worktreePath);
          const isRunningOrQueued = run.status === 'running' || run.status === 'queued';

          const logsBtn = el('button', 'btn btn-ghost btn-sm', t('swarm.btnLogs'));
          logsBtn.type = 'button';
          logsBtn.addEventListener('click', () => {
            void openCliLogsDrawer(run, false);
          });
          actionsWrap.appendChild(logsBtn);

          const diffBtn = el('button', 'btn btn-ghost btn-sm', t('swarm.btnDiff'));
          diffBtn.type = 'button';
          diffBtn.disabled = !hasWorktree;
          diffBtn.title = hasWorktree ? t('swarm.tipDiffYes') : t('swarm.tipDiffNo');
          diffBtn.addEventListener('click', () => {
            void openCliDiffDrawer(run, {});
          });
          actionsWrap.appendChild(diffBtn);

          const mergeBtn = el('button', 'btn btn-gold btn-sm', t('swarm.btnMerge'));
          mergeBtn.type = 'button';
          mergeBtn.disabled = !hasWorktree || isRunningOrQueued;
          mergeBtn.title = !hasWorktree
            ? t('swarm.tipMergeNoWt')
            : isRunningOrQueued
              ? t('swarm.tipMergeWait')
              : t('swarm.tipMergeReady');
          mergeBtn.addEventListener('click', () => {
            if (state.drawer.open && state.drawer.mode === 'diff' && state.drawer.runId === run.runId && state.drawer.canMerge) {
              void executeCliWorktreeMerge(run.runId);
            } else {
              void openCliDiffDrawer(run, { highlightMergeHint: true });
            }
          });
          actionsWrap.appendChild(mergeBtn);

          if (isRunningOrQueued) {
            const stopBtn = el('button', 'btn btn-danger-soft btn-sm', t('swarm.btnStop'));
            stopBtn.type = 'button';
            stopBtn.addEventListener('click', async () => {
              const res = await sendRuntimeMessage({ type: 'mcp:swarm-hub-cancel', runId: run.runId });
              if (res?.ok) {
                showToast(t('swarm.toastStoppedCli', { name: run.name }), false);
              } else {
                showToast(res?.error || t('swarm.toastStopCliErr'), true);
              }
              await loadSwarmState();
            });
            actionsWrap.appendChild(stopBtn);
          }
        }
        tdActions.appendChild(actionsWrap);
        tr.appendChild(tdActions);

        els.swarmUnifiedTbody.appendChild(tr);
      }
    }

    syncLivePreviewDrawerFromState();
    renderSwarmDrawer();

    clearNode(els.swarmBoardFeed);
    if (messages.length === 0) {
      els.swarmBoardFeed.appendChild(el('div', 'empty-callout', t('swarm.boardEmpty')));
      return;
    }

    messages
      .slice()
      .reverse()
      .forEach(msg => {
        const item = el('article', 'board-msg');
        const head = el('div', 'board-msg-head');
        const meta = el('div', 'board-msg-meta');
        meta.appendChild(el('span', 'board-seq', `#${msg.seq}`));
        meta.appendChild(el('span', 'board-route', `${msg.from} -> ${msg.target}`));
        if (msg.isDone) {
          const doneTag = el('span', 'status-pill status-gold');
          doneTag.appendChild(el('span', '', '[done]'));
          meta.appendChild(doneTag);
        }
        if (msg.error) {
          const errTag = el('span', 'status-pill status-danger');
          errTag.appendChild(el('span', '', 'error'));
          meta.appendChild(errTag);
        }

        head.appendChild(meta);
        head.appendChild(el('span', 'muted-meta', formatTimestamp(msg.ts)));
        item.appendChild(head);
        item.appendChild(el('p', 'board-text', msg.text || ''));
        els.swarmBoardFeed.appendChild(item);
      });
  }

  function setActiveTab(tabId) {
    state.activeTab = tabId;
    els.tabButtons.forEach(btn => {
      const isSelected = btn.dataset.tab === tabId;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    });

    for (const [id, panel] of Object.entries(els.tabPanels)) {
      if (!panel) continue;
      panel.classList.toggle('is-hidden', id !== tabId);
    }

    if (tabId === 'servers') {
      void loadHubHealth();
      void loadLastScreenshot();
    } else if (tabId === 'swarm') {
      void loadSwarmState();
    }
  }

  function exportUsageJson() {
    if (!state.selectedAccountId) {
      showToast(t('logs.toastExportNoAccount'), true);
      return;
    }
    const acc = getSelectedAccountInfo();
    const events = getSelectedAccountEvents();
    const softCaps = getSelectedAccountSoftCaps();
    const rateLimits = getSelectedAccountRateLimits();

    const payload = {
      exportedAt: new Date().toISOString(),
      source: 'Supper Assistant GE Powertools Dashboard (per-account local telemetry)',
      account: acc,
      eventCount: events.length,
      events,
      softCaps,
      lastRateLimitByModel: rateLimits,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = toLocalDayKey(new Date()).replace(/-/g, '');
    const accSlug = sanitizeFilenameSegment(acc ? acc.label : state.selectedAccountId);
    link.href = url;
    link.download = `supper-assistant-ge-${accSlug}-${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(t('logs.toastExportOk', { label: acc ? acc.label : state.selectedAccountId }), false);
  }

  function resetClearConfirmState() {
    state.clearArmedUntil = 0;
    if (clearArmTimer) {
      window.clearTimeout(clearArmTimer);
      clearArmTimer = null;
    }
    if (els.clearLogsBtn) {
      els.clearLogsBtn.textContent = t('logs.clearAccount');
      els.clearLogsBtn.classList.remove('btn-danger-confirm');
    }
  }

  async function handleClearLogsClick() {
    if (!state.selectedAccountId) return;
    const now = Date.now();
    if (now > state.clearArmedUntil) {
      state.clearArmedUntil = now + 4500;
      if (els.clearLogsBtn) {
        els.clearLogsBtn.textContent = t('logs.clearConfirm');
        els.clearLogsBtn.classList.add('btn-danger-confirm');
      }
      if (clearArmTimer) window.clearTimeout(clearArmTimer);
      clearArmTimer = window.setTimeout(resetClearConfirmState, 4500);
      return;
    }

    const targetId = state.selectedAccountId;
    const acc = getSelectedAccountInfo();
    resetClearConfirmState();

    const res = await sendRuntimeMessage({ type: 'mcp:usage-clear', accountId: targetId });
    if (res && res.ok && res.data) {
      state.usage = normalizeUsagePayload(res.data);
      renderUsageViews();
      showToast(t('logs.toastCleared', { label: acc ? acc.label : targetId }), false);
    } else {
      showToast(res?.error || t('logs.toastClearErr'), true);
    }
  }

  function renderLanguageSwitcher() {
    const activeLocale = i18n?.getLocale?.() || 'en';
    for (const btn of els.langButtons) {
      const isSelected = btn.dataset.lang === activeLocale;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }
  }

  function applyI18nAndRerender() {
    document.title = t('dash.pageTitle');
    i18n?.applyTranslations?.(document);
    renderLanguageSwitcher();
    if (Date.now() > state.clearArmedUntil && els.clearLogsBtn) {
      els.clearLogsBtn.textContent = t('logs.clearAccount');
    }
    if (els.swarmFanoutSubmit && !state.fanoutBusy) {
      els.swarmFanoutSubmit.textContent = t('swarm.fanoutSubmit');
    }
    renderGlobalBadges();
    renderUsageViews();
    renderSpeedAndCursorCard();
    renderServersTab();
    renderScreenshotPreview();
    renderSwarmTab();
  }

  function bindEvents() {
    els.tabButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab) setActiveTab(btn.dataset.tab);
      });
    });

    if (els.accountSelector) {
      els.accountSelector.addEventListener('change', () => {
        const nextId = els.accountSelector.value;
        if (!nextId) return;
        state.selectedAccountId = nextId;
        state.selectedHeatDay = null;
        state.logFilter.model = '';
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        resetClearConfirmState();
        renderUsageViews();
      });
    }

    els.langButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const nextLang = btn.dataset.lang;
        if (nextLang === 'en' || nextLang === 'vi') {
          void i18n?.setLocale?.(nextLang);
        }
      });
    });

    if (els.refreshAllBtn) {
      els.refreshAllBtn.addEventListener('click', () => {
        void Promise.all([
          loadUsageData(),
          loadControlPreferences(),
          loadHubHealth(),
          loadSwarmState(),
          loadLastScreenshot(),
        ]);
        showToast(t('topbar.refreshAllToast'), false);
      });
    }

    els.speedProfileButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.speedProfile) {
          void handleSetAutomationProfile(btn.dataset.speedProfile);
        }
      });
    });

    els.chatLayoutButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.chatLayout) {
          void handleSetChatLayoutMode(btn.dataset.chatLayout);
        }
      });
    });

    els.cursorModeButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.cursorMode) {
          void handleSetAiCursorMode(btn.dataset.cursorMode);
        }
      });
    });

    if (els.cdpInputToggle) {
      els.cdpInputToggle.addEventListener('click', () => {
        void handleToggleCdpInput();
      });
    }

    if (els.swarmMaxWorkersSelect) {
      els.swarmMaxWorkersSelect.addEventListener('change', () => {
        void handleSetSwarmMaxWorkers(els.swarmMaxWorkersSelect.value);
      });
    }

    if (els.bgBrowserToggle) {
      els.bgBrowserToggle.addEventListener('click', () => {
        void handleToggleBrowserBackgroundMode();
      });
    }

    els.swarmWindowModeButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.swarmWindowMode) {
          void handleSetSwarmWindowMode(btn.dataset.swarmWindowMode);
        }
      });
    });

    if (els.addSoftCapForm) {
      els.addSoftCapForm.addEventListener('submit', e => {
        e.preventDefault();
        const model = els.newCapModel ? els.newCapModel.value : '';
        const fiveHour = els.newCapFiveHour ? els.newCapFiveHour.value : '';
        const daily = els.newCapDaily ? els.newCapDaily.value : '';
        void saveModelSoftCap(model, fiveHour, daily).then(() => {
          if (els.newCapModel) els.newCapModel.value = '';
          if (els.newCapFiveHour) els.newCapFiveHour.value = '';
          if (els.newCapDaily) els.newCapDaily.value = '';
        });
      });
    }

    if (els.logModelFilter) {
      els.logModelFilter.addEventListener('change', () => {
        state.logFilter.model = els.logModelFilter.value;
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(getSelectedAccountEvents());
      });
    }

    if (els.logErrorsOnly) {
      els.logErrorsOnly.addEventListener('change', () => {
        state.logFilter.errorsOnly = Boolean(els.logErrorsOnly.checked);
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(getSelectedAccountEvents());
      });
    }

    if (els.logSearchInput) {
      els.logSearchInput.addEventListener('input', () => {
        state.logFilter.query = els.logSearchInput.value || '';
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(getSelectedAccountEvents());
      });
    }

    if (els.logsLoadMoreBtn) {
      els.logsLoadMoreBtn.addEventListener('click', () => {
        state.logFilter.visibleLimit += LOG_PAGE_SIZE;
        renderLogsTable(getSelectedAccountEvents());
      });
    }

    if (els.exportLogsBtn) {
      els.exportLogsBtn.addEventListener('click', exportUsageJson);
    }

    if (els.clearLogsBtn) {
      els.clearLogsBtn.addEventListener('click', () => {
        void handleClearLogsClick();
      });
    }

    if (els.refreshServersBtn) {
      els.refreshServersBtn.addEventListener('click', () => {
        void loadHubHealth();
      });
    }

    if (els.refreshScreenshotBtn) {
      els.refreshScreenshotBtn.addEventListener('click', () => {
        void loadLastScreenshot();
      });
    }

    if (els.refreshSwarmBtn) {
      els.refreshSwarmBtn.addEventListener('click', () => {
        void loadSwarmState();
      });
    }

    if (els.stopAllSwarmBtn) {
      els.stopAllSwarmBtn.addEventListener('click', () => {
        void handleStopAllSwarm();
      });
    }

    if (els.swarmFanoutForm) {
      els.swarmFanoutForm.addEventListener('submit', event => {
        void handleFanoutSubmit(event);
      });
    }
    if (els.swarmFanoutMode) {
      els.swarmFanoutMode.addEventListener('change', updateFanoutHint);
    }
    if (els.swarmFanoutSite) {
      els.swarmFanoutSite.addEventListener('change', updateFanoutHint);
    }
    if (els.swarmFanoutWindowMode) {
      els.swarmFanoutWindowMode.addEventListener('change', () => {
        void handleSetSwarmWindowMode(els.swarmFanoutWindowMode.value);
      });
    }
    if (els.swarmFanoutModel) {
      els.swarmFanoutModel.addEventListener('change', () => {
        updateFanoutHint();
        if (els.swarmFanoutModel.value === CUSTOM_MODEL_SENTINEL) {
          els.swarmFanoutModelCustom?.focus();
        }
      });
    }
    if (els.swarmFanoutModelCustom) {
      els.swarmFanoutModelCustom.addEventListener('input', updateFanoutHint);
    }
    if (els.swarmFanoutCount) {
      els.swarmFanoutCount.addEventListener('change', updateFanoutHint);
    }
    if (els.swarmFanoutWorktree) {
      els.swarmFanoutWorktree.addEventListener('change', updateFanoutHint);
    }

    els.swarmFilterButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const nextFilter = btn.dataset.swarmFilter;
        if (nextFilter && VALID_SWARM_FILTERS.has(nextFilter)) {
          state.swarmFilter = nextFilter;
          renderSwarmTab();
        }
      });
    });

    if (els.swarmDrawerStrategy) {
      els.swarmDrawerStrategy.addEventListener('change', () => {
        state.drawer.strategy = els.swarmDrawerStrategy.value === 'squash' ? 'squash' : 'merge';
      });
    }
    if (els.swarmDrawerMergeBtn) {
      els.swarmDrawerMergeBtn.addEventListener('click', () => {
        if (state.drawer.runId) {
          void executeCliWorktreeMerge(state.drawer.runId);
        }
      });
    }
    if (els.swarmDrawerRefreshBtn) {
      els.swarmDrawerRefreshBtn.addEventListener('click', () => {
        void refreshActiveDrawer(false);
      });
    }
    if (els.swarmDrawerCopyBtn) {
      els.swarmDrawerCopyBtn.addEventListener('click', () => {
        void copyToClipboard(state.drawer.content || '', t('swarm.drawerCopied'));
      });
    }
    if (els.swarmDrawerCloseBtn) {
      els.swarmDrawerCloseBtn.addEventListener('click', closeSwarmDrawer);
    }

    if (i18n && typeof i18n.onChange === 'function') {
      i18n.onChange(() => {
        applyI18nAndRerender();
      });
    }

    if (api?.storage?.onChanged) {
      api.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[USAGE_STORAGE_KEY]) {
          void loadUsageData();
        }
        if (changes[SWARM_STORAGE_KEY]) {
          void loadSwarmState();
        }
        if (
          changes[AUTOMATION_PROFILE_KEY] ||
          changes[CHAT_LAYOUT_MODE_KEY] ||
          changes[AI_CURSOR_MODE_KEY] ||
          changes[BROWSER_CDP_ENABLED_KEY] ||
          changes[BROWSER_BACKGROUND_MODE_KEY] ||
          changes[SWARM_WINDOW_MODE_KEY] ||
          changes[SWARM_MAX_WORKERS_KEY] ||
          changes[LATENCY_METRICS_KEY]
        ) {
          void loadControlPreferences();
        }
        if (changes[DASHBOARD_INITIAL_TAB_KEY]) {
          const nextTab = changes[DASHBOARD_INITIAL_TAB_KEY].newValue;
          if (typeof nextTab === 'string' && VALID_TABS.has(nextTab)) {
            setActiveTab(nextTab);
            if (api?.storage?.local?.remove) {
              void callExtApi(api.storage.local.remove.bind(api.storage.local), DASHBOARD_INITIAL_TAB_KEY).catch(
                () => undefined,
              );
            }
          }
        }
      });
    }

    window.addEventListener('hashchange', () => {
      const hashTab = String(window.location.hash || '').replace(/^#/, '');
      if (VALID_TABS.has(hashTab)) {
        setActiveTab(hashTab);
      }
    });
  }

  function startPolling() {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = window.setInterval(() => {
      if (document.hidden) return;
      if (state.activeTab === 'swarm') {
        void loadSwarmState();
      } else if (state.activeTab === 'servers') {
        void loadHubHealth();
      }
    }, 3000);
  }

  async function applyRequestedInitialTab() {
    const hashTab = String(window.location.hash || '').replace(/^#/, '');
    if (VALID_TABS.has(hashTab)) {
      setActiveTab(hashTab);
    }
    try {
      if (!api?.storage?.local?.get) return;
      const stored = await callExtApi(api.storage.local.get.bind(api.storage.local), [DASHBOARD_INITIAL_TAB_KEY]);
      const requested = stored?.[DASHBOARD_INITIAL_TAB_KEY];
      if (typeof requested === 'string' && VALID_TABS.has(requested)) {
        setActiveTab(requested);
        if (api.storage.local.remove) {
          await callExtApi(api.storage.local.remove.bind(api.storage.local), DASHBOARD_INITIAL_TAB_KEY);
        }
      }
    } catch {
      // Ignore storage lookup errors.
    }
  }

  function initVersion() {
    let ver = '0.11.0';
    try {
      const manifest = api?.runtime?.getManifest?.();
      if (manifest?.version) {
        ver = String(manifest.version).trim().replace(/^v/i, '') || '0.11.0';
      }
    } catch {
      ver = '0.11.0';
    }
    state.extVersion = ver;
    if (els.extVersionBadge) {
      els.extVersionBadge.textContent = `v${ver}`;
      els.extVersionBadge.title = t('topbar.extVersionTooltip', { ext: ver });
    }
  }

  initVersion();
  applyI18nAndRerender();
  bindEvents();
  startPolling();
  void applyRequestedInitialTab();
  void Promise.all([
    i18n?.ready ? i18n.ready().then(() => applyI18nAndRerender()) : Promise.resolve(),
    loadUsageData(),
    loadControlPreferences(),
    loadHubHealth(),
    loadSwarmState(),
    loadLastScreenshot(),
  ]);
})();
