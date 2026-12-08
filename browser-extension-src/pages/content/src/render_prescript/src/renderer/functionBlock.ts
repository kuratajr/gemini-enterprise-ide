import { CONFIG } from '../core/config';
import { containsFunctionCalls, extractLanguageTag } from '../parser/index';
import { safelySetContent, scheduleWork } from '../utils/index';
import {
  addRawXmlToggle,
  addExecuteButton,
  extractFunctionParameters,
} from './components';
import { applyThemeClass } from '../utils/themeDetector';
import { getKnownAdvertisedToolNames, isLocalMetaTool } from '../utils/metaToolNames';
import { getPreviousExecution, getPreviousExecutionLegacy, generateContentSignature } from '../mcpexecute/storage';
import {
  extractJSONFunctionInfo,
  extractJSONParameters,
  splitJSONFunctionSegments,
  analyzeJSONSegment,
} from '../parser/jsonFunctionParser';
import { createLogger } from '@extension/shared/lib/logger';
import { setI18nAttr } from '@extension/shared';
import { telemetry } from '../../../utils/telemetry';
import {
  claimAistudioAutomaticInvocation,
  getAistudioCycleEpoch,
  getAistudioProvenance,
  isAistudioAutomaticActionEnabled,
  isAistudioHost,
  isAistudioProvenanceCurrent,
  isAistudioTurnDeferred,
  onAistudioDeferredTurnStateChange,
  releaseAistudioAutomaticInvocation,
  type AistudioProvenance,
} from '../provenance/aistudioTurnGate';
import {
  buildGeminiLogicalCallKey,
  canGeminiAutoExecute,
  claimGeminiAutomaticInvocation,
  getGeminiTurnIdentity,
  isGeminiAutomaticInvocationActive,
  isGeminiHost,
  isGeminiTurnCurrent,
  isGeminiTurnDeferred,
  observeGeminiBlock,
  onGeminiDeferredTurnStateChange,
  releaseGeminiAutomaticInvocation,
  type GeminiTurnIdentity,
} from '../provenance/geminiTurnGate';
import {
  canAistudioAppsAutoExecute,
  claimAistudioAppsAutoExecution,
  isAistudioAppsHost,
} from '../provenance/aistudioAppsTurnGate';
import {
  canGeminiBusinessAutoExecute,
  observeGeminiBusinessBlock,
} from '../provenance/geminiBusinessTurnGate';
import { ensureRendererStylesInRoot } from './styles';
import { ToolExecBarrierScheduler, deriveToolResourceKey } from './execScheduler';
import {
  bgSetTimeout,
  ensureTabBackgroundKeepalive,
  releaseTabBackgroundKeepalive,
  withBackgroundTaskLock,
} from '../../../utils/bgTimer';
import {
  isGeminiBusinessHost,
  isInsideGeminiBusinessUserMessage,
  querySelectorAllSiteAware,
  querySelectorInNodeRootOrDeep,
} from '../../../utils/shadowDomTraversal';
import { useToolStore } from '../../../stores/tool.store';

// Define custom property for tracking scroll state

const logger = createLogger('FunctionBlockRenderer');

// Calls quoted in the user's own message (e.g. the examples inside injected instructions) must never
// auto-run; only assistant output may. One selector per site's user-turn container.
const USER_MESSAGE_SELECTOR = [
  '[data-message-author-role="user"]', // ChatGPT (legacy) and others
  '[data-content-search-unit-key$=":user"]', // ChatGPT (Nov 2026)
  '[data-testid="user-message"]', // Claude, OpenRouter
  '[data-message-bubble="right"]', // Perplexity
  'user-query', // Gemini
  '[data-turn-role="User"]', // AI Studio
  '[class*="UserMessage__"]', // GitHub Copilot
  '[class*="group/user"]', // Grok on X
  'div._9663006', // DeepSeek (hashed class; no stable attribute exists)
].join(', ');
const isInUserMessage = (el: Element): boolean =>
  Boolean(el.closest(USER_MESSAGE_SELECTOR) || isInsideGeminiBusinessUserMessage(el));

// The parser confirmed this card's call is closed. Announce it so the stalled-stream observer can
// drop that card's stale warning. A document event (not an import) keeps the renderer and observer
// modules independent — a direct import here closes an init cycle through renderer/index.
const announceFunctionCallCompleted = (blockId: string, card: HTMLElement): void => {
  if (card.classList.contains('function-stalled') || card.querySelector('.stalled-indicator')) {
    document.dispatchEvent(new CustomEvent('mcp:function-call-completed', { detail: { blockId, card } }));
  }
};

// Grok on X renders each code line as <span class="block"> with no newline characters, so textContent
// glues the JSONL lines together and line-based name/call-id parsing fails. Rebuild the line breaks.
const getRawBlockText = (block: HTMLElement): string => {
  const text = block.textContent || '';
  if (text.includes('\n')) return text.trim();
  const lines = block.querySelectorAll('code > span.block');
  return (lines.length > 1 ? Array.from(lines, l => l.textContent).join('\n') : text).trim();
};

// On business.gemini.google, <ucs-code-block> mirrors raw source on its Lit `code` property while
// streaming highlighted tokens into its Light-DOM <pre>. Prefer the longer string so parsing never
// stalls behind partial DOM flushes.
const getEffectiveBlockText = (block: HTMLElement): string => {
  const domText = getRawBlockText(block);
  const parent = block.parentElement;
  if (parent?.tagName === 'UCS-CODE-BLOCK') {
    const code = (parent as HTMLElement & { code?: unknown }).code;
    if (typeof code === 'string') {
      const trimmedCode = code.trim();
      if (trimmedCode.length > domText.length) return trimmedCode;
    }
  }
  return domText;
};

const getBlockText = (block: HTMLElement): string => getEffectiveBlockText(block);

// Mount a rendered Tool Card for `block`. On business.gemini.google, <pre> is a Light-DOM child
// of <ucs-code-block> slotted into its ShadowRoot; inserting a sibling before <pre> shifts <pre>
// off index 0 and breaks ucs-fast-markdown's streaming highlighter. Append the card to
// ucs-code-block.shadowRoot instead and hide the native chrome via :host([data-mcp-replaced="true"]).
const mountCardForBlock = (block: HTMLElement, blockDiv: HTMLDivElement): boolean => {
  const parent = block.parentElement;
  if (parent?.tagName === 'UCS-CODE-BLOCK' && parent.shadowRoot) {
    const sr = parent.shadowRoot;
    ensureRendererStylesInRoot(sr);
    applyThemeClass(blockDiv, parent);
    parent.setAttribute('data-mcp-replaced', 'true');
    sr.appendChild(blockDiv);
    blockDiv._mcpSource = block;
    telemetry('card');
    return true;
  }

  if (!block.parentNode) return false;
  applyThemeClass(blockDiv, block.parentElement);
  ensureRendererStylesInRoot(block.parentNode);
  block.parentNode.insertBefore(blockDiv, block);
  blockDiv._mcpSource = block;
  telemetry('card');
  block.style.display = 'none';
  return true;
};

declare global {
  interface HTMLElement {
    _userHasScrolled?: boolean;
    _scrollInitialized?: boolean;
    _scrollCleanup?: () => void;
    _scrollHandlersInitialized?: boolean;
    _mcpSource?: HTMLElement; // card -> the element it renders (orphan check in mutationObserver)
    value?: string; // For compatibility with input elements
  }
}

// Constants
const STREAMING_DEBOUNCE_MS = 16; // ~60fps for smooth updates
const MAX_AUTO_EXECUTE_ATTEMPTS = 3;
const CACHE_TTL = 1000; // 1 second cache TTL

// Parallel read / keyed resource barrier auto-execution scheduler.
// Consecutive read-only calls run concurrently (up to 10 in parallel); mutating calls
// targeting distinct keyed resources (e.g. `browser:101` vs `browser:102`, `terminal:a`
// vs `terminal:b`) execute in parallel while sharing a key serializes strictly; unkeyed
// mutating/exec calls act as strict global barriers. __mcpExecPending lets the automation
// service hold its coalesced submit until the entire scheduler drains.
const execScheduler = new ToolExecBarrierScheduler();
let autoExecKeepaliveAcquired = false;
const ensureAutoExecKeepalive = (): void => {
  if (autoExecKeepaliveAcquired) return;
  autoExecKeepaliveAcquired = true;
  ensureTabBackgroundKeepalive();
};
const scheduledAutoExecBlocks = new Set<string>();
const scheduledAutoExecTimers = new Map<
  string,
  { timeoutKey: string; invocationId?: string | null; geminiInvocationId?: string | null; geminiLogicalKey?: string | null }
>();
const syncAutoExecScheduledCount = (): void => {
  if (typeof window !== 'undefined') {
    (window as any).__mcpAutoExecScheduled = scheduledAutoExecBlocks.size;
  }
};
const markAutoExecScheduled = (blockId: string): void => {
  scheduledAutoExecBlocks.add(blockId);
  syncAutoExecScheduledCount();
};
const clearAutoExecScheduled = (blockId: string): void => {
  scheduledAutoExecTimers.delete(blockId);
  if (scheduledAutoExecBlocks.delete(blockId)) {
    syncAutoExecScheduledCount();
  }
};
const cancelScheduledAutoExecution = (blockId?: string | null, geminiLogicalKey?: string | null): void => {
  const idsToCancel = new Set<string>();
  if (blockId) idsToCancel.add(blockId);
  if (geminiLogicalKey) {
    for (const [id, entry] of scheduledAutoExecTimers) {
      if (entry.geminiLogicalKey === geminiLogicalKey) {
        idsToCancel.add(id);
      }
    }
  }
  for (const id of idsToCancel) {
    const entry = scheduledAutoExecTimers.get(id);
    if (entry) {
      PerformanceUtils.cleanupTimeout(entry.timeoutKey);
      releaseAistudioAutomaticInvocation(entry.invocationId);
      releaseGeminiAutomaticInvocation(entry.geminiInvocationId);
      scheduledAutoExecTimers.delete(id);
    }
    executionTracker.cleanupBlock(id);
  }
};
if (typeof window !== 'undefined') {
  (window as any).__mcpExecPending = 0;
  (window as any).__mcpReadOnlyExecPending = 0;
  (window as any).__mcpAutoExecScheduled = 0;
}
if (typeof document !== 'undefined' && !(document as any).__mcpCancelAutoExecListenerBound) {
  (document as any).__mcpCancelAutoExecListenerBound = true;
  document.addEventListener('mcp:cancel-auto-execute', (event: Event) => {
    const detail = (event as CustomEvent<{ blockId?: string; geminiLogicalKey?: string | null }>).detail;
    if (detail?.blockId || detail?.geminiLogicalKey) {
      cancelScheduledAutoExecution(detail.blockId, detail.geminiLogicalKey);
    }
  });
}

// Resolve once a card finishes executing (success or error class set by
// components.ts), or after a hard timeout so one stuck call can't wedge the queue.
const waitForSettled = (blockEl: HTMLElement): Promise<void> =>
  new Promise(resolve => {
    const isSettled = (): boolean =>
      blockEl.classList.contains('exec-success') || blockEl.classList.contains('exec-error');

    if (isSettled()) {
      resolve();
      return;
    }

    let finished = false;
    let observer: MutationObserver | null = null;
    let cancelPoll: (() => void) | null = null;
    let cancelHardTimeout: (() => void) | null = null;
    const start = Date.now();

    const finish = (): void => {
      if (finished) return;
      finished = true;
      cancelPoll?.();
      cancelPoll = null;
      cancelHardTimeout?.();
      cancelHardTimeout = null;
      observer?.disconnect();
      resolve();
    };

    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        if (isSettled()) finish();
      });
      observer.observe(blockEl, { attributes: true, attributeFilter: ['class'] });
    }

    const schedulePoll = (): void => {
      if (finished) return;
      cancelPoll = bgSetTimeout(() => {
        cancelPoll = null;
        if (finished) return;
        if (
          isSettled() ||
          Date.now() - start > 35000 // mcp-client tool timeout is 30s; resolve anyway past that
        ) {
          finish();
          return;
        }
        schedulePoll();
      }, 250);
    };
    schedulePoll();

    // Background-safe hard fallback timer so hidden tabs never wedge the scheduler queue.
    cancelHardTimeout = bgSetTimeout(() => {
      cancelHardTimeout = null;
      finish();
    }, 35000);
  });

// Performance optimizations: Pre-compiled regex patterns
const REGEX_CACHE = {
  paramStartRegex: /<parameter\s+name="([^"]+)"[^>]*>/gs,
  invokeMatch: /<invoke name="([^"]+)"(?:\s+call_id="([^"]+)")?>/i,
  cdataMatch: /<!\[CDATA\[(.*?)(?:\]\]>)?$/s,
  endParameterTag: '</parameter>',
} as const;

// Type definitions
interface ParsedContent {
  functionName: string;
  callId: string;
  parameters: Record<string, string>;
}

interface CachedElements {
  functionNameElement?: HTMLDivElement;
  paramsContainer?: HTMLDivElement;
  buttonContainer?: HTMLDivElement;
  lastCacheTime: number;
}

interface ContentCache {
  content: string;
  functionName: string;
  callId: string;
  parameters: Record<string, string>;
  lastHash: string;
}

interface ScrollHandler {
  element: HTMLElement;
  timeout?: number;
  cleanup: () => void;
}

// Performance caches
const contentParsingCache = new WeakMap<HTMLElement, ContentCache>();
const elementQueryCache = new WeakMap<HTMLElement, CachedElements>();
const pendingDOMUpdates = new Map<string, (() => void)[]>();
const streamingDebouncers = new Map<string, () => void>();
const activeTimeouts = new Map<string, () => void>();

// RAF scheduling
let rafScheduled = false;

export type AutomationProfileMode = 'hyper' | 'turbo' | 'balanced' | 'careful';

const AUTOMATION_PROFILE_STORAGE_KEY = 'mcp_automation_profile';

const normalizeAutomationProfileMode = (raw: unknown): AutomationProfileMode => {
  if (raw === 'hyper' || raw === 'turbo' || raw === 'balanced' || raw === 'careful') {
    return raw;
  }
  return 'hyper';
};

let cachedAutomationProfile: AutomationProfileMode = 'hyper';

const initAutomationProfileSync = (): void => {
  if (typeof window === 'undefined' || (window as any).__mcpAutoProfileListenersBound) return;
  (window as any).__mcpAutoProfileListenersBound = true;

  try {
    const browserApi = (globalThis as any).browser ?? (globalThis as any).chrome;
    if (browserApi?.storage?.local?.get) {
      const maybePromise = browserApi.storage.local.get(
        [AUTOMATION_PROFILE_STORAGE_KEY],
        (result?: Record<string, unknown>) => {
          if (result && AUTOMATION_PROFILE_STORAGE_KEY in result) {
            cachedAutomationProfile = normalizeAutomationProfileMode(result[AUTOMATION_PROFILE_STORAGE_KEY]);
          }
        },
      );
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise
          .then((result?: Record<string, unknown>) => {
            if (result && AUTOMATION_PROFILE_STORAGE_KEY in result) {
              cachedAutomationProfile = normalizeAutomationProfileMode(result[AUTOMATION_PROFILE_STORAGE_KEY]);
            }
          })
          .catch(() => undefined);
      }
      browserApi.storage.onChanged?.addListener(
        (changes: Record<string, { newValue?: unknown }>, area: string) => {
          if (area === 'local' && changes?.[AUTOMATION_PROFILE_STORAGE_KEY]) {
            cachedAutomationProfile = normalizeAutomationProfileMode(
              changes[AUTOMATION_PROFILE_STORAGE_KEY].newValue,
            );
          }
        },
      );
    }
  } catch {
    // Ignore storage read errors in restricted test contexts
  }
};

initAutomationProfileSync();

/**
 * Compute auto-execute base delay in milliseconds for the active AutomationProfile.
 * - `hyper` (0s delay): 10ms fast-path
 * - `turbo` (0s delay): 80ms
 * - other / non-zero configured delay: `Math.round(delaySec * 1000) + 80`
 */
export const computeAutoExecuteDelayMs = (
  autoExecuteDelaySec: unknown,
  automationProfile: unknown,
): number => {
  const delaySec =
    typeof autoExecuteDelaySec === 'number' && Number.isFinite(autoExecuteDelaySec) && autoExecuteDelaySec > 0
      ? autoExecuteDelaySec
      : 0;
  const delayMs = Math.round(delaySec * 1000);
  const profile = normalizeAutomationProfileMode(automationProfile);
  if (delayMs === 0) {
    return profile === 'hyper' ? 10 : 80;
  }
  return delayMs + 80;
};

