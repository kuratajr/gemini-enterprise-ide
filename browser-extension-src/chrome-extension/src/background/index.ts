import 'webextension-polyfill';
import { exampleThemeStorage } from '@extension/storage';
import { RemoteConfigManager } from './remote-config-manager';
import {
  runWithBackwardsCompatibility,
  isMcpServerConnected,
  forceReconnectToMcpServer,
  checkMcpServerConnection,
  onMcpConnectionStatusChange,
  getMcpDiagnostics,
  callToolWithBackwardsCompatibility,
  getPrimitivesWithBackwardsCompatibility,
  resetMcpConnectionState,
  resetMcpConnectionStateForRecovery,
  normalizeToolsFromPrimitives as normalizeTools,
  createMcpClient,
  normalizeLoopbackUrl,
  buildLoopbackAuthHeaders,
  setStreamableHttpAuthCallbacks,
  type TransportType,
  type ConnectionRequest,
  type ToolAnnotations,
} from '../mcpclient/index';
import { telemetry, TELEMETRY_ALARM, HEARTBEAT_EVERY_MINUTES } from '../../utils/telemetry';
import { failReason, msBucket, proxyVersion, serverCount } from '../../utils/telemetry-core';
import type { DropCause } from '../../utils/telemetry-core';
import { telemetryStorage } from '@extension/storage';
import { getBrowserTools, executeBrowserTool, listTabsRaw, readTabRaw, getLastTabScreenshot } from './browser-tools';
import { browserBridgeStorage } from '@extension/storage';
import { initCaptureFlow, handleContentReady } from './browser-tools/capture';
import { handleCustomInstructionsMutation } from './custom-instructions';
import { CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE } from '@extension/shared/lib/custom-instructions';
import { getUsageStoreData, recordUsageEvent, setActiveAccount, setUsageSoftCaps, clearUsageHistory } from './usage-store';
import {
  initSwarmTools,
  getSwarmTools,
  isSwarmVirtualTool,
  executeSwarmTool,
  handleSwarmWorkerReady,
  handleSwarmWorkerProgress,
  handleSwarmWorkerReport,
  getSwarmDashboardState,
  stopAllSwarmWorkers,
  focusSwarmWorkerByName,
  openSwarmWorkerChatByName,
  closeSwarmWorkerByName,
  resolveSwarmSenderFallback,
  type SwarmMessageSender,
  type SwarmWorkerSite,
} from './swarm-tools';

// Import message types for type safety
import type {
  BaseMessage,
  RequestMessage,
  ResponseMessage,
  McpMessageType,
  CallToolRequest,
  GetConnectionStatusRequest,
  GetToolsRequest,
  ForceReconnectRequest,
  GetServerConfigRequest,
  UpdateServerConfigRequest,
  HeartbeatRequest,
  ConnectionStatusChangedBroadcast,
  ToolUpdateBroadcast,
  ServerConfigUpdatedBroadcast,
  HeartbeatResponseBroadcast
} from '../../../pages/content/src/types/messages';
import { createLogger } from '@extension/shared/lib/logger';

// Default MCP server URLs

const logger = createLogger('BACKGROUND');
const api: any = (globalThis as any).browser ?? (globalThis as any).chrome;
const SWARM_KEEPALIVE_PORT_NAME = 'mcp-swarm-worker-keepalive';
const TAB_BG_KEEPALIVE_PORT_NAME = 'mcp-tab-bg-keepalive';
const MAX_BG_DELAY_MS = 60_000;
type RuntimeMessageSender = Parameters<typeof handleContentReady>[0];

const DEFAULT_SSE_URL = 'http://localhost:3006/sse';
const DEFAULT_WEBSOCKET_URL = 'ws://localhost:3006/message';
const DEFAULT_STREAMABLE_HTTP_URL = 'http://localhost:3006/mcp';
const HUB_TOKEN_STORAGE_KEY = 'mcpHubToken';
const HUB_MIGRATED_V040_KEY = 'mcpHubUrlMigratedV040';

// Smart Head + Tail Context Truncation thresholds (preserve head context + tail stacktrace/summary)
const MAX_TOOL_RESULT_CHARS = 24_000;
const TRUNCATE_HEAD_CHARS = 8_000;
const TRUNCATE_TAIL_CHARS = 15_000;

// Connection type management — Streamable HTTP (/mcp) is primary in v0.4.0
type ConnectionType = TransportType;
const DEFAULT_CONNECTION_TYPE: ConnectionType = 'streamable-http';

// Remote Config Manager
let remoteConfigManager: RemoteConfigManager | null = null;

// Background script state management with connection type support
let serverUrl: string = DEFAULT_STREAMABLE_HTTP_URL;
let connectionType: ConnectionType = DEFAULT_CONNECTION_TYPE;
let hubAuthToken: string | null = null;
let pairInFlight: Promise<{
  ok: boolean;
  paired: boolean;
  token?: string;
  version?: string;
  port?: number;
  error?: string;
}> | null = null;
let isConnected: boolean = false;
let connectionCount: number = 0;
let isInitialized: boolean = false;
let mcpToolCount = 0;
let markConnectionChecked!: () => void;
const connectionChecked = new Promise<void>(resolve => (markConnectionChecked = resolve));

export function getBrowserFamily(): 'firefox' | 'chromium' {
  return typeof navigator !== 'undefined' && /Firefox/i.test(navigator.userAgent) ? 'firefox' : 'chromium';
}

function broadcastToAllTabs(messagePayload: unknown): void {
  if (!api?.tabs?.query) return;
  try {
    Promise.resolve(api.tabs.query({}))
      .then((tabs: Array<{ id?: number }>) => {
        for (const tab of tabs ?? []) {
          if (tab?.id != null) {
            Promise.resolve(api.tabs.sendMessage?.(tab.id, messagePayload)).catch(() => {
              // Ignore errors for tabs that can't receive messages
            });
          }
        }
      })
      .catch(() => {
        // Ignore tab query errors in restricted extension contexts
      });
  } catch {
    // Ignore tab query errors in restricted extension contexts
  }
}

/**
 * Extract strict loopback origin (`http://localhost:3006`, `http://127.0.0.1:3006`, `http://[::1]:3006`)
 * or `null` for any non-loopback URL so the Hub token is NEVER sent to remote domains.
 */
export function getLoopbackBaseUrl(rawUri: string): string | null {
  const parsed = normalizeLoopbackUrl(rawUri);
  return parsed ? parsed.origin : null;
}

/**
 * Smart Head + Tail context truncation for large text tool results (>24,000 chars).
 * Keeps the first 8,000 chars and last 15,000 chars so tail errors/stacktraces are preserved.
 */
export function truncateHeadTailText(
  text: string,
  maxChars: number = MAX_TOOL_RESULT_CHARS,
  headChars: number = TRUNCATE_HEAD_CHARS,
  tailChars: number = TRUNCATE_TAIL_CHARS,
): { text: string; truncated: boolean; omittedChars: number } {
  if (typeof text !== 'string' || text.length <= maxChars) {
    return { text, truncated: false, omittedChars: 0 };
  }
  const safeHead = Math.max(0, Math.min(headChars, text.length));
  const safeTail = Math.max(0, Math.min(tailChars, text.length - safeHead));
  const omittedChars = Math.max(1, text.length - safeHead - safeTail);
  return {
    text: `${text.slice(0, safeHead)}\n... [truncated ${omittedChars} chars for context] ...\n${text.slice(text.length - safeTail)}`,
    truncated: true,
    omittedChars,
  };
}

/**
 * Apply Smart Head + Tail truncation to text parts of an MCP tool result while leaving
 * multimodal payloads (e.g. `type: 'image'`) untouched.
 */
export function truncateToolCallResult(result: any): any {
  if (typeof result === 'string') {
    return truncateHeadTailText(result).text;
  }
  if (!result || typeof result !== 'object') {
    return result;
  }
  if (Array.isArray(result.content)) {
    let changed = false;
    const nextContent = result.content.map((item: any) => {
      if (item && item.type === 'text' && typeof item.text === 'string' && item.text.length > MAX_TOOL_RESULT_CHARS) {
        changed = true;
        return { ...item, text: truncateHeadTailText(item.text).text };
      }
      return item;
    });
    return changed ? { ...result, content: nextContent } : result;
  }
  return result;
}

/**
 * Pair with the loopback MCP Hub via `GET <loopbackBase>/v1/pair` and persist `mcpHubToken`.
 * Strictly refuses non-loopback targets.
 */
async function pairWithLoopbackHub(targetBaseOverride?: string): Promise<{
  ok: boolean;
  paired: boolean;
  token?: string;
  version?: string;
  port?: number;
  error?: string;
}> {
  const targetBase = targetBaseOverride
    ? getLoopbackBaseUrl(targetBaseOverride)
    : getLoopbackBaseUrl(getServerUrl()) || 'http://localhost:3006';

  if (!targetBase) {
    return { ok: false, paired: false, error: 'Refused to pair with non-loopback URL' };
  }

  if (pairInFlight) {
    return pairInFlight;
  }

  pairInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(`${targetBase}/v1/pair`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          return {
            ok: false,
            paired: false,
            error: `HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`,
          };
        }
        const data = (await res.json()) as {
          ok?: boolean;
          token?: string;
          version?: string;
          port?: number;
          error?: string;
        };
        if (data?.ok && typeof data.token === 'string' && data.token.trim().length > 0) {
          const cleanToken = data.token.trim();
          hubAuthToken = cleanToken;
          await api?.storage?.local?.set?.({ [HUB_TOKEN_STORAGE_KEY]: cleanToken }).catch(() => {});
          logger.debug('[Background] Auto-paired with loopback MCP Hub:', {
            version: data.version,
            port: data.port,
          });
          return {
            ok: true,
            paired: true,
            token: cleanToken,
            version: data.version,
            port: data.port,
          };
        }
        return {
          ok: false,
          paired: false,
          error: data?.error || 'Hub pairing response did not include a token',
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return {
        ok: false,
        paired: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      pairInFlight = null;
    }
  })();

  return pairInFlight;
}

// Wire dynamic loopback-only Bearer auth + 401 auto-pair into StreamableHttpPlugin
setStreamableHttpAuthCallbacks({
  getToken: () => hubAuthToken,
  onUnauthorized: async (loopbackOrigin: string) => {
    const paired = await pairWithLoopbackHub(loopbackOrigin);
    return paired.ok && paired.token ? paired.token : null;
  },
});

