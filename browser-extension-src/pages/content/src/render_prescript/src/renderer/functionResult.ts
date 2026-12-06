import { CONFIG } from '../core/config';
import { rememberAistudioRenderedChunk } from '../provenance/aistudioTurnGate';
import { isGeminiHost } from '../provenance/geminiTurnGate';
import { applyThemeClass } from '../utils/themeDetector';
import { ensureRendererStylesInRoot } from './styles';
import { isGeminiBusinessHost, isInsideGeminiBusinessUserMessage } from '../../../utils/shadowDomTraversal';
import { createLogger } from '@extension/shared/lib/logger';
import { bindI18nDomSync, setI18nAttr, setI18nText, type MessageKey } from '@extension/shared';

// State management for rendered elements

const logger = createLogger('FunctionResultRenderer');
if (typeof document !== 'undefined') {
  bindI18nDomSync(document);
}

export const processedResultElements = new WeakSet<HTMLElement>();
export const renderedFunctionResults = new Map<string, HTMLDivElement>();

/**
 * Common interface for expandable content configuration
 */
interface ExpandableConfig {
  blockId: string;
  className: string;
  headerKey: MessageKey;
  expandTitleKey: MessageKey;
  collapseTitleKey: MessageKey;
  callId?: string;
  summaryBadge?: string;
  statusVariant?: 'success' | 'error' | 'info';
}

const BLOCK_LINE_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'PRE',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TR',
]);

/**
 * Walk `<p>`, `<br>`, `<hr>`, and other block elements to reconstruct newlines that
 * `ucs-fast-markdown` on business.gemini.google omits between sibling `<p>` elements.
 */
const readBlockTextPreservingLines = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue ?? '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = node as Element;
  const tag = el.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'HR') return '\n---\n';
  if (el.childNodes.length === 0) return el.textContent ?? '';

  let out = '';
  let prevWasBlock = false;
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i];
    const isBlock = child.nodeType === Node.ELEMENT_NODE && BLOCK_LINE_TAGS.has((child as Element).tagName);
    const childText = readBlockTextPreservingLines(child);
    if (childText.length === 0) continue;

    if ((isBlock || prevWasBlock) && out.length > 0 && !out.endsWith('\n') && !childText.startsWith('\n')) {
      out += '\n';
    }
    out += childText;
    prevWasBlock = isBlock;
  }
  return out;
};

const truncateSummary = (text: string, maxLen = 48): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).trimEnd() + '…';
};

const formatCompactBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
};

const extractPathBasename = (rawPath: string): string => {
  const parts = rawPath.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : rawPath;
};

const unwrapResultPayload = (body: string): { parsed: unknown; isErrorEnvelope: boolean; textFallback: string } => {
  try {
    const parsed = JSON.parse(body);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).content)
    ) {
      const record = parsed as Record<string, unknown>;
      const isErrorEnvelope = record.isError === true;
      const firstTextItem = (record.content as Array<Record<string, unknown>>).find(
        item => item && item.type === 'text' && typeof item.text === 'string',
      );
      if (firstTextItem && typeof firstTextItem.text === 'string') {
        const innerText = firstTextItem.text.trim();
        try {
          return { parsed: JSON.parse(innerText), isErrorEnvelope, textFallback: innerText };
        } catch {
          return { parsed: null, isErrorEnvelope, textFallback: innerText };
        }
      }
      return { parsed, isErrorEnvelope, textFallback: body };
    }
    return { parsed, isErrorEnvelope: false, textFallback: body };
  } catch {
    return { parsed: null, isErrorEnvelope: false, textFallback: body };
  }
};

const isResultError = (body: string): boolean => {
  const { parsed, isErrorEnvelope, textFallback } = unwrapResultPayload(body);
  if (isErrorEnvelope) return true;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj.ok === false || obj.isError === true) return true;
    if (typeof obj.error === 'string' && obj.error.trim().length > 0) return true;
  }
  return /^\s*(?:error|failed)\s*:/i.test(textFallback);
};

