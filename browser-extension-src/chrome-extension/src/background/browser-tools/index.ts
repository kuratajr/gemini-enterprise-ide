/**
 * Virtual "browser" tool server. Exposes browser_* tools that appear in the
 * sidebar / instruction prompt like real MCP tools but execute locally in the
 * background service worker. All permission enforcement lives here — never trust
 * the prompt.
 */
import { browserBridgeStorage, isDeniedHostname, normalizeHostname } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import {
  extractReadableContent,
  extractSelection,
  snapshotInteractive,
  doInteract,
  waitInPage,
  type InteractResult,
} from './extractor';
import {
  animateAiCursorInPage,
  hideAiCursorInPage,
  normalizeCursorMode,
  type AiCursorMode,
  type CursorRect,
} from './cursorOverlay';
import {
  captureCdpScreenshot,
  dispatchCdpMouseAction,
  detachCdpTab,
  hasCdpPermission,
  type CdpMouseAction,
} from './cdpInput';

const logger = createLogger('BrowserTools');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getApi = (): any => (globalThis as any).browser ?? (globalThis as any).chrome;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const DEFAULT_MAX_CHARS = 20000;
const NEED_PERMISSION_MSG =
  'Browser tools need browser access to read tabs. Ask the user to click "Allow access" under Browser access in the extension settings, then try again.';

const AI_CURSOR_MODE_STORAGE_KEY = 'mcp_ai_cursor_mode';
const BROWSER_CDP_ENABLED_STORAGE_KEY = 'mcp_browser_cdp_enabled';
const BROWSER_BACKGROUND_MODE_STORAGE_KEY = 'mcp_browser_background_mode';
const AGENT_BROWSER_WINDOW_SESSION_KEY = 'mcp_agent_browser_window_id';
const PARALLEL_MAX_TASKS = 10;
const PARALLEL_DEFAULT_MAX_CHARS = 8000;

// Hostnames that block content-script injection or should never be touched.
const EXCLUDED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com', 'addons.mozilla.org'];

const INTERACT_ACTIONS = [
  'click',
  'double_click',
  'right_click',
  'click_at',
  'move',
  'hover',
  'drag',
  'fill',
  'select',
  'check',
  'uncheck',
  'press',
  'press_enter',
  'scroll',
  'get',
  'wait',
] as const;

const CDP_POINTER_ACTIONS = new Set<string>(['click', 'double_click', 'right_click', 'click_at', 'move', 'drag']);

interface BrowserTabLike {
  id?: number;
  title?: string;
  url?: string;
  pendingUrl?: string;
  favIconUrl?: string;
  active?: boolean;
  windowId?: number;
  pinned?: boolean;
  status?: string;
  discarded?: boolean;
}

interface MessageSenderLike {
  tab?: { id?: number };
}

interface InteractCoords {
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  toIndex?: number | null;
  toSelector?: string | null;
}

interface ResolvedPointerTarget {
  ok: boolean;
  note: string;
  beforeUrl: string;
  x?: number;
  y?: number;
  rect?: CursorRect | null;
  toX?: number;
  toY?: number;
  toRect?: CursorRect | null;
  label?: string;
  fallbackDom?: boolean;
}

/** Normalized tool shape the rest of the app expects. */
interface BrowserTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
}

const defineTool = (name: string, description: string, inputSchema: Record<string, unknown>): BrowserTool => ({
  name,
  description,
  input_schema: inputSchema,
  schema: JSON.stringify(inputSchema),
});

const noArgs = { type: 'object', properties: {}, additionalProperties: false } as const;

const READ_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_list_tabs',
    'List the open browser tabs the user is willing to share (excludes browser/extension pages and denylisted sites). Returns a JSON array of {tabId, title, url, active, windowId, pinned}. Call this first to discover tabIds for the other browser tools.',
    noArgs,
  ),
  defineTool(
    'browser_read_tab',
    'Read the readable text content of an open browser tab. Pass the tabId from browser_list_tabs. Optional "mode": "article" (main readable content, default) or "full_text" (whole page text). Optional "maxChars" caps the returned length (default 20000); the result notes whether it was truncated. Optional "include_links" inlines hyperlink URLs as [text](url) (default true).',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'The tabId from browser_list_tabs.' },
        mode: { type: 'string', enum: ['article', 'full_text'], description: 'Extraction mode.' },
        maxChars: { type: 'number', description: 'Maximum characters of content to return.' },
        include_links: { type: 'boolean', description: 'Inline hyperlink URLs as [text](url). Default true.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_snapshot_tab',
    'Snapshot the visible interactive elements (links, buttons, inputs, selects, etc.) of a tab and tag them with stable indices so browser_interact_tab can target them. Pass the tabId from browser_list_tabs. Optional "maxElements" caps how many are returned (default 60). Optional "query" returns only elements whose label matches the substring (case-insensitive); optional "scope" restricts to elements under a CSS selector — both cut token cost on large pages. Returns a JSON list of {index, tag, type, label} where type is the element\'s ARIA role when clearer than the tag.',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        maxElements: { type: 'number', description: 'Cap (default 60).' },
        query: { type: 'string', description: 'Case-insensitive label substring filter.' },
        scope: { type: 'string', description: 'CSS selector to restrict the snapshot root.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_get_selection',
    'Get the text the user currently has selected/highlighted in a tab, plus that tab title and url. Optional "tabId" (defaults to the active tab).',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Tab to read the selection from. Defaults to the active tab.' },
      },
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_wait',
    "Wait for a condition in a tab before reading or acting on it. `wait` = 'selector' | 'text' | 'url_substring' | 'ms' | 'load'; the target is passed in `value` (a CSS selector, page text, a URL substring, or milliseconds — 'load' needs no value). Optional `timeout` ms (default 6000, max 20000). Use before browser_read_tab / browser_snapshot_tab when a page loads content asynchronously. (Also available as a step inside browser_interact_tab.)",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        wait: {
          type: 'string',
          enum: ['selector', 'text', 'url_substring', 'ms', 'load'],
          description: "What to wait for (default 'load').",
        },
        value: { type: 'string', description: 'CSS selector / page text / url substring / ms (not needed for load).' },
        timeout: { type: 'number', description: 'ms deadline (default 6000, max 20000).' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_screenshot_tab',
    'Capture a JPEG screenshot of a browser tab (defaults to the active tab in the current window). In Background Browser Mode (default ON), background/inactive tabs are captured via Chromium CDP Page.captureScreenshot with ZERO focus stealing (or within the background Agent Browser window without focusing it). Pass "foreground": true only to explicitly focus an inactive tab in the user\'s window. Optional "quality" (40..85, default 65); optional "includeCursor" (default true). Returns metadata plus a bounded dataUrlPreview and caches the full screenshot in extension session storage for Dashboard preview.',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Tab ID to capture. Defaults to the active tab in the current window.' },
        quality: { type: 'number', description: 'JPEG quality from 40 to 85 (default 65).' },
        includeCursor: {
          type: 'boolean',
          description: 'Include the visual AI cursor overlay in the screenshot (default true). Pass false to hide it before capturing.',
        },
        foreground: {
          type: 'boolean',
          description: 'Explicitly activate the tab and focus its window if CDP background capture is unavailable (default false).',
        },
      },
      additionalProperties: false,
    },
  ),
];

