import type React from 'react';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useI18n } from '@extension/shared';
// import { generateInstructions } from './instructionGenerator';
import { generateInstructionsForPreferences } from './instructionPipeline';
import { useUserPreferences, useToolEnablement } from '../../../hooks';
import { useToolStore } from '../../../stores/tool.store';
import {
  CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME,
  createCustomInstructionsExportFile,
  parseCustomInstructionsImport,
  preflightCustomInstructionsImportFile,
} from '../../../stores/customInstructionsStorage';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';

// Shared instruction broadcast. Re-exported so existing importers (MCP popover, sidebar)
// keep their current import path.
import { instructionsState } from './instructionsState';
export { instructionsState } from './instructionsState';

const logger = createLogger('InstructionManager');

const IMPORT_ERROR_MESSAGE_KEYS = {
  too_large: 'instructions.importErrorTooLarge',
  invalid_json: 'instructions.importErrorInvalidJson',
  missing_field: 'instructions.importErrorMissingField',
} as const;

interface StorageFeedback {
  kind: 'success' | 'error';
  message: string;
}

interface InstructionManagerProps {
  adapter: any;
  tools: Array<{ name: string; schema: string; description: string }>;
}

// Button component for consistent styling
interface ActionButtonProps {
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
  success?: boolean;
  color: 'blue' | 'green' | 'red' | 'amber' | 'purple' | 'slate';
  label: string;
}

const ActionButton: React.FC<ActionButtonProps> = ({ onClick, disabled, loading, success, color, label }) => {
  // Single accent: primary (indigo) for Save, neutral for everything else.
  const isPrimary = color === 'green';
  const activeStyles = isPrimary
    ? 'bg-indigo-600 hover:bg-indigo-700 text-white dark:bg-indigo-500 dark:hover:bg-indigo-600'
    : 'border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
  const disabledStyles = 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed';

  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      className={cn(
        'h-7 px-2.5 text-xs font-medium rounded-md min-w-[64px] text-center transition-colors duration-150',
        disabled || loading ? disabledStyles : activeStyles,
      )}>
      {loading ? `${label}...` : success ? `${label} ✓` : label}
    </button>
  );
};