const summarizeFunctionResults = (
  results: Array<{ callId?: string; body: string }>,
): { summary: string; status: 'success' | 'error' } => {
  if (results.length > 1) {
    const errorCount = results.filter(r => isResultError(r.body)).length;
    if (errorCount > 0) {
      return {
        summary: truncateSummary(`${results.length} results · ${errorCount} error${errorCount === 1 ? '' : 's'}`),
        status: 'error',
      };
    }
    return {
      summary: truncateSummary(`${results.length} results`),
      status: 'success',
    };
  }

  const body = results[0]?.body ?? '';
  const { parsed, isErrorEnvelope, textFallback } = unwrapResultPayload(body);

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const hasError =
      isErrorEnvelope ||
      obj.ok === false ||
      obj.isError === true ||
      (typeof obj.error === 'string' && obj.error.trim().length > 0);

    if (hasError) {
      const detail =
        typeof obj.error === 'string' && obj.error.trim()
          ? obj.error.trim()
          : typeof obj.message === 'string' && obj.message.trim()
            ? obj.message.trim()
            : '';
      return {
        summary: truncateSummary(detail ? `error · ${detail}` : 'error'),
        status: 'error',
      };
    }

    const parts: string[] = [];
    if (obj.ok === true) {
      parts.push('ok');
    }

    const pathVal = obj.path ?? obj.filePath ?? obj.file ?? obj.filename;
    if (typeof pathVal === 'string' && pathVal.trim().length > 0) {
      parts.push(extractPathBasename(pathVal.trim()));
    } else if (Array.isArray(obj.files)) {
      parts.push(`${obj.files.length} files`);
    } else if (Array.isArray(obj.matches)) {
      parts.push(`${obj.matches.length} matches`);
    } else if (Array.isArray(obj.diagnostics)) {
      parts.push(`${obj.diagnostics.length} diagnostics`);
    } else if (Array.isArray(obj.entries)) {
      parts.push(`${obj.entries.length} entries`);
    } else if (Array.isArray(obj.items)) {
      parts.push(`${obj.items.length} items`);
    } else if (Array.isArray(obj.liveInstances)) {
      parts.push(`${obj.liveInstances.length} workspaces`);
    }

    const linesVal = typeof obj.lines === 'number' ? obj.lines : typeof obj.lineCount === 'number' ? obj.lineCount : null;
    if (linesVal !== null && Number.isFinite(linesVal)) {
      parts.push(`${linesVal} lines`);
    } else if (typeof obj.bytesWritten === 'number' && Number.isFinite(obj.bytesWritten)) {
      parts.push(formatCompactBytes(obj.bytesWritten));
    }

    if (parts.length === 0) {
      parts.push(formatCompactBytes(body.length));
    }
    return {
      summary: truncateSummary(parts.join(' · ')),
      status: 'success',
    };
  }

  if (Array.isArray(parsed)) {
    return {
      summary: truncateSummary(`${parsed.length} items`),
      status: isErrorEnvelope ? 'error' : 'success',
    };
  }

  if (isErrorEnvelope || /^\s*(?:error|failed)\s*:/i.test(textFallback)) {
    const firstLine = textFallback.split(/\r?\n/)[0]?.trim() || 'error';
    return {
      summary: truncateSummary(firstLine),
      status: 'error',
    };
  }

  const lineCount = textFallback ? textFallback.split(/\r?\n/).length : 0;
  const sizeLabel = formatCompactBytes(textFallback.length);
  return {
    summary: truncateSummary(lineCount > 1 ? `${lineCount} lines · ${sizeLabel}` : sizeLabel),
    status: 'success',
  };
};

/**
 * Creates a themed content area with consistent styling
 */
const createThemedContentArea = (className: string): HTMLDivElement => {
  const contentArea = document.createElement('div');
  contentArea.className = className;
  contentArea.style.width = '100%';
  contentArea.style.boxSizing = 'border-box';
  contentArea.style.whiteSpace = 'pre-wrap';
  contentArea.style.wordBreak = 'break-word';

  return contentArea;
};

/**
 * Creates an expandable content wrapper with consistent styling
 */
const createExpandableContent = (): HTMLDivElement => {
  const expandableContent = document.createElement('div');
  expandableContent.className = 'expandable-content';
  expandableContent.style.overflow = 'hidden';
  expandableContent.style.maxHeight = '0px';
  expandableContent.style.opacity = '0';
  expandableContent.style.padding = '0 12px';
  expandableContent.style.width = '100%';
  expandableContent.style.boxSizing = 'border-box';
  expandableContent.style.transition = 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)';
  return expandableContent;
};

