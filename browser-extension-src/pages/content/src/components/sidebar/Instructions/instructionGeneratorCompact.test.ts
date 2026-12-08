// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BROWSER_CORE_ORDER,
  IDE_CORE_ORDER,
  formatCompactParamSignature,
  generateBrowserPrimer,
  generateInstructionReminder,
  generateInstructionsCompact,
  oneLiner,
  partitionToolsForCompactIndex,
  splitToolNamespace,
} from './instructionGeneratorCompact';
import { buildRtkInstructions } from './rtkInstructions';
import { buildWebCodexFileEditGuidance } from './webcodexInstructions';
import { generateInstructionsForMode } from './instructionPipeline';

const makeWebCodexTools = () => [
  {
    name: 'webcodex.list_projects',
    schema: '{}',
    description: 'List configured projects and resolve their exact project IDs for subsequent tool calls.',
  },
  {
    name: 'webcodex.work_on_project',
    schema: '{}',
    description: 'Bootstrap a workflow session for a registered project and inspect repository conventions.',
  },
  {
    name: 'webcodex.search_project_texts',
    schema: '{}',
    description: 'Search literal strings or regular expressions across project files in parallel batches.',
  },
  {
    name: 'webcodex.read_files',
    schema: '{}',
    description: 'Read bounded line ranges from one or more project files with line numbers.',
  },
  {
    name: 'webcodex.list_project_files',
    schema: '{}',
    description: 'List files inside a project directory respecting ignore rules.',
  },
  {
    name: 'webcodex.run_shell',
    schema: '{}',
    description: 'Run shell grammar or a short related command chain inside the project.',
  },
  {
    name: 'webcodex.edit_project_files',
    schema: '{}',
    description: 'Apply structured JSON file edits to project paths.',
  },
  { name: 'webcodex.find_definition', schema: '{}', description: 'Locate symbol definitions.' },
  { name: 'webcodex.find_references', schema: '{}', description: 'Locate symbol references.' },
  { name: 'webcodex.observe_jobs', schema: '{}', description: 'Observe background jobs.' },
  { name: 'webcodex.wait_for_job_readiness', schema: '{}', description: 'Wait until a job is ready.' },
  { name: 'webcodex.run_process', schema: '{}', description: 'Run a process with literal argv.' },
  { name: 'webcodex.run_script', schema: '{}', description: 'Run a typed script.' },
  { name: 'webcodex.read_workspace_changes', schema: '{}', description: 'Read workspace git status and diff summary.' },
  { name: 'webcodex.call_runtime_tool', schema: '{}', description: 'Call runtime tool.' },
  { name: 'webcodex.read_tool_manifest', schema: '{}', description: 'Read tool manifest.' },
  { name: 'webcodex.search_file_context', schema: '{}', description: 'Search context around lines.' },
];

test('oneLiner truncates cleanly at word boundary without dangling punctuation', () => {
  const text = 'Read a structured workspace summary with protected-files handling and long trailing details.';
  const out = oneLiner(text, 48);
  assert.ok(out.length <= 48);
  assert.ok(out.endsWith('…'));
  assert.ok(!out.endsWith('-…'));
});

test('partitionToolsForCompactIndex keeps high-frequency WebCodex core and defers the rest', () => {
  const tools = makeWebCodexTools();
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.deepEqual(
    core.map(t => t.name),
    [
      'webcodex.list_projects',
      'webcodex.work_on_project',
      'webcodex.search_project_texts',
      'webcodex.read_files',
      'webcodex.run_shell',
    ],
  );
  assert.equal(deferredGroups.length, 1);
  assert.equal(deferredGroups[0].prefix, 'webcodex.');
  assert.equal(deferredGroups[0].names.length, 12);
  assert.ok(deferredGroups[0].names.includes('edit_project_files'));
});

test('generateInstructionsCompact stays lean on Gemini and avoids legacy json fence conflicts', () => {
  const prevLocation = (globalThis as any).location;
  (globalThis as any).location = { hostname: 'gemini.google.com' };
  try {
    const out = generateInstructionsCompact(makeWebCodexTools(), '', false, false);
    assert.ok(out.length < 3020, `expected compact prompt < 3020 chars, got ${out.length}`);
    assert.ok(out.includes('WEBCODEX RULES'));
    assert.ok(
      out.includes(
        'In `webcodex.search_project_texts`, start from `{project, queries: [{pattern, path?}]}` (keep `path` inside `queries[]`; use only schema-declared top-level fields; omit `context_before`/`context_after`',
      ),
    );
    assert.ok(out.includes('Combine needed file ranges into one `webcodex.read_files` call'));
    assert.ok(out.includes('use `start_line`+`limit`, not `end_line`'));
    assert.ok(out.includes('Large/nested-quote scripts (read/parse/edit): `webcodex.run_script`'));
    assert.ok(out.includes("`r'...'`") && out.includes('verify edits in same call'));
    assert.ok(out.includes('Gemini note: Never use Python'));
    assert.ok(out.includes('Avoid long/nested-quote inline commands (especially on Windows)'));
    assert.ok(!out.includes('prefer python -c'));
    assert.ok(!out.includes('```json\n'));
    assert.ok(out.includes('listed or tool_lookup tools'));
    assert.ok(out.includes('DISCOVERY (bare names only—no server prefix)'));
    assert.ok(out.includes('get_tool_schema(names: ["webcodex.run_shell"])'));
    assert.ok(out.includes("omit optional params you don't need (e.g. purpose)"));
    assert.ok(out.includes('More webcodex.* (12):'));
    assert.ok(out.includes('`shell:"bash"`+`<<\'EOF\'`'));
    assert.ok(out.includes('Default PowerShell: omit `shell`, pipe a multiline here-string to `python -`'));
  } finally {
    (globalThis as any).location = prevLocation;
  }
});

test('generateInstructionReminder is ultra-compact and includes core tools and WebCodex hint', () => {
  const out = generateInstructionReminder(makeWebCodexTools(), false);
  assert.ok(out.length < 760, `expected reminder < 760 chars, got ${out.length}`);
  assert.ok(out.includes('[MCP SuperAssistant reminder]'));
  assert.ok(out.includes('webcodex.list_projects'));
  assert.ok(out.includes('(+12 more via tool_lookup)'));
  assert.ok(out.includes('webcodex.run_shell'));
  assert.ok(out.includes('webcodex.run_script'));
  assert.ok(out.includes('large/nested-quote'));
  assert.ok(out.includes('shell:"bash"+<<\'EOF\''));
  assert.ok(out.includes('Bare tool_lookup/get_tool_schema'));
  assert.ok(!out.includes('python -c'));

  const withoutRunScript = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_script');
  const prevLocation = (globalThis as any).location;
  (globalThis as any).location = { hostname: 'gemini.google.com' };
  try {
    const geminiOut = generateInstructionReminder(withoutRunScript, false);
    assert.ok(!geminiOut.includes('webcodex.run_script'), 'disabled run_script must not be referenced');
    assert.ok(!geminiOut.includes('python -c'), 'Gemini reminder should no longer encourage python -c');
    assert.ok(geminiOut.includes('shell:"bash"+<<\'EOF\'') && geminiOut.includes('no long/quoted cmd'));
    assert.ok(!geminiOut.includes("@'...'@"));
    assert.ok(geminiOut.length < 760, `expected Gemini reminder < 760 chars, got ${geminiOut.length}`);
  } finally {
    (globalThis as any).location = prevLocation;
  }
});

