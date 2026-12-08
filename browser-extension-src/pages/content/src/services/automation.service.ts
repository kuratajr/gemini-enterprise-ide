/**
 * Automation Service for MCP SuperAssistant
 * 
 * This service handles the automation features (auto insert, auto submit, auto execute)
 * that were previously part of the legacy adapter system. It integrates with the new
 * Zustand architecture and plugin-based adapter system.
 * 
 * Features:
 * - Auto Insert: Automatically insert function execution results into the current page
 * - Auto Submit: Automatically submit forms after auto-insertion
 * - Auto Execute: Log when tool execution is completed (extensible for future features)
 * 
 * The service listens for 'mcp:tool-execution-complete' events and performs actions
 * based on the current automation state from the user preferences store.
 */

import { useUserPreferences } from '../hooks/useStores';
import type { ComposerSnapshot } from '../plugins/plugin-types';
import { inputChips } from './input-chips';
import {
  getCurrentConversationSessionId,
  isFirstTurnIdMigration,
  isSameConversationContext,
} from '../render_prescript/src/provenance/conversationRoute';
import { getKnownAdvertisedToolNames, isLocalMetaTool } from '../render_prescript/src/utils/metaToolNames';
import { useCurrentAdapter } from '../hooks/useAdapter';
import { eventBus } from '../events/event-bus';
import {
  abruptlyEndedStreams,
  completedStreams,
  hasCleanlyClosedMarkup,
  streamingLastUpdated,
  streamingObservers,
} from '../render_prescript/src/observer/streamObserver';
import { preExistingIncompleteBlocks } from '../render_prescript/src/observer/stalledStreamHandler';
import {
  cancelAistudioInFlightWork,
  cancelAistudioSubmission,
  completeAistudioInvocation,
  getAistudioComposerElement,
  getAistudioComposerSnapshot,
  isAistudioDeliveryAuthorized,
  isAistudioHost,
  isAistudioSendControlReady,
  isSameAistudioConversation,
  type AistudioProvenance,
} from '../render_prescript/src/provenance/aistudioTurnGate';
import { createLogger } from '@extension/shared/lib/logger';
import { recordMcpLatencyMetric } from './geTelemetry';
import { bgDelay, bgSetTimeout, withBackgroundTaskLock } from '../utils/bgTimer';

// Store references for accessing state outside React components

const logger = createLogger('AutomationService');

const nowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

let storeRefs: {
  getUserPreferences: (() => Promise<any>) | null;
  getCurrentAdapterState: (() => Promise<any>) | null;
  getEnabledTools: (() => Promise<Set<string>>) | null;
  getAvailableToolNames: (() => Promise<Set<string>>) | null;
} = {
  getUserPreferences: null,
  getCurrentAdapterState: null,
  getEnabledTools: null,
  getAvailableToolNames: null,
};

// Initialize store access functions
async function initializeStoreAccess() {
  try {
    // Store the store access functions for later use
    storeRefs.getUserPreferences = async () => {
      // Import dynamically to avoid circular dependencies
      const { useUIStore } = await import('../stores/ui.store');
      return useUIStore.getState().preferences;
    };

    storeRefs.getCurrentAdapterState = async () => {
      // Import dynamically to avoid circular dependencies
      const { useAdapterStore } = await import('../stores/adapter.store');
      const adapterState = useAdapterStore.getState();
      const activeAdapterRegistration = adapterState.getActiveAdapter();
      
      const plugin = activeAdapterRegistration?.plugin;
      
      return {
        plugin,
        // Bind methods to maintain proper 'this' context
        insertText: plugin?.insertText ? plugin.insertText.bind(plugin) : null,
        attachFile: plugin?.attachFile ? plugin.attachFile.bind(plugin) : null,
        submitForm: plugin?.submitForm ? plugin.submitForm.bind(plugin) : null,
        isReady: !!plugin && 
                activeAdapterRegistration.status === 'active' && 
                !adapterState.lastAdapterError
      };
    };

    storeRefs.getEnabledTools = async () => {
      const { useToolStore } = await import('../stores/tool.store');
      return new Set(useToolStore.getState().enabledTools);
    };

    storeRefs.getAvailableToolNames = async () => {
      const { useToolStore } = await import('../stores/tool.store');
      return new Set(useToolStore.getState().availableTools.map(tool => tool.name));
    };

    logger.debug('[AutomationService] Store access functions initialized');
  } catch (error) {
    logger.error('[AutomationService] Error initializing store access:', error);
  }
}

// Type definitions for automation events
export interface ToolExecutionCompleteDetail {
  result?: string;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  callId?: string;
  functionName?: string;
  /** AI Studio: proof that the card belongs to the current submission cycle. */
  provenance?: AistudioProvenance | null;
  /** AI Studio: stable identity of the actual tool invocation that produced this result. */
  invocationId?: string | null;
  /** Page URL when tool execution started (used to reject stale results after chat switches). */
  originHref?: string;
  /** Turn-gate session id captured when tool execution started. */
  turnSessionId?: number | null;
  manual?: boolean;
}

export type AutomationProfileValue = 'hyper' | 'turbo' | 'balanced' | 'careful';

const normalizeAutomationProfile = (raw: unknown): AutomationProfileValue => {
  if (raw === 'hyper' || raw === 'turbo' || raw === 'balanced' || raw === 'careful') {
    return raw;
  }
  return 'hyper';
};

export const computeCoalescedBaseDelayMs = (
  autoSubmitDelaySec: unknown,
  automationProfile: unknown,
): number => {
  const delay =
    typeof autoSubmitDelaySec === 'number' && Number.isFinite(autoSubmitDelaySec) && autoSubmitDelaySec > 0
      ? autoSubmitDelaySec
      : 0;
  const profile = normalizeAutomationProfile(automationProfile);
  if (delay <= 0) {
    return profile === 'hyper' ? 45 : 250;
  }
  return Math.round(delay * 1000) + 250;
};

export const computeRescheduleCheckDelayMs = (
  autoSubmitDelaySec: unknown,
  automationProfile: unknown,
): number => {
  const delay =
    typeof autoSubmitDelaySec === 'number' && Number.isFinite(autoSubmitDelaySec) && autoSubmitDelaySec > 0
      ? autoSubmitDelaySec
      : 0;
  const profile = normalizeAutomationProfile(automationProfile);
  return delay <= 0 && profile === 'hyper' ? 30 : 150;
};

export const computeAutoSubmitSettleDelayMs = (
  autoSubmitDelaySec: unknown,
  automationProfile: unknown,
): number => {
  const delay =
    typeof autoSubmitDelaySec === 'number' && Number.isFinite(autoSubmitDelaySec) && autoSubmitDelaySec > 0
      ? autoSubmitDelaySec
      : 0;
  const profile = normalizeAutomationProfile(automationProfile);
  if (delay <= 0) {
    if (profile === 'hyper') return 25;
    if (profile === 'turbo') return 120;
    return 350;
  }
  return 350;
};

export const TEXT_INSERT_COALESCE_WINDOW_MS = 20;
export const TEXT_INSERT_WAVE_MAX_WAIT_MS = 35;
export const TEXT_INSERT_PENDING_MICROTICK_MS = 10;

export interface TextInsertCoalesceInput {
  execPending: number;
  autoExecScheduled: number;
  readOnlyExecPending?: number;
  otherPendingTextInserts?: number;
  elapsedMs: number;
  fromTimerFire?: boolean;
}

/**
 * Compute how long (ms) the text-result micro-batch coalescer should wait before flushing
 * buffered `<function_result>` payloads in one `insertText(..., { source: 'tool-result' })` write.
 *
 * - No sibling tool execution or queued same-tick text insert: `0` (immediate zero-wait flush).
 * - Same-tick sibling completions already mid-dispatch: bounded micro-wait (`<= 10ms`) that flushes
 *   immediately as soon as the siblings enter the queue.
 * - Active/scheduled sibling calls: `20ms` coalesce window, capped at `35ms` from the first
 *   buffered item (extending up to `35ms` while parallel `readOnly` wave calls are still finishing).
 */
export const computeTextInsertCoalesceDelayMs = ({
  execPending,
  autoExecScheduled,
  readOnlyExecPending = 0,
  otherPendingTextInserts = 0,
  elapsedMs,
  fromTimerFire = false,
}: TextInsertCoalesceInput): number => {
  const safeElapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const remainingWaveMs = Math.max(0, TEXT_INSERT_WAVE_MAX_WAIT_MS - safeElapsed);
  if (remainingWaveMs < 1) {
    return 0;
  }

  const hasExecPending = (execPending || 0) > 0;
  const hasAutoExecScheduled = (autoExecScheduled || 0) > 0;
  const hasReadOnlyPending = (readOnlyExecPending || 0) > 0;
  const hasOtherPendingText = (otherPendingTextInserts || 0) > 0;

  if (!hasExecPending && !hasAutoExecScheduled) {
    if (!hasOtherPendingText || fromTimerFire) {
      return 0;
    }
    return Math.min(TEXT_INSERT_PENDING_MICROTICK_MS, Math.ceil(remainingWaveMs));
  }

  if (fromTimerFire) {
    if (hasReadOnlyPending) {
      return Math.ceil(remainingWaveMs);
    }
    return 0;
  }

  return Math.ceil(Math.min(TEXT_INSERT_COALESCE_WINDOW_MS, remainingWaveMs));
};

export interface AutomationState {
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
  autoInsertDelay: number;
  autoSubmitDelay: number;
  autoExecuteDelay: number;
  autoDiscovery: boolean; // Auto-run discovery meta-tools (get_tool_schema/tool_lookup) even when autoExecute is off
  automationProfile?: AutomationProfileValue;
}

/**
 * A real, already-inserted AI Studio result whose composer send control was busy. This is
 * page-scoped state only: it holds the exact composer, the draft it must still contain, and the
 * invocations it represents. It is cancelled on any scope/setting/enablement change and removed
 * after one successful click (or one definitive failure).
 */
interface DeferredSubmit {
  details: Set<ToolExecutionCompleteDetail>;
  invocationIds: Set<string>;
  composer: HTMLElement;
  container: HTMLElement;
  expectedDraft: string;
  conversation: string;
  observer: MutationObserver;
  interval: number;
  inputListener: (event: Event) => void;
  attempting: boolean;
  cancelled: boolean;
}

interface BufferedTextInsertItem {
  detail: ToolExecutionCompleteDetail;
  originHref: string;
  originSessionId: number | null;
  insertStartedAt: number;
  resolve: (success: boolean) => void;
}

/**
 * Automation Service Class
 * Handles all automation logic for MCP tool execution results
 */
