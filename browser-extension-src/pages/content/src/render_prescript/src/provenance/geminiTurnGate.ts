// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasUserInitiatedRouteChange,
} from "./spaNavigation";
import {
  analyzeJSONSegment,
  extractJSONParameters,
  splitJSONFunctionSegments,
} from "../parser/jsonFunctionParser";

const GEMINI_HOST = "gemini.google.com";

const SEND_HINT_RE =
  /^(?:send|submit)(?:[ -](?:message|prompt|button))?$|^(?:发送|傳送|送出)(?:消息|訊息|提示)?$|^提交$/i;
const STOP_OR_NON_SEND_RE =
  /stop|pause|停止|中止|暫停|暂停|mic|voice|attach|upload|tools?|model|menu|more/i;
const REGENERATE_CONTROL_RE =
  /\b(?:regenerate|redo|try again)\b|重新生成|重新產生|再试一次|再試一次/i;

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";

export const isGeminiHost = (): boolean => {
  if (!isBrowser()) return false;
  const host = location.hostname.toLowerCase();
  return host === GEMINI_HOST || host.endsWith(`.${GEMINI_HOST}`);
};

export interface GeminiTurnIdentity {
  sessionId: number;
  turnId: string;
}

interface GeminiAutoClaim {
  invocationId: string;
  logicalKey: string;
  kind: "automatic" | "manual";
  createdAt: number;
}

interface HistoricalResponseSnapshot {
  element: Element;
  containerIds: string[];
  precedingUserQueryText: string | null;
  callKeys: Set<string>;
}

interface LandingTurnOrigin {
  path: string;
  composer: Element | null;
  baselineResponses: WeakSet<Element>;
  turnElements: Set<Element>;
  modelResponses: Set<Element>;
}

interface MigratedTurnOrigin {
  fromPath: string;
  toPath: string;
  composer: Element | null;
  baselineResponses: WeakSet<Element>;
  turnElements: Set<Element>;
  modelResponses: Set<Element>;
}

let initialized = false;
let currentPath = "";
let armed = false;
let sessionGeneration = 0;
let turnSequence = 0;
let invocationSequence = 0;
let activeSubmissionTurnId: string | null = null;
let activeSubmissionObserved = false;
let activeTurnModelResponse: Element | null = null;
let activeTurnCompletedSources = new Set<HTMLElement>();
let activeTurnSawStopClear = false;
let liveCompletedSources = new Set<HTMLElement>();
let geminiGateDomObserver: MutationObserver | null = null;
let pendingRegenPreObserver: MutationObserver | null = null;
const deferredTurnListeners = new Set<() => void>();
let baselineUserQueryCount = 0;
let baselineResponseCount = 0;
let answeredUserQueries = new WeakSet<Element>();
let answeredUserQueryTexts = new Set<string>();
let historicalTurnContainers = new WeakSet<Element>();
let historicalTurnContainerIds = new Set<string>();
let historicalResponseSnapshots: HistoricalResponseSnapshot[] = [];
let submissionBaselineResponses = new WeakSet<Element>();
let historicalResponses = new WeakSet<Element>();
let historicalBlocks = new WeakSet<Element>();
let liveStreamingBlocks = new WeakSet<Element>();
let liveStreamingResponses = new WeakSet<Element>();
let responseTurnIds = new WeakMap<Element, string>();
let blockTurnIds = new WeakMap<Element, string>();
const autoClaims = new Map<string, GeminiAutoClaim>();
let landingOrigin: LandingTurnOrigin | null = null;
let migratedTurnOrigin: MigratedTurnOrigin | null = null;
let unsubSpaRoute: (() => void) | null = null;

