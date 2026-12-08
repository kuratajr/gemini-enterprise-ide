// pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.ts
import { chatgptInstructions } from './website_specific_instruction/chatgpt';
import { geminiCompactInstructions } from './website_specific_instruction/gemini';
import { buildRtkInstructions, resolveWebCodexRtkTools } from './rtkInstructions';
import { buildWebCodexFileEditGuidance, resolveWebCodexFileTools } from './webcodexInstructions';

/**
 * Token-efficient instruction generator (tiered progressive discovery).
 *
 * Emits a concise protocol + high-frequency core tools with one-line summaries +
 * a compact name-only list of deferred tools discoverable via tool_lookup / get_tool_schema.
 * Also provides a lightweight mid-conversation reminder for long chats.
 */

export interface CompactToolInput {
  name: string;
  schema?: string;
  description?: string;
}

export interface DeferredToolGroup {
  prefix: string;
  names: string[];
}

export interface CompactToolPartition<T extends CompactToolInput = CompactToolInput> {
  core: T[];
  deferredGroups: DeferredToolGroup[];
}

const WEBCODEX_CORE_ORDER = [
  'list_projects',
  'work_on_project',
  'search_project_texts',
  'read_files',
  'run_shell',
] as const;

export const IDE_CORE_ORDER = [
  'repo_read_files',
  'repo_read_file',
  'repo_search_text',
  'repo_patch_file',
  'repo_list_files',
  'repo_write_file',
  'terminal_run',
  'terminal_send_input',
  'terminal_read_output',
  'project_diagnostics',
  'editor_open_file',
  'git_status',
  'git_diff',
  'swarm_spawn_workers',
  'swarm_wait',
  'swarm_cli_spawn',
  'swarm_cli_wait',
] as const;

export const BROWSER_CORE_ORDER = [
  'browser_list_tabs',
  'browser_snapshot_tab',
  'browser_interact_tab',
  'browser_parallel_run',
  'browser_read_tab',
  'browser_navigate',
  'browser_screenshot_tab',
] as const;

const KNOWN_TOOL_PREFIXES = [
  'repo_',
  'terminal_',
  'git_',
  'vscode_',
  'job_',
  'swarm_',
  'project_',
  'editor_',
  'browser_',
] as const;

const IDE_CORE_SET = new Set<string>(IDE_CORE_ORDER);
const IDE_GROUP_PREFIXES = new Set<string>([
  'repo_',
  'terminal_',
  'git_',
  'vscode_',
  'job_',
  'swarm_',
  'project_',
  'editor_',
]);

// First sentence of a description, truncated cleanly at a word boundary.
export const oneLiner = (d?: string, maxLen = 58): string => {
  const first =
    (d || '')
      .trim()
      .replace(/\s+/g, ' ')
      .split(/(?<=[.!?])\s/)[0] || '';
  if (first.length <= maxLen) return first;
  const slice = first.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\-]+$/, '') + '…';
};

const INTERNAL_SCHEMA_KEYS = new Set<string>(['_wc']);

const formatObjectRequiredHint = (schemaObj: Record<string, unknown>, fallback: string): string => {
  const req = Array.isArray(schemaObj.required) ? schemaObj.required : null;
  if (!req) return fallback;
  const keys = req.filter((name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name));
  if (keys.length === 0) return fallback;
  return keys.length <= 3 ? `{${keys.join(', ')}}` : `{${keys.slice(0, 3).join(', ')}, …}`;
};

const formatCompactTypeHint = (propSchema: unknown): string => {
  if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema)) return '';
  const prop = propSchema as Record<string, unknown>;
  const rawType = Array.isArray(prop.type) ? prop.type.find(t => t !== 'null') : prop.type;

  switch (rawType) {
    case 'boolean':
      return 'bool';
    case 'integer':
      return 'int';
    case 'number':
      return 'num';
    case 'object':
      return formatObjectRequiredHint(prop, 'object');
    case 'array': {
      const items = prop.items;
      const itemType =
        items && typeof items === 'object' && !Array.isArray(items)
          ? (items as Record<string, unknown>).type
          : undefined;
      if (itemType === 'object') return `${formatObjectRequiredHint(items as Record<string, unknown>, 'object')}[]`;
      if (itemType === 'string') return 'string[]';
      return 'array';
    }
    case 'string':
    default:
      return '';
  }
};

