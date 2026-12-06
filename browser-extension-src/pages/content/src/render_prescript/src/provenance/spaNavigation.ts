// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Lightweight, shared SPA route-change and user-navigation intent tracker.
 */

export type SpaRouteEventKind = "push" | "replace" | "popstate" | "hashchange" | "check";

type RouteListener = (kind: SpaRouteEventKind) => void;

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";

const getCurrentPathWithSearch = (): string =>
  isBrowser() ? `${location.pathname}${location.search}` : "";

const listeners = new Set<RouteListener>();
let trackingInstalled = false;
let domObserver: MutationObserver | null = null;

interface UserNavIntent {
  at: number;
  fromPath: string;
  expectedToPath: string | null;
  observedToPath: string | null;
  /** Click landed on a link / history navigation control (as opposed to any interactive element). */
  explicit: boolean;
}

interface TraverseTransition {
  at: number;
  fromPath: string;
  toPath: string;
}

interface ActiveClickState {
  fromPath: string;
  hadNavTarget: boolean;
  expectedToPath: string | null;
  nonSendInteractiveClick: boolean;
  finalized: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

let lastUserNavClick: UserNavIntent | null = null;
let lastTraverseTransition: TraverseTransition | null = null;
let activeClickState: ActiveClickState | null = null;

const NAV_INTENT_WINDOW_MS = 2500;

const EXTENSION_OR_COMPOSER_SELECTOR = [
  "#mcp-button-wrapper",
  "#mcp-popover-container",
  "#mcp-input-chips-host",
  "#mcp-input-chips-overlay",
  ".mcp-sidebar",
  ".function-block",
  ".function-results-panel",
  ".system-message-container",
  ".ql-editor",
  "[contenteditable=true]",
  "textarea",
  "input",
  "ms-run-button",
  ".input-area",
  ".input-area-container",
  ".prompt-box-container",
  "ms-prompt-box",
  "ms-applet-generator-form .input-container",
  "ms-applet-generator-form .buttons-row",
  "ms-code-assistant-chat .buttons-row",
  ".text-input-field",
  ".chat-input-container",
  "button.send-button",
  "button.stop-button",
  "ms-code-assistant-chat .input-container",
].join(", ");

const DIRECT_HISTORY_ITEM_SELECTOR = [
  "[role=listitem]",
  "[data-test-id*=conversation]",
  "[data-testid*=conversation]",
  "[data-test-id*=history-item]",
  "[data-testid*=history-item]",
  "[data-test-id*=chat-item]",
  "[data-testid*=chat-item]",
  "[class*=conversation-item]",
  "[class*=history-item]",
  "[class*=chat-item]",
  "[aria-current]",
].join(", ");

const HISTORY_CONTAINER_TESTID_RE =
  /(?:conversations?[-_]?list|conversation[-_]?(?:history|container|section|group|panel|header|actions)|chat[-_]?history|history[-_]?(?:list|container|section|panel))/i;

const HISTORY_ITEM_SELECTOR = [
  DIRECT_HISTORY_ITEM_SELECTOR,
  "[data-test-id*=history]",
  "[data-testid*=history]",
  "[class*=conversation-list]",
  "[class*=chat-history]",
].join(", ");

const UI_TOGGLE_CONTROLS_RE =
  /(?:side[-\s_]?nav|side[-\s_]?bar|side[-\s_]?panel|sidebar|sidenav|sidepanel|drawer|menu|popover|dropdown|navigation|history[-\s_]?(?:panel|drawer)|(?:^|[-_\s])nav(?:[-\s_]?(?:bar|drawer|menu|panel))?(?=$|[-_\s0-9])|nav(?:Bar|Drawer|Menu|Panel))/i;

const UI_TOGGLE_TESTID_RE =
  /(?:actions?[-_]?menu|more[-_]?options|overflow[-_]?menu|main[-_]?menu|nav(?:igation)?[-_]?menu|menu[-_]?(?:button|btn|toggle)|(?:side[-_]?nav|sidebar|sidenav|side[-_]?panel|drawer)[-_]?(?:toggle|button|btn|menu|collapse|expand)|panel[-_]?(?:toggle|menu|collapse|expand)|(?:toggle|collapse|expand)[-_](?:side[-_]?nav|sidebar|sidenav|drawer|menu|nav|panel|history))/i;

const CONVERSATION_TESTID_RE = /(?:conversation|chat[-_]?item|history[-_]?item|thread)/i;

const ROW_ACTION_MENU_LABEL_RE =
  /^(?:more\s+options|more\s+actions|options|actions\s+menu|更多选项|更多操作|选项)$/i;

const ROW_ACTION_MENU_TESTID_RE =
  /(?:actions?[-_]?menu|more[-_]?options|overflow[-_]?menu|(?:conversation|chat|history|thread|row|item)[-_](?:options?|actions?|menu)|(?:^|[-_])(?:options?|actions?)[-_]?(?:menu|button|btn|trigger|toggle)$)/i;

const ROW_MENU_ICON_TEXT_RE = /^(?:[⋮⋯•·…]+|\.{2,3}|)$/;

const INTERACTIVE_ROW_CONTROL_SELECTOR = "a[href], button, [role=button], [role=link], [routerlink], [ng-reflect-router-link]";

const UI_TOGGLE_LABEL_RE =
  /^(?:(?:open|close|toggle|expand|collapse|show|hide)\s+)?(?:main\s+menu|navigation\s+menu|navigation\s+drawer|nav(?:igation)?\s+bar|side[-\s_]?nav|sidebar|drawer|menu|panel|history|recent\s+chats?)$|^(?:expand|collapse|toggle|more\s+options|more\s+actions|options|actions\s+menu|menu)$|^(?:(?:展开|收起|折叠|打开|关闭|切换|显示|隐藏)?(?:主菜单|导航菜单|菜单|侧边?栏|抽屉|历史记录)|展开|收起|折叠|更多选项|更多操作|选项)$/i;

const isExtensionOrComposerOrCardClick = (target: Element): boolean =>
  !!target.closest(EXTENSION_OR_COMPOSER_SELECTOR);

const getTestIdMeta = (el: Element): string =>
  [el.getAttribute("data-test-id") || "", el.getAttribute("data-testid") || ""].join(" ").trim();

const getLabelMeta = (el: Element): string[] =>
  [(el.getAttribute("aria-label") || "").trim(), (el.getAttribute("title") || "").trim()].filter(Boolean);

const isHistoryContainerElement = (el: Element): boolean => {
  const matchTestId = getTestIdMeta(el);
  return (
    !!matchTestId &&
    HISTORY_CONTAINER_TESTID_RE.test(matchTestId) &&
    el.getAttribute("role") !== "listitem" &&
    !el.hasAttribute("aria-current")
  );
};

const findDirectHistoryItem = (el: Element): Element | null => {
  const enclosingListItem = el.parentElement ? el.parentElement.closest("[role=listitem]") : null;
  if (enclosingListItem) {
    return enclosingListItem;
  }
  let ancestor: Element | null = el.parentElement;
  while (ancestor) {
    const match = ancestor.closest(DIRECT_HISTORY_ITEM_SELECTOR);
    if (!match) break;
    if (!isHistoryContainerElement(match)) {
      return match;
    }
    ancestor = match.parentElement;
  }
  const directMatch = el.closest(DIRECT_HISTORY_ITEM_SELECTOR);
  if (!directMatch || isHistoryContainerElement(directMatch)) {
    return null;
  }
  return directMatch;
};

const isStructuralUiToggleControl = (el: Element): boolean => {
  if (typeof el.hasAttribute !== "function" || typeof el.getAttribute !== "function") {
    return false;
  }
  if (el.hasAttribute("aria-expanded") || el.hasAttribute("aria-haspopup")) {
    return true;
  }
  const controls = (el.getAttribute("aria-controls") || "").trim();
  if (controls && UI_TOGGLE_CONTROLS_RE.test(controls)) {
    return true;
  }
  const testId = getTestIdMeta(el);
  if (testId && el.getAttribute("role") !== "listitem" && UI_TOGGLE_TESTID_RE.test(testId)) {
    if (!CONVERSATION_TESTID_RE.test(testId) || /(?:actions?[-_]?menu|more[-_]?options|overflow[-_]?menu)/i.test(testId)) {
      return true;
    }
  }
  return false;
};

const isLinkLikeControl = (el: Element): boolean => {
  const tag = typeof (el as HTMLElement).tagName === "string" ? (el as HTMLElement).tagName.toLowerCase() : "";
  if (tag === "a" && el.hasAttribute("href")) {
    const href = (el.getAttribute("href") || "").trim();
    if (href && !href.startsWith("#")) return true;
  }
  if (el.getAttribute("role") === "link") return true;
  if (el.hasAttribute("routerlink") || el.hasAttribute("ng-reflect-router-link")) return true;
  return false;
};

const hasRowActionMenuMetadata = (el: Element): boolean => {
  if (isStructuralUiToggleControl(el)) return true;
  const testId = getTestIdMeta(el);
  if (testId && ROW_ACTION_MENU_TESTID_RE.test(testId)) return true;
  if (getLabelMeta(el).some(label => ROW_ACTION_MENU_LABEL_RE.test(label))) return true;
  const text = (el.textContent || "").trim();
  if (text && ROW_ACTION_MENU_LABEL_RE.test(text)) return true;
  return false;
};

const looksLikeRowMenuIconButton = (el: Element): boolean => {
  const text = (el.textContent || "").trim();
  return ROW_MENU_ICON_TEXT_RE.test(text);
};

const getRowInteractiveControls = (row: Element): Element[] => {
  if (typeof row.querySelectorAll !== "function") return [];
  const raw = Array.from(row.querySelectorAll(INTERACTIVE_ROW_CONTROL_SELECTOR));
  const owned: Element[] = [];
  for (const ctrl of raw) {
    if (ctrl === row) continue;
    if (findDirectHistoryItem(ctrl) !== row) continue;
    if (owned.some(parent => typeof parent.contains === "function" && parent.contains(ctrl))) continue;
    owned.push(ctrl);
  }
  return owned;
};

const findPrimaryControlInRow = (row: Element, controls: Element[]): Element | null => {
  if (controls.length < 2) return null;
  const nonStructural = controls.filter(c => !isStructuralUiToggleControl(c));
  if (nonStructural.length === 0) return null;
  const linkCandidate = nonStructural.find(c => isLinkLikeControl(c));
  if (linkCandidate) return linkCandidate;
  const nonMenuTestId = nonStructural.filter(c => {
    const tid = getTestIdMeta(c);
    return !(tid && ROW_ACTION_MENU_TESTID_RE.test(tid));
  });
  const poolA = nonMenuTestId.length > 0 ? nonMenuTestId : nonStructural;
  const nonMenuLabel = poolA.filter(c => !hasRowActionMenuMetadata(c));
  if (nonMenuLabel.length > 0) return nonMenuLabel[0];
  const nonIconButton = poolA.filter(c => !looksLikeRowMenuIconButton(c));
  if (nonIconButton.length > 0) return nonIconButton[0];
  return poolA[0];
};

const isRowActionMenuControl = (el: Element, directMatch: Element | null = findDirectHistoryItem(el)): boolean => {
  if (!directMatch || directMatch === el) {
    return false;
  }
  const rowControls = getRowInteractiveControls(directMatch);
  if (rowControls.length >= 2) {
    const primary = findPrimaryControlInRow(directMatch, rowControls);
    if (primary === el) {
      return false;
    }
    if (primary && rowControls.includes(el)) {
      return hasRowActionMenuMetadata(el) || looksLikeRowMenuIconButton(el);
    }
  }
  return hasRowActionMenuMetadata(el);
};

const isHistoryNavigationControl = (el: Element): boolean => {
  if (isStructuralUiToggleControl(el)) {
    return false;
  }
  const directMatch = findDirectHistoryItem(el);
  if (!directMatch) return false;
  if (isRowActionMenuControl(el, directMatch)) {
    return false;
  }
  return true;
};

const isUiToggleControl = (el: Element): boolean => {
  if (typeof el.hasAttribute !== "function" || typeof el.getAttribute !== "function") {
    return false;
  }
  if (isStructuralUiToggleControl(el)) {
    return true;
  }
  const directMatch = findDirectHistoryItem(el);
  if (isRowActionMenuControl(el, directMatch)) {
    return true;
  }
  if (directMatch) {
    return false;
  }
  return getLabelMeta(el).some(label => UI_TOGGLE_LABEL_RE.test(label));
};

interface LinkNavigationInfo {
  isLink: boolean;
  opensOutsideCurrentTab: boolean;
  navigatesCurrentTab: boolean;
  expectedToPath: string | null;
}

const normalizeComparablePath = (rawPath: string): { pathname: string; search: string } => {
  const [rawPathname = "", rawSearch = ""] = rawPath.split("?");
  const cleanPath = rawPathname.split("#")[0].replace(/\/+$/, "") || "/";
  const cleanSearch = rawSearch ? `?${rawSearch.split("#")[0]}` : "";
  return { pathname: cleanPath, search: cleanSearch };
};

const stripUserPrefix = (pathname: string): string => pathname.replace(/^\/u\/\d+(?=\/)/, "") || "/";

const pathsMatch = (expected: string, actual: string): boolean => {
  if (!expected || !actual) return false;
  if (expected === actual) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(expected)) {
    return false;
  }
  const exp = normalizeComparablePath(expected);
  const act = normalizeComparablePath(actual);
  if (exp.search && act.search && exp.search !== act.search) {
    return false;
  }
  if (exp.search && !act.search) {
    return false;
  }
  if (exp.pathname === act.pathname) {
    return true;
  }
  const expHasUserPrefix = /^\/u\/\d+(?=\/)/.test(exp.pathname);
  const actHasUserPrefix = /^\/u\/\d+(?=\/)/.test(act.pathname);
  if (expHasUserPrefix !== actHasUserPrefix) {
    return stripUserPrefix(exp.pathname) === stripUserPrefix(act.pathname);
  }
  return false;
};