export const isGeminiNewChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/?(?:\?.*)?$/i.test(path);
export const isGeminiConcreteChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/[^/?#]+/i.test(path);

const getGeminiUserPrefix = (path: string): string => {
  const match = /^\/u\/(\d+)(?:\/|$)/i.exec(path);
  return match ? match[1] : "";
};

const isSameGeminiLandingToConcrete = (fromPath: string, toPath: string): boolean =>
  getGeminiUserPrefix(fromPath) === getGeminiUserPrefix(toPath) &&
  isGeminiNewChatPath(fromPath) &&
  isGeminiConcreteChatPath(toPath);

const snapshotExistingDomAsHistorical = (): void => {
  if (!isBrowser()) return;
  document.querySelectorAll("model-response").forEach(el => historicalResponses.add(el));
  document.querySelectorAll("pre, code, .function-block").forEach(el => historicalBlocks.add(el));
};

const snapshotSubmissionBaselineResponses = (): void => {
  submissionBaselineResponses = new WeakSet<Element>();
  if (!isBrowser()) return;
  document.querySelectorAll("model-response").forEach(el => submissionBaselineResponses.add(el));
};

const hasFreshModelResponseSinceLastSubmit = (): boolean => {
  if (!isBrowser()) return false;
  for (const mr of Array.from(document.querySelectorAll("model-response"))) {
    if (!submissionBaselineResponses.has(mr)) return true;
  }
  return false;
};

const normalizeText = (text: string | null | undefined): string =>
  (text ?? "").replace(/\s+/g, " ").trim();

const findPrecedingUserQuery = (target: Element): Element | null => {
  if (!isBrowser()) return null;
  const queries = document.querySelectorAll("user-query");
  let lastBefore: Element | null = null;
  for (const q of Array.from(queries)) {
    if (q === target || q.contains(target)) return null;
    if ((q.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      lastBefore = q;
    } else {
      break;
    }
  }
  return lastBefore;
};

const NON_TURN_WRAPPER_SELECTOR =
  "body, html, main, [role='main'], .chat-web, .chat-history, .main-content, infinite-scroller";
const COMPOSER_DESCENDANT_SELECTOR =
  ".ql-editor, .input-area, .input-area-container, .chat-input-container, textarea, [contenteditable='true']";
const GENERIC_WRAPPER_ID_RE =
  /^(?:app|root|main|chat|history|messages|conversation|conversations|container|content|wrapper)$/i;

const isSingleTurnContainer = (el: Element | null): el is Element => {
  if (!el || el.matches(NON_TURN_WRAPPER_SELECTOR)) return false;
  if (el.querySelector(COMPOSER_DESCENDANT_SELECTOR)) return false;
  if (el.querySelectorAll("model-response").length > 1) return false;
  if (el.querySelectorAll("user-query").length > 1) return false;
  return true;
};

const resolveTurnContainer = (mr: Element | null): Element | null => {
  if (!mr) return null;
  // The response's own IDs are collected separately. Include its enclosing turn
  // even when the response also carries a data-response-id.
  const explicit = mr.parentElement?.closest(
    ".conversation-container, [data-turn-id], [data-response-id], [data-message-id]",
  ) ?? null;
  if (isSingleTurnContainer(explicit)) return explicit;

  let parent = mr.parentElement;
  for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
    if (!isSingleTurnContainer(parent)) break;
    const id = parent.getAttribute("id")?.trim();
    if (id && !GENERIC_WRAPPER_ID_RE.test(id)) {
      return parent;
    }
  }
  return null;
};

const collectTurnIds = (mr: Element | null, container: Element | null): string[] => {
  const inner = mr?.querySelector("message-content[id], response-container[id]") ?? null;
  const candidates = [
    mr?.getAttribute("id"),
    mr?.getAttribute("data-response-id"),
    mr?.getAttribute("data-turn-id"),
    mr?.getAttribute("data-message-id"),
    inner?.getAttribute("id"),
    container?.getAttribute("id"),
    container?.getAttribute("data-turn-id"),
    container?.getAttribute("data-response-id"),
    container?.getAttribute("data-message-id"),
  ];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of candidates) {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
};

const blockSnapshotKeys = (element: Element): string[] => {
  const content = element.textContent ?? "";
  const segments = splitJSONFunctionSegments(content);
  if (segments.length === 0) {
    const text = normalizeText(content);
    return text ? [text] : [];
  }
  const keys: string[] = [];
  for (const segment of segments) {
    const { functionName, callId, isComplete } = analyzeJSONSegment(segment);
    if (!isComplete || !functionName) continue;
    // A remount can expose one call before its siblings. Compare each invocation
    // using the actual parameter values, independent of JSON presentation.
    keys.push(JSON.stringify([functionName, callId, extractJSONParameters(segment)], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    }));
  }
  return keys;
};

const collectResponseCallKeys = (root: Element): Set<string> => {
  const keys = new Set<string>();
  root.querySelectorAll("pre, code").forEach(el => {
    if (el.closest(".function-block") || (el.tagName === "CODE" && el.closest("pre"))) return;
    for (const key of blockSnapshotKeys(el)) keys.add(key);
  });
  return keys;
};

const stopPendingRegenPreObserver = (): void => {
  if (pendingRegenPreObserver) {
    pendingRegenPreObserver.disconnect();
    pendingRegenPreObserver = null;
  }
};

const syncActiveTurnStopCleared = (): void => {
  if (!armed || !activeSubmissionObserved || activeTurnSawStopClear) return;
  if (!hasVisibleGeminiStopControl()) {
    activeTurnSawStopClear = true;
  }
};

const clearPendingSubmissionTracking = (): void => {
  stopPendingRegenPreObserver();
  activeTurnModelResponse = null;
  activeTurnCompletedSources.clear();
  activeTurnSawStopClear = false;
  liveCompletedSources.clear();
  baselineUserQueryCount = 0;
  baselineResponseCount = 0;
  answeredUserQueries = new WeakSet<Element>();
  answeredUserQueryTexts.clear();
  historicalTurnContainers = new WeakSet<Element>();
  historicalTurnContainerIds.clear();
  historicalResponseSnapshots = [];
};