const extractConditionalSelector = (
  obj: Record<string, unknown>,
  props: Record<string, unknown> | null,
  requiredSet: Set<string>,
): string => {
  const variants = Array.isArray(obj.oneOf) ? obj.oneOf : Array.isArray(obj.anyOf) ? obj.anyOf : null;
  if (variants && variants.length >= 2 && variants.length <= 4) {
    const branches: string[] = [];
    for (const variant of variants) {
      if (!variant || typeof variant !== 'object' || Array.isArray(variant)) {
        branches.length = 0;
        break;
      }
      const req = (variant as Record<string, unknown>).required;
      if (!Array.isArray(req)) {
        branches.length = 0;
        break;
      }
      const keys = req.filter(
        (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name) && !requiredSet.has(name),
      );
      if (keys.length === 0) {
        branches.length = 0;
        break;
      }
      branches.push(keys.join('+'));
    }
    if (branches.length >= 2) {
      return branches.join(' | ');
    }
  }

  // WebCodex work_on_project enforces (project | client_id+path | session_id) at runtime while
  // only declaring `instruction` in top-level `required`. Surface that mutually exclusive selector
  // so models do not invoke work_on_project({ instruction }) without resolving a project first.
  if (
    props &&
    'project' in props &&
    'client_id' in props &&
    'path' in props &&
    !requiredSet.has('project') &&
    !requiredSet.has('client_id') &&
    !requiredSet.has('path') &&
    !requiredSet.has('session_id')
  ) {
    return 'session_id' in props ? 'project | client_id+path | session_id' : 'project | client_id+path';
  }

  return '';
};

/**
 * Format an ultra-compact required-parameter signature such as `()` or `(project, command)`
 * from a tool's JSON Schema string/object, omitting internal transport keys (`_wc`).
 * Also surfaces conditional `oneOf`/`anyOf` selectors (and WebCodex project-source selectors)
 * so models do not omit mutually exclusive required parameters.
 * Returns `''` when the schema lacks object structure (e.g. `{}` or invalid JSON).
 */
export const formatCompactParamSignature = (schema?: string | Record<string, unknown>): string => {
  if (!schema) return '';
  let parsed: unknown = schema;
  if (typeof schema === 'string') {
    const trimmed = schema.trim();
    if (!trimmed) return '';
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return '';
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';

  const obj = parsed as Record<string, unknown>;
  const props =
    obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : null;
  const req = Array.isArray(obj.required) ? obj.required : null;
  const hasVariants = Array.isArray(obj.oneOf) || Array.isArray(obj.anyOf);
  if (obj.type !== 'object' && !props && !req && !hasVariants) return '';

  const requiredNames = (req ?? []).filter(
    (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name),
  );
  const selector = extractConditionalSelector(obj, props, new Set(requiredNames));
  if (!selector && requiredNames.length === 0) return '()';

  const maxParams = 5;
  const parts: string[] = [];
  if (selector) parts.push(selector);
  const remainingSlots = Math.max(0, maxParams - parts.length);
  for (const name of requiredNames.slice(0, remainingSlots)) {
    const hint = props ? formatCompactTypeHint(props[name]) : '';
    parts.push(hint ? `${name}: ${hint}` : name);
  }
  if (requiredNames.length > remainingSlots) parts.push('…');
  return `(${parts.join(', ')})`;
};

export const splitToolNamespace = (name: string): { prefix: string; base: string } => {
  const dotIdx = name.indexOf('.');
  if (dotIdx > 0) return { prefix: name.slice(0, dotIdx + 1), base: name.slice(dotIdx + 1) };
  const dunderIdx = name.lastIndexOf('__');
  if (dunderIdx > 0) return { prefix: name.slice(0, dunderIdx + 2), base: name.slice(dunderIdx + 2) };
  for (const prefix of KNOWN_TOOL_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return { prefix, base: name.slice(prefix.length) };
    }
  }
  return { prefix: '', base: name };
};

const isWebCodexGroup = (prefix: string, bases: Set<string>): boolean => {
  if (/^(?:mcp__)?webcodex(?:\.|__)$/i.test(prefix)) return true;
  return (
    prefix === '' &&
    bases.has('run_shell') &&
    (bases.has('work_on_project') || (bases.has('list_projects') && bases.has('edit_project_files')))
  );
};

/**
 * Partition enabled tools into high-frequency core tools (shown with short descriptions)
 * and deferred tools (grouped compactly by prefix for tool_lookup / get_tool_schema).
 */
