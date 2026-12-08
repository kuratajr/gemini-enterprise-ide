import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildEditorOpenInvocation,
  detectAndRunCliDiagnostics,
  openFileInExternalEditor,
  parseCargoShortDiagnostics,
  parseGoVetDiagnostics,
  parseNeovimContextJson,
  parseRuffDiagnostics,
  parseTscDiagnostics,
  queryNeovimContext,
} from './editorAdapters.ts';
import { HubHttpError } from './hubSecurity.ts';

function resolveExtensionRoot(): string {
  const candidates = [
    process.cwd(),
    path.join(process.cwd(), 'vscode-mcp-bridge', 'extension'),
    path.join(process.cwd(), 'vscode-extension'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc'))) {
      return dir;
    }
  }
  return process.cwd();
}

const EXT_ROOT = resolveExtensionRoot();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. parseTscDiagnostics
// ---------------------------------------------------------------------------

test('parseTscDiagnostics parses paren/pretty formats, continuation lines, Windows paths, and redacts secrets', () => {
  const sample = [
    "\x1b[31msrc/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m",
    "  The expected type comes from property 'count'.",
    'C:\\repo\\src\\util.ts(44,10): warning TS6133: token ghp_1234567890abcdefghijklmnopqrstuvwx1234 is declared but never read.',
    'src/pretty.ts:7:3 - error TS2304: Cannot find name \'Missing\'.',
    'Found 2 errors.',
  ].join('\n');

  const items = parseTscDiagnostics(sample, 'C:\\repo');
  assert.equal(items.length, 3);

  assert.deepEqual(items[0], {
    file: 'src/app.ts',
    line: 12,
    column: 5,
    severity: 'error',
    source: 'tsc',
    code: 'TS2322',
    message: "Type 'string' is not assignable to type 'number'.\nThe expected type comes from property 'count'.",
  });

  assert.equal(items[1].file, 'src/util.ts');
  assert.equal(items[1].line, 44);
  assert.equal(items[1].column, 10);
  assert.equal(items[1].severity, 'warning');
  assert.equal(items[1].code, 'TS6133');
  assert.ok(!items[1].message.includes('ghp_1234567890'), 'secret must be redacted');

  assert.equal(items[2].file, 'src/pretty.ts');
  assert.equal(items[2].line, 7);
  assert.equal(items[2].column, 3);
  assert.equal(items[2].code, 'TS2304');
});

// ---------------------------------------------------------------------------
// 2. parseRuffDiagnostics
// ---------------------------------------------------------------------------

test('parseRuffDiagnostics parses concise ruff lines and syntax errors', () => {
  const sample = [
    'app/main.py:12:5: F401 [*] `os` imported but unused',
    '/work/proj/pkg/helpers.py:88:1: W291 trailing whitespace',
    'app/broken.py:3:9: SyntaxError: Expected an expression',
    'Found 3 errors.',
  ].join('\n');

  const items = parseRuffDiagnostics(sample, '/work/proj');
  assert.equal(items.length, 3);

  assert.deepEqual(items[0], {
    file: 'app/main.py',
    line: 12,
    column: 5,
    severity: 'error',
    source: 'ruff',
    code: 'F401',
    message: '[*] `os` imported but unused',
  });

  assert.equal(items[1].file, 'pkg/helpers.py');
  assert.equal(items[1].severity, 'warning');
  assert.equal(items[1].code, 'W291');

  assert.equal(items[2].file, 'app/broken.py');
  assert.equal(items[2].severity, 'error');
  assert.equal(items[2].code, 'SyntaxError');
});

// ---------------------------------------------------------------------------
// 3. parseGoVetDiagnostics
// ---------------------------------------------------------------------------