const INTERACT_STEP_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...INTERACT_ACTIONS],
    },
    index: { type: 'number', description: 'Element index from browser_snapshot_tab.' },
    selector: { type: 'string', description: 'CSS selector (alternative to index).' },
    x: { type: 'number', description: 'Viewport X coordinate in pixels (for click_at, move, or drag start).' },
    y: { type: 'number', description: 'Viewport Y coordinate in pixels (for click_at, move, or drag start).' },
    toX: { type: 'number', description: 'Destination viewport X coordinate in pixels (for drag).' },
    toY: { type: 'number', description: 'Destination viewport Y coordinate in pixels (for drag).' },
    toIndex: { type: 'number', description: 'Destination element index from browser_snapshot_tab (for drag).' },
    toSelector: { type: 'string', description: 'Destination CSS selector (for drag).' },
    value: {
      type: 'string',
      description:
        "fill: text; select: option value/label; scroll: px or 'top'/'bottom'; press: key name e.g. 'Enter','Tab','ArrowDown'.",
    },
    modifiers: {
      type: 'array',
      items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] },
      description: 'For press: modifier keys held with the key.',
    },
    get: {
      type: 'string',
      enum: ['text', 'value', 'attr', 'exists'],
      description: 'For action=get: what to read.',
    },
    attr: { type: 'string', description: 'For get:attr — attribute name.' },
    wait: {
      type: 'string',
      enum: ['selector', 'text', 'url_substring', 'ms', 'load'],
      description: "For action=wait: what to wait for. arg comes from 'value'.",
    },
    timeout: { type: 'number', description: 'For action=wait: ms deadline (default 6000, max 20000).' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

const ACT_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_open_tab',
    'Open a new browser tab at an http/https URL. In Background Browser Mode (default ON), opens/reuses a dedicated non-intrusive background Agent Browser window without stealing focus unless "foreground": true or "background": false is passed. Returns {tabId, url, windowId, background}.',
    {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to open.' },
        background: { type: 'boolean', description: 'Open in the background without focusing it.' },
        foreground: {
          type: 'boolean',
          description: 'Explicitly open and focus the tab in the user\'s active window.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_navigate',
    "Navigate a tab (by tabId): load a new http/https URL, or go back/forward/reload. Pass `url` to load, or `action` = 'back' | 'forward' | 'reload' (url then optional).",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'The tabId to navigate.' },
        url: { type: 'string', description: 'Absolute http(s) URL to load.' },
        action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'History/reload action (url optional).' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_focus_tab',
    'Bring a tab (by tabId) to the foreground and focus its window.',
    {
      type: 'object',
      properties: { tabId: { type: 'number', description: 'The tabId to focus.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_close_tab',
    'Close a tab by tabId.',
    {
      type: 'object',
      properties: { tabId: { type: 'number', description: 'The tabId to close.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_interact_tab',
    "Interact with a tab: run one action or a batched sequence of actions (click, double_click, right_click, click_at, move, hover, drag, fill, select, check/uncheck, press a key, scroll, get an element's text/value/attr, or wait for a selector/text/url/load) in a single call. Provide `actions` as an array of step objects, or the legacy single-action params. Target elements by `index` (from browser_snapshot_tab), CSS `selector`, or viewport coordinates (`x`/`y`, and `toX`/`toY`/`toIndex`/`toSelector` for `drag`). Steps run in order and stop at the first failure; each step reports its result. Pass the tabId from browser_list_tabs.",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        actions: {
          type: 'array',
          description: 'Steps run in order, stop on first failure. Preferred over the single-action params.',
          items: INTERACT_STEP_SCHEMA,
        },
        action: {
          type: 'string',
          enum: [...INTERACT_ACTIONS],
          description: "Legacy single action (use 'actions' for sequences).",
        },
        index: { type: 'number' },
        selector: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        toIndex: { type: 'number' },
        toSelector: { type: 'string' },
        value: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        get: { type: 'string' },
        attr: { type: 'string' },
        wait: { type: 'string' },
        timeout: { type: 'number' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_parallel_run',
    'Execute 1 to 10 browser tasks IN PARALLEL across background tabs without stealing focus from the user\'s active window. Each task opens its URL in the dedicated minimized background Agent Browser window (or targets an existing tabId), runs optional interaction actions concurrently with sibling tasks, optionally extracts readable content (readAfter), optionally captures a zero-focus background screenshot (screenshotAfter), and optionally closes its tab (closeAfter). Optional waitUntil ("none" | "domcontentloaded" | "complete") controls load waiting per task or as a top-level default (smart default: "none" for open-only tasks, "domcontentloaded" for actions/readAfter, "complete" capped at 6000ms for screenshotAfter). Operations on different tabs execute concurrently; operations targeting the same tabId serialize safely.',
    {
      type: 'object',
      properties: {
        waitUntil: {
          type: 'string',
          enum: ['none', 'domcontentloaded', 'complete'],
          description:
            "Optional default load readiness policy ('none' | 'domcontentloaded' | 'complete') for tasks that do not specify their own waitUntil.",
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: PARALLEL_MAX_TASKS,
          description: '1 to 10 parallel browser tasks executed concurrently.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Optional label identifying this task in the results.' },
              tabId: { type: 'number', description: 'Optional existing tabId to operate on.' },
              url: {
                type: 'string',
                description: 'Optional http(s) URL to open in a background Agent Browser tab (or navigate tabId to).',
              },
              waitUntil: {
                type: 'string',
                enum: ['none', 'domcontentloaded', 'complete'],
                description:
                  "Load readiness policy for this task: 'none' (immediate after tab create/navigate), 'domcontentloaded' (DOM interactive), or 'complete' (full load, capped at 6000ms).",
              },
              actions: {
                type: 'array',
                description: 'Optional sequence of interaction steps to run on this task\'s tab.',
                items: INTERACT_STEP_SCHEMA,
              },
              readAfter: {
                type: 'boolean',
                description: 'Extract readable content from the tab after actions complete.',
              },
              readMode: {
                type: 'string',
                enum: ['article', 'full_text'],
                description: 'Extraction mode when readAfter is true.',
              },
              maxChars: {
                type: 'number',
                description: 'Maximum characters to return when readAfter is true (default 8000).',
              },
              screenshotAfter: {
                type: 'boolean',
                description: 'Capture a background JPEG screenshot without stealing focus after actions complete.',
              },
              closeAfter: {
                type: 'boolean',
                description: 'Close the task\'s tab when finished (useful for temporary background tabs).',
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  ),
];

const ACT_TOOL_NAMES = new Set(ACT_TOOLS.map(t => t.name));

/** Tools to advertise given the current settings (read gated on browserToolsEnabled, act on browserControlEnabled). */
export async function getBrowserTools(): Promise<BrowserTool[]> {
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return [];
  return settings.browserControlEnabled ? [...READ_TOOLS, ...ACT_TOOLS] : [...READ_TOOLS];
}

/** MCP-style text result — matches what real tools return so the renderer + auto-insert work unchanged. */
const textResult = (text: string) => ({ content: [{ type: 'text', text }] });

/** Returns a human-readable reason the tab can't be accessed, or null if it's fine. */
const tabExclusionReason = (tab: BrowserTabLike, denylist: string[]): string | null => {
  if (!tab.url) return 'That tab has no accessible URL.';
  let host: string;
  try {
    const u = new URL(tab.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return 'That tab is a browser or extension page and cannot be accessed.';
    }
    host = normalizeHostname(u.hostname);
  } catch {
    return 'That tab has an invalid URL.';
  }
  if (EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`))) {
    return 'That tab is a browser store page and cannot be accessed.';
  }
  if (isDeniedHostname(host, denylist)) return 'That tab is on your denylist and cannot be accessed.';
  return null;
};

const parseTabId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const parseFiniteCoord = (value: unknown): number | undefined => {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

const hasAllUrls = async (): Promise<boolean> => {
  const api = getApi();
  if (!api?.permissions?.contains) return false;
  return Boolean(await api.permissions.contains({ origins: ['<all_urls>'] }));
};

async function readInteractRuntimePrefs(): Promise<{ cursorMode: AiCursorMode; cdpEnabled: boolean }> {
  try {
    const api = getApi();
    if (api?.storage?.local?.get) {
      const stored = (await api.storage.local.get([
        AI_CURSOR_MODE_STORAGE_KEY,
        BROWSER_CDP_ENABLED_STORAGE_KEY,
      ])) as Record<string, unknown>;
      return {
        cursorMode: normalizeCursorMode(stored?.[AI_CURSOR_MODE_STORAGE_KEY]),
        cdpEnabled: stored?.[BROWSER_CDP_ENABLED_STORAGE_KEY] === true,
      };
    }
  } catch (err) {
    logger.warn('[BrowserTools] Could not read cursor/CDP preferences from storage.local:', err);
  }
  return { cursorMode: 'fast', cdpEnabled: false };
}

/**
 * Reads `mcp_browser_background_mode` from `storage.local` (default `true` —
 * Zero-Focus Non-Intrusive Background Agent Browser).
 */
async function readBackgroundModePref(): Promise<boolean> {
  try {
    const api = getApi();
    if (api?.storage?.local?.get) {
      const stored = (await api.storage.local.get([BROWSER_BACKGROUND_MODE_STORAGE_KEY])) as Record<string, unknown>;
      const raw = stored?.[BROWSER_BACKGROUND_MODE_STORAGE_KEY];
      if (typeof raw === 'boolean') return raw;
    }
  } catch (err) {
    logger.warn('[BrowserTools] Could not read background mode preference from storage.local:', err);
  }
  return true;
}

const tabLocks = new Map<number, Promise<void>>();

/**
 * Per-tab async mutex: operations on the SAME `tabId` serialize safely (no DOM
 * or CDP races), while operations on DIFFERENT `tabId`s run 100% in parallel.
 */
export async function withTabLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const previous = tabLocks.get(tabId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  tabLocks.set(tabId, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (tabLocks.get(tabId) === chained) {
      tabLocks.delete(tabId);
    }
  }
}

let agentBrowserWindowId: number | null = null;
let agentWindowRemovedListenerRegistered = false;
let agentWindowOpChain: Promise<void> = Promise.resolve();
let agentWindowCaptureChain: Promise<void> = Promise.resolve();

async function withAgentWindowLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = agentWindowOpChain;
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  agentWindowOpChain = previous.then(() => current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function withAgentWindowCaptureLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = agentWindowCaptureChain;
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  agentWindowCaptureChain = previous.then(() => current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function persistAgentBrowserWindowId(windowId: number | null): Promise<void> {
  try {
    const api = getApi();
    if (!api?.storage?.session) return;
    if (windowId == null) {
      if (typeof api.storage.session.remove === 'function') {
        await api.storage.session.remove(AGENT_BROWSER_WINDOW_SESSION_KEY);
      } else if (typeof api.storage.session.set === 'function') {
        await api.storage.session.set({ [AGENT_BROWSER_WINDOW_SESSION_KEY]: null });
      }
    } else if (typeof api.storage.session.set === 'function') {
      await api.storage.session.set({ [AGENT_BROWSER_WINDOW_SESSION_KEY]: windowId });
    }
  } catch {
    // Session storage is optional in tests or restricted contexts.
  }
}

function ensureAgentWindowListener(): void {
  if (agentWindowRemovedListenerRegistered) return;
  const api = getApi();
  if (typeof api?.windows?.onRemoved?.addListener !== 'function') return;
  agentWindowRemovedListenerRegistered = true;
  try {
    api.windows.onRemoved.addListener((windowId: number) => {
      if (agentBrowserWindowId === windowId) {
        agentBrowserWindowId = null;
        void persistAgentBrowserWindowId(null);
      }
    });
  } catch {
    agentWindowRemovedListenerRegistered = false;
  }
}

async function loadTrackedAgentBrowserWindowId(): Promise<number | null> {
  if (agentBrowserWindowId != null) return agentBrowserWindowId;
  try {
    const api = getApi();
    if (typeof api?.storage?.session?.get === 'function') {
      const stored = (await api.storage.session.get(AGENT_BROWSER_WINDOW_SESSION_KEY)) as Record<string, unknown>;
      const raw = stored?.[AGENT_BROWSER_WINDOW_SESSION_KEY];
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        agentBrowserWindowId = raw;
        return raw;
      }
    }
  } catch {
    // Ignore session storage failures.
  }
  return null;
}

async function getExistingAgentBrowserWindowId(): Promise<number | null> {
  ensureAgentWindowListener();
  const candidate = await loadTrackedAgentBrowserWindowId();
  if (candidate == null) return null;

  const api = getApi();
  if (typeof api?.windows?.get !== 'function') return candidate;

  try {
    const win = (await api.windows.get(candidate)) as { id?: number } | undefined;
    if (win && typeof win.id === 'number') {
      agentBrowserWindowId = win.id;
      return win.id;
    }
  } catch {
    // Dedicated window was closed.
  }

  agentBrowserWindowId = null;
  await persistAgentBrowserWindowId(null);
  return null;
}

async function markTabNonDiscardable(tabId: number | undefined): Promise<void> {
  if (tabId == null) return;
  const api = getApi();
  if (typeof api?.tabs?.update !== 'function') return;
  try {
    await api.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // Firefox MV3 does not support autoDiscardable; safely ignore.
  }
}

/**
 * Creates the dedicated non-intrusive Agent Browser window minimized so it never
 * pops up visibly behind the user. Note: Chrome/Edge reject passing both
 * `focused: false` AND `state: 'minimized'` in some versions, so we pass
 * `{ state: 'minimized', type: 'normal' }` first and catch-fallback cleanly to
 * `{ focused: false, type: 'normal' }`.
 */
async function createAgentBrowserWindow(
  url?: string,
): Promise<{ id?: number; tabs?: BrowserTabLike[] } | undefined> {
  const api = getApi();
  if (typeof api?.windows?.create !== 'function') return undefined;

  const minimizedOpts: Record<string, unknown> = {
    state: 'minimized',
    type: 'normal',
  };
  if (url) {
    minimizedOpts.url = url;
  }

  try {
    return (await api.windows.create(minimizedOpts)) as { id?: number; tabs?: BrowserTabLike[] } | undefined;
  } catch (err) {
    logger.debug(
      '[BrowserTools] windows.create({ state: "minimized" }) rejected; falling back to unfocused normal window:',
      err,
    );
    const fallbackOpts: Record<string, unknown> = {
      focused: false,
      type: 'normal',
    };
    if (url) {
      fallbackOpts.url = url;
    }
    return (await api.windows.create(fallbackOpts)) as { id?: number; tabs?: BrowserTabLike[] } | undefined;
  }
}

/**
 * Ensures a single dedicated non-intrusive background Agent Browser window exists
 * (`state: 'minimized'`, fallback `focused: false`, `type: 'normal'`) and returns its `windowId`.
 */
export async function ensureAgentBrowserWindowId(initialUrl?: string): Promise<number | null> {
  return withAgentWindowLock(async () => {
    const existing = await getExistingAgentBrowserWindowId();
    if (existing != null) return existing;

    const created = await createAgentBrowserWindow(initialUrl);
    const winId = typeof created?.id === 'number' ? created.id : null;
    if (winId != null) {
      agentBrowserWindowId = winId;
      await persistAgentBrowserWindowId(winId);
      if (created?.tabs?.[0]?.id != null) {
        await markTabNonDiscardable(created.tabs[0].id);
      }
    }
    return winId;
  });
}

/**
 * Opens `url` inside our single dedicated minimized background Agent Browser window
 * (`state: 'minimized'` with `focused: false` fallback, `active: false`, `autoDiscardable: false`),
 * creating the window on first open so parallel calls never create duplicate windows,
 * never pop up visibly on screen, and never steal focus from the user's active browser window.
 */
async function createAgentBackgroundTab(url: string): Promise<{ tab: BrowserTabLike; inAgentWindow: boolean }> {
  return withAgentWindowLock(async () => {
    const api = getApi();
    const existingWinId = await getExistingAgentBrowserWindowId();

    if (existingWinId != null) {
      try {
        const tab = (await api.tabs.create({
          windowId: existingWinId,
          url,
          active: false,
        })) as BrowserTabLike;
        await markTabNonDiscardable(tab?.id);
        return { tab, inAgentWindow: true };
      } catch {
        // Window may have closed concurrently; clear and recreate below.
        agentBrowserWindowId = null;
        await persistAgentBrowserWindowId(null);
      }
    }

    if (typeof api?.windows?.create === 'function') {
      const created = await createAgentBrowserWindow(url);
      const winId = typeof created?.id === 'number' ? created.id : null;
      if (winId != null) {
        agentBrowserWindowId = winId;
        await persistAgentBrowserWindowId(winId);
        let tab = created?.tabs?.[0];
        if (!tab && typeof api?.tabs?.query === 'function') {
          const winTabs = (await api.tabs.query({ windowId: winId })) as BrowserTabLike[];
          tab = winTabs?.[0];
        }
        if (tab) {
          await markTabNonDiscardable(tab.id);
          return { tab, inAgentWindow: true };
        }
      }
    }

    const fallbackTab = (await api.tabs.create({ url, active: false })) as BrowserTabLike;
    await markTabNonDiscardable(fallbackTab?.id);
    return { tab: fallbackTab, inAgentWindow: false };
  });
}

async function isTabVisibleActiveInFocusedWindow(tab: BrowserTabLike): Promise<boolean> {
  if (!tab.active || tab.windowId == null) return false;
  const api = getApi();
  if (typeof api?.windows?.get === 'function') {
    try {
      const win = (await api.windows.get(tab.windowId)) as { focused?: boolean } | undefined;
      if (win && typeof win.focused === 'boolean') {
        return win.focused;
      }
    } catch {
      // Fall back to tab.active when windows.get fails.
    }
  }
  return Boolean(tab.active);
}

function validateAllowedHttpUrl(raw: string, denylist: string[]): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: 'A valid absolute http(s) URL is required.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: 'Only http(s) URLs can be opened.' };
  }
  const host = normalizeHostname(u.hostname);
  if (EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`))) {
    return { ok: false, error: 'Browser store pages cannot be opened.' };
  }
  if (isDeniedHostname(host, denylist)) {
    return { ok: false, error: 'That destination is on your denylist.' };
  }
  return { ok: true, url: raw };
}

/**
 * Self-contained in-page pointer coordinate resolver for trusted CDP dispatch.
 * Injected via `scripting.executeScript({ func })` — MUST have zero imports/closures.
 */
function resolvePointerTargetInPage(
  action: string,
  index: number | null,
  selector: string | null,
  coords: {
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    toIndex?: number | null;
    toSelector?: string | null;
  } | null,
): ResolvedPointerTarget {
  const beforeUrl = location.href;
  const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 720;
  const clampX = (n: number) => Math.round(Math.min(Math.max(n, 0), Math.max(0, vw - 1)));
  const clampY = (n: number) => Math.round(Math.min(Math.max(n, 0), Math.max(0, vh - 1)));

  const findEl = (idx: number | null | undefined, sel: string | null | undefined): Element | null => {
    let found: Element | null = null;
    if (idx != null) {
      found = document.querySelector('[data-mcp-idx="' + idx + '"]');
    }
    if (!found && sel) {
      try {
        found = document.querySelector(sel);
      } catch {
        found = null;
      }
    }
    return found;
  };

  const labelOf = (el: Element | null): string => {
    if (!el) return '';
    return (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.textContent ||
      el.getAttribute('name') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  };

  const rectOf = (el: Element, shouldScroll: boolean) => {
    if (shouldScroll) {
      try {
        (el as HTMLElement).scrollIntoView({
          block: 'center',
          inline: 'center',
          behavior: 'instant' as ScrollBehavior,
        });
      } catch {
        try {
          (el as HTMLElement).scrollIntoView({ block: 'center' });
        } catch {
          /* ignore */
        }
      }
    }
    const r = el.getBoundingClientRect();
    const rect: CursorRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    let cx = r.left + r.width / 2;
    let cy = r.top + r.height / 2;
    const visLeft = Math.max(0, r.left);
    const visRight = Math.min(vw, r.left + r.width);
    if (visRight > visLeft) cx = (visLeft + visRight) / 2;
    const visTop = Math.max(0, r.top);
    const visBottom = Math.min(vh, r.top + r.height);
    if (visBottom > visTop) cy = (visTop + visBottom) / 2;
    return {
      x: clampX(cx),
      y: clampY(cy),
      rect,
      hasSize: r.width > 0 || r.height > 0,
    };
  };

  const hasExplicitStart =
    coords != null &&
    typeof coords.x === 'number' &&
    Number.isFinite(coords.x) &&
    typeof coords.y === 'number' &&
    Number.isFinite(coords.y);

  let x: number | undefined;
  let y: number | undefined;
  let rect: CursorRect | null = null;
  let label = '';

  if (action === 'click_at' || (hasExplicitStart && index == null && !selector)) {
    if (!hasExplicitStart) {
      return {
        ok: false,
        note: action + ' requires numeric x and y coordinates.',
        beforeUrl,
      };
    }
    x = clampX(coords!.x as number);
    y = clampY(coords!.y as number);
    const hit = document.elementFromPoint(x, y);
    if (hit) {
      const hr = hit.getBoundingClientRect();
      if (hr.width > 0 || hr.height > 0) {
        rect = { left: hr.left, top: hr.top, width: hr.width, height: hr.height };
      }
      label = labelOf(hit);
    }
  } else {
    const el = findEl(index, selector);
    if (!el) {
      return {
        ok: false,
        note: 'No element matched index/selector. Run browser_snapshot_tab first.',
        beforeUrl,
      };
    }
    const measured = rectOf(el, true);
    if (!measured.hasSize) {
      return {
        ok: false,
        note: 'Target element has zero size.',
        beforeUrl,
        fallbackDom: true,
      };
    }
    x = measured.x;
    y = measured.y;
    rect = measured.rect;
    label = labelOf(el);
  }

  if (action === 'drag') {
    const hasExplicitDest =
      coords != null &&
      typeof coords.toX === 'number' &&
      Number.isFinite(coords.toX) &&
      typeof coords.toY === 'number' &&
      Number.isFinite(coords.toY);

    let toX: number | undefined;
    let toY: number | undefined;
    let toRect: CursorRect | null = null;

    if (hasExplicitDest) {
      toX = clampX(coords!.toX as number);
      toY = clampY(coords!.toY as number);
      const destHit = document.elementFromPoint(toX, toY);
      if (destHit) {
        const dr = destHit.getBoundingClientRect();
        if (dr.width > 0 || dr.height > 0) {
          toRect = { left: dr.left, top: dr.top, width: dr.width, height: dr.height };
        }
      }
    } else if (coords && (coords.toIndex != null || coords.toSelector)) {
      const destEl = findEl(coords.toIndex, coords.toSelector);
      if (!destEl) {
        return {
          ok: false,
          note: 'No drag destination element matched toIndex/toSelector.',
          beforeUrl,
        };
      }
      const destMeasured = rectOf(destEl, false);
      if (!destMeasured.hasSize) {
        return {
          ok: false,
          note: 'Drag destination element has zero size.',
          beforeUrl,
          fallbackDom: true,
        };
      }
      toX = destMeasured.x;
      toY = destMeasured.y;
      toRect = destMeasured.rect;
    } else {
      return {
        ok: false,
        note: 'drag requires destination coordinates (toX/toY) or target (toIndex/toSelector).',
        beforeUrl,
      };
    }

    return { ok: true, note: 'resolved', beforeUrl, x, y, rect, toX, toY, toRect, label };
  }

  return { ok: true, note: 'resolved', beforeUrl, x, y, rect, label };
}

export type TabWaitUntil = 'none' | 'domcontentloaded' | 'complete';

function parseWaitUntil(value: unknown): TabWaitUntil | undefined {
  if (value === 'none' || value === 'domcontentloaded' || value === 'complete') {
    return value;
  }
  return undefined;
}

function isTabLoadComplete(tab: BrowserTabLike | undefined): boolean {
  if (!tab) return false;
  if (tab.status !== 'complete') return false;
  if (tab.discarded) return false;
  if (Boolean(tab.pendingUrl) && (!tab.url || tab.url === 'about:blank')) return false;
  return true;
}

function isHttpLikeUrl(url: string | undefined): boolean {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

/**
 * Self-contained in-page probe injected via `scripting.executeScript({ func })`.
 * Resolves immediately when `document.readyState` is `'interactive'` or `'complete'`,
 * or listens for `DOMContentLoaded` / `readystatechange` up to `maxWaitMs`.
 * MUST have zero imports, zero module-scope closures, and zero `.innerHTML`.
 */
function waitForDomReadyInPage(
  maxWaitMs: number,
): Promise<{ ready: boolean; readyState: string; href: string }> {
  const isReady = () => {
    const rs = document.readyState;
    return rs === 'interactive' || rs === 'complete';
  };
  if (isReady()) {
    return Promise.resolve({ ready: true, readyState: document.readyState, href: location.href });
  }
  return new Promise(resolve => {
    let settled = false;
    const cleanup = () => {
      document.removeEventListener('DOMContentLoaded', onReady);
      document.removeEventListener('readystatechange', onReady);
      clearTimeout(timer);
    };
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ready, readyState: document.readyState || '', href: location.href });
    };
    const onReady = () => {
      if (isReady()) finish(true);
    };
    const budget = Math.min(Math.max(maxWaitMs || 3000, 100), 10000);
    const timer = setTimeout(() => finish(isReady()), budget);
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
    document.addEventListener('readystatechange', onReady);
    if (isReady()) finish(true);
  });
}

/**
 * Wait until a tab finishes loading (or timeout) using an event-driven
 * `tabs.onUpdated` listener with `tabs.onRemoved` cleanup and a single
 * post-subscribe fallback check (0ms polling jitter).
 */
export async function waitForComplete(tabId: number, timeoutMs = 10000): Promise<BrowserTabLike> {
  const api = getApi();
  const initialTab = (await api.tabs.get(tabId)) as BrowserTabLike;
  if (isTabLoadComplete(initialTab) || timeoutMs <= 0) {
    return initialTab;
  }

  if (typeof api?.tabs?.onUpdated?.addListener !== 'function') {
    const start = Date.now();
    let tab = initialTab;
    while (Date.now() - start < timeoutMs && !isTabLoadComplete(tab)) {
      await sleep(100);
      tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    }
    return tab;
  }

  return await new Promise<BrowserTabLike>(resolve => {
    let settled = false;
    let latestTab: BrowserTabLike = initialTab;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const hasOnRemoved = typeof api?.tabs?.onRemoved?.addListener === 'function';

    const cleanup = () => {
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        api.tabs.onUpdated.removeListener(onUpdated);
      } catch {
        // Ignore listener removal failures.
      }
      if (hasOnRemoved) {
        try {
          api.tabs.onRemoved.removeListener(onRemoved);
        } catch {
          // Ignore listener removal failures.
        }
      }
    };

    const finish = (tab: BrowserTabLike) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tab);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: { status?: string; url?: string } | undefined,
      updatedTab: BrowserTabLike | undefined,
    ) => {
      if (settled || updatedTabId !== tabId) return;
      if (updatedTab) {
        latestTab = updatedTab;
        if (isTabLoadComplete(updatedTab)) {
          finish(updatedTab);
          return;
        }
      }
      if (changeInfo?.status === 'complete') {
        void Promise.resolve(api.tabs.get(tabId))
          .then((fresh: BrowserTabLike) => {
            if (fresh) latestTab = fresh;
            if (isTabLoadComplete(fresh)) {
              finish(fresh);
            }
          })
          .catch(() => {
            finish(latestTab);
          });
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (settled || removedTabId !== tabId) return;
      finish(latestTab);
    };

    api.tabs.onUpdated.addListener(onUpdated);
    if (hasOnRemoved) {
      api.tabs.onRemoved.addListener(onRemoved);
    }

    timer = setTimeout(() => {
      if (settled) return;
      void Promise.resolve(api.tabs.get(tabId))
        .then((fresh: BrowserTabLike) => finish(fresh || latestTab))
        .catch(() => finish(latestTab));
    }, timeoutMs);

    // Single post-subscribe fallback check closes the race between initial get() and addListener().
    void Promise.resolve(api.tabs.get(tabId))
      .then((fresh: BrowserTabLike) => {
        if (settled) return;
        if (fresh) latestTab = fresh;
        if (isTabLoadComplete(fresh)) {
          finish(fresh);
        }
      })
      .catch(() => {
        finish(latestTab);
      });
  });
}

/**
 * Wait until a tab is either `status === 'complete'` OR (for heavy sites/SPAs like YouTube)
 * its committed document reaches `document.readyState === 'interactive' || 'complete'` via
 * a lightweight `scripting.executeScript` probe.
 */
export async function waitForDomInteractive(
  tabId: number,
  timeoutMs = 4000,
  opts?: { ignoreHref?: string; denylist?: string[] },
): Promise<BrowserTabLike> {
  const api = getApi();
  const ignoreHref = opts?.ignoreHref;
  const denylist = opts?.denylist;
  const startedAt = Date.now();
  const initialTab = (await api.tabs.get(tabId)) as BrowserTabLike;

  const isTargetComplete = (tab: BrowserTabLike | undefined): boolean =>
    isTabLoadComplete(tab) && (!ignoreHref || tab?.url !== ignoreHref);

  if (isTargetComplete(initialTab) || timeoutMs <= 0) {
    return initialTab;
  }

  const canScript = typeof api?.scripting?.executeScript === 'function';
  const isDeniedCommitted = (tab: BrowserTabLike | undefined): boolean => {
    if (!denylist || !tab || tab.pendingUrl || !isHttpLikeUrl(tab.url)) return false;
    if (ignoreHref && tab.url === ignoreHref) return false;
    return tabExclusionReason(tab, denylist) !== null;
  };
  const canProbeTab = (tab: BrowserTabLike | undefined): boolean => {
    if (!canScript || !tab || tab.discarded) return false;
    if (tab.pendingUrl) return false;
    if (!isHttpLikeUrl(tab.url)) return false;
    if (ignoreHref && tab.url === ignoreHref) return false;
    if (denylist && tabExclusionReason(tab, denylist) !== null) return false;
    return true;
  };

  if (isDeniedCommitted(initialTab)) {
    return initialTab;
  }

  if (typeof api?.tabs?.onUpdated?.addListener !== 'function') {
    if (canProbeTab(initialTab)) {
      try {
        const [inj] = await api.scripting.executeScript({
          target: { tabId },
          func: waitForDomReadyInPage,
          args: [timeoutMs],
        });
        const res = inj?.result as { ready?: boolean; href?: string } | undefined;
        if (res?.ready && isHttpLikeUrl(res.href) && (!ignoreHref || res.href !== ignoreHref)) {
          return (await api.tabs.get(tabId)) as BrowserTabLike;
        }
      } catch {
        // Fall through to waitForComplete.
      }
    }
    const left = Math.max(0, timeoutMs - (Date.now() - startedAt));
    return waitForComplete(tabId, left);
  }

  return await new Promise<BrowserTabLike>(resolve => {
    let settled = false;
    let latestTab: BrowserTabLike = initialTab;
    let probeInFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const hasOnRemoved = typeof api?.tabs?.onRemoved?.addListener === 'function';

    const cleanup = () => {
      if (retryTimer != null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (deadlineTimer != null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      try {
        api.tabs.onUpdated.removeListener(onUpdated);
      } catch {
        // Ignore listener removal failures.
      }
      if (hasOnRemoved) {
        try {
          api.tabs.onRemoved.removeListener(onRemoved);
        } catch {
          // Ignore listener removal failures.
        }
      }
    };

    const finish = (tab: BrowserTabLike) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tab);
    };

    const triggerProbe = (candidateTab: BrowserTabLike) => {
      if (settled || probeInFlight) return;
      if (isDeniedCommitted(candidateTab)) {
        finish(candidateTab);
        return;
      }
      if (!canProbeTab(candidateTab)) return;
      const leftMs = timeoutMs - (Date.now() - startedAt);
      if (leftMs <= 30) return;

      probeInFlight = true;
      void Promise.resolve(
        api.scripting.executeScript({
          target: { tabId },
          func: waitForDomReadyInPage,
          args: [leftMs],
        }),
      )
        .then(async (injections: Array<{ result?: unknown }> | undefined) => {
          probeInFlight = false;
          if (settled) return;
          const res = injections?.[0]?.result as { ready?: boolean; readyState?: string; href?: string } | undefined;
          if (res?.ready && isHttpLikeUrl(res.href) && (!ignoreHref || res.href !== ignoreHref)) {
            try {
              const fresh = (await api.tabs.get(tabId)) as BrowserTabLike;
              finish(fresh || latestTab);
            } catch {
              finish(latestTab);
            }
          }
        })
        .catch(() => {
          probeInFlight = false;
          if (settled) return;
          if (retryTimer == null && timeoutMs - (Date.now() - startedAt) > 150) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (settled) return;
              void Promise.resolve(api.tabs.get(tabId))
                .then((fresh: BrowserTabLike) => {
                  if (settled || !fresh) return;
                  latestTab = fresh;
                  if (isTargetComplete(fresh) || isDeniedCommitted(fresh)) {
                    finish(fresh);
                    return;
                  }
                  triggerProbe(fresh);
                })
                .catch(() => {
                  finish(latestTab);
                });
            }, 120);
          }
        });
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: { status?: string; url?: string } | undefined,
      updatedTab: BrowserTabLike | undefined,
    ) => {
      if (settled || updatedTabId !== tabId) return;
      if (updatedTab) {
        latestTab = updatedTab;
        if (isTargetComplete(updatedTab) || isDeniedCommitted(updatedTab)) {
          finish(updatedTab);
          return;
        }
        triggerProbe(updatedTab);
      } else if (changeInfo?.status === 'complete' || changeInfo?.url) {
        void Promise.resolve(api.tabs.get(tabId))
          .then((fresh: BrowserTabLike) => {
            if (settled || !fresh) return;
            latestTab = fresh;
            if (isTargetComplete(fresh) || isDeniedCommitted(fresh)) {
              finish(fresh);
              return;
            }
            triggerProbe(fresh);
          })
          .catch(() => {
            finish(latestTab);
          });
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (settled || removedTabId !== tabId) return;
      finish(latestTab);
    };

    api.tabs.onUpdated.addListener(onUpdated);
    if (hasOnRemoved) {
      api.tabs.onRemoved.addListener(onRemoved);
    }

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      void Promise.resolve(api.tabs.get(tabId))
        .then((fresh: BrowserTabLike) => finish(fresh || latestTab))
        .catch(() => finish(latestTab));
    }, timeoutMs);

    // Kick off probe right away if navigation already committed, plus single post-subscribe check.
    triggerProbe(initialTab);
    void Promise.resolve(api.tabs.get(tabId))
      .then((fresh: BrowserTabLike) => {
        if (settled || !fresh) return;
        latestTab = fresh;
        if (isTargetComplete(fresh) || isDeniedCommitted(fresh)) {
          finish(fresh);
          return;
        }
        triggerProbe(fresh);
      })
      .catch(() => {
        finish(latestTab);
      });
  });
}

/** Unified event-driven tab readiness helper supporting 'none' | 'domcontentloaded' | 'complete'. */
export async function waitForTabReady(
  tabId: number,
  waitUntil: TabWaitUntil,
  timeoutMs?: number,
  opts?: { ignoreHref?: string; denylist?: string[] },
): Promise<BrowserTabLike> {
  const api = getApi();
  if (waitUntil === 'none') {
    return (await api.tabs.get(tabId)) as BrowserTabLike;
  }
  if (waitUntil === 'domcontentloaded') {
    return waitForDomInteractive(tabId, timeoutMs ?? 4000, opts);
  }
  return waitForComplete(tabId, timeoutMs ?? 6000);
}

/** Event-driven wait for a newly initiated `tabs.update({ url })` navigation to start (status='loading' or URL change). */
async function waitForNavigationStart(
  tabId: number,
  prevUrl: string,
  timeoutMs = 400,
): Promise<BrowserTabLike> {
  const api = getApi();
  const started = (t: BrowserTabLike | undefined) =>
    Boolean(t && (t.status === 'loading' || t.pendingUrl || (t.url && t.url !== prevUrl)));

  const initialTab = (await api.tabs.get(tabId)) as BrowserTabLike;
  if (started(initialTab) || timeoutMs <= 0) return initialTab;

  if (typeof api?.tabs?.onUpdated?.addListener !== 'function') {
    const deadline = Date.now() + timeoutMs;
    let tab = initialTab;
    while (Date.now() < deadline && !started(tab)) {
      await sleep(50);
      tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    }
    return tab;
  }

  return await new Promise<BrowserTabLike>(resolve => {
    let settled = false;
    let latestTab: BrowserTabLike = initialTab;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const hasOnRemoved = typeof api?.tabs?.onRemoved?.addListener === 'function';

    const cleanup = () => {
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        api.tabs.onUpdated.removeListener(onUpdated);
      } catch {
        /* ignore */
      }
      if (hasOnRemoved) {
        try {
          api.tabs.onRemoved.removeListener(onRemoved);
        } catch {
          /* ignore */
        }
      }
    };

    const finish = (tab: BrowserTabLike) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tab);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: { status?: string; url?: string } | undefined,
      updatedTab: BrowserTabLike | undefined,
    ) => {
      if (settled || updatedTabId !== tabId) return;
      if (updatedTab) {
        latestTab = updatedTab;
        if (started(updatedTab)) {
          finish(updatedTab);
          return;
        }
      }
      if (changeInfo?.status === 'loading' || (changeInfo?.url && changeInfo.url !== prevUrl)) {
        void Promise.resolve(api.tabs.get(tabId))
          .then((fresh: BrowserTabLike) => finish(fresh || latestTab))
          .catch(() => finish(latestTab));
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (settled || removedTabId !== tabId) return;
      finish(latestTab);
    };

    api.tabs.onUpdated.addListener(onUpdated);
    if (hasOnRemoved) api.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(() => {
      void Promise.resolve(api.tabs.get(tabId))
        .then((fresh: BrowserTabLike) => finish(fresh || latestTab))
        .catch(() => finish(latestTab));
    }, timeoutMs);

    void Promise.resolve(api.tabs.get(tabId))
      .then((fresh: BrowserTabLike) => {
        if (settled || !fresh) return;
        latestTab = fresh;
        if (started(fresh)) finish(fresh);
      })
      .catch(() => finish(latestTab));
  });
}

