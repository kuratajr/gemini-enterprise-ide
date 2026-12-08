import { isDarkTheme } from '../utils/themeDetector';

// Determine if dark theme should be used
const useDarkTheme = isDarkTheme();

// Per-host CSS-variable overrides so the block reads as "native" on each site.
// Only override what visibly clashes (font-family, radius, dark bg).
const HOST_OVERRIDES: Record<string, string> = {
  'gemini.google.com': `.function-block{--border-radius-lg:16px;--font-system:'Google Sans',Roboto,sans-serif;}`,
  'business.gemini.google': `.function-block{--border-radius-lg:12px;--font-system:'Google Sans',Roboto,sans-serif;} :host([data-mcp-replaced="true"]) .sticky-container,:host([data-mcp-replaced="true"]) .code-block-header,:host([data-mcp-replaced="true"]) .code-block-content{display:none!important;} :host([data-mcp-result-collapsed="true"]) > div:not(.mcp-result-mount){display:none!important;}`,
  'aistudio.google.com': `.function-block{--border-radius-lg:12px;--font-system:'Google Sans',Roboto,sans-serif;}`,
  'chatgpt.com': `.function-block{--border-radius-lg:12px;} .function-block.theme-dark{--dark-bg:#303030;--dark-surface:#424242;}`,
  'www.perplexity.ai': `.function-block{--border-radius-lg:8px;--font-system:'FK Grotesk Neue',ui-sans-serif,sans-serif;}`,
  'chat.deepseek.com': `.function-block{--border-radius-lg:12px;}`,
  'grok.com': `.function-block{--border-radius-lg:12px;}`,
};

