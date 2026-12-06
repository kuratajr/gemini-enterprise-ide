import type { AdapterPlugin, PluginContext, AdapterCapability } from './plugin-types';
import { SidebarManager } from '../components/sidebar/SidebarManager';
import type { SiteType } from '../components/sidebar/base/BaseSidebarManager';
import { useUIStore } from '../stores/ui.store';
import { useConnectionStore } from '../stores/connection.store';
import { useToolStore } from '../stores/tool.store';
import { isGeminiUsageLocation } from '../utils/gemini-usage';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('SidebarPlugin');

export const SIDEBAR_DISPLAY_MODE_KEY = 'mcp_sidebar_display_mode';
export type SidebarDisplayMode = 'always' | 'on-click';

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

/**
 * Read persisted sidebar display mode ('always' | 'on-click') from chrome.storage.local.
 * Defaults safely to 'always' when unavailable.
 */
export async function getSidebarDisplayMode(): Promise<SidebarDisplayMode> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const result = await chrome.storage.local.get(SIDEBAR_DISPLAY_MODE_KEY);
      const value = result?.[SIDEBAR_DISPLAY_MODE_KEY];
      if (value === 'on-click' || value === 'always') {
        return value;
      }
    }
  } catch (error) {
    logger.debug('Failed to read sidebar display mode, defaulting to always:', error);
  }
  return 'always';
}

/**
 * Persist sidebar display mode ('always' | 'on-click') to chrome.storage.local.
 */
export async function setSidebarDisplayMode(mode: SidebarDisplayMode): Promise<SidebarDisplayMode> {
  const normalized: SidebarDisplayMode = mode === 'on-click' ? 'on-click' : 'always';
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [SIDEBAR_DISPLAY_MODE_KEY]: normalized });
    }
  } catch (error) {
    logger.warn('Failed to persist sidebar display mode:', error);
  }
  return normalized;
}

const SIDEBAR_DEFAULT_WIDTH = 296;
const SIDEBAR_MINIMIZED_WIDTH = 56;

/**
 * SidebarPlugin - Manages the sidebar as a plugin in the new architecture
 *
 * This plugin:
 * - Respects persistent sidebar display mode ('always' vs 'on-click')
 * - Bridges toolbar popup controls over chrome.runtime.onMessage and chrome.storage.onChanged
 * - Integrates with Zustand stores and event system
 * - Manages sidebar lifecycle independently of site adapters
 */
export class SidebarPlugin implements AdapterPlugin {
  readonly name = 'sidebar-plugin';
  readonly version = '1.0.0';
  readonly hostnames = [/.*/]; // Match all hostnames - sidebar is universal
  readonly capabilities: AdapterCapability[] = ['dom-manipulation'];

  private context: PluginContext | null = null;
  private sidebarManager: SidebarManager | null = null;
  private isActive = false;
  private cleanupFunctions: (() => void)[] = [];
  private isShowingSidebar = false; // Track sidebar state to prevent loops
  private isSuspendedForUsage = false; // Gemini Usage route must not host the chat sidebar
  private displayMode: SidebarDisplayMode = 'always';

  async initialize(context: PluginContext): Promise<void> {
    this.context = context;

    logger.debug('Initializing sidebar plugin...');

    // Set up event listeners for sidebar management and toolbar popup messaging
    this.setupEventListeners();

    logger.debug('Sidebar plugin initialized successfully');
  }

  async activate(): Promise<void> {
    if (this.isActive) {
      logger.warn('Plugin already active');
      return;
    }

    const hostname = window.location.hostname;
    const pathname = window.location.pathname;

    // Handle all GitHub domains
    if (hostname === 'github.com' || hostname.endsWith('.github.com')) {
      // Only support GitHub Copilot pages
      if (!pathname.startsWith('/copilot')) {
        logger.debug(`Skipping activation on GitHub page: ${pathname}`);
        return;
      }
    }

    logger.debug('Activating sidebar plugin...');

    if (isGeminiUsageLocation()) {
      // Direct load of Gemini Usage: stay inert, but remember to resume if the SPA navigates to chat.
      logger.debug(`Skipping sidebar activation on Gemini Usage page: ${pathname}`);
      this.isSuspendedForUsage = true;
      this.isShowingSidebar = false;
      this.isActive = true;
      return;
    }

    this.isSuspendedForUsage = false;

    try {
      // Initialize sidebar manager for current site
      await this.initializeSidebarManager();

      // Respect persisted display mode ('always' vs 'on-click')
      const mode = await getSidebarDisplayMode();
      this.displayMode = mode;

      if (mode === 'always') {
        await this.showSidebar(false);
      } else {
        // Keep sidebar hidden on load in 'on-click' mode with zero push-mode margin
        logger.debug('Display mode is on-click: keeping sidebar hidden on initial load');
        this.isShowingSidebar = false;
        if (this.sidebarManager) {
          await this.sidebarManager.hide();
        }
        useUIStore.setState(state => ({
          sidebar: { ...state.sidebar, isVisible: false },
        }));
      }

      this.isActive = true;
      logger.debug(`Sidebar plugin activated successfully (displayMode=${mode})`);

      // Emit activation event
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
      // Reset state without overwriting persisted user preferences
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
    return true;
  }

  getStatus(): 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending' {
    if (!this.context) return 'pending';
    if (this.isActive) return 'active';
    return 'inactive';
  }