/**
 * Creates a header with expand/collapse functionality
 */
const createExpandableHeader = (
  config: ExpandableConfig,
): { header: HTMLDivElement; expandButton: HTMLButtonElement } => {
  const header = document.createElement('div');
  header.className = config.className.includes('system') ? 'function-name system-header' : 'function-name';

  // Create left section
  const leftSection = document.createElement('div');
  leftSection.className = 'function-name-left';

  if (config.statusVariant) {
    const dot = document.createElement('span');
    dot.className = `result-pill-dot result-pill-dot--${config.statusVariant}`;
    dot.setAttribute('aria-hidden', 'true');
    leftSection.appendChild(dot);
  }

  const nameText = document.createElement('div');
  nameText.className = 'function-name-text';
  setI18nText(nameText, config.headerKey);
  leftSection.appendChild(nameText);

  if (config.summaryBadge) {
    const summaryBadge = document.createElement('span');
    summaryBadge.className = 'result-summary-badge';
    summaryBadge.textContent = config.summaryBadge;
    summaryBadge.title = config.summaryBadge;
    leftSection.appendChild(summaryBadge);
  }

  // Create right section
  const rightSection = document.createElement('div');
  rightSection.className = 'function-name-right';

  // Add call ID if available (for function results)
  if (config.callId) {
    const callIdElement = document.createElement('div');
    callIdElement.className = 'call-id';
    callIdElement.textContent = config.callId;
    rightSection.appendChild(callIdElement);
  }

  // Create expand button
  const expandButton = document.createElement('button');
  expandButton.className = 'expand-button';
  expandButton.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M8 10l4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
  setI18nAttr(expandButton, 'title', config.expandTitleKey);
  rightSection.appendChild(expandButton);

  header.appendChild(leftSection);
  header.appendChild(rightSection);

  return { header, expandButton };
};

/**
 * Sets up expand/collapse functionality for a container
 */
const setupExpandCollapse = (
  container: HTMLDivElement,
  expandableContent: HTMLDivElement,
  expandButton: HTMLButtonElement,
  config: ExpandableConfig,
): void => {
  expandButton.onclick = e => {
    e.preventDefault();
    e.stopPropagation();

    const isCurrentlyExpanded = container.classList.contains('expanded');
    const expandIcon = expandButton.querySelector('svg path');

    if (isCurrentlyExpanded) {
      // Collapse
      container.classList.remove('expanded');

      // Get current computed height including padding
      const currentHeight = expandableContent.scrollHeight;
      expandableContent.style.maxHeight = currentHeight + 'px';
      expandableContent.offsetHeight; // Force reflow

      requestAnimationFrame(() => {
        expandableContent.style.maxHeight = '0px';
        expandableContent.style.opacity = '0';
        expandableContent.style.paddingTop = '0';
        expandableContent.style.paddingBottom = '0';

        if (expandIcon) {
          expandIcon.setAttribute('d', 'M8 10l4 4 4-4');
        }
        setI18nAttr(expandButton, 'title', config.expandTitleKey);
      });
    } else {
      // Expand
      container.classList.add('expanded');
      expandableContent.style.display = 'block';
      expandableContent.style.maxHeight = '0px';
      expandableContent.style.opacity = '0';
      expandableContent.style.paddingTop = '0';
      expandableContent.style.paddingBottom = '0';

      // Calculate target height with padding
      const targetHeight = expandableContent.scrollHeight + 24; // 12px top + 12px bottom padding

      requestAnimationFrame(() => {
        expandableContent.style.maxHeight = targetHeight + 'px';
        expandableContent.style.opacity = '1';
        expandableContent.style.paddingTop = '12px';
        expandableContent.style.paddingBottom = '12px';

        if (expandIcon) {
          expandIcon.setAttribute('d', 'M16 14l-4-4-4 4');
        }
        setI18nAttr(expandButton, 'title', config.collapseTitleKey);
      });
    }
  };
};

/**
 * Creates the container for a result or system message card.
 */
