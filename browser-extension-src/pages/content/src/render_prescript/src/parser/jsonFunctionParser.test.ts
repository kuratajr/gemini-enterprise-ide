// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/parser/jsonFunctionParser.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

(globalThis as any).window ??= { location: { href: 'https://gemini.google.com/app' } };
(globalThis as any).chrome ??= undefined;

const loadParser = () => import('./jsonFunctionParser');

test('unescapePartialJsonString decodes standard JSON escapes while preserving non-JSON regex escapes', async () => {
  const { unescapePartialJsonString } = await loadParser();
  const raw = 'const lines = text.split(/\\\\r?\\\\n/);\\nconst re = /\\s+\\d+\\./;\\tconst q = "a\\"b\\\\c\\u003c";';
  const out = unescapePartialJsonString(raw);
  assert.equal(out, 'const lines = text.split(/\\r?\\n/);\nconst re = /\\s+\\d+\\./;\tconst q = "a"b\\c<";');
  assert.ok(out.includes('/\\r?\\n/'), 'literal \\r?\\n must not turn into backslash + newline');
  assert.ok(out.includes('/\\s+\\d+\\./'), 'regex escapes \\s, \\d, \\. must keep their backslashes');
});

test('extractJSONParameters preserves regex escapes when valid JSONL parses normally', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "node -e \\"text.split(/\\\\r?\\\\n/)\\""}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.equal(params.command, 'node -e "text.split(/\\r?\\n/)"');
});

test('extractJSONParameters fallback preserves \\r?\\n and \\s+ when unescaped regex causes JSON.parse to fail', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
    '{"type": "parameter", "key": "command", "value": "const lines = s.split(/\\\\r?\\\\n/);\\nconst m = s.match(/\\s+\\d+/);"}',
    '{"type": "function_call_end", "call_id": 2}',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.ok(params.command.includes('/\\r?\\n/'), `expected literal /\\r?\\n/, got: ${params.command}`);
  assert.ok(params.command.includes('\nconst m = s.match(/\\s+\\d+/);'));
});

test('extractJSONParameters handles partial/streaming parameter values without closing quote', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 3}',
    '{"type": "parameter", "key": "command", "value": "node <<\'EOF\'\\nconst re = /\\\\r?\\\\n/;',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.equal(params.command, "node <<'EOF'\nconst re = /\\r?\\n/;");
});

const makeMockBlock = (textContent: string, opts?: { codeText?: string; insideFunctionBlock?: boolean }): HTMLElement =>
  ({
    id: '',
    tagName: 'PRE',
    className: '',
    textContent,
    closest: (selector: string) => (opts?.insideFunctionBlock && selector === '.function-block' ? ({} as Element) : null),
    hasAttribute: () => false,
    getAttribute: () => null,
    querySelector: (selector: string) =>
      opts?.codeText !== undefined && selector.startsWith('code') ? ({ textContent: opts.codeText } as Element) : null,
  }) as unknown as HTMLElement;

test('single-line compact call parses across all exported parser functions', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONObjects,
    extractCleanContent,
    extractJSONFunctionInfo,
    extractJSONParameters,
    splitJSONFunctionSegments,
    splitJSONFunctionCalls,
    analyzeJSONSegment,
    isJSONFunctionStreaming,
  } = await loadParser();

  const line = '{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}';
  const info = containsJSONFunctionCalls(makeMockBlock(line));
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.detectedBlockType, 'json');
  assert.equal(info.isComplete, true);
  assert.equal(info.hasInvoke, true);
  assert.equal(info.hasParameters, true);
  assert.equal(info.hasClosingTags, true);
  assert.equal(info.invokeName, 'repo_read_file');
  assert.equal(info.partialTagDetected, false);

  assert.deepEqual(extractJSONObjects(line), [line]);
  assert.equal(extractCleanContent(`jsonCopy code${line}`), line);
  assert.deepEqual(extractJSONFunctionInfo(line), {
    functionName: 'repo_read_file',
    callId: '1',
    description: null,
  });
  assert.deepEqual(extractJSONParameters(line), { path: 'src/a.ts' });
  assert.deepEqual(splitJSONFunctionSegments(line), [line]);
  assert.deepEqual(splitJSONFunctionCalls(line), [line]);
  assert.deepEqual(analyzeJSONSegment(line), {
    functionName: 'repo_read_file',
    callId: '1',
    description: null,
    isComplete: true,
  });
  assert.equal(isJSONFunctionStreaming(line), false);
});

