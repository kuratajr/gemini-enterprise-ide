import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execProcessBounded } from './hubExecAndJobs.ts';
import { HubHttpError, buildSafeSubprocessEnv, redactSecrets } from './hubSecurity.ts';

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

export type SupportedEditor =
  | 'auto'
  | 'vscode'
  | 'cursor'
  | 'nvim'
  | 'vim'
  | 'idea'
  | 'webstorm'
  | 'pycharm'
  | 'zed'
  | 'subl'
  | 'none';

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface UnifiedDiagnosticItem {
  file: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  source: string;
  code?: string;
  message: string;
}

export interface ProjectDiagnosticsResult {
  ok: boolean;
  cwd: string;
  runner: string;
  totalCount: number;
  truncated: boolean;
  durationMs: number;
  diagnostics: UnifiedDiagnosticItem[];
  note?: string;
}

export interface NeovimContextResult {
  ok: boolean;
  socket: string;
  activeFile: string | null;
  cursorLine: number | null;
  openBuffers: string[];
  diagnostics: UnifiedDiagnosticItem[];
  error?: string;
}

export interface EditorOpenInvocation {
  editor: string;
  command: string;
  args: string[];
}

export interface ExternalEditorOpenResult {
  ok: boolean;
  editor: string;
  opened: boolean;
  path: string;
  line?: number;
  message: string;
}

