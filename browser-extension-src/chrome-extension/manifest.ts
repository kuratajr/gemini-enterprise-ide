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
    '*://*.perplexity.ai/*',
    '*://*.chat.openai.com/*',
    '*://*.chatgpt.com/*',
    '*://*.grok.com/*',
    '*://*.x.com/*',
    '*://*.twitter.com/*',
    '*://*.gemini.google.com/*',
    '*://business.gemini.google/*',
    '*://*.aistudio.google.com/*',
    '*://*.openrouter.ai/*',
    ...(hasGa ? ['*://*.google-analytics.com/*'] : []),
    '*://*.chat.deepseek.com/*',
    '*://*.t3.chat/*',
    '*://*.chat.mistral.ai/*',
    '*://*.github.com/*',
    '*://*.copilot.github.com/*',
    '*://*.kimi.com/*',
    '*://*.kimi.ai/*',
    '*://*.chat.z.ai/*',
    '*://*.chat.qwen.ai/*',
    '*://*.claude.ai/*',
    'http://localhost/*',
    'http://127.0.0.1/*',
    'http://[::1]/*',
  ];
}

export function buildBrowserSpecificSettings(isFirefox: boolean) {
  if (!isFirefox) return {};
  return {
    browser_specific_settings: {
      gecko: {
        // Project-owned add-on ID; never the upstream mcpsuperassistant.ai address.
        id: 'mcp-superassistant-g@andrewngcanton-gif.github.io',
        // Firefox 140+ built-in consent; telemetry.ts honours it.
        data_collection_permissions: { required: ['none'], optional: ['technicalAndInteraction'] },
      },
    },
  };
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
const manifest = {
  manifest_version: 3,
  default_locale: 'en',
  name: 'MCP SuperAssistant G',
  // Chrome builds omit this block entirely; Firefox builds keep the project-owned add-on ID and
  // the data-collection consent declaration.
  ...buildBrowserSpecificSettings(isFirefoxBuild),
  version: packageJson.version,
  version_name: `v${packageJson.version}`,
  description: 'MCP SuperAssistant G',
  host_permissions: buildHostPermissions(hasGa),

  permissions: ['storage', 'clipboardWrite', 'tabs', 'scripting', 'activeTab', 'alarms'],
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
    default_title: 'MCP SuperAssistant G',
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
    // {
    //   matches: ['http://*/*', 'https://*/*', '<all_urls>'],
    //   js: ['content/index.iife.js'],
    // },
    // Specific content script for perplexity.ai tool call parsing
    {
      matches: ['*://*.perplexity.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for ChatGPT tool call parsing
    {
      matches: ['*://*.chat.openai.com/*', '*://*.chatgpt.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for grok.com tool call parsing
    {
      matches: ['*://*.grok.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for x.com and twitter.com tool call parsing (Grok integration)
    {
      matches: ['*://*.x.com/*', '*://*.twitter.com/*', '*://*.x.com/i/grok*', '*://*.twitter.com/i/grok*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Gemini tool call parsing
    {
      matches: ['*://*.gemini.google.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Gemini Enterprise Business (business.gemini.google)
    {
      matches: ['*://business.gemini.google/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for AiStudio tool call parsing
    {
      matches: ['*://*.aistudio.google.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for OpenRouter tool call parsing
    {
      matches: ['*://*.openrouter.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for DeepSeek tool call parsing
    {
      matches: ['*://*.chat.deepseek.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Kagi tool call parsing
    {
      matches: ['*://*.kagi.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for T3 Chat tool call parsing
    {
      matches: ['*://*.t3.chat/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Mistral AI tool call parsing
    {
      matches: ['*://*.chat.mistral.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for GitHub Copilot tool call parsing
    {
      matches: ['*://*.github.com/*', '*://*.copilot.github.com/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Kimi
    {
      matches: ['*://*.kimi.com/*', '*://*.kimi.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for chat.z.ai
    {
      matches: ['*://*.chat.z.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    {
      matches: ['*://*.chat.qwen.ai/*'],
      js: ['content/index.iife.js'],
      run_at: 'document_idle',
    },
    // Specific content script for Claude.ai tool call parsing
    {
      matches: ['*://*.claude.ai/*'],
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

export default manifest;