const snapshotPendingSubmissionState = (excludeResponse?: Element | null): void => {
  historicalResponseSnapshots = [];
  if (!isBrowser()) {
    baselineUserQueryCount = 0;
    baselineResponseCount = 0;
    return;
  }
  baselineUserQueryCount = document.querySelectorAll("user-query").length;
  baselineResponseCount = document.querySelectorAll("model-response").length;
  for (const mr of Array.from(document.querySelectorAll("model-response"))) {
    if (excludeResponse && mr === excludeResponse) continue;
    const prevUq = findPrecedingUserQuery(mr);
    const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;
    if (prevUq) answeredUserQueries.add(prevUq);
    if (prevUqText) answeredUserQueryTexts.add(prevUqText);
    const container = resolveTurnContainer(mr);
    const containerIds = collectTurnIds(mr, container);
    if (container) historicalTurnContainers.add(container);
    for (const id of containerIds) historicalTurnContainerIds.add(id);
    historicalResponseSnapshots.push({
      element: mr,
      containerIds,
      precedingUserQueryText: prevUqText || null,
      callKeys: collectResponseCallKeys(mr),
    });
  }
};

const hasDisconnectedUnidentifiedHistoricalResponse = (): boolean =>
  historicalResponseSnapshots.some(snap => snap.containerIds.length === 0 && !snap.element.isConnected);

const matchesDisconnectedHistoricalSnapshot = (
  source: HTMLElement,
  isStreamingCall: boolean,
  prevUqText: string | null,
  options: { unidentifiedOnly: boolean; requireMatchingQueryText: boolean },
): boolean => {
  let sourceKeys: string[] | undefined;
  for (const snap of historicalResponseSnapshots) {
    if (snap.element.isConnected) continue;
    if (options.unidentifiedOnly && snap.containerIds.length > 0) continue;
    if (options.requireMatchingQueryText) {
      if (!prevUqText || snap.precedingUserQueryText !== prevUqText) continue;
    }
    // With ambiguous turn ownership, wait for the complete arguments before
    // binding the source to a turn. A sibling example is not this invocation.
    if (isStreamingCall) return true;
    sourceKeys ??= blockSnapshotKeys(source);
    if (sourceKeys.length > 0 && sourceKeys.every(key => snap.callKeys.has(key))) return true;
  }
  return false;
};

const isHistoricalRemountForPendingSubmission = (
  element: HTMLElement,
  source: HTMLElement,
  modelResponse: Element | null,
  isStreamingCall: boolean,
): boolean => {
  if (!armed) return false;
  if (modelResponse && modelResponse === activeTurnModelResponse) return false;
  if (blockTurnIds.has(source) || blockTurnIds.has(element)) return false;

  const container = resolveTurnContainer(modelResponse);
  const turnIds = collectTurnIds(modelResponse, container);
  if (
    (container && historicalTurnContainers.has(container)) ||
    turnIds.some(id => historicalTurnContainerIds.has(id))
  ) {
    return true;
  }

  const prevUq = findPrecedingUserQuery(modelResponse || source);
  const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;

  // Independent response/turn ID that is NOT in historicalTurnContainerIds positively identifies
  // a new model response, unless an unidentified prior response is currently disconnected and
  // this candidate still looks like that prior response remounting with a late-assigned ID.
  if (turnIds.length > 0) {
    if (!hasDisconnectedUnidentifiedHistoricalResponse()) {
      return false;
    }
    if (prevUq && answeredUserQueries.has(prevUq)) {
      return true;
    }
    if (prevUq) {
      return document.querySelectorAll("user-query").length <= baselineUserQueryCount &&
        matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, prevUqText, {
          unidentifiedOnly: true, requireMatchingQueryText: true,
        });
    }
    return baselineResponseCount > 0 &&
      document.querySelectorAll("model-response").length <= baselineResponseCount &&
      matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, null, {
        unidentifiedOnly: true, requireMatchingQueryText: false,
      });
  }

  if (prevUq && answeredUserQueries.has(prevUq)) {
    return true;
  }

  if (prevUq) {
    const currentUqCount = document.querySelectorAll("user-query").length;
    if (currentUqCount <= baselineUserQueryCount && prevUqText && answeredUserQueryTexts.has(prevUqText)) {
      return true;
    }
  }

  if (!prevUq && baselineResponseCount > 0) {
    const currentResponseCount = document.querySelectorAll("model-response").length;
    if (
      currentResponseCount <= baselineResponseCount &&
      matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, null, {
        unidentifiedOnly: false,
        requireMatchingQueryText: false,
      })
    ) {
      return true;
    }
  }

  return false;
};

