'use strict';

(function initPowertoolsDashboard() {
  const DEFAULT_HEALTH_URL = 'http://localhost:3006/health';
  const USAGE_STORAGE_KEY = 'mcp_ge_usage_v1';
  const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
  const DONUT_COLORS = ['#34d399', '#d9b982', '#38bdf8', '#a78bfa', '#f59e0b', '#f87171'];
  const LOG_PAGE_SIZE = 100;

  const state = {
    activeTab: 'overview',
    usage: {
      version: 1,
      events: [],
      softCaps: {},
      lastRateLimitByModel: {},
    },
    hub: {
      endpoint: DEFAULT_HEALTH_URL,
      online: false,
      loading: false,
      data: null,
      error: null,
    },
    screenshot: null,
    swarm: {
      seq: 0,
      activeCount: 0,
      maxWorkers: 4,
      workers: [],
      messages: [],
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

  const els = {
    extVersionBadge: document.getElementById('ext-version-badge'),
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

    heatmapMonths: document.getElementById('heatmap-months'),
    heatmapGrid: document.getElementById('heatmap-grid'),
    heatmapDetail: document.getElementById('heatmap-detail'),
    modelDonutSegments: document.getElementById('model-donut-segments'),
    donutTotalTurns: document.getElementById('donut-total-turns'),
    modelDistributionList: document.getElementById('model-distribution-list'),

    modelHealthTbody: document.getElementById('model-health-tbody'),
    addSoftCapForm: document.getElementById('add-soft-cap-form'),
    newCapModel: document.getElementById('new-cap-model'),
    newCapHourly: document.getElementById('new-cap-hourly'),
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
    refreshScreenshotBtn: document.getElementById('refresh-screenshot-btn'),
    screenshotPreviewBox: document.getElementById('screenshot-preview-box'),

    swarmSummaryMeta: document.getElementById('swarm-summary-meta'),
    refreshSwarmBtn: document.getElementById('refresh-swarm-btn'),
    stopAllSwarmBtn: document.getElementById('stop-all-swarm-btn'),
    swarmWorkersGrid: document.getElementById('swarm-workers-grid'),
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
    if (diffSec < 60) return `${diffSec}s trước`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} phút trước`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} giờ trước`;
    return `${Math.floor(diffHr / 24)} ngày trước`;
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

  async function sendRuntimeMessage(payload) {
    try {
      if (!chrome?.runtime?.sendMessage) {
        return { ok: false, error: 'Chrome runtime API unavailable' };
      }
      const res = await chrome.runtime.sendMessage(payload);
      return res || { ok: false, error: 'Empty response from background' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function copyToClipboard(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg || 'Đã sao chép vào clipboard', false);
    } catch {
      showToast('Không thể sao chép vào clipboard', true);
    }
  }

  async function resolveHealthEndpoint() {
    try {
      if (!chrome?.storage?.local) return DEFAULT_HEALTH_URL;
      const stored = await chrome.storage.local.get(['mcpServerUrl']);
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

  async function loadUsageData() {
    const res = await sendRuntimeMessage({ type: 'mcp:usage-get-summary' });
    if (res && res.ok && res.data) {
      state.usage = {
        version: 1,
        events: Array.isArray(res.data.events) ? res.data.events : [],
        softCaps: res.data.softCaps && typeof res.data.softCaps === 'object' ? res.data.softCaps : {},
        lastRateLimitByModel:
          res.data.lastRateLimitByModel && typeof res.data.lastRateLimitByModel === 'object'
            ? res.data.lastRateLimitByModel
            : {},
      };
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

  async function loadLastScreenshot() {
    const res = await sendRuntimeMessage({ type: 'mcp:browser-get-last-screenshot' });
    if (res && res.ok) {
      state.screenshot = res.screenshot || null;
    }
    renderScreenshotPreview();
  }

  async function loadSwarmState() {
    const res = await sendRuntimeMessage({ type: 'mcp:swarm-get-state' });
    if (res && res.ok) {
      state.swarm = {
        seq: Number(res.seq) || 0,
        activeCount: Number(res.activeCount) || 0,
        maxWorkers: Number(res.maxWorkers) || 4,
        workers: Array.isArray(res.workers) ? res.workers : [],
        messages: Array.isArray(res.messages) ? res.messages : [],
      };
    }
    renderGlobalBadges();
    renderSwarmTab();
  }

  function renderGlobalBadges() {
    if (els.globalHubPill && els.globalHubText) {
      els.globalHubPill.classList.remove('status-ok', 'status-danger', 'status-neutral');
      if (state.hub.online && state.hub.data) {
        els.globalHubPill.classList.add('status-ok');
        const toolCount = Number(state.hub.data.tools ?? 0);
        const port = state.hub.data.port ?? 3006;
        els.globalHubText.textContent = `Hub :${port} · ${toolCount} tools`;
      } else {
        els.globalHubPill.classList.add('status-danger');
        els.globalHubText.textContent = 'Hub: Offline';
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

    if (els.globalSwarmPill && els.globalSwarmText) {
      els.globalSwarmPill.classList.remove('status-ok', 'status-warn', 'status-neutral');
      const active = state.swarm.activeCount;
      const max = state.swarm.maxWorkers;
      els.globalSwarmPill.classList.add(active > 0 ? 'status-ok' : 'status-neutral');
      els.globalSwarmText.textContent = `Swarm: ${active} / ${max}`;
    }

    if (els.tabBadgeSwarm) {
      els.tabBadgeSwarm.textContent = String(state.swarm.activeCount);
    }
  }

  function renderUsageViews() {
    const events = state.usage.events;
    if (els.tabBadgeLogs) {
      els.tabBadgeLogs.textContent = String(events.length);
    }
    renderKpis(events);
    renderHeatmap(events);
    renderModelDistribution(events);
    renderModelHealthTable(events);
    syncLogModelFilterOptions(events);
    renderLogsTable(events);
  }

  function renderKpis(events) {
    const now = Date.now();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const todayKey = toLocalDayKey(new Date(now));

    let turns7d = 0;
    let turnsToday = 0;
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
    if (els.kpiTurnsSub) els.kpiTurnsSub.textContent = `Hôm nay: ${turnsToday} · Tổng lưu: ${events.length}`;

    if (els.kpiTokensTotal) els.kpiTokensTotal.textContent = formatCompactNumber(totalIn + totalOut);
    if (els.kpiTokensSub) els.kpiTokensSub.textContent = `In: ${formatCompactNumber(totalIn)} · Out: ${formatCompactNumber(totalOut)}`;

    if (els.kpiSpeedAvg) {
      els.kpiSpeedAvg.textContent = speedCount > 0 ? `${(speedSum / speedCount).toFixed(1)} tok/s` : '--';
    }
    if (els.kpiTtftSub) {
      els.kpiTtftSub.textContent = ttftCount > 0 ? `TTFT TB: ${formatDurationMs(ttftSum / ttftCount)}` : 'TTFT TB: --';
    }

    if (els.kpiToolRate && els.kpiToolSub) {
      if (totalToolCalls > 0) {
        const succeeded = Math.max(0, totalToolCalls - totalToolErrors);
        const pct = (succeeded / totalToolCalls) * 100;
        els.kpiToolRate.textContent = `${pct.toFixed(1)}%`;
        els.kpiToolSub.textContent = `${succeeded} / ${totalToolCalls} thành công · ${totalToolErrors} lỗi`;
      } else {
        els.kpiToolRate.textContent = '--';
        els.kpiToolSub.textContent = 'Chưa ghi nhận lượt gọi Tool';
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
    for (let week = 0; week < 12; week += 1) {
      const firstOfWeek = days[week * 7].date;
      const month = firstOfWeek.getMonth();
      const label = month !== lastMonth ? `Th${month + 1}` : '';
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
      const summary = `${formatDayDisplay(item.key)}: ${item.count} lượt · ${formatCompactNumber(item.tokens)} token${item.errors > 0 ? ` · ${item.errors} sự cố` : ''}`;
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
        renderHeatmap(state.usage.events);
      });
      els.heatmapGrid.appendChild(btn);
    }

    if (state.selectedHeatDay && els.heatmapDetail) {
      const match = days.find(d => d.key === state.selectedHeatDay);
      if (match) {
        els.heatmapDetail.textContent = `${formatDayDisplay(match.key)}: ${match.count} lượt · ${formatCompactNumber(match.tokens)} token${match.errors > 0 ? ` · ${match.errors} sự cố` : ''}`;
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
        el('div', 'empty-callout', 'Chưa có lượt sử dụng nào được ghi nhận từ phiên business.gemini.google.'),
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
    const oneHourAgo = now - 60 * 60 * 1000;
    const todayKey = toLocalDayKey(new Date(now));

    const modelSet = new Set([
      ...Object.keys(state.usage.softCaps || {}),
      ...Object.keys(state.usage.lastRateLimitByModel || {}),
    ]);
    for (const evt of events) {
      modelSet.add(evt.model || 'Auto');
    }

    const models = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
    if (models.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', 'Chưa có dữ liệu model. Bạn có thể đặt sẵn Soft Cap bên dưới.');
      td.colSpan = 5;
      tr.appendChild(td);
      els.modelHealthTbody.appendChild(tr);
      return;
    }

    for (const model of models) {
      let hourlyCount = 0;
      let dailyCount = 0;
      for (const evt of events) {
        if ((evt.model || 'Auto') !== model) continue;
        const ts = Number(evt.ts) || 0;
        if (ts >= oneHourAgo) hourlyCount += 1;
        if (toLocalDayKey(new Date(ts)) === todayKey) dailyCount += 1;
      }

      const cap = state.usage.softCaps[model] || {};
      const hourlyLimit = cap.hourlyLimit || null;
      const dailyLimit = cap.dailyLimit || null;
      const lastLimit = state.usage.lastRateLimitByModel[model] || null;
      const cooldownActive = Boolean(lastLimit && now - lastLimit.ts < 60 * 60 * 1000);

      const tr = el('tr');

      const tdModel = el('td');
      tdModel.appendChild(el('span', 'model-chip', model));
      tr.appendChild(tdModel);

      tr.appendChild(buildCapCell(hourlyCount, hourlyLimit));
      tr.appendChild(buildCapCell(dailyCount, dailyLimit));

      const tdStatus = el('td');
      const hourlyRatio = hourlyLimit ? hourlyCount / hourlyLimit : 0;
      const dailyRatio = dailyLimit ? dailyCount / dailyLimit : 0;
      const worstRatio = Math.max(hourlyRatio, dailyRatio);

      if (cooldownActive && lastLimit) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', `Cooldown (${formatRelativeTime(lastLimit.ts)})`));
        pill.title = lastLimit.message;
        tdStatus.appendChild(pill);
      } else if (worstRatio >= 1) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', 'Chạm Soft Cap'));
        tdStatus.appendChild(pill);
      } else if (worstRatio >= 0.75) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', 'Gần chạm Cap'));
        tdStatus.appendChild(pill);
      } else if (lastLimit) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', `Đã từng limit (${formatRelativeTime(lastLimit.ts)})`));
        pill.title = lastLimit.message;
        tdStatus.appendChild(pill);
      } else {
        const pill = el('span', 'status-pill status-ok');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', 'Ổn định'));
        tdStatus.appendChild(pill);
      }
      tr.appendChild(tdStatus);

      const tdEdit = el('td');
      const editGroup = el('div', 'cap-edit-group');

      const inputHourly = el('input', 'field-input field-num-compact');
      inputHourly.type = 'number';
      inputHourly.min = '1';
      inputHourly.step = '1';
      inputHourly.placeholder = 'Giờ';
      inputHourly.value = hourlyLimit ? String(hourlyLimit) : '';
      inputHourly.setAttribute('aria-label', `Soft cap giờ cho ${model}`);

      const inputDaily = el('input', 'field-input field-num-compact');
      inputDaily.type = 'number';
      inputDaily.min = '1';
      inputDaily.step = '1';
      inputDaily.placeholder = 'Ngày';
      inputDaily.value = dailyLimit ? String(dailyLimit) : '';
      inputDaily.setAttribute('aria-label', `Soft cap ngày cho ${model}`);

      const saveBtn = el('button', 'btn btn-gold btn-sm', 'Lưu');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => {
        void saveModelSoftCap(model, inputHourly.value, inputDaily.value);
      });

      editGroup.appendChild(inputHourly);
      editGroup.appendChild(inputDaily);
      editGroup.appendChild(saveBtn);
      tdEdit.appendChild(editGroup);
      tr.appendChild(tdEdit);

      els.modelHealthTbody.appendChild(tr);
    }
  }

  function buildCapCell(count, limit) {
    const td = el('td');
    const wrap = el('div', 'cap-cell');
    const top = el('div', 'cap-numbers');
    top.appendChild(el('span', '', limit ? `${count} / ${limit}` : `${count} lượt`));
    const pct = limit ? Math.min(100, Math.round((count / limit) * 100)) : 0;
    top.appendChild(el('span', 'muted-meta', limit ? `${pct}%` : 'Chưa đặt Cap'));

    const tone = !limit ? 'meter-neutral' : pct >= 100 ? 'meter-danger' : pct >= 75 ? 'meter-warn' : 'meter-ok';
    const meter = el('progress', `meter-bar ${tone}`);
    meter.max = 100;
    meter.value = limit ? pct : count > 0 ? Math.min(100, count * 5) : 0;

    wrap.appendChild(top);
    wrap.appendChild(meter);
    td.appendChild(wrap);
    return td;
  }

  async function saveModelSoftCap(modelName, hourlyRaw, dailyRaw) {
    const model = String(modelName || '').trim();
    if (!model) {
      showToast('Vui lòng nhập tên model', true);
      return;
    }
    const nextCaps = { ...(state.usage.softCaps || {}) };
    const hourly = Number(hourlyRaw);
    const daily = Number(dailyRaw);
    const entry = {};
    if (hourlyRaw !== '' && Number.isFinite(hourly) && hourly > 0) entry.hourlyLimit = Math.round(hourly);
    if (dailyRaw !== '' && Number.isFinite(daily) && daily > 0) entry.dailyLimit = Math.round(daily);

    if (entry.hourlyLimit || entry.dailyLimit) {
      nextCaps[model] = entry;
    } else {
      delete nextCaps[model];
    }

    const res = await sendRuntimeMessage({ type: 'mcp:usage-set-caps', softCaps: nextCaps });
    if (res && res.ok && res.data) {
      state.usage = res.data;
      renderUsageViews();
      showToast(`Đã lưu Soft Cap cho ${model}`, false);
    } else {
      showToast(res?.error || 'Không thể lưu Soft Cap', true);
    }
  }

  function syncLogModelFilterOptions(events) {
    if (!els.logModelFilter) return;
    const current = state.logFilter.model;
    const models = Array.from(new Set(events.map(e => e.model || 'Auto'))).sort((a, b) => a.localeCompare(b));

    clearNode(els.logModelFilter);
    const allOpt = el('option', '', 'Tất cả Model');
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

    els.logsCountLabel.textContent = `Đang hiển thị ${visible.length} / ${filtered.length} bản ghi (tổng lưu ${events.length})`;
    clearNode(els.logsTbody);

    if (visible.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted-meta', 'Không có bản ghi nào khớp với bộ lọc hiện tại.');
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
        pill.appendChild(el('span', '', 'Rate Limit'));
        tdStatus.appendChild(pill);
      } else if ((Number(evt.toolErrors) || 0) > 0) {
        const pill = el('span', 'status-pill status-warn');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', `${evt.toolErrors} lỗi Tool`));
        tdStatus.appendChild(pill);
      } else if (evt.errorSnippet) {
        const pill = el('span', 'status-pill status-danger');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', 'Lỗi'));
        tdStatus.appendChild(pill);
      } else {
        const pill = el('span', 'status-pill status-ok');
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', 'OK'));
        tdStatus.appendChild(pill);
      }
      tr.appendChild(tdStatus);

      const tdActions = el('td');
      const actionWrap = el('div', 'row-actions');
      if (hasError) {
        const copyErrBtn = el('button', 'btn btn-danger-soft btn-sm', 'Copy lỗi');
        copyErrBtn.type = 'button';
        copyErrBtn.addEventListener('click', () => {
          const report = [
            `Time: ${new Date(evt.ts).toISOString()}`,
            `Model: ${evt.model || 'Auto'}`,
            `Session: ${evt.sessionId || '(none)'}`,
            `RateLimited: ${Boolean(evt.rateLimited)}`,
            `ToolErrors: ${evt.toolErrors || 0} / ${evt.toolCalls || 0}`,
            `Tools: ${(evt.toolNames || []).join(', ') || '(none)'}`,
            `Error: ${evt.errorSnippet || '(no error snippet recorded)'}`,
          ].join('\n');
          void copyToClipboard(report, 'Đã copy chi tiết lỗi');
        });
        actionWrap.appendChild(copyErrBtn);
      } else {
        const copyRowBtn = el('button', 'btn btn-ghost btn-sm', 'Copy');
        copyRowBtn.type = 'button';
        copyRowBtn.addEventListener('click', () => {
          void copyToClipboard(JSON.stringify(evt, null, 2), 'Đã copy JSON bản ghi');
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

  function renderServersTab() {
    if (!els.hubStatusGrid || !els.extraServersContainer || !els.hubOfflineBanner) return;
    clearNode(els.hubStatusGrid);
    clearNode(els.extraServersContainer);

    if (!state.hub.online || !state.hub.data) {
      els.hubOfflineBanner.classList.remove('is-hidden');
      els.hubOfflineBanner.textContent = `Không thể kết nối tới VS Code MCP Hub (${state.hub.endpoint}). ${state.hub.error ? `Chi tiết: ${state.hub.error}. ` : ''}Hãy mở VS Code đã cài extension Gemini Enterprise IDE Bridge v0.3.0 để kích hoạt Hub.`;
      if (els.extraServersCount) els.extraServersCount.textContent = 'Hub offline';
      return;
    }

    els.hubOfflineBanner.classList.add('is-hidden');
    const h = state.hub.data;
    const builtInTools = Number(h.builtInTools ?? h.tools ?? 0);
    const aggregatedTools = Number(h.aggregatedTools ?? 0);
    const totalTools = Number(h.tools ?? builtInTools + aggregatedTools);
    const roleLabel = h.role || (h.isLeader === false ? 'standby' : 'leader');

    const tiles = [
      { label: 'Trạng thái Hub', value: 'Connected' },
      { label: 'Phiên bản', value: h.version ? `v${h.version}` : 'v0.3.0' },
      { label: 'Vai trò (Leader)', value: String(roleLabel) },
      { label: 'Cổng (Port)', value: String(h.port ?? 3006) },
      { label: 'Tổng Tools', value: `${totalTools} (${builtInTools} core + ${aggregatedTools} extra)` },
    ];

    for (const tile of tiles) {
      const box = el('div', 'hub-stat-tile');
      box.appendChild(el('span', 'hub-stat-label', tile.label));
      box.appendChild(el('strong', 'hub-stat-value', tile.value));
      els.hubStatusGrid.appendChild(box);
    }

    const extraServers = Array.isArray(h.extraServers) ? h.extraServers : [];
    if (els.extraServersCount) {
      const okCount = extraServers.filter(s => s && s.status === 'connected').length;
      els.extraServersCount.textContent = `${okCount} / ${extraServers.length} connected`;
    }

    if (extraServers.length === 0) {
      els.extraServersContainer.appendChild(
        el(
          'div',
          'empty-callout',
          'Chưa cấu hình Extra MCP Server nào. Thêm trong VS Code Setting `geminiIde.extraMcpServers` hoặc file `~/.gemini-enterprise-ide/mcp-servers.json`.',
        ),
      );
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
        meta.appendChild(el('span', 'muted-meta', `Cập nhật: ${formatRelativeTime(srv.updatedAt)}`));
      }
      card.appendChild(meta);

      if (srv.lastError) {
        const errBox = el('div', 'server-error-box', srv.lastError);
        card.appendChild(errBox);
        const copyBtn = el('button', 'btn btn-danger-soft btn-sm', 'Copy lỗi Server');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', () => {
          void copyToClipboard(`[${srv.name}] ${srv.lastError}`, `Đã copy lỗi của ${srv.name}`);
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
      els.screenshotPreviewBox.appendChild(
        el(
          'div',
          'empty-callout',
          'Chưa có ảnh chụp nào trong phiên này. Gọi tool `browser_screenshot_tab` để xem trước ảnh chụp tại đây.',
        ),
      );
      return;
    }

    const meta = el('div', 'screenshot-meta');
    meta.appendChild(
      el(
        'span',
        '',
        `Tab #${shot.tabId} · ${shot.title || '(Không tiêu đề)'} · JPEG Q${shot.quality} · ${formatBytes(shot.byteLength)} · ${formatTimestamp(shot.capturedAt)}`,
      ),
    );
    const openLinkBtn = el('button', 'btn btn-ghost btn-sm', 'Copy URL');
    openLinkBtn.type = 'button';
    openLinkBtn.addEventListener('click', () => {
      void copyToClipboard(shot.url || '', 'Đã copy URL tab chụp');
    });
    meta.appendChild(openLinkBtn);

    const img = el('img', 'screenshot-img');
    img.src = shot.dataUrl;
    img.alt = `Ảnh chụp tab ${shot.title || shot.tabId}`;

    els.screenshotPreviewBox.appendChild(meta);
    els.screenshotPreviewBox.appendChild(img);
  }

  function statusMetaForWorker(status) {
    switch (status) {
      case 'working':
        return { cls: 'status-ok', label: 'Working' };
      case 'spawning':
        return { cls: 'status-warn', label: 'Spawning' };
      case 'waiting':
        return { cls: 'status-info', label: 'Waiting' };
      case 'done':
        return { cls: 'status-gold', label: 'Done' };
      case 'error':
        return { cls: 'status-danger', label: 'Error' };
      default:
        return { cls: 'status-neutral', label: 'Closed' };
    }
  }

  function renderSwarmTab() {
    if (!els.swarmWorkersGrid || !els.swarmBoardFeed || !els.swarmSummaryMeta) return;

    const workers = state.swarm.workers || [];
    const messages = state.swarm.messages || [];
    const doneCount = workers.filter(w => w.status === 'done').length;
    const errorCount = workers.filter(w => w.status === 'error').length;

    els.swarmSummaryMeta.textContent = `Đang chạy: ${state.swarm.activeCount} / ${state.swarm.maxWorkers} · Hoàn tất: ${doneCount} · Lỗi: ${errorCount} · Board Seq: #${state.swarm.seq}`;
    if (els.swarmBoardCount) els.swarmBoardCount.textContent = `${messages.length} tin nhắn gần nhất`;
    if (els.stopAllSwarmBtn) els.stopAllSwarmBtn.disabled = state.swarm.activeCount === 0;

    clearNode(els.swarmWorkersGrid);
    if (workers.length === 0) {
      els.swarmWorkersGrid.appendChild(
        el(
          'div',
          'empty-callout',
          'Chưa có Worker Tab nào được tạo. Dùng tool `swarm_spawn_workers` từ phiên Coordinator để chạy đa luồng tối đa 4 tab Gemini Enterprise.',
        ),
      );
    } else {
      for (const worker of workers) {
        const isClosed = worker.status === 'closed';
        const card = el('article', isClosed ? 'worker-card is-closed' : 'worker-card');

        const head = el('div', 'worker-head');
        const titleGroup = el('div', 'worker-title-group');
        titleGroup.appendChild(el('span', 'worker-name', worker.name));
        titleGroup.appendChild(el('span', 'worker-role', worker.role || 'worker'));

        const st = statusMetaForWorker(worker.status);
        const pill = el('span', `status-pill ${st.cls}`);
        pill.appendChild(el('span', 'status-dot'));
        pill.appendChild(el('span', '', st.label));

        head.appendChild(titleGroup);
        head.appendChild(pill);
        card.appendChild(head);

        const chips = el('div', 'worker-meta-chips');
        chips.appendChild(el('span', 'meta-chip', `model: ${worker.model || 'Auto'}`));
        if (worker.tabId !== null && worker.tabId !== undefined) {
          chips.appendChild(el('span', 'meta-chip', `tab #${worker.tabId}`));
        }
        if (worker.worktreePath) {
          const wtChip = el('span', 'meta-chip', `worktree: ${worker.worktreePath}`);
          wtChip.title = worker.worktreePath;
          chips.appendChild(wtChip);
        }
        card.appendChild(chips);

        const previewText = worker.lastReportSnippet || worker.brief || '(Chưa có báo cáo)';
        const snippet = el('p', 'worker-snippet', previewText);
        snippet.title = previewText;
        card.appendChild(snippet);

        if (worker.lastError) {
          card.appendChild(el('div', 'server-error-box', worker.lastError));
        }

        const footer = el('div', 'worker-footer');
        footer.appendChild(el('span', 'muted-meta', `Cập nhật: ${formatRelativeTime(worker.updatedAt)}`));

        const btnWrap = el('div', 'row-actions');
        if (!isClosed) {
          const focusBtn = el('button', 'btn btn-gold btn-sm', 'Mở tab');
          focusBtn.type = 'button';
          focusBtn.addEventListener('click', async () => {
            const res = await sendRuntimeMessage({ type: 'mcp:swarm-focus-worker', name: worker.name });
            if (!res?.ok) {
              showToast(res?.error || 'Không thể mở tab worker', true);
              await loadSwarmState();
            }
          });

          const closeBtn = el('button', 'btn btn-danger-soft btn-sm', 'Đóng');
          closeBtn.type = 'button';
          closeBtn.addEventListener('click', async () => {
            const res = await sendRuntimeMessage({ type: 'mcp:swarm-close-worker', name: worker.name });
            if (res?.ok) {
              showToast(`Đã đóng worker ${worker.name}`, false);
            } else {
              showToast(res?.error || 'Không thể đóng worker', true);
            }
            await loadSwarmState();
          });

          btnWrap.appendChild(focusBtn);
          btnWrap.appendChild(closeBtn);
        }
        footer.appendChild(btnWrap);
        card.appendChild(footer);

        els.swarmWorkersGrid.appendChild(card);
      }
    }

    clearNode(els.swarmBoardFeed);
    if (messages.length === 0) {
      els.swarmBoardFeed.appendChild(el('div', 'empty-callout', 'Bảng tin Swarm chưa có tin nhắn nào.'));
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
    const payload = {
      exportedAt: new Date().toISOString(),
      source: 'Supper Assistant GE Powertools Dashboard (local telemetry)',
      ...state.usage,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = toLocalDayKey(new Date()).replace(/-/g, '');
    link.href = url;
    link.download = `supper-assistant-ge-usage-${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Đã xuất file JSON nhật ký', false);
  }

  async function handleClearLogsClick() {
    const now = Date.now();
    if (now > state.clearArmedUntil) {
      state.clearArmedUntil = now + 4500;
      if (els.clearLogsBtn) {
        els.clearLogsBtn.textContent = 'Bấm lại để xác nhận xoá';
        els.clearLogsBtn.classList.add('btn-danger-confirm');
      }
      if (clearArmTimer) window.clearTimeout(clearArmTimer);
      clearArmTimer = window.setTimeout(() => {
        state.clearArmedUntil = 0;
        if (els.clearLogsBtn) {
          els.clearLogsBtn.textContent = 'Xoá lịch sử';
          els.clearLogsBtn.classList.remove('btn-danger-confirm');
        }
      }, 4500);
      return;
    }

    state.clearArmedUntil = 0;
    if (clearArmTimer) window.clearTimeout(clearArmTimer);
    if (els.clearLogsBtn) {
      els.clearLogsBtn.textContent = 'Xoá lịch sử';
      els.clearLogsBtn.classList.remove('btn-danger-confirm');
    }

    const res = await sendRuntimeMessage({ type: 'mcp:usage-clear' });
    if (res && res.ok && res.data) {
      state.usage = res.data;
      renderUsageViews();
      showToast('Đã xoá toàn bộ nhật ký sử dụng cục bộ', false);
    } else {
      showToast(res?.error || 'Không thể xoá lịch sử', true);
    }
  }

  function bindEvents() {
    els.tabButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab) setActiveTab(btn.dataset.tab);
      });
    });

    if (els.refreshAllBtn) {
      els.refreshAllBtn.addEventListener('click', () => {
        void Promise.all([loadUsageData(), loadHubHealth(), loadSwarmState(), loadLastScreenshot()]);
        showToast('Đã làm mới toàn bộ dữ liệu', false);
      });
    }

    if (els.addSoftCapForm) {
      els.addSoftCapForm.addEventListener('submit', e => {
        e.preventDefault();
        const model = els.newCapModel ? els.newCapModel.value : '';
        const hourly = els.newCapHourly ? els.newCapHourly.value : '';
        const daily = els.newCapDaily ? els.newCapDaily.value : '';
        void saveModelSoftCap(model, hourly, daily).then(() => {
          if (els.newCapModel) els.newCapModel.value = '';
          if (els.newCapHourly) els.newCapHourly.value = '';
          if (els.newCapDaily) els.newCapDaily.value = '';
        });
      });
    }

    if (els.logModelFilter) {
      els.logModelFilter.addEventListener('change', () => {
        state.logFilter.model = els.logModelFilter.value;
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(state.usage.events);
      });
    }

    if (els.logErrorsOnly) {
      els.logErrorsOnly.addEventListener('change', () => {
        state.logFilter.errorsOnly = Boolean(els.logErrorsOnly.checked);
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(state.usage.events);
      });
    }

    if (els.logSearchInput) {
      els.logSearchInput.addEventListener('input', () => {
        state.logFilter.query = els.logSearchInput.value || '';
        state.logFilter.visibleLimit = LOG_PAGE_SIZE;
        renderLogsTable(state.usage.events);
      });
    }

    if (els.logsLoadMoreBtn) {
      els.logsLoadMoreBtn.addEventListener('click', () => {
        state.logFilter.visibleLimit += LOG_PAGE_SIZE;
        renderLogsTable(state.usage.events);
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
      els.stopAllSwarmBtn.addEventListener('click', async () => {
        const res = await sendRuntimeMessage({ type: 'mcp:swarm-stop-all' });
        if (res && res.ok) {
          state.swarm = {
            seq: Number(res.seq) || 0,
            activeCount: Number(res.activeCount) || 0,
            maxWorkers: Number(res.maxWorkers) || 4,
            workers: Array.isArray(res.workers) ? res.workers : [],
            messages: Array.isArray(res.messages) ? res.messages : [],
          };
          renderGlobalBadges();
          renderSwarmTab();
          showToast(`Đã dừng toàn bộ Swarm (${res.closedCount || 0} tab đã đóng)`, false);
        } else {
          showToast(res?.error || 'Không thể dừng Swarm', true);
        }
      });
    }

    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[USAGE_STORAGE_KEY]) {
          void loadUsageData();
        }
        if (changes[SWARM_STORAGE_KEY]) {
          void loadSwarmState();
        }
      });
    }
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
    }, 5000);
  }

  function initVersion() {
    try {
      const manifest = chrome?.runtime?.getManifest?.();
      if (manifest?.version && els.extVersionBadge) {
        els.extVersionBadge.textContent = `v${manifest.version}`;
      }
    } catch {
      // Keep default badge text.
    }
  }

  initVersion();
  bindEvents();
  startPolling();
  void Promise.all([loadUsageData(), loadHubHealth(), loadSwarmState(), loadLastScreenshot()]);
})();