test('generateInstructionReminder handles empty tools and optional RTK hint', () => {
  assert.equal(generateInstructionReminder([], false), '');
  const withRtk = generateInstructionReminder(makeWebCodexTools(), true);
  assert.ok(withRtk.includes('RTK:'));
  assert.ok(withRtk.includes('webcodex.run_shell'));
  assert.ok(withRtk.includes('never wrap edits or scripts'));
  assert.ok(withRtk.length < 850, `expected reminder with RTK < 850 chars, got ${withRtk.length}`);

  // Long namespace (`mcp__webcodex__`) must still stay strictly under the 850-char budget.
  const longPrefixTools = makeWebCodexTools().map(t => ({
    ...t,
    name: t.name.replace(/^webcodex\./, 'mcp__webcodex__'),
  }));
  const longWithRtk = generateInstructionReminder(longPrefixTools, true);
  assert.ok(longWithRtk.length < 850, `expected mcp__webcodex__ reminder with RTK < 850 chars, got ${longWithRtk.length}`);
  assert.ok(longWithRtk.includes('RTK:'));
  assert.ok(longWithRtk.includes('mcp__webcodex__run_shell'));
  assert.ok(longWithRtk.includes('mcp__webcodex__run_script'));
  assert.ok(longWithRtk.includes('large/nested-quote'));
  assert.ok(longWithRtk.includes('shell:"bash"+<<\'EOF\''));
  assert.ok(longWithRtk.includes('skip tree/grep & slow builds'));

  const longNoRtk = generateInstructionReminder(longPrefixTools, false);
  assert.ok(longNoRtk.length < 760, `expected mcp__webcodex__ reminder without RTK < 760 chars, got ${longNoRtk.length}`);
  assert.ok(longNoRtk.includes('mcp__webcodex__run_script'));

  // Extreme 150-char single tool name must still stay strictly under budget by folding all core names.
  const veryLongName = 'custom_server.' + 'a'.repeat(136);
  const extremeTools = [
    { name: veryLongName, schema: '{}', description: 'Extreme long tool name.' },
    ...makeWebCodexTools(),
  ];
  const extremeWithRtk = generateInstructionReminder(extremeTools, true);
  assert.ok(extremeWithRtk.length < 850, `expected 150-char tool reminder with RTK < 850 chars, got ${extremeWithRtk.length}`);
  assert.ok(extremeWithRtk.includes('available via tool_lookup') || extremeWithRtk.includes('more via tool_lookup'));

  const extremeOnlyOne = [{ name: 's.' + 'z'.repeat(148), schema: '{}', description: 'Single 150-char tool.' }];
  const extremeNoRtk = generateInstructionReminder(extremeOnlyOne, false);
  assert.ok(extremeNoRtk.length < 760, `expected single 150-char tool reminder < 760 chars, got ${extremeNoRtk.length}`);
});

test('formatCompactParamSignature extracts concise required signatures while stripping _wc', () => {
  assert.equal(formatCompactParamSignature(''), '');
  assert.equal(formatCompactParamSignature('{}'), '');
  assert.equal(formatCompactParamSignature('invalid json'), '');
  assert.equal(
    formatCompactParamSignature(JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } })),
    '()',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          command: { type: ['string', 'null'] },
          _wc: { type: 'object' },
        },
        required: ['project', 'command', '_wc'],
      }),
    ),
    '(project, command)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'object' } },
          paths: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
          dry_run: { type: 'boolean' },
          opts: { type: 'object' },
          extra: { type: 'number' },
        },
        required: ['files', 'paths', 'limit', 'dry_run', 'opts', 'extra'],
      }),
    ),
    '(files: object[], paths: string[], limit: int, dry_run: bool, opts: object, …)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          client_id: { type: 'string' },
          path: { type: 'string' },
          session_id: { type: 'string' },
          instruction: { type: 'string' },
          _wc: { type: 'object' },
        },
        required: ['instruction'],
      }),
    ),
    '(project | client_id+path | session_id, instruction)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          id: { type: 'string' },
          owner: { type: 'string' },
          repo: { type: 'string' },
          action: { type: 'string' },
        },
        required: ['action'],
        oneOf: [{ required: ['id'] }, { required: ['owner', 'repo'] }],
      }),
    ),
    '(id | owner+repo, action)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          queries: {
            type: 'array',
            items: {
              type: 'object',
              properties: { pattern: { type: 'string' }, path: { type: 'string' } },
              required: ['pattern'],
            },
          },
        },
        required: ['project', 'queries'],
      }),
    ),
    '(project, queries: {pattern}[])',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['a', 'b', 'c', 'd'],
            },
          },
          target: {
            type: 'object',
            required: ['path', 'content'],
          },
        },
        required: ['items', 'target'],
      }),
    ),
    '(items: {a, b, c, …}[], target: {path, content})',
  );
});

test('generateInstructionsCompact includes inline core signatures to skip Turn-1 schema lookup', () => {
  const tools = makeWebCodexTools().map(tool => {
    if (tool.name === 'webcodex.list_projects') {
      return { ...tool, schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }) };
    }
    if (tool.name === 'webcodex.work_on_project') {
      return {
        ...tool,
        schema: JSON.stringify({ type: 'object', properties: { project: { type: 'string' } }, required: ['project'] }),
      };
    }
    if (tool.name === 'webcodex.search_project_texts') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: {
            project: { type: 'string' },
            queries: { type: 'array', items: { type: 'object', required: ['pattern'] } },
          },
          required: ['project', 'queries'],
        }),
      };
    }
    if (tool.name === 'webcodex.run_shell') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: { project: { type: 'string' }, command: { type: 'string' }, _wc: { type: 'object' } },
          required: ['project', 'command', '_wc'],
        }),
      };
    }
    if (tool.name === 'webcodex.read_files') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: { project: { type: 'string' }, files: { type: 'array', items: { type: 'object' } } },
          required: ['project', 'files'],
        }),
      };
    }
    return tool;
  });
  const out = generateInstructionsCompact(tools, '', false, false);
  assert.ok(out.includes('webcodex.list_projects() —'));
  assert.ok(out.includes('webcodex.work_on_project(project) —'));
  assert.ok(out.includes('webcodex.search_project_texts(project, queries: {pattern}[]) —'));
  assert.ok(out.includes('webcodex.run_shell(project, command) —'));
  assert.ok(out.includes('webcodex.read_files(project, files: object[]) —'));
  assert.ok(out.includes('Call core tools directly when shown params suffice'));
  assert.ok(out.includes('get_tool_schema(names: ["webcodex.run_shell"])'));
  assert.ok(out.length < 3000, `expected compact prompt with signatures < 3000 chars, got ${out.length}`);
});