test('single-line compact call supports aliases (call, call_id, params, parameters, desc, id:0)', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONFunctionInfo,
    extractJSONParameters,
    analyzeJSONSegment,
  } = await loadParser();

  const aliasA = '{"call":"repo_search_text","call_id":0,"params":{"query":"foo","limit":10},"desc":"Find foo"}';
  const infoA = containsJSONFunctionCalls(makeMockBlock(aliasA));
  assert.equal(infoA.hasFunctionCalls, true);
  assert.equal(infoA.isComplete, true);
  assert.equal(infoA.invokeName, 'repo_search_text');
  assert.equal(infoA.textContent, 'Find foo');
  assert.deepEqual(extractJSONFunctionInfo(aliasA), {
    functionName: 'repo_search_text',
    callId: '0',
    description: 'Find foo',
  });
  assert.deepEqual(extractJSONParameters(aliasA), { query: 'foo', limit: 10 });
  assert.equal(analyzeJSONSegment(aliasA).isComplete, true);

  const aliasB = '{"tool":"repo_patch_file","id":"call-9","parameters":{"path":"a.ts","patch":"@@"},"description":"Patch a"}';
  assert.deepEqual(extractJSONFunctionInfo(aliasB), {
    functionName: 'repo_patch_file',
    callId: 'call-9',
    description: 'Patch a',
  });
  assert.deepEqual(extractJSONParameters(aliasB), { path: 'a.ts', patch: '@@' });
});

test('multi-call single-line batch (5 calls in 1 block) splits each call into its own segment with its own call_id', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONObjects,
    splitJSONFunctionSegments,
    analyzeJSONSegment,
    extractJSONParameters,
    isJSONFunctionStreaming,
  } = await loadParser();

  const blockText = [
    'jsonlCopy code',
    '{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}',
    '{"tool":"repo_read_file","id":2,"args":{"path":"src/b.ts"}}',
    '{"tool":"repo_read_file","id":3,"args":{"path":"src/c.ts"}}',
    '{"tool":"repo_search_text","id":4,"args":{"query":"parseCompact"}}',
    '{"tool":"git_status","id":5}',
  ].join('\n');

  const info = containsJSONFunctionCalls(makeMockBlock(blockText, { codeText: blockText }));
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.detectedBlockType, 'json');
  assert.equal(info.isComplete, true);
  assert.equal(info.partialTagDetected, false);
  assert.equal(isJSONFunctionStreaming(blockText), false);

  const extracted = extractJSONObjects(blockText);
  assert.equal(extracted.length, 5);

  const segments = splitJSONFunctionSegments(blockText);
  assert.equal(segments.length, 5);

  const analyzed = segments.map(seg => ({
    meta: analyzeJSONSegment(seg),
    params: extractJSONParameters(seg),
  }));

  assert.deepEqual(
    analyzed.map(a => [a.meta.functionName, a.meta.callId, a.meta.isComplete]),
    [
      ['repo_read_file', '1', true],
      ['repo_read_file', '2', true],
      ['repo_read_file', '3', true],
      ['repo_search_text', '4', true],
      ['git_status', '5', true],
    ],
  );
  assert.deepEqual(analyzed[0].params, { path: 'src/a.ts' });
  assert.deepEqual(analyzed[2].params, { path: 'src/c.ts' });
  assert.deepEqual(analyzed[3].params, { query: 'parseCompact' });
  assert.deepEqual(analyzed[4].params, {});
});

test('mixed legacy 4-line JSONL and single-line compact calls parse cleanly in one block', async () => {
  const {
    containsJSONFunctionCalls,
    splitJSONFunctionSegments,
    analyzeJSONSegment,
    extractJSONParameters,
    isJSONFunctionStreaming,
  } = await loadParser();

  const mixed = [
    '{"type": "function_call_start", "name": "repo_read_file", "call_id": 1}',
    '{"type": "description", "text": "Read legacy file"}',
    '{"type": "parameter", "key": "path", "value": "legacy.ts"}',
    '{"type": "function_call_end", "call_id": 1}',
    '{"tool":"repo_read_files","id":2,"args":{"paths":["x.ts","y.ts"]}}',
    '{"type": "function_call_start", "name": "git_status", "call_id": 3}',
    '{"type": "function_call_end", "call_id": 3}',
    '{"call":"git_diff","call_id":4,"params":{"staged":true}}',
  ].join('\n');

  const info = containsJSONFunctionCalls(makeMockBlock(mixed));
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);
  assert.equal(isJSONFunctionStreaming(mixed), false);

  const segments = splitJSONFunctionSegments(mixed);
  assert.equal(segments.length, 4);

  assert.deepEqual(analyzeJSONSegment(segments[0]), {
    functionName: 'repo_read_file',
    callId: '1',
    description: 'Read legacy file',
    isComplete: true,
  });
  assert.deepEqual(extractJSONParameters(segments[0]), { path: 'legacy.ts' });

  assert.deepEqual(analyzeJSONSegment(segments[1]), {
    functionName: 'repo_read_files',
    callId: '2',
    description: null,
    isComplete: true,
  });
  assert.deepEqual(extractJSONParameters(segments[1]), { paths: ['x.ts', 'y.ts'] });

  assert.deepEqual(analyzeJSONSegment(segments[2]), {
    functionName: 'git_status',
    callId: '3',
    description: null,
    isComplete: true,
  });
  assert.deepEqual(extractJSONParameters(segments[2]), {});

  assert.deepEqual(analyzeJSONSegment(segments[3]), {
    functionName: 'git_diff',
    callId: '4',
    description: null,
    isComplete: true,
  });
  assert.deepEqual(extractJSONParameters(segments[3]), { staged: true });
});