const resolveLinkExpectedPath = (rawHref: string): string | null => {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed)) {
    return null;
  }
  try {
    const baseOrigin = isBrowser() && location.origin ? location.origin : "https://localhost";
    const baseHref = isBrowser() && location.origin ? `${location.origin}${location.pathname || "/"}` : "https://localhost/";
    const parsed = new URL(trimmed, baseHref);
    if (parsed.origin !== baseOrigin) {
      return parsed.href;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return trimmed.startsWith("/") ? trimmed.split("#")[0] : null;
  }
};

const inspectLinkNavigation = (
  target: Element,
  event?: MouseEvent | KeyboardEvent,
): LinkNavigationInfo => {
  const link = target.closest("a[href], area[href], [role=link], [routerlink], [ng-reflect-router-link]");
  if (!link) {
    return { isLink: false, opensOutsideCurrentTab: false, navigatesCurrentTab: false, expectedToPath: null };
  }
  const targetAttr = (typeof link.getAttribute === "function" ? link.getAttribute("target") || "" : "").trim().toLowerCase();
  const hasDownload = typeof link.hasAttribute === "function" && link.hasAttribute("download");
  const hasModifier = !!event && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
  const isNonPrimaryMouseButton =
    !!event && "button" in event && typeof event.button === "number" && event.button !== 0;
  const opensOutsideCurrentTab =
    (!!targetAttr && targetAttr !== "_self") || hasDownload || hasModifier || isNonPrimaryMouseButton;
  const rawHref =
    (typeof link.getAttribute === "function"
      ? link.getAttribute("href") || link.getAttribute("routerlink") || link.getAttribute("ng-reflect-router-link")
      : "") || "";
  const trimmedHref = rawHref.trim();
  const isNoopHref = trimmedHref.startsWith("#") || /^javascript:/i.test(trimmedHref);
  const expectedToPath = isNoopHref ? null : resolveLinkExpectedPath(trimmedHref);
  const navigatesCurrentTab = !opensOutsideCurrentTab && !isNoopHref;
  return {
    isLink: true,
    opensOutsideCurrentTab,
    navigatesCurrentTab,
    expectedToPath,
  };
};