/**
 * Wait for a condition on a tab. Shared by browser_wait and the interact_tab
 * batch loop. ms = sleep, load = event-driven tab status, url_substring = event-driven
 * tabs.onUpdated URL match, selector/text = in-page MutationObserver via waitInPage.
 */
async function runWait(
  tabId: number,
  kind: string,
  arg: string,
  timeout: number,
): Promise<{ note: string; matched: boolean }> {
  const api = getApi();
  if (kind === 'ms') {
    await sleep(Math.min(Number(arg) || 1000, 20000));
    return { note: 'wait ms: done', matched: true };
  }
  if (kind === 'load') {
    const t = await waitForComplete(tabId, timeout);
    return { note: `wait load: status ${t.status}`, matched: true };
  }
  if (kind === 'url_substring') {
    const matchesUrl = (t: BrowserTabLike | undefined) => Boolean(t?.url && t.url.indexOf(arg) >= 0);
    const cur = (await api.tabs.get(tabId)) as BrowserTabLike;
    if (matchesUrl(cur)) {
      return { note: 'wait url_substring: matched', matched: true };
    }
    if (typeof api?.tabs?.onUpdated?.addListener === 'function') {
      const matched = await new Promise<boolean>(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const hasOnRemoved = typeof api?.tabs?.onRemoved?.addListener === 'function';

        const cleanup = () => {
          if (timer != null) {
            clearTimeout(timer);
            timer = null;
          }
          try {
            api.tabs.onUpdated.removeListener(onUpdated);
          } catch {
            /* ignore */
          }
          if (hasOnRemoved) {
            try {
              api.tabs.onRemoved.removeListener(onRemoved);
            } catch {
              /* ignore */
            }
          }
        };

        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ok);
        };

        const onUpdated = (
          updatedTabId: number,
          changeInfo: { url?: string } | undefined,
          updatedTab: BrowserTabLike | undefined,
        ) => {
          if (settled || updatedTabId !== tabId) return;
          if ((changeInfo?.url && changeInfo.url.indexOf(arg) >= 0) || matchesUrl(updatedTab)) {
            finish(true);
          }
        };

        const onRemoved = (removedTabId: number) => {
          if (settled || removedTabId !== tabId) return;
          finish(false);
        };

        api.tabs.onUpdated.addListener(onUpdated);
        if (hasOnRemoved) api.tabs.onRemoved.addListener(onRemoved);
        timer = setTimeout(() => {
          void Promise.resolve(api.tabs.get(tabId))
            .then((fresh: BrowserTabLike) => finish(matchesUrl(fresh)))
            .catch(() => finish(false));
        }, timeout);

        void Promise.resolve(api.tabs.get(tabId))
          .then((fresh: BrowserTabLike) => {
            if (!settled && matchesUrl(fresh)) finish(true);
          })
          .catch(() => finish(false));
      });
      return { note: `wait url_substring: ${matched ? 'matched' : 'timeout'}`, matched };
    }
    const deadline = Date.now() + timeout;
    let matched = false;
    while (Date.now() < deadline) {
      const next = (await api.tabs.get(tabId)) as BrowserTabLike;
      if (matchesUrl(next)) {
        matched = true;
        break;
      }
      await sleep(120);
    }
    return { note: `wait url_substring: ${matched ? 'matched' : 'timeout'}`, matched };
  }
  const [inj] = await api.scripting.executeScript({ target: { tabId }, func: waitInPage, args: [kind, arg, timeout] });
  const r = inj?.result as { note?: string; matched?: boolean } | undefined;
  return { note: `wait ${kind}: ${r?.note ?? 'no result'}`, matched: !!(r && r.matched) };
}