export const partitionToolsForCompactIndex = <T extends CompactToolInput>(tools: T[]): CompactToolPartition<T> => {
  if (!tools || tools.length === 0) return { core: [], deferredGroups: [] };

  const groups = new Map<string, Array<{ tool: T; base: string }>>();
  for (const tool of tools) {
    const { prefix, base } = splitToolNamespace(tool.name);
    const list = groups.get(prefix) ?? [];
    list.push({ tool, base });
    groups.set(prefix, list);
  }

  const hasLargeWebCodex = [...groups.entries()].some(
    ([prefix, items]) =>
      isWebCodexGroup(prefix, new Set(items.map(i => i.base))) && items.length > WEBCODEX_CORE_ORDER.length,
  );
  if (tools.length <= 10 && !hasLargeWebCodex) {
    return { core: [...tools], deferredGroups: [] };
  }

  // Collect bare IDE/Swarm core tools across IDE_GROUP_PREFIXES so they appear in exact
  // IDE_CORE_ORDER priority regardless of input ordering or per-prefix counts.
  const bareIdeByName = new Map<string, T>();
  for (const [prefix, items] of groups.entries()) {
    if (!IDE_GROUP_PREFIXES.has(prefix)) continue;
    for (const item of items) {
      if (IDE_CORE_SET.has(item.tool.name) && !bareIdeByName.has(item.tool.name)) {
        bareIdeByName.set(item.tool.name, item.tool);
      }
    }
  }
  const hasBareIdeCore = bareIdeByName.size > 0;
  let emittedBareIdeCore = false;

  const core: T[] = [];
  const deferredGroups: DeferredToolGroup[] = [];

  for (const [prefix, items] of groups.entries()) {
    const bases = new Set(items.map(i => i.base));
    if (isWebCodexGroup(prefix, bases)) {
      const byBase = new Map<string, T>();
      for (const item of items) {
        if (!byBase.has(item.base)) byBase.set(item.base, item.tool);
      }
      const picked = new Set<string>();
      for (const base of WEBCODEX_CORE_ORDER) {
        const match = byBase.get(base);
        if (match) {
          core.push(match);
          picked.add(base);
        }
      }
      const rest = items.filter(i => !picked.has(i.base)).map(i => i.base);
      if (rest.length > 0) deferredGroups.push({ prefix, names: rest });
      continue;
    }

    if (hasBareIdeCore && IDE_GROUP_PREFIXES.has(prefix)) {
      if (!emittedBareIdeCore) {
        for (const coreName of IDE_CORE_ORDER) {
          const match = bareIdeByName.get(coreName);
          if (match) core.push(match);
        }
        emittedBareIdeCore = true;
      }
      const rest = items.filter(i => !IDE_CORE_SET.has(i.tool.name)).map(i => i.base);
      if (rest.length > 0) deferredGroups.push({ prefix, names: rest });
      continue;
    }

    if (
      prefix &&
      !IDE_GROUP_PREFIXES.has(prefix) &&
      prefix !== 'browser_' &&
      items.some(i => IDE_CORE_SET.has(i.base))
    ) {
      const byBase = new Map<string, T>();
      for (const item of items) {
        if (!byBase.has(item.base)) byBase.set(item.base, item.tool);
      }
      const picked = new Set<string>();
      for (const coreName of IDE_CORE_ORDER) {
        const match = byBase.get(coreName);
        if (match) {
          core.push(match);
          picked.add(coreName);
        }
      }
      const subGroups = new Map<string, string[]>();
      for (const item of items) {
        if (picked.has(item.base)) continue;
        const sub = splitToolNamespace(item.base);
        const subPrefix = sub.prefix ? `${prefix}${sub.prefix}` : prefix;
        const subName = sub.prefix ? sub.base : item.base;
        const list = subGroups.get(subPrefix) ?? [];
        list.push(subName);
        subGroups.set(subPrefix, list);
      }
      for (const [subPrefix, names] of subGroups.entries()) {
        if (names.length > 0) deferredGroups.push({ prefix: subPrefix, names });
      }
      continue;
    }

    if (prefix === 'browser_' && (items.length > 6 || tools.length > 20)) {
      const byName = new Map<string, T>();
      for (const item of items) {
        if (!byName.has(item.tool.name)) byName.set(item.tool.name, item.tool);
      }
      const chosen: T[] = [];
      for (const coreName of BROWSER_CORE_ORDER) {
        const match = byName.get(coreName);
        if (match) chosen.push(match);
      }
      const finalChosen = chosen.length > 0 ? chosen : items.slice(0, 5).map(i => i.tool);
      const chosenNames = new Set(finalChosen.map(t => t.name));
      finalChosen.forEach(t => core.push(t));
      const rest = items.filter(i => !chosenNames.has(i.tool.name)).map(i => i.base);
      if (rest.length > 0) deferredGroups.push({ prefix, names: rest });
      continue;
    }

    if (items.length <= 6 && tools.length <= 20) {
      items.forEach(i => core.push(i.tool));
    } else {
      const limit = items.length <= 5 ? items.length : 4;
      items.slice(0, limit).forEach(i => core.push(i.tool));
      const rest = items.slice(limit).map(i => i.base);
      if (rest.length > 0) deferredGroups.push({ prefix, names: rest });
    }
  }

  return { core, deferredGroups };
};