const isExplicitNavigationElement = (target: Element, event?: MouseEvent | KeyboardEvent): boolean => {
  if (isExtensionOrComposerOrCardClick(target)) return false;
  const linkInfo = inspectLinkNavigation(target, event);
  if (linkInfo.isLink) {
    return linkInfo.navigatesCurrentTab;
  }
  const interactive = target.closest("a, button, [role=button], [role=link], [role=listitem], [tabindex]");
  if (!interactive) return false;
  if (isHistoryNavigationControl(interactive)) return true;
  if (isUiToggleControl(interactive)) return false;
  if (target.closest(HISTORY_ITEM_SELECTOR)) {
    return true;
  }
  return false;
};

const notifyListeners = (kind: SpaRouteEventKind): void => {
  for (const listener of Array.from(listeners)) {
    try {
      listener(kind);
    } catch {
      // Keep other route listeners running.
    }
  }
};

const doesActiveClickAllowDestination = (state: ActiveClickState, observedToPath: string): boolean =>
  !state.expectedToPath || pathsMatch(state.expectedToPath, observedToPath);

const recordActiveClickRouteChange = (observedToPath: string = getCurrentPathWithSearch()): boolean => {
  if (!activeClickState || !activeClickState.nonSendInteractiveClick) return false;
  if (observedToPath === activeClickState.fromPath) return false;
  if (!doesActiveClickAllowDestination(activeClickState, observedToPath)) return false;
  lastUserNavClick = {
    at: Date.now(),
    fromPath: activeClickState.fromPath,
    expectedToPath: activeClickState.expectedToPath,
    observedToPath,
    explicit: activeClickState.hadNavTarget,
  };
  return true;
};