test('incomplete streaming single-line compact call is never treated as complete until balanced } parses validly', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONObjects,
    splitJSONFunctionSegments,
    analyzeJSONSegment,
    extractJSONFunctionInfo,
    extractJSONParameters,
    isJSONFunctionStreaming,
  } = await loadParser();

  // Stage 1: mid-string in args
  const partial1 = '{"tool":"repo_read_file","id":1,"args":{"path":"src/a.t';
  const info1 = containsJSONFunctionCalls(makeMockBlock(partial1));
  assert.equal(info1.hasFunctionCalls, true);
  assert.equal(info1.detectedBlockType, 'json');
  assert.equal(info1.isComplete, false);
  assert.equal(info1.partialTagDetected, true);
  assert.equal(info1.invokeName, 'repo_read_file');
  assert.deepEqual(extractJSONObjects(partial1), []);
  assert.equal(isJSONFunctionStreaming(partial1), true);
  assert.deepEqual(extractJSONFunctionInfo(partial1), {
    functionName: 'repo_read_file',
    callId: '1',
    description: null,
  });
  assert.deepEqual(extractJSONParameters(partial1), { path: 'src/a.t' });
  assert.equal(analyzeJSONSegment(partial1).isComplete, false);

  // Stage 2: inner } closed, outer } still missing
  const partial2 = '{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}';
  const info2 = containsJSONFunctionCalls(makeMockBlock(partial2));
  assert.equal(info2.hasFunctionCalls, true);
  assert.equal(info2.isComplete, false);
  assert.equal(info2.partialTagDetected, true);
  assert.deepEqual(extractJSONObjects(partial2), []);
  assert.equal(isJSONFunctionStreaming(partial2), true);
  assert.equal(analyzeJSONSegment(partial2).isComplete, false);

  // Stage 3: 2 complete compact calls + 1 incomplete trailing streaming compact call
  const multiStreaming = [
    '{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}',
    '{"tool":"repo_read_file","id":2,"args":{"path":"src/b.ts"}}',
    '{"tool":"repo_read_file","id":3,"args":{"path":"src/c',
  ].join('\n');
  const multiInfo = containsJSONFunctionCalls(makeMockBlock(multiStreaming));
  assert.equal(multiInfo.hasFunctionCalls, true);
  assert.equal(multiInfo.isComplete, false);
  assert.equal(multiInfo.partialTagDetected, true);
  assert.equal(isJSONFunctionStreaming(multiStreaming), true);

  const segments = splitJSONFunctionSegments(multiStreaming);
  assert.equal(segments.length, 3);
  assert.equal(analyzeJSONSegment(segments[0]).isComplete, true);
  assert.equal(analyzeJSONSegment(segments[1]).isComplete, true);
  assert.deepEqual(analyzeJSONSegment(segments[2]), {
    functionName: 'repo_read_file',
    callId: '3',
    description: null,
    isComplete: false,
  });
  assert.deepEqual(extractJSONParameters(segments[2]), { path: 'src/c' });

  // Bare opening brace must NOT trigger false detection
  const bareBrace = containsJSONFunctionCalls(makeMockBlock('{'));
  assert.equal(bareBrace.hasFunctionCalls, false);
  assert.equal(bareBrace.isComplete, false);
});