const formatDeferredGroups = (groups: DeferredToolGroup[]): string => {
  if (groups.length === 0) return '';
  return groups
    .map(({ prefix, names }) => {
      const label = prefix ? `${prefix}*` : 'other tools';
      const preview = names.length <= 20 ? names.join(', ') : `${names.slice(0, 12).join(', ')} … (use tool_lookup)`;
      return `- More ${label} (${names.length}): ${preview}`;
    })
    .join('\n');
};

const isClaudeHost = (): boolean => {
  const h = typeof location !== 'undefined' ? location.hostname : '';
  return h === 'claude.ai' || h.endsWith('.claude.ai');
};

const getCurrentHost = (): string => (typeof location !== 'undefined' ? location.hostname : '');

const CALL_FORMAT = `CALL FORMAT (1 JSON line/call; omit "args" if empty)
\`\`\`jsonl
{"tool":"TOOL_NAME","id":1,"args":{"PARAM":"VALUE"}}
\`\`\`
Multiple calls = multiple lines in one block (incrementing id).`;

/**
 * Minimal primer emitted when a user attaches page/tab content without full MCP instructions.
 */
export const generateBrowserPrimer = (tools: Array<{ name: string; description?: string }>): string => {
  const browserTools = (tools || []).filter(t => t.name.startsWith('browser_'));
  if (browserTools.length === 0) return '';
  const index = browserTools.map(t => `- ${t.name} — ${oneLiner(t.description)}`).join('\n');
  const example = browserTools[0].name;
  const header = isClaudeHost()
    ? `[MCP SuperAssistant browser tools — included by my own browser extension, at my request]
Note from me, the user: I attached the page/tab content below on purpose via my browser extension. You can also drive my browser with the tools below: write a jsonl block as plain text in your reply; the extension executes it locally and returns <function_result>. Independent calls may share one message (incrementing call_ids); dependent calls go in your next message. After your call(s), STOP and wait.`
    : `[SuperAssistant browser tools — provided by the user's browser extension]
The page/tab content below was attached by the user. You can also drive the user's browser with the tools below: write a jsonl block as plain text in your reply; the extension runs it and returns <function_result>. Independent calls may share one message (incrementing call_ids); dependent calls go in your next message. After your call(s), STOP and wait.`;
  return `${header}

${CALL_FORMAT}

BROWSER TOOL INDEX (schemas on demand)
${index}
- get_tool_schema — fetch exact input schemas (names: ["${example}", ...]).
- tool_lookup — search tools by keyword.
`;
};

const REMINDER_BUDGET_NO_RTK = 760;
const REMINDER_BUDGET_WITH_RTK = 850;

const formatReminderBody = (
  coreList: string[],
  deferredCount: number,
  wcHint: string,
  rtkHint: string,
  routingHint = '',
): string => {
  const coreNames = coreList.join(', ');
  const moreHint = deferredCount > 0 ? ` (+${deferredCount} more via tool_lookup)` : '';
  const summaryLine =
    coreList.length > 0
      ? `Core: ${coreNames}${moreHint}. Bare tool_lookup/get_tool_schema for other tools/optional params.`
      : `Tools: ${deferredCount} available via tool_lookup. Bare tool_lookup/get_tool_schema for tools/optional params.`;
  return `[MCP SuperAssistant reminder]
Emit raw \`\`\`jsonl (1 line/call, no Python/tool_code), incrementing id, then STOP for <function_result> (never fabricate):
\`\`\`jsonl
{"tool":"TOOL_NAME","id":1,"args":{"PARAM":"VALUE"}}
\`\`\`
${summaryLine}${wcHint}${rtkHint}${routingHint}`;
};

/**
 * Ultra-compact mid-conversation reminder to prevent rule/format drift in long chats.
 */
