/**
 * Virtual "swarm" tool server (New-Chat Agent Orchestrator). Coordinates up to 12 concurrent
 * New-Chat Gemini Agents across business.gemini.google ("business") and gemini.google.com ("gemini")
 * with a shared message board persisted in storage.local['mcp_ge_swarm_v1'], user-configurable
 * concurrency limit in storage.local['mcp_swarm_max_workers'] (default 8, clamped 1..12), and
 * non-intrusive window placement in storage.local['mcp_swarm_window_mode']
 * ('background-pool' default | 'collapsed-group').
 */
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('SwarmTools');

const getApi = (): any => (globalThis as any).browser ?? (globalThis as any).chrome;

export type SwarmWorkerSite = 'business' | 'gemini';
export type SwarmWindowMode = 'background-pool' | 'collapsed-group';

export const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
export const SWARM_MAX_WORKERS_STORAGE_KEY = 'mcp_swarm_max_workers';
export const SWARM_WINDOW_MODE_STORAGE_KEY = 'mcp_swarm_window_mode';
export const ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY = 'mcp_ge_active_account_email';
const USAGE_STORE_STORAGE_KEY = 'mcp_ge_usage_v1';
export const DEFAULT_SWARM_WINDOW_MODE: SwarmWindowMode = 'background-pool';
export const MAX_CONCURRENT_SWARM_WORKERS = 12;
export const DEFAULT_SWARM_MAX_WORKERS = 8;
const MAX_BOARD_MESSAGES = 250;
const MAX_LIVE_PREVIEW_CHARS = 8000;
const MAX_CURRENT_ACTIVITY_CHARS = 180;
const AUTO_CLOSE_ON_DONE_DELAY_MS = 400;
const SESSION_IDENTITY_QUERY_PARAMS = ['csesidx', 'authuser', 'login_hint', 'pli'] as const;
const VALID_EMAIL_HINT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTH_REQUIRED_ACTIVITY = 'Waiting for Google account selection';
const AUTH_REQUIRED_ERROR =
  'Account sign-in / chooser required on auth.business.gemini.google. Click Focus to select your account.';
const SWARM_WORKER_URLS: Record<SwarmWorkerSite, string> = {
  business: 'https://business.gemini.google',
  gemini: 'https://gemini.google.com/app',
};

function parseSwarmWorkerSite(raw: unknown): SwarmWorkerSite | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'business' || normalized === 'gemini') return normalized;
  return undefined;
}

export function parseSwarmWindowMode(raw: unknown): SwarmWindowMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'background-pool' || normalized === 'collapsed-group') return normalized;
  return undefined;
}

function sanitizeChatUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isGeminiSwarmUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'business.gemini.google' || hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

export function isAuthRedirectUrl(url?: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === 'auth.business.gemini.google' || hostname === 'accounts.google.com';
  } catch {
    return false;
  }
}

function sanitizeAccountEmailHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) return undefined;
  return VALID_EMAIL_HINT_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeCurrentActivity(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_CURRENT_ACTIVITY_CHARS);
}

export function detectSwarmSiteFromUrl(url?: string): SwarmWorkerSite {
  if (typeof url === 'string' && url.trim()) {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      if (hostname === 'gemini.google.com') {
        return 'gemini';
      }
    } catch {
      // Fall back to business on malformed or non-HTTP URLs
    }
  }
  return 'business';
}

export function isGenericNewChatUrl(url?: string): boolean {
  if (!url || !url.trim()) return true;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true;
    const hostname = parsed.hostname.toLowerCase();
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    if (hostname === 'business.gemini.google') {
      return /^(?:\/u\/\d+)?(?:\/(?:home\/)?cid\/[^/]+|\/home)?$/i.test(normalizedPath);
    }
    if (hostname === 'gemini.google.com') {
      return /^(?:\/u\/\d+)?(?:\/app)?$/i.test(normalizedPath);
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Resolve the direct New-Chat URL for a target site while preserving the user's exact
 * Gemini Enterprise tenant (`/home/cid/<cid>` or `/cid/<cid>`), Google account slot (`/u/<n>`),
 * and multi-account session identity query params (`csesidx`, `authuser`, `login_hint`, `pli`)
 * from `callerTabUrl`, falling back to `authuser=<accountHint>` when no session identity param
 * is present so Google selects the signed-in account directly instead of redirecting to
 * `auth.business.gemini.google` ("Choose an account").
 */
export function resolveNewChatUrl(
  site: SwarmWorkerSite,
  callerTabUrl?: string,
  accountHint?: string,
): string {
  const raw = typeof callerTabUrl === 'string' ? callerTabUrl.trim() : '';
  let parsedCaller: URL | null = null;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') {
        parsedCaller = parsed;
      }
    } catch {
      parsedCaller = null;
    }
  }

  const validEmailHint = sanitizeAccountEmailHint(accountHint);
  const callerHost = parsedCaller?.hostname.toLowerCase() ?? '';

  if (site === 'business') {
    let baseUrl = SWARM_WORKER_URLS.business;
    const preserved = new Map<string, string>();

    if (parsedCaller && callerHost === 'business.gemini.google') {
      const cidMatch = parsedCaller.pathname.match(/^(\/u\/\d+)?\/(home\/)?cid\/([^/?#]+)/i);
      if (cidMatch) {
        const uPrefix = (cidMatch[1] ?? '').toLowerCase();
        const homePrefix = cidMatch[2] ? '/home' : '';
        const cid = cidMatch[3];
        baseUrl = `https://business.gemini.google${uPrefix}${homePrefix}/cid/${cid}`;
      } else {
        const uMatch = parsedCaller.pathname.match(/^(\/u\/\d+)(?:\/|$)/i);
        const uPrefix = uMatch ? uMatch[1].toLowerCase() : '';
        baseUrl = `https://business.gemini.google${uPrefix}`;
      }

      for (const key of SESSION_IDENTITY_QUERY_PARAMS) {
        const value = parsedCaller.searchParams.get(key);
        if (typeof value === 'string' && value.trim()) {
          preserved.set(key, value.trim());
        }
      }
    }

    const hasSessionIdentity = preserved.has('csesidx') || preserved.has('authuser');
    const query = new URLSearchParams();
    for (const key of SESSION_IDENTITY_QUERY_PARAMS) {
      const existing = preserved.get(key);
      if (existing) {
        query.set(key, existing);
      } else if (key === 'authuser' && !hasSessionIdentity && validEmailHint) {
        query.set('authuser', validEmailHint);
      }
    }

    const qs = query.toString();
    if (!qs) return baseUrl;
    const out = new URL(baseUrl);
    out.search = qs;
    return out.toString();
  }

  let uPrefix = '';
  let callerAuthUser: string | undefined;
  if (parsedCaller && callerHost === 'gemini.google.com') {
    const uMatch = parsedCaller.pathname.match(/^(\/u\/\d+)(?:\/|$)/i);
    if (uMatch) {
      uPrefix = uMatch[1].toLowerCase();
    }
    const rawAuthUser = parsedCaller.searchParams.get('authuser');
    if (typeof rawAuthUser === 'string' && rawAuthUser.trim()) {
      callerAuthUser = rawAuthUser.trim();
    }
  }

  const baseUrl = `https://gemini.google.com${uPrefix}/app`;
  const query = new URLSearchParams();
  if (callerAuthUser) {
    query.set('authuser', callerAuthUser);
  } else if (!uPrefix && validEmailHint) {
    query.set('authuser', validEmailHint);
  }
  const qs = query.toString();
  if (!qs) return baseUrl;
  const out = new URL(baseUrl);
  out.search = qs;
  return out.toString();
}

export function resolveSwarmWorkerUrl(
  site: SwarmWorkerSite,
  callerTabUrl?: string,
  accountHint?: string,
): string {
  return resolveNewChatUrl(site, callerTabUrl, accountHint);
}

function isMatchingGeminiTabUrl(url: unknown, preferredSite?: SwarmWorkerSite): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const hostname = new URL(url.trim()).hostname.toLowerCase();
    if (preferredSite === 'business') return hostname === 'business.gemini.google';
    if (preferredSite === 'gemini') return hostname === 'gemini.google.com';
    return hostname === 'business.gemini.google' || hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

function hasBusinessTenantCid(url: unknown): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'business.gemini.google') {
      return false;
    }
    return /^(\/u\/\d+)?\/(?:home\/)?cid\/[^/?#]+/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function hasSessionIdentityParam(url: unknown): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    return Boolean(
      parsed.searchParams.get('csesidx')?.trim() || parsed.searchParams.get('authuser')?.trim(),
    );
  } catch {
    return false;
  }
}

/**
 * When `mcp:swarm-spawn-tabs` or `swarm_spawn_workers` is invoked from an extension surface
 * such as the Dashboard or Popup (`chrome-extension://...` / `moz-extension://...` or missing tab),
 * resolve the most recent/active Gemini tab URL so `/home/cid/<cid>` and `/u/<n>/app` are preserved.
 */
