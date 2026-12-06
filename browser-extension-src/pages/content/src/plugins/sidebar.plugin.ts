import type { AdapterPlugin, PluginContext, AdapterCapability } from './plugin-types';
import { SidebarManager } from '../components/sidebar/SidebarManager';
import type { SiteType } from '../components/sidebar/base/BaseSidebarManager';
import { useUIStore } from '../stores/ui.store';
import { useConnectionStore } from '../stores/connection.store';
import { useToolStore } from '../stores/tool.store';
import { isGeminiUsageLocation } from '../utils/gemini-usage';
import { GEMINI_BUSINESS_HOST, isGeminiBusinessHost } from '../utils/shadowDomTraversal';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('SidebarPlugin');

export const SIDEBAR_DISPLAY_MODE_KEY = 'mcp_sidebar_display_mode';
export type SidebarDisplayMode = 'always' | 'on-click';
export const DEFAULT_SIDEBAR_DISPLAY_MODE: SidebarDisplayMode = 'on-click';

export interface SidebarPopupState {
  supported: true;
  host: string;
  sidebarVisible: boolean;
  displayMode: SidebarDisplayMode;
  isPushMode: boolean;
  serverStatus: string;
  enabledTools: number;
  totalTools: number;
}

function normalizeDisplayMode(value: unknown): SidebarDisplayMode {
  return value === 'always' ? 'always' : DEFAULT_SIDEBAR_DISPLAY_MODE;
}

/**
 * Read persisted display mode ('always' | 'on-click') from chrome.storage.local.
 * Defaults to 'on-click' so pages open cleanly with only the Draggable Floating Orb.
 */
export async function getSidebarDisplayMode(): Promise<SidebarDisplayMode> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const result = await chrome.storage.local.get(SIDEBAR_DISPLAY_MODE_KEY);
      const value = result?.[SIDEBAR_DISPLAY_MODE_KEY];
      if (value === 'always' || value === 'on-click') {
        return value;
      }
    }
  } catch (error) {
    logger.debug('Failed to read sidebar display mode, defaulting to on-click:', error);
  }
  return DEFAULT_SIDEBAR_DISPLAY_MODE;
}

/**
 * Persist display mode ('always' | 'on-click') to chrome.storage.local.
 */
export async function setSidebarDisplayMode(mode: SidebarDisplayMode): Promise<SidebarDisplayMode> {
  const normalized = normalizeDisplayMode(mode);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [SIDEBAR_DISPLAY_MODE_KEY]: normalized });
    }
  } catch (error) {
    logger.warn('Failed to persist sidebar display mode:', error);
  }
  return normalized;
}

/**
 * SidebarPlugin - Manages the zero-footprint Floating Orb & Compact Floating Panel lifecycle.
 *
 * - Always mounts `<Sidebar />` inside a zero-footprint Shadow DOM host on supported pages so the
 *   Draggable Floating Orb stays live and `useMcpCommunication` stays connected.
 * - Starts collapsed to the Floating Orb by default (`'on-click'`), or opens the Compact Floating
 *   Panel automatically when the user sets display mode to `'always'`.
 * - Bridges toolbar popup commands over `chrome.runtime.onMessage` and syncs `'mcp_sidebar_display_mode'`
 *   across all open AI tabs via `chrome.storage.onChanged`.
 */
export class SidebarPlugin implements AdapterPlugin {
  readonly name = 'sidebar-plugin';
  readonly version = '1.0.0';
  readonly hostnames = [GEMINI_BUSINESS_HOST];
  readonly capabilities: AdapterCapability[] = ['dom-manipulation'];

  private context: PluginContext | null = null;
  private sidebarManager: SidebarManager | null = null;
  private isActive = false;
  private cleanupFunctions: (() => void)[] = [];
  private isShowingSidebar = false;
  private isSuspendedForUsage = false;
  private displayMode: SidebarDisplayMode = DEFAULT_SIDEBAR_DISPLAY_MODE;

