import type { FunctionInfo } from '../core/types';
import { CONFIG } from '../core/config';
import { createLogger } from '@extension/shared/lib/logger';

/**
 * JSON function call line types
 */

const logger = createLogger('parseJSONLine');

interface JSONFunctionLine {
  type: 'function_call_start' | 'description' | 'parameter' | 'function_call_end';
  name?: string;
  call_id?: number | string;
  text?: string;
  key?: string;
  value?: any;
}

export interface CompactToolCall {
  kind: 'compact_call';
  tool: string;
  callId: string | null;
  args: Record<string, any>;
  description: string | null;
}

const COMPACT_CALL_KEYS = new Set([
  'tool',
  'call',
  'id',
  'call_id',
  'args',
  'params',
  'parameters',
  'desc',
  'description',
]);

/**
 * State for tracking JSON function call parsing
 */
interface JSONFunctionState {
  hasFunctionStart: boolean;
  hasFunctionEnd: boolean;
  functionName: string | null;
  callId: string | null;
  description: string | null;
  parameterCount: number;
  lines: JSONFunctionLine[];
}

/**
 * Strip language tags, code fences, and localized copy-code prefixes from a line
 * so the JSON object/array can be parsed directly.
 */
const cleanJSONLineForParse = (line: string): string | null => {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // First try: strip language tags (fast path for clean content)
  let cleaned = stripLanguageTags(trimmed);

  // If cleaned content doesn't start with { or [, extract JSON directly
  // This handles localized UI labels like "json复制代码{...}"
  if (cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
    const jsonStart = cleaned.search(/[\[{]/);
    if (jsonStart > 0) {
      cleaned = cleaned.substring(jsonStart);
    }
  }

  return cleaned || null;
};

/**
 * Validate and normalize a parsed JSON object as a Single-Line Compact Tool Call:
 *   {"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}
 * Aliases supported:
 *   - tool | call
 *   - id | call_id
 *   - args | params | parameters (optional; omitted or {} -> {})
 *   - desc | description (optional)
 */
export const parseCompactCallObject = (parsed: unknown): CompactToolCall | null => {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;

  // Legacy JSONL lines carry a `type` discriminator and are parsed by parseJSONLine.
  if ('type' in obj) {
    return null;
  }

  const rawTool = obj.tool !== undefined ? obj.tool : obj.call;
  if (typeof rawTool !== 'string') {
    return null;
  }
  const tool = rawTool.trim();
  if (!tool || /\s/.test(tool)) {
    return null;
  }

  // Reject unrelated JSON objects (e.g. {"tool":"eslint","version":"9.0"}) that carry unknown keys.
  for (const key of Object.keys(obj)) {
    if (!COMPACT_CALL_KEYS.has(key)) {
      return null;
    }
  }

  let callId: string | null = null;
  const rawId = obj.id !== undefined ? obj.id : obj.call_id;
  if (rawId !== undefined && rawId !== null) {
    if (typeof rawId === 'number') {
      if (!Number.isFinite(rawId)) return null;
      callId = String(rawId);
    } else if (typeof rawId === 'string') {
      const trimmedId = rawId.trim();
      callId = trimmedId.length > 0 ? trimmedId : null;
    } else {
      return null;
    }
  }

  let args: Record<string, any> = {};
  const rawArgs =
    obj.args !== undefined ? obj.args : obj.params !== undefined ? obj.params : obj.parameters;
  if (rawArgs !== undefined && rawArgs !== null) {
    if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return null;
    }
    args = rawArgs as Record<string, any>;
  }

  let description: string | null = null;
  const rawDesc = obj.desc !== undefined ? obj.desc : obj.description;
  if (rawDesc !== undefined && rawDesc !== null) {
    if (typeof rawDesc !== 'string') {
      return null;
    }
    description = rawDesc;
  }

  return {
    kind: 'compact_call',
    tool,
    callId,
    args,
    description,
  };
};

/**
 * Parse a single line as a complete Single-Line Compact Tool Call.
 * Returns null if the line is incomplete, malformed, legacy JSONL, or not a tool call.
 */
export const parseCompactCallLine = (line: string): CompactToolCall | null => {
  try {
    const cleaned = cleanJSONLineForParse(line);
    if (!cleaned || !cleaned.startsWith('{')) return null;
    const parsed = JSON.parse(cleaned);
    return parseCompactCallObject(parsed);
  } catch {
    return null;
  }
};

/**
 * Detect whether an unparseable streaming line is a partial Single-Line Compact Tool Call.
 * Never returns true for complete valid JSON (handled by parseCompactCallLine) or unrelated objects.
 */
const looksLikePartialCompactCall = (line: string): boolean => {
  const cleaned = cleanJSONLineForParse(line);
  if (!cleaned || !cleaned.startsWith('{')) return false;

  // Complete JSON is never partial: either parseCompactCallLine matched it, or it is not a tool call.
  try {
    JSON.parse(cleaned);
    return false;
  } catch {
    // Expected while streaming an incomplete line.
  }

  // Legacy {"type": ...} lines belong to legacy JSONL parsing.
  if (/^\{\s*['"]type['"]\s*:/i.test(cleaned)) return false;

  const hasCompactToolKey =
    /^\{\s*['"](?:tool|call)['"]\s*:/i.test(cleaned) ||
    (/^\{\s*['"](?:id|call_id|desc|description)['"]\s*:/i.test(cleaned) &&
      /['"](?:tool|call)['"]\s*:/i.test(cleaned));

  if (!hasCompactToolKey) return false;

  // Once the tool name string closes, reject whitespace-containing prose values.
  const closedToolMatch = cleaned.match(/['"](?:tool|call)['"]\s*:\s*"([^"]*)"/);
  if (closedToolMatch) {
    const name = closedToolMatch[1].trim();
    if (!name || /\s/.test(name)) return false;
  }

  // Reject if a non-compact top-level key appears before the args/params/parameters object.
  const argsPos = cleaned.search(/['"](?:args|params|parameters)['"]\s*:/i);
  const headerPart = argsPos >= 0 ? cleaned.slice(0, argsPos) : cleaned;
  const keyMatches = headerPart.matchAll(/[{,]\s*"([^"]+)"\s*:/g);
  for (const m of keyMatches) {
    if (!COMPACT_CALL_KEYS.has(m[1])) return false;
  }

  return true;
};

/**
 * Extract tool name, call id, and description from a partial/streaming compact call line.
 */
const extractPartialCompactInfo = (
  cleaned: string,
): { functionName: string | null; callId: string | null; description: string | null } => {
  let functionName: string | null = null;
  let callId: string | null = null;
  let description: string | null = null;

  // Restrict metadata extraction to the header portion before args/params/parameters when present
  // so nested args keys named "id", "tool", or "description" are not mistaken for call metadata.
  const argsPos = cleaned.search(/['"](?:args|params|parameters)['"]\s*:/i);
  const header = argsPos >= 0 ? cleaned.slice(0, argsPos) : cleaned;

  const toolMatch = header.match(/['"](?:tool|call)['"]\s*:\s*"([^"]+)"/);
  if (toolMatch) {
    const name = toolMatch[1].trim();
    if (name && !/\s/.test(name)) {
      functionName = name;
    }
  }

  const idMatch = header.match(/['"](?:id|call_id)['"]\s*:\s*(-?\d+|"[^"]+")/);
  if (idMatch) {
    callId = idMatch[1].replace(/^"|"$/g, '');
  }

  const descMatch = header.match(/['"](?:desc|description)['"]\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (descMatch) {
    description = unescapePartialJsonString(descMatch[1]);
  }

  return { functionName, callId, description };
};

/**
 * Extract parameters from a partial/streaming compact call's args/params/parameters object.
 */
const extractPartialCompactArgs = (cleaned: string): Record<string, any> => {
  const out: Record<string, any> = {};
  const argsMatch = /(?:^|[{,\s])['"](?:args|params|parameters)['"]\s*:\s*\{/i.exec(cleaned);
  if (!argsMatch) return out;

  let i = argsMatch.index + argsMatch[0].length;
  const len = cleaned.length;

  const skipWs = () => {
    while (i < len && /\s/.test(cleaned[i])) i++;
  };

  while (i < len) {
    skipWs();
    if (i >= len || cleaned[i] === '}') break;
    if (cleaned[i] === ',') {
      i++;
      continue;
    }
    if (cleaned[i] !== '"') break;

    // Parse parameter key
    const keyStart = i;
    i++;
    let escaped = false;
    while (i < len) {
      const ch = cleaned[i];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i++;
    }
    if (i >= len || cleaned[i] !== '"') break;
    let key: string;
    try {
      key = JSON.parse(cleaned.slice(keyStart, i + 1));
    } catch {
      key = unescapePartialJsonString(cleaned.slice(keyStart + 1, i));
    }
    i++; // consume closing quote

    skipWs();
    if (i >= len || cleaned[i] !== ':') break;
    i++; // consume ':'
    skipWs();
    if (i >= len) break;

    const valStart = i;
    const first = cleaned[i];
    if (first === '"') {
      i++;
      let valEsc = false;
      while (i < len) {
        const ch = cleaned[i];
        if (valEsc) {
          valEsc = false;
        } else if (ch === '\\') {
          valEsc = true;
        } else if (ch === '"') {
          break;
        }
        i++;
      }
      if (i < len && cleaned[i] === '"') {
        const rawSlice = cleaned.slice(valStart, i + 1);
        try {
          out[key] = JSON.parse(rawSlice);
        } catch {
          out[key] = unescapePartialJsonString(cleaned.slice(valStart + 1, i));
        }
        i++;
      } else {
        // Streaming partial string value
        out[key] = unescapePartialJsonString(cleaned.slice(valStart + 1));
        break;
      }
    } else if (first === '{' || first === '[') {
      const openCh = first;
      const closeCh = first === '{' ? '}' : ']';
      let depth = 1;
      let inStr = false;
      let esc = false;
      i++;
      while (i < len && depth > 0) {
        const ch = cleaned[i];
        if (esc) {
          esc = false;
        } else if (ch === '\\' && inStr) {
          esc = true;
        } else if (ch === '"') {
          inStr = !inStr;
        } else if (!inStr) {
          if (ch === openCh) depth++;
          else if (ch === closeCh) depth--;
        }
        i++;
      }
      if (depth === 0) {
        try {
          out[key] = JSON.parse(cleaned.slice(valStart, i));
        } catch {
          // Ignore malformed nested structure
        }
      } else {
        break;
      }
    } else {
      while (i < len && cleaned[i] !== ',' && cleaned[i] !== '}' && !/\s/.test(cleaned[i])) {
        i++;
      }
      const token = cleaned.slice(valStart, i);
      const isTerminated = i < len || token === 'true' || token === 'false' || token === 'null';
      if (token && isTerminated) {
        try {
          out[key] = JSON.parse(token);
        } catch {
          // Ignore incomplete primitive
        }
      }
      if (i >= len) break;
    }
  }

  return out;
};

/**
 * Parse a single line of legacy JSONL function call
 */
const parseJSONLine = (line: string): JSONFunctionLine | null => {
  try {
    const cleaned = cleanJSONLineForParse(line);
    if (!cleaned) return null;

    const parsed = JSON.parse(cleaned);

    // Validate it's a function call line
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.type || typeof parsed.type !== 'string') {
      return null;
    }

    return parsed as JSONFunctionLine;
  } catch (e) {
    return null;
  }
};

/**
 * Strip Language tags and prefixes from a line
 * Handles various formats:
 * - Language identifiers: json, jsonl, javascript, typescript, python, etc.
 * - Copy code buttons: "Copy code", "copy", etc.
 * - Combined formats: "jsonCopy code", "javascriptcopy", etc.
 * - Markdown code fence indicators: ```json, ```javascript, etc.
 * - Multiple spaces and case variations
 */
export const stripLanguageTags = (line: string): string => {
  const trimmed = line.trim();

  // First, strip markdown code fence markers (```)
  let cleaned = trimmed.replace(
    /^```\s*(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)?\s*/i,
    '',
  );

  // Then strip language tags with optional "copy" or "copy code" suffix
  // Supports: json, jsonCopy, json Copy, json copy code, jsonCopycode, jsonlCopy code, etc.
  // IMPORTANT: Order matters! Longer language names must come first (e.g., jsonl before json)
  cleaned = cleaned.replace(
    /^(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)(\s*copy(\s*code)?)?\s*/i,
    '',
  );

  // Strip standalone "copy" or "copy code" buttons that might remain
  cleaned = cleaned.replace(/^[cC]opy(\s+code)?\s*/i, '');

  return cleaned;
};

/**
 * Extract JSON objects/arrays directly from content using bracket matching.
 * Ignores any surrounding text (localized UI labels, language tags, etc.)
 * This is language-agnostic and handles any prefix/suffix around JSON.
 */
export const extractJSONObjects = (content: string): string[] => {
  const objects: string[] = [];
  let i = 0;

  while (i < content.length) {
    // Find start of JSON object or array
    if (content[i] === '{' || content[i] === '[') {
      const startChar = content[i];
      const endChar = startChar === '{' ? '}' : ']';
      const startIndex = i;
      let depth = 1;
      let inString = false;
      let escapeNext = false;
      i++;

      while (i < content.length && depth > 0) {
        const char = content[i];

        if (escapeNext) {
          escapeNext = false;
        } else if (char === '\\' && inString) {
          escapeNext = true;
        } else if (char === '"') {
          inString = !inString;
        } else if (!inString) {
          if (char === startChar) depth++;
          else if (char === endChar) depth--;
        }
        i++;
      }

      if (depth === 0) {
        const jsonStr = content.substring(startIndex, i);
        // Validate it's actually JSON with expected structure
        try {
          const parsed = JSON.parse(jsonStr);
          // Accept legacy JSONL objects (with 'type'), arrays, and single-line compact tool calls
          if (parsed && (parsed.type || Array.isArray(parsed) || parseCompactCallObject(parsed))) {
            objects.push(jsonStr);
          }
        } catch {
          // Not valid JSON, skip
        }
      }
    } else {
      i++;
    }
  }

  return objects;
};

/**
 * Extract clean content for display - finds all JSON objects and joins them.
 * Use this to sanitize content that may contain localized UI labels.
 */
export const extractCleanContent = (content: string): string => {
  const jsonObjects = extractJSONObjects(content);
  if (jsonObjects.length > 0) {
    return jsonObjects.join('\n');
  }

  // Fallback: if no valid JSON found, return original with basic cleanup
  return content.trim();
};

/**
 * Split a single line containing multiple concatenated top-level JSON objects
 * (e.g. `{...}{...}`) using string-aware brace-depth tracking so nested objects
 * like `"args":{"path":"a}{b"}` are never split.
 */
function splitTopLevelJSONObjectsOnLine(line: string): string[] {
  const cleaned = cleanJSONLineForParse(line);
  if (!cleaned || !cleaned.includes('{')) return [line];

  const parts: string[] = [];
  let i = 0;
  const len = cleaned.length;

  while (i < len) {
    if (cleaned[i] !== '{') {
      i++;
      continue;
    }
    const start = i;
    let depth = 1;
    let inString = false;
    let escapeNext = false;
    i++;

    while (i < len && depth > 0) {
      const ch = cleaned[i];
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\' && inString) {
        escapeNext = true;
      } else if (ch === '"') {
        inString = !inString;
      } else if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      i++;
    }

    parts.push(cleaned.slice(start, i));
  }

  return parts.length > 1 ? parts : [line];
}

/**
 * Detect whether multi-line input contains at least one pretty-printed JSON object
 * spanning multiple lines (without misclassifying a trailing partial streaming line).
 */
function hasMultiLineJSONObject(lines: string[]): boolean {
  if (lines.length <= 1) return false;
  for (let idx = 0; idx < lines.length - 1; idx++) {
    const cleaned = cleanJSONLineForParse(lines[idx]);
    if (!cleaned || !cleaned.startsWith('{')) continue;
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\' && inString) {
        escapeNext = true;
      } else if (ch === '"') {
        inString = !inString;
      } else if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
    }
    if (depth > 0 && !inString) {
      return true;
    }
  }
  return false;
}

/**
 * Reconstruct complete JSON objects from pretty-printed multi-line format
 * Converts multi-line formatted JSON into compact single-line JSON objects
 * using string-aware brace tracking so braces inside strings do not break grouping.
 */
function reconstructJSONObjects(lines: string[]): string[] {
  const reconstructed: string[] = [];
  let currentObject = '';
  let braceDepth = 0;
  let inObject = false;
  let inString = false;
  let escapeNext = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue; // Skip empty lines

    let work = trimmed;
    if (!inObject) {
      const cleaned = cleanJSONLineForParse(trimmed);
      if (!cleaned) continue;
      if (!cleaned.startsWith('{')) {
        const braceIdx = cleaned.indexOf('{');
        if (braceIdx === -1) continue;
        work = cleaned.substring(braceIdx);
      } else {
        work = cleaned;
      }
    }

    for (let i = 0; i < work.length; i++) {
      const char = work[i];
      if (inObject) {
        if (escapeNext) {
          escapeNext = false;
        } else if (char === '\\' && inString) {
          escapeNext = true;
        } else if (char === '"') {
          inString = !inString;
        } else if (!inString) {
          if (char === '{') {
            braceDepth++;
          } else if (char === '}') {
            braceDepth--;
          }
        }
      } else if (char === '{') {
        inObject = true;
        braceDepth = 1;
        inString = false;
        escapeNext = false;
      }

      if (inObject) {
        currentObject += char;
        if (braceDepth === 0) {
          reconstructed.push(currentObject.trim());
          currentObject = '';
          inObject = false;
          inString = false;
          escapeNext = false;
        }
      }
    }

    if (inObject && !inString && currentObject && !currentObject.endsWith(' ')) {
      currentObject += ' ';
    }
  }

  // If there's leftover content (incomplete object), add it
  if (currentObject.trim()) {
    reconstructed.push(currentObject.trim());
  }

  return reconstructed;
}

/**
 * Normalize raw JSONL content into one-object-per-line strings.
 * Handles the three wire formats the model/UI produce: newline-delimited,
 * multiple objects on a single line, and pretty-printed multi-line objects.
 * Extracted so both containsJSONFunctionCalls and splitJSONFunctionSegments
 * share the exact same line reconstruction (no forked logic).
 */
export const normalizeJSONLines = (content: string): string[] => {
  const rawLines = content.split(/\r?\n|\u2028|\u2029/);

  const isPrettyPrinted =
    rawLines.length > 1 &&
    (content.includes('{\n') ||
      content.includes('{ \n') ||
      content.includes('{\r\n') ||
      content.includes('{ \r\n') ||
      rawLines.some(line => stripLanguageTags(line).trim() === '{') ||
      hasMultiLineJSONObject(rawLines));

  if (isPrettyPrinted) {
    return reconstructJSONObjects(rawLines);
  }

  const normalized: string[] = [];
  for (const line of rawLines) {
    const split = splitTopLevelJSONObjectsOnLine(line);
    for (const part of split) {
      normalized.push(part);
    }
  }
  return normalized;
};

/**
 * Split a block that may contain MULTIPLE function-call groups into one string
 * per group. Supports:
 *   - Legacy 4-line JSONL (`function_call_start` .. `function_call_end`)
 *   - Single-Line Compact Calls (`{"tool":"...","id":1,"args":{...}}`), 1 segment per call
 *   - Mixed legacy + compact calls in the same code block
 * A trailing still-open group (streaming) is returned as the last, incomplete segment.
 * Non-call lines outside any group are dropped.
 */
export const splitJSONFunctionSegments = (content: string): string[] => {
  const lines = normalizeJSONLines(content);
  const segments: string[] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    const parsed = parseJSONLine(line);
    const type = parsed?.type;

    if (type === 'function_call_start') {
      // Defensive: a new start without a preceding end closes the prior open group.
      if (current) segments.push(current.join('\n'));
      current = [line];
      continue;
    }

    if (current) {
      // Defensive: if a complete compact call follows an unclosed legacy group, close the prior group first.
      if (!parsed && parseCompactCallLine(line)) {
        segments.push(current.join('\n'));
        current = null;
        segments.push(line);
        continue;
      }

      // Include every line (even unparseable streaming fragments) in the open group.
      current.push(line);
      if (type === 'function_call_end') {
        segments.push(current.join('\n'));
        current = null;
      }
      continue;
    }

    // Outside an open legacy group: accept complete or streaming single-line compact calls.
    if (!parsed && (parseCompactCallLine(line) || looksLikePartialCompactCall(line))) {
      segments.push(line);
    }
    // Lines outside any group (language tags, fences, blank lines) are dropped.
  }

  if (current) segments.push(current.join('\n'));

  return segments;
};

/**
 * Alias for splitJSONFunctionSegments for callers looking for splitJSONFunctionCalls.
 */
export const splitJSONFunctionCalls = splitJSONFunctionSegments;

/**
 * Analyze a single function-call segment (built on parseJSONLine + parseCompactCallLine).
 */
export const analyzeJSONSegment = (
  segment: string,
): { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean } => {
  const info = extractJSONFunctionInfo(segment);
  let isComplete = false;
  for (const line of normalizeJSONLines(segment)) {
    if (parseJSONLine(line)?.type === 'function_call_end' || parseCompactCallLine(line) !== null) {
      isComplete = true;
      break;
    }
  }
  return { functionName: info.functionName, callId: info.callId, description: info.description, isComplete };
};

/**
 * Check if content contains JSON-style function calls
 * Returns detailed information about the JSON function call state
 */
export const containsJSONFunctionCalls = (block: HTMLElement): FunctionInfo => {
  let content = '';

  // Skip if this element is inside a function-block (avoid re-parsing rendered UI)
  if (block.closest('.function-block')) {
    return {
      hasFunctionCalls: false,
      isComplete: false,
      hasInvoke: false,
      hasParameters: false,
      hasClosingTags: false,
      languageTag: null,
      detectedBlockType: null,
      partialTagDetected: false,
    };
  }

  // Priority 1: Check if this element IS the hidden pre from codemirror-accessor
  // Hidden pre elements have id="cm-hidden-pre-*" or data-cm-source attribute
  const isHiddenPre = block.id?.startsWith('cm-hidden-pre-') ||
    block.hasAttribute('data-cm-source');
  if (isHiddenPre && block.textContent) {
    content = block.textContent.trim();
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] Using content from hidden pre element directly');
    }
  }

  // Priority 2: Check for hidden pre element linked to this block
  // This is for Monaco/CodeMirror editors
  if (!content) {
    const cmMonitoredId = block.getAttribute('data-cm-monitored');
    const blockId = block.getAttribute('data-block-id');
    const cmSourceId = block.getAttribute('data-cm-source');
    const sourceId = cmMonitoredId || blockId || cmSourceId;

    if (sourceId) {
      const hiddenPre = document.getElementById(`cm-hidden-pre-${sourceId}`) ||
        document.querySelector(`pre[data-cm-source="${sourceId}"]`);
      if (hiddenPre?.textContent) {
        content = hiddenPre.textContent.trim();
        if (CONFIG.debug) {
          logger.debug('[JSON Parser] Using clean content from hidden pre:', sourceId);
        }
      }
    }
  }

  // Priority 3: Check for code child (for syntax-highlighted blocks, avoiding .function-block children)
  if (!content) {
    const codeChild = block.querySelector('code:not(.function-block code)');
    if (codeChild?.textContent) {
      content = codeChild.textContent.trim();
    }
  }

  // Priority 4: Use raw textContent but extract JSON objects directly
  if (!content) {
    const rawContent = block.textContent?.trim() || '';
    // Use extractJSONObjects to get clean JSON from potentially polluted content
    const jsonObjects = extractJSONObjects(rawContent);
    if (jsonObjects.length > 0) {
      const lastObj = jsonObjects[jsonObjects.length - 1];
      const lastEnd = rawContent.lastIndexOf(lastObj) + lastObj.length;
      const tail = rawContent.slice(lastEnd).trim();
      // Preserve any trailing streaming incomplete JSON fragment after the last complete object
      content = tail.includes('{') ? `${jsonObjects.join('\n')}\n${tail}` : jsonObjects.join('\n');
      if (CONFIG.debug) {
        logger.debug('[JSON Parser] Extracted', jsonObjects.length, 'JSON objects from raw content');
      }
    } else {
      content = rawContent;
    }
  }

  const result: FunctionInfo = {
    hasFunctionCalls: false,
    isComplete: false,
    hasInvoke: false,
    hasParameters: false,
    hasClosingTags: false,
    languageTag: null,
    detectedBlockType: null,
    partialTagDetected: false,
  };

  // Always log for debugging
  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Checking element:', block.tagName, block.className);
    logger.debug('[JSON Parser] Content length:', content.length);
    logger.debug('[JSON Parser] Content preview:', content.substring(0, 200));
  }

  // Enhanced quick check: must contain JSON-like patterns (lenient for streaming)
  // Handle both single and double quotes for type field
  const hasTypeField = /['"]?type['"]?\s*:/i.test(content) || content.includes('"type"') || content.includes("'type'");

  // Accept partial matches during streaming (e.g., "function_ca" while typing "function_call")
  // Enhanced to handle Unicode word boundaries
  const hasFunctionCall =
    content.includes('function_call') ||
    (hasTypeField && /function_call_\w*/u.test(content)) ||
    (hasTypeField && content.includes('function_ca')) || // Partial match
    (hasTypeField && /function_call_start/u.test(content));

  const hasParameter =
    content.includes('"parameter"') ||
    content.includes("'parameter'") ||
    (hasTypeField && /\bparameter\b/u.test(content));

  // Also check if it looks like start of JSON object with type field
  const looksLikeJSONStart =
    content.includes('{"type"') ||
    content.includes('{ "type"') ||
    content.includes("{'type'") ||
    content.includes("{ 'type'");

  // Also check for Single-Line Compact Call format: {"tool":...} or {"call":...}
  const hasCompactToolField = /['"](?:tool|call)['"]\s*:/i.test(content) && content.includes('{');

  const looksLikeLegacyJSON = hasTypeField && (hasFunctionCall || hasParameter || looksLikeJSONStart);

  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Pattern check:', {
      hasTypeField,
      hasFunctionCall,
      hasParameter,
      looksLikeJSONStart,
      hasCompactToolField,
      willProceed: looksLikeLegacyJSON || hasCompactToolField,
    });
  }

  // Accept if it looks like legacy JSONL or Single-Line Compact Call structure (lenient for streaming)
  if (!looksLikeLegacyJSON && !hasCompactToolField) {
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] Quick check failed - not JSON function call');
    }
    return result;
  }

  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Quick check passed - parsing JSON lines');
  }

  const state: JSONFunctionState = {
    hasFunctionStart: false,
    hasFunctionEnd: false,
    functionName: null,
    callId: null,
    description: null,
    parameterCount: 0,
    lines: [],
  };

  // Parse line by line - shared normalization (newline / single-line / pretty-printed)
  const lines = normalizeJSONLines(content);
  let hasPartialJSON = false;
  let hasPartialCompact = false;
  let hasPartialLegacyStart = false;

  // Count starts vs ends so multi-group blocks report completion correctly.
  let startCount = 0;
  let endCount = 0;

  for (const line of lines) {
    const parsed = parseJSONLine(line);
    if (parsed) {
      state.lines.push(parsed);

      switch (parsed.type) {
        case 'function_call_start':
          state.hasFunctionStart = true;
          state.functionName = parsed.name || null;
          state.callId = parsed.call_id !== undefined && parsed.call_id !== null ? String(parsed.call_id) : null;
          startCount++;
          break;

        case 'description':
          state.description = parsed.text || null;
          break;

        case 'parameter':
          state.parameterCount++;
          break;

        case 'function_call_end':
          state.hasFunctionEnd = true;
          endCount++;
          break;
      }
      continue;
    }

    const compact = parseCompactCallLine(line);
    if (compact) {
      state.hasFunctionStart = true;
      state.hasFunctionEnd = true;
      state.functionName = compact.tool;
      state.callId = compact.callId;
      if (compact.description !== null) {
        state.description = compact.description;
      }
      state.parameterCount += Object.keys(compact.args).length;
      startCount++;
      endCount++;
      continue;
    }

    // Check if line looks like incomplete JSON (streaming)
    const cleaned = cleanJSONLineForParse(line);
    if (looksLikePartialCompactCall(line)) {
      hasPartialJSON = true;
      hasPartialCompact = true;
      if (cleaned) {
        const partialInfo = extractPartialCompactInfo(cleaned);
        if (partialInfo.functionName && !state.functionName) {
          state.functionName = partialInfo.functionName;
        }
        if (partialInfo.callId && !state.callId) {
          state.callId = partialInfo.callId;
        }
        if (partialInfo.description && !state.description) {
          state.description = partialInfo.description;
        }
      }
      if (CONFIG.debug) {
        logger.debug('[JSON Parser] Detected partial compact call line:', (cleaned || line).substring(0, 50));
      }
    } else if (cleaned && cleaned.startsWith('{') && !cleaned.endsWith('}')) {
      hasPartialJSON = true;
      if (/['"]type['"]\s*:\s*['"]function_ca/i.test(cleaned)) {
        hasPartialLegacyStart = true;
      }
      if (CONFIG.debug) {
        logger.debug('[JSON Parser] Detected partial JSON line:', cleaned.substring(0, 50));
      }
    }
  }

  // Determine if this is a JSON function call
  // Accept if we found a function start OR if we have partial JSON that looks like a function call
  if (state.hasFunctionStart || (hasPartialJSON && looksLikeJSONStart) || hasPartialCompact) {
    result.hasFunctionCalls = true;
    result.detectedBlockType = 'json';
    result.hasInvoke = state.hasFunctionStart;
    result.hasParameters = state.parameterCount > 0;
    result.hasClosingTags = state.hasFunctionEnd;
    // Multi-group aware: complete only once every started group has been closed and no trailing partial call remains.
    result.isComplete = startCount > 0 && endCount >= startCount && !hasPartialCompact && !hasPartialLegacyStart;
    result.invokeName = state.functionName || undefined;
    result.textContent = state.description || undefined;
    result.partialTagDetected = hasPartialJSON;
  }

  if (typeof window !== 'undefined' && (window as any).__DEBUG_JSON_PARSER) {
    logger.debug('[JSON Parser] Final result:', {
      hasFunctionCalls: result.hasFunctionCalls,
      detectedBlockType: result.detectedBlockType,
      isComplete: result.isComplete,
      functionName: state.functionName,
      paramCount: state.parameterCount,
      hasEnd: state.hasFunctionEnd,
    });
  }

  return result;
};

/**
 * Extract function name and call_id from JSON function calls (handles partial/streaming content)
 */
export const extractJSONFunctionInfo = (
  content: string,
): {
  functionName: string | null;
  callId: string | null;
  description: string | null;
} => {
  const lines = normalizeJSONLines(content);
  let functionName: string | null = null;
  let callId: string | null = null;
  let description: string | null = null;

  for (const line of lines) {
    const parsed = parseJSONLine(line);
    if (parsed) {
      if (parsed.type === 'function_call_start') {
        functionName = parsed.name || null;
        callId = parsed.call_id !== undefined && parsed.call_id !== null ? String(parsed.call_id) : null;
      } else if (parsed.type === 'description') {
        description = parsed.text || null;
      }

      if (functionName && callId && description) {
        break;
      }
      continue;
    }

    const compact = parseCompactCallLine(line);
    if (compact) {
      functionName = compact.tool;
      callId = compact.callId;
      description = compact.description;
      break;
    }

    // Try to extract from partial JSON line (legacy or compact)
    const cleaned = cleanJSONLineForParse(line);
    if (!cleaned) continue;

    if (cleaned.startsWith('{') && cleaned.includes('"type"') && cleaned.includes('function_call_start')) {
      const nameMatch = cleaned.match(/"name"\s*:\s*"([^"]+)"/);
      if (nameMatch) {
        functionName = nameMatch[1];
      }
      const callIdMatch = cleaned.match(/"call_id"\s*:\s*(\d+|"[^"]+")/);
      if (callIdMatch) {
        callId = callIdMatch[1].replace(/"/g, '');
      }
    } else if (looksLikePartialCompactCall(line)) {
      const partial = extractPartialCompactInfo(cleaned);
      if (partial.functionName) functionName = partial.functionName;
      if (partial.callId) callId = partial.callId;
      if (partial.description) description = partial.description;
      if (functionName) break;
    }
  }

  return { functionName, callId, description };
};

export const unescapePartialJsonString = (raw: string): string =>
  raw.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_match, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) {
      return String.fromCharCode(parseInt(hex, 16));
    }
    switch (ch) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      default:
        // Preserve non-JSON regex escapes (e.g. \s, \d, \w, \.) verbatim instead of eating the backslash.
        return `\\${ch}`;
    }
  });

/**
 * Extract parameters from JSON function calls
 */
export const extractJSONParameters = (content: string): Record<string, any> => {
  const parameters: Record<string, any> = {};

  if (!content || typeof content !== 'string') {
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] extractJSONParameters: Invalid content');
    }
    return parameters;
  }

  const lines = normalizeJSONLines(content);

  // First pass: Extract from complete, parseable JSON lines (legacy JSONL + compact single-line)
  for (const line of lines) {
    const parsed = parseJSONLine(line);
    if (parsed) {
      if (parsed.type === 'parameter' && parsed.key) {
        parameters[parsed.key] = parsed.value ?? ''; // Ensure value is never undefined
      }
      continue;
    }

    const compact = parseCompactCallLine(line);
    if (compact) {
      for (const [key, value] of Object.entries(compact.args)) {
        parameters[key] = value !== undefined ? value : '';
      }
    }
  }

  // Second pass: Fallback extraction for incomplete/streaming lines
  // 2a. Legacy JSONL parameter fallback:
  // Pattern matches: {"type": "parameter", "key": "keyname", "value": "partial content...
  const parameterPattern = /"type"\s*:\s*"parameter"[^}]*"key"\s*:\s*"([^"]+)"[^}]*"value"\s*:\s*"((?:[^"\\]|\\.)*)/g;

  let match;
  while ((match = parameterPattern.exec(content)) !== null) {
    const key = match[1];
    const value = match[2];

    // Only use regex-extracted value if we don't already have this parameter
    // (prefer complete values from successfully parsed JSON lines)
    if (!Object.prototype.hasOwnProperty.call(parameters, key)) {
      const unescapedValue = unescapePartialJsonString(value);

      parameters[key] = unescapedValue;

      if (CONFIG.debug) {
        logger.debug(`Extracted partial parameter via regex: ${key} (${unescapedValue.length} chars)`);
      }
    }
  }

  // 2b. Compact single-line call streaming fallback for incomplete args/params/parameters:
  for (const line of lines) {
    if (parseJSONLine(line) || parseCompactCallLine(line)) continue;
    if (!looksLikePartialCompactCall(line)) continue;
    const cleaned = cleanJSONLineForParse(line);
    if (!cleaned) continue;
    const partialArgs = extractPartialCompactArgs(cleaned);
    for (const [key, value] of Object.entries(partialArgs)) {
      if (!Object.prototype.hasOwnProperty.call(parameters, key)) {
        parameters[key] = value !== undefined ? value : '';
      }
    }
  }

  if (CONFIG.debug && Object.keys(parameters).length > 0) {
    logger.debug('[JSON Parser] extractJSONParameters result:', Object.keys(parameters));
  }

  return parameters;
};

/**
 * Check if JSON function call is streaming (incomplete)
 */
export const isJSONFunctionStreaming = (content: string): boolean => {
  const lines = normalizeJSONLines(content);
  let startCount = 0;
  let endCount = 0;
  let hasPartialCompact = false;
  let hasPartialLegacyStart = false;

  for (const line of lines) {
    const parsed = parseJSONLine(line);
    if (parsed) {
      if (parsed.type === 'function_call_start') {
        startCount++;
      } else if (parsed.type === 'function_call_end') {
        endCount++;
      }
      continue;
    }

    const compact = parseCompactCallLine(line);
    if (compact) {
      startCount++;
      endCount++;
      continue;
    }

    if (looksLikePartialCompactCall(line)) {
      hasPartialCompact = true;
    } else {
      const cleaned = cleanJSONLineForParse(line);
      if (cleaned && cleaned.startsWith('{') && !cleaned.endsWith('}') && /['"]type['"]\s*:\s*['"]function_ca/i.test(cleaned)) {
        hasPartialLegacyStart = true;
      }
    }
  }

  return startCount > endCount || hasPartialCompact || hasPartialLegacyStart;
};
