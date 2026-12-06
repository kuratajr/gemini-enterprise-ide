import type { ConnectionType } from '../../../types/stores';
import SetupHelp from './SetupHelp';
import type React from 'react';
import { useState, useEffect, useCallback } from 'react';
import { useI18n, type MessageKey, type TranslationParams } from '@extension/shared';
import { useMcpCommunication } from '@src/hooks/useMcpCommunication';
import { useConnectionStatus, useServerConfig, useAvailableTools } from '../../../hooks';
import { useConnectionStore } from '../../../stores';
import { logMessage } from '@src/utils/helpers';
import { eventBus } from '@src/events/event-bus';
import { Icon, Button } from '../ui';
import { cn } from '@src/lib/utils';
import { Card, CardContent } from '@src/components/ui/card';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('ServerStatus');

export const AUTO_LAUNCH_VSCODE_KEY = 'mcp_auto_launch_vscode';

const pendingVsCodeReconnectTimers = new Set<ReturnType<typeof setTimeout>>();

/**
 * Trigger the local `vscode://` protocol via a temporary hidden anchor click
 * (no `window.open` blank popup tab) and schedule automatic reconnect checks
 * at 2500ms and 5500ms while VS Code boots its embedded :3006 MCP Hub.
 */
export function launchVsCodeAndReconnect(
  forceReconnect: () => Promise<boolean>,
  onConnected?: () => void,
): void {
  for (const timer of pendingVsCodeReconnectTimers) {
    clearTimeout(timer);
  }
  pendingVsCodeReconnectTimers.clear();

  try {
    const link = document.createElement('a');
    link.href = 'vscode://';
    link.rel = 'noopener noreferrer';
    link.style.position = 'fixed';
    link.style.width = '1px';
    link.style.height = '1px';
    link.style.opacity = '0';
    link.style.pointerEvents = 'none';
    link.style.left = '-9999px';
    (document.body || document.documentElement).appendChild(link);
    link.click();
    link.remove();
  } catch (error) {
    logMessage(
      `[ServerStatus] Failed to launch vscode:// protocol: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const scheduleReconnectAttempt = (delayMs: number) => {
    const timerId = setTimeout(async () => {
      pendingVsCodeReconnectTimers.delete(timerId);
      if (useConnectionStore.getState().status === 'connected') {
        return;
      }
      try {
        const connected = await forceReconnect();
        if (connected) {
          onConnected?.();
        }
      } catch (error) {
        logMessage(
          `[ServerStatus] Scheduled reconnect after VS Code launch (${delayMs}ms) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }, delayMs);
    pendingVsCodeReconnectTimers.add(timerId);
  };

  scheduleReconnectAttempt(2500);
  scheduleReconnectAttempt(5500);
}

