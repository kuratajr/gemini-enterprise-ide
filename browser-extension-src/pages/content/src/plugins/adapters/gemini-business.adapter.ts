import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors, ComposerSnapshot } from '../plugin-types';
import { GEMINI_BUSINESS_DEFAULT_CONFIG } from './defaultConfigs/gemini-business.config';
import { inputChips } from '../../services/input-chips';
import { useConnectionStore } from '../../stores/connection.store';
import { useToolStore } from '../../stores/tool.store';
import { useUIStore } from '../../stores/ui.store';
import { generateInstructionsForPreferences } from '../../components/sidebar/Instructions/instructionPipeline';
import {
  GEMINI_BUSINESS_HOST,
  createDeepShadowObserver,
  invalidateShadowRootCache,
  isInsideGeminiBusinessUserMessage,
  querySelectorAllDeep,
  querySelectorDeep,
  type DeepShadowObserverHandle,
} from '../../utils/shadowDomTraversal';
import {
  canGeminiBusinessAutoSubmit,
  initializeGeminiBusinessTurnGate,
  notifyGeminiBusinessSubmission,
  resetGeminiBusinessTurnGateForTests,
} from '../../render_prescript/src/provenance/geminiBusinessTurnGate';
import {
  getLiveSessionTelemetry,
  noteGeToolResult,
  noteGeTurnSubmitted,
  startGeTelemetry,
  stopGeTelemetry,
  subscribeLiveTelemetry,
  type LiveSessionTelemetry,
} from '../../services/geTelemetry';
import { ChatLayoutController } from '../../services/chatLayoutOptimizer';
import { NativeAgentsRailController } from '../../services/nativeAgentsRail';
import {
  ensureTabBackgroundKeepalive,
  releaseTabBackgroundKeepalive,
  bgDelay,
  bgSetTimeout,
  isTabHidden,
  withBackgroundTaskLock,
} from '../../utils/bgTimer';

/**
 * Lit reactive element interface for `<ucs-search-bar>` on business.gemini.google.
 */
interface UcsSearchBarElement extends HTMLElement {
  isEmpty?: boolean;
  isDisabled?: boolean;
  isTurnInProgress?: boolean;
  value?: string;
}

/**
 * Material Web icon button (`md-filled-tonal-icon-button` / `md-icon-button`) host element
 * inside `<ucs-search-bar>`'s ShadowRoot.
 */
interface MdIconButtonElement extends HTMLElement {
  disabled?: boolean;
  softDisabled?: boolean;
}

interface PopoverInsertionPoint {
  container: Element;
  insertBefore: Element | null;
}

interface SwarmWorkerAssignment {
  workerName: string;
  role?: string;
  brief: string;
  model?: string;
  worktreePath?: string;
}

export const AUTO_INJECT_FIRST_TURN_KEY = 'mcp_auto_inject_first_turn';

const STYLE_ELEMENT_ID = 'mcp-gemini-business-button-styles';
const POPOVER_CONTAINER_ID = 'mcp-popover-container';
const TELEMETRY_PILL_ID = 'mcp-ge-telemetry-pill';
const SWARM_WORKER_BADGE_ID = 'mcp-swarm-worker-badge';
const TELEMETRY_RING_RADIUS = 7;
const TELEMETRY_RING_CIRCUMFERENCE = 2 * Math.PI * TELEMETRY_RING_RADIUS;
const INTERNAL_ADAPTER_TOOL_NAMES = new Set(['insertText', 'submitForm', 'attachFile']);
const SWARM_SETTLE_MS = 300;
const SWARM_POLL_INTERVAL_MS = 60;
const SWARM_REPORT_MAX_CHARS = 12000;
const SWARM_PROGRESS_THROTTLE_MS = 700;
const SWARM_PROGRESS_MAX_CHARS = 8000;
const SWARM_KEEPALIVE_PORT_NAME = 'mcp-swarm-worker-keepalive';
const SWARM_KEEPALIVE_PING_MS = 20_000;
const ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY = 'mcp_ge_active_account_email';
const ACCOUNT_EMAIL_RE = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;
const ACCOUNT_TRIGGER_SELECTOR = 'button.account-trigger';
const SEARCH_BAR_SELECTOR = 'ucs-search-bar';
const STOP_BUTTON_SELECTOR = '.send-button.stop';
const ACTIONS_GAP_SELECTOR = 'div.actions-gap';
const QUESTION_BLOCK_SELECTOR = '.question-block';
const CHAT_LANDING_SELECTOR = 'ucs-chat-landing';
const PROSEMIRROR_MATCH_SELECTOR = 'div.ProseMirror[contenteditable="true"], div.ProseMirror';
const SUBMIT_BUTTON_MATCH_SELECTOR =
  'md-filled-tonal-icon-button.send-button.submit, .send-button.submit, md-filled-tonal-icon-button[aria-label="Submit"]';
const NON_SEND_ARIA_RE = /stop|pause|mic|voice/i;
const SUBMIT_WAIT_TIMEOUT_MS = 4000;
const SUBMIT_POLL_INTERVAL_MS = 35;
const PASTE_VERIFY_DELAY_MS = 18;
const EXEC_COMMAND_VERIFY_DELAY_MS = 18;
const AUTO_INJECT_SELECTION_SYNC_MS = 20;
const AUTO_INJECT_RECONCILE_DELAY_MS = 25;
const AUTO_INJECT_SUBMIT_WAIT_MS = 600;
const PERIODIC_POPOVER_CHECK_MS = 4000;
const OBSERVER_REINJECT_DEBOUNCE_MS = 150;

/**
 * Gemini Business Adapter for Google Gemini Enterprise (`business.gemini.google`).
 *
 * Gemini Enterprise renders its composer and conversation tree across deeply nested
 * open Lit ShadowRoots (`ucs-standalone-app` -> `ucs-chat-landing` | `ucs-conversation`
 * -> `ucs-search-bar` -> `ucs-prosemirror-editor` -> `div.ProseMirror`).
 *
 * All DOM queries, popover existence checks, style injections, and mutation observers
 * traverse open ShadowRoots explicitly rather than relying on Light-DOM `document.*` APIs.
 */
