import {
  collectShadowRoots,
  isGeminiBusinessHost,
  isInsideGeminiBusinessUserMessage,
  querySelectorDeep,
} from '../utils/shadowDomTraversal';
import { registerSpaRouteListener } from '../render_prescript/src/provenance/spaNavigation';

export interface LiveSessionTelemetry {
  accountId: string;
  accountLabel: string;
  model: string;
  contextPercent: number;       // 0..100 (local estimate)
  estContextTokens: number;
  maxContextTokens: number;
  lastTokPerSec: number | null;
  lastTtftMs: number | null;
  isStreaming: boolean;
  rateLimitedMessage: string | null;
  sessionTurns: number;
}

export interface UsageEventRecord {
  id: string;
  ts: number;
  accountId: string;
  accountLabel: string;
  model: string;
  sessionId: string;
  estInTokens: number;
  estOutTokens: number;
  ttftMs: number | null;
  durationMs: number;
  tokPerSec: number | null;
  toolCalls: number;
  toolErrors: number;
  toolNames: string[];
  rateLimited: boolean;
  errorSnippet?: string;
}

export interface McpLatencyMetricSample {
  ts?: number;
  toolName: string;
  execMs?: number;
  insertMs?: number;
  submitMs?: number;
}

export interface McpLatencyMetricEntry {
  ts: number;
  toolName: string;
  execMs?: number;
  insertMs?: number;
  submitMs?: number;
}

export const MCP_LATENCY_METRICS_STORAGE_KEY = 'mcp_latency_metrics_v1';
const MAX_LATENCY_METRIC_ENTRIES = 40;
let latencyMetricWriteChain: Promise<void> = Promise.resolve();

function getBrowserApi(): any {
  return (globalThis as any).browser ?? (globalThis as any).chrome;
}

function sanitizeLatencyMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

/**
 * Persist a tool latency sample into the bounded ring buffer (`mcp_latency_metrics_v1`,
 * last 40 entries) in extension `storage.local`. Best-effort and never throws.
 */
export function recordMcpLatencyMetric(sample: McpLatencyMetricSample): Promise<void> {
  if (!sample || typeof sample !== 'object') {
    return Promise.resolve();
  }

  const ts = typeof sample.ts === 'number' && Number.isFinite(sample.ts) ? Math.round(sample.ts) : Date.now();
  const toolName =
    typeof sample.toolName === 'string' && sample.toolName.trim().length > 0
      ? sample.toolName.trim().slice(0, 120)
      : 'unknown';
  const execMs = sanitizeLatencyMs(sample.execMs);
  const insertMs = sanitizeLatencyMs(sample.insertMs);
  const submitMs = sanitizeLatencyMs(sample.submitMs);

  const entry: McpLatencyMetricEntry = {
    ts,
    toolName,
    ...(execMs !== undefined ? { execMs } : {}),
    ...(insertMs !== undefined ? { insertMs } : {}),
    ...(submitMs !== undefined ? { submitMs } : {}),
  };

  latencyMetricWriteChain = latencyMetricWriteChain
    .then(async () => {
      try {
        const browserApi = getBrowserApi();
        if (!browserApi?.storage?.local?.get || !browserApi?.storage?.local?.set) return;
        const stored = await browserApi.storage.local.get(MCP_LATENCY_METRICS_STORAGE_KEY);
        const existing = Array.isArray(stored?.[MCP_LATENCY_METRICS_STORAGE_KEY])
          ? (stored[MCP_LATENCY_METRICS_STORAGE_KEY] as McpLatencyMetricEntry[])
          : [];
        const next = [...existing, entry].slice(-MAX_LATENCY_METRIC_ENTRIES);
        await browserApi.storage.local.set({ [MCP_LATENCY_METRICS_STORAGE_KEY]: next });
      } catch {
        // best-effort telemetry: never throw or break automation flow
      }
    })
    .catch(() => undefined);

  return latencyMetricWriteChain;
}

interface ActiveTurnTracker {
  id: string;
  submittedAt: number;
  accountId: string;
  accountLabel: string;
  model: string;
  sessionId: string;
  estInTokens: number;
  baselineSummaryCount: number;
  baselineLastSummaryChars: number;
  firstTokenAt: number | null;
  lastGrowthAt: number;
  peakNewChars: number;
  sawStopButton: boolean;
  stopClearedAt: number | null;
  toolCalls: number;
  toolErrors: number;
  toolNames: string[];
  rateLimited: boolean;
  errorSnippet?: string;
  lastHeavyScanAt: number;
}

