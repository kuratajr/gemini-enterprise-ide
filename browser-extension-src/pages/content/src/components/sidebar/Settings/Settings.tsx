import React from 'react';
import { useI18n, type LanguagePreference } from '@extension/shared';
import { browserBridgeStorage, type BrowserBridgeSettings } from '@extension/storage';
import { useTheme, useUserPreferences, useServerConfig } from '@src/hooks';
import { useMcpCommunication } from '@src/hooks/useMcpCommunication';
import { Button } from '../ui';
import { AutomationService } from '@src/services/automation.service';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';
import type { ConnectionType } from '@src/types/stores';
import {
  AUTOMATION_PROFILE_PRESETS,
  normalizeAutomationProfile,
  type AutomationProfile,
} from '@src/stores/ui.store';
import {
  SIDEBAR_DISPLAY_MODE_KEY,
  getSidebarDisplayMode,
  setSidebarDisplayMode,
  type SidebarDisplayMode,
} from '@src/plugins/sidebar.plugin';

const logger = createLogger('Settings');

const FLOATING_ORB_POS_KEY = 'mcp_floating_orb_pos';
const AUTO_INJECT_FIRST_TURN_KEY = 'mcp_auto_inject_first_turn';
const AUTO_LAUNCH_VSCODE_KEY = 'mcp_auto_launch_vscode';
const AI_CURSOR_MODE_KEY = 'mcp_ai_cursor_mode';
const BROWSER_CDP_ENABLED_KEY = 'mcp_browser_cdp_enabled';
const SWARM_MAX_WORKERS_KEY = 'mcp_swarm_max_workers';

const SWARM_MAX_WORKERS_MIN = 4;
const SWARM_MAX_WORKERS_MAX = 12;
const DEFAULT_SWARM_MAX_WORKERS = 8;

type AiCursorMode = 'fast' | 'normal' | 'off';

function getBrowserApi(): any {
  return (globalThis as any).browser ?? (globalThis as any).chrome;
}

function normalizeAiCursorMode(value: unknown): AiCursorMode {
  return value === 'fast' || value === 'normal' || value === 'off' ? value : 'fast';
}

function normalizeSwarmMaxWorkers(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_SWARM_MAX_WORKERS;
  return Math.min(SWARM_MAX_WORKERS_MAX, Math.max(SWARM_MAX_WORKERS_MIN, Math.round(parsed)));
}

const SPEED_PRESET_OPTIONS: Array<{ profile: AutomationProfile; label: string; hint: string }> = [
  {
    profile: 'turbo',
    label: 'Turbo',
    hint: 'Mặc định — 0s / 0s / 0s (chạy, chèn & gửi nhanh nhất).',
  },
  {
    profile: 'balanced',
    label: 'Balanced',
    hint: 'Cân bằng — 0.3s thực thi · 0.2s chèn · 0.5s gửi.',
  },
  {
    profile: 'careful',
    label: 'Careful',
    hint: 'Cẩn trọng — 2s / 2s / 2s để kịp xem kết quả trước khi gửi.',
  },
];

const AI_CURSOR_MODE_OPTIONS: Array<{ mode: AiCursorMode; label: string; hint: string }> = [
  {
    mode: 'fast',
    label: 'Fast',
    hint: 'Mặc định — con trỏ AI lướt nhanh (130ms) kèm hiệu ứng click.',
  },
  {
    mode: 'normal',
    label: 'Normal',
    hint: 'Lướt mượt (260ms) giúp dễ quan sát từng bước AI thao tác.',
  },
  {
    mode: 'off',
    label: 'Off',
    hint: 'Tắt lớp phủ con trỏ AI (thao tác vẫn chạy bình thường).',
  },
];

function delaysMatchPreset(
  prefs: { autoExecuteDelay?: number; autoInsertDelay?: number; autoSubmitDelay?: number },
  profile: AutomationProfile,
): boolean {
  const preset = AUTOMATION_PROFILE_PRESETS[profile];
  const eps = 1e-6;
  return (
    Math.abs((prefs.autoExecuteDelay ?? 0) - preset.autoExecuteDelay) < eps &&
    Math.abs((prefs.autoInsertDelay ?? 0) - preset.autoInsertDelay) < eps &&
    Math.abs((prefs.autoSubmitDelay ?? 0) - preset.autoSubmitDelay) < eps
  );
}

/** 3-tier tool execution mode shared with functionBlock.ts (storage key + window event contract). */
export const EXECUTION_MODE_KEY = 'mcpExecutionMode';
export const EXECUTION_MODE_EVENT = 'mcp:execution-mode-changed';
export type ExecutionMode = 'safe-auto' | 'manual' | 'full-auto';
export const DEFAULT_EXECUTION_MODE: ExecutionMode = 'safe-auto';

export function normalizeExecutionMode(value: unknown): ExecutionMode {
  return value === 'manual' || value === 'full-auto' || value === 'safe-auto' ? value : DEFAULT_EXECUTION_MODE;
}

export async function readExecutionMode(): Promise<ExecutionMode> {
  try {
    const browserApi = getBrowserApi();
    if (browserApi?.storage?.local) {
      const result = await browserApi.storage.local.get(EXECUTION_MODE_KEY);
      return normalizeExecutionMode(result?.[EXECUTION_MODE_KEY]);
    }
  } catch {
    // invalidated context: fall back to default
  }
  return DEFAULT_EXECUTION_MODE;
}

