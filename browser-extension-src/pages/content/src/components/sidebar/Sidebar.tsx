import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useI18n, setLanguagePreference, type LanguagePreference } from '@extension/shared';
import { useCurrentAdapter } from '@src/hooks/useAdapter';
import { useTheme, useSidebarState, useUserPreferences, useConnectionStatus } from '@src/hooks';
import { useToolStore } from '@src/stores';
import ServerStatus, { AUTO_LAUNCH_VSCODE_KEY, launchVsCodeAndReconnect } from './ServerStatus/ServerStatus';
import ConsentBanner from './ConsentBanner';
import AvailableTools from './AvailableTools/AvailableTools';
import InstructionManager from './Instructions/InstructionManager';
import Settings, {
  BROWSER_BACKGROUND_MODE_KEY,
  DEFAULT_BROWSER_BACKGROUND_MODE,
  SWARM_WINDOW_MODE_KEY,
  DEFAULT_SWARM_WINDOW_MODE,
  normalizeSwarmWindowMode,
  type SwarmWindowMode,
  CHAT_LAYOUT_STORAGE_KEY,
  DEFAULT_CHAT_LAYOUT_MODE,
  normalizeChatLayoutMode,
  type ChatLayoutMode,
  EXECUTION_MODE_EVENT,
  EXECUTION_MODE_KEY,
  DEFAULT_EXECUTION_MODE,
  normalizeExecutionMode,
  readExecutionMode,
  type ExecutionMode,
} from './Settings/Settings';
import { useMcpCommunication } from '@src/hooks/useMcpCommunication';
import { logMessage } from '@src/utils/helpers';
import { eventBus } from '@src/events/event-bus';
import { Typography, Icon, Button } from './ui';
import { cn } from '@src/lib/utils';
import type { UserPreferences } from '@src/types/stores';
import {
  SIDEBAR_DISPLAY_MODE_KEY,
  getSidebarDisplayMode,
  setSidebarDisplayMode,
  type SidebarDisplayMode,
} from '@src/plugins/sidebar.plugin';
import {
  getLiveSessionTelemetry,
  subscribeLiveTelemetry,
  type LiveSessionTelemetry,
} from '@src/services/geTelemetry';

export const FLOATING_ORB_POS_KEY = 'mcp_floating_orb_pos';

interface UsageAccountInfo {
  id: string;
  label: string;
  lastSeenAt: number;
}

interface UsageModelSoftCap {
  fiveHourLimit?: number;
  hourlyLimit?: number;
  dailyLimit?: number;
}

interface UsageRateLimitMark {
  ts: number;
  message: string;
  turnsIn5hAtLimit: number;
}

interface UsageSummaryEvent {
  ts: number;
  accountId?: string;
  accountLabel?: string;
  model: string;
  estInTokens: number;
  estOutTokens: number;
  toolCalls: number;
  toolErrors: number;
  rateLimited: boolean;
}

interface UsageSummaryPayload {
  activeAccountId?: string | null;
  accounts?: Record<string, UsageAccountInfo>;
  events?: UsageSummaryEvent[];
  softCaps?: Record<string, UsageModelSoftCap>;
  softCapsByAccount?: Record<string, Record<string, UsageModelSoftCap>>;
  lastRateLimitByAccountModel?: Record<string, UsageRateLimitMark>;
}

interface SwarmWorkerSummary {
  name?: string;
  role?: string;
  status?: string;
  tabId?: number | null;
  model?: string;
  requestedModel?: string;
  selectedModel?: string;
  chatUrl?: string;
  site?: string;
  windowMode?: string;
  brief?: string;
  livePreview?: string;
  currentActivity?: string;
  lastReportSnippet?: string;
  lastError?: string;
  createdAt?: number;
  updatedAt?: number;
}

interface SwarmStatePayload {
  workers?: SwarmWorkerSummary[] | Record<string, SwarmWorkerSummary>;
  activeCount?: number;
  maxWorkers?: number;
}

const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
const QUICK_AGENT_MODEL_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'Auto' },
  { value: 'Gemini 2.5 Pro', label: 'Gemini 2.5 Pro' },
  { value: 'Gemini 2.5 Flash', label: 'Gemini 2.5 Flash' },
  { value: 'Thinking', label: 'Thinking' },
];

function isSwarmWorkerActive(status?: string): boolean {
  const s = String(status || '').toLowerCase();
  return s === 'spawning' || s === 'working' || s === 'waiting' || s === 'auth_required';
}