const hasSubsequentUserQuery = (target: Element): boolean => {
  if (!target.isConnected) return false;
  const queries = document.querySelectorAll("user-query");
  if (queries.length === 0) return false;
  const last = queries[queries.length - 1];
  return (target.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const hasForeignModelResponse = (origin: { baselineResponses?: WeakSet<Element>; modelResponses: Set<Element> }): boolean => {
  if (origin.modelResponses.size === 0) return false;
  for (const mr of Array.from(document.querySelectorAll("model-response"))) {
    if (origin.modelResponses.has(mr)) continue;
    if (origin.baselineResponses?.has(mr)) continue;
    if (historicalResponses.has(mr)) return true;
    if (!hasVisibleGeminiStopControl()) return true;
  }
  return false;
};

const areOriginElementsIntact = (
  composer: Element | null,
  turnElements: Set<Element>,
  modelResponses: Set<Element>,
  baselineResponses?: WeakSet<Element>,
): boolean => {
  if (composer && !composer.isConnected) return false;
  for (const mr of modelResponses) {
    if (!mr.isConnected || hasSubsequentUserQuery(mr)) return false;
  }
  if (turnElements.size > 0) {
    const anyConnected = Array.from(turnElements).some(el => el.isConnected);
    if (!anyConnected) return false;
  }
  if (hasForeignModelResponse({ baselineResponses, modelResponses })) return false;
  return true;
};

const invalidateMigratedTurn = (): void => {
  migratedTurnOrigin = null;
  landingOrigin = null;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  submissionBaselineResponses = new WeakSet<Element>();
  clearPendingSubmissionTracking();
  autoClaims.clear();
  sessionGeneration++;
  snapshotExistingDomAsHistorical();
};

const verifyMigratedTurnOrigin = (): void => {
  if (!migratedTurnOrigin) return;
  if (
    wasUserInitiatedRouteChange(migratedTurnOrigin.fromPath, migratedTurnOrigin.toPath) ||
    !areOriginElementsIntact(
      migratedTurnOrigin.composer,
      migratedTurnOrigin.turnElements,
      migratedTurnOrigin.modelResponses,
      migratedTurnOrigin.baselineResponses,
    )
  ) {
    invalidateMigratedTurn();
  }
};

const syncGeminiUrl = (): void => {
  if (!isBrowser()) return;
  if (!isGeminiHost()) {
    const rawNext = location.pathname + location.search;
    if (rawNext !== currentPath) {
      if (armed || migratedTurnOrigin) {
        sessionGeneration++;
      }
      armed = false;
      activeSubmissionTurnId = null;
      activeSubmissionObserved = false;
      submissionBaselineResponses = new WeakSet<Element>();
      clearPendingSubmissionTracking();
      autoClaims.clear();
      landingOrigin = null;
      migratedTurnOrigin = null;
      currentPath = rawNext;
    }
    return;
  }
  verifyMigratedTurnOrigin();
  const nextPath = location.pathname + location.search;
  if (nextPath === currentPath) return;

  const canMigrate =
    armed &&
    !migratedTurnOrigin &&
    landingOrigin !== null &&
    landingOrigin.path === currentPath &&
    isSameGeminiLandingToConcrete(currentPath, nextPath) &&
    !wasUserInitiatedRouteChange(currentPath, nextPath) &&
    areOriginElementsIntact(
      landingOrigin.composer,
      landingOrigin.turnElements,
      landingOrigin.modelResponses,
      landingOrigin.baselineResponses,
    );

  if (canMigrate && landingOrigin) {
    migratedTurnOrigin = {
      fromPath: currentPath,
      toPath: nextPath,
      composer: landingOrigin.composer,
      baselineResponses: landingOrigin.baselineResponses,
      turnElements: new Set(landingOrigin.turnElements),
      modelResponses: new Set(landingOrigin.modelResponses),
    };
    landingOrigin = null;
    currentPath = nextPath;
    return;
  }

  sessionGeneration++;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  submissionBaselineResponses = new WeakSet<Element>();
  clearPendingSubmissionTracking();
  autoClaims.clear();
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical();
  currentPath = nextPath;
};

const ensureGeminiRouteListener = (): void => {
  if (!isBrowser() || unsubSpaRoute) return;
  unsubSpaRoute = registerSpaRouteListener(() => {
    syncGeminiUrl();
  });
};

const ensureGeminiGateDomObserver = (): void => {
  if (!isBrowser() || !document.body || geminiGateDomObserver) return;
  geminiGateDomObserver = new MutationObserver(mutations => {
    if (!isGeminiHost()) return;
    if (armed && activeSubmissionObserved && !activeTurnSawStopClear) {
      syncActiveTurnStopCleared();
    }
    if (deferredTurnListeners.size > 0 && armed) {
      const relevant = mutations.some(
        m =>
          (m.type === "childList" && m.addedNodes.length > 0) ||
          (m.type === "attributes" &&
            (m.attributeName === "id" ||
              m.attributeName === "data-response-id" ||
              m.attributeName === "data-turn-id" ||
              m.attributeName === "data-message-id")),
      );
      if (relevant) {
        deferredTurnListeners.forEach(listener => {
          try {
            listener();
          } catch {
            // Keep observer healthy if a listener throws.
          }
        });
      }
    }
  });
  geminiGateDomObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "id",
      "data-response-id",
      "data-turn-id",
      "data-message-id",
      "class",
      "style",
      "hidden",
      "aria-label",
      "disabled",
    ],
  });
};

export const getGeminiTurnSessionId = (): number => {
  if (!isGeminiHost()) return 0;
  ensureGeminiRouteListener();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();
  return sessionGeneration;
};