/**
 * Execute a browser_* tool. Returns an MCP-style text result (errors included) —
 * never throws, so a tool failure doesn't flip connection state.
 */
export async function executeBrowserTool(
  toolName: string,
  args: Record<string, unknown>,
  sender: MessageSenderLike,
) {
  try {
    const settings = await browserBridgeStorage.get();
    if (!settings.browserToolsEnabled) {
      return textResult('Browser tools are off. Ask the user to turn on "AI can read your tabs" in the extension settings.');
    }
    if (ACT_TOOL_NAMES.has(toolName) && !settings.browserControlEnabled) {
      return textResult(
        'Tab control is off. Ask the user to turn on "AI can control tabs" in the extension settings to let the AI open, navigate, focus, or close tabs.',
      );
    }

    const denylist = settings.domainDenylist;
    const callerTabId = sender.tab?.id;

    switch (toolName) {
      case 'browser_list_tabs':
        return await listTabs(denylist);
      case 'browser_read_tab':
        return await readTab(args);
      case 'browser_snapshot_tab':
        return await snapshotTab(args, denylist);
      case 'browser_get_selection':
        return await getSelection(args, denylist);
      case 'browser_wait':
        return await waitTab(args, denylist);
      case 'browser_screenshot_tab':
        return await screenshotTab(args, denylist);
      case 'browser_interact_tab':
        return await interactTab(args, denylist, callerTabId);
      case 'browser_parallel_run':
        return await parallelRun(args, denylist, callerTabId);
      case 'browser_open_tab':
        return await openTab(args, denylist);
      case 'browser_navigate':
        return await navigate(args, denylist, callerTabId);
      case 'browser_focus_tab':
        return await focusTab(args, denylist);
      case 'browser_close_tab':
        return await closeTab(args, denylist, callerTabId);
      default:
        return textResult(`Unknown browser tool: ${toolName}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[BrowserTools] ${toolName} failed:`, error);
    return textResult(`Error running ${toolName}: ${message}`);
  }
}

/** Tab shape returned to internal callers (UI tab picker). Includes favIconUrl. */
export interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  favIconUrl?: string;
  active: boolean;
  windowId: number;
  pinned: boolean;
}