const EXECUTION_MODE_OPTIONS: Array<{ mode: ExecutionMode; label: string; hint: string }> = [
  {
    mode: 'safe-auto',
    label: 'Safe Auto',
    hint: 'Mặc định — tự chạy tool đọc, hỏi duyệt kèm Diff cho tool ghi / chạy lệnh.',
  },
  { mode: 'manual', label: 'Thủ công', hint: 'Hỏi duyệt trước mọi tool, không tự chạy.' },
  {
    mode: 'full-auto',
    label: 'Full Auto',
    hint: 'Cảnh báo: tự chạy TẤT CẢ tool, kể cả ghi file / xoá / chạy lệnh, không hỏi duyệt.',
  },
];

type DiagnosticAction = 'test' | 'pair' | 'ignore-old' | 'copy-prompt';

interface DiagnosticFeedback {
  action: DiagnosticAction;
  tone: 'ok' | 'warn' | 'error' | 'pending';
  message: string;
}

function describeTransport(transport: unknown): string {
  switch (transport) {
    case 'streamable-http':
      return 'Streamable HTTP /mcp';
    case 'sse':
      return 'SSE /sse';
    case 'websocket':
      return 'WebSocket';
    default:
      return typeof transport === 'string' && transport ? transport : 'không rõ transport';
  }
}

interface HubEnvSnapshot {
  hostMode: string | null;
  platform: string | null;
  arch: string | null;
  activeEditor: string | null;
  browserFamily: string | null;
}

function detectBrowserFamily(): 'Firefox' | 'Chromium' {
  const g = globalThis as { browser?: { runtime?: { getBrowserInfo?: unknown } } };
  if (typeof g.browser !== 'undefined' && typeof g.browser?.runtime?.getBrowserInfo === 'function') {
    return 'Firefox';
  }
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  return /firefox/i.test(ua) ? 'Firefox' : 'Chromium';
}

function formatOsLabel(platform: string | null, arch: string | null): string {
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
      if (platform) name = platform;
  }
  return name !== '--' && arch ? `${name} (${arch})` : name;
}