const MIN_DIAG_TIMEOUT_MS = 3_000;
const MAX_DIAG_TIMEOUT_MS = 30_000;
const DEFAULT_DIAG_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_DIAG_ITEMS = 100;
const MAX_DIAG_ITEMS_CAP = 500;
const MAX_MESSAGE_CHARS = 1_024;
const MAX_SOCKET_PATH_LEN = 512;
const NVIM_RPC_TIMEOUT_MS = 5_000;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Metacharacters that can trigger injection or env expansion in Windows cmd.exe
const CMD_SHIM_UNSAFE_RE = /[\r\n\0"&|<>^%!]/;
// Windows named pipe path for Neovim RPC server (e.g. \\.\pipe\nvim-1234-0)
const WIN_NAMED_PIPE_RE = /^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/;

// eslint-disable-next-line no-control-regex
const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()#%*+\-./][0-9A-Za-z@]|[0-9;<=>?@A-Z\\^_`a-z|~-])/g;

const AUTO_EDITOR_PROBE_ORDER: ReadonlyArray<Exclude<SupportedEditor, 'auto' | 'none'>> = [
  'vscode',
  'cursor',
  'zed',
  'subl',
  'idea',
  'webstorm',
  'pycharm',
];

const EDITOR_BINARY_MAP: Record<Exclude<SupportedEditor, 'auto' | 'none'>, string> = {
  vscode: 'code',
  cursor: 'cursor',
  nvim: 'nvim',
  vim: 'vim',
  idea: 'idea',
  webstorm: 'webstorm',
  pycharm: 'pycharm',
  zed: 'zed',
  subl: 'subl',
};

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function stripBasicAnsi(input: string): string {
  if (!input) return '';
  return input.replace(ANSI_STRIP_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function sanitizeMessage(raw: string): string {
  const cleaned = redactSecrets(raw.trim()).text;
  if (cleaned.length <= MAX_MESSAGE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_MESSAGE_CHARS - 3)}...`;
}

function normalizeDiagnosticFile(rawFile: string, cwd: string): string {
  let file = rawFile.trim();
  if (!file) return file;

  // Handle POSIX or Windows absolute paths that live inside cwd
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(file);
  const isPosixAbs = file.startsWith('/');
  if (cwd && (isWinAbs || isPosixAbs)) {
    const cwdPosix = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const filePosix = file.replace(/\\/g, '/');
    const compareFile = isWinAbs ? filePosix.toLowerCase() : filePosix;
    const compareCwd = isWinAbs ? cwdPosix.toLowerCase() : cwdPosix;
    if (compareFile.startsWith(`${compareCwd}/`)) {
      file = filePosix.slice(cwdPosix.length + 1);
    } else {
      file = filePosix;
    }
  } else {
    file = file.replace(/\\/g, '/');
  }

  while (file.startsWith('./')) {
    file = file.slice(2);
  }
  return file;
}

function normPathCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getPathValue(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === 'string') return env.PATH;
  if (typeof env.Path === 'string') return env.Path;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && typeof env[key] === 'string') {
      return env[key] as string;
    }
  }
  return '';
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an executable strictly from PATH (never from the untrusted CWD).
 */
function resolveBinaryOnPath(
  binaryName: string,
  excludeCwd: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathStr = getPathValue(env);
  if (!pathStr) return null;

  const excluded = excludeCwd ? normPathCompare(excludeCwd) : null;
  const dirs = pathStr.split(path.delimiter);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map(e => e.trim())
          .filter(Boolean)
      : [''];

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (excluded && normPathCompare(dir) === excluded) continue;

    if (process.platform === 'win32') {
      const hasExt = /\.[A-Za-z0-9]+$/.test(binaryName);
      if (hasExt) {
        const direct = path.join(dir, binaryName);
        if (isExecutableFile(direct)) return direct;
      } else {
        for (const ext of exts) {
          const candidate = path.join(dir, `${binaryName}${ext.toLowerCase()}`);
          if (isExecutableFile(candidate)) return candidate;
          const upper = path.join(dir, `${binaryName}${ext.toUpperCase()}`);
          if (upper !== candidate && isExecutableFile(upper)) return upper;
        }
      }
    } else {
      const candidate = path.join(dir, binaryName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return null;
}

function validateFilePathBasic(filePath: string): string {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new HubHttpError(400, 'filePath must be a non-empty string', 'invalid_path');
  }
  if (CONTROL_CHAR_RE.test(filePath)) {
    throw new HubHttpError(400, 'filePath contains forbidden control characters', 'invalid_path');
  }
  return filePath;
}

function normalizePositiveInt(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.trunc(value);
  return n >= 1 ? n : undefined;
}

function validateNvimSocketSyntax(socketPath: string): { valid: boolean; reason?: string } {
  if (typeof socketPath !== 'string' || socketPath.trim().length === 0) {
    return { valid: false, reason: 'Neovim socket path must be a non-empty string' };
  }
  if (socketPath.length > MAX_SOCKET_PATH_LEN) {
    return { valid: false, reason: `Neovim socket path exceeds ${MAX_SOCKET_PATH_LEN} characters` };
  }
  if (CONTROL_CHAR_RE.test(socketPath)) {
    return { valid: false, reason: 'Neovim socket path contains forbidden control characters' };
  }
  const trimmed = socketPath.trim();
  if (trimmed.startsWith('-')) {
    return { valid: false, reason: 'Neovim socket path must not start with "-"' };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Pure CLI Diagnostic Parsers
// ---------------------------------------------------------------------------

// path/file.ts(12,5): error TS2322: ...
const TSC_PAREN_RE = /^(.+?)\((\d+),(\d+)\):\s*(error|warning|message)\s+(TS\d+):\s*(.+)$/;
// path/file.ts:12:5 - error TS2322: ... (pretty output fallback)
const TSC_COLON_RE = /^(.+?):(\d+):(\d+)\s*-\s*(error|warning|message)\s+(TS\d+):\s*(.+)$/;

export function parseTscDiagnostics(output: string, cwd: string): UnifiedDiagnosticItem[] {
  if (typeof output !== 'string' || output.length === 0) return [];
  const lines = stripBasicAnsi(output).split('\n');
  const items: UnifiedDiagnosticItem[] = [];

  for (const rawLine of lines) {
    const match = TSC_PAREN_RE.exec(rawLine) ?? TSC_COLON_RE.exec(rawLine);
    if (match) {
      const rawSeverity = match[4].toLowerCase();
      const severity: DiagnosticSeverity =
        rawSeverity === 'error' ? 'error' : rawSeverity === 'warning' ? 'warning' : 'info';
      items.push({
        file: normalizeDiagnosticFile(match[1], cwd),
        line: Number.parseInt(match[2], 10),
        column: Number.parseInt(match[3], 10),
        severity,
        source: 'tsc',
        code: match[5],
        message: sanitizeMessage(match[6]),
      });
      continue;
    }

    // Append indented TypeScript continuation lines (e.g. "  Type 'X' is not assignable...")
    if (items.length > 0 && /^ {2,}\S/.test(rawLine)) {
      const prev = items[items.length - 1];
      const extra = sanitizeMessage(rawLine);
      if (extra && prev.message.length + extra.length + 2 <= MAX_MESSAGE_CHARS) {
        prev.message = `${prev.message}\n${extra}`;
      }
    }
  }

  return items;
}

// file.py:12:5: F401 [*] `os` imported but unused
// file.py:12:5: SyntaxError: Expected an expression
const RUFF_LINE_RE = /^(.+?):(\d+):(\d+):\s+([A-Z]{1,6}\d{1,5}|[A-Za-z]+Error):?\s+(.+)$/;

function classifyRuffSeverity(code: string): DiagnosticSeverity {
  if (code.endsWith('Error')) return 'error';
  if (/^(?:E|F|B|S)\d/.test(code)) return 'error';
  return 'warning';
}

export function parseRuffDiagnostics(output: string, cwd: string): UnifiedDiagnosticItem[] {
  if (typeof output !== 'string' || output.length === 0) return [];
  const lines = stripBasicAnsi(output).split('\n');
  const items: UnifiedDiagnosticItem[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = RUFF_LINE_RE.exec(trimmed);
    if (!match) continue;
    const code = match[4];
    items.push({
      file: normalizeDiagnosticFile(match[1], cwd),
      line: Number.parseInt(match[2], 10),
      column: Number.parseInt(match[3], 10),
      severity: classifyRuffSeverity(code),
      source: 'ruff',
      code,
      message: sanitizeMessage(match[5]),
    });
  }

  return items;
}

// ./pkg/a.go:12:5: fmt.Printf format %d has arg s of wrong type string
// ./pkg/a.go:12: unreachable code
const GO_VET_LINE_RE = /^(.+?\.go):(\d+)(?::(\d+))?:\s*(.+)$/;
const GO_COMPILE_ERROR_RE = /\b(?:syntax error|undefined:|cannot\s+|redeclared|expected\s+|not enough arguments|too many arguments)/i;

export function parseGoVetDiagnostics(output: string, cwd: string): UnifiedDiagnosticItem[] {
  if (typeof output !== 'string' || output.length === 0) return [];
  const lines = stripBasicAnsi(output).split('\n');
  const items: UnifiedDiagnosticItem[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = GO_VET_LINE_RE.exec(trimmed);
    if (!match) continue;
    const msg = sanitizeMessage(match[4]);
    const severity: DiagnosticSeverity = GO_COMPILE_ERROR_RE.test(msg) ? 'error' : 'warning';
    items.push({
      file: normalizeDiagnosticFile(match[1], cwd),
      line: Number.parseInt(match[2], 10),
      column: match[3] ? Number.parseInt(match[3], 10) : 1,
      severity,
      source: 'go-vet',
      message: msg,
    });
  }

  return items;
}

// src/main.rs:12:5: error[E0308]: mismatched types
// src/lib.rs:4:1: warning: unused variable: `x`
const CARGO_SHORT_RE = /^(.+?):(\d+):(\d+):\s*(error|warning|note|help)(?:\[([^\]]+)\])?:\s*(.+)$/;

export function parseCargoShortDiagnostics(output: string, cwd: string): UnifiedDiagnosticItem[] {
  if (typeof output !== 'string' || output.length === 0) return [];
  const lines = stripBasicAnsi(output).split('\n');
  const items: UnifiedDiagnosticItem[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = CARGO_SHORT_RE.exec(trimmed);
    if (!match) continue;
    const rawLevel = match[4].toLowerCase();
    const severity: DiagnosticSeverity =
      rawLevel === 'error'
        ? 'error'
        : rawLevel === 'warning'
          ? 'warning'
          : rawLevel === 'note'
            ? 'info'
            : 'hint';
    const item: UnifiedDiagnosticItem = {
      file: normalizeDiagnosticFile(match[1], cwd),
      line: Number.parseInt(match[2], 10),
      column: Number.parseInt(match[3], 10),
      severity,
      source: 'cargo',
      message: sanitizeMessage(match[6]),
    };
    if (match[5]) {
      item.code = match[5];
    }
    items.push(item);
  }

  return items;
}

// ---------------------------------------------------------------------------
// Project Auto-Detection & Bounded CLI Diagnostics Runner
// ---------------------------------------------------------------------------

type CliDiagTool = 'tsc' | 'ruff' | 'go' | 'cargo';

function detectProjectDiagnosticTool(cwd: string): CliDiagTool | null {
  if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) return 'tsc';
  if (
    fs.existsSync(path.join(cwd, 'pyproject.toml')) ||
    fs.existsSync(path.join(cwd, 'ruff.toml')) ||
    fs.existsSync(path.join(cwd, '.ruff.toml'))
  ) {
    return 'ruff';
  }
  if (fs.existsSync(path.join(cwd, 'go.mod'))) return 'go';
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) return 'cargo';
  return null;
}

function resolveDiagCommand(
  tool: CliDiagTool,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } | null {
  switch (tool) {
    case 'tsc': {
      // 1. Prefer local TypeScript JS entry run directly via current Node runtime (avoids .cmd shim quoting)
      const localTscJs = path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc');
      if (fs.existsSync(localTscJs)) {
        try {
          if (fs.statSync(localTscJs).isFile()) {
            return { command: process.execPath, args: [localTscJs, '--noEmit', '--pretty', 'false'] };
          }
        } catch {
          // fall through
        }
      }
      // 2. Fallback to local node_modules/.bin/tsc(.cmd)
      const localBinName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
      const localBin = path.join(cwd, 'node_modules', '.bin', localBinName);
      if (isExecutableFile(localBin)) {
        return { command: localBin, args: ['--noEmit', '--pretty', 'false'] };
      }
      // 3. Fallback to tsc on PATH
      const globalTsc = resolveBinaryOnPath('tsc', cwd, env);
      if (globalTsc) {
        return { command: globalTsc, args: ['--noEmit', '--pretty', 'false'] };
      }
      return null;
    }
    case 'ruff': {
      const bin = resolveBinaryOnPath('ruff', cwd, env);
      return bin ? { command: bin, args: ['check', '--output-format', 'concise', '--no-fix'] } : null;
    }
    case 'go': {
      const bin = resolveBinaryOnPath('go', cwd, env);
      return bin ? { command: bin, args: ['vet', './...'] } : null;
    }
    case 'cargo': {
      const bin = resolveBinaryOnPath('cargo', cwd, env);
      return bin ? { command: bin, args: ['check', '--message-format=short', '--color=never'] } : null;
    }
  }
}

function parseOutputForTool(tool: CliDiagTool, combinedOutput: string, cwd: string): UnifiedDiagnosticItem[] {
  switch (tool) {
    case 'tsc':
      return parseTscDiagnostics(combinedOutput, cwd);
    case 'ruff':
      return parseRuffDiagnostics(combinedOutput, cwd);
    case 'go':
      return parseGoVetDiagnostics(combinedOutput, cwd);
    case 'cargo':
      return parseCargoShortDiagnostics(combinedOutput, cwd);
  }
}

export async function detectAndRunCliDiagnostics(
  cwd: string,
  opts: { tool?: 'auto' | 'tsc' | 'ruff' | 'go' | 'cargo'; maxItems?: number; timeoutMs?: number } = {},
): Promise<ProjectDiagnosticsResult> {
  const startMs = Date.now();
  const maxItems = clampInt(opts.maxItems, DEFAULT_MAX_DIAG_ITEMS, 1, MAX_DIAG_ITEMS_CAP);
  const timeoutMs = clampInt(opts.timeoutMs, DEFAULT_DIAG_TIMEOUT_MS, MIN_DIAG_TIMEOUT_MS, MAX_DIAG_TIMEOUT_MS);

  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    return {
      ok: false,
      cwd: String(cwd ?? ''),
      runner: 'none',
      totalCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: [],
      note: 'cwd must be a non-empty directory path.',
    };
  }

  let isDir = false;
  try {
    isDir = fs.statSync(cwd).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      ok: false,
      cwd,
      runner: 'none',
      totalCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: [],
      note: `Directory does not exist: ${cwd}`,
    };
  }

  const requestedTool = opts.tool ?? 'auto';
  const resolvedTool: CliDiagTool | null =
    requestedTool === 'auto' ? detectProjectDiagnosticTool(cwd) : requestedTool;

  if (!resolvedTool) {
    return {
      ok: true,
      cwd,
      runner: 'none',
      totalCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: [],
      note: 'No supported project manifest detected (tsconfig.json, pyproject.toml/ruff.toml, go.mod, or Cargo.toml).',
    };
  }

  const safeEnv = buildSafeSubprocessEnv();
  const resolvedCmd = resolveDiagCommand(resolvedTool, cwd, safeEnv);
  if (!resolvedCmd) {
    return {
      ok: true,
      cwd,
      runner: 'none',
      totalCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: [],
      note: `Diagnostics runner "${resolvedTool}" is not installed or not available on PATH.`,
    };
  }

  try {
    const execRes = await execProcessBounded(resolvedCmd.command, resolvedCmd.args, {
      cwd,
      env: safeEnv,
      timeoutMs,
    });
    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    const parsed = parseOutputForTool(resolvedTool, combined, cwd);
    const sliced = parsed.slice(0, maxItems);
    const truncated = parsed.length > maxItems || execRes.truncated || execRes.timedOut;

    let note: string | undefined;
    if (execRes.timedOut) {
      note = `${resolvedTool} timed out after ${timeoutMs}ms.`;
    } else if (parsed.length === 0 && execRes.exitCode !== 0 && execRes.exitCode !== null) {
      const detail = sanitizeMessage((execRes.stderr || execRes.stdout).trim()).slice(0, 300);
      note = detail
        ? `${resolvedTool} exited with code ${execRes.exitCode}: ${detail}`
        : `${resolvedTool} exited with code ${execRes.exitCode} without parseable diagnostics.`;
    }

    return {
      ok: true,
      cwd,
      runner: resolvedTool,
      totalCount: parsed.length,
      truncated,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: sliced,
      ...(note ? { note } : {}),
    };
  } catch (err: unknown) {
    const msg = sanitizeMessage(err instanceof Error ? err.message : String(err));
    return {
      ok: true,
      cwd,
      runner: 'none',
      totalCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startMs),
      diagnostics: [],
      note: `Failed to execute "${resolvedTool}": ${msg}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Neovim RPC Context & Diagnostics Query
// ---------------------------------------------------------------------------

const NVIM_CONTEXT_EXPR =
  "luaeval('(function() local ok, res = pcall(function() local bufs = {}; for _, b in ipairs(vim.api.nvim_list_bufs()) do if vim.api.nvim_buf_is_loaded(b) then local n = vim.api.nvim_buf_get_name(b); if n ~= \"\" then table.insert(bufs, n) end end end; local diags = {}; for _, d in ipairs(vim.diagnostic.get(nil)) do local bname = vim.api.nvim_buf_get_name(d.bufnr); table.insert(diags, { file = bname, line = (d.lnum or 0) + 1, column = (d.col or 0) + 1, severity = d.severity or 1, source = d.source or \"nvim\", code = d.code and tostring(d.code) or nil, message = d.message or \"\" }) end; local cur = vim.api.nvim_win_get_cursor(0); return { activeFile = vim.api.nvim_buf_get_name(0), cursorLine = cur[1], openBuffers = bufs, diagnostics = diags } end); if not ok then return vim.fn.json_encode({ error = tostring(res) }) end; return vim.fn.json_encode(res) end)()')";

function mapNvimSeverity(raw: unknown): DiagnosticSeverity {
  if (typeof raw === 'number') {
    switch (raw) {
      case 1:
        return 'error';
      case 2:
        return 'warning';
      case 3:
        return 'info';
      case 4:
        return 'hint';
      default:
        return 'warning';
    }
  }
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (lower.startsWith('err')) return 'error';
    if (lower.startsWith('warn')) return 'warning';
    if (lower.startsWith('info')) return 'info';
    if (lower.startsWith('hint')) return 'hint';
  }
  return 'warning';
}

export function parseNeovimContextJson(rawOutput: string, socketPath: string): NeovimContextResult {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return {
      ok: false,
      socket: socketPath,
      activeFile: null,
      cursorLine: null,
      openBuffers: [],
      diagnostics: [],
      error: 'Neovim returned empty RPC response',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      socket: socketPath,
      activeFile: null,
      cursorLine: null,
      openBuffers: [],
      diagnostics: [],
      error: `Failed to parse Neovim RPC JSON: ${msg}`,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      ok: false,
      socket: socketPath,
      activeFile: null,
      cursorLine: null,
      openBuffers: [],
      diagnostics: [],
      error: 'Unexpected non-object Neovim RPC response',
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    return {
      ok: false,
      socket: socketPath,
      activeFile: null,
      cursorLine: null,
      openBuffers: [],
      diagnostics: [],
      error: sanitizeMessage(obj.error),
    };
  }

  const activeFile = typeof obj.activeFile === 'string' && obj.activeFile.length > 0 ? obj.activeFile : null;
  const cursorLine =
    typeof obj.cursorLine === 'number' && Number.isFinite(obj.cursorLine) && obj.cursorLine >= 1
      ? Math.trunc(obj.cursorLine)
      : null;
  const openBuffers = Array.isArray(obj.openBuffers)
    ? obj.openBuffers.filter((b): b is string => typeof b === 'string' && b.length > 0)
    : [];

  const diagnostics: UnifiedDiagnosticItem[] = [];
  if (Array.isArray(obj.diagnostics)) {
    for (const rawItem of obj.diagnostics) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const d = rawItem as Record<string, unknown>;
      const file = typeof d.file === 'string' ? d.file : '';
      const line = typeof d.line === 'number' && Number.isFinite(d.line) && d.line >= 1 ? Math.trunc(d.line) : 1;
      const column =
        typeof d.column === 'number' && Number.isFinite(d.column) && d.column >= 1 ? Math.trunc(d.column) : 1;
      const source = typeof d.source === 'string' && d.source.trim().length > 0 ? d.source.trim() : 'nvim';
      const message = typeof d.message === 'string' ? sanitizeMessage(d.message) : '';
      const item: UnifiedDiagnosticItem = {
        file,
        line,
        column,
        severity: mapNvimSeverity(d.severity),
        source,
        message,
      };
      if (typeof d.code === 'string' && d.code.length > 0) {
        item.code = d.code;
      } else if (typeof d.code === 'number' && Number.isFinite(d.code)) {
        item.code = String(d.code);
      }
      diagnostics.push(item);
    }
  }

  return {
    ok: true,
    socket: socketPath,
    activeFile,
    cursorLine,
    openBuffers,
    diagnostics,
  };
}

export async function queryNeovimContext(socketPath: string): Promise<NeovimContextResult> {
  const emptyFail = (error: string): NeovimContextResult => ({
    ok: false,
    socket: typeof socketPath === 'string' ? socketPath : '',
    activeFile: null,
    cursorLine: null,
    openBuffers: [],
    diagnostics: [],
    error,
  });

  const check = validateNvimSocketSyntax(socketPath);
  if (!check.valid) {
    return emptyFail(check.reason || 'Invalid Neovim socket path');
  }

  const trimmedSocket = socketPath.trim();
  const isWinPipe = process.platform === 'win32' && WIN_NAMED_PIPE_RE.test(trimmedSocket);
  if (!isWinPipe) {
    let exists = false;
    try {
      exists = fs.existsSync(trimmedSocket);
    } catch {
      exists = false;
    }
    if (!exists) {
      return emptyFail(`Neovim socket does not exist: ${trimmedSocket}`);
    }
  }

  const safeEnv = buildSafeSubprocessEnv();
  const nvimBin = resolveBinaryOnPath('nvim', null, safeEnv);
  if (!nvimBin) {
    return emptyFail('nvim executable not found on PATH');
  }

  try {
    const res = await execProcessBounded(nvimBin, ['--server', trimmedSocket, '--remote-expr', NVIM_CONTEXT_EXPR], {
      cwd: os.tmpdir(),
      env: safeEnv,
      timeoutMs: NVIM_RPC_TIMEOUT_MS,
    });
    if (res.timedOut) {
      return emptyFail(`Neovim RPC query timed out after ${NVIM_RPC_TIMEOUT_MS}ms`);
    }
    if (res.exitCode !== 0) {
      const detail = sanitizeMessage((res.stderr || res.stdout).trim()).slice(0, 300);
      return emptyFail(detail || `nvim --remote-expr exited with code ${res.exitCode}`);
    }
    return parseNeovimContextJson(res.stdout, trimmedSocket);
  } catch (err: unknown) {
    const msg = sanitizeMessage(err instanceof Error ? err.message : String(err));
    return emptyFail(`Neovim RPC query failed: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// External Editor Invocation Builder & Spawner
// ---------------------------------------------------------------------------

export function buildEditorOpenInvocation(
  editor: SupportedEditor,
  filePath: string,
  line?: number,
  column?: number,
  nvimSocket?: string,
): EditorOpenInvocation | null {
  const validPath = validateFilePathBasic(filePath);
  const ln = normalizePositiveInt(line);
  const col = normalizePositiveInt(column);

  if (editor === 'none') {
    return null;
  }

  const resolvedEditor: Exclude<SupportedEditor, 'auto' | 'none'> =
    editor === 'auto'
      ? nvimSocket && validateNvimSocketSyntax(nvimSocket).valid
        ? 'nvim'
        : 'vscode'
      : editor;

  const fileWithLocation = ln ? (col ? `${validPath}:${ln}:${col}` : `${validPath}:${ln}`) : validPath;

  switch (resolvedEditor) {
    case 'vscode':
      return { editor: 'vscode', command: 'code', args: ['-g', fileWithLocation] };
    case 'cursor':
      return { editor: 'cursor', command: 'cursor', args: ['-g', fileWithLocation] };
    case 'nvim': {
      const sock = typeof nvimSocket === 'string' ? nvimSocket.trim() : '';
      if (sock) {
        const sockCheck = validateNvimSocketSyntax(sock);
        if (!sockCheck.valid) {
          throw new HubHttpError(400, sockCheck.reason || 'Invalid nvimSocket', 'invalid_nvim_socket');
        }
        const args = ['--server', sock, '--remote-silent'];
        if (ln) args.push(`+${ln}`);
        args.push(validPath);
        return { editor: 'nvim', command: 'nvim', args };
      }
      const args: string[] = [];
      if (ln) args.push(`+${ln}`);
      args.push('--', validPath);
      return { editor: 'nvim', command: 'nvim', args };
    }
    case 'vim': {
      const args: string[] = [];
      if (ln) args.push(`+${ln}`);
      args.push('--', validPath);
      return { editor: 'vim', command: 'vim', args };
    }
    case 'idea':
    case 'webstorm':
    case 'pycharm': {
      const args: string[] = [];
      if (ln) args.push('--line', String(ln));
      if (col) args.push('--column', String(col));
      args.push(validPath);
      return { editor: resolvedEditor, command: resolvedEditor, args };
    }
    case 'zed':
      return { editor: 'zed', command: 'zed', args: [fileWithLocation] };
    case 'subl':
      return { editor: 'subl', command: 'subl', args: [fileWithLocation] };
  }
}

function detectInstalledExternalEditor(
  nvimSocket: string | undefined,
  env: NodeJS.ProcessEnv,
): Exclude<SupportedEditor, 'auto' | 'none'> | null {
  if (nvimSocket && validateNvimSocketSyntax(nvimSocket).valid && resolveBinaryOnPath('nvim', null, env)) {
    return 'nvim';
  }
  for (const candidate of AUTO_EDITOR_PROBE_ORDER) {
    if (resolveBinaryOnPath(EDITOR_BINARY_MAP[candidate], null, env)) {
      return candidate;
    }
  }
  return null;
}

function spawnDetachedSafe(
  resolvedBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    let child: childProcess.ChildProcess;
    try {
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedBin)) {
        if (CMD_SHIM_UNSAFE_RE.test(resolvedBin) || args.some(a => CMD_SHIM_UNSAFE_RE.test(a))) {
          resolve({
            ok: false,
            error: 'Refused to invoke Windows .cmd/.bat editor shim with unsafe metacharacters',
          });
          return;
        }
        const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
        const quoted = [resolvedBin, ...args].map(p => `"${p}"`).join(' ');
        child = childProcess.spawn(comspec, ['/d', '/s', '/c', `"${quoted}"`], {
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
          shell: false,
        });
      } else {
        child = childProcess.spawn(resolvedBin, args, {
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        });
      }
    } catch (err: unknown) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    let settled = false;
    const done = (result: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.ok) {
        try {
          child.unref();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const timer = setTimeout(() => done({ ok: true }), 1_500);
    child.once('error', err => done({ ok: false, error: err.message }));
    child.once('spawn', () => done({ ok: true }));
  });
}

export async function openFileInExternalEditor(
  filePath: string,
  opts: { editor: SupportedEditor; line?: number; column?: number; nvimSocket?: string },
): Promise<ExternalEditorOpenResult> {
  const validPath = validateFilePathBasic(filePath);
  const ln = normalizePositiveInt(opts.line);
  const col = normalizePositiveInt(opts.column);

  if (opts.editor === 'none') {
    return {
      ok: true,
      editor: 'none',
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message: 'External editor opening is disabled (editor = "none").',
    };
  }

  const safeEnv = buildSafeSubprocessEnv();
  const chosenEditor: Exclude<SupportedEditor, 'auto' | 'none'> | null =
    opts.editor === 'auto' ? detectInstalledExternalEditor(opts.nvimSocket, safeEnv) : opts.editor;

  if (!chosenEditor) {
    return {
      ok: false,
      editor: 'auto',
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message:
        'No supported external editor CLI found on PATH (checked code, cursor, zed, subl, idea, webstorm, pycharm, nvim).',
    };
  }

  // Terminal-based vim/nvim cannot open meaningfully in a detached headless subprocess without an RPC server socket
  if (chosenEditor === 'vim' || (chosenEditor === 'nvim' && !opts.nvimSocket?.trim())) {
    return {
      ok: false,
      editor: chosenEditor,
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message: `${chosenEditor} requires a running Neovim RPC server socket (nvimSocket) to open files remotely.`,
    };
  }

  const invocation = buildEditorOpenInvocation(chosenEditor, validPath, ln, col, opts.nvimSocket);
  if (!invocation) {
    return {
      ok: true,
      editor: 'none',
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message: 'External editor opening is disabled.',
    };
  }

  const resolvedBin = resolveBinaryOnPath(invocation.command, path.dirname(validPath), safeEnv);
  if (!resolvedBin) {
    return {
      ok: false,
      editor: invocation.editor,
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message: `Editor CLI "${invocation.command}" not found on PATH.`,
    };
  }

  // Neovim --remote-silent is a short-lived RPC call; wait for completion so we know if the server accepted it
  if (invocation.editor === 'nvim') {
    try {
      const res = await execProcessBounded(resolvedBin, invocation.args, {
        cwd: os.tmpdir(),
        env: safeEnv,
        timeoutMs: NVIM_RPC_TIMEOUT_MS,
      });
      if (res.timedOut) {
        return {
          ok: false,
          editor: 'nvim',
          opened: false,
          path: validPath,
          ...(ln !== undefined ? { line: ln } : {}),
          message: `nvim --remote-silent timed out after ${NVIM_RPC_TIMEOUT_MS}ms.`,
        };
      }
      if (res.exitCode !== 0) {
        const detail = sanitizeMessage((res.stderr || res.stdout).trim()).slice(0, 300);
        return {
          ok: false,
          editor: 'nvim',
          opened: false,
          path: validPath,
          ...(ln !== undefined ? { line: ln } : {}),
          message: detail || `nvim --remote-silent exited with code ${res.exitCode}.`,
        };
      }
      return {
        ok: true,
        editor: 'nvim',
        opened: true,
        path: validPath,
        ...(ln !== undefined ? { line: ln } : {}),
        message: `Opened in nvim${ln !== undefined ? ` at line ${ln}` : ''}.`,
      };
    } catch (err: unknown) {
      const msg = sanitizeMessage(err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        editor: 'nvim',
        opened: false,
        path: validPath,
        ...(ln !== undefined ? { line: ln } : {}),
        message: `Failed to open in nvim: ${msg}`,
      };
    }
  }

  const spawned = await spawnDetachedSafe(resolvedBin, invocation.args, safeEnv);
  if (!spawned.ok) {
    return {
      ok: false,
      editor: invocation.editor,
      opened: false,
      path: validPath,
      ...(ln !== undefined ? { line: ln } : {}),
      message: `Failed to launch ${invocation.editor}: ${sanitizeMessage(spawned.error || 'spawn failed')}`,
    };
  }

  return {
    ok: true,
    editor: invocation.editor,
    opened: true,
    path: validPath,
    ...(ln !== undefined ? { line: ln } : {}),
    message: `Opened in ${invocation.editor}${ln !== undefined ? ` at line ${ln}` : ''}.`,
  };
}