const VsCodeMiniIcon: React.FC<{ size?: number }> = ({ size = 11 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true">
    <path d="M16 3v18l4 -2.5v-13z" />
    <path d="M9.165 13.903l-4.165 3.597l-2 -1l4.333 -4.5m1.735 -1.802l6.932 -7.198v5l-4.795 4.141" />
    <path d="M16 16.5l-11 -10l-2 1l13 13.5" />
  </svg>
);

type StatusMsg = { key: MessageKey; params?: TranslationParams } | { raw: string } | null;

interface ServerStatusProps {
  status: string;
  /** Compact floating-panel mode: hides redundant status bar when connected, expands inline drawer on demand. */
  compactHeaderMode?: boolean;
  /** Controlled inline drawer state toggled from the floating panel header status pill. */
  drawerOpen?: boolean;
  onDrawerOpenChange?: (open: boolean) => void;
}

const ServerStatus: React.FC<ServerStatusProps> = ({
  status: initialStatus,
  compactHeaderMode = false,
  drawerOpen = false,
  onDrawerOpenChange,
}) => {
  const { t } = useI18n();
  const {
    status: connectionStatus,
    isConnected,
    isReconnecting: storeIsReconnecting,
    error: connectionError,
  } = useConnectionStatus();

  const { config: serverConfig, setConfig: setServerConfig } = useServerConfig();
  const { tools: availableTools } = useAvailableTools();

  // Local UI state
  const [drawerTab, setDrawerTab] = useState<'config' | 'details' | 'guide'>('config');
  const [showDetails, setShowDetails] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [lastReconnectTime, setLastReconnectTime] = useState<string>('');
  const [serverUri, setServerUri] = useState<string>(serverConfig.uri || '');
  const [connectionType, setConnectionType] = useState<ConnectionType>(serverConfig.connectionType || 'sse');
  const [statusMsg, setStatusMsg] = useState<StatusMsg>(null);
  const statusMessage = statusMsg ? ('raw' in statusMsg ? statusMsg.raw : t(statusMsg.key, statusMsg.params)) : '';
  const [hasBackgroundError, setHasBackgroundError] = useState<boolean>(false);
  const [isEditingUri, setIsEditingUri] = useState<boolean>(false);
  const [isEditingConnectionType, setIsEditingConnectionType] = useState<boolean>(false);
  const [lastErrorMessage, setLastErrorMessage] = useState<string>('');
  const [configFetched, setConfigFetched] = useState<boolean>(false);

  const communicationMethods = useMcpCommunication();
  const status = connectionStatus || initialStatus || 'unknown';

  useEffect(() => {
    logger.debug(
      `Status update - connectionStatus: ${connectionStatus}, initialStatus: ${initialStatus}, final: ${status}, isConnected: ${isConnected}`,
    );
  }, [connectionStatus, initialStatus, status, isConnected]);

  const forceReconnect = useCallback(async () => {
    try {
      if (!communicationMethods.forceReconnect) {
        throw new Error('Communication method unavailable');
      }
      return await communicationMethods.forceReconnect();
    } catch (error) {
      logMessage(`[ServerStatus] Force reconnect error: ${error instanceof Error ? error.message : String(error)}`);
      setHasBackgroundError(true);
      return false;
    }
  }, [communicationMethods]);

  const backgroundConnectionError = communicationMethods.lastConnectionError || '';

  const refreshTools = useCallback(
    async (forceRefresh = false) => {
      try {
        if (!communicationMethods.refreshTools) {
          throw new Error('Communication method unavailable');
        }
        return await communicationMethods.refreshTools(forceRefresh);
      } catch (error) {
        logMessage(`[ServerStatus] Refresh tools error: ${error instanceof Error ? error.message : String(error)}`);
        setHasBackgroundError(true);
        return [];
      }
    },
    [communicationMethods],
  );

  const getServerConfig = useCallback(async () => {
    try {
      if (!communicationMethods.getServerConfig) {
        throw new Error('Communication method unavailable');
      }
      return await communicationMethods.getServerConfig();
    } catch (error) {
      logMessage(`[ServerStatus] Get server config error: ${error instanceof Error ? error.message : String(error)}`);
      setHasBackgroundError(true);
      throw error;
    }
  }, [communicationMethods]);

  const updateServerConfig = useCallback(
    async (config: { uri: string; connectionType: ConnectionType }) => {
      try {
        if (!communicationMethods.updateServerConfig) {
          throw new Error('Communication method unavailable');
        }
        return await communicationMethods.updateServerConfig(config);
      } catch (error) {
        logMessage(
          `[ServerStatus] Update server config error: ${error instanceof Error ? error.message : String(error)}`,
        );
        setHasBackgroundError(true);
        return false;
      }
    },
    [communicationMethods],
  );

  useEffect(() => {
    if (serverConfig.uri && !isEditingUri) {
      setServerUri(serverConfig.uri);
    }
    if (serverConfig.connectionType && !isEditingConnectionType) {
      setConnectionType(serverConfig.connectionType);
    }
  }, [serverConfig.uri, serverConfig.connectionType, isEditingUri, isEditingConnectionType]);

  // Force immediate connection status check on mount
  useEffect(() => {
    const checkImmediateStatus = async () => {
      if (communicationMethods.forceConnectionStatusCheck) {
        try {
          await communicationMethods.forceConnectionStatusCheck();
        } catch (error) {
          logMessage(
            `[ServerStatus] Immediate status check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    };

    const timeoutId = setTimeout(checkImmediateStatus, 100);
    return () => clearTimeout(timeoutId);
  }, []);

  useEffect(() => {
    if (isReconnecting || storeIsReconnecting) return;

    if (hasBackgroundError) {
      setStatusMsg({ key: 'server.msgBackgroundUnavailable' });
    } else {
      switch (status) {
        case 'connected':
          setStatusMsg({ key: 'server.msgConnectedReady' });
          break;
        case 'disconnected':
          setStatusMsg({ key: 'server.msgUnavailable' });
          break;
        case 'error':
          setStatusMsg(connectionError ? { raw: connectionError } : { key: 'server.msgServiceError' });
          break;
        default:
          setStatusMsg({ key: 'server.msgCheckingStatus' });
      }
    }
  }, [status, connectionError, hasBackgroundError, isReconnecting, storeIsReconnecting, isConnected]);

  useEffect(() => {
    const unsubscribeCallbacks: (() => void)[] = [];

    unsubscribeCallbacks.push(
      eventBus.on('connection:status-changed', data => {
        if (data.error) {
          setLastErrorMessage(data.error);
        } else {
          setLastErrorMessage('');
        }
        if (data.status === 'connected') {
          setLastReconnectTime(new Date().toLocaleTimeString());
        }
      }),
    );

    unsubscribeCallbacks.push(
      eventBus.on('context:bridge-invalidated', data => {
        setHasBackgroundError(true);
        setStatusMsg({ key: 'server.msgContextInvalidated', params: { error: data.error } });
      }),
    );

    unsubscribeCallbacks.push(
      eventBus.on('context:bridge-restored', () => {
        setHasBackgroundError(false);
      }),
    );

    return () => {
      unsubscribeCallbacks.forEach(unsubscribe => unsubscribe());
    };
  }, []);

  useEffect(() => {
    const checkBackgroundAvailability = () => {
      const methodsAvailable = !!(
        typeof communicationMethods.forceReconnect === 'function' &&
        typeof communicationMethods.refreshTools === 'function' &&
        typeof communicationMethods.getServerConfig === 'function' &&
        typeof communicationMethods.updateServerConfig === 'function'
      );

      if (!methodsAvailable && !hasBackgroundError) {
        setHasBackgroundError(true);
        setStatusMsg({ key: 'server.msgBackgroundUnavailable' });
      } else if (methodsAvailable && hasBackgroundError) {
        setHasBackgroundError(false);
      }
    };

    checkBackgroundAvailability();
    const intervalId = setInterval(checkBackgroundAvailability, 30000);
    return () => clearInterval(intervalId);
  }, [communicationMethods, hasBackgroundError]);

  useEffect(() => {
    const fetchInitialServerConfig = async () => {
      try {
        const config = await getServerConfig();
        if (config) {
          if (config.uri) setServerUri(config.uri);
          if (config.connectionType) setConnectionType(config.connectionType);
        } else {
          setServerUri('');
        }
        setConfigFetched(true);
      } catch {
        setServerUri('');
        setConfigFetched(true);
      }
    };

    if (
      communicationMethods &&
      typeof communicationMethods.getServerConfig === 'function' &&
      !configFetched &&
      !isEditingUri &&
      !isEditingConnectionType
    ) {
      fetchInitialServerConfig().catch(() => {
        setServerUri('');
      });
    }
  }, [communicationMethods, isEditingUri, isEditingConnectionType, configFetched, getServerConfig]);

  const handleReconnect = async () => {
    const startTime = Date.now();
    const minDisplayDuration = 800;

    try {
      setIsReconnecting(true);
      setStatusMsg({ key: 'server.msgReconnecting' });

      if (hasBackgroundError) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!communicationMethods.forceReconnect) {
          throw new Error('Background services still unavailable');
        }
        setHasBackgroundError(false);
      }

      const success = await forceReconnect();
      setLastReconnectTime(new Date().toLocaleTimeString());

      const remainingTime = Math.max(0, minDisplayDuration - (Date.now() - startTime));
      if (remainingTime > 0) await new Promise(resolve => setTimeout(resolve, remainingTime));

      if (success) {
        setStatusMsg({ key: 'server.msgReconnected' });
        await refreshTools(true).catch(() => undefined);
      } else {
        setStatusMsg({ key: 'server.msgReconnectFailed' });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      setLastErrorMessage(errorMessage);
      setStatusMsg({ key: 'server.msgConnFailed', params: { error: errorMessage } });
    } finally {
      setIsReconnecting(false);
    }
  };

  const handleLaunchVsCode = useCallback(() => {
    setStatusMsg({ raw: 'Đang mở VS Code...' });
    launchVsCodeAndReconnect(forceReconnect, () => {
      void refreshTools(true).catch(() => undefined);
    });
  }, [forceReconnect, refreshTools]);

  const handleSaveServerConfig = async () => {
    if (!communicationMethods.updateServerConfig || hasBackgroundError) return;

    setIsReconnecting(true);
    setLastReconnectTime(new Date().toLocaleTimeString());
    setStatusMsg({ key: 'server.msgSavingConfig' });
    setLastErrorMessage('');

    const startTime = Date.now();
    const minDisplayDuration = 800;

    try {
      setServerConfig({ uri: serverUri, connectionType });
      await updateServerConfig({ uri: serverUri, connectionType });
      setIsEditingUri(false);
      setIsEditingConnectionType(false);

      const success = await forceReconnect();
      const remainingTime = Math.max(0, minDisplayDuration - (Date.now() - startTime));
      if (remainingTime > 0) await new Promise(resolve => setTimeout(resolve, remainingTime));

      if (success) {
        setStatusMsg({ key: 'server.msgConnectedNew' });
        await refreshTools(true).catch(() => undefined);
        setShowSettings(false);
        onDrawerOpenChange?.(false);
      } else {
        setStatusMsg({ key: 'server.msgConnectNewFailed' });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      setLastErrorMessage(errorMessage);
      setStatusMsg({ key: 'server.msgConfigFailed', params: { error: errorMessage } });
    } finally {
      setIsReconnecting(false);
    }
  };

  const displayStatus = isReconnecting || storeIsReconnecting ? 'reconnecting' : status;
  const isDisconnectedOrError = status === 'disconnected' || status === 'error';
  const statusLabel =
    displayStatus === 'connected'
      ? t('server.connected')
      : displayStatus === 'reconnecting'
        ? t('server.reconnectingEllipsis')
        : displayStatus === 'disconnected'
          ? t('server.disconnected')
          : displayStatus === 'error'
            ? t('server.error')
            : t('server.unknown');

  const statusDotClass =
    displayStatus === 'connected'
      ? 'connected'
      : displayStatus === 'reconnecting'
        ? 'reconnecting animate-pulse'
        : 'disconnected';

  const renderConfigForm = () => (
    <div className="space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
      <div>
        <label
          htmlFor="connection-type"
          className="block mb-1 text-[11px] text-slate-600 dark:text-slate-400 font-medium">
          {t('server.connectionType')}
        </label>
        <select
          id="connection-type"
          value={connectionType}
          onChange={e => {
            setConnectionType(e.target.value as ConnectionType);
            setIsEditingConnectionType(true);
          }}
          onFocus={() => setIsEditingConnectionType(true)}
          className="w-full h-7 px-2 text-xs border border-slate-300 rounded-md bg-white dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-indigo-500">
          <option value="sse">{t('server.sseOption')}</option>
          <option value="websocket">{t('server.websocketOption')}</option>
          <option value="streamable-http">{t('server.streamableHttpOption')}</option>
        </select>
      </div>

      <div>
        <label htmlFor="server-uri" className="block mb-1 text-[11px] text-slate-600 dark:text-slate-400 font-medium">
          {t('server.serverUri')}
        </label>
        <input
          id="server-uri"
          type="text"
          value={serverUri}
          onChange={e => {
            setServerUri(e.target.value);
            setIsEditingUri(true);
          }}
          onFocus={() => setIsEditingUri(true)}
          placeholder={
            connectionType === 'sse'
              ? 'http://localhost:3006/sse'
              : connectionType === 'websocket'
                ? 'ws://localhost:3006/message'
                : 'http://localhost:3006/mcp'
          }
          className="w-full h-7 px-2 text-xs border border-slate-300 rounded-md bg-white dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
        />
      </div>

      <div className="flex justify-end gap-1.5 pt-0.5">
        <Button
          onClick={() => {
            setShowSettings(false);
            onDrawerOpenChange?.(false);
            setIsEditingUri(false);
            setIsEditingConnectionType(false);
            if (serverConfig.uri) setServerUri(serverConfig.uri);
            if (serverConfig.connectionType) setConnectionType(serverConfig.connectionType);
          }}
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs font-medium border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
          {t('common.cancel')}
        </Button>
        <Button
          onClick={handleSaveServerConfig}
          variant="default"
          size="sm"
          className="h-7 px-2.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 text-white rounded-md save-button-stable"
          disabled={hasBackgroundError || isReconnecting}>
          {isReconnecting ? t('server.connecting') : t('server.saveAndReconnect')}
        </Button>
      </div>
    </div>
  );

  const renderDetailsContent = () => (
    <div className="space-y-1 text-xs text-slate-700 dark:text-slate-300">
      <div className="flex justify-between items-center py-0.5">
        <span className="font-medium">{t('server.statusLabel')}</span>
        <span
          className={cn(
            'text-[11px] px-1.5 py-0.5 rounded font-medium',
            status === 'connected'
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'bg-slate-500/10 text-slate-700 dark:text-slate-300',
          )}>
          {statusLabel}
        </span>
      </div>
      <div className="flex justify-between items-start py-0.5 gap-2">
        <span className="font-medium shrink-0">{t('server.serverUriLabel')}</span>
        <span className="text-right text-[11px] text-slate-500 dark:text-slate-400 break-all">
          {serverUri || t('server.notConfigured')}
        </span>
      </div>
      <div className="flex justify-between items-center py-0.5">
        <span className="font-medium">{t('server.connectionTypeLabel')}</span>
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          {connectionType === 'websocket' ? 'WebSocket' : connectionType === 'streamable-http' ? 'Streamable HTTP' : 'SSE'}
        </span>
      </div>
      {lastReconnectTime && (
        <div className="flex justify-between items-center py-0.5">
          <span className="font-medium">{t('server.lastReconnect')}</span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">{lastReconnectTime}</span>
        </div>
      )}
      {(backgroundConnectionError || lastErrorMessage) && (
        <div className="mt-1.5 p-2 rounded-md bg-rose-500/10 border border-rose-500/20 text-[11px] text-rose-600 dark:text-rose-300 break-words">
          {backgroundConnectionError || lastErrorMessage}
        </div>
      )}
    </div>
  );

  // Compact Floating Panel mode: zero redundant status bar when connected!
  if (compactHeaderMode) {
    if (!drawerOpen && !isDisconnectedOrError && !hasBackgroundError) {
      return null;
    }

    return (
      <div className={cn('sidebar-status-bar server-status-container panel-enter', isDisconnectedOrError && 'disconnected')}>
        {/* Tiny 1-line disconnected prompt when drawer is closed */}
        {!drawerOpen && (isDisconnectedOrError || hasBackgroundError) && (
          <div className="px-2 py-1.5 flex flex-wrap items-center justify-between gap-1.5">
            <div
              className="flex items-center gap-1.5 min-w-0"
              title={
                hasBackgroundError
                  ? t('server.msgBackgroundUnavailable')
                  : backgroundConnectionError || lastErrorMessage || statusMessage || t('server.disconnected')
              }>
              <span className={cn('sidebar-header-dot', statusDotClass)} />
              <span className="text-[11px] font-medium truncate text-rose-600 dark:text-rose-300">
                {hasBackgroundError ? t('server.msgBackgroundUnavailable') : statusLabel}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {!hasBackgroundError && (
                <>
                  <button
                    type="button"
                    onClick={handleLaunchVsCode}
                    className="sidebar-vscode-pill"
                    title="Mở VS Code và tự động kết nối MCP"
                    aria-label="Open VS Code">
                    <VsCodeMiniIcon size={11} />
                    <span>Mở VS Code</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleReconnect}
                    disabled={isReconnecting}
                    className="sidebar-setup-chip"
                    title={t('server.reconnectTooltip')}>
                    {isReconnecting ? '...' : 'Reconnect'}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setDrawerTab('guide');
                  onDrawerOpenChange?.(true);
                }}
                className="sidebar-setup-chip">
                Setup guide
              </button>
            </div>
          </div>
        )}

        {/* Inline collapsible Server URI / Details / Setup drawer */}
        {drawerOpen && (
          <div className="p-2.5 space-y-2.5">
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setDrawerTab('config')}
                  className={cn('sidebar-setup-chip', drawerTab === 'config' && 'text-indigo-600 dark:text-emerald-300 border-indigo-400/50 dark:border-emerald-400/40')}>
                  Server URI
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab('details')}
                  className={cn('sidebar-setup-chip', drawerTab === 'details' && 'text-indigo-600 dark:text-emerald-300 border-indigo-400/50 dark:border-emerald-400/40')}>
                  {t('server.detailsTitle')}
                </button>
                {status === 'disconnected' && !hasBackgroundError && (
                  <button
                    type="button"
                    onClick={() => setDrawerTab('guide')}
                    className={cn('sidebar-setup-chip', drawerTab === 'guide' && 'text-indigo-600 dark:text-emerald-300 border-indigo-400/50 dark:border-emerald-400/40')}>
                    Setup
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => onDrawerOpenChange?.(false)}
                className="sidebar-icon-btn h-5 w-5"
                aria-label={t('common.close')}
                title={t('common.close')}>
                <Icon name="x" size="xs" />
              </button>
            </div>

            {drawerTab === 'config' && renderConfigForm()}
            {drawerTab === 'details' && renderDetailsContent()}
            {drawerTab === 'guide' && <SetupHelp connectionType={connectionType} serverUri={serverUri} />}
          </div>
        )}
      </div>
    );
  }

  // Legacy standalone bar fallback (preserved for backwards compatibility)
  const iconButtonClass = 'sidebar-icon-btn h-6 w-6';
  return (
    <div className={cn('sidebar-status-bar server-status-container', isDisconnectedOrError && 'disconnected')}>
      <div className="px-2.5 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={cn('sidebar-header-dot', statusDotClass)} />
          <span className="text-xs font-medium truncate text-slate-800 dark:text-slate-100">{statusLabel}</span>
          {status === 'connected' && (
            <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
              · {t('server.toolsCount', { count: availableTools.length })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {isDisconnectedOrError && !hasBackgroundError && (
            <>
              <button
                type="button"
                onClick={handleLaunchVsCode}
                className="sidebar-vscode-pill mr-1"
                title="Mở VS Code và tự động kết nối MCP"
                aria-label="Open VS Code">
                <VsCodeMiniIcon size={11} />
                <span>Mở VS Code</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSetupGuide(prev => !prev)}
                className="sidebar-setup-chip mr-1"
                aria-expanded={showSetupGuide}>
                <span>Setup guide</span>
                <span className="text-[10px] opacity-70">{showSetupGuide ? '▴' : '▾'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleReconnect}
            disabled={isReconnecting}
            className={iconButtonClass}
            aria-label={t('server.reconnectTooltip')}
            title={t('server.reconnectTooltip')}>
            <Icon name="refresh" size="xs" className={cn(isReconnecting ? 'animate-spin' : '')} />
          </button>
          <button
            type="button"
            onClick={() => setShowSettings(prev => !prev)}
            className={cn(iconButtonClass, showSettings && 'active')}
            aria-label={t('server.settingsTooltip')}
            title={t('server.settingsTooltip')}>
            <Icon name="settings" size="xs" />
          </button>
          <button
            type="button"
            onClick={() => setShowDetails(prev => !prev)}
            className={cn(iconButtonClass, showDetails && 'active')}
            aria-label={t('server.detailsTooltip')}
            title={t('server.detailsTooltip')}>
            <Icon name="info" size="xs" />
          </button>
        </div>
      </div>

      {status === 'disconnected' && !hasBackgroundError && showSetupGuide && (
        <div className="pt-1 pb-1 panel-enter">
          <SetupHelp connectionType={connectionType} serverUri={serverUri} />
        </div>
      )}

      {showSettings && (
        <div className="px-2.5 pb-2.5 panel-enter">
          <Card className="sidebar-glass-card shadow-none border-0">
            <CardContent className="p-0">{renderConfigForm()}</CardContent>
          </Card>
        </div>
      )}

      {showDetails && (
        <div className="px-2.5 pb-2.5 panel-enter">
          <Card className="sidebar-glass-card shadow-none border-0">
            <CardContent className="p-0">{renderDetailsContent()}</CardContent>
          </Card>
        </div>
      )}
    </div>
  );
};

export default ServerStatus;
