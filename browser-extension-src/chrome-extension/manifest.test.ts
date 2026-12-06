// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import manifest, { buildBrowserSpecificSettings, buildHostPermissions, hasGaConfigured } from './manifest';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), 'public');

const envOf = (values: Record<string, string>) => (name: string) => values[name] ?? '';

test('PostHog-only builds never request the Google Analytics host', () => {
  const hasGa = hasGaConfigured(envOf({ CEB_POSTHOG_KEY: 'phc_test' }));
  assert.equal(hasGa, false);
  assert.ok(!buildHostPermissions(hasGa).includes('*://*.google-analytics.com/*'));
});

test('GA host is included only when both GA build keys are present', () => {
  assert.equal(hasGaConfigured(envOf({ CEB_GA_MEASUREMENT_ID: 'G-TEST' })), false);
  assert.equal(hasGaConfigured(envOf({ CEB_GA_API_SECRET: 'secret' })), false);

  const hasGa = hasGaConfigured(envOf({ CEB_GA_MEASUREMENT_ID: 'G-TEST', CEB_GA_API_SECRET: 'secret' }));
  assert.equal(hasGa, true);
  assert.ok(buildHostPermissions(hasGa).includes('*://*.google-analytics.com/*'));
});

test('shipped manifest uses the package version and carries no upstream admin address', () => {
  assert.equal(manifest.version_name, `v${manifest.version}`);
  assert.ok(!JSON.stringify(manifest).includes('admin@mcpsuperassistant.ai'));
});

test('Chrome builds omit browser_specific_settings entirely', () => {
  assert.deepEqual(buildBrowserSpecificSettings(false), {});
});

test('Firefox builds keep a valid project-owned gecko id without the upstream address', () => {
  const settings = buildBrowserSpecificSettings(true);
  const gecko = settings.browser_specific_settings?.gecko;
  assert.ok(gecko, 'gecko settings must be present for Firefox builds');
  assert.equal(gecko.id, 'mcp-superassistant-g@andrewngcanton-gif.github.io');
  assert.match(gecko.id, /^[^@\s]+@[^@\s]+$/);
  assert.deepEqual(gecko.data_collection_permissions.required, ['none']);
  assert.ok(!JSON.stringify(settings).includes('mcpsuperassistant.ai'));
});

test('manifest is branded Supper Assistant GE and scoped strictly to business.gemini.google', () => {
  assert.equal(manifest.name, 'Supper Assistant GE');
  assert.equal(manifest.description, 'Supper Assistant GE');
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ['*://business.gemini.google/*']);
});

test('manifest enables toolbar action popup with existing popup assets and icons', () => {
  assert.equal(manifest.action?.default_popup, 'popup/index.html');
  assert.equal(manifest.action?.default_title, 'Supper Assistant GE');

  const icons = manifest.action?.default_icon as Record<number, string> | undefined;
  assert.ok(icons, 'action.default_icon must be defined');
  assert.equal(icons[16], 'icon-16.png');
  assert.equal(icons[34], 'icon-34.png');
  assert.equal(icons[128], 'icon-128.png');

  for (const relPath of [
    manifest.action.default_popup,
    'popup/popup.css',
    'popup/popup.js',
    icons[16],
    icons[34],
    icons[128],
  ]) {
    assert.equal(existsSync(join(publicDir, relPath)), true, `Missing public asset: ${relPath}`);
  }
});

test('manifest host_permissions are restricted to business.gemini.google and local loopback MCP Hub origins', () => {
  const perms = buildHostPermissions(false);
  assert.ok(perms.includes('*://business.gemini.google/*'));
  assert.ok(perms.includes('http://localhost/*'));
  assert.ok(perms.includes('http://127.0.0.1/*'));
  assert.ok(perms.includes('http://[::1]/*'));
  assert.ok(!perms.includes('*://*.github.com/*'));
  assert.ok(!perms.includes('*://*.x.com/*'));
  assert.ok(!perms.includes('*://*.chatgpt.com/*'));
  assert.ok(!perms.includes('*://*.gemini.google.com/*'));
});

test('manifest permissions and public assets support Powertools Dashboard and browser_screenshot_tab', () => {
  for (const perm of ['storage', 'tabs', 'activeTab', 'scripting']) {
    assert.ok(manifest.permissions.includes(perm), `Missing manifest permission: ${perm}`);
  }
  assert.ok(manifest.optional_host_permissions.includes('<all_urls>'));

  for (const relPath of ['dashboard/index.html', 'dashboard/dashboard.css', 'dashboard/dashboard.js']) {
    assert.equal(existsSync(join(publicDir, relPath)), true, `Missing dashboard asset: ${relPath}`);
  }
});