test('parseGoVetDiagnostics parses go vet output with and without column numbers', () => {
  const sample = [
    '# example.com/demo/pkg',
    './pkg/a.go:12:5: fmt.Printf format %d has arg s of wrong type string',
    'pkg/b.go:27: unreachable code',
    './pkg/c.go:9:2: undefined: missingVar',
  ].join('\n');

  const items = parseGoVetDiagnostics(sample, '/work/demo');
  assert.equal(items.length, 3);

  assert.deepEqual(items[0], {
    file: 'pkg/a.go',
    line: 12,
    column: 5,
    severity: 'warning',
    source: 'go-vet',
    message: 'fmt.Printf format %d has arg s of wrong type string',
  });

  assert.equal(items[1].file, 'pkg/b.go');
  assert.equal(items[1].line, 27);
  assert.equal(items[1].column, 1);
  assert.equal(items[1].severity, 'warning');

  assert.equal(items[2].file, 'pkg/c.go');
  assert.equal(items[2].severity, 'error');
});

// ---------------------------------------------------------------------------
// 4. parseCargoShortDiagnostics
// ---------------------------------------------------------------------------

test('parseCargoShortDiagnostics parses short cargo check errors, warnings, notes, and helps', () => {
  const sample = [
    'src/main.rs:12:5: error[E0308]: mismatched types',
    'src/lib.rs:4:1: warning: unused variable: `x`',
    'src/lib.rs:4:1: help: if this is intentional, prefix it with an underscore: `_x`',
    'src/lib.rs:10:9: note: required by a bound here',
    'error: aborting due to 1 previous error',
  ].join('\n');

  const items = parseCargoShortDiagnostics(sample, '/work/crate');
  assert.equal(items.length, 4);

  assert.deepEqual(items[0], {
    file: 'src/main.rs',
    line: 12,
    column: 5,
    severity: 'error',
    source: 'cargo',
    code: 'E0308',
    message: 'mismatched types',
  });

  assert.equal(items[1].severity, 'warning');
  assert.equal('code' in items[1], false);
  assert.equal(items[2].severity, 'hint');
  assert.equal(items[3].severity, 'info');
});

// ---------------------------------------------------------------------------
// 5. buildEditorOpenInvocation across all supported editors
// ---------------------------------------------------------------------------