export class GeminiBusinessAdapter extends BaseAdapterPlugin {
  readonly name = 'GeminiBusinessAdapter';
  readonly version = '1.0.0';
  readonly hostnames = [GEMINI_BUSINESS_HOST];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation',
  ];

  private readonly selectors = GEMINI_BUSINESS_DEFAULT_CONFIG.selectors;

  // Navigation & lifecycle timers
  private lastUrl: string = '';
  private urlCheckInterval: ReturnType<typeof setInterval> | null = null;
  private popoverCheckInterval: ReturnType<typeof setInterval> | null = null;
  private waitReadyTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private retryTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private observerDebounceTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private navigationTimeouts = new Set<ReturnType<typeof setTimeout>>();

  // UI & observer references
  private mcpPopoverContainer: HTMLElement | null = null;
  private telemetryPillElement: HTMLButtonElement | null = null;
  private popoverRoot: { unmount: () => void } | null = null;
  private deepObserver: DeepShadowObserverHandle | null = null;
  private injectedStyleElements = new Set<HTMLStyleElement>();
  private storeUnsubscribers: Array<() => void> = [];
  private telemetryUnsubscriber: (() => void) | null = null;
  private lastPersistedAccountEmail: string | null = null;
  private lastAccountEmailCheckKey: string = '';
  private readonly chatLayout = new ChatLayoutController();
  private readonly nativeAgentsRail = new NativeAgentsRailController();

  // Swarm Worker Tab Runner state (in-memory per worker tab)
  private swarmWorker: SwarmWorkerAssignment | null = null;
  private selectedSwarmModel: string | null = null;
  private swarmWorkerBadge: HTMLElement | null = null;
  private swarmTaskQueue: Promise<void> = Promise.resolve();
  private swarmCancelled: boolean = false;
  private readonly swarmAbortCallbacks = new Set<() => void>();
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

  // Settings diagnostics window CustomEvent listeners ('mcp:ignore-old-history', 'mcp:copy-tool-prompt')
  private diagnosticsWindowHandlers: Array<[string, EventListener]> = [];

  // Setup & concurrency flags
  private storeEventListenersSetup: boolean = false;
  private domObserversSetup: boolean = false;
  private uiIntegrationSetup: boolean = false;
  private submitInFlight: boolean = false;
  private bgKeepaliveAcquired: boolean = false;
  private bgTurnLockDepth: number = 0;

  // First-turn MCP auto-inject state & capture listeners
  private autoInjectFirstTurn: boolean = true;
  private isAutoInjectingFirstTurn: boolean = false;
  private injectedFirstTurnUrl: string | null = null;
  private injectedLandingElement: Element | null = null;
  private firstTurnListenersSetup: boolean = false;
  private firstTurnKeydownHandler: ((event: KeyboardEvent) => void) | null = null;
  private firstTurnClickHandler: ((event: MouseEvent) => void) | null = null;
  private storageChangeHandler:
    | ((changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, areaName: string) => void)
    | null = null;

  // Instance tracking for debugging
  private static instanceCount = 0;
  private instanceId: number;

  constructor() {
    super();
    GeminiBusinessAdapter.instanceCount++;
    this.instanceId = GeminiBusinessAdapter.instanceCount;
    console.debug(
      `[GeminiBusinessAdapter] Instance #${this.instanceId} created. Total instances: ${GeminiBusinessAdapter.instanceCount}`,
    );
  }

  async initialize(context: PluginContext): Promise<void> {
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') {
      this.context?.logger.warn(
        `GeminiBusiness adapter instance #${this.instanceId} already initialized or active, skipping re-initialization`,
      );
      return;
    }

    await super.initialize(context);
    this.context.logger.debug(`Initializing GeminiBusiness adapter instance #${this.instanceId}...`);

    this.lastUrl = window.location.href;
    this.setupUrlTracking();
    this.setupStoreEventListeners();
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') {
      this.context?.logger.warn(
        `GeminiBusiness adapter instance #${this.instanceId} already active, skipping re-activation`,
      );
      return;
    }

    await super.activate();
    this.context.logger.debug(`Activating GeminiBusiness adapter instance #${this.instanceId}...`);

    // Ensure tracking & listeners are running (supports re-activation after deactivate())
    this.lastUrl = window.location.href;
    this.setupUrlTracking();
    this.setupStoreEventListeners();

    this.setupDOMObservers();
    this.setupUIIntegration();
    this.setupPeriodicPopoverCheck();
    this.setupFirstTurnAutoInject();
    initializeGeminiBusinessTurnGate();
    if (!this.bgKeepaliveAcquired) {
      ensureTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = true;
    }
    startGeTelemetry();
    this.setupTelemetrySubscription();
    this.setupSwarmWorkerRunner();
    this.setupDiagnosticsWindowListeners();
    this.chatLayout.start('business');
    if (!this.swarmWorker) {
      this.nativeAgentsRail.start('business');
    }

    this.context.eventBus.emit('adapter:activated', {
      pluginName: this.name,
      timestamp: Date.now(),
    });
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') {
      this.context?.logger.warn('GeminiBusiness adapter already inactive, skipping deactivation');
      return;
    }

    await super.deactivate();
    this.context.logger.debug('Deactivating GeminiBusiness adapter...');

    this.clearAllTimers();
    this.cleanupSwarmWorkerRunner();
    if (this.bgKeepaliveAcquired) {
      releaseTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = false;
    }
    this.cleanupDiagnosticsWindowListeners();
    this.cleanupTelemetrySubscription();
    stopGeTelemetry();
    this.cleanupFirstTurnAutoInject();
    this.cleanupDOMObservers();
    this.cleanupUIIntegration();
    this.removeInjectedStyles();
    this.chatLayout.stop();
    this.nativeAgentsRail.stop();
    this.lastPersistedAccountEmail = null;
    this.lastAccountEmailCheckKey = '';
    this.cleanupStoreEventListeners();
    inputChips.teardown();

    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;

    this.context.eventBus.emit('adapter:deactivated', {
      pluginName: this.name,
      timestamp: Date.now(),
    });
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    this.context.logger.debug('Cleaning up GeminiBusiness adapter...');

    this.clearAllTimers();
    this.cleanupSwarmWorkerRunner();
    if (this.bgKeepaliveAcquired) {
      releaseTabBackgroundKeepalive();
      this.bgKeepaliveAcquired = false;
    }
    this.cleanupDiagnosticsWindowListeners();
    this.cleanupTelemetrySubscription();
    stopGeTelemetry();
    this.cleanupFirstTurnAutoInject();
    this.cleanupDOMObservers();
    this.cleanupUIIntegration();
    this.removeInjectedStyles();
    this.chatLayout.stop();
    this.nativeAgentsRail.stop();
    this.lastPersistedAccountEmail = null;
    this.lastAccountEmailCheckKey = '';
    this.cleanupStoreEventListeners();
    inputChips.teardown();

    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
  }

  private runWithBgTurnLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.bgTurnLockDepth > 0) {
      return fn();
    }
    this.bgTurnLockDepth += 1;
    return withBackgroundTaskLock('mcp-ge-biz-turn', fn).finally(() => {
      this.bgTurnLockDepth = Math.max(0, this.bgTurnLockDepth - 1);
    });
  }

  /**
   * Insert text into Gemini Enterprise's ProseMirror editor inside `ucs-search-bar`'s ShadowRoot.
   * Integrates with `inputChips.tryCapture` first; otherwise focuses, moves selection to end,
   * tries a synthetic `ClipboardEvent('paste')` with `text/plain`, and falls back after 60ms
   * to `document.execCommand('insertText', ...)` + composed `InputEvent('input')`.
   */
  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
    },
  ): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }

    if (!text) {
      this.context.logger.warn('insertText called with empty text');
      this.emitExecutionFailed('insertText', 'Empty text provided');
      return false;
    }

    this.context.logger.debug(
      `Attempting to insert text into GeminiBusiness chat input: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`,
    );

    const targetElement =
      options?.targetElement && options.targetElement.isConnected
        ? options.targetElement
        : this.findChatInput();

    if (!targetElement) {
      this.context.logger.error('Could not find GeminiBusiness ProseMirror chat input element');
      this.emitExecutionFailed('insertText', 'Chat input element not found');
      return false;
    }

    return await this.runWithBgTurnLock(async () => {
      try {
        return await this.insertTextIntoProseMirror(targetElement, text);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.context.logger.error(`Error inserting text into GeminiBusiness chat input: ${errorMessage}`);
        this.emitExecutionFailed('insertText', errorMessage);
        return false;
      }
    });
  }

  /**
   * Chip anchors are intentionally disabled for MVP (raw-insert fallback is safest
   * across deeply nested Lit ShadowRoots until dedicated Shadow DOM chip mounting is verified).
   */
  getChipAnchors(): ChipAnchors | null {
    return null;
  }

  /**
   * Synchronous check for whether Gemini Enterprise is currently streaming/processing a turn.
   * Verified live: `ucs-search-bar.isTurnInProgress` can remain `true` after streaming ends,
   * whereas `.send-button.stop` is mounted while streaming and removed immediately on completion.
   */
  isGenerating(): boolean {
    const searchBar = this.findSearchBar();
    return this.hasStopButton(searchBar);
  }

  /**
   * Submit the current Gemini Enterprise prompt safely:
   * - Flushes pending input chips first
   * - Locates `ucs-search-bar` across open ShadowRoots
   * - Waits up to 4000ms while `.send-button.stop` is present or `.send-button.submit` is still mounting
   * - Rejects if `searchBar.isEmpty || searchBar.isDisabled || hasStopButton` (does NOT rely on stale `isTurnInProgress`)
   * - Clicks `.send-button.submit` (preferring its inner shadow `button`) only when not `microphone`/`stop`
   *   and its aria-label does not match `/stop|pause|mic|voice/i`
   * - Falls back to Enter key on `div.ProseMirror` ONLY if no submit button is found
   */
  async submitForm(options?: {
    formElement?: HTMLFormElement;
    canProceed?: () => boolean;
    composerSnapshot?: ComposerSnapshot;
    onChipsFlushed?: (snapshot: ComposerSnapshot | null) => void;
  }): Promise<boolean> {
    if (this.submitInFlight) {
      this.context.logger.warn('GeminiBusiness submitForm already in flight, skipping duplicate call');
      return false;
    }

    this.submitInFlight = true;
    return await this.runWithBgTurnLock(async () => {
      try {
        const flushed = await inputChips.flushBeforeSubmit(this);
        if (!flushed) {
          this.emitExecutionFailed('submitForm', 'Failed to flush pending input chips');
          return false;
        }

        if (options?.canProceed && !options.canProceed()) {
          this.emitExecutionFailed('submitForm', 'Submit cancelled by canProceed guard');
          return false;
        }

        this.context.logger.debug('Attempting to submit GeminiBusiness chat input');

        let searchBar = this.findSearchBar();
        const deadline = Date.now() + SUBMIT_WAIT_TIMEOUT_MS;

        // Wait up to 4000ms while streaming (.send-button.stop present) or while .send-button.submit mounts after text insert
        while (Date.now() < deadline) {
          if (options?.canProceed && !options.canProceed()) {
            this.emitExecutionFailed('submitForm', 'Submit cancelled while waiting for composer readiness');
            return false;
          }

          if (!searchBar || !searchBar.isConnected) {
            searchBar = this.findSearchBar();
          }

          const stopPresent = this.hasStopButton(searchBar);
          const sendBtn = this.findSendButton(searchBar);

          if (!stopPresent && sendBtn && !this.isSendButtonDisabled(sendBtn, this.getInnerMdButton(sendBtn))) {
            break;
          }

          // If not streaming and both searchBar.isEmpty and editor text are empty, do not stall for 4s
          if (!stopPresent && searchBar?.isEmpty === true) {
            const editor = this.findChatInput(searchBar);
            const editorHasText = Boolean(editor && this.getElementContent(editor).trim().length > 0);
            if (!editorHasText) {
              break;
            }
          }

          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await this.waitForConditionOnNodes(
            [searchBar?.shadowRoot, searchBar],
            () => {
              if (options?.canProceed && !options.canProceed()) return true;
              const bar = searchBar?.isConnected ? searchBar : this.findSearchBar();
              const stopNow = this.hasStopButton(bar);
              const btnNow = this.findSendButton(bar);
              return Boolean(!stopNow && btnNow && !this.isSendButtonDisabled(btnNow, this.getInnerMdButton(btnNow)));
            },
            Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
          );
        }

        // Re-resolve after wait to ensure fresh connected references
        if (!searchBar || !searchBar.isConnected) {
          searchBar = this.findSearchBar();
        }

        const stopPresent = this.hasStopButton(searchBar);
        if (searchBar?.isEmpty) {
          this.context.logger.warn('GeminiBusiness submit rejected: composer isEmpty is true');
          this.emitExecutionFailed('submitForm', 'Composer is empty');
          return false;
        }
        if (searchBar?.isDisabled) {
          this.context.logger.warn('GeminiBusiness submit rejected: composer isDisabled is true');
          this.emitExecutionFailed('submitForm', 'Composer is disabled');
          return false;
        }
        if (stopPresent) {
          this.context.logger.warn('GeminiBusiness submit rejected: stop button is still present');
          this.emitExecutionFailed('submitForm', 'Turn is still streaming (stop button present)');
          return false;
        }

        const sendButton = this.findSendButton(searchBar);
        if (sendButton) {
          if (sendButton.classList.contains('microphone') || sendButton.classList.contains('stop')) {
            this.context.logger.warn('GeminiBusiness submit rejected: matched control is microphone/stop button');
            this.emitExecutionFailed('submitForm', 'Matched control is not a submit button');
            return false;
          }

          const ariaLabel = this.getControlAriaLabel(sendButton);
          if (NON_SEND_ARIA_RE.test(ariaLabel)) {
            this.context.logger.warn(
              `GeminiBusiness submit rejected: button aria-label "${ariaLabel}" matches non-send guard`,
            );
            this.emitExecutionFailed('submitForm', `Send button blocked by non-send aria-label: ${ariaLabel}`);
            return false;
          }

          const innerButton = this.getInnerMdButton(sendButton);
          if (this.isSendButtonDisabled(sendButton, innerButton)) {
            this.context.logger.warn('GeminiBusiness submit rejected: send button is disabled');
            this.emitExecutionFailed('submitForm', 'Send button is disabled');
            return false;
          }

          if (options?.canProceed && !options.canProceed()) {
            this.emitExecutionFailed('submitForm', 'Submit cancelled before send button click');
            return false;
          }

          if (options?.canProceed && !canGeminiBusinessAutoSubmit()) {
            this.context.logger.warn('GeminiBusiness auto-submit blocked: streaming or active user draft detected');
            this.emitExecutionFailed('submitForm', 'Auto-submit blocked by turn gate');
            return false;
          }

          notifyGeminiBusinessSubmission();
          noteGeTurnSubmitted();

          const clickTarget: HTMLElement = innerButton ?? sendButton;
          clickTarget.click();

          this.emitExecutionCompleted(
            'submitForm',
            { formElement: options?.formElement?.tagName || 'ucs-search-bar' },
            {
              success: true,
              method: innerButton ? 'send-button.submit.shadow.click' : 'send-button.submit.click',
              ariaLabel,
            },
          );
          this.context.logger.debug('GeminiBusiness prompt submitted via submit button click');
          return true;
        }

        if (options?.canProceed && !canGeminiBusinessAutoSubmit()) {
          this.context.logger.warn('GeminiBusiness auto-submit fallback blocked: streaming or active user draft detected');
          this.emitExecutionFailed('submitForm', 'Auto-submit blocked by turn gate');
          return false;
        }

        // Fallback to Enter key on div.ProseMirror ONLY when no send button was found
        this.context.logger.warn('GeminiBusiness send button not found, falling back to Enter key on ProseMirror');
        notifyGeminiBusinessSubmission();
        noteGeTurnSubmitted();
        return await this.submitWithEnterKey(searchBar);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.context.logger.error(`Error submitting GeminiBusiness chat input: ${errorMessage}`);
        this.emitExecutionFailed('submitForm', errorMessage);
        return false;
      } finally {
        this.submitInFlight = false;
      }
    });
  }

  /**
   * Attach a file by locating `input.hidden.file-input[type="file"]` across Shadow DOM,
   * populating its `files` via `DataTransfer`, and dispatching a composed `change` event.
   */
  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    if (!file || file.size === 0) {
      this.context.logger.warn('GeminiBusiness attachFile rejected: empty or missing file');
      this.emitExecutionFailed('attachFile', 'Invalid file: file is empty or null');
      return false;
    }

    this.context.logger.debug(
      `Attempting to attach file to GeminiBusiness: ${file.name} (${file.size} bytes, ${file.type || 'unknown'})`,
    );

    try {
      const fileInput =
        options?.inputElement && options.inputElement.isConnected
          ? options.inputElement
          : this.findFileInput(this.findSearchBar());

      if (!fileInput) {
        this.context.logger.error('Could not find file input element inside GeminiBusiness Shadow DOM');
        this.emitExecutionFailed('attachFile', 'File input element not found');
        return false;
      }

      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      fileInput.files = dataTransfer.files;

      if (!fileInput.files || fileInput.files.length === 0) {
        this.context.logger.error('Failed to assign file to GeminiBusiness file input');
        this.emitExecutionFailed('attachFile', 'File assignment to input failed');
        return false;
      }

      fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      this.emitExecutionCompleted(
        'attachFile',
        {
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
        },
        {
          success: true,
          method: 'shadow-file-input-datatransfer',
        },
      );
      this.context.logger.debug(`File attached successfully to GeminiBusiness: ${file.name}`);
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error attaching file to GeminiBusiness: ${errorMessage}`);
      this.emitExecutionFailed('attachFile', errorMessage);
      return false;
    }
  }

  /**
   * Check whether the current host is Gemini Enterprise Business (`business.gemini.google`).
   */
  isSupported(): boolean {
    if (typeof window === 'undefined') return false;
    const host = window.location.hostname.toLowerCase();
    const supported = host === GEMINI_BUSINESS_HOST;
    if (!supported) {
      this.context?.logger.debug(`Host ${host} not supported by GeminiBusiness adapter`);
    }
    return supported;
  }

  /**
   * Check whether a file upload input is currently mounted in the page's Shadow DOM.
   */
  supportsFileUpload(): boolean {
    return Boolean(this.findFileInput(this.findSearchBar()) || querySelectorDeep(this.selectors.fileUploadButton));
  }

  /**
   * Public method to manually trigger MCP popover injection (for debugging/external callers).
   */
  public injectMCPPopoverManually(): void {
    this.context.logger.debug('Manual MCP popover injection requested');
    this.injectMCPPopoverWithRetry();
  }

  /**
   * Check if MCP popover is currently mounted anywhere in the document or open ShadowRoots.
   */
  public isMCPPopoverInjected(): boolean {
    return Boolean(this.findMCPPopoverContainer());
  }

  // --- Event handlers ---

  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`GeminiBusiness page changed: from ${oldUrl || 'N/A'} to ${url}`);
    this.lastUrl = url;
    this.injectedFirstTurnUrl = null;
    this.injectedLandingElement = null;

    if (this.currentStatus !== 'active') return;

    if (this.isSupported()) {
      this.scheduleNavigationTimeout(() => {
        if (this.currentStatus !== 'active') return;
        this.setupUIIntegration();
      }, 600);

      this.scheduleNavigationTimeout(() => {
        if (this.currentStatus !== 'active') return;
        this.checkAndRestoreSidebar();
      }, 1400);
    } else {
      this.context.logger.warn('Page no longer supported after navigation');
    }

    this.context.eventBus.emit('app:site-changed', {
      site: url,
      hostname: window.location.hostname,
    });
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`GeminiBusiness host changed: from ${oldHost || 'N/A'} to ${newHost}`);

    if (!this.isSupported()) {
      this.context.logger.warn('GeminiBusiness adapter no longer supported on this host');
      this.context.eventBus.emit('adapter:deactivated', {
        pluginName: this.name,
        timestamp: Date.now(),
      });
    } else if (this.currentStatus === 'active') {
      this.setupUIIntegration();
    }
  }

  onToolDetected?(tools: any[]): void {
    this.context.logger.debug('Tools detected in GeminiBusiness adapter:', tools);
    const toolStore =
      typeof this.context.stores.tool?.getState === 'function'
        ? this.context.stores.tool.getState()
        : this.context.stores.tool;
    tools.forEach(tool => {
      toolStore?.addDetectedTool?.(tool);
    });
  }

  // --- Core ProseMirror insertion & submit helpers ---

  private focusEditorSafe(element: HTMLElement): void {
    try {
      element.focus({ preventScroll: true });
    } catch {
      try {
        element.focus();
      } catch {
        // ignore focus failures in hidden/background tabs
      }
    }
  }

  private writeParagraphsIntoProseMirror(
    element: HTMLElement,
    text: string,
    mode: 'append' | 'replace',
  ): void {
    const lines = text.split(/\r?\n/);
    if (mode === 'replace') {
      while (element.firstChild) {
        element.removeChild(element.firstChild);
      }
    } else {
      const separator = document.createElement('p');
      separator.appendChild(document.createElement('br'));
      element.appendChild(separator);
    }

    for (const line of lines) {
      const p = document.createElement('p');
      if (line.length > 0) {
        p.textContent = line;
      } else {
        p.appendChild(document.createElement('br'));
      }
      element.appendChild(p);
    }
  }

  private isComposerReadyAfterInsert(searchBar?: UcsSearchBarElement | null): boolean {
    const bar = searchBar?.isConnected ? searchBar : this.findSearchBar();
    if (!bar) return true;
    if (bar.isEmpty === false) return true;
    const sendBtn = this.findSendButton(bar);
    if (
      sendBtn &&
      !sendBtn.classList.contains('microphone') &&
      !sendBtn.classList.contains('stop') &&
      !this.isSendButtonDisabled(sendBtn, this.getInnerMdButton(sendBtn))
    ) {
      return true;
    }
    return bar.isEmpty !== true;
  }

  private dispatchBackgroundInsertSignals(element: HTMLElement, data: string): void {
    try {
      element.dispatchEvent(
        new InputEvent('input', {
          inputType: 'insertText',
          data,
          bubbles: true,
          composed: true,
        }),
      );
    } catch {
      element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  private async insertTextIntoProseMirror(element: HTMLElement, text: string): Promise<boolean> {
    const before = this.getElementContent(element);
    const isEditable = this.isContentEditableElement(element);
    const beforeLiveText = isEditable ? element.innerText || element.textContent || '' : before;
    const beforeLen = before.length;
    const beforeLiveTrimmedLen = beforeLiveText.trim().length;
    const hasExisting = before.trim().length > 0;
    const toInsert = hasExisting ? '\n\n' + text : text;
    const grew = (): boolean => {
      if (this.getElementContent(element).length > beforeLen) return true;
      if (isEditable) {
        const liveText = element.innerText || element.textContent || '';
        if (liveText.trim().length > beforeLiveTrimmedLen) return true;
        if (beforeLiveTrimmedLen > 0 && liveText.length > beforeLiveText.length) return true;
      }
      return false;
    };
    const succeed = (method: string): boolean => {
      const totalLength = this.getElementContent(element).length;
      this.emitExecutionCompleted(
        'insertText',
        { text },
        {
          success: true,
          originalLength: beforeLen,
          newLength: text.length,
          totalLength,
          method,
        },
      );
      this.context.logger.debug(
        `Text inserted via ${method}. Before: ${beforeLen}, Added: ${text.length}, After: ${totalLength}`,
      );
      return true;
    };

    const hidden = isTabHidden();

    // 1. ProseMirror-native paste: ClipboardEvent('paste') carrying a DataTransfer text/plain payload.
    //    ProseMirror handles paste synchronously in both visible and background tabs — verify immediately
    //    at 0ms and only wait PASTE_VERIFY_DELAY_MS (18ms) if Lit reconciles asynchronously.
    this.moveCaretToEnd(element);
    try {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', toInsert);
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: dataTransfer,
        }),
      );
    } catch (error) {
      this.context.logger.debug('ProseMirror paste dispatch threw, falling back:', error);
    }
    if (grew()) return succeed('prosemirror-paste');
    await this.delay(PASTE_VERIFY_DELAY_MS);
    if (grew()) return succeed('prosemirror-paste');

    // 2. Visible-tab fallback: document.execCommand('insertText') at the restored caret.
    //    Skipped when tab is hidden since Chromium/Firefox block execCommand without OS focus.
    if (!hidden) {
      this.context.logger.debug('ProseMirror paste did not grow content, falling back to execCommand');
      this.moveCaretToEnd(element);
      let execAccepted = false;
      try {
        execAccepted = document.execCommand('insertText', false, toInsert);
      } catch {
        execAccepted = false;
      }
      if (execAccepted && grew()) return succeed('execCommand-insertText');
      await this.delay(EXEC_COMMAND_VERIFY_DELAY_MS);
      if (grew()) return succeed('execCommand-insertText');
    }

    // 3. Background-safe InputEvent('beforeinput') fallback (does not require OS focus).
    this.moveCaretToEnd(element);
    try {
      element.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: toInsert,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    } catch (error) {
      this.context.logger.debug('ProseMirror beforeinput dispatch threw, falling back:', error);
    }
    if (grew()) return succeed('prosemirror-beforeinput');
    await this.delay(EXEC_COMMAND_VERIFY_DELAY_MS);
    if (grew()) return succeed('prosemirror-beforeinput');

    // 4. Background-safe ProseMirror <p> paragraph DOM insertion + composed input/change events,
    //    verifying searchBar.isEmpty / submit button enabled.
    this.context.logger.debug(
      `Using background-safe ProseMirror <p> DOM insertion (hidden=${String(hidden)})`,
    );
    this.writeParagraphsIntoProseMirror(element, text, hasExisting ? 'append' : 'replace');
    this.moveCaretToEnd(element);
    this.dispatchBackgroundInsertSignals(element, toInsert);

    if (grew() && this.isComposerReadyAfterInsert(this.findSearchBar())) {
      return succeed('prosemirror-bg-dom');
    }

    const verifyDeadline = Date.now() + 400;
    let nudged = false;
    while (Date.now() < verifyDeadline) {
      const searchBar = this.findSearchBar();
      const remaining = verifyDeadline - Date.now();
      if (remaining <= 0) break;
      await this.waitForConditionOnNodes(
        [searchBar?.shadowRoot, searchBar],
        () => grew() && this.isComposerReadyAfterInsert(searchBar?.isConnected ? searchBar : this.findSearchBar()),
        Math.min(EXEC_COMMAND_VERIFY_DELAY_MS, remaining),
      );
      const freshSearchBar = this.findSearchBar();
      if (grew() && this.isComposerReadyAfterInsert(freshSearchBar)) {
        return succeed('prosemirror-bg-dom');
      }
      if (!nudged && Date.now() >= verifyDeadline - 250 && grew()) {
        nudged = true;
        this.dispatchBackgroundInsertSignals(element, toInsert);
      }
    }

    if (grew() && this.isComposerReadyAfterInsert(this.findSearchBar())) {
      return succeed('prosemirror-bg-dom');
    }

    if (grew()) {
      this.context.logger.warn(
        'GeminiBusiness ProseMirror DOM updated in background, but searchBar.isEmpty remained true and submit button did not enable',
      );
      this.emitExecutionFailed('insertText', 'Composer DOM updated but searchBar remained empty');
      return false;
    }

    this.context.logger.error(
      'GeminiBusiness composer content did not grow after paste, execCommand, beforeinput or <p> DOM write',
    );
    this.emitExecutionFailed('insertText', 'Composer content unchanged after insertion');
    return false;
  }

  private moveCaretToEnd(element: HTMLElement): void {
    this.focusEditorSafe(element);
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);

    // Chromium exposes getSelection() on ShadowRoot; fall back to window.getSelection()
    const root = element.getRootNode();
    const shadowWithSelection = root as ShadowRoot & { getSelection?: () => Selection | null };
    const selection =
      typeof shadowWithSelection?.getSelection === 'function'
        ? shadowWithSelection.getSelection()
        : window.getSelection();

    if (selection) {
      try {
        selection.removeAllRanges();
        selection.addRange(range);
      } catch {
        const winSelection = window.getSelection();
        if (winSelection) {
          winSelection.removeAllRanges();
          winSelection.addRange(range);
        }
      }
    }
  }

  private selectAllContent(element: HTMLElement): void {
    this.focusEditorSafe(element);
    const range = document.createRange();
    range.selectNodeContents(element);

    const root = element.getRootNode();
    const shadowWithSelection = root as ShadowRoot & { getSelection?: () => Selection | null };
    const selection =
      typeof shadowWithSelection?.getSelection === 'function'
        ? shadowWithSelection.getSelection()
        : window.getSelection();

    if (selection) {
      try {
        selection.removeAllRanges();
        selection.addRange(range);
      } catch {
        const winSelection = window.getSelection();
        if (winSelection) {
          winSelection.removeAllRanges();
          winSelection.addRange(range);
        }
      }
    }
  }

  // --- First-turn MCP auto-inject ---

  private setupFirstTurnAutoInject(): void {
    if (this.firstTurnListenersSetup) return;

    // Hydrate toggle preference from extension storage.local (default true)
    const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
    try {
      if (browserApi?.storage?.local?.get) {
        Promise.resolve(browserApi.storage.local.get(AUTO_INJECT_FIRST_TURN_KEY))
          .then((result: Record<string, unknown> | undefined) => {
            this.autoInjectFirstTurn = result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false;
          })
          .catch(() => {
            this.autoInjectFirstTurn = true;
          });
      }
    } catch {
      this.autoInjectFirstTurn = true;
    }

    if (browserApi?.storage?.onChanged?.addListener) {
      this.storageChangeHandler = (changes, areaName) => {
        if (areaName === 'local' && changes[AUTO_INJECT_FIRST_TURN_KEY]) {
          this.autoInjectFirstTurn = changes[AUTO_INJECT_FIRST_TURN_KEY].newValue !== false;
        }
      };
      try {
        browserApi.storage.onChanged.addListener(this.storageChangeHandler);
      } catch {
        this.storageChangeHandler = null;
      }
    }

    // Capture-phase listeners on document pierce open ShadowRoots via composedPath()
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

      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      const editor = path.find(
        (node): node is HTMLElement => node instanceof HTMLElement && node.matches(PROSEMIRROR_MATCH_SELECTOR),
      );
      if (!editor) return;

      this.maybeInterceptFirstTurnSend(event, editor);
    };

    this.firstTurnClickHandler = (event: MouseEvent) => {
      if (event.button !== 0) return;

      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      const submitBtn = path.find(
        (node): node is MdIconButtonElement =>
          node instanceof HTMLElement &&
          node.matches(SUBMIT_BUTTON_MATCH_SELECTOR) &&
          !node.classList.contains('microphone') &&
          !node.classList.contains('stop'),
      );
      if (!submitBtn) return;

      if (this.isSendButtonDisabled(submitBtn, this.getInnerMdButton(submitBtn))) return;

      const editor = this.findChatInput();
      if (!editor) return;

      this.maybeInterceptFirstTurnSend(event, editor);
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
    const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
    if (this.storageChangeHandler && browserApi?.storage?.onChanged?.removeListener) {
      try {
        browserApi.storage.onChanged.removeListener(this.storageChangeHandler);
      } catch {
        // ignore invalidated extension context
      }
      this.storageChangeHandler = null;
    }
    this.firstTurnListenersSetup = false;
    this.isAutoInjectingFirstTurn = false;
    this.injectedFirstTurnUrl = null;
    this.injectedLandingElement = null;
  }

  private hasAlreadyInjectedCurrentSession(): boolean {
    if (this.injectedFirstTurnUrl !== window.location.href) {
      return false;
    }
    // If Lit swapped in a brand-new ucs-chat-landing at the same URL (e.g. New Chat), allow injection
    if (this.injectedLandingElement) {
      const currentLanding = querySelectorDeep(CHAT_LANDING_SELECTOR);
      if (currentLanding && currentLanding !== this.injectedLandingElement) {
        return false;
      }
    }
    return true;
  }

  private isFirstTurnChat(): boolean {
    if (this.hasAlreadyInjectedCurrentSession()) {
      return false;
    }
    return querySelectorAllDeep(QUESTION_BLOCK_SELECTOR).length === 0;
  }

  private getComposerText(editor: HTMLElement): string {
    const raw =
      this.isContentEditableElement(editor) && typeof editor.innerText === 'string'
        ? editor.innerText
        : this.getElementContent(editor);
    return raw.replace(/\u200B/g, '').trim();
  }

  private hasExistingMcpInstructions(text: string): boolean {
    return (
      text.includes('[SuperAssistant tools') ||
      text.includes('<system>') ||
      text.includes('[SuperAssistant Operational Instructions]')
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

    // Skip if composer is disabled or actively streaming
    const searchBar = this.findSearchBar();
    if (searchBar?.isDisabled || this.hasStopButton(searchBar)) {
      return;
    }

    const existingUserText = this.getComposerText(editor);
    if (!existingUserText) {
      return;
    }

    const notifyManualTurn = () => {
      notifyGeminiBusinessSubmission();
      noteGeTurnSubmitted();
    };

    // Condition 1: user preference enabled (default true)
    if (this.autoInjectFirstTurn === false) {
      notifyManualTurn();
      return;
    }

    // Condition 2: MCP connected AND at least 1 tool enabled
    if (useConnectionStore.getState().status !== 'connected') {
      notifyManualTurn();
      return;
    }
    const toolState = useToolStore.getState();
    const enabledCount = toolState.availableTools.filter(t => toolState.enabledTools.has(t.name)).length;
    if (enabledCount === 0) {
      notifyManualTurn();
      return;
    }

    // Condition 3: first turn of this conversation & not already injected in this session
    if (!this.isFirstTurnChat()) {
      notifyManualTurn();
      return;
    }

    // Condition 4: non-empty user text without existing MCP instructions
    if (this.hasExistingMcpInstructions(existingUserText)) {
      notifyManualTurn();
      return;
    }

    // Build exact current instructions synchronously before cancelling the raw send
    const instructions = this.buildCurrentMcpInstructions();
    if (!instructions) {
      notifyManualTurn();
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();

    const combinedText = `${instructions}\n\n${existingUserText}`;
    void this.performFirstTurnAutoInjectAndSend(editor, combinedText);
  }

  private hasInstructionsAtStart(text: string): boolean {
    return (
      text.startsWith('[SuperAssistant tools') ||
      text.startsWith('[SuperAssistant Operational Instructions]') ||
      text.startsWith('<system>')
    );
  }

  private async replaceProseMirrorContent(editor: HTMLElement, combinedText: string): Promise<boolean> {
    // 1. Select all & notify ProseMirror selection observer before dispatching paste
    this.selectAllContent(editor);
    document.dispatchEvent(new Event('selectionchange'));
    await this.delay(AUTO_INJECT_SELECTION_SYNC_MS);

    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', combinedText);
    editor.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dataTransfer,
      }),
    );

    let after = this.getComposerText(editor);
    if (this.hasInstructionsAtStart(after)) {
      return true;
    }
    await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
    after = this.getComposerText(editor);
    if (this.hasInstructionsAtStart(after)) {
      return true;
    }

    // 2. Fallback: native execCommand('insertText') replaces the active selection cleanly (visible tab)
    if (!isTabHidden()) {
      this.context.logger.debug(
        'First-turn auto-inject paste did not replace ProseMirror content cleanly, falling back to execCommand',
      );
      this.selectAllContent(editor);
      try {
        document.execCommand('insertText', false, combinedText);
      } catch {
        // ignore
      }
      this.dispatchBackgroundInsertSignals(editor, combinedText);

      after = this.getComposerText(editor);
      if (this.hasExistingMcpInstructions(after)) {
        return true;
      }
      await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
      after = this.getComposerText(editor);
      if (this.hasExistingMcpInstructions(after)) {
        return true;
      }
    }

    // 3. Background-safe fallback: beforeinput -> clean <p> paragraph DOM write + composed events
    this.selectAllContent(editor);
    try {
      editor.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: combinedText,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    } catch {
      // ignore
    }
    after = this.getComposerText(editor);
    if (this.hasExistingMcpInstructions(after)) {
      return true;
    }
    await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
    after = this.getComposerText(editor);
    if (this.hasExistingMcpInstructions(after)) {
      return true;
    }

    this.writeParagraphsIntoProseMirror(editor, combinedText, 'replace');
    this.moveCaretToEnd(editor);
    this.dispatchBackgroundInsertSignals(editor, combinedText);
    await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
    after = this.getComposerText(editor);
    return this.hasExistingMcpInstructions(after);
  }

  private async performFirstTurnAutoInjectAndSend(editor: HTMLElement, combinedText: string): Promise<void> {
    this.isAutoInjectingFirstTurn = true;
    try {
      const targetEditor = editor.isConnected ? editor : this.findChatInput();
      if (!targetEditor) {
        this.context.logger.warn('First-turn auto-inject aborted: ProseMirror editor disconnected');
        return;
      }

      const replaced = await this.replaceProseMirrorContent(targetEditor, combinedText);
      if (replaced) {
        this.injectedFirstTurnUrl = window.location.href;
        this.injectedLandingElement = querySelectorDeep(CHAT_LANDING_SELECTOR);
        this.context.logger.debug('First-turn MCP instructions prepended successfully');
      } else {
        this.context.logger.warn('First-turn MCP instruction prepend did not verify; sending current prompt');
      }

      // Wait briefly if .send-button.submit is still reconciling after content replacement
      const deadline = Date.now() + AUTO_INJECT_SUBMIT_WAIT_MS;
      let searchBar = this.findSearchBar();
      let sendBtn = this.findSendButton(searchBar);
      while (
        Date.now() < deadline &&
        (!sendBtn ||
          sendBtn.classList.contains('microphone') ||
          sendBtn.classList.contains('stop') ||
          this.isSendButtonDisabled(sendBtn, this.getInnerMdButton(sendBtn)))
      ) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitForConditionOnNodes(
          [searchBar?.shadowRoot, searchBar],
          () => {
            const bar = searchBar?.isConnected ? searchBar : this.findSearchBar();
            const btn = this.findSendButton(bar);
            return Boolean(
              btn &&
                !btn.classList.contains('microphone') &&
                !btn.classList.contains('stop') &&
                !this.isSendButtonDisabled(btn, this.getInnerMdButton(btn)),
            );
          },
          Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
        );
        searchBar = this.findSearchBar();
        sendBtn = this.findSendButton(searchBar);
      }

      if (
        sendBtn &&
        !sendBtn.classList.contains('microphone') &&
        !sendBtn.classList.contains('stop') &&
        !NON_SEND_ARIA_RE.test(this.getControlAriaLabel(sendBtn))
      ) {
        const innerBtn = this.getInnerMdButton(sendBtn);
        if (!this.isSendButtonDisabled(sendBtn, innerBtn)) {
          notifyGeminiBusinessSubmission();
          noteGeTurnSubmitted();
          (innerBtn ?? sendBtn).click();
          return;
        }
      }

      // Fallback to Enter key if no enabled submit button was resolved
      notifyGeminiBusinessSubmission();
      noteGeTurnSubmitted();
      await this.submitWithEnterKey(searchBar);
    } catch (error) {
      this.context.logger.error(
        `Error during first-turn MCP auto-inject: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.isAutoInjectingFirstTurn = false;
    }
  }

  private async submitWithEnterKey(searchBar?: UcsSearchBarElement | null): Promise<boolean> {
    const chatInput = this.findChatInput(searchBar);
    if (!chatInput) {
      this.emitExecutionFailed('submitForm', 'Chat input element not found for Enter key fallback');
      return false;
    }

    if (this.getElementContent(chatInput).trim().length === 0) {
      this.emitExecutionFailed('submitForm', 'Composer is empty for Enter key fallback');
      return false;
    }

    chatInput.focus();
    const enterEvents = ['keydown', 'keypress', 'keyup'] as const;
    for (const eventType of enterEvents) {
      chatInput.dispatchEvent(
        new KeyboardEvent(eventType, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    }

    this.emitExecutionCompleted('submitForm', {}, { success: true, method: 'enterKey-fallback' });
    this.context.logger.debug('GeminiBusiness prompt submitted via Enter key fallback');
    return true;
  }

  // --- Deep Shadow DOM element resolution helpers ---

  private findSearchBar(): UcsSearchBarElement | null {
    const candidates = querySelectorAllDeep<UcsSearchBarElement>(SEARCH_BAR_SELECTOR);
    if (candidates.length === 0) return null;

    let firstConnected: UcsSearchBarElement | null = null;
    for (const candidate of candidates) {
      if (!candidate.isConnected) continue;
      if (!firstConnected) firstConnected = candidate;
      if (this.isElementVisible(candidate)) {
        return candidate;
      }
    }
    return firstConnected;
  }

  private findChatInput(searchBar?: UcsSearchBarElement | null): HTMLElement | null {
    const bar = searchBar ?? this.findSearchBar();
    const selectorList = this.splitSelectors(this.selectors.chatInput);

    if (bar?.shadowRoot) {
      const scoped = this.findFirstMatchingDeep<HTMLElement>(selectorList, bar.shadowRoot);
      if (scoped) return scoped;
    }

    return this.findFirstMatchingDeep<HTMLElement>(selectorList, document);
  }

  private findSendButton(searchBar?: UcsSearchBarElement | null): MdIconButtonElement | null {
    const bar = searchBar ?? this.findSearchBar();
    const selectorList = this.splitSelectors(this.selectors.submitButton);

    if (bar?.shadowRoot) {
      return this.findFirstMatchingDeep<MdIconButtonElement>(selectorList, bar.shadowRoot);
    }

    return this.findFirstMatchingDeep<MdIconButtonElement>(selectorList, document);
  }

  private hasStopButton(searchBar?: UcsSearchBarElement | null): boolean {
    const bar = searchBar ?? this.findSearchBar();
    if (bar?.shadowRoot) {
      return Boolean(bar.shadowRoot.querySelector(STOP_BUTTON_SELECTOR));
    }
    return Boolean(querySelectorDeep(STOP_BUTTON_SELECTOR, document));
  }

  private findFileInput(searchBar?: UcsSearchBarElement | null): HTMLInputElement | null {
    const bar = searchBar ?? this.findSearchBar();
    const selectorList = this.splitSelectors(this.selectors.fileInput);

    if (bar?.shadowRoot) {
      const scoped = this.findFirstMatchingDeep<HTMLInputElement>(selectorList, bar.shadowRoot);
      if (scoped) return scoped;
    }

    return this.findFirstMatchingDeep<HTMLInputElement>(selectorList, document);
  }

  private findMCPPopoverContainer(): HTMLElement | null {
    if (this.mcpPopoverContainer?.isConnected) {
      return this.mcpPopoverContainer;
    }
    return querySelectorDeep<HTMLElement>(`#${POPOVER_CONTAINER_ID}`);
  }

  private findFirstMatchingDeep<T extends Element = HTMLElement>(
    selectors: string[],
    root: ParentNode,
  ): T | null {
    for (const selector of selectors) {
      const match = querySelectorDeep<T>(selector, root);
      if (match) return match;
    }
    return null;
  }

  private splitSelectors(raw: string): string[] {
    return raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }

  private getInnerMdButton(mdButton: MdIconButtonElement): HTMLButtonElement | null {
    return mdButton.shadowRoot?.querySelector<HTMLButtonElement>('button#button, button') ?? null;
  }

  private getControlAriaLabel(mdButton: MdIconButtonElement): string {
    const inner = this.getInnerMdButton(mdButton);
    return [
      mdButton.getAttribute('aria-label'),
      mdButton.getAttribute('data-aria-label'),
      mdButton.getAttribute('title'),
      inner?.getAttribute('aria-label'),
      inner?.getAttribute('title'),
    ]
      .filter(Boolean)
      .join(' ');
  }

  private isSendButtonDisabled(
    mdButton: MdIconButtonElement,
    innerButton: HTMLButtonElement | null,
  ): boolean {
    return Boolean(
      mdButton.disabled ||
        mdButton.softDisabled ||
        mdButton.hasAttribute('disabled') ||
        mdButton.getAttribute('aria-disabled') === 'true' ||
        innerButton?.disabled ||
        innerButton?.hasAttribute('disabled') ||
        innerButton?.getAttribute('aria-disabled') === 'true',
    );
  }

  private isElementVisible(element: HTMLElement): boolean {
    if (!element.isConnected || element.hidden) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  }

  private isContentEditableElement(element: HTMLElement): boolean {
    return (
      element.isContentEditable ||
      element.getAttribute('contenteditable') === 'true' ||
      element.hasAttribute('contenteditable')
    );
  }

  private getElementContent(element: HTMLElement): string {
    if (this.isContentEditableElement(element)) {
      return element.textContent ?? '';
    }
    return (element as HTMLInputElement | HTMLTextAreaElement).value ?? '';
  }

  // --- Lifecycle, observers, and UI integration ---

  private setupUrlTracking(): void {
    if (this.urlCheckInterval) return;

    this.urlCheckInterval = setInterval(() => {
      const currentUrl = window.location.href;
      if (currentUrl !== this.lastUrl) {
        const previousUrl = this.lastUrl;
        this.lastUrl = currentUrl;
        this.context.logger.debug(`URL changed from ${previousUrl} to ${currentUrl}`);
        this.onPageChanged?.(currentUrl, previousUrl);
      }
    }, 1000);
  }

  private setupStoreEventListeners(): void {
    if (this.storeEventListenersSetup) {
      return;
    }

    this.context.logger.debug(`Setting up store event listeners for GeminiBusiness adapter instance #${this.instanceId}`);

    const unsubToolCompleted = this.context.eventBus.on('tool:execution-completed', data => {
      this.handleToolExecutionCompleted(data);
    });

    const unsubToolFailed = this.context.eventBus.on('tool:execution-failed', data => {
      const toolName = typeof data?.toolName === 'string' ? data.toolName : '';
      if (toolName && !INTERNAL_ADAPTER_TOOL_NAMES.has(toolName)) {
        noteGeToolResult(toolName, false);
      }
    });

    const unsubSidebarToggle = this.context.eventBus.on('ui:sidebar-toggle', data => {
      this.context.logger.debug('Sidebar toggled:', data);
    });

    this.storeUnsubscribers.push(unsubToolCompleted, unsubToolFailed, unsubSidebarToggle);
    this.storeEventListenersSetup = true;
  }

  private cleanupStoreEventListeners(): void {
    for (const unsub of this.storeUnsubscribers) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors
      }
    }
    this.storeUnsubscribers = [];
    this.storeEventListenersSetup = false;
  }

  private setupDOMObservers(): void {
    if (this.domObserversSetup) {
      return;
    }

    this.context.logger.debug(
      `Setting up deep Shadow DOM observer for GeminiBusiness adapter instance #${this.instanceId}`,
    );

    const rootNode: Node = document.body || document.documentElement;
    this.deepObserver = createDeepShadowObserver(
      () => {
        if (this.currentStatus !== 'active') return;
        // Fast O(1) check: skip deep scans while our mounted controls are still connected
        if (this.mcpPopoverContainer?.isConnected && this.telemetryPillElement?.isConnected) return;

        this.scheduleDebouncedReinjection();
      },
      rootNode,
      { childList: true, subtree: true },
    );

    this.domObserversSetup = true;
  }

  private scheduleDebouncedReinjection(): void {
    if (this.observerDebounceTimeoutId) return;

    this.observerDebounceTimeoutId = setTimeout(() => {
      this.observerDebounceTimeoutId = null;
      if (this.currentStatus !== 'active') return;

      const insertionPoint = this.findButtonInsertionPoint();
      if (!insertionPoint) return;

      if (!this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover missing after Shadow DOM transition, re-injecting');
        this.injectMCPPopover(insertionPoint);
      } else if (!this.isTelemetryPillInjected()) {
        this.injectTelemetryPill(insertionPoint);
      }
    }, OBSERVER_REINJECT_DEBOUNCE_MS);
  }

  private cleanupDOMObservers(): void {
    this.context.logger.debug('Cleaning up deep Shadow DOM observer for GeminiBusiness adapter');

    if (this.observerDebounceTimeoutId) {
      clearTimeout(this.observerDebounceTimeoutId);
      this.observerDebounceTimeoutId = null;
    }

    if (this.deepObserver) {
      this.deepObserver.disconnect();
      this.deepObserver = null;
    }
  }

  private setupUIIntegration(): void {
    if (this.uiIntegrationSetup) {
      this.context.logger.debug(
        `UI integration already set up for instance #${this.instanceId}, verifying popover mount`,
      );
    } else {
      this.context.logger.debug(`Setting up UI integration for GeminiBusiness adapter instance #${this.instanceId}`);
      this.uiIntegrationSetup = true;
    }

    this.waitForPageReady()
      .then(() => {
        if (this.currentStatus !== 'active') return;
        this.injectMCPPopoverWithRetry();
      })
      .catch(error => {
        this.context.logger.debug('Initial page ready check timed out (observer/periodic check will retry):', error);
      });
  }

  private async waitForPageReady(): Promise<void> {
    if (this.waitReadyTimeoutId) {
      clearTimeout(this.waitReadyTimeoutId);
      this.waitReadyTimeoutId = null;
    }

    return new Promise((resolve, reject) => {
      let attempts = 0;
      const maxAttempts = 15;

      const checkReady = () => {
        this.waitReadyTimeoutId = null;
        if (this.currentStatus !== 'active') {
          reject(new Error('Adapter deactivated while waiting for page ready'));
          return;
        }

        attempts++;
        const insertionPoint = this.findButtonInsertionPoint();
        if (insertionPoint) {
          this.context.logger.debug(`GeminiBusiness composer ready for MCP popover (attempt ${attempts}/${maxAttempts})`);
          resolve();
        } else if (attempts >= maxAttempts) {
          reject(new Error(`No insertion point found after ${maxAttempts} attempts`));
        } else {
          this.waitReadyTimeoutId = setTimeout(checkReady, 400);
        }
      };

      this.waitReadyTimeoutId = setTimeout(checkReady, 100);
    });
  }

  private injectMCPPopoverWithRetry(maxRetries: number = 5): void {
    if (this.retryTimeoutId) {
      clearTimeout(this.retryTimeoutId);
      this.retryTimeoutId = null;
    }

    const attemptInjection = (attempt: number) => {
      this.retryTimeoutId = null;
      if (this.currentStatus !== 'active') return;

      if (this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover already exists in Shadow DOM');
        return;
      }

      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.injectMCPPopover(insertionPoint);
      } else if (attempt < maxRetries) {
        this.context.logger.debug(
          `Insertion point not found, retrying in 1s (attempt ${attempt}/${maxRetries})`,
        );
        this.retryTimeoutId = setTimeout(() => attemptInjection(attempt + 1), 1000);
      } else {
        this.context.logger.warn('Failed to inject MCP popover after maximum retries');
      }
    };

    attemptInjection(1);
  }

  private setupPeriodicPopoverCheck(): void {
    if (this.popoverCheckInterval) return;

    this.popoverCheckInterval = setInterval(() => {
      if (this.currentStatus !== 'active') return;
      const hasPopover = this.isMCPPopoverInjected();
      const hasPill = this.isTelemetryPillInjected();
      if (hasPopover && hasPill) return;

      const insertionPoint = this.findButtonInsertionPoint();
      if (!insertionPoint) return;

      if (!hasPopover) {
        this.context.logger.debug('Periodic check detected missing MCP popover, re-injecting');
        this.injectMCPPopover(insertionPoint);
      } else if (!hasPill) {
        this.injectTelemetryPill(insertionPoint);
      }
    }, PERIODIC_POPOVER_CHECK_MS);
  }

  /**
   * Locate `div.actions-buttons.omnibar` inside `ucs-search-bar.shadowRoot` and return
   * `div.actions-gap` as the `insertBefore` anchor so Lit comment markers remain undisturbed.
   */
  private findButtonInsertionPoint(): PopoverInsertionPoint | null {
    const searchBar = this.findSearchBar();
    const searchRoot: ParentNode = searchBar?.shadowRoot ?? document;

    const primarySelectors = this.splitSelectors(this.selectors.buttonInsertionContainer);
    for (const selector of primarySelectors) {
      const container = querySelectorDeep(selector, searchRoot) ?? (searchRoot !== document ? querySelectorDeep(selector, document) : null);
      if (container) {
        const actionsGap = container.querySelector(ACTIONS_GAP_SELECTOR);
        return { container, insertBefore: actionsGap };
      }
    }

    const fallbackSelectors = this.splitSelectors(this.selectors.fallbackInsertion);
    for (const selector of fallbackSelectors) {
      const container = querySelectorDeep(selector, searchRoot) ?? (searchRoot !== document ? querySelectorDeep(selector, document) : null);
      if (container) {
        const actionsGap = container.querySelector(ACTIONS_GAP_SELECTOR);
        return { container, insertBefore: actionsGap };
      }
    }

    return null;
  }

  private injectMCPPopover(insertionPoint: PopoverInsertionPoint): void {
    if (this.currentStatus !== 'active') return;

    try {
      if (this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover already exists, skipping injection');
        return;
      }

      // Cleanly unmount any previous detached React root (e.g. ucs-chat-landing -> ucs-conversation)
      if (this.popoverRoot) {
        this.unmountPopoverRoot();
      }

      const { container, insertBefore } = insertionPoint;

      // Inject adapter button CSS directly into the container's ShadowRoot so rules apply inside Shadow DOM
      this.injectButtonStylesIntoRoot(container.getRootNode());

      const reactContainer = document.createElement('div');
      reactContainer.id = POPOVER_CONTAINER_ID;
      reactContainer.style.display = 'inline-flex';
      reactContainer.style.alignItems = 'center';
      reactContainer.style.margin = '0 2px';
      reactContainer.style.flexShrink = '1';
      reactContainer.style.minWidth = '0';
      reactContainer.style.maxWidth = '100%';

      if (insertBefore && insertBefore.parentNode === container) {
        container.insertBefore(reactContainer, insertBefore);
        this.context.logger.debug('Inserted MCP popover container right before div.actions-gap');
      } else {
        container.appendChild(reactContainer);
        this.context.logger.debug('Appended MCP popover container to omnibar actions container');
      }

      this.mcpPopoverContainer = reactContainer;
      this.renderMCPPopover(reactContainer);
      this.injectTelemetryPill(insertionPoint);
    } catch (error) {
      this.context.logger.error('Failed to inject MCP popover:', error);
    }
  }

  private renderMCPPopover(container: HTMLElement): void {
    this.context.logger.debug('Rendering MCP popover into GeminiBusiness Shadow DOM container');

    Promise.all([
      import('react'),
      import('react-dom/client'),
      import('../../components/mcpPopover/mcpPopover'),
    ])
      .then(([React, ReactDOM, { MCPPopover }]) => {
        // Guard against deactivation or Lit detaching the container while async chunks loaded
        if (
          this.currentStatus !== 'active' ||
          !container.isConnected ||
          this.mcpPopoverContainer !== container
        ) {
          this.context.logger.debug('Aborting MCP popover render: adapter inactive or container detached');
          return;
        }

        const toggleStateManager = this.createToggleStateManager();
        const adapterButtonConfig = {
          className: 'mcp-gemini-business-button-base',
          contentClassName: 'mcp-gemini-business-button-content',
          textClassName: 'mcp-gemini-business-button-text',
          activeClassName: 'mcp-button-active',
        };

        const root = ReactDOM.createRoot(container);
        this.popoverRoot = root;
        root.render(
          React.createElement(MCPPopover, {
            toggleStateManager,
            adapterButtonConfig,
            adapterName: this.name,
          }),
        );

        this.context.logger.debug('MCP popover rendered successfully in GeminiBusiness');
      })
      .catch(error => {
        this.context.logger.error('Failed to render MCP popover:', error);
      });
  }

  private createToggleStateManager() {
    const context = this.context;
    const getPopoverContainer = () => this.findMCPPopoverContainer();

    const getUIStore = () =>
      typeof context.stores.ui?.getState === 'function'
        ? context.stores.ui.getState()
        : context.stores.ui;

    const stateManager = {
      getState: () => {
        try {
          const uiState = getUIStore();
          const mcpEnabled = uiState?.mcpEnabled ?? false;
          const autoInsert = uiState?.preferences?.autoInsert ?? false;
          const autoSubmit = uiState?.preferences?.autoSubmit ?? false;
          const autoExecute = uiState?.preferences?.autoExecute ?? false;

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
        context.logger.debug(`Setting MCP ${enabled ? 'enabled' : 'disabled'} in GeminiBusiness`);

        try {
          const uiState = getUIStore();
          if (uiState?.setMCPEnabled) {
            if (uiState.mcpEnabled !== enabled) {
              uiState.setMCPEnabled(enabled, 'mcp-popover-toggle');
            }
          } else if (uiState?.setSidebarVisibility) {
            uiState.setSidebarVisibility(enabled, 'mcp-popover-toggle-fallback');
          }

          const sidebarPlugin = (
            window as unknown as {
              activeSidebarPlugin?: {
                showSidebar: (force?: boolean) => Promise<void>;
                hideSidebar: () => void;
              };
            }
          ).activeSidebarPlugin;
          const sidebarManager = (
            window as unknown as {
              activeSidebarManager?: {
                show: (syncState?: boolean) => Promise<void>;
                hide: () => Promise<void> | void;
              };
            }
          ).activeSidebarManager;

          if (enabled) {
            if (sidebarPlugin) {
              sidebarPlugin.showSidebar(true).catch((error: unknown) => {
                context.logger.error('Error showing sidebar via SidebarPlugin:', error);
              });
            } else if (sidebarManager) {
              sidebarManager.show(true).catch((error: unknown) => {
                context.logger.error('Error showing sidebar:', error);
              });
            }
          } else {
            if (sidebarPlugin) {
              sidebarPlugin.hideSidebar();
            } else if (sidebarManager) {
              Promise.resolve(sidebarManager.hide()).catch((error: unknown) => {
                context.logger.error('Error hiding sidebar:', error);
              });
            }
          }
        } catch (error) {
          context.logger.error('Error in setMCPEnabled:', error);
        }

        stateManager.updateUI();
      },

      setAutoInsert: (enabled: boolean) => {
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoInsert !== enabled) {
          uiState.updatePreferences({ autoInsert: enabled });
        }
        stateManager.updateUI();
      },

      setAutoSubmit: (enabled: boolean) => {
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoSubmit !== enabled) {
          uiState.updatePreferences({ autoSubmit: enabled });
        }
        stateManager.updateUI();
      },

      setAutoExecute: (enabled: boolean) => {
        const uiState = getUIStore();
        if (uiState?.updatePreferences && uiState?.preferences?.autoExecute !== enabled) {
          uiState.updatePreferences({ autoExecute: enabled });
        }
        stateManager.updateUI();
      },

      updateUI: () => {
        const popoverContainer = getPopoverContainer();
        if (popoverContainer) {
          const currentState = stateManager.getState();
          const event = new CustomEvent('mcp:update-toggle-state', {
            detail: { toggleState: currentState },
          });
          popoverContainer.dispatchEvent(event);
        }
      },
    };

    return stateManager;
  }

  private unmountPopoverRoot(): void {
    if (!this.popoverRoot) return;
    try {
      this.popoverRoot.unmount();
    } catch {
      // ignore unmount error if host root was already torn down by Lit
    }
    this.popoverRoot = null;
  }

  private cleanupUIIntegration(): void {
    this.context.logger.debug('Cleaning up UI integration for GeminiBusiness adapter');

    this.unmountPopoverRoot();

    if (this.mcpPopoverContainer) {
      try {
        this.mcpPopoverContainer.remove();
      } catch {
        // ignore
      }
      this.mcpPopoverContainer = null;
    }

    const strayPopovers = querySelectorAllDeep<HTMLElement>(`#${POPOVER_CONTAINER_ID}`);
    for (const el of strayPopovers) {
      el.remove();
    }

    this.cleanupTelemetryPill();
  }

  private clearAllTimers(): void {
    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }
    if (this.popoverCheckInterval) {
      clearInterval(this.popoverCheckInterval);
      this.popoverCheckInterval = null;
    }
    if (this.waitReadyTimeoutId) {
      clearTimeout(this.waitReadyTimeoutId);
      this.waitReadyTimeoutId = null;
    }
    if (this.retryTimeoutId) {
      clearTimeout(this.retryTimeoutId);
      this.retryTimeoutId = null;
    }
    if (this.observerDebounceTimeoutId) {
      clearTimeout(this.observerDebounceTimeoutId);
      this.observerDebounceTimeoutId = null;
    }
    for (const timeoutId of this.navigationTimeouts) {
      clearTimeout(timeoutId);
    }
    this.navigationTimeouts.clear();
  }

  private scheduleNavigationTimeout(callback: () => void, delayMs: number): void {
    const id = setTimeout(() => {
      this.navigationTimeouts.delete(id);
      callback();
    }, delayMs);
    this.navigationTimeouts.add(id);
  }

  private handleToolExecutionCompleted(data: any): void {
    if (!this.shouldHandleEvents()) return;

    const toolName = typeof data?.execution?.toolName === 'string' ? data.execution.toolName : '';
    if (toolName && !INTERNAL_ADAPTER_TOOL_NAMES.has(toolName)) {
      noteGeToolResult(toolName, data?.execution?.status !== 'error');
    }

    const uiState =
      typeof this.context.stores.ui?.getState === 'function'
        ? this.context.stores.ui.getState()
        : this.context.stores.ui;
    if (uiState && data?.execution) {
      this.context.logger.debug('Tool execution handled in GeminiBusiness adapter');
    }
  }

  // --- Settings diagnostics hooks ('mcp:ignore-old-history', 'mcp:copy-tool-prompt') ---

  private emitDiagnosticsFeedback(action: string, ok: boolean, message: string): void {
    try {
      window.dispatchEvent(new CustomEvent('mcp:diagnostics-feedback', { detail: { ok, message, action } }));
    } catch {
      // ignore
    }
  }

  private setupDiagnosticsWindowListeners(): void {
    if (typeof window === 'undefined' || this.diagnosticsWindowHandlers.length > 0) return;

    const onIgnoreOldHistory: EventListener = () => {
      if (this.currentStatus !== 'active') return;
      try {
        // Fresh walk, then rebuild the turn gate: every block currently on screen becomes historical
        // and nothing auto-executes until the next real submission.
        invalidateShadowRootCache();
        resetGeminiBusinessTurnGateForTests();
        initializeGeminiBusinessTurnGate();
        this.emitDiagnosticsFeedback(
          'ignore-old-history',
          true,
          'Đã bỏ qua thẻ tool cũ — chỉ tool của lượt gửi tiếp theo mới được tự chạy.',
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.emitDiagnosticsFeedback('ignore-old-history', false, `Không thể bỏ qua thẻ cũ: ${msg}`);
      }
    };

    const onCopyToolPrompt: EventListener = () => {
      if (this.currentStatus !== 'active') return;
      const instructions = this.buildCurrentMcpInstructions();
      if (!instructions) {
        this.emitDiagnosticsFeedback(
          'copy-tool-prompt',
          false,
          'Chưa có tool nào được bật (hoặc MCP chưa kết nối) — không có prompt để copy.',
        );
        return;
      }
      // Called synchronously inside the Settings click so the clipboard write keeps user activation.
      void this.copyTextToClipboard(instructions).then(ok => {
        this.emitDiagnosticsFeedback(
          'copy-tool-prompt',
          ok,
          ok
            ? `Đã copy prompt tool MCP (${instructions.length.toLocaleString()} ký tự).`
            : 'Trình duyệt chặn ghi clipboard — hãy bấm lại khi trang đang được focus.',
        );
      });
    };

    window.addEventListener('mcp:ignore-old-history', onIgnoreOldHistory);
    window.addEventListener('mcp:copy-tool-prompt', onCopyToolPrompt);
    this.diagnosticsWindowHandlers = [
      ['mcp:ignore-old-history', onIgnoreOldHistory],
      ['mcp:copy-tool-prompt', onCopyToolPrompt],
    ];
  }

  private cleanupDiagnosticsWindowListeners(): void {
    if (typeof window === 'undefined') return;
    for (const [type, handler] of this.diagnosticsWindowHandlers) {
      window.removeEventListener(type, handler);
    }
    this.diagnosticsWindowHandlers = [];
  }

  private async copyTextToClipboard(text: string): Promise<boolean> {
    // Start the async Clipboard API write before any await so transient activation still applies.
    const clipboardWrite =
      typeof navigator !== 'undefined' && navigator.clipboard?.writeText
        ? navigator.clipboard.writeText(text)
        : null;
    if (clipboardWrite) {
      try {
        await clipboardWrite;
        return true;
      } catch {
        // fall through to execCommand('copy')
      }
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    textarea.style.opacity = '0';
    const previousFocus = document.activeElement as HTMLElement | null;
    (document.body || document.documentElement).appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      textarea.remove();
      try {
        previousFocus?.focus?.();
      } catch {
        // ignore
      }
    }
  }

  // --- Composer Context Ring + Speed Pill (#mcp-ge-telemetry-pill) ---

  private isTelemetryPillInjected(): boolean {
    if (this.telemetryPillElement?.isConnected) return true;
    return Boolean(querySelectorDeep<HTMLElement>(`#${TELEMETRY_PILL_ID}`));
  }

  private setupTelemetrySubscription(): void {
    if (this.telemetryUnsubscriber) return;
    this.telemetryUnsubscriber = subscribeLiveTelemetry(snapshot => {
      this.updateTelemetryPill(snapshot);
      this.captureAndPersistActiveAccountEmail(snapshot);
    });
  }

  private extractEmailCandidate(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const match = ACCOUNT_EMAIL_RE.exec(raw);
    return match?.[1] ? match[1].trim().toLowerCase() : null;
  }

  private detectActiveAccountEmail(telemetryLabel?: string): string | null {
    const fromTelemetry = this.extractEmailCandidate(telemetryLabel);
    if (fromTelemetry) return fromTelemetry;

    if (typeof document !== 'undefined') {
      const trigger = querySelectorDeep<HTMLElement>(ACCOUNT_TRIGGER_SELECTOR);
      if (trigger) {
        const candidates = [
          trigger.getAttribute('aria-label'),
          trigger.getAttribute('title'),
          trigger.getAttribute('data-email'),
          trigger.textContent,
        ];
        for (const candidate of candidates) {
          const email = this.extractEmailCandidate(candidate);
          if (email) return email;
        }
      }
    }

    if (typeof window !== 'undefined') {
      try {
        const params = new URLSearchParams(window.location.search || '');
        const fromParams =
          this.extractEmailCandidate(params.get('authuser')) ??
          this.extractEmailCandidate(params.get('login_hint'));
        if (fromParams) return fromParams;
      } catch {
        // ignore invalid URL search params
      }
    }

    return null;
  }

  private captureAndPersistActiveAccountEmail(snapshot?: LiveSessionTelemetry): void {
    const accountKey = snapshot ? `${snapshot.accountId}|${snapshot.accountLabel}` : '';
    if (this.lastPersistedAccountEmail && accountKey && accountKey === this.lastAccountEmailCheckKey) {
      return;
    }
    if (accountKey) {
      this.lastAccountEmailCheckKey = accountKey;
    }

    const email = this.detectActiveAccountEmail(snapshot?.accountLabel);
    if (!email || email === this.lastPersistedAccountEmail) return;

    this.lastPersistedAccountEmail = email;
    try {
      const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
      if (browserApi?.storage?.local?.set) {
        const p = browserApi.storage.local.set({ [ACTIVE_ACCOUNT_EMAIL_STORAGE_KEY]: email });
        if (p && typeof (p as Promise<unknown>).catch === 'function') {
          (p as Promise<unknown>).catch(() => undefined);
        }
      }
    } catch {
      // best-effort persistence
    }
  }

  private cleanupTelemetrySubscription(): void {
    if (this.telemetryUnsubscriber) {
      try {
        this.telemetryUnsubscriber();
      } catch {
        // ignore
      }
      this.telemetryUnsubscriber = null;
    }
  }

  private injectTelemetryPill(insertionPoint: PopoverInsertionPoint): void {
    if (this.currentStatus !== 'active') return;
    if (this.isTelemetryPillInjected()) return;

    try {
      const { container, insertBefore } = insertionPoint;
      this.injectButtonStylesIntoRoot(container.getRootNode());

      const pill = document.createElement('button');
      pill.id = TELEMETRY_PILL_ID;
      pill.type = 'button';
      pill.className = 'mcp-ge-telemetry-pill state-ok';
      pill.setAttribute('aria-label', 'Context & speed telemetry (open Powertools Dashboard)');

      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'mcp-ge-ring');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 20 20');
      svg.setAttribute('aria-hidden', 'true');

      const track = document.createElementNS(svgNS, 'circle');
      track.setAttribute('class', 'mcp-ge-ring-track');
      track.setAttribute('cx', '10');
      track.setAttribute('cy', '10');
      track.setAttribute('r', String(TELEMETRY_RING_RADIUS));

      const fill = document.createElementNS(svgNS, 'circle');
      fill.setAttribute('class', 'mcp-ge-ring-fill');
      fill.setAttribute('cx', '10');
      fill.setAttribute('cy', '10');
      fill.setAttribute('r', String(TELEMETRY_RING_RADIUS));
      fill.setAttribute('stroke-dasharray', TELEMETRY_RING_CIRCUMFERENCE.toFixed(2));
      fill.setAttribute('stroke-dashoffset', TELEMETRY_RING_CIRCUMFERENCE.toFixed(2));

      svg.appendChild(track);
      svg.appendChild(fill);

      const pctSpan = document.createElement('span');
      pctSpan.className = 'mcp-ge-pct';
      pctSpan.textContent = '0%';

      const speedSpan = document.createElement('span');
      speedSpan.className = 'mcp-ge-speed';

      pill.appendChild(svg);
      pill.appendChild(pctSpan);
      pill.appendChild(speedSpan);

      pill.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        try {
          const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
          if (browserApi?.runtime?.id && browserApi?.runtime?.sendMessage) {
            const p = browserApi.runtime.sendMessage({ type: 'mcp:open-dashboard' });
            if (p && typeof (p as Promise<unknown>).catch === 'function') {
              (p as Promise<unknown>).catch(() => undefined);
            }
          }
        } catch {
          // ignore invalidated context
        }
      });

      if (insertBefore && insertBefore.parentNode === container) {
        container.insertBefore(pill, insertBefore);
      } else {
        container.appendChild(pill);
      }

      this.telemetryPillElement = pill;
      const telemetrySnapshot = getLiveSessionTelemetry();
      this.updateTelemetryPill(telemetrySnapshot);
      if (!this.lastPersistedAccountEmail) {
        this.captureAndPersistActiveAccountEmail(telemetrySnapshot);
      }
    } catch (error) {
      this.context.logger.debug('Failed to inject GeminiBusiness telemetry pill:', error);
    }
  }

  private formatCompactTokens(tokens: number): string {
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
    return String(tokens);
  }

  private updateTelemetryPill(snapshot: LiveSessionTelemetry): void {
    const pill = this.telemetryPillElement?.isConnected
      ? this.telemetryPillElement
      : querySelectorDeep<HTMLButtonElement>(`#${TELEMETRY_PILL_ID}`);
    if (!pill) return;
    this.telemetryPillElement = pill;

    const pct = Math.min(100, Math.max(0, snapshot.contextPercent));
    const offset = TELEMETRY_RING_CIRCUMFERENCE * (1 - pct / 100);
    const fill = pill.querySelector<SVGCircleElement>('.mcp-ge-ring-fill');
    if (fill) {
      fill.setAttribute('stroke-dashoffset', offset.toFixed(2));
    }

    const pctText = pct >= 1 ? `${Math.round(pct)}%` : pct > 0 ? `${pct.toFixed(1)}%` : '0%';
    const pctSpan = pill.querySelector<HTMLElement>('.mcp-ge-pct');
    if (pctSpan) pctSpan.textContent = pctText;

    const speedSpan = pill.querySelector<HTMLElement>('.mcp-ge-speed');
    if (speedSpan) {
      if (snapshot.lastTokPerSec !== null && snapshot.lastTokPerSec > 0) {
        speedSpan.textContent = `· ${Math.round(snapshot.lastTokPerSec)} t/s`;
        speedSpan.style.display = '';
      } else if (snapshot.isStreaming) {
        speedSpan.textContent = '· …';
        speedSpan.style.display = '';
      } else {
        speedSpan.textContent = '';
        speedSpan.style.display = 'none';
      }
    }

    pill.classList.remove('state-ok', 'state-warn', 'state-danger', 'streaming');
    if (pct >= 80) {
      pill.classList.add('state-danger');
    } else if (pct >= 60) {
      pill.classList.add('state-warn');
    } else {
      pill.classList.add('state-ok');
    }
    if (snapshot.isStreaming) {
      pill.classList.add('streaming');
    }

    const speedPart = snapshot.lastTokPerSec !== null ? ` · ${snapshot.lastTokPerSec} tok/s` : '';
    const ttftPart = snapshot.lastTtftMs !== null ? ` · TTFT ${(snapshot.lastTtftMs / 1000).toFixed(2)}s` : '';
    const ratePart = snapshot.rateLimitedMessage ? `\n⚠ ${snapshot.rateLimitedMessage}` : '';
    pill.title = `${snapshot.model} · ~${this.formatCompactTokens(snapshot.estContextTokens)} / ${this.formatCompactTokens(snapshot.maxContextTokens)} tok (${pctText})${speedPart}${ttftPart}${ratePart}\nƯớc lượng cục bộ từ hội thoại · Bấm mở Powertools Dashboard`;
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

    const strayPills = querySelectorAllDeep<HTMLElement>(`#${TELEMETRY_PILL_ID}`);
    for (const el of strayPills) {
      el.remove();
    }
  }

  // --- Swarm Worker Tab Runner ---

  private openSwarmKeepalivePort(): void {
    this.closeSwarmKeepalivePort();
    if (this.swarmCancelled || !this.swarmWorker || this.currentStatus !== 'active') return;

    const api: any = (globalThis as any).browser ?? (globalThis as any).chrome;
    if (!api?.runtime?.id || typeof api?.runtime?.connect !== 'function') return;

    try {
      const port = api.runtime.connect({ name: SWARM_KEEPALIVE_PORT_NAME });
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
          // Port likely disconnected; onDisconnect handler will manage cleanup/reconnect.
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
        // Ignore already-disconnected port
      }
    }
  }

  private setupSwarmWorkerRunner(): void {
    this.swarmCancelled = false;

    const api: any = (globalThis as any).browser ?? (globalThis as any).chrome;
    if (!api?.runtime?.id) return;

    // Listen for Coordinator follow-up prompts targeting this worker tab
    if (!this.swarmRuntimeMessageHandler && api.runtime.onMessage) {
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
        api.runtime.onMessage.addListener(this.swarmRuntimeMessageHandler);
      } catch {
        this.swarmRuntimeMessageHandler = null;
      }
    }

    // Check with background whether this tab was spawned as a Swarm Worker
    if (api.runtime.sendMessage) {
      try {
        const resPromise = api.runtime.sendMessage({ type: 'mcp:swarm-worker-ready' });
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
            this.selectedSwarmModel = null;
            this.nativeAgentsRail.stop();
            this.openSwarmKeepalivePort();
            this.mountSwarmWorkerBadge(assignment.workerName, 'working');
            this.enableInMemoryWorkerAutomation();
            this.context.logger.debug(`Tab claimed as Swarm Worker "${assignment.workerName}"`);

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

    const api: any = (globalThis as any).browser ?? (globalThis as any).chrome;
    if (this.swarmRuntimeMessageHandler && api?.runtime?.onMessage) {
      try {
        api.runtime.onMessage.removeListener(this.swarmRuntimeMessageHandler);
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
        autoInsertDelay: 1,
        autoSubmitDelay: 1,
        autoExecuteDelay: 1,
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
      attributeFilter: ['class', 'disabled', 'aria-disabled', 'aria-label', 'hidden'],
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

  private async waitForProseMirrorMount(timeoutMs = 20_000): Promise<HTMLElement | null> {
    if (this.swarmCancelled || this.currentStatus !== 'active') return null;

    const existing = this.findChatInput();
    if (existing && existing.isConnected) return existing;
    if (timeoutMs <= 0) return null;

    return await new Promise<HTMLElement | null>(resolve => {
      let settled = false;
      let deepObs: DeepShadowObserverHandle | null = null;
      let cancelTimeout: (() => void) | null = null;
      let cancelSafetyPoll: (() => void) | null = null;

      const finish = (editor: HTMLElement | null): void => {
        if (settled) return;
        settled = true;
        this.swarmAbortCallbacks.delete(abort);
        try {
          deepObs?.disconnect();
        } catch {
          // ignore
        }
        try {
          cancelTimeout?.();
        } catch {
          // ignore
        }
        try {
          cancelSafetyPoll?.();
        } catch {
          // ignore
        }
        resolve(editor);
      };

      const abort = (): void => finish(null);
      this.swarmAbortCallbacks.add(abort);

      const check = (invalidateCache = false): boolean => {
        if (settled) return true;
        if (this.swarmCancelled || this.currentStatus !== 'active') {
          finish(null);
          return true;
        }
        if (invalidateCache) {
          invalidateShadowRootCache();
        }
        const editor = this.findChatInput();
        if (editor && editor.isConnected) {
          finish(editor);
          return true;
        }
        return false;
      };

      const attachObserver = (): void => {
        if (settled) return;
        const observeRoot = document.documentElement ?? document.body;
        if (!observeRoot || typeof MutationObserver === 'undefined') return;
        try {
          deepObs?.disconnect();
        } catch {
          // ignore
        }
        deepObs = createDeepShadowObserver(
          () => {
            check(false);
          },
          observeRoot,
          { childList: true, subtree: true },
        );
      };

      attachObserver();

      // Catch delayed Lit custom-element upgrades on pre-existing light-DOM shells at 0ms
      if (typeof customElements !== 'undefined' && typeof customElements.whenDefined === 'function') {
        for (const tag of ['ucs-standalone-app', 'ucs-search-bar', 'ucs-prosemirror-editor']) {
          customElements
            .whenDefined(tag)
            .then(() => {
              if (settled) return;
              if (!check(true)) {
                attachObserver();
              }
            })
            .catch(() => undefined);
        }
      }

      if (check(true)) return;

      // Sparse safety fallback if an already-connected host attaches its ShadowRoot without a light-DOM mutation
      const scheduleSafetyPoll = (): void => {
        if (settled) return;
        cancelSafetyPoll = bgSetTimeout(() => {
          cancelSafetyPoll = null;
          if (!check(true) && !settled) {
            scheduleSafetyPoll();
          }
        }, 120);
      };
      scheduleSafetyPoll();

      cancelTimeout = bgSetTimeout(() => {
        check(true);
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

  private extractCleanElementText(el: HTMLElement): string {
    const parts: string[] = [];
    const blockTags = new Set(['div', 'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'header']);
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const val = node.textContent?.trim();
        if (val) parts.push(val);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const elem = node as HTMLElement;
      const tag = elem.tagName.toLowerCase();
      if (tag === 'br') {
        parts.push('\n');
        return;
      }
      if (
        tag === 'md-icon' ||
        tag === 'svg' ||
        tag === 'style' ||
        tag === 'script' ||
        elem.classList.contains('material-icons') ||
        elem.classList.contains('material-symbols-outlined') ||
        elem.classList.contains('material-symbols-rounded') ||
        elem.getAttribute('aria-hidden') === 'true'
      ) {
        return;
      }
      const isBlock = blockTags.has(tag) || elem.hasAttribute('slot');
      if (isBlock && parts.length > 0 && parts[parts.length - 1] !== '\n') {
        parts.push('\n');
      }
      for (const child of Array.from(elem.childNodes)) {
        walk(child);
      }
      if (isBlock && parts.length > 0 && parts[parts.length - 1] !== '\n') {
        parts.push('\n');
      }
    };
    walk(el);
    const cleaned = parts
      .join(' ')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    return cleaned || (el.textContent ?? '').trim();
  }

  private readModelAnchorLabel(el: HTMLElement | null): string | null {
    if (!el) return null;
    const raw = this.extractCleanElementText(el);
    const firstLine = (raw.split(/\r?\n/)[0] ?? raw).trim();
    const label = firstLine
      .replace(
        /\b(arrow_drop_down|keyboard_arrow_down|expand_more|expand_less|chevron_down|unfold_more|check|done)\b/gi,
        '',
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (label) return label;
    const aria = this.getControlAriaLabel(el as MdIconButtonElement).trim();
    return aria || null;
  }

  private isOwnMcpControl(el: Element): boolean {
    if (el.id === POPOVER_CONTAINER_ID || el.id === TELEMETRY_PILL_ID) return true;
    if (el.classList.contains('mcp-gemini-business-button-base') || el.classList.contains('mcp-ge-telemetry-pill')) {
      return true;
    }
    return Boolean(el.closest(`#${POPOVER_CONTAINER_ID}, #${TELEMETRY_PILL_ID}`));
  }

  private isModelAnchorCandidate(el: HTMLElement): boolean {
    if (!el.isConnected || this.isOwnMcpControl(el)) return false;
    if (el.classList.contains('send-button')) return false;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') ?? '').toLowerCase();
    if (
      tag === 'md-menu' ||
      tag === 'md-menu-item' ||
      role === 'menu' ||
      role === 'menuitem' ||
      role === 'menuitemradio' ||
      role === 'option' ||
      role === 'listbox'
    ) {
      return false;
    }
    return true;
  }

  private findModelSelectorAnchor(): MdIconButtonElement | null {
    const searchBar = this.findSearchBar();
    const roots: ParentNode[] = searchBar?.shadowRoot ? [searchBar.shadowRoot, document] : [document];

    const exactSelectors = [
      'md-text-button#model-selector-menu-anchor',
      'button#model-selector-menu-anchor',
    ];
    for (const root of roots) {
      for (const sel of exactSelectors) {
        const hit = querySelectorDeep<MdIconButtonElement>(sel, root);
        if (hit && this.isModelAnchorCandidate(hit)) return hit;
      }
    }

    const fuzzySelectors = [
      'md-text-button[id*="model-selector"], button[id*="model-selector"], [id*="model-selector"]',
      'md-text-button[aria-label*="model" i], button[aria-label*="model" i], [aria-label*="model" i]',
    ];
    for (const root of roots) {
      for (const sel of fuzzySelectors) {
        const matches = querySelectorAllDeep<MdIconButtonElement>(sel, root);
        for (const el of matches) {
          if (!this.isModelAnchorCandidate(el)) continue;
          const tag = el.tagName.toLowerCase();
          const role = (el.getAttribute('role') ?? '').toLowerCase();
          const id = (el.id ?? '').toLowerCase();
          const isButtonLike =
            tag.includes('button') ||
            role === 'button' ||
            id.includes('anchor') ||
            el.hasAttribute('aria-haspopup');
          if (isButtonLike) return el;
        }
      }
    }

    // Fallback: inspect buttons inside ucs-search-bar shadowRoot matching model labels
    if (searchBar?.shadowRoot) {
      const MODEL_BUTTON_TEXT_RE = /^(auto|pro|flash|thinking|gemini|2\.\d|3\.\d)/i;
      const buttons = querySelectorAllDeep<MdIconButtonElement>(
        'md-text-button, md-outlined-button, md-filled-tonal-button, md-tonal-button, button, [role="button"]',
        searchBar.shadowRoot,
      );
      for (const btn of buttons) {
        if (!this.isModelAnchorCandidate(btn)) continue;
        const label = this.readModelAnchorLabel(btn);
        if (label && MODEL_BUTTON_TEXT_RE.test(label)) {
          return btn;
        }
      }
    }

    return null;
  }

  private readCurrentSelectedModel(): string | null {
    const anchor = this.findModelSelectorAnchor();
    return this.readModelAnchorLabel(anchor);
  }

  private normalizeModelTokens(raw: string): string[] {
    return raw
      .toLowerCase()
      .replace(/[_/\\|()[\],:;-]+/g, ' ')
      .replace(/[^a-z0-9.\s]+/g, ' ')
      .split(/\s+/)
      .map(token => token.trim())
      .filter(Boolean);
  }

  private scoreModelMatch(requestedRaw: string, candidateRaw: string): number {
    const reqTokens = this.normalizeModelTokens(requestedRaw);
    const candTokens = this.normalizeModelTokens(candidateRaw);
    if (reqTokens.length === 0 || candTokens.length === 0) return 0;

    const reqNorm = reqTokens.join(' ');
    const candNorm = candTokens.join(' ');
    if (candNorm === reqNorm) return 1000;

    const generic = new Set(['gemini', 'google', 'model']);
    const specificTokens = reqTokens.filter(t => !generic.has(t));
    const coreTokens = specificTokens.length > 0 ? specificTokens : reqTokens;

    const firstLine = (candidateRaw.split(/\r?\n/)[0] ?? candidateRaw).trim();
    const headlineTokens = this.normalizeModelTokens(firstLine);
    const headlineNorm = headlineTokens.join(' ');

    let score = 0;
    if (headlineNorm === reqNorm) score += 900;
    else if (headlineNorm.includes(reqNorm)) score += 650;
    else if (candNorm.includes(reqNorm)) score += 450;

    let matchedCore = 0;
    let matchedInHeadline = 0;
    for (const token of coreTokens) {
      const inHeadlineExact = headlineTokens.includes(token);
      const inCandExact = candTokens.includes(token);
      const inHeadlineSub =
        !inHeadlineExact &&
        token.length >= 2 &&
        headlineTokens.some(ct => ct.length >= 2 && (ct.startsWith(token) || token.startsWith(ct)));
      const inCandSub =
        !inCandExact &&
        token.length >= 2 &&
        candTokens.some(ct => ct.length >= 2 && (ct.startsWith(token) || token.startsWith(ct)));

      if (inHeadlineExact) {
        matchedCore += 1;
        matchedInHeadline += 1;
        score += 160;
      } else if (inCandExact) {
        matchedCore += 1;
        score += 110;
      } else if (inHeadlineSub) {
        matchedCore += 1;
        matchedInHeadline += 1;
        score += 90;
      } else if (inCandSub) {
        matchedCore += 1;
        score += 55;
      }
    }

    if (matchedCore === 0) return 0;

    if (matchedCore === coreTokens.length) {
      score += 300;
      if (matchedInHeadline === coreTokens.length) {
        score += 180;
      }
    } else if (coreTokens.length >= 2) {
      // Partial match when caller requested multiple distinguishing tokens (e.g. "2.5 pro")
      score = Math.floor(score * 0.5);
    }

    // Penalize tier mismatch in headline (e.g. asked for "pro", headline is "flash")
    const wantsPro = coreTokens.includes('pro');
    const wantsFlash = coreTokens.includes('flash');
    const wantsThinking = coreTokens.includes('thinking');
    const wantsAuto = coreTokens.includes('auto');
    if (wantsPro && !wantsFlash && headlineTokens.includes('flash')) score -= 350;
    if (wantsFlash && !wantsPro && headlineTokens.includes('pro')) score -= 350;
    if (wantsThinking && !headlineTokens.includes('thinking') && !candTokens.includes('thinking')) score -= 200;
    if (wantsAuto && headlineTokens[0] === 'auto') score += 200;

    return Math.max(0, score);
  }

  private isModelLabelAlreadySelected(requestedRaw: string, currentLabel: string | null): boolean {
    if (!currentLabel) return false;
    const reqTokens = this.normalizeModelTokens(requestedRaw);
    const curTokens = this.normalizeModelTokens(currentLabel);
    if (reqTokens.length === 0 || curTokens.length === 0) return false;

    const generic = new Set(['gemini', 'google', 'model']);
    const coreTokens = reqTokens.filter(t => !generic.has(t));
    const checkTokens = coreTokens.length > 0 ? coreTokens : reqTokens;
    const allPresent = checkTokens.every(tok => curTokens.includes(tok));
    if (!allPresent) return false;

    // Avoid falsely treating "Auto" or conflicting tier as already selected
    if (checkTokens.includes('pro') && !checkTokens.includes('flash') && curTokens.includes('flash')) return false;
    if (checkTokens.includes('flash') && !checkTokens.includes('pro') && curTokens.includes('pro')) return false;
    return true;
  }

  private async trySelectSwarmModel(modelName: string): Promise<string | null> {
    const requested = modelName.trim();
    const anchor = this.findModelSelectorAnchor();
    if (!anchor) return null;

    const currentLabel = this.readModelAnchorLabel(anchor);
    if (!requested) {
      this.selectedSwarmModel = currentLabel;
      return currentLabel;
    }

    if (this.isModelLabelAlreadySelected(requested, currentLabel)) {
      this.selectedSwarmModel = currentLabel;
      return currentLabel;
    }

    try {
      const menuItemSelector = 'md-menu-item, [role="menuitem"], [role="option"], button[role="menuitemradio"]';
      const searchBar = this.findSearchBar();

      const collectMenuItems = (): HTMLElement[] => {
        const seen = new Set<HTMLElement>();
        const found: HTMLElement[] = [];
        const bar = searchBar?.isConnected ? searchBar : this.findSearchBar();
        const candidates = [
          ...(bar?.shadowRoot ? querySelectorAllDeep<HTMLElement>(menuItemSelector, bar.shadowRoot) : []),
          ...querySelectorAllDeep<HTMLElement>(menuItemSelector, document),
        ];
        for (const el of candidates) {
          if (!el.isConnected || seen.has(el) || this.isOwnMcpControl(el)) continue;
          seen.add(el);
          found.push(el);
        }
        return found;
      };

      const preClickItems = new Set<HTMLElement>(collectMenuItems());
      const inner = this.getInnerMdButton(anchor);
      const clickAt = Date.now();
      (inner ?? anchor).click();

      const findBestItem = (allowPreExisting: boolean): { item: HTMLElement | null; score: number } => {
        const items = collectMenuItems();
        let bestItem: HTMLElement | null = null;
        let bestScore = 0;
        for (const item of items) {
          if (!allowPreExisting && preClickItems.has(item) && !this.isElementVisible(item)) continue;
          const itemText = this.extractCleanElementText(item);
          const ariaText = this.getControlAriaLabel(item as MdIconButtonElement);
          const combinedText = [itemText, ariaText].filter(Boolean).join('\n');
          const score = this.scoreModelMatch(requested, combinedText);
          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
          }
        }
        return { item: bestItem, score: bestScore };
      };

      const menuDeadline = clickAt + 500;
      const anchorRoot = anchor.getRootNode();
      const shadowObserveTargets: Array<Node | null | undefined> = [
        searchBar?.shadowRoot,
        anchorRoot !== searchBar?.shadowRoot && anchorRoot !== document ? anchorRoot : null,
      ];

      let bestItem: HTMLElement | null = null;
      let bestScore = 0;

      const resolved = await new Promise<{ item: HTMLElement | null; score: number }>(resolve => {
        let settled = false;
        let shadowObserver: MutationObserver | null = null;
        let bodyObserver: MutationObserver | null = null;
        let cancelPoll: (() => void) | null = null;
        let cancelTimeout: (() => void) | null = null;

        const finish = (match: { item: HTMLElement | null; score: number }): void => {
          if (settled) return;
          settled = true;
          this.swarmAbortCallbacks.delete(abort);
          try {
            shadowObserver?.disconnect();
          } catch {
            // ignore
          }
          try {
            bodyObserver?.disconnect();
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

        const abort = (): void => finish({ item: null, score: 0 });
        this.swarmAbortCallbacks.add(abort);

        const tryResolve = (invalidateCache: boolean): boolean => {
          if (settled) return true;
          if (this.swarmCancelled) {
            finish({ item: null, score: 0 });
            return true;
          }
          if (invalidateCache) invalidateShadowRootCache();
          const allowPreExisting = Date.now() - clickAt >= 30;
          const match = findBestItem(allowPreExisting);
          if (match.item && match.score > 0) {
            finish(match);
            return true;
          }
          return false;
        };

        if (typeof MutationObserver !== 'undefined') {
          const validShadowTargets = shadowObserveTargets.filter(
            (n): n is Node => Boolean(n && (n as Node).isConnected !== false),
          );
          if (validShadowTargets.length > 0) {
            shadowObserver = new MutationObserver(() => {
              tryResolve(false);
            });
            for (const target of validShadowTargets) {
              try {
                shadowObserver.observe(target, {
                  childList: true,
                  subtree: true,
                  attributes: true,
                  attributeFilter: ['open', 'hidden', 'aria-hidden', 'aria-expanded', 'class', 'style'],
                });
              } catch {
                // ignore
              }
            }
          }
          if (document.body) {
            bodyObserver = new MutationObserver(() => {
              tryResolve(true);
            });
            try {
              bodyObserver.observe(document.body, { childList: true, subtree: false });
            } catch {
              // ignore
            }
          }
        }

        if (tryResolve(false)) return;

        const schedulePoll = (): void => {
          if (settled) return;
          const remaining = menuDeadline - Date.now();
          if (remaining <= 0) {
            tryResolve(true);
            finish(findBestItem(true));
            return;
          }
          cancelPoll = bgSetTimeout(() => {
            cancelPoll = null;
            if (!tryResolve(true) && !settled) {
              schedulePoll();
            }
          }, Math.min(30, remaining));
        };
        schedulePoll();

        cancelTimeout = bgSetTimeout(() => {
          invalidateShadowRootCache();
          finish(findBestItem(true));
        }, 500);
      });

      bestItem = resolved.item;
      bestScore = resolved.score;

      if (bestItem && bestScore > 0) {
        const innerClickable =
          bestItem.shadowRoot?.querySelector<HTMLElement>(
            'button, [role="menuitem"], [role="option"], [role="menuitemradio"], li#item',
          ) ?? bestItem.querySelector<HTMLElement>('button');
        (innerClickable ?? bestItem).click();

        // Wait via MutationObserver + 30ms micro-poll (up to 200ms) for the anchor label to reflect selection
        const settleDeadline = Date.now() + 200;
        const hasLabelUpdated = (): boolean => {
          const freshAnchor = this.findModelSelectorAnchor() ?? anchor;
          const label = this.readModelAnchorLabel(freshAnchor);
          if (!label) return false;
          if (currentLabel && label !== currentLabel) return true;
          return this.isModelLabelAlreadySelected(requested, label);
        };
        while (!hasLabelUpdated() && Date.now() < settleDeadline && !this.swarmCancelled) {
          const remaining = settleDeadline - Date.now();
          if (remaining <= 0) break;
          await this.waitForConditionOnNodes(
            [anchor.getRootNode(), searchBar?.shadowRoot],
            hasLabelUpdated,
            Math.min(30, remaining),
            {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: ['aria-label', 'title', 'open', 'class'],
            },
            true,
          );
        }

        const updatedAnchor = this.findModelSelectorAnchor() ?? anchor;
        const updatedLabel =
          this.readModelAnchorLabel(updatedAnchor) ?? this.readModelAnchorLabel(bestItem) ?? currentLabel;
        this.selectedSwarmModel = updatedLabel;
        return updatedLabel;
      }

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      await bgDelay(30);
      return null;
    } catch {
      // keep default model if menu interaction fails
      return null;
    }
  }

  private readLatestAssistantReplyText(): string {
    const summaries = querySelectorAllDeep<HTMLElement>('ucs-summary');
    if (summaries.length > 0) {
      const last = summaries[summaries.length - 1];
      const root: ParentNode = last.shadowRoot ?? last;
      const mdBlocks = querySelectorAllDeep('ucs-fast-markdown', root);
      if (mdBlocks.length > 0) {
        const chunks: string[] = [];
        for (const md of mdBlocks) {
          const sr = (md as HTMLElement).shadowRoot;
          const doc = sr?.querySelector('div.markdown-document') ?? md.querySelector('div.markdown-document');
          const txt = (doc?.textContent ?? md.textContent ?? '').trim();
          if (txt) chunks.push(txt);
        }
        return chunks.join('\n\n').slice(0, SWARM_REPORT_MAX_CHARS);
      }
      return (last.textContent ?? '').trim().slice(0, SWARM_REPORT_MAX_CHARS);
    }

    const conversation = querySelectorDeep<HTMLElement>('ucs-conversation');
    if (!conversation) return '';
    const root: ParentNode = conversation.shadowRoot ?? conversation;
    const assistantBlocks = querySelectorAllDeep('ucs-fast-markdown', root).filter(
      el => !isInsideGeminiBusinessUserMessage(el),
    );
    if (assistantBlocks.length === 0) return '';
    const lastBlock = assistantBlocks[assistantBlocks.length - 1];
    const doc =
      (lastBlock as HTMLElement).shadowRoot?.querySelector('div.markdown-document') ??
      lastBlock.querySelector('div.markdown-document');
    return (doc?.textContent ?? lastBlock.textContent ?? '').trim().slice(0, SWARM_REPORT_MAX_CHARS);
  }

  private getPendingAutomationCount(): number {
    const win = window as unknown as { __mcpExecPending?: number; __mcpAutoExecScheduled?: number };
    return (win.__mcpExecPending || 0) + (win.__mcpAutoExecScheduled || 0);
  }

  private sendSwarmWorkerProgress(workerName: string, text: string, currentActivity: string): void {
    try {
      const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
      if (browserApi?.runtime?.id && typeof browserApi.runtime.sendMessage === 'function') {
        const selectedModel = this.selectedSwarmModel ?? this.readCurrentSelectedModel();
        if (selectedModel && !this.selectedSwarmModel) {
          this.selectedSwarmModel = selectedModel;
        }
        const chatUrl = typeof window !== 'undefined' ? window.location.href : undefined;
        const p = browserApi.runtime.sendMessage({
          type: 'mcp:swarm-worker-progress',
          workerName,
          text: text.slice(0, SWARM_PROGRESS_MAX_CHARS),
          currentActivity,
          ...(selectedModel ? { selectedModel } : {}),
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
      const browserApi: any = (globalThis as any).browser ?? (globalThis as any).chrome;
      if (browserApi?.runtime?.id && browserApi?.runtime?.sendMessage) {
        const selectedModel = this.selectedSwarmModel ?? this.readCurrentSelectedModel();
        if (selectedModel && !this.selectedSwarmModel) {
          this.selectedSwarmModel = selectedModel;
        }
        const chatUrl = typeof window !== 'undefined' ? window.location.href : undefined;
        const p = browserApi.runtime.sendMessage({
          type: 'mcp:swarm-worker-report',
          workerName,
          text,
          isDone,
          ...(error ? { error } : {}),
          ...(selectedModel ? { selectedModel } : {}),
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

  private async submitSwarmPromptText(editor: HTMLElement, promptText: string): Promise<boolean> {
    return await this.runWithBgTurnLock(async () => {
      this.isAutoInjectingFirstTurn = true;
      try {
        const minExpectedLen = Math.min(20, promptText.length);
        const hidden = isTabHidden();

        this.selectAllContent(editor);
        document.dispatchEvent(new Event('selectionchange'));
        await this.delay(AUTO_INJECT_SELECTION_SYNC_MS);

        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', promptText);
          editor.dispatchEvent(
            new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clipboardData: dt,
            }),
          );
        } catch {
          // fall through to next insertion strategy
        }
        if (this.getComposerText(editor).length < minExpectedLen) {
          await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
        }

        if (!hidden && this.getComposerText(editor).length < minExpectedLen) {
          this.selectAllContent(editor);
          try {
            document.execCommand('insertText', false, promptText);
          } catch {
            // ignore
          }
          this.dispatchBackgroundInsertSignals(editor, promptText);
          if (this.getComposerText(editor).length < minExpectedLen) {
            await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
          }
        }

        if (this.getComposerText(editor).length < minExpectedLen) {
          this.selectAllContent(editor);
          try {
            editor.dispatchEvent(
              new InputEvent('beforeinput', {
                inputType: 'insertText',
                data: promptText,
                bubbles: true,
                composed: true,
                cancelable: true,
              }),
            );
          } catch {
            // ignore
          }
          if (this.getComposerText(editor).length < minExpectedLen) {
            await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
          }
        }

        if (this.getComposerText(editor).length < minExpectedLen) {
          this.writeParagraphsIntoProseMirror(editor, promptText, 'replace');
          this.moveCaretToEnd(editor);
          this.dispatchBackgroundInsertSignals(editor, promptText);
          await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
        }

        const deadline = Date.now() + 2000;
        let searchBar = this.findSearchBar();
        let sendBtn = this.findSendButton(searchBar);
        while (
          Date.now() < deadline &&
          (!sendBtn ||
            sendBtn.classList.contains('microphone') ||
            sendBtn.classList.contains('stop') ||
            this.isSendButtonDisabled(sendBtn, this.getInnerMdButton(sendBtn)))
        ) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await this.waitForConditionOnNodes(
            [searchBar?.shadowRoot, searchBar],
            () => {
              const bar = searchBar?.isConnected ? searchBar : this.findSearchBar();
              const btn = this.findSendButton(bar);
              return Boolean(
                btn &&
                  !btn.classList.contains('microphone') &&
                  !btn.classList.contains('stop') &&
                  !this.isSendButtonDisabled(btn, this.getInnerMdButton(btn)),
              );
            },
            Math.min(SUBMIT_POLL_INTERVAL_MS, remaining),
            undefined,
            true,
          );
          searchBar = this.findSearchBar();
          sendBtn = this.findSendButton(searchBar);
        }

        notifyGeminiBusinessSubmission();
        noteGeTurnSubmitted();

        if (
          sendBtn &&
          !sendBtn.classList.contains('microphone') &&
          !sendBtn.classList.contains('stop') &&
          !NON_SEND_ARIA_RE.test(this.getControlAriaLabel(sendBtn))
        ) {
          const innerBtn = this.getInnerMdButton(sendBtn);
          if (!this.isSendButtonDisabled(sendBtn, innerBtn)) {
            (innerBtn ?? sendBtn).click();
            return true;
          }
        }

        return await this.submitWithEnterKey(searchBar);
      } finally {
        this.isAutoInjectingFirstTurn = false;
      }
    });
  }

  private async waitForSwarmResponseAndReport(
    workerName: string,
    baselineReplyText: string,
    baselineSummaryCount: number,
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
      const bar = this.findSearchBar();
      const wasStopVisible = this.hasStopButton(bar);
      await this.waitForConditionOnNodes(
        [bar?.shadowRoot, bar],
        () => {
          if (this.swarmCancelled || this.currentStatus !== 'active') return true;
          const nowStop = this.hasStopButton(bar?.isConnected ? bar : this.findSearchBar());
          return wasStopVisible ? !nowStop : nowStop;
        },
        waitMs,
        undefined,
        true,
      );
      if (this.swarmCancelled || this.currentStatus !== 'active') break;
      const stopVisible = this.hasStopButton();
      const pendingTools = this.getPendingAutomationCount();
      const summaryCount = querySelectorAllDeep('ucs-summary').length;
      const latestText = this.readLatestAssistantReplyText();
      const hasFreshReply = summaryCount > baselineSummaryCount || latestText !== baselineReplyText;

      if (stopVisible || pendingTools > 0 || hasFreshReply) {
        sawActivity = true;
      }

      if (sawActivity) {
        const activityState = pendingTools > 0 ? 'tool-running' : stopVisible ? 'streaming' : 'settling';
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

      if (stopVisible || pendingTools > 0) {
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
        // No streaming activity observed after 20s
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
      const editor = await this.waitForProseMirrorMount();
      if (!editor || this.swarmCancelled) {
        this.mountSwarmWorkerBadge(assignment.workerName, 'error');
        this.sendSwarmWorkerReport(assignment.workerName, '', false, 'Composer did not mount in time');
        return;
      }

      if (assignment.model) {
        const picked = await this.trySelectSwarmModel(assignment.model);
        this.selectedSwarmModel = picked ?? this.readCurrentSelectedModel();
      } else {
        this.selectedSwarmModel = this.readCurrentSelectedModel();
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
        this.injectedLandingElement = querySelectorDeep(CHAT_LANDING_SELECTOR);
      }

      const baselineReply = this.readLatestAssistantReplyText();
      const baselineSummaryCount = querySelectorAllDeep('ucs-summary').length;

      const freshEditor = editor.isConnected ? editor : this.findChatInput();
      if (!freshEditor) return;

      const sent = await this.submitSwarmPromptText(freshEditor, fullPrompt);
      if (!sent) {
        this.mountSwarmWorkerBadge(assignment.workerName, 'error');
        this.sendSwarmWorkerReport(assignment.workerName, '', false, 'Failed to submit initial worker brief');
        return;
      }

      await this.waitForSwarmResponseAndReport(assignment.workerName, baselineReply, baselineSummaryCount);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.mountSwarmWorkerBadge(assignment.workerName, 'error');
      this.sendSwarmWorkerReport(assignment.workerName, '', false, msg);
    }
  }

  private async runSwarmWorkerFollowUp(workerName: string, prompt: string): Promise<void> {
    try {
      this.mountSwarmWorkerBadge(workerName, 'working');

      // Wait until any ongoing turn / tool chain is idle before sending follow-up
      const idleDeadline = Date.now() + 60_000;
      while (
        Date.now() < idleDeadline &&
        !this.swarmCancelled &&
        (this.hasStopButton() || this.getPendingAutomationCount() > 0)
      ) {
        const remaining = idleDeadline - Date.now();
        if (remaining <= 0) break;
        const bar = this.findSearchBar();
        await this.waitForConditionOnNodes(
          [bar?.shadowRoot, bar],
          () => this.swarmCancelled || (!this.hasStopButton(bar?.isConnected ? bar : this.findSearchBar()) && this.getPendingAutomationCount() === 0),
          Math.min(SWARM_POLL_INTERVAL_MS, remaining),
          undefined,
          true,
        );
      }
      if (this.swarmCancelled) return;

      const editor = await this.waitForProseMirrorMount(10_000);
      if (!editor) {
        this.mountSwarmWorkerBadge(workerName, 'error');
        this.sendSwarmWorkerReport(workerName, '', false, 'Composer unavailable for follow-up prompt');
        return;
      }

      const baselineReply = this.readLatestAssistantReplyText();
      const baselineSummaryCount = querySelectorAllDeep('ucs-summary').length;

      const sent = await this.submitSwarmPromptText(editor, prompt);
      if (!sent) {
        this.mountSwarmWorkerBadge(workerName, 'error');
        this.sendSwarmWorkerReport(workerName, '', false, 'Failed to submit follow-up prompt');
        return;
      }

      await this.waitForSwarmResponseAndReport(workerName, baselineReply, baselineSummaryCount);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.mountSwarmWorkerBadge(workerName, 'error');
      this.sendSwarmWorkerReport(workerName, '', false, msg);
    }
  }

  private checkAndRestoreSidebar(): void {
    try {
      const activeSidebarManager = (window as unknown as { activeSidebarManager?: unknown }).activeSidebarManager;
      if (!activeSidebarManager) {
        this.context.logger.warn('No active sidebar manager found after navigation');
        return;
      }

      if (!this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover missing after navigation, re-injecting');
        this.injectMCPPopoverWithRetry(3);
      }
    } catch (error) {
      this.context.logger.error('Error checking sidebar state after navigation:', error);
    }
  }

  // --- Shadow DOM button styles ---

  private getGeminiBusinessButtonStyles(): string {
    return `
      /* Overflow-proof composer action toolbar protection (applies even in 'native' layout mode) */
      div.actions-buttons.omnibar,
      div.actions-buttons {
        flex-wrap: wrap;
        max-width: 100%;
        min-width: 0;
        box-sizing: border-box;
        row-gap: 4px;
        column-gap: 4px;
      }

      div.actions-gap {
        flex: 1 1 8px;
        min-width: 4px;
      }

      #mcp-popover-container,
      .mcp-popover-container {
        position: relative;
        display: inline-flex;
        align-items: center;
        max-width: 100%;
        flex-shrink: 1;
        min-width: 0;
        box-sizing: border-box;
      }

      .mcp-gemini-business-button-base {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        position: relative;
        box-sizing: border-box;
        min-width: 0;
        max-width: 100%;
        flex-shrink: 1;
        height: 28px;
        padding: 0 8px;
        margin: 0 2px;
        border: 1px solid rgba(15, 23, 42, 0.12);
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.88);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        color: #1e293b;
        font-family: 'Inter', 'Google Sans', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
        font-size: 11.5px;
        font-weight: 600;
        letter-spacing: -0.01em;
        line-height: 1;
        text-decoration: none;
        cursor: pointer;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
        transition:
          background-color 180ms cubic-bezier(0.22, 1, 0.36, 1),
          border-color 180ms cubic-bezier(0.22, 1, 0.36, 1),
          box-shadow 180ms cubic-bezier(0.22, 1, 0.36, 1),
          color 180ms cubic-bezier(0.22, 1, 0.36, 1),
          transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
        user-select: none;
        -webkit-tap-highlight-color: transparent;
        outline: none;
        white-space: nowrap;
        overflow: hidden;
        z-index: 1;
      }

      .mcp-gemini-business-button-base:hover {
        background: #ffffff;
        border-color: rgba(79, 70, 229, 0.3);
        color: #0f172a;
        box-shadow: 0 3px 10px rgba(15, 23, 42, 0.12);
        transform: translateY(-0.5px);
      }

      .mcp-gemini-business-button-base:active {
        transform: translateY(0) scale(0.98);
      }

      .mcp-gemini-business-button-base:focus-visible {
        outline: 2px solid #6366f1;
        outline-offset: 2px;
      }

      .mcp-gemini-business-button-base.mcp-button-active {
        background: rgba(248, 250, 252, 0.96);
        border-color: rgba(16, 185, 129, 0.45);
        color: #047857;
        box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.14), 0 2px 8px rgba(15, 23, 42, 0.08);
      }

      .mcp-gemini-business-button-base.mcp-button-active:hover {
        border-color: rgba(16, 185, 129, 0.65);
        box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2), 0 4px 12px rgba(16, 185, 129, 0.14);
      }

      .mcp-gemini-business-button-content {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-width: 0;
        overflow: hidden;
        position: relative;
        z-index: 1;
      }

      .mcp-gemini-business-button-text {
        font-size: 11.5px;
        font-weight: 600;
        line-height: 1;
        letter-spacing: 0.01em;
        white-space: nowrap;
        color: inherit;
      }

      .mcp-gemini-business-button-base img,
      .mcp-gemini-business-button-base svg {
        width: 14px !important;
        height: 14px !important;
        border-radius: 4px;
        flex-shrink: 0;
      }

      /* Composer Context Ring + Speed Pill (#mcp-ge-telemetry-pill) */
      #mcp-ge-telemetry-pill,
      .mcp-ge-telemetry-pill {
        display: inline-flex;
        align-items: center;
        box-sizing: border-box;
        gap: 4px;
        height: 28px;
        padding: 0 8px;
        margin: 0 2px;
        max-width: 100%;
        flex-shrink: 1;
        min-width: 0;
        border-radius: 9999px;
        border: 1px solid rgba(15, 23, 42, 0.12);
        background: rgba(255, 255, 255, 0.88);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        color: #1e293b;
        font-family: 'Inter', 'Google Sans', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
        font-size: 11.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        line-height: 1;
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
        transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease, transform 140ms ease;
        user-select: none;
        outline: none;
      }

      .mcp-ge-telemetry-pill:hover {
        background: #ffffff;
        border-color: rgba(79, 70, 229, 0.34);
        transform: translateY(-0.5px);
      }

      .mcp-ge-telemetry-pill .mcp-ge-ring {
        width: 14px;
        height: 14px;
        transform: rotate(-90deg);
        flex-shrink: 0;
      }

      .mcp-ge-telemetry-pill .mcp-ge-ring-track {
        fill: none;
        stroke: rgba(15, 23, 42, 0.12);
        stroke-width: 2.4;
      }

      .mcp-ge-telemetry-pill .mcp-ge-ring-fill {
        fill: none;
        stroke: #059669;
        stroke-width: 2.4;
        stroke-linecap: round;
        transition: stroke-dashoffset 280ms ease, stroke 180ms ease;
      }

      .mcp-ge-telemetry-pill.state-warn .mcp-ge-ring-fill {
        stroke: #d97706;
      }

      .mcp-ge-telemetry-pill.state-warn {
        border-color: rgba(217, 119, 6, 0.35);
        color: #b45309;
      }

      .mcp-ge-telemetry-pill.state-danger .mcp-ge-ring-fill {
        stroke: #e11d48;
      }

      .mcp-ge-telemetry-pill.state-danger {
        border-color: rgba(225, 29, 72, 0.42);
        color: #be123c;
      }

      .mcp-ge-telemetry-pill .mcp-ge-speed {
        color: #64748b;
        font-weight: 500;
      }

      .mcp-ge-telemetry-pill.streaming .mcp-ge-speed {
        color: #059669;
      }

      @media (prefers-color-scheme: dark) {
        .mcp-ge-telemetry-pill {
          background: rgba(22, 26, 35, 0.90);
          border-color: rgba(255, 255, 255, 0.12);
          color: #e2e8f0;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
        }

        .mcp-ge-telemetry-pill:hover {
          background: rgba(30, 35, 48, 0.96);
          border-color: rgba(52, 211, 153, 0.42);
          color: #f8fafc;
        }

        .mcp-ge-telemetry-pill .mcp-ge-ring-track {
          stroke: rgba(255, 255, 255, 0.14);
        }

        .mcp-ge-telemetry-pill .mcp-ge-ring-fill {
          stroke: #34d399;
        }

        .mcp-ge-telemetry-pill.state-warn .mcp-ge-ring-fill {
          stroke: #fbbf24;
        }

        .mcp-ge-telemetry-pill.state-warn {
          border-color: rgba(251, 191, 36, 0.42);
          color: #fcd34d;
        }

        .mcp-ge-telemetry-pill.state-danger .mcp-ge-ring-fill {
          stroke: #fb7185;
        }

        .mcp-ge-telemetry-pill.state-danger {
          border-color: rgba(251, 113, 133, 0.48);
          color: #fda4af;
        }

        .mcp-ge-telemetry-pill .mcp-ge-speed {
          color: #94a3b8;
        }

        .mcp-ge-telemetry-pill.streaming .mcp-ge-speed {
          color: #34d399;
        }
      }

      @media (prefers-color-scheme: dark) {
        .mcp-gemini-business-button-base {
          background: rgba(22, 26, 35, 0.9);
          border-color: rgba(255, 255, 255, 0.12);
          color: #e2e8f0;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
        }

        .mcp-gemini-business-button-base:hover {
          background: rgba(30, 35, 48, 0.96);
          border-color: rgba(255, 255, 255, 0.22);
          color: #f8fafc;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.36);
        }

        .mcp-gemini-business-button-base.mcp-button-active {
          background: rgba(22, 26, 35, 0.94);
          border-color: rgba(52, 211, 153, 0.48);
          color: #6ee7b7;
          box-shadow:
            0 0 0 2px rgba(52, 211, 153, 0.16),
            0 0 14px rgba(99, 102, 241, 0.18),
            0 2px 8px rgba(0, 0, 0, 0.32);
        }

        .mcp-gemini-business-button-base.mcp-button-active:hover {
          background: rgba(28, 33, 45, 0.98);
          border-color: rgba(52, 211, 153, 0.68);
          box-shadow:
            0 0 0 2px rgba(52, 211, 153, 0.22),
            0 0 16px rgba(99, 102, 241, 0.24),
            0 4px 12px rgba(0, 0, 0, 0.4);
        }
      }

      @media (max-width: 680px) {
        #mcp-ge-telemetry-pill .mcp-ge-speed,
        .mcp-ge-telemetry-pill .mcp-ge-speed {
          display: none !important;
        }

        #mcp-ge-telemetry-pill,
        .mcp-ge-telemetry-pill {
          padding: 0 6px;
          gap: 4px;
        }

        .mcp-gemini-business-button-base {
          padding: 0 7px;
        }
      }

      @media (prefers-contrast: high) {
        .mcp-gemini-business-button-base {
          border: 1px solid currentColor;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .mcp-gemini-business-button-base {
          transition: none;
        }
        .mcp-gemini-business-button-base:hover,
        .mcp-gemini-business-button-base:active {
          transform: none;
        }
      }
    `;
  }

  /**
   * Inject `<style id="mcp-gemini-business-button-styles">` directly into the host ShadowRoot
   * (or document head if mounted in Light DOM) so styles pierce Shadow DOM encapsulation.
   */
  private injectButtonStylesIntoRoot(root: Node): void {
    try {
      let targetParent: ParentNode | null = null;
      if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
        targetParent = root;
      } else if (typeof Document !== 'undefined' && root instanceof Document) {
        targetParent = root.head || root.documentElement;
      } else if (root && typeof (root as ParentNode).querySelector === 'function') {
        targetParent = root as ParentNode;
      }

      if (!targetParent) return;

      if (targetParent.querySelector(`#${STYLE_ELEMENT_ID}`)) {
        return;
      }

      const styleElement = document.createElement('style');
      styleElement.id = STYLE_ELEMENT_ID;
      styleElement.textContent = this.getGeminiBusinessButtonStyles();
      (targetParent as Node).appendChild(styleElement);
      this.injectedStyleElements.add(styleElement);

      // Prune references to detached style elements from previous SPA views
      for (const el of this.injectedStyleElements) {
        if (!el.isConnected) {
          this.injectedStyleElements.delete(el);
        }
      }

      this.context.logger.debug('GeminiBusiness button styles injected into target root');
    } catch (error) {
      this.context.logger.error('Failed to inject GeminiBusiness button styles:', error);
    }
  }

  private removeInjectedStyles(): void {
    for (const styleEl of this.injectedStyleElements) {
      try {
        styleEl.remove();
      } catch {
        // ignore
      }
    }
    this.injectedStyleElements.clear();

    const strayStyles = querySelectorAllDeep<HTMLStyleElement>(`#${STYLE_ELEMENT_ID}`);
    for (const styleEl of strayStyles) {
      styleEl.remove();
    }
  }

  // --- Execution event helpers ---

  private emitExecutionCompleted(toolName: string, parameters: any, result: any): void {
    this.context.eventBus.emit('tool:execution-completed', {
      execution: {
        id: this.generateCallId(),
        toolName,
        parameters,
        result,
        timestamp: Date.now(),
        status: 'success',
      },
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context.eventBus.emit('tool:execution-failed', {
      toolName,
      error,
      callId: this.generateCallId(),
    });
  }

  private generateCallId(): string {
    return `gemini-business-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  private delay(ms: number): Promise<void> {
    return bgDelay(ms);
  }
}