// Utility function to get automation state
function getAutomationState() {
  // First try the new store-based state (exposed by automation service)
  const automationState = (window as any).__mcpAutomationState;
  if (automationState) {
    return {
      autoInsert: automationState.autoInsert || false,
      autoSubmit: automationState.autoSubmit || false,
      autoExecute: automationState.autoExecute || false,
      autoDiscovery: automationState.autoDiscovery === true,
      automationProfile: normalizeAutomationProfileMode(
        automationState.automationProfile ?? cachedAutomationProfile,
      ),
    };
  }
  
  // Fallback to legacy toggle state
  const legacyState = (window as any).toggleState;
  return {
    autoInsert: legacyState?.autoInsert === true,
    autoSubmit: legacyState?.autoSubmit === true,
    autoExecute: legacyState?.autoExecute === true,
    autoDiscovery: legacyState?.autoDiscovery === true,
    automationProfile: normalizeAutomationProfileMode(
      legacyState?.automationProfile ?? cachedAutomationProfile,
    ),
  };
}

const isMetaTool = (functionName: string): boolean => {
  const enabled = typeof window !== 'undefined' ? ((window as any).__mcpToolEnablement as string[] | undefined) : undefined;
  return isLocalMetaTool(functionName, getKnownAdvertisedToolNames(enabled));
};

const isDiscoveryBlockedByDisableAll = (functionName: string): boolean => {
  if (!isMetaTool(functionName)) return false;
  const enabled = typeof window !== 'undefined' ? ((window as any).__mcpToolEnablement as string[] | undefined) : undefined;
  return Array.isArray(enabled) && enabled.length === 0;
};

const isExtensionContextAlive = (): boolean => {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function') {
      if (!chrome.runtime.id) return false;
      chrome.runtime.getManifest();
    }
    return true;
  } catch {
    return false;
  }
};

export type McpExecutionMode = 'safe-auto' | 'manual' | 'full-auto';

export const EXECUTION_MODE_STORAGE_KEY = 'mcpExecutionMode';

export interface ToolCatalogEntry {
  name: string;
  readOnly?: boolean;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

export const STATIC_READ_ONLY_TOOLS = new Set<string>([
  'vscode_list_workspaces',
  'vscode_get_active_selection',
  'vscode_get_diagnostics',
  'vscode_get_open_tabs',
  'repo_list_files',
  'repo_read_file',
  'repo_read_files',
  'repo_search_text',
  'repo_stat',
  'repo_read_image',
  'job_wait',
  'job_status',
  'job_list',
  'terminal_list',
  'terminal_read_output',
  'project_diagnostics',
  'swarm_status',
  'swarm_read_board',
  'swarm_wait',
  'swarm_cli_status',
  'swarm_cli_logs',
  'swarm_cli_wait',
  'browser_list_tabs',
  'browser_read_tab',
  'browser_get_active_tab',
  'browser_screenshot_tab',
  'browser_snapshot_tab',
  'browser_wait',
  'browser_get_selection',
  'list_tools',
  'search_tools',
  'get_tool_details',
  'tool_lookup',
  'get_tool_schema',
]);

export const normalizeExecutionMode = (raw: unknown): McpExecutionMode => {
  if (raw === 'manual' || raw === 'full-auto' || raw === 'safe-auto') {
    return raw;
  }
  return 'safe-auto';
};

let currentExecutionMode: McpExecutionMode = 'safe-auto';

export const getCurrentExecutionMode = (): McpExecutionMode => currentExecutionMode;

const initExecutionModeSync = (): void => {
  if (typeof window === 'undefined' || (window as any).__mcpExecModeListenersBound) return;
  (window as any).__mcpExecModeListenersBound = true;

  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      chrome.storage.local.get([EXECUTION_MODE_STORAGE_KEY], result => {
        if (result && EXECUTION_MODE_STORAGE_KEY in result) {
          currentExecutionMode = normalizeExecutionMode(result[EXECUTION_MODE_STORAGE_KEY]);
        }
      });
      chrome.storage.onChanged?.addListener((changes, area) => {
        if (area === 'local' && changes[EXECUTION_MODE_STORAGE_KEY]) {
          currentExecutionMode = normalizeExecutionMode(changes[EXECUTION_MODE_STORAGE_KEY].newValue);
        }
      });
    }
  } catch {
    // Ignore storage read errors in restricted test contexts
  }

  window.addEventListener('mcp:execution-mode-changed', (ev: Event) => {
    const mode = (ev as CustomEvent<{ mode?: unknown }>)?.detail?.mode;
    if (mode !== undefined) {
      currentExecutionMode = normalizeExecutionMode(mode);
    }
  });
};

initExecutionModeSync();

const getRuntimeToolCatalog = (): ToolCatalogEntry[] => {
  try {
    const storeTools = useToolStore.getState()?.availableTools;
    if (Array.isArray(storeTools) && storeTools.length > 0) {
      return storeTools as unknown as ToolCatalogEntry[];
    }
  } catch {
    // Fallback to window catalog in isolated/non-Zustand contexts
  }
  if (typeof window !== 'undefined' && Array.isArray((window as any).availableTools)) {
    return (window as any).availableTools as ToolCatalogEntry[];
  }
  return [];
};

/**
 * Classifies whether a tool is strictly read-only.
 * Prefers live MCP `annotations.readOnlyHint` / `readOnly`, then falls back to `STATIC_READ_ONLY_TOOLS`.
 * Unknown unannotated tools default to `false` (fail-safe: require approval in `safe-auto`).
 */
export const isToolReadOnly = (
  functionName: string,
  catalog?: ReadonlyArray<ToolCatalogEntry>,
): boolean => {
  const cleanName = typeof functionName === 'string' ? functionName.trim() : '';
  if (!cleanName) return false;
  const list = catalog ?? getRuntimeToolCatalog();
  const match = list.find(t => t && t.name === cleanName);
  if (match) {
    if (typeof match.annotations?.readOnlyHint === 'boolean') {
      return match.annotations.readOnlyHint;
    }
    if (typeof match.readOnly === 'boolean') {
      return match.readOnly;
    }
  }
  if (isMetaTool(cleanName)) {
    return true;
  }
  return STATIC_READ_ONLY_TOOLS.has(cleanName);
};

export const getToolRiskTier = (
  functionName: string,
): { tier: 'destructive' | 'exec' | 'write'; label: string } => {
  const match = getRuntimeToolCatalog().find(t => t && t.name === functionName);
  if (functionName === 'repo_delete' || functionName === 'terminal_close' || match?.annotations?.destructiveHint === true) {
    return { tier: 'destructive', label: 'DESTRUCTIVE' };
  }
  if (
    functionName === 'exec_tool' ||
    functionName === 'job_submit' ||
    functionName === 'repo_run_command' ||
    functionName === 'swarm_dispatch_cli' ||
    functionName === 'swarm_cli_spawn' ||
    functionName === 'swarm_cli_cancel' ||
    functionName === 'repo_worktree_manage' ||
    functionName === 'terminal_open' ||
    functionName === 'terminal_run' ||
    functionName === 'terminal_send_input' ||
    functionName === 'browser_parallel_run'
  ) {
    return { tier: 'exec', label: 'WRITE / EXEC' };
  }
  if (functionName === 'swarm_worktree_merge') {
    return { tier: 'write', label: 'WRITE / EXEC' };
  }
  return { tier: 'write', label: 'WRITE / EXEC' };
};

export const extractUndoIdFromResultText = (text: string): string | null => {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || !trimmed.includes('undoId')) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed?.undoId === 'string' && parsed.undoId.trim().length > 0) {
        return parsed.undoId.trim();
      }
    } catch {
      // Fall through to regex extraction for truncated/wrapped JSON
    }
  }
  const match = /"undoId"\s*:\s*"([^"\\]+)"/.exec(trimmed);
  return match?.[1]?.trim() || null;
};

const cardResultObservers = new WeakMap<HTMLElement, MutationObserver>();

const injectUndoButtonIfPresent = (blockDiv: HTMLDivElement, resultsPanel: HTMLDivElement): void => {
  // If results panel is visible or populated, clear any lingering approval banner
  if (resultsPanel.style.display !== 'none' || resultsPanel.childElementCount > 0) {
    blockDiv.querySelector('.mcp-approval-banner')?.remove();
  }

  const pre = resultsPanel.querySelector<HTMLElement>('.function-result-success .result-pre');
  if (!pre) return;
  const undoId = extractUndoIdFromResultText(pre.textContent || '');
  if (!undoId) return;

  const headerRight = resultsPanel.querySelector<HTMLElement>('.result-header-right');
  if (!headerRight) return;

  const existingButtons = Array.from(headerRight.querySelectorAll<HTMLButtonElement>('.mcp-undo-button'));
  if (existingButtons.some(btn => btn.getAttribute('data-undo-id') === undoId)) return;

  existingButtons.forEach(btn => btn.remove());

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'mcp-undo-button';
  undoBtn.setAttribute('data-undo-id', undoId);
  undoBtn.textContent = 'Undo';
  undoBtn.title = `Revert this file change (${undoId})`;

  undoBtn.addEventListener('click', async e => {
    e.preventDefault();
    e.stopPropagation();
    if (undoBtn.disabled) return;
    undoBtn.disabled = true;
    undoBtn.classList.remove('mcp-undo-error');
    undoBtn.textContent = 'Undoing…';

    try {
      const response = (await chrome.runtime.sendMessage({
        type: 'mcp:undo-edit',
        undoId,
      })) as { ok?: boolean; path?: string; restoredAction?: string; error?: string } | undefined;

      if (response?.ok) {
        undoBtn.textContent = 'Undone ✓';
        undoBtn.classList.add('mcp-undo-done');
        undoBtn.title = response.path ? `Restored ${response.path}` : 'Edit reverted';
      } else {
        undoBtn.textContent = 'Undo failed';
        undoBtn.classList.add('mcp-undo-error');
        undoBtn.title = response?.error || 'Could not revert edit';
        setTimeout(() => {
          undoBtn.disabled = false;
          undoBtn.classList.remove('mcp-undo-error');
          undoBtn.textContent = 'Undo';
        }, 2500);
      }
    } catch (err) {
      undoBtn.textContent = 'Undo failed';
      undoBtn.classList.add('mcp-undo-error');
      undoBtn.title = err instanceof Error ? err.message : String(err);
      setTimeout(() => {
        undoBtn.disabled = false;
        undoBtn.classList.remove('mcp-undo-error');
        undoBtn.textContent = 'Undo';
      }, 2500);
    }
  });

  const toggleBtn = headerRight.querySelector('.result-toggle');
  if (toggleBtn) {
    headerRight.insertBefore(undoBtn, toggleBtn);
  } else {
    headerRight.appendChild(undoBtn);
  }
};

const attachCardResultObserver = (blockDiv: HTMLDivElement): void => {
  if (cardResultObservers.has(blockDiv)) return;
  const resultsPanel = blockDiv.querySelector<HTMLDivElement>(
    '.function-results-panel[data-call-id]:not(.xml-results-panel), .function-results-panel:not(.xml-results-panel)',
  );
  if (!resultsPanel || typeof MutationObserver === 'undefined') return;

  const observer = new MutationObserver(() => {
    injectUndoButtonIfPresent(blockDiv, resultsPanel);
  });
  observer.observe(resultsPanel, { childList: true, subtree: true });
  cardResultObservers.set(blockDiv, observer);
  injectUndoButtonIfPresent(blockDiv, resultsPanel);
};

const appendDiffLines = (
  container: HTMLElement,
  prefix: '-' | '+',
  rawText: string,
  cls: 'mcp-diff-del' | 'mcp-diff-add',
  maxLines: number = 12,
): void => {
  const lines = rawText.split(/\r?\n/);
  const shown = lines.slice(0, maxLines);
  for (const line of shown) {
    const row = document.createElement('div');
    row.className = `mcp-diff-line ${cls}`;
    row.textContent = `${prefix} ${line}`;
    container.appendChild(row);
  }
  if (lines.length > maxLines) {
    const more = document.createElement('div');
    more.className = 'mcp-diff-more';
    more.textContent = `… (${lines.length - maxLines} more lines)`;
    container.appendChild(more);
  }
};

const clipPreviewText = (value: string, maxLen: number): string =>
  value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;

const appendTermMetaPill = (metaRow: HTMLElement, label: string): void => {
  const pill = document.createElement('span');
  pill.className = 'mcp-approval-term-meta';
  pill.textContent = label;
  metaRow.appendChild(pill);
};

const appendTmuxBadge = (metaRow: HTMLElement, termId: string): void => {
  if (!termId.startsWith('tmux-')) return;
  const tmuxBadge = document.createElement('span');
  tmuxBadge.className = 'mcp-approval-term-signal';
  tmuxBadge.setAttribute('data-tone', 'info');
  tmuxBadge.textContent = 'tmux';
  metaRow.appendChild(tmuxBadge);
};

const appendTerminalIdPills = (metaRow: HTMLElement, termId: string): void => {
  if (!termId) return;
  appendTmuxBadge(metaRow, termId);
  appendTermMetaPill(metaRow, `term: ${termId}`);
};

const buildEditorOpenPreview = (params: Record<string, any>): HTMLElement => {
  const strParam = (key: string): string => (typeof params[key] === 'string' ? params[key].trim() : '');
  const box = document.createElement('div');
  box.className = 'mcp-exec-preview mcp-approval-term';

  const cmdRow = document.createElement('div');
  cmdRow.className = 'mcp-approval-term-cmd';

  const openBadge = document.createElement('span');
  openBadge.className = 'mcp-approval-term-signal';
  openBadge.setAttribute('data-tone', 'info');
  openBadge.textContent = 'OPEN IN EDITOR';
  cmdRow.appendChild(openBadge);

  const rawPath = strParam('path') || '(missing path)';
  const lineStr = params.line !== undefined && params.line !== null ? String(params.line).trim() : '';
  const colStr = params.column !== undefined && params.column !== null ? String(params.column).trim() : '';
  const locSuffix = lineStr ? `:${lineStr}${colStr ? `:${colStr}` : ''}` : '';

  const pathSpan = document.createElement('span');
  pathSpan.textContent = clipPreviewText(`${rawPath}${locSuffix}`, 360);
  cmdRow.appendChild(pathSpan);
  box.appendChild(cmdRow);

  const metaRow = document.createElement('div');
  metaRow.className = 'mcp-approval-term-meta-row';
  appendTermMetaPill(metaRow, `editor: ${strParam('editor') || 'auto'}`);
  if (strParam('workspaceId')) appendTermMetaPill(metaRow, `ws: ${strParam('workspaceId')}`);
  box.appendChild(metaRow);
  return box;
};

