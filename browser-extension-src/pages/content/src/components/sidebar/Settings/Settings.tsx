import React from 'react';
import { useI18n, type LanguagePreference } from '@extension/shared';
import { browserBridgeStorage, type BrowserBridgeSettings } from '@extension/storage';
import { useTheme, useUserPreferences, useServerConfig } from '@src/hooks';
import { useMcpCommunication } from '@src/hooks/useMcpCommunication';
import { Button } from '../ui';
import { AutomationService } from '@src/services/automation.service';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';
import type { ConnectionType } from '@src/types/stores';
import {
  SIDEBAR_DISPLAY_MODE_KEY,
  getSidebarDisplayMode,
  setSidebarDisplayMode,
  type SidebarDisplayMode,
} from '@src/plugins/sidebar.plugin';

const logger = createLogger('Settings');

const FLOATING_ORB_POS_KEY = 'mcp_floating_orb_pos';
const AUTO_INJECT_FIRST_TURN_KEY = 'mcp_auto_inject_first_turn';
const AUTO_LAUNCH_VSCODE_KEY = 'mcp_auto_launch_vscode';

const DEFAULT_DELAYS = {
  autoInsertDelay: 2,
  autoSubmitDelay: 2,
  autoExecuteDelay: 2,
} as const;

const sectionLabelClass = 'text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500';
const delayInputClass =
  'h-7 w-16 text-xs text-right tabular-nums rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500';

