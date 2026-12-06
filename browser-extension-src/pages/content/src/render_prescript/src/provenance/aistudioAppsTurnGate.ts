// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasUserInitiatedRouteChange,
} from './spaNavigation';
import { getKnownAdvertisedToolNames, isLocalMetaTool } from '../utils/metaToolNames';

const AISTUDIO_HOST = 'aistudio.google.com';
const STOP_LABEL_RE = /^(stop|cancel|停止|中止)/i;

const isBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof document !== 'undefined' && typeof location !== 'undefined';

/** True on any `aistudio.google.com` page, regardless of Playground vs Build / Apps route. */
export const isAistudioRawHost = (): boolean => {
  if (!isBrowser()) return false;
  const host = location.hostname.toLowerCase();
  return host === AISTUDIO_HOST || host.endsWith(`.${AISTUDIO_HOST}`);
};

const normalizePath = (path: string): string => {
  const clean = path.split(/[?#]/)[0] || '/';
  return clean.replace(/^\/u\/\d+(?=\/)/, '').replace(/\/+$/, '') || '/';
};

export const normalizeAistudioAppsPath = (path: string): string => normalizePath(path);

/** True when `pathname` targets AI Studio Build / Apps (`/app/apps` or `/apps`). */
export const isAistudioAppsRoute = (pathname: string = isBrowser() ? location.pathname : ''): boolean =>
  /^\/(?:app\/)?apps(?:\/|$)/.test(normalizePath(pathname));

/** True when currently running on an AI Studio Build / Apps page. */
export const isAistudioAppsHost = (): boolean => isAistudioRawHost() && isAistudioAppsRoute();

interface LandingOrigin {
  path: string;
  submittedPrompts: Set<string>;
  turnElements: Set<Element>;
}

interface MigratedAppsTurnOrigin {
  fromPath: string;
  toPath: string;
  submittedPrompts: Set<string>;
  turnElements: Set<Element>;
  hadLandingCards: boolean;
}

let initialized = false;
let currentPath = '';
let armed = false;
let sessionGeneration = 0;
let historicalBlocks = new WeakSet<Element>();
let claimedInTurn = new Set<string>();
let landingOrigin: LandingOrigin | null = null;
let migratedTurnOrigin: MigratedAppsTurnOrigin | null = null;
let unsubSpaRoute: (() => void) | null = null;

export const isAistudioAppsLandingPath = (path: string): boolean => /^\/(?:app\/)?apps$/i.test(normalizePath(path));
export const isAistudioAppsConcretePath = (path: string): boolean => /^\/(?:app\/)?apps\/[^/]+/i.test(normalizePath(path));
const isAppsLandingPath = isAistudioAppsLandingPath;
const isAppsConcretePath = isAistudioAppsConcretePath;

const snapshotExistingDomAsHistorical = (): void => {
  if (!isBrowser()) return;
  document.querySelectorAll('pre, code, .function-block').forEach(el => historicalBlocks.add(el));
};

const normalizePromptText = (text: string): string => text.replace(/\s+/g, ' ').trim();

const MARKDOWN_HR_SEPARATOR_RE = /(?:^|\r?\n)\s*---+\s*(?:\r?\n|$)/g;

const extractVisibleTextWithBreaks = (node: Node, skipFoldedResultCards = false): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue || '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = node as Element;
  if (skipFoldedResultCards && el.classList.contains('function-result-container')) {
    return '';
  }
  const tag = el.tagName.toUpperCase();
  if (tag === 'BR') return '\n';
  const isBlock =
    tag === 'DIV' ||
    tag === 'P' ||
    tag === 'LI' ||
    tag === 'PRE' ||
    tag === 'BLOCKQUOTE' ||
    tag === 'SECTION' ||
    tag === 'ARTICLE' ||
    tag === 'HEADER' ||
    tag === 'FOOTER' ||
    tag === 'TR' ||
    /^H[1-6]$/.test(tag);
  let out = '';
  for (const child of Array.from(el.childNodes)) {
    out += extractVisibleTextWithBreaks(child, skipFoldedResultCards);
  }
  return isBlock ? `\n${out}\n` : out;
};

const readVisibleElementText = (el: Element): string => {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return normalizePromptText(el.value);
  }
  if (el instanceof HTMLElement && typeof el.innerText === 'string') {
    const rendered = normalizePromptText(el.innerText);
    if (rendered) return rendered;
  }
  return normalizePromptText(extractVisibleTextWithBreaks(el));
};