const buildTerminalApprovalPreview = (functionName: string, params: Record<string, any>): HTMLElement | null => {
  if (functionName === 'editor_open_file') {
    return buildEditorOpenPreview(params);
  }

  if (
    functionName !== 'terminal_run' &&
    functionName !== 'terminal_send_input' &&
    functionName !== 'terminal_open' &&
    functionName !== 'terminal_close'
  ) {
    return null;
  }

  const box = document.createElement('div');
  box.className = 'mcp-exec-preview mcp-approval-term';

  const cmdRow = document.createElement('div');
  cmdRow.className = 'mcp-approval-term-cmd';

  const metaRow = document.createElement('div');
  metaRow.className = 'mcp-approval-term-meta-row';

  const strParam = (key: string): string => (typeof params[key] === 'string' ? params[key].trim() : '');

  if (functionName === 'terminal_run') {
    const prompt = document.createElement('span');
    prompt.className = 'mcp-approval-term-prompt';
    prompt.textContent = '$';
    cmdRow.appendChild(prompt);

    const cmdText = document.createElement('span');
    const rawCmd = strParam('command');
    cmdText.textContent = rawCmd ? clipPreviewText(rawCmd, 400) : '(empty command)';
    cmdRow.appendChild(cmdText);

    appendTerminalIdPills(metaRow, strParam('terminalId'));
    if (strParam('shell')) appendTermMetaPill(metaRow, `shell: ${strParam('shell')}`);
    if (strParam('cwd')) appendTermMetaPill(metaRow, `cwd: ${strParam('cwd')}`);
    if (params.waitMs !== undefined && params.waitMs !== null) appendTermMetaPill(metaRow, `waitMs: ${params.waitMs}`);
    if (strParam('waitForPattern')) {
      appendTermMetaPill(metaRow, `pattern: ${clipPreviewText(strParam('waitForPattern'), 80)}`);
    }
    if (params.idleMs !== undefined && params.idleMs !== null) appendTermMetaPill(metaRow, `idleMs: ${params.idleMs}`);
  } else if (functionName === 'terminal_send_input') {
    const sigRaw = strParam('signal');
    if (sigRaw) {
      const sigBadge = document.createElement('span');
      sigBadge.className = 'mcp-approval-term-signal';
      const sigLower = sigRaw.toLowerCase();
      if (sigLower === 'ctrl+c' || sigLower === 'ctrl+d') {
        sigBadge.setAttribute('data-tone', 'danger');
      }
      sigBadge.textContent = `SIGNAL: ${sigRaw.toUpperCase()}`;
      cmdRow.appendChild(sigBadge);
    }

    const hasText = typeof params.text === 'string' && params.text.length > 0;
    if (hasText || !sigRaw) {
      const prompt = document.createElement('span');
      prompt.className = 'mcp-approval-term-prompt';
      prompt.textContent = 'STDIN →';
      cmdRow.appendChild(prompt);

      const inputText = document.createElement('span');
      inputText.textContent = hasText ? clipPreviewText(params.text, 300) : '(empty input)';
      cmdRow.appendChild(inputText);
    }

    appendTerminalIdPills(metaRow, strParam('terminalId'));
    if (params.appendNewline === false) appendTermMetaPill(metaRow, 'appendNewline: false');
    if (params.waitMs !== undefined && params.waitMs !== null) appendTermMetaPill(metaRow, `waitMs: ${params.waitMs}`);
  } else if (functionName === 'terminal_open') {
    const openBadge = document.createElement('span');
    openBadge.className = 'mcp-approval-term-signal';
    openBadge.setAttribute('data-tone', 'info');
    openBadge.textContent = 'OPEN TERMINAL';
    cmdRow.appendChild(openBadge);

    if (strParam('name')) {
      const nameSpan = document.createElement('span');
      nameSpan.textContent = clipPreviewText(strParam('name'), 120);
      cmdRow.appendChild(nameSpan);
    }

    appendTermMetaPill(metaRow, `shell: ${strParam('shell') || 'auto'}`);
    if (strParam('cwd')) appendTermMetaPill(metaRow, `cwd: ${strParam('cwd')}`);
    if (strParam('workspaceId')) appendTermMetaPill(metaRow, `ws: ${strParam('workspaceId')}`);
  } else {
    const destructiveBadge = document.createElement('span');
    destructiveBadge.className = 'mcp-approval-term-signal';
    destructiveBadge.setAttribute('data-tone', 'danger');
    destructiveBadge.textContent = 'DESTRUCTIVE';
    cmdRow.appendChild(destructiveBadge);

    const targetSpan = document.createElement('span');
    const termId = strParam('terminalId') || '(unknown)';
    targetSpan.textContent = `CLOSE TERMINAL ${termId}`;
    cmdRow.appendChild(targetSpan);

    appendTmuxBadge(metaRow, termId);
    if (strParam('workspaceId')) appendTermMetaPill(metaRow, `ws: ${strParam('workspaceId')}`);
  }

  box.appendChild(cmdRow);
  if (metaRow.children.length > 0) {
    box.appendChild(metaRow);
  }
  return box;
};

export const buildApprovalPreviewElement = (functionName: string, params: Record<string, any>): HTMLElement | null => {
  if (!params || typeof params !== 'object') return null;

  const terminalPreview = buildTerminalApprovalPreview(functionName, params);
  if (terminalPreview) return terminalPreview;

  if (functionName === 'repo_patch_file') {
    const box = document.createElement('div');
    box.className = 'mcp-diff-preview';
    if (typeof params.path === 'string' && params.path) {
      const pathHeader = document.createElement('div');
      pathHeader.className = 'mcp-approval-path';
      pathHeader.textContent = params.path;
      box.appendChild(pathHeader);
    }
    let edits: any[] = [];
    if (Array.isArray(params.edits)) {
      edits = params.edits;
    } else if (typeof params.edits === 'string') {
      try {
        const parsed = JSON.parse(params.edits);
        if (Array.isArray(parsed)) edits = parsed;
      } catch {
        edits = [];
      }
    }
    const maxHunks = 5;
    edits.slice(0, maxHunks).forEach((edit, idx) => {
      if (!edit || typeof edit !== 'object') return;
      const hunk = document.createElement('div');
      hunk.className = 'mcp-diff-hunk';
      if (edits.length > 1) {
        const label = document.createElement('div');
        label.className = 'mcp-diff-hunk-label';
        label.textContent = `Hunk #${idx + 1}${edit.replaceAll ? ' (replaceAll)' : ''}`;
        hunk.appendChild(label);
      }
      if (typeof edit.target === 'string') {
        appendDiffLines(hunk, '-', edit.target, 'mcp-diff-del', 8);
      }
      if (typeof edit.replacement === 'string') {
        appendDiffLines(hunk, '+', edit.replacement, 'mcp-diff-add', 8);
      }
      box.appendChild(hunk);
    });
    if (edits.length > maxHunks) {
      const more = document.createElement('div');
      more.className = 'mcp-diff-more';
      more.textContent = `… (+${edits.length - maxHunks} more hunks)`;
      box.appendChild(more);
    }
    return box;
  }

  if (functionName === 'vscode_apply_edit') {
    const box = document.createElement('div');
    box.className = 'mcp-diff-preview';
    const pathParts: string[] = [];
    if (typeof params.path === 'string' && params.path) pathParts.push(params.path);
    if (params.startLine !== undefined) {
      pathParts.push(`L${params.startLine}${params.endLine !== undefined ? `-${params.endLine}` : ''}`);
    }
    if (pathParts.length > 0) {
      const pathHeader = document.createElement('div');
      pathHeader.className = 'mcp-approval-path';
      pathHeader.textContent = pathParts.join(' : ');
      box.appendChild(pathHeader);
    }
    const hunk = document.createElement('div');
    hunk.className = 'mcp-diff-hunk';
    if (typeof params.oldText === 'string' && params.oldText.length > 0) {
      appendDiffLines(hunk, '-', params.oldText, 'mcp-diff-del', 10);
    }
    if (typeof params.newText === 'string') {
      appendDiffLines(hunk, '+', params.newText, 'mcp-diff-add', 10);
    }
    box.appendChild(hunk);
    return box;
  }

  if (
    functionName === 'exec_tool' ||
    functionName === 'job_submit' ||
    functionName === 'repo_run_command' ||
    functionName === 'swarm_dispatch_cli'
  ) {
    const box = document.createElement('div');
    box.className = 'mcp-exec-preview';
    const cmdLine = document.createElement('div');
    cmdLine.className = 'mcp-exec-cmd';
    if (functionName === 'swarm_dispatch_cli') {
      const agent = String(params.agent || 'cli');
      const prompt = String(params.prompt || '').replace(/\s+/g, ' ').trim();
      cmdLine.textContent = `$ ${agent} "${prompt.length > 140 ? prompt.slice(0, 140) + '…' : prompt}"`;
    } else {
      const bin = String(params.tool || params.command || '');
      const rawArgs = Array.isArray(params.args)
        ? params.args
        : typeof params.args === 'string'
          ? (() => {
              try {
                const p = JSON.parse(params.args);
                return Array.isArray(p) ? p : [params.args];
              } catch {
                return [params.args];
              }
            })()
          : [];
      const argStr = rawArgs.map((a: unknown) => String(a)).join(' ');
      cmdLine.textContent = `$ ${bin}${argStr ? ' ' + argStr : ''}`;
    }
    box.appendChild(cmdLine);

    if (typeof params.cwd === 'string' && params.cwd.trim()) {
      const cwdRow = document.createElement('div');
      cwdRow.className = 'mcp-exec-cwd';
      cwdRow.textContent = `cwd: ${params.cwd.trim()}`;
      box.appendChild(cwdRow);
    }
    return box;
  }

  if (functionName === 'repo_write_file') {
    const box = document.createElement('div');
    box.className = 'mcp-diff-preview';
    const contentStr = typeof params.content === 'string' ? params.content : '';
    const lineCount = contentStr ? contentStr.split(/\r?\n/).length : 0;
    const pathHeader = document.createElement('div');
    pathHeader.className = 'mcp-approval-path';
    pathHeader.textContent = `${String(params.path || '(path)')} · ${lineCount} lines (${contentStr.length.toLocaleString()} chars)`;
    box.appendChild(pathHeader);
    if (contentStr) {
      const hunk = document.createElement('div');
      hunk.className = 'mcp-diff-hunk';
      appendDiffLines(hunk, '+', contentStr, 'mcp-diff-add', 6);
      box.appendChild(hunk);
    }
    return box;
  }

  if (functionName === 'repo_move') {
    const box = document.createElement('div');
    box.className = 'mcp-diff-preview';
    const hunk = document.createElement('div');
    hunk.className = 'mcp-diff-hunk';
    if (typeof params.src === 'string') appendDiffLines(hunk, '-', params.src, 'mcp-diff-del', 2);
    if (typeof params.dst === 'string') appendDiffLines(hunk, '+', params.dst, 'mcp-diff-add', 2);
    box.appendChild(hunk);
    return box;
  }

  if (functionName === 'repo_delete') {
    const box = document.createElement('div');
    box.className = 'mcp-diff-preview';
    const hunk = document.createElement('div');
    hunk.className = 'mcp-diff-hunk';
    if (typeof params.path === 'string') appendDiffLines(hunk, '-', params.path, 'mcp-diff-del', 2);
    box.appendChild(hunk);
    return box;
  }

  const keys = Object.keys(params).slice(0, 4);
  if (keys.length === 0) return null;
  const box = document.createElement('div');
  box.className = 'mcp-exec-preview';
  for (const k of keys) {
    const row = document.createElement('div');
    row.className = 'mcp-exec-cwd';
    const v = typeof params[k] === 'string' ? params[k] : JSON.stringify(params[k]);
    const clipped = v && v.length > 110 ? v.slice(0, 110) + '…' : v;
    row.textContent = `${k}: ${clipped}`;
    box.appendChild(row);
  }
  return box;
};

const renderApprovalBanner = (
  blockDiv: HTMLDivElement,
  cardId: string,
  functionName: string,
  params: Record<string, any>,
): void => {
  if (
    blockDiv.querySelector('.mcp-approval-banner') ||
    blockDiv.getAttribute('data-mcp-approved') === '1' ||
    blockDiv.getAttribute('data-mcp-rejected') === '1' ||
    blockDiv.getAttribute('data-mcp-manual-executed') === '1' ||
    blockDiv.classList.contains('exec-success') ||
    blockDiv.classList.contains('exec-running')
  ) {
    return;
  }

  const { tier, label } = getToolRiskTier(functionName);
  const banner = document.createElement('div');
  banner.className = 'mcp-approval-banner';
  banner.setAttribute('data-risk', tier);
  banner.addEventListener('click', e => e.stopPropagation());

  const headerRow = document.createElement('div');
  headerRow.className = 'mcp-approval-header';

  const badge = document.createElement('span');
  badge.className = 'mcp-risk-badge';
  badge.setAttribute('data-risk', tier);
  badge.textContent = label;
  headerRow.appendChild(badge);

  const title = document.createElement('span');
  title.className = 'mcp-approval-title';
  title.textContent = `Safe-Auto paused "${functionName}" for review`;
  headerRow.appendChild(title);

  banner.appendChild(headerRow);

  const previewEl = buildApprovalPreviewElement(functionName, params);
  if (previewEl) {
    banner.appendChild(previewEl);
  }

  const actionsRow = document.createElement('div');
  actionsRow.className = 'mcp-approval-actions';

  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'mcp-approve-btn';
  approveBtn.textContent = 'Approve & Run';
  approveBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    blockDiv.setAttribute('data-mcp-approved', '1');
    banner.remove();
    const executeBtn = blockDiv.querySelector<HTMLButtonElement>('.execute-button');
    if (executeBtn) {
      // Invoke handler with undefined event so components.ts treats this as an explicit manual approval
      if (typeof executeBtn.onclick === 'function') {
        void executeBtn.onclick(undefined as unknown as PointerEvent);
      } else {
        executeBtn.click();
      }
    }
  });

  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'mcp-reject-btn';
  rejectBtn.textContent = 'Reject';
  rejectBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    blockDiv.setAttribute('data-mcp-rejected', '1');
    blockDiv.classList.add('exec-rejected');
    cancelScheduledAutoExecution(cardId, null);
    banner.classList.add('is-rejected');
    while (banner.firstChild) banner.removeChild(banner.firstChild);
    const dismissed = document.createElement('span');
    dismissed.className = 'mcp-approval-dismissed';
    dismissed.textContent = `Rejected "${functionName}" (use Run in header to execute manually)`;
    banner.appendChild(dismissed);
  });

  actionsRow.appendChild(approveBtn);
  actionsRow.appendChild(rejectBtn);
  banner.appendChild(actionsRow);

  const nameRow = blockDiv.querySelector('.function-name');
  if (nameRow && nameRow.nextSibling) {
    blockDiv.insertBefore(banner, nameRow.nextSibling);
  } else {
    blockDiv.appendChild(banner);
  }
};

/**
 * Synchronous eligibility used at the schedule boundary and again immediately before each click.
 * Enforces 3-tier execution mode (`safe-auto` | `manual` | `full-auto`) plus site turn gates.
 */
const canAutoExecuteNow = (
  block: HTMLElement | null,
  details: {
    functionName: string;
    callId?: string;
    provenance?: AistudioProvenance | null;
    geminiTurn?: GeminiTurnIdentity | null;
    geminiInvocationId?: string | null;
  },
): boolean => {
  if (!isExtensionContextAlive()) return false;
  if (block?.getAttribute('data-mcp-manual-executed') === '1') return false;
  if (block?.getAttribute('data-mcp-rejected') === '1') return false;

  // 3-tier execution mode gate
  if (currentExecutionMode === 'manual') return false;
  if (currentExecutionMode === 'safe-auto' && !isToolReadOnly(details.functionName)) {
    return false;
  }

  const automationState = getAutomationState();
  const settingOn = automationState.autoExecute || (isMetaTool(details.functionName) && automationState.autoDiscovery);
  if (!settingOn) return false;
  if (isDiscoveryBlockedByDisableAll(details.functionName)) return false;

  if (isGeminiHost()) {
    if (!canGeminiAutoExecute(block)) return false;
    if (details.geminiTurn && !isGeminiTurnCurrent(block, details.geminiTurn)) return false;
    if (
      details.geminiTurn &&
      details.callId &&
      details.geminiInvocationId &&
      !isGeminiAutomaticInvocationActive(details.geminiTurn, details.callId, details.geminiInvocationId)
    ) {
      return false;
    }
    return true;
  }
  if (isGeminiBusinessHost()) return canGeminiBusinessAutoExecute(block);
  if (isAistudioAppsHost()) return canAistudioAppsAutoExecute(block, details.functionName);
  if (!isAistudioHost()) return true;
  if (!isAistudioAutomaticActionEnabled(details.functionName)) return false;
  if (!details.provenance || !isAistudioProvenanceCurrent(details.provenance)) return false;
  if (!block) return false;

  const current = getAistudioProvenance(block);
  return !!current
    && current.epoch === details.provenance.epoch
    && current.turnId === details.provenance.turnId
    && current.userTurnId === details.provenance.userTurnId;
};

// Common style configurations
const STREAMING_STYLES = {
  pre: {
    margin: '0',
    padding: '12px 14px',
    whiteSpace: 'pre-wrap',
    wordWrap: 'break-word',
    width: '100%',
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    lineHeight: '1.5',
    transition: 'opacity 0.1s ease-out',
    transform: 'translateZ(0)',
    backfaceVisibility: 'hidden',
    perspective: '1000px',
    color: 'inherit',
    background: 'transparent',
    border: 'none',
    overflow: 'auto',
    maxHeight: '300px',
    scrollBehavior: 'smooth',
  },
  paramValue: {
    transition: 'all 0.15s cubic-bezier(0.4, 0, 0.2, 1)',
    transformOrigin: 'top left',
    willChange: 'auto',
    contain: 'layout style paint',
    minHeight: '1.2em',
    position: 'relative',
  },
  contentWrapper: {
    position: 'relative',
    overflow: 'hidden',
    minHeight: 'inherit',
  },
  paramsContainer: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    width: '100%',
  },
} as const;

// Common DOM utilities
const DOMUtils = {
  applyStyles: (element: HTMLElement, styles: Record<string, any>): void => {
    Object.assign(element.style, styles);
  },

  createElement: <T extends HTMLElement>(
    tag: string,
    className?: string,
    attributes?: Record<string, string>,
    styles?: Record<string, any>,
  ): T => {
    const element = document.createElement(tag) as T;
    if (className) element.className = className;
    if (attributes) {
      Object.entries(attributes).forEach(([key, value]) => {
        element.setAttribute(key, value);
      });
    }
    if (styles) DOMUtils.applyStyles(element, styles);
    return element;
  },

  setContent: (element: HTMLElement, content: string, isHTML = false): void => {
    if (isHTML) {
      element.innerHTML = content;
    } else {
      element.textContent = content;
    }
  },

  updateTextIfChanged: (element: HTMLElement, newText: string): boolean => {
    if (element.textContent !== newText) {
      element.textContent = newText;
      return true;
    }
    return false;
  },
};

