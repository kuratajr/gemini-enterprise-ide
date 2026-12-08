// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import manifest, {
  buildBrowserSpecificSettings,
  buildHostPermissions,
  buildManifest,
  buildPermissions,
  hasGaConfigured,
} from './manifest';
import { ManifestParserImpl } from '../packages/dev-utils/lib/manifest-parser/impl';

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

test('shipped manifest uses the synced 0.11.0 package version and carries no upstream admin address', () => {
  assert.equal(manifest.version, '0.11.0');
  assert.equal(manifest.version_name, 'v0.11.0');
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
  assert.equal(gecko.id, 'supper-assistant-ge@kuratajr.github.io');
  assert.equal(gecko.strict_min_version, '121.0');
  assert.match(gecko.id, /^[^@\s]+@[^@\s]+$/);
  assert.deepEqual(gecko.data_collection_permissions.required, ['none']);
  assert.ok(!JSON.stringify(settings).includes('mcpsuperassistant.ai'));
});

test('Firefox MV3 manifest conversion emits module background scripts, strict CSP, and strips Chrome-only fields', () => {
  const firefoxBase = buildManifest({ isFirefox: true, hasGa: false });
  const firefoxInput = {
    ...firefoxBase,
    permissions: [...firefoxBase.permissions, 'sidePanel'],
    side_panel: { default_path: 'side-panel/index.html' },
  } as chrome.runtime.ManifestV3;

  const converted = JSON.parse(ManifestParserImpl.convertManifestToString(firefoxInput, true)) as Record<
    string,
    unknown
  >;
  const background = converted.background as { scripts?: string[]; type?: string; service_worker?: string };
  const optionsUi = converted.options_ui as { page?: string; browser_style?: boolean };
  const csp = converted.content_security_policy as { extension_pages?: string };
  const contentScripts = converted.content_scripts as Array<{ matches?: string[] }>;
  const hostPermissions = converted.host_permissions as string[];
  const permissions = converted.permissions as string[];
  const gecko = (converted.browser_specific_settings as { gecko?: { id?: string; strict_min_version?: string } })
    ?.gecko;

  assert.deepEqual(background.scripts, ['background.js']);
  assert.equal(background.type, 'module');
  assert.equal(background.service_worker, undefined);
  assert.equal(converted.version_name, undefined);
  assert.equal(optionsUi.page, 'options/index.html');
  assert.equal(converted.options_page, undefined);
  assert.equal(converted.side_panel, undefined);
  assert.ok(!permissions.includes('sidePanel'));
  assert.ok(!permissions.includes('debugger'));
  assert.equal(csp.extension_pages, "script-src 'self'; object-src 'self'");
  assert.deepEqual(contentScripts[0].matches, ['*://business.gemini.google/*', '*://gemini.google.com/*']);
  assert.deepEqual(hostPermissions, manifest.host_permissions);
  assert.ok(hostPermissions.includes('*://business.gemini.google/*'));
  assert.ok(hostPermissions.includes('*://gemini.google.com/*'));
  assert.ok(hostPermissions.includes('http://localhost/*'));
  assert.ok(hostPermissions.includes('http://127.0.0.1/*'));
  assert.ok(hostPermissions.includes('http://[::1]/*'));
  assert.equal(gecko?.id, 'supper-assistant-ge@kuratajr.github.io');
  assert.equal(gecko?.strict_min_version, '121.0');

  const chromeOutput = JSON.parse(ManifestParserImpl.convertManifestToString(manifest, false)) as Record<
    string,
    unknown
  >;
  assert.equal((chromeOutput.background as { service_worker?: string }).service_worker, 'background.js');
  assert.equal(chromeOutput.version_name, `v${manifest.version}`);
});

test('manifest is branded Supper Assistant GE and scoped strictly to business.gemini.google and gemini.google.com', () => {
  assert.equal(manifest.name, 'Supper Assistant GE');
  assert.equal(manifest.description, 'Supper Assistant GE');
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ['*://business.gemini.google/*', '*://gemini.google.com/*']);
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

test('manifest host_permissions are restricted to business.gemini.google, gemini.google.com, and local loopback MCP Hub origins', () => {
  const perms = buildHostPermissions(false);
  assert.ok(perms.includes('*://business.gemini.google/*'));
  assert.ok(perms.includes('*://gemini.google.com/*'));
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

test('Chromium MV3 declares debugger in standard permissions (never optional_permissions)', () => {
  assert.ok(buildPermissions(false).includes('debugger'));

  const chromiumManifest = buildManifest({ isFirefox: false, hasGa: false });
  assert.ok(chromiumManifest.permissions.includes('debugger'));
  assert.equal('optional_permissions' in chromiumManifest, false);

  const converted = JSON.parse(ManifestParserImpl.convertManifestToString(chromiumManifest, false)) as {
    optional_permissions?: string[];
    permissions?: string[];
  };
  assert.ok(converted.permissions?.includes('debugger'));
  assert.ok(!(converted.optional_permissions ?? []).includes('debugger'));
});

test('Firefox MV3 never includes debugger in permissions or optional_permissions', () => {
  assert.ok(!buildPermissions(true).includes('debugger'));

  const firefoxManifest = buildManifest({ isFirefox: true, hasGa: false });
  assert.ok(!firefoxManifest.permissions.includes('debugger'));
  assert.equal('optional_permissions' in firefoxManifest, false);

  const converted = JSON.parse(ManifestParserImpl.convertManifestToString(firefoxManifest, true)) as {
    optional_permissions?: string[];
    permissions?: string[];
  };
  assert.ok(!(converted.permissions ?? []).includes('debugger'));
  assert.ok(!(converted.optional_permissions ?? []).includes('debugger'));
});