export class AutomationService {
  private static instance: AutomationService | null = null;
  private isInitialized = false;
  private eventListener: ((event: Event) => void) | null = null;
  private composerWriteListener: ((event: Event) => void) | null = null;
  private chipCaptureListener: ((event: Event) => void) | null = null;
  // Coalesced auto-submit: one message can produce N tool results (multi-call).
  // We submit ONCE after the whole batch settles instead of once per result.
  private pendingSubmitTimer: (() => void) | null = null;
  private submitDeferStart = 0;
  private submitBatchGeneration = 0;
  private pendingInserts = new Set<ToolExecutionCompleteDetail>();
  // Micro-batch coalescer for immediate (autoInsertDelay <= 0) text tool-result writes.
  // Combines concurrent results into a single ProseMirror/Quill insertText() call.
  private pendingTextInserts = new Set<ToolExecutionCompleteDetail>();
  private textInsertBatch: BufferedTextInsertItem[] = [];
  private textInsertBatchTimer: (() => void) | null = null;
  private textInsertBatchStartedAt = 0;
  private activeTextInsertFlush: Promise<void> = Promise.resolve();
  private activeSubmitPromise: Promise<unknown> | null = null;
  private submitBatchComposerSnapshot: ComposerSnapshot | null = null;
  private submitBatchOriginHref: string | null = null;
  private submitBatchSessionId: number | null = null;
  private submitBatchStartedOnPlayground = false;
  private abortedEditedComposer: { href: string; input: HTMLElement; sessionId: number | null } | null = null;
  // Exact card IDs that produced a result in this batch. Sibling segments retain their own state.
  private submitBatchCardIds = new Set<string>();
  // Store subscriptions keep renderer-visible enablement/automation state synchronous with the UI.
  private storeUnsubscribers: Array<() => void> = [];
  // A cancelled effect must stay cancelled even if a setting/tool is toggled back on in the same
  // tick (e.g. Disable All then quick re-enable while an adapter is still polling).
  private cancelledContexts = new WeakSet<ToolExecutionCompleteDetail>();
  private activeEffects = new Map<ToolExecutionCompleteDetail, 'insert' | 'submit'>();
  private trackedContexts = new Set<ToolExecutionCompleteDetail>();
  // AI Studio logical delivery: one insert/submit per actual invocation, even if a remount or the
  // page redisplay path dispatches the same completion several times. Keyed by the renderer's
  // invocation id (page session + turn identity + call id), never by DOM card id.
  private invocationStates = new Map<string, { status: 'claimed' | 'delivered'; at: number }>();
  private loggedDuplicateInvocations = new Set<string>();
  // A single scoped deferred send for the active AI Studio composer. One record, one observer and
  // one readiness tick; multiple late results in the same batch add their invocations to it.
  private deferredSubmit: DeferredSubmit | null = null;
  // Draft captured immediately after each successful insert. A busy wait must pin this value, not
  // the (possibly user-edited) composer value read five seconds later.
  private insertedSnapshots = new Map<
    string,
    {
      draft: string;
      element: HTMLElement;
      conversation: string;
      /** Chip-captured result: logical insert returned before the physical textarea write. */
      pendingChip?: boolean;
      /** Exact payload of the chip-captured result, used to adopt only our own physical write. */
      insertedText?: string;
    }
  >();
  /** Chip captures reported by the AI Studio adapter, matched to the next logical insert. */
  private pendingChipCaptures: Array<{ element: HTMLElement; text: string }> = [];
  /** Composer values the extension itself wrote; a chip capture may extend these, never a user draft. */
  private ownedComposerValues = new WeakMap<HTMLElement, Set<string>>();
  // All results that belong to the coalesced submit currently being attempted. If it turns busy,
  // every already-inserted result in the composer is part of the one deferred send.
  private submitBatchDetails = new Set<ToolExecutionCompleteDetail>();

  // Private constructor for singleton pattern
  private constructor() {}

  /**
   * Get the singleton instance of AutomationService
   */
  public static getInstance(): AutomationService {
    if (!AutomationService.instance) {
      AutomationService.instance = new AutomationService();
    }
    return AutomationService.instance;
  }

