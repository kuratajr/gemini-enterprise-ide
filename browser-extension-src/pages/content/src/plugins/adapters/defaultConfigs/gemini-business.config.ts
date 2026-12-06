import type { AdapterConfig } from './types';

/**
 * Default configuration for Gemini Business Adapter (business.gemini.google)
 *
 * Verified live DOM structure (Lit Web Components with nested open ShadowRoots):
 * - Root: document >> ucs-standalone-app (#shadow-root) >> div#main-panel > main
 *   >> (ucs-chat-landing | ucs-conversation) (#shadow-root) >> ucs-search-bar (#shadow-root)
 * - Editor: ucs-prosemirror-editor#agent-search-prosemirror-editor (#shadow-root)
 *   >> div.ProseMirror[contenteditable="true"][role="textbox"][aria-label="Ask Gemini Enterprise"]
 * - Action bar: div.actions-buttons.omnibar.multiline-input-actions-buttons
 *   containing ucs-file-picker-menu (#shadow-root >> input.hidden.file-input[type="file"]),
 *   ucs-search-bar-tools, ucs-search-bar-source, div.actions-gap,
 *   md-text-button#model-selector-menu-anchor.action-model-selector,
 *   md-icon-button.send-button.microphone (always present),
 *   md-filled-tonal-icon-button.send-button.submit (when text is entered, #shadow-root >> button),
 *   md-icon-button.send-button.stop (while streaming)
 */
export const GEMINI_BUSINESS_DEFAULT_CONFIG: AdapterConfig = {
  selectors: {
    // Core selectors (resolved across nested open ShadowRoots via querySelectorDeep)
    chatInput:
      'div.ProseMirror[contenteditable="true"][role="textbox"][aria-label="Ask Gemini Enterprise"], div.ProseMirror[contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"]',
    submitButton:
      'md-filled-tonal-icon-button.send-button.submit, .send-button.submit, md-filled-tonal-icon-button[aria-label="Submit"]',
    fileUploadButton: 'ucs-file-picker-menu',
    fileInput: 'input.hidden.file-input[type="file"], input.file-input[type="file"], input[type="file"]',
    mainPanel: 'div#main-panel > main, div#main-panel, ucs-standalone-app',
    dropZone: 'ucs-search-bar, ucs-prosemirror-editor#agent-search-prosemirror-editor, div.ProseMirror[contenteditable="true"]',
    filePreview: '.file-preview, .attachment-preview',
    buttonInsertionContainer: 'div.actions-buttons.omnibar.multiline-input-actions-buttons, div.actions-buttons.omnibar',
    fallbackInsertion: 'div.actions-buttons',

    // Extended selectors verified in Gemini Business Shadow DOM
    messageContainer: 'ucs-chat-message',
    toolbar: 'ucs-search-bar-tools',
    toolbarActions: 'div.actions-buttons.omnibar',
    modelSelector: 'md-text-button#model-selector-menu-anchor.action-model-selector',
  },

  ui: {
    typing: {
      minDelay: 50,
      maxDelay: 150,
      characterDelay: 10,
    },
    animations: {
      fadeIn: 250,
      slideIn: 200,
      buttonPress: 150,
    },
    retry: {
      maxAttempts: 5,
      baseDelay: 1000,
      maxDelay: 5000,
    },
    fileUpload: {
      maxSize: 52428800, // 50MB
      allowedTypes: [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'text/plain',
        'text/csv',
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      timeout: 30000,
    },
    polling: {
      elementWait: 100,
      statusCheck: 1000,
      configRefresh: 300000, // 5 minutes
    },
  },

  features: {
    // Core features
    textInsertion: true,
    formSubmission: true,
    fileAttachment: true,

    // UI features
    enhancedUi: true,
    animations: true,
    lazyLoading: true,
    caching: true,

    // Accessibility
    darkModeSupport: true,
    highContrast: true,
    screenReader: true,
    keyboardNavigation: true,

    // Advanced features (default off)
    voiceInput: false,
    smartRetry: false,
    aiAssistance: false,
    contextAwareness: false,
    multimodalSupport: false,
    preloading: false,
    customThemes: false,
  },

  version: '1.0.0',
  lastUpdated: new Date().toISOString(),
  schemaVersion: 1,
};

export default GEMINI_BUSINESS_DEFAULT_CONFIG;