// Cache management utilities
const CacheUtils = {
  generateContentHash: (content: string): string => {
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return hash.toString(36);
  },

  getCachedElements: (
    blockDiv: HTMLElement,
  ): {
    functionNameElement?: HTMLDivElement;
    paramsContainer?: HTMLDivElement;
    buttonContainer?: HTMLDivElement;
  } => {
    const now = Date.now();
    let cache = elementQueryCache.get(blockDiv);

    if (!cache || now - cache.lastCacheTime > CACHE_TTL) {
      cache = {
        functionNameElement: blockDiv.querySelector<HTMLDivElement>('.function-name') || undefined,
        paramsContainer: blockDiv.querySelector<HTMLDivElement>('.function-params') || undefined,
        buttonContainer: blockDiv.querySelector<HTMLDivElement>('.function-buttons') || undefined,
        lastCacheTime: now,
      };
      elementQueryCache.set(blockDiv, cache);
    }

    return cache;
  },

  parseContentEfficiently: (block: HTMLElement, rawContent: string): ParsedContent => {
    const contentHash = CacheUtils.generateContentHash(rawContent);
    let cached = contentParsingCache.get(block);

    if (cached && cached.lastHash === contentHash) {
      return {
        functionName: cached.functionName,
        callId: cached.callId,
        parameters: cached.parameters,
      };
    }

    const invokeMatch = REGEX_CACHE.invokeMatch.exec(rawContent);
    const functionName = invokeMatch ? invokeMatch[1] : 'function';
    const callId =
      invokeMatch && invokeMatch[2]
        ? invokeMatch[2]
        : `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    const parameters: Record<string, string> = {};
    REGEX_CACHE.paramStartRegex.lastIndex = 0;

    let match;
    while ((match = REGEX_CACHE.paramStartRegex.exec(rawContent)) !== null) {
      const paramName = match[1];
      const startIndex = match.index + match[0].length;
      const endTagIndex = rawContent.indexOf(REGEX_CACHE.endParameterTag, startIndex);

      let extractedValue =
        endTagIndex !== -1 ? rawContent.substring(startIndex, endTagIndex) : rawContent.substring(startIndex);

      const cdataMatch = REGEX_CACHE.cdataMatch.exec(extractedValue);
      extractedValue = cdataMatch ? cdataMatch[1] : extractedValue.trim();

      parameters[paramName] = extractedValue;
    }

    cached = {
      content: rawContent,
      functionName,
      callId,
      parameters,
      lastHash: contentHash,
    };
    contentParsingCache.set(block, cached);

    return { functionName, callId, parameters };
  },
};

// Performance utilities
const PerformanceUtils = {
  batchDOMOperation: (blockId: string, operation: () => void): void => {
    if (!pendingDOMUpdates.has(blockId)) {
      pendingDOMUpdates.set(blockId, []);
    }
    pendingDOMUpdates.get(blockId)!.push(operation);

    if (!rafScheduled) {
      rafScheduled = true;
      scheduleWork(() => {
        pendingDOMUpdates.forEach(operations => {
          operations.forEach(op => op());
        });
        pendingDOMUpdates.clear();
        rafScheduled = false;
      });
    }
  },

  batchStreamingUpdate: (paramId: string, operation: () => void): void => {
    const existing = streamingDebouncers.get(paramId);
    if (existing) {
      existing();
      streamingDebouncers.delete(paramId);
    }

    const cancel = bgSetTimeout(() => {
      streamingDebouncers.delete(paramId);
      scheduleWork(() => {
        operation();
      });
    }, STREAMING_DEBOUNCE_MS);
    streamingDebouncers.set(paramId, cancel);
  },

  cleanupTimeout: (key: string): void => {
    const cancel = activeTimeouts.get(key);
    if (cancel) {
      cancel();
      activeTimeouts.delete(key);
    }
  },

  setManagedTimeout: (key: string, callback: () => void, delay: number): void => {
    PerformanceUtils.cleanupTimeout(key);
    const cancel = bgSetTimeout(() => {
      activeTimeouts.delete(key);
      callback();
    }, delay);
    activeTimeouts.set(key, cancel);
  },
};

// Scroll management utilities
const ScrollUtils = {
  createScrollHandler: (element: HTMLElement): ScrollHandler => {
    let scrollTimeout: number | undefined;

    const onScroll = () => {
      (element as any)._userHasScrolled = true;

      if (scrollTimeout) clearTimeout(scrollTimeout);
      scrollTimeout = window.setTimeout(() => {
        const isNearBottom = element.scrollTop >= element.scrollHeight - element.clientHeight - 50;
        if (isNearBottom) {
          (element as any)._userHasScrolled = false;
        }
      }, 3000);
    };

    const cleanup = () => {
      element.removeEventListener('scroll', onScroll);
      if (scrollTimeout) clearTimeout(scrollTimeout);
      (element as any)._scrollInitialized = false;
    };

    element.addEventListener('scroll', onScroll, { passive: true });
    (element as any)._scrollInitialized = true;
    (element as any)._scrollCleanup = cleanup;

    return { element, timeout: scrollTimeout, cleanup };
  },

  setupScrollTracking: (paramValueElement: HTMLElement): void => {
    if (!(paramValueElement as any)._scrollHandlersInitialized) {
      ScrollUtils.createScrollHandler(paramValueElement);

      const preElement = paramValueElement.querySelector('pre');
      if (preElement) {
        ScrollUtils.createScrollHandler(preElement);
      }

      (paramValueElement as any)._scrollHandlersInitialized = true;
    }
  },

  performOptimizedScroll: (paramValueElement: HTMLElement, forceScroll: boolean = false): void => {
    requestAnimationFrame(() => {
      // Auto-scroll the parameter value container
      if (paramValueElement.scrollHeight > paramValueElement.clientHeight) {
        const shouldAutoScroll = forceScroll || !(paramValueElement as any)._userHasScrolled;

        if (shouldAutoScroll) {
          const targetScroll = paramValueElement.scrollHeight - paramValueElement.clientHeight;
          const currentScroll = paramValueElement.scrollTop;
          const diff = targetScroll - currentScroll;

          if (diff > 10) {
            paramValueElement.scrollTo({
              top: targetScroll,
              behavior: 'smooth',
            });
          } else if (diff > 0) {
            paramValueElement.scrollTop = targetScroll;
          }
        }
      }

      // Auto-scroll the inner pre element if it exists and has content
      const preElement = paramValueElement.querySelector('pre');
      if (preElement && preElement.scrollHeight > preElement.clientHeight) {
        const shouldAutoScrollPre = forceScroll || !(preElement as any)._userHasScrolled;

        if (shouldAutoScrollPre) {
          const targetScroll = preElement.scrollHeight - preElement.clientHeight;
          const currentScroll = preElement.scrollTop;
          const diff = targetScroll - currentScroll;

          if (diff > 10) {
            preElement.scrollTo({
              top: targetScroll,
              behavior: 'smooth',
            });
          } else if (diff > 0) {
            preElement.scrollTop = targetScroll;
          }
        }
      }
    });
  },

  // Enhanced scroll function specifically for streaming content
  performStreamingScroll: (paramValueElement: HTMLElement): void => {
    // Reset user scroll tracking during active streaming
    (paramValueElement as any)._userHasScrolled = false;
    const preElement = paramValueElement.querySelector('pre');
    if (preElement) {
      (preElement as any)._userHasScrolled = false;
    }
    
    // Force scroll to bottom for streaming content
    ScrollUtils.performOptimizedScroll(paramValueElement, true);
  },
};

// Monaco editor CSP-compatible configuration
const configureMonacoEditorForCSP = (): void => {
  if (typeof window !== 'undefined' && (window as any).monaco) {
    try {
      (window as any).monaco.editor.onDidCreateEditor((editor: any) => {
        editor.updateOptions({
          wordBasedSuggestions: false,
          snippetSuggestions: false,
          suggestOnTriggerCharacters: false,
          semanticHighlighting: { enabled: false },
          codeLens: false,
          formatOnType: false,
          folding: false,
        });
      });

      (window as any).MonacoEnvironment = {
        getWorkerUrl: () =>
          'data:text/javascript;charset=utf-8,logger.debug("Monaco worker disabled for CSP compatibility");',
      };

      logger.debug('Monaco editor configured for CSP compatibility');
    } catch (e) {
      logger.error('Failed to configure Monaco editor for CSP:', e);
    }
  }
};

// Inject enhanced streaming styles for better UX
const injectStreamingStyles = (() => {
  let injected = false;
  return () => {
    if (injected) return;
    injected = true;

    const style = DOMUtils.createElement<HTMLStyleElement>('style');
    style.textContent = `
      .streaming-param-name {
        position: relative;
      }
      
      .param-value[data-streaming="true"] {
        position: relative;
        background: linear-gradient(135deg, 
          rgba(0, 212, 255, 0.03) 0%, 
          rgba(0, 153, 204, 0.01) 100%);
        border-left: 2px solid rgba(0, 212, 255, 0.2);
        padding-left: 8px;
        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
      }
      
      /* Enhanced scrolling styles */
      .param-value[data-streaming="true"] {
        overflow-y: auto !important;
        max-height: 300px !important;
        scroll-behavior: smooth !important;
      }
      
      .param-value[data-streaming="true"]::-webkit-scrollbar {
        width: 6px;
      }
      
      .param-value[data-streaming="true"]::-webkit-scrollbar-track {
        background: rgba(0, 0, 0, 0.1);
        border-radius: 3px;
      }
      
      .param-value[data-streaming="true"]::-webkit-scrollbar-thumb {
        background: rgba(0, 212, 255, 0.5);
        border-radius: 3px;
        transition: background 0.2s ease;
      }
      
      .param-value[data-streaming="true"]::-webkit-scrollbar-thumb:hover {
        background: rgba(0, 212, 255, 0.8);
      }
      
      /* Fix text color inheritance for both themes */
      .function-block.theme-light .param-value[data-streaming="true"] pre,
      .function-block:not(.theme-dark) .param-value[data-streaming="true"] pre {
        color: inherit !important;
      }
      
      .function-block.theme-dark .param-value[data-streaming="true"] pre {
        color: inherit !important;
      }
      
      /* Spinner animation styles - ensure they're loaded */
      .spinner {
        display: inline-block;
        width: 14px;
        height: 14px;
        border: 2px solid rgba(26, 115, 232, 0.3);
        border-top: 2px solid #1a73e8;
        border-radius: 50%;
        animation: spinner-spin 1s linear infinite;
        flex-shrink: 0;
        will-change: transform;
        transform: translate3d(0, 0, 0);
        backface-visibility: hidden;
        contain: layout style;
      }
      
      .function-block.theme-dark .spinner {
        border: 2px solid rgba(138, 180, 248, 0.3);
        border-top: 2px solid #8ab4f8;
      }
      
      @keyframes spinner-spin {
        0% { transform: rotate(0deg) translate3d(0,0,0); }
        100% { transform: rotate(360deg) translate3d(0,0,0); }
      }
    `;
    document.head.appendChild(style);
  };
})();

// State management for rendered elements
export const processedElements = new WeakSet<HTMLElement>();
export const renderedFunctionBlocks = new Map<string, HTMLDivElement>();

// Centralized execution tracking system to prevent race conditions and duplicate executions
interface ExecutionTracker {
  attempts: Map<string, number>;
  executed: Set<string>;
  executedFunctions: Set<string>;
  isFunctionExecuted(callId: string, contentSignature: string, functionName?: string): boolean;
  markFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void;
  isBlockExecuted(blockId: string): boolean;
  markBlockExecuted(blockId: string): void;
  getAttempts(blockId: string): number;
  incrementAttempts(blockId: string): number;
  cleanupBlock(blockId: string): void;
}

// Implementation of the execution tracker
export const executionTracker: ExecutionTracker = {
  attempts: new Map<string, number>(),
  executed: new Set<string>(),
  executedFunctions: new Set<string>(),

  isFunctionExecuted(callId: string, contentSignature: string, functionName?: string): boolean {
    logger.debug(`isFunctionExecuted called with: callId='${callId}', signature='${contentSignature}', funcName='${functionName || 'undefined'}'`,
    );

    let effectiveFunctionName = functionName;

    if (typeof effectiveFunctionName === 'undefined' || effectiveFunctionName === null) {
      let functionNameFromMemory = '';
      for (const key of this.executedFunctions) {
        const parts = key.split(':');
        if (parts.length === 3 && parts[1] === callId && parts[2] === contentSignature) {
          functionNameFromMemory = parts[0];
          break;
        }
      }
      if (functionNameFromMemory) {
        effectiveFunctionName = functionNameFromMemory;
        logger.debug(`Found functionName='${effectiveFunctionName}' from executedFunctions set`);
      }
    }

    if (typeof effectiveFunctionName === 'string') {
      const key = `${effectiveFunctionName}:${callId}:${contentSignature}`;
      const inMemory = this.executedFunctions.has(key);
      const inStorage = getPreviousExecution(effectiveFunctionName, callId, contentSignature) !== null;
      logger.debug(`isFunctionExecuted (Standard Check): Key='${key}', inMemory=${inMemory}, inStorage=${inStorage}`,
      );
      return inMemory || inStorage;
    } else {
      const key = `${callId}:${contentSignature}`;
      const inMemory = this.executedFunctions.has(key) || this.executedFunctions.has(`:${callId}:${contentSignature}`);
      const inStorage = getPreviousExecutionLegacy(callId, contentSignature) !== null;
      logger.debug(`isFunctionExecuted (Legacy Check): Key='${key}', inMemory=${inMemory}, inStorage=${inStorage}`,
      );
      return inMemory || inStorage;
    }
  },

  markFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void {
    const key = functionName ? `${functionName}:${callId}:${contentSignature}` : `${callId}:${contentSignature}`;
    this.executedFunctions.add(key);
  },

  isBlockExecuted(blockId: string): boolean {
    return this.executed.has(blockId) === true;
  },

  markBlockExecuted(blockId: string): void {
    this.executed.add(blockId);
  },

  getAttempts(blockId: string): number {
    return this.attempts.get(blockId) || 0;
  },

  incrementAttempts(blockId: string): number {
    const current = this.getAttempts(blockId);
    const newValue = current + 1;
    this.attempts.set(blockId, newValue);
    return newValue;
  },

  cleanupBlock(blockId: string): void {
    this.attempts.delete(blockId);
    clearAutoExecScheduled(blockId);
  },
};

// Auto expand/collapse utilities
const AutoExpandUtils = {
  expandBlock: (blockDiv: HTMLDivElement, animate: boolean = true): void => {
    if (blockDiv.classList.contains('expanded')) return;
    
    const expandButton = blockDiv.querySelector('.expand-button') as HTMLButtonElement;
    const expandableContent = blockDiv.querySelector('.expandable-content') as HTMLDivElement;
    
    if (!expandButton || !expandableContent) return;
    
    blockDiv.classList.add('expanded', 'auto-expanded');
    
    if (animate) {
      // Smooth expansion animation
      DOMUtils.applyStyles(expandableContent, {
        display: 'block',
        maxHeight: '0px',
        opacity: '0',
        paddingTop: '0',
        paddingBottom: '0',
      });
      
      const targetHeight = expandableContent.scrollHeight + 24;

      requestAnimationFrame(() => {
        DOMUtils.applyStyles(expandableContent, {
          maxHeight: targetHeight + 'px',
          opacity: '1',
          paddingTop: '12px',
          paddingBottom: '12px',
          transition:
            'max-height 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94), opacity 0.4s ease, padding 0.4s ease',
        });

        const expandIcon = expandButton.querySelector('svg path');
        if (expandIcon) {
          expandIcon.setAttribute('d', 'M16 14l-4-4-4 4');
        }
        setI18nAttr(expandButton, 'title', 'card.collapseFnDetails');
      });

      // Release the height clamp after the animation so content that streams in
      // afterwards is not clipped at the height measured at expand time.
      PerformanceUtils.setManagedTimeout(
        'expand-' + blockDiv.getAttribute('data-block-id'),
        () => {
          if (blockDiv.classList.contains('expanded')) {
            expandableContent.style.maxHeight = 'none';
          }
        },
        450,
      );
    } else {
      // Instant expansion
      DOMUtils.applyStyles(expandableContent, {
        display: 'block',
        maxHeight: 'none',
        opacity: '1',
        paddingTop: '12px',
        paddingBottom: '12px',
      });
    }
  },
  
  collapseBlock: (blockDiv: HTMLDivElement, animate: boolean = true): void => {
    if (!blockDiv.classList.contains('expanded') || !blockDiv.classList.contains('auto-expanded')) return;
    
    const expandButton = blockDiv.querySelector('.expand-button') as HTMLButtonElement;
    const expandableContent = blockDiv.querySelector('.expandable-content') as HTMLDivElement;
    
    if (!expandButton || !expandableContent) return;
    
    blockDiv.classList.remove('expanded', 'auto-expanded');
    
    if (animate) {
      // Smooth collapse animation
      const currentHeight = expandableContent.scrollHeight;
      expandableContent.style.maxHeight = currentHeight + 'px';
      expandableContent.offsetHeight; // Force reflow
      
      requestAnimationFrame(() => {
        DOMUtils.applyStyles(expandableContent, {
          maxHeight: '0px',
          opacity: '0',
          paddingTop: '0',
          paddingBottom: '0',
          transition:
            'max-height 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94), opacity 0.4s ease, padding 0.4s ease',
        });

        const expandIcon = expandButton.querySelector('svg path');
        if (expandIcon) {
          expandIcon.setAttribute('d', 'M8 10l4 4 4-4');
        }
        setI18nAttr(expandButton, 'title', 'card.expandFnDetails');
      });
      
      // Hide after animation completes
      setTimeout(() => {
        if (!blockDiv.classList.contains('expanded')) {
          expandableContent.style.display = 'none';
        }
      }, 400);
    } else {
      // Instant collapse
      DOMUtils.applyStyles(expandableContent, {
        display: 'none',
        maxHeight: '0px',
        opacity: '0',
        paddingTop: '0',
        paddingBottom: '0',
      });
    }
  },
  
  scheduleAutoCollapse: (blockDiv: HTMLDivElement, delay: number = 2000): void => {
    const blockId = blockDiv.getAttribute('data-block-id');
    if (!blockId) return;
    
    const timeoutKey = `auto-collapse-${blockId}`;
    PerformanceUtils.cleanupTimeout(timeoutKey);
    
    PerformanceUtils.setManagedTimeout(
      timeoutKey,
      () => {
        // Only collapse if no streaming is active and block is auto-expanded
        const stillStreaming = blockDiv.querySelector('[data-streaming="true"]');
        if (!stillStreaming && blockDiv.classList.contains('auto-expanded')) {
          AutoExpandUtils.collapseBlock(blockDiv, true);
        }
      },
      delay
    );
  },
};

// Function block element creation utilities
const BlockElementUtils = {
  createFunctionNameSection: (
    functionName: string,
    callId: string,
    isComplete: boolean,
    isPreExistingIncomplete: boolean,
  ): HTMLDivElement => {
    const functionNameElement = DOMUtils.createElement<HTMLDivElement>('div', 'function-name');

    const leftSection = DOMUtils.createElement<HTMLDivElement>('div', 'function-name-left');

    // Create a container for function name and spinner (inline)
    const functionNameRow = DOMUtils.createElement<HTMLDivElement>('div', 'function-name-row');
    DOMUtils.applyStyles(functionNameRow, {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
    });

    const functionNameText = DOMUtils.createElement<HTMLSpanElement>('span', 'function-name-text');
    functionNameText.textContent = functionName;
    functionNameRow.appendChild(functionNameText);

    if (!isComplete && !isPreExistingIncomplete) {
      const spinner = DOMUtils.createElement<HTMLDivElement>('div', 'spinner');
      functionNameRow.appendChild(spinner);
    }

    leftSection.appendChild(functionNameRow);

    const rightSection = DOMUtils.createElement<HTMLDivElement>('div', 'function-name-right');

    if (callId) {
      const callIdElement = DOMUtils.createElement<HTMLSpanElement>('span', 'call-id');
      callIdElement.textContent = callId;
      rightSection.appendChild(callIdElement);
    }

    functionNameElement.appendChild(leftSection);
    functionNameElement.appendChild(rightSection);

    return functionNameElement;
  },

  createExpandButton: (): HTMLButtonElement => {
    const expandButton = DOMUtils.createElement<HTMLButtonElement>('button', 'expand-button');
    expandButton.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M8 10l4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    `;
    setI18nAttr(expandButton, 'title', 'card.expandFnDetails');
    return expandButton;
  },

  createExpandableContent: (): HTMLDivElement => {
    const expandableContent = DOMUtils.createElement<HTMLDivElement>('div', 'expandable-content');
    DOMUtils.applyStyles(expandableContent, {
      display: 'none',
      overflow: 'hidden',
      transition: 'max-height .25s cubic-bezier(0.4,0,0.2,1), opacity .25s ease, padding .25s ease',
      maxHeight: '0px',
      opacity: '0',
    });
    return expandableContent;
  },

  setupExpandCollapse: (
    blockDiv: HTMLDivElement,
    expandButton: HTMLButtonElement,
    expandableContent: HTMLDivElement,
  ): void => {
    const toggleExpandCollapse = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();

      const isCurrentlyExpanded = blockDiv.classList.contains('expanded');
      const expandIcon = expandButton.querySelector('svg path');

      if (isCurrentlyExpanded) {
        // Collapse
        blockDiv.classList.remove('expanded');

        // Get current computed height including padding
        const currentHeight = expandableContent.scrollHeight;
        expandableContent.style.maxHeight = currentHeight + 'px';
        expandableContent.offsetHeight; // Force reflow

        requestAnimationFrame(() => {
          DOMUtils.applyStyles(expandableContent, {
            maxHeight: '0px',
            opacity: '0',
            paddingTop: '0',
            paddingBottom: '0',
          });

          if (expandIcon) {
            expandIcon.setAttribute('d', 'M8 10l4 4 4-4');
          }
          setI18nAttr(expandButton, 'title', 'card.expandFnDetails');
        });

        // Hide after animation completes
        setTimeout(() => {
          if (!blockDiv.classList.contains('expanded')) {
            expandableContent.style.display = 'none';
          }
        }, 250);
      } else {
        // Expand
        blockDiv.classList.add('expanded');

        // Prepare for expansion
        DOMUtils.applyStyles(expandableContent, {
          display: 'block',
          maxHeight: '0px',
          opacity: '0',
          paddingTop: '0',
          paddingBottom: '0',
        });

        // Calculate target height with padding
        const targetHeight = expandableContent.scrollHeight + 24; // 12px top + 12px bottom padding

        requestAnimationFrame(() => {
          DOMUtils.applyStyles(expandableContent, {
            maxHeight: targetHeight + 'px',
            opacity: '1',
            paddingTop: '12px',
            paddingBottom: '12px',
          });

          if (expandIcon) {
            expandIcon.setAttribute('d', 'M16 14l-4-4-4 4');
          }
          setI18nAttr(expandButton, 'title', 'card.collapseFnDetails');
        });

        // Release the height clamp after the animation so later content isn't clipped.
        PerformanceUtils.setManagedTimeout(
          'expand-' + blockDiv.getAttribute('data-block-id'),
          () => {
            if (blockDiv.classList.contains('expanded')) {
              expandableContent.style.maxHeight = 'none';
            }
          },
          450,
        );
      }
    };

    // Attach click handlers once; renderFunctionCall calls this every pass.
    if (!(expandButton as any)._wired) {
      expandButton.onclick = toggleExpandCollapse;

      // Make entire function-name area clickable
      const functionNameElement = blockDiv.querySelector('.function-name') as HTMLDivElement;
      if (functionNameElement) {
        DOMUtils.applyStyles(functionNameElement, {
          cursor: 'pointer',
        });
        functionNameElement.onclick = toggleExpandCollapse;
      }

      (expandButton as any)._wired = true;
    }
  },
};

