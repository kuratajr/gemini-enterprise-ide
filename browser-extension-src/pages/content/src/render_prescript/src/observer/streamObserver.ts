// Declare global window properties for TypeScript
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('streamingObservers');

declare global {
  interface Window {
    _isProcessing?: boolean;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _updateQueue?: Map<string, HTMLElement>;
    _processUpdateQueue?: () => void;
  }
}

// Import required functions
import { CONFIG } from '../core/config';
import { renderFunctionCall } from '../renderer/index';
import { extractParameters, containsFunctionCalls, extractLanguageTag } from '../parser/index';
import { scheduleWork } from '../utils/index';
import { extractJSONParameters } from '../parser/jsonFunctionParser';
import {
  querySelectorAllSiteAware,
  querySelectorInNodeRootOrDeep,
} from '../../../utils/shadowDomTraversal';
import { bgSetTimeout } from '../../../utils/bgTimer';

const queryAllInNodeRootOrSiteAware = <T extends Element = HTMLElement>(
  node: Node | null | undefined,
  selector: string,
): T[] => {
  if (node) {
    const parentShadow = (node as Element).parentElement?.shadowRoot;
    if (parentShadow) {
      try {
        const hostLocal = Array.from(parentShadow.querySelectorAll<T>(selector));
        if (hostLocal.length > 0) return hostLocal;
      } catch {
        // ignore invalid selector here
      }
    }
    const root = node.getRootNode();
    if (root && 'querySelectorAll' in root) {
      try {
        const local = Array.from((root as ParentNode).querySelectorAll<T>(selector));
        if (local.length > 0 || root === document) return local;
      } catch {
        // ignore invalid selector here
      }
    }
  }
  return querySelectorAllSiteAware<T>(selector);
};

const getEffectiveNodeText = (node: HTMLElement): string => {
  const domText = node.textContent || '';
  const parent = node.parentElement;
  if (parent?.tagName === 'UCS-CODE-BLOCK') {
    const code = (parent as HTMLElement & { code?: unknown }).code;
    if (typeof code === 'string' && code.length > domText.length) {
      return code;
    }
  }
  return domText;
};

// Maps to store observers and state for streaming content
export const streamingObservers = new Map<string, MutationObserver>();
export const streamingLastUpdated = new Map<string, number>(); // blockId -> timestamp
export const updateQueue = new Map<string, HTMLElement>(); // Store target elements (pre, code, etc.)

// A flag to indicate if updates are currently being processed
const isProcessing = false;

// Flag to detect abrupt ending of streams
export const abruptlyEndedStreams = new Set<string>();

// Map to track which blocks are currently resyncing to prevent jitter
export const resyncingBlocks = new Set<string>();

// Map to track which blocks have completed streaming
export const completedStreams = new Map<string, boolean>();

// Track completion stability to prevent rapid state changes that cause jitter
const completionStabilityTracker = new Map<
  string,
  {
    lastCheckTime: number;
    isStable: boolean;
    consecutiveCompletionChecks: number;
  }
>();

// Minimum time between completion checks to ensure stability
const COMPLETION_STABILITY_THRESHOLD_CLOSED = 25; // 25ms for cleanly-closed blocks (Hyper fast-path)
const INCOMPLETE_STABILITY_THRESHOLD = 200; // 200ms fallback guard against jitter on incomplete streams
const REQUIRED_STABLE_CHECKS = 1; // 1 stable check suffices once closed markup is confirmed
const INCOMPLETE_REQUIRED_STABLE_CHECKS = 2; // Require 2 consecutive checks when markup is not cleanly closed

const COMPACT_CALL_KEY_PATTERN = /"(?:tool|call)"\s*:/;

/**
 * Scan single-line compact JSON calls (`{"tool":...}` / `{"call":...}`), allowing optional
 * language/copy-code prefixes and mixed complete legacy JSONL lines while strictly rejecting
 * any unclosed JSON object or trailing incomplete line.
 */
