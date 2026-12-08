import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { devtools } from 'zustand/middleware'; // persist is now imported with createJSONStorage
import { eventBus } from '../events';
import type {
  AutomationProfile,
  UserPreferences,
  SidebarState,
  Notification,
  GlobalSettings,
} from '../types/stores';
import type { RemoteNotification, NotificationAction } from './config.store';
import { useAppStore, type AppState } from './app.store'; // Assuming AppState includes theme
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../utils/telemetry';
import { saveCustomInstructionsToChromeStorage, writeCustomInstructionsFilteredPageBlob } from './customInstructionsStorage';


const logger = createLogger('useUIStore');

export const AUTOMATION_PROFILE_STORAGE_KEY = 'mcp_automation_profile';

export type { AutomationProfile };

export interface AutomationProfilePreset {
  autoExecuteDelay: number;
  autoInsertDelay: number;
  autoSubmitDelay: number;
}

export const AUTOMATION_PROFILE_PRESETS: Record<AutomationProfile, AutomationProfilePreset> = {
  hyper: { autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 },
  turbo: { autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 },
  balanced: { autoExecuteDelay: 0.3, autoInsertDelay: 0.2, autoSubmitDelay: 0.5 },
  careful: { autoExecuteDelay: 2, autoInsertDelay: 2, autoSubmitDelay: 2 },
};

export function isAutomationProfile(value: unknown): value is AutomationProfile {
  return value === 'hyper' || value === 'turbo' || value === 'balanced' || value === 'careful';
}

export function normalizeAutomationProfile(value: unknown): AutomationProfile {
  return isAutomationProfile(value) ? value : 'hyper';
}

function getBrowserApi(): any {
  return (globalThis as any).browser ?? (globalThis as any).chrome;
}

let localProfileWriteRevision = 0;

function persistAutomationProfileToStorage(profile: AutomationProfile): void {
  localProfileWriteRevision += 1;
  try {
    const browserApi = getBrowserApi();
    if (!browserApi?.storage?.local?.set) return;
    const maybePromise = browserApi.storage.local.set({ [AUTOMATION_PROFILE_STORAGE_KEY]: profile });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => undefined);
    }
  } catch {
    // ignore invalidated extension context
  }
}

export interface UIState {
  sidebar: SidebarState;
  preferences: UserPreferences;
  notifications: Notification[];
  activeModal: string | null; // e.g., 'settingsModal', 'confirmActionModal'
  isLoading: boolean; // Global UI loading state
  theme: GlobalSettings['theme']; // Centralized theme management
  mcpEnabled: boolean; // Separate MCP toggle state that persists across page refreshes

  // Actions
  toggleSidebar: (reason?: string) => void;
  toggleMinimize: (reason?: string) => void;
  resizeSidebar: (width: number) => void;
  setSidebarVisibility: (visible: boolean, reason?: string) => void;
  updatePreferences: (prefs: Partial<UserPreferences>) => void;
  addNotification: (notification: Omit<Notification, 'id' | 'timestamp'>) => string; // Returns notification ID
  addRemoteNotification: (notification: RemoteNotification) => string; // Enhanced remote notification support
  removeNotification: (id: string) => void;
  dismissNotification: (id: string, reason?: string) => void;
  clearNotifications: () => void;
  openModal: (modalName: string) => void;
  closeModal: () => void;
  setGlobalLoading: (loading: boolean) => void;
  setTheme: (theme: GlobalSettings['theme']) => void;
  setMCPEnabled: (enabled: boolean, reason?: string) => void; // Action to control MCP state
}

const initialSidebarState: SidebarState = {
  isVisible: true, // Default to visible for first-time users; persisted value will override for returning users
  isMinimized: false,
  position: 'left',
  width: 320, // Default width from app.store, could be synced or independent
};

// Synchronous localStorage adapter (SidebarManager reads the blob directly),
// but writes never persist the two custom-instruction fields. While an origin
// still holds the pre-chrome legacy copy, those old values are kept in place
// until chrome.storage.local is confirmed authoritative.
const customInstructionsSafePageStorage = {
  getItem: (name: string) => localStorage.getItem(name),
  setItem: (name: string, value: string) => writeCustomInstructionsFilteredPageBlob(localStorage, name, value),
  removeItem: (name: string) => localStorage.removeItem(name),
};