const makeWebCodex051CliTools = (prefix = 'webcodex.') => [
  { name: `${prefix}list_projects`, schema: '{}', description: 'List configured projects.' },
  { name: `${prefix}run_shell`, schema: '{}', description: 'Run shell command inside the project.' },
  { name: `${prefix}observe_jobs`, schema: '{}', description: 'Observe background jobs.' },
  { name: `${prefix}stop_job`, schema: '{}', description: 'Stop a running background job.' },
  { name: `${prefix}search_project_texts`, schema: '{}', description: 'Search text across project files.' },
  { name: `${prefix}read_files`, schema: '{}', description: 'Read line ranges from project files.' },
  { name: `${prefix}edit_project_files`, schema: '{}', description: 'Apply structured JSON file edits.' },
  { name: `${prefix}read_tool_manifest`, schema: '{}', description: 'Read runtime tool manifest.' },
  { name: `${prefix}call_runtime_tool`, schema: '{}', description: 'Invoke a runtime tool by name.' },
];

test('WebCodex v0.5.1 cli 9-tool surface injects run_shell RTK guidance and reminder', () => {
  const tools = makeWebCodex051CliTools();
  const rtk = buildRtkInstructions(tools);
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtk.includes('`rtk git` (`status`/`diff`/`log`)'));
  assert.ok(rtk.includes('`rtk rg`, `rtk find "*" <dir>`'));
  assert.ok(rtk.includes('on macOS/Linux `rtk ls` also works'));
  assert.ok(rtk.includes('avoid `rtk tree`/`grep`'));
  assert.ok(rtk.includes('`rtk test <cmd>`'));
  assert.ok(rtk.includes('slow multi-package builds (like `pnpm build`) in `rtk`/`rtk err`'));
  assert.ok(rtk.includes('NEVER wrap file edits'));
  assert.ok(rtk.includes('First: discover project via `webcodex.list_projects`.'));
  assert.ok(rtk.includes('Windows pip: `rtk python -m pip`'));

  const compact = generateInstructionsCompact(tools, '', false, true);
  assert.ok(compact.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));

  const reminder = generateInstructionReminder(tools, true);
  assert.ok(reminder.includes('skip tree/grep & slow builds'));
  assert.ok(reminder.includes('never wrap edits or scripts'));
  assert.ok(reminder.length < 850, `expected reminder with RTK < 850 chars, got ${reminder.length}`);
});

test('WebCodex v0.5.0 surface prefers run_shell over run_process and falls back when run_shell is disabled', () => {
  const rtk = buildRtkInstructions(makeWebCodexTools());
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtk.includes('`rtk rg`, `rtk find "*" <dir>`'));
  assert.ok(rtk.includes('NEVER wrap file edits'));
  assert.ok(rtk.includes('First: discover project via `webcodex.list_projects`.'));
  assert.ok(!rtk.includes('call `webcodex.work_on_project` before the first command'));

  const processOnly = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_shell');
  const fallbackRtk = buildRtkInstructions(processOnly);
  assert.ok(fallbackRtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));
  assert.ok(fallbackRtk.includes('Use executable `rtk` with original args'));
  assert.ok(fallbackRtk.includes('slow multi-package builds (like `pnpm build`'));
  assert.ok(fallbackRtk.includes('call `webcodex.work_on_project` before the first command'));

  const fallbackReminder = generateInstructionReminder(processOnly, true);
  assert.ok(fallbackReminder.includes('webcodex.run_process'));
  assert.ok(fallbackReminder.includes('executable "rtk"'));
  assert.ok(fallbackReminder.includes('skip slow builds/scripts'));
  assert.ok(fallbackReminder.length < 850, `expected run_process reminder < 850 chars, got ${fallbackReminder.length}`);
});

test('Unqualified WebCodex v0.5.1 9-tool surface enables RTK, file-edit guidance, and compact partition', () => {
  const tools = makeWebCodex051CliTools('');
  const rtk = buildRtkInstructions(tools);
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `run_shell`)'));

  const fileEdit = buildWebCodexFileEditGuidance(tools);
  assert.ok(fileEdit.includes('WEBCODEX RULES'));
  assert.ok(fileEdit.includes('search_project_texts'));
  assert.ok(fileEdit.includes('read_files'));
  assert.ok(fileEdit.includes('edit_project_files'));
  assert.ok(fileEdit.includes('run_shell'));

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.deepEqual(
    core.map(t => t.name),
    ['list_projects', 'search_project_texts', 'read_files', 'run_shell'],
  );
  assert.equal(deferredGroups.length, 1);
  assert.equal(deferredGroups[0].names.length, 5);
  assert.ok(deferredGroups[0].names.includes('edit_project_files'));
});

test('Non-WebCodex server with generic run_shell does not receive WebCodex RTK guidance', () => {
  assert.equal(
    buildRtkInstructions([
      { name: 'run_shell', schema: '{}', description: 'Run a shell command.' },
      { name: 'read_file', schema: '{}', description: 'Read a file.' },
    ]),
    '',
  );
});