const clearActiveClickState = (state: ActiveClickState | null): void => {
  if (!state) return;
  state.finalized = true;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (activeClickState === state) {
    activeClickState = null;
  }
};

const finalizeClickState = (state: ActiveClickState | null): void => {
  if (!state || state.finalized) return;
  const afterPath = getCurrentPathWithSearch();
  if (
    state.nonSendInteractiveClick &&
    afterPath !== state.fromPath &&
    doesActiveClickAllowDestination(state, afterPath)
  ) {
    lastUserNavClick = {
      at: Date.now(),
      fromPath: state.fromPath,
      expectedToPath: state.expectedToPath,
      observedToPath: afterPath,
      explicit: state.hadNavTarget,
    };
  }
  clearActiveClickState(state);
  notifyListeners("check");
  queueMicrotask(() => notifyListeners("check"));
  setTimeout(() => notifyListeners("check"), 0);
};

const wrapHistoryMethod = (method: "pushState" | "replaceState"): void => {
  if (!isBrowser() || typeof window.history === "undefined") return;
  const hist = window.history as History & { __mcpWrappedMethods?: Set<string> };
  if (!hist.__mcpWrappedMethods) hist.__mcpWrappedMethods = new Set();
  if (hist.__mcpWrappedMethods.has(method)) return;

  const original = hist[method];
  if (typeof original !== "function") return;
  hist.__mcpWrappedMethods.add(method);

  try {
    Object.defineProperty(hist, method, {
      configurable: true,
      writable: true,
      value: function (this: History, ...args: Parameters<History["pushState"]>) {
        const fromPath = getCurrentPathWithSearch();
        const result = original.apply(this, args);
        let toPath = getCurrentPathWithSearch();
        if (toPath === fromPath && args.length >= 3 && args[2] != null) {
          try {
            const u = new URL(String(args[2]), location.origin);
            toPath = `${u.pathname}${u.search}`;
          } catch {
            // Keep fallback toPath.
          }
        }
        if (toPath !== fromPath) {
          recordActiveClickRouteChange(toPath);
        }
        notifyListeners(method === "pushState" ? "push" : "replace");
        return result;
      },
    });
  } catch {
    // Ignore if history object is non-configurable.
  }
};