const addSubmittedPromptVariants = (target: Set<string>, rawText: string): void => {
  const normalized = normalizePromptText(rawText);
  if (!normalized) return;
  target.add(normalized);
  // Markdown hosts may render a chip-flush `---` divider as <hr>, removing the dashes while
  // keeping the full prompt and appended payload intact. Match the full text without `---`,
  // never a truncated prefix before literal `<system>`.
  const withoutHr = normalizePromptText(rawText.replace(MARKDOWN_HR_SEPARATOR_RE, '\n'));
  if (withoutHr) target.add(withoutHr);
  const withoutInlineHr = normalizePromptText(normalized.replace(/(?:^|\s)---+(?=\s|$)/g, ' '));
  if (withoutInlineHr) target.add(withoutInlineHr);
};

const readFoldedSystemBubbleText = (bubble: Element): string => {
  if (!bubble.querySelector('.system-message-container')) return '';
  const parts: string[] = [];
  const userTextEl = bubble.querySelector('.system-message-user-text');
  if (userTextEl) {
    const userText = normalizePromptText(extractVisibleTextWithBreaks(userTextEl));
    if (userText) parts.push(userText);
  }
  const systemContentEls = Array.from(bubble.querySelectorAll('.system-message-content'));
  for (const el of systemContentEls) {
    const sysText = normalizePromptText(el.textContent || '');
    if (sysText) parts.push(sysText);
  }
  return normalizePromptText(parts.join(' '));
};

const submittedPromptsContainFunctionResult = (submittedPrompts: Set<string>): boolean => {
  for (const prompt of submittedPrompts) {
    if (/<function_result/i.test(prompt)) return true;
  }
  return false;
};

const readCurrentAppsComposerText = (): string => {
  if (!isBrowser()) return '';
  const selectors = [
    'ms-applet-generator-form ms-autocomplete-textarea [role="textbox"][contenteditable]',
    'ms-applet-generator-form .prompt-textarea[contenteditable]',
    'ms-applet-generator-form [role="textbox"][contenteditable]',
    'ms-applet-generator-form textarea',
    'ms-code-assistant-chat .input-container textarea',
    'ms-code-assistant-chat textarea',
    'ms-code-assistant-chat [role="textbox"][contenteditable]',
  ];
  for (const selector of selectors) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (el.closest('.monaco-editor')) continue;
      const normalized = readVisibleElementText(el);
      if (normalized) return normalized;
    }
  }
  return '';
};

const hasHistoricalWorkspaceContent = (
  origin?: { submittedPrompts: Set<string>; turnElements: Set<Element> } | null,
): boolean => {
  if (!isBrowser()) return false;
  const workspace = document.querySelector('ms-code-assistant-chat');
  if (!workspace) return false;
  for (const el of Array.from(workspace.querySelectorAll('pre, code, .function-block'))) {
    if (historicalBlocks.has(el)) return true;
  }

  const bubbles = Array.from(workspace.querySelectorAll('.bubble'));
  if (bubbles.length === 0) return false;

  const userBubbles = bubbles.filter(b => b.classList.contains('user'));
  const nonUserBubbles = bubbles.filter(b => !b.classList.contains('user'));

  // Multiple user turns or multiple model bubbles indicate an existing historical app.
  if (userBubbles.length > 1 || nonUserBubbles.length > 1) return true;

  const hasTrackedInBubble = (bubble: Element): boolean =>
    !!origin && Array.from(origin.turnElements).some(el => el.isConnected && bubble.contains(el));

  if (userBubbles.length === 1) {
    const bubble = userBubbles[0];
    const submittedPrompts = origin?.submittedPrompts;
    if (submittedPrompts && submittedPrompts.size > 0) {
      const bubbleCandidates = new Set<string>();
      const visibleBubbleText = readVisibleElementText(bubble);
      if (visibleBubbleText) bubbleCandidates.add(visibleBubbleText);
      const foldedSystemText = readFoldedSystemBubbleText(bubble);
      if (foldedSystemText) bubbleCandidates.add(foldedSystemText);
      if (
        bubble.querySelector('.function-result-container') &&
        submittedPromptsContainFunctionResult(submittedPrompts)
      ) {
        const withoutResultCards = normalizePromptText(extractVisibleTextWithBreaks(bubble, true));
        if (withoutResultCards) bubbleCandidates.add(withoutResultCards);
      }
      let matched = false;
      for (const candidate of bubbleCandidates) {
        if (submittedPrompts.has(candidate)) {
          matched = true;
          break;
        }
      }
      if (!matched) return true;
    } else if (nonUserBubbles.length > 0 && !hasTrackedInBubble(nonUserBubbles[0])) {
      return true;
    }
  } else if (nonUserBubbles.length === 1 && !hasTrackedInBubble(nonUserBubbles[0])) {
    return true;
  }

  return false;
};