const Settings: React.FC = () => {
  const { preferences, updatePreferences } = useUserPreferences();
  const { theme, setTheme } = useTheme();
  const { config: serverConfig, setConfig: setServerConfig } = useServerConfig();
  const communication = useMcpCommunication();
  const { t, preference, setLanguage } = useI18n();

  const [displayMode, setDisplayModeState] = React.useState<SidebarDisplayMode>('on-click');
  const [orbResetFeedback, setOrbResetFeedback] = React.useState(false);
  const [autoInjectFirstTurn, setAutoInjectFirstTurn] = React.useState<boolean>(true);
  const [autoLaunchVsCode, setAutoLaunchVsCode] = React.useState<boolean>(false);
  const [hasAllUrlsAccess, setHasAllUrlsAccess] = React.useState<boolean | null>(null);
  const [browserBridgeSettings, setBrowserBridgeSettings] = React.useState<BrowserBridgeSettings | null>(null);
  const [isUnlockingBrowser, setIsUnlockingBrowser] = React.useState(false);

  const [serverUri, setServerUri] = React.useState<string>(serverConfig.uri || 'http://localhost:3006/sse');
  const [connectionType, setConnectionType] = React.useState<ConnectionType>(serverConfig.connectionType || 'sse');
  const [isEditingServer, setIsEditingServer] = React.useState(false);
  const [isSavingServer, setIsSavingServer] = React.useState(false);
  const [serverSaveNote, setServerSaveNote] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (isEditingServer) return;
    if (serverConfig.uri) setServerUri(serverConfig.uri);
    if (serverConfig.connectionType) setConnectionType(serverConfig.connectionType);
  }, [serverConfig.uri, serverConfig.connectionType, isEditingServer]);

  React.useEffect(() => {
    let mounted = true;
    void getSidebarDisplayMode().then(mode => {
      if (mounted) setDisplayModeState(mode);
    });

    const loadQuickAutomationFlags = async () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          const result = await chrome.storage.local.get([AUTO_INJECT_FIRST_TURN_KEY, AUTO_LAUNCH_VSCODE_KEY]);
          if (mounted) {
            setAutoInjectFirstTurn(result?.[AUTO_INJECT_FIRST_TURN_KEY] !== false);
            setAutoLaunchVsCode(result?.[AUTO_LAUNCH_VSCODE_KEY] === true);
          }
        }
      } catch {
        // retain defaults (true / false)
      }
    };
    void loadQuickAutomationFlags();

    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      const handleStorageChanged = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
      ) => {
        if (areaName !== 'local') return;
        if (changes[SIDEBAR_DISPLAY_MODE_KEY]) {
          const nextMode: SidebarDisplayMode =
            changes[SIDEBAR_DISPLAY_MODE_KEY].newValue === 'always' ? 'always' : 'on-click';
          setDisplayModeState(nextMode);
        }
        if (changes[AUTO_INJECT_FIRST_TURN_KEY]) {
          setAutoInjectFirstTurn(changes[AUTO_INJECT_FIRST_TURN_KEY].newValue !== false);
        }
        if (changes[AUTO_LAUNCH_VSCODE_KEY]) {
          setAutoLaunchVsCode(changes[AUTO_LAUNCH_VSCODE_KEY].newValue === true);
        }
      };
      chrome.storage.onChanged.addListener(handleStorageChanged);
      return () => {
        mounted = false;
        try {
          chrome.storage.onChanged.removeListener(handleStorageChanged);
        } catch {
          // ignore invalidated context
        }
      };
    }

    return () => {
      mounted = false;
    };
  }, []);

  React.useEffect(() => {
    let mounted = true;

    const refreshBrowserAccess = async () => {
      try {
        const cfg = await browserBridgeStorage.get();
        if (mounted) setBrowserBridgeSettings(cfg);
      } catch {
        // ignore storage errors
      }
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
          const res = await chrome.runtime.sendMessage({ type: 'browser-bridge:list-tabs' });
          if (mounted && typeof res?.hasAllUrls === 'boolean') {
            setHasAllUrlsAccess(res.hasAllUrls);
          }
        }
      } catch {
        // ignore invalidated context
      }
    };

    void refreshBrowserAccess();
    const unsubStorage = browserBridgeStorage.subscribe(() => {
      void refreshBrowserAccess();
    });
    const onWindowFocus = () => {
      void refreshBrowserAccess();
    };
    window.addEventListener('focus', onWindowFocus);

    return () => {
      mounted = false;
      unsubStorage();
      window.removeEventListener('focus', onWindowFocus);
    };
  }, []);

  const handleUnlockBrowserTools = async () => {
    setIsUnlockingBrowser(true);
    try {
      if (hasAllUrlsAccess === true) {
        await browserBridgeStorage.set(s => ({
          ...s,
          browserToolsEnabled: true,
          browserControlEnabled: true,
        }));
        if (communication.refreshTools) {
          await communication.refreshTools(true).catch(() => undefined);
        }
      } else if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        void chrome.runtime.sendMessage({ type: 'browser-bridge:request-access' });
      }
    } catch (error) {
      logger.error('[Settings] Failed to unlock browser tools:', error);
    } finally {
      setIsUnlockingBrowser(false);
    }
  };

  const handleToggleBrowserActions = async () => {
    if (hasAllUrlsAccess !== true) {
      await handleUnlockBrowserTools();
      return;
    }
    const next = !(browserBridgeSettings?.browserControlEnabled === true);
    try {
      await browserBridgeStorage.set(s => ({
        ...s,
        browserToolsEnabled: next ? true : s.browserToolsEnabled,
        browserControlEnabled: next,
      }));
      if (communication.refreshTools) {
        await communication.refreshTools(true).catch(() => undefined);
      }
    } catch (error) {
      logger.error('[Settings] Failed to toggle browserControlEnabled:', error);
    }
  };

  const handleToggleAutoInjectFirstTurn = () => {
    const next = !autoInjectFirstTurn;
    setAutoInjectFirstTurn(next);
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        void chrome.storage.local.set({ [AUTO_INJECT_FIRST_TURN_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_auto_inject_first_turn:', error);
    }
    logMessage(`[Settings] Auto-inject MCP on first turn set to: ${next}`);
  };

  const handleToggleAutoLaunchVsCode = () => {
    const next = !autoLaunchVsCode;
    setAutoLaunchVsCode(next);
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        void chrome.storage.local.set({ [AUTO_LAUNCH_VSCODE_KEY]: next });
      }
    } catch (error) {
      logger.error('[Settings] Failed to persist mcp_auto_launch_vscode:', error);
    }
    logMessage(`[Settings] Auto-launch VS Code on panel open set to: ${next}`);
  };

  const handleDisplayModeChange = (mode: SidebarDisplayMode) => {
    setDisplayModeState(mode);
    void setSidebarDisplayMode(mode);
    logMessage(`[Settings] Display mode set to: ${mode}`);
  };

  const handleResetOrbPosition = async () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.remove(FLOATING_ORB_POS_KEY);
      }
      window.dispatchEvent(new CustomEvent('mcp:reset-orb-position'));
      setOrbResetFeedback(true);
      setTimeout(() => setOrbResetFeedback(false), 1600);
      logMessage('[Settings] Floating Orb position reset');
    } catch (error) {
      logger.error('[Settings] Failed to reset floating orb position:', error);
    }
  };

  const handleSaveServer = async () => {
    if (!serverUri.trim()) return;
    setIsSavingServer(true);
    setServerSaveNote(null);
    try {
      const next = { uri: serverUri.trim(), connectionType };
      setServerConfig(next);
      setIsEditingServer(false);
      if (communication.updateServerConfig) {
        await communication.updateServerConfig(next);
      }
      const ok = communication.forceReconnect ? await communication.forceReconnect() : false;
      if (ok && communication.refreshTools) {
        await communication.refreshTools(true).catch(() => undefined);
      }
      setServerSaveNote(ok ? t('server.msgConnectedNew') : t('server.msgConnectNewFailed'));
    } catch (error) {
      setServerSaveNote(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingServer(false);
    }
  };

  const handleDelayChange = (type: 'autoInsert' | 'autoSubmit' | 'autoExecute', value: string) => {
    const delay = Math.max(0, parseInt(value) || 0);
    logger.debug(`${type} delay changed to: ${delay}`);

    updatePreferences({ [`${type}Delay`]: delay });

    try {
      const storedDelays = JSON.parse(localStorage.getItem('mcpDelaySettings') || '{}');
      localStorage.setItem(
        'mcpDelaySettings',
        JSON.stringify({
          ...storedDelays,
          [`${type}Delay`]: delay,
        }),
      );
    } catch (error) {
      logger.error('[Settings] Error storing delay settings:', error);
    }

    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  React.useEffect(() => {
    try {
      const storedDelays = JSON.parse(localStorage.getItem('mcpDelaySettings') || '{}');
      if (Object.keys(storedDelays).length === 0) {
        updatePreferences(DEFAULT_DELAYS);
        localStorage.setItem('mcpDelaySettings', JSON.stringify(DEFAULT_DELAYS));
      } else {
        updatePreferences(storedDelays);
      }
    } catch (error) {
      logger.error('[Settings] Error loading stored delay settings:', error);
      updatePreferences(DEFAULT_DELAYS);
      localStorage.setItem('mcpDelaySettings', JSON.stringify(DEFAULT_DELAYS));
    }
  }, [updatePreferences]);

  return (
    <div className="py-1 space-y-2.5">
      {/* Floating Orb & Display Mode */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{t('settings.layoutSection')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Chế độ hiển thị mặc định</div>
          <div className="sidebar-segment-group" role="radiogroup" aria-label="Display Mode">
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'on-click'}
              onClick={() => handleDisplayModeChange('on-click')}
              className={cn('sidebar-segment-btn', displayMode === 'on-click' && 'active')}>
              Icon nổi
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'always'}
              onClick={() => handleDisplayModeChange('always')}
              className={cn('sidebar-segment-btn', displayMode === 'always' && 'active')}>
              Luôn mở bảng
            </button>
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {displayMode === 'on-click'
              ? 'Icon nổi — gọn sạch, kéo thả tự do, bấm để mở bảng điều khiển.'
              : 'Luôn mở bảng điều khiển tự động khi truy cập trang AI.'}
          </p>
        </div>

        <button type="button" onClick={handleResetOrbPosition} className="sidebar-action-btn">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>{orbResetFeedback ? 'Đã đặt lại vị trí' : 'Đặt lại vị trí Icon nổi'}</span>
        </button>
      </div>

      {/* Quick Automation (First-turn MCP auto-inject & Auto-launch VS Code) */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>Tự động hóa nhanh</div>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Tự chèn MCP ở lượt chat đầu
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Tự động kèm hướng dẫn MCP khi gửi tin đầu tiên ở phiên chat mới.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoInjectFirstTurn}
            aria-label="Tự chèn MCP ở lượt chat đầu"
            onClick={handleToggleAutoInjectFirstTurn}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-switch-row pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Tự mở VS Code khi bấm mở bảng (lúc Disconnected)
            </div>
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Tự chạy VS Code và kết nối lại MCP khi mở Icon nổi lúc đang ngoại tuyến.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoLaunchVsCode}
            aria-label="Tự mở VS Code khi bấm mở bảng (lúc Disconnected)"
            onClick={handleToggleAutoLaunchVsCode}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Browser Tools Permissions (11 Browser Tools — 1-click unlock) */}
      <div className="sidebar-glass-card space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className={sectionLabelClass}>Quyền Trình duyệt (11 Browser Tools)</div>
          <span
            className={cn(
              'stats-chip',
              hasAllUrlsAccess && browserBridgeSettings?.browserToolsEnabled && browserBridgeSettings?.browserControlEnabled
                ? 'streaming'
                : 'muted',
            )}>
            {hasAllUrlsAccess === null
              ? 'Đang kiểm tra'
              : hasAllUrlsAccess &&
                  browserBridgeSettings?.browserToolsEnabled &&
                  browserBridgeSettings?.browserControlEnabled
                ? 'Đã mở khoá 11/11'
                : hasAllUrlsAccess
                  ? 'Chỉ đọc'
                  : 'Chưa cấp quyền'}
          </span>
        </div>

        <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
          Cho phép đọc nội dung tab, chụp ảnh tab (<code>browser_screenshot_tab</code>) và điều khiển tab trình duyệt.
        </p>

        <div className="sidebar-switch-row">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
              Cho phép thao tác tab (allowActions)
            </div>
            <p className="text-[10.5px] leading-snug text-slate-500 dark:text-slate-400">
              Mở / chuyển / tải lại / đóng tab từ AI.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(hasAllUrlsAccess && browserBridgeSettings?.browserControlEnabled)}
            aria-label="Cho phép thao tác tab"
            onClick={() => void handleToggleBrowserActions()}
            className="sidebar-switch">
            <span className="sidebar-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => void handleUnlockBrowserTools()}
          disabled={isUnlockingBrowser}
          className="sidebar-action-btn">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 9.9-1" />
          </svg>
          <span>
            {hasAllUrlsAccess &&
            browserBridgeSettings?.browserToolsEnabled &&
            browserBridgeSettings?.browserControlEnabled
              ? 'Đã cấp đầy đủ 11 Browser Tools'
              : hasAllUrlsAccess
                ? 'Bật toàn bộ 11 Browser Tools'
                : 'Mở cấp quyền Trình duyệt'}
          </span>
        </button>
      </div>

      {/* Server Connection / URI */}
      <div className="sidebar-glass-card space-y-2">
        <div className={sectionLabelClass}>{t('server.configTitle')}</div>
        <div className="grid grid-cols-3 gap-1.5">
          <select
            aria-label={t('server.connectionType')}
            value={connectionType}
            onChange={e => {
              setIsEditingServer(true);
              setConnectionType(e.target.value as ConnectionType);
            }}
            className="col-span-1 h-7 px-1.5 text-[11px] rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500">
            <option value="sse">SSE</option>
            <option value="websocket">WS</option>
            <option value="streamable-http">HTTP</option>
          </select>
          <input
            aria-label={t('server.serverUri')}
            type="text"
            value={serverUri}
            onChange={e => {
              setIsEditingServer(true);
              setServerUri(e.target.value);
            }}
            placeholder="http://localhost:3006/sse"
            className="col-span-2 h-7 px-2 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {serverSaveNote || 'Local MCP SSE Hub / Proxy'}
          </span>
          <Button
            variant="default"
            size="sm"
            onClick={handleSaveServer}
            disabled={isSavingServer}
            className="h-7 px-2.5 text-xs bg-indigo-600 hover:bg-indigo-700 text-white shrink-0">
            {isSavingServer ? t('server.connecting') : t('server.saveAndReconnect')}
          </Button>
        </div>
      </div>

      {/* Theme & Language */}
      <div className="sidebar-glass-card space-y-2.5">
        <div className={sectionLabelClass}>{t('language.section')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">{t('sidebar.toggleTheme')}</div>
          <div className="sidebar-segment-group cols-3" role="radiogroup" aria-label={t('sidebar.toggleTheme')}>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'light'}
              onClick={() => setTheme('light')}
              className={cn('sidebar-segment-btn', theme === 'light' && 'active')}>
              {t('sidebar.themeLight')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'dark'}
              onClick={() => setTheme('dark')}
              className={cn('sidebar-segment-btn', theme === 'dark' && 'active')}>
              {t('sidebar.themeDark')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'system'}
              onClick={() => setTheme('system')}
              className={cn('sidebar-segment-btn', theme === 'system' && 'active')}>
              {t('sidebar.themeSystem')}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-white/10">
          <div className="min-w-0">
            <label htmlFor="ui-language" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('language.label')}
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('language.hint')}</p>
          </div>
          <select
            id="ui-language"
            value={preference}
            onChange={e => setLanguage(e.target.value as LanguagePreference)}
            className="h-7 shrink-0 text-xs leading-normal rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 pl-2 pr-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500">
            <option value="auto">{t('language.auto')}</option>
            <option value="zh-CN">{t('language.zhCN')}</option>
            <option value="en">{t('language.en')}</option>
          </select>
        </div>
      </div>

      {/* Automation delays */}
      <div className="sidebar-glass-card space-y-2">
        <div className={sectionLabelClass}>{t('settings.delaysSection')}</div>

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <label htmlFor="auto-insert-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('settings.autoInsertLabel')}
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoInsertDesc')}</p>
          </div>
          <input
            id="auto-insert-delay"
            type="number"
            min="0"
            value={preferences.autoInsertDelay || 0}
            onChange={e => handleDelayChange('autoInsert', e.target.value)}
            className={delayInputClass}
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <label htmlFor="auto-submit-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('settings.autoSubmitLabel')}
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoSubmitDesc')}</p>
          </div>
          <input
            id="auto-submit-delay"
            type="number"
            min="0"
            value={preferences.autoSubmitDelay || 0}
            onChange={e => handleDelayChange('autoSubmit', e.target.value)}
            className={delayInputClass}
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <label htmlFor="auto-execute-delay" className="block text-xs font-medium text-slate-700 dark:text-slate-200">
              {t('settings.autoExecuteLabel')}
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('settings.autoExecuteDesc')}</p>
          </div>
          <input
            id="auto-execute-delay"
            type="number"
            min="0"
            value={preferences.autoExecuteDelay || 0}
            onChange={e => handleDelayChange('autoExecute', e.target.value)}
            className={delayInputClass}
          />
        </div>
      </div>

      {/* Developer (dev builds only) */}
      {process.env.NODE_ENV === 'development' && (
        <div className="sidebar-glass-card space-y-2">
          <div className={sectionLabelClass}>{t('settings.developerSection')}</div>
          <Button
            variant="outline"
            size="sm"
            className={cn(
              'w-full h-7 text-xs border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800',
            )}
            onClick={() => {
              const shadowHost = (window as any).activeSidebarManager?.getShadowHost();
              if (shadowHost && shadowHost.shadowRoot) {
                logMessage('Shadow DOM debug requested');
              } else {
                logMessage('Cannot debug: Shadow DOM not found');
              }
            }}>
            {t('settings.debugStyles')}
          </Button>
        </div>
      )}
    </div>
  );
};

export default Settings;
