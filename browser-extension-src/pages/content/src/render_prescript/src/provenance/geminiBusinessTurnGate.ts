import {
  isGeminiBusinessHost,
  querySelectorAllDeep,
  querySelectorDeep,
} from '../../../utils/shadowDomTraversal';
import {
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasExplicitNavRouteChange,
} from './spaNavigation';

/**
 * Safe Turn Gate for Google Gemini Enterprise (`business.gemini.google`).
 *
 * Verified live URL structure:
 * - New chat landing: `/home/cid/<cid>` (no `/r/session/`)
 * - Concrete session: `/home/cid/<cid>/r/session/<sessionId>`
 *
 * Prevents historical tool cards from auto-executing on page load / F5 / chat switches
 * when Auto Execute is ON, while preserving first-turn landing -> session URL continuity
 * so tool results return cleanly to the same conversation.
 */

const STOP_BUTTON_SELECTOR = '.send-button.stop';
const COMPOSER_SELECTOR = 'div.ProseMirror[contenteditable="true"], div.ProseMirror';
const CONVERSATION_SELECTOR = 'ucs-conversation';
const BLOCK_SNAPSHOT_SELECTOR = 'pre, ucs-code-block, .function-block';
const ACTIVE_TYPING_GRACE_MS = 2500;

interface LandingOrigin {
  path: string;
  rawPath: string;
  generation: number;
}

interface AcceptedMigration {
  fromPath: string;
  toPath: string;
  fromRawPath: string;
  toRawPath: string;
  generation: number;
}

let initialized = false;
let currentPath = '';
let currentRawPath = '';
let sessionGeneration = 0;
let armedGeneration: number | null = null;
let historicalBlocks = new WeakSet<Element>();
let liveBlocks = new WeakSet<Element>();
let blockGenerations = new WeakMap<Element, number>();
let landingOrigin: LandingOrigin | null = null;
let acceptedMigration: AcceptedMigration | null = null;
let unsubSpaRoute: (() => void) | null = null;
let lastUserTypingAt = 0;
let userTypingListenerAttached = false;

const isBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof document !== 'undefined' && typeof location !== 'undefined';