  /**
   * Check whether the sidebar is currently visible in the DOM.
   */
  public isSidebarActuallyVisible(): boolean {
    if (this.sidebarManager) {
      return this.sidebarManager.getIsVisible();
    }
    return this.isShowingSidebar;
  }

  /**
   * Show the sidebar.
   * @param force - When true (explicit user click from toolbar popup, composer MCP button,
   *   or switching mode to 'always'), always opens the sidebar even if displayMode is 'on-click'
   *   or stored visibility was previously false.
   */
  async showSidebar(force: boolean = false): Promise<void> {
    if (isGeminiUsageLocation()) {
      this.suspendForUsageRoute();
      logger.debug('Ignoring sidebar show request on Gemini Usage page');
      return;
    }

    if (!force && this.isShowingSidebar && this.isSidebarActuallyVisible()) {
      this.context?.logger.warn('Sidebar already showing, skipping to prevent loop');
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
        logger.debug('Display mode is on-click: suppressing automatic sidebar show');
        this.isShowingSidebar = false;
        await this.sidebarManager.hide();
        return;
      }
    }

    logger.debug(`Showing sidebar (force=${force})...`);
    this.isShowingSidebar = true;

    try {
      if (force) {
        const uiState = useUIStore.getState();
        if (!uiState.mcpEnabled) {
          uiState.setMCPEnabled(true, 'sidebar-user-show');
        }
        await this.sidebarManager.show(true);

        // Apply push-content layout immediately if enabled in preferences
        const updatedUI = useUIStore.getState();
        if (updatedUI.preferences.isPushMode) {
          const isMinimized = updatedUI.sidebar.isMinimized;
          const width = updatedUI.sidebar.width || SIDEBAR_DEFAULT_WIDTH;
          this.sidebarManager.setPushContentMode(
            true,
            isMinimized ? SIDEBAR_MINIMIZED_WIDTH : width,
            isMinimized,
          );
        }
      } else {
        // In 'always' mode, clear any prior sidebar.isVisible=false persisted during 'on-click' mode
        // so showWithToolOutputs() restores visibility on load while still respecting mcpEnabled.
        const uiState = useUIStore.getState();
        if (!uiState.sidebar.isVisible) {
          uiState.setSidebarVisibility(true, 'display-mode-always');
        }
        this.sidebarManager.showWithToolOutputs();
      }

      logger.debug('Sidebar show request completed');
    } catch (error) {
      logger.error('Error showing sidebar:', error);
      this.isShowingSidebar = false;
      throw error;
    }
  }

  /**
   * Hide the sidebar and release any push-mode page margin.
   */
  hideSidebar(): void {
    this.isShowingSidebar = false;

    if (this.sidebarManager) {
      logger.debug('Hiding sidebar...');
      void this.sidebarManager.hide();
    }

    useUIStore.setState(state => ({
      sidebar: { ...state.sidebar, isVisible: false },
    }));

    logger.debug('Sidebar hidden successfully');
  }

  /**
   * Toggle sidebar visibility (user-initiated).
   */
  async toggleSidebar(): Promise<void> {
    if (this.isSidebarActuallyVisible()) {
      this.hideSidebar();
    } else {
      await this.showSidebar(true);
    }
  }

  /**
   * Get sidebar manager instance
   */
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
    logger.debug('Leaving Gemini Usage route, restoring sidebar if enabled');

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
    if (this.sidebarManager) {
      return;
    }

    try {
      logger.debug('Initializing sidebar manager...');

      const hostname = window.location.hostname;
      const siteType = this.determineSiteType(hostname);

      this.sidebarManager = SidebarManager.getInstance(siteType);

      // Expose sidebar manager & plugin globally for adapter/popover integration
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
              const mode: SidebarDisplayMode = message.mode === 'on-click' ? 'on-click' : 'always';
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
              const enabled = Boolean(message.enabled);
              const uiStore = useUIStore.getState();
              uiStore.updatePreferences({ isPushMode: enabled });

              if (this.sidebarManager) {
                if (!enabled) {
                  this.sidebarManager.setPushContentMode(false);
                } else if (this.isSidebarActuallyVisible()) {
                  const isMinimized = uiStore.sidebar.isMinimized;
                  const width = uiStore.sidebar.width || SIDEBAR_DEFAULT_WIDTH;
                  this.sidebarManager.setPushContentMode(
                    true,
                    isMinimized ? SIDEBAR_MINIMIZED_WIDTH : width,
                    isMinimized,
                  );
                }
              }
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
              isPushMode: useUIStore.getState().preferences?.isPushMode ?? false,
              serverStatus: useConnectionStore.getState().status || 'disconnected',
              enabledTools: 0,
              totalTools: 0,
            });
          });

        return true; // Keep message channel open for async sendResponse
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
        const nextMode: SidebarDisplayMode =
          changes[SIDEBAR_DISPLAY_MODE_KEY].newValue === 'on-click' ? 'on-click' : 'always';
        if (nextMode === this.displayMode) {
          return;
        }
        this.displayMode = nextMode;

        if (!this.isActive || this.isSuspendedForUsage) {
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

  // Event handlers for backward compatibility
  onPageChanged?(url: string, oldUrl?: string): void {
    logger.debug(`Page changed from ${oldUrl} to ${url}`);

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

    if (this.isActive) {
      this.initializeSidebarManager()
        .then(() => this.showSidebar(false))
        .catch(error => {
          logger.error('Error reinitializing after host change:', error);
        });
    }
  }
}