export async function resolveSwarmSenderFallback(
  sender: SwarmMessageSender,
  preferredSite?: SwarmWorkerSite,
): Promise<SwarmMessageSender> {
  const senderTabUrl = typeof sender?.tab?.url === 'string' ? sender.tab.url.trim() : '';
  const senderUrl = typeof sender?.url === 'string' ? sender.url.trim() : '';
  const primaryUrl = senderTabUrl || senderUrl;
  const isExtensionOrigin = /^(?:chrome-extension|moz-extension):\/\//i.test(primaryUrl);

  if (primaryUrl && !isExtensionOrigin && isMatchingGeminiTabUrl(primaryUrl, preferredSite)) {
    return sender;
  }

  const api = getApi();
  if (typeof api?.tabs?.query !== 'function') {
    return sender;
  }

  const patterns =
    preferredSite === 'business'
      ? ['https://business.gemini.google/*']
      : preferredSite === 'gemini'
        ? ['https://gemini.google.com/*']
        : ['https://business.gemini.google/*', 'https://gemini.google.com/*'];

  let tabs: Array<{ id?: number; windowId?: number; url?: string; active?: boolean; lastAccessed?: number }> = [];
  try {
    const queried = await Promise.resolve(api.tabs.query({ url: patterns }));
    if (Array.isArray(queried)) {
      tabs = queried;
    }
  } catch {
    try {
      const allTabs = await Promise.resolve(api.tabs.query({}));
      if (Array.isArray(allTabs)) {
        tabs = allTabs;
      }
    } catch {
      return sender;
    }
  }

  const candidates = tabs.filter(t => isMatchingGeminiTabUrl(t?.url, preferredSite));
  if (candidates.length === 0) {
    return sender;
  }

  candidates.sort((a, b) => {
    if (preferredSite === 'business') {
      const aCid = hasBusinessTenantCid(a.url) ? 1 : 0;
      const bCid = hasBusinessTenantCid(b.url) ? 1 : 0;
      if (aCid !== bCid) return bCid - aCid;
    }
    const aAccessed = typeof a.lastAccessed === 'number' && Number.isFinite(a.lastAccessed) ? a.lastAccessed : 0;
    const bAccessed = typeof b.lastAccessed === 'number' && Number.isFinite(b.lastAccessed) ? b.lastAccessed : 0;
    if (aAccessed !== bAccessed) return bAccessed - aAccessed;
    const aActive = a.active ? 1 : 0;
    const bActive = b.active ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (!preferredSite) {
      const aCid = hasBusinessTenantCid(a.url) ? 1 : 0;
      const bCid = hasBusinessTenantCid(b.url) ? 1 : 0;
      if (aCid !== bCid) return bCid - aCid;
    }
    const aSession = hasSessionIdentityParam(a.url) ? 1 : 0;
    const bSession = hasSessionIdentityParam(b.url) ? 1 : 0;
    if (aSession !== bSession) return bSession - aSession;
    return (b.id ?? 0) - (a.id ?? 0);
  });

  let best = candidates[0];
  if (!preferredSite && best && isMatchingGeminiTabUrl(best.url, 'business') && !hasBusinessTenantCid(best.url)) {
    const bestBusinessWithCid = candidates.find(
      t => isMatchingGeminiTabUrl(t.url, 'business') && hasBusinessTenantCid(t.url),
    );
    if (bestBusinessWithCid) {
      best = bestBusinessWithCid;
    }
  }
  if (!best?.url) return sender;

  return {
    ...(sender ?? {}),
    tab: {
      ...(sender?.tab ?? {}),
      ...(typeof best.id === 'number' ? { id: best.id } : {}),
      ...(typeof best.windowId === 'number' ? { windowId: best.windowId } : {}),
      url: best.url,
    },
  };
}

export interface SwarmMessageSender {
  tab?: {
    id?: number;
    windowId?: number;
    url?: string;
  };
  url?: string;
  id?: string;
  frameId?: number;
}

export interface AutoWorktreeRequest {
  workerName: string;
  dirName: string;
  branchName: string;
  repoPath?: string;
}

export interface AutoWorktreeResult {
  ok: boolean;
  worktreePath?: string;
  branchName?: string;
  note?: string;
  error?: string;
}

export type AutoWorktreeCreator = (req: AutoWorktreeRequest) => Promise<AutoWorktreeResult>;

export interface SwarmToolsInitOptions {
  createWorktree?: AutoWorktreeCreator;
}

export type SwarmWorkerStatus =
  | 'spawning'
  | 'working'
  | 'waiting'
  | 'auth_required'
  | 'done'
  | 'error'
  | 'closed';

export interface SwarmWorker {
  name: string;
  role: string;
  brief: string;
  site?: SwarmWorkerSite;
  model?: string;
  requestedModel?: string;
  selectedModel?: string;
  chatUrl?: string;
  windowMode?: SwarmWindowMode;
  worktreePath?: string;
  autoCloseOnDone?: boolean;
  livePreview?: string;
  currentActivity?: string;
  tabId: number | null;
  status: SwarmWorkerStatus;
  createdAt: number;
  updatedAt: number;
  lastReportAt?: number;
  lastReportSnippet?: string;
  lastError?: string;
}

export interface SwarmMessage {
  seq: number;
  ts: number;
  from: string;
  target: string;
  text: string;
  isDone?: boolean;
  error?: string;
}

export interface SwarmStoreData {
  version: 1;
  seq: number;
  workers: Record<string, SwarmWorker>;
  messages: SwarmMessage[];
}

export interface SwarmTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
}

interface PendingAssignment {
  workerName: string;
  role: string;
  brief: string;
  site: SwarmWorkerSite;
  model?: string;
  worktreePath?: string;
  createdAt: number;
}

type SwarmWaitMode = 'any' | 'all' | 'message';

interface SwarmWaiter {
  since: number;
  waitFor: SwarmWaitMode;
  resolve: (reason: string) => void;
}

const pendingAssignmentsByTab = new Map<number, PendingAssignment>();
const pendingAutoCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();
const swarmWaiters = new Set<SwarmWaiter>();
let dedicatedSwarmWindowId: number | null = null;
let swarmTabGroupId: number | null = null;
let autoWorktreeCreator: AutoWorktreeCreator | null = null;

export function setSwarmAutoWorktreeCreator(creator: AutoWorktreeCreator | null): void {
  autoWorktreeCreator = creator;
}

export function clampMaxSwarmWorkers(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SWARM_MAX_WORKERS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SWARM_MAX_WORKERS;
  return Math.max(1, Math.min(MAX_CONCURRENT_SWARM_WORKERS, Math.floor(n)));
}

export async function getConfiguredMaxSwarmWorkers(): Promise<number> {
  try {
    const api = getApi();
    const stored = (await api?.storage?.local?.get?.(SWARM_MAX_WORKERS_STORAGE_KEY)) as
      | Record<string, unknown>
      | undefined;
    return clampMaxSwarmWorkers(stored?.[SWARM_MAX_WORKERS_STORAGE_KEY]);
  } catch (error) {
    logger.warn('[SwarmTools] Failed to read mcp_swarm_max_workers, using default:', error);
    return DEFAULT_SWARM_MAX_WORKERS;
  }
}

export async function getConfiguredSwarmWindowMode(): Promise<SwarmWindowMode> {
  try {
    const api = getApi();
    const stored = (await api?.storage?.local?.get?.(SWARM_WINDOW_MODE_STORAGE_KEY)) as
      | Record<string, unknown>
      | undefined;
    return parseSwarmWindowMode(stored?.[SWARM_WINDOW_MODE_STORAGE_KEY]) ?? DEFAULT_SWARM_WINDOW_MODE;
  } catch (error) {
    logger.warn('[SwarmTools] Failed to read mcp_swarm_window_mode, using default:', error);
    return DEFAULT_SWARM_WINDOW_MODE;
  }
}

const createEmptySwarmStore = (): SwarmStoreData => ({
  version: 1,
  seq: 0,
  workers: {},
  messages: [],
});

// Serialize all swarm state mutations so concurrent spawns, reports, and tab closes stay consistent.
let swarmQueue: Promise<unknown> = Promise.resolve();

function enqueueSwarm<T>(op: () => Promise<T>): Promise<T> {
  const next = swarmQueue.then(op, op);
  swarmQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const defineTool = (name: string, description: string, inputSchema: Record<string, unknown>): SwarmTool => ({
  name,
  description,
  input_schema: inputSchema,
  schema: JSON.stringify(inputSchema),
});

const noArgs = { type: 'object', properties: {}, additionalProperties: false } as const;

const SWARM_TOOLS: SwarmTool[] = [
  defineTool(
    'swarm_spawn_workers',
    'Spawn 1 to 12 concurrent New-Chat Gemini Agents on business.gemini.google ("business") or gemini.google.com ("gemini") (subject to user max worker limit, default 8, hard cap 12). Preserves the caller tenant (/home/cid/<cid>) and Google account (/u/<n>/app) for zero-redirect New Chats, creates tabs and auto-worktrees in parallel, supports minimized background-pool window placement (default) or collapsed-group, and optionally closes completed tabs via autoCloseOnDone while keeping chatUrl saved.',
    {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          description: 'List of New-Chat Agent definitions to spawn (up to user limit, max 12 active total).',
          minItems: 1,
          maxItems: MAX_CONCURRENT_SWARM_WORKERS,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Unique New-Chat Agent identifier (e.g. "backend-api", "ui-tests").' },
              role: { type: 'string', description: 'Agent role or specialty.' },
              brief: { type: 'string', description: 'Self-contained task instructions for the New-Chat Agent.' },
              site: {
                type: 'string',
                enum: ['business', 'gemini'],
                description:
                  'Optional target Gemini site for this agent ("business" for business.gemini.google, "gemini" for gemini.google.com/app). Overrides targetSite and caller tab site.',
              },
              model: {
                type: 'string',
                description:
                  'Optional per-agent Gemini model label to select in the New Chat picker (e.g. "Auto", "Gemini 2.5 Pro", "Gemini 2.5 Flash", "Thinking").',
              },
              worktreePath: { type: 'string', description: 'Optional git worktree path owned by this agent.' },
              autoCloseOnDone: {
                type: 'boolean',
                description:
                  'Optional per-agent override for autoCloseOnDone (when true, closes the background tab 400ms after isDone: true once chatUrl is saved).',
              },
            },
            required: ['name', 'role', 'brief'],
            additionalProperties: false,
          },
        },
        targetSite: {
          type: 'string',
          enum: ['business', 'gemini'],
          description:
            'Optional default Gemini site for spawned New-Chat Agents ("business" for business.gemini.google, "gemini" for gemini.google.com/app). Defaults to "gemini" when called from gemini.google.com, otherwise "business".',
        },
        windowMode: {
          type: 'string',
          enum: ['background-pool', 'collapsed-group'],
          description:
            'Non-intrusive window placement mode: "background-pool" (default — opens/reuses a single dedicated minimized background Agents Pool window with zero clutter in the main window) or "collapsed-group" (opens tabs in current window grouped into a single collapsed "Agents" tab group). Overrides stored mcp_swarm_window_mode and legacy dedicatedWindow.',
        },
        dedicatedWindow: {
          type: 'boolean',
          description:
            'Legacy alias for windowMode when windowMode is omitted: true uses "background-pool", false uses "collapsed-group".',
        },
        autoWorktree: {
          type: 'boolean',
          description:
            'When true and an agent has no explicit worktreePath, request the connected Hub to create .worktrees/swarm-<name> in parallel before launching the agent tabs.',
        },
        autoCloseOnDone: {
          type: 'boolean',
          description:
            'Optional (default false). When true, automatically closes a worker background tab 400ms after it reports isDone: true and its chatUrl is saved, leaving zero lingering tabs while keeping the New Chat in Gemini Recent and clickable via Open Chat.',
        },
        repoPath: {
          type: 'string',
          description: 'Optional repository directory path forwarded to the Hub when autoWorktree is true.',
        },
        accountHint: {
          type: 'string',
          description:
            'Optional signed-in Google account email fallback attached as authuser=<email> when caller URL lacks csesidx/authuser.',
        },
        accountEmail: {
          type: 'string',
          description: 'Alias for accountHint.',
        },
      },
      required: ['workers'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_wait',
    'Event-driven wait for Swarm worker reports, completions, errors, closures, or new board messages after `since` (zero polling). Returns immediately when already satisfied or wakes as soon as a worker reports or closes.',
    {
      type: 'object',
      properties: {
        since: {
          type: 'number',
          description: 'Last board sequence number seen by caller; wakes immediately if board headSeq is greater.',
        },
        waitFor: {
          type: 'string',
          enum: ['any', 'all', 'message'],
          description:
            'Wake condition: "any" (default — any worker report/error/close or new board message), "all" (all active workers settled), or "message" (any board message with seq > since).',
        },
        timeoutSec: {
          type: 'number',
          description: 'Maximum seconds to wait before returning (default 25, max 60).',
        },
      },
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_status',
    'Prune any closed worker tabs and return the live Swarm worker roster together with the current board head sequence number (headSeq).',
    noArgs,
  ),
  defineTool(
    'swarm_read_board',
    'Read messages posted to the shared Swarm message board after an optional sequence number `since` (default limit 30).',
    {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Return only messages with seq strictly greater than this number.' },
        limit: { type: 'number', description: 'Maximum messages to return (default 30, max 100).' },
      },
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_post',
    'Post a message to the shared Swarm board. If `target` matches an active worker name (or "all"), delivers the prompt directly to the worker tab(s).',
    {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target worker name (or "all" / "board").' },
        message: { type: 'string', description: 'Message or follow-up instruction to deliver.' },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_focus_worker',
    'Focus the browser tab and window of a live Swarm worker by name.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the worker whose tab should be focused.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_close_worker',
    'Close one Swarm worker tab by `name`, or close all open worker tabs when `all: true`, marking them closed in the roster.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Worker name to close (omit when using all: true).' },
        all: { type: 'boolean', description: 'Set true to close every active worker tab.' },
      },
      additionalProperties: false,
    },
  ),
];

