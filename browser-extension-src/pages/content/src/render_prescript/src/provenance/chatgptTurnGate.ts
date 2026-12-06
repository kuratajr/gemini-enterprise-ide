// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * ChatGPT conversation identity for the site's first-ID allocation.
 *
 * ChatGPT serves a brand-new chat at `/` and only rewrites the URL to `/c/<id>` once the first
 * turn is actually created. That rewrite can happen while a manual tool Run is still in flight,
 * or between the result arriving and the delayed auto-insert/auto-submit. It is the site's own
 * route assignment, not a user navigation, so the pending result must stay attached to the same
 * conversation — exactly once.
 *
 * Acceptance requires all of:
 *  - a landing origin was recorded on `/` (the tool run started on a new chat),
 *  - the composer DOM node captured then is still that same connected node,
 *  - the transition was not caused by an explicit navigation gesture (history link/item, or
 *    back/forward). A click on the composer's own Send control is a submission, not navigation.
 *
 * Every other route change invalidates the turn and advances the session generation, so results
 * from an abandoned chat can never leak into another conversation.
 */

import { registerSpaRouteListener, resetSpaNavigationForTests, wasExplicitNavRouteChange } from './spaNavigation';

const CHATGPT_HOST = 'chatgpt.com';

const isBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof document !== 'undefined' && typeof location !== 'undefined';

/** True for `chatgpt.com` and its subdomains. */
export const isChatGptHostname = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === CHATGPT_HOST || host.endsWith(`.${CHATGPT_HOST}`);
};

export const isChatGptHost = (): boolean => isBrowser() && isChatGptHostname(location.hostname);

