import React from 'react';
import { useI18n, type LanguagePreference } from '@extension/shared';
import { useUserPreferences } from '@src/hooks';
import { ToggleWithoutLabel, Button } from '../ui';
import { AutomationService } from '@src/services/automation.service';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';
import {
  SIDEBAR_DISPLAY_MODE_KEY,
  getSidebarDisplayMode,
  setSidebarDisplayMode,
  type SidebarDisplayMode,
} from '@src/plugins/sidebar.plugin';

const logger = createLogger('Settings');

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
  const { t, preference, setLanguage } = useI18n();
  const [displayMode, setDisplayModeState] = React.useState<SidebarDisplayMode>('always');

  const isPushMode = preferences.isPushMode ?? false;

  React.useEffect(() => {
    let mounted = true;
    void getSidebarDisplayMode().then(mode => {
      if (mounted) setDisplayModeState(mode);
    });

    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      const handleStorageChanged = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
      ) => {
        if (areaName === 'local' && changes[SIDEBAR_DISPLAY_MODE_KEY]) {
          const nextMode: SidebarDisplayMode =
            changes[SIDEBAR_DISPLAY_MODE_KEY].newValue === 'on-click' ? 'on-click' : 'always';
          setDisplayModeState(nextMode);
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

  const handleDisplayModeChange = (mode: SidebarDisplayMode) => {
    setDisplayModeState(mode);
    void setSidebarDisplayMode(mode);
    logMessage(`[Settings] Sidebar display mode set to: ${mode}`);
  };

  const handlePushModeToggle = (checked: boolean) => {
    updatePreferences({ isPushMode: checked });
    logMessage(`[Settings] Push mode ${checked ? 'enabled' : 'disabled'}`);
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
    <div className="py-1 space-y-3">
      {/* Sidebar Display Mode & Layout */}
      <div className="sidebar-glass-card space-y-3">
        <div className={sectionLabelClass}>{t('settings.layoutSection')}</div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-200">Sidebar Display Mode</div>
          <div className="sidebar-segment-group" role="radiogroup" aria-label="Sidebar Display Mode">
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'always'}
              onClick={() => handleDisplayModeChange('always')}
              className={cn('sidebar-segment-btn', displayMode === 'always' && 'active')}>
              Always show
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={displayMode === 'on-click'}
              onClick={() => handleDisplayModeChange('on-click')}
              className={cn('sidebar-segment-btn', displayMode === 'on-click' && 'active')}>
              On click only
            </button>
          </div>
          <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {displayMode === 'always'
              ? 'Opens automatically on supported AI pages.'
              : 'Hidden by default until you click the toolbar icon or MCP button.'}
          </p>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-slate-200/70 dark:border-white/10">
          <label className="text-xs text-slate-700 dark:text-slate-200">{t('settings.pushContentMode')}</label>
          <ToggleWithoutLabel label={t('settings.pushContentMode')} checked={isPushMode} onChange={handlePushModeToggle} />
        </div>
      </div>

      {/* Language */}
      <div className="sidebar-glass-card space-y-2">
        <div className={sectionLabelClass}>{t('language.section')}</div>
        <div className="flex items-center justify-between gap-2">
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
      <div className="sidebar-glass-card space-y-2.5">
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
