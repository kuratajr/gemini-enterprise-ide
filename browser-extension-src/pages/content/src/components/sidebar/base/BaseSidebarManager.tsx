import React from 'react';
import { createRoot } from 'react-dom/client';
import { logMessage } from '@src/utils/helpers';
import {
  applyDarkMode,
  applyLightMode,
  injectTailwindToShadowDom,
} from '@src/utils/shadowDom';
import { useUIStore } from '@src/stores/ui.store';
import '@src/components/sidebar/styles/sidebar.css';

/**
 * Type definition for the site type
 */
export type SiteType =
  | 'perplexity'
  | 'chatgpt'
  | 'grok'
  | 'zai'
  | 'gemini'
  | 'aistudio'
  | 'openrouter'
  | 'deepseek'
  | 'kagi'
  | 't3chat';

/**
 * BaseSidebarManager manages the zero-footprint floating Shadow DOM host (`#mcp-sidebar-shadow-host`)
 * that keeps `<Sidebar />` (Draggable Floating Orb + Compact Floating Panel) mounted cleanly without
 * blocking pointer events or squeezing host page layouts.
 */
export abstract class BaseSidebarManager {
  protected container: HTMLDivElement | null = null;
  protected root: ReturnType<typeof createRoot> | null = null;
  protected _isVisible: boolean = false;
  protected siteType: SiteType;
  protected shadowHost: HTMLDivElement | null = null;
  protected shadowRoot: ShadowRoot | null = null;
  protected _isPushContentMode: boolean = false;
  protected _hasRendered: boolean = false;
  private _isRouteSuspended = false;
  private _initializationPromise: Promise<void> | null = null;
  private _isInitialized = false;

  constructor(siteType: SiteType) {
    this.siteType = siteType;
  }

  /**
   * Apply zero-footprint floating container styles to the Shadow DOM host so it never covers
   * or blocks the underlying webpage while allowing fixed-position Orb/Panel children to overflow.
   */
  protected applyFloatingHostStyles(host: HTMLDivElement): void {
    host.style.position = 'fixed';
    host.style.top = '0';
    host.style.left = '0';
    host.style.right = '';
    host.style.width = '0';
    host.style.height = '0';
    host.style.overflow = 'visible';
    host.style.pointerEvents = 'none';
    host.style.zIndex = '2147483640';
    host.style.background = 'transparent';
    host.style.border = 'none';
    host.style.boxShadow = 'none';
    host.style.transform = '';
    host.style.transition = '';
  }

  /**
   * Get the Shadow DOM host element
   */
  public getShadowHost(): HTMLDivElement | null {
    return this.shadowHost;
  }

  /**
   * Apply theme class to the Shadow DOM host element
   */
  public applyThemeClass(theme: 'light' | 'dark' | 'system'): boolean {
    if (!this.shadowHost || !this.shadowRoot) {
      logMessage('[BaseSidebarManager] Cannot apply theme: Shadow host or root not found.');
      return false;
    }

    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    this.shadowHost.classList.remove('light', 'dark');

    if (theme === 'dark' || (theme === 'system' && prefersDark)) {
      this.shadowHost.classList.add('dark');
      applyDarkMode(this.shadowRoot);
      logMessage(`[BaseSidebarManager] Applied dark theme (Selected: ${theme}, System Prefers Dark: ${prefersDark})`);
    } else {
      this.shadowHost.classList.add('light');
      applyLightMode(this.shadowRoot);
      logMessage(`[BaseSidebarManager] Applied light theme (Selected: ${theme}, System Prefers Dark: ${prefersDark})`);
    }

    return true;
  }

  /**
   * In Floating Orb / Compact Panel mode, never squeeze `document.documentElement` or `document.body`.
   * Always clears any legacy push-mode styles/classes and keeps `_isPushContentMode = false`.
   */
  public setPushContentMode(_enabled: boolean, _sidebarWidth?: number, _isCollapsed?: boolean): void {
    this._isPushContentMode = false;
    this.removePushModeStyles();
  }