async function fetchLoopbackHubHealth(baseOverride?: string): Promise<{
  ok: boolean;
  health?: any;
  error?: string;
}> {
  const targetBase = baseOverride
    ? getLoopbackBaseUrl(baseOverride)
    : getLoopbackBaseUrl(getServerUrl()) || 'http://localhost:3006';

  if (!targetBase) {
    return { ok: false, error: 'Configured server is not a loopback Hub URL' };
  }

  const healthUrl = `${targetBase}/health`;
  const doFetch = async (token: string | null) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      return await fetch(healthUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: buildLoopbackAuthHeaders(healthUrl, token),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await doFetch(hubAuthToken);
    if (res.status === 401) {
      const paired = await pairWithLoopbackHub(targetBase);
      if (paired.ok && paired.token) {
        res = await doFetch(paired.token);
      }
    }
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const health = await res.json();
    return { ok: true, health };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Proxy JSON REST requests to the loopback `ge-hub` server with strict loopback gating,
 * pairing-token Bearer + X-MCP-Token auth headers, and automatic 401 re-pair retry.
 */
async function fetchLoopbackHubJson(
  pathAndQuery: string,
  opts?: {
    method?: 'GET' | 'POST';
    body?: unknown;
    timeoutMs?: number;
    baseOverride?: string;
  },
): Promise<Record<string, any>> {
  await waitForInitialization();

  const targetBase = opts?.baseOverride
    ? getLoopbackBaseUrl(opts.baseOverride)
    : getLoopbackBaseUrl(getServerUrl()) || 'http://localhost:3006';

  if (!targetBase) {
    return { ok: false, error: 'Configured server is not a loopback Hub URL' };
  }

  if (!hubAuthToken) {
    await pairWithLoopbackHub(targetBase).catch(() => {});
  }

  const method = opts?.method ?? 'GET';
  const timeoutMs = opts?.timeoutMs ?? 12_000;
  const fullUrl = `${targetBase}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`;
  const serializedBody = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;

  const doFetch = async (token: string | null) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = buildLoopbackAuthHeaders(fullUrl, token, {
        Accept: 'application/json',
        ...(serializedBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      });
      const cleanToken = typeof token === 'string' ? token.trim() : '';
      if (cleanToken) {
        headers.set('X-MCP-Token', cleanToken);
      }
      return await fetch(fullUrl, {
        method,
        cache: 'no-store',
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await doFetch(hubAuthToken);
    if (res.status === 401) {
      const paired = await pairWithLoopbackHub(targetBase);
      if (paired.ok && paired.token) {
        res = await doFetch(paired.token);
      }
    }

    const rawText = await res.text().catch(() => '');
    let parsed: Record<string, any> | null = null;
    if (rawText.trim()) {
      try {
        const candidate = JSON.parse(rawText);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, any>;
        }
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      return {
        ...(parsed ?? {}),
        ok: false,
        status: res.status,
        error:
          (typeof parsed?.error === 'string' && parsed.error) ||
          (typeof parsed?.message === 'string' && parsed.message) ||
          `HTTP ${res.status}${rawText ? `: ${rawText.slice(0, 180)}` : ''}`,
      };
    }

    if (parsed) {
      return { ok: parsed.ok !== false, ...parsed };
    }
    return { ok: true, text: rawText };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Optional Hub callback invoked by `swarm_spawn_workers({ autoWorktree: true })` to provision
 * `.worktrees/swarm-<name>` via the connected MCP Hub's `repo_worktree_manage` tool.
 */
async function createHubAutoWorktree(req: {
  workerName: string;
  dirName: string;
  branchName: string;
  repoPath?: string;
}): Promise<{ ok: boolean; worktreePath?: string; branchName?: string; note?: string; error?: string }> {
  try {
    await waitForInitialization();
    const loopbackBase = getLoopbackBaseUrl(getServerUrl());
    if (!loopbackBase) {
      return { ok: false, error: 'MCP Hub is not configured on loopback' };
    }
    if (!hubAuthToken) {
      await pairWithLoopbackHub(loopbackBase).catch(() => {});
    }
    if (!isMcpServerConnected()) {
      return { ok: false, error: 'MCP Hub is currently disconnected' };
    }

    const res = await Promise.race([
      callToolWithBackwardsCompatibility(
        getServerUrl(),
        'repo_worktree_manage',
        {
          action: 'create',
          dirName: req.dirName,
          branchName: req.branchName,
          ...(req.repoPath ? { repoPath: req.repoPath } : {}),
        },
        'swarm-auto-worktree',
        connectionType,
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Auto-worktree request timed out')), 12_000),
      ),
    ]);

    const rawText = Array.isArray(res?.content)
      ? res.content
          .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
          .map((c: any) => c.text)
          .join('\n')
      : typeof res === 'string'
        ? res
        : '';

    let parsed: Record<string, any> | null = null;
    if (rawText.trim().startsWith('{')) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (res?.isError === true || parsed?.ok === false) {
      return {
        ok: false,
        error: (typeof parsed?.error === 'string' && parsed.error) || rawText || 'repo_worktree_manage failed',
      };
    }

    if (typeof parsed?.worktreePath === 'string' && parsed.worktreePath.trim()) {
      return {
        ok: true,
        worktreePath: parsed.worktreePath.trim(),
        branchName: typeof parsed.branchName === 'string' ? parsed.branchName : req.branchName,
      };
    }

    return { ok: false, error: 'Hub worktree creation response did not include worktreePath' };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Best-effort enrichment of normalized MCP tools using `/v1/bridge/info` when tools lack
 * `annotations` (e.g. over legacy SSE transport).
 */
async function enrichToolsWithBridgeInfo(tools: any[]): Promise<any[]> {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const needsEnrichment = tools.some(t => t && t.annotations === undefined && t.readOnly === undefined);
  if (!needsEnrichment) return tools;

  const targetBase = getLoopbackBaseUrl(getServerUrl());
  if (!targetBase) return tools;

  const infoUrl = `${targetBase}/v1/bridge/info`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(infoUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: buildLoopbackAuthHeaders(infoUrl, hubAuthToken),
        signal: controller.signal,
      });
      if (!res.ok) return tools;
      const data = (await res.json()) as {
        tools?: Array<{ name: string; readOnly?: boolean; destructive?: boolean }>;
      };
      if (!Array.isArray(data?.tools)) return tools;
      const metaByName = new Map(data.tools.map(t => [t.name, t]));
      return tools.map(tool => {
        if (!tool || tool.annotations !== undefined || tool.readOnly !== undefined) return tool;
        const meta = metaByName.get(tool.name);
        if (!meta) return tool;
        const annotations: ToolAnnotations = {};
        if (typeof meta.readOnly === 'boolean') annotations.readOnlyHint = meta.readOnly;
        if (typeof meta.destructive === 'boolean') annotations.destructiveHint = meta.destructive;
        return {
          ...tool,
          ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
          ...(typeof meta.readOnly === 'boolean' ? { readOnly: meta.readOnly } : {}),
        };
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return tools;
  }
}

function isDefaultLoopbackSseUrl(rawUrl: string): URL | null {
  const parsed = normalizeLoopbackUrl(rawUrl);
  if (!parsed) return null;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (port === '3006' && pathname === '/sse') {
    return parsed;
  }
  return null;
}

/**
 * Initialize server URL from Chrome storage
 * Replaces mcpInterface initialization functionality
 */
async function initializeServerConfig(): Promise<void> {
  try {
    const result = (await api?.storage?.local?.get?.([
      'mcpServerUrl',
      'mcpConnectionType',
      HUB_TOKEN_STORAGE_KEY,
      HUB_MIGRATED_V040_KEY,
    ])) as {
      mcpServerUrl?: string;
      mcpConnectionType?: ConnectionType;
      mcpHubToken?: string;
      mcpHubUrlMigratedV040?: boolean;
    };

    hubAuthToken =
      typeof result.mcpHubToken === 'string' && result.mcpHubToken.trim().length > 0
        ? result.mcpHubToken.trim()
        : null;

    // One-time seamless upgrade of legacy default loopback `:3006/sse` -> `:3006/mcp` (Streamable HTTP).
    // Custom non-default SSE server URLs stay untouched.
    const storedUrl = typeof result.mcpServerUrl === 'string' ? result.mcpServerUrl.trim() : '';
    const legacyLoopbackSse = storedUrl ? isDefaultLoopbackSseUrl(storedUrl) : null;

    if (!storedUrl) {
      connectionType = (result.mcpConnectionType as ConnectionType) || DEFAULT_CONNECTION_TYPE;
      serverUrl =
        connectionType === 'websocket'
          ? DEFAULT_WEBSOCKET_URL
          : connectionType === 'sse'
            ? DEFAULT_SSE_URL
            : DEFAULT_STREAMABLE_HTTP_URL;
      if (!result.mcpConnectionType) {
        connectionType = 'streamable-http';
        serverUrl = DEFAULT_STREAMABLE_HTTP_URL;
      }
    } else if (legacyLoopbackSse && !result.mcpHubUrlMigratedV040) {
      connectionType = 'streamable-http';
      serverUrl = `${legacyLoopbackSse.origin}/mcp`;
      await api?.storage?.local
        ?.set?.({
          mcpServerUrl: serverUrl,
          mcpConnectionType: connectionType,
          [HUB_MIGRATED_V040_KEY]: true,
        })
        .catch(() => {});
    } else {
      const storedPath = (() => {
        try {
          return new URL(storedUrl).pathname.replace(/\/+$/, '');
        } catch {
          return '';
        }
      })();
      connectionType =
        (result.mcpConnectionType as ConnectionType) ||
        (storedUrl.startsWith('ws://') || storedUrl.startsWith('wss://')
          ? 'websocket'
          : storedPath === '/mcp' || storedPath.endsWith('/mcp')
            ? 'streamable-http'
            : 'sse');
      serverUrl = storedUrl;
    }

    isInitialized = true;

    logger.debug('[Background] Server config loaded from storage:', {
      url: serverUrl,
      type: connectionType,
      hasHubToken: Boolean(hubAuthToken),
    });
  } catch (error) {
    logger.warn('[Background] Failed to load server config from storage, using defaults:', error);
    connectionType = DEFAULT_CONNECTION_TYPE;
    serverUrl = DEFAULT_STREAMABLE_HTTP_URL;
    isInitialized = true;
  }
}

/**
 * Wait for initialization to complete
 * Replaces mcpInterface.waitForInitialization()
 */
async function waitForInitialization(): Promise<void> {
  while (!isInitialized) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * Get the current server URL
 * Replaces mcpInterface.getServerUrl()
 */
function getServerUrl(): string {
  return serverUrl;
}

/**
 * Update the server configuration
 * Replaces mcpInterface.updateServerUrl()
 */
function updateServerConfig(url: string, type?: ConnectionType): void {
  serverUrl = url;
  if (type) {
    connectionType = type;
  }
  logger.debug('[Background] Server config updated to:', { url, type: connectionType });
}

/**
 * Get connection status
 * Replaces mcpInterface.getConnectionStatus()
 */
function getConnectionStatus(): boolean {
  return isConnected;
}

/**
 * Update connection status
 * Replaces mcpInterface.updateConnectionStatus()
 */
// Connection-health telemetry (in memory; a restarted worker simply records a fresh connect).
let connectedAt = 0;
let pendingConnectReport = false; // sent with the tool list, once it is known
let nextDropCause: DropCause | undefined;
let lastProxyVersion = 'unknown';

function updateConnectionStatus(status: boolean): void {
  if (status && !isConnected) {
    void telemetry.connected(connectionType);
    connectedAt = Date.now();
    pendingConnectReport = true;
  }
  if (!status && isConnected) {
    void telemetry.conn.dropped({
      transport: connectionType,
      proxyVersion: lastProxyVersion,
      cause: nextDropCause ?? 'other',
      connectedMs: Date.now() - connectedAt,
      inFlight: getMcpDiagnostics().inFlight,
    });
  }
  nextDropCause = undefined;
  isConnected = status;
  logger.debug('[Background] Connection status updated to:', status);
}

/**
 * Get connection count
 * Replaces mcpInterface.getConnectionCount()
 */
function getConnectionCount(): number {
  return connectionCount;
}

/**
 * Increment connection count
 */
function incrementConnectionCount(): void {
  connectionCount++;
}

/**
 * Decrement connection count
 */
function decrementConnectionCount(): void {
  connectionCount = Math.max(0, connectionCount - 1);
}

// Define server connection state
let isConnecting = false;
let connectionAttemptCount = 0;
const MAX_CONNECTION_ATTEMPTS = 3;

/**
 * Enhanced error categorization for better tool vs connection error distinction
 * 
 * This function analyzes error messages to determine whether an error indicates
 * a connection problem (server unavailable) or a tool-specific issue (tool not found, invalid args, etc.)
 * This helps prevent unnecessary disconnection states when only tool execution fails.
 * 
 * @param error - The error to categorize
 * @returns Object containing categorization flags and category string
 */
function categorizeToolError(error: Error): { isConnectionError: boolean; isToolError: boolean; category: string } {
  const errorMessage = error.message.toLowerCase();

  // Tool-specific errors that definitely don't indicate connection issues
  const toolErrorPatterns = [
    /tool .* not found/i,
    /tool not found/i,
    /method not found/i,
    /invalid arguments/i,
    /invalid parameters/i,
    /mcp error -32602/i, // Invalid params
    /mcp error -32601/i, // Method not found
    /mcp error -32600/i, // Invalid request
    /tool '[^']+' is not available/i,
    /tool '[^']+' not found on server/i,
  ];

  // Connection-related errors that indicate server is unavailable
  const connectionErrorPatterns = [
    /connection refused/i,
    /econnrefused/i,
    /timeout/i,
    /etimedout/i,
    /enotfound/i,
    /network error/i,
    /server unavailable/i,
    /could not connect/i,
    /connection failed/i,
    /transport error/i,
    /fetch failed/i,
  ];

  // Check tool errors first (highest priority)
  if (toolErrorPatterns.some(pattern => pattern.test(errorMessage))) {
    return { isConnectionError: false, isToolError: true, category: 'tool_error' };
  }

  // Check connection errors
  if (connectionErrorPatterns.some(pattern => pattern.test(errorMessage))) {
    return { isConnectionError: true, isToolError: false, category: 'connection_error' };
  }

  // Default to tool error for ambiguous cases to prevent unnecessary disconnections
  return { isConnectionError: false, isToolError: true, category: 'unknown_tool_error' };
}

/**
 * Initialize the extension
 * 
 * This function is called once when the extension starts and handles:
 * - Theme initialization
 * - Server URL loading from storage
 * - Initial connection status check and broadcast
 * - Asynchronous server connection attempt if needed
 * - Initial tools fetching and broadcast if connected
 * 
 * The initialization is designed to be non-blocking and resilient to failures.
 */
async function initializeExtension() {
  logger.debug('Extension initializing...');

  // Initialize theme
  try {
    const theme = await exampleThemeStorage.get();
    logger.debug('Theme initialized:', theme);
  } catch (error) {
    logger.warn('Error initializing theme, continuing with defaults:', error);
  }

  // Initialize server configuration from storage
  await initializeServerConfig();

  // Wait for initialization to complete
  await waitForInitialization();

  // Get the loaded server URL
  const serverUrl = getServerUrl();
  logger.debug('Background script initialized with server URL:', serverUrl);

  // Set initial connection status
  updateConnectionStatus(false);

  // Initialize Remote Config Manager
  await initializeRemoteConfig();

  logger.debug('Extension initialized successfully');

  // After initialization is complete, attempt connection and broadcast initial status immediately
  const checkInitialConnectionStatus = async () => {
    const serverUrl = getServerUrl();
    
    logger.debug(`Attempting initial connection to ${serverUrl} with transport: ${connectionType}`);
    
    // Try to connect to the server immediately
    let isConnected = false;
    try {
      await tryConnectToServer(serverUrl, connectionType);
      // After connection attempt, check if we're actually connected
      isConnected = await checkMcpServerConnection();
      logger.debug(`Initial connection attempt result: ${isConnected ? 'connected' : 'failed'}`);
    } catch (error) {
      logger.debug(`Initial connection attempt failed: ${error instanceof Error ? error.message : String(error)}`);
      isConnected = false;
    }
    
    // Update and broadcast the actual connection status
    updateConnectionStatus(isConnected);
    broadcastConnectionStatusToContentScripts(isConnected);
    
    logger.debug(`Initial connection status broadcast: ${isConnected ? 'connected' : 'disconnected'}`);
    
    // If connected, also broadcast tools
    if (isConnected) {
      try {
        logger.debug('[Background] Server connected, fetching and broadcasting initial tools...');
        const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), false, connectionType);
        logger.debug(`Retrieved ${primitives.length} primitives for initial broadcast`);
        
        const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
        logger.debug(`Broadcasting ${tools.length} normalized initial tools`);
        
        broadcastToolsUpdateToContentScripts(tools);
      } catch (error) {
        logger.warn('[Background] Error broadcasting initial tools:', error);
      }
    }
  };
  
  // Run the initial connection attempt immediately; the telemetry heartbeat waits for it
  checkInitialConnectionStatus().finally(markConnectionChecked);
}

/**
 * Try to connect to the MCP server with retry logic
 * 
 * This function is separated from extension initialization to prevent blocking
 * and includes comprehensive error handling and retry logic with exponential backoff.
 * 
 * @param uri - The MCP server URI to connect to
 * @returns Promise that resolves when connection attempt is complete (success or failure)
 */
async function tryConnectToServer(uri: string, type: ConnectionType = connectionType): Promise<void> {
  if (isConnecting) {
    logger.debug('Connection attempt already in progress, skipping');
    return;
  }

  isConnecting = true;
  connectionAttemptCount++;

  logger.debug(
    `Attempting to connect to MCP server via ${type} (attempt ${connectionAttemptCount}/${MAX_CONNECTION_ATTEMPTS}): ${uri}`,
  );

  try {
    // Proactively auto-pair with loopback Hub when no token is cached yet (silent no-op if unavailable)
    const loopbackBase = getLoopbackBaseUrl(uri);
    if (loopbackBase && !hubAuthToken) {
      await pairWithLoopbackHub(loopbackBase).catch(() => {});
    }

    let activeUri = uri;
    let activeType = type;

    try {
      await runWithBackwardsCompatibility(activeUri, activeType);
    } catch (primaryErr: any) {
      // Seamless fallback to legacy `/sse` ONLY if talking to a pre-v0.4.0 loopback Hub that lacks `/mcp`
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      if (activeType === 'streamable-http' && loopbackBase && /404|405|not found/i.test(primaryMsg)) {
        const healthProbe = await fetchLoopbackHubHealth(loopbackBase);
        if (healthProbe.ok && healthProbe.health?.ok && healthProbe.health?.streamableHttp !== true) {
          logger.debug('[Background] Loopback Hub is pre-v0.4.0 (no /mcp); falling back to /sse for this session');
          activeUri = `${loopbackBase}/sse`;
          activeType = 'sse';
          updateServerConfig(activeUri, activeType);
          await runWithBackwardsCompatibility(activeUri, activeType);
        } else {
          throw primaryErr;
        }
      } else {
        throw primaryErr;
      }
    }

    logger.debug('MCP client connected successfully');
    updateConnectionStatus(true);
    broadcastConnectionStatusToContentScripts(true);
    
    // Also broadcast available tools after successful connection
    try {
      logger.debug('[Background] Connection successful, fetching and broadcasting tools...');
      const primitives = await getPrimitivesWithBackwardsCompatibility(activeUri, true, activeType);
      logger.debug(`Retrieved ${primitives.length} primitives after connection`);
      
      const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
      logger.debug(`Broadcasting ${tools.length} normalized tools after successful connection`);
      
      broadcastToolsUpdateToContentScripts(tools);
    } catch (toolsError) {
      logger.warn('[Background] Error broadcasting tools after connection:', toolsError);
    }
    
    connectionAttemptCount = 0; // Reset counter on success
    isConnecting = false; // Left true, the periodic check skipped forever and never noticed a lost server.
  } catch (error: any) {
    const errorCategory = categorizeToolError(error instanceof Error ? error : new Error(String(error)));

    logger.warn(`MCP server connection failed (${errorCategory.category}): ${error.message || String(error)}`);
    void telemetry.conn.connectFailed({ transport: type, message: error?.message, attempt: connectionAttemptCount });
    logger.debug('Extension will continue to function with limited capabilities');

    // Only update connection status for actual connection errors
    if (errorCategory.isConnectionError) {
      // An unreachable server is "disconnected", not an error (WebSocket said "Error" while SSE said "Disconnected").
      updateConnectionStatus(false);
      broadcastConnectionStatusToContentScripts(false);
    } else {
      logger.debug('Error categorized as tool-related, not updating connection status');
    }

    // Schedule another attempt if we haven't reached the limit
    if (connectionAttemptCount < MAX_CONNECTION_ATTEMPTS) {
      const delayMs = Math.min(5000 * connectionAttemptCount, 15000); // Exponential backoff with cap
      logger.debug(`Scheduling next connection attempt in ${delayMs / 1000} seconds...`);

      setTimeout(() => {
        isConnecting = false; // Reset connecting flag
        tryConnectToServer(getServerUrl(), connectionType).catch(() => {}); // Try again
      }, delayMs);
    } else {
      logger.debug('Maximum connection attempts reached. Will try again during periodic check.');
      // ENHANCED: Don't give up permanently - periodic checks will retry with reset state
      isConnecting = false;
    }
  } finally {
    if (connectionAttemptCount >= MAX_CONNECTION_ATTEMPTS) {
      isConnecting = false;
    }
  }
}

/** Applies a health result: on a change, store it, tell the pages, and on a drop start reconnecting. */
function applyStatus(ok: boolean, cause?: DropCause): void {
  if (ok === getConnectionStatus()) return;
  if (!ok) nextDropCause = cause;
  logger.debug(`Connection status changed: ${!ok} -> ${ok}`);
  updateConnectionStatus(ok);
  broadcastConnectionStatusToContentScripts(ok);
  if (!ok && !isConnecting) {
    connectionAttemptCount = 0;
    tryConnectToServer(getServerUrl(), connectionType).catch(() => {});
  }
}

// The client reports drops it noticed itself (WebSocket close, failed call): show them now, not at the next check.
// Connects and deliberate disconnects are handled by their callers, so only drops are acted on.
onMcpConnectionStatusChange(event => {
  if (!event.dropped) return;
  logger.debug('[Background] Connection dropped:', event.detail);
  applyStatus(false, /websocket/i.test(event.detail ?? '') ? 'socket_closed' : 'call_lost');
});

// One health check at a time; everyone asking while it runs shares it.
let lastHealthCheckAt = 0;
let healthCheckInFlight: Promise<boolean> | null = null;
function checkHealth(): Promise<boolean> {
  healthCheckInFlight ??= checkMcpServerConnection()
    .then(ok => {
      lastHealthCheckAt = Date.now();
      // also covers a check that finishes after the caller stopped waiting
      applyStatus(ok, getMcpDiagnostics().lastHealthFailure === 'timeout' ? 'health_timeout' : 'health_unreachable');
      return ok;
    })
    .finally(() => {
      healthCheckInFlight = null;
    });
  return healthCheckInFlight;
}

/**
 * Status for content scripts. Timers do not run while the worker is asleep, so the cached flag can lag:
 * if the last real check is old, run one now (bounded, so heartbeats stay inside their 5s timeout).
 */
const STATUS_MAX_AGE = 10000;
const STATUS_WAIT = 4000;
async function getFreshConnectionStatus(): Promise<boolean> {
  if (isConnecting || Date.now() - lastHealthCheckAt < STATUS_MAX_AGE) return getConnectionStatus();
  const wait = new Promise<boolean>(resolve => setTimeout(() => resolve(getConnectionStatus()), STATUS_WAIT));
  return Promise.race([checkHealth(), wait]);
}

// Set up a periodic connection check with enhanced recovery logic
const PERIODIC_CHECK_INTERVAL = 15000; // real ping each time, so a stopped proxy shows within ~15s
setInterval(async () => {
  if (isConnecting) {
    return; // Skip if already connecting
  }

  // checkHealth applies a change (store, broadcast, start reconnect) itself.
  const wasConnected = getConnectionStatus();
  const isConnected = await checkHealth();

  if (isConnected && !wasConnected) {
    // Came back without tryConnectToServer: also hand the pages the tools.
    try {
      const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), true, connectionType);
      const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
      broadcastToolsUpdateToContentScripts(tools);
    } catch (error) {
      logger.warn('[Background] Error broadcasting tools after status change:', error);
    }
  } else if (wasConnected === isConnected) {
    // Keep content scripts in sync even when nothing changed.
    broadcastConnectionStatusToContentScripts(isConnected);
  }

  // ENHANCED: If not connected and we're not in the middle of connecting, try to connect
  // Reset connection attempt count periodically to allow recovery from permanent failure state
  if (!isConnected && !isConnecting) {
    connectionAttemptCount = 0; // Reset counter for periodic checks
    logger.debug('Periodic check: MCP server not connected, attempting to connect');
    const serverUrl = getServerUrl();
    
    // Reset the client's failure state periodically to prevent permanent disconnection
    // This is critical to fix the issue where only browser restart would work
    try {
      logger.debug('[Background] Resetting MCP client connection state for periodic recovery attempt');
      resetMcpConnectionStateForRecovery(); // Use recovery reset instead of full reset
    } catch (error) {
      logger.warn('[Background] Error resetting MCP connection state:', error);
    }
    
    tryConnectToServer(serverUrl, connectionType).catch(() => {});
  }
}, PERIODIC_CHECK_INTERVAL);

// Log active connections periodically
setInterval(() => {
  const connectionCount = getConnectionCount();
  if (connectionCount > 0) {
    logger.debug(`Active MCP content script connections: ${connectionCount}`);
  }
}, 60000);

// --- Error Handling ---
// Listen for unhandled errors in the service worker
// Note: This may not catch all async errors perfectly depending on how they propagate
// Telemetry gets a code only, never the message or stack.
self.addEventListener('unhandledrejection', event => {
  logger.error('Unhandled rejection in service worker:', event.reason);
  void telemetry.error('sw_unhandled');
});

self.addEventListener('error', event => {
  logger.error('Uncaught error in service worker:', event.error);
  void telemetry.error('sw_unhandled');
});

// --- Lifecycle Events ---

api?.runtime?.onInstalled?.addListener?.(async (details: any) => {
  logger.debug('Extension installed or updated:', details.reason);
  void telemetry.installed(details.reason, details.previousVersion);
  // Both install and update: drop any uninstall URL persisted under this extension id.
  void telemetry.clearUninstallUrl();

  const currentVersion = api.runtime.getManifest().version;
  const installDate = new Date().toISOString();

  // Perform initial setup on first install
  if (details.reason === 'install') {
    logger.debug('Performing first-time installation setup.');

    await api.storage.local.set({ installDate, version: currentVersion });

    // Initialize Remote Config after installation
    if (remoteConfigManager && remoteConfigManager.initialized) {
      await remoteConfigManager.fetchConfig(true);
    }
    
  } else if (details.reason === 'update') {
    const previousVersion = details.previousVersion || 'unknown';
    logger.debug(`Extension updated from ${previousVersion} to ${currentVersion}`);

    // Store version information
    await api.storage.local.set({
      version: currentVersion,
      previousVersion: previousVersion,
      lastUpdateDate: new Date().toISOString()
    });

    // Notify Remote Config about version update
    if (remoteConfigManager && remoteConfigManager.initialized) {
      await remoteConfigManager.fetchConfig(true);
    }
    
    // Broadcast version update to content scripts
    setTimeout(() => {
      broadcastToAllTabs({
        type: 'app:version-updated',
        data: {
          oldVersion: previousVersion,
          newVersion: currentVersion,
          timestamp: Date.now(),
        },
      });
    }, 1000); // Delay to ensure content scripts are ready
  }

  // Re-initialize after install/update (optional, depending on setup)
  // initializeExtension().catch(err => logger.error("Error re-initializing after install:", err));
});

api?.runtime?.onStartup?.addListener?.(() => {
  logger.debug('Browser startup detected.');
  // Re-check connection on startup
  initializeExtension().catch(err => logger.error('Error initializing on startup:', err));
});

// Start extension initialization
initializeExtension()
  .then(() => {
    logger.debug('Extension startup complete');
  })
  .catch(error => {
    logger.error('Error during extension initialization:', error);
    logger.debug('Extension will continue running with limited functionality');
    markConnectionChecked();
  });

// --- Telemetry: daily heartbeat + rollup, once the initial connection check has settled ---
const telemetryTick = () =>
  connectionChecked.then(() => telemetry.tick({ connected: isConnected, transport: connectionType, tools: mcpToolCount }));
void telemetryTick();
// Clears the URL registered by older builds on every worker start; onInstalled covers updates.
void telemetry.clearUninstallUrl();
api?.alarms?.get?.(TELEMETRY_ALARM)?.then?.((a: any) => {
  // Re-creating on every worker start would reset the period, so only create it once.
  if (!a) void api?.alarms?.create?.(TELEMETRY_ALARM, { periodInMinutes: HEARTBEAT_EVERY_MINUTES });
})?.catch?.(() => {});
api?.alarms?.onAlarm?.addListener?.((a: any) => {
  if (a?.name === TELEMETRY_ALARM) void telemetryTick();
});

// Guard optional Chromium-only namespaces so Firefox MV3 background scripts stay resilient.
const optionalApi = api as { sidePanel?: any; offscreen?: any; storage?: { session?: unknown } } | undefined;
void optionalApi?.sidePanel?.setPanelBehavior;
void optionalApi?.offscreen?.hasDocument;
void optionalApi?.storage?.session;

logger.debug('Background script loaded');
logger.debug("Edit 'chrome-extension/src/background/index.ts' and save to reload.");

// --- Browser Bridge & Swarm wiring ---
initCaptureFlow();
initSwarmTools({ createWorktree: createHubAutoWorktree });

// Keep-alive port channels:
// 1. `mcp-swarm-worker-keepalive`: legacy Swarm worker keep-alive pings.
// 2. `mcp-tab-bg-keepalive`: v0.9.0 Unthrottled Background Tab Timer & Keep-Alive Service
//    so hidden Gemini tabs execute MCP delays without Chromium/Firefox 1000ms timer throttling.
const swarmKeepalivePorts = new Set<any>();
const tabBgKeepalivePorts = new Set<any>();

export function attachTabBgKeepalivePort(port: any): { getPendingTimerCount: () => number } {
  const pendingTimers = new Map<number | string, ReturnType<typeof setTimeout>>();
  let disconnected = false;
  tabBgKeepalivePorts.add(port);

  const cleanup = () => {
    if (disconnected) return;
    disconnected = true;
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    tabBgKeepalivePorts.delete(port);
  };

  try {
    port.onMessage?.addListener?.((msg: any) => {
      if (disconnected || !msg || typeof msg !== 'object') return;
      if (msg.type === 'mcp:bg-ping') {
        try {
          port.postMessage({ type: 'mcp:bg-pong', ts: Date.now() });
        } catch {
          cleanup();
        }
        return;
      }

      if (msg.type === 'mcp:bg-delay') {
        const id = msg.id;
        const validId =
          (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id.length > 0);
        if (!validId) return;

        const existing = pendingTimers.get(id);
        if (existing !== undefined) {
          clearTimeout(existing);
          pendingTimers.delete(id);
        }

        const rawMs = Number(msg.ms);
        const clampedMs = Number.isFinite(rawMs)
          ? Math.max(0, Math.min(MAX_BG_DELAY_MS, Math.floor(rawMs)))
          : 0;

        const timer = setTimeout(() => {
          pendingTimers.delete(id);
          if (disconnected) return;
          try {
            port.postMessage({ type: 'mcp:bg-delay-fire', id });
          } catch {
            cleanup();
          }
        }, clampedMs);
        pendingTimers.set(id, timer);
        return;
      }

      if (msg.type === 'mcp:bg-delay-cancel') {
        const id = msg.id;
        const existing = pendingTimers.get(id);
        if (existing !== undefined) {
          clearTimeout(existing);
          pendingTimers.delete(id);
        }
      }
    });

    port.onDisconnect?.addListener?.(() => {
      cleanup();
    });
  } catch {
    cleanup();
  }

  return {
    getPendingTimerCount: () => pendingTimers.size,
  };
}

api?.runtime?.onConnect?.addListener?.((port: any) => {
  if (!port) return;
  if (port.name === TAB_BG_KEEPALIVE_PORT_NAME) {
    attachTabBgKeepalivePort(port);
    return;
  }
  if (port.name !== SWARM_KEEPALIVE_PORT_NAME) return;
  swarmKeepalivePorts.add(port);
  try {
    port.onMessage?.addListener?.((msg: any) => {
      try {
        port.postMessage({
          type: 'pong',
          ts: Date.now(),
          ...(typeof msg?.workerName === 'string' ? { workerName: msg.workerName } : {}),
        });
      } catch {
        // Port closed before pong could be delivered
      }
    });
    port.onDisconnect?.addListener?.(() => {
      swarmKeepalivePorts.delete(port);
    });
  } catch {
    swarmKeepalivePorts.delete(port);
  }
});

// When browser-bridge settings change (e.g. tools toggled on/off), re-broadcast the
// merged tool list so the sidebar reflects the new toggle immediately.
api?.storage?.onChanged?.addListener?.((changes: Record<string, any>, area: string) => {
  if (area !== 'local') return;
  if (changes[HUB_TOKEN_STORAGE_KEY]) {
    const nextTok = changes[HUB_TOKEN_STORAGE_KEY].newValue;
    hubAuthToken = typeof nextTok === 'string' && nextTok.trim().length > 0 ? nextTok.trim() : null;
  }
  if (!changes['browser-bridge-settings']) return;
  (async () => {
    let mcpTools: any[] = [];
    if (isMcpServerConnected()) {
      try {
        const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), false, connectionType);
        mcpTools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
      } catch (error) {
        logger.warn('[Background] Could not refresh MCP tools on settings change:', error);
      }
    }
    broadcastToolsUpdateToContentScripts(mcpTools);
  })().catch(err => logger.error('[Background] Error broadcasting tools on settings change:', err));
});

// Granting browser access (from Settings or the access window) turns the AI browser tools on;
// the user can still switch either toggle off afterwards.
api?.permissions?.onAdded?.addListener?.((p: { origins?: string[] }) => {
  if (!p?.origins?.includes('<all_urls>')) return;
  void browserBridgeStorage.set(s => ({ ...s, browserToolsEnabled: true, browserControlEnabled: true }));
});

let grantWindowId: number | undefined;

// --- Enhanced Message Handling ---

api?.runtime?.onMessage?.addListener?.((message: any, sender: RuntimeMessageSender, sendResponse: (res?: any) => void) => {
  // Enhanced logging for debugging
  logger.debug('[Background] Received message:', {
    type: message.type || message.command,
    origin: message.origin || 'unknown',
    id: message.id,
    hasPayload: !!message.payload,
    from: sender.tab ? `tab-${sender.tab.id}` : 'extension'
  });

  // Browser Bridge: content script announcing it's ready to receive a queued capture
  if (message.type === 'browser-bridge:content-ready') {
    handleContentReady(sender, sendResponse);
    return true; // Async response
  }

  // Browser Bridge: user-initiated tab picker (NOT an AI tool call; not gated on browserToolsEnabled).
  // Still enforces denylist / excluded hosts / <all_urls> via the shared raw helpers.
  if (message.type === 'browser-bridge:list-tabs') {
    (async () => {
      const { domainDenylist } = await browserBridgeStorage.get();
      const [tabs, hasAllUrls] = await Promise.all([
        listTabsRaw(domainDenylist),
        api?.permissions?.contains ? api.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false) : Promise.resolve(false),
      ]);
      sendResponse({ success: true, tabs, senderTabId: sender.tab?.id, hasAllUrls });
    })().catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  if (message.type === 'browser-bridge:get-tab-content') {
    const { tabId, maxChars } = message.payload ?? {};
    readTabRaw(Number(tabId), { maxChars })
      .then(r => {
        if (r.ok) void telemetry.record('tab_attach', sender.url ?? sender.tab?.url);
        sendResponse(
          r.ok
            ? { success: true, title: r.title, url: r.url, content: r.content, truncated: r.truncated }
            : { success: false, error: r.error, needsPermission: r.needsPermission },
        );
      })
      .catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  // Content scripts can't call permissions.request, so open a small extension window
  // centered over the sender's window; one click there brings up the browser's own prompt.
  // Firefox only: usage statistics need the browser's data consent, which updaters were never asked for.
  if (message.type === 'telemetry:consent-needed') {
    (async () => {
      const perms = (await api?.permissions?.getAll?.()) as { data_collection?: string[] } | undefined;
      const { consentPromptDismissed } = (await api.storage.local.get('consentPromptDismissed')) as {
        consentPromptDismissed?: boolean;
      };
      const needed =
        !!perms?.data_collection &&
        !perms.data_collection.includes('technicalAndInteraction') &&
        (await telemetryStorage.get()).enabled &&
        !consentPromptDismissed;
      sendResponse({ needed });
    })().catch(() => sendResponse({ needed: false }));
    return true;
  }
  if (message.type === 'telemetry:consent-dismiss') {
    void api.storage.local.set({ consentPromptDismissed: true });
    return false;
  }

  if (message.type === 'browser-bridge:request-access' || message.type === 'telemetry:request-consent') {
    const page = message.type === 'telemetry:request-consent' ? '#consent' : '#grant';
    (async () => {
      // Re-clicking "Allow access" focuses the open window instead of stacking another.
      if (grantWindowId !== undefined && api?.windows?.update) {
        try {
          await api.windows.update(grantWindowId, { focused: true });
          return;
        } catch {
          grantWindowId = undefined; // closed since
        }
      }
      const targetUrl = api.runtime.getURL(`options/index.html${page}`);
      const width = 420;
      const height = 280;
      const parent =
        sender.tab?.windowId != null && api?.windows?.get
          ? await api.windows.get(sender.tab.windowId).catch(() => undefined)
          : undefined;
      const left = parent?.left !== undefined ? Math.round(parent.left + ((parent.width ?? width) - width) / 2) : undefined;
      const top = parent?.top !== undefined ? Math.round(parent.top + ((parent.height ?? height) - height) / 3) : undefined;
      if (api?.windows?.create) {
        try {
          const win = await api.windows.create({
            url: targetUrl,
            type: 'popup',
            width,
            height,
            ...(left !== undefined ? { left } : {}),
            ...(top !== undefined ? { top } : {}),
            focused: true,
          });
          grantWindowId = win?.id;
          return;
        } catch {
          // Fall back to opening a tab (e.g. Firefox Wayland/restricted window API)
        }
      }
      await api?.tabs?.create?.({ url: targetUrl, active: true });
    })().catch(e => logger.warn('[Background] Could not open access window:', e));
    return false;
  }

  // Custom instructions: content contexts delegate migration and edits to this
  // extension-wide serialized owner so a stale migration cannot overwrite a
  // confirmed save from another tab.
  if (message.type === CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE) {
    handleCustomInstructionsMutation(message, sendResponse);
    return true; // Async response
  }

  // Usage statistics from content scripts: only these features; the site comes from the sender URL.
  if (message.type === 'telemetry') {
    const where = sender.url ?? sender.tab?.url;
    if (sender.tab && ['auto_execute', 'chip', 'sidebar'].includes(message.feature)) {
      void telemetry.record(message.feature, where);
    } else if (sender.tab && message.feature === 'instructions') {
      void telemetry.instructions(where);
    } else if (sender.tab && message.feature === 'card') {
      void telemetry.card(where);
    } else if (sender.tab && message.feature === 'setup_copy') {
      void telemetry.setupCopied(where);
    }
    return false;
  }

  // Powertools Dashboard, Local Usage Store, and Multi-Tab Swarm direct messages.
  // Intercepted before the generic `mcp:` ContextBridge router so direct callers receive
  // compact top-level JSON responses (`{ ok, data }` / `{ assigned, ... }`).
  if (message.type === 'mcp:usage-record') {
    const rawEvent = message.event ?? message.payload?.event ?? message.payload;
    recordUsageEvent(rawEvent)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:usage-get-summary') {
    getUsageStoreData()
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:usage-set-active-account') {
    const accountId = message.accountId ?? message.payload?.accountId;
    const accountLabel = message.accountLabel ?? message.payload?.accountLabel;
    setActiveAccount(String(accountId ?? ''), accountLabel != null ? String(accountLabel) : undefined)
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:usage-set-caps') {
    const softCaps = message.softCaps ?? message.payload?.softCaps ?? {};
    const accountId = message.accountId ?? message.payload?.accountId;
    setUsageSoftCaps(softCaps, typeof accountId === 'string' ? accountId : undefined)
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:usage-clear') {
    const accountId = message.accountId ?? message.payload?.accountId;
    clearUsageHistory(typeof accountId === 'string' ? accountId : undefined)
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:open-dashboard') {
    (async () => {
      const dashboardUrl = api.runtime.getURL('dashboard/index.html');
      const existingTabs = (await api.tabs.query({})) as Array<{ id?: number; url?: string; windowId?: number }>;
      const match = existingTabs.find(t => typeof t.url === 'string' && t.url.startsWith(dashboardUrl) && t.id != null);
      if (match && match.id != null) {
        await api.tabs.update(match.id, { active: true });
        if (match.windowId != null && api?.windows?.update) {
          await api.windows.update(match.windowId, { focused: true }).catch(() => {});
        }
        sendResponse({ ok: true, tabId: match.id, focusedExisting: true });
        return;
      }
      const created = await api.tabs.create({ url: dashboardUrl, active: true });
      sendResponse({ ok: true, tabId: created?.id, focusedExisting: false });
    })().catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:browser-get-last-screenshot') {
    getLastTabScreenshot()
      .then(screenshot => sendResponse({ ok: true, screenshot }))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-worker-ready') {
    handleSwarmWorkerReady(sender)
      .then(result => sendResponse(result))
      .catch(() => sendResponse({ assigned: false }));
    return true;
  }

  if (message.type === 'mcp:swarm-worker-progress') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    handleSwarmWorkerProgress(
      {
        ...(typeof body.workerName === 'string' ? { workerName: body.workerName } : {}),
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
        ...(typeof body.currentActivity === 'string' ? { currentActivity: body.currentActivity } : {}),
        ...(typeof body.selectedModel === 'string' ? { selectedModel: body.selectedModel } : {}),
        ...(typeof body.chatUrl === 'string' ? { chatUrl: body.chatUrl } : {}),
      },
      sender,
    )
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-worker-report') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    handleSwarmWorkerReport(
      {
        workerName: body.workerName,
        text: body.text,
        isDone: body.isDone,
        error: body.error,
        ...(typeof body.selectedModel === 'string' ? { selectedModel: body.selectedModel } : {}),
        ...(typeof body.chatUrl === 'string' ? { chatUrl: body.chatUrl } : {}),
      },
      sender,
    )
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-get-state' || message.type === 'mcp:get-swarm-dashboard-state') {
    getSwarmDashboardState()
      .then(state => sendResponse(state))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-stop-all') {
    stopAllSwarmWorkers()
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-focus-worker') {
    const workerName = message.name ?? message.payload?.name ?? '';
    focusSwarmWorkerByName(String(workerName))
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-open-chat') {
    const workerName = message.name ?? message.payload?.name ?? '';
    openSwarmWorkerChatByName(String(workerName))
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-close-worker') {
    const workerName = message.name ?? message.payload?.name;
    const closeAll = Boolean(message.all ?? message.payload?.all);
    closeSwarmWorkerByName(workerName != null ? String(workerName) : undefined, closeAll)
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-post') {
    (async () => {
      const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
      const target = typeof body.target === 'string' ? body.target : '';
      const text = typeof body.message === 'string' ? body.message : '';
      const toolRes = await executeSwarmTool('swarm_post', { target, message: text }, sender);
      const rawText = Array.isArray(toolRes?.content)
        ? toolRes.content
            .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
        : '';
      let parsed: Record<string, any> | null = null;
      if (rawText.trim().startsWith('{')) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }
      if (parsed && typeof parsed === 'object') {
        sendResponse({
          ...parsed,
          ok: toolRes?.isError !== true && parsed.ok !== false,
        });
        return;
      }
      sendResponse({
        ok: toolRes?.isError !== true,
        ...(toolRes?.isError ? { error: rawText || 'Failed to post swarm message' } : { result: rawText }),
      });
    })().catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-spawn-tabs') {
    (async () => {
      const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
      const defaultBatchModel =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const accountHint =
        typeof body.accountHint === 'string' && body.accountHint.trim()
          ? body.accountHint.trim()
          : typeof body.accountEmail === 'string' && body.accountEmail.trim()
            ? body.accountEmail.trim()
            : undefined;
      const normalizedWorkers = Array.isArray(body.workers)
        ? body.workers.map((w: any) => {
            if (!w || typeof w !== 'object') return w;
            const workerModel =
              typeof w.model === 'string' && w.model.trim() ? w.model.trim() : defaultBatchModel;
            return {
              name: w.name,
              role: w.role,
              brief: w.brief,
              ...(workerModel ? { model: workerModel } : {}),
              ...(typeof w.site === 'string' && w.site.trim() ? { site: w.site.trim() } : {}),
              ...(typeof w.worktreePath === 'string' && w.worktreePath.trim()
                ? { worktreePath: w.worktreePath.trim() }
                : {}),
              ...(w.autoCloseOnDone !== undefined ? { autoCloseOnDone: Boolean(w.autoCloseOnDone) } : {}),
            };
          })
        : body.workers;
      const rawPreferredSite =
        typeof body.targetSite === 'string' && body.targetSite.trim()
          ? body.targetSite.trim().toLowerCase()
          : Array.isArray(normalizedWorkers) &&
              typeof normalizedWorkers[0]?.site === 'string' &&
              normalizedWorkers[0].site.trim()
            ? normalizedWorkers[0].site.trim().toLowerCase()
            : undefined;
      const preferredSite: SwarmWorkerSite | undefined =
        rawPreferredSite === 'business' || rawPreferredSite === 'gemini' ? rawPreferredSite : undefined;
      const effectiveSender = await resolveSwarmSenderFallback(sender, preferredSite);
      const toolRes = await executeSwarmTool(
        'swarm_spawn_workers',
        {
          workers: normalizedWorkers,
          ...(typeof body.windowMode === 'string' && body.windowMode.trim()
            ? { windowMode: body.windowMode.trim() }
            : {}),
          ...(body.dedicatedWindow !== undefined ? { dedicatedWindow: Boolean(body.dedicatedWindow) } : {}),
          ...(body.autoWorktree !== undefined ? { autoWorktree: Boolean(body.autoWorktree) } : {}),
          ...(body.autoCloseOnDone !== undefined ? { autoCloseOnDone: Boolean(body.autoCloseOnDone) } : {}),
          ...(typeof body.repoPath === 'string' && body.repoPath.trim() ? { repoPath: body.repoPath.trim() } : {}),
          ...(typeof body.targetSite === 'string' && body.targetSite.trim()
            ? { targetSite: body.targetSite.trim() }
            : {}),
          ...(accountHint ? { accountHint } : {}),
        },
        effectiveSender,
      );
      const rawText = Array.isArray(toolRes?.content)
        ? toolRes.content
            .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
        : '';
      let parsed: Record<string, any> | null = null;
      if (rawText.trim().startsWith('{')) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }
      if (parsed && typeof parsed === 'object') {
        sendResponse({
          ...parsed,
          ok: toolRes?.isError !== true && parsed.ok !== false,
        });
        return;
      }
      sendResponse({
        ok: toolRes?.isError !== true,
        ...(toolRes?.isError ? { error: rawText || 'Failed to spawn swarm tabs' } : { result: rawText }),
      });
    })().catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  // v0.7.0 Hybrid Hub CLI Swarm Pool REST Proxy messages (loopback-only with pairing auth)
  if (message.type === 'mcp:swarm-hub-agents') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    const limitNum = body.limit != null ? Number(body.limit) : NaN;
    const qs = Number.isFinite(limitNum) && limitNum > 0 ? `?limit=${Math.floor(limitNum)}` : '';
    fetchLoopbackHubJson(`/swarm/agents${qs}`, { method: 'GET', timeoutMs: 8_000 })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-hub-spawn') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    if (!Array.isArray(body.workers) || body.workers.length === 0) {
      sendResponse({ ok: false, error: 'workers must be a non-empty array' });
      return false;
    }
    fetchLoopbackHubJson('/swarm/agents/spawn', {
      method: 'POST',
      body: { workers: body.workers },
      timeoutMs: 30_000,
    })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-hub-logs') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (!runId) {
      sendResponse({ ok: false, error: 'runId is required' });
      return false;
    }
    const params = new URLSearchParams();
    if (body.sinceOffset !== undefined && Number.isFinite(Number(body.sinceOffset))) {
      params.set('sinceOffset', String(Math.max(0, Math.floor(Number(body.sinceOffset)))));
    }
    if (body.lastLines !== undefined && Number.isFinite(Number(body.lastLines))) {
      params.set('lastLines', String(Math.max(1, Math.floor(Number(body.lastLines)))));
    }
    const qs = params.toString();
    fetchLoopbackHubJson(`/swarm/agents/${encodeURIComponent(runId)}/logs${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      timeoutMs: 8_000,
    })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-hub-cancel') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    const cancelAll = Boolean(body.all);
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (!cancelAll && !runId) {
      sendResponse({ ok: false, error: 'Provide runId or all: true' });
      return false;
    }
    const endpoint = cancelAll
      ? '/swarm/agents/cancel-all'
      : `/swarm/agents/${encodeURIComponent(runId)}/cancel`;
    fetchLoopbackHubJson(endpoint, { method: 'POST', body: {}, timeoutMs: 10_000 })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:swarm-hub-merge') {
    const body = message.payload && typeof message.payload === 'object' ? message.payload : message;
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (!runId) {
      sendResponse({ ok: false, error: 'runId is required' });
      return false;
    }
    const mergePayload: Record<string, unknown> = {};
    if (body.action !== undefined) mergePayload.action = body.action;
    if (body.strategy !== undefined) mergePayload.strategy = body.strategy;
    if (body.cleanup !== undefined) mergePayload.cleanup = body.cleanup;
    fetchLoopbackHubJson(`/swarm/agents/${encodeURIComponent(runId)}/merge`, {
      method: 'POST',
      body: mergePayload,
      timeoutMs: 30_000,
    })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  // v0.4.0 Direct Hub Diagnostics, Auto-Pairing, Health, and 1-Click Undo messages
  if (message.type === 'mcp:pair-hub') {
    (async () => {
      await waitForInitialization();
      const baseOverride = typeof message.baseUrl === 'string'
        ? message.baseUrl
        : typeof message.payload?.baseUrl === 'string'
          ? message.payload.baseUrl
          : undefined;
      const paired = await pairWithLoopbackHub(baseOverride);
      if (paired.ok && paired.paired) {
        try {
          if (!isMcpServerConnected()) {
            await Promise.race([
              forceReconnectToMcpServer(getServerUrl(), connectionType),
              new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Reconnect timeout')), 6000)),
            ]);
            const nowConnected = await checkMcpServerConnection();
            updateConnectionStatus(nowConnected);
            broadcastConnectionStatusToContentScripts(nowConnected);
            if (nowConnected) {
              const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), true, connectionType);
              const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
              broadcastToolsUpdateToContentScripts(tools);
            }
          }
        } catch (reconnectErr) {
          logger.debug('[Background] Post-pair reconnect skipped/failed:', reconnectErr);
        }
      }
      sendResponse({
        ok: paired.ok,
        paired: paired.paired,
        version: paired.version,
        port: paired.port,
        ...(paired.error ? { error: paired.error } : {}),
      });
    })().catch(e => sendResponse({ ok: false, paired: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:get-hub-health') {
    (async () => {
      await waitForInitialization();
      const baseOverride = typeof message.baseUrl === 'string'
        ? message.baseUrl
        : typeof message.payload?.baseUrl === 'string'
          ? message.payload.baseUrl
          : undefined;
      const res = await fetchLoopbackHubHealth(baseOverride);
      const browserFamily = getBrowserFamily();
      if (res.ok && res.health && typeof res.health === 'object') {
        sendResponse({
          ...res,
          browserFamily,
          health: {
            ...res.health,
            browserFamily: typeof res.health.browserFamily === 'string' ? res.health.browserFamily : browserFamily,
          },
        });
        return;
      }
      sendResponse({ ...res, browserFamily });
    })().catch(e => sendResponse({ ok: false, browserFamily: getBrowserFamily(), error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  if (message.type === 'mcp:test-connection') {
    (async () => {
      await waitForInitialization();
      const t0 = Date.now();
      const loopbackBase = getLoopbackBaseUrl(getServerUrl());
      if (loopbackBase && !hubAuthToken) {
        await pairWithLoopbackHub(loopbackBase).catch(() => {});
      }

      const healthRes = await fetchLoopbackHubHealth();
      let listCount: number | undefined;
      let toolCallError: string | undefined;

      try {
        // Probe `vscode_list_workspaces` rather than `repo_list_files` so it succeeds even
        // when no workspace folder is open, while still proving `/mcp` + Bearer auth work.
        const res = await callToolWithBackwardsCompatibility(
          getServerUrl(),
          'vscode_list_workspaces',
          {},
          'diagnostics',
          connectionType,
        );
        const text = Array.isArray(res?.content)
          ? res.content
              .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
              .map((c: any) => c.text)
              .join('\n')
          : '';
        if (res?.isError !== true && text) {
          try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed?.liveInstances)) {
              listCount = parsed.liveInstances.length;
            } else if (Array.isArray(parsed?.entries)) {
              listCount = parsed.entries.length;
            }
          } catch {
            // Non-JSON text still indicates a healthy round trip
          }
        } else if (res?.isError === true) {
          toolCallError = text || 'vscode_list_workspaces returned an error';
        }
      } catch (err) {
        toolCallError = err instanceof Error ? err.message : String(err);
      }

      const latencyMs = Date.now() - t0;
      const health = healthRes.ok ? healthRes.health : undefined;
      // Never let `/health` mask a real `/mcp` auth or transport failure.
      const ok = !toolCallError;

      sendResponse({
        ok,
        latencyMs,
        count: typeof health?.tools === 'number' ? health.tools : listCount ?? mcpToolCount,
        version: typeof health?.version === 'string' ? health.version : undefined,
        transport: connectionType,
        browserFamily: getBrowserFamily(),
        ...(health?.platform !== undefined ? { platform: health.platform } : {}),
        ...(health?.arch !== undefined ? { arch: health.arch } : {}),
        ...(health?.hostMode !== undefined ? { hostMode: health.hostMode } : {}),
        ...(health?.activeEditor !== undefined ? { activeEditor: health.activeEditor } : {}),
        security: health?.security,
        ...(!ok ? { error: toolCallError || healthRes.error || 'Connection test failed' } : {}),
      });
    })().catch(e =>
      sendResponse({
        ok: false,
        latencyMs: 0,
        transport: connectionType,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    return true;
  }

  if (message.type === 'mcp:undo-edit') {
    (async () => {
      await waitForInitialization();
      const undoId = String(message.undoId ?? message.payload?.undoId ?? '').trim();
      if (!undoId) {
        sendResponse({ ok: false, error: 'undoId is required' });
        return;
      }

      const loopbackBase = getLoopbackBaseUrl(getServerUrl());
      if (loopbackBase && !hubAuthToken) {
        await pairWithLoopbackHub(loopbackBase).catch(() => {});
      }

      const res = await callToolWithBackwardsCompatibility(
        getServerUrl(),
        'repo_undo_edit',
        { undoId },
        'undo',
        connectionType,
      );
      const rawText = Array.isArray(res?.content)
        ? res.content
            .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
        : typeof res === 'string'
          ? res
          : '';

      let parsed: Record<string, any> | null = null;
      if (rawText.trim().startsWith('{')) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      if (res?.isError === true || parsed?.ok === false) {
        sendResponse({
          ok: false,
          error: parsed?.error || rawText || 'Undo edit failed',
        });
        return;
      }

      sendResponse({
        ok: true,
        path: typeof parsed?.path === 'string' ? parsed.path : undefined,
        restoredAction:
          typeof parsed?.restoredAction === 'string'
            ? parsed.restoredAction
            : typeof parsed?.action === 'string'
              ? parsed.action
              : 'restored',
      });
    })().catch(e => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* MCP ContextBridge integration                                       */
  /* ------------------------------------------------------------------ */
  if (typeof message.type === 'string' && message.type.startsWith('mcp:')) {
    // Handle MCP messages asynchronously
    handleMcpMessage(message, sender, sendResponse);
    return true; // Keep channel open for async response
  }

  /* ------------------------------------------------------------------ */
  /* Remote Config integration                                           */
  /* ------------------------------------------------------------------ */
  if (typeof message.type === 'string' && message.type.startsWith('remote-config:')) {
    // Handle Remote Config messages asynchronously
    handleRemoteConfigMessage(message, sender, sendResponse);
    return true; // Keep channel open for async response
  }

  // Fallback – message not handled here
  logger.debug('[Background] Message not handled, ignoring:', message.type || message.command);
  return false;
});

/**
 * Enhanced MCP message handler with proper error handling, type safety, and response formatting
 * 
 * @param message - The message received from the content script
 * @param sender - Chrome runtime message sender information
 * @param sendResponse - Callback function to send response back to sender
 */
async function handleMcpMessage(
  message: RequestMessage, 
  sender: RuntimeMessageSender, 
  sendResponse: (response: ResponseMessage) => void
) {
  const startTime = Date.now();
  const messageType = message.type as McpMessageType;
  
  try {
    let result: any = null;
    const payload = message.payload || {};

    logger.debug(`Processing MCP message: ${messageType}`);

    switch (messageType) {
      case 'mcp:call-tool': {
        const { toolName, args, adapterName } = payload as CallToolRequest & { adapterName?: string };
        if (!toolName) {
          throw new Error('Tool name is required');
        }

        // Virtual browser and swarm tools execute locally in the background, not over MCP.
        // Note: `swarm_dispatch_cli` is a VS Code Hub tool, so check the exact virtual swarm set.
        const isBrowserTool = toolName.startsWith('browser_');
        const isSwarmTool = isSwarmVirtualTool(toolName);
        const isVirtualTool = isBrowserTool || isSwarmTool;
        const where = sender.url ?? sender.tab?.url;
        const callStart = Date.now();
        const callCtx = () => ({ transport: connectionType, proxy_version: lastProxyVersion, duration: msBucket(Date.now() - callStart) });
        try {
          if (isBrowserTool) {
            logger.debug(`Executing local browser tool: ${toolName}`);
            result = await executeBrowserTool(toolName, args || {}, sender);
          } else if (isSwarmTool) {
            logger.debug(`Executing local swarm tool: ${toolName}`);
            const swarmArgs: Record<string, unknown> = { ...((args || {}) as Record<string, unknown>) };
            let swarmSender: SwarmMessageSender = sender;
            if (toolName === 'swarm_spawn_workers') {
              const payloadObj = payload as Record<string, unknown>;
              const forwardedAccountHint =
                typeof swarmArgs.accountHint === 'string' && swarmArgs.accountHint.trim()
                  ? swarmArgs.accountHint.trim()
                  : typeof swarmArgs.accountEmail === 'string' && swarmArgs.accountEmail.trim()
                    ? swarmArgs.accountEmail.trim()
                    : typeof payloadObj.accountHint === 'string' && payloadObj.accountHint.trim()
                      ? payloadObj.accountHint.trim()
                      : typeof payloadObj.accountEmail === 'string' && payloadObj.accountEmail.trim()
                        ? payloadObj.accountEmail.trim()
                        : undefined;
              if (forwardedAccountHint) {
                swarmArgs.accountHint = forwardedAccountHint;
              }
              const rawWorkers = Array.isArray(swarmArgs.workers) ? swarmArgs.workers : [];
              const firstWorker =
                rawWorkers[0] && typeof rawWorkers[0] === 'object'
                  ? (rawWorkers[0] as Record<string, unknown>)
                  : undefined;
              const rawTarget =
                typeof swarmArgs.targetSite === 'string' && swarmArgs.targetSite.trim()
                  ? swarmArgs.targetSite.trim().toLowerCase()
                  : typeof firstWorker?.site === 'string' && firstWorker.site.trim()
                    ? firstWorker.site.trim().toLowerCase()
                    : undefined;
              const preferredSite: SwarmWorkerSite | undefined =
                rawTarget === 'business' || rawTarget === 'gemini' ? rawTarget : undefined;
              swarmSender = await resolveSwarmSenderFallback(sender, preferredSite);
            }
            result = await executeSwarmTool(toolName, swarmArgs, swarmSender);
          } else {
            logger.debug(`Calling tool: ${toolName} from adapter: ${adapterName || 'unknown'}`);
            result = await callToolWithBackwardsCompatibility(
              getServerUrl(),
              toolName,
              args || {},
              adapterName,
              connectionType,
            );
          }
          result = truncateToolCallResult(result);
          logger.debug(`Tool call completed: ${toolName}`);
        } catch (error) {
          const reason = failReason(error instanceof Error ? error.message : String(error));
          if (!isVirtualTool) void telemetry.conn.toolCall({ ok: false, reason, ms: Date.now() - callStart });
          void telemetry
            .toolRun(isVirtualTool, false, where)
            .then(() => telemetry.error('tool_failed', where, reason, isVirtualTool ? {} : callCtx()));
          throw error;
        }
        const toolOk = result?.isError !== true;
        if (!isVirtualTool)
          void telemetry.conn.toolCall({ ok: toolOk, reason: toolOk ? undefined : 'tool_error', ms: Date.now() - callStart });
        void telemetry
          .toolRun(isVirtualTool, toolOk, where)
          .then(() => (toolOk ? undefined : telemetry.error('tool_failed', where, 'tool_error', isVirtualTool ? {} : callCtx())));
        break;
      }

      case 'mcp:get-connection-status': {
        logger.debug('[Background] Getting current connection status');
        
        // Double-check the connection status to ensure accuracy
        const actualStatus = await getFreshConnectionStatus(); // applies and broadcasts a change itself
        
        result = { 
          status: actualStatus ? 'connected' : 'disconnected',
          isConnected: actualStatus,
          timestamp: Date.now()
        };
        break;
      }

      case 'mcp:get-tools': {
        const { forceRefresh = false } = payload as GetToolsRequest;
        logger.debug(`Getting tools (forceRefresh: ${forceRefresh})`);

        let mcpTools: any[] = [];
        try {
          const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), forceRefresh, connectionType);
          logger.debug(`Retrieved ${primitives.length} primitives from server`);

          // Use the helper function to normalize tools with proper schema handling
          mcpTools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
          logger.debug(`Returning ${mcpTools.length} normalized tools to content script`);
        } catch (error) {
          logger.error('[Background] Error getting tools:', error);
          // Keep going with an empty MCP list so virtual browser tools still surface.
          mcpTools = [];
        }

        // Merge virtual browser tools (gated on browserToolsEnabled) and virtual swarm tools even when MCP is down.
        const browserTools = await getBrowserTools();
        const swarmTools = getSwarmTools();
        result = [...mcpTools, ...browserTools, ...swarmTools];
        break;
      }

      case 'mcp:force-reconnect': {
        logger.debug('[Background] Force reconnect requested via context bridge');
        void telemetry.conn.manualReconnect();
        
        try {
          // Broadcast reconnection started status
          broadcastConnectionStatusToContentScripts(false, 'Reconnecting...');
          
          logger.debug('[Background] Starting force reconnection process...');
          
          // ENHANCED: Reset connection state before attempting reconnection
          // This ensures we don't get blocked by consecutive failure limits
          resetMcpConnectionState();
          
          // Set a reasonable timeout for the reconnection process
          const reconnectionPromise = forceReconnectToMcpServer(getServerUrl(), connectionType);
          const timeoutPromise = new Promise<void>((_, reject) => 
            setTimeout(() => reject(new Error('Reconnection timeout after 20 seconds')), 20000)
          );
          
          await Promise.race([reconnectionPromise, timeoutPromise]);
          logger.debug('[Background] Force reconnect completed successfully');
          
          // Update connection status
          const isConnected = await checkMcpServerConnection();
          updateConnectionStatus(isConnected);
          pendingConnectReport ||= isConnected; // report the (possibly new) proxy version and tool count

          // Broadcast the new status to all content scripts
          broadcastConnectionStatusToContentScripts(isConnected);
          
          // If connected, also refresh and broadcast tools
          if (isConnected) {
            try {
              logger.debug('[Background] Fetching tools after successful reconnection...');
              const primitives = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), true, connectionType);
              logger.debug(`Retrieved ${primitives.length} primitives after reconnection`);
              
              const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
              logger.debug(`Broadcasting ${tools.length} normalized tools after reconnection`);
              
              broadcastToolsUpdateToContentScripts(tools);
            } catch (toolsError) {
              logger.error('[Background] Error fetching tools after reconnect:', toolsError);
            }
          }
          
          result = { isConnected, message: 'Reconnection completed' };
        } catch (error) {
          logger.error('[Background] Force reconnect failed:', error);
          void telemetry.conn.connectFailed({
            transport: connectionType,
            message: error instanceof Error ? error.message : String(error),
            attempt: 1,
          });
          
          // Update connection status
          const isConnected = await checkMcpServerConnection();
          updateConnectionStatus(isConnected);
          
          // Broadcast the failure status
          const errorMessage = error instanceof Error ? error.message : String(error);
          broadcastConnectionStatusToContentScripts(isConnected, errorMessage);
          
          result = { isConnected, error: errorMessage };
        }
        break;
      }

      case 'mcp:get-server-config': {
        const stored = ((await api.storage.local.get(['mcpServerUrl', 'mcpConnectionType'])) ?? {}) as {
          mcpServerUrl?: string;
          mcpConnectionType?: ConnectionType;
        };
        const defaultUrl =
          connectionType === 'websocket'
            ? DEFAULT_WEBSOCKET_URL
            : connectionType === 'streamable-http'
              ? DEFAULT_STREAMABLE_HTTP_URL
              : DEFAULT_SSE_URL;
        result = { 
          uri: stored.mcpServerUrl || defaultUrl,
          connectionType: stored.mcpConnectionType || connectionType
        };
        break;
      }

      case 'mcp:update-server-config': {
        const { config } = payload;
        if (!config || typeof config.uri !== 'string') {
          throw new Error('Invalid server config: uri is required');
        }

        // Auto-detect connection type from URI if not specified
        let newType = config.connectionType as ConnectionType;
        logger.debug(`Received connection type: ${config.connectionType}, parsed as: ${newType}`);
        if (!newType) {
          try {
            const url = new URL(config.uri);
            const pathname = url.pathname.replace(/\/+$/, '');
            newType =
              url.protocol === 'ws:' || url.protocol === 'wss:'
                ? 'websocket'
                : pathname === '/mcp' || pathname.endsWith('/mcp')
                  ? 'streamable-http'
                  : 'sse';
          } catch {
            newType = connectionType; // fallback to current type
          }
        }
        logger.debug(`Updating server config to: ${config.uri} (${newType})`);
        
        // Update storage and background script state
        await api.storage.local.set({ 
          mcpServerUrl: config.uri,
          mcpConnectionType: newType,
          [HUB_MIGRATED_V040_KEY]: true,
        });
        updateServerConfig(config.uri, newType);
        
        // Broadcast config update immediately
        broadcastConfigUpdateToContentScripts({ uri: config.uri, connectionType: newType });
        
        // Start async reconnection but don't block the response
        const reconnectPromise = (async () => {
          try {
            logger.debug('[Background] Starting async reconnection after config update...');
            void telemetry.conn.manualReconnect();
            await forceReconnectToMcpServer(config.uri, newType);
            const isConnected = await checkMcpServerConnection();
            updateConnectionStatus(isConnected);
            pendingConnectReport ||= isConnected;
            broadcastConnectionStatusToContentScripts(isConnected);
            logger.debug(`Async reconnection completed, connected: ${isConnected}`);
            
            // If connected, fetch and broadcast tools
            if (isConnected) {
              try {
                const primitives = await getPrimitivesWithBackwardsCompatibility(config.uri, true, newType);
                const tools = await enrichToolsWithBridgeInfo(normalizeTools(primitives));
                broadcastToolsUpdateToContentScripts(tools);
                logger.debug(`Broadcasted ${tools.length} normalized tools after config update`);
              } catch (toolError) {
                logger.warn('[Background] Failed to fetch tools after config update:', toolError);
              }
            }
          } catch (error) {
            logger.warn('[Background] Async reconnect after config update failed:', error);
            void telemetry.conn.connectFailed({
              transport: newType,
              message: error instanceof Error ? error.message : String(error),
              attempt: 1,
            });
            const isConnected = await checkMcpServerConnection();
            updateConnectionStatus(isConnected);
            const errorMessage = error instanceof Error ? error.message : String(error);
            broadcastConnectionStatusToContentScripts(isConnected, errorMessage);
          }
        })();
        
        // Don't await the reconnection, just start it
        reconnectPromise.catch(error => {
          logger.error('[Background] Unhandled error in async reconnection:', error);
        });
        
        result = { success: true };
        break;
      }

      case 'mcp:heartbeat': {
        // Handle heartbeat from content script
        const { timestamp } = payload;
        const isConnected = await getFreshConnectionStatus();
        
        result = {
          timestamp: Date.now(),
          isConnected,
          receivedTimestamp: timestamp
        };

        // Also broadcast heartbeat response via context bridge
        if (message.id) {
          // Send heartbeat response event to all tabs
          setTimeout(() => {
            broadcastToAllTabs({
              type: 'mcp:heartbeat-response',
              payload: { timestamp: Date.now(), isConnected },
              origin: 'background',
              timestamp: Date.now(),
            });
          }, 0);
        }
        break;
      }

      default:
        throw new Error(`Unhandled MCP message type: ${messageType}`);
    }

    // Calculate processing time
    const processingTime = Date.now() - startTime;
    logger.debug(`MCP message ${messageType} processed in ${processingTime}ms`);

    // Send successful response with proper structure
    sendResponse({ 
      type: `${messageType}:response`,
      payload: result,
      success: true,
      timestamp: Date.now(),
      processingTime,
      origin: 'background',
      id: message.id
    });
    
  } catch (error) {
    const processingTime = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    
    logger.error(`MCP message handling error (${processingTime}ms):`, error);
    
    // Send error response with proper structure
    sendResponse({ 
      type: `${messageType}:response`,
      error: errorMessage,
      success: false,
      timestamp: Date.now(),
      processingTime,
      origin: 'background',
      id: message.id
    });
  }
}

/**
 * Broadcast connection status to all content scripts via context bridge
 * 
 * @param isConnected - Whether the MCP server is connected
 * @param error - Optional error message if connection failed
 */
function broadcastConnectionStatusToContentScripts(isConnected: boolean, error?: string) {
  const status = error ? 'error' : (isConnected ? 'connected' : 'disconnected');
  
  logger.debug(`Broadcasting connection status: ${status} (connected: ${isConnected})`);
  
  const broadcastMessage: BaseMessage & { payload: ConnectionStatusChangedBroadcast } = {
    type: 'connection:status-changed',
    payload: {
      status: status as any, // Type assertion needed due to status calculation
      error: error || undefined,
      isConnected,
      timestamp: Date.now()
    },
    origin: 'background',
    timestamp: Date.now()
  };
  
  broadcastToAllTabs(broadcastMessage);
}

/**
 * Broadcast tools update to all content scripts via context bridge
 * 
 * @param tools - Array of available MCP tools
 */
async function broadcastToolsUpdateToContentScripts(mcpTools: any[]) {
  mcpToolCount = mcpTools.length;
  if (isConnected) void telemetry.toolsListed(connectionType, mcpTools.length);
  if (isConnected && pendingConnectReport) {
    pendingConnectReport = false;
    const d = getMcpDiagnostics();
    lastProxyVersion = proxyVersion(d.serverName, d.serverVersion);
    void telemetry.conn.connected({
      transport: connectionType,
      proxyVersion: lastProxyVersion,
      tools: mcpTools.length,
      servers: serverCount(mcpTools.map(t => String(t?.name ?? ''))),
    });
  }
  // Always fold in virtual browser tools (gated internally on settings) and virtual swarm tools.
  const browserTools = await getBrowserTools();
  const swarmTools = getSwarmTools();
  const tools = [...mcpTools, ...browserTools, ...swarmTools];
  logger.debug(`Broadcasting tools update to content scripts: ${tools.length} tools`);

  const broadcastMessage: BaseMessage & { payload: ToolUpdateBroadcast } = {
    type: 'mcp:tool-update',
    payload: {
      tools
    },
    origin: 'background',
    timestamp: Date.now()
  };

  broadcastToAllTabs(broadcastMessage);
}

/**
 * Broadcast server config update to all content scripts via context bridge
 * 
 * @param config - The updated server configuration
 */
function broadcastConfigUpdateToContentScripts(config: { uri: string; connectionType?: string }) {
  logger.debug(`Broadcasting config update to content scripts: ${config.uri}`);
  
  const broadcastMessage: BaseMessage & { payload: ServerConfigUpdatedBroadcast } = {
    type: 'mcp:server-config-updated',
    payload: {
      config: config as any // Type assertion due to partial config structure
    },
    origin: 'background',
    timestamp: Date.now()
  };
  
  broadcastToAllTabs(broadcastMessage);
}

/**
 * Enhanced Remote Config message handler
 * 
 * @param message - The message received from the content script
 * @param sender - Chrome runtime message sender information
 * @param sendResponse - Callback function to send response back to sender
 */
async function handleRemoteConfigMessage(
  message: any, 
  sender: RuntimeMessageSender, 
  sendResponse: (response: any) => void
) {
  const startTime = Date.now();
  
  try {
    logger.debug(`Processing Remote Config message: ${message.type}`);
    
    if (!remoteConfigManager || !remoteConfigManager.initialized) {
      throw new Error('Remote Config Manager not initialized');
    }
    
    let result: any = null;

    switch (message.type) {
      case 'remote-config:fetch': {
        const { force = false } = message.payload || {};
        logger.debug(`Fetching remote config (force: ${force})`);
        await remoteConfigManager.fetchConfig(force);
        result = { success: true, timestamp: Date.now() };
        break;
      }

      case 'remote-config:get-feature-flag': {
        const { flagName } = message.payload || {};
        if (!flagName) {
          throw new Error('Feature flag name is required');
        }
        
        logger.debug(`Getting feature flag: ${flagName}`);
        result = await remoteConfigManager.getFeatureFlag(flagName);
        break;
      }

      case 'remote-config:get-config': {
        const { key } = message.payload || {};
        if (key) {
          logger.debug(`Getting specific config for key: ${key}`);
          result = await remoteConfigManager.getSpecificConfig(key);
        } else {
          logger.debug('[Background] Getting all remote config');
          result = await remoteConfigManager.getAllConfig();
        }
        //development
        // logger.debug('[Background] Remote config retrieved:', result);
        break;
      }

      case 'remote-config:get-status': {
        logger.debug('[Background] Getting remote config status');
        result = {
          initialized: remoteConfigManager.initialized,
          lastFetchTime: await remoteConfigManager.getLastFetchTimePublic(),
          timestamp: Date.now()
        };
        break;
      }

      case 'remote-config:clear-cache': {
        logger.debug('[Background] Clearing remote config cache and refreshing');
        const success = await remoteConfigManager.clearCacheAndRefresh();
        result = {
          success,
          timestamp: Date.now()
        };
        break;
      }

      default:
        throw new Error(`Unknown remote config message type: ${message.type}`);
    }

    // Send success response
    const response = {
      success: true,
      data: result,
      processingTime: Date.now() - startTime,
      timestamp: Date.now()
    };
    
    logger.debug(`Remote Config message processed successfully: ${message.type} (${response.processingTime}ms)`);
    sendResponse(response);
    
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`Error processing Remote Config message ${message.type}:`, error);
    
    // Send error response
    const response = {
      success: false,
      error: errorMessage,
      processingTime: Date.now() - startTime,
      timestamp: Date.now()
    };
    
    sendResponse(response);
  }
}

/**
 * Initialize Remote Config Manager
 */
async function initializeRemoteConfig(): Promise<void> {
  try {
    remoteConfigManager = new RemoteConfigManager();
    await remoteConfigManager.initialize();
    logger.debug('[Background] Remote Config Manager initialized successfully');
    
    // Make RemoteConfigManager globally accessible for testing
    if (typeof globalThis !== 'undefined') {
      (globalThis as any).remoteConfigManager = remoteConfigManager;
      logger.debug('[Background] RemoteConfigManager is now accessible globally as window.remoteConfigManager');
    }
  } catch (error) {
    logger.error('[Background] Failed to initialize Remote Config Manager:', error);
    // Don't throw - let the extension continue without remote config
  }
}