const createCardContainer = (className: string, blockId: string): HTMLDivElement => {
  const container = document.createElement('div');
  container.className = className;
  container.setAttribute('data-block-id', blockId);
  container.style.width = '100%';
  container.style.boxSizing = 'border-box';
  return container;
};

/**
 * Replaces the content of a block with new content
 */
const replaceBlockContent = (block: HTMLElement, newContent: HTMLElement): void => {
  rememberAistudioRenderedChunk(block, newContent);
  while (block.firstChild) {
    block.removeChild(block.firstChild);
  }
  block.appendChild(newContent);
};

/**
 * Lit-safe Shadow DOM mount for business.gemini.google (`ucs-fast-markdown`):
 * appends `.mcp-result-mount` as a ShadowRoot sibling and hides Lit's `div.markdown-document`
 * via host attribute CSS so Lit's child parts and comment markers are never mutated.
 * Falls back to `replaceBlockContent` on all other hosts.
 */
const mountResultForBlock = (block: HTMLElement, newContent: HTMLElement): void => {
  if (isGeminiBusinessHost()) {
    const root = block.getRootNode();
    if (root instanceof ShadowRoot && root.host?.tagName === 'UCS-FAST-MARKDOWN') {
      const host = root.host as HTMLElement;
      ensureRendererStylesInRoot(root);
      root.querySelectorAll('.mcp-result-mount').forEach(existing => existing.remove());
      const mount = document.createElement('div');
      mount.className = 'mcp-result-mount';
      mount.appendChild(newContent);
      root.appendChild(mount);
      host.setAttribute('data-mcp-result-collapsed', 'true');
      return;
    }
  }
  replaceBlockContent(block, newContent);
};

/**
 * Renders a system message box
 *
 * @param block HTML element to render the system message in
 * @param content The system message content
 */