export const normalizeGeminiBusinessPath = (path: string): string => {
  const clean = (path.split(/[?#]/)[0] || '/').replace(/\/+$/, '');
  return clean || '/';
};

const extractCid = (path: string): string | null => {
  const match = /^\/home\/cid\/([^/]+)(?:\/|$)/i.exec(normalizeGeminiBusinessPath(path));
  return match ? match[1] : null;
};

/** True for new-chat landing routes (`/home/cid/<cid>`, `/home`, or `/`). */
export const isGeminiBusinessNewChatPath = (pathname: string): boolean => {
  const norm = normalizeGeminiBusinessPath(pathname);
  return /^\/home\/cid\/[^/]+$/i.test(norm) || norm === '/' || norm === '/home';
};

/** True for concrete conversation session routes (`/home/cid/<cid>/r/session/<sessionId>`). */
export const isGeminiBusinessSessionPath = (pathname: string): boolean => {
  const norm = normalizeGeminiBusinessPath(pathname);
  return /^\/home\/cid\/[^/]+\/r\/session\/[^/]+$/i.test(norm);
};

const isCompatibleCidMigration = (fromPath: string, toPath: string): boolean => {
  const fromCid = extractCid(fromPath);
  const toCid = extractCid(toPath);
  if (!fromCid) return Boolean(toCid);
  return fromCid === toCid;
};

const getLivePathWithSearch = (): string => (isBrowser() ? `${location.pathname}${location.search}` : '');

const getAssociatedBlockNodes = (el: Element | null | undefined): Element[] => {
  if (!el) return [];
  const nodes: Element[] = [el];
  const maybeCard = el as HTMLElement & { _mcpSource?: Element };
  if (maybeCard._mcpSource && maybeCard._mcpSource !== el) {
    nodes.push(maybeCard._mcpSource);
    const sourceParent = maybeCard._mcpSource.parentElement;
    if (sourceParent?.tagName === 'UCS-CODE-BLOCK') {
      nodes.push(sourceParent);
    }
  }
  const parent = el.parentElement;
  if (parent?.tagName === 'UCS-CODE-BLOCK') {
    nodes.push(parent);
  }
  if (el.tagName === 'UCS-CODE-BLOCK') {
    const pre = el.querySelector('pre');
    if (pre) nodes.push(pre);
  }
  return nodes;
};

const snapshotExistingBlocksAsHistorical = (): void => {
  if (!isBrowser()) return;
  const conversation = querySelectorDeep<HTMLElement>(CONVERSATION_SELECTOR);
  const searchRoot: ParentNode = conversation?.shadowRoot ?? conversation ?? document;
  const blocks = querySelectorAllDeep(BLOCK_SNAPSHOT_SELECTOR, searchRoot);
  for (const el of blocks) {
    for (const node of getAssociatedBlockNodes(el)) {
      historicalBlocks.add(node);
    }
  }
};

const invalidateTurnAndAdvanceSession = (): void => {
  armedGeneration = null;
  landingOrigin = null;
  acceptedMigration = null;
  sessionGeneration++;
  snapshotExistingBlocksAsHistorical();
};

const syncCurrentRoute = (): void => {
  if (!isBrowser()) return;
  currentPath = normalizeGeminiBusinessPath(location.pathname);
  currentRawPath = getLivePathWithSearch();
};

const syncGeminiBusinessRoute = (): void => {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (!currentPath) {
    syncCurrentRoute();
    return;
  }

  const nextPath = normalizeGeminiBusinessPath(location.pathname);
  const nextRawPath = getLivePathWithSearch();

  if (nextPath === currentPath) {
    currentRawPath = nextRawPath;
    return;
  }

  const fromPath = currentPath;
  const fromRawPath = currentRawPath;

  const canMigrateFirstTurn =
    !acceptedMigration &&
    landingOrigin !== null &&
    landingOrigin.path === fromPath &&
    landingOrigin.generation === sessionGeneration &&
    isGeminiBusinessNewChatPath(fromPath) &&
    isGeminiBusinessSessionPath(nextPath) &&
    isCompatibleCidMigration(fromPath, nextPath) &&
    !wasExplicitNavRouteChange(fromRawPath, nextRawPath);

  if (canMigrateFirstTurn) {
    acceptedMigration = {
      fromPath,
      toPath: nextPath,
      fromRawPath,
      toRawPath: nextRawPath,
      generation: sessionGeneration,
    };
    landingOrigin = null;
    currentPath = nextPath;
    currentRawPath = nextRawPath;
    return;
  }

  currentPath = nextPath;
  currentRawPath = nextRawPath;
  invalidateTurnAndAdvanceSession();
};

const handleDocumentComposerInput = (event: Event): void => {
  if (!event.isTrusted || !isGeminiBusinessHost()) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  const insideComposer = path.some(
    node => node instanceof HTMLElement && node.matches(COMPOSER_SELECTOR),
  );
  if (!insideComposer) return;

  if (event.type === 'keydown') {
    const ke = event as KeyboardEvent;
    // Plain Enter submits rather than drafts; modifier-only keys don't edit text
    if (
      ke.key === 'Enter' ||
      ke.key === 'Shift' ||
      ke.key === 'Control' ||
      ke.key === 'Alt' ||
      ke.key === 'Meta' ||
      ke.key === 'Escape' ||
      ke.key === 'Tab'
    ) {
      return;
    }
  }
  lastUserTypingAt = Date.now();
};

const attachUserTypingTracker = (): void => {
  if (!isBrowser() || userTypingListenerAttached) return;
  document.addEventListener('beforeinput', handleDocumentComposerInput, true);
  document.addEventListener('keydown', handleDocumentComposerInput, true);
  userTypingListenerAttached = true;
};

/**
 * Initialize the Gemini Business turn gate before initial block scanning.
 * Snapshots all pre-existing code blocks inside `ucs-conversation` as historical
 * so F5 reloads or opening existing chats never auto-execute old tool calls.
 */
export const initializeGeminiBusinessTurnGate = (): void => {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (initialized) {
    syncGeminiBusinessRoute();
    return;
  }

  initialized = true;
  syncCurrentRoute();
  snapshotExistingBlocksAsHistorical();
  attachUserTypingTracker();

  if (!unsubSpaRoute) {
    unsubSpaRoute = registerSpaRouteListener(() => syncGeminiBusinessRoute());
  }
};

/**
 * Record a genuine submission in the current Gemini Business conversation.
 * Freezes all existing blocks as historical first, then arms the current session
 * generation so newly streamed blocks from this turn may auto-execute.
 */
export const notifyGeminiBusinessSubmission = (): void => {
  if (!isBrowser() || !isGeminiBusinessHost()) return;
  if (!initialized) {
    initializeGeminiBusinessTurnGate();
  } else {
    syncGeminiBusinessRoute();
  }

  noteSubmissionGesture();
  snapshotExistingBlocksAsHistorical();
  lastUserTypingAt = 0;

  armedGeneration = sessionGeneration;
  if (isGeminiBusinessNewChatPath(currentPath)) {
    landingOrigin = {
      path: currentPath,
      rawPath: currentRawPath,
      generation: sessionGeneration,
    };
    acceptedMigration = null;
  }
};

/**
 * Observe a candidate tool block as the renderer encounters it.
 * Blocks seen before a real submission (or flagged as pre-existing incomplete) are
 * permanently classified as historical; blocks born in an armed submission generation
 * are marked live for that generation.
 */
export const observeGeminiBusinessBlock = (
  block: Element,
  _isComplete: boolean,
  isPreExistingIncomplete: boolean,
): void => {
  if (!isBrowser() || !isGeminiBusinessHost() || !block) return;
  if (!initialized) {
    initializeGeminiBusinessTurnGate();
  } else {
    syncGeminiBusinessRoute();
  }

  const nodes = getAssociatedBlockNodes(block);
  if (nodes.some(n => historicalBlocks.has(n))) {
    for (const n of nodes) historicalBlocks.add(n);
    return;
  }

  if (isPreExistingIncomplete || armedGeneration !== sessionGeneration) {
    for (const n of nodes) historicalBlocks.add(n);
    return;
  }

  for (const n of nodes) {
    if (!liveBlocks.has(n)) {
      liveBlocks.add(n);
      blockGenerations.set(n, sessionGeneration);
    }
  }
};

/**
 * True only when `block` was created after a genuine submission in the active
 * session generation and was never part of a historical snapshot.
 */
export const canGeminiBusinessAutoExecute = (block: Element | null): boolean => {
  if (!isGeminiBusinessHost()) return true;
  if (!block) return false;
  if (!initialized) {
    initializeGeminiBusinessTurnGate();
  } else {
    syncGeminiBusinessRoute();
  }

  if (armedGeneration !== sessionGeneration) {
    return false;
  }

  const nodes = getAssociatedBlockNodes(block);
  if (nodes.some(n => historicalBlocks.has(n))) {
    return false;
  }

  return nodes.some(n => liveBlocks.has(n) && blockGenerations.get(n) === sessionGeneration);
};

/**
 * True when auto-submit is safe on `business.gemini.google`:
 * - `.send-button.stop` is not currently visible (not streaming)
 * - user is not actively typing draft text inside `div.ProseMirror`
 */
export const canGeminiBusinessAutoSubmit = (): boolean => {
  if (!isBrowser() || !isGeminiBusinessHost()) return true;
  if (querySelectorDeep(STOP_BUTTON_SELECTOR)) {
    return false;
  }
  if (lastUserTypingAt > 0 && Date.now() - lastUserTypingAt < ACTIVE_TYPING_GRACE_MS) {
    return false;
  }
  const editor = querySelectorDeep<HTMLElement>(COMPOSER_SELECTOR);
  if (editor) {
    const text = (typeof editor.innerText === 'string' ? editor.innerText : (editor.textContent ?? ''))
      .replace(/\u200B/g, '')
      .trim();
    if (
      text.length > 0 &&
      !text.includes('<function_result') &&
      !text.includes('[SuperAssistant') &&
      !text.includes('[MCP SuperAssistant') &&
      !text.includes('[Swarm Worker')
    ) {
      return false;
    }
  }
  return true;
};

/** Stable per-conversation session generation for `conversationRoute.ts`. */
export const getGeminiBusinessTurnSessionId = (): number => {
  if (!isGeminiBusinessHost()) return 0;
  if (!initialized) {
    initializeGeminiBusinessTurnGate();
  } else {
    syncGeminiBusinessRoute();
  }
  return sessionGeneration;
};

/**
 * True only for the accepted first-turn migration from `/home/cid/<cid>` to
 * `/home/cid/<cid>/r/session/<sessionId>` within the live conversation.
 */
export const isGeminiBusinessFirstTurnMigrationAllowed = (fromPath: string, toPath: string): boolean => {
  if (!isGeminiBusinessHost()) return false;
  if (!initialized) {
    initializeGeminiBusinessTurnGate();
  } else {
    syncGeminiBusinessRoute();
  }

  const normFrom = normalizeGeminiBusinessPath(fromPath);
  const normTo = normalizeGeminiBusinessPath(toPath);

  if (acceptedMigration) {
    return acceptedMigration.fromPath === normFrom && acceptedMigration.toPath === normTo;
  }

  // Allow check right before sync observes the transition if landingOrigin is armed
  if (
    landingOrigin &&
    landingOrigin.path === normFrom &&
    landingOrigin.generation === sessionGeneration &&
    isGeminiBusinessNewChatPath(normFrom) &&
    isGeminiBusinessSessionPath(normTo) &&
    isCompatibleCidMigration(normFrom, normTo)
  ) {
    return true;
  }

  return false;
};

export const resetGeminiBusinessTurnGateForTests = (): void => {
  initialized = false;
  currentPath = '';
  currentRawPath = '';
  sessionGeneration++;
  armedGeneration = null;
  historicalBlocks = new WeakSet<Element>();
  liveBlocks = new WeakSet<Element>();
  blockGenerations = new WeakMap<Element, number>();
  landingOrigin = null;
  acceptedMigration = null;
  lastUserTypingAt = 0;
  if (unsubSpaRoute) {
    unsubSpaRoute();
    unsubSpaRoute = null;
  }
  resetSpaNavigationForTests();
};