const SWARM_TOOL_NAMES = new Set(SWARM_TOOLS.map(t => t.name));

export function getSwarmTools(): SwarmTool[] {
  return [...SWARM_TOOLS];
}

export function isSwarmVirtualTool(toolName: string): boolean {
  return SWARM_TOOL_NAMES.has(toolName);
}

const textResult = (payload: unknown, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

function sanitizeWorkerName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').slice(0, 64) : '';
}

function sanitizeWorktreeSlug(workerName: string): string {
  const cleaned = workerName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48);
  return cleaned || 'worker';
}

function normalizeStore(raw: unknown): SwarmStoreData {
  if (!raw || typeof raw !== 'object') return createEmptySwarmStore();
  const obj = raw as Record<string, unknown>;
  const seq = Number.isFinite(Number(obj.seq)) && Number(obj.seq) >= 0 ? Math.floor(Number(obj.seq)) : 0;

  const workers: Record<string, SwarmWorker> = {};
  if (obj.workers && typeof obj.workers === 'object') {
    for (const [key, val] of Object.entries(obj.workers as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const w = val as Record<string, unknown>;
      const name = sanitizeWorkerName(w.name ?? key);
      if (!name) continue;
      const validStatuses: SwarmWorkerStatus[] = [
        'spawning',
        'working',
        'waiting',
        'auth_required',
        'done',
        'error',
        'closed',
      ];
      const status = validStatuses.includes(w.status as SwarmWorkerStatus) ? (w.status as SwarmWorkerStatus) : 'closed';
      const site = parseSwarmWorkerSite(w.site);
      const windowMode = parseSwarmWindowMode(w.windowMode);
      const rawModel = typeof w.model === 'string' && w.model.trim() ? w.model.trim() : undefined;
      const rawRequestedModel =
        typeof w.requestedModel === 'string' && w.requestedModel.trim() ? w.requestedModel.trim() : undefined;
      const requestedModel = rawRequestedModel ?? rawModel;
      const model = rawModel ?? rawRequestedModel;
      const selectedModel =
        typeof w.selectedModel === 'string' && w.selectedModel.trim() ? w.selectedModel.trim() : undefined;
      const chatUrl = sanitizeChatUrl(w.chatUrl);
      const livePreview =
        typeof w.livePreview === 'string' && w.livePreview.length > 0
          ? w.livePreview.slice(0, MAX_LIVE_PREVIEW_CHARS)
          : undefined;
      const currentActivity = sanitizeCurrentActivity(w.currentActivity);
      workers[name] = {
        name,
        role: typeof w.role === 'string' ? w.role : 'worker',
        brief: typeof w.brief === 'string' ? w.brief : '',
        ...(site ? { site } : {}),
        ...(model ? { model } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        ...(selectedModel ? { selectedModel } : {}),
        ...(chatUrl ? { chatUrl } : {}),
        ...(windowMode ? { windowMode } : {}),
        ...(typeof w.worktreePath === 'string' && w.worktreePath.trim() ? { worktreePath: w.worktreePath.trim() } : {}),
        ...(typeof w.autoCloseOnDone === 'boolean' ? { autoCloseOnDone: w.autoCloseOnDone } : {}),
        ...(livePreview ? { livePreview } : {}),
        ...(currentActivity ? { currentActivity } : {}),
        tabId: typeof w.tabId === 'number' && Number.isFinite(w.tabId) ? w.tabId : null,
        status,
        createdAt: Number.isFinite(Number(w.createdAt)) ? Number(w.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(w.updatedAt)) ? Number(w.updatedAt) : Date.now(),
        ...(Number.isFinite(Number(w.lastReportAt)) ? { lastReportAt: Number(w.lastReportAt) } : {}),
        ...(typeof w.lastReportSnippet === 'string' ? { lastReportSnippet: w.lastReportSnippet } : {}),
        ...(typeof w.lastError === 'string' ? { lastError: w.lastError } : {}),
      };
    }
  }

  const messages: SwarmMessage[] = Array.isArray(obj.messages)
    ? obj.messages
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .slice(-MAX_BOARD_MESSAGES)
        .map(m => ({
          seq: Number.isFinite(Number(m.seq)) ? Math.floor(Number(m.seq)) : 0,
          ts: Number.isFinite(Number(m.ts)) ? Number(m.ts) : Date.now(),
          from: typeof m.from === 'string' ? m.from : 'system',
          target: typeof m.target === 'string' ? m.target : 'board',
          text: typeof m.text === 'string' ? m.text : '',
          ...(m.isDone !== undefined ? { isDone: Boolean(m.isDone) } : {}),
          ...(typeof m.error === 'string' && m.error ? { error: m.error } : {}),
        }))
    : [];

  return { version: 1, seq, workers, messages };
}

async function readSwarmRaw(): Promise<SwarmStoreData> {
  try {
    const api = getApi();
    const stored = (await api?.storage?.local?.get?.(SWARM_STORAGE_KEY)) as Record<string, unknown> | undefined;
    return normalizeStore(stored?.[SWARM_STORAGE_KEY]);
  } catch (error) {
    logger.warn('[SwarmTools] Failed to read swarm storage, using empty defaults:', error);
    return createEmptySwarmStore();
  }
}

async function writeSwarmRaw(data: SwarmStoreData): Promise<void> {
  if (data.messages.length > MAX_BOARD_MESSAGES) {
    data.messages = data.messages.slice(data.messages.length - MAX_BOARD_MESSAGES);
  }
  const api = getApi();
  await api?.storage?.local?.set?.({ [SWARM_STORAGE_KEY]: data });
}

function appendMessage(
  data: SwarmStoreData,
  from: string,
  target: string,
  text: string,
  extra?: { isDone?: boolean; error?: string },
): SwarmMessage {
  const msg: SwarmMessage = {
    seq: ++data.seq,
    ts: Date.now(),
    from,
    target,
    text,
    ...(extra?.isDone !== undefined ? { isDone: extra.isDone } : {}),
    ...(extra?.error ? { error: extra.error } : {}),
  };
  data.messages.push(msg);
  if (data.messages.length > MAX_BOARD_MESSAGES) {
    data.messages = data.messages.slice(data.messages.length - MAX_BOARD_MESSAGES);
  }
  return msg;
}

async function getTabSafe(tabId: number): Promise<{ id?: number; url?: string; windowId?: number } | null> {
  try {
    const api = getApi();
    if (!api?.tabs?.get) return null;
    const tab = await api.tabs.get(tabId);
    return tab && typeof tab === 'object' ? tab : null;
  } catch {
    return null;
  }
}

async function windowExists(windowId: number): Promise<boolean> {
  try {
    const api = getApi();
    if (!api?.windows?.get) return false;
    await api.windows.get(windowId);
    return true;
  } catch {
    return false;
  }
}

/** Verify all non-closed worker tabs are still alive; mark gone tabs as 'closed' and refresh live chatUrl. */
async function pruneClosedTabsInPlace(data: SwarmStoreData): Promise<boolean> {
  let changed = false;
  const candidates = Object.values(data.workers).filter(w => w.status !== 'closed');
  await Promise.all(
    candidates.map(async worker => {
      if (worker.tabId === null) {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
        return;
      }
      const tab = await getTabSafe(worker.tabId);
      if (!tab) {
        pendingAssignmentsByTab.delete(worker.tabId);
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
        return;
      }
      const liveUrl = sanitizeChatUrl(tab.url);
      if (liveUrl && isAuthRedirectUrl(liveUrl)) {
        if (
          worker.status !== 'auth_required' ||
          worker.currentActivity !== AUTH_REQUIRED_ACTIVITY ||
          worker.lastError !== AUTH_REQUIRED_ERROR
        ) {
          cancelPendingAutoClose(worker.name);
          worker.status = 'auth_required';
          worker.currentActivity = AUTH_REQUIRED_ACTIVITY;
          worker.lastError = AUTH_REQUIRED_ERROR;
          worker.updatedAt = Date.now();
          changed = true;
        }
      } else if (liveUrl && isGeminiSwarmUrl(liveUrl) && liveUrl !== worker.chatUrl) {
        worker.chatUrl = liveUrl;
        changed = true;
      }
    }),
  );
  return changed;
}

function countActiveWorkers(data: SwarmStoreData): number {
  return Object.values(data.workers).filter(w => w.status !== 'closed').length;
}

function countInFlightWorkers(data: SwarmStoreData): number {
  return Object.values(data.workers).filter(w => w.status === 'spawning' || w.status === 'working').length;
}

function evaluateWaitCondition(
  data: SwarmStoreData,
  since: number,
  waitFor: SwarmWaitMode,
  eventKind?: string,
): string | null {
  if (waitFor === 'message') {
    return data.seq > since ? eventKind || 'new_messages' : null;
  }

  const activeCount = countActiveWorkers(data);
  const inFlightCount = countInFlightWorkers(data);

  if (waitFor === 'all') {
    if (activeCount === 0) return eventKind || 'no_active_workers';
    if (inFlightCount === 0) return eventKind || 'all_settled';
    return null;
  }

  // waitFor === 'any'
  if (eventKind === 'worker_report' || eventKind === 'worker_closed' || eventKind === 'worker_auth_required') {
    return eventKind;
  }
  if (data.seq > since) {
    return eventKind || 'new_messages';
  }
  return null;
}

function notifySwarmWaiters(data: SwarmStoreData, eventKind: string): void {
  if (swarmWaiters.size === 0) return;
  for (const waiter of [...swarmWaiters]) {
    const reason = evaluateWaitCondition(data, waiter.since, waiter.waitFor, eventKind);
    if (reason) {
      swarmWaiters.delete(waiter);
      try {
        waiter.resolve(reason);
      } catch {
        // Ignore resolver errors
      }
    }
  }
}

function sortWorkersForDisplay(workersMap: Record<string, SwarmWorker>): SwarmWorker[] {
  return Object.values(workersMap).sort((a, b) => {
    const aOpen = a.status === 'closed' ? 1 : 0;
    const bOpen = b.status === 'closed' ? 1 : 0;
    if (aOpen !== bOpen) return aOpen - bOpen;
    return b.updatedAt - a.updatedAt;
  });
}

function cancelPendingAutoClose(workerName: string): void {
  const existing = pendingAutoCloseTimers.get(workerName);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingAutoCloseTimers.delete(workerName);
  }
}

function scheduleAutoCloseWorkerTab(workerName: string, expectedTabId: number): void {
  cancelPendingAutoClose(workerName);
  const timer = setTimeout(() => {
    pendingAutoCloseTimers.delete(workerName);
    void enqueueSwarm(async () => {
      const api = getApi();
      const data = await readSwarmRaw();
      const worker = data.workers[workerName];
      if (!worker || !worker.autoCloseOnDone || worker.status !== 'done' || worker.tabId !== expectedTabId) {
        return;
      }

      const liveTab = await getTabSafe(expectedTabId);
      const liveUrl = sanitizeChatUrl(liveTab?.url);
      if (
        liveUrl &&
        isGeminiSwarmUrl(liveUrl) &&
        (!worker.chatUrl || !isGenericNewChatUrl(liveUrl) || isGenericNewChatUrl(worker.chatUrl))
      ) {
        worker.chatUrl = liveUrl;
      }

      if (!sanitizeChatUrl(worker.chatUrl)) {
        return;
      }

      pendingAssignmentsByTab.delete(expectedTabId);
      try {
        await api?.tabs?.remove?.(expectedTabId);
      } catch {
        // Tab already closed.
      }

      worker.status = 'closed';
      worker.tabId = null;
      worker.updatedAt = Date.now();
      appendMessage(
        data,
        'system',
        worker.name,
        `[auto-closed] Closed completed worker tab (${worker.name}); chatUrl preserved.`,
      );
      if (countActiveWorkers(data) === 0) {
        swarmTabGroupId = null;
      }
      await writeSwarmRaw(data);
      notifySwarmWaiters(data, 'worker_closed');
    }).catch(err => {
      logger.warn(`[SwarmTools] Auto-close failed for worker "${workerName}":`, err);
    });
  }, AUTO_CLOSE_ON_DONE_DELAY_MS);
  pendingAutoCloseTimers.set(workerName, timer);
}

async function handleSwarmTabRemoved(tabId: number): Promise<void> {
  pendingAssignmentsByTab.delete(tabId);
  await enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const closedNames: string[] = [];
    for (const worker of Object.values(data.workers)) {
      if (worker.tabId === tabId && worker.status !== 'closed') {
        cancelPendingAutoClose(worker.name);
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        closedNames.push(worker.name);
      }
    }
    if (closedNames.length > 0) {
      appendMessage(
        data,
        'system',
        closedNames.join(', '),
        `[closed] Worker tab closed (${closedNames.join(', ')}).`,
      );
      await writeSwarmRaw(data);
      notifySwarmWaiters(data, 'worker_closed');
    }
  });
}