  /**
   * Initialize the automation service
   * Sets up event listeners and integrates with the store system
   */
  public async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.debug('[AutomationService] Already initialized, skipping');
      return;
    }

    logger.debug('[AutomationService] Initializing automation service');

    // Initialize store access functions
    await initializeStoreAccess();

    // Set up event listener for tool execution completion
    this.setupToolExecutionListener();

    // Listen for MCP state changes to update automation availability
    this.setupMCPStateListener();

    // Expose initial automation state to window for render_prescript access
    await this.setupStoreSubscriptions();
    await this.exposeAutomationStateToWindow();

    this.isInitialized = true;
    logger.debug('[AutomationService] Automation service initialized successfully');
  }

  /**
   * Clean up the automation service
   * Removes event listeners and cleans up resources
   */
  public cleanup(): void {
    if (!this.isInitialized) {
      return;
    }

    logger.debug('[AutomationService] Cleaning up automation service');

    // Remove DOM event listener
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
      this.eventListener = null;
    }
    if (this.composerWriteListener) {
      document.removeEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
      this.composerWriteListener = null;
    }
    if (this.chipCaptureListener) {
      document.removeEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
      this.chipCaptureListener = null;
    }

    // Drop any delayed submit so a torn-down page cannot submit into a later conversation.
    this.resetCoalescedSubmitState(true);
    this.clearTextInsertBatch();
    this.pendingInserts.clear();
    this.activeSubmitPromise = null;
    this.abortedEditedComposer = null;
    this.storeUnsubscribers.forEach(unsubscribe => unsubscribe());
    this.storeUnsubscribers = [];
    this.activeEffects.clear();
    this.trackedContexts.clear();
    this.cancelDeferredSubmit('service cleanup');
    this.insertedSnapshots.clear();
    this.pendingChipCaptures = [];
    this.ownedComposerValues = new WeakMap();
    this.submitBatchDetails.clear();
    this.invocationStates.clear();
    this.loggedDuplicateInvocations.clear();

    this.isInitialized = false;
    logger.debug('[AutomationService] Automation service cleaned up');
  }

  /**
   * Set up the main event listener for tool execution completion
   */
  private setupToolExecutionListener(): void {
    // Remove existing listener if any
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    }

    // Create new event listener
    this.eventListener = (event: Event) => {
      this.handleToolExecutionComplete(event as CustomEvent<ToolExecutionCompleteDetail>);
    };

    // Add event listener to document
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);
    if (this.composerWriteListener) {
      document.removeEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
    }
    this.composerWriteListener = (event: Event) => this.handlePhysicalComposerWrite(event);
    document.addEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
    if (this.chipCaptureListener) {
      document.removeEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
    }
    this.chipCaptureListener = (event: Event) => this.handleChipCaptured(event);
    document.addEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
    logger.debug('[AutomationService] Tool execution event listener registered');
  }

  /**
   * Keep the renderer's synchronous view of preferences/enablement in sync. Tool enablement must
   * be visible immediately (not after an async microtask) so Disable All can stop a queued click.
   */
  private async setupStoreSubscriptions(): Promise<void> {
    if (this.storeUnsubscribers.length > 0) return;
    try {
      const { useUIStore } = await import('../stores/ui.store');
      const { useToolStore } = await import('../stores/tool.store');

      const publishToolEnablement = (enabled: Set<string>, available: Array<{ name: string }>) => {
        (window as any).__mcpToolEnablement = Array.from(enabled);
        (window as any).__mcpAvailableToolNames = available.map(tool => tool.name);
      };
      publishToolEnablement(useToolStore.getState().enabledTools, useToolStore.getState().availableTools);
      let previousEnabled = new Set(useToolStore.getState().enabledTools);
      let previousPreferences: any = useUIStore.getState().preferences;

      this.storeUnsubscribers.push(
        useUIStore.subscribe(state => {
          const preferences: any = state.preferences;
          const autoInsertOff = previousPreferences?.autoInsert && !preferences?.autoInsert;
          const autoSubmitOff = previousPreferences?.autoSubmit && !preferences?.autoSubmit;
          const autoExecuteOff = previousPreferences?.autoExecute && !preferences?.autoExecute;
          if (autoInsertOff) this.cancelActiveEffects('insert');
          if (autoSubmitOff) this.cancelActiveEffects('submit');
          // A switch turning off cancels work that was already in flight; re-enabling must not
          // resurrect a result that started under the old setting.
          if ((autoInsertOff || autoSubmitOff || autoExecuteOff) && isAistudioHost()) {
            cancelAistudioSubmission();
          }
          previousPreferences = preferences;
          void this.exposeAutomationStateToWindow();
        }),
      );
      this.storeUnsubscribers.push(
        useToolStore.subscribe(state => {
          const disabledSomething = Array.from(previousEnabled).some(name => !state.enabledTools.has(name));
          if (disabledSomething && state.enabledTools.size === 0 && isAistudioHost()) cancelAistudioSubmission();
          if (disabledSomething) {
            this.cancelActiveEffects();
            if (isAistudioHost()) cancelAistudioInFlightWork();
          }
          previousEnabled = new Set(state.enabledTools);
          publishToolEnablement(state.enabledTools, state.availableTools);
          void this.exposeAutomationStateToWindow();
        }),
      );
    } catch (error) {
      logger.error('[AutomationService] Error setting up store subscriptions:', error);
    }
  }

  /**
   * Set up listener for MCP state changes
   */
  private setupMCPStateListener(): void {
    // Listen for MCP connection state changes via the event bus
    eventBus.on('connection:status-changed', ({ status }) => {
      logger.debug('[AutomationService] MCP connection status changed:', status);
      // Could add logic here to disable automation when MCP is disconnected
    });
  }

  /**
   * Claim a logical AI Studio delivery before any async effect starts. A duplicate completion for
   * the same invocation is dropped on arrival, not merely deduped at the final send.
   */
  private claimInvocationDelivery(invocationId?: string | null): boolean {
    if (!invocationId) return true;
    const now = Date.now();
    for (const [id, state] of this.invocationStates) {
      if (now - state.at > 30 * 60 * 1000) this.invocationStates.delete(id);
    }
    if (this.invocationStates.has(invocationId)) {
      if (!this.loggedDuplicateInvocations.has(invocationId)) {
        this.loggedDuplicateInvocations.add(invocationId);
        logger.debug('[AutomationService] Duplicate logical delivery ignored', { invocationId });
      }
      return false;
    }
    this.invocationStates.set(invocationId, { status: 'claimed', at: now });
    return true;
  }

  private markInvocationDelivered(invocationId?: string | null): void {
    if (!invocationId) return;
    const state = this.invocationStates.get(invocationId);
    if (state) {
      state.status = 'delivered';
      state.at = Date.now();
    }
  }

  /** Adapter reported that a result was captured as a chip (no textarea write yet). */
  private handleChipCaptured(event: Event): void {
    if (!isAistudioHost()) return;
    const detail = (event as CustomEvent).detail as { element?: HTMLElement; text?: string } | undefined;
    if (!detail?.element || typeof detail.text !== 'string') return;
    this.pendingChipCaptures.push({ element: detail.element, text: detail.text });
    if (this.pendingChipCaptures.length > 20) this.pendingChipCaptures.shift();
  }

  private isOwnedComposerValue(element: HTMLElement, draft: string): boolean {
    return this.ownedComposerValues.get(element)?.has(draft) ?? false;
  }

  /** Pin the exact composer content produced by a successful insert, before any busy wait. */
  private captureInsertedComposer(detail: ToolExecutionCompleteDetail): void {
    if (!isAistudioHost() || !detail.invocationId) return;
    const snapshot = getAistudioComposerSnapshot();
    const element = snapshot?.element ?? getAistudioComposerElement();
    if (!element) return;
    const draft = snapshot ? this.normalizeDraft(snapshot.draft) : '';
    const resultText = this.normalizeDraft(String(detail.result ?? ''));

    const chipIndex = this.pendingChipCaptures.findIndex(
      item => item.element === element && this.normalizeDraft(item.text) === resultText,
    );
    const chipCapture = chipIndex >= 0 ? this.pendingChipCaptures[chipIndex] : null;
    if (chipIndex >= 0) this.pendingChipCaptures.splice(chipIndex, 1);

    // A chip may extend an empty composer or one the extension already wrote. A pre-existing or
    // edited user draft is not owned and must stay for a manual send.
    const chipBaseOwned = draft === '' || this.isOwnedComposerValue(element, draft);
    this.insertedSnapshots.set(detail.invocationId, {
      draft,
      element,
      conversation: this.currentConversation(),
      pendingChip: !!chipCapture && chipBaseOwned,
      insertedText: chipCapture && chipBaseOwned ? resultText : undefined,
    });
  }

  /**
   * The AI Studio adapter physically merged a payload into the textarea (chip flush or raw insert).
   * Adopt it only for a chip capture whose pre-flush composer was empty or extension-owned and whose
   * payload contains this invocation's result. A pre-existing/edited user draft never matches and
   * stays manual.
   */
  private handlePhysicalComposerWrite(event: Event): void {
    if (!isAistudioHost()) return;
    const detail = (event as CustomEvent).detail as
      | { element?: HTMLElement; previousValue?: string; value?: string; insertedText?: string }
      | undefined;
    const element = detail?.element;
    if (!element) return;
    const previous = this.normalizeDraft(String(detail?.previousValue ?? ''));
    const value = this.normalizeDraft(String(detail?.value ?? ''));
    const physicalPayload = this.normalizeDraft(String(detail?.insertedText ?? ''));

    const previousOwned = previous === '' || this.isOwnedComposerValue(element, previous);
    let owned = this.ownedComposerValues.get(element);
    if (!owned) {
      owned = new Set();
      this.ownedComposerValues.set(element, owned);
    }
    if (value && previousOwned) {
      owned.add(value);
      if (owned.size > 20) {
        const oldest = owned.values().next().value;
        if (oldest) owned.delete(oldest);
      }
    }

    for (const captured of this.insertedSnapshots.values()) {
      if (!captured.pendingChip || captured.element !== element) continue;
      if (previous !== captured.draft) continue;
      if (!captured.insertedText || !physicalPayload.includes(captured.insertedText)) continue;
      captured.draft = value;
      captured.pendingChip = false;
      logger.debug('[AutomationService] Adopted extension chip flush into composer snapshot');
    }
  }

  private currentConversation(): string {
    return typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : '';
  }

  /** The composer still contains exactly what the extension inserted, in the same conversation. */
  private isComposerStillInserted(detail: ToolExecutionCompleteDetail): boolean {
    if (!isAistudioHost() || !detail.invocationId) return true;
    const captured = this.insertedSnapshots.get(detail.invocationId);
    if (!captured) return true;
    if (!captured.element.isConnected) return false;
    if (!isSameAistudioConversation(captured.conversation, detail.provenance, detail.invocationId)) return false;
    return this.normalizeDraft(this.composerValue(captured.element)) === captured.draft;
  }

  private composerValue(element: HTMLElement): string {
    return element.tagName === 'TEXTAREA' || element.tagName === 'INPUT'
      ? (element as HTMLTextAreaElement).value
      : element.textContent ?? '';
  }

  private normalizeDraft(text: string): string {
    return text.replace(/\r\n?/g, '\n').trim();
  }

  private cancelDeferredSubmit(reason: string): void {
    const record = this.deferredSubmit;
    if (!record) return;
    record.cancelled = true;
    record.observer.disconnect();
    window.clearInterval(record.interval);
    record.composer.removeEventListener('input', record.inputListener);
    record.composer.removeEventListener('beforeinput', record.inputListener);
    for (const id of record.invocationIds) this.insertedSnapshots.delete(id);
    this.deferredSubmit = null;
    // Transition-only diagnostic; the readiness observer/tick never logs per poll.
    logger.debug('[AutomationService] Deferred AI Studio send cancelled', {
      reason,
      pendingInvocations: record.invocationIds.size,
    });
  }

  private isDeferredScopeValid(record: DeferredSubmit): boolean {
    if (!isAistudioHost() || record.cancelled) return false;
    const sampleDetail = record.details.values().next().value as ToolExecutionCompleteDetail | undefined;
    if (!isSameAistudioConversation(record.conversation, sampleDetail?.provenance, sampleDetail?.invocationId)) {
      return false;
    }
    if (!record.composer.isConnected) return false;
    if (this.normalizeDraft(this.composerValue(record.composer)) !== record.expectedDraft) return false;

    for (const detail of record.details) {
      if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) return false;
      if (!this.isEffectContextValidSync(detail, 'submit')) return false;
    }
    return true;
  }

  /**
   * Persist one scoped deferred send for the active composer. The first busy attempt has already
   * inserted the result; this record only waits for the same composer's real send control to become
   * usable, then dispatches once. It never types, clicks a disabled control, or sends a changed draft.
   */
  private queueDeferredSubmit(
    detail: ToolExecutionCompleteDetail,
    batchDetails: ToolExecutionCompleteDetail[] = [],
  ): void {
    if (!isAistudioHost() || !detail.invocationId) return;
    const captured = this.insertedSnapshots.get(detail.invocationId);
    if (!captured || captured.pendingChip) return;
    const conversation = this.currentConversation();
    if (!isSameAistudioConversation(captured.conversation, detail.provenance, detail.invocationId)) return;
    if (!captured.element.isConnected) return;
    if (this.normalizeDraft(this.composerValue(captured.element)) !== captured.draft) {
      // The user edited the composer during the busy wait. Never pin/send that draft.
      logger.debug('[AutomationService] Deferred send skipped: composer changed after insert');
      return;
    }
    const expectedDraft = captured.draft;
    if (!expectedDraft) return;
    const container = (captured.element.closest(
      '.prompt-box-container, ms-prompt-box, .prompt-input-wrapper, .input-area-container',
    ) ?? captured.element.parentElement) as HTMLElement | null;
    if (!container) return;

    const detailsToAdd = new Set<ToolExecutionCompleteDetail>([detail]);
    for (const item of batchDetails) {
      if (!item.invocationId || item === detail) continue;
      const itemSnapshot = this.insertedSnapshots.get(item.invocationId);
      if (!itemSnapshot || itemSnapshot.element !== captured.element) continue;
      if (!isAistudioDeliveryAuthorized(item.provenance, item.invocationId, item.callId)) continue;
      detailsToAdd.add(item);
    }
    for (const item of detailsToAdd) {
      if (!isAistudioDeliveryAuthorized(item.provenance, item.invocationId, item.callId)) return;
      if (!this.isEffectContextValidSync(item, 'submit')) return;
    }

    if (this.deferredSubmit) {
      const existing = this.deferredSubmit;
      if (
        !existing.cancelled &&
        existing.composer === captured.element &&
        isSameAistudioConversation(existing.conversation, detail.provenance, detail.invocationId)
      ) {
        // Another late result landed in the same composer before the send control recovered.
        // One send will carry all of them; keep a single readiness observer and one invocation set.
        for (const item of detailsToAdd) {
          existing.details.add(item);
          if (item.invocationId) existing.invocationIds.add(item.invocationId);
        }
        existing.expectedDraft = expectedDraft;
        logger.debug('[AutomationService] Added late result(s) to the deferred AI Studio send', {
          pendingInvocations: existing.invocationIds.size,
        });
        void this.maybeAttemptDeferredSubmit();
        return;
      }
      this.cancelDeferredSubmit('composer changed while waiting');
    }

    const observer = new MutationObserver(() => {
      void this.maybeAttemptDeferredSubmit();
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['disabled', 'aria-disabled', 'class'],
    });

    const invocationIds = new Set<string>();
    for (const item of detailsToAdd) if (item.invocationId) invocationIds.add(item.invocationId);
    const inputListener = (event: Event) => {
      if (event.isTrusted || this.normalizeDraft(this.composerValue(captured.element)) !== record.expectedDraft) {
        this.cancelDeferredSubmit('composer edited');
      }
    };
    const record: DeferredSubmit = {
      details: detailsToAdd,
      invocationIds,
      composer: captured.element,
      container,
      expectedDraft,
      conversation,
      observer,
      interval: window.setInterval(() => {
        void this.maybeAttemptDeferredSubmit();
      }, 250),
      inputListener,
      attempting: false,
      cancelled: false,
    };
    captured.element.addEventListener('input', inputListener);
    captured.element.addEventListener('beforeinput', inputListener);
    this.deferredSubmit = record;
    logger.debug('[AutomationService] Deferred AI Studio send queued until the composer is ready', {
      pendingInvocations: invocationIds.size,
    });
    void this.maybeAttemptDeferredSubmit();
  }

  private async maybeAttemptDeferredSubmit(): Promise<void> {
    const record = this.deferredSubmit;
    if (!record || record.cancelled || record.attempting) return;
    if (!this.isDeferredScopeValid(record)) {
      this.cancelDeferredSubmit('scope/settings/composer changed');
      return;
    }
    if (!isAistudioSendControlReady(record.composer)) return;

    record.attempting = true;
    try {
      const adapterState = await storeRefs.getCurrentAdapterState?.();
      if (!record || record.cancelled || this.deferredSubmit !== record) return;
      if (!adapterState?.isReady || !adapterState.plugin || !adapterState.submitForm) return;
      if (!this.isDeferredScopeValid(record)) {
        this.cancelDeferredSubmit('scope changed before deferred retry');
        return;
      }

      let busy = false;
      let success = false;
      try {
        success = await adapterState.submitForm({
          canProceed: () =>
            this.deferredSubmit === record &&
            this.isDeferredScopeValid(record) &&
            Array.from(record.details).every(item => this.isEffectContextValidSync(item, 'submit')),
          deferWhenBusy: true,
          onBusy: () => {
            busy = true;
          },
        });
      } catch (error) {
        logger.warn('[AutomationService] Deferred AI Studio submit failed:', error);
        this.cancelDeferredSubmit('deferred submit error');
        return;
      }

      if (success) {
        const completedIds = Array.from(record.invocationIds);
        const completedDetails = Array.from(record.details);
        this.cancelDeferredSubmit('sent');
        for (const id of completedIds) completeAistudioInvocation(id);
        for (const item of completedDetails) this.markInvocationDelivered(item.invocationId);
        logger.debug('[AutomationService] Deferred AI Studio send completed', {
          sentInvocations: completedIds.length,
        });
      } else if (!busy) {
        this.cancelDeferredSubmit('deferred send failed');
      }
      // busy: keep the same record; the observer/tick resumes when the control is usable.
    } finally {
      if (this.deferredSubmit === record) record.attempting = false;
    }
  }

  /** A direct successful submit already sent the composer; retire any waiting record exactly once. */
  private finishDeferredAsSentByDirect(detail: ToolExecutionCompleteDetail): void {
    const record = this.deferredSubmit;
    if (!record) return;
    const captured = detail.invocationId ? this.insertedSnapshots.get(detail.invocationId) : undefined;
    if (captured && captured.element !== record.composer) return;
    const ids = Array.from(record.invocationIds);
    const details = Array.from(record.details);
    this.cancelDeferredSubmit('sent by direct submit');
    for (const id of ids) completeAistudioInvocation(id);
    for (const item of details) this.markInvocationDelivered(item.invocationId);
  }

  /**
   * Main handler for tool execution completion events
   */
  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    if (!event.detail) {
      logger.warn('[AutomationService] Tool execution complete event received without detail');
      return;
    }

    const detail = event.detail;
    // Track the result from its arrival so a Disable All (or flag off) can cancel even an effect
    // that has not started its delay yet; a later re-enable cannot resurrect this context.
    this.trackedContexts.add(detail);
    logger.debug('[AutomationService] Tool execution complete event received:', detail);

    // One logical delivery per actual invocation. This runs before any await so two duplicate
    // events cannot both pass the context check and insert twice.
    if (!this.claimInvocationDelivery(detail.invocationId)) return;

    const arrivalHref = typeof window !== 'undefined' ? window.location.href : '';
    const originHref = detail.originHref || arrivalHref;
    const originSessionId =
      detail.turnSessionId !== undefined ? detail.turnSessionId : getCurrentConversationSessionId();
    if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
      logger.debug('[AutomationService] Dropping AI Studio Playground result after leaving Playground');
      return;
    }
    if (
      !detail.provenance &&
      detail.originHref &&
      arrivalHref &&
      !isSameConversationContext(detail.originHref, arrivalHref, originSessionId)
    ) {
      logger.debug('[AutomationService] Dropping tool result from abandoned conversation', {
        originHref: detail.originHref,
        currentHref: arrivalHref,
      });
      return;
    }

    this.pendingInserts.add(detail);
    if (this.isCoalescableTextDetail(detail)) {
      this.pendingTextInserts.add(detail);
    }
    try {
      // Get current automation state from user preferences
      const automationState = await this.getAutomationState();
      
      if (!automationState) {
        logger.debug('[AutomationService] Could not get automation state, skipping automation');
        return;
      }

      // Update automation state on window for render_prescript access
      await this.exposeAutomationStateToWindow();

      if (!(await this.isEffectContextValid(detail, 'execute'))) {
        logger.debug('[AutomationService] Result is outside the current submission context; skipping automation');
        return;
      }

      logger.debug('[AutomationService] Current automation state:', automationState);

      // Handle Auto Execute (always run if enabled, independent of other actions)
      if (automationState.autoExecute) {
        this.handleAutoExecute(detail);
      }

      // Handle Auto Insert and Auto Submit logic
      // Skip auto-insert if skipAutoInsertCheck is true (for manual actions)
      const shouldAutoInsert = automationState.autoInsert && !detail.skipAutoInsertCheck;
      
      if (shouldAutoInsert) {
        const currentHref = typeof window !== 'undefined' ? window.location.href : arrivalHref;
        if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
          logger.debug('[AutomationService] Conversation left AI Studio Playground before auto-insert; dropping result');
          return;
        }
        if (
          !detail.provenance &&
          originHref &&
          currentHref &&
          !isSameConversationContext(originHref, currentHref, originSessionId)
        ) {
          logger.debug('[AutomationService] Conversation changed before auto-insert; dropping result');
          return;
        }

        // Reconcile any active batch against the current URL: migrate first-turn formal ID
        // allocations (/app -> /app/<id>, /app/apps -> /apps/<uuid>, /prompts/new_chat -> /prompts/<id>)
        // while discarding stale state and tool-result chips from a genuinely different conversation.
        this.reconcileActiveBatchForCurrentHref(currentHref);
        if (currentHref) {
          inputChips.migrateFirstTurnToolResultChips(currentHref);
          inputChips.pruneChipsNotForHref(currentHref, ['tool-result']);
        }

        // Only capture a baseline composer snapshot when auto-submit is actually enabled.
        // Saving a snapshot while automation is disabled would leave stale draft state behind
        // and falsely cancel auto-submit on the next turn after automation is re-enabled.
        if (
          automationState.autoSubmit &&
          !this.submitBatchComposerSnapshot &&
          !this.isComposerHeldByUserEdit() &&
          storeRefs.getCurrentAdapterState
        ) {
          const preState = await storeRefs.getCurrentAdapterState();
          if (
            !this.submitBatchComposerSnapshot &&
            preState?.isReady &&
            typeof preState.plugin?.captureComposerSnapshot === 'function'
          ) {
            this.submitBatchComposerSnapshot = preState.plugin.captureComposerSnapshot();
          }
        }

        const insertSuccess = await this.handleAutoInsert(detail, originHref, originSessionId);
        if (insertSuccess) {
          this.markInvocationDelivered(detail.invocationId);
          this.captureInsertedComposer(detail);
        }

        // Only proceed with auto submit if auto insert was successful
        // and auto submit is enabled. Coalesce so a multi-call batch submits once.
        if (insertSuccess && automationState.autoSubmit && (await this.isEffectContextValid(detail, 'submit'))) {
          const adapterState = storeRefs.getCurrentAdapterState
            ? await storeRefs.getCurrentAdapterState()
            : null;
          if (!this.checkAndHandleComposerChange(adapterState?.plugin)) {
            this.scheduleCoalescedSubmit(
              detail,
              automationState.autoSubmitDelay,
              automationState.automationProfile,
            );
          }
        }
      } else {
        logger.debug('[AutomationService] Auto Insert disabled, skipping insert and submit actions');
      }

    } catch (error) {
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    } finally {
      this.pendingInserts.delete(detail);
      if (this.pendingTextInserts.delete(detail) && this.textInsertBatch.length > 0) {
        this.scheduleTextInsertBatchFlush(false);
      }
      // Never leave an orphaned composer snapshot behind when no auto-submit batch is active
      // (e.g. insert failed, autoSubmit was turned off during delay, or context invalidated).
      if (
        this.pendingInserts.size === 0 &&
        this.pendingSubmitTimer === null &&
        this.submitBatchDetails.size === 0 &&
        !this.activeSubmitPromise
      ) {
        this.submitBatchComposerSnapshot = null;
      }
    }
  }

  /**
   * Get current automation state from user preferences store
   */
  private async getAutomationState(): Promise<AutomationState | null> {
    try {
      // Access the user preferences using the store reference
      if (!storeRefs.getUserPreferences) {
        logger.error('[AutomationService] Store access not initialized');
        return null;
      }

      const preferences = await storeRefs.getUserPreferences();
      
      // Extract automation settings from preferences
      return {
        autoInsert: preferences.autoInsert || false,
        autoSubmit: preferences.autoSubmit || false,
        autoExecute: preferences.autoExecute || false,
        autoInsertDelay: preferences.autoInsertDelay || 0,
        autoSubmitDelay: preferences.autoSubmitDelay || 0,
        autoExecuteDelay: preferences.autoExecuteDelay || 0,
        autoDiscovery: preferences.autoDiscovery !== false, // Default true when unset
        automationProfile: normalizeAutomationProfile((preferences as any)?.automationProfile),
      };
    } catch (error) {
      logger.error('[AutomationService] Error getting automation state:', error);
      return null;
    }
  }

  private markContextCancelled(detail: ToolExecutionCompleteDetail): void {
    this.cancelledContexts.add(detail);
    this.activeEffects.delete(detail);
    this.trackedContexts.delete(detail);
  }

  private cancelActiveEffects(effect?: 'insert' | 'submit'): void {
    const affected = new Set<ToolExecutionCompleteDetail>(this.trackedContexts);
    for (const [detail, activeEffect] of Array.from(this.activeEffects.entries())) {
      if (!effect || activeEffect === effect) affected.add(detail);
    }
    for (const detail of affected) this.markContextCancelled(detail);
    if (!effect || effect === 'insert') {
      this.pruneCancelledTextInsertBatch();
    }
    if (!effect || effect === 'submit') {
      this.resetCoalescedSubmitState(true);
    }
    if (this.deferredSubmit) this.cancelDeferredSubmit('automation cancelled');
  }

  /**
   * AI Studio: every automatic effect (queued click, delayed insert, coalesced submit, adapter
   * send/fallback) must still belong to the current submission cycle, be enabled, and still have
   * its own automation flag on. A latched cancellation cannot be undone by a quick re-enable.
   * Other hosts retain their existing behavior.
   */
  private async isEffectContextValid(
    detail: ToolExecutionCompleteDetail,
    effect: 'insert' | 'submit' | 'execute',
  ): Promise<boolean> {
    if (this.cancelledContexts.has(detail)) return false;

    const preferences = await this.getAutomationState();
    if (!preferences) {
      this.markContextCancelled(detail);
      return false;
    }
    const flagOn =
      effect === 'insert'
        ? preferences.autoInsert
        : effect === 'submit'
          ? preferences.autoSubmit
          : true;
    if (!flagOn) {
      this.markContextCancelled(detail);
      return false;
    }

    if (!isAistudioHost()) {
      if (detail.provenance?.host === 'aistudio') {
        this.markContextCancelled(detail);
        return false;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName) {
        const enabledTools = await storeRefs.getEnabledTools?.();
        if (enabledTools && enabledTools.size === 0) {
          const availableTools = await storeRefs.getAvailableToolNames?.();
          if (isLocalMetaTool(detail.functionName, availableTools && availableTools.size > 0 ? availableTools : enabledTools)) {
            this.markContextCancelled(detail);
            return false;
          }
        }
      }
      return true;
    }
    if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
      this.markContextCancelled(detail);
      return false;
    }
    if (!detail.functionName) {
      this.markContextCancelled(detail);
      return false;
    }

    const enabledTools = await storeRefs.getEnabledTools?.();
    if (!enabledTools) {
      this.markContextCancelled(detail);
      return false;
    }
    const availableTools = await storeRefs.getAvailableToolNames?.();
    const advertised = availableTools && availableTools.size > 0 ? availableTools : enabledTools;
    const isMeta = isLocalMetaTool(detail.functionName, advertised);
    if (isMeta) {
      if (enabledTools.size === 0) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }
    if (!enabledTools.has(detail.functionName)) {
      this.markContextCancelled(detail);
      return false;
    }
    return true;
  }

  /** Synchronous variant for adapter polling loops, using the synchronously published state. */
  private isEffectContextValidSync(
    detail: ToolExecutionCompleteDetail,
    effect: 'insert' | 'submit',
  ): boolean {
    if (this.cancelledContexts.has(detail)) return false;

    const state = (window as any).__mcpAutomationState;
    const flagOn = effect === 'submit' ? state?.autoSubmit === true : state?.autoInsert === true;
    if (!flagOn) {
      this.markContextCancelled(detail);
      return false;
    }

    if (!isAistudioHost()) {
      if (detail.provenance?.host === 'aistudio') {
        this.markContextCancelled(detail);
        return false;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName) {
        const enabledTools = (window as any).__mcpToolEnablement as string[] | undefined;
        if (Array.isArray(enabledTools) && enabledTools.length === 0) {
          if (isLocalMetaTool(detail.functionName, getKnownAdvertisedToolNames(enabledTools))) {
            this.markContextCancelled(detail);
            return false;
          }
        }
      }
      return true;
    }
    if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
      this.markContextCancelled(detail);
      return false;
    }
    if (!detail.functionName) {
      this.markContextCancelled(detail);
      return false;
    }

    const enabledTools = (window as any).__mcpToolEnablement as string[] | undefined;
    if (!Array.isArray(enabledTools)) {
      this.markContextCancelled(detail);
      return false;
    }
    const isMeta = isLocalMetaTool(detail.functionName, getKnownAdvertisedToolNames(enabledTools));
    if (isMeta) {
      if (enabledTools.length === 0) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }
    if (!enabledTools.includes(detail.functionName)) {
      this.markContextCancelled(detail);
      return false;
    }
    return true;
  }

  /**
   * Handle Auto Execute functionality
   * Currently just logs the execution, but extensible for future features
   */
  private async handleAutoExecute(detail: ToolExecutionCompleteDetail): Promise<void> {
    const preferences = await storeRefs.getUserPreferences?.();
    const delay = preferences?.autoExecuteDelay || 0;

    if (delay > 0) {
      logger.debug(`Auto Execute: Waiting ${delay} seconds before execution`);
      await bgDelay(delay * 1000);
    }

    logger.debug('[AutomationService] Auto Execute: Tool execution completed', {
      functionName: detail.functionName,
      callId: detail.callId,
      hasResult: !!detail.result,
      isFileAttachment: detail.isFileAttachment,
      fileName: detail.fileName,
      appliedDelay: delay
    });

    // Emit event for potential future integrations
    // eventBus.emit('automation:execute-completed', {
    //   detail,
    //   timestamp: Date.now()
    // });
  }

  private isCoalescableTextDetail(detail: ToolExecutionCompleteDetail): boolean {
    return (
      !detail.skipAutoInsertCheck &&
      !detail.isFileAttachment &&
      typeof detail.result === 'string' &&
      detail.result.length > 0
    );
  }

  private getSiblingExecutionCounts(): {
    execPending: number;
    autoExecScheduled: number;
    readOnlyExecPending: number;
  } {
    if (typeof window === 'undefined') {
      return { execPending: 0, autoExecScheduled: 0, readOnlyExecPending: 0 };
    }
    const win = window as any;
    return {
      execPending: Number(win.__mcpExecPending || 0),
      autoExecScheduled: Number(win.__mcpAutoExecScheduled || 0),
      readOnlyExecPending: Number(win.__mcpReadOnlyExecPending || 0),
    };
  }

  private cancelTextInsertBatchTimer(): void {
    if (this.textInsertBatchTimer !== null) {
      this.textInsertBatchTimer();
      this.textInsertBatchTimer = null;
    }
  }

  private clearTextInsertBatch(): void {
    this.cancelTextInsertBatchTimer();
    this.textInsertBatchStartedAt = 0;
    const pending = this.textInsertBatch;
    this.textInsertBatch = [];
    for (const item of pending) {
      item.resolve(false);
    }
    this.pendingTextInserts.clear();
  }

  private pruneCancelledTextInsertBatch(): void {
    if (this.textInsertBatch.length === 0) return;
    const remaining: BufferedTextInsertItem[] = [];
    for (const item of this.textInsertBatch) {
      if (this.cancelledContexts.has(item.detail)) {
        item.resolve(false);
      } else {
        remaining.push(item);
      }
    }
    this.textInsertBatch = remaining;
    if (this.textInsertBatch.length === 0) {
      this.cancelTextInsertBatchTimer();
      this.textInsertBatchStartedAt = 0;
    }
  }

  private scheduleTextInsertBatchFlush(fromTimerFire = false): void {
    if (this.textInsertBatch.length === 0) {
      this.cancelTextInsertBatchTimer();
      this.textInsertBatchStartedAt = 0;
      return;
    }

    const { execPending, autoExecScheduled, readOnlyExecPending } = this.getSiblingExecutionCounts();
    const elapsedMs = this.textInsertBatchStartedAt > 0 ? nowMs() - this.textInsertBatchStartedAt : 0;
    const waitMs = computeTextInsertCoalesceDelayMs({
      execPending,
      autoExecScheduled,
      readOnlyExecPending,
      otherPendingTextInserts: this.pendingTextInserts.size,
      elapsedMs,
      fromTimerFire,
    });

    this.cancelTextInsertBatchTimer();
    if (waitMs <= 0) {
      void this.flushTextInsertBatch();
      return;
    }

    this.textInsertBatchTimer = bgSetTimeout(() => {
      this.textInsertBatchTimer = null;
      this.scheduleTextInsertBatchFlush(true);
    }, waitMs);
  }

  private enqueueTextInsertBatch(
    detail: ToolExecutionCompleteDetail,
    originHref: string,
    originSessionId: number | null,
    insertStartedAt: number,
  ): Promise<boolean> {
    this.pendingTextInserts.delete(detail);
    return new Promise<boolean>(resolve => {
      if (this.textInsertBatch.length === 0) {
        this.textInsertBatchStartedAt = nowMs();
      }
      this.textInsertBatch.push({
        detail,
        originHref,
        originSessionId,
        insertStartedAt,
        resolve,
      });
      this.scheduleTextInsertBatchFlush(false);
    });
  }

  private flushTextInsertBatch(): Promise<void> {
    this.cancelTextInsertBatchTimer();
    const next = this.activeTextInsertFlush
      .catch(() => undefined)
      .then(() => this.drainTextInsertBatch());
    this.activeTextInsertFlush = next;
    return next;
  }

  private async drainTextInsertBatch(): Promise<void> {
    this.cancelTextInsertBatchTimer();
    const batch = this.textInsertBatch;
    if (batch.length === 0) {
      this.textInsertBatchStartedAt = 0;
      return;
    }
    this.textInsertBatch = [];
    this.textInsertBatchStartedAt = 0;

    const resolveAll = (items: BufferedTextInsertItem[], value: boolean): void => {
      for (const item of items) {
        item.resolve(value);
      }
    };

    try {
      await withBackgroundTaskLock('mcp-auto-submit', async () => {
        const currentPreferences = await this.getAutomationState();
        if (!currentPreferences?.autoInsert) {
          logger.debug('[AutomationService] Auto insert batch cancelled: setting was turned off');
          resolveAll(batch, false);
          return;
        }

        // Revalidate every buffered item individually while preserving exact arrival order.
        const validItems: BufferedTextInsertItem[] = [];
        for (const item of batch) {
          const { detail, originHref, originSessionId } = item;
          if (detail.skipAutoInsertCheck || !detail.result) {
            item.resolve(false);
            continue;
          }
          if (!(await this.isEffectContextValid(detail, 'insert'))) {
            const leftHref = typeof window !== 'undefined' ? window.location.href : '';
            if (
              detail.originHref &&
              leftHref &&
              !isSameConversationContext(detail.originHref, leftHref, originSessionId)
            ) {
              inputChips.pruneChipsNotForHref(leftHref, ['tool-result']);
            }
            logger.debug('[AutomationService] Auto insert item cancelled: context is no longer current');
            item.resolve(false);
            continue;
          }
          const nowHref = typeof window !== 'undefined' ? window.location.href : '';
          if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
            logger.debug('[AutomationService] Auto insert item cancelled: left AI Studio Playground');
            item.resolve(false);
            continue;
          }
          if (
            !detail.provenance &&
            originHref &&
            nowHref &&
            !isSameConversationContext(originHref, nowHref, originSessionId)
          ) {
            logger.debug('[AutomationService] Auto insert item cancelled: conversation changed before insertion');
            item.resolve(false);
            continue;
          }
          if (nowHref) {
            this.migrateBatchForFirstTurnId(nowHref);
          }
          validItems.push(item);
        }

        if (validItems.length === 0) {
          return;
        }

        if (!storeRefs.getCurrentAdapterState) {
          logger.error('[AutomationService] Adapter store access not initialized');
          resolveAll(validItems, false);
          return;
        }

        const { plugin: activePlugin, insertText, isReady } = await storeRefs.getCurrentAdapterState();
        if (!isReady || !activePlugin || !insertText) {
          logger.warn('[AutomationService] No active adapter available for auto insert');
          resolveAll(validItems, false);
          return;
        }

        const combinedResults = validItems.map(item => item.detail.result!).join('\n\n');
        logger.debug('[AutomationService] Auto inserting text result batch', {
          adapter: activePlugin.name,
          itemCount: validItems.length,
          totalLength: combinedResults.length,
        });

        try {
          const beforeWrite =
            typeof activePlugin.captureComposerSnapshot === 'function'
              ? activePlugin.captureComposerSnapshot()
              : null;
          const cleanBeforeWrite =
            !this.submitBatchComposerSnapshot ||
            typeof activePlugin.getComposerChange !== 'function' ||
            activePlugin.getComposerChange(this.submitBatchComposerSnapshot) === null;

          const success = await insertText(combinedResults, { source: 'tool-result' });

          if (success) {
            const afterWrite =
              typeof activePlugin.captureComposerSnapshot === 'function'
                ? activePlugin.captureComposerSnapshot()
                : null;
            if (
              currentPreferences.autoSubmit &&
              !this.submitBatchComposerSnapshot &&
              !this.isComposerHeldByUserEdit()
            ) {
              this.submitBatchComposerSnapshot = afterWrite;
            } else if (
              currentPreferences.autoSubmit &&
              cleanBeforeWrite &&
              beforeWrite &&
              afterWrite &&
              afterWrite.input === beforeWrite.input &&
              afterWrite.href === beforeWrite.href &&
              afterWrite.draft !== beforeWrite.draft
            ) {
              // Raw insert fallback wrote directly into the editor; adopt only our own write.
              this.submitBatchComposerSnapshot = afterWrite;
            }

            // AI Studio chip capture emits one event for the combined payload; expand it into
            // per-invocation entries so each item's captureInsertedComposer() adopts cleanly.
            if (isAistudioHost() && validItems.length > 1) {
              const normalizedCombined = this.normalizeDraft(combinedResults);
              const combinedChipIdx = this.pendingChipCaptures.findIndex(
                entry => this.normalizeDraft(entry.text) === normalizedCombined,
              );
              if (combinedChipIdx >= 0) {
                const combinedChip = this.pendingChipCaptures.splice(combinedChipIdx, 1)[0];
                for (const item of validItems) {
                  if (item.detail.result) {
                    this.pendingChipCaptures.push({
                      element: combinedChip.element,
                      text: item.detail.result,
                    });
                  }
                }
                const maxPendingChips = Math.max(20, validItems.length);
                while (this.pendingChipCaptures.length > maxPendingChips) {
                  this.pendingChipCaptures.shift();
                }
              }
            }

            const finishedAt = nowMs();
            for (const item of validItems) {
              try {
                void recordMcpLatencyMetric({
                  ts: Date.now(),
                  toolName: item.detail.functionName || 'unknown',
                  insertMs: Math.max(0, Math.round(finishedAt - item.insertStartedAt)),
                });
              } catch {
                // best-effort latency telemetry
              }
            }

            logger.debug('[AutomationService] Text inserted successfully via auto insert', {
              itemCount: validItems.length,
            });
            resolveAll(validItems, true);
          } else {
            logger.warn('[AutomationService] Text insertion failed');
            resolveAll(validItems, false);
          }
        } catch (insertError) {
          logger.error('[AutomationService] Error calling insertText method:', insertError);
          logger.error('[AutomationService] insertText context info:', {
            hasInsertText: !!insertText,
            insertTextType: typeof insertText,
            activePluginName: activePlugin?.name,
            batchSize: validItems.length,
          });
          resolveAll(validItems, false);
        }
      });
    } catch (error) {
      logger.error('[AutomationService] Error during batched auto insert:', error);
      resolveAll(batch, false);
    }
  }

  /**
   * Handle Auto Insert functionality
   * Inserts text or attaches files based on the execution result
   */
  private async handleAutoInsert(
    detail: ToolExecutionCompleteDetail,
    originHref = '',
    originSessionId: number | null = null,
  ): Promise<boolean> {
    this.activeEffects.set(detail, 'insert');
    const insertStartedAt = nowMs();
    try {
      return await withBackgroundTaskLock('mcp-auto-submit', async () => {
    const preferences = await storeRefs.getUserPreferences?.();
    const delay = preferences?.autoInsertDelay || 0;

    if (delay <= 0 && this.isCoalescableTextDetail(detail)) {
      return await this.enqueueTextInsertBatch(detail, originHref, originSessionId, insertStartedAt);
    }
    if (this.pendingTextInserts.delete(detail) && this.textInsertBatch.length > 0) {
      this.scheduleTextInsertBatchFlush(false);
    }
    if (delay <= 0 && this.textInsertBatch.length > 0) {
      await this.flushTextInsertBatch();
    }

    if (delay > 0) {
      logger.debug(`Auto Insert: Waiting ${delay} seconds before insertion`);
      await bgDelay(delay * 1000);
    }

    // Revalidate after the delay: the turn may have gone, the tool disabled, or the chat changed.
    const currentPreferences = await this.getAutomationState();
    if (!currentPreferences?.autoInsert) {
      logger.debug('[AutomationService] Auto insert cancelled: setting was turned off');
      return false;
    }
    if (!(await this.isEffectContextValid(detail, 'insert'))) {
      // A cancelled insert caused by leaving the conversation must not leave its tool-result
      // chips in the destination composer: the next send there would flush the stale payload.
      const leftHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && leftHref && !isSameConversationContext(detail.originHref, leftHref, originSessionId)) {
        inputChips.pruneChipsNotForHref(leftHref, ['tool-result']);
      }
      logger.debug('[AutomationService] Auto insert cancelled: context is no longer current');
      return false;
    }
    const nowHref = typeof window !== 'undefined' ? window.location.href : '';
    if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
      logger.debug('[AutomationService] Auto insert cancelled: left AI Studio Playground');
      return false;
    }
    if (!detail.provenance && originHref && nowHref && !isSameConversationContext(originHref, nowHref, originSessionId)) {
      logger.debug('[AutomationService] Auto insert cancelled: conversation changed before insertion');
      return false;
    }
    if (nowHref) {
      this.migrateBatchForFirstTurnId(nowHref);
    }

    logger.debug('[AutomationService] Handling auto insert', { appliedDelay: delay });

    // Additional safety check: Don't auto-insert if skipAutoInsertCheck is true
    if (detail.skipAutoInsertCheck) {
      logger.debug('[AutomationService] Skipping auto insert due to skipAutoInsertCheck flag');
      return false;
    }

    try {
      // Get current adapter from the adapter hook
      if (!storeRefs.getCurrentAdapterState) {
        logger.error('[AutomationService] Adapter store access not initialized');
        return false;
      }

      const { plugin: activePlugin, insertText, attachFile, isReady } = await storeRefs.getCurrentAdapterState();

      if (!isReady || !activePlugin) {
        logger.warn('[AutomationService] No active adapter available for auto insert');
        return false;
      }

      logger.debug('[AutomationService] Using adapter for auto insert:', activePlugin.name);

      // Handle file attachment
      if (detail.isFileAttachment && detail.file && attachFile) {
        logger.debug('[AutomationService] Auto inserting file:', detail.file.name);
        
        try {
          const success = await attachFile(detail.file);
          
          if (success) {
            logger.debug('[AutomationService] File attached successfully via auto insert');
            try {
              void recordMcpLatencyMetric({
                ts: Date.now(),
                toolName: detail.functionName || 'file_attachment',
                insertMs: Math.max(0, Math.round(nowMs() - insertStartedAt)),
              });
            } catch {
              // best-effort latency telemetry
            }
            
            // Optionally insert confirmation text if provided
            if (detail.confirmationText && insertText) {
              logger.debug('[AutomationService] Inserting file confirmation text');
              // Small delay to ensure file attachment is processed (background-safe)
              bgSetTimeout(() => {
                void withBackgroundTaskLock('mcp-auto-submit', async () => {
                  try {
                    const currentPreferences = await this.getAutomationState();
                    if (!currentPreferences?.autoInsert) return;
                    if (!(await this.isEffectContextValid(detail, 'insert'))) return;
                    await insertText(detail.confirmationText!, { source: 'tool-result' });
                  } catch (error) {
                    logger.error('[AutomationService] Error inserting confirmation text:', error);
                  }
                });
              }, 100);
            }
            
            return true;
          } else {
            logger.warn('[AutomationService] File attachment failed');
            return false;
          }
        } catch (attachError) {
          logger.error('[AutomationService] Error calling attachFile method:', attachError);
          logger.error('[AutomationService] attachFile context info:', {
            hasAttachFile: !!attachFile,
            attachFileType: typeof attachFile,
            activePluginName: activePlugin?.name,
            fileName: detail.file?.name
          });
          return false;
        }
      }
      
      // Handle text insertion
      else if (detail.result && insertText) {
        logger.debug('[AutomationService] Auto inserting text result');
        
        try {
          const beforeWrite = typeof activePlugin.captureComposerSnapshot === 'function'
            ? activePlugin.captureComposerSnapshot()
            : null;
          const cleanBeforeWrite = !this.submitBatchComposerSnapshot
            || typeof activePlugin.getComposerChange !== 'function'
            || activePlugin.getComposerChange(this.submitBatchComposerSnapshot) === null;
          const success = await insertText(detail.result, { source: 'tool-result' });
          
          if (success) {
            const afterWrite = typeof activePlugin.captureComposerSnapshot === 'function'
              ? activePlugin.captureComposerSnapshot()
              : null;
            if (currentPreferences.autoSubmit && !this.submitBatchComposerSnapshot && !this.isComposerHeldByUserEdit()) {
              this.submitBatchComposerSnapshot = afterWrite;
            } else if (
              currentPreferences.autoSubmit &&
              cleanBeforeWrite &&
              beforeWrite &&
              afterWrite &&
              afterWrite.input === beforeWrite.input &&
              afterWrite.href === beforeWrite.href &&
              afterWrite.draft !== beforeWrite.draft
            ) {
              // Raw insert fallback wrote directly into the editor; adopt only our own write.
              this.submitBatchComposerSnapshot = afterWrite;
            }
            logger.debug('[AutomationService] Text inserted successfully via auto insert');
            try {
              void recordMcpLatencyMetric({
                ts: Date.now(),
                toolName: detail.functionName || 'unknown',
                insertMs: Math.max(0, Math.round(nowMs() - insertStartedAt)),
              });
            } catch {
              // best-effort latency telemetry
            }
            return true;
          } else {
            logger.warn('[AutomationService] Text insertion failed');
            return false;
          }
        } catch (insertError) {
          logger.error('[AutomationService] Error calling insertText method:', insertError);
          logger.error('[AutomationService] insertText context info:', {
            hasInsertText: !!insertText,
            insertTextType: typeof insertText,
            activePluginName: activePlugin?.name
          });
          return false;
        }
      }
      
      // No valid insertion method found
      else {
        logger.warn('[AutomationService] No valid insertion method found for auto insert', {
          hasResult: !!detail.result,
          isFileAttachment: detail.isFileAttachment,
          hasFile: !!detail.file,
          hasInsertText: !!insertText,
          hasAttachFile: !!attachFile
        });
        return false;
      }

    } catch (error) {
      logger.error('[AutomationService] Error during auto insert:', error);
      return false;
    }
      });
    } finally {
      this.activeEffects.delete(detail);
    }
  }

  /**
   * Coalesce auto-submit across a batch of tool results. Each result resets a
   * quiet-period timer; the submit fires only once nothing is still running,
   * queued, or streaming — so a message with several function calls produces a
   * single reply containing every <function_result> block.
   *
   * A page can carry old `.function-loading` cards whose completion transition was
   * missed. Those cards must not hold a later batch hostage, but a card that is
   * genuinely streaming now must still defer. Distinguish them with the renderer's
   * own batch/activity metadata rather than age-based guesswork:
   *  - the current result panel identifies its exact card (data-call-id -> data-block-id);
   *    sibling segments sharing a source need their own current-stream evidence;
   *  - a loading block is current while its renderer monitor still owns an attached, incomplete
   *    source (a paused token gap is fine), or it was created/updated during this batch;
   *  - pre-existing, abruptly-ended and completed blocks are historical/abandoned.
   */
  private resetCoalescedSubmitState(bumpGeneration = true): void {
    if (bumpGeneration) {
      this.submitBatchGeneration++;
    }
    if (this.pendingSubmitTimer !== null) {
      this.pendingSubmitTimer();
      this.pendingSubmitTimer = null;
    }
    this.submitDeferStart = 0;
    this.submitBatchCardIds.clear();
    this.submitBatchDetails.clear();
    this.submitBatchComposerSnapshot = null;
    this.submitBatchOriginHref = null;
    this.submitBatchSessionId = null;
    this.submitBatchStartedOnPlayground = false;
  }

  private migrateBatchForFirstTurnId(currentHref: string): void {
    if (!currentHref) return;
    if (this.submitBatchComposerSnapshot && isFirstTurnIdMigration(this.submitBatchComposerSnapshot.href, currentHref)) {
      inputChips.migrateChipsHref(this.submitBatchComposerSnapshot.href, currentHref, ['tool-result']);
      this.submitBatchComposerSnapshot = { ...this.submitBatchComposerSnapshot, href: currentHref };
    }
    if (this.submitBatchOriginHref && isFirstTurnIdMigration(this.submitBatchOriginHref, currentHref)) {
      inputChips.migrateChipsHref(this.submitBatchOriginHref, currentHref, ['tool-result']);
      this.submitBatchOriginHref = currentHref;
    }
  }

  private isBatchInSameConversation(currentHref: string): boolean {
    if (!currentHref) return true;
    if (this.submitBatchDetails.size === 0 && !this.submitBatchOriginHref && !this.submitBatchComposerSnapshot) {
      return true;
    }
    this.migrateBatchForFirstTurnId(currentHref);
    const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
    if (this.submitBatchStartedOnPlayground) {
      if (!isAistudioHost()) return false;
      const sample = this.submitBatchDetails.values().next().value as ToolExecutionCompleteDetail | undefined;
      if (sample && !isAistudioDeliveryAuthorized(sample.provenance, sample.invocationId, sample.callId)) {
        return false;
      }
      return !batchHref || isSameConversationContext(batchHref, currentHref, this.submitBatchSessionId);
    }
    if (isAistudioHost()) return false;
    return !batchHref || isSameConversationContext(batchHref, currentHref, this.submitBatchSessionId);
  }

  private reconcileActiveBatchForCurrentHref(currentHref: string): void {
    if (!currentHref) return;
    if (!this.isBatchInSameConversation(currentHref)) {
      const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
      if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
      this.resetCoalescedSubmitState(true);
    }
  }

  private isComposerHeldByUserEdit(): boolean {
    if (!this.abortedEditedComposer) return false;
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    const { href, input, sessionId } = this.abortedEditedComposer;
    if (!input.isConnected) {
      this.abortedEditedComposer = null;
      return false;
    }
    if (currentHref !== href) {
      if (isFirstTurnIdMigration(href, currentHref)) {
        this.abortedEditedComposer.href = currentHref;
      } else {
        this.abortedEditedComposer = null;
        return false;
      }
    }
    if (!isSameConversationContext(this.abortedEditedComposer.href, currentHref, sessionId)) {
      this.abortedEditedComposer = null;
      return false;
    }
    const currentDraft = this.composerValue(input).replace(/\s+/g, ' ').trim();
    if (!currentDraft) {
      this.abortedEditedComposer = null;
      return false;
    }
    return true;
  }

  private checkAndHandleComposerChange(
    plugin?: {
      getComposerChange?: (snapshot: ComposerSnapshot) => string | null;
    } | null,
    generation?: number,
  ): boolean {
    if (this.isComposerHeldByUserEdit()) {
      if (generation === undefined || generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: composer holds user-edited draft');
        this.resetCoalescedSubmitState(true);
      }
      return true;
    }
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    if (currentHref && !this.isBatchInSameConversation(currentHref)) {
      const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
      if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
      if (generation === undefined || generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: conversation changed while waiting (navigation)');
        this.resetCoalescedSubmitState(true);
      }
      return true;
    }
    if (!this.submitBatchComposerSnapshot || typeof plugin?.getComposerChange !== 'function') {
      return false;
    }
    const change = plugin.getComposerChange(this.submitBatchComposerSnapshot);
    if (!change) return false;

    const snapshot = this.submitBatchComposerSnapshot;
    if (change === 'navigation') {
      // Discard tool-result chips captured in the abandoned conversation so they cannot be
      // flushed alongside a subsequent conversation's tool results or manual send.
      inputChips.pruneChipsForHref(snapshot.href, ['tool-result']);
    } else if (change === 'draft text changed' && snapshot.input.isConnected) {
      const currentDraft = this.composerValue(snapshot.input).replace(/\s+/g, ' ').trim();
      if (currentDraft) {
        this.abortedEditedComposer = {
          href: typeof window !== 'undefined' ? window.location.href : snapshot.href,
          input: snapshot.input,
          sessionId: this.submitBatchSessionId ?? getCurrentConversationSessionId(),
        };
      }
    }
    if (generation === undefined || generation === this.submitBatchGeneration) {
      logger.debug(`[AutomationService] Auto submit cancelled: composer changed while waiting (${change})`);
      this.resetCoalescedSubmitState(true);
    }
    return true;
  }

  private isSubmitDeferredTooLong(): boolean {
    return this.submitDeferStart > 0 && Date.now() - this.submitDeferStart > 60000;
  }

  private isAdapterGenerating(plugin?: { isGenerating?: () => boolean } | null): boolean {
    if (typeof plugin?.isGenerating === 'function') {
      try {
        return plugin.isGenerating();
      } catch (error) {
        logger.debug('[AutomationService] Adapter isGenerating() check failed:', error);
      }
    }
    return false;
  }

  private hasPendingResults(): boolean {
    // Expected-vs-done: a card is "done" once its result body is rendered.
    // Only count a panel toward "expected" if its block actually ENTERED execution
    // (exec-running/success/error or a *current* loading block). A deduped, never-run
    // card renders a panel that stays empty forever and carries none of those
    // classes; stale loading cards are filtered the same way. Historical cards with
    // bodies still count on both sides and cancel out, so no-skip is preserved.
    const panels = document.querySelectorAll('.function-results-panel[data-call-id]');
    let expected = 0;
    let done = 0;
    panels.forEach(p => {
      const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
      const block = p.closest('.function-block');
      const currentLoading = !!block
        && block.classList.contains('function-loading')
        && this.isLoadingBlockCurrent(block);
      const active = !!block && (
        block.classList.contains('exec-running') ||
        block.classList.contains('exec-success') ||
        block.classList.contains('exec-error')
      );
      if (hasBody) done++;
      if (active || currentLoading || hasBody) expected++; // || hasBody keeps done <= expected invariant
    });
    return done < expected;
  }

  private getSubmitBatchBusyReasons(plugin?: { isGenerating?: () => boolean } | null): {
    running: boolean;
    pending: boolean;
    scheduled: boolean;
    inserting: boolean;
    activeToolWork: boolean;
    streaming: boolean;
    resultsPending: boolean;
    generating: boolean;
    busy: boolean;
  } {
    const running = !!document.querySelector('.function-block.exec-running');
    const pending = ((window as any).__mcpExecPending || 0) > 0;
    const scheduled = ((window as any).__mcpAutoExecScheduled || 0) > 0;
    const inserting = this.pendingInserts.size > 0;
    const activeToolWork = running || pending || scheduled || inserting;
    // Only loading blocks with positive current-lifecycle evidence count. Historical/abandoned
    // loaders (pre-existing, abruptly ended, completed, or no live incomplete source) are ignored.
    const streaming = this.hasCurrentLoadingBlocks();
    const resultsPending = this.hasPendingResults();
    const generating = this.isAdapterGenerating(plugin);
    return {
      running,
      pending,
      scheduled,
      inserting,
      activeToolWork,
      streaming,
      resultsPending,
      generating,
      busy: activeToolWork || streaming || resultsPending || generating,
    };
  }

  private rescheduleCoalescedCheck(
    detail: ToolExecutionCompleteDetail,
    generation: number,
    autoSubmitDelay?: number,
    automationProfile?: AutomationProfileValue,
  ): void {
    if (generation !== this.submitBatchGeneration) return;
    if (this.pendingSubmitTimer !== null) {
      this.pendingSubmitTimer();
      this.pendingSubmitTimer = null;
    }
    const windowState = typeof window !== 'undefined' ? (window as any).__mcpAutomationState : undefined;
    const delayMs = computeRescheduleCheckDelayMs(
      autoSubmitDelay ?? windowState?.autoSubmitDelay,
      automationProfile ?? windowState?.automationProfile,
    );
    this.pendingSubmitTimer = bgSetTimeout(() => {
      void this.runCoalescedSubmitCheck(detail, generation);
    }, delayMs);
  }

  private async runCoalescedSubmitCheck(detail: ToolExecutionCompleteDetail, generation: number): Promise<void> {
    if (generation !== this.submitBatchGeneration) return;
    this.pendingSubmitTimer = null;

    await withBackgroundTaskLock('mcp-auto-submit', async () => {
      const currentPreferences = await this.getAutomationState();
      if (generation !== this.submitBatchGeneration) return;
      if (!currentPreferences?.autoSubmit) {
        logger.debug('[AutomationService] Auto submit cancelled: setting was turned off');
        this.resetCoalescedSubmitState(true);
        return;
      }
      if (!(await this.isEffectContextValid(detail, 'submit'))) {
        if (generation === this.submitBatchGeneration) {
          logger.debug('[AutomationService] Auto submit cancelled: context is no longer current');
          this.resetCoalescedSubmitState(true);
        }
        return;
      }
      if (generation !== this.submitBatchGeneration) return;

      const adapterState = storeRefs.getCurrentAdapterState
        ? await storeRefs.getCurrentAdapterState()
        : null;
      if (generation !== this.submitBatchGeneration) return;
      if (this.checkAndHandleComposerChange(adapterState?.plugin, generation)) return;

      const busyState = this.getSubmitBatchBusyReasons(adapterState?.plugin);
      // ponytail: hard cap so a stuck spinner / un-run manual card can't hold the reply hostage.
      // Active tool execution/scheduling/insertion is real in-flight work and must never be
      // bypassed by the 60s cap (which only breaks out of stuck passive UI indicators).
      const deferredTooLong = this.isSubmitDeferredTooLong();

      if (busyState.activeToolWork || (busyState.busy && !deferredTooLong)) {
        this.rescheduleCoalescedCheck(
          detail,
          generation,
          currentPreferences.autoSubmitDelay,
          currentPreferences.automationProfile,
        );
        return;
      }

      const batchDetails = Array.from(this.submitBatchDetails);
      void this.handleAutoSubmit(detail, batchDetails, generation, deferredTooLong);
    });
  }

  private scheduleCoalescedSubmit(
    detail: ToolExecutionCompleteDetail,
    autoSubmitDelay: number,
    automationProfile?: AutomationProfileValue,
  ): void {
    const generation = ++this.submitBatchGeneration;
    if (this.pendingSubmitTimer !== null) {
      this.pendingSubmitTimer();
      this.pendingSubmitTimer = null;
    }
    if (this.submitDeferStart === 0) {
      // First result of a new batch — start the hard-cap clock.
      this.submitDeferStart = Date.now();
      this.submitBatchCardIds.clear();
      this.submitBatchDetails.clear();
      this.submitBatchOriginHref = typeof window !== 'undefined' ? window.location.href : null;
      this.submitBatchSessionId = getCurrentConversationSessionId();
      this.submitBatchStartedOnPlayground = isAistudioHost();
    }
    this.submitBatchDetails.add(detail);

    // Anchor the batch to the exact card that produced this result. The callId is supplied by
    // the renderer event; source-level identity is used separately for stream monitoring.
    const resultCardId = this.findCardIdForCall(detail.callId);
    if (resultCardId) this.submitBatchCardIds.add(resultCardId);

    const windowState = typeof window !== 'undefined' ? (window as any).__mcpAutomationState : undefined;
    const baseDelay = computeCoalescedBaseDelayMs(
      autoSubmitDelay,
      automationProfile ?? windowState?.automationProfile,
    );
    this.pendingSubmitTimer = bgSetTimeout(() => {
      void this.runCoalescedSubmitCheck(detail, generation);
    }, baseDelay);
  }

  /** Base renderer block id for a card/segment id (`block-s1` -> `block`). */
  private getBlockBaseId(block: Element | null): string | null {
    const rawId = block?.getAttribute('data-block-id');
    return rawId ? rawId.replace(/-s\d+$/, '') : null;
  }

  /** Renderer block ids are `block-<createdAtMs>-<random>`; other ids have no creation time. */
  private getBlockCreatedAt(baseId: string): number | null {
    const match = /^block-(\d{10,})-/.exec(baseId);
    if (!match) return null;
    const createdAt = Number(match[1]);
    return Number.isFinite(createdAt) ? createdAt : null;
  }

  /** Exact renderer card that owns the result panel for this call. */
  private findCardIdForCall(callId?: string): string | null {
    if (!callId) return null;
    const panels = document.querySelectorAll<HTMLElement>('.function-results-panel[data-call-id]');
    for (const panel of Array.from(panels)) {
      if (panel.getAttribute('data-call-id') === callId) {
        return panel.closest('.function-block')?.getAttribute('data-block-id') ?? null;
      }
    }
    return null;
  }

  /**
   * True when a loading block is current work for this batch.
   * Current is established positively: batch membership, creation during this batch, a live
   * renderer monitor on an attached incomplete source, or activity after the batch began.
   * A paused stream (its timestamp can predate the first result) remains current as long as the
   * renderer still owns a live, incomplete source for it. Historical/abandoned cards are excluded
   * by their own markers (pre-existing, abruptly ended, completed) rather than by idle time.
   */
  private isLoadingBlockCurrent(block: Element): boolean {
    // A block that already completed (result body or success/error status) is not current work even
    // if a stale loading class was left behind by a remount. Genuinely incomplete sources have no
    // result body and still follow the positive-evidence checks below.
    if (block.classList.contains('exec-success') || block.classList.contains('exec-error')) return false;
    if (block.querySelector('.function-result-success, .function-result-error')) return false;

    const baseId = this.getBlockBaseId(block);
    if (!baseId) return true;
    if (this.submitBatchCardIds.has(block.getAttribute('data-block-id') ?? '')) return true;

    // A block created during this batch is current work even before the observer records activity.
    const createdAt = this.getBlockCreatedAt(baseId);
    if (createdAt !== null && createdAt >= this.submitDeferStart) return true;

    if (this.hasLiveMonitoredIncompleteSource(baseId)) return true;

    if (preExistingIncompleteBlocks.has(baseId)) return false;
    if (abruptlyEndedStreams.has(baseId)) return false;
    if (completedStreams.has(baseId)) return false;

    // Activity after this batch began is positive current evidence. Absence of recent activity is
    // not proof of abandonment (the paused-stream case above), so it is never used negatively.
    const lastUpdated = streamingLastUpdated.get(baseId);
    return lastUpdated !== undefined && lastUpdated >= this.submitDeferStart;
  }

  /**
   * Positive current-stream evidence from the renderer lifecycle: the monitor exists for this
   * block, its source is still attached, the source still has unclosed call markup, and the
   * renderer has not marked the block completed or abruptly ended.
   */
  private hasLiveMonitoredIncompleteSource(baseId: string): boolean {
    if (!streamingObservers.has(baseId)) return false;
    if (completedStreams.has(baseId)) return false;
    if (abruptlyEndedStreams.has(baseId)) return false;
    if (!streamingLastUpdated.has(baseId)) return false;
    const source = this.findMonitoredSource(baseId);
    if (!source || !source.isConnected) return false;
    return this.isStreamMarkupIncomplete(source);
  }

  /** Source node the renderer's monitorNode attached to this block (attribute it owns). */
  private findMonitoredSource(baseId: string): HTMLElement | null {
    const monitored = document.querySelectorAll<HTMLElement>('[data-monitored-node]');
    for (const node of Array.from(monitored)) {
      if (node.getAttribute('data-monitored-node') === baseId) return node;
    }
    return null;
  }

  /** True while the source still carries unclosed function-call markup (XML, JSONL, or compact JSON stream). */
  private isStreamMarkupIncomplete(source: HTMLElement): boolean {
    const domText = source.textContent ?? '';
    const parent = source.parentElement;
    const ucsCode =
      parent?.tagName === 'UCS-CODE-BLOCK'
        ? (parent as HTMLElement & { code?: unknown }).code
        : undefined;
    const text = typeof ucsCode === 'string' && ucsCode.length > domText.length ? ucsCode : domText;
    if (!text) return false;
    const openFunctionCalls = text.includes('<function_calls>') && !text.includes('</function_calls>');
    const openInvoke = text.includes('<invoke') && !text.includes('</invoke>');
    const parameterOpens = (text.match(/<parameter[^>]*>/g) || []).length;
    const parameterCloses = (text.match(/<\/parameter>/g) || []).length;
    const jsonStarts = (text.match(/function_call_start/g) || []).length;
    const jsonEnds = (text.match(/function_call_end/g) || []).length;
    const hasCompactCalls = /"(?:tool|call)"\s*:/.test(text);
    const incompleteCompact = hasCompactCalls && !hasCleanlyClosedMarkup(text);
    return (
      openFunctionCalls ||
      openInvoke ||
      parameterOpens > parameterCloses ||
      jsonStarts > jsonEnds ||
      incompleteCompact
    );
  }

  private hasCurrentLoadingBlocks(): boolean {
    const loadingBlocks = document.querySelectorAll<HTMLElement>('.function-block.function-loading');
    return Array.from(loadingBlocks).some(block => this.isLoadingBlockCurrent(block));
  }

  /**
   * Handle Auto Submit functionality
   * Submits the current form after auto insertion
   */
  private async handleAutoSubmit(
    detail: ToolExecutionCompleteDetail,
    batchDetails: ToolExecutionCompleteDetail[] = [],
    generation: number = this.submitBatchGeneration,
    deferredTooLong = false,
  ): Promise<boolean> {
    if (generation !== this.submitBatchGeneration) {
      logger.debug('[AutomationService] Auto submit preempted before start');
      return false;
    }
    this.activeEffects.set(detail, 'submit');
    const submitStartedAt = nowMs();
    try {
      return await withBackgroundTaskLock('mcp-auto-submit', async () => {
    if (!(await this.isEffectContextValid(detail, 'submit'))) {
      if (generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: context is no longer current');
        this.resetCoalescedSubmitState(true);
      }
      return false;
    }
    if (generation !== this.submitBatchGeneration) return false;

    const currentPreferences = await this.getAutomationState();
    if (generation !== this.submitBatchGeneration) return false;
    if (!currentPreferences?.autoSubmit) {
      logger.debug('[AutomationService] Auto submit cancelled: setting was turned off');
      this.resetCoalescedSubmitState(true);
      return false;
    }

    // Coalesced scheduler waited baseDelay before calling this stage; apply profile-aware settle delay.
    const settleDelayMs = computeAutoSubmitSettleDelayMs(
      currentPreferences?.autoSubmitDelay,
      (currentPreferences as any)?.automationProfile,
    );
    logger.debug('[AutomationService] Handling auto submit', {
      settleDelayMs,
      automationProfile: currentPreferences?.automationProfile,
    });

    try {
      // Get current adapter from the adapter hook
      if (!storeRefs.getCurrentAdapterState) {
        logger.error('[AutomationService] Adapter store access not initialized');
        if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
        return false;
      }

      const { plugin: activePlugin, submitForm, isReady } = await storeRefs.getCurrentAdapterState();
      if (generation !== this.submitBatchGeneration) return false;

      if (!isReady || !activePlugin || !submitForm) {
        logger.warn('[AutomationService] No active adapter or submit capability available for auto submit');
        this.resetCoalescedSubmitState(true);
        return false;
      }
      if (this.checkAndHandleComposerChange(activePlugin, generation)) return false;

      logger.debug('[AutomationService] Using adapter for auto submit:', activePlugin.name);

      // Add a small delay to ensure any prior insertion/attachment has settled in the UI
      await bgDelay(settleDelayMs);
      if (generation !== this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit preempted during settle delay');
        return false;
      }

      // Serialize behind any superseded in-flight submitForm so a newer generation never collides
      // with adapter.submitInFlight and causes both old and new submits to exit.
      while (this.activeSubmitPromise) {
        try {
          await this.activeSubmitPromise;
        } catch {
          // Prior submit handles and logs its own errors.
        }
        if (generation !== this.submitBatchGeneration) {
          logger.debug('[AutomationService] Auto submit preempted while awaiting prior submit');
          return false;
        }
      }

      if (!(await this.isEffectContextValid(detail, 'submit'))) {
        if (generation === this.submitBatchGeneration) {
          logger.debug('[AutomationService] Auto submit cancelled after settle delay');
          this.resetCoalescedSubmitState(true);
        }
        return false;
      }
      if (generation !== this.submitBatchGeneration) return false;

      const prefsBeforeClick = await this.getAutomationState();
      if (generation !== this.submitBatchGeneration) return false;
      if (!prefsBeforeClick?.autoSubmit) {
        logger.debug('[AutomationService] Auto submit cancelled after settle delay: setting off');
        this.resetCoalescedSubmitState(true);
        return false;
      }
      if (this.checkAndHandleComposerChange(activePlugin, generation)) return false;

      const busyAfterSettle = this.getSubmitBatchBusyReasons(activePlugin);
      if (busyAfterSettle.activeToolWork || (!deferredTooLong && !this.isSubmitDeferredTooLong() && busyAfterSettle.busy)) {
        logger.debug('[AutomationService] Auto submit deferred after settle delay: batch busy', busyAfterSettle);
        this.rescheduleCoalescedCheck(
          detail,
          generation,
          prefsBeforeClick.autoSubmitDelay,
          prefsBeforeClick.automationProfile,
        );
        return false;
      }

      try {
        let busy = false;
        let preemptedByBusyWork = false;
        let preemptedByActiveWork = false;
        const submitPromise = submitForm({
          canProceed: () => {
            if (generation !== this.submitBatchGeneration) return false;
            if (!this.isEffectContextValidSync(detail, 'submit') || !this.isComposerStillInserted(detail)) {
              return false;
            }
            const curHref = typeof window !== 'undefined' ? window.location.href : '';
            if (curHref && !this.isBatchInSameConversation(curHref)) {
              const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
              if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
              return false;
            }
            const busyNow = this.getSubmitBatchBusyReasons(activePlugin);
            if (busyNow.activeToolWork) {
              preemptedByActiveWork = true;
              return false;
            }
            if (!deferredTooLong && !this.isSubmitDeferredTooLong() && busyNow.busy) {
              preemptedByBusyWork = true;
              return false;
            }
            return true;
          },
          composerSnapshot: this.submitBatchComposerSnapshot ?? undefined,
          onChipsFlushed: (flushedSnapshot: ComposerSnapshot | null) => {
            if (
              flushedSnapshot &&
              this.submitBatchComposerSnapshot &&
              flushedSnapshot.href === this.submitBatchComposerSnapshot.href &&
              flushedSnapshot.input === this.submitBatchComposerSnapshot.input
            ) {
              this.submitBatchComposerSnapshot = flushedSnapshot;
            }
          },
          deferWhenBusy: isAistudioHost(),
          onBusy: () => {
            busy = true;
          },
        });
        this.activeSubmitPromise = submitPromise;
        let success = false;
        try {
          success = await submitPromise;
        } finally {
          if (this.activeSubmitPromise === submitPromise) {
            this.activeSubmitPromise = null;
          }
        }

        if (success) {
          logger.debug('[AutomationService] Form submitted successfully via auto submit');
          try {
            const primaryTool =
              detail.functionName || batchDetails.find(item => item.functionName)?.functionName || 'unknown';
            const toolName = batchDetails.length > 1 ? `${primaryTool} (+${batchDetails.length - 1})` : primaryTool;
            void recordMcpLatencyMetric({
              ts: Date.now(),
              toolName,
              submitMs: Math.max(0, Math.round(nowMs() - submitStartedAt)),
            });
          } catch {
            // best-effort latency telemetry
          }
          if (generation === this.submitBatchGeneration) {
            this.resetCoalescedSubmitState(true);
          }
          this.finishDeferredAsSentByDirect(detail);
          if (detail.invocationId) this.insertedSnapshots.delete(detail.invocationId);
          completeAistudioInvocation(detail.invocationId);
          return true;
        }
        if (generation !== this.submitBatchGeneration) {
          logger.debug('[AutomationService] Stale in-flight auto submit preempted by newer batch');
          return false;
        }
        if (this.checkAndHandleComposerChange(activePlugin, generation)) {
          return false;
        }
        if (preemptedByActiveWork || (preemptedByBusyWork && !this.isSubmitDeferredTooLong())) {
          logger.debug('[AutomationService] Auto submit preempted before flush by active work; rescheduling');
          this.rescheduleCoalescedCheck(
            detail,
            generation,
            prefsBeforeClick.autoSubmitDelay,
            prefsBeforeClick.automationProfile,
          );
          return false;
        }
        if (busy) {
          this.resetCoalescedSubmitState(true);
          this.queueDeferredSubmit(detail, batchDetails);
          return false;
        }
        logger.warn('[AutomationService] Form submission failed');
        this.resetCoalescedSubmitState(true);
        this.cancelDeferredSubmit('direct submit failed');
        return false;
      } catch (submitError) {
        logger.error('[AutomationService] Error calling submitForm method:', submitError);
        logger.error('[AutomationService] submitForm context info:', {
          hasSubmitForm: !!submitForm,
          submitFormType: typeof submitForm,
          activePluginName: activePlugin?.name
        });
        if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
        return false;
      }

    } catch (error) {
      logger.error('[AutomationService] Error during auto submit:', error);
      if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
      return false;
    }
      });
    } finally {
      this.activeEffects.delete(detail);
    }
  }

  /**
   * Check if automation service is initialized
   */
  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }

  /**
   * Get current automation state (public method for external access)
   */
  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return await this.getAutomationState();
  }

  /**
   * Force trigger automation for testing/debugging purposes
   */
  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    logger.debug('[AutomationService] Triggering test automation');
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }

  /**
   * Expose current automation state to window object for access by render_prescript
   */
  private async exposeAutomationStateToWindow(): Promise<void> {
    try {
      const automationState = await this.getAutomationState();
      if (automationState) {
        const enabledTools = await storeRefs.getEnabledTools?.();
        const availableTools = await storeRefs.getAvailableToolNames?.();
        const windowState = {
          ...automationState,
          enabledTools: enabledTools ? Array.from(enabledTools) : [],
        };
        (window as any).__mcpAutomationState = windowState;
        if (enabledTools) (window as any).__mcpToolEnablement = Array.from(enabledTools);
        if (availableTools) (window as any).__mcpAvailableToolNames = Array.from(availableTools);
        logger.debug('[AutomationService] Exposed automation state to window:', windowState);
      }
    } catch (error) {
      logger.error('[AutomationService] Error exposing automation state to window:', error);
    }
  }

  /**
   * Update automation state on window object when preferences change
   */
  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }
}

