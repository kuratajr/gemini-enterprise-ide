// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import { en } from '../lib/i18n/locales/en.js';
import { vi } from '../lib/i18n/locales/vi.js';
import { zhCN } from '../lib/i18n/locales/zh-CN.js';
import {
  SUPPORTED_LOCALES,
  UI_LANGUAGE_STORAGE_KEY,
  UI_LANGUAGE_SYNC_STORAGE_KEY,
  ensureI18nInitialized,
  formatMessage,
  getI18nSnapshot,
  getLanguagePreference,
  getLocale,
  normalizeLanguagePreference,
  resetI18nForTesting,
  resolveLocale,
  setLanguagePreference,
  subscribeI18n,
  t,
  translateForLocale,
} from '../lib/i18n/core.js';

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{(\w+)\}/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

test('en, vi, and zh-CN catalogs have identical keys and non-empty strings', () => {
  const enKeys = Object.keys(en).sort();
  const viKeys = Object.keys(vi).sort();
  const zhKeys = Object.keys(zhCN).sort();
  assert.deepEqual(viKeys, enKeys);
  assert.deepEqual(zhKeys, enKeys);
  assert.deepEqual([...SUPPORTED_LOCALES], ['en', 'vi', 'zh-CN']);

  for (const key of enKeys as Array<keyof typeof en>) {
    assert.ok(typeof en[key] === 'string' && en[key].trim().length > 0, `Empty en value for ${key}`);
    assert.ok(typeof vi[key] === 'string' && vi[key].trim().length > 0, `Empty vi value for ${key}`);
    assert.ok(typeof zhCN[key] === 'string' && zhCN[key].trim().length > 0, `Empty zh-CN value for ${key}`);
  }
});

test('en, vi, and zh-CN catalogs have matching placeholder variables', () => {
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    const enVars = extractPlaceholders(en[key]);
    const viVars = extractPlaceholders(vi[key]);
    const zhVars = extractPlaceholders(zhCN[key]);
    assert.deepEqual(viVars, enVars, `Placeholder mismatch in vi for key "${key}"`);
    assert.deepEqual(zhVars, enVars, `Placeholder mismatch in zh-CN for key "${key}"`);
  }
});