function extractWorkerLiveSnippet(worker: SwarmWorkerSummary, maxLen = 110): string {
  const activity = typeof worker.currentActivity === 'string' ? worker.currentActivity.trim() : '';
  if (activity) {
    const compact = activity.replace(/\s+/g, ' ');
    return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
  }
  const rawPreview =
    (typeof worker.livePreview === 'string' && worker.livePreview.trim()) ||
    (typeof worker.lastReportSnippet === 'string' && worker.lastReportSnippet.trim()) ||
    '';
  if (!rawPreview) return '';
  const lines = rawPreview
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const picked = lines.length > 0 ? lines[lines.length - 1] : rawPreview;
  const compact = picked.replace(/\s+/g, ' ');
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function resolveWorkerDisplayModel(worker: SwarmWorkerSummary): string {
  const selected = typeof worker.selectedModel === 'string' ? worker.selectedModel.trim() : '';
  if (selected) return selected;
  const requested = typeof worker.requestedModel === 'string' ? worker.requestedModel.trim() : '';
  if (requested) return requested;
  const fallback = typeof worker.model === 'string' ? worker.model.trim() : '';
  return fallback || 'Auto';
}

function hasValidChatUrl(chatUrl?: string): boolean {
  return typeof chatUrl === 'string' && /^https?:\/\//i.test(chatUrl.trim());
}

function normalizeSwarmWorkerList(payload: SwarmStatePayload | null): SwarmWorkerSummary[] {
  if (!payload || !payload.workers) return [];
  const rawList = Array.isArray(payload.workers)
    ? payload.workers
    : typeof payload.workers === 'object'
      ? Object.values(payload.workers)
      : [];
  return rawList
    .filter((w): w is SwarmWorkerSummary => Boolean(w && typeof w === 'object'))
    .slice()
    .sort((a, b) => {
      const aAct = isSwarmWorkerActive(a.status) ? 1 : 0;
      const bAct = isSwarmWorkerActive(b.status) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      const aTs = Number(a.updatedAt || a.createdAt || 0);
      const bTs = Number(b.updatedAt || b.createdAt || 0);
      return bTs - aTs;
    });
}

function detectCurrentGeminiSite(): 'business' | 'gemini' {
  try {
    const host = typeof window !== 'undefined' ? String(window.location.hostname || '').toLowerCase() : '';
    return host === 'gemini.google.com' ? 'gemini' : 'business';
  } catch {
    return 'business';
  }
}

const DASHBOARD_INITIAL_TAB_KEY = 'mcp_dashboard_initial_tab';
const UI_LANGUAGE_SYNC_KEY = 'mcp_ui_language';
const CHAT_LAYOUT_CYCLE: ChatLayoutMode[] = ['pro-wide', 'ultra-wide', 'native'];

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

type StorageChangeMap = Record<string, { oldValue?: unknown; newValue?: unknown }>;

interface HubHealthSnapshot {
  hasSecurity: boolean;
  authRequired: boolean;
  streamableHttp: boolean;
  blockedOrigins: number;
  blockedAuth: number;
  blockedPaths: number;
  redactedSecrets: number;
  hostMode: 'vscode' | 'daemon' | null;
  platform: string | null;
  arch: string | null;
  activeEditor: string | null;
  browserFamily: string | null;
  version: string | null;
}

const HUB_HEALTH_POLL_MS = 30_000;

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function formatPlatformShort(platform: string | null): string {
  switch (String(platform || '').toLowerCase()) {
    case 'win32':
      return 'Win';
    case 'darwin':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return platform ? platform : '';
  }
}

function formatHostOsPill(health: HubHealthSnapshot | null): string | null {
  if (!health) return null;
  const modeLabel = health.hostMode === 'daemon' ? 'Daemon' : health.hostMode === 'vscode' ? 'VS Code' : '';
  const osLabel = formatPlatformShort(health.platform);
  const parts = [modeLabel, osLabel].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Extracts security + host/OS/editor/browser metadata from a `mcp:get-hub-health` reply. */
function parseHubHealth(res: unknown): HubHealthSnapshot | null {
  if (!res || typeof res !== 'object') return null;
  const reply = res as { ok?: unknown; health?: unknown };
  if (reply.ok !== true || !reply.health || typeof reply.health !== 'object') return null;
  const health = reply.health as Record<string, unknown>;
  const security = health.security && typeof health.security === 'object' ? (health.security as Record<string, unknown>) : null;
  const hostMode = health.hostMode === 'daemon' || health.hostMode === 'vscode' ? health.hostMode : null;
  const platform = typeof health.platform === 'string' && health.platform ? health.platform : null;
  const hasSecurity = Boolean(security || health.authRequired !== undefined);
  if (!hasSecurity && !hostMode && !platform) return null;
  return {
    hasSecurity,
    authRequired: health.authRequired === true,
    streamableHttp: health.streamableHttp === true,
    blockedOrigins: toCount(security?.blockedOrigins),
    blockedAuth: toCount(security?.blockedAuth),
    blockedPaths: toCount(security?.blockedPaths),
    redactedSecrets: toCount(security?.redactedSecrets),
    hostMode,
    platform,
    arch: typeof health.arch === 'string' && health.arch ? health.arch : null,
    activeEditor: typeof health.activeEditor === 'string' && health.activeEditor ? health.activeEditor : null,
    browserFamily: typeof health.browserFamily === 'string' && health.browserFamily ? health.browserFamily : null,
    version: typeof health.version === 'string' && health.version ? health.version : null,
  };
}

const EXECUTION_MODE_CHIP: Record<
  ExecutionMode,
  { labelEn: string; labelVi: string; titleEn: string; titleVi: string }
> = {
  'safe-auto': {
    labelEn: 'Safe Auto',
    labelVi: 'Safe Auto',
    titleEn: 'Safe Auto: auto-run read tools, ask approval + Diff for write / shell tools',
    titleVi: 'Safe Auto: tự chạy tool đọc, hỏi duyệt + Diff cho tool ghi / chạy lệnh',
  },
  manual: {
    labelEn: 'Manual',
    labelVi: 'Thủ công',
    titleEn: 'Manual: ask approval before every tool',
    titleVi: 'Thủ công: hỏi duyệt trước mọi tool',
  },
  'full-auto': {
    labelEn: 'YOLO',
    labelVi: 'YOLO',
    titleEn: 'Full Auto: auto-run ALL tools including write / delete / shell commands',
    titleVi: 'Full Auto: tự chạy tất cả tool, kể cả ghi / xoá / chạy lệnh',
  },
};

const CHAT_LAYOUT_CHIP: Record<
  ChatLayoutMode,
  { shortLabel: string; fullLabel: string; hintEn: string; hintVi: string }
> = {
  'pro-wide': {
    shortLabel: 'Pro Wide',
    fullLabel: 'Pro Wide (1120px)',
    hintEn: 'Widened 1120px chat column on Gemini & Gemini Business',
    hintVi: 'Khung chat rộng 1120px trên Gemini & Gemini Business',
  },
  'ultra-wide': {
    shortLabel: 'Ultra',
    fullLabel: 'Ultra Wide (1440px)',
    hintEn: 'Maximum 1440px ultrawide chat column on Gemini & Gemini Business',
    hintVi: 'Khung chat siêu rộng 1440px trên Gemini & Gemini Business',
  },
  native: {
    shortLabel: 'Native',
    fullLabel: 'Native',
    hintEn: 'Original Google Gemini layout (no CSS override)',
    hintVi: 'Bố cục gốc Google Gemini (không can thiệp CSS)',
  },
};

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatTtft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '--';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

const ORB_SIZE = 44;
const EDGE_PAD = 12;
const PANEL_GAP = 10;
const DRAG_THRESHOLD_PX = 5;
const AUTO_LAUNCH_VSCODE_COOLDOWN_MS = 10_000;

type Theme = 'light' | 'dark' | 'system';
const THEME_CYCLE: Theme[] = ['light', 'dark', 'system'];

interface OrbPos {
  x: number;
  y: number;
}

interface StoredOrbPct {
  xPct: number;
  yPct: number;
}

interface PanelPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  transformOrigin: string;
}

function clampOrbPosition(x: number, y: number, vw: number, vh: number): OrbPos {
  const maxX = Math.max(EDGE_PAD, vw - ORB_SIZE - EDGE_PAD);
  const maxY = Math.max(EDGE_PAD, vh - ORB_SIZE - EDGE_PAD);
  return {
    x: Math.round(Math.min(Math.max(EDGE_PAD, x), maxX)),
    y: Math.round(Math.min(Math.max(EDGE_PAD, y), maxY)),
  };
}

function getDefaultOrbPosition(vw: number, vh: number): OrbPos {
  return clampOrbPosition(vw - 60, vh - 104, vw, vh);
}

function orbPosToPct(pos: OrbPos, vw: number, vh: number): StoredOrbPct {
  const rangeX = Math.max(1, vw - ORB_SIZE - EDGE_PAD * 2);
  const rangeY = Math.max(1, vh - ORB_SIZE - EDGE_PAD * 2);
  return {
    xPct: Math.min(1, Math.max(0, (pos.x - EDGE_PAD) / rangeX)),
    yPct: Math.min(1, Math.max(0, (pos.y - EDGE_PAD) / rangeY)),
  };
}

function pctToOrbPos(pct: StoredOrbPct, vw: number, vh: number): OrbPos {
  const rangeX = Math.max(0, vw - ORB_SIZE - EDGE_PAD * 2);
  const rangeY = Math.max(0, vh - ORB_SIZE - EDGE_PAD * 2);
  const xPct = Number.isFinite(pct.xPct) ? Math.min(1, Math.max(0, pct.xPct)) : 1;
  const yPct = Number.isFinite(pct.yPct) ? Math.min(1, Math.max(0, pct.yPct)) : 1;
  return clampOrbPosition(EDGE_PAD + xPct * rangeX, EDGE_PAD + yPct * rangeY, vw, vh);
}

export function computePanelPosition(
  orbX: number,
  orbY: number,
  panelW: number,
  maxPanelH: number,
  vw: number,
  vh: number,
): PanelPosition {
  const width = Math.min(panelW, Math.max(240, vw - EDGE_PAD * 2));
  const cappedMaxH = Math.min(maxPanelH, Math.max(220, vh - 84));

  const orbCenterX = orbX + ORB_SIZE / 2;
  const alignRight = orbCenterX >= vw / 2;
  const rawLeft = alignRight ? orbX + ORB_SIZE - width : orbX;
  const left = Math.round(Math.min(Math.max(EDGE_PAD, rawLeft), Math.max(EDGE_PAD, vw - width - EDGE_PAD)));

  const spaceAbove = orbY - PANEL_GAP - EDGE_PAD;
  const spaceBelow = vh - (orbY + ORB_SIZE + PANEL_GAP) - EDGE_PAD;
  const orbCenterY = orbY + ORB_SIZE / 2;
  const preferAbove = orbCenterY >= vh / 2 ? spaceAbove >= 200 || spaceAbove >= spaceBelow : spaceBelow < 200 && spaceAbove > spaceBelow;

  if (preferAbove && spaceAbove >= 160) {
    const bottom = Math.round(Math.max(EDGE_PAD, vh - (orbY - PANEL_GAP)));
    const maxHeight = Math.round(Math.min(cappedMaxH, Math.max(180, spaceAbove)));
    return {
      left,
      bottom,
      width,
      maxHeight,
      transformOrigin: alignRight ? 'bottom right' : 'bottom left',
    };
  }

  if (spaceBelow >= 160) {
    const top = Math.round(Math.min(Math.max(EDGE_PAD, orbY + ORB_SIZE + PANEL_GAP), Math.max(EDGE_PAD, vh - 180 - EDGE_PAD)));
    const maxHeight = Math.round(Math.min(cappedMaxH, Math.max(180, vh - top - EDGE_PAD)));
    return {
      left,
      top,
      width,
      maxHeight,
      transformOrigin: alignRight ? 'top right' : 'top left',
    };
  }

  return {
    left,
    top: EDGE_PAD,
    width,
    maxHeight: Math.round(Math.max(180, vh - EDGE_PAD * 2)),
    transformOrigin: alignRight ? 'top right' : 'top left',
  };
}

interface SidebarProps {
  initialPreferences?: UserPreferences | null;
}

const Sidebar: React.FC<SidebarProps> = ({ initialPreferences }) => {
  const { t, locale } = useI18n();
  const isVi = locale === 'vi';
  const bi = useCallback((enText: string, viText: string) => (isVi ? viText : enText), [isVi]);
  const extVersion = useMemo(() => getExtensionVersion(), []);
  const componentId = useRef(`sidebar-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`);
  logMessage(
    `[Sidebar] Component initializing with preferences: ${initialPreferences ? 'loaded' : 'null'} (ID: ${componentId.current})`,
  );

  const currentAdapter = useCurrentAdapter();

  const adapter = useMemo(
    () => ({
      insertTextIntoInput: (text: string) => currentAdapter.insertText(text),
      triggerSubmission: () => currentAdapter.submitForm(),
      supportsFileUpload: () => currentAdapter.hasCapability('file-attachment'),
      attachFile: (file: File) => currentAdapter.attachFile(file),
      name: currentAdapter.activeAdapterName || 'Unknown',
      isReady: currentAdapter.isReady,
      status: currentAdapter.status,
      capabilities: currentAdapter.capabilities,
    }),
    [currentAdapter],
  );

  // Preserve all core Zustand hooks
  const { theme, setTheme } = useTheme();
  const { isVisible: sidebarVisible, setSidebarVisibility } = useSidebarState();
  const { preferences } = useUserPreferences();
  const { status: connectionStatus } = useConnectionStatus();
  const enabledToolsCount = useToolStore(
    state => state.availableTools.filter(tool => state.enabledTools.has(tool.name)).length,
  );
  const totalToolsCount = useToolStore(state => state.availableTools.length);

  const [initializationError, setInitializationError] = useState<string | null>(null);
  const [extensionContextInvalid, setExtensionContextInvalid] = useState<boolean>(false);

  // Safe MCP communication hook with graceful error capture
  let communicationMethods: ReturnType<typeof useMcpCommunication> | null = null;
  let hookContextInvalidated = false;
  try {
    communicationMethods = useMcpCommunication();
  } catch (error) {
    if (error instanceof Error && error.message.includes('Extension context invalidated')) {
      hookContextInvalidated = true;
      logMessage('[Sidebar] Extension context invalidated during hook initialization');
    } else {
      logMessage(
        `[Sidebar] Unexpected error in useMcpCommunication: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  useEffect(() => {
    if (hookContextInvalidated) {
      setExtensionContextInvalid(true);
      setInitializationError('Extension was reloaded. Please refresh the page to restore functionality.');
    }
  }, [hookContextInvalidated]);

  const serverStatus = connectionStatus || communicationMethods?.serverStatus || 'disconnected';
  const availableTools = communicationMethods?.availableTools || [];
  const sendMessage = communicationMethods?.sendMessage || (async () => 'Communication not available');
  const refreshTools = communicationMethods?.refreshTools || (async () => []);
  const forceReconnect = communicationMethods?.forceReconnect || (async () => false);

  // Local UI state
  const [activeTab, setActiveTab] = useState<'availableTools' | 'instructions' | 'stats' | 'settings'>('availableTools');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isReconnectingHeader, setIsReconnectingHeader] = useState(false);
  const [showServerDrawer, setShowServerDrawer] = useState(false);
  const [displayMode, setDisplayModeState] = useState<SidebarDisplayMode>('on-click');
  const [chatLayoutMode, setChatLayoutMode] = useState<ChatLayoutMode>(DEFAULT_CHAT_LAYOUT_MODE);
  const [autoLaunchVsCode, setAutoLaunchVsCode] = useState<boolean>(false);
  const lastAutoLaunchAtRef = useRef<number>(0);

  // Live session telemetry + today's usage summary + Swarm New-Chat Agents
  const [liveTelemetry, setLiveTelemetry] = useState<LiveSessionTelemetry>(() => getLiveSessionTelemetry());
  const [usageSummary, setUsageSummary] = useState<UsageSummaryPayload | null>(null);
  const [swarmWorkers, setSwarmWorkers] = useState<SwarmWorkerSummary[]>([]);
  const [activeSwarmWorkers, setActiveSwarmWorkers] = useState<number>(0);
  const [totalSwarmWorkers, setTotalSwarmWorkers] = useState<number>(0);
  const [quickAgentModel, setQuickAgentModel] = useState<string>('');
  const [quickAgentBrief, setQuickAgentBrief] = useState<string>('');
  const [isSpawningQuickAgent, setIsSpawningQuickAgent] = useState<boolean>(false);
  const [quickAgentFeedback, setQuickAgentFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [swarmWindowMode, setSwarmWindowMode] = useState<SwarmWindowMode>(DEFAULT_SWARM_WINDOW_MODE);
  const [browserBackgroundMode, setBrowserBackgroundMode] = useState<boolean>(DEFAULT_BROWSER_BACKGROUND_MODE);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(DEFAULT_EXECUTION_MODE);
  const [hubHealth, setHubHealth] = useState<HubHealthSnapshot | null>(null);

  // Viewport & Draggable Floating Orb position state
  const [viewport, setViewport] = useState(() => ({
    vw: typeof window !== 'undefined' ? window.innerWidth : 1280,
    vh: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const [orbPos, setOrbPos] = useState<OrbPos>(() =>
    getDefaultOrbPosition(
      typeof window !== 'undefined' ? window.innerWidth : 1280,
      typeof window !== 'undefined' ? window.innerHeight : 800,
    ),
  );
  const [isDragging, setIsDragging] = useState(false);
  const storedPctRef = useRef<StoredOrbPct | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    moved: boolean;
    source: 'orb' | 'header';
  } | null>(null);

  // Load persisted Floating Orb position & sync across tabs / Settings reset
  useEffect(() => {
    let mounted = true;
    const browserApi = getBrowserApi();

    const loadOrbPos = async () => {
      try {
        if (browserApi?.storage?.local) {
          const result = await browserApi.storage.local.get(FLOATING_ORB_POS_KEY);
          const stored = result?.[FLOATING_ORB_POS_KEY] as StoredOrbPct | undefined;
          if (mounted && stored && typeof stored.xPct === 'number' && typeof stored.yPct === 'number') {
            storedPctRef.current = stored;
            setOrbPos(pctToOrbPos(stored, window.innerWidth, window.innerHeight));
          }
        }
      } catch {
        // Fallback to default bottom-right position
      }
    };

    void loadOrbPos();

    const handleResetEvent = () => {
      storedPctRef.current = null;
      setOrbPos(getDefaultOrbPosition(window.innerWidth, window.innerHeight));
    };
    window.addEventListener('mcp:reset-orb-position', handleResetEvent);

    let removeStorageListener: (() => void) | null = null;
    if (browserApi?.storage?.onChanged) {
      const onStorageChanged = (changes: StorageChangeMap, areaName: string) => {
        if (areaName !== 'local') return;
        if (changes[FLOATING_ORB_POS_KEY]) {
          const next = changes[FLOATING_ORB_POS_KEY].newValue as StoredOrbPct | undefined;
          if (!next || typeof next.xPct !== 'number' || typeof next.yPct !== 'number') {
            storedPctRef.current = null;
            setOrbPos(getDefaultOrbPosition(window.innerWidth, window.innerHeight));
          } else {
            storedPctRef.current = next;
            setOrbPos(pctToOrbPos(next, window.innerWidth, window.innerHeight));
          }
        }
      };
      browserApi.storage.onChanged.addListener(onStorageChanged);
      removeStorageListener = () => {
        try {
          browserApi.storage.onChanged.removeListener(onStorageChanged);
        } catch {
          // ignore invalidated context
        }
      };
    }

    return () => {
      mounted = false;
      window.removeEventListener('mcp:reset-orb-position', handleResetEvent);
      removeStorageListener?.();
    };
  }, []);

  // Keep Orb & Panel strictly clamped inside viewport on window resize (e.g. narrow Edge App Mode)
  useEffect(() => {
    const handleWindowResize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setViewport({ vw, vh });
      setOrbPos(() => {
        if (storedPctRef.current) {
          return pctToOrbPos(storedPctRef.current, vw, vh);
        }
        return getDefaultOrbPosition(vw, vh);
      });
    };

    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, []);

  // Sync display mode ('on-click' default vs 'always'), Pro Chat Layout, & auto-launch VS Code flag with extension storage
  useEffect(() => {
    let mounted = true;
    const browserApi = getBrowserApi();
    void getSidebarDisplayMode().then(mode => {
      if (mounted) setDisplayModeState(mode);
    });

    const loadSidebarFlags = async () => {
      try {
        if (browserApi?.storage?.local) {
          const result = await browserApi.storage.local.get([AUTO_LAUNCH_VSCODE_KEY, CHAT_LAYOUT_STORAGE_KEY]);
          if (mounted) {
            setAutoLaunchVsCode(result?.[AUTO_LAUNCH_VSCODE_KEY] === true);
            setChatLayoutMode(normalizeChatLayoutMode(result?.[CHAT_LAYOUT_STORAGE_KEY]));
          }
        }
      } catch {
        // retain defaults
      }
    };
    void loadSidebarFlags();

    if (browserApi?.storage?.onChanged) {
      const handleStorageChanged = (changes: StorageChangeMap, areaName: string) => {
        if (areaName !== 'local') return;
        if (changes[SIDEBAR_DISPLAY_MODE_KEY]) {
          const nextMode: SidebarDisplayMode =
            changes[SIDEBAR_DISPLAY_MODE_KEY].newValue === 'always' ? 'always' : 'on-click';
          setDisplayModeState(nextMode);
        }
        if (changes[AUTO_LAUNCH_VSCODE_KEY]) {
          setAutoLaunchVsCode(changes[AUTO_LAUNCH_VSCODE_KEY].newValue === true);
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
  }, []);

  // Event bus integration for connection and context lifecycle
  useEffect(() => {
    const unsubs: Array<() => void> = [];

    unsubs.push(
      eventBus.on('connection:status-changed', data => {
        if (data.status === 'connected') {
          refreshTools(true).catch(err => {
            logMessage(`[Sidebar] Failed to refresh tools after connection: ${err}`);
          });
        }
      }),
    );

    unsubs.push(
      eventBus.on('context:bridge-invalidated', () => {
        setExtensionContextInvalid(true);
        setInitializationError('Extension was reloaded. Please refresh the page to restore functionality.');
      }),
    );

    unsubs.push(
      eventBus.on('context:bridge-restored', () => {
        setExtensionContextInvalid(false);
        setInitializationError(prev => (prev?.includes('Extension was reloaded') ? null : prev));
        forceReconnect().catch(() => undefined);
      }),
    );

    return () => {
      unsubs.forEach(fn => fn());
    };
  }, [refreshTools, forceReconnect]);

  // Initial tool loading when mounted with an active connection
  useEffect(() => {
    const loadInitialTools = async () => {
      if (serverStatus === 'connected' && availableTools.length === 0) {
        try {
          await refreshTools(true);
        } catch (error) {
          logMessage(`[Sidebar] Failed to load initial tools: ${error}`);
        }
      }
    };

    const timeoutId = setTimeout(loadInitialTools, 800);
    return () => clearTimeout(timeoutId);
  }, [serverStatus, availableTools.length, refreshTools]);

  // Theme application on #mcp-sidebar-shadow-host
  const waitForSidebarManager = useCallback(async (maxRetries = 8, baseDelay = 50): Promise<any> => {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const sidebarManager = (window as any).activeSidebarManager;
      if (sidebarManager) return sidebarManager;
      await new Promise(resolve => setTimeout(resolve, baseDelay * Math.pow(2, attempt)));
    }
    return null;
  }, []);

  const applyTheme = useCallback(
    async (selectedTheme: Theme) => {
      const sidebarManager = await waitForSidebarManager(5, 50);
      if (!sidebarManager) return;
      try {
        sidebarManager.applyThemeClass(selectedTheme);
      } catch (error) {
        logMessage(`[Sidebar] Theme application error: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [waitForSidebarManager],
  );

  useEffect(() => {
    void applyTheme(theme);
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      if (theme === 'system') {
        void applyTheme('system');
      }
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [theme, applyTheme]);

  // Ensure legacy push-mode page squeeze is always off in floating mode
  useEffect(() => {
    void waitForSidebarManager(4, 50).then(manager => {
      if (manager && typeof manager.setPushContentMode === 'function') {
        manager.setPushContentMode(false);
      }
    });
  }, [waitForSidebarManager]);

  // Toggle compact floating panel open/closed cleanly, syncing plugin + manager + store
  const setFloatingPanelOpen = useCallback(
    (open: boolean) => {
      const plugin = (window as any).activeSidebarPlugin;
      const manager = (window as any).activeSidebarManager;
      if (plugin && typeof plugin.showSidebar === 'function' && typeof plugin.hideSidebar === 'function') {
        if (open) {
          void plugin.showSidebar(true);
        } else {
          plugin.hideSidebar();
        }
      } else if (manager && typeof manager.show === 'function' && typeof manager.hide === 'function') {
        if (open) {
          void manager.show(true);
        } else {
          manager.hide();
        }
      } else {
        setSidebarVisibility(open, 'floating-orb-toggle');
      }
    },
    [setSidebarVisibility],
  );

  // Press Escape to collapse floating panel back to Orb
  useEffect(() => {
    if (!sidebarVisible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFloatingPanelOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sidebarVisible, setFloatingPanelOpen]);

  // Subscribe to live client-side session telemetry
  useEffect(() => {
    setLiveTelemetry(getLiveSessionTelemetry());
    return subscribeLiveTelemetry(next => {
      setLiveTelemetry(next);
    });
  }, []);

  const fetchSwarmWorkers = useCallback(async () => {
    const browserApi = getBrowserApi();
    if (!browserApi?.runtime?.sendMessage) return;
    try {
      let swarmRes = await Promise.resolve(
        browserApi.runtime.sendMessage({ type: 'mcp:get-swarm-dashboard-state' }),
      ).catch(() => null);
      if (!swarmRes?.ok) {
        swarmRes = await Promise.resolve(browserApi.runtime.sendMessage({ type: 'mcp:swarm-get-state' })).catch(
          () => null,
        );
      }
      const swarmData = (swarmRes?.data ?? swarmRes) as SwarmStatePayload | null;
      const list = normalizeSwarmWorkerList(swarmData);
      const active =
        typeof swarmData?.activeCount === 'number' && Number.isFinite(swarmData.activeCount)
          ? Math.max(0, swarmData.activeCount)
          : list.filter(w => isSwarmWorkerActive(w.status)).length;
      setSwarmWorkers(list);
      setActiveSwarmWorkers(active);
      setTotalSwarmWorkers(list.length);
    } catch {
      // ignore invalidated context
    }
  }, []);

  // Sync v0.9.0 background browser mode, New-Chat Agent window mode & live Swarm state changes
  useEffect(() => {
    let mounted = true;
    const browserApi = getBrowserApi();
    if (browserApi?.storage?.local) {
      void Promise.resolve(
        browserApi.storage.local.get([BROWSER_BACKGROUND_MODE_KEY, SWARM_WINDOW_MODE_KEY]),
      )
        .then((res: Record<string, unknown> | undefined) => {
          if (!mounted) return;
          setBrowserBackgroundMode(res?.[BROWSER_BACKGROUND_MODE_KEY] !== false);
          setSwarmWindowMode(normalizeSwarmWindowMode(res?.[SWARM_WINDOW_MODE_KEY]));
        })
        .catch(() => undefined);
    }
    if (!browserApi?.storage?.onChanged) {
      return () => {
        mounted = false;
      };
    }
    const onSwarmStorageChanged = (changes: StorageChangeMap, areaName: string) => {
      if (areaName !== 'local') return;
      if (changes[BROWSER_BACKGROUND_MODE_KEY]) {
        setBrowserBackgroundMode(changes[BROWSER_BACKGROUND_MODE_KEY].newValue !== false);
      }
      if (changes[SWARM_WINDOW_MODE_KEY]) {
        setSwarmWindowMode(normalizeSwarmWindowMode(changes[SWARM_WINDOW_MODE_KEY].newValue));
      }
      if (changes[SWARM_STORAGE_KEY]) {
        void fetchSwarmWorkers();
      }
    };
    browserApi.storage.onChanged.addListener(onSwarmStorageChanged);
    return () => {
      mounted = false;
      try {
        browserApi.storage.onChanged.removeListener(onSwarmStorageChanged);
      } catch {
        // ignore invalidated context
      }
    };
  }, [fetchSwarmWorkers]);

  // Poll today's usage summary & Swarm New-Chat Agents when panel is open
  useEffect(() => {
    if (!sidebarVisible) return;
    let mounted = true;

    const loadStatsData = async () => {
      const browserApi = getBrowserApi();
      if (!browserApi?.runtime?.sendMessage) return;
      try {
        const tasks: Array<Promise<any>> = [fetchSwarmWorkers()];
        if (activeTab === 'stats') {
          tasks.push(
            Promise.resolve(browserApi.runtime.sendMessage({ type: 'mcp:usage-get-summary' }))
              .then(usageRes => {
                if (mounted && usageRes?.ok && usageRes.data) {
                  setUsageSummary(usageRes.data as UsageSummaryPayload);
                }
              })
              .catch(() => undefined),
          );
        }
        await Promise.all(tasks);
      } catch {
        // ignore invalidated context
      }
    };

    void loadStatsData();
    const intervalId = setInterval(() => {
      void loadStatsData();
    }, activeTab === 'stats' ? 6000 : 12000);

    return () => {
      mounted = false;
      clearInterval(intervalId);
    };
  }, [sidebarVisible, activeTab, fetchSwarmWorkers]);

  const handleOpenAgentChat = useCallback(
    async (workerName: string) => {
      if (!workerName) return;
      const browserApi = getBrowserApi();
      if (!browserApi?.runtime?.sendMessage) return;
      try {
        const res = await Promise.resolve(
          browserApi.runtime.sendMessage({ type: 'mcp:swarm-open-chat', name: workerName }),
        );
        if (!res?.ok) {
          setQuickAgentFeedback({
            tone: 'error',
            text:
              typeof res?.error === 'string' && res.error
                ? res.error
                : bi('Unable to open agent chat', 'Không thể mở cuộc trò chuyện của agent'),
          });
        } else {
          setQuickAgentFeedback(null);
        }
      } catch (err) {
        setQuickAgentFeedback({
          tone: 'error',
          text: err instanceof Error ? err.message : bi('Unable to open agent chat', 'Không thể mở cuộc trò chuyện'),
        });
      }
    },
    [bi],
  );

  const handleQuickSpawnAgent = useCallback(async () => {
    const trimmed = quickAgentBrief.trim();
    if (!trimmed || isSpawningQuickAgent) return;
    const browserApi = getBrowserApi();
    if (!browserApi?.runtime?.sendMessage) return;

    setIsSpawningQuickAgent(true);
    setQuickAgentFeedback(null);
    try {
      const targetSite = detectCurrentGeminiSite();
      const stamp = Date.now().toString(36).slice(-4);
      const sharedModel = quickAgentModel.trim();
      const rawLines = trimmed
        .split(/\r?\n+/)
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 4);

      const workers = rawLines.map((line, idx) => {
        const parts = line.split('|');
        if (parts.length >= 3 && parts[0].trim() && parts.slice(2).join('|').trim()) {
          const lineRole = parts[0].trim();
          const rawLineModel = parts[1].trim();
          const lineModel =
            rawLineModel && rawLineModel.toLowerCase() !== 'auto' ? rawLineModel : sharedModel;
          const lineBrief = parts.slice(2).join('|').trim();
          return {
            name: `agent-${stamp}-${idx + 1}`,
            role: lineRole,
            brief: lineBrief,
            site: targetSite,
            ...(lineModel ? { model: lineModel } : {}),
          };
        }
        return {
          name: `agent-${stamp}-${idx + 1}`,
          role: rawLines.length > 1 ? `agent-${idx + 1}` : 'helper',
          brief: line,
          site: targetSite,
          ...(sharedModel ? { model: sharedModel } : {}),
        };
      });

      const res = await Promise.resolve(
        browserApi.runtime.sendMessage({
          type: 'mcp:swarm-spawn-tabs',
          workers,
          windowMode: swarmWindowMode,
          targetSite,
          ...(sharedModel ? { model: sharedModel } : {}),
        }),
      );

      if (res && res.ok !== false && res.isError !== true) {
        setQuickAgentBrief('');
        setQuickAgentFeedback({
          tone: 'ok',
          text: bi(
            `Spawned ${workers.length} New-Chat Agent${workers.length > 1 ? 's' : ''} (${sharedModel || 'Auto'})`,
            `Đã mở ${workers.length} New-Chat Agent (${sharedModel || 'Auto'})`,
          ),
        });
        void fetchSwarmWorkers();
      } else {
        setQuickAgentFeedback({
          tone: 'error',
          text:
            typeof res?.error === 'string' && res.error
              ? res.error
              : bi('Failed to spawn New-Chat Agent', 'Không thể khởi chạy New-Chat Agent'),
        });
      }
    } catch (err) {
      setQuickAgentFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : bi('Failed to spawn New-Chat Agent', 'Lỗi khởi chạy Agent'),
      });
    } finally {
      setIsSpawningQuickAgent(false);
    }
  }, [quickAgentBrief, isSpawningQuickAgent, quickAgentModel, swarmWindowMode, bi, fetchSwarmWorkers]);

  const handleOpenDashboard = useCallback((initialTab?: 'overview' | 'logs' | 'servers' | 'swarm') => {
    try {
      const browserApi = getBrowserApi();
      if (initialTab && browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [DASHBOARD_INITIAL_TAB_KEY]: initialTab });
      }
      if (browserApi?.runtime?.sendMessage) {
        void browserApi.runtime.sendMessage(
          initialTab ? { type: 'mcp:open-dashboard', tab: initialTab } : { type: 'mcp:open-dashboard' },
        );
      }
    } catch {
      // ignore invalidated context
    }
  }, []);

  // Execution mode chip: storage is the source of truth, the window event gives same-tab updates instantly.
  useEffect(() => {
    let mounted = true;
    const browserApi = getBrowserApi();
    void readExecutionMode().then(mode => {
      if (mounted) setExecutionMode(mode);
    });

    const onModeEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: unknown }>).detail;
      setExecutionMode(normalizeExecutionMode(detail?.mode));
    };
    window.addEventListener(EXECUTION_MODE_EVENT, onModeEvent);

    let removeStorageListener: (() => void) | null = null;
    if (browserApi?.storage?.onChanged) {
      const onStorageChanged = (changes: StorageChangeMap, areaName: string) => {
        if (areaName === 'local' && changes[EXECUTION_MODE_KEY]) {
          setExecutionMode(normalizeExecutionMode(changes[EXECUTION_MODE_KEY].newValue));
        }
      };
      browserApi.storage.onChanged.addListener(onStorageChanged);
      removeStorageListener = () => {
        try {
          browserApi.storage.onChanged.removeListener(onStorageChanged);
        } catch {
          // ignore invalidated context
        }
      };
    }

    return () => {
      mounted = false;
      window.removeEventListener(EXECUTION_MODE_EVENT, onModeEvent);
      removeStorageListener?.();
    };
  }, []);

  // Hub health + hostMode/OS/security shield: poll only while the panel is open and the Hub is connected.
  useEffect(() => {
    if (!sidebarVisible || serverStatus !== 'connected') {
      if (serverStatus !== 'connected') setHubHealth(null);
      return;
    }
    let mounted = true;
    const loadHubHealth = async () => {
      const browserApi = getBrowserApi();
      if (!browserApi?.runtime?.sendMessage) return;
      try {
        const res = await browserApi.runtime.sendMessage({ type: 'mcp:get-hub-health' });
        if (mounted) setHubHealth(parseHubHealth(res));
      } catch {
        if (mounted) setHubHealth(null);
      }
    };
    void loadHubHealth();
    const intervalId = setInterval(() => void loadHubHealth(), HUB_HEALTH_POLL_MS);
    return () => {
      mounted = false;
      clearInterval(intervalId);
    };
  }, [sidebarVisible, serverStatus]);

  const activeAccountId = useMemo(() => {
    const liveId = liveTelemetry.accountId;
    if (liveId && liveId !== 'default') return liveId;
    if (usageSummary?.activeAccountId) return usageSummary.activeAccountId;
    return liveId || null;
  }, [liveTelemetry.accountId, usageSummary?.activeAccountId]);

  const activeAccountLabel = useMemo(() => {
    const liveLabel = liveTelemetry.accountLabel;
    if (liveLabel && liveLabel !== 'Current Account') return liveLabel;
    if (activeAccountId && usageSummary?.accounts?.[activeAccountId]?.label) {
      return usageSummary.accounts[activeAccountId].label;
    }
    return liveLabel || bi('Current account', 'Tài khoản hiện tại');
  }, [liveTelemetry.accountLabel, activeAccountId, usageSummary?.accounts, bi]);

  const accountUsageStats = useMemo(() => {
    const events = usageSummary?.events;
    if (!activeAccountId || !Array.isArray(events) || events.length === 0) {
      return {
        totalTurns5h: 0,
        totalTurnsToday: 0,
        totalTokensToday: 0,
        byModel: [] as Array<{
          model: string;
          turns5h: number;
          turnsToday: number;
          tokensToday: number;
          effectiveLimit5h: number | null;
          limitSource: 'cap' | 'observed' | null;
          percent5h: number | null;
        }>,
      };
    }

    const now = Date.now();
    const cutoff5h = now - 5 * 3600 * 1000;
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const cutoffToday = startOfToday.getTime();

    const map = new Map<string, { turns5h: number; turnsToday: number; tokensToday: number }>();
    let totalTurns5h = 0;
    let totalTurnsToday = 0;
    let totalTokensToday = 0;

    for (const ev of events) {
      if (!ev || typeof ev.ts !== 'number') continue;
      // Strictly isolate to the currently signed-in account — NEVER sum across accounts.
      if ((ev.accountId || 'legacy') !== activeAccountId) continue;
      const in5h = ev.ts >= cutoff5h;
      const inToday = ev.ts >= cutoffToday;
      if (!in5h && !inToday) continue;

      const modelName = ev.model || 'Auto';
      const tokens = Math.max(0, Number(ev.estInTokens || 0)) + Math.max(0, Number(ev.estOutTokens || 0));
      const cur = map.get(modelName) ?? { turns5h: 0, turnsToday: 0, tokensToday: 0 };
      if (in5h) {
        cur.turns5h += 1;
        totalTurns5h += 1;
      }
      if (inToday) {
        cur.turnsToday += 1;
        cur.tokensToday += tokens;
        totalTurnsToday += 1;
        totalTokensToday += tokens;
      }
      map.set(modelName, cur);
    }

    const accountCaps = usageSummary?.softCapsByAccount?.[activeAccountId] ?? {};
    const rlByAccModel = usageSummary?.lastRateLimitByAccountModel ?? {};

    const byModel = Array.from(map.entries())
      .map(([model, vals]) => {
        const capVal = accountCaps[model]?.fiveHourLimit;
        const rlVal = rlByAccModel[`${activeAccountId}::${model}`]?.turnsIn5hAtLimit;
        let effectiveLimit5h: number | null = null;
        let limitSource: 'cap' | 'observed' | null = null;
        if (typeof capVal === 'number' && Number.isFinite(capVal) && capVal > 0) {
          effectiveLimit5h = capVal;
          limitSource = 'cap';
        } else if (typeof rlVal === 'number' && Number.isFinite(rlVal) && rlVal > 0) {
          effectiveLimit5h = rlVal;
          limitSource = 'observed';
        }
        const percent5h =
          effectiveLimit5h !== null ? Math.min(100, Math.round((vals.turns5h / effectiveLimit5h) * 100)) : null;
        return { model, ...vals, effectiveLimit5h, limitSource, percent5h };
      })
      .sort((a, b) => b.turns5h - a.turns5h || b.turnsToday - a.turnsToday || b.tokensToday - a.tokensToday)
      .slice(0, 4);

    return { totalTurns5h, totalTurnsToday, totalTokensToday, byModel };
  }, [usageSummary, activeAccountId]);

  // Persist orb position to extension local storage after a drag
  const persistOrbPos = useCallback((pos: OrbPos) => {
    const pct = orbPosToPct(pos, window.innerWidth, window.innerHeight);
    storedPctRef.current = pct;
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [FLOATING_ORB_POS_KEY]: pct });
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  // Shared Pointer Events drag handlers for Orb and Panel Header
  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>, source: 'orb' | 'header') => {
      if (e.button !== 0) return;
      if (source === 'header') {
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest('button, a, input, select')) return;
      }
      dragRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originX: orbPos.x,
        originY: orbPos.y,
        moved: false,
        source,
      };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore if pointer capture unavailable
      }
    },
    [orbPos.x, orbPos.y],
  );

  const moveDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      drag.moved = true;
      setIsDragging(true);
    }
    if (drag.moved) {
      const next = clampOrbPosition(drag.originX + dx, drag.originY + dy, window.innerWidth, window.innerHeight);
      setOrbPos(next);
    }
  }, []);

  const cancelDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    setIsDragging(false);
  }, []);

  const handleLaunchVsCode = useCallback(() => {
    lastAutoLaunchAtRef.current = Date.now();
    launchVsCodeAndReconnect(forceReconnect, () => {
      void refreshTools(true).catch(() => undefined);
    });
  }, [forceReconnect, refreshTools]);

  const handleOrbToggle = useCallback(() => {
    const opening = !sidebarVisible;
    setFloatingPanelOpen(opening);
    if (opening && autoLaunchVsCode && serverStatus !== 'connected') {
      const now = Date.now();
      if (now - lastAutoLaunchAtRef.current >= AUTO_LAUNCH_VSCODE_COOLDOWN_MS) {
        lastAutoLaunchAtRef.current = now;
        launchVsCodeAndReconnect(forceReconnect, () => {
          void refreshTools(true).catch(() => undefined);
        });
      }
    }
  }, [sidebarVisible, setFloatingPanelOpen, autoLaunchVsCode, serverStatus, forceReconnect, refreshTools]);

  const endDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      dragRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      setIsDragging(false);

      if (drag.moved) {
        const dx = e.clientX - drag.startClientX;
        const dy = e.clientY - drag.startClientY;
        const finalPos = clampOrbPosition(
          drag.originX + dx,
          drag.originY + dy,
          window.innerWidth,
          window.innerHeight,
        );
        setOrbPos(finalPos);
        persistOrbPos(finalPos);
      } else if (drag.source === 'orb') {
        handleOrbToggle();
      }
    },
    [persistOrbPos, handleOrbToggle],
  );

  const handleToggleDisplayMode = useCallback(() => {
    const nextMode: SidebarDisplayMode = displayMode === 'always' ? 'on-click' : 'always';
    setDisplayModeState(nextMode);
    void setSidebarDisplayMode(nextMode);
  }, [displayMode]);

  const handleHeaderReconnect = useCallback(async () => {
    if (isReconnectingHeader) return;
    setIsReconnectingHeader(true);
    try {
      const ok = await forceReconnect();
      if (ok) {
        await refreshTools(true).catch(() => undefined);
      }
    } finally {
      setIsReconnectingHeader(false);
    }
  }, [isReconnectingHeader, forceReconnect, refreshTools]);

  const handleRefreshTools = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await refreshTools(true);
    } catch (error) {
      logMessage(`[Sidebar] Error refreshing tools: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setIsRefreshing(false);
    }
  }, [refreshTools]);

  const handleThemeToggle = useCallback(() => {
    const currentIndex = THEME_CYCLE.indexOf(theme);
    const nextTheme = THEME_CYCLE[(currentIndex + 1) % THEME_CYCLE.length];
    setTheme(nextTheme);
  }, [theme, setTheme]);

  const handleToggleLanguage = useCallback(() => {
    const nextLang: LanguagePreference = locale === 'vi' ? 'en' : 'vi';
    void setLanguagePreference(nextLang);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [UI_LANGUAGE_SYNC_KEY]: nextLang });
      }
    } catch {
      // ignore invalidated context
    }
  }, [locale]);

  const handleCycleChatLayout = useCallback(() => {
    const currentIndex = CHAT_LAYOUT_CYCLE.indexOf(chatLayoutMode);
    const nextMode = CHAT_LAYOUT_CYCLE[(currentIndex + 1) % CHAT_LAYOUT_CYCLE.length];
    setChatLayoutMode(nextMode);
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.storage?.local) {
        void browserApi.storage.local.set({ [CHAT_LAYOUT_STORAGE_KEY]: nextMode });
      }
    } catch {
      // ignore invalidated context
    }
  }, [chatLayoutMode]);

  // Preserve global availableTools reference for MCPPopover
  const formattedTools = useMemo(
    () =>
      availableTools.map(tool => ({
        name: tool.name,
        schema: tool.schema,
        description: tool.description || '',
      })),
    [availableTools],
  );

  if (typeof window !== 'undefined') {
    (window as any).availableTools = availableTools;
  }

  const getCurrentThemeIcon = (): 'sun' | 'moon' | 'laptop' => {
    if (theme === 'light') return 'sun';
    if (theme === 'dark') return 'moon';
    return 'laptop';
  };

  const getThemeLabel = (): string => {
    if (theme === 'light') return t('sidebar.themeLight');
    if (theme === 'dark') return t('sidebar.themeDark');
    return t('sidebar.themeSystem');
  };

  const getServerStatusLabel = (): string => {
    switch (serverStatus) {
      case 'connected':
        return t('server.connected');
      case 'reconnecting':
        return t('server.reconnecting');
      case 'disconnected':
        return t('server.disconnected');
      case 'error':
        return t('server.error');
      default:
        return t('server.unknown');
    }
  };

  const effectiveStatus = isReconnectingHeader ? 'reconnecting' : serverStatus;
  const statusStateClass =
    effectiveStatus === 'connected'
      ? 'connected'
      : effectiveStatus === 'reconnecting'
        ? 'reconnecting'
        : 'disconnected';

  const panelPosition = useMemo(
    () => computePanelPosition(orbPos.x, orbPos.y, 388, 568, viewport.vw, viewport.vh),
    [orbPos.x, orbPos.y, viewport.vw, viewport.vh],
  );

  const hubVersion = hubHealth?.version || null;
  const hubVersionMatches = Boolean(hubVersion && hubVersion === extVersion);
  const hubVersionMismatch = Boolean(hubVersion && hubVersion !== extVersion);
  const nextChatLayoutMode = CHAT_LAYOUT_CYCLE[(CHAT_LAYOUT_CYCLE.indexOf(chatLayoutMode) + 1) % CHAT_LAYOUT_CYCLE.length];
  const activeLayoutMeta = CHAT_LAYOUT_CHIP[chatLayoutMode];
  const nextLayoutMeta = CHAT_LAYOUT_CHIP[nextChatLayoutMode];
  const activeExecChip = EXECUTION_MODE_CHIP[executionMode];

  const brandEmblem = (size: number, gradId: string) => (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="shrink-0"
      aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34d399" />
          <stop offset="55%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#a78bfa" />
        </linearGradient>
      </defs>
      <rect
        x="2"
        y="2"
        width="20"
        height="20"
        rx="6"
        fill={`url(#${gradId})`}
        fillOpacity="0.16"
        stroke={`url(#${gradId})`}
        strokeWidth="1.5"
      />
      <path
        d="M12 6.2L13.65 10.35L17.8 12L13.65 13.65L12 17.8L10.35 13.65L6.2 12L10.35 10.35L12 6.2Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );

  // Keep reference to preferences to preserve hook usage
  void preferences;

  return (
    <div className="mcp-floating-root">
      {/* Compact Floating Panel (only rendered when sidebarVisible === true) */}
      {sidebarVisible && (
        <div
          className={cn('sidebar mcp-floating-panel', isDragging && 'dragging')}
          style={{
            left: `${panelPosition.left}px`,
            ...(panelPosition.top !== undefined ? { top: `${panelPosition.top}px` } : {}),
            ...(panelPosition.bottom !== undefined ? { bottom: `${panelPosition.bottom}px` } : {}),
            width: `${panelPosition.width}px`,
            maxHeight: `${panelPosition.maxHeight}px`,
            transformOrigin: panelPosition.transformOrigin,
          }}
          role="dialog"
          aria-label="Supper Assistant GE">
          {/* Draggable Compact 2-Row Header (Brand + Actions, Hub Status + Version Sync + Layout + EN|VI) */}
          <div
            className={cn(
              'sidebar-header h-auto py-1.5 px-2.5 flex-col items-stretch gap-1.5',
              isDragging && 'dragging',
            )}
            onPointerDown={e => startDrag(e, 'header')}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}>
            {/* Header Row 1: Brand + Quick Actions */}
            <div className="flex min-w-0 items-center justify-between gap-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {brandEmblem(18, 'mcp-emblem-header-grad')}
                <span className="sidebar-wordmark">Supper Assistant GE</span>
              </div>

              <div className="flex shrink-0 items-center gap-0.5">
                {/* 1-Click Open Powertools Dashboard */}
                <button
                  type="button"
                  onClick={() => handleOpenDashboard()}
                  className="sidebar-icon-btn dashboard-btn"
                  title={bi('Open Powertools Dashboard', 'Mở Powertools Dashboard')}
                  aria-label={bi('Open Powertools Dashboard', 'Mở Powertools Dashboard')}>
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
                    <path d="M3 3v18h18" />
                    <path d="M18 17V9" />
                    <path d="M13 17V5" />
                    <path d="M8 17v-3" />
                  </svg>
                </button>

                {/* Mode-Aware Quick Action: Hub Daemon (opens Dashboard Servers tab) vs Open VS Code */}
                {hubHealth?.hostMode === 'daemon' ? (
                  <button
                    type="button"
                    onClick={() => handleOpenDashboard('servers')}
                    className="sidebar-setup-chip"
                    title={bi(
                      'Hub Daemon — Open Powertools Dashboard (Servers & Terminals tab)',
                      'Hub Daemon — Mở Powertools Dashboard (tab Servers & Terminals)',
                    )}
                    aria-label="Hub Daemon">
                    <span>Hub Daemon</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleLaunchVsCode}
                    className="sidebar-icon-btn vscode-btn"
                    title={bi('Open VS Code', 'Mở VS Code')}
                    aria-label={bi('Open VS Code', 'Mở VS Code')}>
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true">
                      <path d="M16 3v18l4 -2.5v-13z" />
                      <path d="M9.165 13.903l-4.165 3.597l-2 -1l4.333 -4.5m1.735 -1.802l6.932 -7.198v5l-4.795 4.141" />
                      <path d="M16 16.5l-11 -10l-2 1l13 13.5" />
                    </svg>
                  </button>
                )}

                {/* Inline Reconnect */}
                <button
                  type="button"
                  onClick={handleHeaderReconnect}
                  disabled={isReconnectingHeader}
                  className="sidebar-icon-btn"
                  title={t('server.reconnectTooltip')}
                  aria-label={t('server.reconnectTooltip')}>
                  <Icon name="refresh" size="xs" className={cn(isReconnectingHeader && 'animate-spin')} />
                </button>

                {/* Pin Display Mode ('always' vs 'on-click') */}
                <button
                  type="button"
                  onClick={handleToggleDisplayMode}
                  aria-label={
                    displayMode === 'always'
                      ? bi('Always open panel (click to switch to Floating Orb)', 'Luôn mở bảng (bấm để chuyển sang Icon nổi)')
                      : bi('Floating Orb (click to switch to Always open)', 'Icon nổi (bấm để chuyển sang Luôn mở bảng)')
                  }
                  title={
                    displayMode === 'always'
                      ? bi('Always open panel (click to switch to Floating Orb)', 'Luôn mở bảng (bấm để chuyển sang Icon nổi)')
                      : bi('Floating Orb (click to switch to Always open)', 'Icon nổi (bấm để chuyển sang Luôn mở bảng)')
                  }
                  className={cn('sidebar-icon-btn', displayMode === 'always' && 'active')}>
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round">
                    <path d="M12 17v5" />
                    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                  </svg>
                </button>

                {/* Theme Toggle */}
                <button
                  type="button"
                  onClick={handleThemeToggle}
                  aria-label={t('sidebar.toggleThemeAria', { theme: getThemeLabel() })}
                  title={t('sidebar.toggleTheme')}
                  className="sidebar-icon-btn">
                  <Icon name={getCurrentThemeIcon()} size="xs" />
                  <span className="sr-only">{t('sidebar.toggleTheme')}</span>
                </button>

                {/* Close Panel -> Collapse to Floating Orb */}
                <button
                  type="button"
                  onClick={() => setFloatingPanelOpen(false)}
                  aria-label={t('common.close')}
                  title={bi('Collapse to Floating Orb (Esc)', 'Thu gọn về Icon nổi (Esc)')}
                  className="sidebar-icon-btn">
                  <Icon name="x" size="xs" />
                </button>
              </div>
            </div>

            {/* Header Row 2: Hub Status + Live Synchronized Version Pill | Layout Toggle + EN|VI Switcher */}
            <div className="flex min-w-0 items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setShowServerDrawer(prev => !prev)}
                  className={cn('sidebar-status-pill', statusStateClass, showServerDrawer && 'active')}
                  title={t('sidebar.serverStatusAria', { status: getServerStatusLabel() })}
                  aria-expanded={showServerDrawer}>
                  <span
                    className={cn(
                      'sidebar-header-dot',
                      statusStateClass,
                      effectiveStatus === 'reconnecting' && 'animate-pulse',
                    )}
                  />
                  <span>
                    {effectiveStatus === 'connected'
                      ? String(availableTools.length)
                      : effectiveStatus === 'reconnecting'
                        ? '...'
                        : bi('Offline', 'Ngoại tuyến')}
                  </span>
                </button>

                {/* Live Synchronized Extension / Hub Version Pill */}
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className={cn(
                    hubVersionMismatch
                      ? 'exec-mode-chip mode-full-auto h-[22px] text-[10px]'
                      : hubVersionMatches
                        ? 'sidebar-status-pill connected text-[10px] px-1.5'
                        : 'sidebar-setup-chip text-[10px] px-1.5',
                  )}
                  title={
                    hubVersionMatches
                      ? bi(
                          `Extension v${extVersion} · Hub v${hubVersion} (Synced) — click to open Settings`,
                          `Extension v${extVersion} · Hub v${hubVersion} (Đã đồng bộ) — bấm để mở Cài đặt`,
                        )
                      : hubVersionMismatch
                        ? bi(
                            `Version mismatch: Extension v${extVersion} vs Hub v${hubVersion} — click to open Settings`,
                            `Lệch phiên bản: Extension v${extVersion} khác Hub v${hubVersion} — bấm để mở Cài đặt`,
                          )
                        : bi(
                            `Extension v${extVersion} · Hub offline — click to open Settings`,
                            `Extension v${extVersion} · Hub ngoại tuyến — bấm để mở Cài đặt`,
                          )
                  }
                  aria-label={`Extension v${extVersion}${hubVersion ? ` Hub v${hubVersion}` : ''}`}>
                  <span>{hubVersionMismatch ? `v${extVersion} ≠ v${hubVersion}` : `v${extVersion}`}</span>
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {/* 1-Click Pro Chat Layout Toggle (Pro Wide / Ultra / Native) */}
                <button
                  type="button"
                  onClick={handleCycleChatLayout}
                  className={cn(
                    'sidebar-setup-chip text-[10px] px-1.5',
                    chatLayoutMode !== 'native' &&
                      'border-emerald-500/35 text-emerald-700 dark:text-emerald-300',
                  )}
                  title={bi(
                    `Chat Layout: ${activeLayoutMeta.fullLabel} (${activeLayoutMeta.hintEn}) — click for ${nextLayoutMeta.fullLabel}`,
                    `Bố cục Chat: ${activeLayoutMeta.fullLabel} (${activeLayoutMeta.hintVi}) — bấm để đổi sang ${nextLayoutMeta.fullLabel}`,
                  )}
                  aria-label={bi(
                    `Switch chat layout (current: ${activeLayoutMeta.fullLabel})`,
                    `Đổi bố cục chat (hiện tại: ${activeLayoutMeta.fullLabel})`,
                  )}>
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <path d="M9 4v16" />
                    <path d="M15 4v16" />
                  </svg>
                  <span>{activeLayoutMeta.shortLabel}</span>
                </button>

                {/* 1-Click EN | VI Language Toggle Pill */}
                <button
                  type="button"
                  onClick={handleToggleLanguage}
                  className="sidebar-setup-chip text-[10px] px-1.5 gap-1"
                  title={
                    isVi
                      ? 'Ngôn ngữ: Tiếng Việt — bấm để chuyển nhanh sang English'
                      : 'Language: English — click to switch immediately to Tiếng Việt'
                  }
                  aria-label={
                    isVi
                      ? 'Chuyển ngôn ngữ giao diện sang English'
                      : 'Switch interface language to Vietnamese'
                  }>
                  <span className={cn(!isVi ? 'font-bold text-indigo-600 dark:text-emerald-300' : 'opacity-55')}>
                    EN
                  </span>
                  <span className="opacity-35" aria-hidden="true">
                    |
                  </span>
                  <span className={cn(isVi ? 'font-bold text-indigo-600 dark:text-emerald-300' : 'opacity-55')}>
                    VI
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Panel Body */}
          <div className="mcp-floating-panel-body">
            {/* Severe Error Banner (only on extension reload/context invalidation) */}
            {initializationError && (
              <div className="bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800 p-2.5 flex-shrink-0">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-start space-x-2">
                    <Icon name="alert-triangle" size="sm" className="text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                    <div className="flex-1">
                      <Typography variant="subtitle" className="text-red-800 dark:text-red-200 font-medium text-xs">
                        {extensionContextInvalid ? t('sidebar.extensionReloadedTitle') : t('sidebar.warningTitle')}
                      </Typography>
                      <Typography variant="caption" className="text-red-700 dark:text-red-300 text-[11px]">
                        {extensionContextInvalid
                          ? t('sidebar.extensionReloadedBody')
                          : t('sidebar.limitedFeatures', { error: initializationError })}
                      </Typography>
                      {extensionContextInvalid && (
                        <div className="mt-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => window.location.reload()}
                            className="h-6 px-2 text-[11px] border-red-300 dark:border-red-600 text-red-700 dark:text-red-300">
                            {t('sidebar.refreshPage')}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                  {!extensionContextInvalid && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setInitializationError(null)}
                      className="h-6 px-2 text-[11px] border-red-300 dark:border-red-600 text-red-700 dark:text-red-300">
                      {t('common.dismiss')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Inline Server Drawer / Disconnected Prompt + 4-Tab Pill Switcher */}
            <div className="px-2.5 pt-2.5 pb-2 space-y-2 flex-shrink-0">
              {/* Execution mode + Host/OS + Hub security status strip */}
              <div className="panel-mode-strip">
                <button
                  type="button"
                  className={cn('exec-mode-chip', `mode-${executionMode}`)}
                  title={bi(
                    `${activeExecChip.titleEn} — click to change in Settings`,
                    `${activeExecChip.titleVi} — bấm để đổi trong Cài đặt`,
                  )}
                  onClick={() => setActiveTab('settings')}>
                  {isVi ? activeExecChip.labelVi : activeExecChip.labelEn}
                </button>
                <div className="flex items-center gap-1 min-w-0">
                  {(() => {
                    const hostOsLabel = formatHostOsPill(hubHealth);
                    if (!hostOsLabel) return null;
                    const envTitle = [
                      hubHealth?.hostMode ? `Host: ${hubHealth.hostMode === 'daemon' ? 'Daemon' : 'VS Code'}` : null,
                      hubHealth?.platform
                        ? `OS: ${formatPlatformShort(hubHealth.platform)}${hubHealth.arch ? ` (${hubHealth.arch})` : ''}`
                        : null,
                      hubHealth?.activeEditor ? `Editor: ${hubHealth.activeEditor}` : null,
                      hubHealth?.browserFamily ? `Browser: ${hubHealth.browserFamily}` : null,
                      hubHealth?.version ? `Hub: v${hubHealth.version}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <button
                        type="button"
                        onClick={() => handleOpenDashboard('servers')}
                        className="stats-chip muted"
                        title={envTitle || hostOsLabel}>
                        <span>{hostOsLabel}</span>
                      </button>
                    );
                  })()}
                  {hubHealth?.hasSecurity && (
                    <span
                      className={cn('hub-shield-badge', hubHealth.authRequired ? 'secured' : 'guard-only')}
                      title={
                        isVi
                          ? [
                              hubHealth.authRequired ? 'Hub: Bearer token bật' : 'Hub: Bearer token tắt (chỉ Origin guard)',
                              hubHealth.streamableHttp ? 'Transport: Streamable HTTP /mcp + /sse' : 'Transport: SSE /sse',
                              `CSRF chặn: ${hubHealth.blockedOrigins} · Auth chặn: ${hubHealth.blockedAuth}`,
                              `Đường dẫn mật chặn: ${hubHealth.blockedPaths} · Secret đã che: ${hubHealth.redactedSecrets}`,
                            ].join('\n')
                          : [
                              hubHealth.authRequired ? 'Hub: Bearer token enabled' : 'Hub: Bearer token off (Origin guard only)',
                              hubHealth.streamableHttp ? 'Transport: Streamable HTTP /mcp + /sse' : 'Transport: SSE /sse',
                              `CSRF blocked: ${hubHealth.blockedOrigins} · Auth blocked: ${hubHealth.blockedAuth}`,
                              `Sensitive paths blocked: ${hubHealth.blockedPaths} · Secrets redacted: ${hubHealth.redactedSecrets}`,
                            ].join('\n')
                      }>
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                      </svg>
                      <span>{hubHealth.authRequired ? 'Shield' : 'Guard'}</span>
                    </span>
                  )}
                </div>
              </div>
              <ServerStatus
                status={serverStatus}
                compactHeaderMode
                drawerOpen={showServerDrawer}
                onDrawerOpenChange={setShowServerDrawer}
              />
              <ConsentBanner />

              <div className="sidebar-tabs-pill" role="tablist" aria-label={bi('Sidebar sections', 'Các mục thanh bên')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'availableTools'}
                  className={cn('sidebar-tab-btn', activeTab === 'availableTools' && 'active')}
                  onClick={() => setActiveTab('availableTools')}>
                  <span>{t('sidebar.tabTools')}</span>
                  {totalToolsCount > 0 && (
                    <span
                      title={t('sidebar.toolsCountTooltip', { enabled: enabledToolsCount, total: totalToolsCount })}
                      className="sidebar-tab-badge">
                      {enabledToolsCount}/{totalToolsCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'instructions'}
                  className={cn('sidebar-tab-btn', activeTab === 'instructions' && 'active')}
                  title={t('sidebar.tabInstructions')}
                  onClick={() => setActiveTab('instructions')}>
                  {bi('Rules', 'Quy tắc')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'stats'}
                  className={cn('sidebar-tab-btn', activeTab === 'stats' && 'active')}
                  title={bi('Session stats & Powertools Dashboard', 'Thống kê phiên & Powertools Dashboard')}
                  onClick={() => setActiveTab('stats')}>
                  <span>{bi('Stats', 'Thống kê')}</span>
                  {activeSwarmWorkers > 0 && <span className="sidebar-tab-badge">{activeSwarmWorkers}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'settings'}
                  className={cn('sidebar-tab-btn', activeTab === 'settings' && 'active')}
                  title={t('sidebar.tabSettings')}
                  onClick={() => setActiveTab('settings')}>
                  {t('sidebar.tabSettings')}
                </button>
              </div>

              {/* Compact Active New-Chat Agents Quick Strip (visible on non-Stats tabs when agents are live) */}
              {activeTab !== 'stats' && activeSwarmWorkers > 0 && (
                <div
                  className="mt-1.5 flex items-center gap-1.5 overflow-x-auto py-0.5"
                  aria-label={bi('Active New-Chat Agents', 'New-Chat Agents đang chạy')}>
                  <span className="stats-chip streaming shrink-0">
                    <span className="sidebar-header-dot connected animate-pulse" />
                    {bi(`${activeSwarmWorkers} live`, `${activeSwarmWorkers} chạy`)}
                  </span>
                  {swarmWorkers
                    .filter(w => isSwarmWorkerActive(w.status))
                    .slice(0, 4)
                    .map(worker => {
                      const wName = worker.name || 'agent';
                      const wModel = resolveWorkerDisplayModel(worker);
                      const wStatus = String(worker.status || 'working').toLowerCase();
                      const isAuthReq = wStatus === 'auth_required';
                      const snippet = extractWorkerLiveSnippet(worker, 90);
                      return (
                        <button
                          key={wName}
                          type="button"
                          onClick={() => void handleOpenAgentChat(wName)}
                          title={
                            isAuthReq
                              ? bi(
                                  `${wName}: Sign-in needed — click to focus tab and choose your Google account`,
                                  `${wName}: Cần chọn tài khoản — bấm để mở tab và chọn tài khoản Google`,
                                )
                              : bi(
                                  `Open ${wName} (${wModel} · ${wStatus})${snippet ? ` — ${snippet}` : ''}`,
                                  `Mở ${wName} (${wModel} · ${wStatus})${snippet ? ` — ${snippet}` : ''}`,
                                )
                          }
                          className={cn(
                            'stats-chip shrink-0 cursor-pointer',
                            isAuthReq
                              ? 'border-amber-400/70 bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25'
                              : 'muted hover:border-indigo-400/60',
                          )}>
                          {isAuthReq && (
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" aria-hidden="true" />
                          )}
                          <span className="truncate max-w-[82px]">{wName}</span>
                          <span className="opacity-75">
                            · {isAuthReq ? bi('Sign In', 'Chọn TK') : wModel}
                          </span>
                        </button>
                      );
                    })}
                </div>
              )}
            </div>

            {/* Scrollable Tab Content Area (height: auto up to remaining panel height — zero clipping, zero dead space!) */}
            <div className="px-2.5 pb-2.5 flex flex-col flex-initial min-h-0 overflow-hidden">
              <div className={cn('mcp-floating-tab-scroll', { hidden: activeTab !== 'availableTools' })}>
                <AvailableTools
                  tools={availableTools}
                  onExecute={sendMessage}
                  onRefresh={handleRefreshTools}
                  isRefreshing={isRefreshing}
                />
              </div>

              <div className={cn('mcp-floating-tab-scroll', { hidden: activeTab !== 'instructions' })}>
                <InstructionManager adapter={adapter} tools={formattedTools} />
              </div>

              <div className={cn('mcp-floating-tab-scroll', { hidden: activeTab !== 'stats' })}>
                <div className="py-1 space-y-2.5">
                  {/* Active Signed-In Account Scope Chip */}
                  <div className="stats-account-bar" title={activeAccountId || activeAccountLabel}>
                    <span className="stats-account-name">
                      <span aria-hidden="true">👤</span>
                      <span className="truncate">{activeAccountLabel}</span>
                    </span>
                    <span className="stats-chip muted">{bi('This account only', 'Riêng tài khoản này')}</span>
                  </div>

                  {/* Live Session Telemetry */}
                  <div className="sidebar-glass-card space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                        {bi('Current session', 'Phiên hiện tại')}
                      </span>
                      <div className="flex items-center gap-1.5 min-w-0">
                        {liveTelemetry.isStreaming && (
                          <span className="stats-chip streaming">
                            <span className="sidebar-header-dot connected animate-pulse" />
                            Live
                          </span>
                        )}
                        <span className="stats-model-badge truncate" title={liveTelemetry.model}>
                          {liveTelemetry.model || 'Auto'}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-slate-500 dark:text-slate-400">
                          {bi('Estimated context', 'Ngữ cảnh ước lượng')}
                        </span>
                        <span
                          className={cn(
                            'font-semibold tabular-nums',
                            liveTelemetry.contextPercent >= 80
                              ? 'text-rose-500 dark:text-rose-400'
                              : liveTelemetry.contextPercent >= 60
                                ? 'text-amber-500 dark:text-amber-400'
                                : 'text-emerald-600 dark:text-emerald-400',
                          )}>
                          {Math.min(100, Math.max(0, Math.round(liveTelemetry.contextPercent)))}%
                        </span>
                      </div>
                      <div className="stats-progress-track">
                        <div
                          className={cn(
                            'stats-progress-fill',
                            liveTelemetry.contextPercent >= 80
                              ? 'danger'
                              : liveTelemetry.contextPercent >= 60
                                ? 'warn'
                                : 'ok',
                          )}
                          style={{ width: `${Math.min(100, Math.max(0, liveTelemetry.contextPercent))}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10.5px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>
                          ~{formatCompactTokens(liveTelemetry.estContextTokens)} /{' '}
                          {formatCompactTokens(liveTelemetry.maxContextTokens)} tok
                        </span>
                        <span>
                          {bi(`${liveTelemetry.sessionTurns} turns`, `${liveTelemetry.sessionTurns} lượt`)}
                        </span>
                      </div>
                    </div>

                    <div className="stats-metrics-grid">
                      <div className="stats-metric-box">
                        <span className="stats-metric-label">TTFT</span>
                        <span className="stats-metric-value">{formatTtft(liveTelemetry.lastTtftMs)}</span>
                      </div>
                      <div className="stats-metric-box">
                        <span className="stats-metric-label">{bi('Speed', 'Tốc độ')}</span>
                        <span className="stats-metric-value">
                          {liveTelemetry.lastTokPerSec !== null ? `${liveTelemetry.lastTokPerSec.toFixed(1)} t/s` : '--'}
                        </span>
                      </div>
                    </div>

                    {liveTelemetry.rateLimitedMessage && (
                      <div className="stats-alert-banner" role="alert">
                        <span className="font-semibold">{bi('Rate limit:', 'Giới hạn tốc độ:')}</span>{' '}
                        <span>{liveTelemetry.rateLimitedMessage}</span>
                      </div>
                    )}
                  </div>

                  {/* New-Chat Agents Live Panel & Quick Spawn (v0.9.0) */}
                  <div className="sidebar-glass-card space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 truncate">
                          {bi('New-Chat Agents', 'New-Chat Agents')}
                        </span>
                        <span className={cn('stats-chip', activeSwarmWorkers > 0 ? 'streaming' : 'muted')}>
                          {activeSwarmWorkers > 0
                            ? bi(`${activeSwarmWorkers} live`, `${activeSwarmWorkers} chạy`)
                            : bi(`${totalSwarmWorkers} total`, `${totalSwarmWorkers} tổng`)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span
                          className={cn('stats-chip', browserBackgroundMode ? 'streaming' : 'muted')}
                          title={bi(
                            `Zero-Focus BG: ${browserBackgroundMode ? 'ON' : 'OFF'} · Mode: ${swarmWindowMode}`,
                            `Chạy nền Zero-Focus: ${browserBackgroundMode ? 'BẬT' : 'TẮT'} · Chế độ: ${swarmWindowMode}`,
                          )}>
                          {swarmWindowMode === 'collapsed-group'
                            ? bi('Group', 'Nhóm')
                            : browserBackgroundMode
                              ? bi('BG Pool', 'Nền')
                              : bi('Pool', 'Cửa sổ')}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleOpenDashboard('swarm')}
                          className="stats-chip muted cursor-pointer"
                          title={bi('Open Swarm Console in Dashboard', 'Mở Swarm Console trong Dashboard')}>
                          {bi('Console ↗', 'Console ↗')}
                        </button>
                      </div>
                    </div>

                    {/* Active & Saved New-Chat Agents List */}
                    {swarmWorkers.length > 0 ? (
                      <div className="space-y-1.5">
                        {swarmWorkers.slice(0, 6).map(worker => {
                          const wName = worker.name || 'agent';
                          const wModel = resolveWorkerDisplayModel(worker);
                          const wStatus = String(worker.status || 'closed').toLowerCase();
                          const isAuthRequired = wStatus === 'auth_required';
                          const isLive = isSwarmWorkerActive(wStatus);
                          const savedUrl = hasValidChatUrl(worker.chatUrl);
                          const canOpen = isAuthRequired || wStatus !== 'closed' || savedUrl;
                          const liveSnippet = extractWorkerLiveSnippet(worker, 120);
                          const statusColor = isAuthRequired
                            ? 'bg-amber-500'
                            : isLive
                              ? 'bg-emerald-500'
                              : wStatus === 'done'
                                ? 'bg-amber-400'
                                : wStatus === 'error'
                                  ? 'bg-rose-500'
                                  : 'bg-slate-400';
                          return (
                            <div
                              key={wName}
                              className={cn(
                                'flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-md border',
                                isAuthRequired
                                  ? 'border-amber-400/60 dark:border-amber-400/45 bg-amber-50/70 dark:bg-amber-500/10'
                                  : 'border-slate-200/70 dark:border-white/10 bg-white/50 dark:bg-slate-900/40',
                              )}>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={cn('w-1.5 h-1.5 rounded-full shrink-0', statusColor, isLive && 'animate-pulse')}
                                    aria-hidden="true"
                                  />
                                  <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                                    {wName}
                                  </span>
                                  {isAuthRequired && (
                                    <span
                                      className="px-1.5 py-0.5 text-[9.5px] font-semibold leading-none rounded-full border border-amber-400/65 bg-amber-500/15 text-amber-700 dark:text-amber-300 shrink-0"
                                      title={bi('Sign-in needed', 'Cần chọn tài khoản')}>
                                      {bi('Sign-in needed', 'Cần chọn TK')}
                                    </span>
                                  )}
                                  <span
                                    className="stats-model-badge truncate max-w-[105px]"
                                    title={
                                      worker.requestedModel &&
                                      worker.selectedModel &&
                                      worker.requestedModel !== worker.selectedModel
                                        ? `${worker.requestedModel} -> ${worker.selectedModel}`
                                        : wModel
                                    }>
                                    {wModel}
                                  </span>
                                </div>
                                <div className="text-[10px] text-slate-400 dark:text-slate-500 truncate">
                                  {isAuthRequired ? bi('Sign-in needed', 'Cần chọn tài khoản') : wStatus}
                                  {worker.role ? ` · ${worker.role}` : ''}
                                  {worker.site ? ` · ${worker.site}` : ''}
                                </div>
                                {isLive && (liveSnippet || (isAuthRequired && worker.lastError)) && (
                                  <div
                                    className={cn(
                                      'text-[10px] truncate mt-0.5',
                                      isAuthRequired
                                        ? 'text-amber-700 dark:text-amber-300/90'
                                        : 'text-slate-500 dark:text-slate-300/85',
                                    )}
                                    title={worker.currentActivity || worker.livePreview || worker.lastError || liveSnippet}>
                                    {liveSnippet || worker.lastError}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                disabled={!canOpen}
                                onClick={() => void handleOpenAgentChat(wName)}
                                title={
                                  isAuthRequired
                                    ? bi(
                                        'Focus tab to choose your Google account and sign in',
                                        'Mở tab để chọn tài khoản Google và đăng nhập',
                                      )
                                    : wStatus !== 'closed'
                                      ? bi('Open or focus this New-Chat Agent', 'Mở hoặc chuyển tới New-Chat Agent này')
                                      : savedUrl
                                        ? bi('Re-open saved New-Chat URL', 'Mở lại liên kết New-Chat đã lưu')
                                        : bi('Closed (no saved chatUrl)', 'Đã đóng (không có chatUrl)')
                                }
                                className={cn(
                                  'h-6 px-2 text-[10.5px] font-medium rounded-md border shrink-0 transition-colors',
                                  isAuthRequired
                                    ? 'border-amber-400/75 bg-amber-500/20 text-amber-800 dark:text-amber-200 hover:bg-amber-500/30 cursor-pointer font-semibold'
                                    : canOpen
                                      ? 'border-indigo-400/50 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/20 cursor-pointer'
                                      : 'border-slate-200 dark:border-white/10 text-slate-400 opacity-50 cursor-not-allowed',
                                )}>
                                {isAuthRequired ? bi('Sign In', 'Chọn TK') : bi('Open Chat', 'Mở Chat')}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {bi(
                          'No active New-Chat Agents yet. Spawn one below without leaving this chat.',
                          'Chưa có New-Chat Agent nào. Khởi chạy nhanh bên dưới mà không rời cuộc trò chuyện.',
                        )}
                      </p>
                    )}

                    {/* Inline Quick Spawn New-Chat Agent */}
                    <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-white/10">
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label={bi('Model for new agent', 'Model cho agent mới')}
                          value={quickAgentModel}
                          onChange={e => setQuickAgentModel(e.target.value)}
                          className="h-7 px-1.5 text-[11px] rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500 shrink-0">
                          {QUICK_AGENT_MODEL_OPTIONS.map(opt => (
                            <option key={opt.value || 'auto'} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={quickAgentBrief}
                          onChange={e => setQuickAgentBrief(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              void handleQuickSpawnAgent();
                            }
                          }}
                          placeholder={bi('Quick task for New-Chat Agent…', 'Nhập task cho New-Chat Agent…')}
                          aria-label={bi('Task for New-Chat Agent', 'Task cho New-Chat Agent')}
                          className="flex-1 min-w-0 h-7 px-2 text-[11px] rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                        />
                        <button
                          type="button"
                          disabled={isSpawningQuickAgent || !quickAgentBrief.trim()}
                          onClick={() => void handleQuickSpawnAgent()}
                          className="h-7 px-2.5 text-[11px] font-semibold rounded-md bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white shrink-0 cursor-pointer disabled:cursor-not-allowed">
                          {isSpawningQuickAgent ? '…' : bi('Spawn', 'Chạy')}
                        </button>
                      </div>
                      {quickAgentFeedback && (
                        <div
                          className={cn('diag-feedback-pill', `tone-${quickAgentFeedback.tone}`)}
                          role="status"
                          aria-live="polite">
                          {quickAgentFeedback.text}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Per-Account 5h & Today Breakdown + Swarm Workers */}
                  <div className="sidebar-glass-card space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                        {bi(
                          `5h: ${accountUsageStats.totalTurns5h} · Today: ${accountUsageStats.totalTurnsToday}`,
                          `5h: ${accountUsageStats.totalTurns5h} · Hôm nay: ${accountUsageStats.totalTurnsToday}`,
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleOpenDashboard('swarm')}
                        className={cn('stats-chip cursor-pointer', activeSwarmWorkers > 0 ? 'streaming' : 'muted')}
                        title={bi('Open Swarm Orchestrator in Dashboard', 'Mở Swarm Orchestrator trong Dashboard')}>
                        Swarm:{' '}
                        {activeSwarmWorkers > 0
                          ? bi(`${activeSwarmWorkers} running`, `${activeSwarmWorkers} đang chạy`)
                          : bi(`${totalSwarmWorkers} tabs`, `${totalSwarmWorkers} tab`)}
                      </button>
                    </div>

                    {accountUsageStats.byModel.length > 0 ? (
                      <div className="space-y-1.5">
                        {accountUsageStats.byModel.map(row => {
                          const barWidth =
                            row.percent5h !== null
                              ? Math.max(4, row.percent5h)
                              : accountUsageStats.totalTurnsToday > 0
                                ? Math.max(8, Math.round((row.turnsToday / accountUsageStats.totalTurnsToday) * 100))
                                : Math.max(8, Math.round((row.turns5h / Math.max(1, accountUsageStats.totalTurns5h)) * 100));
                          const barTone =
                            row.percent5h !== null
                              ? row.percent5h >= 90
                                ? 'danger'
                                : row.percent5h >= 70
                                  ? 'warn'
                                  : 'ok'
                              : '';
                          const limitLabel =
                            row.effectiveLimit5h !== null
                              ? `/${row.effectiveLimit5h}${row.limitSource === 'observed' ? '*' : ''}`
                              : '';
                          const rowTitle =
                            row.effectiveLimit5h !== null
                              ? bi(
                                  `${row.model}: ${row.turns5h}/${row.effectiveLimit5h} turns in 5h (${row.limitSource === 'cap' ? 'Soft Cap' : 'observed limit'}) · Today: ${row.turnsToday} turns (~${formatCompactTokens(row.tokensToday)} tok)`,
                                  `${row.model}: ${row.turns5h}/${row.effectiveLimit5h} lượt trong 5h (${row.limitSource === 'cap' ? 'Soft Cap' : 'trần thực tế ghi nhận'}) · Hôm nay: ${row.turnsToday} lượt (~${formatCompactTokens(row.tokensToday)} tok)`,
                                )
                              : bi(
                                  `${row.model}: 5h ${row.turns5h} turns · Today ${row.turnsToday} turns (~${formatCompactTokens(row.tokensToday)} tok)`,
                                  `${row.model}: 5h ${row.turns5h} lượt · Hôm nay ${row.turnsToday} lượt (~${formatCompactTokens(row.tokensToday)} tok)`,
                                );
                          return (
                            <div key={row.model} className="space-y-0.5" title={rowTitle}>
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="truncate font-medium text-slate-700 dark:text-slate-200">
                                  {row.model}
                                </span>
                                <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                                  5h: {row.turns5h}
                                  {limitLabel} · {bi('Today', 'Hôm nay')}: {row.turnsToday}
                                </span>
                              </div>
                              <div className="stats-mini-bar-track">
                                <div
                                  className={cn('stats-mini-bar-fill', barTone)}
                                  style={{ width: `${barWidth}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {bi(
                          'No chat turns recorded for this account in the last 5h / today.',
                          'Chưa có lượt chat nào của tài khoản này trong 5h / hôm nay.',
                        )}
                      </p>
                    )}

                    <p className="text-[10px] text-slate-400 dark:text-slate-500">
                      {bi(
                        'Measured exclusively for the signed-in account (never pooled across accounts).',
                        'Đo riêng cho tài khoản đang đăng nhập (không cộng dồn tài khoản khác).',
                      )}
                    </p>
                  </div>

                  {/* Primary Powertools Dashboard CTA */}
                  <button type="button" onClick={() => handleOpenDashboard()} className="sidebar-dashboard-cta">
                    <span>{bi('Open Powertools Dashboard', 'Mở Powertools Dashboard')}</span>
                    <span aria-hidden="true">↗</span>
                  </button>
                </div>
              </div>

              <div className={cn('mcp-floating-tab-scroll', { hidden: activeTab !== 'settings' })}>
                <Settings />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Draggable Floating Orb (44x44px — always visible when mounted) */}
      <button
        type="button"
        className={cn('mcp-floating-orb', sidebarVisible && 'open', isDragging && 'dragging')}
        style={{ left: `${orbPos.x}px`, top: `${orbPos.y}px` }}
        onPointerDown={e => startDrag(e, 'orb')}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOrbToggle();
          }
        }}
        aria-label={
          sidebarVisible
            ? bi('Collapse Supper Assistant GE panel', 'Thu gọn bảng điều khiển Supper Assistant GE')
            : bi(
                `Open Supper Assistant GE panel (${getServerStatusLabel()})`,
                `Mở bảng điều khiển Supper Assistant GE (${getServerStatusLabel()})`,
              )
        }
        aria-expanded={sidebarVisible}
        title={
          sidebarVisible
            ? bi('Click to collapse • Drag to move', 'Bấm để thu gọn • Kéo để di chuyển')
            : bi(
                `Supper Assistant GE v${extVersion} (${getServerStatusLabel()}${effectiveStatus === 'connected' ? ` · ${availableTools.length} tools` : ''}) • Drag to move`,
                `Supper Assistant GE v${extVersion} (${getServerStatusLabel()}${effectiveStatus === 'connected' ? ` · ${availableTools.length} tools` : ''}) • Kéo để di chuyển`,
              )
        }>
        {brandEmblem(20, 'mcp-emblem-orb-grad')}
        <span
          className={cn('mcp-orb-status-dot', statusStateClass, effectiveStatus === 'reconnecting' && 'animate-pulse')}
          aria-hidden="true"
        />
        {!sidebarVisible && effectiveStatus === 'connected' && availableTools.length > 0 && (
          <span className="mcp-orb-count-badge" aria-hidden="true">
            {availableTools.length}
          </span>
        )}
      </button>
    </div>
  );
};

export default Sidebar;