  async initialize(context: PluginContext): Promise<void> {
    this.context = context;
    logger.debug('Initializing sidebar plugin...');
    this.setupEventListeners();
    logger.debug('Sidebar plugin initialized successfully');
  }

  async activate(): Promise<void> {
    if (this.isActive) {
      logger.warn('Plugin already active');
      return;
    }

    if (!isGeminiBusinessHost()) {
      logger.debug(`Skipping sidebar activation on unsupported host: ${window.location.hostname}`);
      return;
    }

    const pathname = window.location.pathname;
    logger.debug('Activating sidebar plugin...');

    if (isGeminiUsageLocation()) {
      logger.debug(`Skipping sidebar activation on Gemini Usage page: ${pathname}`);
      this.isSuspendedForUsage = true;
      this.isShowingSidebar = false;
      this.isActive = true;
      return;
    }

    this.isSuspendedForUsage = false;

    try {
      // Always initialize & mount the zero-footprint floating host so the Floating Orb is live
      await this.initializeSidebarManager();

      const mode = await getSidebarDisplayMode();
      this.displayMode = mode;

      if (mode === 'always') {
        await this.showSidebar(true);
      } else {
        // Keep the Compact Floating Panel collapsed on load, leaving only the Draggable Floating Orb
        logger.debug('Display mode is on-click: mounting Floating Orb only (panel collapsed)');
        this.isShowingSidebar = false;
        if (this.sidebarManager) {
          await this.sidebarManager.mountCollapsed();
        } else {
          useUIStore.getState().setSidebarVisibility(false, 'floating-panel-close');
        }
      }

      this.isActive = true;
      logger.debug(`Sidebar plugin activated successfully (displayMode=${mode})`);

      this.context?.eventBus.emit('plugin:activated', {
        pluginName: this.name,
        timestamp: Date.now(),
      });
    } catch (error) {
      logger.error('Failed to activate:', error);
      throw error;
    }
  }

  async deactivate(): Promise<void> {
    if (!this.isActive) {
      logger.warn('Plugin not active');
      return;
    }

    logger.debug('Deactivating sidebar plugin...');

    try {
      this.isActive = false;
      this.isShowingSidebar = false;
      this.isSuspendedForUsage = false;
      logger.debug('Sidebar plugin deactivated successfully');
    } catch (error) {
      logger.error('Error during deactivation:', error);
    }
  }

  async cleanup(): Promise<void> {
    logger.debug('Cleaning up sidebar plugin...');

    try {
      if (this.isActive) {
        await this.deactivate();
      }

      if (this.sidebarManager) {
        this.sidebarManager.destroy();
        this.sidebarManager = null;
      }

      if (typeof window !== 'undefined' && (window as any).activeSidebarPlugin === this) {
        (window as any).activeSidebarPlugin = undefined;
      }

      this.cleanupFunctions.forEach(cleanup => {
        try {
          cleanup();
        } catch (error) {
          logger.error('Error in cleanup function:', error);
        }
      });
      this.cleanupFunctions = [];

      this.isActive = false;
      this.isShowingSidebar = false;
      this.isSuspendedForUsage = false;

      logger.debug('Sidebar plugin cleanup completed');
    } catch (error) {
      logger.error('Error during cleanup:', error);
    }
  }

  isSupported(): boolean {
    return isGeminiBusinessHost();
  }