  /**
   * No-op in floating mode (kept for backward API compatibility).
   */
  public updatePushModeStyles(_width: number): void {
    // Floating panel never shifts host document layout.
  }

  /**
   * Remove all legacy push-mode styles from host document elements.
   */
  public removePushModeStyles(): void {
    if (typeof document === 'undefined') return;

    document.documentElement.style.removeProperty('--sidebar-width-mcp');
    document.documentElement.style.removeProperty('position');
    document.documentElement.style.removeProperty('margin-right');
    document.documentElement.style.removeProperty('width');
    document.documentElement.style.removeProperty('min-height');
    document.documentElement.style.removeProperty('box-sizing');
    document.documentElement.style.removeProperty('transform');
    document.documentElement.classList.remove('push-mode-enabled', 'sidebar-collapsed', 'push-mode-transform');

    if (document.body) {
      document.body.style.removeProperty('margin-right');
      document.body.style.removeProperty('padding-right');
      document.body.style.removeProperty('box-sizing');
      document.body.style.removeProperty('max-width');
    }
  }

  /**
   * Suspend the floating host completely for a route that must not show the Orb or Panel
   * (e.g., Gemini Usage) without touching persisted user preferences.
   */
  public suspendForRoute(): void {
    this._isRouteSuspended = true;

    if (this.shadowHost) {
      this.shadowHost.classList.remove('initialized', 'showing', 'hiding');
      this.shadowHost.style.transition = '';
      this.shadowHost.style.display = 'none';
      this.shadowHost.style.opacity = '0';
      this.shadowHost.style.transform = '';
    }

    this._isVisible = false;
    this.setPushContentMode(false);

    logMessage('[BaseSidebarManager] Sidebar suspended for current route');
  }

  /**
   * Lift route suspension so the Floating Orb / Panel can be restored.
   */
  public resumeFromRouteSuspension(): void {
    this._isRouteSuspended = false;
    if (this.shadowHost) {
      this.applyFloatingHostStyles(this.shadowHost);
      this.shadowHost.style.display = 'block';
      this.shadowHost.style.opacity = '1';
      this.shadowHost.classList.add('initialized');
    }
    logMessage('[BaseSidebarManager] Route suspension lifted');
  }

  /**
   * Whether the sidebar is suspended for the current route.
   */
  public isRouteSuspended(): boolean {
    return this._isRouteSuspended;
  }

  /**
   * Get current push content mode state (always false in floating mode).
   */
  public getPushContentMode(): boolean {
    return this._isPushContentMode;
  }

  /**
   * Get whether the Compact Floating Panel is currently expanded (`true`) or collapsed to the Orb (`false`).
   */
  public getIsVisible(): boolean {
    return this._isVisible;
  }