test('WebCodex search/read/edit rules adapt independently to disabled tools and ignore non-WebCodex servers', () => {
  const withoutEdit = makeWebCodexTools().filter(t => t.name !== 'webcodex.edit_project_files');
  const guidanceNoEdit = buildWebCodexFileEditGuidance(withoutEdit);
  assert.ok(guidanceNoEdit.includes('WEBCODEX RULES'));
  assert.ok(guidanceNoEdit.includes('webcodex.search_project_texts'));
  assert.ok(guidanceNoEdit.includes('webcodex.read_files'));
  assert.ok(!guidanceNoEdit.includes('edit_project_files'));

  const reminderNoEdit = generateInstructionReminder(withoutEdit, false);
  assert.ok(!reminderNoEdit.includes('undefined'));
  assert.ok(!reminderNoEdit.includes('WebCodex edits:'));
  assert.ok(reminderNoEdit.includes('WebCodex scripts:') && reminderNoEdit.includes('webcodex.run_script') && reminderNoEdit.includes('large/nested-quote'));

  // Even when edit, search, and read are all disabled, run_script + run_shell guidance stays active.
  const scriptsOnly = makeWebCodexTools().filter(
    t => t.name === 'webcodex.run_shell' || t.name === 'webcodex.run_script' || t.name === 'webcodex.list_projects',
  );
  const guidanceScriptsOnly = buildWebCodexFileEditGuidance(scriptsOnly);
  assert.ok(guidanceScriptsOnly.includes('WEBCODEX RULES'));
  assert.ok(guidanceScriptsOnly.includes('webcodex.run_script'));
  assert.ok(guidanceScriptsOnly.includes('webcodex.run_shell'));
  assert.ok(!guidanceScriptsOnly.includes('edit_project_files'));
  const reminderScriptsOnly = generateInstructionReminder(scriptsOnly, false);
  assert.ok(
    reminderScriptsOnly.includes('webcodex.run_script') &&
      reminderScriptsOnly.includes('webcodex.run_shell') &&
      reminderScriptsOnly.includes('large/nested-quote'),
  );

  const searchOnly = withoutEdit.filter(t => t.name !== 'webcodex.read_files');
  const guidanceSearchOnly = buildWebCodexFileEditGuidance(searchOnly);
  assert.ok(guidanceSearchOnly.includes('webcodex.search_project_texts'));
  assert.ok(!guidanceSearchOnly.includes('read_files'));

  const readOnly = withoutEdit.filter(t => t.name !== 'webcodex.search_project_texts');
  const guidanceReadOnly = buildWebCodexFileEditGuidance(readOnly);
  assert.ok(guidanceReadOnly.includes('webcodex.read_files'));
  assert.ok(!guidanceReadOnly.includes('search_project_texts'));

  const withoutRunScript = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_script');
  const guidanceNoScript = buildWebCodexFileEditGuidance(withoutRunScript);
  assert.ok(!guidanceNoScript.includes('run_script'), 'disabled run_script must not be referenced');
  assert.ok(guidanceNoScript.includes('Split long scripts.'));
  assert.ok(guidanceNoScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(guidanceNoScript.includes('Default PowerShell: omit `shell`, pipe a multiline here-string to `python -`'));
  assert.ok(guidanceNoScript.includes('verify edits in same call') && !guidanceNoScript.includes("@'...'@"));

  assert.equal(
    buildWebCodexFileEditGuidance([
      { name: 'run_shell', schema: '{}', description: 'Run a shell command.' },
      { name: 'read_files', schema: '{}', description: 'Read files.' },
    ]),
    '',
  );
});

// The Full prompt is built by instructionGeneratorJson.ts, which reads window.location.hostname.
// Minimal browser shim: production code is the real pipeline; only the host lookup is provided.
const withHost = <T>(host: string, fn: () => T): T => {
  const prevLocation = (globalThis as any).location;
  const prevWindow = (globalThis as any).window;
  const location = { hostname: host, href: `https://${host}/`, origin: `https://${host}` };
  (globalThis as any).location = location;
  (globalThis as any).window = { ...(prevWindow && typeof prevWindow === 'object' ? prevWindow : {}), location };
  try {
    return fn();
  } finally {
    (globalThis as any).location = prevLocation;
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
};

const fullModeTools = () =>
  makeWebCodexTools().map(tool =>
    tool.name === 'webcodex.run_shell'
      ? {
          ...tool,
          schema: JSON.stringify({
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project id.' },
              command: { type: 'string', description: 'Shell command.' },
            },
            required: ['project', 'command'],
          }),
        }
      : tool,
  );

test('generateInstructionsForMode(full) emits Full-only structure and per-tool schemas that compact never emits', () => {
  const tools = fullModeTools();
  const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, false));
  const compact = withHost('gemini.google.com', () => generateInstructionsForMode('compact', tools, '', false, false));

  // A mode switch regression drops the full tool catalogue or its parameter schemas.
  assert.ok(full.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));

  // Full lists every advertised tool with its schema-derived parameters.
  assert.ok(full.includes(' - webcodex.run_shell'));
  assert.ok(full.includes('**Description**: List configured projects'));
  assert.ok(full.includes('**Parameters**:'));
  assert.ok(full.includes('- `project`: Project id. (string) (required)'));
  assert.ok(full.includes('- `command`: Shell command. (string) (required)'));
  assert.ok(full.includes(' - webcodex.read_workspace_changes'));

  assert.ok(!compact.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));
  assert.ok(!compact.includes('**Parameters**:'));
});

test('Full prompt run_script guidance switches with availability and keeps long/nested-quote script rules', () => {
  const withScript = withHost('gemini.google.com', () => generateInstructionsForMode('full', fullModeTools(), '', false, false));
  assert.ok(withScript.includes('Large/nested-quote scripts (read/parse/edit): `webcodex.run_script`.'));
  assert.ok(withScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(withScript.includes('Default PowerShell: omit `shell`, pipe a multiline here-string to `python -`'));
  assert.ok(withScript.includes('No long/quoted `python -c`'));
  assert.ok(withScript.includes("`replace/split/join` or `r'...'`; verify edits in same call"));
  assert.ok(!withScript.includes('prefer python -c'));

  const withoutScript = withHost('gemini.google.com', () =>
    generateInstructionsForMode(
      'full',
      fullModeTools().filter(t => t.name !== 'webcodex.run_script'),
      '',
      false,
      false,
    ),
  );
  assert.ok(withoutScript.includes('Split long scripts.'));
  assert.ok(!withoutScript.includes('webcodex.run_script'), 'disabled run_script must never be named');
  assert.ok(withoutScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(withoutScript.includes('Default PowerShell: omit `shell`, pipe a multiline here-string to `python -`'));
});

test('Full prompt RTK section follows the RTK toggle and the run_process-only / slow-build / failure-log rules', () => {
  const tools = fullModeTools();

  const rtkOff = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, false));
  assert.ok(!rtkOff.includes('RTK OUTPUT COMPRESSION'));

  const rtkOn = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, true));
  assert.ok(rtkOn.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtkOn.includes('Always prefix verbose read-only/test CLI commands with `rtk`'));
  assert.ok(rtkOn.includes('`rtk git` (`status`/`diff`/`log`)'));
  assert.ok(rtkOn.includes('NEVER wrap file edits, `python -c`, heredocs, redirects, pipes'));
  assert.ok(rtkOn.includes('slow multi-package builds (like `pnpm build`) in `rtk`/`rtk err`'));
  assert.ok(rtkOn.includes('capture stdout/stderr to a temp log and inspect that log on failure'));
  assert.ok(rtkOn.includes('Windows pip: `rtk python -m pip`'));

  const processOnly = tools.filter(t => t.name !== 'webcodex.run_shell');
  const processRtkOff = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', processOnly, '', false, false),
  );
  assert.ok(!processRtkOff.includes('RTK OUTPUT COMPRESSION'));
  assert.ok(processRtkOff.includes('Scripts/edits via `webcodex.run_script`'));

  const processRtkOn = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', processOnly, '', false, true),
  );
  assert.ok(processRtkOn.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));
  assert.ok(processRtkOn.includes('Use executable `rtk` with original args'));
  assert.ok(processRtkOn.includes('call `webcodex.work_on_project` before the first command'));
  assert.ok(processRtkOn.includes('slow multi-package builds (like `pnpm build`;'));
  assert.ok(processRtkOn.includes('Windows pip: `rtk python -m pip`'));

  const noShellNoScript = processOnly.filter(t => t.name !== 'webcodex.run_script');
  const noRunner = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', noShellNoScript, '', false, true),
  );
  assert.ok(noRunner.includes('No WebCodex `run_shell` is available; stop and report instead of inventing tools'));
  assert.ok(noRunner.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));

  const noRunners = withHost('gemini.google.com', () =>
    generateInstructionsForMode(
      'full',
      noShellNoScript.filter(t => t.name !== 'webcodex.run_process'),
      '',
      false,
      true,
    ),
  );
  assert.ok(!noRunners.includes('RTK OUTPUT COMPRESSION'), 'no runner tool must produce no RTK section');
});