export const isGeminiFirstTurnMigrationAllowed = (fromPath: string, toPath: string): boolean => {
  if (!isGeminiHost()) return false;
  if (!isSameGeminiLandingToConcrete(fromPath, toPath)) return false;
  syncGeminiUrl();
  if (!migratedTurnOrigin) return false;
  return migratedTurnOrigin.fromPath === fromPath && migratedTurnOrigin.toPath === toPath;
};

const isButtonDisabled = (button: HTMLButtonElement): boolean =>
  button.disabled ||
  button.getAttribute("disabled") !== null ||
  button.getAttribute("aria-disabled") === "true" ||
  button.classList.contains("disabled") ||
  button.classList.contains("mat-mdc-button-disabled");

const STOP_CONTROL_RE = /(?:^|[\s_-])(?:stop|pause)(?:[\s_-]|$)|停止|中止|暫停|暂停/i;

const isElementVisible = (el: HTMLElement): boolean => {
  if (!el.isConnected || el.hidden || el.closest("[hidden]")) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse";
};

const hasVisibleGeminiStopControl = (): boolean => {
  if (!isBrowser()) return false;
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("button"))) {
    if (!isElementVisible(btn)) continue;
    const vocab = [
      btn.getAttribute("aria-label"),
      btn.getAttribute("title"),
      btn.getAttribute("data-test-id"),
      btn.getAttribute("data-testid"),
      typeof btn.className === "string" ? btn.className : "",
      btn.textContent,
    ]
      .filter(Boolean)
      .join(" ");
    if (STOP_CONTROL_RE.test(vocab)) return true;
  }
  return false;
};

const looksLikeGeminiSendButton = (button: HTMLButtonElement): boolean => {
  const className = typeof button.className === "string" ? button.className : "";
  const aria = button.getAttribute("aria-label") ?? "";
  const title = button.getAttribute("title") ?? "";
  const testId = button.getAttribute("data-test-id") ?? button.getAttribute("data-testid") ?? "";
  const vocab = `${aria} ${title} ${testId} ${className}`.trim();
  if (STOP_OR_NON_SEND_RE.test(vocab)) return false;

  return (
    /(?:^|\s)send-button(?:\s|$)/.test(className) ||
    SEND_HINT_RE.test(aria) ||
    SEND_HINT_RE.test(title) ||
    SEND_HINT_RE.test(testId)
  );
};

const resolveGeminiComposerElement = (hint?: Element | null): Element | null => {
  if (hint) {
    const direct = hint.closest(".ql-editor, [contenteditable=true], textarea");
    if (direct) return direct;
    const area = hint.closest(".input-area, .input-area-container, .chat-input-container, .text-input-field, form");
    const inside = area?.querySelector(".ql-editor, [contenteditable=true], textarea");
    if (inside) return inside;
  }
  return isBrowser() ? document.querySelector(".ql-editor, [contenteditable=true], textarea") : null;
};

export const notifyGeminiSubmission = (composerHint?: Element | null): void => {
  if (!isGeminiHost()) return;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  noteSubmissionGesture();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();
  const shouldStartNewTurn =
    !armed ||
    !activeSubmissionTurnId ||
    activeSubmissionObserved ||
    hasFreshModelResponseSinceLastSubmit();
  snapshotExistingDomAsHistorical();
  migratedTurnOrigin = null;
  armed = true;
  if (shouldStartNewTurn) {
    stopPendingRegenPreObserver();
    snapshotPendingSubmissionState();
    snapshotSubmissionBaselineResponses();
    activeSubmissionTurnId = `submit-${++turnSequence}`;
    activeSubmissionObserved = false;
    activeTurnModelResponse = null;
    activeTurnCompletedSources.clear();
    activeTurnSawStopClear = false;
  }
  if (isGeminiNewChatPath(currentPath)) {
    const baselineResponses = new WeakSet<Element>();
    document.querySelectorAll("model-response").forEach(el => baselineResponses.add(el));
    landingOrigin = {
      path: currentPath,
      composer: resolveGeminiComposerElement(composerHint),
      baselineResponses,
      turnElements: new Set(),
      modelResponses: new Set(),
    };
  } else {
    landingOrigin = null;
  }
};

const looksLikeGeminiRegenerateControl = (control: Element): boolean => {
  if (control.closest(".function-block, #mcp-input-chips-host")) return false;
  if (control instanceof HTMLButtonElement && (isButtonDisabled(control) || looksLikeGeminiSendButton(control))) {
    return false;
  }
  if (control.getAttribute("disabled") !== null || control.getAttribute("aria-disabled") === "true") {
    return false;
  }
  const className = typeof (control as HTMLElement).className === "string" ? (control as HTMLElement).className : "";
  const vocab = [
    control.getAttribute("aria-label"),
    control.getAttribute("title"),
    control.getAttribute("data-test-id"),
    control.getAttribute("data-testid"),
    className,
    control.textContent,
  ]
    .filter(Boolean)
    .join(" ");
  if (STOP_CONTROL_RE.test(vocab)) return false;
  return REGENERATE_CONTROL_RE.test(vocab);
};