async function updateWorkerChatUrlByTabId(tabId: number, nextUrl: string): Promise<void> {
  await enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let changed = false;
    for (const worker of Object.values(data.workers)) {
      if (worker.tabId === tabId && worker.status !== 'closed' && worker.chatUrl !== nextUrl) {
        worker.chatUrl = nextUrl;
        changed = true;
      }
    }
    if (changed) {
      await writeSwarmRaw(data);
    }
  });
}

async function markWorkerAuthRequiredByTabId(tabId: number): Promise<void> {
  await enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let changed = false;
    const newlyAuthRequired: string[] = [];
    for (const worker of Object.values(data.workers)) {
      if (worker.tabId === tabId && worker.status !== 'closed') {
        cancelPendingAutoClose(worker.name);
        const wasAuthRequired = worker.status === 'auth_required';
        if (
          !wasAuthRequired ||
          worker.currentActivity !== AUTH_REQUIRED_ACTIVITY ||
          worker.lastError !== AUTH_REQUIRED_ERROR
        ) {
          worker.status = 'auth_required';
          worker.currentActivity = AUTH_REQUIRED_ACTIVITY;
          worker.lastError = AUTH_REQUIRED_ERROR;
          worker.updatedAt = Date.now();
          changed = true;
          if (!wasAuthRequired) {
            newlyAuthRequired.push(worker.name);
          }
        }
      }
    }
    if (changed) {
      if (newlyAuthRequired.length > 0) {
        appendMessage(
          data,
          'system',
          newlyAuthRequired.join(', '),
          `[auth_required] ${AUTH_REQUIRED_ERROR} (${newlyAuthRequired.join(', ')})`,
        );
      }
      await writeSwarmRaw(data);
      notifySwarmWaiters(data, 'worker_auth_required');
    }
  });
}

async function resolveStoredAccountEmailHint(): Promise<string | undefined> {
  try {
    const api = getApi();
    const getStorage = api?.storage?.local?.get;
    if (typeof getStorage !== 'function') return undefined;
    const [directStored, usageStored] = (await Promise.all([
      Promise.resolve(getStorage.call(api.storage.local, ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY)),
      Promise.resolve(getStorage.call(api.storage.local, USAGE_STORE_STORAGE_KEY)),
    ])) as [Record<string, unknown> | undefined, Record<string, unknown> | undefined];

    const directEmail = sanitizeAccountEmailHint(directStored?.[ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY]);
    if (directEmail) return directEmail;

    const usage = usageStored?.[USAGE_STORE_STORAGE_KEY];
    if (usage && typeof usage === 'object') {
      const usageObj = usage as {
        activeAccountId?: unknown;
        accounts?: Record<string, { id?: unknown; label?: unknown; lastSeenAt?: unknown }>;
      };
      const activeId =
        typeof usageObj.activeAccountId === 'string' && usageObj.activeAccountId.trim()
          ? usageObj.activeAccountId.trim()
          : undefined;
      const accounts = usageObj.accounts && typeof usageObj.accounts === 'object' ? usageObj.accounts : undefined;
      if (activeId) {
        const activeAcc = accounts?.[activeId];
        return (
          sanitizeAccountEmailHint(activeAcc?.label) ??
          sanitizeAccountEmailHint(activeAcc?.id) ??
          sanitizeAccountEmailHint(activeId)
        );
      }
      if (accounts) {
        const emailAccounts = Object.values(accounts)
          .map(acc => sanitizeAccountEmailHint(acc?.label) ?? sanitizeAccountEmailHint(acc?.id))
          .filter((email): email is string => Boolean(email));
        const uniqueEmails = [...new Set(emailAccounts)];
        if (uniqueEmails.length === 1) {
          return uniqueEmails[0];
        }
      }
    }
  } catch (error) {
    logger.warn('[SwarmTools] Failed to read active account email hint:', error);
  }
  return undefined;
}

let tabRemovedListenerRegistered = false;