// Export singleton instance
export const automationService = AutomationService.getInstance();

// Export initialization function for easy setup
export async function initializeAutomationService(): Promise<void> {
  await automationService.initialize();
}

// Export cleanup function
export function cleanupAutomationService(): void {
  automationService.cleanup();
}

// Default export for convenience
export default automationService;

// Development utilities
if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  // Expose automation service for debugging
  (window as any).__automationService = {
    service: automationService,
    getState: async () => await automationService.getCurrentAutomationState(),
    testAutoInsert: async (text: string) => {
      return automationService.triggerTestAutomation({
        result: text,
        isFileAttachment: false,
        skipAutoInsertCheck: false
      });
    },
    testAutoSubmit: async () => {
      return automationService.triggerTestAutomation({
        result: 'Test result for auto submit',
        isFileAttachment: false,
        skipAutoInsertCheck: true // Force insert so submit can run
      });
    },
    testFileAttachment: async (fileName: string = 'test.txt', content: string = 'Test file content') => {
      const file = new File([content], fileName, { type: 'text/plain' });
      return automationService.triggerTestAutomation({
        isFileAttachment: true,
        file,
        fileName,
        confirmationText: `File ${fileName} attached successfully`,
        skipAutoInsertCheck: false
      });
    }
  };
  
  logger.debug('[AutomationService] Debug utilities exposed on window.__automationService');
}
