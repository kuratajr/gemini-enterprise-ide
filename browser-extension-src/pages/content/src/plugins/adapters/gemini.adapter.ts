import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors, ComposerSnapshot } from '../plugin-types';
import { adapterConfigManager, type AdapterConfig } from './defaultConfigs';
import { createLogger } from '@extension/shared/lib/logger';
import { inputChips } from '../../services/input-chips';
import { notifyGeminiSubmission } from '../../render_prescript/src/provenance/geminiTurnGate';
import { isFirstTurnIdMigration, isSameConversationHref } from '../../render_prescript/src/provenance/conversationRoute';
import { useConnectionStore } from '../../stores/connection.store';
import { useToolStore } from '../../stores/tool.store';
import { useUIStore } from '../../stores/ui.store';
import { generateInstructionsForPreferences } from '../../components/sidebar/Instructions/instructionPipeline';
import {
  CHAT_LAYOUT_STORAGE_KEY,
  ChatLayoutController,
  normalizeChatLayoutMode,
  type ChatLayoutMode,
} from '../../services/chatLayoutOptimizer';
import { NativeAgentsRailController } from '../../services/nativeAgentsRail';
import {
  bgDelay,
  bgSetTimeout,
  ensureTabBackgroundKeepalive,
  isTabHidden,
  releaseTabBackgroundKeepalive,
  withBackgroundTaskLock,
} from '../../utils/bgTimer';

/**
 * Gemini Adapter for Google Gemini (gemini.google.com)
 *
 * This adapter provides specialized functionality for interacting with Google Gemini's
 * chat interface, including text insertion, form submission, and file attachment capabilities.
 *
 * Migrated from the legacy adapter system to the new plugin architecture.
 * Maintains compatibility with existing functionality while integrating with Zustand stores.
 */

const logger = createLogger('GeminiAdapter');

/** Bound for waiting on Gemini to render/enable the send control after a chip flush. */
const SUBMIT_READY_TIMEOUT_MS = 4000;
/** Bound for waiting on Gemini's Stop control to clear when a tool finishes before streaming ends. */
const STOP_CLEAR_TIMEOUT_MS = 15000;
/** Re-evaluation cadence while waiting for the composer to settle. */
const SUBMIT_POLL_INTERVAL_MS = 30;

export const AUTO_INJECT_FIRST_TURN_KEY = 'mcp_auto_inject_first_turn';
const TELEMETRY_PILL_ID = 'mcp-gemini-telemetry-pill';
const SWARM_WORKER_BADGE_ID = 'mcp-swarm-worker-badge';
const SWARM_SETTLE_MS = 300;
const SWARM_POLL_INTERVAL_MS = 60;
const SWARM_REPORT_MAX_CHARS = 12000;
const SWARM_PROGRESS_THROTTLE_MS = 700;
const SWARM_PROGRESS_MAX_CHARS = 8000;
const SWARM_KEEPALIVE_PORT_NAME = 'mcp-swarm-worker-keepalive';
const SWARM_KEEPALIVE_PING_MS = 20_000;
const AUTO_INJECT_SELECTION_SYNC_MS = 20;
const AUTO_INJECT_RECONCILE_DELAY_MS = 60;
const AUTO_INJECT_SUBMIT_WAIT_MS = 600;
const OBSERVER_REINJECT_DEBOUNCE_MS = 150;

function getBrowserApi(): any {
  return (globalThis as any).browser ?? (globalThis as any).chrome;
}

interface SwarmWorkerAssignment {
  workerName: string;
  role?: string;
  brief: string;
  model?: string;
  worktreePath?: string;
}

/**
 * Words that mean a control is NOT the send action. Checked before any send hint so a control
 * that morphs from Send into Stop (same wrapper) can never be clicked by auto-submit.
 */
const NON_SEND_CONTROL_RE =
  /(?:^|[\s_-])(?:stop|microphone|mic|voice|audio|dictation|attach|attachment|upload|add\s*files?|tools?|model|settings|menu|more)(?:[\s_-]|$)/i;
const STOP_CONTROL_RE = /(?:^|[\s_-])(?:stop|pause)(?:[\s_-]|$)|停止|中止|暫停|暂停/i;
const SEND_HINT_RE = /^(?:send|submit)(?:[ -](?:message|prompt|button))?$|^(?:发送|傳送|送出)(?:消息|訊息|提示)?$|^提交$/i;

interface GeminiComposerContext {
  input: HTMLElement;
  /** Nearest composer wrapper; send controls are only ever searched inside this node. */
  root: Element;
}

type GeminiComposerSnapshot = ComposerSnapshot;