function formatEditorLabel(activeEditor: string | null, hostMode: string | null): string {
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

function formatHostModeText(hostMode: string | null): string {
  if (hostMode === 'daemon') return 'Daemon';
  if (hostMode === 'vscode') return 'VS Code';
  return '--';
}

function formatBrowserLabel(browserFamily: string | null): string {
  const low = String(browserFamily || '').toLowerCase();
  if (low === 'firefox') return 'Firefox';
  if (low === 'chromium') return 'Chromium';
  return detectBrowserFamily();
}

const sectionLabelClass = 'text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500';
const delayInputClass =
  'h-7 w-16 text-xs text-right tabular-nums rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500';

const Settings: React.FC = () => {
  const { preferences, updatePreferences } = useUserPreferences();
  const { theme, setTheme } = useTheme();
  const { config: serverConfig, setConfig: setServerConfig } = useServerConfig();
  const communication = useMcpCommunication();
  const { t, preference, setLanguage } = useI18n();

  const [displayMode, setDisplayModeState] = React.useState<SidebarDisplayMode>('on-click');
  const [orbResetFeedback, setOrbResetFeedback] = React.useState(false);
  const [autoInjectFirstTurn, setAutoInjectFirstTurn] = React.useState<boolean>(true);
  const [autoLaunchVsCode, setAutoLaunchVsCode] = React.useState<boolean>(false);
  const [aiCursorMode, setAiCursorMode] = React.useState<AiCursorMode>('fast');
  const [browserCdpEnabled, setBrowserCdpEnabled] = React.useState<boolean>(false);
  const [swarmMaxWorkers, setSwarmMaxWorkers] = React.useState<number>(DEFAULT_SWARM_MAX_WORKERS);
  const [hasAllUrlsAccess, setHasAllUrlsAccess] = React.useState<boolean | null>(null);
  const [browserBridgeSettings, setBrowserBridgeSettings] = React.useState<BrowserBridgeSettings | null>(null);
  const [isUnlockingBrowser, setIsUnlockingBrowser] = React.useState(false);

  const isFirefox = React.useMemo(() => detectBrowserFamily() === 'Firefox', []);
  const activeProfile = normalizeAutomationProfile(preferences.automationProfile);
  const isCustomDelays = !delaysMatchPreset(preferences, activeProfile);

  const [executionMode, setExecutionMode] = React.useState<ExecutionMode>(DEFAULT_EXECUTION_MODE);
  const [diagFeedback, setDiagFeedback] = React.useState<DiagnosticFeedback | null>(null);
  const [diagBusy, setDiagBusy] = React.useState<DiagnosticAction | null>(null);
  const [hubEnv, setHubEnv] = React.useState<HubEnvSnapshot>({
    hostMode: null,
    platform: null,
    arch: null,
    activeEditor: null,
    browserFamily: null,
  });
  const pendingEventActionRef = React.useRef<DiagnosticAction | null>(null);

  const [serverUri, setServerUri] = React.useState<string>(serverConfig.uri || 'http://localhost:3006/sse');
  const [connectionType, setConnectionType] = React.useState<ConnectionType>(serverConfig.connectionType || 'sse');
  const [isEditingServer, setIsEditingServer] = React.useState(false);
  const [isSavingServer, setIsSavingServer] = React.useState(false);
  const [serverSaveNote, setServerSaveNote] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (isEditingServer) return;
    if (serverConfig.uri) setServerUri(serverConfig.uri);
    if (serverConfig.connectionType) setConnectionType(serverConfig.connectionType);
  }, [serverConfig.uri, serverConfig.connectionType, isEditingServer]);

  React.useEffect(() => {
    let mounted = true;
    void getSidebarDisplayMode().then(mode => {
      if (mounted) setDisplayModeState(mode);
    });

    const loadQuickAutomationFlags = async () => {
      try {
        const browserApi = getBrowserApi();
        if (browserApi?.storage?.local) {
          const result = await browserApi.storage.local.get([
            AUTO_INJECT_FIRST_TURN_KEY,
            AUTO_LAUNCH_VSCODE_KEY,
            EXECUTION_MODE_KEY,
            AI_CURSOR_MODE_KEY,
            BROWSER_CDP_ENABLED_KEY,
            SWARM_MAX_WORKERS_KEY,
          ]);
          if (mounted) {
            setAutoInjectFirstTurn(result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false);
            setAutoLaunchVsCode(result?.[AUTO_LAUNCH_VSCODE_KEY] === true);
            setExecutionMode(normalizeExecutionMode(result?.[EXECUTION_MODE_KEY]));
            setAiCursorMode(normalizeAiCursorMode(result?.[AI_CURSOR_MODE_KEY]));
            setBrowserCdpEnabled(!isFirefox && result?.[BROWSER_CDP_ENABLED_KEY] === true);
            setSwarmMaxWorkers(normalizeSwarmMaxWorkers(result?.[SWARM_MAX_WORKERS_KEY]));
          }
        }
      } catch {
        // retain defaults
      }
    };
    void loadQuickAutomationFlags();

    const browserApi = getBrowserApi();
    if (browserApi?.storage?.onChanged) {
      const handleStorageChanged = (
        changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
        areaName: string,
      ) => {
        if (areaName !== 'local') return;
        if (changes[SIDEBAR_DISPLAY_MODE_KEY]) {
          const nextMode: SidebarDisplayMode =
            changes[SIDEBAR_DISPLAY_MODE_KEY].newValue === 'always' ? 'always' : 'on-click';
          setDisplayModeState(nextMode);
        }
        if (changes[AUTO_INJECT_FIRST_TURN_KEY]) {
          setAutoInjectFirstTurn(changes[AUTO_INJECT_FIRST_TURN_KEY].newValue !== false);
        }
        if (changes[AUTO_LAUNCH_VSCODE_KEY]) {
          setAutoLaunchVsCode(changes[AUTO_LAUNCH_VSCODE_KEY].newValue === true);
        }
        if (changes[EXECUTION_MODE_KEY]) {
          setExecutionMode(normalizeExecutionMode(changes[EXECUTION_MODE_KEY].newValue));
        }
        if (changes[AI_CURSOR_MODE_KEY]) {
          setAiCursorMode(normalizeAiCursorMode(changes[AI_CURSOR_MODE_KEY].newValue));
        }
        if (changes[BROWSER_CDP_ENABLED_KEY]) {
          setBrowserCdpEnabled(!isFirefox && changes[BROWSER_CDP_ENABLED_KEY].newValue === true);
        }
        if (changes[SWARM_MAX_WORKERS_KEY]) {
          setSwarmMaxWorkers(normalizeSwarmMaxWorkers(changes[SWARM_MAX_WORKERS_KEY].newValue));
        }
      };
      browserApi.storage.onChanged.addListener(handleStorageChanged);
      return () => {
        mounted = false;
        try {
          browserApi.storage.onChanged.removeListener(handleStorageChanged);
        } catch {
          // ignore invalidated context
        }
      };
    }

    return () => {
      mounted = false;
    };
  }, [isFirefox]);

  React.useEffect(() => {
    let mounted = true;

    const refreshBrowserAccess = async () => {
      try {
        const cfg = await browserBridgeStorage.get();
        if (mounted) setBrowserBridgeSettings(cfg);
      } catch {
        // ignore storage errors
      }
      try {
        const browserApi = getBrowserApi();
        if (browserApi?.runtime?.sendMessage) {
          const res = await browserApi.runtime.sendMessage({ type: 'browser-bridge:list-tabs' });
          if (mounted && typeof res?.hasAllUrls === 'boolean') {
            setHasAllUrlsAccess(res.hasAllUrls);
          }
        }
      } catch {
        // ignore invalidated context
      }
    };

    void refreshBrowserAccess();
    const unsubStorage = browserBridgeStorage.subscribe(() => {
      void refreshBrowserAccess();
    });
    const onWindowFocus = () => {
      void refreshBrowserAccess();
    };
    window.addEventListener('focus', onWindowFocus);

    return () => {
      mounted = false;
      unsubStorage();
      window.removeEventListener('focus', onWindowFocus);
    };
  }, []);

  // Feedback from adapter-side diagnostics (copy prompt / ignore old history).
  React.useEffect(() => {
    const onDiagnosticsFeedback = (event: Event) => {
      const detail = (event as CustomEvent<{ ok?: boolean; message?: string }>).detail;
      const action = pendingEventActionRef.current;
      if (!action || !detail) return;
      pendingEventActionRef.current = null;
      setDiagBusy(prev => (prev === action ? null : prev));
      setDiagFeedback({
        action,
        tone: detail.ok === false ? 'error' : 'ok',
        message:
          typeof detail.message === 'string' && detail.message
            ? detail.message
            : detail.ok === false
              ? 'Thao tác thất bại'
              : 'Đã xong',
      });
    };
    window.addEventListener('mcp:diagnostics-feedback', onDiagnosticsFeedback);
    return () => window.removeEventListener('mcp:diagnostics-feedback', onDiagnosticsFeedback);
  }, []);

  const handleExecutionModeChange = (mode: ExecutionMode) => {
    setExecutionMode(mode);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [EXECUTION_MODE_KEY]: mode });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcpExecutionMode:', error);
    }
    window.dispatchEvent(new CustomEvent(EXECUTION_MODE_EVENT, { detail: { mode } }));

    // Manual never auto-runs; safe-auto/full-auto keep Auto Execute on and functionBlock.ts
    // applies the read-only gate for safe-auto.
    const nextAutoExecute = mode !== 'manual';
    if (preferences.autoExecute !== nextAutoExecute) {
      updatePreferences({ autoExecute: nextAutoExecute });
      AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
    }
    logMessage(`[Settings] Execution mode set to: ${mode}`);
  };

  const sendRuntime = async <T,>(message: Record<string, unknown>): Promise<T | null> => {
    const browserApi = getBrowserApi();
    if (!browserApi?.runtime?.sendMessage) return null;
    return ((await browserApi.runtime.sendMessage(message)) ?? null) as T | null;
  };

  const applyHubEnvFromHealth = React.useCallback((health: Record<string, unknown> | null | undefined) => {
    if (!health || typeof health !== 'object') return;
    setHubEnv({
      hostMode: typeof health.hostMode === 'string' ? health.hostMode : null,
      platform: typeof health.platform === 'string' ? health.platform : null,
      arch: typeof health.arch === 'string' ? health.arch : null,
      activeEditor: typeof health.activeEditor === 'string' ? health.activeEditor : null,
      browserFamily: typeof health.browserFamily === 'string' ? health.browserFamily : null,
    });
  }, []);

  React.useEffect(() => {
    let mounted = true;
    const loadEnv = async () => {
      try {
        const res = await sendRuntime<{ ok?: boolean; health?: Record<string, unknown> }>({
          type: 'mcp:get-hub-health',
        });
        if (mounted && res?.ok && res.health) {
          applyHubEnvFromHealth(res.health);
        }
      } catch {
        // Hub may be offline; browser fallback still displays cleanly.
      }
    };
    void loadEnv();
    return () => {
      mounted = false;
    };
  }, [applyHubEnvFromHealth]);

  const handleTestHub = async () => {
    setDiagBusy('test');
    setDiagFeedback({ action: 'test', tone: 'pending', message: 'Đang kiểm tra Hub…' });
    try {
      const [res, healthRes] = await Promise.all([
        sendRuntime<{
          ok?: boolean;
          latencyMs?: number;
          count?: number;
          version?: string;
          transport?: string;
          error?: string;
        }>({ type: 'mcp:test-connection' }),
        sendRuntime<{ ok?: boolean; health?: Record<string, unknown> & { authRequired?: boolean; version?: string } }>({
          type: 'mcp:get-hub-health',
        }).catch(() => null),
      ]);
      if (healthRes?.ok && healthRes.health) {
        applyHubEnvFromHealth(healthRes.health);
      }
      if (!res) {
        setDiagFeedback({ action: 'test', tone: 'error', message: 'Background không phản hồi (thử tải lại trang)' });
        return;
      }
      const parts: string[] = [];
      if (typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)) parts.push(`${Math.round(res.latencyMs)}ms`);
      if (typeof res.count === 'number') parts.push(`${res.count} mục`);
      parts.push(describeTransport(res.transport));
      const version = res.version || healthRes?.health?.version;
      if (version) parts.push(`v${version}`);
      if (healthRes?.ok && healthRes.health) {
        parts.push(healthRes.health.authRequired ? 'Auth Bearer ✓' : 'Auth tắt');
      }
      setDiagFeedback(
        res.ok
          ? { action: 'test', tone: 'ok', message: `Hub OK · ${parts.join(' · ')}` }
          : { action: 'test', tone: 'error', message: `Hub lỗi: ${res.error || 'không kết nối được'}` },
      );
    } catch (error) {
      setDiagFeedback({
        action: 'test',
        tone: 'error',
        message: `Hub lỗi: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setDiagBusy(prev => (prev === 'test' ? null : prev));
    }
  };

  const handlePairHub = async () => {
    setDiagBusy('pair');
    setDiagFeedback({ action: 'pair', tone: 'pending', message: 'Đang ghép nối token với Hub…' });
    try {
      const res = await sendRuntime<{ ok?: boolean; paired?: boolean; version?: string; port?: number; error?: string }>({
        type: 'mcp:pair-hub',
      });
      if (res?.ok && res.paired !== false) {
        const meta = [res.port ? `:${res.port}` : '', res.version ? `v${res.version}` : ''].filter(Boolean).join(' · ');
        setDiagFeedback({ action: 'pair', tone: 'ok', message: `Đã ghép nối token${meta ? ` · ${meta}` : ''}` });
        if (communication.refreshTools) {
          await communication.refreshTools(true).catch(() => undefined);
        }
      } else {
        setDiagFeedback({
          action: 'pair',
          tone: 'error',
          message: `Ghép nối thất bại: ${res?.error || 'Hub không trả token (kiểm tra VS Code hoặc ge-hub Daemon v0.6.0)'}`,
        });
      }
    } catch (error) {
      setDiagFeedback({
        action: 'pair',
        tone: 'error',
        message: `Ghép nối thất bại: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setDiagBusy(prev => (prev === 'pair' ? null : prev));
    }
  };

  const dispatchDiagnosticEvent = (action: 'ignore-old' | 'copy-prompt') => {
    const eventName = action === 'ignore-old' ? 'mcp:ignore-old-history' : 'mcp:copy-tool-prompt';
    pendingEventActionRef.current = action;
    setDiagBusy(action);
    setDiagFeedback({
      action,
      tone: 'pending',
      message: action === 'ignore-old' ? 'Đang đánh dấu các thẻ tool cũ…' : 'Đang tạo prompt MCP…',
    });
    window.dispatchEvent(new CustomEvent(eventName));
    // The adapter answers with 'mcp:diagnostics-feedback'; if it never does, say so instead of spinning.
    window.setTimeout(() => {
      if (pendingEventActionRef.current !== action) return;
      pendingEventActionRef.current = null;
      setDiagBusy(prev => (prev === action ? null : prev));
      setDiagFeedback({
        action,
        tone: 'warn',
        message:
          action === 'ignore-old'
            ? 'Đã gửi yêu cầu bỏ qua thẻ cũ (chưa nhận xác nhận từ trang)'
            : 'Chưa nhận xác nhận copy — trang hiện tại có thể không hỗ trợ',
      });
    }, 2500);
  };

  const handleUnlockBrowserTools = async () => {
    setIsUnlockingBrowser(true);
    try {
      if (hasAllUrlsAccess === true) {
        await browserBridgeStorage.set(s => ({
          ...s,
          browserToolsEnabled: true,
          browserControlEnabled: true,
        }));
        if (communication.refreshTools) {
          await communication.refreshTools(true).catch(() => undefined);
        }
      } else {
        const browserApi = getBrowserApi();
        if (browserApi?.runtime?.sendMessage) {
          void browserApi.runtime.sendMessage({ type: 'browser-bridge:request-access' });
        }
      }
    } catch (error) {
      logger.error('[Settings] Failed to unlock browser tools:', error);
    } finally {
      setIsUnlockingBrowser(false);
    }
  };

  const handleToggleBrowserActions = async () => {
    if (hasAllUrlsAccess !== true) {
      await handleUnlockBrowserTools();
      return;
    }
    const next = !(browserBridgeSettings?.browserControlEnabled === true);
    try {
      await browserBridgeStorage.set(s => ({
        ...s,
        browserToolsEnabled: next ? true : s.browserToolsEnabled,
        browserControlEnabled: next,
      }));
      if (communication.refreshTools) {
        await communication.refreshTools(true).catch(() => undefined);
      }
    } catch (error) {
      logger.error('[Settings] Failed to toggle browserControlEnabled:', error);
    }
  };

  const handleToggleAutoInjectFirstTurn = () => {
    const next = !autoInjectFirstTurn;
    setAutoInjectFirstTurn(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [AUTO_INJECT_FIRST_TURN_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_auto_inject_first_turn:', error);
    }
    logMessage(`[Settings] Auto-inject MCP on first turn set to: ${next}`);
  };

  const handleToggleAutoLaunchVsCode = () => {
    const next = !autoLaunchVsCode;
    setAutoLaunchVsCode(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [AUTO_LAUNCH_VSCODE_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_auto_launch_vscode:', error);
    }
    logMessage(`[Settings] Auto-launch VS Code on panel open set to: ${next}`);
  };

  const handleAiCursorModeChange = (mode: AiCursorMode) => {
    setAiCursorMode(mode);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [AI_CURSOR_MODE_KEY]: mode });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_ai_cursor_mode:', error);
    }
    logMessage(`[Settings] Browser AI Cursor mode set to: ${mode}`);
  };

  const handleToggleBrowserCdp = () => {
    if (isFirefox) return;
    const next = !browserCdpEnabled;
    setBrowserCdpEnabled(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [BROWSER_CDP_ENABLED_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_browser_cdp_enabled:', error);
    }
    logMessage(`[Settings] Trusted CDP Mouse Input set to: ${next}`);
  };

  const handleSwarmMaxWorkersChange = (raw: number | string) => {
    const next = normalizeSwarmMaxWorkers(raw);
    setSwarmMaxWorkers(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [SWARM_MAX_WORKERS_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_swarm_max_workers:', error);
    }
    logMessage(`[Settings] Max Swarm Worker Tabs set to: ${next}`);
  };

  const handleDisplayModeChange = (mode: SidebarDisplayMode) => {
    setDisplayModeState(mode);
    void setSidebarDisplayMode(mode);
    logMessage(`[Settings] Display mode set to: ${mode}`);
  };

  const handleResetOrbPosition = async () => {
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        await browserApi.storage.local.remove(FLOATING_ORB_POS_KEY);
      }
      window.dispatchEvent(new CustomEvent('mcp:reset-orb-position'));
      setOrbResetFeedback(true);
      setTimeout(() => setOrbResetFeedback(false), 1600);
      logMessage('[Settings] Floating Orb position reset');
    } catch (error) {
      logger.error('[Settings] Failed to reset floating orb position:', error);
    }
  };

  const handleSaveServer = async () => {
    if (!serverUri.trim()) return;
    setIsSavingServer(true);
    setServerSaveNote(null);
    try {
      const next = { uri: serverUri.trim(), connectionType };
      setServerConfig(next);
      setIsEditingServer(false);
      if (communication.updateServerConfig) {
        await communication.updateServerConfig(next);
      }
      const ok = communication.forceReconnect ? await communication.forceReconnect() : false;
      if (ok && communication.refreshTools) {
        await communication.refreshTools(true).catch(() => undefined);
      }
      setServerSaveNote(ok ? t('server.msgConnectedNew') : t('server.msgConnectNewFailed'));
    } catch (error) {
      setServerSaveNote(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingServer(false);
    }
  };

  const handleAutomationProfileChange = (profile: AutomationProfile) => {
    const preset = AUTOMATION_PROFILE_PRESETS[profile];
    updatePreferences({
      automationProfile: profile,
      autoExecuteDelay: preset.autoExecuteDelay,
      autoInsertDelay: preset.autoInsertDelay,
      autoSubmitDelay: preset.autoSubmitDelay,
    });
    try {
      localStorage.setItem('mcpDelaySettings', JSON.stringify(preset));
    } catch (error) {
      logger.error('[Settings] Error storing preset delay settings:', error);
    }
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
    logMessage(`[Settings] Automation speed preset set to: ${profile}`);
  };

  const handleDelayChange = (type: 'autoInsert' | 'autoSubmit' | 'autoExecute', value: string) => {
    const parsed = Number.parseFloat(value);
    const delay = Number.isFinite(parsed) ? Math.max(0, Math.round(parsed * 100) / 100) : 0;
    logger.debug(`${type} delay changed to: ${delay}`);

    updatePreferences({ [`${type}Delay`]: delay });

    try {
      const storedDelays = JSON.parse(localStorage.getItem('mcpDelaySettings') || '{}');
      localStorage.setItem(
        'mcpDelaySettings',
        JSON.stringify({
          ...storedDelays,
          [`${type}Delay`]: delay,
        }),
      );
    } catch (error) {
      logger.error('[Settings] Error storing delay settings:', error);
    }

    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  return (
    <div className="py-1 space-y-2.5">
      {/* Floating Orb & Display Mode */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{t('settings.layoutSection')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Chế độ hiển thị mặc định</div>
          <div className="sidebar-segment-group" role="radiogroup" aria-label="Display Mode">
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'on-click'}
              onClick={() => handleDisplayModeChange('on-click')}
              className={cn('sidebar-segment-btn', displayMode === 'on-click' && 'active')}>
              Icon nổi
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'always'}
              onClick={() => handleDisplayModeChange('always')}
              className={cn('sidebar-segment-btn', displayMode === 'always' && 'active')}>
              Luôn mở bảng
            </button>
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {displayMode === 'on-click'
              ? 'Icon nổi — gọn sạch, kéo thả tự do, bấm để mở bảng điều khiển.'
              : 'Luôn mở bảng điều khiển tự động khi truy cập trang AI.'}
          </p>
        </div>

        <button type="button" onClick={handleResetOrbPosition} className="sidebar-action-btn">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>{orbResetFeedback ? 'Đã đặt lại vị trí' : 'Đặt lại vị trí Icon nổi'}</span>
        </button>
      </div>

      {/* 3-Tier Tool Execution Mode */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>Chế độ thực thi Tool (3 mức)</div>
          <span className={cn('exec-mode-chip', `mode-${executionMode}`)}>
            {executionMode === 'safe-auto' ? 'Safe Auto' : executionMode === 'manual' ? 'Manual' : 'YOLO'}
          </span>
        </div>
        <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label="Chế độ thực thi Tool">
          {EXECUTION_MODE_OPTIONS.map(option => (
            <button
              key={option.mode}
              type="button"
              role="radio"
              aria-checked={executionMode === option.mode}
              title={option.hint}
              onClick={() => handleExecutionModeChange(option.mode)}
              className={cn(
                'sidebar-segment-btn',
                executionMode === option.mode && 'active',
                option.mode === 'full-auto' && 'segment-warn',
              )}>
              {option.label}
            </button>
          ))}
        </div>
        <p
          className={cn(
            'text-[11px] leading-snug',
            executionMode === 'full-auto' ? 'exec-mode-warning' : 'text-slate-500 dark:text-slate-400',
          )}>
          {EXECUTION_MODE_OPTIONS.find(option => option.mode === executionMode)?.hint}
        </p>
        {executionMode !== 'manual' && preferences.autoExecute === false && (
          <p className="text-[10.5px] leading-snug exec-mode-warning">
            Auto Execute đang tắt trong popover MCP nên tool sẽ không tự chạy. Chọn lại chế độ để bật lại.
          </p>
        )}
      </div>

      {/* 1-Click Hub Diagnostics */}
      <div className="sidebar-glass-card space-y-2">
        <div className={sectionLabelClass}>Chẩn đoán &amp; Kết nối Hub 1 chạm</div>
        <div className="stats-metrics-grid">
          <div className="stats-metric-box">
            <span className="stats-metric-label">Host Mode</span>
            <span className="stats-metric-value">{formatHostModeText(hubEnv.hostMode)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">OS</span>
            <span className="stats-metric-value">{formatOsLabel(hubEnv.platform, hubEnv.arch)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">Editor</span>
            <span className="stats-metric-value">{formatEditorLabel(hubEnv.activeEditor, hubEnv.hostMode)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">Browser</span>
            <span className="stats-metric-value">{formatBrowserLabel(hubEnv.browserFamily)}</span>
          </div>
        </div>
        <div className="diag-btn-grid">
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => void handleTestHub()}
            title="Gọi thử Hub qua background (mcp:test-connection)">
            {diagBusy === 'test' ? 'Đang test…' : 'Test Hub'}
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => void handlePairHub()}
            title="Lấy Bearer token từ Hub loopback (GET /v1/pair)">
            {diagBusy === 'pair' ? 'Đang ghép…' : 'Ghép nối Token'}
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => dispatchDiagnosticEvent('ignore-old')}
            title="Đánh dấu mọi thẻ tool đang có trên trang là lịch sử, không tự chạy lại">
            Bỏ qua thẻ cũ
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => dispatchDiagnosticEvent('copy-prompt')}
            title="Copy hướng dẫn MCP hiện tại vào clipboard">
            Copy Prompt
          </button>
        </div>
        {diagFeedback && (
          <div className={cn('diag-feedback-pill', `tone-${diagFeedback.tone}`)} role="status" aria-live="polite">
            {diagFeedback.message}
          </div>
        )}
      </div>

      {/* Quick Automation (First-turn MCP auto-inject & Auto-launch VS Code) */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>Tự động hóa nhanh</div>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Tự chèn MCP ở lượt chat đầu
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Tự động kèm hướng dẫn MCP khi gửi tin đầu tiên ở phiên chat mới.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoInjectFirstTurn}
            aria-label="Tự chèn MCP ở lượt chat đầu"
            onClick={handleToggleAutoInjectFirstTurn}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-switch-row pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Tự mở VS Code khi bấm mở bảng (lúc Disconnected)
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Tự chạy VS Code và kết nối lại MCP khi mở Icon nổi lúc đang ngoại tuyến.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoLaunchVsCode}
            aria-label="Tự mở VS Code khi bấm mở bảng (lúc Disconnected)"
            onClick={handleToggleAutoLaunchVsCode}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="swarm-max-workers"
              className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Max Swarm Worker Tabs
            </label>
            <input
              id="swarm-max-workers"
              type="number"
              min={SWARM_MAX_WORKERS_MIN}
              max={SWARM_MAX_WORKERS_MAX}
              step={1}
              value={swarmMaxWorkers}
              onChange={e => handleSwarmMaxWorkersChange(e.target.value)}
              className={delayInputClass}
            />
          </div>
          <input
            type="range"
            aria-label="Max Swarm Worker Tabs"
            min={SWARM_MAX_WORKERS_MIN}
            max={SWARM_MAX_WORKERS_MAX}
            step={1}
            value={swarmMaxWorkers}
            onChange={e => handleSwarmMaxWorkersChange(e.target.value)}
            className="w-full accent-indigo-600 cursor-pointer"
          />
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            Số tab worker trình duyệt tối đa chạy song song ({SWARM_MAX_WORKERS_MIN}–{SWARM_MAX_WORKERS_MAX}, mặc định{' '}
            {DEFAULT_SWARM_MAX_WORKERS}).
          </p>
        </div>
      </div>

      {/* Browser Tools Permissions (11 Browser Tools — 1-click unlock) */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>Quyền Trình duyệt (11 Browser Tools)</div>
          <span
            className={cn(
              'stats-chip',
              hasAllUrlsAccess && browserBridgeSettings?.browserToolsEnabled && browserBridgeSettings?.browserControlEnabled
                ? 'streaming'
                : 'muted',
            )}>
            {hasAllUrlsAccess === null
              ? 'Đang kiểm tra'
              : hasAllUrlsAccess &&
                  browserBridgeSettings?.browserToolsEnabled &&
                  browserBridgeSettings?.browserControlEnabled
                ? 'Đã mở khoá 11/11'
                : hasAllUrlsAccess
                  ? 'Chỉ đọc'
                  : 'Chưa cấp quyền'}
          </span>
        </div>

        <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
          Cho phép đọc nội dung tab, chụp ảnh tab (<code>browser_screenshot_tab</code>) và điều khiển tab trình duyệt.
        </p>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Cho phép thao tác tab (allowActions)
            </div>
            <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
              Mở / chuyển / tải lại / đóng tab từ AI.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(hasAllUrlsAccess && browserBridgeSettings?.browserControlEnabled)}
            aria-label="Cho phép thao tác tab"
            onClick={() => void handleToggleBrowserActions()}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => void handleUnlockBrowserTools()}
          disabled={isUnlockingBrowser}
          className="sidebar-action-btn">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 9.9-1" />
          </svg>
          <span>
            {hasAllUrlsAccess &&
            browserBridgeSettings?.browserToolsEnabled &&
            browserBridgeSettings?.browserControlEnabled
              ? 'Đã cấp đầy đủ 11 Browser Tools'
              : hasAllUrlsAccess
                ? 'Bật toàn bộ 11 Browser Tools'
                : 'Mở cấp quyền Trình duyệt'}
          </span>
        </button>

        {/* Browser AI Cursor mode */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Browser AI Cursor</div>
            <span className="stats-chip muted">{aiCursorMode}</span>
          </div>
          <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label="Browser AI Cursor">
            {AI_CURSOR_MODE_OPTIONS.map(option => (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={aiCursorMode === option.mode}
                title={option.hint}
                onClick={() => handleAiCursorModeChange(option.mode)}
                className={cn('sidebar-segment-btn', aiCursorMode === option.mode && 'active')}>
                {option.label}
              </button>
            ))}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {AI_CURSOR_MODE_OPTIONS.find(option => option.mode === aiCursorMode)?.hint}
          </p>
        </div>

        {/* Trusted CDP Mouse Input opt-in */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="sidebar-switch-row">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Trusted CDP Mouse Input</div>
              <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
                {isFirefox
                  ? 'Không hỗ trợ trên Firefox (không có debugger API); tự dùng W3C Pointer Events.'
                  : 'Bật Chrome DevTools Protocol (debugger) để gửi sự kiện chuột isTrusted thật trên Chromium (chỉ attach khi bật).'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              disabled={isFirefox}
              aria-checked={!isFirefox && browserCdpEnabled}
              aria-label="Trusted CDP Mouse Input"
              onClick={handleToggleBrowserCdp}
              className={cn('sidebar-switch', isFirefox && 'opacity-50 cursor-not-allowed')}>
              <span className="sidebar-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* Server Connection / URI */}
      <div className="sidebar-glass-card space-y-2">
        <div className={sectionLabelClass}>{t('server.configTitle')}</div>
        <div className="grid grid-cols-3 gap-1.5">
          <select
            aria-label={t('server.connectionType')}
            value={connectionType}
            onChange={e => {
              setIsEditingServer(true);
              setConnectionType(e.target.value as ConnectionType);
            }}
            className="col-span-1 h-7 px-1.5 text-[11px] rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500">
            <option value="sse">SSE</option>
            <option value="websocket">WS</option>
            <option value="streamable-http">HTTP</option>
          </select>
          <input
            aria-label={t('server.serverUri')}
            type="text"
            value={serverUri}
            onChange={e => {
              setIsEditingServer(true);
              setServerUri(e.target.value);
            }}
            placeholder="http://localhost:3006/sse"
            className="col-span-2 h-7 px-2 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {serverSaveNote || 'Local MCP SSE Hub / Proxy'}
          </span>
          <Button
            variant="default"
            size="sm"
            onClick={handleSaveServer}
            disabled={isSavingServer}
            className="h-7 px-2.5 text-xs bg-indigo-600 hover:bg-indigo-700 text-white shrink-0">
            {isSavingServer ? t('server.connecting') : t('server.saveAndReconnect')}
          </Button>
        </div>
      </div>

      {/* Theme & Language */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{t('language.section')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">{t('sidebar.toggleTheme')}</div>
          <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label={t('sidebar.toggleTheme')}>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'light'}
              onClick={() => setTheme('light')}
              className={cn('sidebar-segment-btn', theme === 'light' && 'active')}>
              {t('sidebar.themeLight')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'dark'}
              onClick={() => setTheme('dark')}
              className={cn('sidebar-segment-btn', theme === 'dark' && 'active')}>
              {t('sidebar.themeDark')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'system'}
              onClick={() => setTheme('system')}
              className={cn('sidebar-segment-btn', theme === 'system' && 'active')}>
              {t('sidebar.themeSystem')}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="min-w-0">
            <label htmlFor="ui-language" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('language.label')}
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('language.hint')}</p>
          </div>
          <select
            id="ui-language"
            value={preference}
            onChange={e => setLanguage(e.target.value as LanguagePreference)}
            className="h-7 shrink-0 text-xs leading-normal rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 pl-2 pr-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500">
            <option value="auto">{t('language.auto')}</option>
            <option value="zh-CN">{t('language.zhCN')}</option>
            <option value="en">{t('language.en')}</option>
          </select>
        </div>
      </div>

      {/* Automation Speed Preset & Fine-grained Delays */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>{t('settings.delaysSection')}</div>
          <span className={cn('stats-chip', activeProfile === 'turbo' && !isCustomDelays ? 'streaming' : 'muted')}>
            {isCustomDelays
              ? 'Custom'
              : activeProfile === 'turbo'
                ? 'Turbo'
                : activeProfile === 'balanced'
                  ? 'Balanced'
                  : 'Careful'}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Speed Preset</div>
          <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label="Speed Preset">
            {SPEED_PRESET_OPTIONS.map(option => (
              <button
                key={option.profile}
                type="button"
                role="radio"
                aria-checked={activeProfile === option.profile && !isCustomDelays}
                title={option.hint}
                onClick={() => handleAutomationProfileChange(option.profile)}
                className={cn(
                  'sidebar-segment-btn',
                  activeProfile === option.profile && !isCustomDelays && 'active',
                )}>
                {option.label}
              </button>
            ))}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {isCustomDelays
              ? 'Đang dùng độ trễ tuỳ chỉnh bên dưới — bấm một preset để áp dụng lại nhanh.'
              : SPEED_PRESET_OPTIONS.find(option => option.profile === activeProfile)?.hint}
          </p>
        </div>

        <div className="space-y-2 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <label htmlFor="auto-insert-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                {t('settings.autoInsertLabel')}
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoInsertDesc')}</p>
            </div>
            <input
              id="auto-insert-delay"
              type="number"
              min="0"
              step="0.1"
              value={preferences.autoInsertDelay ?? 0}
              onChange={e => handleDelayChange('autoInsert', e.target.value)}
              className={delayInputClass}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <label htmlFor="auto-submit-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                {t('settings.autoSubmitLabel')}
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoSubmitDesc')}</p>
            </div>
            <input
              id="auto-submit-delay"
              type="number"
              min="0"
              step="0.1"
              value={preferences.autoSubmitDelay ?? 0}
              onChange={e => handleDelayChange('autoSubmit', e.target.value)}
              className={delayInputClass}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <label htmlFor="auto-execute-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                {t('settings.autoExecuteLabel')}
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoExecuteDesc')}</p>
            </div>
            <input
              id="auto-execute-delay"
              type="number"
              min="0"
              step="0.1"
              value={preferences.autoExecuteDelay ?? 0}
              onChange={e => handleDelayChange('autoExecute', e.target.value)}
              className={delayInputClass}
            />
          </div>
        </div>
      </div>

      {/* Developer (dev builds only) */}
      {process.env.NODE_ENV === 'development' && (
        <div className="sidebar-glass-card space-y-2">
          <div className={sectionLabelClass}>{t('settings.developerSection')}</div>
          <Button
            variant="outline"
            size="sm"
            className={cn(
              'w-full h-7 text-xs border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800',
            )}
            onClick={() => {
              const shadowHost = (window as any).activeSidebarManager?.getShadowHost();
              if (shadowHost && shadowHost.shadowRoot) {
                logMessage('Shadow DOM debug requested');
              } else {
                logMessage('Cannot debug: Shadow DOM not found');
              }
            }}>
            {t('settings.debugStyles')}
          </Button>
        </div>
      )}
    </div>
  );
};

export default Settings;