  /**
   * Initialize the zero-footprint floating Shadow DOM container and React root.
   */
  public async initialize(): Promise<void> {
    if (this._isInitialized) {
      logMessage('Sidebar manager already initialized.');
      return Promise.resolve();
    }

    if (this._initializationPromise) {
      logMessage('Sidebar initialization already in progress, waiting...');
      return this._initializationPromise;
    }

    logMessage('Starting sidebar manager initialization...');
    this._initializationPromise = new Promise<void>(async (resolve, reject) => {
      try {
        if (!document.body) {
          logMessage('[BaseSidebarManager] Document body not ready, waiting briefly...');
          await new Promise<void>(bodyResolve => {
            const checkBody = () => {
              if (document.body) {
                bodyResolve();
              } else if (document.readyState === 'complete' || document.readyState === 'interactive') {
                if (!document.body) {
                  document.body = document.createElement('body');
                  logMessage('[BaseSidebarManager] Created minimal document body');
                }
                bodyResolve();
              } else {
                setTimeout(checkBody, 10);
              }
            };
            checkBody();
          });
        }

        // Remove any stale host left over before creating a clean zero-footprint host
        this.shadowHost = document.createElement('div');
        this.shadowHost.id = 'mcp-sidebar-shadow-host';
        this.applyFloatingHostStyles(this.shadowHost);
        this.shadowHost.style.display = this._isRouteSuspended ? 'none' : 'block';
        this.shadowHost.style.opacity = this._isRouteSuspended ? '0' : '1';
        if (!this._isRouteSuspended) {
          this.shadowHost.classList.add('initialized');
        }
        this.shadowHost.setAttribute('data-shadow-host', 'true');
        this.shadowHost.setAttribute('data-initial-minimized', 'false');

        document.body.appendChild(this.shadowHost);

        this.shadowRoot = this.shadowHost.attachShadow({ mode: 'open' });

        this.container = document.createElement('div');
        this.container.id = 'sidebar-container';
        this.container.style.pointerEvents = 'none';
        this.container.style.width = '0';
        this.container.style.height = '0';
        this.container.style.overflow = 'visible';
        this.shadowRoot.appendChild(this.container);

        try {
          await injectTailwindToShadowDom(this.shadowRoot);
          logMessage('[BaseSidebarManager] CSS injection successful');
        } catch (cssError) {
          logMessage(
            `[BaseSidebarManager] CSS injection failed but continuing: ${cssError instanceof Error ? cssError.message : String(cssError)}`,
          );
        }

        this.root = createRoot(this.container);
        logMessage('Sidebar manager initialized with zero-footprint Shadow DOM host.');

        try {
          this.applyThemeClass('system');
        } catch (themeError) {
          logMessage(
            `[BaseSidebarManager] Theme application failed: ${themeError instanceof Error ? themeError.message : String(themeError)}`,
          );
        }

        // Clear any legacy push-mode styles from previous versions
        this.setPushContentMode(false);

        this._isInitialized = true;
        resolve();
      } catch (error) {
        console.error('Error initializing Sidebar manager with Shadow DOM:', error);
        logMessage(
          `Error initializing Sidebar manager with Shadow DOM: ${error instanceof Error ? error.message : String(error)}`,
        );
        this._isInitialized = false;
        this.destroy();
        reject(error);
      } finally {
        this._initializationPromise = null;
      }
    });

    return this._initializationPromise;
  }

  /**
   * Ensure the zero-footprint host and `<Sidebar />` are mounted in collapsed (Floating Orb only) state.
   */
  public async mountCollapsed(): Promise<void> {
    if (this._isRouteSuspended) {
      this._isVisible = false;
      return;
    }

    try {
      await this.initialize();
    } catch {
      this._isVisible = false;
      return;
    }

    if (this._isRouteSuspended || !this.shadowHost || !this.root) {
      this._isVisible = false;
      return;
    }

    this.applyFloatingHostStyles(this.shadowHost);
    this.shadowHost.style.display = 'block';
    this.shadowHost.style.opacity = '1';
    this.shadowHost.classList.add('initialized');
    this.shadowHost.classList.remove('showing', 'hiding');

    this._isVisible = false;
    this.setPushContentMode(false);
    if (useUIStore.getState().sidebar.isVisible) {
      useUIStore.getState().setSidebarVisibility(false, 'floating-panel-close');
    }

    if (!this._hasRendered) {
      this.render();
    }

    logMessage('[BaseSidebarManager] Mounted Floating Orb in collapsed state');
  }

  /**
   * Open the Compact Floating Panel while keeping the zero-footprint floating host mounted.
   */
  public async show(): Promise<void> {
    if (this._isRouteSuspended) {
      logMessage('[BaseSidebarManager] Show ignored: sidebar suspended for current route');
      this._isVisible = false;
      return;
    }

    this._isVisible = true;
    logMessage('[BaseSidebarManager] Show requested, opening Floating Panel');

    try {
      await this.initialize();
    } catch {
      logMessage('Initialization failed during show(), cannot proceed.');
      this._isVisible = false;
      return;
    }

    if (this._isRouteSuspended) {
      logMessage('[BaseSidebarManager] Show aborted after initialization: suspended for current route');
      this._isVisible = false;
      return;
    }

    if (!this.shadowHost || !this.root) {
      logMessage('Sidebar cannot be shown: Still not initialized or host/root missing after attempt.');
      this._isVisible = false;
      return;
    }

    this.applyFloatingHostStyles(this.shadowHost);
    this.shadowHost.style.display = 'block';
    this.shadowHost.style.opacity = '1';
    this.shadowHost.classList.add('initialized');
    this.shadowHost.classList.remove('showing', 'hiding');

    this.setPushContentMode(false);
    if (!useUIStore.getState().sidebar.isVisible) {
      useUIStore.getState().setSidebarVisibility(true, 'floating-panel-open');
    }

    if (!this._hasRendered) {
      this.render();
    }

    logMessage('[BaseSidebarManager] Floating Panel opened');
  }