test('resolveLocale handles auto browser languages (en, vi, zh) and explicit overrides', () => {
  assert.equal(resolveLocale('auto', 'vi'), 'vi');
  assert.equal(resolveLocale('auto', 'vi-VN'), 'vi');
  assert.equal(resolveLocale('auto', ['vi-VN', 'en-US']), 'vi');
  assert.equal(resolveLocale('auto', ['en-US', 'vi-VN']), 'en');
  assert.equal(resolveLocale('auto', 'zh'), 'zh-CN');
  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLocale('auto', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(resolveLocale('auto', 'zh-TW'), 'zh-CN');
  assert.equal(resolveLocale('auto', ['en-US', 'zh-CN']), 'en');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(resolveLocale('auto', 'fr-FR'), 'en');
  assert.equal(resolveLocale('auto', []), 'en');
  assert.equal(resolveLocale('en', 'zh-CN'), 'en');
  assert.equal(resolveLocale('en', 'vi-VN'), 'en');
  assert.equal(resolveLocale('vi', 'en-US'), 'vi');
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(normalizeLanguagePreference('invalid'), 'auto');
  assert.equal(normalizeLanguagePreference('vi'), 'vi');
  assert.equal(normalizeLanguagePreference('zh-CN'), 'zh-CN');
  assert.equal(normalizeLanguagePreference('en'), 'en');
});

test('zh-CN catalog omits spaces between Chinese characters and ASCII tokens', () => {
  const cjkAsciiSpace = /(?:[\u4e00-\u9fff]\s+[A-Za-z0-9{]|[A-Za-z0-9}]\s+[\u4e00-\u9fff])/;
  for (const [key, value] of Object.entries(zhCN)) {
    assert.ok(!cjkAsciiSpace.test(value), `Unexpected space between CJK and ASCII in "${key}": ${value}`);
  }
});

test('formatMessage interpolates known placeholders and preserves unknown ones', () => {
  assert.equal(formatMessage('Hello {name}, {count} tools', { name: 'MCP', count: 5 }), 'Hello MCP, 5 tools');
  assert.equal(formatMessage('Keep {unknown} intact {ok}', { ok: 1 }), 'Keep {unknown} intact 1');
  assert.equal(translateForLocale('zh-CN', 'tools.enabledSummary', { enabled: 3, total: 8 }), '已启用3/8');
  assert.equal(translateForLocale('vi', 'tools.enabledSummary', { enabled: 3, total: 8 }), 'Đã bật 3/8');
  assert.equal(translateForLocale('en', 'tools.enabledSummary', { enabled: 3, total: 8 }), '3 of 8 enabled');
  assert.equal(translateForLocale('vi', 'settings.swarmMaxWorkersDesc', { min: 4, max: 12 }).includes('4-12'), true);
});

test('reactive i18n store switches cleanly across en, vi, and zh-CN with stable snapshots', async () => {
  resetI18nForTesting('auto', 'en-US');
  const firstSnapshot = getI18nSnapshot();
  assert.equal(getLocale(), 'en');
  assert.equal(t('card.run'), 'Run');
  assert.strictEqual(getI18nSnapshot(), firstSnapshot);

  let notifications = 0;
  const unsubscribe = subscribeI18n(() => {
    notifications += 1;
  });

  await setLanguagePreference('vi');
  const viSnapshot = getI18nSnapshot();
  assert.equal(notifications, 1);
  assert.equal(viSnapshot.preference, 'vi');
  assert.equal(viSnapshot.locale, 'vi');
  assert.equal(t('card.run'), 'Chạy');
  assert.strictEqual(getI18nSnapshot(), viSnapshot);

  // Setting the same preference is a no-op and does not fire listeners or replace snapshot.
  await setLanguagePreference('vi');
  assert.equal(notifications, 1);
  assert.strictEqual(getI18nSnapshot(), viSnapshot);

  await setLanguagePreference('zh-CN');
  const zhSnapshot = getI18nSnapshot();
  assert.equal(notifications, 2);
  assert.equal(zhSnapshot.preference, 'zh-CN');
  assert.equal(zhSnapshot.locale, 'zh-CN');
  assert.equal(t('card.run'), '运行');
  assert.strictEqual(getI18nSnapshot(), zhSnapshot);

  await setLanguagePreference('en');
  assert.equal(notifications, 3);
  assert.equal(getLocale(), 'en');
  assert.equal(t('card.run'), 'Run');
  unsubscribe();
});

test('storage sync reads/writes both mcp-ui-language and mcp_ui_language and reacts to storage.onChanged', async () => {
  const g = globalThis as Record<string, unknown>;
  const prevBrowser = g.browser;
  const prevChrome = g.chrome;

  const store: Record<string, unknown> = {
    [UI_LANGUAGE_STORAGE_KEY]: 'zh-CN',
    [UI_LANGUAGE_SYNC_STORAGE_KEY]: 'vi',
  };
  let onChangedCallback: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const writtenPayloads: Array<Record<string, unknown>> = [];

  g.browser = {
    storage: {
      local: {
        get: async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in store) out[key] = store[key];
          }
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          writtenPayloads.push({ ...items });
          Object.assign(store, items);
        },
      },
      onChanged: {
        addListener: (cb: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void) => {
          onChangedCallback = cb;
        },
      },
    },
  };
  delete g.chrome;

  try {
    resetI18nForTesting('auto', 'en-US', { reinitialize: true });
    ensureI18nInitialized();
    // Flush microtasks for initial storage.local.get()
    await Promise.resolve();
    await Promise.resolve();

    // Sync key ('mcp_ui_language') takes precedence on initial load.
    assert.equal(getLanguagePreference(), 'vi');
    assert.equal(getLocale(), 'vi');
    assert.equal(t('card.run'), 'Chạy');

    // Calling setLanguagePreference writes BOTH keys atomically.
    await setLanguagePreference('en');
    assert.equal(writtenPayloads.length, 1);
    assert.deepEqual(writtenPayloads[0], {
      [UI_LANGUAGE_STORAGE_KEY]: 'en',
      [UI_LANGUAGE_SYNC_STORAGE_KEY]: 'en',
    });
    assert.equal(t('card.run'), 'Run');

    // External context updating only 'mcp_ui_language' triggers live reactive update.
    let notified = 0;
    const unsub = subscribeI18n(() => {
      notified += 1;
    });
    assert.ok(onChangedCallback !== null, 'storage.onChanged listener should be attached');
    onChangedCallback({ [UI_LANGUAGE_SYNC_STORAGE_KEY]: { newValue: 'vi' } }, 'local');
    assert.equal(notified, 1);
    assert.equal(getLanguagePreference(), 'vi');
    assert.equal(getLocale(), 'vi');
    assert.equal(t('card.run'), 'Chạy');

    // Non-local storage changes are ignored.
    onChangedCallback({ [UI_LANGUAGE_SYNC_STORAGE_KEY]: { newValue: 'en' } }, 'sync');
    assert.equal(notified, 1);
    assert.equal(getLocale(), 'vi');

    // Legacy key change also updates cleanly.
    onChangedCallback({ [UI_LANGUAGE_STORAGE_KEY]: { newValue: 'en' } }, 'local');
    assert.equal(notified, 2);
    assert.equal(getLocale(), 'en');
    assert.equal(t('card.run'), 'Run');
    unsub();
  } finally {
    if (prevBrowser === undefined) {
      delete g.browser;
    } else {
      g.browser = prevBrowser;
    }
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    resetI18nForTesting('auto', 'en-US');
  }
});