/** List shareable tabs (excludes browser/extension pages and denylisted sites). */
export async function listTabsRaw(denylist: string[]): Promise<TabInfo[]> {
  const api = getApi();
  const tabs = (await api.tabs.query({ windowType: 'normal' })) as BrowserTabLike[];
  return tabs
    .filter(t => !tabExclusionReason(t, denylist))
    .map(t => ({
      tabId: t.id as number,
      title: t.title || '',
      url: t.url as string,
      favIconUrl: t.favIconUrl,
      active: !!t.active,
      windowId: t.windowId as number,
      pinned: !!t.pinned,
    }));
}

export type ReadTabResult =
  | { ok: true; title: string; url: string; content: string; truncated: boolean }
  | { ok: false; error: string; needsPermission?: boolean };

async function readTabRawUnlocked(
  tabId: number,
  opts?: { mode?: 'article' | 'full_text'; maxChars?: number; includeLinks?: boolean; waitUntil?: TabWaitUntil },
): Promise<ReadTabResult> {
  if (!Number.isFinite(tabId)) return { ok: false, error: 'A numeric tabId is required.' };
  if (!(await hasAllUrls())) return { ok: false, error: NEED_PERMISSION_MSG, needsPermission: true };

  const api = getApi();
  const settings = await browserBridgeStorage.get();
  let tab = (await api.tabs.get(tabId)) as BrowserTabLike;
  const reason = tabExclusionReason(tab, settings.domainDenylist);
  if (reason) return { ok: false, error: reason };

  const loadWaitMode: TabWaitUntil = opts?.waitUntil ?? 'complete';
  if (tab.discarded) {
    await api.tabs.reload(tabId);
    tab = await waitForTabReady(tabId, loadWaitMode === 'none' ? 'domcontentloaded' : loadWaitMode, undefined, {
      denylist: settings.domainDenylist,
    });
  } else if (tab.status !== 'complete' && loadWaitMode !== 'none') {
    tab = await waitForTabReady(
      tabId,
      loadWaitMode,
      loadWaitMode === 'domcontentloaded' ? 4000 : 10000,
      { denylist: settings.domainDenylist },
    );
  }

  const mode = opts?.mode === 'full_text' || opts?.mode === 'article' ? opts.mode : settings.captureMode;
  const maxChars = Number.isFinite(opts?.maxChars) ? (opts!.maxChars as number) : DEFAULT_MAX_CHARS;
  const includeLinks = opts?.includeLinks !== false;

  const [injection] = await api.scripting.executeScript({
    target: { tabId },
    func: extractReadableContent,
    args: [mode, maxChars, includeLinks],
  });
  const data = injection?.result as { title: string; url: string; content: string; truncated: boolean } | undefined;
  if (!data) return { ok: false, error: 'Could not read that tab (the page may block content extraction).' };

  return {
    ok: true,
    title: data.title,
    url: data.url,
    content: data.content || '(no readable text found on this page)',
    truncated: data.truncated,
  };
}

/** Read readable content of a tab. Loads settings internally for denylist + default mode. */
export async function readTabRaw(
  tabId: number,
  opts?: { mode?: 'article' | 'full_text'; maxChars?: number; includeLinks?: boolean },
): Promise<ReadTabResult> {
  if (!Number.isFinite(tabId)) return { ok: false, error: 'A numeric tabId is required.' };
  return withTabLock(tabId, () => readTabRawUnlocked(tabId, opts));
}

async function listTabs(denylist: string[]) {
  // Strip favIconUrl so the MCP tool output stays byte-compatible with before.
  const rows = (await listTabsRaw(denylist)).map(({ favIconUrl, ...r }) => r);
  return textResult(JSON.stringify(rows, null, 2));
}

async function readTab(args: Record<string, unknown>) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_read_tab requires a numeric tabId (get one from browser_list_tabs).');

  const mode = args.mode === 'full_text' || args.mode === 'article' ? args.mode : undefined;
  const maxChars = parseTabId(args.maxChars) ?? undefined;
  const includeLinks = args.include_links !== false;

  const result = await readTabRaw(tabId, { mode, maxChars, includeLinks });
  if (!result.ok) return textResult(result.error);

  const header = `Title: ${result.title}\nURL: ${result.url}\nTruncated: ${result.truncated}\n\n`;
  return textResult(header + result.content);
}

async function snapshotTab(args: Record<string, unknown>, denylist: string[]) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) {
    return textResult('browser_snapshot_tab requires a numeric tabId (get one from browser_list_tabs).');
  }
  if (!(await hasAllUrls())) return textResult(NEED_PERMISSION_MSG);

  return withTabLock(tabId, async () => {
    const api = getApi();
    let tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);

    if (tab.discarded) {
      await api.tabs.reload(tabId);
      tab = await waitForComplete(tabId);
    } else if (tab.status !== 'complete') {
      tab = await waitForComplete(tabId);
    }

    const maxElements = parseTabId(args.maxElements) ?? 60;
    const query = args.query != null ? String(args.query) : '';
    const scope = args.scope != null ? String(args.scope) : '';

    const [injection] = await api.scripting.executeScript({
      target: { tabId },
      func: snapshotInteractive,
      args: [maxElements, query, scope],
    });
    const data = injection?.result as { title: string; url: string; elements: unknown[] } | undefined;
    if (!data) return textResult('Could not snapshot that tab (the page may block content extraction).');

    const header = `Title: ${data.title}\nURL: ${data.url}\nInteractive elements: ${data.elements.length}\n\n`;
    return textResult(header + JSON.stringify(data.elements, null, 2));
  });
}

// One step of a browser_interact_tab batch (also used to wrap a legacy single-action call).
interface InteractStep {
  action?: unknown;
  index?: unknown;
  selector?: unknown;
  x?: unknown;
  y?: unknown;
  toX?: unknown;
  toY?: unknown;
  toIndex?: unknown;
  toSelector?: unknown;
  value?: unknown;
  modifiers?: unknown;
  get?: unknown;
  attr?: unknown;
  wait?: unknown;
  timeout?: unknown;
}

interface InteractBatchOutcome {
  ok: boolean;
  steps: string[];
  finalUrl: string;
  error?: string;
}

