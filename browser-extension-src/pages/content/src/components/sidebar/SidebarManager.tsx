import type React from 'react';
import type { SiteType } from './base/BaseSidebarManager';
import { BaseSidebarManager } from './base/BaseSidebarManager';
import { logMessage } from '@src/utils/helpers';
import Sidebar from './Sidebar';
import type { UserPreferences } from '@src/types/stores';
import { initialUserPreferences, useUIStore } from '@src/stores/ui.store';

// Helper function to get preferences from Zustand store
const getZustandPreferences = (): UserPreferences => {
  try {
    const zustandState = JSON.parse(localStorage.getItem('mcp-super-assistant-ui-store') || '{}');
    return { ...initialUserPreferences, ...zustandState.state?.preferences };
  } catch (error) {
    logMessage(`[SidebarManager] Error reading Zustand store: ${error}`);
  }
  return { ...initialUserPreferences };
};

// Declare a global Window interface extension to include activeSidebarManager property
declare global {
  interface Window {
    activeSidebarManager?: SidebarManager;
  }
}

/**
 * SidebarManager manages the per-site singleton floating Orb + Compact Panel host.
 */
export class SidebarManager extends BaseSidebarManager {
  private static perplexityInstance: SidebarManager | null = null;
  private static chatgptInstance: SidebarManager | null = null;
  private static grokInstance: SidebarManager | null = null;
  private static geminiInstance: SidebarManager | null = null;
  private static aistudioInstance: SidebarManager | null = null;
  private static openrouterInstance: SidebarManager | null = null;
  private static deepseekInstance: SidebarManager | null = null;
  private static kagiInstance: SidebarManager | null = null;
  private static t3chatInstance: SidebarManager | null = null;
  private isFirstLoad: boolean = true;
  private isRendering: boolean = false;
  private lastRenderTime: number = 0;
  private isInitializing: boolean = false;
  private initializationTimeout: NodeJS.Timeout | null = null;

  private constructor(siteType: SiteType) {
    super(siteType);
    window.activeSidebarManager = this;
  }

  /**
   * Get the singleton instance of the SidebarManager for the specified site
   */
  public static getInstance(siteType: SiteType): SidebarManager {
    switch (siteType) {
      case 'perplexity':
        if (!SidebarManager.perplexityInstance) {
          SidebarManager.perplexityInstance = new SidebarManager(siteType);
        }
        return SidebarManager.perplexityInstance;
      case 'aistudio':
        if (!SidebarManager.aistudioInstance) {
          SidebarManager.aistudioInstance = new SidebarManager(siteType);
        }
        return SidebarManager.aistudioInstance;
      case 'chatgpt':
        if (!SidebarManager.chatgptInstance) {
          SidebarManager.chatgptInstance = new SidebarManager(siteType);
        }
        return SidebarManager.chatgptInstance;
      case 'grok':
        if (!SidebarManager.grokInstance) {
          SidebarManager.grokInstance = new SidebarManager(siteType);
        }
        return SidebarManager.grokInstance;
      case 'gemini':
        if (!SidebarManager.geminiInstance) {
          SidebarManager.geminiInstance = new SidebarManager(siteType);
        }
        return SidebarManager.geminiInstance;
      case 'openrouter':
        if (!SidebarManager.openrouterInstance) {
          SidebarManager.openrouterInstance = new SidebarManager(siteType);
        }
        return SidebarManager.openrouterInstance;
      case 'deepseek':
        if (!SidebarManager.deepseekInstance) {
          SidebarManager.deepseekInstance = new SidebarManager(siteType);
        }
        return SidebarManager.deepseekInstance;
      case 'kagi':
        if (!SidebarManager.kagiInstance) {
          SidebarManager.kagiInstance = new SidebarManager(siteType);
        }
        return SidebarManager.kagiInstance;
      case 't3chat':
        if (!SidebarManager.t3chatInstance) {
          SidebarManager.t3chatInstance = new SidebarManager(siteType);
        }
        return SidebarManager.t3chatInstance;
      default:
        logMessage(`Creating new SidebarManager for unknown site type: ${siteType}`);
        return new SidebarManager(siteType);
    }
  }

  private cancelPendingInitialization(): void {
    if (this.initializationTimeout) {
      clearTimeout(this.initializationTimeout);
      this.initializationTimeout = null;
    }
    this.isInitializing = false;
  }

  /**
   * Open the Compact Floating Panel, keeping the zero-footprint floating shadow host mounted.
   */
  public async show(_syncState: boolean = true): Promise<void> {
    if (this.isRouteSuspended()) {
      logMessage('[SidebarManager] Show ignored: suspended for current route');
      return;
    }

    this.cancelPendingInitialization();

    if (!window.activeSidebarManager || window.activeSidebarManager !== this) {
      window.activeSidebarManager = this;
    }

    await this.initialize();
    if (this.isRouteSuspended()) {
      return;
    }

    if (this.shadowHost) {
      this.applyFloatingHostStyles(this.shadowHost);
      this.shadowHost.setAttribute('data-initial-minimized', 'false');
    }

    this.isFirstLoad = false;
    return super.show();
  }