const hasCleanlyClosedCompactCalls = (content: string): boolean => {
  if (!COMPACT_CALL_KEY_PATTERN.test(content)) return false;

  const cleaned = content.replace(/\r\n?/g, '\n').trim().replace(/\n?```\s*$/, '').trim();
  const firstBrace = cleaned.indexOf('{');
  if (firstBrace === -1) return false;

  let i = firstBrace;
  let compactCallCount = 0;
  let legacyStarts = 0;
  let legacyEnds = 0;

  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i])) i++;
    if (i >= cleaned.length) break;

    if (cleaned[i] !== '{') {
      return false;
    }

    const start = i;
    let depth = 0;
    let inString = false;
    let escapeNext = false;

    while (i < cleaned.length) {
      const ch = cleaned[i];
      if (escapeNext) {
        escapeNext = false;
      } else if (inString) {
        if (ch === '\\') escapeNext = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      i++;
    }

    if (depth !== 0 || inString) {
      return false;
    }

    const slice = cleaned.slice(start, i);
    let parsed: unknown;
    try {
      parsed = JSON.parse(slice);
    } catch {
      return false;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.type === 'string') {
      if (obj.type === 'function_call_start') legacyStarts++;
      else if (obj.type === 'function_call_end') legacyEnds++;
    } else {
      const toolName =
        typeof obj.tool === 'string'
          ? obj.tool.trim()
          : typeof obj.call === 'string'
            ? obj.call.trim()
            : '';
      if (!toolName) {
        return false;
      }
      compactCallCount++;
    }
  }

  return compactCallCount > 0 && legacyEnds >= legacyStarts;
};

/**
 * Detect whether a streamed block contains cleanly closed XML, JSONL (`function_call_end`),
 * or single-line compact (`{"tool":...}` / `{"call":...}`) function-call markup
 * with no dangling unclosed invocations/parameters.
 */
export const hasCleanlyClosedMarkup = (content: string): boolean => {
  if (!content) return false;

  const xmlStarts = (content.match(/<function_calls>/g) || []).length;
  const xmlEnds = (content.match(/<\/function_calls>/g) || []).length;
  if (xmlEnds > 0 && xmlStarts <= xmlEnds) {
    const invokeStarts = (content.match(/<invoke\b[^>]*>/g) || []).length;
    const invokeEnds = (content.match(/<\/invoke>/g) || []).length;
    const paramStarts = (content.match(/<parameter\b[^>]*>/g) || []).length;
    const paramEnds = (content.match(/<\/parameter>/g) || []).length;
    if (invokeStarts <= invokeEnds && paramStarts <= paramEnds) {
      return true;
    }
  }

  const hasCompactHint = COMPACT_CALL_KEY_PATTERN.test(content);
  const jsonStarts = (content.match(/"type"\s*:\s*"function_call_start"/g) || []).length;
  const jsonEnds = (content.match(/\{[^{}]*"type"\s*:\s*"function_call_end"[^{}]*\}/g) || []).length;
  if (!hasCompactHint && jsonStarts > 0 && jsonEnds >= jsonStarts) {
    return true;
  }

  if (hasCompactHint && hasCleanlyClosedCompactCalls(content)) {
    return true;
  }

  return false;
};

/**
 * Check if completion state is stable to prevent jitter.
 * Cleanly-closed blocks stabilize after 25ms and 1 check; unclosed/incomplete streams retain
 * the conservative 200ms / 2-check guard against premature firing.
 */
export const isCompletionStable = (blockId: string, content?: string): boolean => {
  const now = Date.now();
  const hasClosedMarkup = typeof content === 'string' && hasCleanlyClosedMarkup(content);
  const threshold = hasClosedMarkup ? COMPLETION_STABILITY_THRESHOLD_CLOSED : INCOMPLETE_STABILITY_THRESHOLD;
  const requiredChecks = hasClosedMarkup ? REQUIRED_STABLE_CHECKS : INCOMPLETE_REQUIRED_STABLE_CHECKS;
  const tracker = completionStabilityTracker.get(blockId);

  if (!tracker) {
    const lastUpdated = streamingLastUpdated.get(blockId);
    if (hasClosedMarkup && lastUpdated !== undefined && now - lastUpdated >= threshold) {
      completionStabilityTracker.set(blockId, {
        lastCheckTime: now,
        isStable: true,
        consecutiveCompletionChecks: requiredChecks,
      });
      return true;
    }

    completionStabilityTracker.set(blockId, {
      lastCheckTime: now,
      isStable: false,
      consecutiveCompletionChecks: hasClosedMarkup ? 0 : 1,
    });
    return false;
  }

  // Check if enough time has passed since last check
  if (now - tracker.lastCheckTime < threshold) {
    return false; // Too soon, not stable
  }

  // Increment consecutive checks
  tracker.consecutiveCompletionChecks++;
  tracker.lastCheckTime = now;

  // Consider stable after required number of checks
  if (tracker.consecutiveCompletionChecks >= requiredChecks) {
    tracker.isStable = true;
    return true;
  }

  return false;
};

// Performance cache for pattern matching
const PATTERN_CACHE = {
  allFunctionPatterns: /(<function_calls>|<\/function_calls>|<invoke[^>]*>|<\/invoke>|<parameter[^>]*>|<\/parameter>)/g,
};

// Debounced rendering to prevent rapid-fire updates (background-tab-safe via bgSetTimeout)
const renderingDebouncer = new Map<string, () => void>();
const RENDER_DEBOUNCE_MS = 16; // 16ms debounce (~1 frame at 60Hz) for responsive streaming rendering

// Make resyncingBlocks globally accessible to prevent re-rendering during resync
if (typeof window !== 'undefined') {
  (window as any).resyncingBlocks = resyncingBlocks;
}

// Track parameter content during streaming to prevent loss
const parameterContentCache = new Map<string, Map<string, string>>(); // blockId -> paramName -> content

/**
 * Store parameter content to prevent loss during streaming (supports both XML and JSON)
 */
const cacheParameterContent = (blockId: string, content: string): void => {
  // Detect format
  const isJSON =
    (content.includes('"type"') && (content.includes('function_call_start') || content.includes('parameter'))) ||
    COMPACT_CALL_KEY_PATTERN.test(content);

  let params;
  if (isJSON) {
    // Extract JSON parameters
    const jsonParams = extractJSONParameters(content);

    // Convert to array format
    params = Object.entries(jsonParams).map(([name, value]) => ({
      name,
      value: typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value),
    }));
  } else {
    // Extract XML parameters
    params = extractParameters(content);
  }

  if (params.length > 0) {
    const blockCache = parameterContentCache.get(blockId) || new Map();

    params.forEach(param => {
      // Only update if new content is longer (more complete)
      const existing = blockCache.get(param.name) || '';
      if (param.value.length > existing.length) {
        blockCache.set(param.name, param.value);
      }
    });

    parameterContentCache.set(blockId, blockCache);

    if (CONFIG.debug) {
      logger.debug(
        `Cached ${isJSON ? 'JSON' : 'XML'} parameter content for ${blockId}:`,
        Array.from(blockCache.entries()),
      );
    }
  }
};

/**
 * Get cached parameter content to prevent loss
 */
const getCachedParameterContent = (blockId: string): Map<string, string> => {
  return parameterContentCache.get(blockId) || new Map();
};

/**
 * Optimized debounced rendering to prevent excessive updates
 */
const scheduleOptimizedRender = (blockId: string, target: HTMLElement): void => {
  // Clear any existing debounce timer
  const existingCancel = renderingDebouncer.get(blockId);
  if (existingCancel) {
    existingCancel();
    renderingDebouncer.delete(blockId);
  }

  // Schedule new render with background-safe debouncing (unthrottled in hidden tabs)
  const cancel = bgSetTimeout(() => {
    renderingDebouncer.delete(blockId);

    // Only render if not completed or resyncing
    if (!completedStreams.has(blockId) && !resyncingBlocks.has(blockId)) {
      // Cache latest parameter content once per debounce window (consumed by resyncWithOriginalContent)
      cacheParameterContent(blockId, getEffectiveNodeText(target));

      // Update the queue for rendering
      const targetQueue = window._updateQueue || updateQueue;
      targetQueue.set(blockId, target);

      // Process updates using the global function if available
      if (typeof window !== 'undefined' && window._processUpdateQueue) {
        window._processUpdateQueue();
      }
    }
  }, RENDER_DEBOUNCE_MS);

  renderingDebouncer.set(blockId, cancel);
};

/**
 * Monitors a node for changes to detect streaming content updates
 *
 * @param node The HTML element to monitor
 * @param blockId ID of the function block
 */
export const monitorNode = (node: HTMLElement, blockId: string): void => {
  if (streamingObservers.has(blockId)) return;

  const content = getEffectiveNodeText(node).substring(0, 100);
  const isJSON = content.includes('"type"') || COMPACT_CALL_KEY_PATTERN.test(content);

  if (CONFIG.debug) {
    logger.debug(
      `Setting up monitoring for block: ${blockId}, element: ${node.tagName}, format: ${isJSON ? 'JSON' : 'XML'}`,
    );
    logger.debug(`Content preview:`, content);
  }

  // Initialize the last updated timestamp
  streamingLastUpdated.set(blockId, Date.now());

  // Set an attribute on the node for easier identification
  node.setAttribute('data-monitored-node', blockId);

  // Track consecutive inactive periods (no content changes)
  let inactivePeriods = 0;
  let lastContentLength = getEffectiveNodeText(node).length;
  let pausedAfterWarning = false;

  // Setup a periodic checker for this node that can detect abrupt endings
  const checkForAbruptEnd = (): void => {
    // Stop checking completed blocks so intervals don't accumulate in long chats
    if (completedStreams.has(blockId)) {
      clearInterval(periodicChecker);
      return;
    }

    // If node is no longer in the DOM, clean up
    if (!node.isConnected) {
      clearInterval(periodicChecker);
      return;
    }

    const currentContent = getEffectiveNodeText(node);
    const currentLength = currentContent.length;

    // Check if content has incomplete tags (XML or JSON)
    const hasOpenFunctionCallsTag =
      currentContent.includes('<function_calls>') && !currentContent.includes('</function_calls>');
    const hasOpenInvokeTag = currentContent.includes('<invoke') && !currentContent.includes('</invoke>');
    const hasOpenParameterTags =
      (currentContent.match(/<parameter[^>]*>/g) || []).length > (currentContent.match(/<\/parameter>/g) || []).length;

    // Check for incomplete JSON — count starts vs ends for legacy JSONL, and verify
    // single-line compact calls (`{"tool":...}` / `{"call":...}`) have no unclosed object.
    const jsonStarts = (currentContent.match(/function_call_start/g) || []).length;
    const jsonEnds = (currentContent.match(/function_call_end/g) || []).length;
    const hasIncompleteCompactJSON =
      COMPACT_CALL_KEY_PATTERN.test(currentContent) && !hasCleanlyClosedCompactCalls(currentContent);
    const hasIncompleteJSON = jsonStarts > jsonEnds || hasIncompleteCompactJSON;

    const isIncomplete = hasOpenFunctionCallsTag || hasOpenInvokeTag || hasOpenParameterTags || hasIncompleteJSON;
    if (isIncomplete && currentLength === lastContentLength) {
      inactivePeriods++;

      if (inactivePeriods >= 3) {
        // This stream has likely ended abruptly
        abruptlyEndedStreams.add(blockId);

        // Signal every still-loading card owned by this block (including multi-call segments
        // `${blockId}-s1`, `${blockId}-s2`, …) as stalled right away instead of spinning forever.
        const openCards = queryAllInNodeRootOrSiteAware<HTMLElement>(
          node,
          `.function-block:is(.function-loading, .function-stalled):is([data-block-id="${blockId}"], [data-block-id^="${blockId}-s"])`,
        );
        if (openCards.length > 0) {
          for (const card of openCards) {
            if (card.classList.contains('function-stalled')) continue;
            const cardId = card.getAttribute('data-block-id') || blockId;
            document.dispatchEvent(
              new CustomEvent('stream-abruptly-ended', {
                detail: { blockId: cardId, element: card },
              }),
            );
          }

          if (CONFIG.debug) {
            logger.debug(`Detected abruptly ended stream for block ${blockId} (${openCards.length} open card(s))`);
          }
          // Wait for fresh source text before checking for another stalled segment.
          pausedAfterWarning = true;
          clearInterval(periodicChecker);
        }
      }
    } else {
      // Reset if content changed
      const grew = currentLength > lastContentLength;
      inactivePeriods = 0;
      lastContentLength = currentLength;
      if (grew && node.parentElement?.tagName === 'UCS-CODE-BLOCK') {
        scheduleOptimizedRender(blockId, node);
      }
    }
  };
  let periodicChecker = setInterval(checkForAbruptEnd, 1000);

  const observer = new MutationObserver(mutations => {
    const isProcessingFlag = window._isProcessing !== undefined ? window._isProcessing : isProcessing;
    if (isProcessingFlag) return;

    // Skip if this block is already complete to prevent thrashing
    if (completedStreams.has(blockId)) return;

    // Skip if block is currently transitioning to prevent conflicts
    const functionBlock = querySelectorInNodeRootOrDeep(node, `.function-block[data-block-id="${blockId}"]`);
    if (functionBlock?.hasAttribute('data-completing')) return;

    if (CONFIG.debug) {
      logger.debug(`Mutation detected for blockId: ${blockId}, mutations: ${mutations.length}`);
    }

    let contentChanged = false;
    let significantChange = false;
    let functionCallPattern = false;

    // Batch analyze all mutations for better performance
    for (const mutation of mutations) {
      if (mutation.type === 'characterData' || mutation.type === 'childList' || mutation.type === 'attributes') {
        contentChanged = true;

        // Get the content once for analysis
        const targetNode = mutation.target;
        const textContent =
          mutation.type === 'attributes' ? getEffectiveNodeText(node) : targetNode.textContent || '';

        // Use fast pattern matching for both XML and JSON
        if (!functionCallPattern) {
          PATTERN_CACHE.allFunctionPatterns.lastIndex = 0;
          const hasXMLPattern = PATTERN_CACHE.allFunctionPatterns.test(textContent);
          const hasJSONPattern =
            (textContent.includes('"type"') &&
              (textContent.includes('function_call') || textContent.includes('parameter'))) ||
            COMPACT_CALL_KEY_PATTERN.test(textContent);
          functionCallPattern = hasXMLPattern || hasJSONPattern;
        }

        // Check for significant size changes in content
        if (mutation.type === 'characterData') {
          const newValue = textContent;
          significantChange = newValue.length !== (mutation.oldValue || '').length;
        }

        if (mutation.type === 'attributes') {
          significantChange = true;
        }

        if (mutation.type === 'childList' && (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0)) {
          significantChange = true;
        }
      }
    }

    if (contentChanged) {
      // Reset the inactive periods counter since we've seen new content
      inactivePeriods = 0;
      lastContentLength = getEffectiveNodeText(node).length;
      if (pausedAfterWarning) {
        pausedAfterWarning = false;
        periodicChecker = setInterval(checkForAbruptEnd, 1000);
      }

      // Update the last updated timestamp when content changes
      streamingLastUpdated.set(blockId, Date.now());
      completionStabilityTracker.delete(blockId);

      // Remove from abruptly ended if it was previously marked
      if (abruptlyEndedStreams.has(blockId)) {
        abruptlyEndedStreams.delete(blockId);
      }

      // Find the nearest element that contains our monitored node
      let target = node;
      while (target && !CONFIG.targetSelectors.some(selector => target.matches(selector))) {
        target = target.parentElement as HTMLElement;
        if (!target) break;
      }

      if (target) {
        // Log significant changes if debugging is enabled
        if (CONFIG.debug && (significantChange || functionCallPattern)) {
          logger.debug(`Significant content change detected in block ${blockId}`, {
            significantChange,
            functionCallPattern,
          });
        }

        // Use optimized scheduling for better performance
        scheduleOptimizedRender(blockId, target);
      }
    }
  });

  // Configure the observer to watch the node and its descendants with optimized options
  observer.observe(node, {
    childList: true,
    characterData: true,
    characterDataOldValue: true, // Track old values for better change detection
    subtree: true,
    // Optimize by focusing only on critical attributes that indicate streaming state
    attributes: false, // Disable general attribute watching for performance
    // Only watch specific attributes if needed
    // attributeFilter: ['class', 'data-status'],
  });

  if (node.parentElement?.tagName === 'UCS-CODE-BLOCK') {
    observer.observe(node.parentElement, {
      attributes: true,
      attributeFilter: ['code'],
    });
  }

  // Store the observer for later cleanup
  streamingObservers.set(blockId, observer);
};

/**
 * Check for streaming updates in all active blocks
 */
export const checkStreamingUpdates = (): void => {
  if (CONFIG.debug) {
    logger.debug('Checking streaming updates...');
  }
  const targetContainers = [];
  for (const selector of CONFIG.streamingContainerSelectors) {
    const containers = querySelectorAllSiteAware<HTMLElement>(selector);
    targetContainers.push(...containers);
  }

  // Find all elements in these containers
  for (const container of targetContainers) {
    for (const selector of CONFIG.targetSelectors) {
      const elements = container.querySelectorAll<HTMLElement>(selector);
      for (const element of elements) {
        const blockId = element.getAttribute('data-block-id');
        if (!blockId) continue;

        renderFunctionCall(element as HTMLPreElement, { current: false });
      }
    }
  }
};

/**
 * Start progressive updates for large streaming content
 */
export let progressiveUpdateTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Perform seamless completion transition without DOM disruption
 *
 * @param blockId ID of the function block to complete
 * @param finalContent Final content of the stream
 */
const performSeamlessCompletion = (blockId: string, finalContent: string): void => {
  if (CONFIG.debug) {
    logger.debug(`Performing seamless completion for block ${blockId}`);
  }

  // Find the function block
  const functionBlock = querySelectorInNodeRootOrDeep(null, `.function-block[data-block-id="${blockId}"]`);
  if (!functionBlock) {
    if (CONFIG.debug) {
      logger.debug(`Function block not found for completion: ${blockId}`);
    }
    return;
  }

  // Skip if already completed or currently transitioning
  if (functionBlock.classList.contains('function-complete') || functionBlock.hasAttribute('data-completing')) {
    if (CONFIG.debug) {
      logger.debug(`Block ${blockId} already completed or completing`);
    }
    return;
  }

  // Mark as transitioning to prevent duplicate completion attempts
  functionBlock.setAttribute('data-completing', 'true');

  // Schedule the completion transition (must run even when the tab is hidden)
  scheduleWork(() => {
    scheduleWork(() => {
      // Remove loading state and add complete state
      functionBlock.classList.remove('function-loading');
      functionBlock.classList.add('function-complete');

      // Remove spinner if present
      const spinner = functionBlock.querySelector('.spinner');
      if (spinner) {
        spinner.remove();
      }

      // Remove data-completing attribute
      functionBlock.removeAttribute('data-completing');

      // Mark as completed
      completedStreams.set(blockId, true);
      completionStabilityTracker.delete(blockId);
    });
  });
};

/**
 * Re-sync the rendered function block with the original pre block content
 * This is a truly seamless update that never removes or replaces DOM elements
 *
 * @param blockId ID of the function block to re-sync
 */
export const resyncWithOriginalContent = (blockId: string): void => {
  if (CONFIG.debug) {
    logger.debug(`Starting seamless content resync for block ${blockId}`);
  }

  // Skip if already completed to prevent jitter
  if (completedStreams.has(blockId)) {
    if (CONFIG.debug) {
      logger.debug(`Skipping resync for already completed block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Mark as resyncing to prevent conflicting updates
  resyncingBlocks.add(blockId);

  // Find the original pre element
  const originalPre = querySelectorInNodeRootOrDeep(null, `div[data-block-id="${blockId}"]`);
  if (!originalPre || !originalPre.textContent) {
    if (CONFIG.debug) {
      logger.debug(`Original pre element not found for block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Find the rendered function block
  const functionBlock = querySelectorInNodeRootOrDeep(originalPre, `.function-block[data-block-id="${blockId}"]`);
  if (!functionBlock) {
    if (CONFIG.debug) {
      logger.debug(`Rendered function block not found for block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Extract final parameters from the original content
  const originalContent = originalPre.textContent.trim();
  const originalParams = extractParameters(originalContent);

  // Get cached parameter content to ensure we don't lose any streaming content
  const cachedParams = getCachedParameterContent(blockId);

  // Merge original parameters with cached content (cached takes priority if longer)
  const mergedParams = originalParams.map(param => {
    const cachedContent = cachedParams.get(param.name);
    if (cachedContent && cachedContent.length > param.value.length) {
      return { ...param, value: cachedContent };
    }
    return param;
  });

  // Extract function name directly
  const invokeMatch = originalContent.match(/<invoke name="([^"]+)"(?:\s+call_id="([^"]+)")?>/);
  const originalFunctionName = invokeMatch && invokeMatch[1] ? invokeMatch[1] : null;

  if (CONFIG.debug) {
    logger.debug(`Resync found ${mergedParams.length} parameters and function name: ${originalFunctionName}`);
  }

  // **CRITICAL**: Only update content seamlessly within existing elements
  // NEVER disconnect observers or modify DOM structure
  // Use minimal, gradual updates to prevent jitter

  // Check if the function block is already stable before making changes
  const isAlreadyComplete = functionBlock.classList.contains('function-complete');
  const isCurrentlyLoading = functionBlock.classList.contains('function-loading');

  // Batch all updates; schedule so it still runs when the tab is hidden
  scheduleWork(() => {
    // Only update function name if it's actually different and won't cause jitter
    if (originalFunctionName && !isAlreadyComplete) {
      const functionNameElement = functionBlock.querySelector('.function-name-text');
      if (functionNameElement && functionNameElement.textContent !== originalFunctionName) {
        functionNameElement.textContent = originalFunctionName;
      }
    }

    // Update parameter content with minimal disruption
    let hasContentChanges = false;
    mergedParams.forEach(param => {
      const paramId = `${blockId}-${param.name}`;
      const paramValueElement = functionBlock.querySelector(`.param-value[data-param-id="${paramId}"]`);

      if (paramValueElement) {
        const currentContent = paramValueElement.textContent || '';
        if (currentContent !== param.value) {
          // Find or create pre element for seamless update
          const preElement = paramValueElement.querySelector('pre');
          if (preElement) {
            if (preElement.textContent !== param.value) {
              preElement.textContent = param.value;
              hasContentChanges = true;
            }
          } else if (paramValueElement.textContent !== param.value) {
            paramValueElement.textContent = param.value;
            hasContentChanges = true;
          }
        }
      }
    });

    // Only transition to complete state if there were actual content changes and we're not already complete
    if (hasContentChanges && isCurrentlyLoading && !isAlreadyComplete) {
      if (isCompletionStable(blockId, originalContent)) {
        // Use the seamless completion function
        performSeamlessCompletion(blockId, originalContent);
      } else {
        const retryDelay = hasCleanlyClosedMarkup(originalContent)
          ? COMPLETION_STABILITY_THRESHOLD_CLOSED
          : INCOMPLETE_STABILITY_THRESHOLD;
        bgSetTimeout(() => {
          if (completedStreams.has(blockId)) return;
          const latestContent = (originalPre.textContent || originalContent).trim();
          if (isCompletionStable(blockId, latestContent)) {
            performSeamlessCompletion(blockId, latestContent);
          }
        }, retryDelay + 5);
      }
    } else if (isAlreadyComplete || !isCurrentlyLoading) {
      // Already in a stable state, just clean up
      completedStreams.set(blockId, true);
      completionStabilityTracker.delete(blockId);
    }

    // Always clean up the resync state quickly (background-safe)
    bgSetTimeout(() => {
      resyncingBlocks.delete(blockId);
    }, 150);
  });
};

/**
 * Start progressive updates for large streaming content
 */
export const startProgressiveUpdates = (): void => {
  if (progressiveUpdateTimer) {
    clearInterval(progressiveUpdateTimer);
  }

  progressiveUpdateTimer = setInterval(() => {
    const largeContent = querySelectorInNodeRootOrDeep(null, '.large-content');
    if (!largeContent || !largeContent.isConnected) {
      // No more large content visible, stop the timer
      clearInterval(progressiveUpdateTimer!);
      progressiveUpdateTimer = null;
      return;
    }

    checkStreamingUpdates();
  }, CONFIG.progressiveUpdateInterval);
};