async function interactTabUnlocked(
  tabId: number,
  args: Record<string, unknown>,
  denylist: string[],
): Promise<InteractBatchOutcome> {
  const api = getApi();

  // Re-checked before every step: a click or Enter can navigate the tab onto a blocked site.
  // Also checks pendingUrl, so a navigation still in flight to a blocked site stops the batch.
  const blocked = async () => {
    const t = (await api.tabs.get(tabId)) as BrowserTabLike;
    return tabExclusionReason(t, denylist) ?? (t.pendingUrl ? tabExclusionReason({ ...t, url: t.pendingUrl }, denylist) : null);
  };
  const reason = await blocked();
  if (reason) return { ok: false, steps: [], finalUrl: '', error: reason };

  const { cursorMode, cdpEnabled } = await readInteractRuntimePrefs();
  const canUseCdp = cdpEnabled && (await hasCdpPermission());

  const steps: InteractStep[] =
    Array.isArray(args.actions) && args.actions.length
      ? (args.actions as InteractStep[])
      : [
          {
            action: args.action,
            index: args.index,
            selector: args.selector,
            x: args.x,
            y: args.y,
            toX: args.toX,
            toY: args.toY,
            toIndex: args.toIndex,
            toSelector: args.toSelector,
            value: args.value,
            modifiers: args.modifiers,
            get: args.get,
            attr: args.attr,
            wait: args.wait,
            timeout: args.timeout,
          },
        ];

  const VALID: readonly string[] = INTERACT_ACTIONS;
  const results: string[] = [];
  let allSucceeded = true;
  let failureNote: string | undefined;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const action = String(s.action ?? '');
    if (i > 0) {
      const now = await blocked();
      if (now) {
        const msg = `step ${i + 1}: stopped. ${now}`;
        results.push(msg);
        allSucceeded = false;
        failureNote = msg;
        break;
      }
    }
    if (!VALID.includes(action)) {
      const msg = `step ${i + 1} ${action || '(none)'}: invalid action`;
      results.push(msg);
      allSucceeded = false;
      failureNote = msg;
      break;
    }

    if (action === 'wait') {
      const kind = String(s.wait ?? 'ms');
      const arg = s.value != null ? String(s.value) : '';
      const timeout = Math.min(Number(s.timeout) || 6000, 20000);
      const w = await runWait(tabId, kind, arg, timeout);
      const msg = `step ${i + 1} ${w.note}`;
      results.push(msg);
      if (!w.matched) {
        allSucceeded = false;
        failureNote = msg;
        break;
      }
      continue;
    }

    const index = s.index != null ? (parseTabId(s.index) ?? null) : null;
    const selector = s.selector != null ? String(s.selector) : null;
    const value = s.value != null ? String(s.value) : null;
    const modifiers = Array.isArray(s.modifiers) ? s.modifiers.map(String) : [];
    const getKind = s.get != null ? String(s.get) : null;
    const attr = s.attr != null ? String(s.attr) : null;

    const x = parseFiniteCoord(s.x);
    const y = parseFiniteCoord(s.y);
    const toX = parseFiniteCoord(s.toX);
    const toY = parseFiniteCoord(s.toY);
    const toIndex = s.toIndex != null ? (parseTabId(s.toIndex) ?? null) : null;
    const toSelector = s.toSelector != null ? String(s.toSelector) : null;
    const hasCoords =
      x !== undefined ||
      y !== undefined ||
      toX !== undefined ||
      toY !== undefined ||
      toIndex !== null ||
      toSelector !== null;
    const coords: InteractCoords | null = hasCoords ? { x, y, toX, toY, toIndex, toSelector } : null;

    if (canUseCdp && CDP_POINTER_ACTIONS.has(action)) {
      const [resolveInj] = await api.scripting.executeScript({
        target: { tabId },
        func: resolvePointerTargetInPage,
        args: [action, index, selector, coords],
      });
      const resolved = resolveInj?.result as ResolvedPointerTarget | undefined;
      if (!resolved) {
        const msg = `step ${i + 1} ${action}: page blocked extraction`;
        results.push(msg);
        allSucceeded = false;
        failureNote = msg;
        break;
      }
      if (!resolved.ok && !resolved.fallbackDom) {
        const msg = `step ${i + 1} ${action}: ${resolved.note}`;
        results.push(msg);
        allSucceeded = false;
        failureNote = msg;
        break;
      }
      if (resolved.ok && typeof resolved.x === 'number' && typeof resolved.y === 'number') {
        const isClick =
          action === 'click' || action === 'double_click' || action === 'right_click' || action === 'click_at';
        if (cursorMode !== 'off') {
          try {
            await api.scripting.executeScript({
              target: { tabId },
              func: animateAiCursorInPage,
              args: [resolved.x, resolved.y, action, resolved.rect ?? null, cursorMode, isClick],
            });
          } catch {
            // Cursor overlay is purely visual; never fail input dispatch.
          }
        }

        const cdpAction: CdpMouseAction = action === 'click_at' ? 'click' : (action as CdpMouseAction);
        const cdpRes = await dispatchCdpMouseAction(tabId, {
          action: cdpAction,
          x: resolved.x,
          y: resolved.y,
          toX: resolved.toX,
          toY: resolved.toY,
        });

        if (cdpRes.ok) {
          if (action === 'drag' && cursorMode !== 'off' && resolved.toX != null && resolved.toY != null) {
            try {
              await api.scripting.executeScript({
                target: { tabId },
                func: animateAiCursorInPage,
                args: [resolved.toX, resolved.toY, 'drag', resolved.toRect ?? null, cursorMode, false],
              });
            } catch {
              // Ignore overlay animation error if navigation already started.
            }
          }
          if (isClick) await sleep(80);
          const afterTab = (await api.tabs.get(tabId)) as BrowserTabLike;
          const urlChanged =
            Boolean(afterTab?.url && afterTab.url !== resolved.beforeUrl) || afterTab?.status === 'loading';
          const targetDesc =
            index != null || selector
              ? ` on [${index ?? selector}]${resolved.label ? ' ' + resolved.label : ''}`
              : ` at (${resolved.x}, ${resolved.y})`;
          results.push(
            `step ${i + 1} ${action}: ${action}${targetDesc} (CDP trusted)${urlChanged ? ' (url changed)' : ''}`,
          );
          if (urlChanged) await waitForDomInteractive(tabId, 4000, { denylist });
          continue;
        }

        logger.warn(
          `[BrowserTools] CDP dispatch failed for ${action} (falling back to DOM W3C events):`,
          cdpRes.error,
        );
      }
    }

    const [inj] = await api.scripting.executeScript({
      target: { tabId },
      func: doInteract,
      args: [action, index, selector, value, modifiers, getKind, attr, cursorMode, coords],
    });
    const r = inj?.result as InteractResult | undefined;
    if (!r) {
      const msg = `step ${i + 1} ${action}: page blocked extraction`;
      results.push(msg);
      allSucceeded = false;
      failureNote = msg;
      break;
    }
    const stepLine = `step ${i + 1} ${action}: ${r.note}${r.value != null ? ' => ' + r.value : ''}${r.urlChanged ? ' (url changed)' : ''}`;
    results.push(stepLine);
    // A click/Enter may navigate — settle DOM before the next step so re-injection hits the new context.
    if (r.urlChanged) await waitForDomInteractive(tabId, 4000, { denylist });
    if (!r.ok) {
      allSucceeded = false;
      failureNote = stepLine;
      break;
    }
  }

  const finalTab = (await api.tabs.get(tabId)) as BrowserTabLike;
  return {
    ok: allSucceeded,
    steps: results,
    finalUrl: finalTab?.url || '',
    error: failureNote,
  };
}

async function interactTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_interact_tab requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return textResult('Refusing to interact with the AI chat tab.');

  if (!(await hasAllUrls())) return textResult(NEED_PERMISSION_MSG);

  const outcome = await withTabLock(tabId, () => interactTabUnlocked(tabId, args, denylist));
  if (!outcome.ok && outcome.steps.length === 0 && outcome.error) {
    return textResult(outcome.error);
  }
  return textResult(outcome.steps.join('\n') + `\nFinal URL: ${outcome.finalUrl}`);
}

async function waitTab(args: Record<string, unknown>, denylist: string[]) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_wait requires a numeric tabId.');
  if (!(await hasAllUrls())) return textResult(NEED_PERMISSION_MSG);

  return withTabLock(tabId, async () => {
    const api = getApi();
    const tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);

    const kind = String(args.wait ?? 'load');
    const arg = args.value != null ? String(args.value) : '';
    const timeout = Math.min(Number(args.timeout) || 6000, 20000);
    const w = await runWait(tabId, kind, arg, timeout);
    const finalTab = (await api.tabs.get(tabId)) as BrowserTabLike;
    return textResult(`${w.note}\nURL: ${finalTab.url}`);
  });
}

async function getSelection(args: Record<string, unknown>, denylist: string[]) {
  const api = getApi();
  let tabId = args.tabId != null ? parseTabId(args.tabId) : null;
  let initialTab: BrowserTabLike | undefined;
  if (tabId === null) {
    [initialTab] = (await api.tabs.query({ active: true, currentWindow: true })) as BrowserTabLike[];
    tabId = initialTab?.id ?? null;
  }
  if (tabId === null) return textResult('No tab found to read a selection from.');

  const resolvedTabId = tabId;
  return withTabLock(resolvedTabId, async () => {
    const tab = initialTab ?? ((await api.tabs.get(resolvedTabId)) as BrowserTabLike);
    if (!tab) return textResult('No tab found to read a selection from.');

    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);
    if (!(await hasAllUrls())) return textResult(NEED_PERMISSION_MSG);

    const [injection] = await api.scripting.executeScript({ target: { tabId: resolvedTabId }, func: extractSelection });
    const data = injection?.result as { title: string; url: string; selection: string } | undefined;
    if (!data) return textResult('Could not read the selection from that tab.');
    if (!data.selection) return textResult(`No text is currently selected in "${data.title}".`);
    return textResult(`Selection from "${data.title}" (${data.url}):\n\n${data.selection}`);
  });
}

async function openTab(args: Record<string, unknown>, denylist: string[]) {
  const raw = String(args.url ?? '');
  const checked = validateAllowedHttpUrl(raw, denylist);
  if (!checked.ok) {
    if (checked.error.includes('absolute')) return textResult('browser_open_tab requires a valid absolute URL.');
    return textResult(checked.error);
  }

  const backgroundMode = await readBackgroundModePref();
  const explicitForeground = args.foreground === true;
  const useAgentBackgroundWindow = backgroundMode && !explicitForeground && args.background !== false;

  if (useAgentBackgroundWindow) {
    const { tab, inAgentWindow } = await createAgentBackgroundTab(checked.url);
    return textResult(
      JSON.stringify(
        {
          tabId: tab.id,
          url: checked.url,
          windowId: tab.windowId,
          background: true,
          agentWindow: inAgentWindow,
        },
        null,
        2,
      ),
    );
  }

  const api = getApi();
  const active = explicitForeground ? true : !args.background;
  const tab = (await api.tabs.create({ url: checked.url, active })) as BrowserTabLike;
  if (!active) {
    await markTabNonDiscardable(tab?.id);
  }
  return textResult(
    JSON.stringify(
      {
        tabId: tab.id,
        url: checked.url,
        windowId: tab.windowId,
        background: !active,
        agentWindow: false,
      },
      null,
      2,
    ),
  );
}