export const notifyGeminiRegeneration = (controlHint?: Element | null): void => {
  if (!isGeminiHost()) return;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  stopPendingRegenPreObserver();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();

  let targetResponse: Element | null = controlHint?.closest("model-response") || null;
  if (!targetResponse && controlHint) {
    const turnContainer = controlHint.closest(
      ".conversation-container, [data-turn-id], [data-response-id], [data-message-id]",
    );
    targetResponse = turnContainer?.querySelector("model-response") || null;
  }
  if (!targetResponse && isBrowser()) {
    const allResponses = document.querySelectorAll("model-response");
    targetResponse = allResponses.length > 0 ? allResponses[allResponses.length - 1] : null;
  }

  if (isBrowser()) {
    document.querySelectorAll("model-response").forEach(el => {
      if (el !== targetResponse) historicalResponses.add(el);
    });
    document.querySelectorAll("pre, code, .function-block").forEach(el => historicalBlocks.add(el));
  }
  if (targetResponse) {
    historicalResponses.delete(targetResponse);
    responseTurnIds.delete(targetResponse);
    liveStreamingResponses.delete(targetResponse);
  }
  snapshotSubmissionBaselineResponses();

  answeredUserQueries = new WeakSet<Element>();
  answeredUserQueryTexts.clear();
  historicalTurnContainers = new WeakSet<Element>();
  historicalTurnContainerIds.clear();
  snapshotPendingSubmissionState(targetResponse);

  if (targetResponse) {
    const prevUq = findPrecedingUserQuery(targetResponse);
    const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;
    if (prevUq) answeredUserQueries.delete(prevUq);
    if (prevUqText) answeredUserQueryTexts.delete(prevUqText);
    const container = resolveTurnContainer(targetResponse);
    const containerIds = collectTurnIds(targetResponse, container);
    if (container) historicalTurnContainers.delete(container);
    for (const id of containerIds) historicalTurnContainerIds.delete(id);
    historicalResponseSnapshots = historicalResponseSnapshots.filter(snap => snap.element !== targetResponse);

    const trackedPres = new Map<HTMLElement, string>();
    targetResponse.querySelectorAll<HTMLElement>("pre, code").forEach(el => {
      if (el.tagName === "CODE" && el.closest("pre")) return;
      trackedPres.set(el, normalizeText(el.textContent));
    });
    if (trackedPres.size > 0) {
      pendingRegenPreObserver = new MutationObserver(() => {
        for (const [pre, oldText] of Array.from(trackedPres.entries())) {
          if (!pre.isConnected) {
            trackedPres.delete(pre);
            continue;
          }
          if (normalizeText(pre.textContent) !== oldText) {
            trackedPres.delete(pre);
            historicalBlocks.delete(pre);
            blockTurnIds.delete(pre);
            document.dispatchEvent(new CustomEvent("mcp:gemini-reused-pre-mutated", { detail: { element: pre } }));
          }
        }
        if (trackedPres.size === 0) {
          stopPendingRegenPreObserver();
        }
      });
      pendingRegenPreObserver.observe(targetResponse, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }

  migratedTurnOrigin = null;
  armed = true;
  activeSubmissionTurnId = `regen-${++turnSequence}`;
  activeSubmissionObserved = false;
  activeTurnModelResponse = null;
  activeTurnCompletedSources.clear();
  activeTurnSawStopClear = false;
};

const recordActiveLandingTurnElements = (element: HTMLElement, source: HTMLElement, modelResponse: Element | null): void => {
  if (!armed || !isGeminiNewChatPath(currentPath)) return;
  if (!landingOrigin || landingOrigin.path !== currentPath) return;
  landingOrigin.turnElements.add(element);
  landingOrigin.turnElements.add(source);
  if (modelResponse && !landingOrigin.baselineResponses.has(modelResponse) && !historicalResponses.has(modelResponse)) {
    landingOrigin.modelResponses.add(modelResponse);
  }
};

const onWindowKeydown = (e: KeyboardEvent): void => {
  if (!isGeminiHost()) return;
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target?.closest(".ql-editor, [contenteditable=true], textarea")) return;
  notifyGeminiSubmission(target);
};

const onWindowClick = (e: MouseEvent): void => {
  if (!isGeminiHost()) return;
  const target = e.target instanceof Element ? e.target : null;
  const button = target?.closest("button");
  if (button instanceof HTMLButtonElement && !isButtonDisabled(button) && looksLikeGeminiSendButton(button)) {
    notifyGeminiSubmission(button);
    return;
  }
  const regenControl = target?.closest('button, [role="menuitem"], [role="option"]');
  if (regenControl && looksLikeGeminiRegenerateControl(regenControl)) {
    notifyGeminiRegeneration(regenControl);
  }
};

export const initializeGeminiTurnGate = (): void => {
  if (!isGeminiHost() || initialized) return;
  initialized = true;
  currentPath = location.pathname + location.search;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  clearPendingSubmissionTracking();
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical();
  snapshotSubmissionBaselineResponses();

  window.addEventListener("keydown", onWindowKeydown, true);
  window.addEventListener("click", onWindowClick, true);
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
};

export const observeGeminiBlock = (
  block: HTMLElement,
  isComplete: boolean,
  isPreExistingIncomplete: boolean,
): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
  syncActiveTurnStopCleared();
  if (!isComplete && !isPreExistingIncomplete && (armed || hasVisibleGeminiStopControl())) {
    const modelResponse = block.closest("model-response");
    if (
      historicalBlocks.has(block) ||
      (modelResponse && historicalResponses.has(modelResponse)) ||
      hasSubsequentUserQuery(modelResponse || block)
    ) {
      return;
    }
    if (armed && isHistoricalRemountForPendingSubmission(block, block, modelResponse, true)) {
      return;
    }

    liveStreamingBlocks.add(block);
    if (armed && activeSubmissionTurnId) {
      const isRegenOfActiveTurn =
        activeTurnSawStopClear &&
        hasVisibleGeminiStopControl() &&
        activeSubmissionObserved &&
        activeTurnCompletedSources.size > 0 &&
        ((!!modelResponse && !!activeTurnModelResponse && modelResponse !== activeTurnModelResponse) ||
          (!activeTurnCompletedSources.has(block) &&
            Array.from(activeTurnCompletedSources).some(src => !src.isConnected)));
      if (isRegenOfActiveTurn) {
        if (activeTurnModelResponse && activeTurnModelResponse !== modelResponse) {
          historicalResponses.add(activeTurnModelResponse);
        }
        activeTurnCompletedSources.forEach(src => historicalBlocks.add(src));
        activeSubmissionTurnId = `regen-${++turnSequence}`;
        activeTurnModelResponse = modelResponse;
        activeTurnCompletedSources.clear();
        activeTurnSawStopClear = false;
      }
      activeSubmissionObserved = true;
      if (modelResponse && !activeTurnModelResponse) {
        activeTurnModelResponse = modelResponse;
      }
      blockTurnIds.set(block, activeSubmissionTurnId);
      if (modelResponse) responseTurnIds.set(modelResponse, activeSubmissionTurnId);
    } else {
      const existingResponseTurnId = modelResponse ? responseTurnIds.get(modelResponse) : undefined;
      const isInPlaceLiveRegen =
        !!existingResponseTurnId &&
        liveCompletedSources.size > 0 &&
        !liveCompletedSources.has(block) &&
        Array.from(liveCompletedSources).some(src => !src.isConnected);
      let streamTurnId: string;
      if (isInPlaceLiveRegen) {
        liveCompletedSources.forEach(src => historicalBlocks.add(src));
        liveCompletedSources.clear();
        streamTurnId = `stream-${++turnSequence}`;
      } else {
        streamTurnId = existingResponseTurnId || blockTurnIds.get(block) || `stream-${++turnSequence}`;
      }
      blockTurnIds.set(block, streamTurnId);
      if (modelResponse) {
        liveStreamingResponses.add(modelResponse);
        responseTurnIds.set(modelResponse, streamTurnId);
      }
    }
    recordActiveLandingTurnElements(block, block, modelResponse);
  }
};