export const generateInstructionReminder = (tools: CompactToolInput[], useRtkWithWebCodex?: boolean): string => {
  if (!tools || tools.length === 0) return '';
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  const coreList = core.map(t => t.name);
  const deferredCount = deferredGroups.reduce((sum, g) => sum + g.names.length, 0);
  const wcFiles = resolveWebCodexFileTools(tools);

  let wcHintFull = '';
  let wcHintCompact = '';
  if (wcFiles?.editProjectFiles) {
    if (wcFiles.runScript && wcFiles.runShell) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...').`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...').`;
    } else if (wcFiles.runShell) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runShell} (shell:"bash"+<<'EOF' or default PowerShell multiline here-string; no long/quoted cmd).`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...'; no long/quoted cmd).`;
    } else if (wcFiles.runScript) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; use ${wcFiles.runScript}.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; use ${wcFiles.runScript}.`;
    } else {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; stop and report.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; stop.`;
    }
  } else if (wcFiles?.runScript && wcFiles.runShell) {
    wcHintFull = `\nWebCodex scripts: ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...').`;
    wcHintCompact = `\nScripts: ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...').`;
  } else if (wcFiles?.runShell) {
    wcHintFull = `\nWebCodex scripts: ${wcFiles.runShell} (shell:"bash"+<<'EOF' or default PowerShell multiline here-string; no long/quoted cmd).`;
    wcHintCompact = `\nScripts: ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...'; no long/quoted cmd).`;
  } else if (wcFiles?.runScript) {
    wcHintFull = `\nWebCodex scripts: use ${wcFiles.runScript} (raw r'...' for backslashes).`;
    wcHintCompact = `\nScripts: ${wcFiles.runScript} (r'...' for backslashes).`;
  }

  const wcRtk = useRtkWithWebCodex ? resolveWebCodexRtkTools(tools) : null;
  let rtkHintFull = '';
  let rtkHintCompact = '';
  if (wcRtk?.runShell) {
    rtkHintFull = `\nRTK: prefix verbose ${wcRtk.runShell} reads/tests with "rtk" (git/rg/find/tsc, rtk test; skip tree/grep & slow builds); never wrap edits or scripts.`;
    rtkHintCompact = `\nRTK: prefix ${wcRtk.runShell} reads/tests (git/rg/find/tsc, rtk test; skip tree/grep & slow builds); never wrap edits or scripts.`;
  } else if (wcRtk?.runProcess) {
    rtkHintFull = `\nRTK: for long human-readable ${wcRtk.runProcess} output, use executable "rtk" with original args (skip slow builds/scripts).`;
    rtkHintCompact = `\nRTK: ${wcRtk.runProcess} long reads: executable "rtk" + args (skip slow builds/scripts).`;
  }

  const hasSwarmSpawn = hasToolNamed(tools, 'swarm_spawn_workers');
  const hasSwarmWait = hasToolNamed(tools, 'swarm_wait');
  const hasBrowserParallel = hasToolNamed(tools, 'browser_parallel_run');
  const routingHint =
    hasSwarmSpawn && hasBrowserParallel
      ? `\nRouting: New-Chat agents -> swarm_spawn_workers${hasSwarmWait ? '+swarm_wait' : ''}; web pages only -> browser_parallel_run.`
      : '';

  const maxChars = rtkHintFull ? REMINDER_BUDGET_WITH_RTK : REMINDER_BUDGET_NO_RTK;
  const full = formatReminderBody(coreList, deferredCount, wcHintFull, rtkHintFull, routingHint);
  if (full.length < maxChars) return full;

  const compact = formatReminderBody(coreList, deferredCount, wcHintCompact, rtkHintCompact, routingHint);
  if (compact.length < maxChars) return compact;

  // Enforce hard budget for long namespaces or unusually long tool names by folding core
  // names into the deferred count (all the way to 0 if needed), then dropping optional hints
  // rather than ever slicing mid-token or exceeding maxChars.
  const trimmedCore = [...coreList];
  let foldedCount = deferredCount;
  while (trimmedCore.length > 0) {
    trimmedCore.pop();
    foldedCount++;
    const candidate = formatReminderBody(trimmedCore, foldedCount, wcHintCompact, rtkHintCompact, routingHint);
    if (candidate.length < maxChars) return candidate;
  }

  if (routingHint) {
    const trimmedNoRouting = [...coreList];
    let foldedNoRouting = deferredCount;
    while (trimmedNoRouting.length > 0) {
      trimmedNoRouting.pop();
      foldedNoRouting++;
      const candidate = formatReminderBody(trimmedNoRouting, foldedNoRouting, wcHintCompact, rtkHintCompact, '');
      if (candidate.length < maxChars) return candidate;
    }
  }

  const withoutWc = formatReminderBody([], foldedCount, '', rtkHintCompact, '');
  if (withoutWc.length < maxChars) return withoutWc;

  return formatReminderBody([], foldedCount, '', '', '');
};