async function navigate(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_navigate requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return textResult('Refusing to navigate the AI chat tab.');

  return withTabLock(tabId, async () => {
    const api = getApi();
    const tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);

    const navAction = args.action != null ? String(args.action) : '';
    if (navAction === 'back' || navAction === 'forward' || navAction === 'reload') {
      if (navAction === 'reload') {
        await api.tabs.reload(tabId);
      } else {
        // tabs.goBack/goForward misfire ("Cannot find a next page in history")
        // even with valid history; drive the page's own history API instead.
        await api.scripting.executeScript({
          target: { tabId },
          func: (dir: string) => {
            if (dir === 'forward') history.forward();
            else history.back();
          },
          args: [navAction],
        });
      }
      return textResult(`Tab ${tabId}: ${navAction}.`);
    }

    const raw = String(args.url ?? '');
    const checked = validateAllowedHttpUrl(raw, denylist);
    if (!checked.ok) {
      if (checked.error.includes('absolute')) {
        return textResult('browser_navigate requires a valid absolute URL (or action: back/forward/reload).');
      }
      if (checked.error.includes('Only http(s)')) return textResult('Only http(s) URLs are allowed.');
      return textResult(checked.error);
    }

    await api.tabs.update(tabId, { url: checked.url });
    return textResult(`Navigated tab ${tabId} to ${checked.url}.`);
  });
}

async function focusTab(args: Record<string, unknown>, denylist: string[]) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_focus_tab requires a numeric tabId.');

  return withTabLock(tabId, async () => {
    const api = getApi();
    const tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);
    await api.tabs.update(tabId, { active: true });
    if (tab.windowId != null) await api.windows.update(tab.windowId, { focused: true });
    return textResult(`Focused tab ${tabId}.`);
  });
}

async function closeTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return textResult('browser_close_tab requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return textResult('Refusing to close the AI chat tab.');

  return withTabLock(tabId, async () => {
    const api = getApi();
    const tab = (await api.tabs.get(tabId)) as BrowserTabLike;
    const reason = tabExclusionReason(tab, denylist);
    if (reason) return textResult(reason);
    await detachCdpTab(tabId);
    await api.tabs.remove(tabId);
    return textResult(`Closed tab ${tabId}.`);
  });
}

export const LAST_SCREENSHOT_STORAGE_KEY = 'mcp_ge_last_screenshot_v1';
const MAX_DATA_URL_PREVIEW_CHARS = 2048;

export interface LastTabScreenshot {
  tabId: number;
  title: string;
  url: string;
  format: 'jpeg';
  quality: number;
  byteLength: number;
  capturedAt: number;
  dataUrl: string;
}

let lastScreenshotMemory: LastTabScreenshot | null = null;

function estimateBase64ByteLength(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  const base64Part = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const padding = base64Part.endsWith('==') ? 2 : base64Part.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64Part.length * 3) / 4) - padding);
}

export async function getLastTabScreenshot(): Promise<LastTabScreenshot | null> {
  try {
    const api = getApi();
    if (api?.storage?.session) {
      const stored = (await api.storage.session.get(LAST_SCREENSHOT_STORAGE_KEY)) as Record<string, unknown>;
      const item = stored?.[LAST_SCREENSHOT_STORAGE_KEY] as LastTabScreenshot | undefined;
      if (item && typeof item.dataUrl === 'string') {
        lastScreenshotMemory = item;
        return item;
      }
    }
  } catch {
    // Fall back to in-memory copy when session storage is unavailable.
  }
  return lastScreenshotMemory;
}

type ScreenshotCaptureMethod =
  | 'visible_tab'
  | 'cdp_background'
  | 'agent_window_visible_tab'
  | 'focused_visible_tab';

interface ScreenshotOutcome {
  ok: boolean;
  error?: string;
  tabId?: number;
  title?: string;
  url?: string;
  format?: 'jpeg';
  quality?: number;
  includeCursor?: boolean;
  captureMethod?: ScreenshotCaptureMethod;
  byteLength?: number;
  truncated?: boolean;
  dataUrlPreview?: string;
}

async function screenshotTabUnlocked(
  tabId: number,
  initialTab: BrowserTabLike | undefined,
  args: Record<string, unknown>,
  denylist: string[],
  opts?: { forceNonIntrusive?: boolean; skipLoadWait?: boolean; loadTimeoutMs?: number },
): Promise<ScreenshotOutcome> {
  const api = getApi();
  let tab = initialTab ?? ((await api.tabs.get(tabId)) as BrowserTabLike);
  if (!tab) return { ok: false, error: 'No tab found to capture.' };

  const reason = tabExclusionReason(tab, denylist);
  if (reason) return { ok: false, error: reason };

  if (tab.windowId == null) return { ok: false, error: 'Unable to determine browser window for that tab.' };

  const loadTimeoutMs = opts?.loadTimeoutMs ?? 5000;
  if (tab.discarded) {
    await api.tabs.reload(tabId);
    tab = await waitForComplete(tabId, loadTimeoutMs);
  } else if (!opts?.skipLoadWait && tab.status !== 'complete') {
    tab = await waitForComplete(tabId, loadTimeoutMs);
  }

  const includeCursor = args.includeCursor !== false;
  if (!includeCursor) {
    try {
      await api.scripting.executeScript({
        target: { tabId },
        func: hideAiCursorInPage,
      });
      await sleep(40);
    } catch {
      // Best-effort: continue capturing even if page blocks script injection.
    }
  }

  const rawQuality = args.quality != null ? Number(args.quality) : 65;
  const quality = Number.isFinite(rawQuality) ? Math.min(85, Math.max(40, Math.round(rawQuality))) : 65;

  const backgroundMode = opts?.forceNonIntrusive ? true : await readBackgroundModePref();
  const explicitForeground = args.foreground === true;
  const isActiveFocused = await isTabVisibleActiveInFocusedWindow(tab);
  const agentWindowId = await getExistingAgentBrowserWindowId();
  const isInAgentWindow = agentWindowId != null && tab.windowId === agentWindowId;

  let dataUrl = '';
  let captureMethod: ScreenshotCaptureMethod = 'visible_tab';

  if (isActiveFocused) {
    dataUrl = (await api.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality })) as string;
    captureMethod = 'visible_tab';
  } else if (backgroundMode) {
    // 1. Try CDP Page.captureScreenshot first — captures hidden/inactive tabs with ZERO focus stealing!
    const cdpShot = await captureCdpScreenshot(tabId, quality);
    if (cdpShot.ok && cdpShot.dataUrl) {
      dataUrl = cdpShot.dataUrl;
      captureMethod = 'cdp_background';
    } else if (isInAgentWindow) {
      // 2. Fallback (e.g. Firefox) when tab lives inside our dedicated Agent Browser window:
      //    activate ONLY within the background Agent Browser window WITHOUT focusing any window.
      dataUrl = await withAgentWindowCaptureLock(async () => {
        const fresh = (await api.tabs.get(tabId)) as BrowserTabLike;
        if (!fresh.active) {
          await api.tabs.update(tabId, { active: true });
          await sleep(140);
        }
        return (await api.tabs.captureVisibleTab(fresh.windowId ?? tab.windowId, {
          format: 'jpeg',
          quality,
        })) as string;
      });
      captureMethod = 'agent_window_visible_tab';
    } else if (tab.active && !explicitForeground) {
      // Tab is already active in its window (window is simply unfocused); capture without focusing.
      try {
        dataUrl = (await api.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality })) as string;
        captureMethod = 'visible_tab';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `Could not capture tab ${tabId} without focusing its window (${cdpShot.error || msg}). Pass foreground: true to focus it explicitly.`,
        };
      }
    } else if (explicitForeground) {
      // 3. Explicit foreground override requested by caller.
      await api.tabs.update(tabId, { active: true });
      await api.windows.update(tab.windowId, { focused: true });
      await sleep(180);
      tab = (await api.tabs.get(tabId)) as BrowserTabLike;
      dataUrl = (await api.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality })) as string;
      captureMethod = 'focused_visible_tab';
    } else {
      // Inactive tab in user's window and CDP unavailable: refuse to hijack user's focus!
      return {
        ok: false,
        error: `Cannot capture inactive tab ${tabId} in your active browser window without stealing focus because Background Browser Mode is enabled and CDP screenshot is unavailable${cdpShot.error ? ` (${cdpShot.error})` : ''}. Pass foreground: true to focus that tab explicitly, or open the page in the background Agent Browser window.`,
      };
    }
  } else {
    // Legacy mode (backgroundMode === false): activate/focus when inactive.
    if (!tab.active) {
      await api.tabs.update(tabId, { active: true });
      await api.windows.update(tab.windowId, { focused: true });
      await sleep(180);
      tab = (await api.tabs.get(tabId)) as BrowserTabLike;
      captureMethod = 'focused_visible_tab';
    } else {
      captureMethod = 'visible_tab';
    }
    dataUrl = (await api.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality })) as string;
  }

  const byteLength = estimateBase64ByteLength(dataUrl);
  const capturedAt = Date.now();

  const record: LastTabScreenshot = {
    tabId,
    title: tab.title || '',
    url: tab.url || '',
    format: 'jpeg',
    quality,
    byteLength,
    capturedAt,
    dataUrl,
  };
  lastScreenshotMemory = record;
  try {
    if (api?.storage?.session) {
      await api.storage.session.set({ [LAST_SCREENSHOT_STORAGE_KEY]: record });
    }
  } catch (err) {
    logger.warn('[BrowserTools] Could not persist screenshot to storage.session:', err);
  }

  const truncated = dataUrl.length > MAX_DATA_URL_PREVIEW_CHARS;
  const dataUrlPreview = truncated
    ? `${dataUrl.slice(0, MAX_DATA_URL_PREVIEW_CHARS)}...[truncated ${dataUrl.length - MAX_DATA_URL_PREVIEW_CHARS} chars; full preview stored in Dashboard]`
    : dataUrl;

  return {
    ok: true,
    tabId,
    title: record.title,
    url: record.url,
    format: 'jpeg',
    quality,
    includeCursor,
    captureMethod,
    byteLength,
    truncated,
    dataUrlPreview,
  };
}

async function screenshotTab(args: Record<string, unknown>, denylist: string[]) {
  if (!(await hasAllUrls())) return textResult(NEED_PERMISSION_MSG);

  const api = getApi();
  let tabId: number | null = null;
  let initialTab: BrowserTabLike | undefined;
  if (args.tabId != null) {
    tabId = parseTabId(args.tabId);
    if (tabId === null) return textResult('browser_screenshot_tab requires a numeric tabId when provided.');
  } else {
    [initialTab] = (await api.tabs.query({ active: true, currentWindow: true })) as BrowserTabLike[];
    tabId = initialTab?.id ?? null;
  }

  if (tabId === null) return textResult('No tab found to capture.');

  const resolvedTabId = tabId;
  const outcome = await withTabLock(resolvedTabId, () =>
    screenshotTabUnlocked(resolvedTabId, initialTab, args, denylist),
  );
  if (!outcome.ok) return textResult(outcome.error || 'Failed to capture screenshot.');

  return textResult(
    JSON.stringify(
      {
        ok: true,
        tabId: outcome.tabId,
        title: outcome.title,
        url: outcome.url,
        format: outcome.format,
        quality: outcome.quality,
        includeCursor: outcome.includeCursor,
        captureMethod: outcome.captureMethod,
        byteLength: outcome.byteLength,
        truncated: outcome.truncated,
        dataUrlPreview: outcome.dataUrlPreview,
      },
      null,
      2,
    ),
  );
}

interface ParallelTaskInput {
  name?: unknown;
  tabId?: unknown;
  url?: unknown;
  waitUntil?: unknown;
  actions?: unknown;
  readAfter?: unknown;
  readMode?: unknown;
  maxChars?: unknown;
  screenshotAfter?: unknown;
  closeAfter?: unknown;
}

