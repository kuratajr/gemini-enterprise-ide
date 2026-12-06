// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  getGeminiTurnSessionId,
  isGeminiConcreteChatPath,
  isGeminiFirstTurnMigrationAllowed,
  isGeminiHost,
  isGeminiNewChatPath,
} from './geminiTurnGate';
import {
  getAistudioAppsTurnSessionId,
  isAistudioAppsConcretePath,
  isAistudioAppsFirstTurnMigrationAllowed,
  isAistudioAppsHost,
  isAistudioAppsLandingPath,
  isAistudioRawHost,
} from './aistudioAppsTurnGate';
import {
  getAistudioPlaygroundTurnSessionId,
  isAistudioHost,
  isAistudioPlaygroundFirstTurnMigrationAllowed,
} from './aistudioTurnGate';
import {
  getChatGptTurnSessionId,
  isChatGptConcreteChatPath,
  isChatGptFirstTurnIdAssignmentAllowed,
  isChatGptHost,
  isChatGptHostname,
  isChatGptNewChatPath,
  isSameChatGptConversationPath,
} from './chatgptTurnGate';
import {
  getGeminiBusinessTurnSessionId,
  isGeminiBusinessFirstTurnMigrationAllowed,
  isGeminiBusinessNewChatPath,
  isGeminiBusinessSessionPath,
} from './geminiBusinessTurnGate';
import { GEMINI_BUSINESS_HOST, isGeminiBusinessHost } from '../../../utils/shadowDomTraversal';

const GEMINI_HOST_RE = /(?:^|\.)gemini\.google\.com$/i;
const AISTUDIO_HOST_RE = /(?:^|\.)aistudio\.google\.com$/i;

function parseHref(href: string): URL | null {
  if (!href) return null;
  try {
    const base = typeof location !== 'undefined' ? location.origin : 'https://localhost';
    return new URL(href, base);
  } catch {
    return null;
  }
}

function getGeminiUserPrefix(pathname: string): string {
  const match = /^\/u\/(\d+)(?:\/|$)/i.exec(pathname);
  return match ? match[1] : '';
}

export function isFirstTurnIdMigration(fromHref: string, toHref: string): boolean {
  if (!fromHref || !toHref || fromHref === toHref) return false;
  const fromUrl = parseHref(fromHref);
  const toUrl = parseHref(toHref);
  if (!fromUrl || !toUrl || fromUrl.origin !== toUrl.origin) return false;
  if (fromUrl.hostname.toLowerCase() === GEMINI_BUSINESS_HOST) {
    if (isGeminiBusinessNewChatPath(fromUrl.pathname) && isGeminiBusinessSessionPath(toUrl.pathname)) {
      return isGeminiBusinessFirstTurnMigrationAllowed(fromUrl.pathname, toUrl.pathname);
    }
    return false;
  }
  if (GEMINI_HOST_RE.test(fromUrl.hostname)) {
    if (
      getGeminiUserPrefix(fromUrl.pathname) !== getGeminiUserPrefix(toUrl.pathname) ||
      !isGeminiNewChatPath(fromUrl.pathname) ||
      !isGeminiConcreteChatPath(toUrl.pathname)
    ) {
      return false;
    }
    return isGeminiFirstTurnMigrationAllowed(
      `${fromUrl.pathname}${fromUrl.search}`,
      `${toUrl.pathname}${toUrl.search}`,
    );
  }
  if (AISTUDIO_HOST_RE.test(fromUrl.hostname)) {
    if (isAistudioAppsLandingPath(fromUrl.pathname) && isAistudioAppsConcretePath(toUrl.pathname)) {
      return isAistudioAppsFirstTurnMigrationAllowed(fromUrl.pathname, toUrl.pathname);
    }
    if (isAistudioHost()) {
      return isAistudioPlaygroundFirstTurnMigrationAllowed(fromHref, toHref);
    }
  }
  if (isChatGptHostname(fromUrl.hostname) && isChatGptHostname(toUrl.hostname)) {
    if (isChatGptNewChatPath(fromUrl.pathname) && isChatGptConcreteChatPath(toUrl.pathname)) {
      return isChatGptFirstTurnIdAssignmentAllowed(fromUrl.pathname, toUrl.pathname);
    }
  }
  return false;
}

export function isSameConversationHref(fromHref: string, toHref: string): boolean {
  if (!fromHref || !toHref) return true;
  if (fromHref === toHref) return true;
  const fromUrl = parseHref(fromHref);
  const toUrl = parseHref(toHref);
  // On ChatGPT the conversation identity is the pathname; model/hint query params are not.
  if (
    fromUrl &&
    toUrl &&
    fromUrl.origin === toUrl.origin &&
    isChatGptHostname(fromUrl.hostname) &&
    isChatGptHostname(toUrl.hostname) &&
    isSameChatGptConversationPath(fromUrl.pathname, toUrl.pathname)
  ) {
    return true;
  }
  return isFirstTurnIdMigration(fromHref, toHref);
}

export function getCurrentConversationSessionId(): number | null {
  if (isGeminiBusinessHost()) return getGeminiBusinessTurnSessionId();
  if (isGeminiHost()) return getGeminiTurnSessionId();
  if (isAistudioRawHost() && isAistudioAppsHost()) return getAistudioAppsTurnSessionId();
  if (isAistudioRawHost() && isAistudioHost()) return getAistudioPlaygroundTurnSessionId();
  if (isChatGptHost()) return getChatGptTurnSessionId();
  return null;
}

export function isSameConversationContext(
  originHref: string,
  currentHref: string,
  originSessionId?: number | null,
): boolean {
  if (originSessionId !== undefined && originSessionId !== null) {
    const currentSessionId = getCurrentConversationSessionId();
    if (currentSessionId !== null && currentSessionId !== originSessionId) {
      return false;
    }
  }
  return isSameConversationHref(originHref, currentHref);
}