const onClickCapture = (event: MouseEvent): void => {
  if (activeClickState) {
    finalizeClickState(activeClickState);
  }
  notifyListeners("check");
  const target = event.target instanceof Element ? event.target : (event.target instanceof Node ? event.target.parentElement : null);
  const fromPath = getCurrentPathWithSearch();
  const linkInfo = target ? inspectLinkNavigation(target, event) : null;
  const opensOutsideCurrentTab = !!linkInfo && linkInfo.isLink && linkInfo.opensOutsideCurrentTab;
  const expectedToPath = linkInfo && linkInfo.navigatesCurrentTab ? linkInfo.expectedToPath : null;
  const hadNavTarget = !!target && isExplicitNavigationElement(target, event);
  const interactive = target ? target.closest("a, button, [role=button], [role=link], [role=listitem]") : null;
  const nonSendInteractiveClick =
    !!target &&
    !opensOutsideCurrentTab &&
    !isExtensionOrComposerOrCardClick(target) &&
    (hadNavTarget || (!!interactive && !isUiToggleControl(interactive)));
  const state: ActiveClickState = {
    fromPath,
    hadNavTarget,
    expectedToPath,
    nonSendInteractiveClick,
    finalized: false,
    timer: null,
  };
  activeClickState = state;
  if (hadNavTarget) {
    lastUserNavClick = {
      at: Date.now(),
      fromPath,
      expectedToPath,
      observedToPath: null,
      explicit: true,
    };
  }
  // Never finalize in a microtask from capture phase: trusted browser clicks run a microtask
  // checkpoint between capture listeners and the target handler, which would clear activeClickState
  // before the target button's click handler executes. Use a macrotask fallback instead when
  // stopPropagation() prevents onClickBubble from running.
  state.timer = setTimeout(() => finalizeClickState(state), 0);
};