test('nested objects, arrays, primitives, and braces inside strings parse intact in single-line and pretty-printed compact calls', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONParameters,
    splitJSONFunctionSegments,
    analyzeJSONSegment,
  } = await loadParser();

  const nestedCall =
    '{"tool":"repo_read_files","id":7,"args":{"files":[{"path":"src/a.ts","start_line":1,"limit":50},{"path":"src/b.ts","start_line":10,"limit":20}],"include_meta":false,"depth":0,"empty":"","nullable":null,"code":"if (x) {} else { return a}{b; }","nested":{"k":[1,{"m":true}]}}}';

  const info = containsJSONFunctionCalls(makeMockBlock(nestedCall));
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);

  const segments = splitJSONFunctionSegments(nestedCall);
  assert.equal(segments.length, 1, 'braces and }{ inside string values must never split the call');
  assert.equal(analyzeJSONSegment(segments[0]).isComplete, true);

  const params = extractJSONParameters(nestedCall);
  assert.deepEqual(params, {
    files: [
      { path: 'src/a.ts', start_line: 1, limit: 50 },
      { path: 'src/b.ts', start_line: 10, limit: 20 },
    ],
    include_meta: false,
    depth: 0,
    empty: '',
    nullable: null,
    code: 'if (x) {} else { return a}{b; }',
    nested: { k: [1, { m: true }] },
  });

  // Pretty-printed compact call with braces inside string
  const pretty = [
    'json复制代码',
    '{',
    '  "tool": "repo_patch_file",',
    '  "id": 8,',
    '  "args": {',
    '    "path": "src/app.ts",',
    '    "patch": "function f() { return 1; }"',
    '  }',
    '}',
  ].join('\n');

  const prettyInfo = containsJSONFunctionCalls(makeMockBlock(pretty, { codeText: pretty }));
  assert.equal(prettyInfo.hasFunctionCalls, true);
  assert.equal(prettyInfo.isComplete, true);
  assert.equal(prettyInfo.invokeName, 'repo_patch_file');
  const prettySegs = splitJSONFunctionSegments(pretty);
  assert.equal(prettySegs.length, 1);
  assert.deepEqual(extractJSONParameters(prettySegs[0]), {
    path: 'src/app.ts',
    patch: 'function f() { return 1; }',
  });

  // Concatenated multiple compact calls on one line without newline
  const concat =
    'jsonCopy code{"tool":"repo_read_file","id":1,"args":{"path":"a.ts"}}{"tool":"repo_read_file","id":2,"args":{"path":"b.ts"}}';
  const concatSegs = splitJSONFunctionSegments(concat);
  assert.equal(concatSegs.length, 2);
  assert.deepEqual(extractJSONParameters(concatSegs[0]), { path: 'a.ts' });
  assert.deepEqual(extractJSONParameters(concatSegs[1]), { path: 'b.ts' });
});

test('missing or empty args and non-tool JSON false-positive rejection work accurately', async () => {
  const {
    containsJSONFunctionCalls,
    extractJSONObjects,
    extractJSONFunctionInfo,
    extractJSONParameters,
    splitJSONFunctionSegments,
    analyzeJSONSegment,
  } = await loadParser();

  // Omitted args
  for (const sample of [
    '{"tool":"git_status","id":1}',
    '{"tool":"git_status","id":1,"args":{}}',
    '{"tool":"git_status"}',
    '{"call":"project_diagnostics","call_id":"d1","params":{}}',
  ]) {
    const info = containsJSONFunctionCalls(makeMockBlock(sample));
    assert.equal(info.hasFunctionCalls, true, `expected compact call match for ${sample}`);
    assert.equal(info.isComplete, true, `expected complete for ${sample}`);
    assert.equal(info.hasParameters, false, `expected no parameters for ${sample}`);
    assert.deepEqual(extractJSONParameters(sample), {});
    const segs = splitJSONFunctionSegments(sample);
    assert.equal(segs.length, 1);
    assert.equal(analyzeJSONSegment(segs[0]).isComplete, true);
  }

  assert.deepEqual(extractJSONFunctionInfo('{"tool":"git_status"}'), {
    functionName: 'git_status',
    callId: null,
    description: null,
  });

  // Unrelated JSON objects must NOT be treated as tool calls
  for (const nonCall of [
    '{"tool":"eslint","version":"9.0.0"}',
    '{"tool":"prettier","args":["--write","."]}',
    '{"tool":"Visual Studio Code","id":1}',
    '{"name":"demo","scripts":{"test":"node --test"}}',
  ]) {
    const info = containsJSONFunctionCalls(makeMockBlock(nonCall));
    assert.equal(info.hasFunctionCalls, false, `must not match non-call JSON: ${nonCall}`);
    assert.deepEqual(extractJSONObjects(nonCall), []);
    assert.deepEqual(splitJSONFunctionSegments(nonCall), []);
  }
});