  getStatus(): 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending' {
    if (!this.context) return 'pending';
    if (this.isActive) return 'active';
    return 'inactive';
  }

  /**
   * Whether the Compact Floating Panel is currently expanded (`true`) or collapsed to the Orb (`false`).
   * Driven from `useUIStore` so Toolbar Popup and `mcpPopover.tsx` always match Orb/Escape toggles.
   */
  public isSidebarActuallyVisible(): boolean {
    return Boolean(useUIStore.getState().sidebar.isVisible);
  }

  /**
   * Open the Compact Floating Panel (or mount only the Floating Orb when `!force` and `mode === 'on-click'`).
   */
  async showSidebar(force: boolean = false): Promise<void> {
    if (!isGeminiBusinessHost()) {
      logger.debug(`Ignoring sidebar show request on unsupported host: ${window.location.hostname}`);
      return;
    }

    if (isGeminiUsageLocation()) {
      this.suspendForUsageRoute();
      logger.debug('Ignoring sidebar show request on Gemini Usage page');
      return;
    }

    if (!this.sidebarManager) {
      await this.initializeSidebarManager();
    }

    if (!this.sidebarManager) {
      return;
    }

    if (!force) {
      const mode = await getSidebarDisplayMode();
      this.displayMode = mode;
      if (mode === 'on-click') {
        logger.debug('Display mode is on-click: mounting Floating Orb only');
        this.isShowingSidebar = false;
        await this.sidebarManager.mountCollapsed();
        return;
      }
    }

    logger.debug(`Opening Compact Floating Panel (force=${force})...`);
    this.isShowingSidebar = true;

    try {
      if (force) {
        const uiState = useUIStore.getState();
        if (!uiState.mcpEnabled) {
          uiState.setMCPEnabled(true, 'sidebar-user-show');
        }
      }

      await this.sidebarManager.show(true);
      logger.debug('Floating Panel open request completed');
    } catch (error) {
      logger.error('Error opening Floating Panel:', error);
      this.isShowingSidebar = false;
      throw error;
    }
  }

  /**
   * Collapse the Compact Floating Panel back to the Draggable Floating Orb.
   */
  hideSidebar(): void {
    this.isShowingSidebar = false;

    if (this.sidebarManager) {
      logger.debug('Collapsing Floating Panel to Orb...');
      void this.sidebarManager.hide();
    } else {
      useUIStore.getState().setSidebarVisibility(false, 'floating-panel-close');
    }

    logger.debug('Floating Panel collapsed to Orb');
  }

  /**
   * Toggle Compact Floating Panel open/closed.
   */
  async toggleSidebar(): Promise<void> {
    if (this.isSidebarActuallyVisible()) {
      this.hideSidebar();
    } else {
      await this.showSidebar(true);
    }
  }

  getSidebarManager(): SidebarManager | null {
    return this.sidebarManager;
  }

  // Private methods

  private async buildPopupState(displayModeOverride?: SidebarDisplayMode): Promise<SidebarPopupState> {
    const displayMode = displayModeOverride ?? (await getSidebarDisplayMode());
    this.displayMode = displayMode;

    const uiState = useUIStore.getState();
    const connectionState = useConnectionStore.getState();
    const toolState = useToolStore.getState();
    const totalTools = toolState.availableTools.length;
    const enabledTools = toolState.availableTools.filter(tool => toolState.enabledTools.has(tool.name)).length;

    return {
      supported: true,
      host: window.location.hostname,
      sidebarVisible: this.isSidebarActuallyVisible(),
      displayMode,
      isPushMode: uiState.preferences?.isPushMode ?? false,
      serverStatus: connectionState.status || 'disconnected',
      enabledTools,
      totalTools,
    };
  }

  private suspendForUsageRoute(): void {
    if (!this.isSuspendedForUsage) {
      logger.debug('Entering Gemini Usage route, suspending sidebar');
    }

    this.isSuspendedForUsage = true;
    this.isShowingSidebar = false;

    if (this.sidebarManager) {
      this.sidebarManager.suspendForRoute();
    }
  }

  private async resumeFromUsageRoute(): Promise<void> {
    logger.debug('Leaving Gemini Usage route, restoring floating orb/panel');

    this.isSuspendedForUsage = false;
    this.isShowingSidebar = false;

    if (!this.isActive) {
      return;
    }

    if (this.sidebarManager) {
      this.sidebarManager.resumeFromRouteSuspension();
    }

    await this.initializeSidebarManager();
    await this.showSidebar(false);
  }

  private async initializeSidebarManager(): Promise<void> {
    if (!isGeminiBusinessHost()) {
      return;
    }

    if (this.sidebarManager) {
      return;
    }

    try {
      logger.debug('Initializing sidebar manager...');

      const hostname = window.location.hostname;
      const siteType = this.determineSiteType(hostname);

      this.sidebarManager = SidebarManager.getInstance(siteType);

      (window as any).activeSidebarManager = this.sidebarManager;
      (window as any).activeSidebarPlugin = this;

      logger.debug(`Sidebar manager initialized for site type: ${siteType}`);
    } catch (error) {
      logger.error('Failed to initialize sidebar manager:', error);
      throw error;
    }
  }

  private determineSiteType(hostname: string): SiteType {
    if (hostname.includes('perplexity.ai')) return 'perplexity';
    if (hostname.includes('chatgpt.com') || hostname.includes('chat.openai.com')) return 'chatgpt';
    if (hostname.includes('x.ai') || hostname.includes('grok')) return 'grok';
    if (hostname.includes('gemini.google.com') || hostname === 'business.gemini.google') return 'gemini';
    if (hostname.includes('z.ai')) return 'zai';
    if (hostname.includes('aistudio.google.com')) return 'aistudio';
    if (hostname.includes('openrouter.ai')) return 'openrouter';
    if (hostname.includes('chat.deepseek.com')) return 'deepseek';
    if (hostname.includes('kagi.com')) return 'kagi';
    if (hostname.includes('t3.chat')) return 't3chat';

    return 'perplexity';
  }

  private setupEventListeners(): void {
    if (!this.context) return;

    // 1. Listen for site changes to reinitialize sidebar manager
    const unsubscribeSiteChange = this.context.eventBus.on('app:site-changed', async data => {
      logger.debug(`Site changed to: ${data.hostname}`);

      if (!isGeminiBusinessHost()) {
        this.isShowingSidebar = false;
        if (this.sidebarManager) {
          this.sidebarManager.destroy();
          this.sidebarManager = null;
        }
        return;
      }

      if (isGeminiUsageLocation()) {
        this.suspendForUsageRoute();
        return;
      }

      if (this.isSuspendedForUsage) {
        await this.resumeFromUsageRoute();
        return;
      }

      const currentSiteType = this.determineSiteType(data.hostname);
      const existingSiteType = this.sidebarManager ? this.determineSiteType(window.location.hostname) : null;

      if (existingSiteType && currentSiteType === existingSiteType) {
        logger.debug(`URL changed within same site (${currentSiteType}), preserving sidebar manager`);
        return;
      }

      logger.debug(`Actual site change detected: ${existingSiteType} -> ${currentSiteType}`);

      this.isShowingSidebar = false;

      if (this.sidebarManager) {
        this.sidebarManager.destroy();
        this.sidebarManager = null;
      }

      if (this.isActive) {
        await this.initializeSidebarManager();
        await this.showSidebar(false);
      }
    });
    this.cleanupFunctions.push(unsubscribeSiteChange);

    // 2. Listen for toolbar popup commands over chrome.runtime.onMessage
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      const handleRuntimeMessage = (
        message: any,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response?: any) => void,
      ): boolean | void => {
        const msgType = message?.type;
        if (
          msgType !== 'mcp:popup-get-state' &&
          msgType !== 'mcp:popup-set-visible' &&
          msgType !== 'mcp:popup-toggle-sidebar' &&
          msgType !== 'mcp:popup-set-display-mode' &&
          msgType !== 'mcp:popup-set-push-mode'
        ) {
          return undefined;
        }

        if (!isGeminiBusinessHost()) {
          sendResponse({ supported: false, host: window.location.hostname });
          return false;
        }

        const handleAsync = async (): Promise<SidebarPopupState> => {
          switch (msgType) {
            case 'mcp:popup-get-state':
              return this.buildPopupState();

            case 'mcp:popup-set-visible': {
              const shouldShow = Boolean(message.visible);
              if (shouldShow) {
                await this.showSidebar(true);
              } else {
                this.hideSidebar();
              }
              return this.buildPopupState();
            }

            case 'mcp:popup-toggle-sidebar': {
              await this.toggleSidebar();
              return this.buildPopupState();
            }

            case 'mcp:popup-set-display-mode': {
              const mode = normalizeDisplayMode(message.mode);
              // Set local mode before writing storage so chrome.storage.onChanged skips a duplicate toggle on this tab.
              this.displayMode = mode;
              await setSidebarDisplayMode(mode);
              if (mode === 'on-click') {
                this.hideSidebar();
              } else {
                await this.showSidebar(true);
              }
              return this.buildPopupState(mode);
            }

            case 'mcp:popup-set-push-mode': {
              // Floating panel never squeezes host page; clear legacy push styles and return state.
              useUIStore.getState().updatePreferences({ isPushMode: false });
              this.sidebarManager?.setPushContentMode(false);
              return this.buildPopupState();
            }
          }
          return this.buildPopupState();
        };

        handleAsync()
          .then(state => sendResponse(state))
          .catch(error => {
            logger.error(`Error handling popup message ${msgType}:`, error);
            sendResponse({
              supported: true,
              host: window.location.hostname,
              sidebarVisible: this.isSidebarActuallyVisible(),
              displayMode: this.displayMode,
              isPushMode: false,
              serverStatus: useConnectionStore.getState().status || 'disconnected',
              enabledTools: 0,
              totalTools: 0,
            });
          });

        return true;
      };

      chrome.runtime.onMessage.addListener(handleRuntimeMessage);
      this.cleanupFunctions.push(() => {
        try {
          chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
        } catch {
          // ignore context invalidated errors
        }
      });
    }

    // 3. Sync display mode changes across all open AI tabs via chrome.storage.onChanged
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      const handleStorageChanged = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
      ): void => {
        if (areaName !== 'local' || !changes[SIDEBAR_DISPLAY_MODE_KEY]) {
          return;
        }
        const nextMode = normalizeDisplayMode(changes[SIDEBAR_DISPLAY_MODE_KEY].newValue);
        if (nextMode === this.displayMode) {
          return;
        }
        this.displayMode = nextMode;

        if (!this.isActive || this.isSuspendedForUsage || !isGeminiBusinessHost()) {
          return;
        }

        if (nextMode === 'on-click') {
          if (this.isSidebarActuallyVisible()) {
            this.hideSidebar();
          }
        } else if (!this.isSidebarActuallyVisible()) {
          void this.showSidebar(true);
        }
      };

      chrome.storage.onChanged.addListener(handleStorageChanged);
      this.cleanupFunctions.push(() => {
        try {
          chrome.storage.onChanged.removeListener(handleStorageChanged);
        } catch {
          // ignore
        }
      });
    }
  }

  onPageChanged?(url: string, oldUrl?: string): void {
    logger.debug(`Page changed from ${oldUrl} to ${url}`);

    if (!isGeminiBusinessHost()) {
      return;
    }

    if (this.isActive && oldUrl && new URL(url).hostname !== new URL(oldUrl).hostname) {
      this.initializeSidebarManager()
        .then(() => this.showSidebar(false))
        .catch(error => {
          logger.error('Error reinitializing after page change:', error);
        });
    }
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    logger.debug(`Host changed from ${oldHost} to ${newHost}`);

    if (!isGeminiBusinessHost()) {
      return;
    }

    if (this.isActive) {
      this.initializeSidebarManager()
        .then(() => this.showSidebar(false))
        .catch(error => {
          logger.error('Error reinitializing after host change:', error);
        });
    }
  }
}