  /**
   * Collapse the Floating Panel back to the Draggable Floating Orb while keeping
   * `#mcp-sidebar-shadow-host` mounted (`display: block; opacity: 1`).
   */
  public hide(): void {
    logMessage('[BaseSidebarManager] Collapsing Floating Panel to Orb.');

    this._isVisible = false;
    this.setPushContentMode(false);

    if (this.shadowHost && !this._isRouteSuspended) {
      this.applyFloatingHostStyles(this.shadowHost);
      this.shadowHost.style.display = 'block';
      this.shadowHost.style.opacity = '1';
      this.shadowHost.classList.add('initialized');
      this.shadowHost.classList.remove('showing', 'hiding');
    }

    if (useUIStore.getState().sidebar.isVisible) {
      useUIStore.getState().setSidebarVisibility(false, 'floating-panel-close');
    }
    logMessage('[BaseSidebarManager] Floating Panel collapsed (Orb remains visible)');
  }

  /**
   * Toggle the Floating Panel open/closed.
   */
  public toggle(): void {
    if (this._isVisible || useUIStore.getState().sidebar.isVisible) {
      this.hide();
    } else {
      void this.show();
    }
  }

  /**
   * Render `<Sidebar />` into the Shadow DOM container.
   */
  protected render(): void {
    if (!this.root || !this.container) {
      logMessage('Cannot render: Root or container not available.');
      return;
    }

    try {
      const sidebarContent = this.createSidebarContent();
      if (!sidebarContent) {
        logMessage('createSidebarContent returned null or undefined.');
        this.root.render(null);
      } else {
        logMessage('Rendering sidebar content into floating shadow container.');
        this.root.render(sidebarContent);
        this._hasRendered = true;
      }
    } catch (error) {
      console.error('Error during React render:', error);
      logMessage(`Error during React render: ${error instanceof Error ? error.message : String(error)}`);
      this.root.render(
        React.createElement('div', { style: { color: 'red', padding: '10px', pointerEvents: 'auto' } }, 'Error rendering sidebar content.'),
      );
    }
  }

  protected abstract createSidebarContent(): React.ReactNode;

  /**
   * Destroy the sidebar manager and remove `#mcp-sidebar-shadow-host` from the DOM.
   */
  public destroy(): void {
    window.removeEventListener('mcpToolsUpdated', this.handleToolsUpdated);

    this.removePushModeStyles();

    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }

    if (this.root) {
      try {
        this.root.unmount();
      } catch (error) {
        console.error('Error unmounting React root:', error);
      }
      this.root = null;
    }

    if (this.shadowHost && this.shadowHost.parentNode) {
      try {
        this.shadowHost.parentNode.removeChild(this.shadowHost);
      } catch (error) {
        console.error('Error removing shadow host from DOM:', error);
      }
    }

    this.shadowHost = null;
    this.shadowRoot = null;
    this.container = null;
    this._isVisible = false;
    this._isInitialized = false;
    this._hasRendered = false;

    logMessage('Sidebar manager destroyed');
  }

  protected handleToolsUpdated = (): void => {
    if (this._isVisible) {
      logMessage('[BaseSidebarManager] Tools updated - letting React components handle updates');
    }
  };

  protected refreshInterval: NodeJS.Timeout | null = null;

  public abstract refreshContent(): void;
  public abstract showWithToolOutputs(): void;
}