export const getGeminiTurnIdentity = (element: HTMLElement | null): GeminiTurnIdentity | null => {
  if (!isGeminiHost()) return null;
  if (!element) return null;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();

  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = source.closest("model-response") || element.closest("model-response");

  if (hasSubsequentUserQuery(modelResponse || source)) {
    historicalBlocks.add(source);
    historicalBlocks.add(element);
    if (modelResponse) historicalResponses.add(modelResponse);
    return null;
  }

  if (historicalBlocks.has(source) || historicalBlocks.has(element) || (modelResponse && historicalResponses.has(modelResponse))) {
    return null;
  }

  if (armed) {
    if (isHistoricalRemountForPendingSubmission(element, source, modelResponse, false)) {
      return null;
    }
    if (!activeSubmissionTurnId) {
      activeSubmissionTurnId = `submit-${++turnSequence}`;
    }
    const turnId =
      (modelResponse && responseTurnIds.get(modelResponse)) ||
      blockTurnIds.get(source) ||
      blockTurnIds.get(element) ||
      activeSubmissionTurnId;
    activeSubmissionObserved = true;
    if (modelResponse && !activeTurnModelResponse) {
      activeTurnModelResponse = modelResponse;
    }
    activeTurnCompletedSources.add(source);
    if (!hasVisibleGeminiStopControl()) {
      activeTurnSawStopClear = true;
    }
    blockTurnIds.set(source, turnId);
    blockTurnIds.set(element, turnId);
    if (modelResponse) responseTurnIds.set(modelResponse, turnId);
    recordActiveLandingTurnElements(element, source, modelResponse);
    return { sessionId: sessionGeneration, turnId };
  }

  if (liveStreamingBlocks.has(source) || (modelResponse && liveStreamingResponses.has(modelResponse))) {
    const turnId =
      (modelResponse && responseTurnIds.get(modelResponse)) ||
      blockTurnIds.get(source) ||
      blockTurnIds.get(element) ||
      `stream-${++turnSequence}`;
    liveCompletedSources.add(source);
    blockTurnIds.set(source, turnId);
    blockTurnIds.set(element, turnId);
    if (modelResponse) responseTurnIds.set(modelResponse, turnId);
    recordActiveLandingTurnElements(element, source, modelResponse);
    return { sessionId: sessionGeneration, turnId };
  }

  historicalBlocks.add(source);
  historicalBlocks.add(element);
  if (modelResponse) historicalResponses.add(modelResponse);
  return null;
};

