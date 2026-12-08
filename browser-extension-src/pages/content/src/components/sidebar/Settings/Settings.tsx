import React from 'react';
import { useI18n, setLanguagePreference, type LanguagePreference } from '@extension/shared';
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
const UI_LANGUAGE_SYNC_KEY = 'mcp_ui_language';

export const BROWSER_BACKGROUND_MODE_KEY = 'mcp_browser_background_mode';
export const DEFAULT_BROWSER_BACKGROUND_MODE = true;
export const SWARM_WINDOW_MODE_KEY = 'mcp_swarm_window_mode';
export type SwarmWindowMode = 'background-pool' | 'collapsed-group';
export const DEFAULT_SWARM_WINDOW_MODE: SwarmWindowMode = 'background-pool';

export function normalizeSwarmWindowMode(value: unknown): SwarmWindowMode {
  return value === 'collapsed-group' ? 'collapsed-group' : DEFAULT_SWARM_WINDOW_MODE;
}

export const CHAT_LAYOUT_STORAGE_KEY = 'mcp_chat_layout_mode';
export type ChatLayoutMode = 'pro-wide' | 'ultra-wide' | 'native';
export const DEFAULT_CHAT_LAYOUT_MODE: ChatLayoutMode = 'pro-wide';

export function normalizeChatLayoutMode(value: unknown): ChatLayoutMode {
  return value === 'pro-wide' || value === 'ultra-wide' || value === 'native' ? value : DEFAULT_CHAT_LAYOUT_MODE;
}

const SWARM_MAX_WORKERS_MIN = 4;
const SWARM_MAX_WORKERS_MAX = 12;
const DEFAULT_SWARM_MAX_WORKERS = 8;

type AiCursorMode = 'fast' | 'normal' | 'off';

function getBrowserApi(): any {
  return (globalThis as any).browser ?? (globalThis as any).chrome;
}

function getExtensionVersion(): string {
  try {
    const browserApi = getBrowserApi();
    return String(browserApi?.runtime?.getManifest?.()?.version || '0.11.0');
  } catch {
    return '0.11.0';
  }
}

function normalizeAiCursorMode(value: unknown): AiCursorMode {
  return value === 'fast' || value === 'normal' || value === 'off' ? value : 'fast';
}

function normalizeSwarmMaxWorkers(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_SWARM_MAX_WORKERS;
  return Math.min(SWARM_MAX_WORKERS_MAX, Math.max(SWARM_MAX_WORKERS_MIN, Math.round(parsed)));
}

const SPEED_PRESET_OPTIONS: Array<{
  profile: AutomationProfile;
  label: string;
  badge: string;
  hintEn: string;
  hintVi: string;
}> = [
  {
    profile: 'hyper',
    label: 'Hyper',
    badge: '<200ms',
    hintEn: 'Default — <200ms overhead, speculative read dispatch & fastest submit (0s / 0s / 0s).',
    hintVi: 'Mặc định — độ trễ <200ms, gọi tool đọc siêu tốc & gửi nhanh nhất (0s / 0s / 0s).',
  },
  {
    profile: 'turbo',
    label: 'Turbo',
    badge: '<550ms',
    hintEn: 'Fast — <550ms coalesce window with 0s / 0s / 0s delays.',
    hintVi: 'Nhanh — cửa sổ gom kết quả <550ms với độ trễ 0s / 0s / 0s.',
  },
  {
    profile: 'balanced',
    label: 'Balanced',
    badge: '0.3s',
    hintEn: 'Balanced — 0.3s execute · 0.2s insert · 0.5s submit.',
    hintVi: 'Cân bằng — 0.3s thực thi · 0.2s chèn · 0.5s gửi.',
  },
  {
    profile: 'careful',
    label: 'Careful',
    badge: '2s',
    hintEn: 'Careful — 2s / 2s / 2s so you can review results before sending.',
    hintVi: 'Cẩn trọng — 2s / 2s / 2s để kịp xem kết quả trước khi gửi.',
  },
];

const CHAT_LAYOUT_OPTIONS: Array<{
  mode: ChatLayoutMode;
  label: string;
  subEn: string;
  subVi: string;
  fullLabel: string;
  hintEn: string;
  hintVi: string;
}> = [
  {
    mode: 'pro-wide',
    label: 'Pro Wide',
    subEn: '1120px',
    subVi: '1120px',
    fullLabel: 'Pro Wide (1120px)',
    hintEn: 'Default — widens Gemini & Gemini Business chat column to 1120px for clean code diffs and tables.',
    hintVi: 'Mặc định — mở rộng khung chat Gemini & Gemini Business lên 1120px giúp xem code diff & bảng rõ ràng.',
  },
  {
    mode: 'ultra-wide',
    label: 'Ultra Wide',
    subEn: '1440px',
    subVi: '1440px',
    fullLabel: 'Ultra Wide (1440px)',
    hintEn: 'Maximum 1440px chat column for ultrawide monitors and side-by-side diffs.',
    hintVi: 'Khung chat rộng tối đa 1440px cho màn hình siêu rộng và bảng đối chiếu lớn.',
  },
  {
    mode: 'native',
    label: 'Native',
    subEn: 'Default',
    subVi: 'Gốc',
    fullLabel: 'Native',
    hintEn: 'Restores 100% original Google Gemini layout with zero CSS overrides.',
    hintVi: 'Khôi phục 100% bố cục gốc của Google Gemini, không can thiệp CSS.',
  },
];