test('Full prompt keeps WebCodex-only rules out of non-WebCodex servers even when RTK is opted in', () => {
  const generic = [
    { name: 'run_shell', schema: '{"type":"object","properties":{"command":{"type":"string"}}}', description: 'Run a shell command.' },
    { name: 'read_file', schema: '{"type":"object","properties":{"path":{"type":"string"}}}', description: 'Read a file.' },
  ];
  const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', generic, '', false, true));
  assert.ok(full.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));
  assert.ok(full.includes(' - run_shell'));
  assert.ok(!full.includes('WEBCODEX RULES'));
  assert.ok(!full.includes('RTK OUTPUT COMPRESSION'));
  assert.ok(!full.includes('webcodex.'));
});

const objSchema = (properties: Record<string, unknown>, required: string[] = []) =>
  JSON.stringify({ type: 'object', properties, ...(required.length > 0 ? { required } : {}) });

const make33IdeTools = () => [
  // Put secondary tools BEFORE core tools inside each prefix to prove IDE_CORE_ORDER promotion.
  { name: 'repo_delete', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Delete a file.' },
  { name: 'repo_move', schema: objSchema({ from: { type: 'string' }, to: { type: 'string' } }, ['from', 'to']), description: 'Move a file.' },
  { name: 'repo_stat', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Stat a file path.' },
  { name: 'repo_read_image', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Read an image file.' },
  { name: 'repo_run_command', schema: objSchema({ command: { type: 'string' } }, ['command']), description: 'Run a repository command.' },
  { name: 'repo_undo_edit', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Undo the last edit.' },
  { name: 'repo_list_files', schema: objSchema({ dir: { type: 'string' } }), description: 'List files in the repository.' },
  { name: 'repo_write_file', schema: objSchema({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']), description: 'Create or overwrite a file.' },
  { name: 'repo_patch_file', schema: objSchema({ path: { type: 'string' }, patch: { type: 'string' } }, ['path', 'patch']), description: 'Patch a file in place.' },
  { name: 'repo_search_text', schema: objSchema({ query: { type: 'string' } }, ['query']), description: 'Search text across repository files.' },
  { name: 'repo_read_file', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Read lines from a repository file.' },

  { name: 'terminal_open', schema: objSchema({ name: { type: 'string' } }), description: 'Open a new terminal.' },
  { name: 'terminal_list', schema: objSchema({}), description: 'List active terminals.' },
  { name: 'terminal_close', schema: objSchema({ terminalId: { type: 'string' } }, ['terminalId']), description: 'Close a terminal.' },
  { name: 'terminal_read_output', schema: objSchema({ terminalId: { type: 'string' } }, ['terminalId']), description: 'Read buffered terminal output.' },
  { name: 'terminal_send_input', schema: objSchema({ terminalId: { type: 'string' }, input: { type: 'string' } }, ['terminalId', 'input']), description: 'Send input to a running terminal.' },
  { name: 'terminal_run', schema: objSchema({ command: { type: 'string' } }, ['command']), description: 'Run a command in a managed terminal.' },

  { name: 'git_log', schema: objSchema({ limit: { type: 'integer' } }), description: 'Show git commit log.' },
  { name: 'git_diff', schema: objSchema({ path: { type: 'string' } }), description: 'Show git diff for workspace changes.' },
  { name: 'git_status', schema: objSchema({}), description: 'Show git working tree status.' },

  { name: 'project_diagnostics', schema: objSchema({ path: { type: 'string' } }), description: 'Read project compiler and lint diagnostics.' },
  { name: 'editor_open_file', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Open a file in the active editor.' },

  { name: 'vscode_list_workspaces', schema: objSchema({}), description: 'List open VS Code workspaces.' },
  { name: 'vscode_get_active_selection', schema: objSchema({}), description: 'Get active editor selection.' },
  { name: 'vscode_get_diagnostics', schema: objSchema({}), description: 'Get VS Code diagnostics.' },
  { name: 'vscode_get_open_tabs', schema: objSchema({}), description: 'List open editor tabs.' },
  { name: 'vscode_open_file', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Open a file in VS Code.' },
  { name: 'vscode_apply_edit', schema: objSchema({ path: { type: 'string' } }, ['path']), description: 'Apply a VS Code WorkspaceEdit.' },

  { name: 'job_submit', schema: objSchema({ tool: { type: 'string' } }, ['tool']), description: 'Submit a background job.' },
  { name: 'job_status', schema: objSchema({ jobId: { type: 'string' } }, ['jobId']), description: 'Check background job status.' },
  { name: 'job_wait', schema: objSchema({ jobId: { type: 'string' } }, ['jobId']), description: 'Wait for a background job.' },
  { name: 'job_list', schema: objSchema({}), description: 'List recent background jobs.' },
  { name: 'job_cancel', schema: objSchema({ jobId: { type: 'string' } }, ['jobId']), description: 'Cancel a background job.' },
];

const make12BrowserTools = () => [
  { name: 'browser_list_tabs', schema: objSchema({}), description: 'List open browser tabs.' },
  { name: 'browser_read_tab', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Read readable text from a tab.' },
  { name: 'browser_snapshot_tab', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Snapshot interactive elements in a tab.' },
  { name: 'browser_get_selection', schema: objSchema({ tabId: { type: 'number' } }), description: 'Get selected text in a tab.' },
  { name: 'browser_wait', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Wait for a condition in a tab.' },
  { name: 'browser_screenshot_tab', schema: objSchema({ tabId: { type: 'number' } }), description: 'Capture a JPEG screenshot of a tab.' },
  { name: 'browser_open_tab', schema: objSchema({ url: { type: 'string' } }, ['url']), description: 'Open a new browser tab.' },
  { name: 'browser_navigate', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Navigate a browser tab.' },
  { name: 'browser_focus_tab', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Focus a browser tab.' },
  { name: 'browser_close_tab', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Close a browser tab.' },
  { name: 'browser_interact_tab', schema: objSchema({ tabId: { type: 'number' } }, ['tabId']), description: 'Click, fill, or batch actions in a tab.' },
  {
    name: 'browser_parallel_run',
    schema: objSchema({ tasks: { type: 'array', items: { type: 'object' } } }, ['tasks']),
    description: 'Run 1-10 background browser tasks concurrently without stealing focus.',
  },
];

const makeSwarmTools = () => [
  { name: 'swarm_status', schema: objSchema({}), description: 'Return live swarm worker roster.' },
  { name: 'swarm_read_board', schema: objSchema({ since: { type: 'number' } }), description: 'Read swarm board messages.' },
  { name: 'swarm_post', schema: objSchema({ target: { type: 'string' }, message: { type: 'string' } }, ['target', 'message']), description: 'Post a message to swarm board.' },
  { name: 'swarm_focus_worker', schema: objSchema({ name: { type: 'string' } }, ['name']), description: 'Focus a swarm worker tab.' },
  { name: 'swarm_close_worker', schema: objSchema({ name: { type: 'string' } }), description: 'Close a swarm worker tab.' },
  { name: 'swarm_cli_status', schema: objSchema({ runId: { type: 'string' } }), description: 'Check CLI worker status.' },
  { name: 'swarm_cli_logs', schema: objSchema({ runId: { type: 'string' } }, ['runId']), description: 'Read CLI worker logs.' },
  { name: 'swarm_cli_cancel', schema: objSchema({ runId: { type: 'string' } }, ['runId']), description: 'Cancel a CLI worker run.' },
  { name: 'swarm_worktree_merge', schema: objSchema({ branch: { type: 'string' } }, ['branch']), description: 'Merge a worker git worktree.' },
  {
    name: 'swarm_spawn_workers',
    schema: objSchema(
      {
        workers: {
          type: 'array',
          items: { type: 'object', required: ['name', 'role', 'brief'] },
        },
      },
      ['workers'],
    ),
    description: 'Spawn concurrent Gemini worker tabs.',
  },
  {
    name: 'swarm_wait',
    schema: objSchema({ since: { type: 'number' }, waitFor: { type: 'string' }, timeoutSec: { type: 'number' } }),
    description: 'Wait for swarm workers to report.',
  },
  {
    name: 'swarm_cli_spawn',
    schema: objSchema(
      {
        workers: {
          type: 'array',
          items: { type: 'object', required: ['name', 'engine', 'prompt'] },
        },
      },
      ['workers'],
    ),
    description: 'Spawn headless parallel CLI agent workers.',
  },
  {
    name: 'swarm_cli_wait',
    schema: objSchema({ runIds: { type: 'array', items: { type: 'string' } }, waitFor: { type: 'string' }, timeoutSec: { type: 'number' } }),
    description: 'Wait for CLI worker runs.',
  },
];

test('splitToolNamespace recognizes dot, dunder, and all IDE/Swarm/Browser underscore prefixes', () => {
  assert.deepEqual(splitToolNamespace('webcodex.list_projects'), { prefix: 'webcodex.', base: 'list_projects' });
  assert.deepEqual(splitToolNamespace('mcp__webcodex__run_shell'), { prefix: 'mcp__webcodex__', base: 'run_shell' });
  assert.deepEqual(splitToolNamespace('repo_read_file'), { prefix: 'repo_', base: 'read_file' });
  assert.deepEqual(splitToolNamespace('terminal_run'), { prefix: 'terminal_', base: 'run' });
  assert.deepEqual(splitToolNamespace('git_status'), { prefix: 'git_', base: 'status' });
  assert.deepEqual(splitToolNamespace('vscode_list_workspaces'), { prefix: 'vscode_', base: 'list_workspaces' });
  assert.deepEqual(splitToolNamespace('job_submit'), { prefix: 'job_', base: 'submit' });
  assert.deepEqual(splitToolNamespace('swarm_spawn_workers'), { prefix: 'swarm_', base: 'spawn_workers' });
  assert.deepEqual(splitToolNamespace('project_diagnostics'), { prefix: 'project_', base: 'diagnostics' });
  assert.deepEqual(splitToolNamespace('editor_open_file'), { prefix: 'editor_', base: 'open_file' });
  assert.deepEqual(splitToolNamespace('browser_snapshot_tab'), { prefix: 'browser_', base: 'snapshot_tab' });
  assert.deepEqual(splitToolNamespace('browser_parallel_run'), { prefix: 'browser_', base: 'parallel_run' });
  assert.deepEqual(splitToolNamespace('repo_'), { prefix: '', base: 'repo_' });
  assert.deepEqual(splitToolNamespace('list_projects'), { prefix: '', base: 'list_projects' });
});

const makeRepoReadFilesTool = () => ({
  name: 'repo_read_files',
  schema: objSchema({ paths: { type: 'array', items: { type: 'string' } } }, ['paths']),
  description: 'Read multiple repository files in a single batch call.',
});

test('partitionToolsForCompactIndex promotes all core IDE, Swarm, and real Browser tools without truncation', () => {
  const ideTools = make33IdeTools();
  const browserTools = make12BrowserTools();
  const swarmTools = makeSwarmTools();
  assert.equal(ideTools.length, 33);
  assert.equal(browserTools.length, 12);

  const allTools = [...ideTools, makeRepoReadFilesTool(), ...browserTools, ...swarmTools];
  const { core, deferredGroups } = partitionToolsForCompactIndex(allTools);

  assert.equal(IDE_CORE_ORDER[0], 'repo_read_files');
  assert.ok(BROWSER_CORE_ORDER.length <= 7, `expected browser core <= 7 items, got ${BROWSER_CORE_ORDER.length}`);
  assert.deepEqual(
    core.map(t => t.name),
    [...IDE_CORE_ORDER, ...BROWSER_CORE_ORDER],
  );
  assert.deepEqual(
    [...BROWSER_CORE_ORDER],
    [
      'browser_list_tabs',
      'browser_snapshot_tab',
      'browser_interact_tab',
      'browser_parallel_run',
      'browser_read_tab',
      'browser_navigate',
      'browser_screenshot_tab',
    ],
  );

  const byPrefix = new Map(deferredGroups.map(g => [g.prefix, g.names]));
  assert.equal(byPrefix.get('repo_')?.length, 6);
  assert.equal(byPrefix.get('terminal_')?.length, 3);
  assert.equal(byPrefix.get('git_')?.length, 1);
  assert.equal(byPrefix.get('vscode_')?.length, 6);
  assert.equal(byPrefix.get('job_')?.length, 5);
  assert.equal(byPrefix.get('browser_')?.length, 5);
  assert.equal(byPrefix.get('swarm_')?.length, 9);
  assert.equal(byPrefix.has('project_'), false);
  assert.equal(byPrefix.has('editor_'), false);

  const deferredTotal = deferredGroups.reduce((sum, g) => sum + g.names.length, 0);
  assert.equal(core.length + deferredTotal, allTools.length);
});

test('partitionToolsForCompactIndex supports server-prefixed IDE suites and browser read-only subsets', () => {
  const prefixedIde = make33IdeTools().map(t => ({ ...t, name: `ide.${t.name}` }));
  const { core, deferredGroups } = partitionToolsForCompactIndex(prefixedIde);
  assert.deepEqual(
    core.map(t => t.name),
    [
      'ide.repo_read_file',
      'ide.repo_search_text',
      'ide.repo_patch_file',
      'ide.repo_list_files',
      'ide.repo_write_file',
      'ide.terminal_run',
      'ide.terminal_send_input',
      'ide.terminal_read_output',
      'ide.project_diagnostics',
      'ide.editor_open_file',
      'ide.git_status',
      'ide.git_diff',
    ],
  );
  assert.ok(deferredGroups.some(g => g.prefix === 'ide.vscode_' && g.names.length === 6));
  assert.ok(deferredGroups.some(g => g.prefix === 'ide.job_' && g.names.length === 5));

  // 6 browser READ_TOOLS alongside 33 IDE tools must still keep browser_screenshot_tab in core.
  const readOnlyBrowser = make12BrowserTools().slice(0, 6);
  const combined = partitionToolsForCompactIndex([...make33IdeTools(), ...readOnlyBrowser]);
  assert.ok(combined.core.some(t => t.name === 'browser_screenshot_tab'));
  assert.ok(combined.core.some(t => t.name === 'browser_snapshot_tab'));
  const browserDeferred = combined.deferredGroups.find(g => g.prefix === 'browser_');
  assert.deepEqual(browserDeferred?.names, ['get_selection', 'wait']);

  // Standalone 12 browser tools promote browser_parallel_run right after browser_interact_tab in core.
  const standaloneBrowser = partitionToolsForCompactIndex(make12BrowserTools());
  assert.deepEqual(
    standaloneBrowser.core.map(t => t.name),
    [...BROWSER_CORE_ORDER],
  );
  assert.equal(standaloneBrowser.deferredGroups.length, 1);
  assert.deepEqual(standaloneBrowser.deferredGroups[0].names, ['get_selection', 'wait', 'open_tab', 'focus_tab', 'close_tab']);
});

test('generateInstructionsCompact gives zero-lookup signatures for IDE/Browser/Swarm and batch-first parallel guidance', () => {
  const allTools = [...make33IdeTools(), ...make12BrowserTools(), ...makeSwarmTools()];
  const out = withHost('business.gemini.google', () => generateInstructionsCompact(allTools, '', false, false));

  // Zero-lookup Turn-1 signatures for core IDE, Swarm, and Browser tools.
  assert.ok(out.includes('- repo_read_file(path) —'));
  assert.ok(out.includes('- repo_search_text(query) —'));
  assert.ok(out.includes('- repo_patch_file(path, patch) —'));
  assert.ok(out.includes('- repo_list_files() —'));
  assert.ok(out.includes('- repo_write_file(path, content) —'));
  assert.ok(out.includes('- terminal_run(command) —'));
  assert.ok(out.includes('- terminal_send_input(terminalId, input) —'));
  assert.ok(out.includes('- terminal_read_output(terminalId) —'));
  assert.ok(out.includes('- project_diagnostics() —'));
  assert.ok(out.includes('- editor_open_file(path) —'));
  assert.ok(out.includes('- git_status() —'));
  assert.ok(out.includes('- git_diff() —'));
  assert.ok(out.includes('- swarm_spawn_workers(workers: {name, role, brief}[]) —'));
  assert.ok(out.includes('- swarm_wait() —'));
  assert.ok(out.includes('- swarm_cli_spawn(workers: {name, engine, prompt}[]) —'));
  assert.ok(out.includes('- swarm_cli_wait() —'));
  assert.ok(out.includes('- browser_list_tabs() —'));
  assert.ok(out.includes('- browser_snapshot_tab(tabId: num) —'));
  assert.ok(out.includes('- browser_interact_tab(tabId: num) —'));
  assert.ok(out.includes('- browser_parallel_run(tasks: object[]) —'));
  assert.ok(
    out.indexOf('- browser_interact_tab(') < out.indexOf('- browser_parallel_run(') &&
      out.indexOf('- browser_parallel_run(') < out.indexOf('- browser_read_tab('),
    'browser_parallel_run must be promoted directly after browser_interact_tab',
  );
  assert.ok(out.includes('- browser_read_tab(tabId: num) —'));
  assert.ok(out.includes('- browser_navigate(tabId: num) —'));
  assert.ok(out.includes('- browser_screenshot_tab() —'));

  // Secondary tools grouped cleanly by prefix.
  assert.ok(out.includes('More repo_* (6):'));
  assert.ok(out.includes('More terminal_* (3):'));
  assert.ok(out.includes('More git_* (1): log'));
  assert.ok(out.includes('More vscode_* (6):'));
  assert.ok(out.includes('More job_* (5):'));
  assert.ok(out.includes('More browser_* (5):'));
  assert.ok(out.includes('More swarm_* (9):'));

  // Batch-first parallel + v0.10.0 Multi-agent / New Chat vs Parallel web pages routing on both Gemini and Claude hosts.
  assert.ok(out.includes('Batch-first parallel:'));
  assert.ok(out.includes('independent read-only calls'));
  assert.ok(out.includes('incrementing call_id'));
  assert.ok(out.includes('concurrently'));
  assert.ok(out.includes('Multi-agent / New Chat: ALWAYS use `swarm_spawn_workers`'));
  assert.ok(out.includes('minimized background pool'));
  assert.ok(out.includes('per-agent `model` selection'));
  assert.ok(out.includes('visible in Recent'));
  assert.ok(out.includes('+ `swarm_wait`'));
  assert.ok(out.includes('Parallel web pages: use `browser_parallel_run`'));
  assert.ok(out.includes('ONLY to open/read/interact with web pages in parallel'));
  assert.ok(out.includes('without stealing focus'));
  assert.ok(out.includes('NOT to spawn AI agents'));
  assert.ok(
    out.indexOf('Multi-agent / New Chat:') < out.indexOf('Parallel web pages:'),
    'Multi-agent / New Chat routing line must appear before Parallel web pages',
  );

  const claudeOut = withHost('claude.ai', () => generateInstructionsCompact(allTools, '', false, false));
  assert.ok(claudeOut.includes('Batch-first parallel:'));
  assert.ok(claudeOut.includes('Multi-agent / New Chat: ALWAYS use `swarm_spawn_workers`'));
  assert.ok(claudeOut.includes('Parallel web pages: use `browser_parallel_run`'));
  assert.ok(claudeOut.includes('NOT to spawn AI agents'));
  assert.ok(claudeOut.includes('- browser_parallel_run(tasks: object[]) —'));
  assert.ok(claudeOut.includes('- repo_read_file(path) —'));

  // Conditional gating: disabled browser_parallel_run or swarm_spawn_workers must not be referenced.
  const withoutParallelAndSwarm = allTools.filter(
    t => t.name !== 'browser_parallel_run' && t.name !== 'swarm_spawn_workers',
  );
  const gatedOut = withHost('business.gemini.google', () =>
    generateInstructionsCompact(withoutParallelAndSwarm, '', false, false),
  );
  assert.ok(!gatedOut.includes('Parallel web pages:'), 'disabled browser_parallel_run must not emit guidance');
  assert.ok(!gatedOut.includes('Multi-agent / New Chat:'), 'disabled swarm_spawn_workers must not emit guidance');

  // Conditional gating: disabled swarm_wait must not be referenced in Multi-agent line.
  const withoutSwarmWait = allTools.filter(t => t.name !== 'swarm_wait');
  const gatedWaitOut = withHost('business.gemini.google', () =>
    generateInstructionsCompact(withoutSwarmWait, '', false, false),
  );
  assert.ok(gatedWaitOut.includes('Multi-agent / New Chat: ALWAYS use `swarm_spawn_workers`'));
  assert.ok(!gatedWaitOut.includes('+ `swarm_wait`'), 'disabled swarm_wait must not be referenced');
});

test('Hub-offline Browser + Swarm-only toolset promotes swarm_spawn_workers and swarm_wait to core with disambiguation hint', () => {
  // Exact 7 browser-side virtual Swarm tools (no Hub IDE repo_* or swarm_cli_* tools),
  // with swarm_spawn_workers and swarm_wait placed LAST to verify IDE_CORE_ORDER promotion.
  const browserOnlySwarmTools = makeSwarmTools().filter(
    t =>
      !t.name.startsWith('swarm_cli_') &&
      t.name !== 'swarm_worktree_merge',
  );
  assert.equal(browserOnlySwarmTools.length, 7);

  const hubOfflineTools = [...make12BrowserTools(), ...browserOnlySwarmTools];
  assert.equal(hubOfflineTools.length, 19);
  assert.ok(!hubOfflineTools.some(t => t.name.startsWith('repo_')));

  const { core, deferredGroups } = partitionToolsForCompactIndex(hubOfflineTools);
  assert.deepEqual(
    core.map(t => t.name),
    [...BROWSER_CORE_ORDER, 'swarm_spawn_workers', 'swarm_wait'],
  );
  const byPrefix = new Map(deferredGroups.map(g => [g.prefix, g.names]));
  assert.deepEqual(byPrefix.get('browser_'), ['get_selection', 'wait', 'open_tab', 'focus_tab', 'close_tab']);
  assert.deepEqual(byPrefix.get('swarm_'), ['status', 'read_board', 'post', 'focus_worker', 'close_worker']);

  for (const host of ['business.gemini.google', 'gemini.google.com', 'claude.ai']) {
    const out = withHost(host, () => generateInstructionsCompact(hubOfflineTools, '', false, false));
    assert.ok(out.includes('- swarm_spawn_workers(workers: {name, role, brief}[]) —'), `${host}: swarm_spawn_workers must be in core`);
    assert.ok(out.includes('- swarm_wait() —'), `${host}: swarm_wait must be in core`);
    assert.ok(out.includes('- browser_parallel_run(tasks: object[]) —'), `${host}: browser_parallel_run must be in core`);
    assert.ok(out.includes('More swarm_* (5): status, read_board, post, focus_worker, close_worker'));
    assert.ok(out.includes('Multi-agent / New Chat: ALWAYS use `swarm_spawn_workers`'));
    assert.ok(out.includes('minimized background pool'));
    assert.ok(out.includes('visible in Recent'));
    assert.ok(out.includes('+ `swarm_wait`'));
    assert.ok(out.includes('Parallel web pages: use `browser_parallel_run`'));
    assert.ok(out.includes('ONLY to open/read/interact with web pages in parallel'));
    assert.ok(out.includes('NOT to spawn AI agents'));
    assert.ok(out.indexOf('Multi-agent / New Chat:') < out.indexOf('Parallel web pages:'));
  }

  const reminder = generateInstructionReminder(hubOfflineTools, false);
  assert.ok(reminder.length < 760, `expected Hub-offline reminder < 760 chars, got ${reminder.length}`);
  assert.ok(reminder.includes('swarm_spawn_workers'));
  assert.ok(reminder.includes('swarm_wait'));
  assert.ok(reminder.includes('browser_parallel_run'));
  assert.ok(reminder.includes('Routing: New-Chat agents -> swarm_spawn_workers+swarm_wait; web pages only -> browser_parallel_run.'));
});

test('generateInstructionReminder respects REMINDER_BUDGET_* with 33 IDE + 12 Browser + Swarm tools', () => {
  const ideBrowserSwarm = [...make33IdeTools(), ...make12BrowserTools(), ...makeSwarmTools()];
  const reminder = generateInstructionReminder(ideBrowserSwarm, false);
  assert.ok(reminder.length < 760, `expected IDE+Browser+Swarm reminder < 760 chars, got ${reminder.length}`);
  assert.ok(reminder.includes('repo_read_file'));
  assert.ok(reminder.includes('repo_search_text'));
  assert.ok(reminder.includes('terminal_run'));
  assert.ok(reminder.includes('more via tool_lookup'));

  // Combined with WebCodex tools (both with and without RTK).
  const mixed = [...makeWebCodexTools(), ...ideBrowserSwarm];
  const mixedNoRtk = generateInstructionReminder(mixed, false);
  assert.ok(mixedNoRtk.length < 760, `expected mixed reminder without RTK < 760 chars, got ${mixedNoRtk.length}`);
  const mixedWithRtk = generateInstructionReminder(mixed, true);
  assert.ok(mixedWithRtk.length < 850, `expected mixed reminder with RTK < 850 chars, got ${mixedWithRtk.length}`);
  assert.ok(mixedWithRtk.includes('RTK:'));
});

test('compact prompt, reminder, and browser primer teach Single-Line Compact Call format with repo_read_files priority', () => {
  const compactExample = '{"tool":"TOOL_NAME","id":1,"args":{"PARAM":"VALUE"}}';
  const ideWithBatchRead = [...make33IdeTools(), makeRepoReadFilesTool(), ...make12BrowserTools(), ...makeSwarmTools()];

  // Gemini compact prompt
  const geminiPrompt = withHost('gemini.google.com', () =>
    generateInstructionsCompact(makeWebCodexTools(), '', false, false),
  );
  assert.ok(geminiPrompt.includes(compactExample), 'compact prompt must teach single-line compact format');
  assert.ok(!geminiPrompt.includes('function_call_start'), 'compact prompt must not emit legacy 4-line format');
  assert.ok(!geminiPrompt.includes('"type": "description"'), 'compact prompt must have zero wasted description line');
  assert.ok(geminiPrompt.length < 3020, `expected Gemini compact prompt < 3020 chars, got ${geminiPrompt.length}`);

  // Claude compact prompt with repo_read_files promoted first in IDE_CORE_ORDER and browser_parallel_run in BROWSER_CORE_ORDER
  const claudeIdePrompt = withHost('claude.ai', () =>
    generateInstructionsCompact(ideWithBatchRead, '', false, false),
  );
  assert.ok(claudeIdePrompt.includes(compactExample));
  assert.ok(!claudeIdePrompt.includes('function_call_start'));
  assert.ok(claudeIdePrompt.includes('- repo_read_files(paths: string[]) —'));
  assert.ok(claudeIdePrompt.includes('- browser_parallel_run(tasks: object[]) —'));
  assert.ok(
    claudeIdePrompt.indexOf('- repo_read_files(') < claudeIdePrompt.indexOf('- repo_read_file('),
    'repo_read_files must appear ahead of repo_read_file in core index',
  );

  // Mid-conversation reminder uses single-line format and stays strictly within REMINDER_BUDGET_*
  const reminder = generateInstructionReminder(ideWithBatchRead, false);
  assert.ok(reminder.includes(compactExample), 'reminder must teach single-line compact format');
  assert.ok(!reminder.includes('function_call_start'), 'reminder must not emit legacy 4-line format');
  assert.ok(reminder.includes('repo_read_files'));
  assert.ok(reminder.length < 760, `expected reminder < 760 chars, got ${reminder.length}`);

  // Browser primer inherits single-line compact CALL_FORMAT and includes browser_parallel_run
  const primer = withHost('gemini.google.com', () => generateBrowserPrimer(make12BrowserTools()));
  assert.ok(primer.includes(compactExample), 'browser primer must use single-line compact CALL_FORMAT');
  assert.ok(!primer.includes('function_call_start'));
  assert.ok(primer.includes('- browser_parallel_run —'));
});