/** Pathname identity: query/hash and trailing slashes never change the conversation. */
export const normalizeChatGptPath = (path: string): string => {
  const clean = (path.split(/[?#]/)[0] || '/').replace(/\/+$/, '');
  return clean || '/';
};

/** Same conversation on ChatGPT means the same pathname (`?model=`/hint params are not identity). */
export const isSameChatGptConversationPath = (fromPath: string, toPath: string): boolean =>
  normalizeChatGptPath(fromPath) === normalizeChatGptPath(toPath);

/** New-chat landing route (`/`). */
export const isChatGptNewChatPath = (path: string): boolean => normalizeChatGptPath(path) === '/';

/** The default new chat receives an ID at exactly `/c/<id>`. */
export const isChatGptConcreteChatPath = (path: string): boolean =>
  /^\/c\/[^/]+$/.test(normalizeChatGptPath(path));

/** Composer identity anchor; mirrors the ChatGPTAdapter composer selectors (first match wins). */
const COMPOSER_SELECTORS = [
  '#prompt-textarea',
  '.ProseMirror[contenteditable="true"]',
  'div[contenteditable="true"][data-id*="prompt"]',
  'textarea#mobile-composer-prompt',
];

/** Route strings the shared tracker records verbatim (pathname + search). */
const getLivePathWithSearch = (): string => `${location.pathname}${location.search}`;

const resolveComposerElement = (): Element | null => {
  for (const selector of COMPOSER_SELECTORS) {
    const el = document.querySelector(selector);
    if (el) return el;
  }
  return null;
};

interface LandingOrigin {
  /** Normalized pathname used for conversation identity. */
  path: string;
  composer: Element;
}

interface AcceptedAssignment {
  fromPath: string;
  toPath: string;
  fromRawPath: string;
  toRawPath: string;
  composer: Element;
}

let currentPath = '';
let currentRawPath = '';
let sessionGeneration = 0;
let landingOrigin: LandingOrigin | null = null;
let acceptedAssignment: AcceptedAssignment | null = null;
let unsubSpaRoute: (() => void) | null = null;

const syncCurrentRoute = (): void => {
  currentPath = normalizeChatGptPath(location.pathname);
  currentRawPath = getLivePathWithSearch();
};

const isContinuityIntact = (origin: { composer: Element }): boolean =>
  origin.composer.isConnected && resolveComposerElement() === origin.composer;

const invalidateTurn = (): void => {
  landingOrigin = null;
  acceptedAssignment = null;
  sessionGeneration++;
};

const verifyAcceptedAssignment = (): void => {
  const accepted = acceptedAssignment;
  if (!accepted) return;
  if (!isContinuityIntact(accepted)) {
    invalidateTurn();
    return;
  }
  if (normalizeChatGptPath(location.pathname) !== accepted.toPath) {
    invalidateTurn();
    return;
  }
  if (wasExplicitNavRouteChange(accepted.fromRawPath, accepted.toRawPath)) {
    invalidateTurn();
  }
};

const syncChatGptUrl = (): void => {
  if (!isBrowser() || !isChatGptHost()) return;
  if (!currentPath) syncCurrentRoute();
  verifyAcceptedAssignment();
  const nextPath = normalizeChatGptPath(location.pathname);
  const nextRawPath = getLivePathWithSearch();
  if (nextPath === currentPath) {
    // Query-only changes (model/hint params) never change conversation identity.
    currentRawPath = nextRawPath;
    return;
  }

  const fromPath = currentPath;
  const fromRawPath = currentRawPath;
  const landing = landingOrigin;
  const canAccept =
    !acceptedAssignment &&
    landing !== null &&
    landing.path === fromPath &&
    isChatGptNewChatPath(fromPath) &&
    isChatGptConcreteChatPath(nextPath) &&
    isContinuityIntact(landing) &&
    !wasExplicitNavRouteChange(fromRawPath, nextRawPath);

  if (canAccept && landing) {
    acceptedAssignment = {
      fromPath,
      toPath: nextPath,
      fromRawPath,
      toRawPath: nextRawPath,
      composer: landing.composer,
    };
    landingOrigin = null;
    currentPath = nextPath;
    currentRawPath = nextRawPath;
    return;
  }

  invalidateTurn();
  currentPath = nextPath;
  currentRawPath = nextRawPath;
};

/** Record the new-chat landing (and its composer) so a later `/` -> `/c/<id>` can be attributed. */
const armLandingOrigin = (): void => {
  if (!isChatGptNewChatPath(currentPath)) {
    landingOrigin = null;
    return;
  }
  if (landingOrigin && landingOrigin.path === currentPath) return;
  const composer = resolveComposerElement();
  if (composer) landingOrigin = { path: currentPath, composer };
};

const ensureChatGptTracking = (): void => {
  if (!isBrowser() || unsubSpaRoute) return;
  unsubSpaRoute = registerSpaRouteListener(() => syncChatGptUrl());
};

/**
 * Stable per-conversation id, captured when a tool run starts. It only advances when the turn is
 * invalidated (real navigation / replaced chat / other concrete id), never for the site's own
 * first-ID allocation.
 */
export const getChatGptTurnSessionId = (): number => {
  if (!isChatGptHost()) return 0;
  ensureChatGptTracking();
  syncChatGptUrl();
  armLandingOrigin();
  return sessionGeneration;
};

/** True only for the accepted `/` -> `/c/<id>` assignment of the live conversation. */
export const isChatGptFirstTurnIdAssignmentAllowed = (fromPath: string, toPath: string): boolean => {
  if (!isChatGptHost()) return false;
  ensureChatGptTracking();
  syncChatGptUrl();
  const accepted = acceptedAssignment;
  if (!accepted) return false;
  return (
    accepted.fromPath === normalizeChatGptPath(fromPath) && accepted.toPath === normalizeChatGptPath(toPath)
  );
};

export const initializeChatGptTurnGate = (): void => {
  if (!isChatGptHost()) return;
  if (!currentPath) syncCurrentRoute();
  ensureChatGptTracking();
  syncChatGptUrl();
};

export const resetChatGptTurnGateForTests = (): void => {
  if (isBrowser()) {
    syncCurrentRoute();
  } else {
    currentPath = '';
    currentRawPath = '';
  }
  sessionGeneration++;
  landingOrigin = null;
  acceptedAssignment = null;
  resetSpaNavigationForTests();
};
