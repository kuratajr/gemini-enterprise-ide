import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(moduleDir, 'package.json'), 'utf8'));

/** Build-time env var, falling back to the repository .env for bare `tsc` / test invocations. */
function readEnv(name: string): string {
  if (process.env[name] !== undefined) return process.env[name] ?? '';
  try {
    const envText = readFileSync(join(moduleDir, '..', '.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && match[1] === name) return match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // No .env in a bare checkout; treat as unset.
  }
  return '';
}

const isFirefoxBuild = readEnv('CLI_CEB_FIREFOX') === 'true';

/**
 * GA4 host access is only legitimate when both Measurement Protocol credentials exist at build
 * time. PostHog-only and telemetry-free builds must not request google-analytics.com.
 */
export function hasGaConfigured(env: (name: string) => string): boolean {
  return Boolean(env('CEB_GA_MEASUREMENT_ID') && env('CEB_GA_API_SECRET'));
}

export function buildHostPermissions(hasGa: boolean): string[] {
  return [
    '*://business.gemini.google/*',
    '*://gemini.google.com/*',
    'http://localhost/*',
    'http://127.0.0.1/*',
    'http://[::1]/*',
    ...(hasGa ? ['*://*.google-analytics.com/*'] : []),
  ];
}

export function buildBrowserSpecificSettings(isFirefox: boolean) {
  if (!isFirefox) return {};
  return {
    browser_specific_settings: {
      gecko: {
        // Project-owned add-on ID; never the upstream mcpsuperassistant.ai address.
        id: 'supper-assistant-ge@kuratajr.github.io',
        // Guarantees MV3 optional_host_permissions, scripting, host_permissions, and ESM background.type: 'module'.
        strict_min_version: '121.0',
        // Firefox 140+ built-in consent; telemetry.ts honours it.
        data_collection_permissions: { required: ['none'], optional: ['technicalAndInteraction'] },
      },
    },
  };
}

/**
 * Standard extension permissions gated by browser family: Chromium MV3 includes `'debugger'`
 * (Chromium forbids `'debugger'` in `optional_permissions` via kFlagCannotBeOptional; actual
 * `debugger.attach()` stays opt-in behind `mcp_browser_cdp_enabled`), while Firefox MV3 must
 * never include `'debugger'`.
 */
export function buildPermissions(isFirefox: boolean): chrome.runtime.ManifestPermission[] {
  return [
    'storage',
    'clipboardWrite',
    'tabs',
    'scripting',
    'activeTab',
    'alarms',
    ...(isFirefox ? [] : (['debugger'] as const)),
  ];
}

export function buildManifest(opts: { isFirefox: boolean; hasGa: boolean }) {
  return {
    manifest_version: 3,
    default_locale: 'en',
    name: 'Supper Assistant GE',
    // Chrome builds omit this block entirely; Firefox builds keep the project-owned add-on ID and
    // the data-collection consent declaration.
    ...buildBrowserSpecificSettings(opts.isFirefox),
    version: packageJson.version,
    version_name: `v${packageJson.version}`,
    description: 'Supper Assistant GE',
    host_permissions: buildHostPermissions(opts.hasGa),

    permissions: buildPermissions(opts.isFirefox),
    optional_host_permissions: ['<all_urls>'],
    options_page: 'options/index.html',
    commands: {
      'capture-page': {
        suggested_key: {
          default: 'Alt+Shift+A',
          mac: 'Alt+Shift+A',
        },
        description: 'Send current page to your AI',
      },
    },
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    action: {
      default_popup: 'popup/index.html',
      default_icon: {
        16: 'icon-16.png',
        34: 'icon-34.png',
        128: 'icon-128.png',
      },
      default_title: 'Supper Assistant GE',
    },
    // chrome_url_overrides: {
    //   newtab: 'new-tab/index.html',
    // },
    icons: {
      128: 'icon-128.png',
      34: 'icon-34.png',
      16: 'icon-16.png',
    },
    content_scripts: [
      // Scoped to Gemini Enterprise Business (business.gemini.google) and Consumer Gemini (gemini.google.com)
      {
        matches: ['*://business.gemini.google/*', '*://gemini.google.com/*'],
        js: ['content/index.iife.js'],
        run_at: 'document_idle',
      },
    ],
    // devtools_page: 'devtools/index.html',
    web_accessible_resources: [
      {
        resources: ['*.js', '*.css', 'content/*.css', '*.svg', 'icon-128.png', 'icon-34.png', 'icon-16.png'],
        matches: ['*://*/*'],
      },
    ],
    // side_panel: {
    //   default_path: 'side-panel/index.html',
    // },
  } satisfies chrome.runtime.ManifestV3;
}

const hasGa = hasGaConfigured(readEnv);

/**
 * @prop default_locale
 * if you want to support multiple languages, you can use the following reference
 * https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Internationalization
 *
 * @prop browser_specific_settings
 * Must be unique to your extension to upload to addons.mozilla.org
 * (you can delete if you only want a chrome extension)
 *
 * @prop permissions
 * Firefox doesn't support sidePanel (It will be deleted in manifest parser)
 *
 * @prop content_scripts
 * css: ['content.css'], // public folder
 */
const manifest = buildManifest({ isFirefox: isFirefoxBuild, hasGa });

export default manifest;