export const initialUserPreferences: UserPreferences = {
  autoSubmit: false,
  autoInsert: false,   // New automation field
  autoExecute: false,  // New automation field
  notifications: true,
  theme: 'system', // Default theme
  language: (typeof navigator !== 'undefined' && navigator.language) || 'en-US',
  isPushMode: false,
  sidebarWidth: 320,
  isMinimized: false,
  customInstructions: '',
  customInstructionsEnabled: false,
  promptMode: 'compact', // Default to the token-efficient compact generator
  autoDiscovery: true,   // Auto-run discovery meta-tools even when autoExecute is off
  useRtkWithWebCodex: false, // Opt-in: add RTK guidance for WebCodex projects
  automationProfile: 'hyper',
  autoInsertDelay: 0,  // Default delay in seconds (Hyper)
  autoExecuteDelay: 0, // Default delay in seconds (Hyper)
  autoSubmitDelay: 0,  // Default delay in seconds (Hyper)
};

const initialState: Omit<UIState, 'toggleSidebar' | 'toggleMinimize' | 'resizeSidebar' | 'setSidebarVisibility' | 'updatePreferences' | 'addNotification' | 'addRemoteNotification' | 'removeNotification' | 'dismissNotification' | 'clearNotifications' | 'openModal' | 'closeModal' | 'setGlobalLoading' | 'setTheme' | 'setMCPEnabled'> = {
  sidebar: initialSidebarState,
  preferences: initialUserPreferences,
  notifications: [],
  activeModal: null,
  isLoading: false,
  theme: initialUserPreferences.theme,
  mcpEnabled: true, // Default to enabled - user must explicitly disable MCP
};