// Parameter element utilities
const ParamElementUtils = {
  createParamName: (name: string, paramId: string): HTMLDivElement => {
    const paramNameElement = DOMUtils.createElement<HTMLDivElement>('div', 'param-name', { 'data-param-id': paramId });
    paramNameElement.textContent = name;
    return paramNameElement;
  },

  createParamValue: (paramId: string, name: string): HTMLDivElement => {
    const paramValueElement = DOMUtils.createElement<HTMLDivElement>('div', 'param-value', {
      'data-param-id': paramId,
      'data-param-name': name,
    });

    DOMUtils.applyStyles(paramValueElement, STREAMING_STYLES.paramValue);
    return paramValueElement;
  },

  createStreamingContent: (
    paramValueElement: HTMLDivElement,
  ): { preElement: HTMLPreElement; contentWrapper: HTMLDivElement } => {
    paramValueElement.innerHTML = '';

    const contentWrapper = DOMUtils.createElement<HTMLDivElement>('div', 'content-wrapper');
    DOMUtils.applyStyles(contentWrapper, STREAMING_STYLES.contentWrapper);

    const preElement = DOMUtils.createElement<HTMLPreElement>('pre');
    DOMUtils.applyStyles(preElement, STREAMING_STYLES.pre);

    contentWrapper.appendChild(preElement);
    paramValueElement.appendChild(contentWrapper);

    return { preElement, contentWrapper };
  },

  updateContent: (preElement: HTMLPreElement, displayValue: string, isStreaming: boolean): void => {
    const current = preElement.textContent || '';
    if (current === displayValue) return;
    // Append only the new tail when content grows monotonically (the common streaming case)
    // to avoid replacing the whole text node (and the opacity flash it used to cause).
    const first = preElement.firstChild;
    if (
      displayValue.startsWith(current) &&
      current.length > 0 &&
      first?.nodeType === Node.TEXT_NODE &&
      !first.nextSibling
    ) {
      (first as Text).appendData(displayValue.slice(current.length));
    } else {
      preElement.textContent = displayValue;
    }
  },

  handleStreamingState: (
    paramNameElement: HTMLDivElement,
    paramValueElement: HTMLDivElement,
    paramId: string,
    isStreaming: boolean,
  ): void => {
    const timeoutKey = `streaming-timeout-${paramId}`;
    PerformanceUtils.cleanupTimeout(timeoutKey);

    if (isStreaming) {
      if (!paramNameElement.classList.contains('streaming-param-name')) {
        paramNameElement.classList.add('streaming-param-name');
      }
      paramValueElement.setAttribute('data-streaming', 'true');

      if (!paramValueElement.hasAttribute('data-streaming-styled')) {
        DOMUtils.applyStyles(paramValueElement, {
          willChange: 'scroll-position, contents',
          containIntrinsicSize: 'auto 1.2em',
        });

        ParamElementUtils.checkAndApplyOverflow(paramValueElement);
        paramValueElement.setAttribute('data-streaming-styled', 'true');
        ScrollUtils.setupScrollTracking(paramValueElement);
      }

      ScrollUtils.performStreamingScroll(paramValueElement);
      // Streaming state is cleared only when the parser reports the param complete
      // (the else branch below) — no timeout-based teardown that caused collapse/re-expand churn.
    } else {
      if (paramNameElement.classList.contains('streaming-param-name')) {
        setTimeout(() => {
          paramNameElement.classList.remove('streaming-param-name');
          paramValueElement.removeAttribute('data-streaming');
          paramValueElement.removeAttribute('data-streaming-styled');
          DOMUtils.applyStyles(paramValueElement, {
            willChange: 'auto',
            containIntrinsicSize: 'auto',
          });
        }, 100);
      }

      setTimeout(() => ParamElementUtils.checkAndApplyOverflow(paramValueElement), 200);
    }
  },

  checkAndApplyOverflow: (paramValueElement: HTMLDivElement): void => {
    const needsScroll = paramValueElement.scrollHeight > 300;
    const hasScroll = paramValueElement.style.overflow === 'auto';

    if (needsScroll && !hasScroll) {
      DOMUtils.applyStyles(paramValueElement, {
        overflow: 'auto',
        maxHeight: '300px',
        scrollBehavior: 'smooth',
        scrollbarWidth: 'thin',
      });
    } else if (!needsScroll && hasScroll) {
      DOMUtils.applyStyles(paramValueElement, {
        overflow: 'visible',
        maxHeight: 'none',
      });
    }
  },
};

// Auto-execution utilities
const AutoExecutionUtils = {
  setupOptimizedAutoExecution: (blockId: string, functionDetails: any): void => {
    const setupAutoExecution = () => {
      const attempts = executionTracker.incrementAttempts(blockId);

      if (attempts > MAX_AUTO_EXECUTE_ATTEMPTS) {
        logger.debug(`Auto-execute: Giving up on block ${blockId} after ${attempts - 1} attempts`);
        releaseAistudioAutomaticInvocation(functionDetails.invocationId);
        releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
        executionTracker.cleanupBlock(blockId);
        return;
      }

      logger.debug(`Auto-execute attempt ${attempts}/${MAX_AUTO_EXECUTE_ATTEMPTS} for block ${blockId}`);

      // Get auto execute delay & speed profile from window state
      const automationState = (window as any).__mcpAutomationState;
      const effectiveProfile = normalizeAutomationProfileMode(
        automationState?.automationProfile ?? cachedAutomationProfile,
      );
      const effectiveDelayMs = computeAutoExecuteDelayMs(automationState?.autoExecuteDelay, effectiveProfile);

      logger.debug(`Using delay of ${effectiveDelayMs}ms (profile=${effectiveProfile}) for block ${blockId}`);

      ensureAutoExecKeepalive();

      const timeoutKey = `auto-exec-${blockId}-${attempts}`;
      markAutoExecScheduled(blockId);
      scheduledAutoExecTimers.set(blockId, {
        timeoutKey,
        invocationId: functionDetails.invocationId,
        geminiInvocationId: functionDetails.geminiInvocationId,
        geminiLogicalKey: functionDetails.geminiLogicalKey,
      });
      PerformanceUtils.setManagedTimeout(
        timeoutKey,
        () => {
          scheduledAutoExecTimers.delete(blockId);
          try {
          if (
            isGeminiHost() &&
            functionDetails.geminiTurn &&
            !isGeminiAutomaticInvocationActive(
              functionDetails.geminiTurn,
              functionDetails.callId,
              functionDetails.geminiInvocationId,
            )
          ) {
            logger.debug(`Auto-execute: Gemini logical call no longer active for block ${blockId}; cancelling`);
            executionTracker.cleanupBlock(blockId);
            return;
          }

          const rootHint = renderedFunctionBlocks.get(blockId);
          let currentBlock = querySelectorInNodeRootOrDeep<HTMLDivElement>(
            rootHint?.isConnected ? rootHint : null,
            `.function-block[data-block-id="${blockId}"]`,
          );
          if (
            currentBlock &&
            isGeminiHost() &&
            functionDetails.geminiTurn &&
            !isGeminiTurnCurrent(currentBlock, functionDetails.geminiTurn)
          ) {
            currentBlock = null;
          }

          if (!currentBlock) {
            logger.debug(`Auto-execute: Original block ${blockId} not found. Searching for replacement...`);
            currentBlock = AutoExecutionUtils.findReplacementBlock(functionDetails);
          }

          if (!currentBlock) {
            logger.debug(
              `Auto-execute: Block ${blockId} not found (attempt ${attempts}/${MAX_AUTO_EXECUTE_ATTEMPTS})`,
            );
            if (attempts < MAX_AUTO_EXECUTE_ATTEMPTS) {
              setupAutoExecution();
            } else {
              logger.debug(`Auto-execute: Giving up on block ${blockId} - not found in DOM`);
              releaseAistudioAutomaticInvocation(functionDetails.invocationId);
              releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
              executionTracker.cleanupBlock(blockId);
            }
            return;
          }

          // On AI Studio and Gemini, turn provenance + logical invocation claims govern replay/dedupe
          // per turn; URL-keyed localStorage history keeps "Last run / Run again" working without
          // blocking repeated calls across later turns in the same conversation.
          const finalCheckExecuted =
            isAistudioHost() || isAistudioAppsHost() || isGeminiHost()
              ? null
              : getPreviousExecution(
                  functionDetails.functionName,
                  functionDetails.callId,
                  functionDetails.contentSignature,
                );
          if (finalCheckExecuted) {
            logger.debug(`Auto-execute: Function already executed, skipping.`);
            executionTracker.cleanupBlock(blockId);
            return;
          }

          if (!canAutoExecuteNow(currentBlock, functionDetails)) {
            logger.debug(`Auto-execute: eligibility changed before click for block ${blockId}; cancelling`);
            releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
            executionTracker.cleanupBlock(blockId);
            return;
          }

          const executeButton = currentBlock.querySelector<HTMLButtonElement>('.execute-button');
          if (executeButton) {
            const readOnly = isToolReadOnly(functionDetails.functionName);
            const extractedParams =
              functionDetails && typeof functionDetails.params === 'object' && functionDetails.params !== null
                ? (functionDetails.params as Record<string, unknown>)
                : undefined;
            const resourceKey = deriveToolResourceKey(
              functionDetails.functionName,
              extractedParams,
              typeof functionDetails.callId === 'string' ? functionDetails.callId : undefined,
            );
            ensureAutoExecKeepalive();
            logger.debug(
              `Auto-execute: Enqueuing function ${functionDetails.functionName} (readOnly=${readOnly}, resourceKey=${resourceKey ?? 'global'})`,
            );
            const blockToSettle = currentBlock;
            (window as any).__mcpExecPending = ((window as any).__mcpExecPending || 0) + 1;
            if (readOnly) {
              (window as any).__mcpReadOnlyExecPending = ((window as any).__mcpReadOnlyExecPending || 0) + 1;
            }
            void execScheduler
              .enqueue({
                readOnly,
                resourceKey,
                task: async () =>
                  withBackgroundTaskLock('mcp-tool-exec', async () => {
                    try {
                      let activeBlock: HTMLDivElement | null = blockToSettle;
                      if (isGeminiHost() && !activeBlock.isConnected) {
                        activeBlock = AutoExecutionUtils.findReplacementBlock(functionDetails);
                      }
                      // Re-check immediately before the queued click: a delayed batch, a settings
                      // change, Disable All, navigation or a remount may have invalidated it.
                      if (!activeBlock || !canAutoExecuteNow(activeBlock, functionDetails)) {
                        logger.debug(`Auto-execute: eligibility changed in queue for block ${blockId}; skipping click`);
                        releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
                        return;
                      }
                      telemetry('auto_execute');
                      const queuedButton = activeBlock.querySelector<HTMLButtonElement>('.execute-button');
                      if (!queuedButton) {
                        logger.debug(`Auto-execute: execute button disappeared in queue for block ${blockId}; skipping`);
                        releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
                        return;
                      }
                      if (functionDetails.invocationId) {
                        queuedButton.setAttribute('data-mcp-invocation-id', functionDetails.invocationId);
                      }
                      if (functionDetails.geminiInvocationId) {
                        queuedButton.setAttribute('data-mcp-gemini-invocation-id', functionDetails.geminiInvocationId);
                      }
                      try {
                        queuedButton.click();
                      } finally {
                        queuedButton.removeAttribute('data-mcp-gemini-invocation-id');
                      }
                      await waitForSettled(activeBlock);
                    } catch (e) {
                      logger.error('Auto-execute scheduler error:', e);
                    }
                  }),
              })
              .catch(e => {
                logger.error('Auto-execute scheduler rejection:', e);
              })
              .finally(() => {
                (window as any).__mcpExecPending = Math.max(0, ((window as any).__mcpExecPending || 1) - 1);
                if (readOnly) {
                  (window as any).__mcpReadOnlyExecPending = Math.max(
                    0,
                    ((window as any).__mcpReadOnlyExecPending || 1) - 1,
                  );
                }
              });
            executionTracker.cleanupBlock(blockId);
          } else {
            logger.debug(`Auto-execute: Execute button not found (attempt ${attempts}/${MAX_AUTO_EXECUTE_ATTEMPTS})`);
            if (attempts < MAX_AUTO_EXECUTE_ATTEMPTS) {
              setupAutoExecution();
            } else {
              logger.debug(`Auto-execute: Giving up on block ${blockId} - button not found`);
              releaseAistudioAutomaticInvocation(functionDetails.invocationId);
              releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
              executionTracker.cleanupBlock(blockId);
            }
          }
          } catch (error) {
            logger.error(`Auto-execute timer error for block ${blockId}:`, error);
            releaseGeminiAutomaticInvocation(functionDetails.geminiInvocationId);
            executionTracker.cleanupBlock(blockId);
          }
        },
        effectiveDelayMs, // Base delay (10ms in Hyper 0s mode, 80ms in Turbo 0s mode, delay+80ms otherwise)
      );
    };

    setupAutoExecution();
  },

  findReplacementBlock: (functionDetails: any): HTMLDivElement | null => {
    const potentialBlocks = querySelectorAllSiteAware<HTMLDivElement>('.function-block');
    for (const block of potentialBlocks) {
      // Match on the rendered (format-normalised) name + call-id instead of re-parsing the raw
      // body with an XML-only <invoke> regex. That regex never matched JSON/JSONL (compact-mode)
      // blocks, so when the page re-rendered a compact block during the auto-execute delay the
      // recovery lookup always failed and auto-execute silently never fired.
      const name = block.querySelector('.function-name-text')?.textContent?.trim();
      const callId = block.querySelector('.call-id')?.textContent?.trim();

      if (name === functionDetails.functionName && callId === functionDetails.callId) {
        if (isGeminiHost()) {
          if (block.getAttribute('data-mcp-manual-executed') === '1') continue;
          if (functionDetails.geminiTurn && !isGeminiTurnCurrent(block, functionDetails.geminiTurn)) continue;
          if (!canGeminiAutoExecute(block)) continue;
          logger.debug(`Auto-execute: Found replacement block for Gemini turn, attempting execution.`);
          return block;
        }
        if (isGeminiBusinessHost()) {
          if (block.getAttribute('data-mcp-manual-executed') === '1') continue;
          if (!canGeminiBusinessAutoExecute(block)) continue;
          logger.debug(`Auto-execute: Found replacement block for Gemini Business turn, attempting execution.`);
          return block;
        }

        const alreadyExecuted =
          isAistudioHost() || isAistudioAppsHost()
            ? null
            : getPreviousExecution(
                functionDetails.functionName,
                functionDetails.callId,
                functionDetails.contentSignature,
              );

        if (!alreadyExecuted) {
          logger.debug(`Auto-execute: Found replacement block, attempting execution.`);
          return block;
        }
      }
    }
    return null;
  },
};