export const isGeminiTurnDeferred = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost() || !armed || !element) return false;
  syncGeminiUrl();
  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = source.closest("model-response") || element.closest("model-response");
  if (
    hasSubsequentUserQuery(modelResponse || source) ||
    historicalBlocks.has(source) ||
    historicalBlocks.has(element) ||
    (modelResponse && historicalResponses.has(modelResponse))
  ) {
    return false;
  }
  const deferred = isHistoricalRemountForPendingSubmission(element, source, modelResponse, false);
  if (deferred) ensureGeminiGateDomObserver();
  return deferred;
};

export const onGeminiDeferredTurnStateChange = (listener: () => void): (() => void) => {
  deferredTurnListeners.add(listener);
  ensureGeminiGateDomObserver();
  return () => {
    deferredTurnListeners.delete(listener);
  };
};

export const canGeminiAutoExecute = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost()) return true;
  return getGeminiTurnIdentity(element) !== null;
};

export const buildGeminiLogicalCallKey = (turn: GeminiTurnIdentity, callId: string): string =>
  `${turn.sessionId}::${turn.turnId}::${callId}`;

export const isGeminiTurnCurrent = (
  element: HTMLElement | null,
  expectedTurn: GeminiTurnIdentity | null | undefined,
): boolean => {
  if (!isGeminiHost()) return true;
  if (!element || !element.isConnected || !expectedTurn) return false;
  const currentTurn = getGeminiTurnIdentity(element);
  return !!currentTurn && currentTurn.sessionId === expectedTurn.sessionId && currentTurn.turnId === expectedTurn.turnId;
};

export const claimGeminiAutomaticInvocation = (
  turn: GeminiTurnIdentity | null | undefined,
  callId: string | null | undefined,
): string | null => {
  if (!isGeminiHost() || !turn || !callId) return null;
  syncGeminiUrl();
  if (turn.sessionId !== sessionGeneration) return null;
  const logicalKey = buildGeminiLogicalCallKey(turn, callId);
  if (autoClaims.has(logicalKey)) return null;
  const invocationId = `gemini-auto-${turn.sessionId}-${++invocationSequence}`;
  autoClaims.set(logicalKey, {
    invocationId,
    logicalKey,
    kind: "automatic",
    createdAt: Date.now(),
  });
  return invocationId;
};

export const isGeminiAutomaticInvocationActive = (
  turn: GeminiTurnIdentity | null | undefined,
  callId: string | null | undefined,
  invocationId: string | null | undefined,
): boolean => {
  if (!isGeminiHost()) return true;
  if (!turn || !callId || !invocationId) return false;
  syncGeminiUrl();
  if (turn.sessionId !== sessionGeneration) return false;
  const claim = autoClaims.get(buildGeminiLogicalCallKey(turn, callId));
  return !!claim && claim.kind === "automatic" && claim.invocationId === invocationId;
};

export const releaseGeminiAutomaticInvocation = (invocationId: string | null | undefined): void => {
  if (!invocationId) return;
  for (const [key, claim] of autoClaims) {
    if (claim.invocationId === invocationId && claim.kind === "automatic") {
      autoClaims.delete(key);
      return;
    }
  }
};

export const claimGeminiManualInvocation = (
  element: HTMLElement | null,
  callId: string | null | undefined,
): string | null => {
  if (!isGeminiHost() || !element || !callId) return null;
  const turn = getGeminiTurnIdentity(element);
  if (!turn) return null;
  const logicalKey = buildGeminiLogicalCallKey(turn, callId);
  const invocationId = `gemini-manual-${turn.sessionId}-${++invocationSequence}`;
  autoClaims.set(logicalKey, {
    invocationId,
    logicalKey,
    kind: "manual",
    createdAt: Date.now(),
  });
  return logicalKey;
};

export const resetGeminiTurnGateForTests = (): void => {
  currentPath = isBrowser() ? location.pathname + location.search : "";
  armed = false;
  sessionGeneration++;
  turnSequence = 0;
  invocationSequence = 0;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  clearPendingSubmissionTracking();
  submissionBaselineResponses = new WeakSet<Element>();
  landingOrigin = null;
  migratedTurnOrigin = null;
  historicalResponses = new WeakSet<Element>();
  historicalBlocks = new WeakSet<Element>();
  liveStreamingBlocks = new WeakSet<Element>();
  liveStreamingResponses = new WeakSet<Element>();
  responseTurnIds = new WeakMap<Element, string>();
  blockTurnIds = new WeakMap<Element, string>();
  autoClaims.clear();
  resetSpaNavigationForTests();
  if (isGeminiHost()) {
    snapshotExistingDomAsHistorical();
    snapshotSubmissionBaselineResponses();
  }
};