/** Register lifecycle cleanup listeners once at background startup. */
export function initSwarmTools(options?: SwarmToolsInitOptions): void {
  if (options?.createWorktree) {
    autoWorktreeCreator = options.createWorktree;
  }
  if (tabRemovedListenerRegistered) return;
  tabRemovedListenerRegistered = true;
  const api = getApi();
  api?.tabs?.onRemoved?.addListener?.((tabId: number) => {
    void handleSwarmTabRemoved(tabId).catch(err =>
      logger.warn('[SwarmTools] Error handling tab removal cleanup:', err),
    );
  });
  api?.tabs?.onUpdated?.addListener?.(
    (tabId: number, changeInfo: { url?: string; status?: string } | undefined, tab?: { url?: string }) => {
      const candidateUrl = sanitizeChatUrl(changeInfo?.url) ?? sanitizeChatUrl(tab?.url);
      if (!candidateUrl) return;
      if (isAuthRedirectUrl(candidateUrl)) {
        void markWorkerAuthRequiredByTabId(tabId).catch(err =>
          logger.warn('[SwarmTools] Error marking worker auth_required:', err),
        );
        return;
      }
      if (!isGeminiSwarmUrl(candidateUrl)) return;
      void updateWorkerChatUrlByTabId(tabId, candidateUrl).catch(err =>
        logger.warn('[SwarmTools] Error updating worker chatUrl:', err),
      );
    },
  );
  api?.windows?.onRemoved?.addListener?.((windowId: number) => {
    if (dedicatedSwarmWindowId === windowId) {
      dedicatedSwarmWindowId = null;
    }
  });
}

interface SpawnInputWorker {
  name: string;
  role: string;
  brief: string;
  site: SwarmWorkerSite;
  model?: string;
  worktreePath?: string;
  autoCloseOnDone: boolean;
}

async function applyAntiDiscard(tabId: number): Promise<void> {
  try {
    const api = getApi();
    if (typeof api?.tabs?.update === 'function') {
      await api.tabs.update(tabId, { autoDiscardable: false });
    }
  } catch {
    // Chromium supports autoDiscardable; Firefox safely ignores
  }
}

async function tryGroupSwarmTabs(tabIds: number[], collapsed = true): Promise<void> {
  const api = getApi();
  if (tabIds.length === 0 || typeof api?.tabs?.group !== 'function') return;
  try {
    let groupId: number | undefined;
    if (swarmTabGroupId !== null) {
      try {
        groupId = await api.tabs.group({ groupId: swarmTabGroupId, tabIds });
      } catch {
        swarmTabGroupId = null;
      }
    }
    if (typeof groupId !== 'number') {
      groupId = await api.tabs.group({ tabIds });
    }
    if (typeof groupId === 'number') {
      swarmTabGroupId = groupId;
      if (typeof api?.tabGroups?.update === 'function') {
        try {
          await api.tabGroups.update(groupId, { title: 'Agents', color: 'cyan', collapsed });
        } catch {
          // Ignore tabGroups.update errors (unsupported on Firefox or restricted window modes)
        }
      }
    }
  } catch {
    // Tab grouping is optional (unsupported on Firefox or restricted window modes)
  }
}

async function spawnWorkers(args: Record<string, unknown>, callerTabUrl?: string) {
  const rawWorkers = args.workers;
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
    return textResult({ ok: false, error: 'workers must be a non-empty array of worker specs.' }, true);
  }

  let batchTargetSite: SwarmWorkerSite | undefined;
  if (args.targetSite !== undefined && args.targetSite !== null && args.targetSite !== '') {
    batchTargetSite = parseSwarmWorkerSite(args.targetSite);
    if (!batchTargetSite) {
      return textResult({ ok: false, error: 'targetSite must be "business" or "gemini".' }, true);
    }
  }
  const defaultSite: SwarmWorkerSite = batchTargetSite ?? detectSwarmSiteFromUrl(callerTabUrl);

  let effectiveWindowMode: SwarmWindowMode;
  if (args.windowMode !== undefined && args.windowMode !== null && args.windowMode !== '') {
    const parsedWindowMode = parseSwarmWindowMode(args.windowMode);
    if (!parsedWindowMode) {
      return textResult({ ok: false, error: 'windowMode must be "background-pool" or "collapsed-group".' }, true);
    }
    effectiveWindowMode = parsedWindowMode;
  } else if (args.dedicatedWindow !== undefined && args.dedicatedWindow !== null) {
    effectiveWindowMode = Boolean(args.dedicatedWindow) ? 'background-pool' : 'collapsed-group';
  } else {
    effectiveWindowMode = await getConfiguredSwarmWindowMode();
  }
  const useBackgroundPool = effectiveWindowMode === 'background-pool';
  const autoWorktree = Boolean(args.autoWorktree);
  const batchAutoCloseOnDone = Boolean(args.autoCloseOnDone);
  const repoPath =
    typeof args.repoPath === 'string' && args.repoPath.trim() ? args.repoPath.trim().slice(0, 400) : undefined;

  const parsed: SpawnInputWorker[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < rawWorkers.length; i++) {
    const item = rawWorkers[i];
    if (!item || typeof item !== 'object') {
      return textResult({ ok: false, error: `workers[${i}] must be an object.` }, true);
    }
    const obj = item as Record<string, unknown>;
    const name = sanitizeWorkerName(obj.name);
    const role = typeof obj.role === 'string' ? obj.role.trim().slice(0, 120) : '';
    const brief = typeof obj.brief === 'string' ? obj.brief.trim() : '';
    let workerSite: SwarmWorkerSite | undefined;
    if (obj.site !== undefined && obj.site !== null && obj.site !== '') {
      workerSite = parseSwarmWorkerSite(obj.site);
      if (!workerSite) {
        return textResult({ ok: false, error: `workers[${i}].site must be "business" or "gemini".` }, true);
      }
    }
    const site: SwarmWorkerSite = workerSite ?? defaultSite;
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 120) : undefined;
    const worktreePath =
      typeof obj.worktreePath === 'string' && obj.worktreePath.trim() ? obj.worktreePath.trim().slice(0, 400) : undefined;
    const autoCloseOnDone =
      obj.autoCloseOnDone !== undefined && obj.autoCloseOnDone !== null
        ? Boolean(obj.autoCloseOnDone)
        : batchAutoCloseOnDone;

    if (!name) return textResult({ ok: false, error: `workers[${i}].name is required.` }, true);
    if (!role) return textResult({ ok: false, error: `workers[${i}].role is required.` }, true);
    if (!brief) return textResult({ ok: false, error: `workers[${i}].brief is required.` }, true);
    if (seenNames.has(name)) {
      return textResult({ ok: false, error: `Duplicate worker name "${name}" in request.` }, true);
    }
    seenNames.add(name);
    parsed.push({ name, role, brief, site, model, worktreePath, autoCloseOnDone });
  }

  const maxWorkers = await getConfiguredMaxSwarmWorkers();
  if (parsed.length > maxWorkers) {
    return textResult(
      {
        ok: false,
        error: `Cannot spawn ${parsed.length} workers: configured maximum is ${maxWorkers} concurrent active workers (hard cap ${MAX_CONCURRENT_SWARM_WORKERS}).`,
        maxWorkers,
        hardCap: MAX_CONCURRENT_SWARM_WORKERS,
      },
      true,
    );
  }

  const explicitAccountHint =
    sanitizeAccountEmailHint(args.accountHint) ?? sanitizeAccountEmailHint(args.accountEmail);
  const effectiveAccountHint = explicitAccountHint ?? (await resolveStoredAccountEmailHint());

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const activeCount = countActiveWorkers(data);
    if (activeCount + parsed.length > maxWorkers) {
      await writeSwarmRaw(data);
      return textResult(
        {
          ok: false,
          error: `Worker limit exceeded: ${activeCount} active worker(s) already running, requested ${parsed.length}, configured maximum is ${maxWorkers} (hard cap ${MAX_CONCURRENT_SWARM_WORKERS}). Close finished workers with swarm_close_worker or raise mcp_swarm_max_workers.`,
          activeCount,
          maxWorkers,
          hardCap: MAX_CONCURRENT_SWARM_WORKERS,
        },
        true,
      );
    }

    for (const req of parsed) {
      const existing = data.workers[req.name];
      if (existing && existing.status !== 'closed') {
        await writeSwarmRaw(data);
        return textResult(
          {
            ok: false,
            error: `Worker "${req.name}" is already active (status: ${existing.status}, tabId: ${existing.tabId}). Choose another name or close it first.`,
          },
          true,
        );
      }
    }

    // Optional Auto-Worktree provisioning in parallel before launching worker tabs.
    const worktreeNotes: Record<string, string> = {};
    if (autoWorktree) {
      await Promise.all(
        parsed.map(async req => {
          if (req.worktreePath) return;
          const slug = sanitizeWorktreeSlug(req.name);
          const dirName = `swarm-${slug}`;
          const branchName = `swarm/${slug}`;
          if (!autoWorktreeCreator) {
            worktreeNotes[req.name] =
              `Auto-worktree skipped (no Hub worktree callback configured); expected .worktrees/${dirName}.`;
            return;
          }
          try {
            const wtRes = await autoWorktreeCreator({
              workerName: req.name,
              dirName,
              branchName,
              ...(repoPath ? { repoPath } : {}),
            });
            if (wtRes?.ok && typeof wtRes.worktreePath === 'string' && wtRes.worktreePath.trim()) {
              req.worktreePath = wtRes.worktreePath.trim().slice(0, 400);
            } else {
              worktreeNotes[req.name] =
                wtRes?.note ||
                `Auto-worktree skipped (${wtRes?.error || 'Hub returned no worktreePath'}); expected .worktrees/${dirName}.`;
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            worktreeNotes[req.name] = `Auto-worktree failed (${reason}); launched without isolated worktree.`;
          }
        }),
      );
    }

    const resolvedUrls = parsed.map(req => resolveNewChatUrl(req.site, callerTabUrl, effectiveAccountHint));
    const spawned: Array<{
      name: string;
      tabId: number;
      site: SwarmWorkerSite;
      windowMode: SwarmWindowMode;
      status: 'spawning';
      model?: string;
      requestedModel?: string;
      chatUrl?: string;
      worktreePath?: string;
      worktreeNote?: string;
      autoCloseOnDone?: boolean;
    }> = [];
    const createdTabIds: number[] = [];
    let targetWindowId: number | null = null;
    let createdNewDedicatedWindow = false;
    let firstWindowTab: { id?: number; url?: string } | null = null;
    const api = getApi();

    if (useBackgroundPool) {
      if (dedicatedSwarmWindowId !== null && (await windowExists(dedicatedSwarmWindowId))) {
        targetWindowId = dedicatedSwarmWindowId;
      } else {
        dedicatedSwarmWindowId = null;
        if (typeof api?.windows?.create === 'function') {
          const firstUrl = resolvedUrls[0];
          try {
            let win: { id?: number; tabs?: Array<{ id?: number; url?: string }> } | undefined;
            try {
              win = await api.windows.create({
                url: firstUrl,
                state: 'minimized',
                type: 'normal',
              });
            } catch (minimizedErr) {
              logger.warn(
                '[SwarmTools] Minimized Background Agents Pool window creation failed, falling back to unfocused window:',
                minimizedErr,
              );
              win = await api.windows.create({
                url: firstUrl,
                focused: false,
                type: 'normal',
              });
            }
            if (typeof win?.id === 'number') {
              dedicatedSwarmWindowId = win.id;
              targetWindowId = win.id;
              createdNewDedicatedWindow = true;
              if (Array.isArray(win.tabs) && typeof win.tabs[0]?.id === 'number') {
                firstWindowTab = win.tabs[0];
              }
            }
          } catch (winErr) {
            logger.warn(
              '[SwarmTools] Background Agents Pool window creation failed, falling back to collapsed group:',
              winErr,
            );
          }
        }
      }
    }

    const createWorkerTab = async (
      req: SpawnInputWorker,
      url: string,
    ): Promise<{ id: number; url?: string }> => {
      const createProps: Record<string, unknown> = {
        url,
        active: false,
        ...(targetWindowId !== null ? { windowId: targetWindowId } : {}),
      };
      const tab = await api.tabs.create(createProps);
      if (typeof tab?.id !== 'number') {
        throw new Error(`Browser failed to assign a tabId for worker "${req.name}".`);
      }
      createdTabIds.push(tab.id);
      await applyAntiDiscard(tab.id);
      return { id: tab.id, url: tab.url };
    };

    try {
      let tabResults: PromiseSettledResult<{ id: number; url?: string }>[];
      if (firstWindowTab && typeof firstWindowTab.id === 'number') {
        const firstTabId: number = firstWindowTab.id;
        const firstTabUrl = firstWindowTab.url;
        firstWindowTab = null;
        createdTabIds.push(firstTabId);
        tabResults = await Promise.allSettled([
          applyAntiDiscard(firstTabId).then(() => ({ id: firstTabId, url: firstTabUrl })),
          ...parsed.slice(1).map((req, idx) => createWorkerTab(req, resolvedUrls[idx + 1])),
        ]);
      } else {
        tabResults = await Promise.allSettled(
          parsed.map((req, idx) => createWorkerTab(req, resolvedUrls[idx])),
        );
      }

      const firstFailure = tabResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstFailure) {
        throw firstFailure.reason instanceof Error
          ? firstFailure.reason
          : new Error(String(firstFailure.reason));
      }

      const createdTabs = tabResults.map(
        r => (r as PromiseFulfilledResult<{ id: number; url?: string }>).value,
      );
      const orderedTabIds: number[] = [];

      for (let i = 0; i < parsed.length; i++) {
        const req = parsed[i];
        const tab = createdTabs[i];
        const tabId = tab.id;
        orderedTabIds.push(tabId);
        cancelPendingAutoClose(req.name);

        const now = Date.now();
        const createdTabUrl = sanitizeChatUrl(tab.url);
        const initialChatUrl =
          createdTabUrl && isGeminiSwarmUrl(createdTabUrl) ? createdTabUrl : resolvedUrls[i];
        const worker: SwarmWorker = {
          name: req.name,
          role: req.role,
          brief: req.brief,
          site: req.site,
          windowMode: effectiveWindowMode,
          ...(req.model ? { model: req.model, requestedModel: req.model } : {}),
          chatUrl: initialChatUrl,
          ...(req.worktreePath ? { worktreePath: req.worktreePath } : {}),
          ...(req.autoCloseOnDone ? { autoCloseOnDone: true } : {}),
          tabId,
          status: 'spawning',
          createdAt: now,
          updatedAt: now,
        };
        data.workers[req.name] = worker;

        pendingAssignmentsByTab.set(tabId, {
          workerName: req.name,
          role: req.role,
          brief: req.brief,
          site: req.site,
          model: req.model,
          worktreePath: req.worktreePath,
          createdAt: now,
        });

        appendMessage(
          data,
          'coordinator',
          req.name,
          `[spawn] role=${req.role} site=${req.site} mode=${effectiveWindowMode}${req.model ? ` model=${req.model}` : ''}${req.worktreePath ? ` worktree=${req.worktreePath}` : ''}${req.autoCloseOnDone ? ' autoCloseOnDone=true' : ''}\n${req.brief}`,
        );

        spawned.push({
          name: req.name,
          tabId,
          site: req.site,
          windowMode: effectiveWindowMode,
          status: 'spawning',
          ...(req.model ? { model: req.model, requestedModel: req.model } : {}),
          chatUrl: initialChatUrl,
          ...(req.worktreePath ? { worktreePath: req.worktreePath } : {}),
          ...(worktreeNotes[req.name] ? { worktreeNote: worktreeNotes[req.name] } : {}),
          ...(req.autoCloseOnDone ? { autoCloseOnDone: true } : {}),
        });
      }

      if (!useBackgroundPool || targetWindowId === null) {
        await tryGroupSwarmTabs(orderedTabIds, true);
      }
      await writeSwarmRaw(data);
      return textResult({
        ok: true,
        windowMode: effectiveWindowMode,
        spawned,
        headSeq: data.seq,
        activeCount: countActiveWorkers(data),
        maxWorkers,
        ...(batchAutoCloseOnDone ? { autoCloseOnDone: true } : {}),
        ...(targetWindowId !== null ? { poolWindowId: targetWindowId, dedicatedWindowId: targetWindowId } : {}),
        ...(Object.keys(worktreeNotes).length > 0 ? { worktreeNotes } : {}),
      });
    } catch (err) {
      // Roll back any tabs created before the failure so no orphan tabs remain.
      if (firstWindowTab && typeof firstWindowTab.id === 'number') {
        createdTabIds.push(firstWindowTab.id);
      }
      await Promise.allSettled(
        createdTabIds.map(async tabId => {
          pendingAssignmentsByTab.delete(tabId);
          try {
            await api?.tabs?.remove?.(tabId);
          } catch {
            // Ignore cleanup errors.
          }
        }),
      );
      if (createdNewDedicatedWindow) {
        dedicatedSwarmWindowId = null;
      }
      throw err;
    }
  });
}