const InstructionManager: React.FC<InstructionManagerProps> = ({ adapter, tools }) => {
  const { t } = useI18n();
  // Use Zustand hooks for user preferences and tool enablement
  const { preferences, updatePreferences } = useUserPreferences();
  const { enabledTools: enabledToolsSet, isToolEnabled } = useToolEnablement();

  const [instructions, setInstructions] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [isInserting, setIsInserting] = useState(false);
  const [isAttaching, setIsAttaching] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);
  const [insertSuccess, setInsertSuccess] = useState(false);
  const [attachSuccess, setAttachSuccess] = useState(false);

  // Custom instructions state - get from preferences
  const [customInstructions, setCustomInstructions] = useState(preferences.customInstructions || '');
  const [customInstructionsEnabled, setCustomInstructionsEnabled] = useState(preferences.customInstructionsEnabled || false);
  const [isEditingCustom, setIsEditingCustom] = useState(false);
  const [storageFeedback, setStorageFeedback] = useState<StorageFeedback | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Memoize tools to prevent unnecessary regeneration - use deep comparison of tool data
  const toolsSignature = useMemo(() => {
    return tools.map(tool => `${tool.name}:${tool.description || ''}`).sort().join('|');
  }, [tools]);

  // Memoize enabled tools signature to track changes in tool enablement
  const enabledToolsSignature = useMemo(() => {
    const enabledToolNames = tools
      .filter(tool => isToolEnabled(tool.name))
      .map(tool => tool.name)
      .sort()
      .join('|');
    return enabledToolNames;
  }, [tools, isToolEnabled, enabledToolsSet]);

  // Filter tools to only include enabled ones for instruction generation
  const enabledTools = useMemo(() => {
    return tools.filter(tool => isToolEnabled(tool.name));
  }, [tools, isToolEnabled, enabledToolsSet]);

  // Memoize custom instructions key to prevent unnecessary updates
  const customInstructionsKey = useMemo(() => {
    return `${customInstructionsEnabled}:${customInstructions}`;
  }, [customInstructions, customInstructionsEnabled]);

  // Sync local state when preferences change, but never clobber an in-progress
  // draft while the user is editing custom instructions. The enabled flag is
  // always synced so cross-tab toggles and startup hydration are reflected.
  useEffect(() => {
    setCustomInstructionsEnabled(preferences.customInstructionsEnabled || false);
    if (!isEditingCustom) {
      setCustomInstructions(preferences.customInstructions || '');
    }
  }, [preferences.customInstructions, preferences.customInstructionsEnabled, isEditingCustom]);

  // Generate instructions with custom instructions - memoized to prevent excessive calls
  const generateCurrentInstructions = useCallback(() => {
    // return generateInstructions(enabledTools, customInstructions, customInstructionsEnabled);

    // if (adapter.name === 'OpenRouterAdapter') {
    //   return generateInstructions(enabledTools, customInstructions, customInstructionsEnabled);
    // }

    return generateInstructionsForPreferences(
      {
        promptMode: preferences.promptMode,
        customInstructions,
        customInstructionsEnabled,
        useRtkWithWebCodex: preferences.useRtkWithWebCodex || false,
      },
      enabledTools,
    );
  }, [
    enabledTools,
    customInstructions,
    customInstructionsEnabled,
    preferences.promptMode,
    preferences.useRtkWithWebCodex,
  ]);

  // Memoize the actual current instructions to prevent unnecessary re-calculations
  const currentInstructions = useMemo(() => {
    return generateCurrentInstructions();
  }, [generateCurrentInstructions]);

  // Update instructions when tools or tool enablement changes or custom instructions change
  useEffect(() => {
    // Also runs with zero tools so the popover gets the "No tools available" text instead of loading forever
    logMessage(`[InstructionManager] Regenerating instructions based on ${enabledTools.length}/${tools.length} enabled tools`);
    setInstructions(currentInstructions);
    // Force update global state to ensure sync
    instructionsState.setInstructions(currentInstructions);

    return () => {
      logMessage('[InstructionManager] Cleaning up instruction generator effect');
    };
  }, [toolsSignature, enabledToolsSignature, customInstructionsKey, currentInstructions, enabledTools.length, tools.length]);

  // Force instruction regeneration and global sync when enablement changes
  const forceInstructionUpdate = useCallback(() => {
    if (tools.length > 0) {
      const newInstructions = generateCurrentInstructions();
      logMessage(`[InstructionManager] Force updating instructions based on ${enabledTools.length}/${tools.length} enabled tools`);
      setInstructions(newInstructions);
      // Force global state update
      instructionsState.setInstructions(newInstructions);
    }
  }, [tools.length, generateCurrentInstructions, enabledTools.length]);

  // Watch for changes in enabled tools count and force update when it changes
  const [previousEnabledCount, setPreviousEnabledCount] = useState(enabledTools.length);
  useEffect(() => {
    if (previousEnabledCount !== enabledTools.length) {
      setPreviousEnabledCount(enabledTools.length);
      // Small delay to ensure store updates have propagated
      setTimeout(() => {
        forceInstructionUpdate();
      }, 50);
    }
  }, [enabledTools.length, previousEnabledCount, forceInstructionUpdate]);

  // Debug effect to monitor instruction changes
  useEffect(() => {
    logMessage(`[InstructionManager] Instructions updated (${instructions.length} chars)`);
  }, [instructions]);

  // Enhanced tool enablement change detection using a simpler approach
  useEffect(() => {
    let timeoutId: NodeJS.Timeout;
    
    // Create a function to check for changes and update instructions
    const checkAndUpdateInstructions = () => {
      if (tools.length > 0) {
        const newInstructions = generateCurrentInstructions();
        if (newInstructions !== instructions) {
          logMessage('[InstructionManager] Detected tool enablement change, updating instructions');
          setInstructions(newInstructions);
          instructionsState.setInstructions(newInstructions);
        }
      }
    };

    // Set up a periodic check (every 500ms) to catch any missed updates
    timeoutId = setInterval(checkAndUpdateInstructions, 500);

    return () => {
      clearInterval(timeoutId);
    };
  }, [tools.length, generateCurrentInstructions, instructions]);

  // Update global state when local state changes - separate effect for reliability
  useEffect(() => {
    // Don't update if we're in the middle of a global state update
    if (instructionsState.updating) {
      return;
    }

    // Always update global state when local instructions change (unless it's from global state update)
    if (instructionsState.instructions !== instructions && instructions) {
      logMessage('[InstructionManager] Updating global state with new instructions');
      instructionsState.setInstructions(instructions);
    }
  }, [instructions]);

  // Update local state when global state changes (sync with MCPPopover)
  useEffect(() => {
    const unsubscribe = instructionsState.subscribe(newInstructions => {
      // Only update local state if it's different from current instructions
      if (newInstructions !== instructions) {
        logMessage('[InstructionManager] Syncing instructions from global state');
        setInstructions(newInstructions);
      }
    });

    return unsubscribe;
  }, []); // Empty dependency array to avoid recreating subscription

  const handleInsertInChat = useCallback(async () => {
    if (!instructions) return;

    setIsInserting(true);
    setInsertSuccess(false);
    try {
      logMessage('Inserting instructions into chat');
      adapter.insertTextIntoInput(instructions);
      setInsertSuccess(true);
      setTimeout(() => setInsertSuccess(false), 2000);
    } catch (error) {
      logger.error('Error inserting instructions:', error);
    } finally {
      setIsInserting(false);
    }
  }, [adapter, instructions]);

  const handleCopyToClipboard = useCallback(async () => {
    if (!instructions) return;

    setIsCopying(true);
    setCopySuccess(false);
    try {
      logMessage('Copying instructions to clipboard');
      await navigator.clipboard.writeText(instructions);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch (error) {
      logger.error('Error copying instructions to clipboard:', error);
    } finally {
      setIsCopying(false);
    }
  }, [instructions]);

  const handleAttachAsFile = useCallback(async () => {
    if (!instructions || !adapter.supportsFileUpload()) return;

    setIsAttaching(true);
    setAttachSuccess(false);
    try {
      const isPerplexity = adapter.name === 'Perplexity';
      const isGemini = adapter.name === 'Gemini';
      const fileType = isPerplexity || isGemini ? 'text/plain' : 'text/markdown';
      const fileExtension = isPerplexity || isGemini ? '.txt' : '.md';
      const fileName = `instructions${fileExtension}`;

      logMessage(`Attaching instructions as ${fileName}`);
      const file = new File([instructions], fileName, { type: fileType });
      await adapter.attachFile(file);
      setAttachSuccess(true);
      setTimeout(() => setAttachSuccess(false), 2000);
    } catch (error) {
      logger.error('Error attaching instructions as file:', error);
    } finally {
      setIsAttaching(false);
    }
  }, [adapter, instructions]);

  const handleSave = useCallback(() => {
    setIsEditing(false);
    // Update global state
    instructionsState.setInstructions(instructions);
  }, [instructions]);

  const handleCancel = useCallback(() => {
    const originalInstructions = generateCurrentInstructions();
    setInstructions(originalInstructions);
    // Update global state
    instructionsState.setInstructions(originalInstructions);
    setIsEditing(false);
  }, [generateCurrentInstructions]);

  // Custom instructions handlers
  const handleCustomInstructionsToggle = useCallback(async (enabled: boolean) => {
    setCustomInstructionsEnabled(enabled);
    try {
      updatePreferences({ customInstructionsEnabled: enabled });
      logMessage(`Custom instructions ${enabled ? 'enabled' : 'disabled'}`);
    } catch (error) {
      logMessage(`Error saving custom instructions toggle: ${error}`);
    }
  }, [updatePreferences]);

  const handleCustomInstructionsSave = useCallback(async () => {
    setIsEditingCustom(false);
    try {
      updatePreferences({ customInstructions });
      logMessage('Custom instructions saved');
    } catch (error) {
      logMessage(`Error saving custom instructions: ${error}`);
    }
  }, [customInstructions, updatePreferences]);

  const handleCustomInstructionsCancel = useCallback(() => {
    setCustomInstructions(preferences.customInstructions || '');
    setIsEditingCustom(false);
  }, [preferences]);

  const showStorageFeedback = useCallback((feedback: StorageFeedback) => {
    setStorageFeedback(feedback);
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(
      () => {
        setStorageFeedback(null);
        feedbackTimerRef.current = null;
      },
      feedback.kind === 'success' ? 2000 : 4000,
    );
  }, []);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    },
    [],
  );

  const handleExportCustomInstructions = useCallback(() => {
    if (!customInstructions.trim()) return;

    try {
      const exportResult = createCustomInstructionsExportFile({ customInstructions, customInstructionsEnabled });
      if (!exportResult.ok) {
        showStorageFeedback({ kind: 'error', message: t('instructions.exportErrorTooLarge') });
        return;
      }

      const blob = new Blob([exportResult.json], { type: 'application/json' });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      showStorageFeedback({ kind: 'success', message: t('instructions.exported') });
      logMessage('Custom instructions exported');
    } catch (error) {
      logger.error('Error exporting custom instructions:', error);
    }
  }, [customInstructions, customInstructionsEnabled, showStorageFeedback, t]);

  const handleImportFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const input = event.target;
      const file = input.files?.[0];
      // Reset so re-selecting the same file fires onChange again.
      input.value = '';
      if (!file) return;

      const preflight = preflightCustomInstructionsImportFile(file);
      if (!preflight.ok) {
        showStorageFeedback({ kind: 'error', message: t(IMPORT_ERROR_MESSAGE_KEYS[preflight.error]) });
        return;
      }

      try {
        const rawText = await file.text();
        const result = parseCustomInstructionsImport(rawText, file.name);
        if (!result.ok) {
          showStorageFeedback({ kind: 'error', message: t(IMPORT_ERROR_MESSAGE_KEYS[result.error]) });
          return;
        }

        setCustomInstructions(result.value.customInstructions);
        setCustomInstructionsEnabled(result.value.customInstructionsEnabled);
        setIsEditingCustom(false);
        updatePreferences({
          customInstructions: result.value.customInstructions,
          customInstructionsEnabled: result.value.customInstructionsEnabled,
        });
        showStorageFeedback({ kind: 'success', message: t('instructions.imported') });
        logMessage('Custom instructions imported');
      } catch (error) {
        logger.error('Error importing custom instructions:', error);
        showStorageFeedback({ kind: 'error', message: t('instructions.importErrorRead') });
      }
    },
    [showStorageFeedback, t, updatePreferences],
  );

  return (
    <div className="space-y-3 pt-1">
      {/* RTK / WebCodex opt-in */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.useRtkTitle')}</div>
            <label className="flex items-center gap-1.5 shrink-0 cursor-pointer">
              <input
                type="checkbox"
                aria-label={t('instructions.useRtkTitle')}
                checked={preferences.useRtkWithWebCodex}
                onChange={e => updatePreferences({ useRtkWithWebCodex: e.target.checked })}
                className="h-4 w-4 rounded accent-indigo-600"
              />
              <span className="text-xs text-slate-500 dark:text-slate-400">{t('common.enable')}</span>
            </label>
          </div>
          <div className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            {t('instructions.useRtkDesc')}
          </div>
        </div>
      </div>

      {/* Custom Instructions Panel */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.customTitle')}</span>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={customInstructionsEnabled}
                onChange={e => handleCustomInstructionsToggle(e.target.checked)}
                className="h-4 w-4 rounded accent-indigo-600"
              />
              <span className="text-xs text-slate-500 dark:text-slate-400">{t('common.enable')}</span>
            </label>
          </div>
          <div className="flex items-center gap-1.5">
            {isEditingCustom ? (
              <>
                <ActionButton onClick={handleCustomInstructionsSave} color="green" label={t('common.save')} />
                <ActionButton onClick={handleCustomInstructionsCancel} color="red" label={t('common.cancel')} />
              </>
            ) : (
              <ActionButton
                onClick={() => setIsEditingCustom(true)}
                color="blue"
                label={t('common.edit')}
                disabled={!customInstructionsEnabled}
              />
            )}
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          {isEditingCustom ? (
            <textarea
              value={customInstructions}
              onChange={e => setCustomInstructions(e.target.value)}
              placeholder={t('instructions.customPlaceholder')}
              className="w-full h-32 p-2 text-sm border border-slate-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200"
            />
          ) : (
            <div className="max-h-32 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-300 dark:scrollbar-thumb-slate-600 scrollbar-track-transparent">
              {customInstructionsEnabled && customInstructions ? (
                <pre className="text-[11px] font-mono bg-slate-50 dark:bg-slate-800 p-3 rounded-md overflow-x-auto text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
                  {customInstructions}
                </pre>
              ) : (
                <div className="text-xs text-slate-500 dark:text-slate-400 italic p-3">
                  {customInstructionsEnabled ? t('instructions.customEmpty') : t('instructions.customDisabled')}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="flex items-center gap-1.5">
            <ActionButton
              onClick={() => fileInputRef.current?.click()}
              color="blue"
              label={t('instructions.import')}
            />
            <ActionButton
              onClick={handleExportCustomInstructions}
              color="blue"
              label={t('instructions.export')}
              disabled={!customInstructions.trim()}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.txt,.md,application/json,text/plain,text/markdown"
              className="hidden"
              onChange={handleImportFileChange}
            />
          </div>
          {storageFeedback && (
            <div
              className={cn(
                'text-[11px] leading-relaxed',
                storageFeedback.kind === 'success'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400',
              )}>
              {storageFeedback.message}
            </div>
          )}
        </div>
      </div>

      {/* Main Instructions Panel */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center">
          <span className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.mainTitle')}</span>
          <div className="flex items-center gap-1.5">
            {isEditing ? (
              <>
                <ActionButton onClick={handleSave} color="green" label={t('common.save')} />
                <ActionButton onClick={handleCancel} color="red" label={t('common.cancel')} />
              </>
            ) : (
              <>
                <ActionButton onClick={() => setIsEditing(true)} color="blue" label={t('common.edit')} />
                {/* <ActionButton 
                  onClick={handleCopyToClipboard} 
                  loading={isCopying}
                  success={copySuccess}
                  color="amber" 
                  label="Copy" 
                />
                <ActionButton 
                  onClick={handleInsertInChat} 
                  loading={isInserting}
                  success={insertSuccess}
                  color="green" 
                  label="Insert" 
                />
                <ActionButton 
                  onClick={handleAttachAsFile} 
                  loading={isAttaching}
                  success={attachSuccess}
                  disabled={!adapter.supportsFileUpload()} 
                  color="purple" 
                  label="Attach" 
                /> */}
              </>
            )}
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          {isEditing ? (
            <textarea
              value={instructions}
              onChange={e => setInstructions(e.target.value)}
              className="w-full h-64 p-2 text-sm font-mono border border-slate-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200"
            />
          ) : (
            <div className="max-h-64 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-300 dark:scrollbar-thumb-slate-600 scrollbar-track-transparent">
              <pre className="text-[11px] font-mono bg-slate-50 dark:bg-slate-800 p-3 rounded-md overflow-x-auto text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
                {instructions}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default InstructionManager;