export const useUIStore = create<UIState>()(
  devtools(
    persist(
      (set, get) => ({
        ...initialState,

        toggleSidebar: (reason?: string) => {
          const newVisibility = !get().sidebar.isVisible;
          set(state => ({ sidebar: { ...state.sidebar, isVisible: newVisibility } }));
          logger.debug(`Sidebar toggled to ${newVisibility ? 'visible' : 'hidden'}. Reason: ${reason || 'user action'}`);
          eventBus.emit('ui:sidebar-toggle', { visible: newVisibility, reason: reason || 'user action' });
        },

        toggleMinimize: (reason?: string) => {
          const newMinimized = !get().sidebar.isMinimized;
          set(state => ({ 
            sidebar: { ...state.sidebar, isMinimized: newMinimized },
            preferences: { ...state.preferences, isMinimized: newMinimized }
          }));
          logger.debug(`Sidebar ${newMinimized ? 'minimized' : 'expanded'}. Reason: ${reason || 'user action'}`);
          eventBus.emit('ui:sidebar-minimize', { minimized: newMinimized, reason: reason || 'user action' });
        },

        resizeSidebar: (width: number) => {
          set(state => ({ sidebar: { ...state.sidebar, width } }));
          logger.debug(`Sidebar resized to: ${width}px`);
          eventBus.emit('ui:sidebar-resize', { width });
        },

        setSidebarVisibility: (visible: boolean, reason?: string) => {
          set(state => ({ sidebar: { ...state.sidebar, isVisible: visible } }));
          logger.debug(`Sidebar visibility set to ${visible}. Reason: ${reason || 'programmatic'}`);
          // Usage statistics: the user opened the sidebar from the MCP popover.
          if (visible && reason?.startsWith('mcp-popover-toggle')) {
            telemetry('sidebar');
          }
          eventBus.emit('ui:sidebar-toggle', { visible, reason: reason || 'programmatic' });
        },

        updatePreferences: (prefs: Partial<UserPreferences>) => {
          const oldPrefs = get().preferences;
          let effectivePrefs: Partial<UserPreferences> = prefs;
          const profileUpdate =
            prefs.automationProfile !== undefined && isAutomationProfile(prefs.automationProfile)
              ? prefs.automationProfile
              : null;
          if (profileUpdate) {
            effectivePrefs = {
              ...AUTOMATION_PROFILE_PRESETS[profileUpdate],
              ...prefs,
              automationProfile: profileUpdate,
            };
          }
          const newPrefs = { ...oldPrefs, ...effectivePrefs };
          set({ preferences: newPrefs });
          logger.debug('[UIStore] Preferences updated:', newPrefs);
          eventBus.emit('ui:preferences-updated', { preferences: newPrefs });

          if (profileUpdate) {
            persistAutomationProfileToStorage(profileUpdate);
          }

          // Mirror custom instructions into chrome.storage.local so they are shared
          // across chat sites. localWriteRevision inside the helper ensures an
          // in-flight startup hydration read cannot clobber this newer value.
          const customInstructionsChanged =
            newPrefs.customInstructions !== oldPrefs.customInstructions ||
            newPrefs.customInstructionsEnabled !== oldPrefs.customInstructionsEnabled;
          if (customInstructionsChanged) {
            void saveCustomInstructionsToChromeStorage({
              customInstructions: newPrefs.customInstructions,
              customInstructionsEnabled: newPrefs.customInstructionsEnabled,
            });
          }

          // If theme is part of preferences and changes, also update the global theme
          if (prefs.theme && prefs.theme !== oldPrefs.theme) {
            get().setTheme(prefs.theme);
          }
        },

        addNotification: (notificationData: Omit<Notification, 'id' | 'timestamp'>): string => {
          const newNotification: Notification = {
            ...notificationData,
            id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            timestamp: Date.now(),
          };
          set(state => ({ notifications: [...state.notifications, newNotification] }));
          logger.debug('[UIStore] Notification added:', newNotification);
          eventBus.emit('ui:notification-added', { notification: newNotification });
          return newNotification.id;
        },

        addRemoteNotification: (notification: RemoteNotification): string => {
          // Import config store to check notification limits
          const { useConfigStore } = require('./config.store');
          const configStore = useConfigStore.getState();
          
          // Check if notifications are enabled
          if (!configStore.notificationConfig.enabled) {
            logger.debug('[UIStore] Remote notifications disabled, ignoring:', notification.id);
            return '';
          }
          
          // Check frequency limits
          const today = new Date().toDateString();
          const todayNotifications = get().notifications.filter(n => 
            new Date(n.timestamp).toDateString() === today &&
            (n as any).source === 'remote'
          ).length;
          
          if (todayNotifications >= configStore.notificationConfig.maxPerDay) {
            logger.debug('[UIStore] Daily notification limit reached, ignoring:', notification.id);
            eventBus.emit('notification:frequency-limited', {
              notificationId: notification.id,
              reason: 'Daily limit exceeded'
            });
            return '';
          }
          
          // Create enhanced notification
          const newNotification: Notification & { 
            source: 'remote'; 
            campaignId?: string; 
            actions?: NotificationAction[]; 
            priority?: number;
          } = {
            id: notification.id || `remote_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            type: notification.type,
            title: notification.title,
            message: notification.message,
            duration: notification.duration,
            timestamp: Date.now(),
            source: 'remote',
            campaignId: notification.campaignId,
            actions: notification.actions,
            priority: notification.priority || 1
          };
          
          // Add to notifications list, sorting by priority
          set(state => ({ 
            notifications: [...state.notifications, newNotification]
              .sort((a, b) => ((b as any).priority || 1) - ((a as any).priority || 1))
          }));
          
          // Mark as shown in config store
          configStore.markNotificationShown(newNotification.id);
          configStore.addNotificationToHistory(newNotification.id);
          
          // Emit events
          eventBus.emit('ui:notification-added', { notification: newNotification });
          eventBus.emit('notification:shown', {
            notificationId: newNotification.id,
            source: 'remote',
            timestamp: Date.now()
          });
          
          logger.debug('[UIStore] Remote notification added:', newNotification);
          return newNotification.id;
        },

        removeNotification: (id: string) => {
          set(state => ({ notifications: state.notifications.filter(n => n.id !== id) }));
          logger.debug(`Notification removed: ${id}`);
          eventBus.emit('ui:notification-removed', { id });
        },

        dismissNotification: (id: string, reason?: string) => {
          const notification = get().notifications.find(n => n.id === id);
          if (notification) {
            // Track dismissal for remote notifications
            if ((notification as any).source === 'remote') {
              eventBus.emit('notification:dismissed', {
                notificationId: id,
                reason: reason || 'user_dismissed',
                timestamp: Date.now()
              });
            }
          }
          
          // Remove the notification
          get().removeNotification(id);
        },

        clearNotifications: () => {
          get().notifications.forEach(n => eventBus.emit('ui:notification-removed', { id: n.id }));
          set({ notifications: [] });
          logger.debug('[UIStore] All notifications cleared.');
        },

        openModal: (modalName: string) => {
          set({ activeModal: modalName });
          logger.debug(`Modal opened: ${modalName}`);
        },

        closeModal: () => {
          logger.debug(`Modal closed: ${get().activeModal}`);
          set({ activeModal: null });
        },

        setGlobalLoading: (loading: boolean) => {
          set({ isLoading: loading });
          logger.debug(`Global loading state: ${loading}`);
        },

        setTheme: (theme: GlobalSettings['theme']) => {
          set({ theme });
          logger.debug(`Theme changed to: ${theme}`);
          eventBus.emit('ui:theme-changed', { theme });
          // Also update preferences if they should be kept in sync
          if (get().preferences.theme !== theme) {
             set(state => ({ preferences: { ...state.preferences, theme }}));
             eventBus.emit('ui:preferences-updated', { preferences: get().preferences });
          }
        },

        setMCPEnabled: (enabled: boolean, reason?: string) => {
          const previousState = get().mcpEnabled;
          set({ mcpEnabled: enabled });

          logger.debug(`MCP toggle set to ${enabled}. Reason: ${reason || 'user action'}`);

          // When disabling MCP, hide sidebar (but don't change visibility state when enabling)
          // This allows sidebar visibility to be controlled independently when MCP is on
          if (enabled !== previousState && !enabled) {
            // MCP disabled - force hide sidebar
            get().setSidebarVisibility(false, reason || 'mcp-toggle');
          }
          // Note: When enabling MCP, we DON'T automatically show sidebar
          // The sidebar will check mcpEnabled and isVisible separately on initialization

          // Emit event for components that need to react to MCP state changes
          eventBus.emit('ui:mcp-toggle', { enabled, reason: reason || 'user action', previousState });
        },
      }),
      {
        name: 'mcp-super-assistant-ui-store',
        storage: createJSONStorage(() => customInstructionsSafePageStorage),
        partialize: (state) => {
          // Custom instructions are persisted only in chrome.storage.local.
          // Omitting them here is defense in depth; the storage adapter also
          // strips them and preserves a pre-chrome legacy copy until cleanup.
          const {
            customInstructions: _customInstructions,
            customInstructionsEnabled: _customInstructionsEnabled,
            ...persistedPreferences
          } = state.preferences;

          return {
            // Persist sidebar state and user preferences
            sidebar: {
              width: state.sidebar.width,
              position: state.sidebar.position,
              isVisible: state.sidebar.isVisible,
              isMinimized: state.sidebar.isMinimized,
            },
            preferences: persistedPreferences,
            theme: state.theme, // Persist theme
            mcpEnabled: state.mcpEnabled, // Persist MCP toggle state across page refreshes
          };
        },
        // Deep-merge preferences so newly-added keys (e.g. promptMode, autoDiscovery)
        // fall back to their defaults for users whose persisted blob predates them.
        // Zustand's default merge is shallow and would replace the whole preferences
        // object, dropping any key the persisted blob doesn't contain.
        merge: (persisted, current) => {
          const p = (persisted ?? {}) as Partial<UIState>;
          const persistedPrefs = p.preferences ?? ({} as Partial<UserPreferences>);
          const hasStoredProfile = isAutomationProfile(persistedPrefs.automationProfile);
          const isLegacyDefaultDelays =
            !hasStoredProfile &&
            persistedPrefs.autoInsertDelay === 2 &&
            persistedPrefs.autoExecuteDelay === 2 &&
            persistedPrefs.autoSubmitDelay === 2;
          const mergedPrefs: UserPreferences = {
            ...current.preferences,
            ...persistedPrefs,
            ...(isLegacyDefaultDelays
              ? {
                  automationProfile: 'hyper' as AutomationProfile,
                  ...AUTOMATION_PROFILE_PRESETS.hyper,
                }
              : {
                  automationProfile: hasStoredProfile
                    ? persistedPrefs.automationProfile
                    : current.preferences.automationProfile ?? 'hyper',
                }),
          };
          return {
            ...current,
            ...p,
            preferences: mergedPrefs,
          };
        },
      }
    ),
    { name: 'UIStore', store: 'ui' }
  )
);

// Sync theme from app.store's globalSettings if it changes there
// This creates a two-way sync if app.store also updates its globalSettings.theme from ui.store.preferences.theme
// Ensure this logic is robust or handled by a single source of truth for theme.
useAppStore.subscribe(
  (state: AppState, prevState: AppState) => {
    const newTheme = state.globalSettings.theme;
    const oldTheme = prevState.globalSettings.theme;
    if (newTheme && newTheme !== oldTheme) {
      // Check against current UIStore theme to prevent loops and unnecessary updates
      if (newTheme !== useUIStore.getState().theme) { 
        logger.debug('[UIStore] Theme changed in AppStore, syncing to UIStore:', newTheme);
        useUIStore.getState().setTheme(newTheme); // Use the existing setTheme action
        // The setTheme action itself emits 'ui:theme-changed', so no need to emit here again.
      }
    }
    if (state.globalSettings.sidebarWidth !== prevState.globalSettings.sidebarWidth) {
      if (useUIStore.getState().sidebar.width !== state.globalSettings.sidebarWidth) {
        logger.debug('[UIStore] Syncing sidebar width from AppStore globalSettings:', state.globalSettings.sidebarWidth);
        useUIStore.getState().resizeSidebar(state.globalSettings.sidebarWidth);
      }
    }
  }
);

// Consider calling unSubAppStore on cleanup if the content script can be unloaded/reloaded.

function applyExternalAutomationProfile(profile: AutomationProfile): void {
  const current = useUIStore.getState().preferences;
  const preset = AUTOMATION_PROFILE_PRESETS[profile];
  if (
    current.automationProfile === profile &&
    current.autoExecuteDelay === preset.autoExecuteDelay &&
    current.autoInsertDelay === preset.autoInsertDelay &&
    current.autoSubmitDelay === preset.autoSubmitDelay
  ) {
    return;
  }

  const nextPreferences: UserPreferences = {
    ...current,
    automationProfile: profile,
    autoExecuteDelay: preset.autoExecuteDelay,
    autoInsertDelay: preset.autoInsertDelay,
    autoSubmitDelay: preset.autoSubmitDelay,
  };

  useUIStore.setState({ preferences: nextPreferences });
  logger.debug('[UIStore] Applied automation profile from extension storage:', profile);
  eventBus.emit('ui:preferences-updated', { preferences: nextPreferences });
}

let attachedProfileOnChanged: unknown = null;

/**
 * Hydrate `mcp_automation_profile` from extension storage and listen for external
 * updates triggered from the Dashboard or Popup. Safe to call in non-extension / test runtimes.
 */
export function initAutomationProfileSync(): void {
  try {
    const browserApi = getBrowserApi();
    if (!browserApi?.storage) return;

    const readRevision = localProfileWriteRevision;
    if (typeof browserApi.storage.local?.get === 'function') {
      const maybePromise = browserApi.storage.local.get(AUTOMATION_PROFILE_STORAGE_KEY);
      if (maybePromise && typeof maybePromise.then === 'function') {
        void maybePromise
          .then((result: Record<string, unknown> | undefined) => {
            if (readRevision !== localProfileWriteRevision) return;
            const stored = result?.[AUTOMATION_PROFILE_STORAGE_KEY];
            if (isAutomationProfile(stored)) {
              applyExternalAutomationProfile(stored);
            }
          })
          .catch(() => undefined);
      }
    }

    const onChanged = browserApi.storage.onChanged;
    if (onChanged && typeof onChanged.addListener === 'function' && attachedProfileOnChanged !== onChanged) {
      attachedProfileOnChanged = onChanged;
      onChanged.addListener(
        (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => {
          if (areaName !== 'local') return;
          const change = changes?.[AUTOMATION_PROFILE_STORAGE_KEY];
          if (!change) return;
          if (isAutomationProfile(change.newValue)) {
            applyExternalAutomationProfile(change.newValue);
          }
        },
      );
    }
  } catch {
    // ignore invalidated extension context
  }
}

initAutomationProfileSync();