const invalidateMigratedTurn = (): void => {
  migratedTurnOrigin = null;
  landingOrigin = null;
  armed = false;
  sessionGeneration++;
  claimedInTurn.clear();
  if (isAistudioAppsRoute()) {
    snapshotExistingDomAsHistorical();
  }
};

const verifyAppsMigratedTurnOrigin = (): void => {
  if (!migratedTurnOrigin) return;
  if (
    wasUserInitiatedRouteChange(migratedTurnOrigin.fromPath, migratedTurnOrigin.toPath) ||
    hasHistoricalWorkspaceContent(migratedTurnOrigin)
  ) {
    invalidateMigratedTurn();
    return;
  }
  if (migratedTurnOrigin.hadLandingCards && migratedTurnOrigin.turnElements.size > 0) {
    const anyConnected = Array.from(migratedTurnOrigin.turnElements).some(el => el.isConnected);
    if (!anyConnected && !document.querySelector('ms-code-assistant-chat')) {
      invalidateMigratedTurn();
    }
  }
};

const syncAppsUrl = (): void => {
  if (!isBrowser() || !isAistudioRawHost()) return;
  verifyAppsMigratedTurnOrigin();
  const nextPath = normalizePath(location.pathname);
  if (nextPath === currentPath) return;

  const canMigrate =
    armed &&
    !migratedTurnOrigin &&
    landingOrigin !== null &&
    landingOrigin.path === currentPath &&
    isAppsLandingPath(currentPath) &&
    isAppsConcretePath(nextPath) &&
    !wasUserInitiatedRouteChange(currentPath, nextPath) &&
    !hasHistoricalWorkspaceContent(landingOrigin);

  if (canMigrate && landingOrigin) {
    const anyLandingConnected =
      landingOrigin.turnElements.size === 0 ||
      Array.from(landingOrigin.turnElements).some(el => el.isConnected) ||
      !!document.querySelector('ms-code-assistant-chat');
    if (anyLandingConnected) {
      migratedTurnOrigin = {
        fromPath: currentPath,
        toPath: nextPath,
        submittedPrompts: new Set(landingOrigin.submittedPrompts),
        turnElements: new Set(landingOrigin.turnElements),
        hadLandingCards: landingOrigin.turnElements.size > 0,
      };
      landingOrigin = null;
      currentPath = nextPath;
      return;
    }
  }

  sessionGeneration++;
  armed = false;
  landingOrigin = null;
  migratedTurnOrigin = null;
  claimedInTurn.clear();
  if (isAistudioAppsRoute(nextPath)) {
    snapshotExistingDomAsHistorical();
  }
  currentPath = nextPath;
};

const ensureAppsRouteListener = (): void => {
  if (!isBrowser() || unsubSpaRoute) return;
  unsubSpaRoute = registerSpaRouteListener(() => {
    syncAppsUrl();
  });
};

export const getAistudioAppsTurnSessionId = (): number => {
  if (!isAistudioRawHost()) return 0;
  ensureAppsRouteListener();
  if (!currentPath && isBrowser()) {
    currentPath = normalizePath(location.pathname);
  }
  syncAppsUrl();
  return sessionGeneration;
};

export const isAistudioAppsFirstTurnMigrationAllowed = (fromPath: string, toPath: string): boolean => {
  if (!isAistudioRawHost()) return false;
  const normFrom = normalizePath(fromPath);
  const normTo = normalizePath(toPath);
  if (!isAppsLandingPath(normFrom) || !isAppsConcretePath(normTo)) return false;
  syncAppsUrl();
  if (!migratedTurnOrigin) return false;
  return migratedTurnOrigin.fromPath === normFrom && migratedTurnOrigin.toPath === normTo;
};

/** Arm `/app/apps` auto-execution for the upcoming reply and freeze prior cards as historical. */
export const notifyAistudioAppsSubmission = (): void => {
  if (!isAistudioAppsHost()) return;
  noteSubmissionGesture();
  if (!currentPath && isBrowser()) {
    currentPath = normalizePath(location.pathname);
  }
  syncAppsUrl();
  snapshotExistingDomAsHistorical();
  claimedInTurn.clear();
  migratedTurnOrigin = null;
  const capturedPrompt = readCurrentAppsComposerText();
  const nextPrompts = new Set<string>();
  if (capturedPrompt) {
    addSubmittedPromptVariants(nextPrompts, capturedPrompt);
  } else if (landingOrigin && landingOrigin.path === currentPath) {
    for (const prev of landingOrigin.submittedPrompts) {
      nextPrompts.add(prev);
    }
  }
  armed = true;
  landingOrigin = isAppsLandingPath(currentPath)
    ? {
        path: currentPath,
        submittedPrompts: nextPrompts,
        turnElements: new Set(),
      }
    : null;
};