  /**
   * Mount the zero-footprint host & `<Sidebar />` in collapsed (Floating Orb only) mode.
   */
  public async mountCollapsed(): Promise<void> {
    if (this.isRouteSuspended()) {
      return;
    }

    this.cancelPendingInitialization();

    if (!window.activeSidebarManager || window.activeSidebarManager !== this) {
      window.activeSidebarManager = this;
    }

    this.isFirstLoad = false;
    return super.mountCollapsed();
  }

  /**
   * Create sidebar content
   */
  protected createSidebarContent(): React.ReactNode {
    const userPreferences = getZustandPreferences();
    logMessage('[SidebarManager] Creating floating sidebar content with fresh Zustand preferences');
    return <Sidebar initialPreferences={userPreferences} />;
  }

  /**
   * Mount `<Sidebar />` (always keeping `#mcp-sidebar-shadow-host` visible so the Floating Orb
   * is present on screen) and restore panel expanded/collapsed state cleanly via `useUIStore`.
   */
  public showWithToolOutputs(): void {
    if (this.isRouteSuspended()) {
      logMessage('[SidebarManager] Show ignored: suspended for current route');
      return;
    }

    if (!window.activeSidebarManager || window.activeSidebarManager !== this) {
      window.activeSidebarManager = this;
    }

    if (this.isInitializing) {
      logMessage('[SidebarManager] Already initializing, skipping duplicate call');
      return;
    }

    this.cancelPendingInitialization();
    this.isInitializing = true;

    logMessage('[SidebarManager] Scheduling floating host initialization with 250ms delay');

    this.initializationTimeout = setTimeout(async () => {
      try {
        if (this.isRouteSuspended()) {
          logMessage('[SidebarManager] Aborting delayed init: suspended for current route');
          return;
        }

        if (!window.activeSidebarManager || window.activeSidebarManager !== this) {
          window.activeSidebarManager = this;
        }

        const zustandState = JSON.parse(localStorage.getItem('mcp-super-assistant-ui-store') || '{}');
        const mcpEnabled = zustandState.state?.mcpEnabled ?? true;
        const sidebarState = zustandState.state?.sidebar;
        const lastVisibleState =
          sidebarState && typeof sidebarState.isVisible === 'boolean' ? sidebarState.isVisible : false;

        logMessage(
          `[SidebarManager] Initializing floating host: mcpEnabled=${mcpEnabled}, lastVisibleState=${lastVisibleState}`,
        );

        // Always keep shadowHost mounted at display:block; opacity:1 so the Draggable Floating Orb
        // remains accessible; only expand the Compact Floating Panel when mcpEnabled && lastVisibleState.
        const shouldOpenPanel = Boolean(mcpEnabled && lastVisibleState);
        await this.initializeCollapsedStateWithErrorHandling(shouldOpenPanel);
      } catch (error) {
        logMessage(
          `[SidebarManager] Error during initialization: ${error instanceof Error ? error.message : String(error)}`,
        );
        await this.fallbackInitialization(false);
      } finally {
        this.isInitializing = false;
        this.isFirstLoad = false;
        this.initializationTimeout = null;
      }
    }, 250);
  }

  /**
   * Get initialization status
   */
  public getIsInitialized(): boolean {
    return !this.isFirstLoad;
  }

