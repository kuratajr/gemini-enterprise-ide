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
  querySelectorAllDeep,
  querySelectorDeep,
  type DeepShadowObserverHandle,
} from '../../utils/shadowDomTraversal';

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

export const AUTO_INJECT_FIRST_TURN_KEY = 'mcp_auto_inject_first_turn';

const STYLE_ELEMENT_ID = 'mcp-gemini-business-button-styles';
const POPOVER_CONTAINER_ID = 'mcp-popover-container';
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
const SUBMIT_POLL_INTERVAL_MS = 100;
const PASTE_VERIFY_DELAY_MS = 60;
const EXEC_COMMAND_VERIFY_DELAY_MS = 50;
const AUTO_INJECT_SELECTION_SYNC_MS = 20;
const AUTO_INJECT_RECONCILE_DELAY_MS = 80;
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
  private popoverRoot: { unmount: () => void } | null = null;
  private deepObserver: DeepShadowObserverHandle | null = null;
  private injectedStyleElements = new Set<HTMLStyleElement>();
  private storeUnsubscribers: Array<() => void> = [];

  // Setup & concurrency flags
  private storeEventListenersSetup: boolean = false;
  private domObserversSetup: boolean = false;
  private uiIntegrationSetup: boolean = false;
  private submitInFlight: boolean = false;

  // First-turn MCP auto-inject state & capture listeners
  private autoInjectFirstTurn: boolean = true;
  private isAutoInjectingFirstTurn: boolean = false;
  private injectedFirstTurnUrl: string | null = null;
  private injectedLandingElement: Element | null = null;
  private firstTurnListenersSetup: boolean = false;
  private firstTurnKeydownHandler: ((event: KeyboardEvent) => void) | null = null;
  private firstTurnClickHandler: ((event: MouseEvent) => void) | null = null;
  private storageChangeHandler:
    | ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void)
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
    this.cleanupFirstTurnAutoInject();
    this.cleanupDOMObservers();
    this.cleanupUIIntegration();
    this.removeInjectedStyles();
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
    this.cleanupFirstTurnAutoInject();
    this.cleanupDOMObservers();
    this.cleanupUIIntegration();
    this.removeInjectedStyles();
    this.cleanupStoreEventListeners();
    inputChips.teardown();

    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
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

    try {
      return await this.insertTextIntoProseMirror(targetElement, text);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error inserting text into GeminiBusiness chat input: ${errorMessage}`);
      this.emitExecutionFailed('insertText', errorMessage);
      return false;
    }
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
        await this.delay(Math.min(SUBMIT_POLL_INTERVAL_MS, remaining));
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

      // Fallback to Enter key on div.ProseMirror ONLY when no send button was found
      this.context.logger.warn('GeminiBusiness send button not found, falling back to Enter key on ProseMirror');
      return await this.submitWithEnterKey(searchBar);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting GeminiBusiness chat input: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    } finally {
      this.submitInFlight = false;
    }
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

  private async insertTextIntoProseMirror(element: HTMLElement, text: string): Promise<boolean> {
    const before = this.getElementContent(element);
    const toInsert = before.trim().length > 0 ? '\n\n' + text : text;

    // 1. Primary path: synthetic ClipboardEvent('paste') with text/plain
    this.moveCaretToEnd(element);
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

    await this.delay(PASTE_VERIFY_DELAY_MS);
    let after = this.getElementContent(element);
    if (after.length > before.length) {
      this.emitExecutionCompleted(
        'insertText',
        { text },
        {
          success: true,
          originalLength: before.length,
          newLength: text.length,
          totalLength: after.length,
          method: 'prosemirror-paste',
        },
      );
      this.context.logger.debug(
        `Text inserted via ProseMirror paste. Before: ${before.length}, Added: ${text.length}, After: ${after.length}`,
      );
      return true;
    }

    // 2. Fallback path: document.execCommand('insertText') + composed InputEvent('input')
    this.context.logger.debug('ProseMirror paste did not grow content after 60ms, falling back to execCommand');
    this.moveCaretToEnd(element);
    document.execCommand('insertText', false, toInsert);
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: toInsert,
      }),
    );

    await this.delay(EXEC_COMMAND_VERIFY_DELAY_MS);
    after = this.getElementContent(element);
    if (after.length <= before.length) {
      this.context.logger.error('GeminiBusiness composer content did not grow after paste or execCommand insertion');
      this.emitExecutionFailed('insertText', 'Composer content unchanged after insertion');
      return false;
    }

    this.emitExecutionCompleted(
      'insertText',
      { text },
      {
        success: true,
        originalLength: before.length,
        newLength: text.length,
        totalLength: after.length,
        method: 'execCommand-insertText',
      },
    );
    this.context.logger.debug(
      `Text inserted via execCommand fallback. Before: ${before.length}, Added: ${text.length}, After: ${after.length}`,
    );
    return true;
  }

  private moveCaretToEnd(element: HTMLElement): void {
    element.focus();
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
    element.focus();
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

    // Hydrate toggle preference from chrome.storage.local (default true)
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local
          .get(AUTO_INJECT_FIRST_TURN_KEY)
          .then(result => {
            this.autoInjectFirstTurn = result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false;
          })
          .catch(() => {
            this.autoInjectFirstTurn = true;
          });
      }
    } catch {
      this.autoInjectFirstTurn = true;
    }

    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      this.storageChangeHandler = (changes, areaName) => {
        if (areaName === 'local' && changes[AUTO_INJECT_FIRST_TURN_KEY]) {
          this.autoInjectFirstTurn = changes[AUTO_INJECT_FIRST_TURN_KEY].newValue !== false;
        }
      };
      try {
        chrome.storage.onChanged.addListener(this.storageChangeHandler);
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
    if (this.storageChangeHandler && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      try {
        chrome.storage.onChanged.removeListener(this.storageChangeHandler);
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

    // Condition 1: user preference enabled (default true)
    if (this.autoInjectFirstTurn === false) {
      return;
    }

    // Condition 2: MCP connected AND at least 1 tool enabled
    if (useConnectionStore.getState().status !== 'connected') {
      return;
    }
    const toolState = useToolStore.getState();
    const enabledCount = toolState.availableTools.filter(t => toolState.enabledTools.has(t.name)).length;
    if (enabledCount === 0) {
      return;
    }

    // Skip if composer is disabled or actively streaming
    const searchBar = this.findSearchBar();
    if (searchBar?.isDisabled || this.hasStopButton(searchBar)) {
      return;
    }

    // Condition 3: first turn of this conversation & not already injected in this session
    if (!this.isFirstTurnChat()) {
      return;
    }

    // Condition 4: non-empty user text without existing MCP instructions
    const existingUserText = this.getComposerText(editor);
    if (!existingUserText || this.hasExistingMcpInstructions(existingUserText)) {
      return;
    }

    // Build exact current instructions synchronously before cancelling the raw send
    const instructions = this.buildCurrentMcpInstructions();
    if (!instructions) {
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

    await this.delay(AUTO_INJECT_RECONCILE_DELAY_MS);
    let after = this.getComposerText(editor);
    if (this.hasInstructionsAtStart(after)) {
      return true;
    }

    // 2. Fallback: native execCommand('insertText') replaces the active selection cleanly
    this.context.logger.debug(
      'First-turn auto-inject paste did not replace ProseMirror content cleanly, falling back to execCommand',
    );
    this.selectAllContent(editor);
    document.execCommand('insertText', false, combinedText);
    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: combinedText,
      }),
    );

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
        await this.delay(40);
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
          (innerBtn ?? sendBtn).click();
          return;
        }
      }

      // Fallback to Enter key if no enabled submit button was resolved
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

    const unsubSidebarToggle = this.context.eventBus.on('ui:sidebar-toggle', data => {
      this.context.logger.debug('Sidebar toggled:', data);
    });

    this.storeUnsubscribers.push(unsubToolCompleted, unsubSidebarToggle);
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
        // Fast O(1) check: skip deep scans while our mounted container is still connected
        if (this.mcpPopoverContainer?.isConnected) return;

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
      if (this.isMCPPopoverInjected()) return;

      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.context.logger.debug('MCP popover missing after Shadow DOM transition, re-injecting');
        this.injectMCPPopover(insertionPoint);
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
      if (this.isMCPPopoverInjected()) return;

      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.context.logger.debug('Periodic check detected missing MCP popover, re-injecting');
        this.injectMCPPopover(insertionPoint);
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
      reactContainer.style.margin = '0 4px';

      if (insertBefore && insertBefore.parentNode === container) {
        container.insertBefore(reactContainer, insertBefore);
        this.context.logger.debug('Inserted MCP popover container right before div.actions-gap');
      } else {
        container.appendChild(reactContainer);
        this.context.logger.debug('Appended MCP popover container to omnibar actions container');
      }

      this.mcpPopoverContainer = reactContainer;
      this.renderMCPPopover(reactContainer);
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

    const uiState =
      typeof this.context.stores.ui?.getState === 'function'
        ? this.context.stores.ui.getState()
        : this.context.stores.ui;
    if (uiState && data?.execution) {
      this.context.logger.debug('Tool execution handled in GeminiBusiness adapter');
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
      .mcp-popover-container {
        position: relative;
        display: inline-flex;
        align-items: center;
      }

      .mcp-gemini-business-button-base {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        position: relative;
        box-sizing: border-box;
        min-width: 30px;
        height: 30px;
        padding: 0 10px;
        margin: 0 2px;
        border: 1px solid rgba(15, 23, 42, 0.12);
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.88);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        color: #1e293b;
        font-family: 'Inter', 'Google Sans', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
        font-size: 12px;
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
        gap: 5px;
        position: relative;
        z-index: 1;
      }

      .mcp-gemini-business-button-text {
        font-size: 12px;
        font-weight: 600;
        line-height: 1;
        letter-spacing: 0.01em;
        white-space: nowrap;
        color: inherit;
      }

      .mcp-gemini-business-button-base img,
      .mcp-gemini-business-button-base svg {
        width: 15px !important;
        height: 15px !important;
        border-radius: 4px;
        flex-shrink: 0;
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
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