const onClickBubble = (): void => {
  finalizeClickState(activeClickState);
};

const onKeydownCapture = (event: KeyboardEvent): void => {
  if (event.key !== "Enter") return;
  const target = event.target instanceof Element ? event.target : null;
  if (target && isExplicitNavigationElement(target, event)) {
    const linkInfo = inspectLinkNavigation(target, event);
    lastUserNavClick = {
      at: Date.now(),
      fromPath: getCurrentPathWithSearch(),
      expectedToPath: linkInfo.navigatesCurrentTab ? linkInfo.expectedToPath : null,
      observedToPath: null,
      explicit: true,
    };
  }
  queueMicrotask(() => notifyListeners("check"));
};

const onPopstate = (): void => { notifyListeners("popstate"); };
const onHashchange = (): void => { notifyListeners("hashchange"); };

const onNavigateEvent = (event: Event): void => {
  const navType = (event as any)?.navigationType as string | undefined;
  if (navType === "traverse") {
    const destRaw = (event as any)?.destination?.url as string | undefined;
    const fromPath = getCurrentPathWithSearch();
    let toPath = fromPath;
    if (destRaw) {
      try {
        const u = new URL(destRaw, location.origin);
        toPath = `${u.pathname}${u.search}`;
      } catch {
        // Keep current path fallback.
      }
    }
    if (toPath !== fromPath) {
      lastTraverseTransition = {
        at: Date.now(),
        fromPath,
        toPath,
      };
    }
  }
  notifyListeners("check");
};

const onCurrentEntryChange = (): void => {
  recordActiveClickRouteChange();
  notifyListeners("check");
};