  /**
   * Initialize the zero-footprint floating host and mount `<Sidebar />` with `initialVisible`
   * controlling only whether the Compact Floating Panel starts expanded or collapsed to the Orb.
   */
  private async initializeCollapsedState(initialVisible: boolean): Promise<void> {
    this.isFirstLoad = false;

    if (!window.activeSidebarManager || window.activeSidebarManager !== this) {
      window.activeSidebarManager = this;
    }

    await this.initialize();

    if (this.isRouteSuspended()) {
      logMessage('[SidebarManager] Initialization aborted: suspended for current route');
      return;
    }

    try {
      if (this.shadowHost) {
        this.applyFloatingHostStyles(this.shadowHost);
        this.shadowHost.setAttribute('data-initial-minimized', 'false');
        this.shadowHost.style.display = 'block';
        this.shadowHost.style.opacity = '1';
        this.shadowHost.classList.add('initialized');
        this.shadowHost.classList.remove('showing', 'hiding');
      }

      // Never apply page-squeezing push mode in floating mode
      this.setPushContentMode(false);

      this._isVisible = initialVisible;
      this.syncZustandVisibilityState(initialVisible);

      if (!this._hasRendered) {
        this.render();
      }

      logMessage(`[SidebarManager] Floating host initialized (panelVisible=${initialVisible})`);
    } catch (error) {
      logMessage(
        `[SidebarManager] Error during initialization: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.fallbackInitialization(initialVisible);
    }
  }

  private async initializeCollapsedStateWithErrorHandling(initialVisible: boolean): Promise<void> {
    try {
      await this.initializeCollapsedState(initialVisible);
    } catch (error) {
      logMessage(
        `[SidebarManager] Error in initializeCollapsedState: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.fallbackInitialization(initialVisible);
    }
  }

  private async fallbackInitialization(initialVisible: boolean): Promise<void> {
    try {
      await this.initialize();
      if (this.isRouteSuspended()) {
        logMessage('[SidebarManager] Fallback initialization skipped: suspended for current route');
        return;
      }
      if (this.shadowHost) {
        this.applyFloatingHostStyles(this.shadowHost);
        this.shadowHost.setAttribute('data-initial-minimized', 'false');
        this.shadowHost.style.display = 'block';
        this.shadowHost.style.opacity = '1';
        this.shadowHost.classList.add('initialized');
        this.shadowHost.classList.remove('showing', 'hiding');
      }
      this.setPushContentMode(false);
      this._isVisible = initialVisible;
      this.syncZustandVisibilityState(initialVisible);

      if (!this._hasRendered) {
        this.render();
      }
      logMessage(`[SidebarManager] Fallback floating initialization completed (panelVisible=${initialVisible})`);
    } catch (error) {
      logMessage(
        `[SidebarManager] Even fallback initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Refresh the sidebar content
   */
  public refreshContent(): void {
    logMessage('[SidebarManager] Content refresh requested - relying on React state updates');
    if (this.shadowHost) {
      const refreshEvent = new CustomEvent('mcpSidebarRefresh', {
        detail: { timestamp: Date.now() },
      });
      this.shadowHost.dispatchEvent(refreshEvent);
    }
  }

  /**
   * Override render method to prevent multiple concurrent renders
   */
  protected render(): void {
    const now = Date.now();

    if (this.isRendering) {
      logMessage('[SidebarManager] BLOCKED: Render already in progress, skipping duplicate render');
      return;
    }

    if (now - this.lastRenderTime < 100) {
      logMessage('[SidebarManager] BLOCKED: Render throttled, too soon since last render');
      return;
    }

    this.isRendering = true;
    this.lastRenderTime = now;

    try {
      logMessage('[SidebarManager] Starting protected render');
      super.render();
      logMessage('[SidebarManager] Protected render completed successfully');
    } catch (error) {
      logMessage(
        `[SidebarManager] Error in protected render: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setTimeout(() => {
        this.isRendering = false;
      }, 50);
    }
  }

  /**
   * Sync Zustand store visibility state with SidebarManager internal state
   */
  private syncZustandVisibilityState(isVisible: boolean): void {
    try {
      const store = useUIStore.getState();
      if (store.sidebar.isVisible !== isVisible) {
        store.setSidebarVisibility(isVisible, 'sidebar-manager-sync');
      }
    } catch (error) {
      logMessage(`[SidebarManager] Error syncing Zustand visibility state: ${error}`);
    }
  }

  /**
   * Destroy the sidebar manager and clear singleton reference
   */
  public destroy(): void {
    this.cancelPendingInitialization();

    if (window.activeSidebarManager === this) {
      window.activeSidebarManager = undefined;
    }

    switch (this.siteType) {
      case 'perplexity':
        if (SidebarManager.perplexityInstance === this) SidebarManager.perplexityInstance = null;
        break;
      case 'chatgpt':
        if (SidebarManager.chatgptInstance === this) SidebarManager.chatgptInstance = null;
        break;
      case 'grok':
        if (SidebarManager.grokInstance === this) SidebarManager.grokInstance = null;
        break;
      case 'gemini':
        if (SidebarManager.geminiInstance === this) SidebarManager.geminiInstance = null;
        break;
      case 'aistudio':
        if (SidebarManager.aistudioInstance === this) SidebarManager.aistudioInstance = null;
        break;
      case 'openrouter':
        if (SidebarManager.openrouterInstance === this) SidebarManager.openrouterInstance = null;
        break;
      case 'deepseek':
        if (SidebarManager.deepseekInstance === this) SidebarManager.deepseekInstance = null;
        break;
      case 'kagi':
        if (SidebarManager.kagiInstance === this) SidebarManager.kagiInstance = null;
        break;
      case 't3chat':
        if (SidebarManager.t3chatInstance === this) SidebarManager.t3chatInstance = null;
        break;
    }

    logMessage(`[SidebarManager] Destroyed sidebar manager for site type: ${this.siteType}`);
    super.destroy();
  }

  private isNavigationEvent(): boolean {
    return window.location.hostname === 'gemini.google.com' && window.location.href.includes('/app');
  }

  public safeDestroy(): void {
    if (this.isNavigationEvent()) {
      logMessage(`[SidebarManager] Skipping destroy during navigation for ${this.siteType}`);
      return;
    }
    this.destroy();
  }

  /**
   * Collapse the Floating Panel to the Floating Orb (keeping shadowHost mounted at display:block).
   */
  public async hide(): Promise<void> {
    this.cancelPendingInitialization();
    super.hide();
  }

  /**
   * Suspend rendering for a route that must not show the Orb or Panel (e.g. Gemini Usage).
   */
  public suspendForRoute(): void {
    this.cancelPendingInitialization();
    super.suspendForRoute();
    logMessage('[SidebarManager] Suspended sidebar for current route (preference preserved)');
  }
}