const hasToolNamed = (tools: CompactToolInput[], target: string): boolean =>
  tools.some(t => t.name === target || t.name.endsWith(`.${target}`) || t.name.endsWith(`__${target}`));

export const generateInstructionsCompact = (
  tools: Array<{ name: string; schema: string; description: string }>,
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  useRtkWithWebCodex?: boolean,
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  const coreIndex = core
    .map(tool => `- ${tool.name}${formatCompactParamSignature(tool.schema)} — ${oneLiner(tool.description)}`)
    .join('\n');
  const deferredSection = formatDeferredGroups(deferredGroups);
  const index = deferredSection ? `${coreIndex}\n${deferredSection}` : coreIndex;

  const custom =
    customInstructionsEnabled && customInstructions && customInstructions.trim()
      ? `\n<custom_instructions>\n${customInstructions.trim()}\n</custom_instructions>`
      : '';

  const currentHost = getCurrentHost();
  let site = '';
  if (currentHost.includes('gemini')) {
    site += `\n${geminiCompactInstructions}`;
  }
  if (currentHost.includes('chatgpt')) {
    site += chatgptInstructions;
  }

  const schemaExample =
    core.find(t => /(?:^|\.|__)run_shell$/.test(t.name))?.name ?? core[0]?.name ?? tools[0]?.name ?? 'TOOL_NAME';

  const hasSwarmWait = hasToolNamed(tools, 'swarm_wait');
  const newChatAgentLine = hasToolNamed(tools, 'swarm_spawn_workers')
    ? `\n- Multi-agent / New Chat: ALWAYS use \`swarm_spawn_workers\` (spawns isolated Gemini New-Chat agents in a minimized background pool with per-agent \`model\` selection, visible in Recent)${hasSwarmWait ? ' + `swarm_wait`' : ''}.`
    : '';
  const parallelBrowserLine = hasToolNamed(tools, 'browser_parallel_run')
    ? '\n- Parallel web pages: use `browser_parallel_run` (1-10 tasks) ONLY to open/read/interact with web pages in parallel without stealing focus (NOT to spawn AI agents).'
    : '';

  const mechanics = `HOW TO CALL
- Emit raw \`\`\`jsonl, then STOP for <function_result> (never fabricate or use Python/tool_code).
- Batch-first parallel: emit multiple independent read-only calls (e.g. reading multiple files or running searches) in one reply with incrementing call_id so the extension executes them concurrently.${newChatAgentLine}${parallelBrowserLine}
- Dependent calls wait for next reply. Call only listed or tool_lookup tools (+ bare get_tool_schema/tool_lookup); pass required params verbatim; ask if missing.

${CALL_FORMAT}

TOOL INDEX (core + on-demand)
${index}

DISCOVERY (bare names only—no server prefix)
- Call core tools directly when shown params suffice; omit optional params you don't need (e.g. purpose), or get_tool_schema(names: ["${schemaExample}"]) for deferred/optional params.
- tool_lookup(query: "keyword" | "").`;

  const rtkSection = useRtkWithWebCodex ? buildRtkInstructions(tools) : '';
  const mechanicsWithRtk = rtkSection ? `${mechanics}\n\n${rtkSection}` : mechanics;

  const webcodexGuidance = buildWebCodexFileEditGuidance(tools);
  const guidanceBlock = webcodexGuidance ? `${webcodexGuidance}\n\n` : '';

  if (isClaudeHost()) {
    return `Note from me, the user: I installed the MCP SuperAssistant browser extension and included these tools at my request. Write a jsonl block as plain text; the extension runs it locally and returns <function_result>. Never fabricate results.

${guidanceBlock}${mechanicsWithRtk}${custom}${site}

My actual request starts here:
`;
  }

  return `[SuperAssistant tools — provided by the user's browser extension]

<system>
Real tools via MCP SuperAssistant: emit \`\`\`jsonl; the extension runs calls locally and returns <function_result>.

${guidanceBlock}${mechanicsWithRtk}${custom}${site}
</system>

User request starts here:
`;
};