interface ParallelTaskResult {
  ok: boolean;
  name: string;
  tabId: number | null;
  url: string;
  title?: string;
  steps: string[];
  content?: string;
  truncated?: boolean;
  screenshot?: {
    ok: boolean;
    format?: 'jpeg';
    quality?: number;
    captureMethod?: ScreenshotCaptureMethod;
    byteLength?: number;
    truncated?: boolean;
    dataUrlPreview?: string;
    error?: string;
  };
  closed?: boolean;
  error?: string;
}

async function runSingleParallelTask(
  rawTask: ParallelTaskInput,
  index: number,
  denylist: string[],
  callerTabId?: number,
  defaultWaitUntil?: TabWaitUntil,
): Promise<ParallelTaskResult> {
  const name = typeof rawTask?.name === 'string' && rawTask.name.trim() ? rawTask.name.trim() : `task-${index + 1}`;
  const hasTabId = rawTask?.tabId != null;
  const hasUrl = typeof rawTask?.url === 'string' && rawTask.url.trim().length > 0;
  const rawUrl = hasUrl ? String(rawTask.url).trim() : '';
  const actions = Array.isArray(rawTask?.actions) ? (rawTask.actions as InteractStep[]) : [];
  const readAfter = rawTask?.readAfter === true;
  const readMode =
    rawTask?.readMode === 'article' || rawTask?.readMode === 'full_text' ? rawTask.readMode : undefined;
  const parsedMaxChars = parseTabId(rawTask?.maxChars);
  const maxChars = parsedMaxChars != null && parsedMaxChars > 0 ? parsedMaxChars : PARALLEL_DEFAULT_MAX_CHARS;
  const screenshotAfter = rawTask?.screenshotAfter === true;
  const closeAfter = rawTask?.closeAfter === true;
  const taskWaitUntil = parseWaitUntil(rawTask?.waitUntil);
  const effectiveWaitUntil: TabWaitUntil =
    taskWaitUntil ??
    (screenshotAfter
      ? 'complete'
      : (defaultWaitUntil ?? (actions.length > 0 || readAfter ? 'domcontentloaded' : 'none')));

  if (!hasTabId && !hasUrl) {
    return { ok: false, name, tabId: null, url: '', steps: [], error: 'Task requires either tabId or url.' };
  }

  if (hasUrl) {
    const checked = validateAllowedHttpUrl(rawUrl, denylist);
    if (!checked.ok) {
      return { ok: false, name, tabId: null, url: rawUrl, steps: [], error: checked.error };
    }
  }

  let resolvedTabId: number | null = null;
  let openedNewTab = false;

  try {
    if (hasTabId) {
      const parsedId = parseTabId(rawTask.tabId);
      if (parsedId === null) {
        return { ok: false, name, tabId: null, url: rawUrl, steps: [], error: 'Task tabId must be numeric.' };
      }
      if (callerTabId != null && parsedId === callerTabId) {
        return {
          ok: false,
          name,
          tabId: parsedId,
          url: rawUrl,
          steps: [],
          error: 'Refusing to control the AI chat tab.',
        };
      }
      resolvedTabId = parsedId;
    } else {
      const { tab } = await createAgentBackgroundTab(rawUrl);
      if (tab?.id == null) {
        return {
          ok: false,
          name,
          tabId: null,
          url: rawUrl,
          steps: [],
          error: 'Failed to open background Agent Browser tab.',
        };
      }
      resolvedTabId = tab.id;
      openedNewTab = true;
    }

    const activeTabId = resolvedTabId;
    return await withTabLock(activeTabId, async () => {
      const api = getApi();
      const steps: string[] = [];
      let taskOk = true;
      let taskError: string | undefined;
      let finalUrl = rawUrl;
      let finalTitle: string | undefined;
      let content: string | undefined;
      let truncated: boolean | undefined;
      let screenshot: ParallelTaskResult['screenshot'] | undefined;
      let closed = false;
      let allowClose = openedNewTab;
      let prevUrlForNone = '';

      try {
        let tab = (await api.tabs.get(activeTabId)) as BrowserTabLike;
        let blockedReason: string | null = null;
        const waitTimeoutMs = effectiveWaitUntil === 'domcontentloaded' ? 4000 : 6000;

        if (!openedNewTab) {
          const preReason = tabExclusionReason(tab, denylist);
          if (preReason) {
            blockedReason = preReason;
            finalUrl = tab?.url || rawUrl;
            finalTitle = tab?.title || undefined;
          } else {
            allowClose = true;
            if (hasUrl) {
              const prevUrl = tab?.url || '';
              prevUrlForNone = prevUrl;
              await api.tabs.update(activeTabId, { url: rawUrl });
              if (effectiveWaitUntil !== 'none') {
                if (rawUrl !== prevUrl) {
                  tab = await waitForNavigationStart(activeTabId, prevUrl, 400);
                }
                tab = await waitForTabReady(activeTabId, effectiveWaitUntil, waitTimeoutMs, {
                  ignoreHref: rawUrl !== prevUrl ? prevUrl : undefined,
                  denylist,
                });
              }
            } else if (tab.discarded) {
              await api.tabs.reload(activeTabId);
              if (effectiveWaitUntil !== 'none') {
                tab = await waitForTabReady(activeTabId, effectiveWaitUntil, waitTimeoutMs, { denylist });
              }
            } else if (tab.status !== 'complete' && effectiveWaitUntil !== 'none') {
              tab = await waitForTabReady(activeTabId, effectiveWaitUntil, waitTimeoutMs, { denylist });
            }
          }
        } else if (effectiveWaitUntil !== 'none') {
          tab = await waitForTabReady(activeTabId, effectiveWaitUntil, waitTimeoutMs, { denylist });
        }

        if (!blockedReason) {
          const currentTabUrl = tab?.url && tab.url !== 'about:blank' ? tab.url : '';
          finalUrl =
            effectiveWaitUntil === 'none' && hasUrl
              ? !openedNewTab && currentTabUrl === prevUrlForNone
                ? rawUrl
                : currentTabUrl || tab?.pendingUrl || rawUrl
              : currentTabUrl || tab?.pendingUrl || rawUrl;
          finalTitle = tab?.title || undefined;

          if (effectiveWaitUntil === 'none' && hasUrl && (!tab?.url || tab.url === 'about:blank')) {
            // New tab hasn't committed yet; rawUrl was already validated by validateAllowedHttpUrl().
            blockedReason = tab?.pendingUrl
              ? tabExclusionReason({ ...tab, url: tab.pendingUrl }, denylist)
              : null;
          } else {
            blockedReason =
              tabExclusionReason(tab, denylist) ??
              (tab?.pendingUrl ? tabExclusionReason({ ...tab, url: tab.pendingUrl }, denylist) : null);
          }
        }

        if (blockedReason) {
          taskOk = false;
          taskError = blockedReason;
        } else {
          if (actions.length > 0) {
            const interactRes = await interactTabUnlocked(activeTabId, { actions }, denylist);
            steps.push(...interactRes.steps);
            if (interactRes.finalUrl) finalUrl = interactRes.finalUrl;
            if (!interactRes.ok) {
              taskOk = false;
              taskError = interactRes.error || 'One or more interaction steps failed.';
            }
          }

          if (readAfter) {
            const readRes = await readTabRawUnlocked(activeTabId, {
              mode: readMode,
              maxChars,
              includeLinks: true,
              waitUntil: effectiveWaitUntil,
            });
            if (readRes.ok) {
              content = readRes.content;
              truncated = readRes.truncated;
              finalTitle = readRes.title || finalTitle;
              finalUrl = readRes.url || finalUrl;
            } else {
              taskOk = false;
              taskError = taskError ? `${taskError}; ${readRes.error}` : readRes.error;
            }
          }

          if (screenshotAfter) {
            const shotTab = (await api.tabs.get(activeTabId)) as BrowserTabLike;
            const alreadyWaitedComplete = actions.length === 0 && effectiveWaitUntil === 'complete';
            const shotRes = await screenshotTabUnlocked(
              activeTabId,
              shotTab,
              { quality: 65, includeCursor: true },
              denylist,
              { forceNonIntrusive: true, skipLoadWait: alreadyWaitedComplete, loadTimeoutMs: 6000 },
            );
            if (shotRes.ok) {
              screenshot = {
                ok: true,
                format: shotRes.format,
                quality: shotRes.quality,
                captureMethod: shotRes.captureMethod,
                byteLength: shotRes.byteLength,
                truncated: shotRes.truncated,
                dataUrlPreview: shotRes.dataUrlPreview,
              };
            } else {
              screenshot = { ok: false, error: shotRes.error };
              taskOk = false;
              taskError = taskError
                ? `${taskError}; ${shotRes.error || 'Screenshot failed.'}`
                : shotRes.error || 'Screenshot failed.';
            }
          }

          try {
            const latestTab = (await api.tabs.get(activeTabId)) as BrowserTabLike;
            if (latestTab?.url && latestTab.url !== 'about:blank') {
              if (!(effectiveWaitUntil === 'none' && hasUrl && !openedNewTab && latestTab.url === prevUrlForNone)) {
                finalUrl = latestTab.url;
              }
            } else if (latestTab?.pendingUrl) {
              finalUrl = latestTab.pendingUrl;
            }
            if (latestTab?.title) finalTitle = latestTab.title;
          } catch {
            // Tab may already have navigated or closed.
          }
        }
      } finally {
        if (closeAfter && allowClose && (callerTabId == null || activeTabId !== callerTabId)) {
          try {
            await detachCdpTab(activeTabId);
            await api.tabs.remove(activeTabId);
            closed = true;
          } catch {
            // Ignore close errors if tab is already closed.
          }
        }
      }

      const out: ParallelTaskResult = {
        ok: taskOk,
        name,
        tabId: activeTabId,
        url: finalUrl,
        steps,
      };
      if (finalTitle !== undefined) out.title = finalTitle;
      if (content !== undefined) {
        out.content = content;
        out.truncated = truncated;
      }
      if (screenshot !== undefined) out.screenshot = screenshot;
      if (closed) out.closed = true;
      if (taskError) out.error = taskError;
      return out;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      name,
      tabId: resolvedTabId,
      url: rawUrl,
      steps: [],
      error: message,
    };
  }
}

async function parallelRun(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const rawTasks = args.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return textResult('browser_parallel_run requires a non-empty "tasks" array (1 to 10 items).');
  }
  if (rawTasks.length > PARALLEL_MAX_TASKS) {
    return textResult(`browser_parallel_run accepts at most ${PARALLEL_MAX_TASKS} tasks per call.`);
  }

  const defaultWaitUntil = parseWaitUntil(args.waitUntil);

  const needsPageAccess = (rawTasks as ParallelTaskInput[]).some(
    t => (Array.isArray(t?.actions) && t.actions.length > 0) || t?.readAfter === true || t?.screenshotAfter === true,
  );
  if (needsPageAccess && !(await hasAllUrls())) {
    return textResult(NEED_PERMISSION_MSG);
  }

  const startedAt = Date.now();
  const results = await Promise.all(
    (rawTasks as ParallelTaskInput[]).map((task, idx) =>
      runSingleParallelTask(task, idx, denylist, callerTabId, defaultWaitUntil),
    ),
  );
  const succeeded = results.filter(r => r.ok).length;
  const failed = results.length - succeeded;

  return textResult(
    JSON.stringify(
      {
        ok: failed === 0,
        total: results.length,
        succeeded,
        failed,
        durationMs: Date.now() - startedAt,
        results,
      },
      null,
      2,
    ),
  );
}