interface DeferredAistudioCard {
  block: HTMLPreElement;
  cardDiv: HTMLDivElement;
  cardId: string;
  epoch: number;
  functionName: string;
  callId: string;
  contentSignature: string;
  params: Record<string, any>;
}

/**
 * AI Studio cards that rendered complete before this turn could be positively identified: the
 * submitted user bubble can mount empty and receive its text afterwards, so the gate has not bound
 * the turn yet. They remain pending (never executed) and are re-derived only when the turn binding
 * changes. Historical cards, later turns and other conversations are rejected by the gate itself.
 */
const pendingAistudioCards = new Map<string, DeferredAistudioCard>();

const deferAistudioCard = (entry: Omit<DeferredAistudioCard, 'epoch'>): void => {
  const epoch = getAistudioCycleEpoch();
  if (epoch === null) return;
  pendingAistudioCards.set(entry.cardId, { ...entry, epoch });
};

const recheckDeferredAistudioCards = (): void => {
  if (!isAistudioHost() || pendingAistudioCards.size === 0) return;
  const epoch = getAistudioCycleEpoch();
  for (const [cardId, entry] of Array.from(pendingAistudioCards.entries())) {
    if (!entry.block.isConnected || !entry.cardDiv.isConnected) {
      pendingAistudioCards.delete(cardId);
      continue;
    }
    // A manual Run takes over this call; the automatic path must never run a second time.
    if (entry.cardDiv.getAttribute('data-mcp-manual-executed') === '1') {
      pendingAistudioCards.delete(cardId);
      continue;
    }
    // A new send, navigation or cancelled cycle invalidates the pending card.
    if (epoch === null || epoch !== entry.epoch) {
      pendingAistudioCards.delete(cardId);
      continue;
    }
    const provenance = getAistudioProvenance(entry.block);
    if (!provenance) {
      if (!isAistudioTurnDeferred(entry.block)) pendingAistudioCards.delete(cardId);
      continue;
    }
    pendingAistudioCards.delete(cardId);

    const automationState = getAutomationState();
    const isMeta = isMetaTool(entry.functionName);
    if (automationState.autoExecute !== true && !(isMeta && automationState.autoDiscovery)) continue;
    if (isDiscoveryBlockedByDisableAll(entry.functionName)) continue;
    if (!isAistudioAutomaticActionEnabled(entry.functionName)) continue;
    if (executionTracker.isBlockExecuted(cardId) === true) continue;

    const invocationId = claimAistudioAutomaticInvocation(provenance, entry.callId);
    if (!invocationId) continue;

    executionTracker.markFunctionExecuted(entry.callId, entry.contentSignature, entry.functionName);
    executionTracker.markBlockExecuted(cardId);
    logger.debug(`Auto-execution: deferred AI Studio card ${cardId} (${entry.functionName}) became current`);

    AutoExecutionUtils.setupOptimizedAutoExecution(cardId, {
      functionName: entry.functionName,
      callId: entry.callId,
      contentSignature: entry.contentSignature,
      params: entry.params,
      provenance,
      invocationId,
      geminiTurn: null,
      geminiInvocationId: null,
      geminiLogicalKey: null,
    });
  }
};

if (typeof document !== 'undefined' && !(document as any).__mcpAistudioDeferredListenerBound) {
  (document as any).__mcpAistudioDeferredListenerBound = true;
  onAistudioDeferredTurnStateChange(recheckDeferredAistudioCards);
}

interface DeferredGeminiCard {
  block: HTMLPreElement;
  cardDiv: HTMLDivElement;
  cardId: string;
  functionName: string;
  callId: string;
  contentSignature: string;
  params: Record<string, any>;
}
const pendingGeminiDeferredCards = new Map<string, DeferredGeminiCard>();

const recheckDeferredGeminiCards = (): void => {
  if (!isGeminiHost() || pendingGeminiDeferredCards.size === 0) return;
  for (const [cardId, entry] of Array.from(pendingGeminiDeferredCards.entries())) {
    if (
      !entry.block.isConnected ||
      !entry.cardDiv.isConnected ||
      entry.cardDiv.getAttribute('data-mcp-manual-executed') === '1'
    ) {
      pendingGeminiDeferredCards.delete(cardId);
      continue;
    }
    const geminiTurn = getGeminiTurnIdentity(entry.block);
    if (!geminiTurn) {
      if (!isGeminiTurnDeferred(entry.block)) {
        pendingGeminiDeferredCards.delete(cardId);
      }
      continue;
    }

    pendingGeminiDeferredCards.delete(cardId);
    if (!isExtensionContextAlive() || isInUserMessage(entry.block)) continue;
    const automationState = getAutomationState();
    const isMeta = isMetaTool(entry.functionName);
    const settingOn = automationState.autoExecute || (isMeta && automationState.autoDiscovery);
    if (!settingOn || isDiscoveryBlockedByDisableAll(entry.functionName)) continue;
    if (executionTracker.isBlockExecuted(cardId) === true) continue;

    const geminiInvocationId = claimGeminiAutomaticInvocation(geminiTurn, entry.callId);
    if (!geminiInvocationId) continue;

    executionTracker.markBlockExecuted(cardId);
    AutoExecutionUtils.setupOptimizedAutoExecution(cardId, {
      functionName: entry.functionName,
      callId: entry.callId,
      contentSignature: entry.contentSignature,
      params: entry.params,
      provenance: null,
      invocationId: null,
      geminiTurn,
      geminiInvocationId,
      geminiLogicalKey: buildGeminiLogicalCallKey(geminiTurn, entry.callId),
    });
  }
};

if (typeof document !== 'undefined' && !(document as any).__mcpGeminiDeferredListenerBound) {
  (document as any).__mcpGeminiDeferredListenerBound = true;
  onGeminiDeferredTurnStateChange(recheckDeferredGeminiCards);
}

// Configure Monaco once before rendering any blocks
if (typeof window !== 'undefined') {
  configureMonacoEditorForCSP();
}

const isLegacyJsonlPayload = (rawContent: string): boolean =>
  rawContent.includes('"type"') && rawContent.includes('function_call_start');

/**
 * Normalize single-line compact JSON calls (`{"tool":...,"id":...,"args":{...}}`) into canonical
 * JSONL lines when creating the execute button, so `components.ts` extracts functionName, callId,
 * and typed parameters identically without requiring a legacy `function_call_end` wrapper.
 * Legacy JSONL and XML payloads pass through unchanged; `addRawXmlToggle` always receives raw text.
 */
export const buildExecuteButtonPayload = (
  rawContent: string,
  isJSONFormat: boolean,
  functionName: string,
  callId: string,
  params: Record<string, any> | null,
): string => {
  if (!isJSONFormat || isLegacyJsonlPayload(rawContent)) {
    return rawContent;
  }
  const cleanName = typeof functionName === 'string' ? functionName.trim() : '';
  if (!cleanName || cleanName === 'function') {
    return rawContent;
  }
  const lines: string[] = [
    JSON.stringify({ type: 'function_call_start', name: cleanName, call_id: callId }),
  ];
  if (params && typeof params === 'object') {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      lines.push(JSON.stringify({ type: 'parameter', key, value }));
    }
  }
  lines.push(JSON.stringify({ type: 'function_call_end', call_id: callId }));
  return lines.join('\n');
};

/**
 * Render ONE function-call card for a jsonl segment. Used only for multi-call
 * blocks (a message with >1 function-call group). It mirrors the single-card
 * JSON path of renderFunctionCall but is keyed on a per-card `cardId` and its own
 * segment string, so each call gets its own name/call_id/params, execute button
 * and auto-exec. Card 0 reuses the base blockId for rendering/execution continuity.
 */