export class GeminiAdapter extends BaseAdapterPlugin {
  readonly name = 'GeminiAdapter';
  readonly version = '2.0.0'; // Incremented for new architecture
  readonly hostnames = ['gemini.google.com'];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation'
  ];

  // CSS selectors for Gemini's UI elements - loaded from configuration
  private config: AdapterConfig | null = null;

  // Legacy selectors as fallbacks (will be removed once config system is stable)
  private readonly fallbackSelectors = {
    CHAT_INPUT: 'div.ql-editor.textarea.new-input-ui p, .ql-editor p, div[contenteditable="true"]',
    SUBMIT_BUTTON: 'button.send-button, button.mat-mdc-icon-button.send-button, button[aria-label*="Send"], button[data-test-id="send-button"], button[data-testid="send-button"]',
    FILE_UPLOAD_BUTTON: 'button[aria-label="Add files"], button[aria-label*="attach"]',
    FILE_INPUT: 'input[type="file"]',
    MAIN_PANEL: '.chat-web, .main-content, .conversation-container',
    DROP_ZONE: 'div[xapfileselectordropzone], .text-input-field, .input-area, .ql-editor, .chat-input-container',
    FILE_PREVIEW: '.file-preview, .xap-filed-upload-preview, .attachment-preview',
    BUTTON_INSERTION_CONTAINER: '.leading-actions-wrapper, .input-area .actions, .chat-input-actions',
    FALLBACK_INSERTION: '.input-area, .chat-input-container, .conversation-input'
  };

  // URL patterns for navigation tracking
  private lastUrl: string = '';
  private urlCheckInterval: NodeJS.Timeout | null = null;

  // State management integration
  private mcpPopoverContainer: HTMLElement | null = null;
  private telemetryPillElement: HTMLButtonElement | null = null;
  private popoverRoot: { unmount: () => void } | null = null;
  private mutationObserver: MutationObserver | null = null;
  private popoverCheckInterval: NodeJS.Timeout | null = null;
  private observerDebounceTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private storeUnsubscribers: Array<() => void> = [];
  private layoutStorageChangeHandler:
    | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
    | null = null;

  // Pro Chat Layout optimizer & Native Multi-Task Agents rail controllers
  private readonly chatLayout = new ChatLayoutController();
  private readonly nativeAgentsRail = new NativeAgentsRailController();

  // First-turn MCP auto-inject state & capture listeners
  private autoInjectFirstTurn: boolean = true;
  private isAutoInjectingFirstTurn: boolean = false;
  private injectedFirstTurnUrl: string | null = null;
  private injectedComposerElement: HTMLElement | null = null;
  private firstTurnListenersSetup: boolean = false;
  private firstTurnKeydownHandler: ((event: KeyboardEvent) => void) | null = null;
  private firstTurnClickHandler: ((event: MouseEvent) => void) | null = null;
  private firstTurnStorageChangeHandler:
    | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
    | null = null;

  // Swarm Worker Tab Runner state (in-memory per worker tab)
  private swarmWorker: SwarmWorkerAssignment | null = null;
  private selectedSwarmModel: string | null = null;
  private swarmWorkerBadge: HTMLElement | null = null;
  private swarmTaskQueue: Promise<void> = Promise.resolve();
  private swarmCancelled: boolean = false;
  private readonly swarmAbortCallbacks = new Set<() => void>();
  private bgKeepaliveAcquired: boolean = false;
  private bgTaskLockDepth: number = 0;
  private swarmKeepalivePort: {
    postMessage?: (msg: unknown) => void;
    disconnect?: () => void;
    onDisconnect?: { addListener?: (fn: () => void) => void };
  } | null = null;
  private swarmKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private swarmKeepaliveReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private swarmRuntimeMessageHandler:
    | ((
        message: any,
        sender: any,
        sendResponse: (response?: any) => void,
      ) => boolean | void)
    | null = null;
  
  // Setup state tracking
  private storeEventListenersSetup: boolean = false;
  private domObserversSetup: boolean = false;
  private uiIntegrationSetup: boolean = false;
  
  // Instance tracking for debugging
  private static instanceCount = 0;
  // Active callback invoked synchronously when flushBeforeSubmit writes chips into the editor.
  private onFlushSnapshot: ((snapshot: ComposerSnapshot | null) => void) | null = null;
  private instanceId: number;
  
  // Styling state tracking
  private geminiStylesInjected: boolean = false;

  // Guards against overlapping submit attempts (auto-submit + chip interceptor) clicking twice.
  private submitInFlight: boolean = false;

  constructor() {
    super();
    GeminiAdapter.instanceCount++;
    this.instanceId = GeminiAdapter.instanceCount;
    logger.debug(`Instance #${this.instanceId} created. Total instances: ${GeminiAdapter.instanceCount}`);
  }

  async initialize(context: PluginContext): Promise<void> {
    // Guard against multiple initialization
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') {
      this.context?.logger.warn(`Gemini adapter instance #${this.instanceId} already initialized or active, skipping re-initialization`);
      return;
    }

    await super.initialize(context);
    this.context.logger.debug(`Initializing Gemini adapter instance #${this.instanceId}...`);

    // Initialize URL tracking
    this.lastUrl = window.location.href;
    this.setupUrlTracking();

    // Set up event listeners for the new architecture
    this.setupStoreEventListeners();

    // Initialize configuration
    await this.initializeConfig();

    // Listen for remote config updates
    this.setupConfigUpdateListener();
  }

  async activate(): Promise<void> {
    // Guard against multiple activation
    if (this.currentStatus === 'active') {
      this.context?.logger.warn(`Gemini adapter instance #${this.instanceId} already active, skipping re-activation`);
      return;
    }

    await super.activate();
    this.context.logger.debug(`Activating Gemini adapter instance #${this.instanceId}...`);

    // Keep background tab timers & execution alive for every gemini.google.com tab
    if (!this.bgKeepaliveAcquired) {
      ensureTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = true;
    }

    // Ensure tracking & store listeners are running (supports re-activation after deactivate())
    this.lastUrl = window.location.href;
    this.setupUrlTracking();
    this.setupStoreEventListeners();

    // Start Pro Chat Layout optimizer for gemini.google.com
    this.chatLayout.start('gemini');

    // Inject Gemini-specific button & telemetry pill styles
    this.injectGeminiButtonStyles();

    // Set up DOM observers, UI integration, telemetry subscriptions, first-turn auto-inject & Swarm runner
    this.setupDOMObservers();
    this.setupUIIntegration();
    this.setupTelemetrySubscriptions();
    this.setupFirstTurnAutoInject();
    this.setupSwarmWorkerRunner();
    if (!this.swarmWorker) {
      this.nativeAgentsRail.start('gemini');
    }

    // Emit activation event for store synchronization
    this.context.eventBus.emit('adapter:activated', {
      pluginName: this.name,
      timestamp: Date.now()
    });
  }

  async deactivate(): Promise<void> {
    // Guard against double deactivation
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') {
      this.context?.logger.warn('Gemini adapter already inactive, skipping deactivation');
      return;
    }

    await super.deactivate();
    this.context.logger.debug('Deactivating Gemini adapter...');

    if (this.bgKeepaliveAcquired) {
      releaseTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = false;
    }

    // Clean up layout, Native Agents rail, Swarm runner, first-turn auto-inject, telemetry & UI integration
    this.chatLayout.stop();
    this.nativeAgentsRail.stop();
    this.cleanupSwarmWorkerRunner();
    this.cleanupFirstTurnAutoInject();
    this.cleanupTelemetrySubscriptions();
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Reset setup flags
    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;

    // Emit deactivation event
    this.context.eventBus.emit('adapter:deactivated', {
      pluginName: this.name,
      timestamp: Date.now()
    });
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    this.context.logger.debug('Cleaning up Gemini adapter...');

    if (this.bgKeepaliveAcquired) {
      releaseTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = false;
    }

    // Clear URL tracking interval
    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }

    // Clear popover check interval
    if (this.popoverCheckInterval) {
      clearInterval(this.popoverCheckInterval);
      this.popoverCheckInterval = null;
    }

    // Final cleanup
    this.chatLayout.stop();
    this.nativeAgentsRail.stop();
    this.cleanupSwarmWorkerRunner();
    this.cleanupFirstTurnAutoInject();
    this.cleanupTelemetrySubscriptions();
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Remove injected Gemini styles
    const styleElement = document.getElementById('mcp-gemini-button-styles');
    if (styleElement) {
      styleElement.remove();
      this.geminiStylesInjected = false;
    }
    
    // Reset all setup flags
    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
    this.geminiStylesInjected = false;
  }

  private async runWithGeminiTurnLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.bgTaskLockDepth > 0) {
      return fn();
    }
    this.bgTaskLockDepth++;
    try {
      return await withBackgroundTaskLock('mcp-gemini-turn', fn);
    } finally {
      this.bgTaskLockDepth--;
    }
  }

  private readEditorTextPreservingLines(editorRoot: HTMLElement): string {
    if (editorRoot.tagName === 'TEXTAREA' || editorRoot.tagName === 'INPUT') {
      return (editorRoot as HTMLTextAreaElement).value || '';
    }
    if (editorRoot.classList.contains('ql-blank')) {
      return '';
    }
    if (editorRoot.classList.contains('ql-editor')) {
      const paragraphs = Array.from(editorRoot.querySelectorAll('p'));
      if (paragraphs.length > 0) {
        const joined = paragraphs
          .map(p => (p.textContent ?? '').replace(/\u200B/g, ''))
          .join('\n');
        return joined.trim().length === 0 ? '' : joined;
      }
    }
    const raw = (editorRoot.textContent ?? '').replace(/\u200B/g, '');
    return raw.trim().length === 0 ? '' : raw;
  }

  private placeSelectionAtEnd(element: HTMLElement, selectAll: boolean): void {
    element.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    if (!selectAll) {
      range.collapse(false);
    }
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private populateQuillParagraphs(editorRoot: HTMLElement, text: string): void {
    const frag = document.createDocumentFragment();
    const lines = text.split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      if (line.length === 0) {
        p.appendChild(document.createElement('br'));
      } else {
        p.textContent = line;
      }
      frag.appendChild(p);
    }
    editorRoot.replaceChildren(frag);
    if (text.length > 0) {
      editorRoot.classList.remove('ql-blank');
    } else {
      editorRoot.classList.add('ql-blank');
    }
  }

  private dispatchBackgroundSafeInputEvents(editorRoot: HTMLElement, insertedData: string): void {
    try {
      editorRoot.dispatchEvent(
        new InputEvent('input', {
          inputType: 'insertText',
          data: insertedData,
          bubbles: true,
          composed: true,
        }),
      );
    } catch {
      editorRoot.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    editorRoot.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    editorRoot.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, composed: true }));
    editorRoot.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, composed: true }));
  }

  /**
   * Insert text into the Gemini chat input field
   * Enhanced with better selector handling, event integration, and background-safe Quill DOM insertion
   */
  async insertText(text: string, options?: { targetElement?: HTMLElement; source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown'; label?: string }): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }

    return this.runWithGeminiTurnLock(async () => {
      this.context.logger.debug(`Attempting to insert text into Gemini chat input: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`);

      let targetElement: HTMLElement | null = null;

      if (options?.targetElement) {
        targetElement = options.targetElement;
      } else {
        targetElement = this.findChatInputElement();
        if (targetElement) {
          this.context.logger.debug('Found chat input for Gemini insert');
        }
      }

      if (!targetElement) {
        this.context.logger.error('Could not find Gemini chat input element');
        this.emitExecutionFailed('insertText', 'Chat input element not found');
        return false;
      }

      try {
        const editorRoot = (targetElement.closest('.ql-editor') as HTMLElement | null) ?? targetElement;
        const originalValue = this.readEditorTextPreservingLines(editorRoot);
        const newContent = originalValue ? `${originalValue}\n${text}` : text;
        const hidden = isTabHidden();
        const focused = !hidden && typeof document.hasFocus === 'function' && document.hasFocus();

        let method = 'bg-quill-dom';

        if (editorRoot.tagName === 'TEXTAREA' || editorRoot.tagName === 'INPUT') {
          if (!hidden) {
            try {
              editorRoot.focus();
            } catch {
              // ignore focus error
            }
          }
          (editorRoot as HTMLTextAreaElement).value = newContent;
          this.dispatchBackgroundSafeInputEvents(editorRoot, text);
          method = 'value-set';
        } else {
          let execSucceeded = false;

          // When visible and focused, prefer execCommand('insertText') so Quill updates its Delta cleanly.
          if (focused) {
            try {
              const insertedChunk = originalValue ? `\n${text}` : text;
              this.placeSelectionAtEnd(editorRoot, !originalValue);
              const cmdOk = document.execCommand('insertText', false, insertedChunk);
              if (cmdOk) {
                const afterExec = this.normalizeDraft(this.readDraft(editorRoot));
                const probe = this.normalizeDraft(text).slice(0, 64);
                if (!probe || afterExec.includes(probe)) {
                  if (newContent.length > 0) {
                    editorRoot.classList.remove('ql-blank');
                  }
                  execSucceeded = true;
                  method = 'execCommand';
                }
              }
            } catch {
              execSucceeded = false;
            }
          }

          // Background-safe Quill insertion when tab is hidden, unfocused, or execCommand failed.
          if (!execSucceeded) {
            if (!hidden) {
              try {
                editorRoot.focus();
              } catch {
                // ignore focus error in unfocused windows
              }
            }
            if (editorRoot.classList.contains('ql-editor')) {
              this.populateQuillParagraphs(editorRoot, newContent);
            } else {
              editorRoot.textContent = newContent;
            }
            this.dispatchBackgroundSafeInputEvents(editorRoot, text);
            method = hidden ? 'bg-quill-dom' : 'quill-dom-fallback';
          }
        }

        // Notify submitForm / AutomationService once when our own chip flush writes to the editor
        // so post-flush checks compare against the exact flushed draft (and never re-trigger on a
        // concurrent raw insert during the 300ms settle window after a user edit).
        if (this.onFlushSnapshot) {
          const callback = this.onFlushSnapshot;
          this.onFlushSnapshot = null;
          callback(this.captureComposerSnapshot());
        }

        // Emit success event to the new event system
        this.emitExecutionCompleted('insertText', { text }, {
          success: true,
          method,
          hidden,
          originalLength: originalValue.length,
          newLength: text.length,
          totalLength: newContent.length
        });

        this.context.logger.debug(`Text inserted successfully (${method}). Original: ${originalValue.length}, Added: ${text.length}, Total: ${newContent.length}`);
        return true;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.context.logger.error(`Error inserting text into Gemini chat input: ${errorMessage}`);
        this.emitExecutionFailed('insertText', errorMessage);
        return false;
      }
    });
  }

  getChipAnchors(): ChipAnchors | null {
    const found = this.findChatInputElement();
    if (!found) return null;
    // Keep anchoring on the editor wrapper (legacy behaviour) while resolving the visible editor.
    const input = ((found.closest('.ql-editor') as HTMLElement | null) ?? found);
    const container = this.resolveChipContainer(input);
    if (!container) return null;
    return { input, container, submitButtonSelector: this.getSelector('submitButton') };
  }

  /**
   * Chip-click interception: is this event target the active composer's real Send control?
   * The generic `submitButtonSelector` + container heuristic can miss Gemini's current control
   * when it is replaced, sits beside other icon buttons, or the click lands on a nested SVG.
   * Reuse the same compositor-scoped send recognition that submitForm relies on, and reject
   * Stop/Mic/Attach and any control belonging to a different composer.
   */
  matchesNativeSendControl(target: EventTarget | null): boolean {
    const element = target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
    if (!element) return false;

    const control = element.closest('button');
    if (!(control instanceof HTMLButtonElement)) return false;
    if (!this.looksLikeSendControl(control) || this.isNonSendControl(control)) return false;

    const composer = this.resolveComposerContext();
    if (!composer || !composer.root.contains(control)) return false;
    return !this.isControlDisabled(control);
  }

  /** True while Gemini's active composer displays a visible Stop/Pause control. */
  isGenerating(): boolean {
    const composer = this.resolveComposerContext();
    if (!composer) return false;
    return this.findVisibleStopControl(composer.root) !== null;
  }

  /** Capture URL, connected editor node, and draft text for edit/navigation detection. */
  captureComposerSnapshot(): ComposerSnapshot | null {
    const composer = this.resolveComposerContext();
    if (!composer) return null;
    return {
      href: window.location.href,
      input: composer.input,
      draft: this.readDraft(composer.input),
    };
  }

  /**
   * Submit the current text in the Gemini chat input.
   *
   * Auto-submit runs right after a chip flush, while Gemini may still be re-rendering the
   * composer. So instead of trusting the first global selector match:
   *  - only search inside the composer that owns the visible editor;
   *  - re-evaluate for a few bounded seconds (late render / late enable);
   *  - click at most one visible, enabled send control and never a stop/mic/attach control;
   *  - abort if the URL, editor node or draft text changed while waiting, so a delayed submit
   *    cannot land in another conversation or send text the user edited.
   * There is deliberately no Enter-key fallback: it can double-send.
   */
  async submitForm(options?: {
    formElement?: HTMLFormElement;
    readinessTimeoutMs?: number;
    canProceed?: () => boolean;
    composerSnapshot?: ComposerSnapshot;
    onChipsFlushed?: (snapshot: ComposerSnapshot | null) => void;
  }): Promise<boolean> {
    if (this.submitInFlight) {
      this.context.logger.debug('Gemini submit already in flight; ignoring re-entrant call');
      return false;
    }
    this.submitInFlight = true;

    return this.runWithGeminiTurnLock(async () => {
    try {
      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer is unavailable');
      if (options?.composerSnapshot) {
        const preChange = this.getComposerChange(options.composerSnapshot);
        if (preChange) return this.abortSubmit(`Composer changed before submit (${preChange})`);
      }

      // Wait for an active Stop control to clear *before* flushing chips so a tool result that
      // finishes while Gemini is still closing its turn does not get expanded and abandoned.
      const preFlushComposer = this.resolveComposerContext();
      if (preFlushComposer && this.findVisibleStopControl(preFlushComposer.root)) {
        const preSnapshot: GeminiComposerSnapshot = options?.composerSnapshot ?? {
          href: window.location.href,
          input: preFlushComposer.input,
          draft: this.readDraft(preFlushComposer.input),
        };
        const stopWaitMs = options?.readinessTimeoutMs !== undefined
          ? Math.max(0, options.readinessTimeoutMs)
          : STOP_CLEAR_TIMEOUT_MS;
        const stopDeadline = Date.now() + stopWaitMs;
        while (true) {
          if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed while waiting for Gemini to finish');
          const changed = this.getComposerChange(preSnapshot);
          if (changed) return this.abortSubmit(`Composer changed while waiting for Gemini to finish (${changed})`);
          const root = this.resolveComposerRoot(preSnapshot.input);
          if (!root.isConnected || !root.contains(preSnapshot.input)) {
            return this.abortSubmit('Composer wrapper was replaced while waiting for Gemini to finish');
          }
          if (!this.findVisibleStopControl(root)) break;
          const remaining = stopDeadline - Date.now();
          if (remaining <= 0) return this.abortSubmit('Gemini is generating (stop control present)');
          await this.waitForConditionOnNodes(
            [root],
            () => {
              if (options?.canProceed && !options.canProceed()) return true;
              if (this.getComposerChange(preSnapshot)) return true;
              const freshRoot = this.resolveComposerRoot(preSnapshot.input);
              return !freshRoot.isConnected || !freshRoot.contains(preSnapshot.input) || !this.findVisibleStopControl(freshRoot);
            },
            Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
          );
        }
      }

      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Submit preempted before chip flush');
      if (options?.composerSnapshot) {
        const preFlushChange = this.getComposerChange(options.composerSnapshot);
        if (preFlushChange) return this.abortSubmit(`Composer changed before chip flush (${preFlushChange})`);
      }

      let flushedSnapshot: GeminiComposerSnapshot | null = null;
      this.onFlushSnapshot = (snap) => {
        flushedSnapshot = snap;
        options?.onChipsFlushed?.(snap);
      };
      let flushed = false;
      try {
        flushed = await inputChips.flushBeforeSubmit(this);
      } finally {
        this.onFlushSnapshot = null;
      }
      if (!flushed) {
        // flushBeforeSubmit restores the chips on failure. Sending now could submit a partial draft.
        return this.abortSubmit('Chip flush failed');
      }

      this.context.logger.debug('Attempting to submit Gemini chat input');

      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed during chip flush');
      const composer = this.resolveComposerContext();
      if (!composer) return this.abortSubmit('Chat composer not found');
      if (options?.composerSnapshot) {
        if (!isSameConversationHref(options.composerSnapshot.href, window.location.href)) {
          return this.abortSubmit('Composer changed during chip flush (navigation)');
        }
        if (isFirstTurnIdMigration(options.composerSnapshot.href, window.location.href)) {
          options.composerSnapshot.href = window.location.href;
        }
        if (!options.composerSnapshot.input.isConnected) {
          return this.abortSubmit('Composer changed during chip flush (editor node replaced)');
        }
      }

      // Preserve the snapshot captured synchronously at chip flush (before the 300ms settle)
      // instead of re-reading the editor, so user edits during those 300ms abort instead of sending.
      const expectedSnapshot: GeminiComposerSnapshot = flushedSnapshot
        ?? options?.composerSnapshot
        ?? {
          href: window.location.href,
          input: composer.input,
          draft: this.readDraft(composer.input),
        };
      const postFlushChange = this.getComposerChange(expectedSnapshot);
      if (postFlushChange) {
        return this.abortSubmit(`Composer changed during chip flush (${postFlushChange})`);
      }

      const snapshot: GeminiComposerSnapshot = expectedSnapshot;
      const deadline = Date.now() + Math.max(0, options?.readinessTimeoutMs ?? SUBMIT_READY_TIMEOUT_MS);
      let sawStopControl = false;

      while (true) {
        if (options?.canProceed && !options.canProceed()) {
          return this.abortSubmit('Submit preempted while waiting to submit');
        }
        const changed = this.getComposerChange(snapshot);
        if (changed) return this.abortSubmit(`Composer changed while waiting to submit (${changed})`);

        // The wrapper can be replaced while the editor node survives (late render), and a late
        // send control can appear in a wider known wrapper. Re-anchor around the same editor.
        const root = this.resolveComposerRoot(snapshot.input);
        if (!root.isConnected || !root.contains(snapshot.input)) {
          return this.abortSubmit('Composer wrapper was replaced while waiting to submit');
        }

        if (this.findVisibleStopControl(root)) {
          sawStopControl = true;
        } else {
          sawStopControl = false;
          const submitButton = this.findUsableSendControl(root);
          if (submitButton) {
            // Re-check synchronously immediately before the single click.
            const lateChange = this.getComposerChange(snapshot);
            if (lateChange) return this.abortSubmit(`Composer changed before click (${lateChange})`);
            if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed before click');

            notifyGeminiSubmission();
            submitButton.click();
            this.emitExecutionCompleted('submitForm', {
              formElement: options?.formElement?.tagName || 'unknown'
            }, {
              success: true,
              method: 'send-control.click',
              control: this.describeControl(submitButton)
            });

            this.context.logger.debug('Gemini send control clicked');
            return true;
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitForConditionOnNodes(
          [root],
          () => {
            if (options?.canProceed && !options.canProceed()) return true;
            if (this.getComposerChange(snapshot)) return true;
            const freshRoot = this.resolveComposerRoot(snapshot.input);
            if (!freshRoot.isConnected || !freshRoot.contains(snapshot.input)) return true;
            return !this.findVisibleStopControl(freshRoot) && Boolean(this.findUsableSendControl(freshRoot));
          },
          Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
        );
      }

      return this.abortSubmit(
        sawStopControl ? 'Gemini is generating (stop control present)' : 'No usable Gemini send control found',
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting Gemini chat input: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    } finally {
      this.submitInFlight = false;
    }
    });
  }

  /**
   * Resolve the first visible editor, preserving the configured selector priority and falling
   * back to the first connected match (late render / zero-size empty editor).
   */
  private findChatInputElement(): HTMLElement | null {
    const selectors = this.getSelector('chatInput')
      .split(',')
      .map(selector => selector.trim())
      .filter(Boolean);
    let firstConnected: HTMLElement | null = null;

    for (const selector of selectors) {
      let matches: NodeListOf<HTMLElement>;
      try {
        matches = document.querySelectorAll<HTMLElement>(selector);
      } catch {
        continue;
      }
      for (const element of Array.from(matches)) {
        if (!firstConnected && element.isConnected) firstConnected = element;
        if (this.isElementVisible(element)) return element;
      }
    }

    return firstConnected
      // Last resort for an empty editor that no configured selector matched (legacy chip fallback).
      ?? (document.querySelector('.ql-editor') as HTMLElement | null);
  }

  /**
   * Nearest known composer wrapper around the editor. If that wrapper has no send-like control
   * yet, keep climbing known wrappers so a late-rendered button is still found. Never probes the
   * document or body.
   */
  private resolveComposerRoot(input: HTMLElement): Element {
    const knownSelector = '.input-area-container, .chat-input-container, .input-area, .text-input-field, form';
    let firstKnown: Element | null = null;
    let node: Element | null = input.parentElement;

    for (let depth = 0; node && depth < 10 && node !== document.body; depth++, node = node.parentElement) {
      if (!node.matches(knownSelector)) continue;
      if (!firstKnown) firstKnown = node;
      if (this.hasSendLikeControl(node) || this.findVisibleStopControl(node)) return node;
    }

    return firstKnown ?? input.parentElement ?? input;
  }

  /**
   * Resolve a vertical-stacking ancestor above `.text-input-field` for mounting `#mcp-input-chips-host`.
   * Prepending directly inside `.text-input-field` puts the chip host into Gemini's internal CSS Grid
   * or horizontal flex row, shifting `.ql-editor` sideways and crushing it when 3+ chips are added.
   */
  private resolveChipContainer(input: HTMLElement): HTMLElement | null {
    const composerRoot = this.resolveComposerRoot(input) as HTMLElement | null;
    if (!composerRoot) return null;

    const stopSelector = 'main, [role="main"], .chat-web, .main-content, .conversation-container';
    const isSafeVerticalContainer = (el: HTMLElement): boolean => {
      if (el.matches('.text-input-field')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'block' || cs.display === 'flow-root') return true;
      if ((cs.display === 'flex' || cs.display === 'inline-flex') && cs.flexDirection === 'column') return true;
      return false;
    };

    let node: HTMLElement | null = composerRoot;
    for (
      let depth = 0;
      node && depth < 8 && node !== document.body && node !== document.documentElement && !node.matches(stopSelector);
      depth++, node = node.parentElement
    ) {
      if (isSafeVerticalContainer(node)) return node;
    }

    return composerRoot;
  }

  private resolveComposerContext(): GeminiComposerContext | null {
    const found = this.findChatInputElement();
    if (!found) return null;
    // Track the editor wrapper so the draft check covers every paragraph, not just the first.
    const input = ((found.closest('.ql-editor') as HTMLElement | null) ?? found);
    return { input, root: this.resolveComposerRoot(input) };
  }

  private readDraft(input: HTMLElement): string {
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      return (input as HTMLTextAreaElement).value;
    }
    return input.textContent ?? '';
  }

  private normalizeDraft(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
  }

  getComposerChange(snapshot: GeminiComposerSnapshot): string | null {
    if (window.location.href !== snapshot.href) {
      if (isFirstTurnIdMigration(snapshot.href, window.location.href)) {
        snapshot.href = window.location.href;
      } else {
        return 'navigation';
      }
    }
    if (!snapshot.input.isConnected) return 'editor node replaced';
    if (this.normalizeDraft(this.readDraft(snapshot.input)) !== this.normalizeDraft(snapshot.draft)) {
      return 'draft text changed';
    }
    return null;
  }

  private isElementVisible(element: HTMLElement): boolean {
    if (!element.isConnected || element.hidden) return false;
    if (element.closest('[hidden]')) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  }

  private isControlDisabled(button: HTMLButtonElement): boolean {
    return button.disabled
      || button.getAttribute('disabled') !== null
      || button.getAttribute('aria-disabled') === 'true'
      || button.classList.contains('disabled')
      || button.classList.contains('mat-mdc-button-disabled');
  }

  private controlVocabulary(control: Element): string {
    const className = typeof control.className === 'string' ? control.className : '';
    return [
      control.getAttribute('aria-label'),
      control.getAttribute('title'),
      control.getAttribute('data-test-id'),
      control.getAttribute('data-testid'),
      className,
      control.textContent,
    ].filter(Boolean).join(' ');
  }

  private isNonSendControl(control: Element): boolean {
    return NON_SEND_CONTROL_RE.test(this.controlVocabulary(control));
  }

  private looksLikeSendControl(control: Element): boolean {
    if (!(control instanceof HTMLButtonElement)) return false;
    if (this.isNonSendControl(control) || /feedback|反馈|意見回饋|麦克风|麥克風|语音|語音/i.test(this.controlVocabulary(control))) return false;

    const className = typeof control.className === 'string' ? control.className : '';
    const testId = control.getAttribute('data-test-id')
      ?? control.getAttribute('data-testid')
      ?? '';
    const ariaLabel = control.getAttribute('aria-label') ?? '';
    const title = control.getAttribute('title') ?? '';

    return /(?:^|\s)send-button(?:\s|$)/.test(className)
      || SEND_HINT_RE.test(testId)
      || SEND_HINT_RE.test(ariaLabel)
      || SEND_HINT_RE.test(title)
      || control.matches(this.getSelector('submitButton'));
  }

  private isUsableSendControl(control: Element): control is HTMLButtonElement {
    return control instanceof HTMLButtonElement
      && this.looksLikeSendControl(control)
      && !this.isControlDisabled(control)
      && this.isElementVisible(control);
  }

  /** First usable send control in document order; hidden/disabled candidates are skipped. */
  private findUsableSendControl(root: Element): HTMLButtonElement | null {
    for (const control of Array.from(root.querySelectorAll('button'))) {
      if (this.isUsableSendControl(control)) return control;
    }
    return null;
  }

  private findVisibleStopControl(root: Element): HTMLButtonElement | null {
    for (const control of Array.from(root.querySelectorAll('button'))) {
      if (!this.isElementVisible(control)) continue;
      if (STOP_CONTROL_RE.test(this.controlVocabulary(control))) return control;
    }
    return null;
  }

  private hasSendLikeControl(root: Element): boolean {
    return Array.from(root.querySelectorAll('button')).some(control => this.looksLikeSendControl(control));
  }

  private describeControl(control: HTMLButtonElement): string {
    const aria = control.getAttribute('aria-label');
    const testId = control.getAttribute('data-test-id') ?? control.getAttribute('data-testid');
    return [aria, testId, control.className]
      .filter(value => typeof value === 'string' && value.length > 0)
      .join(' | ') || 'send-control';
  }

  private abortSubmit(reason: string): false {
    this.context.logger.warn(`Gemini submit aborted: ${reason}`);
    this.emitExecutionFailed('submitForm', reason);
    return false;
  }

  /**
   * Attach a file to the Gemini chat input
   * Enhanced with better error handling and integration with new architecture
   */
  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    this.context.logger.debug(`Attempting to attach file: ${file.name} (${file.size} bytes, ${file.type})`);

    try {
      // Validate file before attempting attachment
      if (!file || file.size === 0) {
        this.emitExecutionFailed('attachFile', 'Invalid file: file is empty or null');
        return false;
      }

      // Check if file upload is supported on current page
      if (!this.supportsFileUpload()) {
        this.emitExecutionFailed('attachFile', 'File upload not supported on current page');
        return false;
      }

      // Load drop listener script into page context
      const success = await this.injectFileDropListener();
      if (!success) {
        this.emitExecutionFailed('attachFile', 'Failed to inject file drop listener');
        return false;
      }

      // Read file as DataURL and post primitives to page context
      const dataUrl = await this.readFileAsDataURL(file);

      // Post message to page context for file drop simulation
      window.postMessage(
        {
          type: 'MCP_DROP_FILE',
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
          lastModified: file.lastModified,
          fileData: dataUrl,
        },
        '*'
      );

      // Check for file preview to confirm success
      const previewFound = await this.checkFilePreview();

      if (previewFound) {
        this.emitExecutionCompleted('attachFile', {
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
          inputElement: options?.inputElement?.tagName || 'unknown'
        }, {
          success: true,
          previewFound: true,
          method: 'drag-drop-simulation'
        });
        this.context.logger.debug(`File attached successfully: ${file.name}`);
        return true;
      } else {
        // Still consider it successful even if preview not found (optimistic)
        this.emitExecutionCompleted('attachFile', {
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size
        }, {
          success: true,
          previewFound: false,
          method: 'drag-drop-simulation'
        });
        this.context.logger.debug(`File attachment initiated (preview not confirmed): ${file.name}`);
        return true;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error attaching file to Gemini: ${errorMessage}`);
      this.emitExecutionFailed('attachFile', errorMessage);
      return false;
    }
  }

  /**
   * Check if the current page/URL is supported by this adapter
   * Enhanced with better pattern matching and logging
   */
  isSupported(): boolean | Promise<boolean> {
    const currentHost = window.location.hostname;
    const currentUrl = window.location.href;

    this.context.logger.debug(`Checking if Gemini adapter supports: ${currentUrl}`);

    // Check hostname first
    const isGeminiHost = this.hostnames.some(hostname => {
      if (typeof hostname === 'string') {
        return currentHost.includes(hostname);
      }
      // hostname is RegExp if it's not a string
      return (hostname as RegExp).test(currentHost);
    });

    if (!isGeminiHost) {
      this.context.logger.debug(`Host ${currentHost} not supported by Gemini adapter`);
      return false;
    }

    // Check if we're on a supported Gemini page (not just the homepage)
    const supportedPatterns = [
      /^https:\/\/gemini\.google\.com\/u\/\d+\/app\/.*/,  // User-specific app pages
      /^https:\/\/gemini\.google\.com\/.*/,          // General app pages
      /^https:\/\/gemini\.google\.com\/chat\/.*/,         // Chat pages
      /^https:\/\/gemini\.google\.com\/u\/\d+\/chat\/.*/  // User-specific chat pages
    ];

    const isSupported = supportedPatterns.some(pattern => pattern.test(currentUrl));

    if (isSupported) {
      this.context.logger.debug(`Gemini adapter supports current page: ${currentUrl}`);
    } else {
      this.context.logger.debug(`URL pattern not supported: ${currentUrl}`);
    }

    return isSupported;
  }

  /**
   * Check if file upload is supported on the current page
   * Enhanced with multiple selector checking and better detection
   */
  supportsFileUpload(): boolean {
    this.context.logger.debug('Checking file upload support for Gemini');

    // Check for drop zones
    const dropZoneSelectors = this.getSelector('dropZone').split(', ');
    for (const selector of dropZoneSelectors) {
      const dropZone = document.querySelector(selector.trim());
      if (dropZone) {
        this.context.logger.debug(`Found drop zone with selector: ${selector.trim()}`);
        return true;
      }
    }

    // Check for file upload buttons
    const uploadButtonSelectors = this.getSelector('fileUploadButton').split(', ');
    for (const selector of uploadButtonSelectors) {
      const uploadButton = document.querySelector(selector.trim());
      if (uploadButton) {
        this.context.logger.debug(`Found upload button with selector: ${selector.trim()}`);
        return true;
      }
    }

    // Check for file input elements
    const fileInput = document.querySelector(this.getSelector('fileInput'));
    if (fileInput) {
      this.context.logger.debug('Found file input element');
      return true;
    }

    this.context.logger.debug('No file upload support detected');
    return false;
  }

  // Private helper methods

  /**
   * Get Gemini-specific button styles that match the toolbox drawer items
   * Based on the Material Design Components used in Gemini's interface
   */
  private getGeminiButtonStyles(): string {
    return `
      /* Overflow-proof responsive composer action rows */
      .leading-actions-wrapper,
      .input-area .actions,
      .chat-input-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        max-width: 100%;
        min-width: 0;
        box-sizing: border-box;
        row-gap: 4px;
        column-gap: 4px;
      }

      /* Compact MCP Popover container */
      #mcp-popover-container {
        display: inline-flex;
        align-items: center;
        height: 28px;
        max-width: 100%;
        min-width: 0;
        margin: 0 2px;
        flex-shrink: 1;
        box-sizing: border-box;
      }

      /* Gemini MCP Button Styles - Sleek compact composer pill */
      .mcp-gemini-button-base {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        position: relative;
        box-sizing: border-box;
        min-width: 0;
        max-width: 100%;
        height: 28px;
        padding: 0 8px;
        margin: 0 1px;
        border: none;
        border-radius: 9999px;
        background: transparent;
        color: #3c4043;
        font-family: 'Google Sans', Roboto, Arial, sans-serif;
        font-size: 12px;
        font-weight: 500;
        line-height: 18px;
        text-decoration: none;
        cursor: pointer;
        transition: all 0.2s cubic-bezier(0.2, 0.0, 0.2, 1);
        overflow: hidden;
        flex-shrink: 1;
        user-select: none;
        -webkit-tap-highlight-color: transparent;
        outline: none;
        /* Match toolbox drawer item appearance */
        letter-spacing: 0.0178571429em;
      }

      /* Hover state - matches Material Design ripple */
      .mcp-gemini-button-base:hover {
        background-color: rgba(60, 64, 67, 0.04);
      }

      /* Active/pressed state */
      .mcp-gemini-button-base:active {
        background-color: rgba(60, 64, 67, 0.08);
        transform: scale(0.98);
      }

      /* Focus state for accessibility */
      .mcp-gemini-button-base:focus-visible {
        outline: 2px solid #1a73e8;
        outline-offset: 2px;
      }

      /* Active toggle state - matches Gemini's toolbox drawer pressed state */
      .mcp-gemini-button-base.mcp-button-active {
        background-color: rgba(138, 180, 248, 0.2);
        color: #1557c0;
      }

      .mcp-gemini-button-base.mcp-button-active:hover {
        background-color: rgba(138, 180, 248, 0.24);
      }

      /* Button content container */
      .mcp-gemini-button-content {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        position: relative;
        z-index: 1;
      }

      /* Text styling to match GDS label */
      .mcp-gemini-button-text {
        font-size: 12px;
        font-weight: 500;
        line-height: 18px;
        letter-spacing: 0.0178571429em;
        white-space: nowrap;
      }

      /* Material ripple effect overlay */
      .mcp-gemini-button-base::before {
        content: '';
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        background: currentColor;
        opacity: 0;
        border-radius: inherit;
        transition: opacity 0.15s cubic-bezier(0.2, 0.0, 0.2, 1);
        pointer-events: none;
      }

      .mcp-gemini-button-base:hover::before {
        opacity: 0.04;
      }

      .mcp-gemini-button-base:active::before {
        opacity: 0.08;
      }

      /* Icon styling matching Google Material Symbols */
      .mcp-gemini-button-base .mcp-button-icon {
        width: 16px;
        height: 16px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 16px;
        line-height: 1;
        font-family: 'Material Symbols Outlined', 'Google Material Icons';
      }

      /* Dark mode support */
      @media (prefers-color-scheme: dark) {
        .mcp-gemini-button-base {
          color: #e8eaed;
        }

        .mcp-gemini-button-base:hover {
          background-color: rgba(232, 234, 237, 0.04);
        }

        .mcp-gemini-button-base:active {
          background-color: rgba(232, 234, 237, 0.08);
        }

        .mcp-gemini-button-base.mcp-button-active {
          background-color: rgba(138, 180, 248, 0.12);
          color: #8ab4f8;
        }

        .mcp-gemini-button-base.mcp-button-active:hover {
          background-color: rgba(138, 180, 248, 0.16);
        }
      }

      /* High contrast mode support */
      @media (prefers-contrast: high) {
        .mcp-gemini-button-base {
          border: 1px solid currentColor;
        }

        .mcp-gemini-button-base:focus-visible {
          outline-width: 3px;
        }
      }

      /* Reduced motion support */
      @media (prefers-reduced-motion: reduce) {
        .mcp-gemini-button-base {
          transition: none;
        }

        .mcp-gemini-button-base:active {
          transform: none;
        }

        .mcp-gemini-button-base::before {
          transition: none;
        }
      }

      /* Integration with Gemini's toolbox drawer layout */
      .leading-actions-wrapper .mcp-gemini-button-base,
      .input-area .mcp-gemini-button-base,
      .chat-input-actions .mcp-gemini-button-base {
        margin: 0 2px;
      }

      /* Ensure proper stacking with Gemini's UI elements */
      .mcp-gemini-button-base {
        position: relative;
        z-index: 1;
      }

      /* Match the exact styling of toolbox drawer items when in sidebar */
      .toolbox-drawer-item-button .mcp-gemini-button-base,
      .mcp-gemini-button-base.toolbox-style {
        width: 100%;
        height: 48px;
        padding: 12px 16px;
        margin: 0;
        border-radius: 0;
        justify-content: flex-start;
        gap: 12px;
        font-size: 14px;
        line-height: 20px;
      }

      .toolbox-drawer-item-button .mcp-gemini-button-base .mcp-button-icon,
      .mcp-gemini-button-base.toolbox-style .mcp-button-icon {
        width: 24px;
        height: 24px;
        font-size: 24px;
        margin-right: 12px;
      }

      .toolbox-drawer-item-button .mcp-gemini-button-base .mcp-gemini-button-text,
      .mcp-gemini-button-base.toolbox-style .mcp-gemini-button-text {
        text-align: left;
        flex: 1;
      }

      /* Compact Telemetry & Layout Pill next to MCP button */
      #mcp-gemini-telemetry-pill,
      .mcp-gemini-telemetry-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 28px;
        padding: 0 8px;
        margin: 0 2px;
        max-width: 100%;
        min-width: 0;
        flex-shrink: 1;
        box-sizing: border-box;
        border: 1px solid rgba(60, 64, 67, 0.16);
        border-radius: 9999px;
        background: rgba(248, 250, 252, 0.88);
        color: #3c4043;
        font-family: 'Google Sans', Roboto, Arial, sans-serif;
        font-size: 11.5px;
        font-weight: 500;
        line-height: 1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
        user-select: none;
        transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.12s ease;
        position: relative;
        z-index: 1;
      }

      @media (max-width: 680px) {
        #mcp-gemini-telemetry-pill .mcp-gemini-pill-sep,
        #mcp-gemini-telemetry-pill .mcp-gemini-pill-layout {
          display: none;
        }
        #mcp-gemini-telemetry-pill,
        .mcp-gemini-telemetry-pill {
          padding: 0 7px;
          gap: 4px;
        }
      }

      .mcp-gemini-telemetry-pill:hover {
        background: rgba(241, 245, 249, 0.98);
        border-color: rgba(26, 115, 232, 0.38);
        color: #1f1f1f;
      }

      .mcp-gemini-telemetry-pill:active {
        transform: scale(0.97);
      }

      .mcp-gemini-telemetry-pill:focus-visible {
        outline: 2px solid #1a73e8;
        outline-offset: 2px;
      }

      .mcp-gemini-telemetry-pill .mcp-gemini-pill-dot {
        width: 7px;
        height: 7px;
        border-radius: 9999px;
        background: #94a3b8;
        flex-shrink: 0;
        transition: background-color 0.16s ease, box-shadow 0.16s ease;
      }

      .mcp-gemini-telemetry-pill.state-connected .mcp-gemini-pill-dot {
        background: #059669;
        box-shadow: 0 0 0 2px rgba(5, 150, 105, 0.18);
      }

      .mcp-gemini-telemetry-pill.state-connecting .mcp-gemini-pill-dot {
        background: #d97706;
        box-shadow: 0 0 0 2px rgba(217, 119, 6, 0.2);
      }

      .mcp-gemini-telemetry-pill.state-disconnected .mcp-gemini-pill-dot {
        background: #e11d48;
      }

      .mcp-gemini-telemetry-pill.state-disabled .mcp-gemini-pill-dot {
        background: #94a3b8;
      }

      .mcp-gemini-telemetry-pill .mcp-gemini-pill-sep {
        opacity: 0.45;
      }

      .mcp-gemini-telemetry-pill .mcp-gemini-pill-layout {
        color: #5f6368;
        font-weight: 500;
      }

      @media (prefers-color-scheme: dark) {
        .mcp-gemini-telemetry-pill {
          background: rgba(30, 34, 45, 0.86);
          border-color: rgba(255, 255, 255, 0.14);
          color: #e2e8f0;
        }

        .mcp-gemini-telemetry-pill:hover {
          background: rgba(40, 46, 60, 0.96);
          border-color: rgba(52, 211, 153, 0.44);
          color: #f8fafc;
        }

        .mcp-gemini-telemetry-pill.state-connected .mcp-gemini-pill-dot {
          background: #34d399;
          box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.22);
        }

        .mcp-gemini-telemetry-pill.state-connecting .mcp-gemini-pill-dot {
          background: #fbbf24;
        }

        .mcp-gemini-telemetry-pill.state-disconnected .mcp-gemini-pill-dot {
          background: #fb7185;
        }

        .mcp-gemini-telemetry-pill .mcp-gemini-pill-layout {
          color: #94a3b8;
        }
      }

      body.dark-theme .mcp-gemini-telemetry-pill {
        background: rgba(30, 34, 45, 0.86);
        border-color: rgba(255, 255, 255, 0.14);
        color: #e2e8f0;
      }

      body.dark-theme .mcp-gemini-telemetry-pill:hover {
        background: rgba(40, 46, 60, 0.96);
        border-color: rgba(52, 211, 153, 0.44);
        color: #f8fafc;
      }

      body.dark-theme .mcp-gemini-telemetry-pill.state-connected .mcp-gemini-pill-dot {
        background: #34d399;
        box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.22);
      }

      body.dark-theme .mcp-gemini-telemetry-pill.state-connecting .mcp-gemini-pill-dot {
        background: #fbbf24;
      }

      body.dark-theme .mcp-gemini-telemetry-pill.state-disconnected .mcp-gemini-pill-dot {
        background: #fb7185;
      }

      body.dark-theme .mcp-gemini-telemetry-pill .mcp-gemini-pill-layout {
        color: #94a3b8;
      }

      @media (prefers-reduced-motion: reduce) {
        .mcp-gemini-telemetry-pill {
          transition: none;
        }
        .mcp-gemini-telemetry-pill:active {
          transform: none;
        }
      }
    `;
  }

  /**
   * Inject Gemini-specific button styles into the page
   */
  private injectGeminiButtonStyles(): void {
    if (this.geminiStylesInjected) {
      this.context.logger.debug('Gemini button styles already injected, skipping');
      return;
    }

    try {
      const styleId = 'mcp-gemini-button-styles';
      const existingStyles = document.getElementById(styleId);
      if (existingStyles) {
        existingStyles.remove();
      }

      const styleElement = document.createElement('style');
      styleElement.id = styleId;
      styleElement.textContent = this.getGeminiButtonStyles();
      document.head.appendChild(styleElement);

      this.geminiStylesInjected = true;
      this.context.logger.debug('Gemini button styles injected successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject Gemini button styles:', error);
    }
  }

  private setupUrlTracking(): void {
    if (!this.urlCheckInterval) {
      this.urlCheckInterval = setInterval(() => {
        const currentUrl = window.location.href;
        if (currentUrl !== this.lastUrl) {
          this.context.logger.debug(`URL changed from ${this.lastUrl} to ${currentUrl}`);

          // Emit page changed event
          if (this.onPageChanged) {
            this.onPageChanged(currentUrl, this.lastUrl);
          }

          this.lastUrl = currentUrl;
        }
      }, 1000); // Check every second
    }
  }

  // New architecture integration methods

  private setupStoreEventListeners(): void {
    if (this.storeEventListenersSetup) {
      this.context.logger.warn(`Store event listeners already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.context.logger.debug(`Setting up store event listeners for Gemini adapter instance #${this.instanceId}`);

    // Listen for tool execution events from the store
    this.context.eventBus.on('tool:execution-completed', (data) => {
      this.context.logger.debug('Tool execution completed:', data);
      // Handle auto-actions based on store state
      this.handleToolExecutionCompleted(data);
    });

    // Listen for UI state changes
    this.context.eventBus.on('ui:sidebar-toggle', (data) => {
      this.context.logger.debug('Sidebar toggled:', data);
    });

    this.storeEventListenersSetup = true;
  }

  private setupDOMObservers(): void {
    if (this.domObserversSetup) {
      this.context.logger.warn(`DOM observers already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.context.logger.debug(`Setting up DOM observers for Gemini adapter instance #${this.instanceId}`);

    // Set up mutation observer to detect page changes and re-inject UI if needed
    this.mutationObserver = new MutationObserver((mutations) => {
      let shouldReinject = false;

      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          // Check if our MCP popover or telemetry pill was removed by Angular re-render
          if (!document.getElementById('mcp-popover-container') || !this.isTelemetryPillInjected()) {
            shouldReinject = true;
            break;
          }
        }
      }

      if (shouldReinject) {
        this.scheduleDebouncedReinjection();
      }
    });

    // Start observing
    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
    
    this.domObserversSetup = true;
  }

  private scheduleDebouncedReinjection(): void {
    if (this.observerDebounceTimeoutId) return;
    this.observerDebounceTimeoutId = setTimeout(() => {
      this.observerDebounceTimeoutId = null;
      if (this.currentStatus !== 'active') return;
      const insertionPoint = this.findButtonInsertionPoint();
      if (!insertionPoint) return;

      if (!document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover removed, attempting to re-inject');
        this.injectMCPPopover(insertionPoint);
      } else if (!this.isTelemetryPillInjected()) {
        this.injectTelemetryPill(insertionPoint);
      }
    }, OBSERVER_REINJECT_DEBOUNCE_MS);
  }

  private setupUIIntegration(): void {
    // Allow multiple calls for UI integration (for re-injection after page changes)
    // but log it for debugging
    if (this.uiIntegrationSetup) {
      this.context.logger.debug(`UI integration already set up for instance #${this.instanceId}, re-injecting for page changes`);
    } else {
      this.context.logger.debug(`Setting up UI integration for Gemini adapter instance #${this.instanceId}`);
      this.uiIntegrationSetup = true;
    }

    // Wait for page to be ready, then inject MCP popover
    this.waitForPageReady().then(() => {
      this.injectMCPPopoverWithRetry();
    }).catch((error) => {
      this.context.logger.error('Failed to wait for page ready for MCP popover injection:', error);
      // Don't set up periodic check if we can't find insertion point
      return;
    });

    // Set up periodic check to ensure popover stays injected
    // this.setupPeriodicPopoverCheck();
  }

  private async waitForPageReady(): Promise<void> {
    const maxAttempts = 15;
    await bgDelay(100);
    for (let attempts = 1; attempts <= maxAttempts; attempts++) {
      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.context.logger.debug(`Page ready for MCP popover injection (attempt ${attempts}/${maxAttempts})`);
        return;
      }
      if (attempts >= maxAttempts) {
        this.context.logger.warn(`Failed to find button insertion point after ${maxAttempts} attempts, giving up`);
        throw new Error(`Could not find insertion point after ${maxAttempts} attempts`);
      }
      this.context.logger.debug(`Button insertion point not found, retrying... (attempt ${attempts}/${maxAttempts})`);
      await bgDelay(500);
    }
  }

  private injectMCPPopoverWithRetry(maxRetries: number = 5): void {
    const attemptInjection = (attempt: number) => {
      this.context.logger.debug(`Attempting MCP popover injection (attempt ${attempt}/${maxRetries})`);

      // Check if popover already exists
      if (document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover already exists');
        if (!this.isTelemetryPillInjected()) {
          const insertionPoint = this.findButtonInsertionPoint();
          if (insertionPoint) {
            this.injectTelemetryPill(insertionPoint);
          }
        }
        return;
      }

      // Find insertion point
      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.injectMCPPopover(insertionPoint);
      } else if (attempt < maxRetries) {
        // Retry after delay
        this.context.logger.debug(`Insertion point not found, retrying in 1 second (attempt ${attempt}/${maxRetries})`);
        setTimeout(() => attemptInjection(attempt + 1), 1000);
      } else {
        this.context.logger.warn('Failed to inject MCP popover after maximum retries');
      }
    };

    attemptInjection(1);
  }

  private setupPeriodicPopoverCheck(): void {
    // Check every 5 seconds if the popover is still there
    if (!this.popoverCheckInterval) {
      this.popoverCheckInterval = setInterval(() => {
        if (!document.getElementById('mcp-popover-container')) {
          // Only attempt re-injection if we can find an insertion point
          const insertionPoint = this.findButtonInsertionPoint();
          if (insertionPoint) {
            this.context.logger.debug('MCP popover missing, attempting to re-inject');
            this.injectMCPPopoverWithRetry(3); // Fewer retries for periodic checks
          }
        }
      }, 5000);
    }
  }

  private cleanupDOMObservers(): void {
    this.context.logger.debug('Cleaning up DOM observers for Gemini adapter');

    if (this.observerDebounceTimeoutId) {
      clearTimeout(this.observerDebounceTimeoutId);
      this.observerDebounceTimeoutId = null;
    }

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
  }

  private unmountPopoverRoot(): void {
    if (!this.popoverRoot) return;
    try {
      this.popoverRoot.unmount();
    } catch {
      // ignore unmount error if host root was already detached
    }
    this.popoverRoot = null;
  }

  private cleanupUIIntegration(): void {
    this.context.logger.debug('Cleaning up UI integration for Gemini adapter');

    this.unmountPopoverRoot();
    this.cleanupTelemetryPill();

    // Remove MCP popover if it exists
    const popoverContainer = document.getElementById('mcp-popover-container');
    if (popoverContainer) {
      popoverContainer.remove();
    }

    this.mcpPopoverContainer = null;
  }

  private handleToolExecutionCompleted(data: any): void {
    this.context.logger.debug('Handling tool execution completion in Gemini adapter:', data);

    // Use the base class method to check if we should handle events
    if (!this.shouldHandleEvents()) {
      this.context.logger.debug('Gemini adapter should not handle events, ignoring tool execution event');
      return;
    }

    // Get current UI state from stores to determine auto-actions
    const uiState = this.context.stores.ui;
    if (uiState && data.execution) {
      // Handle auto-insert, auto-submit based on store state
      // This integrates with the new architecture's state management
      this.context.logger.debug('Tool execution handled with new architecture integration');
    }
  }

  private findButtonInsertionPoint(): { container: Element; insertAfter: Element | null } | null {
    this.context.logger.debug('Finding button insertion point for MCP popover');

    // Try primary selector first using getSelector method
    const buttonInsertionSelector = this.getSelector('buttonInsertionContainer');
    const selectors = buttonInsertionSelector.split(', ');
    
    for (const selector of selectors) {
      const wrapper = document.querySelector(selector.trim());
      if (wrapper) {
        this.context.logger.debug(`Found insertion point: ${selector.trim()}`);
        const btns = wrapper.querySelectorAll('button');
        const after = btns.length > 1 ? btns[1] : btns.length > 0 ? btns[0] : null;
        return { container: wrapper, insertAfter: after };
      }
    }

    // Try fallback selectors
    const fallbackSelectors = [
      '.input-area .actions',
      '.chat-input-actions',
      '.conversation-input .actions'
    ];

    for (const selector of fallbackSelectors) {
      const container = document.querySelector(selector);
      if (container) {
        this.context.logger.debug(`Found fallback insertion point: ${selector}`);
        return { container, insertAfter: null };
      }
    }

    this.context.logger.debug('Could not find suitable insertion point for MCP popover');
    return null;
  }

  private injectMCPPopover(insertionPoint: { container: Element; insertAfter: Element | null }): void {
    this.context.logger.debug('Injecting MCP popover into Gemini interface');

    try {
      // Check if popover already exists
      if (document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover already exists, skipping injection');
        return;
      }

      // Create container for the popover
      const reactContainer = document.createElement('div');
      reactContainer.id = 'mcp-popover-container';
      reactContainer.style.display = 'inline-flex';
      reactContainer.style.alignItems = 'center';
      reactContainer.style.height = '28px';
      reactContainer.style.margin = '0 2px';
      reactContainer.style.maxWidth = '100%';
      reactContainer.style.minWidth = '0';

      // Insert at appropriate location
      const { container, insertAfter } = insertionPoint;
      if (insertAfter && insertAfter.parentNode === container) {
        container.insertBefore(reactContainer, insertAfter.nextSibling);
        this.context.logger.debug('Inserted popover container after specified element');
      } else {
        container.appendChild(reactContainer);
        this.context.logger.debug('Appended popover container to container element');
      }

      // Store reference
      this.mcpPopoverContainer = reactContainer;

      // Render the React MCP Popover using the new architecture
      this.renderMCPPopover(reactContainer);

      // Inject lightweight Telemetry & Layout Pill beside the MCP button
      this.injectTelemetryPill(insertionPoint);

      this.context.logger.debug('MCP popover injected and rendered successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject MCP popover:', error);
    }
  }

  private renderMCPPopover(container: HTMLElement): void {
    this.context.logger.debug('Rendering MCP popover with new architecture integration');

    try {
      // Import React and ReactDOM dynamically to avoid bundling issues
      import('react').then(React => {
        import('react-dom/client').then(ReactDOM => {
          import('../../components/mcpPopover/mcpPopover').then(({ MCPPopover }) => {
            // Create toggle state manager that integrates with new stores
            const toggleStateManager = this.createToggleStateManager();

            // Create adapter button configuration for Gemini styling
            const adapterButtonConfig = {
              className: 'mcp-gemini-button-base',
              contentClassName: 'mcp-gemini-button-content',
              textClassName: 'mcp-gemini-button-text',
              activeClassName: 'mcp-button-active'
            };

            // Guard against adapter deactivation or container detachment during dynamic import
            if (this.currentStatus !== 'active' || !container.isConnected) {
              return;
            }

            // Create React root and render
            this.unmountPopoverRoot();
            const root = ReactDOM.createRoot(container);
            this.popoverRoot = root;
            root.render(
              React.createElement(MCPPopover, {
                toggleStateManager: toggleStateManager,
                adapterButtonConfig: adapterButtonConfig,
                adapterName: this.name
              })
            );

            this.context.logger.debug('MCP popover rendered successfully with new architecture');
          }).catch(error => {
            this.context.logger.error('Failed to import MCPPopover component:', error);
          });
        }).catch(error => {
          this.context.logger.error('Failed to import ReactDOM:', error);
        });
      }).catch(error => {
        this.context.logger.error('Failed to import React:', error);
      });
    } catch (error) {
      this.context.logger.error('Failed to render MCP popover:', error);
    }
  }

  private createToggleStateManager() {
    const context = this.context;
    const getUIStore = () =>
      typeof context.stores.ui?.getState === 'function'
        ? context.stores.ui.getState()
        : useUIStore.getState();

    // Create the state manager object
    const stateManager = {
      getState: () => {
        try {
          const uiState = getUIStore();
          const mcpEnabled = uiState?.mcpEnabled ?? false;
          const autoInsert = uiState?.preferences?.autoInsert ?? false;
          const autoSubmit = uiState?.preferences?.autoSubmit ?? false;
          const autoExecute = uiState?.preferences?.autoExecute ?? false;

          context.logger.debug(
            `Getting MCP toggle state: mcpEnabled=${mcpEnabled}, autoInsert=${autoInsert}, autoSubmit=${autoSubmit}, autoExecute=${autoExecute}`
          );

          return {
            mcpEnabled,
            autoInsert,
            autoSubmit,
            autoExecute,
          };
        } catch (error) {
          context.logger.error('Error getting toggle state:', error);
          return {
            mcpEnabled: false,
            autoInsert: false,
            autoSubmit: false,
            autoExecute: false,
          };
        }
      },

      setMCPEnabled: (enabled: boolean) => {
        context.logger.debug(`Setting MCP ${enabled ? 'enabled' : 'disabled'} - controlling sidebar visibility via MCP state`);

        try {
          const uiState = getUIStore();
          if (uiState?.setMCPEnabled) {
            if (uiState.mcpEnabled !== enabled) {
              uiState.setMCPEnabled(enabled, 'mcp-popover-toggle');
            }
          } else if (uiState?.setSidebarVisibility) {
            uiState.setSidebarVisibility(enabled, 'mcp-popover-toggle-fallback');
          }

          const sidebarManager = (window as any).activeSidebarManager;
          if (sidebarManager) {
            if (enabled) {
              sidebarManager.show().catch((error: any) => {
                context.logger.error('Error showing sidebar:', error);
              });
            } else {
              Promise.resolve(sidebarManager.hide()).catch((error: any) => {
                context.logger.error('Error hiding sidebar:', error);
              });
            }
          }
        } catch (error) {
          context.logger.error('Error in setMCPEnabled:', error);
        }

        stateManager.updateUI();
        this.updateTelemetryPill();
      },

      setAutoInsert: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Insert ${enabled ? 'enabled' : 'disabled'}`);
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoInsert !== enabled) {
          uiState.updatePreferences({ autoInsert: enabled });
        }
        stateManager.updateUI();
      },

      setAutoSubmit: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Submit ${enabled ? 'enabled' : 'disabled'}`);
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoSubmit !== enabled) {
          uiState.updatePreferences({ autoSubmit: enabled });
        }
        stateManager.updateUI();
      },

      setAutoExecute: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Execute ${enabled ? 'enabled' : 'disabled'}`);
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoExecute !== enabled) {
          uiState.updatePreferences({ autoExecute: enabled });
        }
        stateManager.updateUI();
      },

      updateUI: () => {
        context.logger.debug('Updating MCP popover UI');

        // Dispatch custom event to update the popover
        const popoverContainer = document.getElementById('mcp-popover-container');
        if (popoverContainer) {
          const currentState = stateManager.getState();
          const event = new CustomEvent('mcp:update-toggle-state', {
            detail: { toggleState: currentState }
          });
          popoverContainer.dispatchEvent(event);
        }
      }
    };

    return stateManager;
  }

  /**
   * Public method to manually inject MCP popover (for debugging or external calls)
   */
  public injectMCPPopoverManually(): void {
    this.context.logger.debug('Manual MCP popover injection requested');
    this.injectMCPPopoverWithRetry();
  }

  /**
   * Check if MCP popover is currently injected
   */
  public isMCPPopoverInjected(): boolean {
    return !!document.getElementById('mcp-popover-container');
  }

  /**
   * Get selector from configuration with fallback
   */
  private getSelector(selectorName: keyof AdapterConfig['selectors']): string {
    if (this.config?.selectors[selectorName]) {
      return this.config.selectors[selectorName];
    }
    
    // Fallback to legacy selectors
    const fallbackMap: Record<keyof AdapterConfig['selectors'], string> = {
      chatInput: this.fallbackSelectors.CHAT_INPUT,
      submitButton: this.fallbackSelectors.SUBMIT_BUTTON,
      fileUploadButton: this.fallbackSelectors.FILE_UPLOAD_BUTTON,
      fileInput: this.fallbackSelectors.FILE_INPUT,
      mainPanel: this.fallbackSelectors.MAIN_PANEL,
      dropZone: this.fallbackSelectors.DROP_ZONE,
      filePreview: this.fallbackSelectors.FILE_PREVIEW,
      buttonInsertionContainer: this.fallbackSelectors.BUTTON_INSERTION_CONTAINER,
      fallbackInsertion: this.fallbackSelectors.FALLBACK_INSERTION,
      // Optional selectors - return empty string if not in fallback
      newChatButton: '',
      conversationHistory: '',
      conversationItem: '',
      messageContainer: '',
      userMessage: '',
      aiMessage: '',
      loadingIndicator: '',
      typingIndicator: '',
      toolbar: '',
      toolbarActions: '',
      settingsButton: '',
      optionsMenu: '',
      voiceInputButton: '',
      modelSelector: '',
      responseActions: '',
      copyButton: '',
      regenerateButton: '',
      shareButton: '',
      errorMessage: '',
      retryButton: ''
    };
    
    return fallbackMap[selectorName] || '';
  }

  /**
   * Initialize configuration from remote config or defaults
   */
  private async initializeConfig(): Promise<void> {
    try {
      // Initialize the config manager with context
      adapterConfigManager.initialize(this.context);
      
      // Load configuration
      this.config = await adapterConfigManager.getAdapterConfig('gemini');
      this.context?.logger.debug('[GeminiAdapter] Configuration loaded successfully');
    } catch (error) {
      this.context?.logger.warn('[GeminiAdapter] Failed to load configuration, using defaults:', error);
      this.config = null; // Will use fallback selectors
    }
  }

  /**
   * Listen for remote config updates
   */
  private setupConfigUpdateListener(): void {
    // Listen for remote config updates
    this.context?.eventBus.on('remote-config:updated', (data) => {
      if (data.changes.includes('gemini_adapter_config')) {
        this.context?.logger.debug('[GeminiAdapter] Remote config updated, refreshing configuration');
        this.refreshConfig();
      }
    });
  }

  /**
   * Refresh configuration from remote config
   */
  private async refreshConfig(): Promise<void> {
    try {
      // Clear cache for this adapter
      adapterConfigManager.clearCache('gemini');
      
      // Reload configuration
      this.config = await adapterConfigManager.getAdapterConfig('gemini');
      this.context?.logger.debug('[GeminiAdapter] Configuration refreshed successfully');
    } catch (error) {
      this.context?.logger.warn('[GeminiAdapter] Failed to refresh configuration:', error);
    }
  }

  private async injectFileDropListener(): Promise<boolean> {
    try {
      const listenerUrl = this.context.chrome.runtime.getURL('dragDropListener.js');
      const scriptEl = document.createElement('script');
      scriptEl.src = listenerUrl;
      
      await new Promise<void>((resolve, reject) => {
        scriptEl.onload = () => resolve();
        scriptEl.onerror = () => reject(new Error('Failed to load drop listener script'));
        (document.head || document.documentElement).appendChild(scriptEl);
      });
      
      scriptEl.remove();
      return true;
    } catch (error) {
      this.context.logger.error('Failed to inject file drop listener:', error);
      return false;
    }
  }

  private readFileAsDataURL(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  private async checkFilePreview(): Promise<boolean> {
    await bgDelay(500);
    const filePreview = document.querySelector(this.getSelector('filePreview'));
    if (filePreview) {
      this.context.logger.debug('File preview element found after attachment');
      return true;
    }
    this.context.logger.warn('File preview element not found after attachment');
    return false;
  }

  private emitExecutionCompleted(toolName: string, parameters: any, result: any): void {
    this.context.eventBus.emit('tool:execution-completed', {
      execution: {
        id: this.generateCallId(),
        toolName,
        parameters,
        result,
        timestamp: Date.now(),
        status: 'success'
      }
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context.eventBus.emit('tool:execution-failed', {
      toolName,
      error,
      callId: this.generateCallId()
    });
  }

  private generateCallId(): string {
    return `gemini-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * Check if the sidebar is properly available after navigation
   */
  private checkAndRestoreSidebar(): void {
    this.context.logger.debug('Checking sidebar state after page navigation');

    try {
      // Check if there's an active sidebar manager
      const activeSidebarManager = (window as any).activeSidebarManager;
      
      if (!activeSidebarManager) {
        this.context.logger.warn('No active sidebar manager found after navigation');
        return;
      }

      // Sidebar manager exists, just ensure MCP popover connection is working
      this.ensureMCPPopoverConnection();
      
    } catch (error) {
      this.context.logger.error('Error checking sidebar state after navigation:', error);
    }
  }

  /**
   * Ensure MCP popover is properly connected to the sidebar after navigation
   */
  private ensureMCPPopoverConnection(): void {
    this.context.logger.debug('Ensuring MCP popover connection after navigation');
    
    try {
      // Check if MCP popover is still injected
      if (!this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover missing after navigation, re-injecting');
        this.injectMCPPopoverWithRetry(3);
      } else {
        this.context.logger.debug('MCP popover is still present after navigation');
        if (!this.isTelemetryPillInjected()) {
          const insertionPoint = this.findButtonInsertionPoint();
          if (insertionPoint) {
            this.injectTelemetryPill(insertionPoint);
          }
        } else {
          this.updateTelemetryPill();
        }
      }
    } catch (error) {
      this.context.logger.error('Error ensuring MCP popover connection:', error);
    }
  }

  // --- Lightweight Telemetry & Layout Pill (#mcp-gemini-telemetry-pill) ---

  private isTelemetryPillInjected(): boolean {
    if (this.telemetryPillElement?.isConnected) return true;
    return Boolean(document.getElementById(TELEMETRY_PILL_ID));
  }

  private setupTelemetrySubscriptions(): void {
    this.cleanupTelemetrySubscriptions();

    try {
      this.storeUnsubscribers.push(
        useConnectionStore.subscribe(() => {
          this.updateTelemetryPill();
        }),
      );
      this.storeUnsubscribers.push(
        useToolStore.subscribe(() => {
          this.updateTelemetryPill();
        }),
      );
      this.storeUnsubscribers.push(
        useUIStore.subscribe(() => {
          this.updateTelemetryPill();
        }),
      );
    } catch {
      // ignore if store subscription fails during teardown
    }

    const browserApi = getBrowserApi();
    if (browserApi?.storage?.onChanged?.addListener) {
      this.layoutStorageChangeHandler = (changes, areaName) => {
        if (areaName === 'local' && changes?.[CHAT_LAYOUT_STORAGE_KEY]) {
          this.updateTelemetryPill();
        }
      };
      try {
        browserApi.storage.onChanged.addListener(this.layoutStorageChangeHandler);
      } catch {
        this.layoutStorageChangeHandler = null;
      }
    }

    this.updateTelemetryPill();
  }

  private cleanupTelemetrySubscriptions(): void {
    for (const unsub of this.storeUnsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.storeUnsubscribers = [];

    if (this.layoutStorageChangeHandler) {
      const browserApi = getBrowserApi();
      try {
        browserApi?.storage?.onChanged?.removeListener?.(this.layoutStorageChangeHandler);
      } catch {
        // ignore invalidated extension context
      }
      this.layoutStorageChangeHandler = null;
    }
  }

  private openSidebarFallback(toggle: boolean): void {
    try {
      const uiState = useUIStore.getState();
      const targetVisible = toggle ? !uiState.sidebar.isVisible : true;
      uiState.setSidebarVisibility(targetVisible, 'telemetry-pill');

      const sidebarManager = (window as any).activeSidebarManager;
      if (sidebarManager) {
        if (targetVisible) {
          Promise.resolve(sidebarManager.show?.()).catch(() => undefined);
        } else {
          Promise.resolve(sidebarManager.hide?.()).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }
  }

  private cycleChatLayoutMode(): void {
    const order: ChatLayoutMode[] = ['pro-wide', 'ultra-wide', 'native'];
    const current = normalizeChatLayoutMode(this.chatLayout.getMode());
    const next = order[(order.indexOf(current) + 1) % order.length];
    this.chatLayout.setMode(next);

    try {
      const browserApi = getBrowserApi();
      const maybePromise = browserApi?.storage?.local?.set?.({ [CHAT_LAYOUT_STORAGE_KEY]: next });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => undefined);
      }
    } catch {
      // ignore invalidated context
    }

    this.updateTelemetryPill();
  }

  private injectTelemetryPill(insertionPoint: { container: Element; insertAfter: Element | null }): void {
    if (this.currentStatus !== 'active') return;
    if (this.isTelemetryPillInjected()) return;

    try {
      const pill = document.createElement('button');
      pill.id = TELEMETRY_PILL_ID;
      pill.type = 'button';
      pill.className = 'mcp-gemini-telemetry-pill state-disconnected';
      pill.setAttribute('aria-label', 'MCP Hub status & Pro Chat Layout (open Powertools Dashboard)');

      const dot = document.createElement('span');
      dot.className = 'mcp-gemini-pill-dot';
      dot.setAttribute('aria-hidden', 'true');

      const statusSpan = document.createElement('span');
      statusSpan.className = 'mcp-gemini-pill-status';
      statusSpan.textContent = 'Hub';

      const sepSpan = document.createElement('span');
      sepSpan.className = 'mcp-gemini-pill-sep';
      sepSpan.setAttribute('aria-hidden', 'true');
      sepSpan.textContent = '·';

      const layoutSpan = document.createElement('span');
      layoutSpan.className = 'mcp-gemini-pill-layout';
      layoutSpan.textContent = 'Wide';

      pill.appendChild(dot);
      pill.appendChild(statusSpan);
      pill.appendChild(sepSpan);
      pill.appendChild(layoutSpan);

      pill.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();

        if (event.altKey) {
          this.cycleChatLayoutMode();
          return;
        }
        if (event.shiftKey) {
          this.openSidebarFallback(true);
          return;
        }

        const browserApi = getBrowserApi();
        try {
          if (browserApi?.runtime?.id && typeof browserApi.runtime.sendMessage === 'function') {
            const p = browserApi.runtime.sendMessage({ type: 'mcp:open-dashboard' });
            if (p && typeof (p as Promise<unknown>).catch === 'function') {
              (p as Promise<unknown>).catch(() => {
                this.openSidebarFallback(false);
              });
            }
            return;
          }
        } catch {
          // fall through to sidebar fallback
        }
        this.openSidebarFallback(false);
      });

      const popover = this.mcpPopoverContainer?.isConnected
        ? this.mcpPopoverContainer
        : document.getElementById('mcp-popover-container');
      if (popover && popover.parentNode) {
        popover.parentNode.insertBefore(pill, popover.nextSibling);
      } else {
        const { container, insertAfter } = insertionPoint;
        if (insertAfter && insertAfter.parentNode === container) {
          container.insertBefore(pill, insertAfter.nextSibling);
        } else {
          container.appendChild(pill);
        }
      }

      this.telemetryPillElement = pill;
      this.updateTelemetryPill();
    } catch (error) {
      this.context.logger.debug('Failed to inject Gemini telemetry pill:', error);
    }
  }

  private updateTelemetryPill(): void {
    const pill = this.telemetryPillElement?.isConnected
      ? this.telemetryPillElement
      : (document.getElementById(TELEMETRY_PILL_ID) as HTMLButtonElement | null);
    if (!pill) return;
    this.telemetryPillElement = pill;

    const connStatus = useConnectionStore.getState().status;
    const toolState = useToolStore.getState();
    const enabledCount = toolState.availableTools.filter(t => toolState.enabledTools.has(t.name)).length;
    const uiState = useUIStore.getState();
    const mcpEnabled = uiState.mcpEnabled;
    const speedProfile = uiState.preferences?.automationProfile ?? 'hyper';
    const layoutMode = normalizeChatLayoutMode(this.chatLayout.getMode());

    pill.classList.remove('state-connected', 'state-connecting', 'state-disconnected', 'state-disabled');

    let statusShort: string;
    let statusDetail: string;
    if (!mcpEnabled) {
      pill.classList.add('state-disabled');
      statusShort = 'MCP Off';
      statusDetail = 'MCP Disabled';
    } else if (connStatus === 'connected') {
      pill.classList.add('state-connected');
      statusShort = enabledCount > 0 ? `Hub · ${enabledCount}` : 'Hub';
      statusDetail = `Hub Connected (${enabledCount} tools)`;
    } else if (connStatus === 'connecting' || connStatus === 'reconnecting') {
      pill.classList.add('state-connecting');
      statusShort = 'Hub…';
      statusDetail = 'Hub Connecting…';
    } else {
      pill.classList.add('state-disconnected');
      statusShort = 'Hub Off';
      statusDetail = 'Hub Disconnected';
    }

    const layoutShort = layoutMode === 'ultra-wide' ? 'Ultra' : layoutMode === 'native' ? 'Native' : 'Wide';
    const layoutDetail =
      layoutMode === 'ultra-wide'
        ? 'Ultra Wide (1440px)'
        : layoutMode === 'native'
          ? 'Native'
          : 'Pro Wide (1120px)';

    const statusSpan = pill.querySelector<HTMLElement>('.mcp-gemini-pill-status');
    if (statusSpan) statusSpan.textContent = statusShort;

    const layoutSpan = pill.querySelector<HTMLElement>('.mcp-gemini-pill-layout');
    if (layoutSpan) layoutSpan.textContent = layoutShort;

    pill.title = `${statusDetail} · Speed: ${speedProfile} · Layout: ${layoutDetail}\nClick: Open Dashboard · Shift+Click: Toggle Sidebar · Alt+Click: Cycle Layout`;
  }

  private cleanupTelemetryPill(): void {
    if (this.telemetryPillElement) {
      try {
        this.telemetryPillElement.remove();
      } catch {
        // ignore
      }
      this.telemetryPillElement = null;
    }

    const strayPill = document.getElementById(TELEMETRY_PILL_ID);
    if (strayPill) strayPill.remove();
  }

  // --- First-turn MCP auto-inject ---

  private setupFirstTurnAutoInject(): void {
    if (this.firstTurnListenersSetup) return;

    const browserApi = getBrowserApi();
    try {
      if (browserApi?.storage?.local?.get) {
        const maybePromise = browserApi.storage.local.get(AUTO_INJECT_FIRST_TURN_KEY);
        if (maybePromise && typeof maybePromise.then === 'function') {
          void maybePromise
            .then((result: Record<string, unknown> | undefined) => {
              this.autoInjectFirstTurn = result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false;
            })
            .catch(() => {
              this.autoInjectFirstTurn = true;
            });
        }
      }
    } catch {
      this.autoInjectFirstTurn = true;
    }

    if (browserApi?.storage?.onChanged?.addListener) {
      this.firstTurnStorageChangeHandler = (changes, areaName) => {
        if (areaName === 'local' && changes?.[AUTO_INJECT_FIRST_TURN_KEY]) {
          this.autoInjectFirstTurn = changes[AUTO_INJECT_FIRST_TURN_KEY].newValue !== false;
        }
      };
      try {
        browserApi.storage.onChanged.addListener(this.firstTurnStorageChangeHandler);
      } catch {
        this.firstTurnStorageChangeHandler = null;
      }
    }

    this.firstTurnKeydownHandler = (event: KeyboardEvent) => {
      if (
        event.key !== 'Enter' ||
        event.shiftKey ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }

      const composer = this.resolveComposerContext();
      if (!composer) return;

      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      const inComposer = path.some(
        node => node === composer.input || (node instanceof Node && composer.input.contains(node)),
      );
      if (!inComposer) return;

      this.maybeInterceptFirstTurnSend(event, composer.input);
    };

    this.firstTurnClickHandler = (event: MouseEvent) => {
      if (event.button !== 0 || !event.isTrusted) return;

      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      const button = path.find(node => node instanceof HTMLButtonElement) ?? event.target;
      if (!this.matchesNativeSendControl(button)) return;

      const composer = this.resolveComposerContext();
      if (!composer) return;

      this.maybeInterceptFirstTurnSend(event, composer.input);
    };

    document.addEventListener('keydown', this.firstTurnKeydownHandler, true);
    document.addEventListener('click', this.firstTurnClickHandler, true);
    this.firstTurnListenersSetup = true;
    this.context.logger.debug('First-turn MCP auto-inject capture listeners attached');
  }

  private cleanupFirstTurnAutoInject(): void {
    if (this.firstTurnKeydownHandler) {
      document.removeEventListener('keydown', this.firstTurnKeydownHandler, true);
      this.firstTurnKeydownHandler = null;
    }
    if (this.firstTurnClickHandler) {
      document.removeEventListener('click', this.firstTurnClickHandler, true);
      this.firstTurnClickHandler = null;
    }
    if (this.firstTurnStorageChangeHandler) {
      const browserApi = getBrowserApi();
      try {
        browserApi?.storage?.onChanged?.removeListener?.(this.firstTurnStorageChangeHandler);
      } catch {
        // ignore invalidated extension context
      }
      this.firstTurnStorageChangeHandler = null;
    }
    this.firstTurnListenersSetup = false;
    this.isAutoInjectingFirstTurn = false;
    this.injectedFirstTurnUrl = null;
    this.injectedComposerElement = null;
  }

  private hasAlreadyInjectedCurrentSession(): boolean {
    if (!this.injectedFirstTurnUrl) return false;
    if (!isSameConversationHref(this.injectedFirstTurnUrl, window.location.href)) {
      return false;
    }
    if (this.injectedComposerElement && !this.injectedComposerElement.isConnected) {
      return false;
    }
    return true;
  }

  private isFirstTurnChat(): boolean {
    if (this.hasAlreadyInjectedCurrentSession()) {
      return false;
    }
    return document.querySelectorAll('user-query, model-response').length === 0;
  }

  private getComposerText(editor: HTMLElement): string {
    const raw =
      editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT'
        ? (editor as HTMLTextAreaElement).value
        : typeof editor.innerText === 'string' && editor.innerText.length > 0
          ? editor.innerText
          : editor.textContent ?? '';
    return raw.replace(/\u200B/g, '').trim();
  }

  private hasExistingMcpInstructions(text: string): boolean {
    return (
      text.includes('[SuperAssistant tools') ||
      text.includes('<system>') ||
      text.includes('[SuperAssistant Operational Instructions]')
    );
  }

  private hasInstructionsAtStart(text: string): boolean {
    return (
      text.startsWith('[SuperAssistant tools') ||
      text.startsWith('[SuperAssistant Operational Instructions]') ||
      text.startsWith('<system>')
    );
  }

  private buildCurrentMcpInstructions(): string {
    const toolState = useToolStore.getState();
    const enabledTools = toolState.availableTools
      .filter(tool => toolState.enabledTools.has(tool.name))
      .map(tool => {
        const rawSchema = (tool as unknown as { schema?: unknown }).schema;
        return {
          name: tool.name,
          description: tool.description || '',
          schema:
            typeof rawSchema === 'string' ? rawSchema : JSON.stringify(tool.input_schema || rawSchema || {}),
        };
      });

    if (enabledTools.length === 0) {
      return '';
    }

    const prefs = useUIStore.getState().preferences;
    return generateInstructionsForPreferences(
      {
        promptMode: prefs.promptMode || 'compact',
        customInstructions: prefs.customInstructions,
        customInstructionsEnabled: prefs.customInstructionsEnabled,
        useRtkWithWebCodex: prefs.useRtkWithWebCodex || false,
      },
      enabledTools,
    ).trim();
  }

  private maybeInterceptFirstTurnSend(event: Event, editor: HTMLElement): void {
    if (this.currentStatus !== 'active' || this.isAutoInjectingFirstTurn || this.submitInFlight) {
      return;
    }

    if (this.isGenerating()) {
      return;
    }

    // Defer to inputChips if user already queued chips (prevents double-inject or losing chips)
    if (document.getElementById('mcp-input-chips-host')) {
      return;
    }

    const existingUserText = this.getComposerText(editor);
    if (!existingUserText) {
      return;
    }

    // Condition 1: user preference enabled (default true) & MCP enabled
    if (this.autoInjectFirstTurn === false || useUIStore.getState().mcpEnabled === false) {
      return;
    }

    // Condition 2: MCP Hub connected AND at least 1 tool enabled
    if (useConnectionStore.getState().status !== 'connected') {
      return;
    }
    const toolState = useToolStore.getState();
    const enabledCount = toolState.availableTools.filter(t => toolState.enabledTools.has(t.name)).length;
    if (enabledCount === 0) {
      return;
    }

    // Condition 3: first turn of this conversation & not already injected in this session
    if (!this.isFirstTurnChat()) {
      return;
    }

    // Condition 4: prompt does not already contain MCP instructions
    if (this.hasExistingMcpInstructions(existingUserText)) {
      return;
    }

    const instructions = this.buildCurrentMcpInstructions();
    if (!instructions) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();

    const combinedText = `${instructions}\n\n${existingUserText}`;
    void this.performFirstTurnAutoInjectAndSend(editor, combinedText);
  }

  private selectAllContent(element: HTMLElement): void {
    element.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private writeQuillLines(editorRoot: HTMLElement, text: string): void {
    const hidden = isTabHidden();
    if (!hidden) {
      try {
        editorRoot.focus();
      } catch {
        // ignore focus errors when unfocused
      }
    }
    if (editorRoot.tagName === 'TEXTAREA' || editorRoot.tagName === 'INPUT') {
      (editorRoot as HTMLTextAreaElement).value = text;
    } else if (editorRoot.classList.contains('ql-editor')) {
      this.populateQuillParagraphs(editorRoot, text);
    } else {
      editorRoot.textContent = text;
    }

    this.dispatchBackgroundSafeInputEvents(editorRoot, text);
  }

  private async replaceEditorContent(
    editor: HTMLElement,
    text: string,
    verify: (content: string) => boolean,
  ): Promise<boolean> {
    const editorRoot = (editor.closest('.ql-editor') as HTMLElement | null) ?? editor;

    // 1. When visible & focused, prefer execCommand('insertText') so Quill updates its Delta/undo stack cleanly
    if (
      editorRoot.tagName !== 'TEXTAREA' &&
      editorRoot.tagName !== 'INPUT' &&
      !isTabHidden() &&
      typeof document.hasFocus === 'function' &&
      document.hasFocus()
    ) {
      try {
        this.selectAllContent(editorRoot);
        document.dispatchEvent(new Event('selectionchange'));
        await bgDelay(AUTO_INJECT_SELECTION_SYNC_MS);
        document.execCommand('insertText', false, text);
        editorRoot.dispatchEvent(
          new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }),
        );
        await bgDelay(AUTO_INJECT_RECONCILE_DELAY_MS);
        if (verify(this.getComposerText(editorRoot))) {
          return true;
        }
      } catch {
        // fall through to direct Quill DOM write
      }
    }

    // 2. Direct Quill <p>-line DOM replacement (reliable in unfocused/background Swarm tabs too)
    this.writeQuillLines(editorRoot, text);
    await bgDelay(AUTO_INJECT_RECONCILE_DELAY_MS);
    return verify(this.getComposerText(editorRoot));
  }

  private async performFirstTurnAutoInjectAndSend(editor: HTMLElement, combinedText: string): Promise<void> {
    this.isAutoInjectingFirstTurn = true;
    try {
      const targetEditor = editor.isConnected ? editor : this.resolveComposerContext()?.input ?? null;
      if (!targetEditor) {
        this.context.logger.warn('First-turn auto-inject aborted: Gemini editor disconnected');
        return;
      }

      const replaced = await this.replaceEditorContent(targetEditor, combinedText, after =>
        this.hasInstructionsAtStart(after) || this.hasExistingMcpInstructions(after),
      );
      if (replaced) {
        this.injectedFirstTurnUrl = window.location.href;
        this.injectedComposerElement = targetEditor;
        this.context.logger.debug('First-turn MCP instructions prepended successfully on gemini.google.com');
      } else {
        this.context.logger.warn('First-turn MCP instruction prepend did not verify; sending current prompt');
      }

      const deadline = Date.now() + AUTO_INJECT_SUBMIT_WAIT_MS;
      let sendBtn: HTMLButtonElement | null = null;
      while (Date.now() < deadline) {
        const root = this.resolveComposerRoot(targetEditor);
        if (!this.findVisibleStopControl(root)) {
          sendBtn = this.findUsableSendControl(root);
          if (sendBtn) break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitForConditionOnNodes(
          [root],
          () => {
            const freshRoot = this.resolveComposerRoot(targetEditor);
            return !this.findVisibleStopControl(freshRoot) && Boolean(this.findUsableSendControl(freshRoot));
          },
          Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
        );
      }

      if (sendBtn && sendBtn.isConnected && !this.isControlDisabled(sendBtn)) {
        notifyGeminiSubmission();
        sendBtn.click();
        return;
      }

      notifyGeminiSubmission();
      this.dispatchEnterKeyFallback(targetEditor);
    } catch (error) {
      this.context.logger.error(
        `Error during first-turn MCP auto-inject: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.isAutoInjectingFirstTurn = false;
    }
  }

  private dispatchEnterKeyFallback(editor: HTMLElement): boolean {
    if (!editor.isConnected || this.getComposerText(editor).length === 0) {
      return false;
    }
    editor.focus();
    const enterEvents = ['keydown', 'keypress', 'keyup'] as const;
    for (const eventType of enterEvents) {
      editor.dispatchEvent(
        new KeyboardEvent(eventType, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    return true;
  }

  // --- Swarm Worker Tab Runner ---

  private openSwarmKeepalivePort(): void {
    this.closeSwarmKeepalivePort();
    if (this.swarmCancelled || !this.swarmWorker || this.currentStatus !== 'active') return;

    const browserApi = getBrowserApi();
    if (!browserApi?.runtime?.id || typeof browserApi.runtime.connect !== 'function') return;

    try {
      const port = browserApi.runtime.connect({ name: SWARM_KEEPALIVE_PORT_NAME });
      if (!port) return;
      this.swarmKeepalivePort = port;

      const sendPing = () => {
        if (!this.swarmKeepalivePort || this.swarmCancelled || !this.swarmWorker) return;
        try {
          this.swarmKeepalivePort.postMessage?.({
            type: 'ping',
            workerName: this.swarmWorker.workerName,
            ts: Date.now(),
          });
        } catch {
          // Port likely disconnected; onDisconnect handles cleanup/reconnect.
        }
      };

      port.onDisconnect?.addListener?.(() => {
        if (this.swarmKeepalivePort === port) {
          this.swarmKeepalivePort = null;
        }
        if (this.swarmKeepaliveTimer) {
          clearInterval(this.swarmKeepaliveTimer);
          this.swarmKeepaliveTimer = null;
        }
        if (!this.swarmCancelled && this.swarmWorker !== null && this.currentStatus === 'active') {
          if (this.swarmKeepaliveReconnectTimer) {
            clearTimeout(this.swarmKeepaliveReconnectTimer);
          }
          this.swarmKeepaliveReconnectTimer = setTimeout(() => {
            this.swarmKeepaliveReconnectTimer = null;
            this.openSwarmKeepalivePort();
          }, 1500);
        }
      });

      sendPing();
      this.swarmKeepaliveTimer = setInterval(sendPing, SWARM_KEEPALIVE_PING_MS);
    } catch {
      this.closeSwarmKeepalivePort();
    }
  }

  private closeSwarmKeepalivePort(): void {
    if (this.swarmKeepaliveReconnectTimer) {
      clearTimeout(this.swarmKeepaliveReconnectTimer);
      this.swarmKeepaliveReconnectTimer = null;
    }
    if (this.swarmKeepaliveTimer) {
      clearInterval(this.swarmKeepaliveTimer);
      this.swarmKeepaliveTimer = null;
    }
    if (this.swarmKeepalivePort) {
      const port = this.swarmKeepalivePort;
      this.swarmKeepalivePort = null;
      try {
        port.disconnect?.();
      } catch {
        // ignore already-disconnected port
      }
    }
  }

  private setupSwarmWorkerRunner(): void {
    this.swarmCancelled = false;

    const browserApi = getBrowserApi();
    if (!browserApi?.runtime?.id) return;

    // Listen for Coordinator follow-up prompts targeting this worker tab
    if (!this.swarmRuntimeMessageHandler && browserApi.runtime.onMessage?.addListener) {
      this.swarmRuntimeMessageHandler = (message, _sender, sendResponse) => {
        if (message?.type !== 'mcp:swarm-deliver-prompt') return undefined;
        if (!this.swarmWorker || message.workerName !== this.swarmWorker.workerName) return undefined;

        const promptText = typeof message.prompt === 'string' ? message.prompt.trim() : '';
        if (!promptText) {
          sendResponse({ ok: false, error: 'Empty prompt' });
          return false;
        }

        const workerName = this.swarmWorker.workerName;
        this.swarmTaskQueue = this.swarmTaskQueue.then(() =>
          this.runSwarmWorkerFollowUp(workerName, promptText),
        );
        sendResponse({ ok: true });
        return false;
      };
      try {
        browserApi.runtime.onMessage.addListener(this.swarmRuntimeMessageHandler);
      } catch {
        this.swarmRuntimeMessageHandler = null;
      }
    }

    // Query background SW whether this tab was spawned as a Swarm Worker
    if (typeof browserApi.runtime.sendMessage === 'function') {
      try {
        const resPromise = browserApi.runtime.sendMessage({ type: 'mcp:swarm-worker-ready' });
        Promise.resolve(resPromise)
          .then((response: any) => {
            if (this.swarmCancelled || this.currentStatus !== 'active') return;
            if (!response || response.assigned !== true || typeof response.workerName !== 'string') return;

            const assignment: SwarmWorkerAssignment = {
              workerName: response.workerName,
              role: typeof response.role === 'string' ? response.role : undefined,
              brief: typeof response.brief === 'string' ? response.brief : '',
              model: typeof response.model === 'string' ? response.model : undefined,
              worktreePath: typeof response.worktreePath === 'string' ? response.worktreePath : undefined,
            };

            this.swarmWorker = assignment;
            this.nativeAgentsRail.stop();
            this.openSwarmKeepalivePort();
            this.mountSwarmWorkerBadge(assignment.workerName, 'working');
            this.enableInMemoryWorkerAutomation();
            this.context.logger.debug(`Gemini tab claimed as Swarm Worker "${assignment.workerName}"`);

            this.swarmTaskQueue = this.swarmTaskQueue.then(() =>
              this.runSwarmWorkerInitialBrief(assignment),
            );
          })
          .catch(() => undefined);
      } catch {
        // ignore invalidated context
      }
    }
  }

  private cleanupSwarmWorkerRunner(): void {
    this.swarmCancelled = true;
    for (const abort of Array.from(this.swarmAbortCallbacks)) {
      try {
        abort();
      } catch {
        // ignore
      }
    }
    this.swarmAbortCallbacks.clear();
    this.swarmWorker = null;
    this.selectedSwarmModel = null;
    this.closeSwarmKeepalivePort();

    const browserApi = getBrowserApi();
    if (this.swarmRuntimeMessageHandler && browserApi?.runtime?.onMessage?.removeListener) {
      try {
        browserApi.runtime.onMessage.removeListener(this.swarmRuntimeMessageHandler);
      } catch {
        // ignore
      }
      this.swarmRuntimeMessageHandler = null;
    }

    if (this.swarmWorkerBadge) {
      try {
        this.swarmWorkerBadge.remove();
      } catch {
        // ignore
      }
      this.swarmWorkerBadge = null;
    }

    const strayBadge = document.getElementById(SWARM_WORKER_BADGE_ID);
    if (strayBadge) strayBadge.remove();
  }

  private mountSwarmWorkerBadge(workerName: string, status: 'working' | 'waiting' | 'done' | 'error'): void {
    if (typeof document === 'undefined') return;
    let badge = this.swarmWorkerBadge?.isConnected
      ? this.swarmWorkerBadge
      : document.getElementById(SWARM_WORKER_BADGE_ID);

    if (!badge) {
      badge = document.createElement('div');
      badge.id = SWARM_WORKER_BADGE_ID;
      badge.setAttribute('data-mcp-extension-root', 'true');
      badge.style.position = 'fixed';
      badge.style.top = '10px';
      badge.style.left = '12px';
      badge.style.zIndex = '2147483635';
      badge.style.display = 'inline-flex';
      badge.style.alignItems = 'center';
      badge.style.gap = '6px';
      badge.style.height = '26px';
      badge.style.padding = '0 10px';
      badge.style.borderRadius = '9999px';
      badge.style.background = 'rgba(15, 18, 26, 0.90)';
      badge.style.border = '1px solid rgba(52, 211, 153, 0.35)';
      badge.style.color = '#e2e8f0';
      badge.style.fontFamily = "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      badge.style.fontSize = '11.5px';
      badge.style.fontWeight = '600';
      badge.style.boxShadow = '0 4px 14px rgba(0, 0, 0, 0.32)';
      badge.style.backdropFilter = 'blur(12px)';
      badge.style.pointerEvents = 'none';

      const dot = document.createElement('span');
      dot.className = 'mcp-swarm-dot';
      dot.style.width = '7px';
      dot.style.height = '7px';
      dot.style.borderRadius = '9999px';
      dot.style.flexShrink = '0';

      const label = document.createElement('span');
      label.className = 'mcp-swarm-label';

      badge.appendChild(dot);
      badge.appendChild(label);
      (document.body || document.documentElement).appendChild(badge);
      this.swarmWorkerBadge = badge;
    }

    const dotColor =
      status === 'done'
        ? '#34d399'
        : status === 'error'
          ? '#f87171'
          : status === 'waiting'
            ? '#fbbf24'
            : '#38bdf8';
    const dot = badge.querySelector<HTMLElement>('.mcp-swarm-dot');
    if (dot) dot.style.background = dotColor;
    const label = badge.querySelector<HTMLElement>('.mcp-swarm-label');
    if (label) label.textContent = `Worker: ${workerName}`;
  }

  /**
   * Enable Auto Execute / Auto Insert / Auto Submit strictly in-memory for this
   * Swarm Worker tab without mutating persisted `localStorage` preferences.
   */
  private enableInMemoryWorkerAutomation(): void {
    try {
      const uiState = useUIStore.getState();
      if (uiState?.preferences) {
        uiState.preferences.autoExecute = true;
        uiState.preferences.autoInsert = true;
        uiState.preferences.autoSubmit = true;
        uiState.preferences.autoDiscovery = true;
      }
      const win = window as unknown as { __mcpAutomationState?: Record<string, unknown> };
      win.__mcpAutomationState = {
        ...(win.__mcpAutomationState || {}),
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoDiscovery: true,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoExecuteDelay: 0,
      };
    } catch (error) {
      this.context.logger.debug('Failed to apply in-memory worker automation state:', error);
    }
  }

  private waitForConditionOnNodes(
    targets: Array<Node | null | undefined>,
    predicate: () => boolean,
    timeoutMs: number,
    options: MutationObserverInit = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'disabled', 'aria-disabled', 'aria-label', 'hidden', 'style'],
    },
    registerSwarmAbort = false,
  ): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    if (timeoutMs <= 0 || (registerSwarmAbort && this.swarmCancelled)) {
      return Promise.resolve(predicate());
    }

    return new Promise<boolean>(resolve => {
      let settled = false;
      let observer: MutationObserver | null = null;
      let cancelTimeout: (() => void) | null = null;

      const finish = (result: boolean): void => {
        if (settled) return;
        settled = true;
        if (registerSwarmAbort) {
          this.swarmAbortCallbacks.delete(abort);
        }
        try {
          observer?.disconnect();
        } catch {
          // ignore
        }
        try {
          cancelTimeout?.();
        } catch {
          // ignore
        }
        resolve(result);
      };

      const abort = (): void => finish(false);
      if (registerSwarmAbort) {
        this.swarmAbortCallbacks.add(abort);
      }

      if (typeof MutationObserver !== 'undefined') {
        const uniqueTargets = new Set<Node>();
        for (const t of targets) {
          if (t && (t === document || (t as Node).isConnected !== false)) {
            uniqueTargets.add(t);
          }
        }
        if (uniqueTargets.size > 0) {
          observer = new MutationObserver(() => {
            if (predicate()) {
              finish(true);
            }
          });
          for (const target of uniqueTargets) {
            try {
              observer.observe(target, options);
            } catch {
              // ignore unobservable node
            }
          }
        }
      }

      if (predicate()) {
        finish(true);
        return;
      }

      cancelTimeout = bgSetTimeout(() => {
        finish(predicate());
      }, timeoutMs);
    });
  }

  private async waitForComposerMount(timeoutMs = 20_000): Promise<HTMLElement | null> {
    if (this.swarmCancelled || this.currentStatus !== 'active') return null;

    const existing = this.resolveComposerContext();
    if (existing?.input?.isConnected) return existing.input;
    if (timeoutMs <= 0) return null;

    return await new Promise<HTMLElement | null>(resolve => {
      let settled = false;
      let observer: MutationObserver | null = null;
      let cancelTimeout: (() => void) | null = null;
      let cancelFallbackPoll: (() => void) | null = null;

      const finish = (editor: HTMLElement | null): void => {
        if (settled) return;
        settled = true;
        this.swarmAbortCallbacks.delete(abort);
        try {
          observer?.disconnect();
        } catch {
          // ignore
        }
        try {
          cancelTimeout?.();
        } catch {
          // ignore
        }
        try {
          cancelFallbackPoll?.();
        } catch {
          // ignore
        }
        resolve(editor);
      };

      const abort = (): void => finish(null);
      this.swarmAbortCallbacks.add(abort);

      const check = (): boolean => {
        if (settled) return true;
        if (this.swarmCancelled || this.currentStatus !== 'active') {
          finish(null);
          return true;
        }
        const composer = this.resolveComposerContext();
        if (composer?.input?.isConnected) {
          finish(composer.input);
          return true;
        }
        return false;
      };

      const observeRoot = document.documentElement ?? document.body;
      if (observeRoot && typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          check();
        });
        try {
          observer.observe(observeRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['contenteditable', 'class'],
          });
        } catch {
          observer = null;
        }
      }

      if (check()) return;

      if (!observer) {
        const schedulePoll = (): void => {
          if (settled) return;
          cancelFallbackPoll = bgSetTimeout(() => {
            cancelFallbackPoll = null;
            if (!check() && !settled) {
              schedulePoll();
            }
          }, 100);
        };
        schedulePoll();
      }

      cancelTimeout = bgSetTimeout(() => {
        check();
        finish(null);
      }, timeoutMs);
    });
  }

  private async waitForMcpToolsHydration(timeoutMs = 6_000): Promise<void> {
    const isHydrated = (): boolean => {
      if (useConnectionStore.getState().status !== 'connected') return false;
      const toolState = useToolStore.getState();
      return toolState.availableTools.some(t => toolState.enabledTools.has(t.name));
    };

    if (this.swarmCancelled || isHydrated() || timeoutMs <= 0) return;

    await new Promise<void>(resolve => {
      let settled = false;
      let unsubConn: (() => void) | null = null;
      let unsubTool: (() => void) | null = null;
      let cancelTimeout: (() => void) | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.swarmAbortCallbacks.delete(finish);
        try {
          unsubConn?.();
        } catch {
          // ignore
        }
        try {
          unsubTool?.();
        } catch {
          // ignore
        }
        try {
          cancelTimeout?.();
        } catch {
          // ignore
        }
        resolve();
      };

      this.swarmAbortCallbacks.add(finish);

      const check = (): void => {
        if (this.swarmCancelled || isHydrated()) {
          finish();
        }
      };

      try {
        unsubConn = useConnectionStore.subscribe(check);
        unsubTool = useToolStore.subscribe(check);
      } catch {
        // fall through to timeout fallback if store subscription fails
      }

      check();
      if (settled) return;

      cancelTimeout = bgSetTimeout(finish, timeoutMs);
    });
  }

  private extractCleanElementLabel(el: HTMLElement | null): string {
    if (!el) return '';
    const iconSelector =
      'mat-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, svg, [aria-hidden="true"]';
    const parts: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Node | null = walker.nextNode();
    while (node) {
      const parentEl = node.parentElement;
      if (!parentEl || !parentEl.closest(iconSelector)) {
        const txt = (node.textContent ?? '').trim();
        if (txt) parts.push(txt);
      }
      node = walker.nextNode();
    }
    let label = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!label) {
      label = (el.textContent ?? '')
        .replace(/\b(?:keyboard_arrow_down|expand_more|arrow_drop_down|check_circle|check|chevron_right)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    if (!label) {
      label = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
    }
    return label;
  }

  private normalizeModelTokens(raw: string): string[] {
    return raw
      .toLowerCase()
      .replace(/[-_/]+/g, ' ')
      .replace(/[^a-z0-9.\s]+/g, ' ')
      .split(/\s+/)
      .map(t => t.replace(/^\.+|\.+$/g, ''))
      .filter(Boolean);
  }

  private scoreGeminiModelMatch(requestedModel: string, candidateText: string, primaryTitle?: string): number {
    const reqNorm = this.normalizeModelTokens(requestedModel).join(' ');
    const candNorm = this.normalizeModelTokens(candidateText).join(' ');
    const titleNorm = primaryTitle ? this.normalizeModelTokens(primaryTitle).join(' ') : candNorm;
    if (!reqNorm || !candNorm) return 0;

    if (titleNorm === reqNorm || candNorm === reqNorm) return 1000;
    if (titleNorm.includes(reqNorm)) return 850;
    if (candNorm.includes(reqNorm)) return 750;

    const allTokens = this.normalizeModelTokens(requestedModel);
    const specificTokens = allTokens.filter(t => t !== 'gemini' && t !== 'model');
    const tokens = specificTokens.length > 0 ? specificTokens : allTokens;
    const candTokens = new Set(this.normalizeModelTokens(candidateText));
    const titleTokens = new Set(this.normalizeModelTokens(primaryTitle || candidateText));

    const tokenMatches = (token: string, tokenSet: Set<string>, haystack: string): number => {
      if (tokenSet.has(token)) return 100;
      if (haystack.includes(token)) return 70;
      if ((token === 'fast' && tokenSet.has('flash')) || (token === 'flash' && tokenSet.has('fast'))) return 55;
      if ((token === 'think' && tokenSet.has('thinking')) || (token === 'thinking' && tokenSet.has('think'))) return 65;
      return 0;
    };

    let exactTitleHits = 0;
    let matchedCount = 0;
    let score = 0;

    for (const token of tokens) {
      const titleHit = tokenMatches(token, titleTokens, titleNorm);
      const bodyHit = tokenMatches(token, candTokens, candNorm);
      const best = Math.max(titleHit, bodyHit);
      if (best > 0) {
        matchedCount++;
        score += best;
        if (titleHit >= 70) {
          exactTitleHits++;
          score += 35;
        }
      }
    }

    if (matchedCount === 0) return 0;
    if (matchedCount === tokens.length) {
      score += 300 + exactTitleHits * 20;
    } else if (tokens.length > 1) {
      const ratio = matchedCount / tokens.length;
      if (ratio < 0.5) return 0;
      score = Math.round(score * ratio);
    }

    score -= Math.min(40, Math.floor(titleNorm.length / 4));
    return Math.max(1, score);
  }

  private findGeminiModelPickerTrigger(): HTMLElement | null {
    const explicitSelectors = [
      '[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      'button[aria-label*="model" i]',
      'button.gds-mode-switch-button',
      'button[aria-label*="Switch model" i]',
      'button[aria-label*="Choose your model" i]',
      'button.logo-pill-btn',
    ];

    let firstConnected: HTMLElement | null = null;
    for (const selector of explicitSelectors) {
      let matches: NodeListOf<HTMLElement>;
      try {
        matches = document.querySelectorAll<HTMLElement>(selector);
      } catch {
        continue;
      }
      for (const el of Array.from(matches)) {
        if (el.closest('[data-mcp-extension-root], #mcp-popover-container, #mcp-gemini-telemetry-pill')) continue;
        if (!firstConnected && el.isConnected) firstConnected = el;
        if (this.isElementVisible(el)) return el;
      }
    }
    if (firstConnected) return firstConnected;

    // Fallback: visible mode button containing Gemini / Flash / Pro / Thinking / Fast
    const modeLabelRe = /\b(?:gemini|flash|pro|thinking|fast)\b/i;
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
    for (const el of candidates) {
      if (!this.isElementVisible(el)) continue;
      if (
        el.closest(
          '[data-mcp-extension-root], #mcp-popover-container, #mcp-gemini-telemetry-pill, model-response, user-query',
        )
      ) {
        continue;
      }
      const label = this.extractCleanElementLabel(el);
      if (!label || label.length > 64) continue;
      if (!modeLabelRe.test(label)) continue;
      if (STOP_CONTROL_RE.test(label) || SEND_HINT_RE.test(label)) continue;
      return el;
    }

    return null;
  }

  private readCurrentGeminiModel(): string | null {
    const trigger = this.findGeminiModelPickerTrigger();
    if (!trigger) return null;
    const label = this.extractCleanElementLabel(trigger);
    return label || null;
  }

  private async trySelectGeminiModel(modelName: string): Promise<string | null> {
    const requested = modelName.trim();
    if (!requested) return null;

    const trigger = this.findGeminiModelPickerTrigger();
    if (!trigger) return null;

    const currentLabel = this.extractCleanElementLabel(trigger);
    if (currentLabel && this.scoreGeminiModelMatch(requested, currentLabel, currentLabel) >= 450) {
      this.selectedSwarmModel = currentLabel;
      return currentLabel;
    }

    try {
      const menuItemSelector =
        '[role="menuitem"], [role="option"], [role="menuitemradio"], button.bard-mode-list-button, .mat-mdc-menu-item';
      const collectMenuItems = (): HTMLElement[] =>
        Array.from(document.querySelectorAll<HTMLElement>(menuItemSelector)).filter(
          el =>
            el.isConnected &&
            !el.closest('[data-mcp-extension-root], #mcp-popover-container, #mcp-gemini-telemetry-pill'),
        );

      const preClickItems = new Set<HTMLElement>(collectMenuItems());
      const clickAt = Date.now();
      trigger.click();

      const findBestCandidate = (
        allowPreExisting: boolean,
      ): { item: HTMLElement | null; score: number; primaryTitle: string } => {
        const rawItems = collectMenuItems();
        const visibleItems = rawItems.filter(el => this.isElementVisible(el));
        const candidates = visibleItems.length > 0 ? visibleItems : rawItems;

        let bestItem: HTMLElement | null = null;
        let bestScore = 0;
        let bestPrimaryTitle = '';

        for (const item of candidates) {
          if (!allowPreExisting && preClickItems.has(item) && !this.isElementVisible(item)) continue;
          const titleEl = item.querySelector<HTMLElement>(
            '.mode-title, .gds-label-l, .title, .mdc-list-item__primary-text, [data-test-id*="title"]',
          );
          const primaryTitle = titleEl ? this.extractCleanElementLabel(titleEl) : this.extractCleanElementLabel(item);
          const fullText = [this.extractCleanElementLabel(item), item.getAttribute('aria-label') ?? '']
            .filter(Boolean)
            .join(' ');
          let score = this.scoreGeminiModelMatch(requested, fullText, primaryTitle);
          if (score <= 0) continue;

          const isDisabled =
            item.getAttribute('aria-disabled') === 'true' ||
            item.hasAttribute('disabled') ||
            item.classList.contains('disabled') ||
            item.classList.contains('mat-mdc-menu-item-disabled');
          if (isDisabled) score = Math.max(1, Math.floor(score / 4));

          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
            bestPrimaryTitle = primaryTitle;
          }
        }

        return { item: bestItem, score: bestScore, primaryTitle: bestPrimaryTitle };
      };

      const menuDeadline = clickAt + 500;
      const resolved = await new Promise<{ item: HTMLElement | null; score: number; primaryTitle: string }>(
        resolve => {
          let settled = false;
          let observer: MutationObserver | null = null;
          let cancelPoll: (() => void) | null = null;
          let cancelTimeout: (() => void) | null = null;

          const finish = (match: { item: HTMLElement | null; score: number; primaryTitle: string }): void => {
            if (settled) return;
            settled = true;
            this.swarmAbortCallbacks.delete(abort);
            try {
              observer?.disconnect();
            } catch {
              // ignore
            }
            try {
              cancelPoll?.();
            } catch {
              // ignore
            }
            try {
              cancelTimeout?.();
            } catch {
              // ignore
            }
            resolve(match);
          };

          const abort = (): void => finish({ item: null, score: 0, primaryTitle: '' });
          this.swarmAbortCallbacks.add(abort);

          const tryResolve = (): boolean => {
            if (settled) return true;
            if (this.swarmCancelled) {
              finish({ item: null, score: 0, primaryTitle: '' });
              return true;
            }
            const allowPreExisting = Date.now() - clickAt >= 30;
            const match = findBestCandidate(allowPreExisting);
            if (match.item && match.score > 0) {
              finish(match);
              return true;
            }
            return false;
          };

          const observeRoot = document.body ?? document.documentElement;
          if (observeRoot && typeof MutationObserver !== 'undefined') {
            observer = new MutationObserver(() => {
              tryResolve();
            });
            try {
              observer.observe(observeRoot, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['aria-expanded', 'aria-hidden', 'class', 'hidden', 'style'],
              });
            } catch {
              observer = null;
            }
          }

          if (tryResolve()) return;

          const schedulePoll = (): void => {
            if (settled) return;
            const remaining = menuDeadline - Date.now();
            if (remaining <= 0) {
              finish(findBestCandidate(true));
              return;
            }
            cancelPoll = bgSetTimeout(() => {
              cancelPoll = null;
              if (!tryResolve() && !settled) {
                schedulePoll();
              }
            }, Math.min(30, remaining));
          };
          schedulePoll();

          cancelTimeout = bgSetTimeout(() => {
            finish(findBestCandidate(true));
          }, 500);
        },
      );

      const bestItem = resolved.item;
      const bestPrimaryTitle = resolved.primaryTitle;

      if (bestItem) {
        bestItem.click();

        // Wait via MutationObserver + 30ms micro-poll (up to 200ms) for the trigger label to reflect selection
        const settleDeadline = Date.now() + 200;
        const triggerObserveRoot =
          trigger.closest('bard-mode-switcher') ?? trigger.parentElement ?? document.body ?? document.documentElement;
        const hasLabelUpdated = (): boolean => {
          const freshTrigger = this.findGeminiModelPickerTrigger() ?? trigger;
          const label = this.extractCleanElementLabel(freshTrigger);
          if (!label) return false;
          if (currentLabel && label !== currentLabel) return true;
          return this.scoreGeminiModelMatch(requested, label, label) >= 450;
        };
        while (!hasLabelUpdated() && Date.now() < settleDeadline && !this.swarmCancelled) {
          const remaining = settleDeadline - Date.now();
          if (remaining <= 0) break;
          await this.waitForConditionOnNodes(
            [triggerObserveRoot],
            hasLabelUpdated,
            Math.min(30, remaining),
            {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: ['aria-label', 'aria-expanded', 'class'],
            },
            true,
          );
        }

        const updatedTrigger = this.findGeminiModelPickerTrigger() ?? trigger;
        const actualLabel = this.extractCleanElementLabel(updatedTrigger) || bestPrimaryTitle || requested;
        this.selectedSwarmModel = actualLabel;
        this.context.logger.debug(`Gemini model selected: "${actualLabel}" (requested: "${requested}")`);
        return actualLabel;
      }

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await bgDelay(30);
      return null;
    } catch (error) {
      this.context.logger.debug('Gemini model picker interaction failed:', error);
      return null;
    }
  }

  private getAssistantResponseCount(): number {
    const responses = document.querySelectorAll('model-response');
    if (responses.length > 0) return responses.length;
    return document.querySelectorAll('.ai-message, .assistant-message, [data-role="assistant"]').length;
  }

  private readLatestAssistantReplyText(): string {
    const responses = Array.from(document.querySelectorAll<HTMLElement>('model-response'));
    if (responses.length > 0) {
      const last = responses[responses.length - 1];
      const messageNodes = Array.from(last.querySelectorAll<HTMLElement>('message-content'));
      if (messageNodes.length > 0) {
        const chunks: string[] = [];
        for (const node of messageNodes) {
          const markdown = node.querySelector<HTMLElement>('.markdown') ?? node;
          const txt = (markdown.textContent ?? '').trim();
          if (txt) chunks.push(txt);
        }
        if (chunks.length > 0) {
          return chunks.join('\n\n').slice(0, SWARM_REPORT_MAX_CHARS);
        }
      }
      const fallbackBody = last.querySelector<HTMLElement>('.markdown, .model-response-text, .response-content') ?? last;
      return (fallbackBody.textContent ?? '').trim().slice(0, SWARM_REPORT_MAX_CHARS);
    }

    const legacyMessages = Array.from(
      document.querySelectorAll<HTMLElement>('.ai-message, .assistant-message, [data-role="assistant"]'),
    );
    if (legacyMessages.length === 0) return '';
    return (legacyMessages[legacyMessages.length - 1].textContent ?? '').trim().slice(0, SWARM_REPORT_MAX_CHARS);
  }

  private getPendingAutomationCount(): number {
    const win = window as unknown as { __mcpExecPending?: number; __mcpAutoExecScheduled?: number };
    return (win.__mcpExecPending || 0) + (win.__mcpAutoExecScheduled || 0);
  }

  private sendSwarmWorkerProgress(workerName: string, text: string, currentActivity: string): void {
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.runtime?.id && typeof browserApi.runtime.sendMessage === 'function') {
        const activeModel = this.selectedSwarmModel ?? this.readCurrentGeminiModel();
        if (activeModel && !this.selectedSwarmModel) {
          this.selectedSwarmModel = activeModel;
        }
        const chatUrl = typeof window !== 'undefined' ? window.location.href : undefined;
        const p = browserApi.runtime.sendMessage({
          type: 'mcp:swarm-worker-progress',
          workerName,
          text: text.slice(0, SWARM_PROGRESS_MAX_CHARS),
          currentActivity,
          ...(activeModel ? { selectedModel: activeModel } : {}),
          ...(chatUrl ? { chatUrl } : {}),
        });
        if (p && typeof (p as Promise<unknown>).catch === 'function') {
          (p as Promise<unknown>).catch(() => undefined);
        }
      }
    } catch {
      // ignore invalidated context
    }
  }

  private sendSwarmWorkerReport(workerName: string, text: string, isDone: boolean, error?: string): void {
    try {
      const browserApi = getBrowserApi();
      if (browserApi?.runtime?.id && typeof browserApi.runtime.sendMessage === 'function') {
        const activeModel = this.selectedSwarmModel ?? this.readCurrentGeminiModel();
        const p = browserApi.runtime.sendMessage({
          type: 'mcp:swarm-worker-report',
          workerName,
          text,
          isDone,
          chatUrl: window.location.href,
          ...(activeModel ? { selectedModel: activeModel } : {}),
          ...(error ? { error } : {}),
        });
        if (p && typeof (p as Promise<unknown>).catch === 'function') {
          (p as Promise<unknown>).catch(() => undefined);
        }
      }
    } catch {
      // ignore invalidated context
    }
  }

  private async submitSwarmPromptText(editor: HTMLElement, promptText: string): Promise<boolean> {
    return this.runWithGeminiTurnLock(async () => {
      this.isAutoInjectingFirstTurn = true;
      try {
        const minExpectedLen = Math.min(20, promptText.trim().length);
        await this.replaceEditorContent(editor, promptText, after => after.length >= minExpectedLen);

        const deadline = Date.now() + 2000;
        let sendBtn: HTMLButtonElement | null = null;
        while (Date.now() < deadline && !this.swarmCancelled) {
          const root = this.resolveComposerRoot(editor);
          if (!this.findVisibleStopControl(root)) {
            sendBtn = this.findUsableSendControl(root);
            if (sendBtn) break;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await this.waitForConditionOnNodes(
            [root],
            () => {
              if (this.swarmCancelled) return true;
              const freshRoot = this.resolveComposerRoot(editor);
              return !this.findVisibleStopControl(freshRoot) && Boolean(this.findUsableSendControl(freshRoot));
            },
            Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
            undefined,
            true,
          );
        }

        notifyGeminiSubmission();

        if (sendBtn && sendBtn.isConnected && !this.isControlDisabled(sendBtn)) {
          sendBtn.click();
          return true;
        }

        return this.dispatchEnterKeyFallback(editor);
      } finally {
        this.isAutoInjectingFirstTurn = false;
      }
    });
  }

  private async waitForSwarmResponseAndReport(
    workerName: string,
    baselineReplyText: string,
    baselineResponseCount: number,
  ): Promise<void> {
    const startAt = Date.now();
    const maxWaitMs = 300_000;
    let sawActivity = false;
    let settledSince: number | null = null;
    let lastProgressSentAt = 0;
    let lastProgressSnapshot = '';
    let lastProgressActivityState = '';

    while (!this.swarmCancelled && this.currentStatus === 'active' && Date.now() - startAt < maxWaitMs) {
      const waitMs =
        settledSince !== null
          ? Math.min(SWARM_POLL_INTERVAL_MS, Math.max(1, SWARM_SETTLE_MS - (Date.now() - settledSince)))
          : SWARM_POLL_INTERVAL_MS;
      const composerRoot = this.resolveComposerContext()?.root ?? null;
      const wasGenerating = this.isGenerating();
      await this.waitForConditionOnNodes(
        [composerRoot],
        () => {
          if (this.swarmCancelled || this.currentStatus !== 'active') return true;
          const nowGenerating = this.isGenerating();
          return wasGenerating ? !nowGenerating : nowGenerating;
        },
        waitMs,
        undefined,
        true,
      );
      if (this.swarmCancelled || this.currentStatus !== 'active') break;
      const generating = this.isGenerating();
      const pendingTools = this.getPendingAutomationCount();
      const responseCount = this.getAssistantResponseCount();
      const latestText = this.readLatestAssistantReplyText();
      const hasFreshReply = responseCount > baselineResponseCount || latestText !== baselineReplyText;

      if (generating || pendingTools > 0 || hasFreshReply) {
        sawActivity = true;
      }

      if (sawActivity) {
        const activityState = pendingTools > 0 ? 'tool-running' : generating ? 'streaming' : 'settling';
        const progressText = hasFreshReply ? latestText : '';
        const currentActivity =
          activityState === 'tool-running'
            ? pendingTools === 1
              ? 'Running MCP tool...'
              : `Running ${pendingTools} MCP tools...`
            : activityState === 'streaming'
              ? progressText
                ? 'Streaming response...'
                : 'Thinking...'
              : 'Finalizing response...';
        const now = Date.now();
        if (
          now - lastProgressSentAt >= SWARM_PROGRESS_THROTTLE_MS &&
          (progressText !== lastProgressSnapshot || activityState !== lastProgressActivityState)
        ) {
          this.sendSwarmWorkerProgress(workerName, progressText, currentActivity);
          lastProgressSentAt = now;
          lastProgressSnapshot = progressText;
          lastProgressActivityState = activityState;
        }
      }

      if (generating || pendingTools > 0) {
        settledSince = null;
        continue;
      }

      if (sawActivity) {
        if (settledSince === null) {
          settledSince = Date.now();
        } else if (Date.now() - settledSince >= SWARM_SETTLE_MS) {
          const isDone = latestText.includes('[done]');
          this.mountSwarmWorkerBadge(workerName, isDone ? 'done' : 'waiting');
          this.sendSwarmWorkerReport(workerName, latestText, isDone);
          return;
        }
      } else if (Date.now() - startAt >= 20_000) {
        break;
      }
    }

    if (!this.swarmCancelled) {
      const finalText = this.readLatestAssistantReplyText();
      const isDone = finalText.includes('[done]');
      this.mountSwarmWorkerBadge(workerName, finalText ? (isDone ? 'done' : 'waiting') : 'error');
      this.sendSwarmWorkerReport(
        workerName,
        finalText,
        isDone,
        finalText ? undefined : 'Timed out waiting for worker response',
      );
    }
  }

  private async runSwarmWorkerInitialBrief(assignment: SwarmWorkerAssignment): Promise<void> {
    try {
      const editor = await this.waitForComposerMount();
      if (!editor || this.swarmCancelled) {
        this.mountSwarmWorkerBadge(assignment.workerName, 'error');
        this.sendSwarmWorkerReport(assignment.workerName, '', false, 'Composer did not mount in time');
        return;
      }

      if (assignment.model) {
        const pickedModel = await this.trySelectGeminiModel(assignment.model);
        this.selectedSwarmModel = pickedModel ?? this.readCurrentGeminiModel();
      } else {
        this.selectedSwarmModel = this.readCurrentGeminiModel();
      }

      await this.waitForMcpToolsHydration();
      if (this.swarmCancelled) return;

      const instructions = this.buildCurrentMcpInstructions();
      const briefLines = [
        `[Swarm Worker: ${assignment.workerName}${assignment.role ? ` · ${assignment.role}` : ''}]`,
        assignment.worktreePath ? `Worktree / working directory: ${assignment.worktreePath}` : '',
        'Include "[done]" in your final response when your assignment is finished.',
        '',
        assignment.brief,
      ].filter((line, idx) => line !== '' || idx === 3);

      const workerPrompt = briefLines.join('\n');
      const fullPrompt = instructions ? `${instructions}\n\n${workerPrompt}` : workerPrompt;

      if (instructions) {
        this.injectedFirstTurnUrl = window.location.href;
        this.injectedComposerElement = editor;
      }

      const baselineReply = this.readLatestAssistantReplyText();
      const baselineResponseCount = this.getAssistantResponseCount();

      const freshEditor = editor.isConnected ? editor : this.resolveComposerContext()?.input ?? null;
      if (!freshEditor) return;

      const sent = await this.submitSwarmPromptText(freshEditor, fullPrompt);
      if (!sent) {
        this.mountSwarmWorkerBadge(assignment.workerName, 'error');
        this.sendSwarmWorkerReport(assignment.workerName, '', false, 'Failed to submit initial worker brief');
        return;
      }

      await this.waitForSwarmResponseAndReport(assignment.workerName, baselineReply, baselineResponseCount);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.mountSwarmWorkerBadge(assignment.workerName, 'error');
      this.sendSwarmWorkerReport(assignment.workerName, '', false, msg);
    }
  }

  private async runSwarmWorkerFollowUp(workerName: string, prompt: string): Promise<void> {
    try {
      this.mountSwarmWorkerBadge(workerName, 'working');

      const idleDeadline = Date.now() + 60_000;
      while (
        Date.now() < idleDeadline &&
        !this.swarmCancelled &&
        (this.isGenerating() || this.getPendingAutomationCount() > 0)
      ) {
        const remaining = idleDeadline - Date.now();
        if (remaining <= 0) break;
        const composerRoot = this.resolveComposerContext()?.root ?? null;
        await this.waitForConditionOnNodes(
          [composerRoot],
          () => this.swarmCancelled || (!this.isGenerating() && this.getPendingAutomationCount() === 0),
          Math.min(SWARM_POLL_INTERVAL_MS, remaining),
          undefined,
          true,
        );
      }
      if (this.swarmCancelled) return;

      const editor = await this.waitForComposerMount(10_000);
      if (!editor) {
        this.mountSwarmWorkerBadge(workerName, 'error');
        this.sendSwarmWorkerReport(workerName, '', false, 'Composer unavailable for follow-up prompt');
        return;
      }

      const baselineReply = this.readLatestAssistantReplyText();
      const baselineResponseCount = this.getAssistantResponseCount();

      const sent = await this.submitSwarmPromptText(editor, prompt);
      if (!sent) {
        this.mountSwarmWorkerBadge(workerName, 'error');
        this.sendSwarmWorkerReport(workerName, '', false, 'Failed to submit follow-up prompt');
        return;
      }

      await this.waitForSwarmResponseAndReport(workerName, baselineReply, baselineResponseCount);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.mountSwarmWorkerBadge(workerName, 'error');
      this.sendSwarmWorkerReport(workerName, '', false, msg);
    }
  }

  private delay(ms: number): Promise<void> {
    return bgDelay(ms);
  }

  // Event handlers - Enhanced for new architecture integration
  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`Gemini page changed: from ${oldUrl || 'N/A'} to ${url}`);

    // Preserve first-turn injection tracking across /app -> /app/<id> migration; reset on real chat switches
    if (this.injectedFirstTurnUrl) {
      if (oldUrl && this.injectedFirstTurnUrl === oldUrl && isFirstTurnIdMigration(oldUrl, url)) {
        this.injectedFirstTurnUrl = url;
      } else if (!isSameConversationHref(this.injectedFirstTurnUrl, url)) {
        this.injectedFirstTurnUrl = null;
        this.injectedComposerElement = null;
      }
    }

    // Update URL tracking
    this.lastUrl = url;

    // Re-check support and re-inject UI if needed
    const stillSupported = this.isSupported();
    if (stillSupported) {
      // Re-inject styles after page change
      this.injectGeminiButtonStyles();
      
      // Re-setup UI integration after page change
      setTimeout(() => {
        this.setupUIIntegration();
      }, 1000); // Give page time to load

      // Check if sidebar exists and restore it if needed
      setTimeout(() => {
        this.checkAndRestoreSidebar();
      }, 1500); // Additional delay to ensure page is fully loaded
    } else {
      this.context.logger.warn('Page no longer supported after navigation');
    }

    // Emit page change event to stores
    this.context.eventBus.emit('app:site-changed', {
      site: url,
      hostname: window.location.hostname
    });
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`Gemini host changed: from ${oldHost || 'N/A'} to ${newHost}`);

    // Re-check if the adapter is still supported
    const stillSupported = this.isSupported();
    if (!stillSupported) {
      this.context.logger.warn('Gemini adapter no longer supported on this host/page');
      // Emit deactivation event using available event type
      this.context.eventBus.emit('adapter:deactivated', {
        pluginName: this.name,
        timestamp: Date.now()
      });
    } else {
      // Re-setup for new host
      this.setupUIIntegration();
    }
  }

  onToolDetected?(tools: any[]): void {
    this.context.logger.debug(`Tools detected in Gemini adapter:`, tools);

    // Forward to tool store
    tools.forEach(tool => {
      this.context.stores.tool?.addDetectedTool?.(tool);
    });
  }
}