async function waitForSwarmEvents(args: Record<string, unknown>) {
  const hasExplicitSince = args.since != null && Number.isFinite(Number(args.since));
  const explicitSince = hasExplicitSince ? Math.max(0, Math.floor(Number(args.since))) : 0;
  const rawWaitFor = typeof args.waitFor === 'string' ? args.waitFor.trim().toLowerCase() : 'any';
  const waitFor: SwarmWaitMode =
    rawWaitFor === 'all' || rawWaitFor === 'message' || rawWaitFor === 'any' ? rawWaitFor : 'any';
  const rawTimeout = args.timeoutSec != null ? Number(args.timeoutSec) : 25;
  const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(1, Math.min(60, Math.round(rawTimeout))) : 25;

  let waiter: SwarmWaiter | null = null;
  let waitPromise: Promise<string> | null = null;
  let effectiveSince = explicitSince;

  // Perform the initial check and register any event-driven waiter atomically inside enqueueSwarm
  // so no worker report or tab-close notification can slip between the check and registration.
  const immediate = await enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    effectiveSince = hasExplicitSince ? explicitSince : data.seq;

    const activeCount = countActiveWorkers(data);
    const inFlightCount = countInFlightWorkers(data);

    let immediateReason: string | null = null;
    if (waitFor === 'message') {
      if (hasExplicitSince && data.seq > effectiveSince) {
        immediateReason = 'new_messages';
      }
    } else if (waitFor === 'all') {
      if (activeCount === 0) {
        immediateReason = 'no_active_workers';
      } else if (inFlightCount === 0) {
        immediateReason = 'all_settled';
      }
    } else {
      // waitFor === 'any'
      if (hasExplicitSince && data.seq > effectiveSince) {
        immediateReason = 'new_messages';
      } else if (activeCount === 0) {
        immediateReason = 'no_active_workers';
      } else if (!hasExplicitSince && inFlightCount === 0) {
        immediateReason = 'workers_settled';
      }
    }

    if (immediateReason) {
      const filteredMessages = data.messages.filter(m => m.seq > effectiveSince).slice(0, 50);
      const messages =
        filteredMessages.length > 0 || hasExplicitSince ? filteredMessages : data.messages.slice(-20);
      return {
        ok: true,
        woken: true,
        reason: immediateReason,
        headSeq: data.seq,
        activeCount,
        workers: sortWorkersForDisplay(data.workers),
        messages,
      };
    }

    waitPromise = new Promise<string>(resolve => {
      waiter = {
        since: effectiveSince,
        waitFor,
        resolve,
      };
      swarmWaiters.add(waiter);
    });
    return null;
  });

  if (immediate) {
    return textResult(immediate);
  }

  // Sleep without holding the swarm mutex; resolves immediately on report/close or on timeout.
  let wakeReason = 'timeout';
  let wokeByEvent = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const outcome = await Promise.race([
      (waitPromise as unknown as Promise<string>).then(reason => ({ woken: true, reason })),
      new Promise<{ woken: false; reason: string }>(resolve => {
        timer = setTimeout(() => resolve({ woken: false, reason: 'timeout' }), timeoutSec * 1000);
      }),
    ]);
    wokeByEvent = outcome.woken;
    wakeReason = outcome.reason;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (waiter) swarmWaiters.delete(waiter);
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    const messages = data.messages.filter(m => m.seq > effectiveSince).slice(0, 50);
    return textResult({
      ok: true,
      woken: wokeByEvent,
      reason: wakeReason,
      headSeq: data.seq,
      activeCount: countActiveWorkers(data),
      workers: sortWorkersForDisplay(data.workers),
      messages,
    });
  });
}