const renderCard = (
  block: HTMLPreElement,
  cardId: string,
  cardContent: string,
  cardInfo: { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean },
  isPreExistingIncomplete: boolean,
): void => {
  const isComplete = cardInfo.isComplete;

  let existingDiv = renderedFunctionBlocks.get(cardId);
  if (!existingDiv) {
    existingDiv =
      querySelectorInNodeRootOrDeep<HTMLDivElement>(block, `.function-block[data-block-id="${cardId}"]`) || undefined;
    if (existingDiv) renderedFunctionBlocks.set(cardId, existingDiv);
  }

  let isNewRender = false;
  let previousCompletionStatus: boolean | null = null;
  if (!existingDiv) {
    isNewRender = true;
  } else {
    previousCompletionStatus = existingDiv.classList.contains('function-complete');
  }

  const rawContent = cardContent;
  const functionName = cardInfo.functionName || 'function';
  const callId = cardInfo.callId || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const description = cardInfo.description;
  const partialParameters = extractJSONParameters(rawContent);

  const blockDiv = existingDiv || DOMUtils.createElement<HTMLDivElement>('div');

  if (isNewRender) {
    blockDiv.className = 'function-block';
    blockDiv.setAttribute('data-block-id', cardId);
    renderedFunctionBlocks.set(cardId, blockDiv);
    blockDiv.classList.remove('expanded', 'auto-expanded');
  }

  if (!isNewRender) {
    const justCompleted = previousCompletionStatus === false && isComplete;
    const justBecameIncomplete = previousCompletionStatus === true && !isComplete;
    if (justCompleted) {
      blockDiv.classList.remove('function-loading');
      blockDiv.classList.add('function-complete');
      const spinner = blockDiv.querySelector('.spinner');
      if (spinner) spinner.remove();
    } else if (justBecameIncomplete && !blockDiv.classList.contains('function-complete')) {
      blockDiv.classList.remove('function-complete');
      blockDiv.classList.add('function-loading');
    }
  } else {
    if (isComplete) {
      blockDiv.classList.add('function-complete');
    } else if (!isPreExistingIncomplete) {
      blockDiv.classList.add('function-loading');
    }
  }

  // This segment's call is complete (legacy function_call_end or single-line compact call):
  // clear only this card's warning. Sibling segments still open keep their indicator.
  if (isComplete) {
    announceFunctionCallCompleted(cardId, blockDiv);
  }

  const cachedElements = CacheUtils.getCachedElements(blockDiv);

  let functionNameElement = cachedElements.functionNameElement;
  if (!functionNameElement) {
    functionNameElement = BlockElementUtils.createFunctionNameSection(
      functionName,
      callId,
      isComplete,
      isPreExistingIncomplete,
    );
    blockDiv.appendChild(functionNameElement);
    cachedElements.functionNameElement = functionNameElement;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  } else {
    const nameText = functionNameElement.querySelector<HTMLSpanElement>('.function-name-text');
    if (nameText) DOMUtils.updateTextIfChanged(nameText, functionName);

    const callIdElement = functionNameElement.querySelector<HTMLSpanElement>('.call-id');
    if (callId) {
      if (callIdElement) {
        DOMUtils.updateTextIfChanged(callIdElement, callId);
      } else {
        const newCallId = DOMUtils.createElement<HTMLSpanElement>('span', 'call-id');
        newCallId.textContent = callId;
        functionNameElement.appendChild(newCallId);
      }
    }
  }

  let expandButton = functionNameElement?.querySelector('.expand-button') as HTMLButtonElement | null;
  let expandableContent = blockDiv.querySelector('.expandable-content') as HTMLDivElement | null;

  if (!expandButton && functionNameElement) {
    expandButton = BlockElementUtils.createExpandButton();
    const rightSection = functionNameElement.querySelector('.function-name-right');
    if (rightSection) {
      rightSection.appendChild(expandButton);
    } else {
      functionNameElement.appendChild(expandButton);
    }
  }

  if (!expandableContent) {
    expandableContent = BlockElementUtils.createExpandableContent();
    blockDiv.appendChild(expandableContent);
    if (isNewRender) {
      DOMUtils.applyStyles(expandableContent, {
        display: 'none',
        maxHeight: '0px',
        opacity: '0',
        paddingTop: '0',
        paddingBottom: '0',
      });
    }
  }

  if (expandButton && expandableContent) {
    BlockElementUtils.setupExpandCollapse(blockDiv, expandButton, expandableContent);
  }

  if (description && functionNameElement) {
    const leftSection = functionNameElement.querySelector('.function-name-left') as HTMLDivElement;
    if (leftSection && !leftSection.querySelector('.function-description')) {
      DOMUtils.applyStyles(leftSection, {
        flexDirection: 'column',
        alignItems: 'flex-start',
      });

      const descriptionElement = DOMUtils.createElement<HTMLDivElement>('div', 'function-description');
      descriptionElement.textContent = description;
      DOMUtils.applyStyles(descriptionElement, {
        fontSize: '12px',
        color: 'inherit',
        marginTop: '4px',
        fontStyle: 'bold',
        lineHeight: '1.4',
        display: 'block',
        opacity: '0.8',
      });

      leftSection.appendChild(descriptionElement);
    }
  }

  let paramsContainer = cachedElements.paramsContainer;
  if (!paramsContainer) {
    paramsContainer = DOMUtils.createElement<HTMLDivElement>('div', 'function-params');
    DOMUtils.applyStyles(paramsContainer, STREAMING_STYLES.paramsContainer);
    expandableContent!.appendChild(paramsContainer);

    cachedElements.paramsContainer = paramsContainer;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  }

  Object.entries(partialParameters).forEach(([paramName, extractedValue]) => {
    // JSON param streams until this segment's function_call_end arrives.
    const isParamStreaming = !isComplete;
    const paramId = `${cardId}-${paramName}`;
    PerformanceUtils.batchStreamingUpdate(paramId, () => {
      createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, isParamStreaming);
    });
  });

  let completeParameters: Record<string, any> | null = null;
  if (isComplete) {
    completeParameters = extractJSONParameters(rawContent);
    if (blockDiv.classList.contains('auto-expanded')) {
      AutoExpandUtils.scheduleAutoCollapse(blockDiv, 1500);
    }
  }

  let contentSignature: string | null = null;
  if (isComplete && completeParameters) {
    contentSignature = generateContentSignature(functionName, completeParameters);
  }

  if (isNewRender) {
    // Stacks card0..cardN in segment order without shifting slotted Light-DOM <pre> inside ucs-code-block.
    if (!mountCardForBlock(block, blockDiv)) {
      return;
    }
  }

  let buttonContainer = cachedElements.buttonContainer;
  if (!buttonContainer) {
    buttonContainer = DOMUtils.createElement<HTMLDivElement>('div', 'function-buttons');
    // Run sits in the header row; clicks there must not toggle the card open.
    buttonContainer.onclick = e => e.stopPropagation();
    const headerRight = blockDiv.querySelector('.function-name-right');
    if (headerRight) headerRight.insertBefore(buttonContainer, headerRight.querySelector('.expand-button'));
    else blockDiv.appendChild(buttonContainer);

    cachedElements.buttonContainer = buttonContainer;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  }

  observeGeminiBlock(block, isComplete, isPreExistingIncomplete);
  observeGeminiBusinessBlock(block, isComplete, isPreExistingIncomplete);

  if (isComplete) {
    if (!blockDiv.querySelector('.raw-toggle')) {
      addRawXmlToggle(expandableContent ?? buttonContainer!, rawContent);
    }

    if (!blockDiv.querySelector('.execute-button')) {
      if (!completeParameters) completeParameters = extractJSONParameters(rawContent);
      // Pass canonical JSONL for single-line compact calls so execute button parses name/callId/params cleanly.
      const executePayload = buildExecuteButtonPayload(rawContent, true, functionName, callId, completeParameters);
      addExecuteButton(buttonContainer!, executePayload);
      attachCardResultObserver(blockDiv);

      const automationState = getAutomationState();
      const autoExecuteEnabled = automationState.autoExecute;
      const isMeta = isMetaTool(functionName);
      const autoDiscovery = automationState.autoDiscovery;
      const provenance = getAistudioProvenance(block);
      const geminiTurn = isGeminiHost() ? getGeminiTurnIdentity(block) : null;
      // On AI Studio and Gemini, turn provenance + logical invocation claims already dedupe each
      // logical turn+callId; URL-keyed history must not block repeated calls across later turns.
      const alreadyExec =
        !isAistudioHost() && !isAistudioAppsHost() && !isGeminiHost() && contentSignature
          ? executionTracker.isFunctionExecuted(callId, contentSignature, functionName)
          : false;
      if (contentSignature && !alreadyExec) {
        if (
          isInUserMessage(block) ||
          currentExecutionMode === 'manual' ||
          (autoExecuteEnabled !== true && !(isMeta && autoDiscovery)) ||
          isDiscoveryBlockedByDisableAll(functionName)
        ) {
          return;
        }
        // AI Studio: only a model turn positively tied to this submission may auto-run. Historical
        // cards remain visible and manually runnable. A card whose user turn is still mounting
        // (empty bubble receiving text later) stays pending and is rechecked on that binding signal.
        if (isAistudioHost() && (!provenance || !isAistudioAutomaticActionEnabled(functionName))) {
          if (!provenance && isAistudioAutomaticActionEnabled(functionName) && isAistudioTurnDeferred(block)) {
            deferAistudioCard({
              block,
              cardDiv: blockDiv,
              cardId,
              functionName,
              callId,
              contentSignature: contentSignature!,
              params: completeParameters || {},
            });
          }
          logger.debug(`Auto-execution blocked for non-current AI Studio turn ${cardId} (${functionName})`);
          return;
        }
        if (isGeminiHost() && !geminiTurn) {
          if (isGeminiTurnDeferred(block)) {
            pendingGeminiDeferredCards.set(cardId, {
              block,
              cardDiv: blockDiv,
              cardId,
              functionName,
              callId,
              contentSignature,
              params: completeParameters || {},
            });
          }
          logger.debug(`Auto-execution blocked for historical Gemini turn ${cardId} (${functionName})`);
          return;
        }
        if (isAistudioAppsHost() && !claimAistudioAppsAutoExecution(block, functionName, callId, contentSignature)) {
          logger.debug(`Auto-execution blocked for historical AI Studio Apps turn ${cardId} (${functionName})`);
          return;
        }
        if (isGeminiBusinessHost() && !canGeminiBusinessAutoExecute(block)) {
          logger.debug(`Auto-execution blocked for historical Gemini Business turn ${cardId} (${functionName})`);
          return;
        }
        if (currentExecutionMode === 'safe-auto' && !isToolReadOnly(functionName)) {
          renderApprovalBanner(blockDiv, cardId, functionName, completeParameters || {});
          logger.debug(`Safe-Auto paused mutating tool ${functionName} (${cardId}) for user approval`);
          return;
        }
        if (executionTracker.isBlockExecuted(cardId) === true) {
          return;
        }

        // One automatic dispatch per logical call (turn identity + call id), even if this card is
        // remounted with a new DOM id or re-rendered with a changed observation token.
        const invocationId = isAistudioHost()
          ? claimAistudioAutomaticInvocation(provenance, callId)
          : null;
        if (isAistudioHost() && !invocationId) {
          logger.debug(`Auto-execution already claimed for AI Studio call ${callId}; skipping duplicate card`);
          return;
        }

        const geminiInvocationId = isGeminiHost()
          ? claimGeminiAutomaticInvocation(geminiTurn, callId)
          : null;
        if (isGeminiHost() && !geminiInvocationId) {
          logger.debug(`Auto-execution already claimed for Gemini call ${callId}; skipping duplicate card`);
          return;
        }

        if (!isGeminiHost()) {
          executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
        }
        executionTracker.markBlockExecuted(cardId);

        const functionDetails = {
          functionName,
          callId,
          contentSignature,
          params: completeParameters || {},
          provenance,
          invocationId,
          geminiTurn,
          geminiInvocationId,
          geminiLogicalKey: geminiTurn ? buildGeminiLogicalCallKey(geminiTurn, callId) : null,
        };

        AutoExecutionUtils.setupOptimizedAutoExecution(cardId, functionDetails);
      }
    }
  }
};

/**
 * Main function to render a function call block
 */