const renderSystemMessageBox = (block: HTMLElement, content: string, isReminder = false): void => {
  try {
    // Generate a unique ID for this block
    const blockId = `system-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    block.setAttribute('data-block-id', blockId);

    // Create container
    const systemContainer = createCardContainer('function-block system-message-container', blockId);

    // Chip flush sends "<user text>\n\n---\n<instructions/context>"; Markdown hosts may turn `---` into <hr>
    // (absent from textContent), so fall back to splitting directly at the instructions/reminder header.
    const sysIdx = content.search(
      /\[SuperAssistant tools|\[MCP SuperAssistant reminder\]|\[(?:MCP )?SuperAssistant browser tools|<system>/i,
    );
    const sep = sysIdx < 0 ? content.indexOf('\n---\n') : content.lastIndexOf('\n---\n', sysIdx);
    const splitIdx = sep >= 0 ? sep : sysIdx;
    let userText = splitIdx > 0 ? content.slice(0, splitIdx).trim() : '';
    let systemBody =
      sep >= 0
        ? content.slice(sep + 5).trim()
        : sysIdx > 0
          ? content.slice(sysIdx).trim()
          : content;

    // When autoInjectFirstTurn or MCP -> Insert prepends `[SuperAssistant tools ... </system>\n\n<user question>`,
    // splitIdx is 0; extract any trailing user prompt after the closing </system> tag so it stays visible.
    if (!userText) {
      const closeMatches = Array.from(systemBody.matchAll(/<\/system>/gi));
      if (closeMatches.length > 0) {
        const lastClose = closeMatches[closeMatches.length - 1];
        const closeEnd = (lastClose.index ?? 0) + lastClose[0].length;
        const trailing = systemBody.slice(closeEnd).trim();
        if (trailing.length > 0) {
          userText = trailing;
          systemBody = systemBody.slice(0, closeEnd).trim();
        }
      }
    }

    // Create header and expand button
    const config: ExpandableConfig = {
      blockId,
      className: 'system-message-container',
      headerKey: isReminder ? 'chips.mcpReminder' : 'card.systemContextTitle',
      expandTitleKey: 'card.expandSystemMsg',
      collapseTitleKey: 'card.collapseSystemMsg',
      summaryBadge: formatCompactBytes(systemBody.length),
      statusVariant: 'info',
    };

    const { header, expandButton } = createExpandableHeader(config);
    const expandableContent = createExpandableContent();
    const contentArea = createThemedContentArea('param-value system-message-content');

    // Add the system message content with proper newline handling
    // Force proper text formatting to override any website CSS
    contentArea.style.whiteSpace = 'pre-wrap';
    contentArea.style.wordBreak = 'break-word';
    contentArea.style.overflowWrap = 'break-word';
    contentArea.style.fontFamily =
      'var(--font-system), -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    contentArea.textContent = systemBody;
    expandableContent.appendChild(contentArea);

    // Setup expand/collapse functionality
    setupExpandCollapse(systemContainer, expandableContent, expandButton, config);
    header.onclick = expandButton.onclick;

    // Add components to container
    systemContainer.appendChild(header);
    systemContainer.appendChild(expandableContent);

    if (CONFIG.useHostTheme) {
      applyThemeClass(systemContainer, block);
    }
    if (userText) {
      const wrapper = document.createElement('div');
      wrapper.className = 'system-message-wrapper';
      const text = document.createElement('div');
      text.className = 'system-message-user-text';
      text.textContent = userText;
      wrapper.append(text, systemContainer);
      mountResultForBlock(block, wrapper);
    } else {
      mountResultForBlock(block, systemContainer);
    }
  } catch (e) {
    logger.error('[renderSystemMessageBox] Error rendering system message:', e);
  }
};

/**
 * Renders different content types in the function result
 */
const renderFunctionResultContent = (resultContent: string, contentArea: HTMLDivElement): void => {
  try {
    const jsonResult = JSON.parse(resultContent);

    // If it's JSON and has content array, render it properly
    if (jsonResult && jsonResult.content && Array.isArray(jsonResult.content)) {
      // Render each content item
      jsonResult.content.forEach((item: any) => {
        if (item.type === 'text') {
          const textDiv = document.createElement('div');
          textDiv.className = 'function-result-text';
          textDiv.style.margin = '0 0 10px 0';
          textDiv.style.whiteSpace = 'pre-wrap';
          textDiv.style.wordBreak = 'break-word';
          textDiv.textContent = item.text;
          contentArea.appendChild(textDiv);
        } else if (item.type === 'image' && item.url) {
          const imgContainer = document.createElement('div');
          imgContainer.className = 'function-result-image';
          imgContainer.style.margin = '10px 0';

          const img = document.createElement('img');
          img.src = item.url;
          img.alt = item.alt || 'Image';
          img.style.maxWidth = '100%';
          img.style.borderRadius = '4px';

          imgContainer.appendChild(img);
          contentArea.appendChild(imgContainer);
        } else if (item.type === 'code' && item.code) {
          const codeContainer = document.createElement('div');
          codeContainer.className = 'function-result-code';
          codeContainer.style.margin = '10px 0';
          codeContainer.style.backgroundColor = 'rgba(0, 0, 0, 0.05)';
          codeContainer.style.borderRadius = '4px';
          codeContainer.style.padding = '10px';

          const pre = document.createElement('pre');
          pre.style.margin = '0';
          pre.style.whiteSpace = 'pre-wrap';
          pre.style.wordBreak = 'break-word';
          pre.style.fontFamily = 'monospace';
          pre.textContent = item.code;

          codeContainer.appendChild(pre);
          contentArea.appendChild(codeContainer);
        } else {
          // For unknown types, just render as JSON
          const unknownDiv = document.createElement('div');
          unknownDiv.className = 'function-result-unknown';
          unknownDiv.style.margin = '5px 0';
          unknownDiv.style.fontFamily = 'monospace';
          unknownDiv.style.fontSize = '12px';
          unknownDiv.textContent = JSON.stringify(item, null, 2);
          contentArea.appendChild(unknownDiv);
        }
      });
    } else {
      // If it's JSON but not in the expected format, format it nicely
      const pre = document.createElement('pre');
      pre.style.margin = '0';
      pre.style.whiteSpace = 'pre-wrap';
      pre.style.wordBreak = 'break-word';
      pre.style.fontFamily = 'monospace';
      pre.textContent = JSON.stringify(jsonResult, null, 2);
      contentArea.appendChild(pre);
    }
  } catch (e) {
    // If not JSON, just display as text with proper line breaks
    contentArea.style.whiteSpace = 'pre-wrap';
    contentArea.style.wordBreak = 'break-word';
    contentArea.textContent = resultContent;
  }
};

/**
 * Creates a complete expandable block with header and content
 */
const createExpandableBlock = (config: ExpandableConfig, contentArea: HTMLDivElement): HTMLDivElement => {
  const container = createCardContainer('function-block ' + config.className, config.blockId);
  const { header, expandButton } = createExpandableHeader(config);
  const expandableContent = createExpandableContent();

  expandableContent.appendChild(contentArea);
  setupExpandCollapse(container, expandableContent, expandButton, config);
  header.onclick = expandButton.onclick;

  container.appendChild(header);
  container.appendChild(expandableContent);

  return container;
};

const FUNCTION_RESULT_PAIR_RE = /<function_result\b[^>]*>[\s\S]*?<\/function_result>/;

/**
 * Only explicit hiding counts: `hidden`, `aria-hidden="true"`, `display:none`,
 * `visibility:hidden|collapse`, `opacity:0`. Layout size is not used because an
 * element may simply not be laid out yet, and dropping it would lose text.
 */
const isExplicitlyHidden = (element: HTMLElement, boundary: HTMLElement): boolean => {
  const view = element.ownerDocument?.defaultView ?? null;

  for (let node: HTMLElement | null = element; node && node !== boundary; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return true;
    if (!view) continue;
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (style.opacity !== '' && Number(style.opacity) === 0) return true;
  }

  return false;
};

// Compare complete sibling result bodies at their original location. Preserve all
// other text nodes and whitespace, including results elsewhere in the bubble.
const readGeminiResultText = (node: Node, bubble: HTMLElement): string => {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
  if (!(node instanceof Element)) return '';
  if (node.tagName === 'BR') return '\n';
  if (node.childElementCount === 0) return node.textContent ?? '';

  const children = Array.from(node.childNodes, child => ({ child, text: readGeminiResultText(child, bubble) }));
  const groups = new Map<string, HTMLElement[]>();
  for (const { child, text } of children) {
    if (!(child instanceof HTMLElement) || !FUNCTION_RESULT_PAIR_RE.test(text)) continue;
    const key = text.trim();
    const group = groups.get(key);
    if (group) group.push(child);
    else groups.set(key, [child]);
  }

  const mirrors = new Set<Node>();
  // Gemini's accessibility heading repeats the whole message (with a localized speaker
  // prefix). Its visible counterpart is split across paragraphs, not a single sibling.
  const readerLabel = node.matches('.query-text')
    ? node.querySelector(':scope > .screen-reader-user-query-label')
    : null;
  if (readerLabel) {
    const lines = children.filter(({ child }) => child instanceof Element && child.matches('.query-text-line'));
    const body = lines.map(({ text }) => text === '\n' ? '' : text).join('\n').trim();
    const labelText = readerLabel.textContent?.trimEnd() ?? '';
    const labelResults = labelText.match(/<function_result\b[\s\S]*/)?.[0];
    const visibleResults = body.match(/<function_result\b[\s\S]*/)?.[0];
    // During rendering the visible lines may still be a prefix of the complete message.
    if (labelResults && visibleResults && visibleResults.length < labelResults.length
        && labelResults.startsWith(visibleResults) && FUNCTION_RESULT_PAIR_RE.test(labelResults)) {
      for (const { child } of lines) mirrors.add(child);
    } else if (FUNCTION_RESULT_PAIR_RE.test(body)) {
      mirrors.add(readerLabel);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const hidden = group.filter(child => isExplicitlyHidden(child, bubble));
    if (hidden.length < group.length) hidden.forEach(child => mirrors.add(child));
  }

  let result = '';
  let previousWasLine = false;
  for (const { child, text } of children) {
    if (mirrors.has(child)) continue;
    const isLine = child instanceof Element && child.matches('p, .query-text-line');
    if (isLine && previousWasLine && !result.endsWith('\n')) result += '\n';
    result += text;
    if (child instanceof Element || text.trim()) previousWasLine = isLine;
  }
  return result;
};

/**
 * Main function to render a function result block
 *
 * @param block HTML element containing a function result
 * @param isProcessingRef Reference to processing state
 * @returns Boolean indicating whether rendering was successful
 */
export const renderFunctionResult = (block: HTMLElement, isProcessingRef: { current: boolean }): boolean => {
  try {
    // Skip if already processed
    if (processedResultElements.has(block)) {
      return false;
    }

    // On business.gemini.google, never touch assistant markdown blocks.
    if (isGeminiBusinessHost() && !isInsideGeminiBusinessUserMessage(block)) {
      return false;
    }

    let content = isGeminiBusinessHost() ? readBlockTextPreservingLines(block) : (block.textContent || '');
    const trimmedContent = content.trim();
    if (trimmedContent.length === 0) {
      // Do not permanently mark empty/hydrating user bubbles as processed.
      return false;
    }

    // Check if it contains MCP SuperAssistant system message or reminder tags
    // (skip when the message itself starts with <function_result> so tool outputs
    // containing literal `<system>` source code are never misclassified as system context).
    const startsWithFunctionResult = /^<function_result\b/i.test(trimmedContent);
    const isSystemContext =
      content.includes('<SYSTEM>') ||
      content.includes('</SYSTEM>') ||
      content.includes('<system>') ||
      content.includes('</system>') ||
      content.includes('[SuperAssistant tools');
    const isReminder = content.includes('[MCP SuperAssistant reminder]');
    if (!startsWithFunctionResult && (isSystemContext || isReminder)) {
      processedResultElements.add(block);
      renderSystemMessageBox(block, trimmedContent, !isSystemContext && isReminder);
      return true;
    }

    // One submitted message can contain results from several calls, in delivery order.
    if (isGeminiHost() && block.matches('div.query-content') && FUNCTION_RESULT_PAIR_RE.test(content)) {
      content = readGeminiResultText(block, block);
    }
    const results = Array.from(
      content.matchAll(/<function_result\b([^>]*)>([\s\S]*?)<\/function_result>/g),
      ([, attributes, body]) => ({
        callId: /\bcall_id="([^"]*)"/.exec(attributes)?.[1],
        body: body.trim(),
      }),
    );
    if (results.length === 0) {
      if (!content.includes('<function_result')) {
        processedResultElements.add(block);
      }
      return false;
    }

    // Mark as processed now that we have a matched result payload
    processedResultElements.add(block);

    // Generate a unique ID for this block
    const blockId = `result-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    block.setAttribute('data-block-id', blockId);

    try {
      const { summary, status } = summarizeFunctionResults(results);

      // Create configuration for expandable block
      const config: ExpandableConfig = {
        blockId,
        className: 'function-result-container',
        headerKey: 'card.toolResultTitle',
        expandTitleKey: 'card.expandToolResult',
        collapseTitleKey: 'card.collapseToolResult',
        callId: results.length === 1 ? results[0].callId : undefined,
        summaryBadge: summary,
        statusVariant: status,
      };

      // Create content area and render content
      const contentArea = createThemedContentArea('param-value function-result-content');
      if (results.length === 1) {
        renderFunctionResultContent(results[0].body, contentArea);
      } else {
        for (const { callId, body } of results) {
          const section = document.createElement('div');
          if (contentArea.childElementCount > 0) section.style.marginTop = '12px';
          renderFunctionResultContent(body, section);
          if (callId) {
            const label = document.createElement('div');
            label.className = 'call-id';
            label.textContent = callId;
            section.prepend(label);
          }
          contentArea.appendChild(section);
        }
      }

      // Create the complete expandable block
      const resultContainer = createExpandableBlock(config, contentArea);
      resultContainer.setAttribute('data-result-status', status);

      if (CONFIG.useHostTheme) {
        applyThemeClass(resultContainer, block);
      }
      // Mount via Lit-safe ShadowRoot sibling on business.gemini.google or replace on Light-DOM hosts
      mountResultForBlock(block, resultContainer);

      // Store the rendered block for future reference
      renderedFunctionResults.set(blockId, resultContainer);

      return true;
    } catch (e) {
      logger.error('Error parsing function result:', e);
      return false;
    }
  } catch (e) {
    logger.error('Error rendering function result:', e);
    return false;
  } finally {
    // Reset processing state
    isProcessingRef.current = false;
  }
};
