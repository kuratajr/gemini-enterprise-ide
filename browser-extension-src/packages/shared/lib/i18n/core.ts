// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { en, type MessageKey } from './locales/en.js';
import { vi } from './locales/vi.js';
import { zhCN } from './locales/zh-CN.js';
import {
  SUPPORTED_LOCALES,
  type I18nSnapshot,
  type LanguagePreference,
  type TranslationParams,
  type UiLocale,
} from './types.js';

export { SUPPORTED_LOCALES };

export const UI_LANGUAGE_STORAGE_KEY = 'mcp-ui-language';
export const UI_LANGUAGE_SYNC_STORAGE_KEY = 'mcp_ui_language';

const CATALOGS: Record<UiLocale, Record<MessageKey, string>> = {
  en,
  vi,
  'zh-CN': zhCN,
};

interface StorageChangeLike {
  newValue?: unknown;
}

interface StorageAreaLike {
  get?: (keys: string[]) => Promise<Record<string, unknown>> | void;
  set?: (items: Record<string, unknown>) => Promise<void> | void;
}

interface ExtensionApiLike {
  storage?: {
    local?: StorageAreaLike;
    onChanged?: {
      addListener?: (cb: (changes: Record<string, StorageChangeLike>, areaName: string) => void) => void;
    };
  };
}

export function normalizeLanguagePreference(value: unknown): LanguagePreference {
  if (value === 'en' || value === 'vi' || value === 'zh-CN' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function getBrowserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') {
    return [];
  }
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  return navigator.language ? [navigator.language] : [];
}

export function resolveLocale(
  pref: LanguagePreference,
  browserLanguages?: readonly string[] | string,
): UiLocale {
  if (pref === 'en' || pref === 'vi' || pref === 'zh-CN') {
    return pref;
  }
  const candidates =
    typeof browserLanguages === 'string'
      ? [browserLanguages]
      : browserLanguages ?? getBrowserLanguages();
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const lower = candidate.toLowerCase();
    if (lower === 'vi' || lower.startsWith('vi-') || lower.startsWith('vi_')) return 'vi';
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('en')) return 'en';
  }
  return 'en';
}

export function formatMessage(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (fullMatch, token: string) => {
    if (Object.prototype.hasOwnProperty.call(params, token)) {
      const value = params[token];
      return value === undefined || value === null ? '' : String(value);
    }
    return fullMatch;
  });
}

export function translateForLocale(
  locale: UiLocale,
  key: MessageKey,
  params?: TranslationParams,
): string {
  const catalog = CATALOGS[locale] ?? en;
  const template = catalog[key] ?? en[key] ?? key;
  return formatMessage(template, params);
}

let currentPreference: LanguagePreference = 'auto';
let currentLocale: UiLocale = resolveLocale('auto');
let currentSnapshot: I18nSnapshot = { preference: currentPreference, locale: currentLocale };
let initialized = false;
let storageListenerAttached = false;
let stateVersion = 0;
const listeners = new Set<() => void>();

function updateSnapshot(nextPref: LanguagePreference, nextLocale: UiLocale): void {
  if (currentPreference === nextPref && currentLocale === nextLocale) {
    return;
  }
  stateVersion += 1;
  currentPreference = nextPref;
  currentLocale = nextLocale;
  currentSnapshot = { preference: nextPref, locale: nextLocale };
  listeners.forEach(listener => {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  });
}

function getExtensionApi(): ExtensionApiLike | undefined {
  const globalApi = globalThis as { browser?: ExtensionApiLike; chrome?: ExtensionApiLike };
  return globalApi.browser ?? globalApi.chrome;
}

export function ensureI18nInitialized(): void {
  if (initialized) return;
  initialized = true;

  const extensionApi = getExtensionApi();
  const localArea = extensionApi?.storage?.local;

  if (localArea && typeof localArea.get === 'function') {
    const initVersion = stateVersion;
    try {
      const maybePromise = localArea.get([UI_LANGUAGE_SYNC_STORAGE_KEY, UI_LANGUAGE_STORAGE_KEY]);
      if (maybePromise && typeof (maybePromise as Promise<Record<string, unknown>>).then === 'function') {
        void (maybePromise as Promise<Record<string, unknown>>)
          .then(result => {
            if (stateVersion !== initVersion || !result) return;
            const hasSyncKey =
              UI_LANGUAGE_SYNC_STORAGE_KEY in result && result[UI_LANGUAGE_SYNC_STORAGE_KEY] !== undefined;
            const hasLegacyKey =
              UI_LANGUAGE_STORAGE_KEY in result && result[UI_LANGUAGE_STORAGE_KEY] !== undefined;
            if (!hasSyncKey && !hasLegacyKey) return;
            const rawPref = hasSyncKey
              ? result[UI_LANGUAGE_SYNC_STORAGE_KEY]
              : result[UI_LANGUAGE_STORAGE_KEY];
            const nextPref = normalizeLanguagePreference(rawPref);
            updateSnapshot(nextPref, resolveLocale(nextPref));
          })
          .catch(() => {
            /* ignore storage read errors in restricted contexts */
          });
      }
    } catch {
      /* ignore synchronous storage API errors */
    }
  }

  const onChanged = extensionApi?.storage?.onChanged;
  if (!storageListenerAttached && onChanged && typeof onChanged.addListener === 'function') {
    storageListenerAttached = true;
    try {
      onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        const entry = changes?.[UI_LANGUAGE_SYNC_STORAGE_KEY] ?? changes?.[UI_LANGUAGE_STORAGE_KEY];
        if (!entry) return;
        const nextPref = normalizeLanguagePreference(entry.newValue);
        updateSnapshot(nextPref, resolveLocale(nextPref));
      });
    } catch {
      /* ignore listener errors */
    }
  }
}

export function getLocale(): UiLocale {
  ensureI18nInitialized();
  return currentLocale;
}

export function getLanguagePreference(): LanguagePreference {
  ensureI18nInitialized();
  return currentPreference;
}

export function getI18nSnapshot(): I18nSnapshot {
  ensureI18nInitialized();
  return currentSnapshot;
}

export function t(key: MessageKey, params?: TranslationParams): string {
  return translateForLocale(getLocale(), key, params);
}

export async function setLanguagePreference(pref: LanguagePreference): Promise<void> {
  ensureI18nInitialized();
  const normalized = normalizeLanguagePreference(pref);
  updateSnapshot(normalized, resolveLocale(normalized));

  const localArea = getExtensionApi()?.storage?.local;
  if (localArea && typeof localArea.set === 'function') {
    try {
      await localArea.set({
        [UI_LANGUAGE_STORAGE_KEY]: normalized,
        [UI_LANGUAGE_SYNC_STORAGE_KEY]: normalized,
      });
    } catch {
      /* in-memory state already updated */
    }
  }
}

export function subscribeI18n(listener: () => void): () => void {
  ensureI18nInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetI18nForTesting(
  pref: LanguagePreference = 'auto',
  browserLanguages?: readonly string[] | string,
  options?: { reinitialize?: boolean },
): void {
  initialized = !(options?.reinitialize ?? false);
  if (options?.reinitialize) {
    storageListenerAttached = false;
  }
  stateVersion += 1;
  const normalized = normalizeLanguagePreference(pref);
  const nextLocale = resolveLocale(normalized, browserLanguages);
  currentPreference = normalized;
  currentLocale = nextLocale;
  currentSnapshot = { preference: normalized, locale: nextLocale };
  listeners.clear();
}