export const ensureSpaNavigationTracking = (): void => {
  if (!isBrowser() || trackingInstalled) return;
  trackingInstalled = true;

  wrapHistoryMethod("pushState");
  wrapHistoryMethod("replaceState");

  window.addEventListener("click", onClickCapture, true);
  window.addEventListener("click", onClickBubble, false);
  window.addEventListener("keydown", onKeydownCapture, true);
  window.addEventListener("popstate", onPopstate, true);
  window.addEventListener("hashchange", onHashchange, true);

  const nav = (window as any).navigation;
  if (nav && typeof nav.addEventListener === "function") {
    try {
      nav.addEventListener("navigate", onNavigateEvent);
      nav.addEventListener("currententrychange", onCurrentEntryChange);
    } catch {
      // Ignore if Navigation API listeners cannot attach.
    }
  }

  if (typeof MutationObserver !== "undefined") {
    const root = document.documentElement || document.body;
    if (root) {
      domObserver = new MutationObserver(() => {
        notifyListeners("check");
      });
      domObserver.observe(root, { childList: true, subtree: true });
    }
  }

  window.setInterval(() => notifyListeners("check"), 150);
};

export const registerSpaRouteListener = (listener: RouteListener): (() => void) => {
  ensureSpaNavigationTracking();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Clear pending navigation-click attribution when the user explicitly submits in the composer. */
export const noteSubmissionGesture = (): void => {
  lastUserNavClick = null;
  lastTraverseTransition = null;
  clearActiveClickState(activeClickState);
};

/**
 * Shared route-change attribution used by both the permissive host predicate and the stricter
 * explicit-navigation one. `explicitOnly` ignores clicks that merely landed on some interactive
 * element (for example a composer Send control whose own submit rewrites the URL).
 */
const matchesUserNavIntent = (fromPath: string, toPath: string, explicitOnly: boolean): boolean => {
  if (fromPath && toPath && fromPath === toPath) {
    return false;
  }
  const now = Date.now();
  if (
    activeClickState &&
    activeClickState.nonSendInteractiveClick &&
    fromPath !== toPath &&
    (activeClickState.fromPath === fromPath || !fromPath) &&
    doesActiveClickAllowDestination(activeClickState, toPath) &&
    (!explicitOnly || activeClickState.hadNavTarget)
  ) {
    lastUserNavClick = {
      at: now,
      fromPath: activeClickState.fromPath,
      expectedToPath: activeClickState.expectedToPath,
      observedToPath: toPath,
      explicit: activeClickState.hadNavTarget,
    };
    return true;
  }
  if (lastTraverseTransition && now - lastTraverseTransition.at <= NAV_INTENT_WINDOW_MS) {
    if (
      fromPath !== toPath &&
      (lastTraverseTransition.toPath === toPath || lastTraverseTransition.fromPath === fromPath)
    ) {
      return true;
    }
  }
  if (lastUserNavClick && now - lastUserNavClick.at <= NAV_INTENT_WINDOW_MS) {
    if (explicitOnly && !lastUserNavClick.explicit) {
      return false;
    }
    if (lastUserNavClick.fromPath === fromPath || !fromPath) {
      if (lastUserNavClick.observedToPath) {
        return (
          pathsMatch(lastUserNavClick.observedToPath, toPath) ||
          (!!lastUserNavClick.expectedToPath && pathsMatch(lastUserNavClick.expectedToPath, toPath))
        );
      }
      if (lastUserNavClick.expectedToPath) {
        return pathsMatch(lastUserNavClick.expectedToPath, toPath);
      }
      return true;
    }
  }
  return false;
};

/**
 * True when a transition fromPath -> toPath matches a user-initiated navigation
 * (Navigation API traverse, or clicking/activating an in-page link, history item, or nav button).
 */
export const wasUserInitiatedRouteChange = (fromPath: string, toPath: string): boolean =>
  matchesUserNavIntent(fromPath, toPath, false);

/**
 * True only when the route change is attributable to an explicit navigation gesture: a
 * same-tab link/history-item activation, or back/forward. A click on an unrelated interactive
 * control (such as a composer Send) never counts, even when it precedes the URL change.
 */
export const wasExplicitNavRouteChange = (fromPath: string, toPath: string): boolean =>
  matchesUserNavIntent(fromPath, toPath, true);

export const resetSpaNavigationForTests = (): void => {
  lastUserNavClick = null;
  lastTraverseTransition = null;
  clearActiveClickState(activeClickState);
};