const CHARS_PER_TOKEN = 3.5;
const DEFAULT_MAX_CONTEXT_TOKENS = 1_000_000;
const ACTIVE_POLL_INTERVAL_MS = 450;
const ACTIVE_HEAVY_SCAN_INTERVAL_MS = 1000;
const IDLE_POLL_INTERVAL_MS = 5000;
const STOP_SETTLE_MS = 250;
const NO_STOP_IDLE_COMPLETE_MS = 1800;
const MAX_TURN_TIMEOUT_MS = 180_000;
const RATE_LIMIT_RE = /limit|quota|too many requests|try again later|giới hạn|hạn mức/i;
const RATE_LIMIT_SELECTOR = 'mwc-snackbar, .error-banner, [role="alert"]';
const MODEL_LABEL_SELECTOR = 'md-text-button#model-selector-menu-anchor .model-selector-label';
const MODEL_BUTTON_SELECTOR = 'md-text-button#model-selector-menu-anchor';
const ACCOUNT_TRIGGER_SELECTOR = 'button.account-trigger';
const ACCOUNT_BADGE_SUFFIX_RE = /\s*(?:\bBusiness\b|\bEnterprise\b)\s*$/i;
const STOP_BUTTON_SELECTOR = '.send-button.stop';
const COMPOSER_SELECTOR = 'div.ProseMirror[contenteditable="true"], div.ProseMirror';

const MODEL_CONTEXT_LIMITS: Array<{ pattern: RegExp; maxTokens: number }> = [
  { pattern: /gemini\s*4\s*(?:neon|hydrogen)/i, maxTokens: 1_000_000 },
  { pattern: /gemini\s*3(?:\.\d+)?\s*(?:pro|flash)/i, maxTokens: 1_000_000 },
  { pattern: /gemini\s*2\.5\s*(?:pro|flash)/i, maxTokens: 1_000_000 },
  { pattern: /flash|pro|auto/i, maxTokens: 1_000_000 },
];

const listeners = new Set<(state: LiveSessionTelemetry) => void>();

let running = false;
let activePollTimer: ReturnType<typeof setTimeout> | null = null;
let idlePollTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityChangeHandler: (() => void) | null = null;
let unsubSpaRoute: (() => void) | null = null;
let activeTurn: ActiveTurnTracker | null = null;
let lastConcreteSessionId: string | null = null;
let lastNotifiedAccountId: string | null = null;
let lastNotifiedAccountLabel: string | null = null;
let pendingToolEvents: Array<{ toolName: string; ok: boolean }> = [];

let state: LiveSessionTelemetry = {
  accountId: 'default',
  accountLabel: 'Current Account',
  model: 'Auto',
  contextPercent: 0,
  estContextTokens: 0,
  maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
  lastTokPerSec: null,
  lastTtftMs: null,
  isStreaming: false,
  rateLimitedMessage: null,
  sessionTurns: 0,
};

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined' && typeof location !== 'undefined';
}

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function estimateTokens(charCount: number): number {
  if (charCount <= 0) return 0;
  return Math.ceil(charCount / CHARS_PER_TOKEN);
}

function resolveMaxContextTokens(model: string): number {
  for (const entry of MODEL_CONTEXT_LIMITS) {
    if (entry.pattern.test(model)) {
      return entry.maxTokens;
    }
  }
  return DEFAULT_MAX_CONTEXT_TOKENS;
}

function computeContextPercent(estTokens: number, maxTokens: number): number {
  if (estTokens <= 0 || maxTokens <= 0) return 0;
  const raw = (estTokens / maxTokens) * 100;
  return Math.min(100, Math.max(0, Math.round(raw * 10) / 10));
}

