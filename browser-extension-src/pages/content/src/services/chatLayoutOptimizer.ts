/**
 * Pro Chat Layout Optimizer for `gemini.google.com` and `business.gemini.google`.
 *
 * Pure CSS-only `<style id="mcp-pro-chat-layout-style">` injection that widens the
 * conversation column and harmonizes the composer, typography, code blocks, tables,
 * and MCP `.function-block` cards without ever mutating, removing, or reparenting
 * host Angular or Lit Shadow DOM nodes.
 */

import {
  collectShadowRoots,
  createDeepShadowObserver,
  type DeepShadowObserverHandle,
} from '../utils/shadowDomTraversal';

export type ChatLayoutMode = 'pro-wide' | 'ultra-wide' | 'native';
export type ChatLayoutSite = 'gemini' | 'business';

export const CHAT_LAYOUT_STORAGE_KEY = 'mcp_chat_layout_mode';
export const DEFAULT_CHAT_LAYOUT_MODE: ChatLayoutMode = 'pro-wide';
export const CHAT_LAYOUT_STYLE_ID = 'mcp-pro-chat-layout-style';

const ELEMENT_NODE = 1;
const DOCUMENT_NODE = 9;
const DOCUMENT_FRAGMENT_NODE = 11;
const RECONCILE_DEBOUNCE_MS = 120;

/**
 * Leaf Material Web primitives on `business.gemini.google` that never host layout
 * containers or markdown output; skipping them avoids redundant `<style>` nodes
 * across hundreds of icon/ripple shadow roots.
 */
const SKIPPED_SHADOW_HOST_TAGS = new Set([
  'MD-RIPPLE',
  'MD-FOCUS-RING',
  'MD-ELEVATION',
  'MD-ICON',
  'MWC-RIPPLE',
]);

interface StorageChangeRecord {
  oldValue?: unknown;
  newValue?: unknown;
}

interface LayoutWidthSpec {
  maxPx: string;
  fluidPct: string;
}

const WIDTH_SPEC_BY_MODE: Record<Exclude<ChatLayoutMode, 'native'>, LayoutWidthSpec> = {
  'pro-wide': {
    maxPx: '1120px',
    fluidPct: '92%',
  },
  'ultra-wide': {
    maxPx: '1440px',
    fluidPct: '96%',
  },
};

function getBrowserApi(): any {
  const browserApi = (globalThis as any).browser ?? (globalThis as any).chrome;
  return browserApi;
}

function removeNodeSafely(node: Element): void {
  try {
    if (typeof node.remove === 'function') {
      node.remove();
    } else if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
    }
  } catch {
    // Ignore already-detached DOM nodes during SPA teardown
  }
}

function isSkippedShadowRoot(root: ParentNode): boolean {
  if ((root as Node).nodeType !== DOCUMENT_FRAGMENT_NODE || !('host' in root)) {
    return false;
  }
  const host = (root as ShadowRoot).host;
  const tagName = host?.tagName ? host.tagName.toUpperCase() : '';
  return tagName.length > 0 && SKIPPED_SHADOW_HOST_TAGS.has(tagName);
}

