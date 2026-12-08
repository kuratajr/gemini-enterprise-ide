'use strict';

(function initGeUiI18n() {
  const api =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime
      ? globalThis.browser
      : globalThis.chrome;
  const usesPromiseApi =
    typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime === api?.runtime;

  const STORAGE_KEY = 'mcp_ui_language';
  const SHARED_STORAGE_KEY = 'mcp-ui-language';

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
          const lastErr = api?.runtime?.lastError;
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

  const DICTS = {
    en: {
      // Document & Brand
      'dash.pageTitle': 'Supper Assistant GE · Powertools Dashboard',
      'dash.subtitle':
        'Per-account telemetry, Hyper MCP Speed, Pro Chat Layout, AI Cursor, VS Code MCP Hub & Unified Hybrid Swarm',
      'topbar.accountTooltip': 'Metrics are strictly isolated per account and never merged across accounts',
      'topbar.accountSelectAria': 'Select account to view',
      'topbar.accountCurrent': 'Current account',
      'topbar.accountLegacy': 'Legacy history',
      'topbar.accountViewing': 'Viewing',
      'topbar.accountNone': 'No account detected',
      'topbar.accountNoSession': 'No session',
      'topbar.accountSuffixCurrent': ' (current)',
      'topbar.accountSuffixLegacy': ' (legacy)',
      'topbar.accountLegacyLabel': 'History before v0.3.1',
      'topbar.langAria': 'UI language',
      'topbar.langTooltip': 'Switch UI language (English / Tiếng Việt) — synced live with Sidebar & Popup',
      'topbar.hubChecking': 'Hub: Checking…',
      'topbar.hubOnline': 'Hub :{port} · {tools} tools',
      'topbar.hubOffline': 'Hub: Offline',
      'topbar.hubVersionMatch': 'Hub v{version}',
      'topbar.hubVersionMismatch': 'Hub v{hub} ≠ Ext v{ext}',
      'topbar.hubVersionOffline': 'Hub offline',
      'topbar.hubVersionTooltipMatch': 'Extension v{ext} and Hub v{hub} are synchronized',
      'topbar.hubVersionTooltipMismatch': 'Version mismatch: Extension is v{ext}, Hub is v{hub}',
      'topbar.hubVersionTooltipOffline': 'MCP Hub is offline — start VS Code Bridge or ge-hub Daemon',
      'topbar.extVersionTooltip': 'Extension version v{ext}',
      'topbar.swarmBadge': 'Swarm: {browser} / {max}',
      'topbar.swarmBadgeHybrid': 'Swarm: {browser}/{max}T · {cli}C',
      'topbar.refresh': 'Refresh',
      'topbar.refreshAllToast': 'Refreshed all dashboard data',

      // Tabs
      'nav.aria': 'Powertools Dashboard navigation',
      'tab.overview': 'Overview',
      'tab.logs': 'Request & Tool Logs',
      'tab.servers': 'MCP Servers & Connectors',
      'tab.swarm': 'Swarm Console',

      // Overview Notice & KPIs
      'overview.notice':
        'Locally measured and strictly isolated per selected account — never aggregated across accounts (works on both gemini.google.com and business.gemini.google; Google does not expose an official quota API).',
      'kpi.turns7d': 'Turns (7 days)',
      'kpi.turnsSub': '5h: {turns5h} · Today: {today} · Stored: {total}',
      'kpi.tokensTotal': 'Estimated Total Tokens',
      'kpi.tokensSub': 'In: {inTok} · Out: {outTok}',
      'kpi.speedAvg': 'Average Speed',
      'kpi.ttftSub': 'Avg TTFT: {val}',
      'kpi.toolRate': 'Tool Success Rate',
      'kpi.toolSub': '{ok} / {total} succeeded · {err} errors',
      'kpi.toolSubEmpty': 'No tool calls recorded yet',

      // Speed, Layout & AI Cursor Card
      'controls.title': 'Hyper MCP Speed, Pro Chat Layout & AI Cursor Controls',
      'controls.subtitle':
        'Tune MCP automation speed, Pro Chat Layout width, Visual AI Cursor, Trusted CDP Input, Zero-Focus Background Browser, and New-Chat Agent mode',
      'controls.latencyChecking': 'Avg latency: --',
      'controls.latencyAvg': 'Avg latency: {avg} ({count} samples)',
      'controls.latencyTooltipEmpty': 'No samples recorded in mcp_latency_metrics_v1 yet',
      'controls.latencyTooltip': 'Avg Exec: {exec} · Avg Insert: {insert} · Avg Submit: {submit}',
      'controls.speedLabel': 'Automation Speed',
      'controls.speedAria': 'Automation Speed',
      'controls.speedHyper': 'Hyper',
      'controls.speedTurbo': 'Turbo',
      'controls.speedBalanced': 'Balanced',
      'controls.speedCareful': 'Careful',
      'controls.speedHintHyper': 'Hyper · <200ms (0s)',
      'controls.speedHintTurbo': 'Turbo · <550ms (0s)',
      'controls.speedHintBalanced': 'Balanced · 0.3s / 0.2s / 0.5s',
      'controls.speedHintCareful': 'Careful · 2s / 2s / 2s',
      'controls.speedToastOk': 'MCP Speed switched to {profile}',
      'controls.speedToastErr': 'Failed to save MCP Speed',

      'controls.layoutLabel': 'Pro Chat Layout',
      'controls.layoutAria': 'Pro Chat Layout',
      'controls.layoutProWide': 'Pro Wide',
      'controls.layoutUltraWide': 'Ultra Wide',
      'controls.layoutNative': 'Native',
      'controls.layoutHintProWide': 'Pro Wide · 1120px',
      'controls.layoutHintUltraWide': 'Ultra Wide · 1440px',
      'controls.layoutHintNative': 'Native · Default width',
      'controls.layoutToastOk': 'Pro Chat Layout set to {mode}',
      'controls.layoutToastErr': 'Failed to save Pro Chat Layout',

      'controls.cursorLabel': 'AI Visual Cursor',
      'controls.cursorAria': 'AI Visual Cursor',
      'controls.cursorFast': 'Fast',
      'controls.cursorNormal': 'Normal',
      'controls.cursorOff': 'Off',
      'controls.cursorHintFast': 'Fast · 130ms glide',
      'controls.cursorHintNormal': 'Normal · 260ms glide',
      'controls.cursorHintOff': 'Off · Cursor hidden',
      'controls.cursorToastOk': 'AI Visual Cursor set to {mode}',
      'controls.cursorToastErr': 'Failed to save AI Cursor',

      'controls.cdpLabel': 'Trusted CDP Input',
      'controls.cdpBadgeChromium': 'Chromium opt-in',
      'controls.cdpBadgeActive': 'CDP Active',
      'controls.cdpBadgeFirefox': 'Firefox · N/A',
      'controls.cdpStatusOff': 'Off · Using W3C DOM Events',
      'controls.cdpStatusOn': 'On · isTrusted: true',
      'controls.cdpStatusFirefox': 'Not supported on Firefox (no api.debugger — auto W3C Events)',
      'controls.cdpToastUnsupported': 'Trusted CDP Input is not supported on Firefox (auto W3C DOM Events)',
      'controls.cdpToastOn': 'Enabled Trusted CDP Input (isTrusted: true)',
      'controls.cdpToastOff': 'Disabled Trusted CDP Input (using W3C DOM Events)',
      'controls.cdpToastErr': 'Failed to save Trusted CDP Input state',

      'controls.swarmMaxLabel': 'Max Swarm Tabs',
      'controls.swarmMaxAria': 'Max Swarm Tabs',
      'controls.swarmMaxHint': 'Current: {count} tabs',
      'controls.swarmMaxOpt4': '4 tabs',
      'controls.swarmMaxOpt6': '6 tabs',
      'controls.swarmMaxOpt8': '8 tabs (Default)',
      'controls.swarmMaxOpt10': '10 tabs',
      'controls.swarmMaxOpt12': '12 tabs (Max)',
      'controls.swarmMaxToastOk': 'Max Swarm Tabs set to {count}',
      'controls.swarmMaxToastErr': 'Failed to save Max Swarm Tabs',

      'controls.bgBrowserLabel': 'Background Browser (Zero-Focus)',
      'controls.bgBrowserBadgeOn': 'Zero-Focus ON',
      'controls.bgBrowserBadgeOff': 'Foreground',
      'controls.bgBrowserStatusOn': 'On · Parallel background pool (no focus steal)',
      'controls.bgBrowserStatusOff': 'Off · Opens tabs in active window',
      'controls.bgBrowserDesc':
        'Agents open, interact, and capture tabs in parallel in a background pool window without stealing your window focus',
      'controls.bgBrowserToastOn': 'Enabled Zero-Focus Background Browser Mode',
      'controls.bgBrowserToastOff': 'Disabled Background Browser Mode (using active window)',
      'controls.bgBrowserToastErr': 'Failed to save Background Browser Mode',
      'controls.keepAliveBadge': 'BG Keep-Alive',
      'controls.keepAliveTooltip':
        'Service-Worker keep-alive & unthrottled zero-focus execution active for background tabs',

      'controls.windowModeLabel': 'New-Chat Agent Mode',
      'controls.windowModeAria': 'New-Chat Agent Window Mode',
      'controls.windowModePool': 'Background Pool',
      'controls.windowModeGroup': 'Collapsed Group',
      'controls.windowModeHintPool': 'Background Pool · Isolated window (0 clutter)',
      'controls.windowModeHintGroup': 'Collapsed Group · Compact tab group',
      'controls.windowModeToastOk': 'New-Chat Agent Mode set to {mode}',
      'controls.windowModeToastErr': 'Failed to save New-Chat Agent Mode',

      'controls.latencyStripAria': 'MCP latency breakdown',
      'controls.latencyExec': 'Avg Exec',
      'controls.latencyInsert': 'Avg Insert',
      'controls.latencySubmit': 'Avg Submit',
      'controls.latencySamples': 'Samples',
      'controls.latencyEmpty': 'No samples in mcp_latency_metrics_v1 yet',
      'controls.latencyLatest': 'Latest: {tool} ({rel})',

      // Heatmap
      'heatmap.title': '12-Week Activity Heatmap',
      'heatmap.subtitle': 'Last 84 days in local timezone (click any day cell for details)',
      'heatmap.legendAria': 'Activity intensity scale',
      'heatmap.less': 'Less',
      'heatmap.more': 'More',
      'heatmap.dayMon': 'Mon',
      'heatmap.dayWed': 'Wed',
      'heatmap.dayFri': 'Fri',
      'heatmap.gridAria': '84-day activity heatmap',
      'heatmap.monthPrefix': 'M',
      'heatmap.detailNone': 'No day selected. Hover or click a day cell for details.',
      'heatmap.detailAccount': 'Showing 84-day history for "{label}". Click any day cell for details.',
      'heatmap.daySummary': '{day}: {count} turns · {tokens} tokens{errPart}',
      'heatmap.dayErrors': ' · {errors} issues',

      // Model Distribution
      'dist.title': 'Model Distribution',
      'dist.subtitle': 'Turn share and estimated tokens per model',
      'dist.donutAria': 'Model distribution donut chart',
      'dist.turns': 'turns',
      'dist.empty': 'No turns recorded for the selected account yet.',

      // Model Health & Soft Caps
      'health.title': 'Model Health & Per-Account Soft Caps',
      'health.subtitle':
        'Track 5-hour & daily windows, observed rate-limit ceilings, and soft warning thresholds for the selected account',
      'health.colModel': 'Model',
      'health.col5h': 'Last 5h / 5h Soft Cap',
      'health.colToday': 'Today / Daily Soft Cap',
      'health.colCeiling': 'Observed Ceiling & Cooldown',
      'health.colQuickEdit': 'Quick Edit Soft Cap (5h / Daily)',
      'health.emptyAccount': 'No model data for this account yet. You can pre-configure 5h / daily Soft Caps below.',
      'health.emptyNoAccount': 'Open gemini.google.com or business.gemini.google to detect the current account.',
      'health.statusCooldown': 'Cooldown ({rel})',
      'health.statusHitCap': 'Soft Cap Reached',
      'health.statusNearCap': 'Near Cap',
      'health.statusLimitSeen': 'Limit Observed',
      'health.statusHealthy': 'Healthy',
      'health.ceilingMeta': 'Ceiling: {turns} turns/5h · {rel}',
      'health.cap5hPlaceholder': '5h',
      'health.capDailyPlaceholder': 'Day',
      'health.cap5hAria': '5-hour soft cap for {model}',
      'health.capDailyAria': 'Daily soft cap for {model}',
      'health.saveBtn': 'Save',
      'health.turnsOnly': '{count} turns',
      'health.pctCeiling5h': '{pct}% 5h ceiling',
      'health.noCap': 'No cap set',
      'health.formModelPlaceholder': 'Model name (e.g. Gemini 2.5 Pro, Auto)',
      'health.form5hPlaceholder': 'Cap / 5h',
      'health.formDailyPlaceholder': 'Cap / day',
      'health.formSubmit': 'Add / Save Soft Cap',
      'health.toastMissingModel': 'Please enter a model name',
      'health.toastSaved': 'Saved Soft Cap for {model} ({account})',
      'health.toastSaveErr': 'Failed to save Soft Cap',

      // Logs Tab
      'logs.title': 'Request & Tool Logs',
      'logs.countEmpty': 'Showing 0 records',
      'logs.countAccount': 'Account "{label}" · Showing {visible} / {filtered} records (stored: {total})',
      'logs.countGeneric': 'Showing {visible} / {filtered} records',
      'logs.exportJson': 'Export JSON',
      'logs.clearAccount': 'Clear this account history',
      'logs.clearConfirm': 'Click again to confirm clearing this account',
      'logs.filterModelAria': 'Filter by model',
      'logs.allModels': 'All Models',
      'logs.errorsOnly': 'Errors / Rate limits only',
      'logs.searchPlaceholder': 'Search by model, tool name, session, or error text…',
      'logs.colTime': 'Time',
      'logs.colModel': 'Model',
      'logs.colTokens': 'Tokens (In / Out)',
      'logs.colTtft': 'TTFT',
      'logs.colSpeed': 'Speed',
      'logs.colTools': 'Tools Called',
      'logs.colStatus': 'Status',
      'logs.colActions': 'Actions',
      'logs.empty': 'No records match the current filter for this account.',
      'logs.loadMore': 'Load more records',
      'logs.statusRateLimit': 'Rate Limit',
      'logs.statusToolErrors': '{count} Tool err',
      'logs.statusError': 'Error',
      'logs.statusOk': 'OK',
      'logs.copyErrBtn': 'Copy error',
      'logs.copyBtn': 'Copy',
      'logs.toastCopiedErr': 'Copied error details',
      'logs.toastCopiedRow': 'Copied record JSON',
      'logs.toastExportNoAccount': 'No account selected to export',
      'logs.toastExportOk': 'Exported JSON logs for "{label}"',
      'logs.toastCleared': 'Cleared local history for "{label}"',
      'logs.toastClearErr': 'Failed to clear account history',

      // Servers Tab
      'servers.title': 'VS Code MCP Hub & Extra MCP Connectors',
      'servers.refresh': 'Refresh status',
      'servers.extraTitle': 'Extra MCP Servers (.vsix Aggregator)',
      'servers.extraCountConnected': '{ok} / {total} connected',
      'servers.extraOffline': 'Hub offline',
      'servers.offlineBanner':
        'Cannot reach MCP Hub ({endpoint}). {errPart}Open VS Code (Gemini Enterprise IDE Bridge {version}) or start ge-hub Daemon to activate the Hub.',
      'servers.offlineDetail': 'Details: {err}. ',
      'servers.tileStatus': 'Hub Status',
      'servers.tileStatusConnected': 'Connected',
      'servers.tileVersion': 'Version',
      'servers.tileRole': 'Role (Leader)',
      'servers.tilePort': 'Port',
      'servers.tileTools': 'Total Tools',
      'servers.tileToolsValue': '{total} ({core} core + {extra} extra)',
      'servers.extraEmpty':
        'No Extra MCP Servers configured yet. Add them in VS Code Setting `geminiIde.extraMcpServers` or `~/.gemini-enterprise-ide/mcp-servers.json`.',
      'servers.updatedRel': 'Updated: {rel}',
      'servers.copyServerErr': 'Copy Server Error',
      'servers.toastCopiedServerErr': 'Copied error for {name}',

      'security.title': 'Hub Security (5-Layer Defense)',
      'security.subtitle': 'Live counters from Hub via background (mcp:get-hub-health)',
      'security.checking': 'Checking…',
      'security.offline': 'Offline',
      'security.active': '5-Layer Active',
      'security.originOnly': 'Origin Guard Only',
      'security.transport': 'Transport',
      'security.auth': 'Auth',
      'security.authBearer': 'Auto-Paired Bearer',
      'security.authOriginOnly': 'Bearer off (Origin Guard only)',
      'security.envAria': 'Hub environment details',
      'security.envHost': 'Host Mode',
      'security.envOs': 'OS / Arch',
      'security.envEditor': 'Active Editor',
      'security.envBrowser': 'Browser',
      'security.counterOrigins': 'Blocked CSRF',
      'security.counterPaths': 'Blocked Sensitive Paths',
      'security.counterSecrets': 'Redacted Secrets',
      'security.counterUndo': 'Undo Snapshots',
      'security.noteOffline': 'Hub is offline — unable to read security counters.',
      'security.noteActive': 'Blocked bad auth / brute-force: {count} · Auto secret redaction on all tool outputs & audit logs.',
      'security.noteLegacy': 'Current Hub does not expose security telemetry (requires Hub v0.4.0+).',

      'jobs.title': 'Async Jobs Queue (FIFO)',
      'jobs.subtitle': 'Hub job_submit background queue',
      'jobs.running': 'Running',
      'jobs.queued': 'Queued',
      'jobs.total': 'Total Recorded',
      'jobs.colId': 'Job ID',
      'jobs.colTool': 'Tool',
      'jobs.colStatus': 'Status',
      'jobs.colDuration': 'Duration',
      'jobs.offline': 'Hub is offline — unable to load job queue.',
      'jobs.empty': 'No background jobs in this session yet (use job_submit for long-running commands).',

      'terms.title': 'Live Terminals (VS Code, Managed & tmux)',
      'terms.subtitle': 'Monitor interactive terminals from VS Code Shell Integration, Hub Managed Terminals & tmux',
      'terms.checking': 'Checking…',
      'terms.runningCount': '{count} running',
      'terms.exitedCount': '{count} exited',
      'terms.zeroSessions': '0 sessions',
      'terms.open': 'Open',
      'terms.running': 'Running',
      'terms.managed': 'Managed',
      'terms.colId': 'ID',
      'terms.colKind': 'Type',
      'terms.colName': 'Name / Shell',
      'terms.colStatus': 'Status',
      'terms.colLastCmd': 'Last Command',
      'terms.colBuffer': 'Buffer KB',
      'terms.offline': 'Hub is offline — unable to load terminal sessions.',
      'terms.empty': 'No active terminal sessions yet (use terminal_open / terminal_run or open a VS Code terminal).',

      'shot.title': 'Latest Tab Screenshot (browser_screenshot_tab)',
      'shot.subtitle': 'Session cache of tab screenshots for quick preview without filling chat context',
      'shot.reload': 'Reload image',
      'shot.empty': 'No screenshot captured in this session yet. Call `browser_screenshot_tab` to preview it here.',
      'shot.untitled': '(Untitled)',
      'shot.copyUrl': 'Copy URL',
      'shot.toastCopiedUrl': 'Copied captured tab URL',
      'shot.alt': 'Screenshot of tab {label}',

      // Swarm Console Tab
      'swarm.title': 'Unified Hybrid Swarm Console',
      'swarm.summaryMeta':
        'GE Tabs: {browserActive} / {browserMax} · CLI Pool: {cliRunning} / {cliMax}{queuedPart} · Done: {done} · Errors: {err} · Board Seq: #{seq}',
      'swarm.authCountPart': ' · Sign-in: {auth}',
      'swarm.queuedPart': ' (queued: {queued})',
      'swarm.refresh': 'Refresh',
      'swarm.stopAll': 'Stop All Swarm',
      'swarm.kpiTabs': 'GE Tab Workers',
      'swarm.kpiCli': 'Hub CLI Pool',
      'swarm.kpiEngines': 'CLI Engines Installed',
      'swarm.kpiSeq': 'Board Sequence',
      'swarm.checking': 'Checking…',
      'swarm.engineInstalled': '{engine}: installed{pathPart}',
      'swarm.engineMissing': '{engine}: not found in PATH',

      'swarm.fanoutTitle': 'Quick Parallel Fan-out',
      'swarm.fanoutModeAria': 'Swarm execution mode',
      'swarm.fanoutSiteAria': 'Target Gemini site for browser tabs',
      'swarm.fanoutModelAria': 'Model for spawned New-Chat Agents',
      'swarm.fanoutWindowModeAria': 'Window mode for New-Chat Agents',
      'swarm.fanoutCountAria': 'Number of workers',
      'swarm.fanoutModeTabs': 'Browser Tabs (Gemini)',
      'swarm.fanoutModeMix': 'CLI Pool · Auto Mix (claude / codex / gemini / agy)',
      'swarm.fanoutSiteBusiness': 'business.gemini.google',
      'swarm.fanoutSiteGemini': 'gemini.google.com',
      'swarm.modelAuto': 'Auto',
      'swarm.modelPro': 'Gemini 2.5 Pro',
      'swarm.modelFlash': 'Gemini 2.5 Flash',
      'swarm.modelThinking': 'Thinking',
      'swarm.modelCustom': 'Custom…',
      'swarm.modelCustomPlaceholder': 'Custom model name…',
      'swarm.modelCustomAria': 'Custom model name',
      'swarm.fanoutWorkers': '{n} workers',
      'swarm.fanoutWorktree': 'Auto-Worktree',
      'swarm.fanoutSubmit': 'Launch Fan-out',
      'swarm.fanoutLaunching': 'Launching…',
      'swarm.fanoutPromptPlaceholder':
        'Enter a shared goal to auto-shard into N parallel workers, 1 task per line, or per-line role|model|task…',
      'swarm.fanoutHintTabs': 'Will spawn {count} New-Chat Agents ({site} · {windowMode} · {model}){wtPart}',
      'swarm.fanoutHintCli': 'Will spawn {count} {target} agents in parallel on Hub{wtPart}',
      'swarm.fanoutHintWtTabs': ' + Auto-Worktree',
      'swarm.fanoutHintWtCli': ' + Auto Git Worktree',
      'swarm.toastPromptRequired': 'Please enter a task/prompt before launching Fan-out',
      'swarm.toastTabsSpawned': 'Launched {count} parallel New-Chat Agents ({site} · {windowMode})',
      'swarm.toastCliSpawned': 'Spawned {count} parallel CLI Pool Agents',
      'swarm.toastSpawnErr': 'Failed to spawn parallel workers',
      'swarm.keepAliveActive': 'BG Keep-Alive',

      'swarm.workersTitle': 'Live Hybrid Workers (GE Tabs + CLI Pool)',
      'swarm.multiTaskAgents': 'Multi-Task Agents',
      'swarm.livePreviewTitle': 'Live Preview',
      'swarm.statusAuthRequired': 'Sign-in needed',
      'swarm.filterAria': 'Filter Swarm list',
      'swarm.filterAll': 'All',
      'swarm.filterBrowser': 'GE Tabs',
      'swarm.filterCli': 'CLI Pool',
      'swarm.filterActive': 'Active',
      'swarm.colAgent': 'Worker / Agent',
      'swarm.colEngine': 'Engine',
      'swarm.colStatus': 'Status',
      'swarm.colModel': 'Model',
      'swarm.colBranch': 'Worktree / Branch',
      'swarm.colElapsed': 'Elapsed',
      'swarm.colDiff': 'Git Diff / Report',
      'swarm.colActions': 'Actions',
      'swarm.emptyAll':
        'No GE Tab Workers or Hub CLI Agents yet. Use Quick Parallel Fan-out above or call swarm_spawn_workers / swarm_cli_spawn.',
      'swarm.emptyFiltered': 'No agents match the current filter.',
      'swarm.startedAt': 'Started: {ts}',
      'swarm.btnFocusTab': 'Focus Tab',
      'swarm.btnFocusSignIn': 'Focus to Sign In',
      'swarm.btnOpenChat': 'Open Chat',
      'swarm.btnLive': 'Live',
      'swarm.btnClose': 'Close',
      'swarm.btnLogs': 'Logs',
      'swarm.btnDiff': 'Diff',
      'swarm.btnMerge': 'Merge',
      'swarm.btnStop': 'Stop',
      'swarm.tipFocusSignIn': 'Google account selection / sign-in required — click to focus tab and sign in',
      'swarm.tipLivePreview': 'Open Live Preview drawer for this New-Chat Agent',
      'swarm.tipOpenChatLive': 'Focus or open this New-Chat Agent tab',
      'swarm.tipOpenChatSaved': 'Re-open saved New-Chat URL ({url})',
      'swarm.tipOpenChatUnavailable': 'Tab closed and no saved chatUrl available',
      'swarm.toastOpenChatOk': 'Opened chat for {name}',
      'swarm.toastOpenChatErr': 'Unable to open agent chat',
      'swarm.modelRequestedTooltip': 'Requested: {requested} · Selected: {selected}',
      'swarm.tipDiffYes': 'Inspect git diff for this worktree',
      'swarm.tipDiffNo': 'This agent is not using a git worktree',
      'swarm.tipMergeNoWt': 'No worktree to merge',
      'swarm.tipMergeWait': 'Wait for agent to finish before merging',
      'swarm.tipMergeReady': 'Review diff and merge worktree into base branch',
      'swarm.toastFocusErr': 'Unable to focus worker tab',
      'swarm.toastClosedWorker': 'Closed worker {name}',
      'swarm.toastCloseErr': 'Unable to close worker',
      'swarm.toastStoppedCli': 'Stopped CLI agent {name}',
      'swarm.toastStopCliErr': 'Unable to stop CLI agent',
      'swarm.toastStoppedAll': 'Stopped Swarm: {tabs} tabs · {cli} CLI agents',
      'swarm.toastStopAllErr': 'Unable to stop Swarm',

      'swarm.drawerAria': 'Swarm Live Preview, CLI Logs and Worktree Diff Inspector',
      'swarm.drawerLivePill': 'LIVE PREVIEW',
      'swarm.drawerLiveActivity': 'Activity: {activity}',
      'swarm.drawerLiveAuthNotice': 'Sign-in needed: focus this tab to choose your Google account and continue.',
      'swarm.drawerLiveWaiting': '(Waiting for live chat output…)',
      'swarm.drawerLiveNotFound': 'Worker "{name}" is no longer in the active Swarm list.',
      'swarm.drawerStrategyAria': 'Merge strategy',
      'swarm.drawerStrategyMerge': 'Merge commit',
      'swarm.drawerStrategySquash': 'Squash merge',
      'swarm.drawerMergeBtn': 'Merge Worktree',
      'swarm.drawerMerging': 'Merging…',
      'swarm.drawerRefresh': 'Reload',
      'swarm.drawerCopy': 'Copy',
      'swarm.drawerClose': 'Close',
      'swarm.drawerLoading': 'Loading…',
      'swarm.drawerEmpty': '(Empty)',
      'swarm.drawerNoLogs': '(No log output yet)',
      'swarm.drawerLogsErr': 'Failed to read CLI logs from Hub.',
      'swarm.drawerLogsMetaErr': 'runId: {id} · Failed to read logs',
      'swarm.drawerDiffLoadingHint': 'Loading git diff for review before clicking "Merge Worktree"…',
      'swarm.drawerDiffLoading': 'Loading git diff for {target}…',
      'swarm.drawerDiffTruncated': 'diff truncated (64 KiB max)',
      'swarm.drawerDiffHint': 'Review the diff below, then click "Merge Worktree" to merge.',
      'swarm.drawerDiffClean': '(Clean worktree — no changes vs base branch)',
      'swarm.drawerDiffMetaErr': 'runId: {id} · Review failed',
      'swarm.drawerDiffErr': 'Unable to retrieve git diff for this worktree.',
      'swarm.drawerMergedMeta': 'Merged ({strategy}) · cleanup: {cleanup}',
      'swarm.drawerCleanupDone': 'worktree removed',
      'swarm.drawerCleanupKept': 'kept',
      'swarm.drawerMergedBody': 'Merged successfully for {name}',
      'swarm.drawerMergeOkToast': 'Merged worktree {name} successfully',
      'swarm.drawerConflictMeta': 'Merge CONFLICT ({count} files) — auto-aborted, worktree preserved',
      'swarm.drawerConflictBody': 'Merge conflict detected; safely ran git merge --abort.',
      'swarm.drawerConflictToast': 'Merge conflict — auto-aborted and kept worktree',
      'swarm.drawerMergeErrToast': 'Worktree merge failed',
      'swarm.drawerMergeErrMeta': 'Merge error · {id}',
      'swarm.drawerCopied': 'Copied drawer content',

      'swarm.boardTitle': 'Swarm Live Board',
      'swarm.boardCount': '{count} recent messages',
      'swarm.boardEmpty': 'No messages on the Swarm Board yet.',

      // Generic & Relative Time
      'common.copied': 'Copied to clipboard',
      'common.copyFailed': 'Failed to copy to clipboard',
      'common.secAgo': '{n}s ago',
      'common.minAgo': '{n}m ago',
      'common.hrAgo': '{n}h ago',
      'common.dayAgo': '{n}d ago',

      // Popup
      'popup.langToggleLabel': 'EN | VI',
      'popup.langToggleTitle': 'Switch language (English ↔ Tiếng Việt)',
      'popup.statusStandby': 'Standby',
      'popup.statusConnected': 'Connected',
      'popup.statusConnectedTools': 'Connected · {count}',
      'popup.statusConnecting': 'Connecting',
      'popup.statusDisconnected': 'Disconnected',
      'popup.contextChecking': 'Checking current tab…',
      'popup.contextPanelOpen': 'Panel open',
      'popup.contextOrb': 'Floating orb',
      'popup.contextUnsupported': 'Works on gemini.google.com & business.gemini.google',
      'popup.ctaOpen': 'Open Control Panel',
      'popup.ctaCollapse': 'Collapse to Floating Orb',
      'popup.dashboardTitle': 'Powertools Dashboard ↗',
      'popup.dashboardUsage': '{account} · 5h: {turns5h} · Today: {today}',
      'popup.openBusiness': 'Gemini Business ↗',
      'popup.openBusinessTitle': 'Open or focus business.gemini.google',
      'popup.openGemini': 'gemini.google.com ↗',
      'popup.openGeminiTitle': 'Open or focus gemini.google.com',
      'popup.quickHeading': 'Speed · Layout · Cursor',
      'popup.swarmTitle': 'Active Swarm Agents: {total} ({tabs} Tabs + {cli} CLI) — Click to open Swarm Console',
      'popup.swarmTitleAuth':
        'Active Swarm Agents: {total} ({tabs} Tabs + {cli} CLI · {auth} Sign-in needed) — Click to open Swarm Console',
      'popup.swarmAuthShort': 'Sign-in: {count}',
      'popup.speedTitle': 'MCP Automation Speed: {label} (click to cycle Hyper → Turbo → Balanced → Careful)',
      'popup.layoutTitle': 'Pro Chat Layout: {label} (click to cycle Pro Wide → Ultra Wide → Native)',
      'popup.cursorTitle': 'AI Visual Cursor: {label} (click to cycle Fast → Normal → Off)',
      'popup.layoutShortProWide': 'Pro Wide',
      'popup.layoutShortUltra': 'Ultra',
      'popup.layoutShortNative': 'Native',
      'popup.cursorShort': 'AI: {label}',
      'popup.bgBrowserOn': 'BG: Zero-Focus',
      'popup.bgBrowserOff': 'BG: Foreground',
      'popup.bgBrowserTitleOn':
        'Background Browser Mode ON — Agents run in parallel without stealing focus (click to toggle)',
      'popup.bgBrowserTitleOff':
        'Background Browser Mode OFF — Agents use active window (click to toggle)',
      'popup.windowModePoolShort': 'Agents: Pool',
      'popup.windowModeGroupShort': 'Agents: Group',
      'popup.windowModeTitle':
        'New-Chat Agent Mode: {label} (click to switch Background Pool ↔ Collapsed Group)',
      'popup.displayModeHeading': 'Default Mode',
      'popup.autoSaved': 'Auto-saved',
      'popup.modeOrbTitle': 'Floating Orb',
      'popup.modeOrbDesc': 'Draggable orb, click to open',
      'popup.modeAlwaysTitle': 'Always Open',
      'popup.modeAlwaysDesc': 'Auto-open on Gemini sites',
      'popup.hubHeadingVscode': 'VS Code Hub',
      'popup.hubHeadingDaemon': 'Hub Daemon',
      'popup.hubHintVscode': 'Launch MCP bridge :3006',
      'popup.hubHintDaemon': 'Running standalone (ge-hub) :3006',
      'popup.hubOpenVscode': 'Open VS Code',
      'popup.hubOpenVscodeTitle': 'Open VS Code to activate MCP Hub',
      'popup.hubOpenDaemonTitle': 'Open Powertools Dashboard (Servers & Terminals tab)',
      'popup.hubOpening': 'Opening…',
      'popup.hubHostNotConnected': 'Host: not connected',
      'popup.autoLaunchHeading': 'Auto-open VS Code',
      'popup.autoLaunchHint': 'When opening panel while Disconnected',
      'popup.orbPosHeading': 'Floating Orb Position',
      'popup.orbPosHint': 'Reset to bottom-right corner',
      'popup.orbResetBtn': 'Reset',
      'popup.orbResetDone': 'Reset!',
      'popup.orbResetTitle': 'Reset Floating Orb position to default',
      'popup.advancedSettings': 'Advanced Settings',
      'popup.shortcutTitle': 'Shortcut to send current page to AI',
    },

    vi: {
      // Document & Brand
      'dash.pageTitle': 'Supper Assistant GE · Powertools Dashboard',
      'dash.subtitle':
        'Giám sát hiệu năng theo tài khoản, Hyper MCP Speed, Pro Chat Layout, AI Cursor, VS Code MCP Hub & Unified Hybrid Swarm',
      'topbar.accountTooltip': 'Số liệu tách riêng hoàn toàn theo từng tài khoản, không cộng dồn',
      'topbar.accountSelectAria': 'Chọn tài khoản hiển thị',
      'topbar.accountCurrent': 'Account hiện tại',
      'topbar.accountLegacy': 'Lịch sử cũ',
      'topbar.accountViewing': 'Đang xem',
      'topbar.accountNone': 'Chưa phát hiện tài khoản',
      'topbar.accountNoSession': 'Chưa có phiên',
      'topbar.accountSuffixCurrent': ' (hiện tại)',
      'topbar.accountSuffixLegacy': ' (cũ)',
      'topbar.accountLegacyLabel': 'Lịch sử trước v0.3.1',
      'topbar.langAria': 'Ngôn ngữ giao diện',
      'topbar.langTooltip': 'Chuyển đổi ngôn ngữ giao diện (English / Tiếng Việt) — đồng bộ tức thì với Sidebar & Popup',
      'topbar.hubChecking': 'Hub: Đang kiểm tra…',
      'topbar.hubOnline': 'Hub :{port} · {tools} tools',
      'topbar.hubOffline': 'Hub: Offline',
      'topbar.hubVersionMatch': 'Hub v{version}',
      'topbar.hubVersionMismatch': 'Hub v{hub} ≠ Ext v{ext}',
      'topbar.hubVersionOffline': 'Hub offline',
      'topbar.hubVersionTooltipMatch': 'Extension v{ext} và Hub v{hub} đã đồng bộ phiên bản',
      'topbar.hubVersionTooltipMismatch': 'Lệch phiên bản: Extension v{ext}, Hub v{hub}',
      'topbar.hubVersionTooltipOffline': 'MCP Hub đang ngoại tuyến — mở VS Code Bridge hoặc khởi chạy ge-hub Daemon',
      'topbar.extVersionTooltip': 'Phiên bản Extension v{ext}',
      'topbar.swarmBadge': 'Swarm: {browser} / {max}',
      'topbar.swarmBadgeHybrid': 'Swarm: {browser}/{max}T · {cli}C',
      'topbar.refresh': 'Làm mới',
      'topbar.refreshAllToast': 'Đã làm mới toàn bộ dữ liệu',

      // Tabs
      'nav.aria': 'Điều hướng Powertools Dashboard',
      'tab.overview': 'Tổng quan',
      'tab.logs': 'Nhật ký Request & Tool',
      'tab.servers': 'MCP Servers & Connectors',
      'tab.swarm': 'Swarm Console',

      // Overview Notice & KPIs
      'overview.notice':
        'Đo cục bộ tách riêng theo từng tài khoản đang chọn — không cộng dồn giữa các account (hỗ trợ cả gemini.google.com và business.gemini.google; Google không cung cấp API quota chính thức).',
      'kpi.turns7d': 'Lượt dùng (7 ngày)',
      'kpi.turnsSub': '5h: {turns5h} · Hôm nay: {today} · Lưu: {total}',
      'kpi.tokensTotal': 'Tổng token ước lượng',
      'kpi.tokensSub': 'In: {inTok} · Out: {outTok}',
      'kpi.speedAvg': 'Tốc độ trung bình',
      'kpi.ttftSub': 'TTFT TB: {val}',
      'kpi.toolRate': 'Tỷ lệ thành công Tool',
      'kpi.toolSub': '{ok} / {total} thành công · {err} lỗi',
      'kpi.toolSubEmpty': 'Chưa ghi nhận lượt gọi Tool',

      // Speed, Layout & AI Cursor Card
      'controls.title': 'Hyper MCP Speed, Pro Chat Layout & AI Cursor',
      'controls.subtitle':
        'Tinh chỉnh tốc độ tự động hóa MCP, độ rộng Pro Chat Layout, con trỏ AI trực quan, Trusted CDP Input, Trình duyệt chạy nền Zero-Focus và chế độ New-Chat Agent',
      'controls.latencyChecking': 'Độ trễ TB: --',
      'controls.latencyAvg': 'Độ trễ TB: {avg} ({count} mẫu)',
      'controls.latencyTooltipEmpty': 'Chưa có dữ liệu từ mcp_latency_metrics_v1',
      'controls.latencyTooltip': 'Exec TB: {exec} · Insert TB: {insert} · Submit TB: {submit}',
      'controls.speedLabel': 'Automation Speed',
      'controls.speedAria': 'Tốc độ tự động hóa MCP',
      'controls.speedHyper': 'Hyper',
      'controls.speedTurbo': 'Turbo',
      'controls.speedBalanced': 'Balanced',
      'controls.speedCareful': 'Careful',
      'controls.speedHintHyper': 'Hyper · <200ms (0s)',
      'controls.speedHintTurbo': 'Turbo · <550ms (0s)',
      'controls.speedHintBalanced': 'Balanced · 0.3s / 0.2s / 0.5s',
      'controls.speedHintCareful': 'Careful · 2s / 2s / 2s',
      'controls.speedToastOk': 'Đã chuyển MCP Speed sang {profile}',
      'controls.speedToastErr': 'Không thể lưu MCP Speed',

      'controls.layoutLabel': 'Pro Chat Layout',
      'controls.layoutAria': 'Bố cục khung chat Pro Chat Layout',
      'controls.layoutProWide': 'Pro Wide',
      'controls.layoutUltraWide': 'Ultra Wide',
      'controls.layoutNative': 'Native',
      'controls.layoutHintProWide': 'Pro Wide · 1120px',
      'controls.layoutHintUltraWide': 'Ultra Wide · 1440px',
      'controls.layoutHintNative': 'Native · Mặc định gốc',
      'controls.layoutToastOk': 'Đã đặt Pro Chat Layout: {mode}',
      'controls.layoutToastErr': 'Không thể lưu Pro Chat Layout',

      'controls.cursorLabel': 'AI Visual Cursor',
      'controls.cursorAria': 'Con trỏ AI trực quan',
      'controls.cursorFast': 'Fast',
      'controls.cursorNormal': 'Normal',
      'controls.cursorOff': 'Off',
      'controls.cursorHintFast': 'Fast · 130ms glide',
      'controls.cursorHintNormal': 'Normal · 260ms glide',
      'controls.cursorHintOff': 'Off · Ẩn con trỏ AI',
      'controls.cursorToastOk': 'Đã đặt AI Visual Cursor: {mode}',
      'controls.cursorToastErr': 'Không thể lưu AI Cursor',

      'controls.cdpLabel': 'Trusted CDP Input',
      'controls.cdpBadgeChromium': 'Chromium opt-in',
      'controls.cdpBadgeActive': 'CDP Active',
      'controls.cdpBadgeFirefox': 'Firefox · N/A',
      'controls.cdpStatusOff': 'Tắt · Dùng W3C DOM Events',
      'controls.cdpStatusOn': 'Đang bật · isTrusted: true',
      'controls.cdpStatusFirefox': 'Không hỗ trợ trên Firefox (thiếu api.debugger — tự dùng W3C Events)',
      'controls.cdpToastUnsupported': 'Trusted CDP Input không hỗ trợ trên Firefox (tự dùng W3C DOM Events)',
      'controls.cdpToastOn': 'Đã bật Trusted CDP Input (isTrusted: true)',
      'controls.cdpToastOff': 'Đã tắt Trusted CDP Input (dùng W3C DOM Events)',
      'controls.cdpToastErr': 'Không thể lưu trạng thái Trusted CDP Input',

      'controls.swarmMaxLabel': 'Max Swarm Tabs',
      'controls.swarmMaxAria': 'Giới hạn số tab Swarm đồng thời',
      'controls.swarmMaxHint': 'Hiện tại: {count} tabs',
      'controls.swarmMaxOpt4': '4 tabs',
      'controls.swarmMaxOpt6': '6 tabs',
      'controls.swarmMaxOpt8': '8 tabs (Mặc định)',
      'controls.swarmMaxOpt10': '10 tabs',
      'controls.swarmMaxOpt12': '12 tabs (Tối đa)',
      'controls.swarmMaxToastOk': 'Đã đặt giới hạn Max Swarm Tabs: {count}',
      'controls.swarmMaxToastErr': 'Không thể lưu Max Swarm Tabs',

      'controls.bgBrowserLabel': 'Trình duyệt chạy nền (Zero-Focus)',
      'controls.bgBrowserBadgeOn': 'Zero-Focus BẬT',
      'controls.bgBrowserBadgeOff': 'Chạy nổi',
      'controls.bgBrowserStatusOn': 'Bật · Cửa sổ nền song song (không cướp focus)',
      'controls.bgBrowserStatusOff': 'Tắt · Mở tab trong cửa sổ hiện tại',
      'controls.bgBrowserDesc':
        'Agent mở, tương tác và chụp tab song song trong cửa sổ nền mà không cướp tiêu điểm cửa sổ của bạn',
      'controls.bgBrowserToastOn': 'Đã bật chế độ Trình duyệt chạy nền (Zero-Focus)',
      'controls.bgBrowserToastOff': 'Đã tắt Trình duyệt chạy nền (dùng cửa sổ hiện tại)',
      'controls.bgBrowserToastErr': 'Không thể lưu chế độ Trình duyệt chạy nền',
      'controls.keepAliveBadge': 'Giữ chạy nền',
      'controls.keepAliveTooltip':
        'Giữ kết nối Service Worker & thực thi nền không bị trình duyệt ngủ đông cho các tab nền',

      'controls.windowModeLabel': 'Chế độ New-Chat Agent',
      'controls.windowModeAria': 'Chế độ cửa sổ New-Chat Agent',
      'controls.windowModePool': 'Cửa sổ nền',
      'controls.windowModeGroup': 'Nhóm tab thu gọn',
      'controls.windowModeHintPool': 'Cửa sổ nền · Cửa sổ riêng (0 rác tab)',
      'controls.windowModeHintGroup': 'Nhóm thu gọn · Nhóm tab gọn nhẹ',
      'controls.windowModeToastOk': 'Đã đặt chế độ New-Chat Agent: {mode}',
      'controls.windowModeToastErr': 'Không thể lưu chế độ New-Chat Agent',

      'controls.latencyStripAria': 'Chi tiết độ trễ MCP',
      'controls.latencyExec': 'Exec TB',
      'controls.latencyInsert': 'Insert TB',
      'controls.latencySubmit': 'Submit TB',
      'controls.latencySamples': 'Mẫu đo',
      'controls.latencyEmpty': 'Chưa có mẫu đo mcp_latency_metrics_v1',
      'controls.latencyLatest': 'Gần nhất: {tool} ({rel})',

      // Heatmap
      'heatmap.title': 'Heatmap hoạt động 12 tuần',
      'heatmap.subtitle': '84 ngày gần nhất theo múi giờ máy tính (bấm vào từng ngày để xem chi tiết)',
      'heatmap.legendAria': 'Thang mật độ hoạt động',
      'heatmap.less': 'Ít',
      'heatmap.more': 'Nhiều',
      'heatmap.dayMon': 'T2',
      'heatmap.dayWed': 'T4',
      'heatmap.dayFri': 'T6',
      'heatmap.gridAria': 'Biểu đồ nhiệt hoạt động 84 ngày',
      'heatmap.monthPrefix': 'Th',
      'heatmap.detailNone': 'Chưa có ngày nào được chọn. Di chuột hoặc bấm vào ô ngày để xem chi tiết.',
      'heatmap.detailAccount': 'Đang hiển thị lịch sử 84 ngày của tài khoản "{label}". Bấm vào từng ô ngày để xem chi tiết.',
      'heatmap.daySummary': '{day}: {count} lượt · {tokens} token{errPart}',
      'heatmap.dayErrors': ' · {errors} sự cố',

      // Model Distribution
      'dist.title': 'Phân bổ theo Model',
      'dist.subtitle': 'Tỷ trọng số lượt phản hồi và ước lượng token từng model',
      'dist.donutAria': 'Biểu đồ tròn phân bổ model',
      'dist.turns': 'lượt',
      'dist.empty': 'Chưa có lượt sử dụng nào được ghi nhận cho tài khoản đang chọn.',

      // Model Health & Soft Caps
      'health.title': 'Sức khỏe Model & Soft Cap theo tài khoản',
      'health.subtitle':
        'Theo dõi cửa sổ 5 giờ & hôm nay, trần thực tế khi chạm giới hạn và ngưỡng cảnh báo mềm riêng của tài khoản đang chọn',
      'health.colModel': 'Model',
      'health.col5h': '5 giờ qua / Soft Cap 5h',
      'health.colToday': 'Hôm nay / Soft Cap ngày',
      'health.colCeiling': 'Trần thực tế & Cooldown',
      'health.colQuickEdit': 'Chỉnh nhanh Soft Cap (5h / Ngày)',
      'health.emptyAccount': 'Chưa có dữ liệu model cho tài khoản này. Bạn có thể đặt sẵn Soft Cap 5h / ngày bên dưới.',
      'health.emptyNoAccount': 'Mở gemini.google.com hoặc business.gemini.google để tự nhận diện tài khoản hiện tại.',
      'health.statusCooldown': 'Cooldown ({rel})',
      'health.statusHitCap': 'Chạm Soft Cap',
      'health.statusNearCap': 'Gần chạm Cap',
      'health.statusLimitSeen': 'Đã ghi nhận limit',
      'health.statusHealthy': 'Ổn định',
      'health.ceilingMeta': 'Chạm trần: {turns} lượt/5h · {rel}',
      'health.cap5hPlaceholder': '5h',
      'health.capDailyPlaceholder': 'Ngày',
      'health.cap5hAria': 'Soft cap 5 giờ cho {model}',
      'health.capDailyAria': 'Soft cap ngày cho {model}',
      'health.saveBtn': 'Lưu',
      'health.turnsOnly': '{count} lượt',
      'health.pctCeiling5h': '{pct}% trần 5h',
      'health.noCap': 'Chưa đặt Cap',
      'health.formModelPlaceholder': 'Tên model (vd: Gemini 2.5 Pro, Auto)',
      'health.form5hPlaceholder': 'Cap / 5 giờ',
      'health.formDailyPlaceholder': 'Cap / ngày',
      'health.formSubmit': 'Thêm / Lưu Soft Cap',
      'health.toastMissingModel': 'Vui lòng nhập tên model',
      'health.toastSaved': 'Đã lưu Soft Cap cho {model} ({account})',
      'health.toastSaveErr': 'Không thể lưu Soft Cap',

      // Logs Tab
      'logs.title': 'Nhật ký Request & Tool',
      'logs.countEmpty': 'Đang hiển thị 0 bản ghi',
      'logs.countAccount': 'Tài khoản "{label}" · Đang hiển thị {visible} / {filtered} bản ghi (tổng lưu {total})',
      'logs.countGeneric': 'Đang hiển thị {visible} / {filtered} bản ghi',
      'logs.exportJson': 'Export JSON',
      'logs.clearAccount': 'Xoá lịch sử account này',
      'logs.clearConfirm': 'Bấm lại để xác nhận xoá account này',
      'logs.filterModelAria': 'Lọc theo Model',
      'logs.allModels': 'Tất cả Model',
      'logs.errorsOnly': 'Chỉ hiển thị lỗi / Rate limit',
      'logs.searchPlaceholder': 'Tìm theo model, tên tool, session hoặc nội dung lỗi…',
      'logs.colTime': 'Thời gian',
      'logs.colModel': 'Model',
      'logs.colTokens': 'Token (In / Out)',
      'logs.colTtft': 'TTFT',
      'logs.colSpeed': 'Tốc độ',
      'logs.colTools': 'Tools đã gọi',
      'logs.colStatus': 'Trạng thái',
      'logs.colActions': 'Thao tác',
      'logs.empty': 'Không có bản ghi nào khớp với bộ lọc hiện tại cho tài khoản này.',
      'logs.loadMore': 'Xem thêm bản ghi',
      'logs.statusRateLimit': 'Rate Limit',
      'logs.statusToolErrors': '{count} lỗi Tool',
      'logs.statusError': 'Lỗi',
      'logs.statusOk': 'OK',
      'logs.copyErrBtn': 'Copy lỗi',
      'logs.copyBtn': 'Copy',
      'logs.toastCopiedErr': 'Đã copy chi tiết lỗi',
      'logs.toastCopiedRow': 'Đã copy JSON bản ghi',
      'logs.toastExportNoAccount': 'Chưa có tài khoản để xuất dữ liệu',
      'logs.toastExportOk': 'Đã xuất JSON nhật ký của tài khoản "{label}"',
      'logs.toastCleared': 'Đã xoá lịch sử cục bộ của tài khoản "{label}"',
      'logs.toastClearErr': 'Không thể xoá lịch sử tài khoản',

      // Servers Tab
      'servers.title': 'VS Code MCP Hub & Extra MCP Connectors',
      'servers.refresh': 'Làm mới trạng thái',
      'servers.extraTitle': 'Extra MCP Servers (.vsix Aggregator)',
      'servers.extraCountConnected': '{ok} / {total} connected',
      'servers.extraOffline': 'Hub offline',
      'servers.offlineBanner':
        'Không thể kết nối tới MCP Hub ({endpoint}). {errPart}Hãy mở VS Code (Gemini Enterprise IDE Bridge {version}) hoặc khởi chạy ge-hub Daemon để kích hoạt Hub.',
      'servers.offlineDetail': 'Chi tiết: {err}. ',
      'servers.tileStatus': 'Trạng thái Hub',
      'servers.tileStatusConnected': 'Connected',
      'servers.tileVersion': 'Phiên bản',
      'servers.tileRole': 'Vai trò (Leader)',
      'servers.tilePort': 'Cổng (Port)',
      'servers.tileTools': 'Tổng Tools',
      'servers.tileToolsValue': '{total} ({core} core + {extra} extra)',
      'servers.extraEmpty':
        'Chưa cấu hình Extra MCP Server nào. Thêm trong VS Code Setting `geminiIde.extraMcpServers` hoặc file `~/.gemini-enterprise-ide/mcp-servers.json`.',
      'servers.updatedRel': 'Cập nhật: {rel}',
      'servers.copyServerErr': 'Copy lỗi Server',
      'servers.toastCopiedServerErr': 'Đã copy lỗi của {name}',

      'security.title': 'Bảo mật Hub (5-Layer Defense)',
      'security.subtitle': 'Số liệu từ Hub qua background (mcp:get-hub-health)',
      'security.checking': 'Đang kiểm tra…',
      'security.offline': 'Offline',
      'security.active': '5-Layer Active',
      'security.originOnly': 'Origin Guard Only',
      'security.transport': 'Transport',
      'security.auth': 'Auth',
      'security.authBearer': 'Auto-Paired Bearer',
      'security.authOriginOnly': 'Bearer tắt (chỉ Origin Guard)',
      'security.envAria': 'Thông tin môi trường Hub',
      'security.envHost': 'Host Mode',
      'security.envOs': 'OS / Arch',
      'security.envEditor': 'Active Editor',
      'security.envBrowser': 'Browser',
      'security.counterOrigins': 'CSRF chặn',
      'security.counterPaths': 'Đường dẫn mật chặn',
      'security.counterSecrets': 'Secret đã che',
      'security.counterUndo': 'Snapshot Undo',
      'security.noteOffline': 'Hub đang ngoại tuyến — chưa thể đọc bộ đếm bảo mật.',
      'security.noteActive': 'Token sai / brute-force bị chặn: {count} · Tự che secret trên mọi kết quả tool và audit log.',
      'security.noteLegacy': 'Hub hiện tại chưa trả trường security (cần Hub v0.4.0 trở lên).',

      'jobs.title': 'Async Jobs Queue (FIFO)',
      'jobs.subtitle': 'Hàng đợi job_submit trên Hub',
      'jobs.running': 'Đang chạy',
      'jobs.queued': 'Đang chờ',
      'jobs.total': 'Tổng đã ghi',
      'jobs.colId': 'Job ID',
      'jobs.colTool': 'Tool',
      'jobs.colStatus': 'Trạng thái',
      'jobs.colDuration': 'Thời lượng',
      'jobs.offline': 'Hub đang ngoại tuyến — không thể tải hàng đợi job.',
      'jobs.empty': 'Chưa có job chạy nền nào trong phiên này (dùng tool job_submit để gửi lệnh chạy lâu).',

      'terms.title': 'Live Terminals (VS Code, Managed & tmux)',
      'terms.subtitle': 'Theo dõi phiên terminal tương tác từ VS Code Shell Integration, Hub Managed Terminals & tmux',
      'terms.checking': 'Đang kiểm tra…',
      'terms.runningCount': '{count} đang chạy',
      'terms.exitedCount': '{count} đã dừng',
      'terms.zeroSessions': '0 phiên',
      'terms.open': 'Đang mở',
      'terms.running': 'Đang chạy',
      'terms.managed': 'Managed',
      'terms.colId': 'ID',
      'terms.colKind': 'Loại',
      'terms.colName': 'Tên / Shell',
      'terms.colStatus': 'Trạng thái',
      'terms.colLastCmd': 'Lệnh gần nhất',
      'terms.colBuffer': 'Buffer KB',
      'terms.offline': 'Hub đang ngoại tuyến — không thể tải danh sách terminal.',
      'terms.empty': 'Chưa có phiên terminal nào đang mở (dùng tool terminal_open / terminal_run hoặc mở terminal trong VS Code).',

      'shot.title': 'Ảnh chụp Tab gần nhất (browser_screenshot_tab)',
      'shot.subtitle': 'Bộ đệm phiên của công cụ chụp ảnh tab để xem nhanh không làm đầy ngữ cảnh chat',
      'shot.reload': 'Tải lại ảnh',
      'shot.empty': 'Chưa có ảnh chụp nào trong phiên này. Gọi tool `browser_screenshot_tab` để xem trước ảnh chụp tại đây.',
      'shot.untitled': '(Không tiêu đề)',
      'shot.copyUrl': 'Copy URL',
      'shot.toastCopiedUrl': 'Đã copy URL tab chụp',
      'shot.alt': 'Ảnh chụp tab {label}',

      // Swarm Console Tab
      'swarm.title': 'Unified Hybrid Swarm Console',
      'swarm.summaryMeta':
        'GE Tabs: {browserActive} / {browserMax} · CLI Pool: {cliRunning} / {cliMax}{queuedPart} · Hoàn tất: {done} · Lỗi: {err} · Board Seq: #{seq}',
      'swarm.authCountPart': ' · Cần chọn TK: {auth}',
      'swarm.queuedPart': ' (chờ: {queued})',
      'swarm.refresh': 'Làm mới',
      'swarm.stopAll': 'Dừng toàn bộ Swarm',
      'swarm.kpiTabs': 'GE Tab Workers',
      'swarm.kpiCli': 'Hub CLI Pool',
      'swarm.kpiEngines': 'CLI Engines đã cài',
      'swarm.kpiSeq': 'Board Sequence',
      'swarm.checking': 'Đang kiểm tra…',
      'swarm.engineInstalled': '{engine}: đã cài{pathPart}',
      'swarm.engineMissing': '{engine}: chưa tìm thấy trong PATH',

      'swarm.fanoutTitle': 'Quick Parallel Fan-out',
      'swarm.fanoutModeAria': 'Chế độ chạy Swarm',
      'swarm.fanoutSiteAria': 'Trang Gemini mục tiêu cho GE Tabs',
      'swarm.fanoutModelAria': 'Model cho các New-Chat Agent',
      'swarm.fanoutWindowModeAria': 'Chế độ cửa sổ cho New-Chat Agents',
      'swarm.fanoutCountAria': 'Số lượng Worker',
      'swarm.fanoutModeTabs': 'Browser Tabs (Gemini)',
      'swarm.fanoutModeMix': 'CLI Pool · Auto Mix (claude / codex / gemini / agy)',
      'swarm.fanoutSiteBusiness': 'business.gemini.google',
      'swarm.fanoutSiteGemini': 'gemini.google.com',
      'swarm.modelAuto': 'Auto',
      'swarm.modelPro': 'Gemini 2.5 Pro',
      'swarm.modelFlash': 'Gemini 2.5 Flash',
      'swarm.modelThinking': 'Thinking',
      'swarm.modelCustom': 'Tuỳ chỉnh…',
      'swarm.modelCustomPlaceholder': 'Nhập tên model…',
      'swarm.modelCustomAria': 'Tên model tuỳ chỉnh',
      'swarm.fanoutWorkers': '{n} workers',
      'swarm.fanoutWorktree': 'Auto-Worktree',
      'swarm.fanoutSubmit': 'Khởi chạy Fan-out',
      'swarm.fanoutLaunching': 'Đang khởi chạy…',
      'swarm.fanoutPromptPlaceholder':
        'Nhập mục tiêu chung để tự chia thành N worker song song, mỗi dòng 1 task, hoặc role|model|task…',
      'swarm.fanoutHintTabs': 'Sẽ khởi chạy {count} New-Chat Agents ({site} · {windowMode} · {model}){wtPart}',
      'swarm.fanoutHintCli': 'Sẽ spawn {count} {target} agents song song trên Hub{wtPart}',
      'swarm.fanoutHintWtTabs': ' + Auto-Worktree',
      'swarm.fanoutHintWtCli': ' + Auto Git Worktree',
      'swarm.toastPromptRequired': 'Hãy nhập nội dung task/prompt trước khi khởi chạy Fan-out',
      'swarm.toastTabsSpawned': 'Đã khởi chạy {count} New-Chat Agents song song ({site} · {windowMode})',
      'swarm.toastCliSpawned': 'Đã spawn {count} CLI Pool Agents song song',
      'swarm.toastSpawnErr': 'Không thể spawn parallel workers',
      'swarm.keepAliveActive': 'Giữ chạy nền',

      'swarm.workersTitle': 'Live Hybrid Workers (GE Tabs + CLI Pool)',
      'swarm.multiTaskAgents': 'Tác vụ Agents',
      'swarm.livePreviewTitle': 'Xem trực tiếp',
      'swarm.statusAuthRequired': 'Cần chọn tài khoản',
      'swarm.filterAria': 'Lọc danh sách Swarm',
      'swarm.filterAll': 'Tất cả',
      'swarm.filterBrowser': 'GE Tabs',
      'swarm.filterCli': 'CLI Pool',
      'swarm.filterActive': 'Đang chạy',
      'swarm.colAgent': 'Worker / Agent',
      'swarm.colEngine': 'Engine',
      'swarm.colStatus': 'Trạng thái',
      'swarm.colModel': 'Model',
      'swarm.colBranch': 'Worktree / Branch',
      'swarm.colElapsed': 'Thời gian',
      'swarm.colDiff': 'Git Diff / Báo cáo',
      'swarm.colActions': 'Thao tác',
      'swarm.emptyAll':
        'Chưa có GE Tab Worker hoặc Hub CLI Agent nào. Dùng form Quick Parallel Fan-out phía trên hoặc gọi tool swarm_spawn_workers / swarm_cli_spawn.',
      'swarm.emptyFiltered': 'Không có agent nào khớp bộ lọc hiện tại.',
      'swarm.startedAt': 'Bắt đầu: {ts}',
      'swarm.btnFocusTab': 'Focus Tab',
      'swarm.btnFocusSignIn': 'Mở chọn tài khoản',
      'swarm.btnOpenChat': 'Mở Chat',
      'swarm.btnLive': 'Live',
      'swarm.btnClose': 'Đóng',
      'swarm.btnLogs': 'Logs',
      'swarm.btnDiff': 'Diff',
      'swarm.btnMerge': 'Merge',
      'swarm.btnStop': 'Stop',
      'swarm.tipFocusSignIn': 'Cần chọn tài khoản / đăng nhập Google — bấm để mở tab và chọn tài khoản',
      'swarm.tipLivePreview': 'Mở ngăn Xem trực tiếp của New-Chat Agent này',
      'swarm.tipOpenChatLive': 'Mở hoặc chuyển tới tab của New-Chat Agent này',
      'swarm.tipOpenChatSaved': 'Mở lại liên kết New-Chat đã lưu ({url})',
      'swarm.tipOpenChatUnavailable': 'Tab đã đóng và chưa có chatUrl đã lưu',
      'swarm.toastOpenChatOk': 'Đã mở cuộc trò chuyện của {name}',
      'swarm.toastOpenChatErr': 'Không thể mở cuộc trò chuyện của agent',
      'swarm.modelRequestedTooltip': 'Yêu cầu: {requested} · Đã chọn: {selected}',
      'swarm.tipDiffYes': 'Xem git diff của worktree',
      'swarm.tipDiffNo': 'Agent này không dùng git worktree',
      'swarm.tipMergeNoWt': 'Không có worktree để merge',
      'swarm.tipMergeWait': 'Chờ agent hoàn tất trước khi merge',
      'swarm.tipMergeReady': 'Duyệt diff và merge worktree vào nhánh chính',
      'swarm.toastFocusErr': 'Không thể mở tab worker',
      'swarm.toastClosedWorker': 'Đã đóng worker {name}',
      'swarm.toastCloseErr': 'Không thể đóng worker',
      'swarm.toastStoppedCli': 'Đã dừng CLI agent {name}',
      'swarm.toastStopCliErr': 'Không thể dừng CLI agent',
      'swarm.toastStoppedAll': 'Đã dừng Swarm: {tabs} tabs · {cli} CLI agents',
      'swarm.toastStopAllErr': 'Không thể dừng Swarm',

      'swarm.drawerAria': 'Xem trực tiếp Swarm, CLI Logs và Worktree Diff',
      'swarm.drawerLivePill': 'XEM TRỰC TIẾP',
      'swarm.drawerLiveActivity': 'Hoạt động: {activity}',
      'swarm.drawerLiveAuthNotice': 'Cần chọn tài khoản: hãy mở tab này để chọn tài khoản Google và tiếp tục.',
      'swarm.drawerLiveWaiting': '(Đang chờ nội dung phản hồi trực tiếp…)',
      'swarm.drawerLiveNotFound': 'Worker "{name}" không còn trong danh sách Swarm hiện tại.',
      'swarm.drawerStrategyAria': 'Chiến lược Merge',
      'swarm.drawerStrategyMerge': 'Merge commit',
      'swarm.drawerStrategySquash': 'Squash merge',
      'swarm.drawerMergeBtn': 'Merge Worktree',
      'swarm.drawerMerging': 'Đang Merge…',
      'swarm.drawerRefresh': 'Tải lại',
      'swarm.drawerCopy': 'Copy',
      'swarm.drawerClose': 'Đóng',
      'swarm.drawerLoading': 'Đang tải dữ liệu…',
      'swarm.drawerEmpty': '(Trống)',
      'swarm.drawerNoLogs': '(Chưa có log output)',
      'swarm.drawerLogsErr': 'Lỗi đọc CLI logs từ Hub.',
      'swarm.drawerLogsMetaErr': 'runId: {id} · Không thể đọc logs',
      'swarm.drawerDiffLoadingHint': 'Đang tải git diff để duyệt trước khi bấm "Merge Worktree"…',
      'swarm.drawerDiffLoading': 'Đang tải git diff cho {target}…',
      'swarm.drawerDiffTruncated': 'diff bị cắt gọn (64 KiB max)',
      'swarm.drawerDiffHint': 'Kiểm tra diff bên dưới rồi bấm "Merge Worktree" để gộp nhánh.',
      'swarm.drawerDiffClean': '(Worktree sạch — chưa có thay đổi nào so với base branch)',
      'swarm.drawerDiffMetaErr': 'runId: {id} · Review thất bại',
      'swarm.drawerDiffErr': 'Không thể lấy git diff cho worktree này.',
      'swarm.drawerMergedMeta': 'Merged ({strategy}) · cleanup: {cleanup}',
      'swarm.drawerCleanupDone': 'đã dọn worktree',
      'swarm.drawerCleanupKept': 'giữ nguyên',
      'swarm.drawerMergedBody': 'Merge thành công cho {name}',
      'swarm.drawerMergeOkToast': 'Đã merge worktree {name} thành công',
      'swarm.drawerConflictMeta': 'Merge CONFLICT ({count} file) — đã tự abort, worktree vẫn được giữ nguyên',
      'swarm.drawerConflictBody': 'Phát hiện xung đột merge; đã chạy git merge --abort an toàn.',
      'swarm.drawerConflictToast': 'Merge conflict — đã tự abort và giữ nguyên worktree',
      'swarm.drawerMergeErrToast': 'Merge worktree thất bại',
      'swarm.drawerMergeErrMeta': 'Merge lỗi · {id}',
      'swarm.drawerCopied': 'Đã copy nội dung drawer',

      'swarm.boardTitle': 'Bảng tin Swarm (Live Board)',
      'swarm.boardCount': '{count} tin nhắn gần nhất',
      'swarm.boardEmpty': 'Bảng tin Swarm chưa có tin nhắn nào.',

      // Generic & Relative Time
      'common.copied': 'Đã sao chép vào clipboard',
      'common.copyFailed': 'Không thể sao chép vào clipboard',
      'common.secAgo': '{n}s trước',
      'common.minAgo': '{n} phút trước',
      'common.hrAgo': '{n} giờ trước',
      'common.dayAgo': '{n} ngày trước',

      // Popup
      'popup.langToggleLabel': 'VI | EN',
      'popup.langToggleTitle': 'Đổi ngôn ngữ (Tiếng Việt ↔ English)',
      'popup.statusStandby': 'Standby',
      'popup.statusConnected': 'Connected',
      'popup.statusConnectedTools': 'Connected · {count}',
      'popup.statusConnecting': 'Connecting',
      'popup.statusDisconnected': 'Disconnected',
      'popup.contextChecking': 'Đang kiểm tra tab hiện tại…',
      'popup.contextPanelOpen': 'Đang mở bảng',
      'popup.contextOrb': 'Icon nổi',
      'popup.contextUnsupported': 'Hoạt động trên gemini.google.com & business.gemini.google',
      'popup.ctaOpen': 'Mở bảng điều khiển',
      'popup.ctaCollapse': 'Thu gọn về Icon nổi',
      'popup.dashboardTitle': 'Powertools Dashboard ↗',
      'popup.dashboardUsage': '{account} · 5h: {turns5h} · Hôm nay: {today}',
      'popup.openBusiness': 'Gemini Business ↗',
      'popup.openBusinessTitle': 'Mở hoặc chuyển tới business.gemini.google',
      'popup.openGemini': 'gemini.google.com ↗',
      'popup.openGeminiTitle': 'Mở hoặc chuyển tới gemini.google.com',
      'popup.quickHeading': 'Speed · Layout · Cursor',
      'popup.swarmTitle': 'Swarm Agents đang chạy: {total} ({tabs} Tabs + {cli} CLI) — Bấm mở Swarm Console',
      'popup.swarmTitleAuth':
        'Swarm Agents đang chạy: {total} ({tabs} Tabs + {cli} CLI · {auth} Cần chọn tài khoản) — Bấm mở Swarm Console',
      'popup.swarmAuthShort': 'Chọn TK: {count}',
      'popup.speedTitle': 'Tốc độ MCP: {label} (bấm chuyển Hyper → Turbo → Balanced → Careful)',
      'popup.layoutTitle': 'Pro Chat Layout: {label} (bấm chuyển Pro Wide → Ultra Wide → Native)',
      'popup.cursorTitle': 'AI Visual Cursor: {label} (bấm chuyển Fast → Normal → Off)',
      'popup.layoutShortProWide': 'Pro Wide',
      'popup.layoutShortUltra': 'Ultra',
      'popup.layoutShortNative': 'Native',
      'popup.cursorShort': 'AI: {label}',
      'popup.bgBrowserOn': 'Nền: Zero-Focus',
      'popup.bgBrowserOff': 'Nền: Cửa sổ chính',
      'popup.bgBrowserTitleOn':
        'Trình duyệt chạy nền BẬT — Agent chạy song song không cướp focus (bấm để bật/tắt)',
      'popup.bgBrowserTitleOff':
        'Trình duyệt chạy nền TẮT — Agent dùng cửa sổ hiện tại (bấm để bật/tắt)',
      'popup.windowModePoolShort': 'Agent: Nền',
      'popup.windowModeGroupShort': 'Agent: Nhóm',
      'popup.windowModeTitle':
        'Chế độ New-Chat Agent: {label} (bấm đổi Cửa sổ nền ↔ Nhóm thu gọn)',
      'popup.displayModeHeading': 'Chế độ mặc định',
      'popup.autoSaved': 'Tự động lưu',
      'popup.modeOrbTitle': 'Icon nổi',
      'popup.modeOrbDesc': 'Kéo thả gọn, bấm để mở',
      'popup.modeAlwaysTitle': 'Luôn mở',
      'popup.modeAlwaysDesc': 'Tự mở trên trang Gemini',
      'popup.hubHeadingVscode': 'VS Code Hub',
      'popup.hubHeadingDaemon': 'Hub Daemon',
      'popup.hubHintVscode': 'Khởi chạy cầu nối MCP :3006',
      'popup.hubHintDaemon': 'Đang chạy độc lập (ge-hub) :3006',
      'popup.hubOpenVscode': 'Mở VS Code',
      'popup.hubOpenVscodeTitle': 'Mở VS Code để kích hoạt MCP Hub',
      'popup.hubOpenDaemonTitle': 'Mở Powertools Dashboard (tab Servers & Terminals)',
      'popup.hubOpening': 'Đang mở…',
      'popup.hubHostNotConnected': 'Host: chưa kết nối',
      'popup.autoLaunchHeading': 'Tự mở VS Code',
      'popup.autoLaunchHint': 'Khi bấm mở bảng lúc Disconnected',
      'popup.orbPosHeading': 'Vị trí Icon nổi',
      'popup.orbPosHint': 'Đưa về góc dưới bên phải',
      'popup.orbResetBtn': 'Đặt lại',
      'popup.orbResetDone': 'Đã đặt lại',
      'popup.orbResetTitle': 'Đặt lại vị trí Icon nổi về mặc định',
      'popup.advancedSettings': 'Cài đặt nâng cao',
      'popup.shortcutTitle': 'Phím tắt gửi trang hiện tại vào AI',
    },
  };

  function getBrowserLanguages() {
    if (typeof navigator === 'undefined') return [];
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
      return navigator.languages;
    }
    return navigator.language ? [navigator.language] : [];
  }

  function normalizePreference(pref) {
    const raw = typeof pref === 'string' ? pref.trim().toLowerCase() : '';
    if (raw === 'en' || raw === 'vi' || raw === 'auto') return raw;
    return 'auto';
  }

  function resolveLocale(pref, browserLanguages) {
    const raw = typeof pref === 'string' ? pref.trim().toLowerCase() : '';
    if (raw === 'en') return 'en';
    if (raw === 'vi') return 'vi';
    const candidates =
      typeof browserLanguages === 'string'
        ? [browserLanguages]
        : Array.isArray(browserLanguages)
          ? browserLanguages
          : getBrowserLanguages();
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const lower = candidate.trim().toLowerCase();
      if (lower.startsWith('vi')) return 'vi';
      if (lower.startsWith('en')) return 'en';
    }
    return 'en';
  }

  let currentPref = 'auto';
  let currentLocale = resolveLocale('auto');
  const listeners = new Set();

  function syncDocumentLang() {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = currentLocale;
    }
  }

  function notifyListeners() {
    syncDocumentLang();
    listeners.forEach(fn => {
      try {
        fn(currentLocale, currentPref);
      } catch {
        // Isolate subscriber errors.
      }
    });
  }

  function updateState(nextPref) {
    const normalized = normalizePreference(nextPref);
    const nextLocale = resolveLocale(normalized);
    if (normalized === currentPref && nextLocale === currentLocale) return false;
    currentPref = normalized;
    currentLocale = nextLocale;
    notifyListeners();
    return true;
  }

  function formatTemplate(template, vars) {
    if (!vars || typeof vars !== 'object') return template;
    return template.replace(/\{(\w+)\}/g, (match, token) => {
      if (Object.prototype.hasOwnProperty.call(vars, token)) {
        const val = vars[token];
        return val === undefined || val === null ? '' : String(val);
      }
      return match;
    });
  }

  function t(key, vars) {
    const dict = DICTS[currentLocale] || DICTS.en;
    const template =
      Object.prototype.hasOwnProperty.call(dict, key)
        ? dict[key]
        : Object.prototype.hasOwnProperty.call(DICTS.en, key)
          ? DICTS.en[key]
          : String(key);
    return formatTemplate(template, vars);
  }

  function applyTranslations(root) {
    syncDocumentLang();
    const target = root || (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.querySelectorAll !== 'function') return;

    const textNodes = target.querySelectorAll('[data-i18n]');
    for (const node of textNodes) {
      const key = node.getAttribute('data-i18n');
      if (key) node.textContent = t(key);
    }

    const titleNodes = target.querySelectorAll('[data-i18n-title]');
    for (const node of titleNodes) {
      const key = node.getAttribute('data-i18n-title');
      if (key) node.setAttribute('title', t(key));
    }

    const placeholderNodes = target.querySelectorAll('[data-i18n-placeholder]');
    for (const node of placeholderNodes) {
      const key = node.getAttribute('data-i18n-placeholder');
      if (key) node.setAttribute('placeholder', t(key));
    }

    const ariaNodes = target.querySelectorAll('[data-i18n-aria-label]');
    for (const node of ariaNodes) {
      const key = node.getAttribute('data-i18n-aria-label');
      if (key) node.setAttribute('aria-label', t(key));
    }
  }

  function getLocale() {
    return currentLocale;
  }

  function getPreference() {
    return currentPref;
  }

  async function setLocale(pref) {
    const normalized = normalizePreference(pref);
    const nextLocale = resolveLocale(normalized);
    const changed = normalized !== currentPref || nextLocale !== currentLocale;
    currentPref = normalized;
    currentLocale = nextLocale;
    if (changed) {
      notifyListeners();
    } else {
      syncDocumentLang();
    }
    try {
      if (api?.storage?.local?.set) {
        await callExtApi(api.storage.local.set.bind(api.storage.local), {
          [STORAGE_KEY]: normalized,
          [SHARED_STORAGE_KEY]: normalized,
        });
      }
    } catch {
      // In-memory locale already updated cleanly.
    }
    return currentLocale;
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  let initPromise = null;
  function init() {
    if (initPromise) return initPromise;
    syncDocumentLang();
    initPromise = (async () => {
      try {
        if (api?.storage?.local?.get) {
          const stored = await callExtApi(api.storage.local.get.bind(api.storage.local), [
            STORAGE_KEY,
            SHARED_STORAGE_KEY,
          ]);
          const raw =
            stored && Object.prototype.hasOwnProperty.call(stored, STORAGE_KEY)
              ? stored[STORAGE_KEY]
              : stored && Object.prototype.hasOwnProperty.call(stored, SHARED_STORAGE_KEY)
                ? stored[SHARED_STORAGE_KEY]
                : undefined;
          if (raw !== undefined) {
            updateState(raw);
          }
        }
      } catch {
        // Keep browser-detected locale fallback.
      }
      return currentLocale;
    })();

    try {
      api?.storage?.onChanged?.addListener((changes, areaName) => {
        if (areaName !== 'local' || !changes) return;
        const entry = changes[STORAGE_KEY] || changes[SHARED_STORAGE_KEY];
        if (!entry) return;
        updateState(entry.newValue);
      });
    } catch {
      // Ignore if storage.onChanged is unavailable.
    }

    return initPromise;
  }

  init();

  globalThis.GeUiI18n = {
    STORAGE_KEY,
    SHARED_STORAGE_KEY,
    resolveLocale,
    normalizePreference,
    getLocale,
    getPreference,
    setLocale,
    t,
    applyTranslations,
    onChange,
    ready: () => init(),
    dictionaries: DICTS,
  };
})();