export const renderFunctionCall = (block: HTMLPreElement, isProcessingRef: { current: boolean }): boolean => {
  // With the default ['pre', 'code'] targets a <code> inside a <pre> is a second target for the same
  // call; rendering both stacks duplicate cards (and the outer pre then re-parses the inner card's text).
  if (block.parentElement?.closest(CONFIG.targetSelectors.join(', '))) return false;

  // A re-render of a pending AI Studio card is itself a binding signal: re-derive provenance for
  // the deferred cards instead of waiting for another DOM change. Bounded by the pending map size.
  if (isAistudioHost() && pendingAistudioCards.size > 0) recheckDeferredAistudioCards();

  injectStreamingStyles();

  const effectiveText = getEffectiveBlockText(block);
  const domTextTrimmed = block.textContent?.trim() || '';
  let parseTarget: HTMLElement = block;
  if (block.parentElement?.tagName === 'UCS-CODE-BLOCK' && effectiveText.length > domTextTrimmed.length) {
    const virtualPre = document.createElement('pre');
    virtualPre.textContent = effectiveText;
    parseTarget = virtualPre;
  }

  const functionInfo = containsFunctionCalls(parseTarget);

  if (CONFIG.debug) {
    logger.debug('[Render] containsFunctionCalls result:', {
      hasFunctionCalls: functionInfo.hasFunctionCalls,
      detectedBlockType: functionInfo.detectedBlockType,
      isComplete: functionInfo.isComplete,
      hasParameters: functionInfo.hasParameters,
      invokeName: functionInfo.invokeName
    });
  }

  // Early exit checks
  if (!functionInfo.hasFunctionCalls || block.closest('.function-block')) {
    if (CONFIG.debug && !functionInfo.hasFunctionCalls) {
      const textContent = effectiveText;
      if (textContent.length === 0) {
        logger.debug('[Render] Skipping empty block - waiting for content');
      } else if (textContent.length < 10) {
        logger.debug('[Render] Skipping very short content - waiting for more data');
      } else {
        logger.debug('[Render] Early exit - no function calls detected');
      }
    }
    return false;
  }

  const textContent = effectiveText;
  if (textContent.length < 10) {
    if (CONFIG.debug) {
      logger.debug('[Render] Skipping block with insufficient content (length:', textContent.length, ')');
    }
    return false;
  }

  const blockId =
    block.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

  // Skip if resyncing or already complete and stable
  if ((window as any).resyncingBlocks?.has(blockId)) {
    if (CONFIG.debug) logger.debug(`Skipping render for resyncing block ${blockId}`);
    return false;
  }

  const segments = functionInfo.detectedBlockType === 'json' ? splitJSONFunctionSegments(getBlockText(block)) : [];

  // A stalled card also has no spinner. Skip only when every expected segment has
  // finished rendering its controls and has no warning left to clear.
  if (functionInfo.isComplete) {
    const cardSelector = `.function-block[data-block-id="${blockId}"], .function-block[data-block-id^="${blockId}-s"]`;
    const parentShadow = block.parentElement?.shadowRoot;
    let cards: HTMLElement[] = parentShadow
      ? Array.from(parentShadow.querySelectorAll<HTMLElement>(cardSelector))
      : [];
    if (cards.length === 0) {
      const root = block.getRootNode();
      cards =
        root && 'querySelectorAll' in root
          ? Array.from((root as ParentNode).querySelectorAll<HTMLElement>(cardSelector))
          : [];
      if (cards.length === 0 && root !== document) {
        cards = querySelectorAllSiteAware<HTMLElement>(cardSelector);
      }
    }
    if (
      cards.length === Math.max(1, segments.length) &&
      cards.every(card =>
        card.matches('.function-complete:not(.function-loading):not(.function-stalled)') &&
        !card.querySelector('.stalled-indicator') &&
        card.querySelector('.execute-button'),
      )
    ) {
      if (CONFIG.debug) logger.debug(`Skipping render for completed block ${blockId}`);
      return false;
    }
  }

  const preExistingIncompleteBlocks = (window as any).preExistingIncompleteBlocks || new Set<string>();
  const isPreExistingIncomplete = preExistingIncompleteBlocks.has(blockId);

  // Multi-call block (jsonl only): one message may carry several function-call
  // groups. Render one card per group and stop; the single-card path below stays
  // byte-identical for XML and single-group JSON (this branch is never entered there).
  if (segments.length > 1) {
    processedElements.add(block);
    block.setAttribute('data-block-id', blockId);
    segments.forEach((seg, i) => {
      const cardId = i === 0 ? blockId : `${blockId}-s${i}`;
      renderCard(block, cardId, seg, analyzeJSONSegment(seg), isPreExistingIncomplete);
    });
    return true;
  }

  let existingDiv = renderedFunctionBlocks.get(blockId);
  let isNewRender = false;
  let previousCompletionStatus: boolean | null = null;

  // Handle existing div lookup and caching
  if (processedElements.has(block)) {
    if (!existingDiv) {
      existingDiv =
        querySelectorInNodeRootOrDeep<HTMLDivElement>(block, `.function-block[data-block-id="${blockId}"]`) ||
        undefined;
      if (existingDiv) {
        renderedFunctionBlocks.set(blockId, existingDiv);
      } else {
        processedElements.delete(block);
      }
    }
  }

  if (!existingDiv) {
    isNewRender = true;
    if (!processedElements.has(block)) {
      processedElements.add(block);
      block.setAttribute('data-block-id', blockId);
    }
  } else {
    // Check if block was previously complete (has function-complete class)
    // Once complete, it should stay complete to prevent flickering
    previousCompletionStatus = existingDiv.classList.contains('function-complete');
  }

  const rawContent = getBlockText(block);
  const { tag, content } = extractLanguageTag(rawContent);

  // Determine if JSON or XML format
  const isJSONFormat = functionInfo.detectedBlockType === 'json';
  let functionName: string;
  let callId: string;
  let partialParameters: Record<string, string>;
  let description: string | null = null;

  if (isJSONFormat) {
    const jsonInfo = extractJSONFunctionInfo(rawContent);
    functionName = jsonInfo.functionName || 'function';
    callId = jsonInfo.callId || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    description = jsonInfo.description;
    partialParameters = extractJSONParameters(rawContent);
  } else {
    const parsed = CacheUtils.parseContentEfficiently(block, rawContent);
    functionName = parsed.functionName;
    callId = parsed.callId;
    partialParameters = parsed.parameters;
  }

  const blockDiv = existingDiv || DOMUtils.createElement<HTMLDivElement>('div');

  // Setup new render
  if (isNewRender) {
    blockDiv.className = 'function-block';
    blockDiv.setAttribute('data-block-id', blockId);
    renderedFunctionBlocks.set(blockId, blockDiv);
    
    // Ensure blocks start collapsed by default
    blockDiv.classList.remove('expanded', 'auto-expanded');
  }

  // Handle state transitions
  if (!isNewRender) {
    const justCompleted = previousCompletionStatus === false && functionInfo.isComplete;
    // Prevent flickering: once a block is complete, don't allow it to become incomplete
    // This prevents re-rendering loops caused by temporary parsing issues
    const justBecameIncomplete = previousCompletionStatus === true && !functionInfo.isComplete;

    if (justCompleted) {
      blockDiv.classList.remove('function-loading');
      blockDiv.classList.add('function-complete');
      const spinner = blockDiv.querySelector('.spinner');
      if (spinner) spinner.remove();
    } else if (justBecameIncomplete && !blockDiv.classList.contains('function-complete')) {
      // Only transition to incomplete if the block wasn't already marked as complete
      // This prevents flickering from temporary state changes
      blockDiv.classList.remove('function-complete');
      blockDiv.classList.add('function-loading');
    }
  } else {
    if (functionInfo.isComplete) {
      blockDiv.classList.add('function-complete');
    } else if (!isPreExistingIncomplete) {
      blockDiv.classList.add('function-loading');
    }

    if (tag || functionInfo.languageTag) {
      const langTag = DOMUtils.createElement<HTMLDivElement>('div', 'language-tag');
      langTag.textContent = tag || functionInfo.languageTag;
      blockDiv.appendChild(langTag);
    }
  }

  if (functionInfo.isComplete) announceFunctionCallCompleted(blockId, blockDiv);
  const cachedElements = CacheUtils.getCachedElements(blockDiv);

  // Handle function name creation or update
  let functionNameElement = cachedElements.functionNameElement;
  if (!functionNameElement) {
    functionNameElement = BlockElementUtils.createFunctionNameSection(
      functionName,
      callId,
      functionInfo.isComplete,
      isPreExistingIncomplete,
    );
    blockDiv.appendChild(functionNameElement);

    cachedElements.functionNameElement = functionNameElement;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  } else {
    const nameText = functionNameElement.querySelector<HTMLSpanElement>('.function-name-text');
    if (nameText) DOMUtils.updateTextIfChanged(nameText, functionName);

    const callIdElement = functionNameElement.querySelector<HTMLSpanElement>('.call-id');
    if (callId) {
      if (callIdElement) {
        DOMUtils.updateTextIfChanged(callIdElement, callId);
      } else {
        const newCallId = DOMUtils.createElement<HTMLSpanElement>('span', 'call-id');
        newCallId.textContent = callId;
        functionNameElement.appendChild(newCallId);
      }
    }
  }

  // Setup expand/collapse functionality
  let expandButton = functionNameElement?.querySelector('.expand-button') as HTMLButtonElement | null;
  let expandableContent = blockDiv.querySelector('.expandable-content') as HTMLDivElement | null;

  if (!expandButton && functionNameElement) {
    expandButton = BlockElementUtils.createExpandButton();
    const rightSection = functionNameElement.querySelector('.function-name-right');
    if (rightSection) {
      rightSection.appendChild(expandButton);
    } else {
      functionNameElement.appendChild(expandButton);
    }
  }

  if (!expandableContent) {
    expandableContent = BlockElementUtils.createExpandableContent();
    blockDiv.appendChild(expandableContent);
    
    // Ensure content starts hidden for new blocks
    if (isNewRender) {
      DOMUtils.applyStyles(expandableContent, {
        display: 'none',
        maxHeight: '0px',
        opacity: '0',
        paddingTop: '0',
        paddingBottom: '0',
      });
    }
  }

  if (expandButton && expandableContent) {
    BlockElementUtils.setupExpandCollapse(blockDiv, expandButton, expandableContent);
  }

  // Add description section if present (JSON format)
  // Insert it inside the function-name-left section, below the function name
  if (description && functionNameElement) {
    const leftSection = functionNameElement.querySelector('.function-name-left') as HTMLDivElement;
    if (leftSection && !leftSection.querySelector('.function-description')) {
      // Change flex direction to column to stack elements vertically
      DOMUtils.applyStyles(leftSection, {
        flexDirection: 'column',
        alignItems: 'flex-start',
      });

      const descriptionElement = DOMUtils.createElement<HTMLDivElement>('div', 'function-description');
      descriptionElement.textContent = description;
      DOMUtils.applyStyles(descriptionElement, {
        fontSize: '12px',
        color: 'inherit',
        marginTop: '4px',
        fontStyle: 'bold',
        lineHeight: '1.4',
        display: 'block',
        opacity: '0.8',
      });

      // Append description to the left section (below function name)
      leftSection.appendChild(descriptionElement);
    }
  }

  // Create parameter container
  let paramsContainer = cachedElements.paramsContainer;
  if (!paramsContainer) {
    paramsContainer = DOMUtils.createElement<HTMLDivElement>('div', 'function-params');
    DOMUtils.applyStyles(paramsContainer, STREAMING_STYLES.paramsContainer);
    expandableContent!.appendChild(paramsContainer);

    cachedElements.paramsContainer = paramsContainer;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  }

  // Process parameters
  Object.entries(partialParameters).forEach(([paramName, extractedValue]) => {
    let isParamStreaming: boolean;

    if (isJSONFormat) {
      // For JSON: parameter is streaming if function_call_end hasn't arrived
      isParamStreaming = !functionInfo.isComplete;
    } else {
      // For XML: check if parameter closing tag exists
      isParamStreaming =
        !rawContent.includes(`</parameter>`) ||
        rawContent.indexOf('</parameter>', rawContent.indexOf(`<parameter name="${paramName}"`)) === -1;
    }

    const paramId = `${blockId}-${paramName}`;
    PerformanceUtils.batchStreamingUpdate(paramId, () => {
      createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, blockId, isNewRender, isParamStreaming);
    });
  });

  // Handle completion and auto-execution
  let completeParameters: Record<string, any> | null = null;
  if (functionInfo.isComplete) {
    if (isJSONFormat) {
      completeParameters = extractJSONParameters(rawContent);
    } else {
      completeParameters = extractFunctionParameters(rawContent);
    }

    // Auto-collapse if the block was auto-expanded and is now complete
    if (blockDiv.classList.contains('auto-expanded')) {
      AutoExpandUtils.scheduleAutoCollapse(blockDiv, 1500);
    }
  }

  let contentSignature: string | null = null;
  if (functionInfo.isComplete && completeParameters) {
    contentSignature = generateContentSignature(functionName, completeParameters);
  }

  // Replace original element on new render
  if (isNewRender) {
    if (!mountCardForBlock(block, blockDiv)) {
      if (CONFIG.debug) logger.warn('Function call block has no parent element, cannot insert rendered block');
      return false;
    }
  }

  // Create button container
  let buttonContainer = cachedElements.buttonContainer;
  if (!buttonContainer) {
    buttonContainer = DOMUtils.createElement<HTMLDivElement>('div', 'function-buttons');
    // Run sits in the header row; clicks there must not toggle the card open.
    buttonContainer.onclick = e => e.stopPropagation();
    const headerRight = blockDiv.querySelector('.function-name-right');
    if (headerRight) headerRight.insertBefore(buttonContainer, headerRight.querySelector('.expand-button'));
    else blockDiv.appendChild(buttonContainer);

    cachedElements.buttonContainer = buttonContainer;
    elementQueryCache.set(blockDiv, { ...cachedElements, lastCacheTime: Date.now() });
  }

  observeGeminiBlock(block, functionInfo.isComplete, isPreExistingIncomplete);
  observeGeminiBusinessBlock(block, functionInfo.isComplete, isPreExistingIncomplete);

  // Add buttons for complete functions
  if (functionInfo.isComplete) {
    if (!blockDiv.querySelector('.raw-toggle')) {
      addRawXmlToggle(expandableContent ?? buttonContainer!, rawContent);
    }

    if (!blockDiv.querySelector('.execute-button')) {
      if (!completeParameters) {
        if (isJSONFormat) {
          completeParameters = extractJSONParameters(rawContent);
        } else {
          completeParameters = extractFunctionParameters(rawContent);
        }
      }
      const executePayload = buildExecuteButtonPayload(
        rawContent,
        isJSONFormat,
        functionName,
        callId,
        completeParameters,
      );
      addExecuteButton(buttonContainer!, executePayload);
      attachCardResultObserver(blockDiv);

      // Setup auto-execution
      const automationState = getAutomationState();
      const autoExecuteEnabled = automationState.autoExecute;
      // Discovery meta-tools auto-run even when auto-execute is off, provided auto-discovery
      // is enabled. `autoDiscovery` is exposed on __mcpAutomationState by automation.service.ts;
      // read it defensively so this compiles regardless of merge order. Meta names are a fixed contract.
      const isMeta = isMetaTool(functionName);
      const autoDiscovery = automationState.autoDiscovery;
      const provenance = getAistudioProvenance(block);
      const geminiTurn = isGeminiHost() ? getGeminiTurnIdentity(block) : null;
      // On AI Studio and Gemini, turn provenance + logical invocation claims already dedupe each
      // logical turn+callId; URL-keyed history must not block repeated calls across later turns.
      const alreadyExec =
        !isAistudioHost() && !isAistudioAppsHost() && !isGeminiHost() && contentSignature
          ? executionTracker.isFunctionExecuted(callId, contentSignature, functionName)
          : false;
      if (contentSignature && !alreadyExec) {
        if (
          isInUserMessage(block) ||
          currentExecutionMode === 'manual' ||
          (autoExecuteEnabled !== true && !(isMeta && autoDiscovery)) ||
          isDiscoveryBlockedByDisableAll(functionName)
        ) {
          logger.debug(`Auto-execution disabled by user settings for block ${blockId} (${functionName})`);
          return true;
        }
        if (isAistudioHost() && (!provenance || !isAistudioAutomaticActionEnabled(functionName))) {
          if (!provenance && isAistudioAutomaticActionEnabled(functionName) && isAistudioTurnDeferred(block)) {
            deferAistudioCard({
              block,
              cardDiv: blockDiv,
              cardId: blockId,
              functionName,
              callId,
              contentSignature: contentSignature!,
              params: completeParameters || {},
            });
          }
          logger.debug(`Auto-execution blocked for non-current AI Studio turn ${blockId} (${functionName})`);
          return true;
        }
        if (isGeminiHost() && !geminiTurn) {
          if (isGeminiTurnDeferred(block)) {
            pendingGeminiDeferredCards.set(blockId, {
              block,
              cardDiv: blockDiv,
              cardId: blockId,
              functionName,
              callId,
              contentSignature,
              params: completeParameters || {},
            });
          }
          logger.debug(`Auto-execution blocked for historical Gemini turn ${blockId} (${functionName})`);
          return true;
        }
        if (isAistudioAppsHost() && !claimAistudioAppsAutoExecution(block, functionName, callId, contentSignature)) {
          logger.debug(`Auto-execution blocked for historical AI Studio Apps turn ${blockId} (${functionName})`);
          return true;
        }
        if (isGeminiBusinessHost() && !canGeminiBusinessAutoExecute(block)) {
          logger.debug(`Auto-execution blocked for historical Gemini Business turn ${blockId} (${functionName})`);
          return true;
        }
        if (currentExecutionMode === 'safe-auto' && !isToolReadOnly(functionName)) {
          renderApprovalBanner(blockDiv, blockId, functionName, completeParameters || {});
          logger.debug(`Safe-Auto paused mutating tool ${functionName} (${blockId}) for user approval`);
          return true;
        }

        if (executionTracker.isBlockExecuted(blockId) === true) {
          logger.debug(`Auto-execution skipped: Block ${blockId} (${functionName}) has already been processed`);
          return true;
        }

        const invocationId = isAistudioHost()
          ? claimAistudioAutomaticInvocation(provenance, callId)
          : null;
        if (isAistudioHost() && !invocationId) {
          logger.debug(`Auto-execution already claimed for AI Studio call ${callId}; skipping duplicate card`);
          return true;
        }

        const geminiInvocationId = isGeminiHost()
          ? claimGeminiAutomaticInvocation(geminiTurn, callId)
          : null;
        if (isGeminiHost() && !geminiInvocationId) {
          logger.debug(`Auto-execution already claimed for Gemini call ${callId}; skipping duplicate card`);
          return true;
        }

        if (!isGeminiHost()) {
          executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
        }
        executionTracker.markBlockExecuted(blockId);

        logger.debug(`Setting up auto-execution for block ${blockId} (${functionName})`);

        const functionDetails = {
          functionName,
          callId,
          contentSignature,
          params: completeParameters || {},
          provenance,
          invocationId,
          geminiTurn,
          geminiInvocationId,
          geminiLogicalKey: geminiTurn ? buildGeminiLogicalCallKey(geminiTurn, callId) : null,
        };

        AutoExecutionUtils.setupOptimizedAutoExecution(blockId, functionDetails);
      }
    }
  }

  return true;
};

/**
 * Create or update a parameter element in the function block
 */
export const createOrUpdateParamElement = (
  container: HTMLDivElement,
  name: string,
  value: any,
  blockId: string,
  isNewRender: boolean,
  isStreaming: boolean = false,
): void => {
  const paramId = `${blockId}-${name}`;
  const paramElementCache = elementQueryCache.get(container) || { lastCacheTime: Date.now() };
  const paramCache = paramElementCache as any;

  let paramNameElement = paramCache[`name-${paramId}`] as HTMLDivElement | undefined;
  let paramValueElement = paramCache[`value-${paramId}`] as HTMLDivElement | undefined;

  // Query DOM if not in cache
  if (!paramNameElement || !paramValueElement) {
    paramNameElement =
      paramNameElement ||
      container.querySelector<HTMLDivElement>(`.param-name[data-param-id="${paramId}"]`) ||
      querySelectorInNodeRootOrDeep<HTMLDivElement>(container, `.param-name[data-param-id="${paramId}"]`) ||
      undefined;
    paramValueElement =
      paramValueElement ||
      container.querySelector<HTMLDivElement>(`.param-value[data-param-id="${paramId}"]`) ||
      querySelectorInNodeRootOrDeep<HTMLDivElement>(container, `.param-value[data-param-id="${paramId}"]`) ||
      undefined;

    if (paramNameElement) paramCache[`name-${paramId}`] = paramNameElement;
    if (paramValueElement) paramCache[`value-${paramId}`] = paramValueElement;
    elementQueryCache.set(container, paramCache);
  }

  // Create elements if they don't exist
  if (!paramNameElement) {
    paramNameElement = ParamElementUtils.createParamName(name, paramId);
    container.appendChild(paramNameElement);
    paramCache[`name-${paramId}`] = paramNameElement;
    elementQueryCache.set(container, paramCache);
  }

  if (!paramValueElement) {
    paramValueElement = ParamElementUtils.createParamValue(paramId, name);
    container.appendChild(paramValueElement);
    paramCache[`value-${paramId}`] = paramValueElement;
    elementQueryCache.set(container, paramCache);
  }

  // Update content if changed
  const displayValue = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  const currentValue = paramValueElement.getAttribute('data-current-value');

  if (currentValue === displayValue && !isStreaming) {
    return;
  }

  paramValueElement.setAttribute('data-current-value', displayValue);

  // Handle streaming vs static content
  if (isStreaming || paramValueElement.hasAttribute('data-streaming')) {
    let preElement = paramValueElement.querySelector('pre') as HTMLPreElement;
    let contentWrapper = paramValueElement.querySelector('.content-wrapper') as HTMLDivElement;

    if (!preElement || !contentWrapper) {
      const elements = ParamElementUtils.createStreamingContent(paramValueElement);
      preElement = elements.preElement;
      contentWrapper = elements.contentWrapper;
    }

    // The outer batchStreamingUpdate already coalesces at ~60fps; write synchronously
    // instead of deferring through another rAF (which added ~1 frame + risked interleaving).
    ParamElementUtils.updateContent(preElement, displayValue, isStreaming);
    if (isStreaming) {
      ScrollUtils.performStreamingScroll(paramValueElement);
    }
  } else {
    if (paramValueElement.textContent !== displayValue) {
      paramValueElement.textContent = displayValue;
    }
  }

  paramValueElement.setAttribute('data-param-value', JSON.stringify(value));
  ParamElementUtils.handleStreamingState(paramNameElement, paramValueElement, paramId, isStreaming);
  
  // Handle auto-expansion for streaming content
  if (isStreaming) {
    const blockDiv = container.closest('.function-block') as HTMLDivElement;
    if (blockDiv && !blockDiv.classList.contains('expanded')) {
      AutoExpandUtils.expandBlock(blockDiv, true);
    }
  }
};

// Performance: Cleanup functions for memory management
export const performanceCleanup = {
  clearAllCaches: (): void => {
    renderedFunctionBlocks.clear();
    pendingDOMUpdates.clear();
    pendingGeminiDeferredCards.clear();
    streamingDebouncers.forEach(cancel => cancel());
    streamingDebouncers.clear();
    activeTimeouts.forEach(cancel => cancel());
    activeTimeouts.clear();
    scheduledAutoExecTimers.clear();
    scheduledAutoExecBlocks.clear();
    syncAutoExecScheduledCount();
    if (autoExecKeepaliveAcquired) {
      autoExecKeepaliveAcquired = false;
      releaseTabBackgroundKeepalive();
    }
  },

  clearBlockCache: (blockId: string): void => {
    renderedFunctionBlocks.delete(blockId);
    pendingDOMUpdates.delete(blockId);
    pendingGeminiDeferredCards.delete(blockId);
    clearAutoExecScheduled(blockId);

    const timeoutKeysToClean = Array.from(activeTimeouts.keys()).filter(key => key.includes(blockId));
    timeoutKeysToClean.forEach(key => {
      const cancel = activeTimeouts.get(key);
      if (cancel) {
        cancel();
        activeTimeouts.delete(key);
      }
    });
  },

  getCacheStats: () => ({
    contentParsingCacheSize: 'WeakMap (size not available - auto-managed)',
    elementQueryCacheSize: 'WeakMap (size not available - auto-managed)',
    renderedFunctionBlocksSize: renderedFunctionBlocks.size,
    pendingDOMUpdatesSize: pendingDOMUpdates.size,
    activeTimeoutsSize: activeTimeouts.size,
  }),
};

// Performance: Export utilities for external monitoring
export const performanceUtils = {
  generateContentHash: CacheUtils.generateContentHash,
  parseContentEfficiently: CacheUtils.parseContentEfficiently,
  batchDOMOperation: PerformanceUtils.batchDOMOperation,
  getCachedElements: CacheUtils.getCachedElements,
  cleanupTimeout: PerformanceUtils.cleanupTimeout,
  setManagedTimeout: PerformanceUtils.setManagedTimeout,
  REGEX_CACHE,
};

// Cleanup on page unload to prevent memory leaks
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    performanceCleanup.clearAllCaches();
  });
}