function hasRelevantMutation(mutations: MutationRecord[]): boolean {
  // Empty array signals async custom-element ShadowRoot upgrades from createDeepShadowObserver
  if (mutations.length === 0) return true;
  for (let i = 0; i < mutations.length; i++) {
    const mutation = mutations[i];
    if (mutation.type !== 'childList') continue;

    for (let j = 0; j < mutation.addedNodes.length; j++) {
      const node = mutation.addedNodes[j];
      if (node.nodeType !== ELEMENT_NODE) continue;
      if ((node as Element).id === CHAT_LAYOUT_STYLE_ID) continue;
      return true;
    }

    for (let j = 0; j < mutation.removedNodes.length; j++) {
      const node = mutation.removedNodes[j];
      if (node.nodeType === ELEMENT_NODE && (node as Element).id === CHAT_LAYOUT_STYLE_ID) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalize persisted or user-supplied layout mode values into a valid `ChatLayoutMode`.
 * Unrecognized or unset values default to `'pro-wide'`.
 */
export function normalizeChatLayoutMode(raw: unknown): ChatLayoutMode {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'pro-wide' || normalized === 'ultra-wide' || normalized === 'native') {
      return normalized;
    }
  }
  return DEFAULT_CHAT_LAYOUT_MODE;
}

/**
 * Build the pure CSS stylesheet for the target Gemini surface and layout mode.
 * Returns an empty string (`''`) for `'native'` so the host reverts 100% to native CSS.
 */
export function buildChatLayoutCss(site: ChatLayoutSite, mode: ChatLayoutMode): string {
  const resolvedMode = normalizeChatLayoutMode(mode);
  if (resolvedMode === 'native') {
    return '';
  }

  const { maxPx, fluidPct } = WIDTH_SPEC_BY_MODE[resolvedMode];
  const widthExpr = `min(${maxPx}, ${fluidPct})`;

  if (site === 'gemini') {
    return [
      `/* MCP SuperAssistant Pro Chat Layout (gemini:${resolvedMode}) */`,
      `:root {`,
      `  --mcp-chat-max-w: ${maxPx};`,
      `  --mcp-chat-width: ${widthExpr};`,
      `  --mcp-surface-border: color-mix(in srgb, currentColor 14%, transparent);`,
      `  --mcp-surface-border-strong: color-mix(in srgb, currentColor 24%, transparent);`,
      `  --mcp-surface-tint: color-mix(in srgb, currentColor 4%, transparent);`,
      `  --mcp-surface-tint-hover: color-mix(in srgb, currentColor 7%, transparent);`,
      `  --mcp-scrollbar-thumb: color-mix(in srgb, currentColor 24%, transparent);`,
      `  --mcp-scrollbar-thumb-hover: color-mix(in srgb, currentColor 38%, transparent);`,
      `  --mcp-composer-shadow: 0 2px 12px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.05);`,
      `  --mcp-card-radius: 12px;`,
      `}`,
      `@media (prefers-color-scheme: dark) {`,
      `  :root {`,
      `    --mcp-composer-shadow: 0 4px 18px rgba(0, 0, 0, 0.34), 0 1px 3px rgba(0, 0, 0, 0.22);`,
      `  }`,
      `}`,
      `infinite-scroller {`,
      `  --mcp-chat-column-w: var(--mcp-chat-width, ${widthExpr});`,
      `  max-width: 100% !important;`,
      `  scrollbar-width: thin;`,
      `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
      `}`,
      `.conversation-container,`,
      `infinite-scroller .conversation-container {`,
      `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
      `  width: 100% !important;`,
      `  margin-inline: auto !important;`,
      `  box-sizing: border-box;`,
      `}`,
      `user-query,`,
      `model-response,`,
      `.response-container,`,
      `.response-container-content,`,
      `.response-content,`,
      `message-content {`,
      `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
      `  width: 100% !important;`,
      `  box-sizing: border-box;`,
      `}`,
      `.input-area-container,`,
      `input-container,`,
      `.bottom-container,`,
      `.chat-input-container {`,
      `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
      `  width: 100% !important;`,
      `  min-width: 0 !important;`,
      `  margin-inline: auto !important;`,
      `  box-sizing: border-box !important;`,
      `}`,
      `.input-area-container,`,
      `.bottom-container {`,
      `  padding-bottom: 10px !important;`,
      `}`,
      `.input-area-container .text-input-field,`,
      `input-container .text-input-field,`,
      `.bottom-container .text-input-field {`,
      `  width: 100% !important;`,
      `  max-width: 100% !important;`,
      `  min-width: 0 !important;`,
      `  box-sizing: border-box !important;`,
      `  transition: box-shadow 0.16s ease;`,
      `}`,
      `.input-area-container .text-input-field:focus-within,`,
      `input-container .text-input-field:focus-within,`,
      `.bottom-container .text-input-field:focus-within {`,
      `  box-shadow: var(--mcp-composer-shadow);`,
      `}`,
      `.leading-actions-wrapper,`,
      `.input-area .actions,`,
      `.chat-input-actions {`,
      `  flex-wrap: wrap !important;`,
      `  align-items: center;`,
      `  max-width: 100% !important;`,
      `  min-width: 0 !important;`,
      `  box-sizing: border-box !important;`,
      `  row-gap: 4px;`,
      `  column-gap: 4px;`,
      `}`,
      `model-response .markdown,`,
      `.response-container .markdown,`,
      `message-content .markdown,`,
      `message-content {`,
      `  line-height: 1.58;`,
      `  overflow-wrap: break-word;`,
      `}`,
      `model-response .markdown p,`,
      `message-content p {`,
      `  margin-block: 0.55em;`,
      `}`,
      `model-response pre,`,
      `.response-container pre,`,
      `code-block,`,
      `.code-block {`,
      `  max-width: 100% !important;`,
      `  overflow-x: auto;`,
      `  border-radius: 10px;`,
      `  border: 1px solid var(--mcp-surface-border);`,
      `  scrollbar-width: thin;`,
      `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
      `}`,
      `model-response pre code,`,
      `.response-container pre code {`,
      `  line-height: 1.52;`,
      `  tab-size: 2;`,
      `}`,
      `.table-block,`,
      `.table-container,`,
      `table-block {`,
      `  max-width: 100% !important;`,
      `  overflow-x: auto;`,
      `  border-radius: 10px;`,
      `  border: 1px solid var(--mcp-surface-border);`,
      `  scrollbar-width: thin;`,
      `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
      `}`,
      `model-response table,`,
      `.response-container table,`,
      `message-content table {`,
      `  width: 100%;`,
      `  max-width: 100%;`,
      `  overflow-x: auto;`,
      `  border-collapse: collapse;`,
      `  border-radius: 10px;`,
      `  border: 1px solid var(--mcp-surface-border);`,
      `}`,
      `model-response th,`,
      `model-response td,`,
      `.response-container th,`,
      `.response-container td,`,
      `message-content th,`,
      `message-content td {`,
      `  padding: 8px 12px;`,
      `  border-bottom: 1px solid var(--mcp-surface-border);`,
      `  line-height: 1.5;`,
      `  text-align: left;`,
      `}`,
      `model-response th,`,
      `.response-container th,`,
      `message-content th {`,
      `  background: var(--mcp-surface-tint);`,
      `  font-weight: 600;`,
      `}`,
      `model-response tbody tr:hover,`,
      `.response-container tbody tr:hover,`,
      `message-content tbody tr:hover {`,
      `  background: var(--mcp-surface-tint-hover);`,
      `}`,
      `.function-block {`,
      `  max-width: 100% !important;`,
      `  width: 100%;`,
      `  box-sizing: border-box;`,
      `  border-radius: var(--mcp-card-radius);`,
      `  border: 1px solid var(--mcp-surface-border);`,
      `  margin-block: 10px;`,
      `  overflow: hidden;`,
      `}`,
      `.function-block pre,`,
      `.function-block code {`,
      `  overflow-x: auto;`,
      `  scrollbar-width: thin;`,
      `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
      `}`,
      `infinite-scroller::-webkit-scrollbar,`,
      `model-response pre::-webkit-scrollbar,`,
      `.response-container pre::-webkit-scrollbar,`,
      `.table-block::-webkit-scrollbar,`,
      `.table-container::-webkit-scrollbar,`,
      `table-block::-webkit-scrollbar,`,
      `.function-block pre::-webkit-scrollbar {`,
      `  width: 6px;`,
      `  height: 6px;`,
      `}`,
      `infinite-scroller::-webkit-scrollbar-track,`,
      `model-response pre::-webkit-scrollbar-track,`,
      `.response-container pre::-webkit-scrollbar-track,`,
      `.table-block::-webkit-scrollbar-track,`,
      `.table-container::-webkit-scrollbar-track,`,
      `table-block::-webkit-scrollbar-track,`,
      `.function-block pre::-webkit-scrollbar-track {`,
      `  background: transparent;`,
      `}`,
      `infinite-scroller::-webkit-scrollbar-thumb,`,
      `model-response pre::-webkit-scrollbar-thumb,`,
      `.response-container pre::-webkit-scrollbar-thumb,`,
      `.table-block::-webkit-scrollbar-thumb,`,
      `.table-container::-webkit-scrollbar-thumb,`,
      `table-block::-webkit-scrollbar-thumb,`,
      `.function-block pre::-webkit-scrollbar-thumb {`,
      `  background: var(--mcp-scrollbar-thumb);`,
      `  border-radius: 999px;`,
      `}`,
      `infinite-scroller::-webkit-scrollbar-thumb:hover,`,
      `model-response pre::-webkit-scrollbar-thumb:hover,`,
      `.response-container pre::-webkit-scrollbar-thumb:hover,`,
      `.table-block::-webkit-scrollbar-thumb:hover,`,
      `.table-container::-webkit-scrollbar-thumb:hover,`,
      `table-block::-webkit-scrollbar-thumb:hover,`,
      `.function-block pre::-webkit-scrollbar-thumb:hover {`,
      `  background: var(--mcp-scrollbar-thumb-hover);`,
      `}`,
    ].join('\n');
  }

  return [
    `/* MCP SuperAssistant Pro Chat Layout (business:${resolvedMode}) */`,
    `:root,`,
    `:host {`,
    `  --mcp-chat-max-w: ${maxPx};`,
    `  --mcp-chat-width: ${widthExpr};`,
    `  --mcp-surface-border: color-mix(in srgb, currentColor 14%, transparent);`,
    `  --mcp-surface-border-strong: color-mix(in srgb, currentColor 24%, transparent);`,
    `  --mcp-surface-tint: color-mix(in srgb, currentColor 4%, transparent);`,
    `  --mcp-surface-tint-hover: color-mix(in srgb, currentColor 7%, transparent);`,
    `  --mcp-scrollbar-thumb: color-mix(in srgb, currentColor 24%, transparent);`,
    `  --mcp-scrollbar-thumb-hover: color-mix(in srgb, currentColor 38%, transparent);`,
    `  --mcp-card-radius: 12px;`,
    `}`,
    `ucs-conversation,`,
    `:host(ucs-conversation),`,
    `ucs-chat-landing,`,
    `:host(ucs-chat-landing) {`,
    `  --mcp-chat-column-w: var(--mcp-chat-width, ${widthExpr});`,
    `  max-width: 100% !important;`,
    `  width: 100% !important;`,
    `  box-sizing: border-box;`,
    `}`,
    `.conversation-container,`,
    `.turns-container,`,
    `.turn,`,
    `ucs-summary,`,
    `:host(ucs-summary),`,
    `ucs-chat-message,`,
    `:host(ucs-chat-message),`,
    `.markdown-document,`,
    `div.markdown-document {`,
    `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
    `  width: 100% !important;`,
    `  box-sizing: border-box;`,
    `}`,
    `.conversation-container,`,
    `.turns-container,`,
    `.turn {`,
    `  margin-inline: auto !important;`,
    `}`,
    `ucs-search-bar,`,
    `:host(ucs-search-bar),`,
    `.search-bar-wrapper,`,
    `.search-bar-container,`,
    `.search-bar,`,
    `.input-container,`,
    `.omnibar,`,
    `.search-box,`,
    `.search-box-container {`,
    `  width: 100% !important;`,
    `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
    `  min-width: 0 !important;`,
    `  box-sizing: border-box !important;`,
    `}`,
    `ucs-search-bar,`,
    `:host(ucs-search-bar),`,
    `.search-bar-wrapper,`,
    `.search-bar-container {`,
    `  margin-inline: auto !important;`,
    `}`,
    `:host(ucs-search-bar) .search-bar-wrapper,`,
    `:host(ucs-search-bar) .search-bar-container,`,
    `:host(ucs-search-bar) .search-bar,`,
    `:host(ucs-search-bar) .input-container,`,
    `:host(ucs-search-bar) .omnibar,`,
    `:host(ucs-search-bar) .search-box,`,
    `:host(ucs-search-bar) .search-box-container,`,
    `:host(ucs-search-bar) ucs-prosemirror-editor,`,
    `:host(ucs-prosemirror-editor) {`,
    `  width: 100% !important;`,
    `  max-width: 100% !important;`,
    `  min-width: 0 !important;`,
    `  box-sizing: border-box !important;`,
    `}`,
    `:host(ucs-search-bar) div.actions-buttons,`,
    `:host(ucs-search-bar) div.actions-buttons.omnibar,`,
    `:host(ucs-search-bar) .actions-buttons,`,
    `:host(ucs-search-bar) .actions-container,`,
    `div.actions-buttons,`,
    `div.actions-buttons.omnibar {`,
    `  display: flex !important;`,
    `  flex-wrap: wrap !important;`,
    `  align-items: center !important;`,
    `  width: 100% !important;`,
    `  max-width: 100% !important;`,
    `  min-width: 0 !important;`,
    `  box-sizing: border-box !important;`,
    `  row-gap: 6px !important;`,
    `  column-gap: 4px !important;`,
    `  overflow: visible !important;`,
    `}`,
    `:host(ucs-search-bar) div.actions-gap,`,
    `div.actions-gap {`,
    `  flex: 1 1 8px !important;`,
    `  min-width: 4px !important;`,
    `}`,
    `.disclaimer,`,
    `.disclaimer-container,`,
    `.disclaimer-text,`,
    `.footer-disclaimer,`,
    `.search-bar-disclaimer,`,
    `ucs-disclaimer,`,
    `:host(ucs-disclaimer) {`,
    `  max-width: var(--mcp-chat-width, ${widthExpr}) !important;`,
    `  width: 100% !important;`,
    `  margin-inline: auto !important;`,
    `  text-align: center;`,
    `  box-sizing: border-box !important;`,
    `}`,
    `.markdown-document,`,
    `div.markdown-document {`,
    `  line-height: 1.58;`,
    `  overflow-wrap: break-word;`,
    `  overflow-x: auto;`,
    `  scrollbar-width: thin;`,
    `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
    `}`,
    `.markdown-document p,`,
    `div.markdown-document p {`,
    `  margin-block: 0.55em;`,
    `}`,
    `.markdown-document pre,`,
    `div.markdown-document pre,`,
    `ucs-code-block,`,
    `:host(ucs-code-block) pre,`,
    `.code-block {`,
    `  max-width: 100% !important;`,
    `  overflow-x: auto;`,
    `  border-radius: 10px;`,
    `  border: 1px solid var(--mcp-surface-border);`,
    `  scrollbar-width: thin;`,
    `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
    `}`,
    `.markdown-document pre code,`,
    `div.markdown-document pre code,`,
    `:host(ucs-code-block) code {`,
    `  line-height: 1.52;`,
    `  tab-size: 2;`,
    `}`,
    `.markdown-document table,`,
    `div.markdown-document table {`,
    `  width: 100%;`,
    `  max-width: 100%;`,
    `  overflow-x: auto;`,
    `  border-collapse: collapse;`,
    `  border-radius: 10px;`,
    `  border: 1px solid var(--mcp-surface-border);`,
    `}`,
    `.markdown-document th,`,
    `.markdown-document td,`,
    `div.markdown-document th,`,
    `div.markdown-document td {`,
    `  padding: 8px 12px;`,
    `  border-bottom: 1px solid var(--mcp-surface-border);`,
    `  line-height: 1.5;`,
    `  text-align: left;`,
    `}`,
    `.markdown-document th,`,
    `div.markdown-document th {`,
    `  background: var(--mcp-surface-tint);`,
    `  font-weight: 600;`,
    `}`,
    `.markdown-document tbody tr:hover,`,
    `div.markdown-document tbody tr:hover {`,
    `  background: var(--mcp-surface-tint-hover);`,
    `}`,
    `.function-block {`,
    `  max-width: 100% !important;`,
    `  width: 100%;`,
    `  box-sizing: border-box;`,
    `  border-radius: var(--mcp-card-radius);`,
    `  border: 1px solid var(--mcp-surface-border);`,
    `  margin-block: 10px;`,
    `  overflow: hidden;`,
    `}`,
    `.function-block pre,`,
    `.function-block code {`,
    `  overflow-x: auto;`,
    `  scrollbar-width: thin;`,
    `  scrollbar-color: var(--mcp-scrollbar-thumb) transparent;`,
    `}`,
    `.markdown-document::-webkit-scrollbar,`,
    `div.markdown-document::-webkit-scrollbar,`,
    `.markdown-document pre::-webkit-scrollbar,`,
    `div.markdown-document pre::-webkit-scrollbar,`,
    `:host(ucs-code-block) pre::-webkit-scrollbar,`,
    `.function-block pre::-webkit-scrollbar {`,
    `  width: 6px;`,
    `  height: 6px;`,
    `}`,
    `.markdown-document::-webkit-scrollbar-track,`,
    `div.markdown-document::-webkit-scrollbar-track,`,
    `.markdown-document pre::-webkit-scrollbar-track,`,
    `div.markdown-document pre::-webkit-scrollbar-track,`,
    `:host(ucs-code-block) pre::-webkit-scrollbar-track,`,
    `.function-block pre::-webkit-scrollbar-track {`,
    `  background: transparent;`,
    `}`,
    `.markdown-document::-webkit-scrollbar-thumb,`,
    `div.markdown-document::-webkit-scrollbar-thumb,`,
    `.markdown-document pre::-webkit-scrollbar-thumb,`,
    `div.markdown-document pre::-webkit-scrollbar-thumb,`,
    `:host(ucs-code-block) pre::-webkit-scrollbar-thumb,`,
    `.function-block pre::-webkit-scrollbar-thumb {`,
    `  background: var(--mcp-scrollbar-thumb);`,
    `  border-radius: 999px;`,
    `}`,
    `.markdown-document::-webkit-scrollbar-thumb:hover,`,
    `div.markdown-document::-webkit-scrollbar-thumb:hover,`,
    `.markdown-document pre::-webkit-scrollbar-thumb:hover,`,
    `div.markdown-document pre::-webkit-scrollbar-thumb:hover,`,
    `:host(ucs-code-block) pre::-webkit-scrollbar-thumb:hover,`,
    `.function-block pre::-webkit-scrollbar-thumb:hover {`,
    `  background: var(--mcp-scrollbar-thumb-hover);`,
    `}`,
  ].join('\n');
}

/**
 * Manages live Pro Chat Layout `<style>` injection, storage synchronization,
 * Shadow DOM propagation (for `business.gemini.google`), and clean teardown.
 */
export class ChatLayoutController {
  private site: ChatLayoutSite | null = null;
  private mode: ChatLayoutMode = DEFAULT_CHAT_LAYOUT_MODE;
  private started = false;
  private startGeneration = 0;
  private modeRevision = 0;
  private injectedStyles = new Set<HTMLStyleElement>();
  private shadowObserver: DeepShadowObserverHandle | null = null;
  private headObserver: MutationObserver | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private storageListener:
    | ((changes: Record<string, StorageChangeRecord>, areaName: string) => void)
    | null = null;

  start(site: ChatLayoutSite): void {
    if (this.started && this.site === site) {
      this.applyStyles();
      return;
    }

    if (this.started) {
      this.stop();
    }

    this.site = site;
    this.started = true;
    this.startGeneration++;

    this.attachStorageListener();
    this.attachDomObserver(site);
    this.applyStyles();
    this.loadInitialModeFromStorage();
  }

  setMode(mode: ChatLayoutMode): void {
    const nextMode = normalizeChatLayoutMode(mode);
    this.modeRevision++;
    this.mode = nextMode;
    if (this.started) {
      this.applyStyles();
    }
  }

  getMode(): ChatLayoutMode {
    return this.mode;
  }

  stop(): void {
    const prevSite = this.site;
    this.startGeneration++;
    this.started = false;
    this.site = null;

    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }

    if (this.shadowObserver) {
      try {
        this.shadowObserver.disconnect();
      } catch {
        // ignore observer disconnect error
      }
      this.shadowObserver = null;
    }

    if (this.headObserver) {
      try {
        this.headObserver.disconnect();
      } catch {
        // ignore observer disconnect error
      }
      this.headObserver = null;
    }

    this.detachStorageListener();
    this.removeAllInjectedStyles(prevSite);
  }

  private loadInitialModeFromStorage(): void {
    const browserApi = getBrowserApi();
    const storageLocal = browserApi?.storage?.local;
    if (!storageLocal || typeof storageLocal.get !== 'function') {
      return;
    }

    const generation = this.startGeneration;
    const revision = this.modeRevision;

    try {
      const result = storageLocal.get(CHAT_LAYOUT_STORAGE_KEY);
      Promise.resolve(result)
        .then(stored => {
          if (!this.started || this.startGeneration !== generation || this.modeRevision !== revision) {
            return;
          }
          const rawValue = stored && typeof stored === 'object' ? stored[CHAT_LAYOUT_STORAGE_KEY] : undefined;
          const nextMode = normalizeChatLayoutMode(rawValue);
          if (nextMode !== this.mode) {
            this.mode = nextMode;
            this.applyStyles();
          }
        })
        .catch(() => {
          // Best-effort storage load: keep DEFAULT_CHAT_LAYOUT_MODE on error
        });
    } catch {
      // Ignore storage access failure (e.g., invalidated extension context)
    }
  }

  private attachStorageListener(): void {
    const browserApi = getBrowserApi();
    const storageChanged = browserApi?.storage?.onChanged;
    if (!storageChanged || typeof storageChanged.addListener !== 'function') {
      return;
    }

    this.storageListener = (changes, areaName) => {
      if (!this.started) return;
      if (areaName && areaName !== 'local') return;
      if (!changes || !Object.prototype.hasOwnProperty.call(changes, CHAT_LAYOUT_STORAGE_KEY)) {
        return;
      }
      const nextMode = normalizeChatLayoutMode(changes[CHAT_LAYOUT_STORAGE_KEY]?.newValue);
      this.modeRevision++;
      if (nextMode !== this.mode) {
        this.mode = nextMode;
        this.applyStyles();
      }
    };

    try {
      storageChanged.addListener(this.storageListener);
    } catch {
      this.storageListener = null;
    }
  }

  private detachStorageListener(): void {
    if (!this.storageListener) return;
    const listener = this.storageListener;
    this.storageListener = null;

    try {
      const browserApi = getBrowserApi();
      browserApi?.storage?.onChanged?.removeListener?.(listener);
    } catch {
      // ignore listener removal failure
    }
  }

  private attachDomObserver(site: ChatLayoutSite): void {
    if (typeof document === 'undefined') return;

    if (site === 'business') {
      const observeRoot: Node = document.documentElement ?? document.body ?? document;
      this.shadowObserver = createDeepShadowObserver(
        mutations => {
          if (!this.started || this.mode === 'native') return;
          if (!hasRelevantMutation(mutations)) return;
          this.scheduleReconcile();
        },
        observeRoot,
        { childList: true, subtree: true },
      );
      return;
    }

    // Light DOM site (`gemini`): watch document.head only to self-heal if removed
    if (typeof MutationObserver !== 'undefined' && document.head) {
      this.headObserver = new MutationObserver(mutations => {
        if (!this.started || this.mode === 'native') return;
        for (let i = 0; i < mutations.length; i++) {
          const removed = mutations[i].removedNodes;
          for (let j = 0; j < removed.length; j++) {
            const node = removed[j];
            if (node.nodeType === ELEMENT_NODE && (node as Element).id === CHAT_LAYOUT_STYLE_ID) {
              this.scheduleReconcile();
              return;
            }
          }
        }
      });
      try {
        this.headObserver.observe(document.head, { childList: true });
      } catch {
        this.headObserver = null;
      }
    }
  }

  private scheduleReconcile(): void {
    if (!this.started || this.mode === 'native') return;
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
    }
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (!this.started || this.mode === 'native') return;
      this.applyStyles(true);
    }, RECONCILE_DEBOUNCE_MS);
  }

  private applyStyles(bypassShadowCache = false): void {
    if (!this.site || typeof document === 'undefined') return;

    const css = buildChatLayoutCss(this.site, this.mode);
    if (!css) {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
        this.reconcileTimer = null;
      }
      this.removeAllInjectedStyles(this.site);
      return;
    }

    if (this.site === 'business') {
      const roots = collectShadowRoots(document as unknown as ParentNode, bypassShadowCache);
      for (let i = 0; i < roots.length; i++) {
        this.injectOrUpdateStyle(roots[i], css);
      }
    } else {
      this.injectOrUpdateStyle(document as unknown as ParentNode, css);
    }

    this.pruneDetachedStyles();
  }

  private injectOrUpdateStyle(root: ParentNode, css: string): void {
    if (typeof document === 'undefined' || !root || isSkippedShadowRoot(root)) {
      return;
    }

    let targetContainer: ParentNode = root;
    if ((root as Node).nodeType === DOCUMENT_NODE) {
      const doc = root as Document;
      targetContainer = doc.head ?? doc.documentElement ?? doc;
    }

    if (!targetContainer || typeof (targetContainer as Node).appendChild !== 'function') {
      return;
    }

    let existing: HTMLStyleElement | null = null;
    try {
      if ((root as Node).nodeType === DOCUMENT_NODE && typeof (root as Document).getElementById === 'function') {
        existing = (root as Document).getElementById(CHAT_LAYOUT_STYLE_ID) as HTMLStyleElement | null;
      }
      if (!existing && typeof targetContainer.querySelector === 'function') {
        existing = targetContainer.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`) as HTMLStyleElement | null;
      }
    } catch {
      existing = null;
    }

    if (existing) {
      if (existing.textContent !== css) {
        existing.textContent = css;
      }
      if (typeof existing.setAttribute === 'function') {
        existing.setAttribute('data-mcp-layout-site', this.site ?? '');
        existing.setAttribute('data-mcp-layout-mode', this.mode);
      }
      this.injectedStyles.add(existing);
      return;
    }

    try {
      const styleEl = document.createElement('style');
      styleEl.id = CHAT_LAYOUT_STYLE_ID;
      if (typeof styleEl.setAttribute === 'function') {
        styleEl.setAttribute('data-mcp-layout-site', this.site ?? '');
        styleEl.setAttribute('data-mcp-layout-mode', this.mode);
      }
      styleEl.textContent = css;
      (targetContainer as Node).appendChild(styleEl);
      this.injectedStyles.add(styleEl);
    } catch {
      // Never break host page rendering if a root refuses style insertion
    }
  }

  private pruneDetachedStyles(): void {
    for (const styleEl of this.injectedStyles) {
      if (styleEl.isConnected === false) {
        this.injectedStyles.delete(styleEl);
      }
    }
  }

  private removeAllInjectedStyles(siteHint: ChatLayoutSite | null): void {
    for (const styleEl of this.injectedStyles) {
      removeNodeSafely(styleEl);
    }
    this.injectedStyles.clear();

    if (typeof document === 'undefined') return;

    try {
      const lightMatches = document.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`);
      for (let i = 0; i < lightMatches.length; i++) {
        removeNodeSafely(lightMatches[i]);
      }
    } catch {
      // ignore selector error on minimal DOMs
    }

    if (siteHint === 'business') {
      const roots = collectShadowRoots(document as unknown as ParentNode, true);
      for (let i = 0; i < roots.length; i++) {
        try {
          const matches = roots[i].querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`);
          for (let j = 0; j < matches.length; j++) {
            removeNodeSafely(matches[j]);
          }
        } catch {
          // ignore selector error
        }
      }
    }
  }
}
