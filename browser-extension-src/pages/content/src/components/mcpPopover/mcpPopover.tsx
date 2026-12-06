import type React from 'react';
import { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@extension/shared';
import { useCurrentAdapter, useUserPreferences, useMCPState, useSidebarState } from '../../hooks';
import PopoverPortal from './PopoverPortal';
import TabPickerPanel from './TabPickerPanel';
import { instructionsState } from '../sidebar/Instructions/InstructionManager';
import { generateInstructionReminder } from '../sidebar/Instructions/instructionGeneratorCompact';
import { useToolStore } from '../../stores/tool.store';
import { AutomationService } from '../../services/automation.service';
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../../utils/telemetry';


const logger = createLogger('mcpPopover');

export interface MCPToggleState {
  mcpEnabled: boolean;
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
}

// Hook to detect dark mode
const useThemeDetector = () => {
  const [isDarkMode, setIsDarkMode] = useState(
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches,
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => setIsDarkMode(e.matches);

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  return isDarkMode;
};

// CSS for the component — Luxury Compact Obsidian Glass (dark) & Alabaster Porcelain (light)
const styles = `
.mcp-popover-container {
  position: relative;
  display: inline-block;
}

.mcp-main-button {
  display: inline-flex;
  align-items: center;
  width: max-content;
  height: 30px;
  justify-content: center;
  gap: 5px;
  padding: 0 10px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.12);
  cursor: pointer;
  transition: all 150ms cubic-bezier(0.22, 1, 0.36, 1);
  color: #0f172a;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
  letter-spacing: 0.01em;
  white-space: nowrap;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

.mcp-main-button:hover {
  background: #ffffff;
  border-color: rgba(5, 150, 105, 0.38);
  box-shadow: 0 3px 10px rgba(15, 23, 42, 0.08);
  transform: translateY(-0.5px);
}

.mcp-main-button:active {
  transform: translateY(0);
}

.mcp-main-button.inactive {
  background: rgba(244, 246, 249, 0.88);
  border-color: rgba(15, 23, 42, 0.09);
  color: #64748b;
}

.mcp-popover {
  width: 272px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border-radius: 14px;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.12), 0 3px 10px rgba(15, 23, 42, 0.06);
  padding: 0;
  z-index: 1000;
  border: 1px solid rgba(15, 23, 42, 0.10);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
  font-size: 12.5px;
  overflow: hidden;
  max-height: 90vh;
  position: relative;
  -webkit-font-smoothing: antialiased;
}

.mcp-popover-header-btn {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  color: #64748b;
  padding: 0;
  transition: all 150ms ease;
}

.mcp-popover-header-btn:hover {
  background: rgba(15, 23, 42, 0.06);
  color: #0f172a;
}

.mcp-popover-header-btn.active {
  background: rgba(5, 150, 105, 0.10);
  border-color: rgba(5, 150, 105, 0.24);
  color: #059669;
}

.mcp-close-button {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  color: #64748b;
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  padding: 0;
  z-index: 1002;
  transition: all 150ms ease;
}

.mcp-close-button:hover {
  background: rgba(15, 23, 42, 0.06);
  color: #0f172a;
}

.mcp-close-button:active {
  transform: scale(0.94);
}

.mcp-popover.position-above::after,
.mcp-popover.position-below::after {
  display: none;
}

.mcp-toggle-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  min-height: 32px;
  cursor: pointer;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
  transition: background-color 150ms ease;
  box-sizing: border-box;
  width: 100%;
  background: transparent;
}

.mcp-toggle-item:hover:not(.disabled) {
  background-color: rgba(15, 23, 42, 0.035);
}

.mcp-toggle-item:last-child {
  margin-bottom: 0;
  border-bottom: none;
}

.mcp-toggle-checkbox {
  position: relative;
  width: 30px;
  height: 16px;
  flex-shrink: 0;
  display: inline-block;
  vertical-align: middle;
  border-radius: 999px;
}

.mcp-toggle-checkbox input {
  opacity: 0;
  width: 0;
  height: 0;
  margin: 0;
  padding: 0;
}

.mcp-toggle-slider {
  position: absolute;
  cursor: pointer;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(15, 23, 42, 0.16);
  transition: background-color 180ms ease;
  border-radius: 999px;
  box-sizing: border-box;
  overflow: hidden;
}

.mcp-toggle-slider:before {
  position: absolute;
  content: "";
  height: 12px;
  width: 12px;
  left: 2px;
  bottom: 2px;
  background-color: #ffffff;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
  border-radius: 50%;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.22);
  z-index: 1;
}

input:checked + .mcp-toggle-slider {
  background-color: #059669;
}

input:checked + .mcp-toggle-slider:before {
  transform: translateX(14px);
}

.mcp-toggle-label {
  font-size: 12px;
  color: #1e293b;
  font-weight: 500;
  letter-spacing: 0.01em;
  white-space: nowrap;
  vertical-align: middle;
}

.mcp-toggle-item.disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mcp-toggle-item.disabled .mcp-toggle-slider {
  cursor: not-allowed;
}

.mcp-instruction-btn {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 5px;
  border-radius: 9px;
  font-weight: 500;
  font-size: 12px;
  transition: all 150ms cubic-bezier(0.22, 1, 0.36, 1);
  box-sizing: border-box;
}

.mcp-instruction-btn:hover {
  transform: translateY(-0.5px);
}

.mcp-instruction-btn:active {
  transform: translateY(0);
}

.mcp-instructions-container {
  background-color: #f8fafc;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 9px;
  padding: 10px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  line-height: 1.45;
  color: #334155;
  width: 100%;
  box-sizing: border-box;
  overflow-wrap: break-word;
  scrollbar-width: thin;
  scrollbar-color: rgba(15, 23, 42, 0.16) transparent;
}

.mcp-instructions-container::-webkit-scrollbar {
  width: 4px;
  height: 4px;
}

.mcp-instructions-container::-webkit-scrollbar-track {
  background: transparent;
}

.mcp-instructions-container::-webkit-scrollbar-thumb {
  background: rgba(15, 23, 42, 0.16);
  border-radius: 999px;
}

.mcp-drag-handle {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 44px;
  height: 5px;
  cursor: move;
  z-index: 1001;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
}

.mcp-drag-handle-bar {
  width: 24px;
  height: 3px;
  background-color: rgba(15, 23, 42, 0.16);
  border-radius: 999px;
  transition: background-color 150ms ease;
}

.mcp-drag-handle:hover .mcp-drag-handle-bar {
  background-color: rgba(5, 150, 105, 0.55);
}

@media (prefers-color-scheme: dark) {
  .mcp-main-button {
    background: rgba(18, 22, 31, 0.90);
    border-color: rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
  }

  .mcp-main-button:hover {
    background: rgba(24, 30, 42, 0.96);
    border-color: rgba(52, 211, 153, 0.45);
    color: #f8fafc;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.38);
  }

  .mcp-main-button.inactive {
    background: rgba(16, 19, 27, 0.78);
    border-color: rgba(255, 255, 255, 0.08);
    color: #94a3b8;
  }

  .mcp-popover {
    background: rgba(14, 17, 24, 0.94);
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.58), 0 4px 14px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.10);
  }

  .mcp-popover-header-btn {
    color: #94a3b8;
  }

  .mcp-popover-header-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #f8fafc;
  }

  .mcp-popover-header-btn.active {
    background: rgba(52, 211, 153, 0.14);
    border-color: rgba(52, 211, 153, 0.32);
    color: #34d399;
  }

  .mcp-toggle-item {
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .mcp-toggle-item:hover:not(.disabled) {
    background-color: rgba(255, 255, 255, 0.04);
  }

  .mcp-toggle-slider {
    background-color: rgba(255, 255, 255, 0.16);
  }

  input:checked + .mcp-toggle-slider {
    background-color: #34d399;
  }

  .mcp-toggle-label {
    color: #e2e8f0;
  }

  .mcp-instructions-container {
    background-color: rgba(9, 11, 16, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #cbd5e1;
    scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
  }

  .mcp-instructions-container::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.16);
  }

  .mcp-close-button {
    color: #94a3b8;
  }

  .mcp-close-button:hover {
    background-color: rgba(255, 255, 255, 0.08);
    color: #f8fafc;
  }

  .mcp-drag-handle-bar {
    background-color: rgba(255, 255, 255, 0.18);
  }

  .mcp-drag-handle:hover .mcp-drag-handle-bar {
    background-color: rgba(52, 211, 153, 0.65);
  }
}

/* Hover overlay styles — Luxury Obsidian Glass */
.mcp-hover-overlay {
  position: fixed !important;
  background: rgba(255, 255, 255, 0.96) !important;
  backdrop-filter: blur(20px) !important;
  -webkit-backdrop-filter: blur(20px) !important;
  border: 1px solid rgba(15, 23, 42, 0.10) !important;
  border-radius: 12px !important;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12), 0 3px 10px rgba(15, 23, 42, 0.06) !important;
  padding: 6px !important;
  display: flex !important;
  flex-direction: column !important;
  gap: 3px !important;
  align-items: stretch !important;
  opacity: 0 !important;
  visibility: hidden !important;
  transform: translateY(-6px) scale(0.96) !important;
  transition: all 180ms cubic-bezier(0.22, 1, 0.36, 1) !important;
  z-index: 2147483647 !important;
  white-space: nowrap !important;
  pointer-events: none !important;
  width: 148px !important;
  min-width: 148px !important;
  max-width: 148px !important;
  box-sizing: border-box !important;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif !important;
  font-synthesis: none !important;
  text-rendering: optimizeLegibility !important;
  -webkit-font-smoothing: antialiased !important;
  -moz-osx-font-smoothing: grayscale !important;
}

.mcp-hover-overlay.visible {
  opacity: 1 !important;
  visibility: visible !important;
  transform: translateY(0) scale(1) !important;
  pointer-events: auto !important;
}

.mcp-hover-button {
  display: flex !important;
  align-items: center !important;
  justify-content: flex-start !important;
  gap: 8px !important;
  padding: 7px 10px !important;
  border-radius: 8px !important;
  border: 1px solid transparent !important;
  background: transparent !important;
  color: #1e293b !important;
  font-size: 12px !important;
  font-weight: 500 !important;
  cursor: pointer !important;
  transition: all 150ms ease !important;
  width: 100% !important;
  min-width: 110px !important;
  max-width: none !important;
  box-sizing: border-box !important;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif !important;
  text-align: left !important;
  letter-spacing: 0.01em !important;
  white-space: nowrap !important;
  overflow: hidden !important;
}

.mcp-hover-button:hover {
  background: rgba(5, 150, 105, 0.08) !important;
  border-color: rgba(5, 150, 105, 0.22) !important;
  color: #047857 !important;
}

.mcp-hover-button:active {
  transform: scale(0.98) !important;
}

@media (prefers-color-scheme: dark) {
  .mcp-hover-overlay {
    background: rgba(14, 17, 24, 0.94) !important;
    border-color: rgba(255, 255, 255, 0.10) !important;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55), 0 4px 12px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.06) !important;
  }

  .mcp-hover-button {
    background: transparent !important;
    color: #cbd5e1 !important;
  }

  .mcp-hover-button:hover {
    background: rgba(52, 211, 153, 0.12) !important;
    border-color: rgba(52, 211, 153, 0.28) !important;
    color: #6ee7b7 !important;
  }
}

.mcp-tab-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mcp-tab-row:hover {
  background-color: rgba(5, 150, 105, 0.08);
}

@media (prefers-color-scheme: dark) {
  .mcp-tab-row:hover {
    background-color: rgba(52, 211, 153, 0.12);
  }
}

/* Standalone hover-opened tab picker flyout (page DOM, elevated above site UI). */
.mcp-tab-flyout {
  position: fixed !important;
  width: min(340px, calc(100vw - 16px)) !important;
  display: flex !important;
  flex-direction: column !important;
  background: rgba(255, 255, 255, 0.96) !important;
  backdrop-filter: blur(20px) !important;
  -webkit-backdrop-filter: blur(20px) !important;
  border: 1px solid rgba(15, 23, 42, 0.10) !important;
  border-radius: 13px !important;
  overflow: hidden !important;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14), 0 4px 12px rgba(15, 23, 42, 0.08) !important;
  z-index: 2147483646 !important;
  box-sizing: border-box !important;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif !important;
}
.mcp-tab-flyout--down { animation: mcp-flyout-in-down 140ms cubic-bezier(0.22,1,0.36,1) !important; transform-origin: left top !important; }
.mcp-tab-flyout--up   { animation: mcp-flyout-in-up   140ms cubic-bezier(0.22,1,0.36,1) !important; transform-origin: left bottom !important; }
@keyframes mcp-flyout-in-down { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes mcp-flyout-in-up   { from { opacity: 0; transform: translateY(4px);  } to { opacity: 1; transform: translateY(0); } }
.mcp-tab-flyout input[type="checkbox"] { accent-color: #059669 !important; }
.mcp-tab-flyout .mcp-tab-list { scrollbar-width: thin; }
@media (prefers-color-scheme: dark) {
  .mcp-tab-flyout {
    background: rgba(14, 17, 24, 0.95) !important;
    border-color: rgba(255, 255, 255, 0.10) !important;
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.58), 0 4px 14px rgba(0, 0, 0, 0.36) !important;
  }
  .mcp-tab-flyout input[type="checkbox"] { accent-color: #34d399 !important; }
}
@media (prefers-reduced-motion: reduce) { .mcp-tab-flyout { animation: none !important; } }
`;
function useInjectStyles() {
  useEffect(() => {
    if (!document.getElementById('mcp-popover-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'mcp-popover-styles';
      styleEl.textContent = styles;
      document.head.appendChild(styleEl);
    }
  }, []);
}

interface MCPPopoverProps {
  toggleStateManager: {
    getState(): MCPToggleState;
    setMCPEnabled(enabled: boolean): void;
    setAutoInsert(enabled: boolean): void;
    setAutoSubmit(enabled: boolean): void;
    setAutoExecute(enabled: boolean): void;
    updateUI(): void;
  };
  /**
   * Adapter-specific button styling configuration
   * Allows adapters to override the default MCP button styling
   * to match the host website's design system
   */
  adapterButtonConfig?: {
    className?: string;        // Main button class (e.g., 'mcp-gh-button-base')
    contentClassName?: string; // Content wrapper class (e.g., 'mcp-gh-button-content')  
    textClassName?: string;    // Text label class (e.g., 'mcp-gh-button-text')
    iconClassName?: string;    // Icon class (e.g., 'mcp-gh-button-icon')
    activeClassName?: string;  // Active state class (e.g., 'mcp-button-active')
  };
  /**
   * Name of the adapter providing the styling
   * Used for debugging and logging
   */
  adapterName?: string;
}

interface ToggleItemProps {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

const ToggleItem: React.FC<ToggleItemProps> = ({ id, label, checked, disabled, onChange }) => {
  const isDarkMode = useThemeDetector();

  // Luxury Obsidian Glass (dark) & Alabaster Porcelain (light) toggle tokens
  const toggleTheme = {
    itemBorderColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.06)',
    labelColor: isDarkMode ? '#e2e8f0' : '#1e293b',
    toggleBackground: isDarkMode ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.16)',
    toggleBackgroundChecked: isDarkMode ? '#34d399' : '#059669',
    toggleBackgroundDisabled: isDarkMode ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.10)',
  };

  return (
    <div
      className={`mcp-toggle-item${disabled ? ' disabled' : ''}`}
      style={{
        borderBottom: `1px solid ${toggleTheme.itemBorderColor}`,
      }}>
      <label
        htmlFor={id}
        className="mcp-toggle-label"
        style={{
          cursor: disabled ? 'not-allowed' : 'pointer',
          color: toggleTheme.labelColor,
          flex: 1,
        }}>
        {label}
      </label>
      <label className="mcp-toggle-checkbox" style={{ display: 'block', marginLeft: '10px' }}>
        <input
          type="checkbox"
          id={id}
          checked={checked}
          disabled={disabled}
          onChange={e => onChange(e.target.checked)}
        />
        <span
          className="mcp-toggle-slider"
          style={{
            backgroundColor: disabled
              ? toggleTheme.toggleBackgroundDisabled
              : checked
                ? toggleTheme.toggleBackgroundChecked
                : toggleTheme.toggleBackground,
          }}></span>
      </label>
    </div>
  );
};

export const MCPPopover: React.FC<MCPPopoverProps> = ({ toggleStateManager, adapterButtonConfig, adapterName }) => {
  const { t } = useI18n();
  const isDarkMode = useThemeDetector();

  // Use Zustand hooks for adapter and user preferences
  const { plugin: activePlugin, insertText, attachFile, isReady: isAdapterActive } = useCurrentAdapter();
  const { preferences, updatePreferences } = useUserPreferences();
  
  // Use MCP state hook to get persistent MCP toggle state
  const { mcpEnabled: mcpEnabledFromStore, setMCPEnabled } = useMCPState();
  const { isVisible: storeSidebarVisible } = useSidebarState();

  const readLiveSidebarVisibility = useCallback((fallback: boolean): boolean => {
    const plugin = (window as any).activeSidebarPlugin;
    if (plugin && typeof plugin.isSidebarActuallyVisible === 'function') {
      return Boolean(plugin.isSidebarActuallyVisible());
    }
    const manager = (window as any).activeSidebarManager;
    if (manager) {
      if (typeof manager.getIsVisible === 'function') {
        return Boolean(manager.getIsVisible());
      }
      if (manager._isVisible !== undefined) {
        return Boolean(manager._isVisible);
      }
    }
    return fallback;
  }, []);

  // Debug: Log adapter state changes
  useEffect(() => {
    logger.debug(`Adapter state changed:`, {
      isAdapterActive,
      hasActivePlugin: !!activePlugin,
      pluginName: activePlugin?.name,
      hasInsertText: !!insertText,
      hasAttachFile: !!attachFile,
      capabilities: activePlugin?.capabilities,
      adapterName,
      hasAdapterButtonConfig: !!adapterButtonConfig
    });
  }, [isAdapterActive, activePlugin, insertText, attachFile, adapterName, adapterButtonConfig]);

  // Debug: Log instructions state for debugging
  useEffect(() => {
    logger.debug(`Instructions state:`, {
      hasInstructions: !!instructionsState.instructions,
      instructionsLength: instructionsState.instructions.length,
      preferences: preferences
    });
  }, [instructionsState.instructions, preferences]);

  // Luxury Compact Obsidian Glass (dark) & Alabaster Porcelain (light) palette
  const theme = {
    // Background colors
    mainBackground: isDarkMode ? 'rgba(14, 17, 24, 0.94)' : 'rgba(255, 255, 255, 0.96)',
    secondaryBackground: isDarkMode ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.03)',
    buttonBackground: isDarkMode ? 'rgba(52, 211, 153, 0.14)' : 'rgba(5, 150, 105, 0.08)',
    buttonBackgroundHover: isDarkMode ? 'rgba(52, 211, 153, 0.22)' : 'rgba(5, 150, 105, 0.14)',
    buttonBackgroundActive: isDarkMode ? '#34d399' : '#059669',
    toggleBackground: isDarkMode ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.16)',
    toggleBackgroundChecked: isDarkMode ? '#34d399' : '#059669',
    toggleBackgroundDisabled: isDarkMode ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.10)',

    // Text colors
    primaryText: isDarkMode ? '#f1f5f9' : '#0f172a',
    secondaryText: isDarkMode ? '#94a3b8' : '#64748b',
    disabledText: isDarkMode ? '#64748b' : '#94a3b8',

    // Border colors
    borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.10)',
    dividerColor: isDarkMode ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.07)',

    // Shadow
    boxShadow: isDarkMode
      ? '0 18px 44px rgba(0, 0, 0, 0.58), 0 4px 14px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.06)'
      : '0 14px 36px rgba(15, 23, 42, 0.12), 0 3px 10px rgba(15, 23, 42, 0.06)',
    innerShadow: isDarkMode ? 'inset 0 1px 2px rgba(0, 0, 0, 0.24)' : 'inset 0 1px 2px rgba(15, 23, 42, 0.04)',
  };
  useInjectStyles();
  const [state, setState] = useState<MCPToggleState>(() => {
    // Initialize state with current MCP state from store
    const initialState = toggleStateManager.getState();
    return {
      ...initialState,
      mcpEnabled: mcpEnabledFromStore // Use the persistent MCP state from store
    };
  });
  // Instructions come directly from the global state (managed by Instructions panel in sidebar)
  const [instructions, setInstructions] = useState(instructionsState.instructions || '');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const [insertStatus, setInsertStatus] = useState<'idle' | 'inserted' | 'noAdapter' | 'noContent' | 'failed'>('idle');
  const [attachStatus, setAttachStatus] = useState<'idle' | 'attached' | 'noFile' | 'notSupported' | 'error'>('idle');
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [showInstructionsPreview, setShowInstructionsPreview] = useState(false);
  const [isHoverOverlayVisible, setIsHoverOverlayVisible] = useState(false);
  const [hoverOverlayPosition, setHoverOverlayPosition] = useState({ x: 0, y: 0 });
  const [isSidebarVisible, setIsSidebarVisible] = useState<boolean>(() =>
    readLiveSidebarVisibility(storeSidebarVisible),
  ); // Track sidebar visibility
  const [remindStatus, setRemindStatus] = useState<'idle' | 'reminded' | 'noAdapter' | 'noTools' | 'failed'>('idle');
  const popoverRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hoverTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const hoverOverlayRef = useRef<HTMLDivElement>(null);

  // Standalone tab-picker flyout (opened by hovering either "Tabs" affordance).
  const [isTabPanelOpen, setIsTabPanelOpen] = useState(false);
  const [tabPanelAnchor, setTabPanelAnchor] = useState<DOMRect | null>(null);
  const tabPanelTriggerRef = useRef<HTMLElement | null>(null);
  const tabOpenTimerRef = useRef<NodeJS.Timeout | null>(null);
  const tabCloseTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Update state from manager
  const updateState = useCallback(() => {
    const currentState = toggleStateManager.getState();
    setState(prevState => ({
      ...currentState,
      mcpEnabled: mcpEnabledFromStore // Always sync with persistent MCP state from store
    }));
  }, [toggleStateManager, mcpEnabledFromStore]);

  // Sync state when MCP state changes from store (e.g., from other UI components or on page load)
  useEffect(() => {
    logger.debug(`MCP state changed to: ${mcpEnabledFromStore}, updating MCP toggle UI`);
    setState(prevState => {
      const newState = {
        ...prevState,
        mcpEnabled: mcpEnabledFromStore
      };
      logger.debug(`State updated:`, newState);
      return newState;
    });
  }, [mcpEnabledFromStore]);

  // Subscribe to global instructions state changes (Instructions panel is source of truth)
  useEffect(() => {
    // Initial sync
    setInstructions(instructionsState.instructions || '');
    
    // Subscribe to changes in the global instructions state
    const unsubscribe = instructionsState.subscribe(newInstructions => {
      setInstructions(newInstructions);
    });

    // Clean up subscription on unmount
    return () => {
      unsubscribe();
    };
  }, []);

  // Initialize and sync popover state with persistent MCP state from store
  useEffect(() => {
    // Force initial state sync to ensure popover reflects current persistent MCP state
    const currentToggleState = toggleStateManager.getState();
    logger.debug(`Initial state sync - toggleManager: ${currentToggleState.mcpEnabled}, store MCP: ${mcpEnabledFromStore}`);

    // Sync automation state from user preferences
    const syncedState = {
      ...currentToggleState,
      mcpEnabled: mcpEnabledFromStore, // Always prioritize persistent MCP state from store
      autoInsert: preferences.autoInsert || false,
      autoSubmit: preferences.autoSubmit || false,
      autoExecute: preferences.autoExecute || false,
    };

    setState(syncedState);

    // Also sync the legacy toggle state manager
    toggleStateManager.setAutoInsert(preferences.autoInsert || false);
    toggleStateManager.setAutoSubmit(preferences.autoSubmit || false);
    toggleStateManager.setAutoExecute(preferences.autoExecute || false);
  }, [toggleStateManager, mcpEnabledFromStore, preferences.autoInsert, preferences.autoSubmit, preferences.autoExecute]); // Include dependencies


  // Reactively sync sidebar visibility when Zustand store updates (e.g. 'on-click' mode or toolbar popup)
  useEffect(() => {
    setIsSidebarVisible(readLiveSidebarVisibility(storeSidebarVisible));
  }, [storeSidebarVisible, readLiveSidebarVisibility]);

  // Track sidebar visibility from window.activeSidebarPlugin / activeSidebarManager and custom events
  useEffect(() => {
    // Listen for sidebar visibility changes via custom events
    const handleSidebarVisibilityChange = (event: CustomEvent) => {
      const visible = Boolean(event.detail?.visible);
      logger.debug(`Sidebar visibility changed to: ${visible}`);
      setIsSidebarVisible(visible);
    };

    window.addEventListener('ui:sidebar-toggle' as any, handleSidebarVisibilityChange);

    // Also poll live visibility in case host DOM or shadow root state changed externally
    const checkSidebarVisibility = () => {
      setIsSidebarVisible(readLiveSidebarVisibility(storeSidebarVisible));
    };

    checkSidebarVisibility();
    const intervalId = setInterval(checkSidebarVisibility, 1000);

    return () => {
      window.removeEventListener('ui:sidebar-toggle' as any, handleSidebarVisibilityChange);
      clearInterval(intervalId);
    };
  }, [readLiveSidebarVisibility, storeSidebarVisible]);

  // Handlers for toggles
  const handleMCP = (checked: boolean) => {
    logger.debug(`MCP toggle changed to: ${checked}`);
    
    // Update the persistent MCP state in store (this will automatically control sidebar visibility)
    setMCPEnabled(checked, 'mcp-popover-user-toggle');
    
    // Also inform the legacy toggle state manager for compatibility
    toggleStateManager.setMCPEnabled(checked);
    
    // State will be updated automatically through the MCP state effect
  };

  const handleAutoInsert = (checked: boolean) => {
    logger.debug(`Auto Insert toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoInsert: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoInsert(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleAutoSubmit = (checked: boolean) => {
    logger.debug(`Auto Submit toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoSubmit: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoSubmit(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleAutoExecute = (checked: boolean) => {
    logger.debug(`Auto Execute toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoExecute: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoExecute(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  // Action buttons
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(instructions);
      setCopyStatus('copied');
      setTimeout(() => setCopyStatus('idle'), 1200);
    } catch {
      setCopyStatus('error');
      setTimeout(() => setCopyStatus('idle'), 1200);
    }
  };


  const handleInsert = async () => {
    if (!instructions.trim()) {
      setInsertStatus('noContent');
      setTimeout(() => setInsertStatus('idle'), 1200);
      return;
    }

    // Add more detailed debugging
    logger.debug(`handleInsert called - isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, insertText: ${!!insertText}`);
    if (activePlugin) {
      logger.debug(`Active plugin details:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasInsertText: !!activePlugin.insertText
      });
    }

    // Try with a small delay first to allow state to propagate
    if (!isAdapterActive || !activePlugin || !insertText) {
      logger.debug(`Adapter not immediately ready, waiting 100ms and retrying...`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (isAdapterActive && activePlugin && insertText) {
      try {
        logger.debug(`Attempting to insert text using ${activePlugin.name} adapter`);
        const success = await insertText(instructions, { source: 'instructions' });
        if (success) {
          telemetry('instructions');
          setInsertStatus('inserted');
          logger.debug(`Text inserted successfully using ${activePlugin.name} adapter`);
        } else {
          setInsertStatus('failed');
          logger.warn(`Text insertion failed using ${activePlugin.name} adapter`);
        }
      } catch (error) {
        logger.error(`Error inserting text:`, error);
        setInsertStatus('failed');
      }
    } else {
      setInsertStatus('noAdapter');
      logger.warn(`No active adapter available for text insertion. isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, insertText: ${!!insertText}`);
      if (activePlugin) {
        logger.warn(`Active plugin details:`, {
          name: activePlugin.name,
          capabilities: activePlugin.capabilities,
          hasInsertTextMethod: !!activePlugin.insertText
        });
      }
    }
    setTimeout(() => setInsertStatus('idle'), 1200);
  };


  const handleToggleSidebar = async () => {
    const currentlyVisible = readLiveSidebarVisibility(isSidebarVisible);
    const nextVisible = !currentlyVisible;
    logger.debug(`Toggle sidebar requested. Current state: ${currentlyVisible} -> ${nextVisible}`);

    try {
      const plugin = (window as any).activeSidebarPlugin;
      const manager = (window as any).activeSidebarManager;

      if (plugin && typeof plugin.showSidebar === 'function' && typeof plugin.hideSidebar === 'function') {
        if (currentlyVisible) {
          logger.debug('[MCPPopover] Hiding sidebar via activeSidebarPlugin');
          plugin.hideSidebar();
        } else {
          logger.debug('[MCPPopover] Showing sidebar via activeSidebarPlugin(force=true)');
          await plugin.showSidebar(true);
        }
      } else if (manager) {
        if (currentlyVisible) {
          logger.debug('[MCPPopover] Hiding sidebar via activeSidebarManager');
          await manager.hide();
        } else {
          logger.debug('[MCPPopover] Showing sidebar via activeSidebarManager');
          await manager.show(true);
        }
      } else {
        logger.warn('[MCPPopover] activeSidebarPlugin/activeSidebarManager not available, using fallback');
        // Fallback: Use Zustand store directly
        const { useUIStore } = await import('../../stores/ui.store');
        const store = useUIStore.getState();
        store.setSidebarVisibility(nextVisible, 'mcp-popover-toggle');
      }

      // Sync local state immediately with live visibility for responsive UI
      setIsSidebarVisible(readLiveSidebarVisibility(nextVisible));
    } catch (error) {
      logger.error('[MCPPopover] Error toggling sidebar:', error);
    }
  };

  const handleRemind = async () => {
    const { availableTools, enabledTools, isLoadingEnablement } = useToolStore.getState();
    const shouldFilter = enabledTools instanceof Set && (!isLoadingEnablement || enabledTools.size > 0);
    const activeTools = shouldFilter
      ? availableTools.filter(t => enabledTools.has(t.name))
      : availableTools;
    const reminder = generateInstructionReminder(activeTools, preferences.useRtkWithWebCodex || false);

    if (!reminder.trim()) {
      setRemindStatus('noTools');
      setTimeout(() => setRemindStatus('idle'), 1200);
      return;
    }

    if (!isAdapterActive || !activePlugin || !insertText) {
      logger.debug('Adapter not immediately ready for reminder, waiting 100ms and retrying...');
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (isAdapterActive && activePlugin && insertText) {
      try {
        const success = await insertText(reminder, { source: 'instructions', label: t('chips.mcpReminder') });
        if (success) {
          telemetry('instructions');
          setRemindStatus('reminded');
          logger.debug(`Reminder inserted successfully using ${activePlugin.name} adapter (${reminder.length} chars)`);
        } else {
          setRemindStatus('failed');
          logger.warn(`Reminder insertion failed using ${activePlugin.name} adapter`);
        }
      } catch (error) {
        logger.error('Error inserting reminder:', error);
        setRemindStatus('failed');
      }
    } else {
      setRemindStatus('noAdapter');
      logger.warn('No active adapter available for reminder insertion');
    }
    setTimeout(() => setRemindStatus('idle'), 1200);
  };

  const handleAttach = async () => {
    // Add more detailed debugging
    logger.debug(`handleAttach called - isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, attachFile: ${!!attachFile}`);
    if (activePlugin) {
      logger.debug(`Active plugin details for attach:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasAttachFile: !!activePlugin.attachFile,
        supportsFileAttachment: activePlugin.capabilities.includes('file-attachment')
      });
    }

    if (!instructions.trim()) {
      setAttachStatus('noFile');
      setTimeout(() => setAttachStatus('idle'), 1200);
      return;
    }

    // Try with a small delay first to allow state to propagate
    if (!isAdapterActive || !activePlugin || !attachFile) {
      logger.debug(`Adapter not immediately ready for attachment, waiting 100ms and retrying...`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (isAdapterActive && activePlugin && attachFile) {
      if (!activePlugin.capabilities.includes('file-attachment')) {
      setAttachStatus('notSupported');
      logger.warn(`File attachment not supported by ${activePlugin.name} adapter`);
      return;
      }

      const isPerplexity = activePlugin.name === 'Perplexity';
      const isGemini = activePlugin.name === 'Gemini';
      let fileType = isPerplexity || isGemini ? 'text/plain' : 'text/markdown';
      const fileExtension = fileType === 'text/plain' ? '.txt' : '.md';
      const fileName = `mcp_superassistant_instructions${fileExtension}`;
      const file = new File([instructions], fileName, { type: fileType });
      try {
      logger.debug(`Attempting to attach file using ${activePlugin.name} adapter`);
      const success = await attachFile(file);
      if (success) {
        setAttachStatus('attached');
        logger.debug(`File attached successfully using ${activePlugin.name} adapter`);
      } else {
        setAttachStatus('error');
        logger.warn(`File attachment failed using ${activePlugin.name} adapter`);
      }
      } catch (error) {
      logger.error(`Error attaching file:`, error);
      setAttachStatus('error');
      }
    } else {
      setAttachStatus('noFile');
      logger.warn(`Cannot attach file. isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, attachFile: ${!!attachFile}`);
      if (activePlugin) {
      logger.warn(`Active plugin details:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasAttachFileMethod: !!activePlugin.attachFile
      });
      }
    }
    setTimeout(() => setAttachStatus('idle'), 1200);
  };

  // Update hover overlay position
  const updateHoverOverlayPosition = useCallback(() => {
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const overlayWidth = 150; // fixed width from CSS (updated for 4 buttons)
      const overlayHeight = 180; // approximate height for 4 buttons

      // Calculate position above the button
      let x = rect.right - overlayWidth + 10; // Align to right edge with some offset
      let y = rect.top - overlayHeight - 10; // Position above with gap

      // Keep within viewport bounds
      const viewportWidth = window.innerWidth;
      
      // Adjust horizontal position if going off screen
      if (x < 10) {
        x = 10;
      } else if (x + overlayWidth > viewportWidth - 10) {
        x = viewportWidth - overlayWidth - 10;
      }
      
      // Adjust vertical position if going off screen
      if (y < 10) {
        y = rect.bottom + 10; // Position below if not enough space above
      }
      
      setHoverOverlayPosition({ x, y });
    }
  }, []);

  // Hover overlay handlers
  const handleMouseEnter = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
    }
    updateHoverOverlayPosition();
    setIsHoverOverlayVisible(true);
  }, [updateHoverOverlayPosition]);

  const handleMouseLeave = useCallback(() => {
    hoverTimeoutRef.current = setTimeout(() => {
      setIsHoverOverlayVisible(false);
    }, 200);
  }, []);

  const handleHoverOverlayEnter = () => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
    }
  };

  const handleHoverOverlayLeave = () => {
    setIsHoverOverlayVisible(false);
  };

  // --- Standalone tab-picker flyout: open-state + hover-intent helpers ---
  const cancelTabPanelOpen = useCallback(() => {
    if (tabOpenTimerRef.current) {
      clearTimeout(tabOpenTimerRef.current);
      tabOpenTimerRef.current = null;
    }
  }, []);

  const cancelTabPanelClose = useCallback(() => {
    if (tabCloseTimerRef.current) {
      clearTimeout(tabCloseTimerRef.current);
      tabCloseTimerRef.current = null;
    }
  }, []);

  const openTabPanel = useCallback(
    (el: HTMLElement) => {
      cancelTabPanelOpen();
      cancelTabPanelClose();
      tabPanelTriggerRef.current = el;
      setTabPanelAnchor(el.getBoundingClientRect());
      setIsTabPanelOpen(true);
    },
    [cancelTabPanelOpen, cancelTabPanelClose],
  );

  const closeTabPanel = useCallback(() => {
    cancelTabPanelOpen();
    cancelTabPanelClose();
    setIsTabPanelOpen(false);
  }, [cancelTabPanelOpen, cancelTabPanelClose]);

  const scheduleTabPanelOpen = useCallback(
    (el: HTMLElement) => {
      cancelTabPanelOpen();
      cancelTabPanelClose();
      tabOpenTimerRef.current = setTimeout(() => openTabPanel(el), 150);
    },
    [cancelTabPanelOpen, cancelTabPanelClose, openTabPanel],
  );

  const scheduleTabPanelClose = useCallback(() => {
    cancelTabPanelOpen();
    cancelTabPanelClose();
    tabCloseTimerRef.current = setTimeout(() => setIsTabPanelOpen(false), 300);
  }, [cancelTabPanelOpen, cancelTabPanelClose]);

  // Live rect while the trigger is connected; frozen anchor once it unmounts (overlay).
  const getTabPanelAnchorRect = useCallback(
    () =>
      tabPanelTriggerRef.current?.isConnected
        ? tabPanelTriggerRef.current.getBoundingClientRect()
        : (tabPanelAnchor as DOMRect),
    [tabPanelAnchor],
  );

  // Trigger hover/click handlers (shared by both "Tabs" affordances).
  const handleTabTriggerEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      cancelTabPanelClose();
      if (!isTabPanelOpen) scheduleTabPanelOpen(e.currentTarget);
    },
    [cancelTabPanelClose, isTabPanelOpen, scheduleTabPanelOpen],
  );

  const handleTabTriggerLeave = useCallback(() => {
    cancelTabPanelOpen();
    if (isTabPanelOpen) scheduleTabPanelClose();
  }, [cancelTabPanelOpen, isTabPanelOpen, scheduleTabPanelClose]);

  const handleTabTriggerClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      cancelTabPanelOpen();
      if (isTabPanelOpen) closeTabPanel();
      else openTabPanel(e.currentTarget);
    },
    [cancelTabPanelOpen, isTabPanelOpen, closeTabPanel, openTabPanel],
  );

  // Pointer entered the panel: keep it open, and keep the hover overlay alive so it
  // doesn't vanish mid-path when the panel was opened from it.
  const handleTabPanelPointerEnter = useCallback(() => {
    cancelTabPanelClose();
    handleHoverOverlayEnter();
  }, [cancelTabPanelClose]);

  // Popover show/hide logic
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const hit = (el: Element | null | undefined): boolean =>
        Boolean(el && (path.includes(el) || (target ? el.contains(target) : false)));

      // Check if click is outside both the button and the popover (composedPath handles Shadow DOM retargeting)
      const isButtonClick = hit(buttonRef.current);
      const isPopoverClick = hit(popoverRef.current);
      const isPortalClick = hit(document.getElementById('mcp-popover-portal'));
      const isTabPanelClick = hit(document.getElementById('mcp-tab-flyout'));

      if (!isButtonClick && !isPopoverClick && !isPortalClick && !isTabPanelClick) {
        setIsPopoverOpen(false);
      }
    };

    let attachTimer: ReturnType<typeof setTimeout> | null = null;
    if (isPopoverOpen) {
      // Add a slight delay to avoid immediate trigger
      attachTimer = setTimeout(() => {
        document.addEventListener('mousedown', handleClickOutside);
      }, 10);
    } else {
      document.removeEventListener('mousedown', handleClickOutside);
    }

    return () => {
      if (attachTimer !== null) {
        clearTimeout(attachTimer);
      }
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isPopoverOpen]);

  // Update hover overlay position on scroll/resize
  useEffect(() => {
    if (isHoverOverlayVisible) {
      updateHoverOverlayPosition();
      
      const handleScrollResize = () => {
        updateHoverOverlayPosition();
      };
      
      window.addEventListener('scroll', handleScrollResize, true);
      window.addEventListener('resize', handleScrollResize);
      
      return () => {
        window.removeEventListener('scroll', handleScrollResize, true);
        window.removeEventListener('resize', handleScrollResize);
      };
    }
    return undefined;
  }, [isHoverOverlayVisible, updateHoverOverlayPosition]);

  // Cleanup hover + tab-panel timers on unmount
  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
      if (tabOpenTimerRef.current) clearTimeout(tabOpenTimerRef.current);
      if (tabCloseTimerRef.current) clearTimeout(tabCloseTimerRef.current);
    };
  }, []);

  // Derived disabled states
  const autoInsertDisabled = !state.mcpEnabled;
  const autoSubmitDisabled = !state.mcpEnabled || !state.autoInsert;
  const autoExecuteDisabled = !state.mcpEnabled;

  // Determine button styling based on adapter configuration
  const buttonClassName = adapterButtonConfig?.className
    ? `${adapterButtonConfig.className}${state.mcpEnabled && adapterButtonConfig.activeClassName ? ` ${adapterButtonConfig.activeClassName}` : ''}`
    : `mcp-main-button${state.mcpEnabled ? '' : ' inactive'}`;

  const buttonContent = adapterButtonConfig?.contentClassName ? (
    <span className={adapterButtonConfig.contentClassName}>
      <img
        src={chrome.runtime.getURL('icon.svg')}
        alt="MCP Logo"
        className={adapterButtonConfig.iconClassName || ''}
        style={{ width: '20px', height: '20px' }}
      />
      <span className={adapterButtonConfig.textClassName || ''}>MCP</span>
    </span>
  ) : (
    <>
      <img
        src={chrome.runtime.getURL('icon.svg')}
        alt="MCP Logo"
        style={{ width: '20px', height: '20px', marginRight: '1px', verticalAlign: 'middle' }}
      />
      MCP
    </>
  );

  const copyLabel =
    copyStatus === 'copied'
      ? t('popover.copied')
      : copyStatus === 'error'
        ? t('common.error')
        : t('common.copy');

  const insertLabel =
    insertStatus === 'inserted'
      ? t('popover.inserted')
      : insertStatus === 'noAdapter'
        ? t('popover.noAdapter')
        : insertStatus === 'noContent'
          ? t('popover.noContent')
          : insertStatus === 'failed'
            ? t('common.failed')
            : t('popover.insert');

  const attachLabel =
    attachStatus === 'attached'
      ? t('popover.attached')
      : attachStatus === 'noFile'
        ? t('popover.noFile')
        : attachStatus === 'notSupported'
          ? t('popover.notSupported')
          : attachStatus === 'error'
            ? t('common.error')
            : t('popover.attach');

  const remindLabel =
    remindStatus === 'reminded'
      ? t('popover.reminded')
      : remindStatus === 'noAdapter'
        ? t('popover.noAdapter')
        : remindStatus === 'noTools'
          ? t('popover.noTools')
          : remindStatus === 'failed'
            ? t('common.failed')
            : t('popover.remind');

  return (
    <div className="mcp-popover-container" id="mcp-popover-container" ref={containerRef}>
      <div 
        style={{ position: 'relative', display: 'inline-block' }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <button
          className={buttonClassName}
          aria-label={t('popover.mainButtonAria', {
            state: state.mcpEnabled ? t('popover.stateActive') : t('popover.stateInactive'),
          })}
          title={t('popover.mainButtonTitle', {
            state: state.mcpEnabled ? t('popover.stateSidebarVisible') : t('popover.stateSidebarHidden'),
          })}
          type="button"
          ref={buttonRef}
          onClick={() => setIsPopoverOpen(!isPopoverOpen)}>
          {buttonContent}
        </button>
      </div>
      
      {/* Hover overlay portal */}
      {isHoverOverlayVisible && createPortal(
        <div 
          className={`mcp-hover-overlay ${isHoverOverlayVisible ? 'visible' : ''}`}
          ref={hoverOverlayRef}
          onMouseEnter={handleHoverOverlayEnter}
          onMouseLeave={handleHoverOverlayLeave}
          style={{
            left: `${hoverOverlayPosition.x}px`,
            top: `${hoverOverlayPosition.y}px`,
          }}
        >
          <button
            className="mcp-hover-button"
            onClick={handleInsert}
            title={t('popover.insertTooltip')}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
            </svg>
            {t('popover.insert')}
          </button>
          <button
            className="mcp-hover-button"
            onClick={handleRemind}
            title={t('popover.remindTooltip')}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/>
            </svg>
            {remindLabel}
          </button>
          <button
            className="mcp-hover-button"
            onClick={handleAttach}
            title={t('popover.attachTooltip')}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z"/>
            </svg>
            {t('popover.attach')}
          </button>
          <button
            className="mcp-hover-button"
            onClick={handleToggleSidebar}
            title={isSidebarVisible ? t('popover.hideSidebarTooltip') : t('popover.showSidebarTooltip')}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              {isSidebarVisible ? (
                // Eye-off icon (hide)
                <path d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/>
              ) : (
                // Eye icon (show)
                <path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>
              )}
            </svg>
            {isSidebarVisible ? t('popover.hideSidebar') : t('popover.showSidebar')}
          </button>
          <button
            className="mcp-hover-button"
            onClick={() => setIsPopoverOpen(!isPopoverOpen)}
            title={t('popover.configureTooltip')}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.82,11.69,4.82,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>
            </svg>
            {t('popover.configure')}
          </button>
        </div>,
        document.body
      )}
      <PopoverPortal isOpen={isPopoverOpen} triggerRef={buttonRef}>
        <div
          className="mcp-popover position-above"
          ref={popoverRef}
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: '272px',
            padding: 0,
            position: 'relative',
            borderRadius: '14px',
            boxShadow: theme.boxShadow,
            overflow: 'hidden',
            background: theme.mainBackground,
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
            border: `1px solid ${theme.borderColor}`,
          }}>
          {/* Compact Obsidian Glass Header */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 10px 9px 12px',
              borderBottom: `1px solid ${theme.dividerColor}`,
              background: isDarkMode
                ? 'linear-gradient(180deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0) 100%)'
                : 'linear-gradient(180deg, rgba(15,23,42,0.025) 0%, rgba(15,23,42,0) 100%)',
            }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
              <span
                style={{
                  width: '18px',
                  height: '18px',
                  borderRadius: '6px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: isDarkMode
                    ? 'linear-gradient(135deg, rgba(52,211,153,0.22), rgba(99,102,241,0.22))'
                    : 'linear-gradient(135deg, rgba(5,150,105,0.14), rgba(79,70,229,0.14))',
                  border: `1px solid ${isDarkMode ? 'rgba(52,211,153,0.30)' : 'rgba(5,150,105,0.24)'}`,
                  color: isDarkMode ? '#6ee7b7' : '#059669',
                  flexShrink: 0,
                }}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 3l2.6 6.4L21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6L12 3z" />
                </svg>
              </span>
              <span
                style={{
                  fontWeight: 600,
                  fontSize: '12.5px',
                  letterSpacing: '0.01em',
                  color: theme.primaryText,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}>
                {t('popover.instructionsTitle')}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
              <button
                className={`mcp-popover-header-btn${isSidebarVisible ? ' active' : ''}`}
                onClick={handleToggleSidebar}
                aria-label={isSidebarVisible ? t('popover.hideSidebar') : t('popover.showSidebar')}
                title={isSidebarVisible ? t('popover.hideSidebarTooltip') : t('popover.showSidebarTooltip')}
                type="button">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <line x1="15" y1="4" x2="15" y2="20" />
                  {isSidebarVisible && <path d="M18 10l-1.5 2 1.5 2" />}
                  {!isSidebarVisible && <path d="M17 10l1.5 2-1.5 2" />}
                </svg>
              </button>
              <button
                className="mcp-close-button"
                onClick={() => setIsPopoverOpen(false)}
                aria-label={t('common.close')}
                title={t('common.close')}
                type="button">
                ✕
              </button>
            </div>
          </div>

          {/* Body */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              padding: '10px',
              gap: '10px',
              boxSizing: 'border-box',
            }}>
            {/* Quick Actions 2x2 hairline pill grid */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '6px',
              }}>
              <button
                className="mcp-instruction-btn"
                style={{
                  padding: '7px 8px',
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleInsert}
                title={t('popover.insertTooltip')}
                onMouseEnter={e => {
                  e.currentTarget.style.background = theme.buttonBackground;
                  e.currentTarget.style.borderColor = theme.buttonBackgroundActive;
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = theme.secondaryBackground;
                  e.currentTarget.style.borderColor = theme.borderColor;
                }}
                type="button">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                {insertLabel}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  padding: '7px 8px',
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleRemind}
                title={t('popover.remindTooltip')}
                onMouseEnter={e => {
                  e.currentTarget.style.background = theme.buttonBackground;
                  e.currentTarget.style.borderColor = theme.buttonBackgroundActive;
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = theme.secondaryBackground;
                  e.currentTarget.style.borderColor = theme.borderColor;
                }}
                type="button">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                </svg>
                {remindLabel}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  padding: '7px 8px',
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleAttach}
                title={t('popover.attachTooltip')}
                onMouseEnter={e => {
                  e.currentTarget.style.background = theme.buttonBackground;
                  e.currentTarget.style.borderColor = theme.buttonBackgroundActive;
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = theme.secondaryBackground;
                  e.currentTarget.style.borderColor = theme.borderColor;
                }}
                type="button">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
                {attachLabel}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  padding: '7px 8px',
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleCopy}
                onMouseEnter={e => {
                  e.currentTarget.style.background = theme.buttonBackground;
                  e.currentTarget.style.borderColor = theme.buttonBackgroundActive;
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = theme.secondaryBackground;
                  e.currentTarget.style.borderColor = theme.borderColor;
                }}
                type="button">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
                {copyLabel}
              </button>
            </div>

            {/* Miniature glass toggle group */}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                borderRadius: '10px',
                border: `1px solid ${theme.dividerColor}`,
                background: theme.secondaryBackground,
                overflow: 'hidden',
              }}>
              <ToggleItem id="mcp-toggle" label={t('popover.toggleMcp')} checked={state.mcpEnabled} disabled={false} onChange={handleMCP} />
              <ToggleItem
                id="auto-execute-toggle"
                label={t('popover.toggleAutoExecute')}
                checked={state.autoExecute}
                disabled={autoExecuteDisabled}
                onChange={handleAutoExecute}
              />
              <ToggleItem
                id="auto-insert-toggle"
                label={t('popover.toggleAutoInsert')}
                checked={state.autoInsert}
                disabled={autoInsertDisabled}
                onChange={handleAutoInsert}
              />
              <ToggleItem
                id="auto-submit-toggle"
                label={t('popover.toggleAutoSubmit')}
                checked={state.autoSubmit}
                disabled={autoSubmitDisabled}
                onChange={handleAutoSubmit}
              />
            </div>

            {/* Footer controls: Tabs flyout + collapsible instructions preview */}
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                className="mcp-instruction-btn"
                data-mcp-tabs-trigger="true"
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  border: `1px solid ${isTabPanelOpen ? theme.buttonBackgroundActive : theme.borderColor}`,
                  background: isTabPanelOpen ? theme.buttonBackground : theme.secondaryBackground,
                  color: theme.primaryText,
                  cursor: 'pointer',
                }}
                onClick={handleTabTriggerClick}
                onMouseEnter={e => {
                  e.currentTarget.style.background = theme.buttonBackground;
                  handleTabTriggerEnter(e);
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = isTabPanelOpen ? theme.buttonBackground : theme.secondaryBackground;
                  handleTabTriggerLeave();
                }}
                type="button">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
                  <path d="M3 5h10v2H3V5zm0 4h10v2H3V9zm0 4h7v2H3v-2zm14-8h4v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
                </svg>
                {t('popover.tabs')}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  padding: '6px 10px',
                  border: `1px solid ${showInstructionsPreview ? theme.buttonBackgroundActive : theme.borderColor}`,
                  background: showInstructionsPreview ? theme.buttonBackground : theme.secondaryBackground,
                  color: showInstructionsPreview ? theme.primaryText : theme.secondaryText,
                  cursor: 'pointer',
                }}
                onClick={() => setShowInstructionsPreview(prev => !prev)}
                title={t('popover.instructionsTitle')}
                type="button">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{
                    transform: showInstructionsPreview ? 'rotate(180deg)' : 'rotate(0deg)',
                    transition: 'transform 150ms ease',
                  }}>
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
            </div>

            {showInstructionsPreview && (
              <div
                className="mcp-instructions-container"
                style={{
                  maxHeight: 140,
                  overflowY: 'auto',
                  overflowX: 'auto',
                  whiteSpace: 'pre-wrap',
                  boxShadow: theme.innerShadow,
                }}>
                {instructions || (
                  <div
                    style={{
                      color: theme.secondaryText,
                      fontStyle: 'italic',
                      padding: '6px',
                      textAlign: 'center',
                    }}>
                    {!instructionsState.instructions
                      ? t('popover.loadingInstructions')
                      : t('popover.generatingInstructions')}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </PopoverPortal>
      {isTabPanelOpen && tabPanelAnchor && (
        <TabPickerPanel
          theme={theme}
          anchorRect={tabPanelAnchor}
          getAnchorRect={getTabPanelAnchorRect}
          onClose={closeTabPanel}
          onPointerEnter={handleTabPanelPointerEnter}
          onPointerLeave={scheduleTabPanelClose}
        />
      )}
    </div>
  );
};

export default MCPPopover;