const AI_CURSOR_MODE_OPTIONS: Array<{
  mode: AiCursorMode;
  labelEn: string;
  labelVi: string;
  hintEn: string;
  hintVi: string;
}> = [
  {
    mode: 'fast',
    labelEn: 'Fast',
    labelVi: 'Nhanh',
    hintEn: 'Default — fast AI cursor glide (130ms) with click ripple.',
    hintVi: 'Mặc định — con trỏ AI lướt nhanh (130ms) kèm hiệu ứng click.',
  },
  {
    mode: 'normal',
    labelEn: 'Normal',
    labelVi: 'Mượt',
    hintEn: 'Smooth glide (260ms) so you can follow every AI action clearly.',
    hintVi: 'Lướt mượt (260ms) giúp dễ quan sát từng bước AI thao tác.',
  },
  {
    mode: 'off',
    labelEn: 'Off',
    labelVi: 'Tắt',
    hintEn: 'Hide the AI cursor overlay (browser actions still run normally).',
    hintVi: 'Tắt lớp phủ con trỏ AI (thao tác vẫn chạy bình thường).',
  },
];

const SWARM_WINDOW_MODE_OPTIONS: Array<{
  mode: SwarmWindowMode;
  labelEn: string;
  labelVi: string;
  hintEn: string;
  hintVi: string;
}> = [
  {
    mode: 'background-pool',
    labelEn: 'Background Pool',
    labelVi: 'Cửa sổ nền',
    hintEn: 'Default — runs New-Chat Agents in a dedicated non-focused background window (0 tab clutter in your main window).',
    hintVi: 'Mặc định — chạy New-Chat Agents trong cửa sổ nền riêng không cướp focus (không làm rối tab cửa sổ chính).',
  },
  {
    mode: 'collapsed-group',
    labelEn: 'Collapsed Group',
    labelVi: 'Nhóm tab thu gọn',
    hintEn: 'Places New-Chat Agent tabs inside a compact collapsed Chrome Tab Group in your window.',
    hintVi: 'Gom các tab New-Chat Agent vào một nhóm tab thu gọn ngay trong cửa sổ trình duyệt.',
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

const EXECUTION_MODE_OPTIONS: Array<{
  mode: ExecutionMode;
  labelEn: string;
  labelVi: string;
  hintEn: string;
  hintVi: string;
}> = [
  {
    mode: 'safe-auto',
    labelEn: 'Safe Auto',
    labelVi: 'Safe Auto',
    hintEn: 'Default — auto-run read tools, ask approval + Diff for write / shell tools.',
    hintVi: 'Mặc định — tự chạy tool đọc, hỏi duyệt kèm Diff cho tool ghi / chạy lệnh.',
  },
  {
    mode: 'manual',
    labelEn: 'Manual',
    labelVi: 'Thủ công',
    hintEn: 'Ask approval before every tool; never auto-run.',
    hintVi: 'Hỏi duyệt trước mọi tool, không tự chạy.',
  },
  {
    mode: 'full-auto',
    labelEn: 'Full Auto',
    labelVi: 'Full Auto',
    hintEn: 'Warning: auto-run ALL tools including file writes, deletes, and shell commands without prompting.',
    hintVi: 'Cảnh báo: tự chạy TẤT CẢ tool, kể cả ghi file / xoá / chạy lệnh, không hỏi duyệt.',
  },
];

type DiagnosticAction = 'test' | 'pair' | 'ignore-old' | 'copy-prompt';

interface DiagnosticFeedback {
  action: DiagnosticAction;
  tone: 'ok' | 'warn' | 'error' | 'pending';
  message: string;
}

function describeTransport(transport: unknown, isVi: boolean): string {
  switch (transport) {
    case 'streamable-http':
      return 'Streamable HTTP /mcp';
    case 'sse':
      return 'SSE /sse';
    case 'websocket':
      return 'WebSocket';
    default:
      return typeof transport === 'string' && transport
        ? transport
        : isVi
          ? 'không rõ transport'
          : 'unknown transport';
  }
}

interface HubEnvSnapshot {
  hostMode: string | null;
  platform: string | null;
  arch: string | null;
  activeEditor: string | null;
  browserFamily: string | null;
  version: string | null;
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
  const { t, locale, preference } = useI18n();
  const isVi = locale === 'vi';
  const bi = React.useCallback((enText: string, viText: string) => (isVi ? viText : enText), [isVi]);
  const extVersion = React.useMemo(() => getExtensionVersion(), []);

  const [displayMode, setDisplayModeState] = React.useState<SidebarDisplayMode>('on-click');
  const [chatLayoutMode, setChatLayoutMode] = React.useState<ChatLayoutMode>(DEFAULT_CHAT_LAYOUT_MODE);
  const [orbResetFeedback, setOrbResetFeedback] = React.useState(false);
  const [autoInjectFirstTurn, setAutoInjectFirstTurn] = React.useState<boolean>(true);
  const [autoLaunchVsCode, setAutoLaunchVsCode] = React.useState<boolean>(false);
  const [aiCursorMode, setAiCursorMode] = React.useState<AiCursorMode>('fast');
  const [browserCdpEnabled, setBrowserCdpEnabled] = React.useState<boolean>(false);
  const [browserBackgroundMode, setBrowserBackgroundMode] = React.useState<boolean>(DEFAULT_BROWSER_BACKGROUND_MODE);
  const [swarmWindowMode, setSwarmWindowMode] = React.useState<SwarmWindowMode>(DEFAULT_SWARM_WINDOW_MODE);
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
    version: null,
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
            BROWSER_BACKGROUND_MODE_KEY,
            SWARM_WINDOW_MODE_KEY,
            SWARM_MAX_WORKERS_KEY,
            CHAT_LAYOUT_STORAGE_KEY,
          ]);
          if (mounted) {
            setAutoInjectFirstTurn(result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false);
            setAutoLaunchVsCode(result?.[AUTO_LAUNCH_VSCODE_KEY] === true);
            setExecutionMode(normalizeExecutionMode(result?.[EXECUTION_MODE_KEY]));
            setAiCursorMode(normalizeAiCursorMode(result?.[AI_CURSOR_MODE_KEY]));
            setBrowserCdpEnabled(!isFirefox && result?.[BROWSER_CDP_ENABLED_KEY] === true);
            setBrowserBackgroundMode(result?.[BROWSER_BACKGROUND_MODE_KEY] !== false);
            setSwarmWindowMode(normalizeSwarmWindowMode(result?.[SWARM_WINDOW_MODE_KEY]));
            setSwarmMaxWorkers(normalizeSwarmMaxWorkers(result?.[SWARM_MAX_WORKERS_KEY]));
            setChatLayoutMode(normalizeChatLayoutMode(result?.[CHAT_LAYOUT_STORAGE_KEY]));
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
        if (changes[BROWSER_BACKGROUND_MODE_KEY]) {
          setBrowserBackgroundMode(changes[BROWSER_BACKGROUND_MODE_KEY].newValue !== false);
        }
        if (changes[SWARM_WINDOW_MODE_KEY]) {
          setSwarmWindowMode(normalizeSwarmWindowMode(changes[SWARM_WINDOW_MODE_KEY].newValue));
        }
        if (changes[SWARM_MAX_WORKERS_KEY]) {
          setSwarmMaxWorkers(normalizeSwarmMaxWorkers(changes[SWARM_MAX_WORKERS_KEY].newValue));
        }
        if (changes[CHAT_LAYOUT_STORAGE_KEY]) {
          setChatLayoutMode(normalizeChatLayoutMode(changes[CHAT_LAYOUT_STORAGE_KEY].newValue));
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
              ? bi('Action failed', 'Thao tác thất bại')
              : bi('Done', 'Đã xong'),
      });
    };
    window.addEventListener('mcp:diagnostics-feedback', onDiagnosticsFeedback);
    return () => window.removeEventListener('mcp:diagnostics-feedback', onDiagnosticsFeedback);
  }, [bi]);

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
      version: typeof health.version === 'string' && health.version ? health.version : null,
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
    setDiagFeedback({ action: 'test', tone: 'pending', message: bi('Testing Hub connection…', 'Đang kiểm tra Hub…') });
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
        setDiagFeedback({
          action: 'test',
          tone: 'error',
          message: bi('Background did not respond (try reloading the page)', 'Background không phản hồi (thử tải lại trang)'),
        });
        return;
      }
      const parts: string[] = [];
      if (typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)) parts.push(`${Math.round(res.latencyMs)}ms`);
      if (typeof res.count === 'number') parts.push(bi(`${res.count} items`, `${res.count} mục`));
      parts.push(describeTransport(res.transport, isVi));
      const version = res.version || healthRes?.health?.version;
      if (version) {
        parts.push(`v${version}`);
        setHubEnv(prev => ({ ...prev, version: String(version) }));
      }
      if (healthRes?.ok && healthRes.health) {
        parts.push(
          healthRes.health.authRequired
            ? bi('Bearer Auth ✓', 'Auth Bearer ✓')
            : bi('Auth off', 'Auth tắt'),
        );
      }
      setDiagFeedback(
        res.ok
          ? { action: 'test', tone: 'ok', message: `Hub OK · ${parts.join(' · ')}` }
          : {
              action: 'test',
              tone: 'error',
              message: bi(
                `Hub error: ${res.error || 'unable to connect'}`,
                `Hub lỗi: ${res.error || 'không kết nối được'}`,
              ),
            },
      );
    } catch (error) {
      setDiagFeedback({
        action: 'test',
        tone: 'error',
        message: bi(
          `Hub error: ${error instanceof Error ? error.message : String(error)}`,
          `Hub lỗi: ${error instanceof Error ? error.message : String(error)}`,
        ),
      });
    } finally {
      setDiagBusy(prev => (prev === 'test' ? null : prev));
    }
  };

  const handlePairHub = async () => {
    setDiagBusy('pair');
    setDiagFeedback({ action: 'pair', tone: 'pending', message: bi('Pairing token with Hub…', 'Đang ghép nối token với Hub…') });
    try {
      const res = await sendRuntime<{ ok?: boolean; paired?: boolean; version?: string; port?: number; error?: string }>({
        type: 'mcp:pair-hub',
      });
      if (res?.ok && res.paired !== false) {
        if (res.version) {
          setHubEnv(prev => ({ ...prev, version: String(res.version) }));
        }
        const meta = [res.port ? `:${res.port}` : '', res.version ? `v${res.version}` : ''].filter(Boolean).join(' · ');
        setDiagFeedback({
          action: 'pair',
          tone: 'ok',
          message: bi(
            `Token paired${meta ? ` · ${meta}` : ''}`,
            `Đã ghép nối token${meta ? ` · ${meta}` : ''}`,
          ),
        });
        if (communication.refreshTools) {
          await communication.refreshTools(true).catch(() => undefined);
        }
      } else {
        setDiagFeedback({
          action: 'pair',
          tone: 'error',
          message: bi(
            `Pairing failed: ${res?.error || `Hub returned no token (check VS Code or ge-hub Daemon v${extVersion})`}`,
            `Ghép nối thất bại: ${res?.error || `Hub không trả token (kiểm tra VS Code hoặc ge-hub Daemon v${extVersion})`}`,
          ),
        });
      }
    } catch (error) {
      setDiagFeedback({
        action: 'pair',
        tone: 'error',
        message: bi(
          `Pairing failed: ${error instanceof Error ? error.message : String(error)}`,
          `Ghép nối thất bại: ${error instanceof Error ? error.message : String(error)}`,
        ),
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
      message:
        action === 'ignore-old'
          ? bi('Marking existing tool cards as history…', 'Đang đánh dấu các thẻ tool cũ…')
          : bi('Generating MCP prompt…', 'Đang tạo prompt MCP…'),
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
            ? bi(
                'Ignore request sent (no confirmation received from page)',
                'Đã gửi yêu cầu bỏ qua thẻ cũ (chưa nhận xác nhận từ trang)',
              )
            : bi(
                'No copy confirmation received — current page may not be supported',
                'Chưa nhận xác nhận copy — trang hiện tại có thể không hỗ trợ',
              ),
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

  const handleToggleBrowserBackgroundMode = () => {
    const next = !browserBackgroundMode;
    setBrowserBackgroundMode(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [BROWSER_BACKGROUND_MODE_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_browser_background_mode:', error);
    }
    logMessage(`[Settings] Zero-Focus Background Browser Mode set to: ${next}`);
  };

  const handleSwarmWindowModeChange = (mode: SwarmWindowMode) => {
    const next = normalizeSwarmWindowMode(mode);
    setSwarmWindowMode(next);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [SWARM_WINDOW_MODE_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_swarm_window_mode:', error);
    }
    logMessage(`[Settings] New-Chat Agent Window Mode set to: ${next}`);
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

  const handleChatLayoutChange = (mode: ChatLayoutMode) => {
    setChatLayoutMode(mode);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [CHAT_LAYOUT_STORAGE_KEY]: mode });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_chat_layout_mode:', error);
    }
    logMessage(`[Settings] Pro Chat Layout set to: ${mode}`);
  };

  const handleLanguageChange = (nextPref: LanguagePreference) => {
    void setLanguagePreference(nextPref);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [UI_LANGUAGE_SYNC_KEY]: nextPref });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_ui_language:', error);
    }
    logMessage(`[Settings] UI language preference set to: ${nextPref}`);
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

  const activeSpeedOption = SPEED_PRESET_OPTIONS.find(option => option.profile === activeProfile);
  const activeLayoutOption = CHAT_LAYOUT_OPTIONS.find(option => option.mode === chatLayoutMode);
  const activeExecutionOption = EXECUTION_MODE_OPTIONS.find(option => option.mode === executionMode);
  const activeCursorOption = AI_CURSOR_MODE_OPTIONS.find(option => option.mode === aiCursorMode);
  const activeSwarmWindowModeOption = SWARM_WINDOW_MODE_OPTIONS.find(option => option.mode === swarmWindowMode);
  const hubVersionMatches = Boolean(hubEnv.version && hubEnv.version === extVersion);
  const hubVersionMismatch = Boolean(hubEnv.version && hubEnv.version !== extVersion);

  return (
    <div className="py-1 space-y-2.5">
      {/* Floating Orb, Display Mode & Pro Chat Layout */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{t('settings.layoutSection')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
            {bi('Default display mode', 'Chế độ hiển thị mặc định')}
          </div>
          <div
            className="sidebar-segment-group"
            role="radiogroup"
            aria-label={bi('Default display mode', 'Chế độ hiển thị mặc định')}>
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'on-click'}
              onClick={() => handleDisplayModeChange('on-click')}
              className={cn('sidebar-segment-btn', displayMode === 'on-click' && 'active')}>
              {bi('Floating Orb', 'Icon nổi')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'always'}
              onClick={() => handleDisplayModeChange('always')}
              className={cn('sidebar-segment-btn', displayMode === 'always' && 'active')}>
              {bi('Always open', 'Luôn mở bảng')}
            </button>
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {displayMode === 'on-click'
              ? bi(
                  'Floating Orb — compact, draggable anywhere, click to open the control panel.',
                  'Icon nổi — gọn sạch, kéo thả tự do, bấm để mở bảng điều khiển.',
                )
              : bi(
                  'Automatically opens the control panel when visiting supported AI chat pages.',
                  'Luôn mở bảng điều khiển tự động khi truy cập trang AI.',
                )}
          </p>
        </div>

        {/* Pro Chat Layout Optimizer (gemini.google.com + business.gemini.google) */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('settings.chatLayoutSection')}
            </div>
            <span className={cn('stats-chip', chatLayoutMode !== 'native' ? 'streaming' : 'muted')}>
              {activeLayoutOption?.fullLabel ?? 'Pro Wide (1120px)'}
            </span>
          </div>
          <div
            className="sidebar-segment-group cols-3"
            role="radiogroup"
            aria-label={t('settings.chatLayoutSection')}>
            {CHAT_LAYOUT_OPTIONS.map(option => (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={chatLayoutMode === option.mode}
                title={`${option.fullLabel} — ${isVi ? option.hintVi : option.hintEn}`}
                onClick={() => handleChatLayoutChange(option.mode)}
                className={cn(
                  'sidebar-segment-btn h-auto py-1 px-1 flex flex-col items-center justify-center leading-tight',
                  chatLayoutMode === option.mode && 'active',
                )}>
                <span className="text-[11px] font-semibold">{option.label}</span>
                <span className="text-[9.5px] opacity-75 tabular-nums">{isVi ? option.subVi : option.subEn}</span>
              </button>
            ))}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {activeLayoutOption ? (isVi ? activeLayoutOption.hintVi : activeLayoutOption.hintEn) : ''}
          </p>
        </div>

        <button type="button" onClick={handleResetOrbPosition} className="sidebar-action-btn">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>
            {orbResetFeedback
              ? bi('Orb position reset', 'Đã đặt lại vị trí')
              : bi('Reset Floating Orb position', 'Đặt lại vị trí Icon nổi')}
          </span>
        </button>
      </div>

      {/* 3-Tier Tool Execution Mode */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>{bi('Tool Execution Mode (3-tier)', 'Chế độ thực thi Tool (3 mức)')}</div>
          <span className={cn('exec-mode-chip', `mode-${executionMode}`)}>
            {executionMode === 'safe-auto'
              ? 'Safe Auto'
              : executionMode === 'manual'
                ? bi('Manual', 'Thủ công')
                : 'YOLO'}
          </span>
        </div>
        <div
          className="sidebar-segment-group cols-3"
          role="radiogroup"
          aria-label={bi('Tool Execution Mode', 'Chế độ thực thi Tool')}>
          {EXECUTION_MODE_OPTIONS.map(option => (
            <button
              key={option.mode}
              type="button"
              role="radio"
              aria-checked={executionMode === option.mode}
              title={isVi ? option.hintVi : option.hintEn}
              onClick={() => handleExecutionModeChange(option.mode)}
              className={cn(
                'sidebar-segment-btn',
                executionMode === option.mode && 'active',
                option.mode === 'full-auto' && 'segment-warn',
              )}>
              {isVi ? option.labelVi : option.labelEn}
            </button>
          ))}
        </div>
        <p
          className={cn(
            'text-[11px] leading-snug',
            executionMode === 'full-auto' ? 'exec-mode-warning' : 'text-slate-500 dark:text-slate-400',
          )}>
          {activeExecutionOption ? (isVi ? activeExecutionOption.hintVi : activeExecutionOption.hintEn) : ''}
        </p>
        {executionMode !== 'manual' && preferences.autoExecute === false && (
          <p className="text-[10.5px] leading-snug exec-mode-warning">
            {bi(
              'Auto Execute is currently off in the MCP popover so tools will not auto-run. Click a mode above to re-enable it.',
              'Auto Execute đang tắt trong popover MCP nên tool sẽ không tự chạy. Chọn lại chế độ để bật lại.',
            )}
          </p>
        )}
      </div>

      {/* About / Synchronized Versions & 1-Click Hub Diagnostics */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>
            {bi('About, Versions & Hub Diagnostics', 'Phiên bản & Chẩn đoán Hub 1 chạm')}
          </div>
          {hubVersionMatches ? (
            <span className="stats-chip streaming">{bi('Synced', 'Đã đồng bộ')}</span>
          ) : hubVersionMismatch ? (
            <span className="exec-mode-chip mode-full-auto">{bi('Mismatch', 'Lệch bản')}</span>
          ) : (
            <span className="stats-chip muted">{bi('Hub offline', 'Hub ngoại tuyến')}</span>
          )}
        </div>

        {/* Synchronized Extension & Hub Version Status Block */}
        <div className="text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-300">
          {hubEnv.version
            ? t('settings.versionSyncLabel', { extVersion, hubVersion: hubEnv.version })
            : `Extension v${extVersion} · Hub ${bi('Offline', 'Ngoại tuyến')}`}
        </div>
        <div className="stats-metrics-grid">
          <div className="stats-metric-box">
            <span className="stats-metric-label">Extension</span>
            <span className="stats-metric-value">v{extVersion}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">Hub</span>
            <span className="stats-metric-value">
              {hubEnv.version ? `v${hubEnv.version}` : bi('Offline', 'Ngoại tuyến')}
            </span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">{bi('Host Mode', 'Chế độ Host')}</span>
            <span className="stats-metric-value">{formatHostModeText(hubEnv.hostMode)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">{bi('OS', 'Hệ điều hành')}</span>
            <span className="stats-metric-value">{formatOsLabel(hubEnv.platform, hubEnv.arch)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">Editor</span>
            <span className="stats-metric-value">{formatEditorLabel(hubEnv.activeEditor, hubEnv.hostMode)}</span>
          </div>
          <div className="stats-metric-box">
            <span className="stats-metric-label">{bi('Browser', 'Trình duyệt')}</span>
            <span className="stats-metric-value">{formatBrowserLabel(hubEnv.browserFamily)}</span>
          </div>
        </div>
        {hubVersionMismatch && (
          <p className="text-[10.5px] leading-snug exec-mode-warning">
            {bi(
              `Extension v${extVersion} differs from Hub v${hubEnv.version}. Update both to v${extVersion} for full feature parity.`,
              `Extension v${extVersion} đang khác Hub v${hubEnv.version}. Hãy cập nhật đồng bộ cùng bản v${extVersion}.`,
            )}
          </p>
        )}
        <div className="diag-btn-grid">
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => void handleTestHub()}
            title={bi('Ping Hub via background worker (mcp:test-connection)', 'Gọi thử Hub qua background (mcp:test-connection)')}>
            {diagBusy === 'test' ? bi('Testing…', 'Đang test…') : bi('Test Hub', 'Test Hub')}
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => void handlePairHub()}
            title={bi('Fetch Bearer token from loopback Hub (GET /v1/pair)', 'Lấy Bearer token từ Hub loopback (GET /v1/pair)')}>
            {diagBusy === 'pair' ? bi('Pairing…', 'Đang ghép…') : bi('Pair Token', 'Ghép nối Token')}
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => dispatchDiagnosticEvent('ignore-old')}
            title={bi(
              'Mark all existing tool cards on this page as history so they will not auto-run again',
              'Đánh dấu mọi thẻ tool đang có trên trang là lịch sử, không tự chạy lại',
            )}>
            {bi('Ignore Old Cards', 'Bỏ qua thẻ cũ')}
          </button>
          <button
            type="button"
            className="sidebar-action-btn"
            disabled={diagBusy !== null}
            onClick={() => dispatchDiagnosticEvent('copy-prompt')}
            title={bi('Copy current MCP system instructions to clipboard', 'Copy hướng dẫn MCP hiện tại vào clipboard')}>
            {bi('Copy Prompt', 'Sao chép Prompt')}
          </button>
        </div>
        {diagFeedback && (
          <div className={cn('diag-feedback-pill', `tone-${diagFeedback.tone}`)} role="status" aria-live="polite">
            {diagFeedback.message}
          </div>
        )}
      </div>

      {/* Quick Automation (First-turn MCP auto-inject, Auto-launch VS Code & Swarm Max Workers) */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{bi('Quick Automation', 'Tự động hóa nhanh')}</div>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {bi('Auto-inject MCP on first turn', 'Tự chèn MCP ở lượt chat đầu')}
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              {bi(
                'Automatically attach MCP tool instructions when sending the first message in a new chat.',
                'Tự động kèm hướng dẫn MCP khi gửi tin đầu tiên ở phiên chat mới.',
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoInjectFirstTurn}
            aria-label={bi('Auto-inject MCP on first turn', 'Tự chèn MCP ở lượt chat đầu')}
            onClick={handleToggleAutoInjectFirstTurn}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-switch-row pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {bi('Auto-launch VS Code when opening panel (while offline)', 'Tự mở VS Code khi bấm mở bảng (lúc Disconnected)')}
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              {bi(
                'Launch VS Code and reconnect MCP automatically when opening the Floating Orb offline.',
                'Tự chạy VS Code và kết nối lại MCP khi mở Icon nổi lúc đang ngoại tuyến.',
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoLaunchVsCode}
            aria-label={bi('Auto-launch VS Code when opening panel', 'Tự mở VS Code khi bấm mở bảng (lúc Disconnected)')}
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
              {t('settings.swarmMaxWorkersLabel')}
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
            aria-label={bi('Max Swarm Worker Tabs', 'Số tab Swarm Worker tối đa')}
            min={SWARM_MAX_WORKERS_MIN}
            max={SWARM_MAX_WORKERS_MAX}
            step={1}
            value={swarmMaxWorkers}
            onChange={e => handleSwarmMaxWorkersChange(e.target.value)}
            className="w-full accent-indigo-600 cursor-pointer"
          />
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {bi(
              `Maximum browser worker tabs running in parallel (${SWARM_MAX_WORKERS_MIN}–${SWARM_MAX_WORKERS_MAX}, default ${DEFAULT_SWARM_MAX_WORKERS}).`,
              `Số tab worker trình duyệt tối đa chạy song song (${SWARM_MAX_WORKERS_MIN}–${SWARM_MAX_WORKERS_MAX}, mặc định ${DEFAULT_SWARM_MAX_WORKERS}).`,
            )}
          </p>
        </div>

        {/* New-Chat Agent Window Mode segmented selector */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {bi('New-Chat Agent Window Mode', 'Chế độ cửa sổ New-Chat Agent')}
            </div>
            <span className={cn('stats-chip', swarmWindowMode === 'background-pool' ? 'streaming' : 'muted')}>
              {swarmWindowMode === 'collapsed-group'
                ? bi('Collapsed Group', 'Nhóm thu gọn')
                : bi('Background Pool', 'Cửa sổ nền')}
            </span>
          </div>
          <div
            className="sidebar-segment-group"
            role="radiogroup"
            aria-label={bi('New-Chat Agent Window Mode', 'Chế độ cửa sổ New-Chat Agent')}>
            {SWARM_WINDOW_MODE_OPTIONS.map(option => (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={swarmWindowMode === option.mode}
                title={isVi ? option.hintVi : option.hintEn}
                onClick={() => handleSwarmWindowModeChange(option.mode)}
                className={cn('sidebar-segment-btn', swarmWindowMode === option.mode && 'active')}>
                {isVi ? option.labelVi : option.labelEn}
              </button>
            ))}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {activeSwarmWindowModeOption
              ? isVi
                ? activeSwarmWindowModeOption.hintVi
                : activeSwarmWindowModeOption.hintEn
              : ''}
          </p>
        </div>
      </div>

      {/* Browser Tools Permissions (11 Browser Tools — 1-click unlock) */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>
            {bi('Browser Permissions (11 Browser Tools)', 'Quyền Trình duyệt (11 Browser Tools)')}
          </div>
          <span
            className={cn(
              'stats-chip',
              hasAllUrlsAccess && browserBridgeSettings?.browserToolsEnabled && browserBridgeSettings?.browserControlEnabled
                ? 'streaming'
                : 'muted',
            )}>
            {hasAllUrlsAccess === null
              ? bi('Checking', 'Đang kiểm tra')
              : hasAllUrlsAccess &&
                  browserBridgeSettings?.browserToolsEnabled &&
                  browserBridgeSettings?.browserControlEnabled
                ? bi('11/11 Unlocked', 'Đã mở khoá 11/11')
                : hasAllUrlsAccess
                  ? bi('Read-only', 'Chỉ đọc')
                  : bi('Not granted', 'Chưa cấp quyền')}
          </span>
        </div>

        <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
          {isVi ? (
            <>
              Cho phép đọc nội dung tab, chụp ảnh tab (<code>browser_screenshot_tab</code>) và điều khiển tab trình duyệt.
            </>
          ) : (
            <>
              Allows reading open tabs, taking tab screenshots (<code>browser_screenshot_tab</code>), and controlling browser tabs.
            </>
          )}
        </p>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {bi('Allow tab actions (allowActions)', 'Cho phép thao tác tab (allowActions)')}
            </div>
            <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
              {bi('Open, switch, reload, and close tabs from AI.', 'Mở / chuyển / tải lại / đóng tab từ AI.')}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(hasAllUrlsAccess && browserBridgeSettings?.browserControlEnabled)}
            aria-label={bi('Allow tab actions', 'Cho phép thao tác tab')}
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
              ? bi('All 11 Browser Tools Unlocked', 'Đã cấp đầy đủ 11 Browser Tools')
              : hasAllUrlsAccess
                ? bi('Enable All 11 Browser Tools', 'Bật toàn bộ 11 Browser Tools')
                : bi('Grant Browser Access', 'Mở cấp quyền Trình duyệt')}
          </span>
        </button>

        {/* Background Browser Mode (Zero-Focus Parallel) */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="sidebar-switch-row">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  {bi('Background Browser Mode (Zero-Focus Parallel)', 'Trình duyệt chạy nền (Zero-Focus song song)')}
                </span>
                <span className={cn('stats-chip', browserBackgroundMode ? 'streaming' : 'muted')}>
                  {browserBackgroundMode ? bi('Zero-Focus ON', 'Zero-Focus BẬT') : bi('Foreground', 'Chạy nổi')}
                </span>
              </div>
              <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
                {bi(
                  'Agents open, interact, and capture tabs in parallel in a background pool window without stealing your window focus.',
                  'Agent mở, tương tác và chụp tab song song trong cửa sổ nền mà không cướp tiêu điểm cửa sổ của bạn.',
                )}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={browserBackgroundMode}
              aria-label={bi('Background Browser Mode (Zero-Focus Parallel)', 'Trình duyệt chạy nền (Zero-Focus song song)')}
              onClick={handleToggleBrowserBackgroundMode}
              className="sidebar-switch">
              <span className="sidebar-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Browser AI Cursor mode */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('settings.aiCursorSection')}
            </div>
            <span className="stats-chip muted">
              {aiCursorMode === 'fast'
                ? t('settings.aiCursorFast')
                : aiCursorMode === 'normal'
                  ? t('settings.aiCursorNormal')
                  : t('settings.aiCursorOff')}
            </span>
          </div>
          <div
            className="sidebar-segment-group cols-3"
            role="radiogroup"
            aria-label={t('settings.aiCursorSection')}>
            {AI_CURSOR_MODE_OPTIONS.map(option => (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={aiCursorMode === option.mode}
                title={isVi ? option.hintVi : option.hintEn}
                onClick={() => handleAiCursorModeChange(option.mode)}
                className={cn('sidebar-segment-btn', aiCursorMode === option.mode && 'active')}>
                {option.mode === 'fast'
                  ? t('settings.aiCursorFast')
                  : option.mode === 'normal'
                    ? t('settings.aiCursorNormal')
                    : t('settings.aiCursorOff')}
              </button>
            ))}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {activeCursorOption ? (isVi ? activeCursorOption.hintVi : activeCursorOption.hintEn) : ''}
          </p>
        </div>

        {/* Trusted CDP Mouse Input opt-in */}
        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="sidebar-switch-row">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
                {t('settings.trustedCdpTitle')}
              </div>
              <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
                {isFirefox
                  ? bi(
                      'Not supported on Firefox (no debugger API); automatically uses W3C Pointer Events.',
                      'Không hỗ trợ trên Firefox (không có debugger API); tự dùng W3C Pointer Events.',
                    )
                  : bi(
                      'Enable Chrome DevTools Protocol (debugger) to dispatch real isTrusted mouse events on Chromium (attaches only when enabled).',
                      'Bật Chrome DevTools Protocol (debugger) để gửi sự kiện chuột isTrusted thật trên Chromium (chỉ attach khi bật).',
                    )}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              disabled={isFirefox}
              aria-checked={!isFirefox && browserCdpEnabled}
              aria-label={bi('Trusted CDP Mouse Input', 'Chuột thật qua CDP (isTrusted)')}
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
            {serverSaveNote || bi('Local MCP Hub / Proxy', 'MCP Hub / Proxy cục bộ')}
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

      {/* Theme & Language (Auto / English / Tiếng Việt) */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{bi('Theme & Language', 'Giao diện & Ngôn ngữ')}</div>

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

        <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">{t('language.label')}</div>
            <span className="stats-chip muted">{locale === 'vi' ? 'VI' : locale === 'zh-CN' ? 'ZH' : 'EN'}</span>
          </div>
          <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label={t('language.label')}>
            <button
              type="button"
              role="radio"
              aria-checked={preference === 'auto'}
              onClick={() => handleLanguageChange('auto')}
              className={cn('sidebar-segment-btn', preference === 'auto' && 'active')}>
              {t('language.autoShort')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={preference === 'en'}
              onClick={() => handleLanguageChange('en')}
              className={cn('sidebar-segment-btn', preference === 'en' && 'active')}>
              {t('language.en')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={preference === 'vi'}
              onClick={() => handleLanguageChange('vi')}
              className={cn('sidebar-segment-btn', preference === 'vi' && 'active')}>
              {t('language.vi')}
            </button>
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{t('language.hint')}</p>
        </div>
      </div>

      {/* Automation Speed Preset (4 presets: Hyper / Turbo / Balanced / Careful) & Fine-grained Delays */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>{t('settings.delaysSection')}</div>
          <span
            className={cn(
              'stats-chip',
              !isCustomDelays && (activeProfile === 'hyper' || activeProfile === 'turbo') ? 'streaming' : 'muted',
            )}>
            {isCustomDelays
              ? bi('Custom', 'Tuỳ chỉnh')
              : activeSpeedOption
                ? `${activeSpeedOption.label} (${activeSpeedOption.badge})`
                : 'Hyper (<200ms)'}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
            {t('settings.speedSection')}
          </div>
          <div
            className="sidebar-segment-group grid-cols-4"
            role="radiogroup"
            aria-label={t('settings.speedSection')}>
            {SPEED_PRESET_OPTIONS.map(option => {
              const presetLabel =
                option.profile === 'hyper'
                  ? t('settings.speedHyper')
                  : option.profile === 'turbo'
                    ? t('settings.speedTurbo')
                    : option.profile === 'balanced'
                      ? t('settings.speedBalanced')
                      : t('settings.speedCareful');
              return (
                <button
                  key={option.profile}
                  type="button"
                  role="radio"
                  aria-checked={activeProfile === option.profile && !isCustomDelays}
                  title={`${presetLabel} (${option.badge}) — ${isVi ? option.hintVi : option.hintEn}`}
                  onClick={() => handleAutomationProfileChange(option.profile)}
                  className={cn(
                    'sidebar-segment-btn h-auto py-1 px-1 flex flex-col items-center justify-center leading-tight',
                    activeProfile === option.profile && !isCustomDelays && 'active',
                  )}>
                  <span className="text-[11px] font-semibold">{presetLabel}</span>
                  <span className="text-[9.5px] opacity-75 tabular-nums">{option.badge}</span>
                </button>
              );
            })}
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {isCustomDelays
              ? bi(
                  'Using custom delays below — click any preset above to apply it immediately.',
                  'Đang dùng độ trễ tuỳ chỉnh bên dưới — bấm một preset để áp dụng lại nhanh.',
                )
              : activeSpeedOption
                ? isVi
                  ? activeSpeedOption.hintVi
                  : activeSpeedOption.hintEn
                : ''}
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