function extractSessionIdFromLocation(): { sessionId: string; isConcrete: boolean } {
  if (!isBrowser()) return { sessionId: 'unknown', isConcrete: false };
  const pathname = location.pathname || '';
  const sessionMatch = /\/r\/session\/([^/?#]+)/i.exec(pathname);
  if (sessionMatch?.[1]) {
    return { sessionId: sessionMatch[1], isConcrete: true };
  }
  const cidMatch = /\/home\/cid\/([^/?#]+)/i.exec(pathname);
  if (cidMatch?.[1]) {
    return { sessionId: `cid:${cidMatch[1]}`, isConcrete: false };
  }
  return { sessionId: 'landing', isConcrete: false };
}

interface TickRoots {
  pageRoots: ParentNode[];
  conversation: HTMLElement | null;
  convRoots: ParentNode[] | null;
}

const DOCUMENT_FRAGMENT_NODE = 11;

function queryFirstInRoots<T extends Element = HTMLElement>(
  roots: readonly ParentNode[],
  selector: string,
): T | null {
  for (let i = 0; i < roots.length; i++) {
    try {
      const hit = roots[i].querySelector<T>(selector);
      if (hit) return hit;
    } catch {
      return null;
    }
  }
  return null;
}

function queryAllInRoots<T extends Element = HTMLElement>(
  roots: readonly ParentNode[],
  selector: string,
): T[] {
  const out: T[] = [];
  const seen = new Set<Element>();
  for (let i = 0; i < roots.length; i++) {
    try {
      const matches = roots[i].querySelectorAll<T>(selector);
      for (let j = 0; j < matches.length; j++) {
        const m = matches[j];
        if (!seen.has(m)) {
          seen.add(m);
          out.push(m);
        }
      }
    } catch {
      return out;
    }
  }
  return out;
}

function isNodeInsideContainer(node: Node, container: Element): boolean {
  let cur: Node | null = node;
  let guard = 0;
  while (cur && guard < 64) {
    guard++;
    if (cur === container) return true;
    if (cur.nodeType === DOCUMENT_FRAGMENT_NODE && 'host' in cur) {
      cur = (cur as ShadowRoot).host;
    } else {
      cur = cur.parentNode;
    }
  }
  return false;
}

function filterRootsInside(roots: readonly ParentNode[], container: Element): ParentNode[] {
  const out: ParentNode[] = [];
  if (!container.shadowRoot) {
    out.push(container);
  }
  const docRoot = typeof document !== 'undefined' ? (document as unknown as ParentNode) : null;
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (r === docRoot) continue;
    if (isNodeInsideContainer(r as unknown as Node, container)) {
      out.push(r);
    }
  }
  return out.length > 0 ? out : collectShadowRoots(container.shadowRoot ?? container);
}

function captureTickRoots(): TickRoots {
  const pageRoots = collectShadowRoots();
  const conversation = queryFirstInRoots<HTMLElement>(pageRoots, 'ucs-conversation');
  return { pageRoots, conversation, convRoots: null };
}

function getConversationRoots(tick: TickRoots): ParentNode[] {
  if (tick.convRoots) return tick.convRoots;
  if (!tick.conversation) return [];
  tick.convRoots = filterRootsInside(tick.pageRoots, tick.conversation);
  return tick.convRoots;
}

function readAccountTriggerLabel(roots?: readonly ParentNode[]): string {
  const trigger = roots
    ? queryFirstInRoots<HTMLElement>(roots, ACCOUNT_TRIGGER_SELECTOR)
    : querySelectorDeep<HTMLElement>(ACCOUNT_TRIGGER_SELECTOR);
  if (!trigger) return '';

  const ariaLabel = (trigger.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  if (ariaLabel) {
    return ariaLabel;
  }

  const rawText = (trigger.textContent || '').replace(/\s+/g, ' ').trim();
  return rawText.replace(ACCOUNT_BADGE_SUFFIX_RE, '').trim();
}

export function detectActiveAccount(roots?: readonly ParentNode[]): { accountId: string; accountLabel: string } {
  if (!isBrowser()) {
    return { accountId: 'default', accountLabel: 'Current Account' };
  }

  let csesidx = '';
  try {
    csesidx = (new URLSearchParams(location.search || '').get('csesidx') || '').trim();
  } catch {
    csesidx = '';
  }

  const cleanLabel = readAccountTriggerLabel(roots);
  const accountId = csesidx
    ? `csesidx:${csesidx}`
    : cleanLabel
      ? `name:${cleanLabel.toLowerCase()}`
      : 'default';
  const accountLabel = cleanLabel || (csesidx ? `Account #${csesidx}` : 'Current Account');

  return { accountId, accountLabel };
}

function sendActiveAccount(accountId: string, accountLabel: string): void {
  try {
    const browserApi = getBrowserApi();
    if (browserApi?.runtime?.id && browserApi?.runtime?.sendMessage) {
      const maybePromise = browserApi.runtime.sendMessage({
        type: 'mcp:usage-set-active-account',
        accountId,
        accountLabel,
      });
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        (maybePromise as Promise<unknown>).catch(() => undefined);
      }
    }
  } catch {
    // ignore invalidated extension context
  }
}

function syncActiveAccount(
  _forceInitialNotify = false,
  roots?: readonly ParentNode[],
): { accountId: string; accountLabel: string } {
  const detected = detectActiveAccount(roots);
  const changed = detected.accountId !== state.accountId || detected.accountLabel !== state.accountLabel;
  const needsNotify =
    detected.accountId !== lastNotifiedAccountId || detected.accountLabel !== lastNotifiedAccountLabel;

  if (changed) {
    updateState({
      accountId: detected.accountId,
      accountLabel: detected.accountLabel,
    });
  }

  // Only push a concrete account identity to background so an early document_idle
  // boot before ?csesidx= / button.account-trigger settles never clobbers activeAccountId.
  if (needsNotify && detected.accountId !== 'default') {
    lastNotifiedAccountId = detected.accountId;
    lastNotifiedAccountLabel = detected.accountLabel;
    sendActiveAccount(detected.accountId, detected.accountLabel);
  }

  return detected;
}

function detectActiveModel(roots?: readonly ParentNode[]): string {
  if (!isBrowser()) return 'Auto';
  const labelEl = roots
    ? queryFirstInRoots<HTMLElement>(roots, MODEL_LABEL_SELECTOR)
    : querySelectorDeep<HTMLElement>(MODEL_LABEL_SELECTOR);
  const labelText = labelEl?.textContent?.replace(/\s+/g, ' ').trim();
  if (labelText) return labelText;

  const btnEl = roots
    ? queryFirstInRoots<HTMLElement>(roots, MODEL_BUTTON_SELECTOR)
    : querySelectorDeep<HTMLElement>(MODEL_BUTTON_SELECTOR);
  if (btnEl) {
    const innerLabel = btnEl.shadowRoot?.querySelector<HTMLElement>('.model-selector-label, .label');
    const innerText = innerLabel?.textContent?.replace(/\s+/g, ' ').trim();
    if (innerText) return innerText;
    const raw = btnEl.textContent?.replace(/arrow_drop_down|expand_more|keyboard_arrow_down/gi, '').replace(/\s+/g, ' ').trim();
    if (raw) return raw;
  }
  return state.model || 'Auto';
}

function readFastMarkdownText(el: Element): string {
  // Prefer Lit's native div.markdown-document inside ShadowRoot so we exclude any
  // extension-injected .mcp-result-mount pills from token counting.
  const sr = (el as HTMLElement).shadowRoot;
  if (sr) {
    const docEl = sr.querySelector('div.markdown-document');
    if (docEl) return docEl.textContent ?? '';
  }
  const lightDoc = el.querySelector('div.markdown-document');
  if (lightDoc) return lightDoc.textContent ?? '';
  return el.textContent ?? '';
}

function measureConversationContext(tick: TickRoots): { estContextTokens: number; turnCount: number } {
  if (!isBrowser() || !tick.conversation) return { estContextTokens: 0, turnCount: 0 };
  const convRoots = getConversationRoots(tick);
  const markdownBlocks = queryAllInRoots(convRoots, 'ucs-fast-markdown');
  let totalChars = 0;
  for (const block of markdownBlocks) {
    totalChars += readFastMarkdownText(block).length;
  }
  const turnCount = queryAllInRoots(convRoots, '.question-block').length;
  return {
    estContextTokens: estimateTokens(totalChars),
    turnCount,
  };
}

function measureDraftInputTokens(roots?: readonly ParentNode[]): number {
  if (!isBrowser()) return 0;
  const editor = roots
    ? queryFirstInRoots<HTMLElement>(roots, COMPOSER_SELECTOR)
    : querySelectorDeep<HTMLElement>(COMPOSER_SELECTOR);
  if (!editor) return 0;
  const raw = typeof editor.innerText === 'string' ? editor.innerText : (editor.textContent ?? '');
  const trimmed = raw.replace(/\u200B/g, '').trim();
  return estimateTokens(trimmed.length);
}

function getLatestAssistantSummarySnapshot(tick: TickRoots): { count: number; lastChars: number } {
  if (!isBrowser()) return { count: 0, lastChars: 0 };
  const searchRoots = tick.conversation ? getConversationRoots(tick) : tick.pageRoots;
  const summaries = queryAllInRoots<HTMLElement>(searchRoots, 'ucs-summary');
  if (summaries.length > 0) {
    const last = summaries[summaries.length - 1];
    const summaryRoots = filterRootsInside(searchRoots, last);
    const mdBlocks = queryAllInRoots(summaryRoots, 'ucs-fast-markdown');
    let chars = 0;
    if (mdBlocks.length > 0) {
      for (const md of mdBlocks) {
        chars += readFastMarkdownText(md).length;
      }
    } else {
      chars = (last.textContent ?? '').trim().length;
    }
    return { count: summaries.length, lastChars: chars };
  }

  // Fallback: assistant-side ucs-fast-markdown blocks inside ucs-conversation
  if (!tick.conversation) return { count: 0, lastChars: 0 };
  const convRoots = getConversationRoots(tick);
  const assistantBlocks = queryAllInRoots(convRoots, 'ucs-fast-markdown').filter(
    el => !isInsideGeminiBusinessUserMessage(el),
  );
  if (assistantBlocks.length === 0) return { count: 0, lastChars: 0 };
  const lastBlock = assistantBlocks[assistantBlocks.length - 1];
  return {
    count: assistantBlocks.length,
    lastChars: readFastMarkdownText(lastBlock).length,
  };
}

function isStopButtonPresent(roots?: readonly ParentNode[]): boolean {
  if (!isBrowser()) return false;
  return Boolean(
    roots ? queryFirstInRoots(roots, STOP_BUTTON_SELECTOR) : querySelectorDeep(STOP_BUTTON_SELECTOR),
  );
}

function scanRateLimitBanner(roots?: readonly ParentNode[]): string | null {
  if (!isBrowser()) return null;
  const candidates = roots
    ? queryAllInRoots<HTMLElement>(roots, RATE_LIMIT_SELECTOR)
    : queryAllInRoots<HTMLElement>(collectShadowRoots(), RATE_LIMIT_SELECTOR);
  for (const el of candidates) {
    if (!el.isConnected) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 4) continue;
    if (RATE_LIMIT_RE.test(text)) {
      return text.slice(0, 240);
    }
  }
  return null;
}

function notifySubscribers(): void {
  const snapshot: LiveSessionTelemetry = { ...state };
  for (const cb of listeners) {
    try {
      cb(snapshot);
    } catch {
      // isolate subscriber errors
    }
  }
}

function updateState(patch: Partial<LiveSessionTelemetry>): void {
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof LiveSessionTelemetry>) {
    if (state[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  state = { ...state, ...patch };
  notifySubscribers();
}

function checkSessionSwitch(): void {
  const { sessionId, isConcrete } = extractSessionIdFromLocation();
  if (isConcrete) {
    if (lastConcreteSessionId && lastConcreteSessionId !== sessionId) {
      // Switched to a different concrete conversation session; clear transient turn metrics
      activeTurn = null;
      stopActivePoll();
      pendingToolEvents = [];
      updateState({
        lastTokPerSec: null,
        lastTtftMs: null,
        isStreaming: false,
        rateLimitedMessage: null,
      });
      scheduleIdlePoll();
    }
    lastConcreteSessionId = sessionId;
  } else if (lastConcreteSessionId) {
    // Returned to new-chat landing from an existing concrete session
    lastConcreteSessionId = null;
    activeTurn = null;
    stopActivePoll();
    pendingToolEvents = [];
    updateState({
      contextPercent: 0,
      estContextTokens: 0,
      lastTokPerSec: null,
      lastTtftMs: null,
      isStreaming: false,
      rateLimitedMessage: null,
      sessionTurns: 0,
    });
    scheduleIdlePoll();
  }
}

function refreshIdleSnapshot(): void {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (isPageHidden() && activeTurn === null) return;
  checkSessionSwitch();

  // Single-pass root collection shared across all idle telemetry scans for this tick.
  const tick = captureTickRoots();
  syncActiveAccount(false, tick.pageRoots);

  const model = detectActiveModel(tick.pageRoots);
  const maxContextTokens = resolveMaxContextTokens(model);
  const { estContextTokens, turnCount } = measureConversationContext(tick);
  const contextPercent = computeContextPercent(estContextTokens, maxContextTokens);
  const stopVisible = isStopButtonPresent(tick.pageRoots);
  const rateLimitBanner = scanRateLimitBanner(tick.pageRoots);

  updateState({
    model,
    estContextTokens,
    maxContextTokens,
    contextPercent,
    isStreaming: Boolean(activeTurn) || stopVisible,
    sessionTurns: turnCount,
    ...(rateLimitBanner ? { rateLimitedMessage: rateLimitBanner } : {}),
  });
}

function sendUsageEvent(event: UsageEventRecord): void {
  try {
    const browserApi = getBrowserApi();
    if (browserApi?.runtime?.id && browserApi?.runtime?.sendMessage) {
      const maybePromise = browserApi.runtime.sendMessage({ type: 'mcp:usage-record', event });
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        (maybePromise as Promise<unknown>).catch(() => undefined);
      }
    }
  } catch {
    // ignore invalidated extension context
  }
}

function stopActivePoll(): void {
  if (activePollTimer !== null) {
    clearTimeout(activePollTimer);
    activePollTimer = null;
  }
}

function stopIdlePoll(): void {
  if (idlePollTimer !== null) {
    clearTimeout(idlePollTimer);
    idlePollTimer = null;
  }
}

function scheduleActivePoll(): void {
  stopActivePoll();
  if (!running || activeTurn === null) return;
  activePollTimer = setTimeout(() => {
    activePollTimer = null;
    pollActiveTurn();
  }, ACTIVE_POLL_INTERVAL_MS);
}

function scheduleIdlePoll(): void {
  stopIdlePoll();
  if (!running || activeTurn !== null || isPageHidden()) return;
  idlePollTimer = setTimeout(() => {
    idlePollTimer = null;
    if (!running || activeTurn !== null || isPageHidden()) return;
    refreshIdleSnapshot();
    scheduleIdlePoll();
  }, IDLE_POLL_INTERVAL_MS);
}

function finalizeActiveTurn(completedAt: number, existingTick?: TickRoots): void {
  const turn = activeTurn;
  if (!turn) return;
  activeTurn = null;
  stopActivePoll();

  const tick = existingTick ?? captureTickRoots();
  const durationMs = Math.max(1, completedAt - turn.submittedAt);
  const estOutTokens = estimateTokens(turn.peakNewChars);
  const ttftMs = turn.firstTokenAt !== null ? Math.max(1, turn.firstTokenAt - turn.submittedAt) : null;

  let tokPerSec: number | null = null;
  if (estOutTokens > 0) {
    const genMs = turn.firstTokenAt !== null ? Math.max(100, completedAt - turn.firstTokenAt) : durationMs;
    tokPerSec = Math.round((estOutTokens / (genMs / 1000)) * 10) / 10;
  }

  const latestModel = detectActiveModel(tick.pageRoots) || turn.model;
  const maxContextTokens = resolveMaxContextTokens(latestModel);
  const { estContextTokens, turnCount } = measureConversationContext(tick);
  const contextPercent = computeContextPercent(estContextTokens, maxContextTokens);
  const { sessionId } = extractSessionIdFromLocation();
  const detectedAccount = syncActiveAccount(false, tick.pageRoots);
  const accountId = detectedAccount.accountId !== 'default' ? detectedAccount.accountId : turn.accountId;
  const accountLabel =
    detectedAccount.accountId !== 'default' && detectedAccount.accountLabel !== 'Current Account'
      ? detectedAccount.accountLabel
      : turn.accountLabel;

  const record: UsageEventRecord = {
    id: turn.id,
    ts: completedAt,
    accountId,
    accountLabel,
    model: latestModel,
    sessionId: sessionId !== 'landing' ? sessionId : turn.sessionId,
    estInTokens: turn.estInTokens,
    estOutTokens,
    ttftMs,
    durationMs,
    tokPerSec,
    toolCalls: turn.toolCalls,
    toolErrors: turn.toolErrors,
    toolNames: turn.toolNames,
    rateLimited: turn.rateLimited,
    ...(turn.errorSnippet ? { errorSnippet: turn.errorSnippet } : {}),
  };

  sendUsageEvent(record);

  updateState({
    model: latestModel,
    estContextTokens,
    maxContextTokens,
    contextPercent,
    lastTokPerSec: tokPerSec ?? state.lastTokPerSec,
    lastTtftMs: ttftMs ?? state.lastTtftMs,
    isStreaming: false,
    rateLimitedMessage: turn.rateLimited ? (turn.errorSnippet ?? state.rateLimitedMessage) : null,
    sessionTurns: Math.max(turnCount, state.sessionTurns + (estOutTokens > 0 || turn.rateLimited ? 1 : 0)),
  });

  scheduleIdlePoll();
}

function pollActiveTurn(): void {
  if (!activeTurn || !isBrowser() || !isGeminiBusinessHost()) {
    stopActivePoll();
    return;
  }

  // Single-pass root snapshot shared across every scan in this 450ms streaming tick.
  const tick = captureTickRoots();
  const now = Date.now();
  const stopVisible = isStopButtonPresent(tick.pageRoots);
  if (stopVisible) {
    activeTurn.sawStopButton = true;
    activeTurn.stopClearedAt = null;
  } else if (activeTurn.sawStopButton && activeTurn.stopClearedAt === null) {
    activeTurn.stopClearedAt = now;
  }

  const summary = getLatestAssistantSummarySnapshot(tick);
  const newChars =
    summary.count > activeTurn.baselineSummaryCount
      ? summary.lastChars
      : Math.max(0, summary.lastChars - activeTurn.baselineLastSummaryChars);

  if (newChars > activeTurn.peakNewChars) {
    if (activeTurn.firstTokenAt === null) {
      activeTurn.firstTokenAt = now;
    }
    activeTurn.peakNewChars = newChars;
    activeTurn.lastGrowthAt = now;
  }

  const shouldRunHeavyScan =
    activeTurn.lastHeavyScanAt === 0 || now - activeTurn.lastHeavyScanAt >= ACTIVE_HEAVY_SCAN_INTERVAL_MS || !stopVisible;

  let banner: string | null = null;
  if (shouldRunHeavyScan) {
    activeTurn.lastHeavyScanAt = now;
    banner = scanRateLimitBanner(tick.pageRoots);
    if (banner) {
      activeTurn.rateLimited = true;
      activeTurn.errorSnippet = banner;
    }
  }

  // Update live streaming preview metrics
  const liveEstOut = estimateTokens(activeTurn.peakNewChars);
  const liveTtftMs =
    activeTurn.firstTokenAt !== null ? Math.max(1, activeTurn.firstTokenAt - activeTurn.submittedAt) : state.lastTtftMs;
  let liveTokPerSec = state.lastTokPerSec;
  if (liveEstOut > 0 && activeTurn.firstTokenAt !== null) {
    const genSec = Math.max(0.15, (now - activeTurn.firstTokenAt) / 1000);
    liveTokPerSec = Math.round((liveEstOut / genSec) * 10) / 10;
  }

  if (shouldRunHeavyScan) {
    const model = detectActiveModel(tick.pageRoots) || activeTurn.model;
    const maxContextTokens = resolveMaxContextTokens(model);
    const { estContextTokens, turnCount } = measureConversationContext(tick);
    const contextPercent = computeContextPercent(estContextTokens, maxContextTokens);

    updateState({
      model,
      estContextTokens,
      maxContextTokens,
      contextPercent,
      lastTtftMs: liveTtftMs,
      lastTokPerSec: liveTokPerSec,
      isStreaming: true,
      sessionTurns: Math.max(turnCount, state.sessionTurns),
      ...(banner ? { rateLimitedMessage: banner } : {}),
    });
  } else {
    updateState({
      lastTtftMs: liveTtftMs,
      lastTokPerSec: liveTokPerSec,
      isStreaming: true,
    });
  }

  // Determine completion
  const stopSettled =
    !stopVisible &&
    activeTurn.sawStopButton &&
    activeTurn.stopClearedAt !== null &&
    now - activeTurn.stopClearedAt >= STOP_SETTLE_MS;
  const grewWithoutStop =
    !stopVisible &&
    !activeTurn.sawStopButton &&
    activeTurn.firstTokenAt !== null &&
    now - activeTurn.lastGrowthAt >= NO_STOP_IDLE_COMPLETE_MS;
  const rateLimitSettled = !stopVisible && activeTurn.rateLimited && now - activeTurn.submittedAt >= 600;
  const timedOut = now - activeTurn.submittedAt >= MAX_TURN_TIMEOUT_MS;

  if (stopSettled || grewWithoutStop || rateLimitSettled || timedOut) {
    finalizeActiveTurn(now, tick);
    return;
  }

  scheduleActivePoll();
}

export function getLiveSessionTelemetry(): LiveSessionTelemetry {
  return { ...state };
}

export function subscribeLiveTelemetry(cb: (telemetry: LiveSessionTelemetry) => void): () => void {
  listeners.add(cb);
  try {
    cb({ ...state });
  } catch {
    // ignore subscriber init error
  }
  return () => {
    listeners.delete(cb);
  };
}

export function startGeTelemetry(): void {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (running) return;
  running = true;

  const { sessionId, isConcrete } = extractSessionIdFromLocation();
  lastConcreteSessionId = isConcrete ? sessionId : null;

  if (!isPageHidden()) {
    syncActiveAccount(true);
    refreshIdleSnapshot();
    scheduleIdlePoll();
  }

  if (!visibilityChangeHandler && typeof document.addEventListener === 'function') {
    visibilityChangeHandler = () => {
      if (!running) return;
      if (document.visibilityState === 'hidden') {
        if (activeTurn === null) {
          stopIdlePoll();
        }
      } else if (document.visibilityState === 'visible') {
        if (activeTurn === null) {
          refreshIdleSnapshot();
          scheduleIdlePoll();
        }
      }
    };
    document.addEventListener('visibilitychange', visibilityChangeHandler);
  }

  if (!unsubSpaRoute) {
    unsubSpaRoute = registerSpaRouteListener(() => {
      if (!running) return;
      checkSessionSwitch();
      if (!isPageHidden() || activeTurn !== null) {
        syncActiveAccount(false);
      }
    });
  }
}

export function stopGeTelemetry(): void {
  running = false;
  stopActivePoll();
  stopIdlePoll();
  if (visibilityChangeHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', visibilityChangeHandler);
    visibilityChangeHandler = null;
  }
  if (unsubSpaRoute) {
    unsubSpaRoute();
    unsubSpaRoute = null;
  }
  activeTurn = null;
  lastNotifiedAccountId = null;
  lastNotifiedAccountLabel = null;
  pendingToolEvents = [];
}

export function noteGeTurnSubmitted(): void {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (!running) {
    startGeTelemetry();
  }

  // If a prior turn tracker never finished, finalize it before starting the new turn
  if (activeTurn) {
    finalizeActiveTurn(Date.now());
  }

  const tick = captureTickRoots();
  const now = Date.now();
  const { accountId, accountLabel } = syncActiveAccount(false, tick.pageRoots);
  const model = detectActiveModel(tick.pageRoots);
  const { sessionId } = extractSessionIdFromLocation();
  const estInTokens = measureDraftInputTokens(tick.pageRoots);
  const summary = getLatestAssistantSummarySnapshot(tick);

  const drainedTools = pendingToolEvents.splice(0);
  const toolNames: string[] = [];
  let toolErrors = 0;
  for (const item of drainedTools) {
    if (item.toolName && !toolNames.includes(item.toolName) && toolNames.length < 30) {
      toolNames.push(item.toolName);
    }
    if (!item.ok) toolErrors++;
  }

  activeTurn = {
    id: `ge-${now}-${Math.random().toString(36).slice(2, 8)}`,
    submittedAt: now,
    accountId,
    accountLabel,
    model,
    sessionId,
    estInTokens,
    baselineSummaryCount: summary.count,
    baselineLastSummaryChars: summary.lastChars,
    firstTokenAt: null,
    lastGrowthAt: now,
    peakNewChars: 0,
    sawStopButton: isStopButtonPresent(tick.pageRoots),
    stopClearedAt: null,
    toolCalls: drainedTools.length,
    toolErrors,
    toolNames,
    rateLimited: false,
    lastHeavyScanAt: 0,
  };

  updateState({
    model,
    maxContextTokens: resolveMaxContextTokens(model),
    isStreaming: true,
    rateLimitedMessage: null,
  });

  stopIdlePoll();
  scheduleActivePoll();
}

export function noteGeToolResult(toolName: string, ok: boolean): void {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  const cleanName = (toolName || '').trim();
  if (!cleanName) return;

  if (activeTurn) {
    activeTurn.toolCalls += 1;
    if (!ok) activeTurn.toolErrors += 1;
    if (!activeTurn.toolNames.includes(cleanName) && activeTurn.toolNames.length < 30) {
      activeTurn.toolNames.push(cleanName);
    }
    return;
  }

  // Between assistant response end and follow-up result submission: queue for the next turn
  pendingToolEvents.push({ toolName: cleanName, ok });
  if (pendingToolEvents.length > 50) {
    pendingToolEvents.shift();
  }
}