async function getStatus() {
  const [maxWorkers, windowMode] = await Promise.all([
    getConfiguredMaxSwarmWorkers(),
    getConfiguredSwarmWindowMode(),
  ]);
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    const workers = sortWorkersForDisplay(data.workers);
    const activeCount = countActiveWorkers(data);
    return textResult({
      ok: true,
      headSeq: data.seq,
      activeCount,
      maxWorkers,
      hardCap: MAX_CONCURRENT_SWARM_WORKERS,
      windowMode,
      workers,
    });
  });
}

async function readBoard(args: Record<string, unknown>) {
  const sinceRaw = args.since != null ? Number(args.since) : 0;
  const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0;
  const limitRaw = args.limit != null ? Number(args.limit) : 30;
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 30;

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const filtered = since > 0 ? data.messages.filter(m => m.seq > since) : data.messages;
    const messages = since > 0 ? filtered.slice(0, limit) : filtered.slice(-limit);
    return textResult({
      ok: true,
      headSeq: data.seq,
      since,
      count: messages.length,
      messages,
    });
  });
}

async function postToBoard(args: Record<string, unknown>) {
  const target = sanitizeWorkerName(args.target) || 'board';
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) {
    return textResult({ ok: false, error: 'message must be a non-empty string.' }, true);
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const entry = appendMessage(data, 'coordinator', target, message);

    const targetsToDeliver: SwarmWorker[] = [];
    if (target.toLowerCase() === 'all') {
      for (const w of Object.values(data.workers)) {
        if (w.status !== 'closed' && w.tabId !== null) targetsToDeliver.push(w);
      }
    } else if (data.workers[target]) {
      const w = data.workers[target];
      if (w.status !== 'closed' && w.tabId !== null) {
        targetsToDeliver.push(w);
      }
    }

    const api = getApi();
    const deliveries: Array<{ workerName: string; tabId: number; delivered: boolean; error?: string }> = [];
    for (const worker of targetsToDeliver) {
      const tabId = worker.tabId as number;
      try {
        await api.tabs.sendMessage(tabId, {
          type: 'mcp:swarm-deliver-prompt',
          workerName: worker.name,
          prompt: message,
        });
        cancelPendingAutoClose(worker.name);
        worker.status = 'working';
        worker.currentActivity = 'Processing follow-up';
        delete worker.lastError;
        worker.updatedAt = Date.now();
        deliveries.push({ workerName: worker.name, tabId, delivered: true });
      } catch (err) {
        deliveries.push({
          workerName: worker.name,
          tabId,
          delivered: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await writeSwarmRaw(data);
    notifySwarmWaiters(data, 'board_message');
    return textResult({
      ok: true,
      seq: entry.seq,
      target,
      delivered: deliveries.some(d => d.delivered),
      deliveries,
    });
  });
}

async function focusWindowSafe(windowId: number): Promise<void> {
  const api = getApi();
  if (!api?.windows?.update) return;
  let updateProps: Record<string, unknown> = { focused: true };
  try {
    if (typeof api.windows.get === 'function') {
      const win = await api.windows.get(windowId);
      if (win?.state === 'minimized') {
        updateProps = { state: 'normal', focused: true };
      }
    }
  } catch {
    // Fall back to simple focused update
  }
  try {
    await api.windows.update(windowId, updateProps);
  } catch {
    if (updateProps.state) {
      await api.windows.update(windowId, { focused: true });
    }
  }
}

export async function focusSwarmWorkerByName(rawName: string): Promise<{ ok: boolean; name?: string; tabId?: number; error?: string }> {
  const name = sanitizeWorkerName(rawName);
  if (!name) return { ok: false, error: 'Worker name is required.' };

  return enqueueSwarm(async () => {
    const api = getApi();
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);

    const worker = data.workers[name];
    if (!worker) {
      if (changed) await writeSwarmRaw(data);
      return { ok: false, error: `Unknown worker "${name}".` };
    }
    if (worker.status === 'closed' || worker.tabId === null) {
      if (changed) await writeSwarmRaw(data);
      return { ok: false, error: `Worker "${name}" is already closed.` };
    }

    try {
      const tab = await api.tabs.get(worker.tabId);
      const liveUrl = sanitizeChatUrl(tab?.url);
      if (liveUrl && isGeminiSwarmUrl(liveUrl) && liveUrl !== worker.chatUrl) {
        worker.chatUrl = liveUrl;
        await writeSwarmRaw(data);
      } else if (changed) {
        await writeSwarmRaw(data);
      }
      await api.tabs.update(worker.tabId, { active: true });
      if (tab?.windowId != null) {
        await focusWindowSafe(tab.windowId);
      }
      return { ok: true, name: worker.name, tabId: worker.tabId };
    } catch {
      worker.status = 'closed';
      worker.updatedAt = Date.now();
      await writeSwarmRaw(data);
      notifySwarmWaiters(data, 'worker_closed');
      return { ok: false, error: `Worker "${name}" tab is no longer open.` };
    }
  });
}

/**
 * Focus the live New-Chat Agent tab if still open, OR if closed and `worker.chatUrl` exists,
 * open `worker.chatUrl` in a new active tab so the user can review the finished conversation.
 */
export async function openSwarmWorkerChatByName(rawName: string): Promise<{
  ok: boolean;
  name?: string;
  tabId?: number;
  chatUrl?: string;
  reopened?: boolean;
  error?: string;
}> {
  const name = sanitizeWorkerName(rawName);
  if (!name) return { ok: false, error: 'Worker name is required.' };

  return enqueueSwarm(async () => {
    const api = getApi();
    const data = await readSwarmRaw();
    let changed = await pruneClosedTabsInPlace(data);

    const worker = data.workers[name];
    if (!worker) {
      if (changed) await writeSwarmRaw(data);
      return { ok: false, error: `Unknown worker "${name}".` };
    }

    if (worker.status !== 'closed' && worker.tabId !== null) {
      try {
        const tab = await api.tabs.get(worker.tabId);
        const liveUrl = sanitizeChatUrl(tab?.url);
        if (liveUrl && isGeminiSwarmUrl(liveUrl) && liveUrl !== worker.chatUrl) {
          worker.chatUrl = liveUrl;
          changed = true;
        }
        if (changed) await writeSwarmRaw(data);
        await api.tabs.update(worker.tabId, { active: true });
        if (tab?.windowId != null) {
          await focusWindowSafe(tab.windowId);
        }
        return {
          ok: true,
          name: worker.name,
          tabId: worker.tabId,
          ...(worker.chatUrl ? { chatUrl: worker.chatUrl } : {}),
          reopened: false,
        };
      } catch {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
        await writeSwarmRaw(data);
        notifySwarmWaiters(data, 'worker_closed');
        changed = false;
      }
    }

    const savedUrl = sanitizeChatUrl(worker.chatUrl);
    if (savedUrl) {
      if (changed) await writeSwarmRaw(data);
      const created = await api?.tabs?.create?.({ url: savedUrl, active: true });
      if (created?.windowId != null && api?.windows?.update) {
        try {
          await api.windows.update(created.windowId, { focused: true });
        } catch {
          // Ignore window focus errors on restricted platforms
        }
      }
      return {
        ok: true,
        name: worker.name,
        ...(typeof created?.id === 'number' ? { tabId: created.id } : {}),
        chatUrl: savedUrl,
        reopened: true,
      };
    }

    if (changed) await writeSwarmRaw(data);
    return { ok: false, error: `Worker "${name}" is closed and has no saved chatUrl.` };
  });
}

export async function closeSwarmWorkerByName(
  rawName?: string,
  closeAll = false,
): Promise<{ ok: boolean; closed: string[]; closedCount: number; error?: string }> {
  const name = rawName ? sanitizeWorkerName(rawName) : '';
  if (!closeAll && !name) {
    return { ok: false, closed: [], closedCount: 0, error: 'Provide either `name` or `all: true`.' };
  }

  return enqueueSwarm(async () => {
    const api = getApi();
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const targets: SwarmWorker[] = closeAll
      ? Object.values(data.workers).filter(w => w.status !== 'closed')
      : data.workers[name]
        ? [data.workers[name]]
        : [];

    if (!closeAll && targets.length === 0) {
      await writeSwarmRaw(data);
      return { ok: false, closed: [], closedCount: 0, error: `Unknown worker "${name}".` };
    }

    const closed: string[] = [];
    for (const worker of targets) {
      cancelPendingAutoClose(worker.name);
      if (worker.tabId !== null) {
        const liveTab = await getTabSafe(worker.tabId);
        const liveUrl = sanitizeChatUrl(liveTab?.url);
        if (liveUrl && isGeminiSwarmUrl(liveUrl)) {
          worker.chatUrl = liveUrl;
        }
        pendingAssignmentsByTab.delete(worker.tabId);
        try {
          await api?.tabs?.remove?.(worker.tabId);
        } catch {
          // Tab already closed.
        }
      }
      if (worker.status !== 'closed') {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        closed.push(worker.name);
      }
    }

    if (closed.length > 0) {
      appendMessage(
        data,
        'system',
        closeAll ? 'all' : closed.join(', '),
        closeAll ? `[closed] Stopped all workers (${closed.join(', ')}).` : `[closed] Closed worker ${closed.join(', ')}.`,
      );
    }

    if (countActiveWorkers(data) === 0) {
      swarmTabGroupId = null;
    }

    await writeSwarmRaw(data);
    if (closed.length > 0) {
      notifySwarmWaiters(data, 'worker_closed');
    }
    return { ok: true, closed, closedCount: closed.length };
  });
}

export async function executeSwarmTool(
  toolName: string,
  args: Record<string, unknown>,
  sender: SwarmMessageSender,
) {
  try {
    switch (toolName) {
      case 'swarm_spawn_workers':
        return await spawnWorkers(args, sender?.tab?.url ?? sender?.url);
      case 'swarm_wait':
        return await waitForSwarmEvents(args);
      case 'swarm_status':
        return await getStatus();
      case 'swarm_read_board':
        return await readBoard(args);
      case 'swarm_post':
        return await postToBoard(args);
      case 'swarm_focus_worker': {
        const res = await focusSwarmWorkerByName(String(args.name ?? ''));
        return textResult(res, !res.ok);
      }
      case 'swarm_close_worker': {
        const res = await closeSwarmWorkerByName(
          args.name != null ? String(args.name) : undefined,
          Boolean(args.all),
        );
        return textResult(res, !res.ok);
      }
      default:
        return textResult({ ok: false, error: `Unknown swarm tool: ${toolName}` }, true);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[SwarmTools] ${toolName} failed:`, error);
    return textResult({ ok: false, error: message }, true);
  }
}

/** Called when a content script on business.gemini.google or gemini.google.com activates and asks if it is a spawned worker. */
export async function handleSwarmWorkerReady(sender: SwarmMessageSender): Promise<
  | {
      assigned: true;
      workerName: string;
      role: string;
      brief: string;
      site?: SwarmWorkerSite;
      model?: string;
      requestedModel?: string;
      worktreePath?: string;
    }
  | { assigned: false }
> {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== 'number') return { assigned: false };

  const readyUrl = sanitizeChatUrl(sender?.tab?.url) ?? sanitizeChatUrl(sender?.url);
  if (readyUrl && isAuthRedirectUrl(readyUrl)) {
    return { assigned: false };
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const pending = pendingAssignmentsByTab.get(tabId);
    let worker: SwarmWorker | undefined;

    if (pending) {
      pendingAssignmentsByTab.delete(tabId);
      worker = data.workers[pending.workerName];
    } else {
      // Recover after MV3 service worker suspension or auth_required sign-in redirect
      // using persisted spawning/auth_required state.
      worker = Object.values(data.workers).find(
        w => w.tabId === tabId && (w.status === 'spawning' || w.status === 'auth_required'),
      );
    }

    if (!worker || worker.status === 'closed') {
      return { assigned: false };
    }

    if (readyUrl && isGeminiSwarmUrl(readyUrl)) {
      worker.chatUrl = readyUrl;
    }
    const recoveredFromAuth = worker.status === 'auth_required';
    worker.status = 'working';
    worker.currentActivity = recoveredFromAuth ? 'Signed in — starting task' : 'Starting task';
    delete worker.lastError;
    worker.updatedAt = Date.now();
    await writeSwarmRaw(data);

    const requestedModel = worker.requestedModel ?? worker.model;
    return {
      assigned: true,
      workerName: worker.name,
      role: worker.role,
      brief: worker.brief,
      ...(worker.site ? { site: worker.site } : {}),
      ...(requestedModel ? { model: requestedModel, requestedModel } : {}),
      ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
    };
  });
}

/**
 * Called by a worker tab content script to stream live response progress without spamming
 * shared message-board entries.
 */
export async function handleSwarmWorkerProgress(
  payload: {
    workerName?: string;
    text?: string;
    currentActivity?: string;
    selectedModel?: string;
    chatUrl?: string;
  },
  sender: SwarmMessageSender,
): Promise<{
  ok: boolean;
  workerName?: string;
  status?: SwarmWorkerStatus;
  updatedAt?: number;
  error?: string;
}> {
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let workerName = sanitizeWorkerName(payload?.workerName);
    if (!workerName && typeof sender?.tab?.id === 'number') {
      const byTab = Object.values(data.workers).find(w => w.tabId === sender.tab?.id && w.status !== 'closed');
      if (byTab) workerName = byTab.name;
    }
    if (!workerName) {
      return { ok: false, error: 'workerName is required for swarm progress.' };
    }

    const worker = data.workers[workerName];
    if (!worker || worker.status === 'closed') {
      return { ok: false, error: `Active worker "${workerName}" not found.` };
    }

    // Do not let a late in-flight progress tick overwrite a finalized done/error report.
    if (worker.status === 'done' || worker.status === 'error') {
      return {
        ok: true,
        workerName: worker.name,
        status: worker.status,
        updatedAt: worker.updatedAt,
      };
    }

    const rawText = typeof payload?.text === 'string' ? payload.text : undefined;
    if (rawText !== undefined && rawText.trim().length > 0) {
      worker.livePreview = rawText.slice(0, MAX_LIVE_PREVIEW_CHARS);
    }

    const currentActivity = sanitizeCurrentActivity(payload?.currentActivity);
    if (currentActivity) {
      worker.currentActivity = currentActivity;
    }

    const selectedModel =
      typeof payload?.selectedModel === 'string' && payload.selectedModel.trim()
        ? payload.selectedModel.trim().slice(0, 120)
        : undefined;
    if (selectedModel) {
      worker.selectedModel = selectedModel;
    }

    const chatUrl =
      sanitizeChatUrl(payload?.chatUrl) ?? sanitizeChatUrl(sender?.tab?.url) ?? sanitizeChatUrl(sender?.url);
    if (
      chatUrl &&
      isGeminiSwarmUrl(chatUrl) &&
      (!worker.chatUrl || !isGenericNewChatUrl(chatUrl) || isGenericNewChatUrl(worker.chatUrl))
    ) {
      worker.chatUrl = chatUrl;
    }

    if (worker.status === 'spawning' || worker.status === 'waiting' || worker.status === 'auth_required') {
      worker.status = 'working';
      delete worker.lastError;
    }

    worker.updatedAt = Date.now();
    await writeSwarmRaw(data);

    return {
      ok: true,
      workerName: worker.name,
      status: worker.status,
      updatedAt: worker.updatedAt,
    };
  });
}

/** Called by a worker tab content script when it completes a response or hits an error. */
export async function handleSwarmWorkerReport(
  payload: {
    workerName?: string;
    text?: string;
    isDone?: boolean;
    error?: string;
    selectedModel?: string;
    chatUrl?: string;
  },
  sender: SwarmMessageSender,
): Promise<{
  ok: boolean;
  seq?: number;
  status?: SwarmWorkerStatus;
  workerName?: string;
  selectedModel?: string;
  chatUrl?: string;
  autoCloseScheduled?: boolean;
  error?: string;
}> {
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let workerName = sanitizeWorkerName(payload.workerName);
    if (!workerName && typeof sender?.tab?.id === 'number') {
      const byTab = Object.values(data.workers).find(w => w.tabId === sender.tab?.id && w.status !== 'closed');
      if (byTab) workerName = byTab.name;
    }
    if (!workerName) {
      return { ok: false, error: 'workerName is required for swarm report.' };
    }

    const text = typeof payload.text === 'string' ? payload.text : '';
    const errText = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
    const isDone = Boolean(payload.isDone);
    const nextStatus: SwarmWorkerStatus = errText ? 'error' : isDone ? 'done' : 'waiting';
    const selectedModel =
      typeof payload.selectedModel === 'string' && payload.selectedModel.trim()
        ? payload.selectedModel.trim().slice(0, 120)
        : undefined;

    const entry = appendMessage(data, workerName, 'coordinator', text || errText || '(empty report)', {
      isDone,
      error: errText,
    });

    const worker = data.workers[workerName];
    let chatUrl =
      sanitizeChatUrl(payload.chatUrl) ?? sanitizeChatUrl(sender?.tab?.url) ?? sanitizeChatUrl(sender?.url);
    if (!chatUrl && worker?.tabId != null) {
      const liveTab = await getTabSafe(worker.tabId);
      chatUrl = sanitizeChatUrl(liveTab?.url);
    }

    if (worker) {
      worker.status = nextStatus;
      worker.updatedAt = entry.ts;
      worker.lastReportAt = entry.ts;
      worker.lastReportSnippet = (text || errText || '').slice(0, 240);
      if (text) {
        worker.livePreview = text.slice(0, MAX_LIVE_PREVIEW_CHARS);
      } else if (errText && !worker.livePreview) {
        worker.livePreview = errText.slice(0, MAX_LIVE_PREVIEW_CHARS);
      }
      worker.currentActivity = errText
        ? sanitizeCurrentActivity(`Error: ${errText}`) ?? 'Error'
        : isDone
          ? 'Completed'
          : 'Waiting for follow-up';
      if (selectedModel) {
        worker.selectedModel = selectedModel;
      }
      if (
        chatUrl &&
        isGeminiSwarmUrl(chatUrl) &&
        (!worker.chatUrl || !isGenericNewChatUrl(chatUrl) || isGenericNewChatUrl(worker.chatUrl))
      ) {
        worker.chatUrl = chatUrl;
      }
      if (errText) {
        worker.lastError = errText.slice(0, 500);
      } else {
        delete worker.lastError;
      }
    }

    await writeSwarmRaw(data);
    notifySwarmWaiters(data, 'worker_report');

    let autoCloseScheduled = false;
    if (
      worker &&
      worker.autoCloseOnDone &&
      isDone &&
      !errText &&
      worker.tabId !== null &&
      sanitizeChatUrl(worker.chatUrl)
    ) {
      scheduleAutoCloseWorkerTab(worker.name, worker.tabId);
      autoCloseScheduled = true;
    }

    return {
      ok: true,
      seq: entry.seq,
      status: nextStatus,
      workerName,
      ...(selectedModel ? { selectedModel } : {}),
      ...(chatUrl ? { chatUrl } : {}),
      ...(autoCloseScheduled ? { autoCloseScheduled: true } : {}),
    };
  });
}

/** Returns pruned roster + latest 50 board messages for the Dashboard and Floating Panel. */
export async function getSwarmDashboardState(): Promise<{
  ok: true;
  seq: number;
  activeCount: number;
  maxWorkers: number;
  windowMode: SwarmWindowMode;
  workers: SwarmWorker[];
  messages: SwarmMessage[];
}> {
  const [maxWorkers, windowMode] = await Promise.all([
    getConfiguredMaxSwarmWorkers(),
    getConfiguredSwarmWindowMode(),
  ]);
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    const workers = sortWorkersForDisplay(data.workers);

    return {
      ok: true,
      seq: data.seq,
      activeCount: countActiveWorkers(data),
      maxWorkers,
      windowMode,
      workers,
      messages: data.messages.slice(-50),
    };
  });
}

/** Closes all open worker tabs and returns the updated dashboard snapshot. */
export async function stopAllSwarmWorkers() {
  const result = await closeSwarmWorkerByName(undefined, true);
  const state = await getSwarmDashboardState();
  return {
    ...state,
    closed: result.closed,
    closedCount: result.closedCount,
  };
}