test('buildEditorOpenInvocation builds exact CLI args for every SupportedEditor and returns null for none', () => {
  const file = '/repo/src/index.ts';

  assert.deepEqual(buildEditorOpenInvocation('vscode', file, 42, 7), {
    editor: 'vscode',
    command: 'code',
    args: ['-g', '/repo/src/index.ts:42:7'],
  });

  assert.deepEqual(buildEditorOpenInvocation('cursor', file, 10), {
    editor: 'cursor',
    command: 'cursor',
    args: ['-g', '/repo/src/index.ts:10'],
  });

  assert.deepEqual(buildEditorOpenInvocation('nvim', file, 15, 2, '/tmp/nvim.sock'), {
    editor: 'nvim',
    command: 'nvim',
    args: ['--server', '/tmp/nvim.sock', '--remote-silent', '+15', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('nvim', file, 15), {
    editor: 'nvim',
    command: 'nvim',
    args: ['+15', '--', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('vim', file, 9), {
    editor: 'vim',
    command: 'vim',
    args: ['+9', '--', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('idea', file, 20), {
    editor: 'idea',
    command: 'idea',
    args: ['--line', '20', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('webstorm', file, 20, 4), {
    editor: 'webstorm',
    command: 'webstorm',
    args: ['--line', '20', '--column', '4', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('pycharm', file, 3), {
    editor: 'pycharm',
    command: 'pycharm',
    args: ['--line', '3', '/repo/src/index.ts'],
  });

  assert.deepEqual(buildEditorOpenInvocation('zed', file, 8, 3), {
    editor: 'zed',
    command: 'zed',
    args: ['/repo/src/index.ts:8:3'],
  });

  assert.deepEqual(buildEditorOpenInvocation('subl', file, 5, 1), {
    editor: 'subl',
    command: 'subl',
    args: ['/repo/src/index.ts:5:1'],
  });

  assert.equal(buildEditorOpenInvocation('none', file, 1, 1), null);

  // auto resolves to nvim when a valid socket is passed, else vscode
  assert.equal(buildEditorOpenInvocation('auto', file, 5, undefined, '/tmp/nv.sock')?.editor, 'nvim');
  assert.equal(buildEditorOpenInvocation('auto', file, 5)?.editor, 'vscode');

  // Control characters and bad nvim sockets are rejected
  assert.throws(
    () => buildEditorOpenInvocation('vscode', '/repo/bad\0file.ts'),
    (err: unknown) => err instanceof HubHttpError && err.statusCode === 400,
  );
  assert.throws(
    () => buildEditorOpenInvocation('nvim', file, 1, 1, '--evil-flag'),
    (err: unknown) => err instanceof HubHttpError && err.statusCode === 400,
  );
});

// ---------------------------------------------------------------------------
// 6. queryNeovimContext validation & parseNeovimContextJson
// ---------------------------------------------------------------------------

test('queryNeovimContext validates socket paths strictly and never throws', async () => {
  const emptyRes = await queryNeovimContext('');
  assert.equal(emptyRes.ok, false);
  assert.ok(emptyRes.error);

  const nulRes = await queryNeovimContext('/tmp/nv\0.sock');
  assert.equal(nulRes.ok, false);
  assert.match(nulRes.error || '', /control characters/i);

  const dashRes = await queryNeovimContext('--remote-expr=evil');
  assert.equal(dashRes.ok, false);
  assert.match(dashRes.error || '', /must not start with "-"/i);

  const missingRes = await queryNeovimContext(path.join(os.tmpdir(), 'nonexistent-nvim-socket-999999.sock'));
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.error || '', /does not exist/i);
});

test('parseNeovimContextJson maps Neovim RPC JSON diagnostics and redacts secrets', () => {
  const payload = JSON.stringify({
    activeFile: '/repo/src/index.ts',
    cursorLine: 33,
    openBuffers: ['/repo/src/index.ts', '/repo/README.md'],
    diagnostics: [
      {
        file: '/repo/src/index.ts',
        line: 12,
        column: 4,
        severity: 1,
        source: 'tsserver',
        code: 'TS2322',
        message: 'Leaked ghp_1234567890abcdefghijklmnopqrstuvwx1234 in type',
      },
      {
        file: '/repo/src/index.ts',
        line: 20,
        column: 1,
        severity: 4,
        source: 'eslint',
        message: 'Unused helper',
      },
    ],
  });

  const parsed = parseNeovimContextJson(payload, '/tmp/nvim.sock');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.activeFile, '/repo/src/index.ts');
  assert.equal(parsed.cursorLine, 33);
  assert.deepEqual(parsed.openBuffers, ['/repo/src/index.ts', '/repo/README.md']);
  assert.equal(parsed.diagnostics.length, 2);
  assert.equal(parsed.diagnostics[0].severity, 'error');
  assert.equal(parsed.diagnostics[0].code, 'TS2322');
  assert.ok(!parsed.diagnostics[0].message.includes('ghp_1234567890'));
  assert.equal(parsed.diagnostics[1].severity, 'hint');

  const errPayload = parseNeovimContextJson(JSON.stringify({ error: 'boom' }), '/tmp/nvim.sock');
  assert.equal(errPayload.ok, false);
  assert.equal(errPayload.error, 'boom');
});

// ---------------------------------------------------------------------------
// 7. openFileInExternalEditor safe handling ('none', vim/nvim without socket, missing CLI)
// ---------------------------------------------------------------------------

test('openFileInExternalEditor handles none, TUI without socket, and missing binary safely', async () => {
  const sampleFile = path.join(EXT_ROOT, 'package.json');

  const noneRes = await openFileInExternalEditor(sampleFile, { editor: 'none', line: 5 });
  assert.equal(noneRes.ok, true);
  assert.equal(noneRes.editor, 'none');
  assert.equal(noneRes.opened, false);
  assert.equal(noneRes.line, 5);

  const vimRes = await openFileInExternalEditor(sampleFile, { editor: 'vim', line: 2 });
  assert.equal(vimRes.ok, false);
  assert.equal(vimRes.opened, false);
  assert.match(vimRes.message, /nvimSocket/i);

  const nvimNoSock = await openFileInExternalEditor(sampleFile, { editor: 'nvim' });
  assert.equal(nvimNoSock.ok, false);
  assert.equal(nvimNoSock.opened, false);

  // With isolated empty PATH, missing editor CLI returns graceful ok: false without throwing
  const origPath = process.env.PATH;
  const origPathWin = process.env.Path;
  const emptyBinDir = makeTempDir('ge-empty-path-');
  try {
    process.env.PATH = emptyBinDir;
    if (origPathWin !== undefined) process.env.Path = emptyBinDir;
    const missing = await openFileInExternalEditor(sampleFile, { editor: 'zed', line: 1 });
    assert.equal(missing.ok, false);
    assert.equal(missing.opened, false);
    assert.match(missing.message, /not found on PATH/i);
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    if (origPathWin === undefined) delete process.env.Path;
    else process.env.Path = origPathWin;
    fs.rmSync(emptyBinDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Live detectAndRunCliDiagnostics (empty dir, missing dir, real temp TS project)
// ---------------------------------------------------------------------------

test('detectAndRunCliDiagnostics handles empty/missing directories and runs real tsc diagnostics on a temp TS project', async t => {
  const emptyDir = makeTempDir('ge-diag-empty-');
  const tsDir = makeTempDir('ge-diag-ts-');
  t.after(() => {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(tsDir, { recursive: true, force: true });
  });

  // Missing directory
  const missingRes = await detectAndRunCliDiagnostics(path.join(emptyDir, 'does-not-exist'));
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.runner, 'none');

  // Empty directory with no manifest
  const emptyRes = await detectAndRunCliDiagnostics(emptyDir);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.runner, 'none');
  assert.deepEqual(emptyRes.diagnostics, []);
  assert.ok(emptyRes.note);

  // Real TypeScript project with 2 deliberate TS2322 errors using local node_modules/typescript/bin/tsc shim
  const realTscJs = path.join(EXT_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  assert.ok(fs.existsSync(realTscJs), 'extension node_modules/typescript/bin/tsc must exist');

  fs.mkdirSync(path.join(tsDir, 'node_modules', 'typescript', 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(tsDir, 'node_modules', 'typescript', 'bin', 'tsc'),
    `require(${JSON.stringify(realTscJs)});\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(tsDir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2022' }, include: ['src'] }, null, 2),
    'utf8',
  );
  fs.mkdirSync(path.join(tsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tsDir, 'src', 'broken.ts'),
    'export const a: number = "not-a-number";\nexport const b: boolean = 123;\n',
    'utf8',
  );

  const diagRes = await detectAndRunCliDiagnostics(tsDir, { tool: 'auto', timeoutMs: 15_000 });
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.runner, 'tsc');
  assert.equal(diagRes.totalCount, 2);
  assert.equal(diagRes.truncated, false);
  assert.equal(diagRes.diagnostics.length, 2);
  assert.equal(diagRes.diagnostics[0].file, 'src/broken.ts');
  assert.equal(diagRes.diagnostics[0].line, 1);
  assert.equal(diagRes.diagnostics[0].code, 'TS2322');
  assert.equal(diagRes.diagnostics[0].severity, 'error');
  assert.equal(diagRes.diagnostics[1].line, 2);
  assert.equal(diagRes.diagnostics[1].code, 'TS2322');

  // Verify maxItems truncation works accurately
  const capped = await detectAndRunCliDiagnostics(tsDir, { tool: 'tsc', maxItems: 1, timeoutMs: 15_000 });
  assert.equal(capped.ok, true);
  assert.equal(capped.totalCount, 2);
  assert.equal(capped.truncated, true);
  assert.equal(capped.diagnostics.length, 1);
});