const baseStyles = `
  /* CSS Custom Properties for Performance — Luxury Compact Obsidian Glass / Alabaster */
  .function-block {
    /* Light theme variables (Alabaster Porcelain) */
    --light-bg: #ffffff;
    --light-text: #0f172a;
    --light-text-secondary: #64748b;
    --light-text-tertiary: #334155;
    --light-border: rgba(15, 23, 42, 0.08);
    --light-border-secondary: rgba(15, 23, 42, 0.06);
    --light-border-tertiary: rgba(15, 23, 42, 0.10);
    --light-shadow: 0 2px 10px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.04);
    --light-surface: #f4f6f9;
    --light-surface-secondary: #f8fafc;
    --light-surface-tertiary: #fafbfc;
    --light-primary: #059669;
    --light-primary-hover: #047857;
    --light-primary-surface: rgba(5, 150, 105, 0.10);
    --light-success: #059669;
    --light-error: #dc2626;
    --light-warning: #d97706;
    
    /* Dark theme variables (Obsidian Glass) */
    --dark-bg: #12151e;
    --dark-text: #eceef4;
    --dark-text-secondary: #94a3b8;
    --dark-text-tertiary: #cbd5e1;
    --dark-border: rgba(255, 255, 255, 0.08);
    --dark-border-secondary: rgba(255, 255, 255, 0.06);
    --dark-border-tertiary: rgba(255, 255, 255, 0.14);
    --dark-shadow: 0 4px 16px rgba(0, 0, 0, 0.32);
    --dark-surface: #181c27;
    --dark-surface-secondary: #141822;
    --dark-surface-tertiary: #0f121a;
    --dark-primary: #34d399;
    --dark-primary-hover: #6ee7b7;
    --dark-primary-surface: rgba(52, 211, 153, 0.14);
    --dark-success: #34d399;
    --dark-error: #f87171;
    --dark-warning: #f59e0b;
    
    /* Common variables */
    --font-mono: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
    --font-system: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, Oxygen, sans-serif;
    --border-radius: 10px;
    --border-radius-sm: 6px;
    --border-radius-lg: 12px;
    --spacing-xs: 4px;
    --spacing-sm: 8px;
    --spacing-md: 12px;
    --spacing-lg: 16px;
    --spacing-xl: 18px;
    --spacing-xxl: 20px;
    --transition-fast: 150ms ease;
    --transition-normal: 200ms cubic-bezier(0.22, 1, 0.36, 1);
    --transition-slow: 250ms ease-in-out;
  }

  /* Base styles with CSS variables and GPU acceleration */
  .function-block {
    margin: var(--spacing-xxl) 0;
    padding: var(--spacing-xl);
    border-radius: var(--border-radius-lg);
    font-family: var(--font-system);
    position: relative;
    transition: box-shadow var(--transition-normal), border-color var(--transition-normal);
    transform: translate3d(0, 0, 0);
    contain: layout style;
    box-sizing: border-box;
    overflow: hidden;
    width: 100%;
    min-width: 0;
  }
  
  /* Theme-specific styles using CSS variables */
  .function-block.theme-light,
  .function-block:not(.theme-dark) {
    background: var(--light-bg);
    color: var(--light-text);
    box-shadow: var(--light-shadow);
    border: 1px solid var(--light-border);
  }
  
  .function-block.theme-dark {
    background: var(--dark-bg);
    color: var(--dark-text);
    box-shadow: var(--dark-shadow);
    border: 1px solid var(--dark-border);
  }
  
  /* Optimized stabilized blocks */
  .function-block-stabilized {
    position: fixed !important;
    z-index: 1000 !important;
    box-shadow: 0 4px 12px rgba(0,0,0,0.2) !important;
    transform: translate3d(0,0,0); /* Hardware acceleration */
  }
  
  /* Optimized function name styles - Always visible header */
  .function-name {
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: var(--spacing-lg);
    position: relative;
    width: 100%;
    max-width: 100%;
    line-height: 1.4;
    padding: 12px;
    margin-bottom: 0;
    transition: all var(--transition-normal);
    cursor: pointer;
    border-radius: var(--border-radius-md) var(--border-radius-md) 0 0;
    will-change: transform, opacity, background-color;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
    box-sizing: border-box;
    overflow: hidden;
  }
  
  /* Left section of function header (function name) */
  .function-name-left {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    flex: 1;
    min-width: 0; /* Allow text truncation */
    max-width: 100%;
    overflow: hidden;
    will-change: transform;
    transform: translate3d(0, 0, 0);
  }
  
  /* Right section of function header (expand button + call-id) */
  .function-name-right {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    flex-shrink: 0;
    max-width: 40%;
    overflow: hidden;
    will-change: transform;
    transform: translate3d(0, 0, 0);
  }
  
  /* Collapsed state - rounded corners all around */
  .function-block:not(.expanded) .function-name {
    border-radius: var(--border-radius-md);
    margin-bottom: 0;
  }
  
  /* Expanded state - rounded top corners only */
  .function-block.expanded .function-name {
    border-radius: var(--border-radius-md) var(--border-radius-md) 0 0;
    border-bottom: 1px solid rgba(0, 0, 0, 0.1);
  }
  
  /* Optimized expand button styles */
  .expand-button {
    background: none;
    border: 1px solid rgba(0, 0, 0, 0.1);
    cursor: pointer;
    padding: 6px;
    border-radius: var(--border-radius-sm);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all var(--transition-normal);
    opacity: 0.8;
    will-change: transform, opacity, box-shadow;
    min-width: 28px;
    height: 28px;
    margin-left: var(--spacing-sm);
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
  }
  
  .expand-button:hover {
    opacity: 1;
    transform: scale(1.05) translate3d(0, 0, 0);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
  }
  
  .expand-button:active {
    transform: scale(0.95) translate3d(0, 0, 0);
  }
  
  .expand-button svg {
    transition: transform var(--transition-normal);
    will-change: transform;
  }
  
  /* Consolidated expand button theme styles */
  .function-block.theme-light .expand-button,
  .function-block:not(.theme-dark) .expand-button {
    color: var(--light-text-secondary);
    border-color: rgba(26, 115, 232, 0.2);
    background-color: rgba(26, 115, 232, 0.05);
  }
  
  .function-block.theme-light .expand-button:hover,
  .function-block:not(.theme-dark) .expand-button:hover {
    color: var(--light-primary);
    background-color: rgba(26, 115, 232, 0.1);
    border-color: rgba(26, 115, 232, 0.4);
  }
  
  .function-block.theme-dark .expand-button {
    color: var(--dark-text-secondary);
    border-color: rgba(138, 180, 248, 0.2);
    background-color: rgba(138, 180, 248, 0.05);
  }
  
  .function-block.theme-dark .expand-button:hover {
    color: var(--dark-primary);
    background-color: rgba(138, 180, 248, 0.1);
    border-color: rgba(138, 180, 248, 0.4);
  }
  
  /* Optimized expandable content with smooth animations */
  .expandable-content {
    overflow: hidden;
    width: 100%;
    box-sizing: border-box;
    transition: max-height 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94), 
                opacity 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94),
                padding 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94),
                border-color 0.3s ease-out;
    will-change: max-height, opacity, padding;
    border: 1px solid transparent;
    border-top: none;
    border-radius: 0 0 var(--border-radius-md) var(--border-radius-md);
    background-color: rgba(0, 0, 0, 0.02);
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
    max-height: 0;
    opacity: 0;
    padding: 0 12px;
  }
  
  /* Enhanced auto-expanded state for streaming content */
  .function-block.auto-expanded .expandable-content {
    animation: smoothExpand 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94) forwards;
  }
  
  @keyframes smoothExpand {
    from {
      max-height: 0;
      opacity: 0;
      padding: 0 12px;
    }
    to {
      max-height: 2000px;
      opacity: 1;
      padding: 12px;
    }
  }
  
  .function-block:not(.expanded) .expandable-content {
    max-height: 0;
    opacity: 0;
    padding: 0 12px;
    border-color: transparent;
  }
  
  .function-block.expanded .expandable-content {
    max-height: 2000px; /* Large enough to accommodate content */
    opacity: 1;
    padding: 12px;
  }
  
  /* Theme styles for expandable content */
  .function-block.theme-light .expandable-content,
  .function-block:not(.theme-dark) .expandable-content {
    background-color: rgba(26, 115, 232, 0.02);
    border-color: rgba(26, 115, 232, 0.2);
  }
  
  .function-block.theme-dark .expandable-content {
    background-color: rgba(138, 180, 248, 0.02);
    border-color: rgba(138, 180, 248, 0.2);
  }
  
  /* Consolidated theme styles for function name */
  .function-block.theme-light .function-name,
  .function-block:not(.theme-dark) .function-name {
    color: var(--light-primary);
    background-color: rgba(26, 115, 232, 0.05);
    border: 1px solid rgba(26, 115, 232, 0.2);
  }
  
  .function-block.theme-dark .function-name {
    color: var(--dark-primary);
    background-color: rgba(138, 180, 248, 0.05);
    border: 1px solid rgba(138, 180, 248, 0.2);
  }
  
  /* Expanded state border styling */
  .function-block.expanded.theme-light .function-name,
  .function-block.expanded:not(.theme-dark) .function-name {
    border-bottom-color: rgba(26, 115, 232, 0.3);
  }
  
  .function-block.expanded.theme-dark .function-name {
    border-bottom-color: rgba(138, 180, 248, 0.3);
  }
  
  /* Hover effect for function name */
  .function-name:hover {
    opacity: 0.8;
    transform: translateY(-1px) translate3d(0, 0, 0);
  }
  
  /* Function name text styling */
  .function-name-text {
    font-weight: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    will-change: transform;
    transform: translate3d(0, 0, 0);
  }
  
  /* Call ID styling */
  .call-id {
    font-size: 0.85em;
    opacity: 0.7;
    font-weight: 400;
    background-color: rgba(0, 0, 0, 0.05);
    padding: 2px 6px;
    border-radius: var(--border-radius-sm);
    font-family: monospace;
    flex-shrink: 0;
    transition: opacity var(--transition-normal);
    will-change: opacity;
    transform: translate3d(0, 0, 0);
  }
  
  /* Consolidated call ID theme styles */
  .function-block.theme-light .call-id,
  .function-block:not(.theme-dark) .call-id {
    background-color: rgba(26, 115, 232, 0.1);
    color: var(--light-text-secondary);
  }
  
  .function-block.theme-dark .call-id {
    background-color: rgba(138, 180, 248, 0.1);
    color: var(--dark-text-secondary);
  }
  
  .function-block:hover .call-id {
    opacity: 1;
    transform: scale(1.02) translate3d(0, 0, 0);
  }
  
  /* Optimized parameter styles */
  .param-name {
    font-weight: 500;
    margin-top: 14px;
    margin-bottom: 6px;
    padding-left: 2px;
    font-size: 14px;
    display: flex;
    align-items: center;
    contain: layout style;
    will-change: opacity;
    transform: translate3d(0, 0, 0);
  }
  
  /* Consolidated parameter name theme styles */
  .function-block.theme-light .param-name,
  .function-block:not(.theme-dark) .param-name {
    color: var(--light-text);
  }
  
  .function-block.theme-dark .param-name {
    color: var(--dark-text);
  }
  
  /* Optimized parameter value with hardware acceleration */
  .param-value {
    padding: var(--spacing-md) 14px;
    border-radius: var(--border-radius);
    font-family: var(--font-mono);
    white-space: pre-wrap;
    overflow-x: hidden;
    overflow-y: auto;
    word-break: break-word;
    overflow-wrap: break-word;
    font-size: 13px;
    line-height: 1.5;
    max-height: 300px;
    scrollbar-width: thin;
    position: relative;
    pointer-events: auto !important;
    transition: background-color var(--transition-normal), border-color var(--transition-normal);
    border: 1px solid transparent;
    contain: layout style;
    transform: translate3d(0,0,0); /* Hardware acceleration for scrolling */
  }

  /* Specific styles for system message content */
  .system-message-content {
    white-space: pre-wrap !important;
    word-break: break-word !important;
    overflow-wrap: break-word !important;
    font-family: var(--font-system) !important;
  }

  /* Specific styles for function result content */
  .function-result-content {
    white-space: pre-wrap !important;
    word-break: break-word !important;
    overflow-wrap: break-word !important;
  }

  /* Ensure all text content in function results preserves newlines */
  .function-result-text {
    white-space: pre-wrap !important;
    word-break: break-word !important;
    overflow-wrap: break-word !important;
  }
  
  /* Optimized scrollbar styles */
  .param-value::-webkit-scrollbar {
    width: 6px;
    height: 6px;
  }
  
  .param-value::-webkit-scrollbar-track {
    background: transparent;
    margin: var(--spacing-xs);
  }
  
  .param-value::-webkit-scrollbar-thumb {
    background-color: rgba(0, 0, 0, 0.15);
    border-radius: 20px;
    transition: background-color var(--transition-normal);
  }
  
  .param-value::-webkit-scrollbar-thumb:hover {
    background-color: rgba(0, 0, 0, 0.25);
  }
  
  /* Dark theme scrollbar */
  .function-block.theme-dark .param-value::-webkit-scrollbar-thumb {
    background-color: rgba(255, 255, 255, 0.15);
  }
  
  .function-block.theme-dark .param-value::-webkit-scrollbar-thumb:hover {
    background-color: rgba(255, 255, 255, 0.25);
  }
  
  /* Consolidated parameter value theme styles */
  .function-block.theme-light .param-value,
  .function-block:not(.theme-dark) .param-value {
    background-color: var(--light-surface-secondary);
    border-color: var(--light-border-secondary);
    color: var(--light-text);
  }
  
  .function-block.theme-dark .param-value {
    background-color: var(--dark-surface-secondary);
    border-color: var(--dark-border-secondary);
    color: var(--dark-text);
  }
  
  /* Optimized large content styles */
  .large-content {
    position: relative;
    contain: layout;
  }
  
  .large-content::after,
  .content-truncated {
    display: none;
  }
  
  /* Optimized streaming parameter styles with hardware acceleration */
  .param-value[data-streaming="true"] {
    padding: 0;
    overflow-x: hidden;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    max-height: 300px;
    border-color: rgba(26, 115, 232, 0.3);
    animation: subtle-pulse 2s infinite ease-in-out;
    will-change: border-color, transform;
    transform: translate3d(0,0,0);
    scroll-behavior: smooth !important;
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    position: relative;
  }
  
  /* Fade gradient overlays for smooth streaming effect */
  .param-value[data-streaming="true"]::before,
  .param-value[data-streaming="true"]::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    height: 20px;
    pointer-events: none;
    z-index: 2;
    transition: opacity 0.3s ease;
  }
  
  .param-value[data-streaming="true"]::before {
    top: 0;
    background: linear-gradient(to bottom, 
      rgba(255, 255, 255, 0.9) 0%, 
      rgba(255, 255, 255, 0.7) 50%, 
      transparent 100%);
  }
  
  .param-value[data-streaming="true"]::after {
    bottom: 0;
    background: linear-gradient(to top, 
      rgba(255, 255, 255, 0.9) 0%, 
      rgba(255, 255, 255, 0.7) 50%, 
      transparent 100%);
  }
  
  /* Dark theme fade gradients */
  .function-block.theme-dark .param-value[data-streaming="true"]::before {
    background: linear-gradient(to bottom, 
      rgba(32, 33, 36, 0.9) 0%, 
      rgba(32, 33, 36, 0.7) 50%, 
      transparent 100%);
  }
  
  .function-block.theme-dark .param-value[data-streaming="true"]::after {
    background: linear-gradient(to top, 
      rgba(32, 33, 36, 0.9) 0%, 
      rgba(32, 33, 36, 0.7) 50%, 
      transparent 100%);
  }
  
  /* Enhanced streaming visual feedback */
  .param-value[data-streaming="true"]::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2px;
    background: linear-gradient(90deg, 
      transparent 0%, 
      rgba(26, 115, 232, 0.6) 50%, 
      transparent 100%);
    animation: streamingIndicator 2s infinite linear;
    z-index: 1;
  }
  
  @keyframes streamingIndicator {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }
  
  /* Enhanced streaming content structure */
  .param-value[data-streaming="true"] .content-wrapper {
    flex: 1;
    overflow: hidden;
    position: relative;
    min-height: 50px;
  }
  
  /* Optimized streaming pre element */
  .param-value[data-streaming="true"] > pre,
  .param-value[data-streaming="true"] .content-wrapper > pre {
    margin: 0;
    padding: var(--spacing-md) 14px;
    overflow-x: hidden;
    overflow-y: auto;
    max-height: 300px;
    flex: 1;
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: break-word;
    background-color: inherit;
    color: inherit !important;
    border: none;
    scroll-behavior: smooth;
    contain: layout style;
    transform: translate3d(0,0,0);
    width: 100%;
    min-height: inherit;
    animation: textFlow 0.3s ease-out;
  }
  
  @keyframes textFlow {
    from { opacity: 0.7; transform: translateY(2px); }
    to { opacity: 1; transform: translateY(0); }
  }
  
  /* Enhanced scrollbar for streaming content */
  .param-value[data-streaming="true"]::-webkit-scrollbar,
  .param-value[data-streaming="true"] pre::-webkit-scrollbar {
    width: 6px;
    height: 6px;
  }
  
  .param-value[data-streaming="true"]::-webkit-scrollbar-track,
  .param-value[data-streaming="true"] pre::-webkit-scrollbar-track {
    background: rgba(0, 0, 0, 0.1);
    border-radius: 3px;
  }
  
  .param-value[data-streaming="true"]::-webkit-scrollbar-thumb,
  .param-value[data-streaming="true"] pre::-webkit-scrollbar-thumb {
    background: rgba(0, 212, 255, 0.5);
    border-radius: 3px;
    transition: background 0.2s ease;
  }
  
  .param-value[data-streaming="true"]::-webkit-scrollbar-thumb:hover,
  .param-value[data-streaming="true"] pre::-webkit-scrollbar-thumb:hover {
    background: rgba(0, 212, 255, 0.8);
  }
  
  /* Dark theme scrollbar for streaming */
  .function-block.theme-dark .param-value[data-streaming="true"]::-webkit-scrollbar-track,
  .function-block.theme-dark .param-value[data-streaming="true"] pre::-webkit-scrollbar-track {
    background: rgba(255, 255, 255, 0.1);
  }
  
  .function-block.theme-dark .param-value[data-streaming="true"]::-webkit-scrollbar-thumb,
  .function-block.theme-dark .param-value[data-streaming="true"] pre::-webkit-scrollbar-thumb {
    background: rgba(138, 180, 248, 0.5);
  }
  
  .function-block.theme-dark .param-value[data-streaming="true"]::-webkit-scrollbar-thumb:hover,
  .function-block.theme-dark .param-value[data-streaming="true"] pre::-webkit-scrollbar-thumb:hover {
    background: rgba(138, 180, 248, 0.8);
  }
  
  /* Optimized streaming indicator */
  .streaming-param-name {
    position: relative;
    display: flex;
    align-items: center;
    contain: layout style;
  }
  
  .streaming-param-name::before {
    content: "";
    margin-right: var(--spacing-sm);
    width: var(--spacing-sm);
    height: var(--spacing-sm);
    border-radius: 50%;
    background-color: var(--light-primary);
    animation: pulse 1.5s infinite ease-in-out;
    pointer-events: none;
    flex-shrink: 0;
    will-change: opacity;
  }
  
  .function-block.theme-dark .streaming-param-name::before {
    background-color: var(--dark-primary);
  }
  
  /* Optimized stalled indicator styles */
  .stalled-indicator {
    margin-top: 10px;
    padding: var(--spacing-sm) var(--spacing-md);
    border-radius: var(--border-radius-sm);
    font-size: 14px;
    animation: fadeIn 0.3s ease-in-out;
    contain: layout style;
  }
  
  .stalled-indicator[data-pre-existing="true"] {
    background-color: rgba(180, 180, 180, 0.1);
    border: 1px solid rgba(180, 180, 180, 0.3);
    color: #555;
  }
  
  /* Consolidated stalled indicator theme styles */
  .function-block.theme-light .stalled-indicator,
  .function-block:not(.theme-dark) .stalled-indicator {
    background-color: rgba(255, 200, 0, 0.1);
    border: 1px solid rgba(255, 200, 0, 0.3);
    color: #664d00;
  }
  
  .function-block.theme-dark .stalled-indicator {
    background-color: rgba(255, 200, 0, 0.15);
    border: 1px solid rgba(255, 200, 0, 0.3);
    color: var(--dark-warning);
  }
  
  .stalled-message {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    font-family: var(--font-system);
  }
  
  .stalled-message svg {
    flex-shrink: 0;
  }
  
  .stalled-retry-button {
    margin-top: var(--spacing-sm);
    padding: var(--spacing-xs) 10px;
    background-color: rgba(255, 200, 0, 0.2);
    border: 1px solid rgba(255, 200, 0, 0.4);
    border-radius: var(--border-radius-sm);
    cursor: pointer;
    font-size: var(--spacing-md);
    color: #664d00;
    font-family: var(--font-system);
    transition: background-color var(--transition-normal);
  }
  
  .stalled-retry-button:hover {
    background-color: rgba(255, 200, 0, 0.3);
  }
  
  /* Virtual scrolling container optimizations */
  .virtual-viewport {
    contain: layout style paint;
    will-change: scroll-position;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
    -webkit-overflow-scrolling: touch;
  }
  
  .virtual-spacer {
    contain: layout style;
    will-change: height, transform;
  }
  
  .param-value[data-streaming="true"] .virtual-viewport {
    scroll-behavior: auto !important;
  }
  
  .param-value[data-streaming="true"] .virtual-viewport pre {
    will-change: transform, contents;
    contain: layout style paint;
  }
  
  /* Enhanced function block states */
  .function-block.function-loading {
    background: linear-gradient(135deg, 
      rgba(26, 115, 232, 0.02) 0%, 
      rgba(26, 115, 232, 0.01) 100%);
    border-left: 3px solid rgba(26, 115, 232, 0.3);
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  }
  
  .function-block.function-complete {
    transition: all 0.4s cubic-bezier(0.4, 0, 0.2, 1);
  }
  
  .function-block.auto-expanded {
    box-shadow: 0 4px 16px rgba(26, 115, 232, 0.15);
    border-color: rgba(26, 115, 232, 0.2);
  }
  
  .function-block.theme-dark.auto-expanded {
    box-shadow: 0 4px 16px rgba(138, 180, 248, 0.15);
    border-color: rgba(138, 180, 248, 0.2);
  }
  
  /* Optimized keyframe animations */
  @keyframes fadeIn {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  
  @keyframes pulse {
    0%, 100% { opacity: 0.4; }
    50% { opacity: 1; }
  }
  
  @keyframes subtle-pulse {
    0%, 100% { border-color: rgba(26, 115, 232, 0.2); }
    50% { border-color: rgba(26, 115, 232, 0.4); }
  }

  /* Optimized incomplete tag */
  .incomplete-tag {
    border-left: 3px dashed var(--light-primary) !important;
    background-color: var(--light-primary-surface) !important;
  }
  
  .function-block.theme-dark .incomplete-tag {
    border-left: 3px dashed var(--dark-primary) !important;
    background-color: var(--dark-primary-surface) !important;
  }
  
  /* Optimized button container */
  .function-buttons {
    display: flex;
    gap: var(--spacing-md);
    margin-top: var(--spacing-xl);
    justify-content: flex-start;
    align-items: center;
    contain: layout;
    will-change: transform;
    transform: translate3d(0, 0, 0);
  }

  /* Unified button base styles */
  .raw-toggle,
  .execute-button,
  .insert-result-button,
  .attach-file-button {
    padding: var(--spacing-sm) var(--spacing-lg);
    border-radius: var(--border-radius-sm);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all var(--transition-normal);
    box-shadow: 0 1px 3px rgba(0,0,0,0.12);
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    will-change: transform, box-shadow;
    contain: layout style;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
  }
  
  /* Optimized active states with hardware acceleration */
  .execute-button:active,
  .insert-result-button:active,
  .attach-file-button:active,
  .raw-toggle:active {
    transform: translateY(1px) translate3d(0,0,0);
    box-shadow: 0 0 1px rgba(0,0,0,0.12);
  }
  
  /* Consolidated raw toggle theme styles */
  .function-block.theme-light .raw-toggle,
  .function-block:not(.theme-dark) .raw-toggle {
    background: var(--light-surface);
    color: var(--light-text-secondary);
    border: 1px solid var(--light-border-tertiary);
  }
  
  .function-block.theme-light .raw-toggle:hover,
  .function-block:not(.theme-dark) .raw-toggle:hover {
    background: #e8eaed;
    color: var(--light-text);
  }
  
  .function-block.theme-dark .raw-toggle {
    background: var(--dark-surface);
    color: var(--dark-text-tertiary);
    border: 1px solid var(--dark-border-tertiary);
  }
  
  .function-block.theme-dark .raw-toggle:hover {
    background: #3c4043;
    color: var(--dark-text);
  }
  
  /* Consolidated primary button styles - light theme */
  .function-block.theme-light .execute-button,
  .function-block:not(.theme-dark) .execute-button,
  .function-block.theme-light .insert-result-button,
  .function-block.theme-light .attach-file-button,
  .function-block:not(.theme-dark) .insert-result-button,
  .function-block:not(.theme-dark) .attach-file-button {
    background: var(--light-primary);
    color: white;
    background-image: linear-gradient(to bottom, var(--light-primary), var(--light-primary-hover));
  }
  
  .function-block.theme-light .execute-button:hover,
  .function-block:not(.theme-dark) .execute-button:hover,
  .function-block.theme-light .insert-result-button:hover,
  .function-block.theme-light .attach-file-button:hover,
  .function-block:not(.theme-dark) .insert-result-button:hover,
  .function-block:not(.theme-dark) .attach-file-button:hover {
    background: var(--light-primary-hover);
    background-image: linear-gradient(to bottom, var(--light-primary-hover), #1765cc);
  }
  
  /* Consolidated primary button styles - dark theme */
  .function-block.theme-dark .execute-button,
  .function-block.theme-dark .insert-result-button,
  .function-block.theme-dark .attach-file-button {
    background: var(--dark-primary);
    color: var(--light-text);
    background-image: linear-gradient(to bottom, var(--dark-primary), var(--dark-primary-hover));
  }
  
  .function-block.theme-dark .execute-button:hover,
  .function-block.theme-dark .insert-result-button:hover,
  .function-block.theme-dark .attach-file-button:hover {
    background: var(--dark-primary-hover);
    background-image: linear-gradient(to bottom, var(--dark-primary-hover), #6ca0e8);
  }
  
  /* Optimized function results panel */
  .function-results-panel,
  .xml-results-panel {
    border-radius: 6px;
    margin-top: 10px;
    overflow: auto;
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.5;
    contain: layout style;
    transform: translate3d(0,0,0);
    will-change: transform, opacity;
    transition: all var(--transition-normal);
  }
  
  .function-results-panel:hover,
  .xml-results-panel:hover {
    transform: scale(1.005) translate3d(0, 0, 0);
  }
  
  /* Consolidated results panel theme styles */
  .function-block.theme-light .function-results-panel,
  .function-block.theme-light .xml-results-panel,
  .function-block:not(.theme-dark) .function-results-panel,
  .function-block:not(.theme-dark) .xml-results-panel {
    background-color: var(--light-surface-tertiary);
    border: 1px solid #eaecef;
    color: var(--light-text);
    box-shadow: 0 2px 6px rgba(0,0,0,0.04);
    margin-top: var(--spacing-md);
  }
  
  .function-block.theme-dark .function-results-panel,
  .function-block.theme-dark .xml-results-panel {
    background-color: var(--dark-surface-tertiary);
    border: 1px solid var(--dark-border);
    color: var(--dark-text);
    box-shadow: var(--dark-shadow);
    margin-top: var(--spacing-md);
  }
  
  .function-results-loading {
    padding: 10px;
    color: var(--light-text-secondary);
    font-style: italic;
  }
  
  .function-result-success pre {
    margin: 0;
    padding: 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  
  /* Consolidated error theme styles */
  .function-block.theme-light .function-result-error,
  .function-block:not(.theme-dark) .function-result-error {
    padding: 10px;
    color: var(--light-error);
    background-color: rgba(211, 47, 47, 0.05);
    border-radius: var(--border-radius-sm);
  }
  
  .function-block.theme-dark .function-result-error {
    color: var(--dark-error);
    background-color: rgba(242, 139, 130, 0.1);
  }
  
  /* Consolidated language tag theme styles */
  .function-block.theme-light .language-tag,
  .function-block:not(.theme-dark) .language-tag {
    background: var(--light-primary-surface);
    color: var(--light-primary);
  }
  
  .function-block.theme-dark .language-tag {
    background: var(--dark-primary-surface);
    color: var(--dark-text);
  }
  
  .language-tag {
    display: inline-block;
    padding: 2px 6px;
    border-radius: var(--border-radius-sm);
    font-size: var(--spacing-md);
    margin-bottom: var(--spacing-sm);
    font-family: var(--font-system);
    contain: layout style;
    will-change: transform;
    transform: translate3d(0, 0, 0);
    transition: all var(--transition-normal);
  }
  
  .language-tag:hover {
    transform: scale(1.02) translate3d(0, 0, 0);
  }
  
  /* Optimized XML pre element */
  .xml-pre {
    white-space: pre-wrap;
    margin: 0;
    padding: var(--spacing-md);
    font-family: inherit;
    font-size: 13px;
    line-height: 1.5;
    contain: layout style;
  }
  
  /* Optimized spinner with hardware acceleration for function name */
  .spinner {
    display: inline-block;
    width: 14px;
    height: 14px;
    border: 2px solid rgba(26, 115, 232, 0.3);
    border-top: 2px solid var(--light-primary);
    border-radius: 50%;
    animation: spin 1s linear infinite;
    flex-shrink: 0;
    will-change: transform;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
    contain: layout style;
  }
  
  .function-block.theme-dark .spinner {
    border: 2px solid rgba(138, 180, 248, 0.3);
    border-top: 2px solid var(--dark-primary);
  }
  
  /* Optimized mobile layout with efficient media query */
  @media (max-width: 768px) {
    .function-block {
      padding: 14px;
      margin: 15px 0;
    }
    .function-name {
      font-size: 15px;
      padding-bottom: var(--spacing-sm);
      margin-bottom: var(--spacing-md);
    }
    .param-name {
      font-size: 13px;
      margin-top: var(--spacing-md);
      margin-bottom: var(--spacing-xs);
    }
    .param-value {
      max-height: 200px;
      padding: 10px var(--spacing-md);
      font-size: 12.5px;
    }
    .call-id {
      font-size: 0.8em;
      padding: 2px 6px;
    }
  }
  
  /* Optimized spinner with hardware acceleration */
  .function-spinner {
    display: inline-block;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    animation: spin 1s linear infinite;
    flex-shrink: 0;
    will-change: transform;
    contain: layout style;
  }
  
  /* Consolidated spinner theme styles */
  .function-block.theme-light .function-spinner,
  .function-block:not(.theme-dark) .function-spinner {
    border: 2px solid rgba(26,115,232,0.3);
    border-top: 2px solid var(--light-primary);
  }
  
  .function-block.theme-dark .function-spinner {
    border: 2px solid rgba(138, 180, 248, 0.3);
    border-top: 2px solid var(--dark-primary);
  }
  
  /* Optimized keyframe with transform3d */
  @keyframes spin {
    0% { transform: rotate(0deg) translate3d(0,0,0); }
    100% { transform: rotate(360deg) translate3d(0,0,0); }
  }
  
  .function-loading .function-name {
    position: relative;
  }
  
  /* Optimized insert button container */
  .insert-button-container {
    margin-top: 10px;
    margin-bottom: 10px;
    display: flex;
    justify-content: flex-end;
    contain: layout;
  }
  
  .insert-result-button {
    padding: var(--spacing-xs) var(--spacing-md);
  }
  
  /* Optimized button state styles */
  .insert-result-button.insert-success,
  .attach-file-button.attach-success {
    background: var(--light-success) !important;
    color: white !important;
  }
  
  .insert-result-button.insert-error,
  .attach-file-button.attach-error {
    background: var(--light-error) !important;
    color: white !important;
  }
  
  .attach-file-button {
    padding: var(--spacing-xs) var(--spacing-md);
    margin-left: 6px;
  }
  
  /* Optimized content transitions with hardware acceleration */
  .function-content-wrapper {
    position: relative;
    width: 100%;
    transition: opacity var(--transition-normal), transform var(--transition-normal);
    will-change: opacity, transform;
    contain: layout;
  }
  
  .function-content-new {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
  }
  
  [data-smooth-updating] {
    position: relative;
  }
  
  /* Optimized function history panel */
  .function-history-panel {
    margin-top: 10px;
    padding: var(--spacing-sm) var(--spacing-md);
    border-radius: var(--border-radius-sm);
    font-size: 0.9em;
    contain: layout style;
  }
  
  /* Consolidated history panel theme styles */
  .function-block.theme-light .function-history-panel,
  .function-block:not(.theme-dark) .function-history-panel {
    background-color: var(--light-surface-tertiary);
    border: 1px solid #dadce0;
    color: var(--light-text);
  }
  
  .function-block.theme-dark .function-history-panel {
    background-color: var(--dark-surface);
    border: 1px solid var(--light-text-secondary);
    color: var(--dark-text);
  }
  
  .function-history-header {
    font-weight: bold;
    margin-bottom: 5px;
  }
  
  .function-execution-info {
    margin-bottom: var(--spacing-sm);
    line-height: 1.4;
  }
  
  /* Base re-execute button styles */
  .function-reexecute-button {
    border: none;
    padding: var(--spacing-sm) var(--spacing-lg);
    border-radius: var(--border-radius-sm);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all var(--transition-normal);
    box-shadow: 0 1px 3px rgba(0,0,0,0.12);
    display: flex;
    align-items: center;
    justify-content: center;
    will-change: transform, box-shadow;
    contain: layout style;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
    min-height: 32px;
    min-width: 80px;
  }

  .function-reexecute-button:active {
    transform: translateY(1px) translate3d(0,0,0);
    box-shadow: 0 0 1px rgba(0,0,0,0.12);
  }

  /* Consolidated re-execute button theme styles */
  .function-block.theme-light .function-reexecute-button,
  .function-block:not(.theme-dark) .function-reexecute-button {
    background: var(--light-primary);
    color: white;
    background-image: linear-gradient(to bottom, var(--light-primary), var(--light-primary-hover));
  }
  
  .function-block.theme-light .function-reexecute-button:hover,
  .function-block:not(.theme-dark) .function-reexecute-button:hover {
    background: var(--light-primary-hover);
    background-image: linear-gradient(to bottom, var(--light-primary-hover), #1765cc);
  }
  
  .function-block.theme-dark .function-reexecute-button {
    background: var(--dark-primary);
    color: var(--light-text);
    background-image: linear-gradient(to bottom, var(--dark-primary), var(--dark-primary-hover));
  }
  
  .function-block.theme-dark .function-reexecute-button:hover {
    background: var(--dark-primary-hover);
    background-image: linear-gradient(to bottom, var(--dark-primary-hover), #6ca0e8);
  }

  /* Execution status accent on the block */
  .function-block.exec-running { border-left: 3px solid var(--light-primary); }
  .function-block.exec-success { border-left: 3px solid var(--light-success); }
  .function-block.exec-error   { border-left: 3px solid var(--light-error); }
  .function-block.theme-dark.exec-running { border-left-color: var(--dark-primary); }
  .function-block.theme-dark.exec-success { border-left-color: var(--dark-success); }
  .function-block.theme-dark.exec-error   { border-left-color: var(--dark-error); }

  /* Result panel header */
  .result-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm);
    padding: 6px 10px;
    font-family: var(--font-system);
    font-size: 12px;
    position: sticky;
    top: 0;
    z-index: 1;
    border-bottom: 1px solid var(--light-border-secondary);
    background-color: var(--light-surface-tertiary);
  }
  .function-block.theme-dark .result-header {
    border-bottom-color: var(--dark-border-secondary);
    background-color: var(--dark-surface-tertiary);
  }
  .result-header-left,
  .result-header-right {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
  }
  .result-status-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .result-status-dot.ok  { background-color: var(--light-success); }
  .result-status-dot.err { background-color: var(--light-error); }
  .function-block.theme-dark .result-status-dot.err { background-color: var(--dark-error); }
  .result-label { font-weight: 600; }
  .result-timing {
    opacity: 0.75;
    font-family: var(--font-mono);
    font-size: 11px;
    background-color: rgba(0,0,0,0.05);
    padding: 1px 6px;
    border-radius: var(--border-radius-sm);
  }
  .function-block.theme-dark .result-timing { background-color: rgba(255,255,255,0.08); }

  /* Small ghost buttons in the result header/body */
  .result-copy-button,
  .result-expand-button,
  .result-show-all {
    background: none;
    border: 1px solid var(--light-border-tertiary);
    border-radius: var(--border-radius-sm);
    padding: 2px 8px;
    font-size: 11px;
    font-family: var(--font-system);
    cursor: pointer;
    color: inherit;
    transition: background-color var(--transition-fast);
  }
  .result-copy-button:hover,
  .result-expand-button:hover,
  .result-show-all:hover { background-color: rgba(0,0,0,0.06); }
  .function-block.theme-dark .result-copy-button,
  .function-block.theme-dark .result-expand-button,
  .function-block.theme-dark .result-show-all { border-color: var(--dark-border-tertiary); }
  .function-block.theme-dark .result-copy-button:hover,
  .function-block.theme-dark .result-expand-button:hover,
  .function-block.theme-dark .result-show-all:hover { background-color: rgba(255,255,255,0.08); }

  /* Result body */
  .function-result-success .result-pre {
    margin: 0;
    padding: 10px;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.5;
  }
  .result-show-all { margin: 4px 10px 10px; }

  /* Compact result: body hidden until expanded */
  .function-results-panel.collapsed .function-result-success,
  .function-results-panel.collapsed .function-result-error { display: none; }

  .result-header { cursor: pointer; user-select: none; }
  .result-callid { opacity: 0.55; font-family: var(--font-mono); font-size: 11px; }
  .result-meta   { opacity: 0.55; font-size: 11px; }
  .result-error-inline {
    color: var(--light-error);
    font-size: 11px;
    max-width: 42ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .function-block.theme-dark .result-error-inline { color: var(--dark-error); }
  .result-toggle {
    background: none; border: none; padding: 2px; cursor: pointer; color: inherit;
    display: inline-flex; align-items: center;
  }
  .result-toggle .result-chevron { transition: transform .2s ease; }
  .function-results-panel:not(.collapsed) .result-toggle .result-chevron { transform: rotate(180deg); }

  /* pre now owns the scroll (panel no longer clamps to 200px) */
  .function-result-success .result-pre { max-height: 320px; overflow: auto; }

  /* ------------------------------------------------------------------
   * Luxury Compact Obsidian Glass / Alabaster skin (last, so it wins):
   *   [icon] name  description  [call-id] ......... [Run] [v]
   * Refined hairline borders, frosted emerald/indigo Run pill, slim scrollbars.
   * ------------------------------------------------------------------ */
  .function-block {
    --mcp-line: var(--light-border-tertiary);
    --mcp-fill: rgba(15, 23, 42, 0.03);
    --mcp-fill-strong: var(--light-surface);
    margin: 10px 0;
    padding: 0;
    border: 1px solid var(--light-border-tertiary) !important;
    border-radius: var(--border-radius-lg);
    box-shadow: var(--light-shadow) !important;
    background: var(--light-bg) !important;
    color: var(--light-text);
    font-size: 13px;
    line-height: 1.45;
    transform: none;
    transition: border-color 150ms ease, box-shadow 150ms ease;
    -webkit-font-smoothing: antialiased;
  }
  .function-block:not(.theme-dark):hover {
    border-color: rgba(15, 23, 42, 0.16) !important;
  }
  .function-block.theme-dark {
    --mcp-line: var(--dark-border);
    --mcp-fill: rgba(255, 255, 255, 0.035);
    --mcp-fill-strong: var(--dark-surface);
    background: var(--dark-bg) !important;
    border: 1px solid var(--dark-border) !important;
    box-shadow: var(--dark-shadow) !important;
    color: var(--dark-text);
  }
  .function-block.theme-dark:hover {
    border-color: var(--dark-border-tertiary) !important;
  }
  .function-block.function-loading,
  .function-block.exec-running,
  .function-block.exec-success,
  .function-block.exec-error,
  .function-block.auto-expanded { border-left-width: 1px !important; }
  .function-block.exec-success {
    border-color: rgba(5, 150, 105, 0.30) !important;
  }
  .function-block.theme-dark.exec-success {
    border-color: rgba(52, 211, 153, 0.34) !important;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(52, 211, 153, 0.12) !important;
  }
  .function-block.exec-error {
    border-color: rgba(220, 38, 38, 0.32) !important;
  }
  .function-block.theme-dark.exec-error {
    border-color: rgba(248, 113, 113, 0.38) !important;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(248, 113, 113, 0.12) !important;
  }
  .function-block.exec-running {
    border-color: rgba(99, 102, 241, 0.38) !important;
  }
  .function-block .language-tag { display: none; }
  .function-block .function-name .call-id {
    display: inline-flex;
    align-items: center;
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 500;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--mcp-fill-strong);
    border: 1px solid var(--mcp-line);
    color: inherit;
    opacity: 0.65;
    max-width: 96px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: 1.2;
  }

  .function-block .function-name {
    padding: 5px 8px 5px 12px;
    font-size: 13px;
    font-weight: 500;
    gap: 8px;
    color: inherit !important;
    background: transparent !important;
    border: none !important;
    border-radius: 0 !important;
    transform: none !important;
    will-change: auto;
    min-height: 36px;
    transition: background-color 150ms ease;
  }
  .function-block .function-name:hover { opacity: 1; background: var(--mcp-fill) !important; }
  .function-block.expanded .function-name { border-bottom: 1px solid var(--mcp-line) !important; }

  .function-block .function-name-left {
    flex-direction: row !important;
    align-items: center !important;
    gap: 8px;
    min-width: 0;
  }
  .function-block .function-name-row { min-width: 0; flex-shrink: 0; max-width: 60%; }
  .function-block .function-name-text {
    font-family: var(--font-mono);
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: -0.01em;
  }
  .function-block .function-name-text::before {
    content: '';
    display: inline-block;
    width: 13px;
    height: 13px;
    margin-right: 7px;
    vertical-align: -2px;
    background-color: var(--light-primary);
    opacity: 0.85;
    -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'/%3E%3C/svg%3E") center / contain no-repeat;
  }
  .function-block.theme-dark .function-name-text::before {
    background-color: var(--dark-primary);
  }
  .function-block .function-description {
    margin: 0 !important;
    font-size: 12px !important;
    font-weight: 400;
    opacity: 0.58 !important;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .function-block .function-name-right { max-width: none; gap: 6px; overflow: visible; }

  /* Header actions */
  .function-block .function-name .function-buttons { margin: 0 !important; gap: 4px; }
  .function-block .expand-button {
    min-width: 26px;
    height: 26px;
    margin: 0;
    padding: 0;
    border: 1px solid transparent !important;
    background: transparent !important;
    color: inherit !important;
    opacity: 0.58;
    box-shadow: none !important;
    transform: none !important;
    border-radius: 7px;
    transition: all 150ms ease;
  }
  .function-block .expand-button:hover {
    opacity: 1;
    background: var(--mcp-fill-strong) !important;
    border-color: var(--mcp-line) !important;
  }

  .function-block .execute-button,
  .function-block .raw-toggle,
  .function-block .insert-result-button,
  .function-block .attach-file-button,
  .function-block .function-reexecute-button {
    height: 26px;
    min-height: 0;
    min-width: 0;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 500;
    box-shadow: none !important;
    transform: none !important;
    gap: 5px !important;
    line-height: 1;
    transition: all 150ms ease;
  }
  .function-block .execute-button svg,
  .function-block .raw-toggle svg,
  .function-block .insert-result-button svg,
  .function-block .attach-file-button svg { width: 11px; height: 11px; }

  /* Luxury frosted emerald/indigo Run pill */
  .function-block:not(.theme-dark) .execute-button {
    background: linear-gradient(135deg, rgba(5, 150, 105, 0.10), rgba(79, 70, 229, 0.10)) !important;
    border: 1px solid rgba(5, 150, 105, 0.28) !important;
    color: #047857 !important;
    padding: 0 11px;
  }
  .function-block:not(.theme-dark) .execute-button > * { color: inherit !important; }
  .function-block:not(.theme-dark) .execute-button:hover:not(:disabled) {
    background: linear-gradient(135deg, rgba(5, 150, 105, 0.18), rgba(79, 70, 229, 0.16)) !important;
    border-color: rgba(5, 150, 105, 0.48) !important;
    color: #065f46 !important;
    box-shadow: 0 2px 8px rgba(5, 150, 105, 0.14) !important;
  }
  .function-block.theme-dark .execute-button {
    background: linear-gradient(135deg, rgba(52, 211, 153, 0.16), rgba(99, 102, 241, 0.18)) !important;
    border: 1px solid rgba(52, 211, 153, 0.34) !important;
    color: #a7f3d0 !important;
    padding: 0 11px;
  }
  .function-block.theme-dark .execute-button > * { color: inherit !important; }
  .function-block.theme-dark .execute-button:hover:not(:disabled) {
    background: linear-gradient(135deg, rgba(52, 211, 153, 0.26), rgba(99, 102, 241, 0.28)) !important;
    border-color: rgba(52, 211, 153, 0.56) !important;
    color: #ecfdf5 !important;
    box-shadow: 0 0 12px rgba(52, 211, 153, 0.18) !important;
  }
  .function-block .execute-button:disabled { opacity: 0.5; cursor: default; }
  .function-block .execute-button:disabled > svg:first-child { display: none; } /* spinner replaces the play icon */

  .function-block .raw-toggle,
  .function-block .insert-result-button,
  .function-block .attach-file-button,
  .function-block .function-reexecute-button {
    background: var(--mcp-fill) !important;
    color: inherit !important;
    border: 1px solid var(--mcp-line) !important;
  }
  .function-block .raw-toggle:hover,
  .function-block .insert-result-button:hover,
  .function-block .attach-file-button:hover,
  .function-block .function-reexecute-button:hover {
    background: var(--mcp-fill-strong) !important;
    border-color: var(--light-border-tertiary) !important;
  }
  .function-block.theme-dark .raw-toggle:hover,
  .function-block.theme-dark .insert-result-button:hover,
  .function-block.theme-dark .attach-file-button:hover,
  .function-block.theme-dark .function-reexecute-button:hover {
    border-color: var(--dark-border-tertiary) !important;
  }
  .function-block .insert-result-button.insert-success,
  .function-block .attach-file-button.attach-success { color: var(--light-success) !important; border-color: currentColor !important; }
  .function-block.theme-dark .insert-result-button.insert-success,
  .function-block.theme-dark .attach-file-button.attach-success { color: var(--dark-success) !important; border-color: currentColor !important; }
  .function-block .insert-result-button.insert-error,
  .function-block .attach-file-button.attach-error { color: var(--light-error) !important; border-color: currentColor !important; }
  .function-block.theme-dark .insert-result-button.insert-error,
  .function-block.theme-dark .attach-file-button.attach-error { color: var(--dark-error) !important; border-color: currentColor !important; }

  /* Expanded body */
  .function-block .expandable-content {
    background: transparent !important;
    border: none !important;
    padding-left: 12px !important;
    padding-right: 12px !important;
  }
  .function-block .param-name {
    margin: 10px 0 4px;
    padding: 0;
    font-size: 11.5px;
    font-weight: 500;
    opacity: 0.62;
    letter-spacing: 0.01em;
    color: inherit !important;
  }
  .function-block .param-name:first-child { margin-top: 0; }
  .function-block .param-value,
  .function-block .xml-results-panel {
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--mcp-line) !important;
    background: var(--mcp-fill-strong) !important;
    color: inherit !important;
    font-size: 12px;
    box-shadow: none !important;
    transform: none !important;
  }
  .function-block .xml-results-panel pre { padding: 0 !important; font-family: var(--font-mono) !important; font-size: 12px !important; }
  .function-block .expandable-content > .raw-toggle { margin-top: 10px; }
  .function-block .param-value[data-streaming="true"] { animation: none; }

  /* Slim luxury scrollbars across expanded parameters, results, and folded content */
  .function-block .param-value,
  .function-block .xml-results-panel,
  .function-block .result-pre,
  .function-block .system-message-content,
  .function-block .function-result-content {
    scrollbar-width: thin;
    scrollbar-color: var(--mcp-line) transparent;
  }
  .function-block .param-value::-webkit-scrollbar,
  .function-block .xml-results-panel::-webkit-scrollbar,
  .function-block .result-pre::-webkit-scrollbar,
  .function-block .system-message-content::-webkit-scrollbar,
  .function-block .function-result-content::-webkit-scrollbar {
    width: 4px;
    height: 4px;
  }
  .function-block .param-value::-webkit-scrollbar-track,
  .function-block .xml-results-panel::-webkit-scrollbar-track,
  .function-block .result-pre::-webkit-scrollbar-track,
  .function-block .system-message-content::-webkit-scrollbar-track,
  .function-block .function-result-content::-webkit-scrollbar-track {
    background: transparent;
  }
  .function-block .param-value::-webkit-scrollbar-thumb,
  .function-block .xml-results-panel::-webkit-scrollbar-thumb,
  .function-block .result-pre::-webkit-scrollbar-thumb,
  .function-block .system-message-content::-webkit-scrollbar-thumb,
  .function-block .function-result-content::-webkit-scrollbar-thumb {
    background: rgba(15, 23, 42, 0.18);
    border-radius: 999px;
  }
  .function-block.theme-dark .param-value::-webkit-scrollbar-thumb,
  .function-block.theme-dark .xml-results-panel::-webkit-scrollbar-thumb,
  .function-block.theme-dark .result-pre::-webkit-scrollbar-thumb,
  .function-block.theme-dark .system-message-content::-webkit-scrollbar-thumb,
  .function-block.theme-dark .function-result-content::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
  }

  /* Result: a single summary row under the header; body behind its chevron */
  .function-block .function-results-panel {
    margin: 0 !important;
    border: none !important;
    border-top: 1px solid var(--mcp-line) !important;
    border-radius: 0;
    background: var(--light-surface-secondary) !important;
    box-shadow: none !important;
    transform: none !important;
  }
  .function-block.theme-dark .function-results-panel {
    background: var(--dark-surface-secondary) !important;
  }
  .function-block .result-header {
    position: static;
    padding: 5px 8px 5px 12px;
    min-height: 34px;
    box-sizing: border-box;
    border: none;
    background: transparent !important;
    font-size: 12px;
    transition: background-color 150ms ease;
  }
  .function-block .result-header:hover { background: var(--mcp-fill) !important; }
  .function-block .result-label { font-weight: 500; }
  .function-block .result-callid { display: none; }
  .function-block .result-status-dot { width: 6px; height: 6px; }
  .function-block .result-copy-button {
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 8px;
    opacity: 0.65;
    transition: all 150ms ease;
  }
  .function-block .result-copy-button:hover { opacity: 1; background: var(--mcp-fill-strong); border-color: var(--mcp-line); }
  .function-block .result-toggle { opacity: 0.58; padding: 4px; border-radius: 6px; transition: all 150ms ease; }
  .function-block .result-toggle:hover { opacity: 1; background: var(--mcp-fill-strong); }
  .function-block .function-result-success .result-pre {
    margin: 0 12px 10px;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--mcp-line);
    background: var(--mcp-fill-strong);
    font-size: 11.5px;
    max-height: 260px;
  }
  .function-block .function-results-loading { padding: 8px 12px; font-size: 12px; font-style: normal; opacity: 0.65; color: inherit; }
  .function-block .insert-button-container {
    margin: 0 !important;
    padding: 0 12px 10px;
    gap: 6px;
    justify-content: flex-start !important;
  }
  .function-block .function-results-panel.collapsed + .insert-button-container { padding-top: 0; }
  /* History is detail: only inside an opened card, as one quiet line */
  .function-block:not(.expanded) .function-history-panel { display: none !important; }
  .function-block .function-history-header { display: none; }
  .function-block .function-execution-info { display: inline; margin: 0 8px 0 0; opacity: 0.62; }
  .function-block .function-execution-info br { display: none; }
  .function-block .function-reexecute-button { display: inline-flex; vertical-align: middle; }
  .function-block .function-history-panel {
    margin: 0;
    border: none !important;
    border-top: 1px solid var(--mcp-line) !important;
    border-radius: 0;
    background: transparent !important;
    font-size: 12px;
    padding: 8px 12px;
  }

  /* Folded context & tool results in sent user messages — Luxury Obsidian Glass / Alabaster Pills */
  .mcp-result-mount {
    display: block;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
  }
  .system-message-wrapper {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    min-width: 0;
  }
  .system-message-user-text {
    white-space: pre-wrap;
    word-break: break-word;
    line-height: 1.5;
    font-family: inherit;
    color: inherit;
  }
  .function-block.system-message-container,
  .function-block.function-result-container {
    display: block;
    width: fit-content !important;
    align-self: flex-start;
    max-width: 100%;
    margin: 4px 0 0;
    padding: 0 !important;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.92) !important;
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border: 1px solid rgba(15, 23, 42, 0.10) !important;
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.85) !important;
    transition: border-color 160ms ease, box-shadow 160ms ease, background-color 160ms ease, border-radius 180ms ease;
  }
  .function-block.system-message-container.theme-dark,
  .function-block.function-result-container.theme-dark {
    background: rgba(18, 21, 30, 0.88) !important;
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.10) !important;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.06) !important;
  }
  .function-block.function-result-container[data-result-status="error"] {
    border-color: rgba(220, 38, 38, 0.28) !important;
  }
  .function-block.function-result-container.theme-dark[data-result-status="error"] {
    border-color: rgba(248, 113, 113, 0.34) !important;
  }
  .function-block.system-message-container:hover,
  .function-block.function-result-container:hover {
    border-color: rgba(15, 23, 42, 0.18) !important;
  }
  .function-block.system-message-container.theme-dark:hover,
  .function-block.function-result-container.theme-dark:hover {
    border-color: rgba(255, 255, 255, 0.18) !important;
  }
  /* Hidden body must not widen the collapsed pill */
  .function-block.system-message-container:not(.expanded) .expandable-content,
  .function-block.function-result-container:not(.expanded) .expandable-content { display: none !important; }
  .function-block.system-message-container.expanded,
  .function-block.function-result-container.expanded {
    display: block;
    width: 100% !important;
    border-radius: 12px;
  }
  .function-block.system-message-container .function-name,
  .function-block.function-result-container .function-name {
    min-height: 32px;
    padding: 4px 8px 4px 12px;
    font-size: 12px;
    gap: 8px;
    opacity: 0.92;
  }
  .function-block.system-message-container .function-name-text,
  .function-block.function-result-container .function-name-text {
    font-family: var(--font-system);
    font-size: 12px;
    font-weight: 500;
    letter-spacing: -0.005em;
    white-space: nowrap;
  }
  .function-block.system-message-container .function-name-text::before,
  .function-block.function-result-container .function-name-text::before {
    display: none !important;
  }
  .result-pill-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .result-pill-dot--success {
    background: #10b981;
    box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16);
  }
  .function-block.theme-dark .result-pill-dot--success {
    background: #34d399;
    box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.18);
  }
  .result-pill-dot--error {
    background: #dc2626;
    box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.16);
  }
  .function-block.theme-dark .result-pill-dot--error {
    background: #f87171;
    box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.20);
  }
  .result-pill-dot--info {
    background: #4f46e5;
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.14);
  }
  .function-block.theme-dark .result-pill-dot--info {
    background: #818cf8;
    box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.18);
  }
  .result-summary-badge {
    display: inline-flex;
    align-items: center;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.25;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.05);
    border: 1px solid rgba(15, 23, 42, 0.08);
    color: var(--light-text-tertiary);
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .function-block.theme-dark .result-summary-badge {
    background: rgba(255, 255, 255, 0.06);
    border-color: rgba(255, 255, 255, 0.10);
    color: var(--dark-text-tertiary);
  }
  .function-block.function-result-container[data-result-status="error"] .result-summary-badge {
    background: rgba(220, 38, 38, 0.08);
    border-color: rgba(220, 38, 38, 0.20);
    color: #b91c1c;
  }
  .function-block.function-result-container.theme-dark[data-result-status="error"] .result-summary-badge {
    background: rgba(248, 113, 113, 0.14);
    border-color: rgba(248, 113, 113, 0.28);
    color: #fca5a5;
  }
  .function-block.system-message-container .expand-button,
  .function-block.function-result-container .expand-button { min-width: 22px; height: 22px; }
  .function-block .system-message-content,
  .function-block .function-result-content {
    max-height: 320px;
    overflow-y: auto;
    font-size: 12px !important;
    line-height: 1.5;
  }
  .function-block .function-result-content pre {
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.48;
  }

  /* v0.4.0 Safe-Auto Approval Banner, Inline Diff Preview & 1-Click Undo */
  .function-block .mcp-approval-banner {
    margin: 0;
    padding: 10px 12px;
    border-top: 1px solid rgba(217, 119, 6, 0.24);
    border-left: 3px solid #d97706;
    background: linear-gradient(135deg, rgba(254, 243, 199, 0.55), rgba(255, 251, 235, 0.85));
    display: flex;
    flex-direction: column;
    gap: 8px;
    box-sizing: border-box;
    font-family: var(--font-system);
  }
  .function-block.theme-dark .mcp-approval-banner {
    border-top-color: rgba(245, 158, 11, 0.24);
    border-left-color: #f59e0b;
    background: linear-gradient(135deg, rgba(30, 27, 22, 0.92), rgba(20, 22, 32, 0.94));
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
  }
  .function-block .mcp-approval-banner[data-risk="destructive"] {
    border-top-color: rgba(220, 38, 38, 0.28);
    border-left-color: #dc2626;
    background: linear-gradient(135deg, rgba(254, 226, 226, 0.52), rgba(255, 241, 242, 0.82));
  }
  .function-block.theme-dark .mcp-approval-banner[data-risk="destructive"] {
    border-top-color: rgba(248, 113, 113, 0.30);
    border-left-color: #f87171;
    background: linear-gradient(135deg, rgba(38, 20, 24, 0.92), rgba(20, 22, 32, 0.94));
  }
  .function-block .mcp-approval-banner.is-rejected {
    padding: 6px 12px;
    border-left-color: rgba(100, 116, 139, 0.55);
    background: var(--mcp-fill);
  }
  .function-block .mcp-approval-dismissed {
    font-size: 11.5px;
    opacity: 0.72;
  }
  .function-block .mcp-approval-header {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .function-block .mcp-risk-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    background: rgba(217, 119, 6, 0.14);
    border: 1px solid rgba(217, 119, 6, 0.36);
    color: #b45309;
    flex-shrink: 0;
  }
  .function-block.theme-dark .mcp-risk-badge {
    background: rgba(245, 158, 11, 0.16);
    border-color: rgba(245, 158, 11, 0.42);
    color: #fbbf24;
  }
  .function-block .mcp-risk-badge[data-risk="destructive"] {
    background: rgba(220, 38, 38, 0.12);
    border-color: rgba(220, 38, 38, 0.34);
    color: #b91c1c;
  }
  .function-block.theme-dark .mcp-risk-badge[data-risk="destructive"] {
    background: rgba(248, 113, 113, 0.18);
    border-color: rgba(248, 113, 113, 0.42);
    color: #fca5a5;
  }
  .function-block .mcp-approval-title {
    font-size: 12px;
    font-weight: 500;
    opacity: 0.92;
  }
  .function-block .mcp-diff-preview,
  .function-block .mcp-exec-preview {
    border-radius: 8px;
    border: 1px solid var(--mcp-line);
    background: rgba(255, 255, 255, 0.78);
    overflow: auto;
    max-height: 180px;
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.45;
    scrollbar-width: thin;
    scrollbar-color: var(--mcp-line) transparent;
  }
  .function-block.theme-dark .mcp-diff-preview,
  .function-block.theme-dark .mcp-exec-preview {
    background: rgba(10, 12, 18, 0.76);
  }
  .function-block .mcp-approval-path {
    padding: 4px 8px;
    font-size: 11px;
    font-weight: 600;
    border-bottom: 1px solid var(--mcp-line);
    opacity: 0.82;
    word-break: break-all;
  }
  .function-block .mcp-diff-hunk {
    padding: 4px 0;
  }
  .function-block .mcp-diff-hunk + .mcp-diff-hunk {
    border-top: 1px dashed var(--mcp-line);
  }
  .function-block .mcp-diff-hunk-label {
    padding: 0 8px 3px;
    font-size: 10px;
    opacity: 0.56;
  }
  .function-block .mcp-diff-line {
    padding: 1px 8px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .function-block .mcp-diff-del {
    background: rgba(220, 38, 38, 0.10);
    color: #b91c1c;
  }
  .function-block.theme-dark .mcp-diff-del {
    background: rgba(248, 113, 113, 0.14);
    color: #fca5a5;
  }
  .function-block .mcp-diff-add {
    background: rgba(5, 150, 105, 0.10);
    color: #047857;
  }
  .function-block.theme-dark .mcp-diff-add {
    background: rgba(52, 211, 153, 0.14);
    color: #6ee7b7;
  }
  .function-block .mcp-diff-more {
    padding: 2px 8px;
    font-size: 10.5px;
    opacity: 0.60;
    font-style: italic;
  }
  .function-block .mcp-exec-cmd {
    padding: 6px 8px;
    font-weight: 600;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .function-block .mcp-exec-cwd {
    padding: 3px 8px 6px;
    font-size: 10.5px;
    opacity: 0.68;
    word-break: break-all;
  }
  /* v0.5.0 Obsidian Glass Interactive Terminal Approval Preview */
  .function-block .mcp-approval-term {
    padding: 7px 9px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    background: linear-gradient(135deg, rgba(248, 250, 252, 0.92), rgba(241, 245, 249, 0.96));
    border-color: rgba(148, 163, 184, 0.34);
  }
  .function-block.theme-dark .mcp-approval-term {
    background: linear-gradient(135deg, rgba(11, 15, 25, 0.90), rgba(17, 24, 39, 0.94));
    border-color: rgba(148, 163, 184, 0.24);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
  }
  .function-block .mcp-approval-term-cmd {
    display: flex;
    align-items: baseline;
    gap: 7px;
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    color: #0f172a;
  }
  .function-block.theme-dark .mcp-approval-term-cmd {
    color: #f1f5f9;
  }
  .function-block .mcp-approval-term-prompt {
    color: #0284c7;
    font-weight: 700;
    user-select: none;
    flex-shrink: 0;
  }
  .function-block.theme-dark .mcp-approval-term-prompt {
    color: #38bdf8;
  }
  .function-block .mcp-approval-term-signal {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 6px;
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    flex-shrink: 0;
    background: rgba(217, 119, 6, 0.14);
    border: 1px solid rgba(217, 119, 6, 0.36);
    color: #b45309;
  }
  .function-block.theme-dark .mcp-approval-term-signal {
    background: rgba(245, 158, 11, 0.18);
    border-color: rgba(245, 158, 11, 0.44);
    color: #fbbf24;
  }
  .function-block .mcp-approval-term-signal[data-tone="danger"] {
    background: rgba(225, 29, 72, 0.12);
    border-color: rgba(225, 29, 72, 0.36);
    color: #be123c;
  }
  .function-block.theme-dark .mcp-approval-term-signal[data-tone="danger"] {
    background: rgba(244, 63, 94, 0.20);
    border-color: rgba(251, 113, 133, 0.46);
    color: #fda4af;
  }
  .function-block .mcp-approval-term-signal[data-tone="info"] {
    background: rgba(2, 132, 199, 0.12);
    border-color: rgba(2, 132, 199, 0.34);
    color: #0369a1;
  }
  .function-block.theme-dark .mcp-approval-term-signal[data-tone="info"] {
    background: rgba(56, 189, 248, 0.18);
    border-color: rgba(56, 189, 248, 0.42);
    color: #7dd3fc;
  }
  .function-block .mcp-approval-term-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }
  .function-block .mcp-approval-term-meta {
    display: inline-flex;
    align-items: center;
    max-width: 100%;
    padding: 1px 6px;
    border-radius: 5px;
    font-family: var(--font-mono);
    font-size: 10px;
    line-height: 1.4;
    background: rgba(15, 23, 42, 0.06);
    border: 1px solid rgba(15, 23, 42, 0.12);
    color: #334155;
    word-break: break-all;
  }
  .function-block.theme-dark .mcp-approval-term-meta {
    background: rgba(148, 163, 184, 0.12);
    border-color: rgba(148, 163, 184, 0.24);
    color: #cbd5e1;
  }
  .function-block .mcp-approval-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .function-block .mcp-approve-btn,
  .function-block .mcp-reject-btn {
    height: 27px;
    padding: 0 12px;
    border-radius: 999px;
    font-family: var(--font-system);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: all 150ms ease;
  }
  .function-block .mcp-approve-btn {
    background: linear-gradient(135deg, rgba(5, 150, 105, 0.14), rgba(16, 185, 129, 0.20));
    border: 1px solid rgba(5, 150, 105, 0.42);
    color: #047857;
  }
  .function-block .mcp-approve-btn:hover {
    background: linear-gradient(135deg, rgba(5, 150, 105, 0.22), rgba(16, 185, 129, 0.28));
    border-color: rgba(5, 150, 105, 0.64);
  }
  .function-block.theme-dark .mcp-approve-btn {
    background: linear-gradient(135deg, rgba(52, 211, 153, 0.18), rgba(16, 185, 129, 0.24));
    border-color: rgba(52, 211, 153, 0.48);
    color: #a7f3d0;
  }
  .function-block.theme-dark .mcp-approve-btn:hover {
    background: linear-gradient(135deg, rgba(52, 211, 153, 0.28), rgba(16, 185, 129, 0.34));
    color: #ecfdf5;
    box-shadow: 0 0 12px rgba(52, 211, 153, 0.20);
  }
  .function-block .mcp-reject-btn {
    background: var(--mcp-fill);
    border: 1px solid var(--mcp-line);
    color: inherit;
    opacity: 0.78;
  }
  .function-block .mcp-reject-btn:hover {
    opacity: 1;
    border-color: rgba(220, 38, 38, 0.42);
    color: #dc2626;
    background: rgba(220, 38, 38, 0.08);
  }
  .function-block.theme-dark .mcp-reject-btn:hover {
    border-color: rgba(248, 113, 113, 0.46);
    color: #fca5a5;
    background: rgba(248, 113, 113, 0.14);
  }

  /* 1-Click Undo Button on completed mutating tool results */
  .function-block .mcp-undo-button {
    border: 1px solid var(--mcp-line);
    background: var(--mcp-fill);
    color: inherit;
    border-radius: 999px;
    padding: 2px 9px;
    height: 22px;
    font-family: var(--font-system);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    opacity: 0.85;
    transition: all 150ms ease;
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
  }
  .function-block .mcp-undo-button:hover:not(:disabled) {
    opacity: 1;
    background: rgba(217, 119, 6, 0.12);
    border-color: rgba(217, 119, 6, 0.40);
    color: #b45309;
  }
  .function-block.theme-dark .mcp-undo-button:hover:not(:disabled) {
    background: rgba(245, 158, 11, 0.16);
    border-color: rgba(245, 158, 11, 0.44);
    color: #fbbf24;
  }
  .function-block .mcp-undo-button.mcp-undo-done {
    opacity: 1;
    cursor: default;
    background: rgba(5, 150, 105, 0.12);
    border-color: rgba(5, 150, 105, 0.36);
    color: #047857;
  }
  .function-block.theme-dark .mcp-undo-button.mcp-undo-done {
    background: rgba(52, 211, 153, 0.16);
    border-color: rgba(52, 211, 153, 0.40);
    color: #6ee7b7;
  }
  .function-block .mcp-undo-button.mcp-undo-error {
    opacity: 1;
    background: rgba(220, 38, 38, 0.10);
    border-color: rgba(220, 38, 38, 0.36);
    color: #dc2626;
  }
  .function-block.theme-dark .mcp-undo-button.mcp-undo-error {
    background: rgba(248, 113, 113, 0.16);
    border-color: rgba(248, 113, 113, 0.42);
    color: #fca5a5;
  }
`;