const onWindowKeydown = (e: KeyboardEvent): void => {
  if (!isAistudioAppsHost()) return;
  const hasPrimaryModifier = (e.ctrlKey && !e.metaKey) || (e.metaKey && !e.ctrlKey);
  if (
    e.key !== 'Enter' ||
    !hasPrimaryModifier ||
    e.shiftKey ||
    e.altKey ||
    e.isComposing ||
    e.keyCode === 229
  ) {
    return;
  }
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('.monaco-editor')) return;
  if (
    !target?.closest(
      'ms-code-assistant-chat, ms-applet-generator-form, ms-autocomplete-textarea, [role="textbox"][contenteditable], textarea',
    )
  ) {
    return;
  }
  notifyAistudioAppsSubmission();
};

const onWindowClick = (e: MouseEvent): void => {
  if (!isAistudioAppsHost()) return;
  const target = e.target instanceof Element ? e.target : null;
  const form = target?.closest('ms-code-assistant-chat, ms-applet-generator-form');
  if (!form) return;
  const button = target?.closest(
    'button.send-button, button[aria-label="Send" i], button[aria-label="Build" i], button[aria-label="发送" i], button[aria-label="提交" i], button[type="submit"]',
  );
  if (!(button instanceof HTMLButtonElement)) return;
  if (
    button.disabled ||
    button.getAttribute('aria-disabled') === 'true' ||
    button.classList.contains('disabled') ||
    button.classList.contains('mat-mdc-button-disabled')
  ) {
    return;
  }
  const aria = (button.getAttribute('aria-label') || '').trim();
  const text = (button.textContent || '').trim();
  if (STOP_LABEL_RE.test(aria) || STOP_LABEL_RE.test(text)) return;
  notifyAistudioAppsSubmission();
};



/** Initialize the lightweight `/app/apps` turn gate once per document on `aistudio.google.com`. */
export const initializeAistudioAppsTurnGate = (): void => {
  if (!isAistudioRawHost() || initialized) return;
  initialized = true;
  currentPath = normalizePath(location.pathname);
  armed = false;
  landingOrigin = null;
  migratedTurnOrigin = null;
  claimedInTurn.clear();
  if (isAistudioAppsRoute()) {
    snapshotExistingDomAsHistorical();
  }

  window.addEventListener('keydown', onWindowKeydown, true);
  window.addEventListener('click', onWindowClick, true);
  ensureAppsRouteListener();
};

/** Allow auto-execution only for cards rendered after an armed submission in the current app session. */
export const canAistudioAppsAutoExecute = (element: HTMLElement | null, functionName?: string): boolean => {
  if (!isAistudioAppsHost()) return true;
  if (!element) return false;
  syncAppsUrl();

  if (functionName) {
    const enabled = (window as any).__mcpToolEnablement as string[] | undefined;
    if (Array.isArray(enabled)) {
      const isMeta = isLocalMetaTool(functionName, getKnownAdvertisedToolNames(enabled));
      if (isMeta ? enabled.length === 0 : !enabled.includes(functionName)) {
        return false;
      }
    }
  }

  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  if (historicalBlocks.has(source) || historicalBlocks.has(element)) {
    return false;
  }

  if (armed) {
    if (landingOrigin && isAppsLandingPath(currentPath)) {
      landingOrigin.turnElements.add(element);
      landingOrigin.turnElements.add(source);
    }
    return true;
  }

  historicalBlocks.add(source);
  historicalBlocks.add(element);
  return false;
};

/**
 * Reserve automatic execution once per logical `(functionName, callId, contentSignature)` within
 * an armed `/app/apps` turn so duplicate remounts dedupe without blocking other apps or turns.
 */
export const claimAistudioAppsAutoExecution = (
  element: HTMLElement | null,
  functionName: string,
  callId: string,
  contentSignature: string,
): boolean => {
  if (!isAistudioAppsHost()) return true;
  if (!canAistudioAppsAutoExecute(element, functionName)) return false;

  const key = `${functionName}:${callId}:${contentSignature}`;
  if (claimedInTurn.has(key)) return false;
  claimedInTurn.add(key);
  return true;
};

/** Reset `/app/apps` turn gate state between headless DOM test runs. */
export const resetAistudioAppsTurnGateForTests = (): void => {
  currentPath = isBrowser() ? normalizePath(location.pathname) : '';
  armed = false;
  sessionGeneration++;
  landingOrigin = null;
  migratedTurnOrigin = null;
  historicalBlocks = new WeakSet<Element>();
  claimedInTurn.clear();
  resetSpaNavigationForTests();
  if (isAistudioAppsHost()) {
    snapshotExistingDomAsHistorical();
  }
};