const currentHostname = typeof location !== 'undefined' ? location.hostname : '';
export const styles = baseStyles + (HOST_OVERRIDES[currentHostname] ?? '');

const styledShadowRoots = new WeakMap<ShadowRoot, HTMLStyleElement>();

/**
 * Ensures renderer CSS is present when a Tool Card is inserted inside an open ShadowRoot
 * (e.g. inside `ucs-code-block` or `ucs-markdown` on business.gemini.google), because
 * styles injected into `document.head` do not penetrate Shadow DOM boundaries.
 */
export function ensureRendererStylesInRoot(nodeOrRoot: Node | null | undefined): void {
  if (!nodeOrRoot || typeof document === 'undefined' || typeof ShadowRoot === 'undefined') return;
  const root = nodeOrRoot.getRootNode();
  if (!(root instanceof ShadowRoot)) return;
  const cached = styledShadowRoots.get(root);
  if (cached && cached.isConnected && cached.parentNode === root) return;
  const existing = root.querySelector<HTMLStyleElement>('style[data-mcp-renderer-styles="true"]');
  if (existing) {
    styledShadowRoots.set(root, existing);
    return;
  }
  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-mcp-renderer-styles', 'true');
  styleEl.textContent = styles;
  root.appendChild(styleEl);
  styledShadowRoots.set(root, styleEl);
}
