import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  LATEST_PROTOCOL_VERSION,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import {
  McpAggregator,
  loadMergedMcpServerConfigs,
  type AggregatedServerStatus,
  type ExternalMcpServersMap,
} from './mcpAggregator.ts';
import {
  HubAuditLogger,
  HubAuthManager,
  HubHttpError,
  UndoManager,
  applyGuardedCorsHeaders,
  atomicWriteFile,
  buildSafeSubprocessEnv,
  ensureEmptyGitHooksDir,
  evaluateOriginGuard,
  getHubStateDir,
  getSafeGitPrefixArgs,
  isHardlinkedFile,
  isSensitiveWorkspacePath,
  isSymlinkOrJunction,
  readBoundedJsonBody,
  redactSecrets,
  redactToolResult,
  validateRawPathHygiene,
  type HubSecurityMetrics,
  type OriginGuardResult,
} from './hubSecurity.ts';
import {
  HubJobQueue,
  buildAllowlistedExecCommand,
  execProcessBounded,
  tryRipgrepSearch,
} from './hubExecAndJobs.ts';
import {
  TerminalSessionManager,
  type TerminalInfo,
  type TerminalShellKind,
  type TerminalSignalKind,
} from './hubTerminals.ts';
import {
  getDefaultHubConfigPath,
  readHubSharedConfig,
  type HubSharedConfig,
} from './hubConfigStore.ts';
import {
  listTmuxPanes,
  readTmuxPaneOutput,
  runInTmuxPane,
  sendTmuxInput,
} from './tmuxObserver.ts';
import {
  detectAndRunCliDiagnostics,
  openFileInExternalEditor,
  queryNeovimContext,
  type SupportedEditor,
} from './editorAdapters.ts';
import {
  HubSwarmAgentPool,
  detectInstalledCliAgents,
  type SwarmCliEngine,
  type SwarmCliPoolSummary,
  type SwarmCliRunRecord,
  type SwarmCliSpawnSpec,
  type SwarmWorktreeMergeResult,
  type SwarmWorktreeReview,
} from './hubSwarmPool.ts';
import {
  HubFastCache,
  listWorkspaceFilesFast,
  readWorkspaceFilesBatch,
  type BatchReadFileResultItem,
  type FastFileListResult,
  type HubFastCacheStats,
} from './hubFastEngine.ts';

export interface McpHubOptions {
  port: number;
  registryPath?: string;
  getAutoScanRoots: () => string[];
  getExtraMcpServers?: () => ExternalMcpServersMap;
  getExtraMcpConfigPath?: () => string;
  isShellToolEnabled?: () => boolean;
  isCliWorkersEnabled?: () => boolean;
  /** Maximum concurrent CLI swarm workers in HubSwarmAgentPool (clamped 1..10, default 6). */
  getMaxCliSwarmWorkers?: () => number;
  /** Optional CLI command resolver override for deterministic testing of HubSwarmAgentPool. */
  swarmResolveCliCommand?: (
    engine: SwarmCliEngine,
    prompt: string,
    model?: string,
  ) => { command: string; args: string[] };
  /** Read-only tools may read protected files (.env, keys, .git) only when this returns true. Writes are always blocked. */
  isSensitiveReadAllowed?: () => boolean;
  /** Require `Authorization: Bearer <token>` (or `?token=`) on /mcp, /sse, /message and /v1/bridge/info. Default false. */
  requireBearerAuth?: boolean;
  /** Enable interactive terminal tools (terminal_*). Default true. */
  isTerminalControlEnabled?: () => boolean;
  /** Restrict terminal tools to read-only inspection (terminal_list, terminal_read_output only). Default false. */
  isTerminalReadOnly?: () => boolean;
  /** Host runtime mode ('vscode' extension vs standalone 'daemon'). Default 'vscode'. */
  hostMode?: 'vscode' | 'daemon';
  /** Override path to shared ~/.gemini-enterprise-ide/config.json. */
  getSharedConfigPath?: () => string;
  /** Preferred external editor for editor_open_file / fallback open. */
  getPreferredEditor?: () => SupportedEditor;
  /** Optional Neovim RPC socket/pipe path for diagnostics & external open. */
  getNvimSocket?: () => string;
  /** Include live tmux panes in terminal_list / terminal_* tools. Default true. */
  isTmuxObserverEnabled?: () => boolean;
  onManagedTerminalOpen?: (
    info: TerminalInfo,
    writeToStdin: (data: string) => void,
    closeTerminal: () => Promise<void>,
  ) => void;
  onManagedTerminalOutput?: (terminalId: string, rawChunk: string) => void;
  onManagedTerminalExit?: (terminalId: string, exitCode: number | null) => void;
  /** Directory holding hub-token, audit logs, undo snapshots, job state and empty git hooks. Default ~/.gemini-enterprise-ide. */
  securityStateDir?: string;
  /** Persist audit JSONL and async job history to disk under securityStateDir. Default true. */
  persistSecurityState?: boolean;
  onStateChange?: (state: McpHubStatus) => void;
  log?: (msg: string) => void;
  retryIntervalMs?: number;
}

export interface McpHubJobsSummary {
  queued: number;
  running: number;
  total: number;
}

export interface McpHubTerminalsSummary {
  managed: number;
  running: number;
  total: number;
  items: Array<{
    id: string;
    kind: 'managed' | 'vscode' | 'tmux';
    name: string;
    shell: string;
    cwd: string;
    status: string;
    lastCommand: string | null;
    bufferedBytes: number;
  }>;
}

export interface McpHubStatus {
  role: 'leader' | 'standby' | 'stopped';
  port: number;
  activeSessions: number;
  lastError: string | null;
  version?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  hostMode?: 'vscode' | 'daemon';
  activeEditor?: string;
  extraServers?: AggregatedServerStatus[];
  authRequired?: boolean;
  security?: HubSecurityMetrics;
  jobs?: McpHubJobsSummary;
  terminals?: McpHubTerminalsSummary;
  swarmAgents?: SwarmCliPoolSummary;
  fastCache?: HubFastCacheStats;
  undoCount?: number;
}

export interface WorkspaceFolderEntry {
  name: string;
  path: string;
}

export interface LiveBridgeInstance {
  id: string;
  pid: number;
  port: number;
  token: string;
  folders: WorkspaceFolderEntry[];
  activeFile: string | null;
  focused: boolean;
  updatedAt: number;
}

export interface DiscoveredRepo {
  name: string;
  path: string;
  root: string;
  isGitRepo: boolean;
}

interface RegistryFile {
  version: number;
  instances: Record<string, Partial<LiveBridgeInstance>>;
}

interface SessionEntry {
  server: Server;
  transport: SSEServerTransport;
}

type ToolContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

interface ToolResult {
  [key: string]: unknown;
  isError?: boolean;
  content: ToolContentItem[];
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Thrown when a path violates the workspace security policy (hygiene, sensitive file, symlink, hardlink). */
class PathPolicyError extends Error {
  readonly statusCode = 403;
}

const HUB_SERVER_NAME = 'gemini-enterprise-ide';
const HUB_SERVER_VERSION = '0.11.0';
const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;
const MAX_JSONRPC_BATCH = 64;
const MAX_BATCH_READ_FILES = 20;
const MIN_BATCH_READ_BYTES = 4_096;
const MAX_BATCH_READ_BYTES = 512 * 1024;
const BATCH_READ_CONCURRENCY = 10;
const MAX_STREAMABLE_SESSIONS = 256;
const STREAMABLE_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PATCH_EDITS = 50;
const MAX_MOVE_ENTRIES = 5_000;
const MAX_EXEC_TOOL_TIMEOUT_SEC = 30;
const EXEC_TOOL_STREAM_BYTES = 32 * 1024;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_UNDO_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_TERMINAL_ID_RE = /^[A-Za-z0-9.%_:-]{1,128}$/;
const SAFE_SWARM_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_SWARM_MODEL_RE = /^[A-Za-z0-9._:/@-]{1,120}$/;
const MAX_SWARM_BATCH_WORKERS = 10;
const MAX_SWARM_PROMPT_CHARS = 100_000;
const ALLOWED_TERMINAL_SHELLS = new Set<string>(['auto', 'powershell', 'cmd', 'zsh', 'bash', 'sh']);
const ALLOWED_TERMINAL_SIGNALS = new Set<string>(['ctrl+c', 'ctrl+d', 'enter', 'escape']);
const SUPPORTED_EXTERNAL_EDITORS = new Set<string>([
  'auto',
  'vscode',
  'cursor',
  'nvim',
  'vim',
  'idea',
  'webstorm',
  'pycharm',
  'zed',
  'subl',
  'none',
]);
const SUPPORTED_DIAG_TOOLS = new Set<string>(['auto', 'tsc', 'ruff', 'go', 'cargo']);
const REGISTRY_CACHE_TTL_MS = 1_500;
const AUTOSCAN_CACHE_TTL_MS = 5_000;
const SEARCH_CONCURRENCY = 16;
const HUB_KEEP_ALIVE_TIMEOUT_MS = 60_000;
const HUB_HEADERS_TIMEOUT_MS = 65_000;
const BRIDGE_KEEP_ALIVE_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
});
const DEFAULT_RETRY_INTERVAL_MS = 5000;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_READ_OUTPUT_BYTES = 32 * 1024;
const MAX_READ_LINES = 400;
const DEFAULT_READ_LINES = 250;
const MAX_WRITE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_MATCHES = 100;
const MAX_LIST_ENTRIES = 500;
const MAX_EDIT_TEXT_CHARS = 1_500_000;
const MAX_SNIPPET_CHARS = 20_000;
const MAX_CMD_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
const MAX_SHELL_TIMEOUT_MS = 120_000;
const DEFAULT_CLI_TIMEOUT_MS = 120_000;
const MAX_CLI_TIMEOUT_MS = 240_000;
const ALLOWED_CLI_AGENTS = new Set(['claude', 'codex', 'gemini', 'agy']);
const SAFE_GIT_IDENT_RE = /^[a-zA-Z0-9._/-]+$/;

export function validateGitIdentifier(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: must be a non-empty string.`);
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > 120) {
    throw new Error(`Invalid ${label}: length must be between 1 and 120 characters.`);
  }
  if (!SAFE_GIT_IDENT_RE.test(value)) {
    throw new Error(`Invalid ${label} "${value}": only [a-zA-Z0-9._/-] characters are allowed.`);
  }
  if (
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('..') ||
    value.includes('//') ||
    value.endsWith('.lock') ||
    value === '.'
  ) {
    throw new Error(`Invalid ${label} "${value}": contains disallowed path/flag pattern.`);
  }
  return value;
}

function truncateUtf8Bytes(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return { text: input, truncated: false };
  }
  const suffix = '\n... [output truncated at 24 KB]';
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const sliceBuf = Buffer.from(input, 'utf8').subarray(0, budget);
  return { text: sliceBuf.toString('utf8') + suffix, truncated: true };
}

interface ExecFileCapture {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  spawnError: string | null;
}

function execFileSafe(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; maxOutputBytes?: number; env?: NodeJS.ProcessEnv },
): Promise<ExecFileCapture> {
  const maxBytes = options.maxOutputBytes ?? MAX_CMD_OUTPUT_BYTES;
  return new Promise<ExecFileCapture>(resolve => {
    childProcess.execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        ...(options.env ? { env: options.env } : {}),
      },
      (err, stdoutRaw, stderrRaw) => {
        const stdoutRes = truncateUtf8Bytes(typeof stdoutRaw === 'string' ? stdoutRaw : '', maxBytes);
        const stderrRes = truncateUtf8Bytes(typeof stderrRaw === 'string' ? stderrRaw : '', maxBytes);
        if (!err) {
          resolve({
            exitCode: 0,
            timedOut: false,
            stdout: stdoutRes.text,
            stderr: stderrRes.text,
            truncated: stdoutRes.truncated || stderrRes.truncated,
            spawnError: null,
          });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string };
        const timedOut = Boolean(execErr.killed && execErr.signal === 'SIGTERM');
        const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
        const spawnError =
          exitCode === null && !timedOut ? execErr.message || String(err) : null;
        resolve({
          exitCode,
          timedOut,
          stdout: stdoutRes.text,
          stderr: stderrRes.text || (spawnError ?? ''),
          truncated: stdoutRes.truncated || stderrRes.truncated,
          spawnError,
        });
      },
    );
  });
}

function parseGitWorktreePorcelain(stdout: string): Array<{
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
}> {
  const blocks = stdout
    .split(/\r?\n\r?\n/)
    .map(b => b.trim())
    .filter(Boolean);
  const items: Array<{
    path: string;
    head: string | null;
    branch: string | null;
    bare: boolean;
    detached: boolean;
  }> = [];

  for (const block of blocks) {
    let wtPath = '';
    let head: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let detached = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      }
    }
    if (wtPath) {
      items.push({ path: wtPath, head, branch, bare, detached });
    }
  }
  return items;
}

function resolveCliAgentCommand(
  agent: 'claude' | 'codex' | 'gemini' | 'agy',
  prompt: string,
): { command: string; args: string[] } {
  if (agent === 'claude') {
    const localClaude = path.join(
      os.homedir(),
      '.local',
      'bin',
      process.platform === 'win32' ? 'claude.exe' : 'claude',
    );
    const command = fs.existsSync(localClaude) ? localClaude : 'claude';
    return { command, args: ['-p', prompt, '--output-format', 'text'] };
  }
  if (agent === 'codex') {
    return { command: 'codex', args: ['exec', '--full-auto', prompt] };
  }
  if (agent === 'gemini') {
    return { command: 'gemini', args: ['-p', prompt] };
  }
  return { command: 'agy', args: ['-p', prompt] };
}

export const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.git',
  '.turbo',
  '.next',
  'target',
]);

export const SKIP_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.psd',
  '.pdf', '.zip', '.gz', '.tgz', '.tar', '.7z', '.rar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.pdb', '.obj', '.o', '.a', '.lib',
  '.class', '.jar', '.war', '.pyc', '.pyo', '.wasm', '.node', '.vsix',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac', '.ogg', '.webm',
  '.sqlite', '.sqlite3', '.db', '.parquet',
]);

function isPureAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function bufferContainsAsciiIgnoreCase(buf: Buffer, lowerNeedle: Uint8Array): boolean {
  const nLen = lowerNeedle.length;
  const bLen = buf.length;
  if (nLen === 0) return true;
  if (bLen < nLen) return false;
  const first = lowerNeedle[0];
  const firstUpper = first >= 97 && first <= 122 ? first - 32 : first;
  const limit = bLen - nLen;
  outer: for (let i = 0; i <= limit; i++) {
    const b0 = buf[i];
    if (b0 !== first && b0 !== firstUpper) continue;
    for (let j = 1; j < nLen; j++) {
      let bj = buf[i + j];
      if (bj >= 65 && bj <= 90) bj += 32;
      if (bj !== lowerNeedle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function loopbackHttpRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | number> = { ...headers };
    if (body !== undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body, 'utf8');
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: reqHeaders,
        agent: BRIDGE_KEEP_ALIVE_AGENT,
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk as Buffer));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function stripWinExtendedPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

export function normalizePathForCompare(p: string): string {
  let resolved = stripWinExtendedPrefix(path.resolve(p));
  const parsedRoot = path.parse(resolved).root;
  while (
    resolved.length > parsedRoot.length &&
    (resolved.endsWith('\\') || resolved.endsWith('/'))
  ) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveRealPathSafe(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  try {
    return stripWinExtendedPrefix(fs.realpathSync(absolute));
  } catch {
    const trailingSegments: string[] = [];
    let current = absolute;
    for (let guard = 0; guard < 128; guard++) {
      const parent = path.dirname(current);
      if (parent === current) {
        return stripWinExtendedPrefix(absolute);
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = stripWinExtendedPrefix(fs.realpathSync(current));
        return path.join(realParent, ...trailingSegments);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
    return stripWinExtendedPrefix(absolute);
  }
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const cand = normalizePathForCompare(candidatePath);
  const root = normalizePathForCompare(rootPath);
  if (cand === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return cand.startsWith(prefix);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function getDefaultRegistryPath(overridePath?: string): string {
  return (
    overridePath ||
    process.env.VSCODE_BRIDGE_REGISTRY ||
    path.join(os.homedir(), '.vscode-mcp-bridge', 'registry.json')
  );
}

function readRegistryFile(registryPath: string): RegistryFile {
  try {
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RegistryFile>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.instances &&
      typeof parsed.instances === 'object'
    ) {
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        instances: parsed.instances,
      };
    }
  } catch {
    // Missing or unreadable registry is expected before any window registers.
  }
  return { version: 1, instances: {} };
}

function sanitizeFolders(folders: unknown): WorkspaceFolderEntry[] {
  if (!Array.isArray(folders)) return [];
  const clean: WorkspaceFolderEntry[] = [];
  for (const item of folders) {
    if (item && typeof item === 'object' && typeof (item as WorkspaceFolderEntry).path === 'string') {
      const rawPath = (item as WorkspaceFolderEntry).path.trim();
      if (!rawPath) continue;
      const resolved = resolveRealPathSafe(rawPath);
      const rawName = (item as WorkspaceFolderEntry).name;
      clean.push({
        name: typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : path.basename(resolved),
        path: resolved,
      });
    }
  }
  return clean;
}

async function probeInstanceHealth(
  instance: LiveBridgeInstance,
  timeoutMs = 1200,
): Promise<{ alive: boolean; folders?: WorkspaceFolderEntry[] }> {
  if (
    !Number.isInteger(instance.port) ||
    instance.port < 1 ||
    instance.port > 65535 ||
    !instance.token
  ) {
    return { alive: false };
  }

  try {
    const res = await loopbackHttpRequest(
      instance.port,
      'GET',
      '/health',
      { Authorization: `Bearer ${instance.token}` },
      undefined,
      timeoutMs,
    );
    if (res.status < 200 || res.status >= 300) return { alive: false };
    let health: { ok?: boolean; folders?: unknown } | null = null;
    try {
      health = res.text ? (JSON.parse(res.text) as { ok?: boolean; folders?: unknown }) : null;
    } catch {
      health = null;
    }
    return {
      alive: Boolean(health?.ok ?? true),
      folders: Array.isArray(health?.folders) ? sanitizeFolders(health.folders) : undefined,
    };
  } catch {
    return { alive: false };
  }
}

async function loadLiveInstances(
  registryPath: string,
  probeHealth = true,
  timeoutMs = 1200,
): Promise<LiveBridgeInstance[]> {
  const registry = readRegistryFile(registryPath);
  const candidates: LiveBridgeInstance[] = [];

  for (const [key, entry] of Object.entries(registry.instances)) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : key;
    const pid = Number(entry.pid);
    const port = Number(entry.port);
    const token = typeof entry.token === 'string' ? entry.token : '';

    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) continue;
    if (!isPidAlive(pid)) continue;

    candidates.push({
      id,
      pid,
      port,
      token,
      folders: sanitizeFolders(entry.folders),
      activeFile:
        typeof entry.activeFile === 'string' && entry.activeFile.length > 0
          ? entry.activeFile
          : null,
      focused: Boolean(entry.focused),
      updatedAt: Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : 0,
    });
  }

  let live = candidates;
  if (probeHealth && candidates.length > 0) {
    const probed = await Promise.all(
      candidates.map(async inst => {
        const result = await probeInstanceHealth(inst, timeoutMs);
        if (!result.alive) return null;
        return result.folders ? { ...inst, folders: result.folders } : inst;
      }),
    );
    live = probed.filter((x): x is LiveBridgeInstance => x !== null);
  }

  live.sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return live;
}

function parseAutoScanRootsList(configured: string[]): string[] {
  const rawParts: string[] = [];
  for (const entry of configured) {
    if (typeof entry !== 'string') continue;
    for (const piece of entry.split(/[;,]/)) {
      const cleaned = piece.trim().replace(/^["']|["']$/g, '');
      if (cleaned) rawParts.push(cleaned);
    }
  }
  const envRoots = process.env.AUTO_SCAN_ROOTS;
  if (typeof envRoots === 'string' && envRoots.trim().length > 0) {
    for (const piece of envRoots.split(/[;,]/)) {
      const cleaned = piece.trim().replace(/^["']|["']$/g, '');
      if (cleaned) rawParts.push(cleaned);
    }
  }

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of rawParts) {
    try {
      const real = resolveRealPathSafe(raw);
      const stat = fs.statSync(real);
      if (!stat.isDirectory()) continue;
      const key = normalizePathForCompare(real);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(real);
    } catch {
      // Ignore missing or inaccessible roots.
    }
  }
  return roots;
}

function hasGitMarker(dirPath: string): boolean {
  try {
    fs.accessSync(path.join(dirPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

export function discoverAutoScanRepos(configuredRoots: string[]): DiscoveredRepo[] {
  const roots = parseAutoScanRootsList(configuredRoots);
  const discovered: DiscoveredRepo[] = [];
  const seen = new Set<string>();

  const addEntry = (dirPath: string, rootPath: string, isGitRepo: boolean): void => {
    const key = normalizePathForCompare(dirPath);
    if (seen.has(key)) return;
    seen.add(key);
    discovered.push({
      name: path.basename(dirPath) || dirPath,
      path: dirPath,
      root: rootPath,
      isGitRepo,
    });
  };

  for (const root of roots) {
    const rootIsGit = hasGitMarker(root);
    let rootEntries: fs.Dirent[] = [];
    try {
      rootEntries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    const rootHasFiles = rootEntries.some(e => e.isFile());
    if (rootIsGit || rootHasFiles) {
      addEntry(root, root, rootIsGit);
    }

    const queue: Array<{ dir: string; depth: number }> = [];
    for (const entry of rootEntries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      queue.push({ dir: path.join(root, entry.name), depth: 1 });
    }

    while (queue.length > 0) {
      const next = queue.shift()!;
      let realDir: string;
      try {
        realDir = resolveRealPathSafe(next.dir);
        if (!isPathInsideRoot(realDir, root)) continue;
      } catch {
        continue;
      }

      if (hasGitMarker(realDir)) {
        addEntry(realDir, root, true);
      }

      if (next.depth >= 2) continue;

      let children: fs.Dirent[] = [];
      try {
        children = fs.readdirSync(realDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory()) continue;
        if (SKIP_DIR_NAMES.has(child.name)) continue;
        queue.push({ dir: path.join(realDir, child.name), depth: next.depth + 1 });
      }
    }
  }

  return discovered;
}

function getAllowedRoots(
  liveInstances: LiveBridgeInstance[],
  autoScanRepos: DiscoveredRepo[],
  configuredRoots: string[],
): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];

  const pushRoot = (rawPath: string | undefined): void => {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return;
    const real = resolveRealPathSafe(rawPath);
    const key = normalizePathForCompare(real);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(real);
  };

  for (const inst of liveInstances) {
    for (const folder of inst.folders) {
      pushRoot(folder.path);
    }
  }
  for (const root of configuredRoots) {
    pushRoot(root);
  }
  for (const repo of autoScanRepos) {
    pushRoot(repo.path);
  }
  return roots;
}

interface WorkspaceContext {
  liveInstances: LiveBridgeInstance[];
  autoScanRepos: DiscoveredRepo[];
  configuredRoots: string[];
  allowedRoots: string[];
  rootsAlreadyCanonical?: boolean;
}

function resolveWorkspaceBaseDir(
  allowedRoots: string[],
  workspaceId: string | undefined,
  context: Partial<WorkspaceContext>,
): string {
  const liveInstances = context.liveInstances || [];
  const autoScanRepos = context.autoScanRepos || [];

  if (workspaceId) {
    const trimmed = String(workspaceId).trim();
    const trimmedLower = trimmed.toLowerCase();
    const trimmedAbsNorm = path.isAbsolute(trimmed) ? normalizePathForCompare(trimmed) : null;

    const byId = liveInstances.find(inst => inst.id === trimmed);
    if (byId && byId.folders.length > 0) {
      return resolveRealPathSafe(byId.folders[0].path);
    }

    for (const inst of liveInstances) {
      for (const f of inst.folders) {
        if (
          f.name.toLowerCase() === trimmedLower ||
          (trimmedAbsNorm !== null && normalizePathForCompare(f.path) === trimmedAbsNorm)
        ) {
          return resolveRealPathSafe(f.path);
        }
      }
    }

    for (const repo of autoScanRepos) {
      if (
        repo.name.toLowerCase() === trimmedLower ||
        (trimmedAbsNorm !== null && normalizePathForCompare(repo.path) === trimmedAbsNorm)
      ) {
        return resolveRealPathSafe(repo.path);
      }
    }

    for (const root of allowedRoots) {
      if (
        path.basename(root).toLowerCase() === trimmedLower ||
        (trimmedAbsNorm !== null && normalizePathForCompare(root) === trimmedAbsNorm)
      ) {
        return resolveRealPathSafe(root);
      }
    }

    throw new Error(
      `Unknown workspaceId "${workspaceId}". Call vscode_list_workspaces to see available workspaces.`,
    );
  }

  for (const inst of liveInstances) {
    if (inst.folders.length > 0) {
      return resolveRealPathSafe(inst.folders[0].path);
    }
  }

  if (allowedRoots.length > 0) {
    return resolveRealPathSafe(allowedRoots[0]);
  }

  throw new Error(
    'No allowed workspace roots available. Open a folder in VS Code or configure geminiIde.autoScanRoots.',
  );
}

export function resolveSafePath(
  inputPath: string,
  allowedRoots: string[],
  workspaceId?: string,
  context: Partial<WorkspaceContext> = {},
): string {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new Error('Path must be a non-empty string.');
  }
  if (inputPath.includes('\0')) {
    throw new Error('Path contains invalid null byte.');
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw new Error(
      'No allowed workspace roots available. Open a folder in VS Code or configure geminiIde.autoScanRoots.',
    );
  }

  const canonicalRoots = context.rootsAlreadyCanonical
    ? allowedRoots
    : allowedRoots.map(r => resolveRealPathSafe(r));
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(resolveWorkspaceBaseDir(canonicalRoots, workspaceId, context), inputPath);

  const realCandidate = resolveRealPathSafe(candidate);
  const allowed = canonicalRoots.some(root => isPathInsideRoot(realCandidate, root));
  if (!allowed) {
    throw new Error(`Access denied: path "${inputPath}" resolves outside allowed workspace roots.`);
  }
  return realCandidate;
}

export function findInstanceForPath(
  resolvedPath: string,
  liveInstances: LiveBridgeInstance[],
  workspaceId?: string,
): LiveBridgeInstance | null {
  if (!Array.isArray(liveInstances) || liveInstances.length === 0) return null;

  let candidates = liveInstances;
  if (workspaceId) {
    const trimmed = String(workspaceId).trim();
    const trimmedLower = trimmed.toLowerCase();
    const trimmedAbsNorm = path.isAbsolute(trimmed) ? normalizePathForCompare(trimmed) : null;
    candidates = liveInstances.filter(
      inst =>
        inst.id === trimmed ||
        inst.folders.some(
          f =>
            f.name.toLowerCase() === trimmedLower ||
            (trimmedAbsNorm !== null && normalizePathForCompare(f.path) === trimmedAbsNorm),
        ),
    );
    if (candidates.length === 0) return null;
  }

  let best: LiveBridgeInstance | null = null;
  let bestLen = -1;

  for (const inst of candidates) {
    for (const folder of inst.folders) {
      if (!isPathInsideRoot(resolvedPath, folder.path)) continue;
      const folderLen = normalizePathForCompare(folder.path).length;
      if (
        folderLen > bestLen ||
        (folderLen === bestLen &&
          best &&
          ((inst.focused && !best.focused) ||
            (inst.focused === best.focused && (inst.updatedAt || 0) > (best.updatedAt || 0))))
      ) {
        best = inst;
        bestLen = folderLen;
      }
    }
  }

  return best;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function toPosixRelative(baseDir: string, fullPath: string): string {
  const rel = path.relative(baseDir, fullPath);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function okResult(payload: unknown): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message) }],
  };
}

function noVsCodeMessage(): string {
  return (
    'No live VS Code MCP Bridge instance is running. ' +
    'Open VS Code with the Gemini Enterprise IDE Bridge extension active, then retry. ' +
    'Note: repo_list_files, repo_read_file, repo_search_text, and repo_write_file still work on configured autoScanRoots.'
  );
}

function sanitizeInstanceForOutput(inst: LiveBridgeInstance) {
  return {
    id: inst.id,
    pid: inst.pid,
    port: inst.port,
    focused: inst.focused,
    activeFile: inst.activeFile,
    updatedAt: inst.updatedAt,
    folders: inst.folders,
  };
}

function selectVsCodeInstance(
  liveInstances: LiveBridgeInstance[],
  workspaceId?: string,
): LiveBridgeInstance {
  if (liveInstances.length === 0) {
    throw new Error(noVsCodeMessage());
  }
  if (!workspaceId) {
    return liveInstances[0];
  }

  const trimmed = String(workspaceId).trim();
  const byId = liveInstances.find(inst => inst.id === trimmed);
  if (byId) return byId;

  const trimmedLower = trimmed.toLowerCase();
  const trimmedAbsNorm = path.isAbsolute(trimmed) ? normalizePathForCompare(trimmed) : null;
  const byFolder = liveInstances.find(inst =>
    inst.folders.some(
      f =>
        f.name.toLowerCase() === trimmedLower ||
        (trimmedAbsNorm !== null && normalizePathForCompare(f.path) === trimmedAbsNorm),
    ),
  );
  if (byFolder) return byFolder;

  const available = liveInstances
    .map(i => `${i.id} (${i.folders.map(f => f.name).join(', ') || 'no folders'})`)
    .join('; ');
  throw new Error(`VS Code workspace "${workspaceId}" not found. Live instances: ${available}`);
}

async function callBridge(
  instance: LiveBridgeInstance,
  method: string,
  urlPath: string,
  body?: unknown,
  timeoutMs = 15000,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${instance.token}`,
  };
  let serializedBody: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(body);
  }

  let res: { status: number; text: string };
  try {
    res = await loopbackHttpRequest(instance.port, method, urlPath, headers, serializedBody, timeoutMs);
  } catch (err: unknown) {
    throw new Error(
      `Failed to contact VS Code Bridge "${instance.id}" on port ${instance.port}: ${(err as Error)?.message || err}`,
    );
  }

  const text = res.text;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (res.status < 200 || res.status >= 300) {
    const detail =
      (typeof parsed?.error === 'string' && parsed.error) ||
      (typeof parsed?.message === 'string' && parsed.message) ||
      text ||
      `HTTP ${res.status}`;
    throw new Error(`VS Code Bridge (${instance.id}) returned HTTP ${res.status}: ${detail}`);
  }

  return parsed ?? { ok: true };
}

/**
 * DNS-rebinding guard: only loopback Host headers are accepted. Requests without a Host header
 * (raw HTTP/1.0 clients) are allowed because browsers always send Host.
 */
export function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (raw.length === 0 || raw.length > 255) return false;
  let host = raw;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) return false;
    const rest = host.slice(end + 1);
    if (rest.length > 0 && !/^:\d{1,5}$/.test(rest)) return false;
    host = host.slice(0, end + 1);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon !== -1) {
      if (!/^\d{1,5}$/.test(host.slice(colon + 1))) return false;
      host = host.slice(0, colon);
    }
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count++;
    from = idx + needle.length;
  }
}

export interface DetectedImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  width: number | null;
  height: number | null;
}

/** Identify PNG / JPEG / GIF / WebP strictly by magic bytes (never by file extension). */
export function detectImageByMagic(buf: Buffer): DetectedImage | null {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const hasIhdr = buf.toString('ascii', 12, 16) === 'IHDR';
    return {
      mimeType: 'image/png',
      width: hasIhdr ? buf.readUInt32BE(16) : null,
      height: hasIhdr ? buf.readUInt32BE(20) : null,
    };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', width: null, height: null };
  }
  if (buf.length >= 10) {
    const sig = buf.toString('ascii', 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { mimeType: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', width: null, height: null };
  }
  return null;
}

const ANN_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const ANN_UI = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const ANN_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const ANN_WRITE_IDEMPOTENT = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const ANN_DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const ANN_EXEC = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

export const HUB_TOOLS = [
  {
    name: 'vscode_list_workspaces',
    annotations: ANN_READ,
    description:
      'List all live VS Code windows (focused status, active file, workspace folders) and all auto-discovered git repositories under configured autoScanRoots.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'vscode_get_active_selection',
    annotations: ANN_READ,
    description:
      'Get the active editor, cursor/selection range, selected text, and surrounding context snippet from a live VS Code window (defaults to the focused window).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vscode_get_diagnostics',
    annotations: ANN_READ,
    description:
      'Get live compiler/linter diagnostics (errors and warnings) from a running VS Code window.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
        severity: {
          type: 'string',
          enum: ['all', 'error', 'warning'],
          description: 'Filter by severity (default: "all").',
        },
        path: {
          type: 'string',
          description: 'Optional file or directory path to filter diagnostics.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vscode_get_open_tabs',
    annotations: ANN_READ,
    description:
      'List currently open editor tab file paths in a live VS Code window (defaults to the focused window).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vscode_open_file',
    annotations: ANN_UI,
    description:
      'Open a workspace file in the owning VS Code window and optionally reveal a specific 1-based line and column.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path or path relative to the target workspace.',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based line number to reveal.',
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based column number.',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'vscode_apply_edit',
    annotations: ANN_WRITE,
    description:
      'Apply an edit to a file through VS Code WorkspaceEdit (preserving native Ctrl+Z Undo). Provide either unique oldText + newText OR 1-based inclusive startLine + endLine + newText.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path or path relative to the target workspace.',
        },
        oldText: {
          type: 'string',
          description: 'Exact unique substring to replace with newText.',
        },
        newText: {
          type: 'string',
          description: 'Replacement text.',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based inclusive start line when replacing by line range.',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based inclusive end line when replacing by line range.',
        },
        save: {
          type: 'boolean',
          description: 'Save the document after applying the edit (default: true).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
      },
      required: ['path', 'newText'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_list_files',
    annotations: ANN_READ,
    description:
      'List files and directories inside any live VS Code workspace or autoScanRoots repository.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional directory path (absolute or relative to workspaceId).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
        maxDepth: {
          type: 'integer',
          minimum: 0,
          maximum: 8,
          description: 'Maximum recursion depth (default: 2, max: 8).',
        },
        maxEntries: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIST_ENTRIES,
          description: 'Maximum entries to return (default: 200, max: 500).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'repo_read_file',
    annotations: ANN_READ,
    description:
      'Read a UTF-8 text file slice (default lines 1..250, capped at 400 lines / 32 KB) from any allowed VS Code workspace or autoScanRoots repository.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path (absolute or relative to workspaceId).',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based start line (default: 1).',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based inclusive end line (default: startLine + 249, max 400 lines).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_read_files',
    annotations: ANN_READ,
    description:
      'Read up to 20 UTF-8 text files concurrently in one call (LRU mtime-cached, optional 1-based line ranges, path-jailed, sensitive-file gated, and secret-redacted; up to 512 KB total).',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_READ_FILES,
          description: 'Array of 1..20 files to read in parallel.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'File path (absolute or relative to workspaceId).',
              },
              startLine: {
                type: 'integer',
                minimum: 1,
                description: 'Optional 1-based inclusive start line.',
              },
              endLine: {
                type: 'integer',
                minimum: 1,
                description: 'Optional 1-based inclusive end line.',
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
        maxTotalBytes: {
          type: 'integer',
          minimum: MIN_BATCH_READ_BYTES,
          maximum: MAX_BATCH_READ_BYTES,
          description: 'Maximum combined UTF-8 bytes returned across all files (4096..524288, default: 524288).',
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_search_text',
    annotations: ANN_READ,
    description:
      'Fast recursive text search across any allowed VS Code workspace or autoScanRoots repository (uses ripgrep when available, otherwise a 16-way async Node engine; skips .git, node_modules, dist, protected secret files, and binary/large files >512 KB; max 100 matches).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Text substring to search for.',
        },
        path: {
          type: 'string',
          description: 'Optional file or directory path to scope the search.',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
        maxMatches: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_MATCHES,
          description: 'Maximum matches to return (default: 50, max: 100).',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Whether matching is case-sensitive (default: false).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_write_file',
    annotations: ANN_WRITE_IDEMPOTENT,
    description:
      'Create or overwrite a UTF-8 file inside an allowed VS Code workspace or autoScanRoots repository (max 2 MB, atomic write, symlink/hardlink/secret-file protected; returns undoId for repo_undo_edit).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path (absolute or relative to workspaceId).',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 file content to write (max 2 MB).',
        },
        createDirs: {
          type: 'boolean',
          description: 'Create missing parent directories inside the workspace (default: true).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_worktree_manage',
    annotations: ANN_DESTRUCTIVE,
    description:
      'List, create, or remove isolated Git worktrees inside <repo>/.worktrees/<dirName> for parallel agent tasks (strictly path-jailed, zero shell injection).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'remove'],
          description: 'Worktree operation: list, create, or remove.',
        },
        repoPath: {
          type: 'string',
          description: 'Optional repository directory path inside an allowed workspace.',
        },
        branchName: {
          type: 'string',
          description: 'Git branch name for create (strictly [a-zA-Z0-9._/-]+, no .. or leading -).',
        },
        dirName: {
          type: 'string',
          description: 'Worktree folder name under <repo>/.worktrees/ (defaults to sanitized branchName on create; required on remove).',
        },
        baseRef: {
          type: 'string',
          description: 'Optional base git ref (commit/branch/tag) when creating a new branch.',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_run_command',
    annotations: ANN_EXEC,
    description:
      'Opt-in only (requires geminiIde.enableShellTool = true): execute a binary command directly via execFile inside a path-jailed workspace directory (max timeout 120s, output capped at 24 KB).',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Executable name or path to run directly via execFile (no shell interpolation).',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional argument array passed directly to the executable.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside an allowed workspace root.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: MAX_SHELL_TIMEOUT_MS,
          description: 'Execution timeout in milliseconds (default: 30000, max: 120000).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_dispatch_cli',
    annotations: ANN_EXEC,
    description:
      'Opt-in only (requires geminiIde.enableCliWorkers = true or ge-hub config set enableCliWorkers true): dispatch a non-interactive task to a local CLI worker (claude, codex, gemini, or agy) inside a path-jailed directory and return stdout/stderr + git diff --stat.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['claude', 'codex', 'gemini', 'agy'],
          description: 'Allowlisted CLI worker agent: claude, codex, gemini, or agy.',
        },
        prompt: {
          type: 'string',
          description: 'Self-contained task prompt passed to the CLI worker.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside an allowed workspace root (e.g. a worktree path).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: MAX_CLI_TIMEOUT_MS,
          description: 'Worker timeout in milliseconds (default: 120000, max: 240000).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['agent', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_stat',
    annotations: ANN_READ,
    description:
      'Get metadata for a path inside an allowed workspace: existence, type (file/dir), size, mtime, binary detection, and an estimated line count for text files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory path (absolute or relative to workspaceId).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_read_image',
    annotations: ANN_READ,
    description:
      'Read a PNG, JPEG, GIF, or WebP image (max 4 MiB, verified by magic bytes) from an allowed workspace and return it as multimodal MCP image content.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Image file path (absolute or relative to workspaceId).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_patch_file',
    annotations: ANN_WRITE,
    description:
      'Apply exact search/replace edits to an existing UTF-8 file atomically (max 2 MiB, max 50 edits). Each target must match exactly once unless replaceAll is true. Returns undoId for repo_undo_edit.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (absolute or relative to workspaceId).' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PATCH_EDITS,
          description: 'Ordered list of exact text replacements applied sequentially.',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', description: 'Exact existing text to replace (include enough context to be unique).' },
              replacement: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default: false).' },
            },
            required: ['target', 'replacement'],
            additionalProperties: false,
          },
        },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['path', 'edits'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_move',
    annotations: ANN_WRITE,
    description:
      'Move or rename a file or directory inside allowed workspaces (rejects symlinks, junctions, hardlinks, protected secret files, and moving a directory into itself; directories up to 5,000 entries).',
    inputSchema: {
      type: 'object',
      properties: {
        src: { type: 'string', description: 'Source path (absolute or relative to workspaceId).' },
        dst: { type: 'string', description: 'Destination path (absolute or relative to workspaceId).' },
        overwrite: { type: 'boolean', description: 'Overwrite an existing destination file (default: false; directories are never overwritten).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['src', 'dst'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_delete',
    annotations: ANN_DESTRUCTIVE,
    description:
      'Delete a single regular file (snapshotting it first and returning undoId) or an empty directory when allowEmptyDir is true. Recursive deletion is never performed.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or empty directory path (absolute or relative to workspaceId).' },
        allowEmptyDir: { type: 'boolean', description: 'Allow removing an empty directory (default: false).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'repo_undo_edit',
    annotations: ANN_WRITE,
    description:
      'Restore a file to its state before a repo_write_file / repo_patch_file / repo_delete call using the returned undoId (newly created files are deleted).',
    inputSchema: {
      type: 'object',
      properties: {
        undoId: { type: 'string', description: 'undoId returned by a previous mutating tool call.' },
      },
      required: ['undoId'],
      additionalProperties: false,
    },
  },
  {
    name: 'exec_tool',
    annotations: ANN_EXEC,
    description:
      'Run an allowlisted developer tool synchronously inside a path-jailed directory (git read/inspect subcommands, rg, tsc, npm_test, pnpm_test, bun_test, pytest, go_test, cargo_check; max 30 s, bounded output, secrets redacted). Use job_submit for longer runs.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          enum: ['git', 'rg', 'tsc', 'npm_test', 'pnpm_test', 'bun_test', 'pytest', 'go_test', 'cargo_check'],
          description: 'Allowlisted tool name.',
        },
        args: { type: 'array', items: { type: 'string' }, maxItems: 64, description: 'Arguments passed to the tool (validated per tool).' },
        cwd: { type: 'string', description: 'Optional working directory inside an allowed workspace root.' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_EXEC_TOOL_TIMEOUT_SEC, description: 'Timeout in seconds (default: 30, max: 30).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
  },
  {
    name: 'job_submit',
    annotations: ANN_EXEC,
    description:
      'Queue an allowlisted developer tool (same allowlist as exec_tool) as an async FIFO background job (max 3 parallel, 20 queued, timeout 5..600 s). Returns jobId for job_wait / job_status / job_cancel.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          enum: ['git', 'rg', 'tsc', 'npm_test', 'pnpm_test', 'bun_test', 'pytest', 'go_test', 'cargo_check'],
          description: 'Allowlisted tool name.',
        },
        args: { type: 'array', items: { type: 'string' }, maxItems: 64, description: 'Arguments passed to the tool (validated per tool).' },
        cwd: { type: 'string', description: 'Optional working directory inside an allowed workspace root.' },
        timeoutSec: { type: 'integer', minimum: 5, maximum: 600, description: 'Job timeout in seconds (default: 120).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
  },
  {
    name: 'job_wait',
    annotations: ANN_READ,
    description: 'Long-poll an async job for up to waitSec seconds (1..25, default 20), returning as soon as it completes.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by job_submit.' },
        waitSec: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum seconds to wait (default: 20).' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'job_status',
    annotations: ANN_READ,
    description: 'Get the current status, queue position, and captured output of an async job.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by job_submit.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'job_list',
    annotations: ANN_READ,
    description: 'List recent async jobs with queued/running counters (newest first).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum jobs to return (default: 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'job_cancel',
    annotations: ANN_WRITE_IDEMPOTENT,
    description: 'Cancel a queued or running async job (terminates the whole process tree).',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by job_submit.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_list',
    annotations: ANN_READ,
    description:
      'List active interactive terminals across Hub-managed persistent shells (term-*), open VS Code Integrated Terminals (vsc-term-*), and live tmux panes (tmux-%*).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID or workspace folder name.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_open',
    annotations: ANN_WRITE,
    description:
      'Open a new persistent interactive shell terminal (PowerShell, cmd, zsh, bash, or sh) inside a path-jailed workspace directory, preserving cwd and env across calls and mirroring inside VS Code.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Optional display name for the terminal.' },
        cwd: { type: 'string', description: 'Optional working directory inside an allowed workspace root.' },
        shell: {
          type: 'string',
          enum: ['auto', 'powershell', 'cmd', 'zsh', 'bash', 'sh'],
          description: 'Shell kind to launch (default: "auto").',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_run',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'Run a command in an interactive terminal (a managed term-* shell, live VS Code terminal vsc-term-*, live tmux pane tmux-%*, or automatically reusing/opening a matching managed terminal for cwd). Supports interactive prompts and waitForPattern.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command text to execute inside the terminal.' },
        terminalId: { type: 'string', description: 'Optional target terminal ID (term-*, vsc-term-*, or tmux-%*). When omitted, reuses the most recent matching running managed terminal or opens one.' },
        cwd: { type: 'string', description: 'Optional path-jailed working directory when opening/selecting a managed terminal.' },
        shell: {
          type: 'string',
          enum: ['auto', 'powershell', 'cmd', 'zsh', 'bash', 'sh'],
          description: 'Optional shell kind when opening/matching a managed terminal (default: "auto").',
        },
        waitMs: { type: 'integer', minimum: 100, maximum: 30000, description: 'Maximum milliseconds to wait for command completion or pattern (default: 8000).' },
        waitForPattern: { type: 'string', description: 'Optional regex pattern to return early as soon as matching output appears (e.g., dev server ready or prompt).' },
        idleMs: { type: 'integer', minimum: 50, maximum: 10000, description: 'Optional idle settle window after output stops before returning.' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID, workspace folder name, or repo name.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_send_input',
    annotations: ANN_WRITE,
    description:
      'Send stdin text, Enter, Escape, Ctrl+C interrupt, or Ctrl+D EOF to a running interactive terminal (managed term-*, VS Code vsc-term-*, or tmux pane tmux-%*).',
    inputSchema: {
      type: 'object',
      properties: {
        terminalId: { type: 'string', description: 'Target terminal ID (term-*, vsc-term-*, or tmux-%*).' },
        text: { type: 'string', description: 'Optional text to write to terminal stdin.' },
        appendNewline: { type: 'boolean', description: 'Append newline after text when true (default: true when text is provided).' },
        signal: {
          type: 'string',
          enum: ['ctrl+c', 'ctrl+d', 'enter', 'escape'],
          description: 'Optional terminal control signal to send.',
        },
        waitMs: { type: 'integer', minimum: 50, maximum: 15000, description: 'Milliseconds to wait for output delta after sending input (default: 300).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID or workspace folder name.' },
      },
      required: ['terminalId'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_read_output',
    annotations: ANN_READ,
    description:
      'Read incremental buffered output (via sinceOffset or tail lastLines) from a managed (term-*), VS Code (vsc-term-*), or tmux (tmux-%*) terminal, optionally waiting for new output or a regex pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        terminalId: { type: 'string', description: 'Target terminal ID (term-*, vsc-term-*, or tmux-%*).' },
        sinceOffset: { type: 'integer', minimum: 0, description: 'Byte offset returned by a previous call to read only new output.' },
        lastLines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Return only the trailing N lines.' },
        waitMs: { type: 'integer', minimum: 50, maximum: 30000, description: 'Optional milliseconds to wait for new output or waitForPattern.' },
        waitForPattern: { type: 'string', description: 'Optional regex pattern to wait for in terminal output.' },
        rawAnsi: { type: 'boolean', description: 'Preserve raw ANSI escape codes instead of stripping them (default: false).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID or workspace folder name.' },
      },
      required: ['terminalId'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_close',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: 'Terminate and close a managed (term-*) or VS Code user terminal (vsc-term-*).',
    inputSchema: {
      type: 'object',
      properties: {
        terminalId: { type: 'string', description: 'Target terminal ID (term-* or vsc-term-*).' },
        workspaceId: { type: 'string', description: 'Optional VS Code instance ID or workspace folder name.' },
      },
      required: ['terminalId'],
      additionalProperties: false,
    },
  },
  {
    name: 'project_diagnostics',
    annotations: ANN_READ,
    description:
      'Get compiler/linter diagnostics across any workspace or directory: checks live VS Code diagnostics first (when tool="auto" and a VS Code window owns the workspace), then Neovim RPC diagnostics if configured, or falls back to CLI diagnostics (tsc, ruff, go vet, cargo check).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional file or directory path inside an allowed workspace root.',
        },
        tool: {
          type: 'string',
          enum: ['auto', 'tsc', 'ruff', 'go', 'cargo'],
          description: 'Diagnostics runner to use (default: "auto").',
        },
        maxItems: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum diagnostic items to return (default: 100).',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'editor_open_file',
    annotations: ANN_UI,
    description:
      'Open a path-jailed workspace file in the owning live VS Code window (when editor is "auto" or "vscode") or in the configured/detected external editor (Cursor, Neovim, JetBrains, Zed, Sublime, or "none").',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path or path relative to the target workspace.',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based line number to reveal.',
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based column number.',
        },
        editor: {
          type: 'string',
          enum: ['auto', 'vscode', 'cursor', 'nvim', 'vim', 'idea', 'webstorm', 'pycharm', 'zed', 'subl', 'none'],
          description: 'Optional external editor override (default: Hub configured editor or "auto").',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_cli_spawn',
    annotations: ANN_EXEC,
    description:
      'Opt-in only (requires geminiIde.enableCliWorkers = true or ge-hub config set enableCliWorkers true): spawn 1..10 async parallel headless CLI swarm agents (claude, codex, gemini, or agy) in path-jailed directories with optional auto-created isolated git worktrees.',
    inputSchema: {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SWARM_BATCH_WORKERS,
          description: 'Batch of 1..10 CLI swarm worker specs to spawn in parallel.',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                description: 'Short human-readable worker name (e.g. "api", "tests").',
              },
              role: {
                type: 'string',
                description: 'Optional worker role label (e.g. "coder", "reviewer").',
              },
              engine: {
                type: 'string',
                enum: ['claude', 'codex', 'gemini', 'agy'],
                description: 'Allowlisted CLI engine: claude, codex, gemini, or agy.',
              },
              prompt: {
                type: 'string',
                description: 'Self-contained task prompt passed to the CLI agent.',
              },
              cwd: {
                type: 'string',
                description: 'Optional working directory inside an allowed workspace root.',
              },
              model: {
                type: 'string',
                description: 'Optional model identifier passed to the CLI engine.',
              },
              worktree: {
                type: 'boolean',
                description: 'When true, automatically create an isolated git worktree under .worktrees/ for this worker.',
              },
              timeoutSec: {
                type: 'integer',
                minimum: 5,
                maximum: 1800,
                description: 'Optional per-worker timeout in seconds (default: 300, max: 1800).',
              },
            },
            required: ['name', 'engine', 'prompt'],
            additionalProperties: false,
          },
        },
        workspaceId: {
          type: 'string',
          description: 'Optional default VS Code instance ID, workspace folder name, or repo name.',
        },
      },
      required: ['workers'],
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_cli_wait',
    annotations: ANN_READ,
    description:
      'Event-driven wait (zero polling) until any or all specified CLI swarm agents finish or timeoutSec elapses.',
    inputSchema: {
      type: 'object',
      properties: {
        runIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of runIds to wait on (defaults to all active runs).',
        },
        waitFor: {
          type: 'string',
          enum: ['any', 'all'],
          description: 'Return when "any" (default) or "all" targeted runs settle.',
        },
        timeoutSec: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description: 'Maximum seconds to wait (clamped 1..60, default: 25).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_cli_status',
    annotations: ANN_READ,
    description:
      'List Hub CLI swarm pool status (maxConcurrent, queued/running/completed counts, recent runs, and locally installed CLI engines).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of recent runs to return (default: 50).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_cli_logs',
    annotations: ANN_READ,
    description:
      'Read secret-redacted incremental (sinceOffset) or tail (lastLines) output logs from a CLI swarm agent run.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Target CLI swarm runId.',
        },
        sinceOffset: {
          type: 'integer',
          minimum: 0,
          description: 'Byte offset from a previous read to fetch only newly appended logs.',
        },
        lastLines: {
          type: 'integer',
          minimum: 1,
          maximum: 2000,
          description: 'Return only the trailing N lines.',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_cli_cancel',
    annotations: ANN_WRITE,
    description:
      'Cancel a specific queued/running CLI swarm agent by runId, or cancel all active CLI swarm agents with all=true.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Target runId to cancel (omit when all=true).',
        },
        all: {
          type: 'boolean',
          description: 'Cancel all active queued and running CLI swarm agents.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_worktree_merge',
    annotations: ANN_WRITE,
    description:
      'Review git status/diff of a CLI swarm worker worktree (action="review") or merge/squash its branch into the base repository (action="merge") with automatic conflict abort safety.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Target CLI swarm runId spawned with worktree=true.',
        },
        action: {
          type: 'string',
          enum: ['review', 'merge'],
          description: '"review" inspects git status/diff; "merge" merges or squashes into the base branch.',
        },
        strategy: {
          type: 'string',
          enum: ['merge', 'squash'],
          description: 'Merge strategy when action="merge" (default: "merge").',
        },
        cleanup: {
          type: 'boolean',
          description: 'Remove the temporary worktree and branch after a clean merge (default: true).',
        },
      },
      required: ['runId', 'action'],
      additionalProperties: false,
    },
  },
] as const;

const READ_ONLY_BUILT_IN_TOOLS = new Set<string>(
  HUB_TOOLS.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name),
);

export class McpHubLeader {
  private readonly options: McpHubOptions;
  private readonly retryIntervalMs: number;
  private readonly aggregator: McpAggregator;
  private readonly stateDir: string;
  private readonly persistSecurityState: boolean;
  private readonly auth: HubAuthManager;
  private readonly audit: HubAuditLogger;
  private readonly undo: UndoManager;
  private readonly fastCache = new HubFastCache();
  private jobQueue: HubJobQueue;
  private jobQueueStopped = false;
  private terminals: TerminalSessionManager;
  private terminalsStopped = false;
  private swarmPool: HubSwarmAgentPool;
  private swarmPoolStopped = false;
  private readonly vscTerminalOwnerCache = new Map<string, string>();
  private emptyGitHooksDir: string | null = null;
  private tempHooksParentDir: string | null = null;
  private readonly streamableSessions = new Map<string, { createdAt: number; lastSeenAt: number }>();
  private port: number;
  private boundPort: number;
  private role: 'leader' | 'standby' | 'stopped' = 'stopped';
  private lastError: string | null = null;
  private httpServerV4: http.Server | null = null;
  private httpServerV6: http.Server | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sessions = new Map<string, SessionEntry>();
  private promotionInFlight = false;
  private stopped = true;
  private cachedMergedTools: Array<Record<string, unknown>> | null = null;
  private cachedRegistry: {
    path: string;
    mtimeMs: number;
    size: number;
    checkedAt: number;
    instances: LiveBridgeInstance[];
  } | null = null;
  private cachedAutoScan: {
    key: string;
    expiresAt: number;
    configuredRoots: string[];
    autoScanRepos: DiscoveredRepo[];
  } | null = null;
  private cachedWorkspaceCtx: {
    registryRef: LiveBridgeInstance[];
    autoScanRef: DiscoveredRepo[];
    ctx: WorkspaceContext;
  } | null = null;
  private cachedSharedConfig: {
    path: string;
    mtimeMs: number;
    size: number;
    config: HubSharedConfig | null;
  } | null = null;

  constructor(options: McpHubOptions) {
    this.options = options;
    this.port = options.port;
    this.boundPort = options.port;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.stateDir = options.securityStateDir ?? getHubStateDir();
    this.persistSecurityState = options.persistSecurityState ?? true;
    this.auth = new HubAuthManager({
      tokenFilePath: path.join(this.stateDir, 'hub-token'),
      enabled: Boolean(options.requireBearerAuth),
    });
    this.audit = new HubAuditLogger({
      logDir: this.persistSecurityState ? path.join(this.stateDir, 'audit') : null,
    });
    this.undo = new UndoManager({
      maxSnapshots: 20,
      ...(this.persistSecurityState ? { snapshotDir: path.join(this.stateDir, 'undo') } : {}),
    });
    this.jobQueue = this.createJobQueue();
    this.terminals = this.createTerminalManager();
    this.swarmPool = this.createSwarmPool();
    this.aggregator = new McpAggregator({
      log: msg => this.logMsg(msg),
      onChange: () => {
        this.cachedMergedTools = null;
        this.emitState();
      },
    });
  }

  private createJobQueue(): HubJobQueue {
    return new HubJobQueue({
      statePath: this.persistSecurityState ? path.join(this.stateDir, 'jobs.json') : null,
      redactFn: text => redactSecrets(text, this.getLiveSecretStrings()),
      onRedacted: n => this.audit.addRedactedSecrets(n),
    });
  }

  private createTerminalManager(): TerminalSessionManager {
    return new TerminalSessionManager({
      redactFn: text => redactSecrets(text, this.getLiveSecretStrings()),
      onRedacted: n => this.audit.addRedactedSecrets(n),
      onTerminalOpen: (info, writeToStdin, closeTerminal) => {
        this.emitState();
        try {
          this.options.onManagedTerminalOpen?.(info, writeToStdin, closeTerminal);
        } catch (err: unknown) {
          this.logMsg(`onManagedTerminalOpen error: ${(err as Error)?.message || err}`);
        }
      },
      onTerminalOutput: (terminalId, rawChunk) => {
        try {
          this.options.onManagedTerminalOutput?.(terminalId, rawChunk);
        } catch {
          // ignore mirror errors
        }
      },
      onTerminalExit: (terminalId, exitCode) => {
        this.emitState();
        try {
          this.options.onManagedTerminalExit?.(terminalId, exitCode);
        } catch {
          // ignore mirror errors
        }
      },
    });
  }

  private getMaxCliSwarmWorkers(): number {
    if (this.options.getMaxCliSwarmWorkers) {
      try {
        return clampInt(this.options.getMaxCliSwarmWorkers(), 1, 10, 6);
      } catch {
        return 6;
      }
    }
    return 6;
  }

  private isCliWorkersEnabled(): boolean {
    if (this.options.isCliWorkersEnabled) {
      try {
        return this.options.isCliWorkersEnabled() === true;
      } catch {
        return false;
      }
    }
    return this.refreshSharedConfigSync()?.enableCliWorkers === true;
  }

  private createSwarmPool(): HubSwarmAgentPool {
    return new HubSwarmAgentPool({
      maxConcurrent: this.getMaxCliSwarmWorkers(),
      redactFn: text => redactSecrets(text, this.getLiveSecretStrings()),
      onRedacted: n => this.audit.addRedactedSecrets(n),
      ...(this.options.swarmResolveCliCommand
        ? { resolveCliCommand: this.options.swarmResolveCliCommand }
        : {}),
    });
  }

  private getLiveSecretStrings(): string[] {
    const secrets: string[] = [];
    if (this.auth.isEnabled()) {
      try {
        secrets.push(this.auth.getToken());
      } catch {
        // ignore token read failure during best-effort redaction
      }
    }
    if (this.cachedRegistry?.instances) {
      for (const inst of this.cachedRegistry.instances) {
        if (typeof inst.token === 'string' && inst.token.length >= 12) {
          secrets.push(inst.token);
        }
      }
    }
    return secrets;
  }

  private getEmptyGitHooksDir(): string {
    if (this.emptyGitHooksDir) return this.emptyGitHooksDir;
    let base = this.stateDir;
    if (!this.persistSecurityState && !this.options.securityStateDir) {
      if (!this.tempHooksParentDir) {
        this.tempHooksParentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ge-hub-hooks-'));
      }
      base = this.tempHooksParentDir;
    }
    this.emptyGitHooksDir = ensureEmptyGitHooksDir(base);
    return this.emptyGitHooksDir;
  }

  public setRequireBearerAuth(enabled: boolean): void {
    this.auth.setEnabled(Boolean(enabled));
    this.emitState();
  }

  private pruneExpiredStreamableSessions(now = Date.now()): void {
    for (const [sid, meta] of this.streamableSessions) {
      if (now - meta.lastSeenAt > STREAMABLE_SESSION_TTL_MS) {
        this.streamableSessions.delete(sid);
      }
    }
    while (this.streamableSessions.size > MAX_STREAMABLE_SESSIONS) {
      let oldestSid: string | null = null;
      let oldestSeen = Infinity;
      for (const [sid, meta] of this.streamableSessions) {
        if (meta.lastSeenAt < oldestSeen) {
          oldestSeen = meta.lastSeenAt;
          oldestSid = sid;
        }
      }
      if (!oldestSid) break;
      this.streamableSessions.delete(oldestSid);
    }
  }

  public getStatus(): McpHubStatus {
    this.pruneExpiredStreamableSessions();
    this.refreshSharedConfigSync();
    return {
      role: this.role,
      port: this.boundPort,
      activeSessions: this.sessions.size + this.streamableSessions.size,
      lastError: this.lastError,
      version: HUB_SERVER_VERSION,
      platform: process.platform,
      arch: process.arch,
      hostMode: this.getHostMode(),
      activeEditor: this.getActiveEditorLabel(),
      extraServers: this.aggregator.getServerStatuses(),
      authRequired: this.auth.isEnabled(),
      security: this.audit.getMetrics(),
      jobs: this.jobQueue.getSummary(),
      terminals: this.terminals.getSummary(),
      swarmAgents: this.swarmPool.getSummary(),
      fastCache: this.fastCache.getStats(),
      undoCount: this.undo.count(),
    };
  }

  public getExtraServerStatuses(): AggregatedServerStatus[] {
    return this.aggregator.getServerStatuses();
  }

  public async reloadAggregator(): Promise<void> {
    if (this.stopped || this.role !== 'leader') return;
    if (!this.options.getExtraMcpServers && !this.options.getExtraMcpConfigPath) {
      return;
    }

    let settingsMap: ExternalMcpServersMap | null = null;
    if (this.options.getExtraMcpServers) {
      try {
        settingsMap = this.options.getExtraMcpServers();
      } catch (err: unknown) {
        this.logMsg(`Failed reading extraMcpServers setting: ${(err as Error)?.message || err}`);
      }
    }

    let configPath: string | null = null;
    if (this.options.getExtraMcpConfigPath) {
      try {
        configPath = this.options.getExtraMcpConfigPath();
      } catch (err: unknown) {
        this.logMsg(`Failed reading extraMcpConfigPath setting: ${(err as Error)?.message || err}`);
      }
    }

    const merged = loadMergedMcpServerConfigs(settingsMap, configPath, msg => this.logMsg(msg));
    await this.aggregator.syncConfig(merged);
  }

  public async start(): Promise<McpHubStatus> {
    this.stopped = false;
    this.clearRetryTimer();
    if (this.jobQueueStopped) {
      this.jobQueue = this.createJobQueue();
      this.jobQueueStopped = false;
    }
    if (this.terminalsStopped) {
      this.terminals = this.createTerminalManager();
      this.terminalsStopped = false;
    }
    if (this.swarmPoolStopped) {
      this.swarmPool = this.createSwarmPool();
      this.swarmPoolStopped = false;
    }

    if (this.role === 'leader' && this.httpServerV4) {
      return this.getStatus();
    }

    await this.tryAcquireLeader();
    return this.getStatus();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearRetryTimer();
    this.streamableSessions.clear();

    const active = Array.from(this.sessions.entries());
    this.sessions.clear();
    await Promise.allSettled(
      active.map(async ([, entry]) => {
        try {
          await entry.transport.close();
        } catch {
          // ignore close errors during shutdown
        }
        try {
          await entry.server.close();
        } catch {
          // ignore close errors during shutdown
        }
      }),
    );

    this.jobQueueStopped = true;
    await this.jobQueue.stopAll();
    this.terminalsStopped = true;
    this.vscTerminalOwnerCache.clear();
    await this.terminals.disposeAll();
    this.swarmPoolStopped = true;
    await this.swarmPool.disposeAll();
    await this.undo.dispose();
    await this.aggregator.stopAll();

    const srvV6 = this.httpServerV6;
    const srvV4 = this.httpServerV4;
    this.httpServerV6 = null;
    this.httpServerV4 = null;
    // Close IPv6 companion before IPv4 leader-lock socket so standby failover
    // never acquires 127.0.0.1 while [::1] is still bound by the outgoing leader.
    await this.closeHttpServer(srvV6);
    await this.closeHttpServer(srvV4);

    if (this.tempHooksParentDir) {
      const hooksParent = this.tempHooksParentDir;
      this.tempHooksParentDir = null;
      this.emptyGitHooksDir = null;
      await fs.promises.rm(hooksParent, { recursive: true, force: true }).catch(() => undefined);
    }

    this.role = 'stopped';
    this.lastError = null;
    this.cachedMergedTools = null;
    this.cachedRegistry = null;
    this.cachedAutoScan = null;
    this.cachedWorkspaceCtx = null;
    this.cachedSharedConfig = null;
    this.fastCache.invalidateAllDirs();
    this.fastCache.clear();
    await this.audit.flush();
    this.emitState();
  }

  private closeHttpServer(srv: http.Server | null): Promise<void> {
    if (!srv) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        if (!srv.listening) {
          srv.close(() => finish());
          finish();
          return;
        }
        srv.close(() => finish());
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
      } catch {
        finish();
      }
    });
  }

  public async updatePort(port: number): Promise<McpHubStatus> {
    await this.stop();
    this.port = port;
    this.boundPort = port;
    return this.start();
  }

  private logMsg(msg: string): void {
    if (this.options.log) {
      this.options.log(msg);
    }
  }

  private emitState(): void {
    if (this.options.onStateChange) {
      try {
        this.options.onStateChange(this.getStatus());
      } catch {
        // Never let UI listener errors crash the hub.
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleStandbyRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setInterval(() => {
      if (this.stopped || this.role === 'leader' || this.promotionInFlight) return;
      void this.tryAcquireLeader();
    }, this.retryIntervalMs);
    if (typeof this.retryTimer.unref === 'function') {
      this.retryTimer.unref();
    }
  }

  private async tryAcquireLeader(): Promise<void> {
    if (this.stopped || this.promotionInFlight) return;
    this.promotionInFlight = true;

    const configureHttpServer = (srv: http.Server): void => {
      srv.keepAliveTimeout = HUB_KEEP_ALIVE_TIMEOUT_MS;
      srv.headersTimeout = HUB_HEADERS_TIMEOUT_MS;
      srv.on('connection', socket => {
        socket.setNoDelay(true);
      });
    };

    const srvV4 = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    configureHttpServer(srvV4);

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          srvV4.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          srvV4.removeListener('error', onError);
          resolve();
        };
        srvV4.once('error', onError);
        srvV4.once('listening', onListening);
        srvV4.listen({ host: '127.0.0.1', port: this.port });
      });

      if (this.stopped) {
        await this.closeHttpServer(srvV4);
        return;
      }

      const addr = srvV4.address();
      if (addr && typeof addr === 'object') {
        this.boundPort = addr.port;
      } else {
        this.boundPort = this.port;
      }

      // Bind companion IPv6 loopback listener (::1) on the exact same port so
      // Windows clients resolving `localhost` to ::1 connect immediately.
      let srvV6: http.Server | null = null;
      const candidateV6 = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      configureHttpServer(candidateV6);
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            candidateV6.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            candidateV6.removeListener('error', onError);
            resolve();
          };
          candidateV6.once('error', onError);
          candidateV6.once('listening', onListening);
          candidateV6.listen({ host: '::1', port: this.boundPort, ipv6Only: true });
        });
        srvV6 = candidateV6;
      } catch (v6Err: unknown) {
        const v6Code = (v6Err as NodeJS.ErrnoException)?.code;
        const v6Msg = (v6Err as Error)?.message || String(v6Err);
        await this.closeHttpServer(candidateV6);
        if (!this.stopped) {
          this.logMsg(
            `IPv6 loopback bind on [::1]:${this.boundPort} skipped (${v6Code || 'error'}: ${v6Msg}); continuing on 127.0.0.1 only.`,
          );
        }
      }

      if (this.stopped) {
        await this.closeHttpServer(srvV6);
        await this.closeHttpServer(srvV4);
        return;
      }

      srvV4.on('error', (err: Error) => {
        this.lastError = err.message;
        this.logMsg(`MCP Hub IPv4 server error: ${err.message}`);
        this.emitState();
      });
      if (srvV6) {
        srvV6.on('error', (err: Error) => {
          this.logMsg(`MCP Hub IPv6 server error: ${err.message}`);
        });
      }

      this.httpServerV4 = srvV4;
      this.httpServerV6 = srvV6;
      this.role = 'leader';
      this.lastError = null;
      this.clearRetryTimer();
      this.logMsg(
        srvV6
          ? `MCP Hub promoted to leader on http://127.0.0.1:${this.boundPort} and http://[::1]:${this.boundPort}`
          : `MCP Hub promoted to leader on http://127.0.0.1:${this.boundPort} (IPv4 only)`,
      );
      this.emitState();
      await this.reloadAggregator();
      if (this.stopped) {
        await this.aggregator.stopAll();
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      await this.closeHttpServer(srvV4);
      if (this.stopped) return;

      if (code === 'EADDRINUSE') {
        const wasStandby = this.role === 'standby';
        this.role = 'standby';
        this.boundPort = this.port;
        this.lastError = null;
        this.scheduleStandbyRetry();
        if (!wasStandby) {
          this.logMsg(`Port ${this.port} already owned by another VS Code window; running in standby.`);
          this.emitState();
        }
      } else {
        this.role = 'standby';
        this.lastError = (err as Error)?.message || String(err);
        this.scheduleStandbyRetry();
        this.logMsg(`MCP Hub failed to bind port ${this.port}: ${this.lastError}`);
        this.emitState();
      }
    } finally {
      this.promotionInFlight = false;
    }
  }

  private getMergedToolsList(): Array<Record<string, unknown>> {
    if (!this.cachedMergedTools) {
      this.cachedMergedTools = [
        ...(HUB_TOOLS as unknown as Array<Record<string, unknown>>),
        ...(this.aggregator.listAggregatedTools() as unknown as Array<Record<string, unknown>>),
      ];
    }
    return this.cachedMergedTools;
  }

  private sendJsonResponse(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.headersSent) return;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  private async executeToolWithSecurity(
    name: string,
    args: Record<string, unknown>,
    remote?: string,
  ): Promise<ToolResult> {
    const startMs = Date.now();
    let result: ToolResult;
    try {
      result = await this.dispatchTool(name, args);
    } catch (err: unknown) {
      const msg = (err as Error)?.message || String(err);
      this.logMsg(`Tool "${name}" error: ${msg}`);
      result = errorResult(msg);
    }

    const extraSecrets = this.getLiveSecretStrings();
    const { result: redacted, redactedCount } = redactToolResult(result, extraSecrets);
    if (redactedCount > 0) {
      this.audit.addRedactedSecrets(redactedCount);
    }
    this.audit.record({
      event: 'tool_call',
      tool: name,
      ok: !redacted.isError,
      durationMs: Date.now() - startMs,
      ...(remote ? { remote } : {}),
      ...(redactedCount > 0 ? { detail: { redactedCount } } : {}),
    });
    return redacted;
  }

  private async processJsonRpcItem(
    rawItem: unknown,
    remote: string,
    sessionState: { negotiatedProtocol: string | null },
  ): Promise<JsonRpcResponse | null> {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' },
      };
    }

    const item = rawItem as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(item, 'id') && item.id !== undefined;
    const rawId = item.id;
    const id: string | number | null =
      typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null;

    if (item.jsonrpc !== '2.0' || typeof item.method !== 'string' || item.method.length === 0) {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing jsonrpc="2.0" or method' },
      };
    }

    const method = item.method;
    const params =
      item.params && typeof item.params === 'object' && !Array.isArray(item.params)
        ? (item.params as Record<string, unknown>)
        : {};

    // Notifications (no `id`) receive no JSON-RPC response object.
    if (!hasId) {
      return null;
    }

    switch (method) {
      case 'initialize': {
        const requestedVer =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVer)
          ? requestedVer
          : LATEST_PROTOCOL_VERSION;
        sessionState.negotiatedProtocol = negotiated;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: HUB_SERVER_NAME, version: HUB_SERVER_VERSION },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.getMergedToolsList() },
        };
      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name : '';
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tool "name" is required' },
          };
        }
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const result = await this.executeToolWithSecurity(toolName, toolArgs, remote);
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  }

  private isConcurrentSafeJsonRpcItem(rawItem: unknown): boolean {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return false;
    }
    const item = rawItem as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(item, 'id') || item.id === undefined) {
      return false;
    }
    if (item.jsonrpc !== '2.0' || typeof item.method !== 'string') {
      return false;
    }
    if (item.method === 'ping' || item.method === 'tools/list' || item.method === 'resources/list') {
      return true;
    }
    if (item.method === 'tools/call') {
      const params =
        item.params && typeof item.params === 'object' && !Array.isArray(item.params)
          ? (item.params as Record<string, unknown>)
          : null;
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!toolName) return false;
      if (READ_ONLY_BUILT_IN_TOOLS.has(toolName)) return true;
      const merged = this.getMergedToolsList().find(t => t.name === toolName);
      const ann =
        merged?.annotations && typeof merged.annotations === 'object'
          ? (merged.annotations as Record<string, unknown>)
          : null;
      return ann?.readOnlyHint === true;
    }
    return false;
  }

  private async runJsonRpcConcurrentSegment(
    segment: unknown[],
    remote: string,
    sessionState: { negotiatedProtocol: string | null },
  ): Promise<Array<JsonRpcResponse | null>> {
    const out: Array<JsonRpcResponse | null> = new Array(segment.length).fill(null);
    const workerCount = Math.min(BATCH_READ_CONCURRENCY, segment.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor++;
        if (idx >= segment.length) break;
        out[idx] = await this.processJsonRpcItem(segment[idx], remote, sessionState);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return out;
  }

  private async handleStreamableMcpPost(
    req: IncomingMessage,
    res: ServerResponse,
    remote: string,
  ): Promise<void> {
    const rawSid = req.headers['mcp-session-id'];
    const incomingSid = Array.isArray(rawSid) ? rawSid[0] : rawSid;
    if (incomingSid !== undefined && !SAFE_SESSION_ID_RE.test(incomingSid)) {
      this.sendJsonResponse(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Mcp-Session-Id header' },
      });
      return;
    }

    let parsed: unknown;
    try {
      const body = await readBoundedJsonBody(req, MAX_MCP_BODY_BYTES);
      parsed = body.parsed;
    } catch (err: unknown) {
      const statusCode = err instanceof HubHttpError ? err.statusCode : 400;
      const rpcCode = statusCode === 413 ? -32000 : -32700;
      this.sendJsonResponse(res, statusCode, {
        jsonrpc: '2.0',
        id: null,
        error: { code: rpcCode, message: (err as Error)?.message || 'Invalid request body' },
      });
      return;
    }

    const isBatch = Array.isArray(parsed);
    const items: unknown[] = isBatch ? (parsed as unknown[]) : [parsed];
    if (items.length === 0 || items.length > MAX_JSONRPC_BATCH) {
      this.sendJsonResponse(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: `Invalid JSON-RPC batch size (allowed 1..${MAX_JSONRPC_BATCH})`,
        },
      });
      return;
    }

    const hasInitialize = items.some(
      it => it && typeof it === 'object' && !Array.isArray(it) && (it as Record<string, unknown>).method === 'initialize',
    );
    const now = Date.now();
    this.pruneExpiredStreamableSessions(now);

    let sessionId = incomingSid;
    let sessionCreated = false;
    if (!sessionId && hasInitialize) {
      sessionId = crypto.randomUUID();
      sessionCreated = true;
    }
    if (sessionId) {
      const existing = this.streamableSessions.get(sessionId);
      if (existing) {
        existing.lastSeenAt = now;
      } else {
        this.streamableSessions.set(sessionId, { createdAt: now, lastSeenAt: now });
        this.pruneExpiredStreamableSessions(now);
        sessionCreated = true;
      }
      if (sessionCreated) {
        this.emitState();
      }
    }

    const sessionState: { negotiatedProtocol: string | null } = { negotiatedProtocol: null };
    const responses: JsonRpcResponse[] = [];
    if (items.length === 1) {
      const resp = await this.processJsonRpcItem(items[0], remote, sessionState);
      if (resp !== null) responses.push(resp);
    } else {
      let i = 0;
      while (i < items.length) {
        if (this.isConcurrentSafeJsonRpcItem(items[i])) {
          const start = i;
          while (i < items.length && this.isConcurrentSafeJsonRpcItem(items[i])) {
            i++;
          }
          const segment = items.slice(start, i);
          const segmentResps =
            segment.length === 1
              ? [await this.processJsonRpcItem(segment[0], remote, sessionState)]
              : await this.runJsonRpcConcurrentSegment(segment, remote, sessionState);
          for (const resp of segmentResps) {
            if (resp !== null) responses.push(resp);
          }
        } else {
          const resp = await this.processJsonRpcItem(items[i], remote, sessionState);
          if (resp !== null) responses.push(resp);
          i++;
        }
      }
    }

    const extraHeaders: Record<string, string> = {};
    if (sessionId) {
      extraHeaders['Mcp-Session-Id'] = sessionId;
    }
    if (sessionState.negotiatedProtocol) {
      extraHeaders['Mcp-Protocol-Version'] = sessionState.negotiatedProtocol;
    }

    if (responses.length === 0) {
      res.writeHead(202, extraHeaders);
      res.end();
      return;
    }

    const payload = isBatch ? responses : responses[0];
    const acceptHeader = (
      Array.isArray(req.headers.accept) ? req.headers.accept.join(',') : (req.headers.accept ?? '')
    ).toLowerCase();
    const wantsSseOnly =
      acceptHeader.includes('text/event-stream') && !acceptHeader.includes('application/json');

    if (wantsSseOnly) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...extraHeaders,
      });
      res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }

    this.sendJsonResponse(res, 200, payload, extraHeaders);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const remote = req.socket?.remoteAddress || 'unknown';
      const method = (req.method || 'GET').toUpperCase();
      const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;

      if (!isAllowedHostHeader(rawHost)) {
        this.audit.incBlockedOrigin();
        this.audit.record({
          event: 'blocked_host',
          ok: false,
          remote,
          detail: { host: String(rawHost ?? '') },
        });
        this.sendJsonResponse(res, 403, { error: 'Forbidden Host header (loopback only)' });
        return;
      }

      const guard: OriginGuardResult = evaluateOriginGuard(req);
      if (!guard.allowed) {
        this.audit.incBlockedOrigin();
        this.audit.record({
          event: 'blocked_origin',
          ok: false,
          remote,
          detail: { origin: String(req.headers.origin ?? ''), url: req.url ?? '/' },
        });
        res.setHeader('Vary', 'Origin');
        this.sendJsonResponse(res, guard.statusCode ?? 403, {
          error: guard.error || 'Cross-origin web requests to loopback MCP Hub are forbidden',
        });
        return;
      }

      applyGuardedCorsHeaders(req, res, guard);

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${this.boundPort || this.port || 3006}`);

      if (method === 'GET' && url.pathname === '/v1/pair') {
        if (!guard.isExtensionOrigin || !this.auth.isLoopbackRemote(req)) {
          this.audit.incBlockedAuth();
          this.audit.record({
            event: 'pair_denied',
            ok: false,
            remote,
            detail: { isExtensionOrigin: guard.isExtensionOrigin },
          });
          this.sendJsonResponse(res, 403, {
            ok: false,
            error: 'Hub pairing requires a browser extension Origin from a loopback client',
          });
          return;
        }
        const token = this.auth.getToken();
        this.audit.record({ event: 'pair_granted', ok: true, remote });
        this.sendJsonResponse(
          res,
          200,
          {
            ok: true,
            token,
            version: HUB_SERVER_VERSION,
            port: this.boundPort,
            authRequired: this.auth.isEnabled(),
          },
          { 'Cache-Control': 'no-store' },
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/health') {
        this.pruneExpiredStreamableSessions();
        this.refreshSharedConfigSync();
        const builtInTools = HUB_TOOLS.length;
        const aggregatedTools = this.aggregator.listAggregatedTools().length;
        this.sendJsonResponse(
          res,
          200,
          {
            ok: true,
            version: HUB_SERVER_VERSION,
            role: this.role,
            port: this.boundPort,
            activeSessions: this.sessions.size + this.streamableSessions.size,
            builtInTools,
            aggregatedTools,
            tools: builtInTools + aggregatedTools,
            platform: process.platform,
            arch: process.arch,
            hostMode: this.getHostMode(),
            activeEditor: this.getActiveEditorLabel(),
            streamableHttp: true,
            authRequired: this.auth.isEnabled(),
            security: this.audit.getMetrics(),
            jobs: this.jobQueue.getSummary(),
            terminals: this.terminals.getSummary(),
            swarmAgents: this.swarmPool.getSummary(),
            fastCache: this.fastCache.getStats(),
            undoCount: this.undo.count(),
            extraServers: this.aggregator.getServerStatuses(),
          },
          { 'Cache-Control': 'no-store' },
        );
        return;
      }

      // Layer 2: Bearer authentication gate on all MCP & info endpoints
      const authResult = this.auth.verifyRequest(req);
      if (!authResult.ok) {
        this.audit.incBlockedAuth();
        this.audit.record({
          event: 'blocked_auth',
          ok: false,
          remote,
          detail: { statusCode: authResult.statusCode ?? 401, path: url.pathname, method },
        });
        this.sendJsonResponse(
          res,
          authResult.statusCode ?? 401,
          { error: authResult.error || 'Unauthorized' },
          { 'WWW-Authenticate': 'Bearer realm="gemini-enterprise-ide"' },
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/v1/bridge/info') {
        const allTools = this.getMergedToolsList();
        const tools = allTools.map(t => {
          const ann =
            t.annotations && typeof t.annotations === 'object'
              ? (t.annotations as Record<string, unknown>)
              : undefined;
          const readOnly = typeof ann?.readOnlyHint === 'boolean' ? ann.readOnlyHint : undefined;
          const destructive =
            typeof ann?.destructiveHint === 'boolean' ? ann.destructiveHint : undefined;
          return {
            name: t.name,
            description: t.description,
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(destructive !== undefined ? { destructive } : {}),
            inputSchema: t.inputSchema,
            ...(ann ? { annotations: ann } : {}),
          };
        });
        this.refreshSharedConfigSync();
        this.sendJsonResponse(
          res,
          200,
          {
            ok: true,
            server: HUB_SERVER_NAME,
            version: HUB_SERVER_VERSION,
            port: this.boundPort,
            platform: process.platform,
            arch: process.arch,
            hostMode: this.getHostMode(),
            activeEditor: this.getActiveEditorLabel(),
            streamableHttp: true,
            authRequired: this.auth.isEnabled(),
            builtInTools: HUB_TOOLS.length,
            toolCount: tools.length,
            tools,
            security: this.audit.getMetrics(),
            jobs: this.jobQueue.getSummary(),
            terminals: this.terminals.getSummary(),
            swarmAgents: this.swarmPool.getSummary(),
            fastCache: this.fastCache.getStats(),
            undoCount: this.undo.count(),
          },
          { 'Cache-Control': 'no-store' },
        );
        return;
      }

      if (url.pathname === '/swarm/agents' || url.pathname.startsWith('/swarm/agents/')) {
        const handled = await this.handleSwarmRestRequest(method, url, req, res, remote);
        if (handled) return;
      }

      if (url.pathname === '/mcp') {
        if (method === 'POST') {
          await this.handleStreamableMcpPost(req, res, remote);
          return;
        }
        if (method === 'DELETE') {
          const rawSid = req.headers['mcp-session-id'];
          const sid = Array.isArray(rawSid) ? rawSid[0] : rawSid;
          if (sid !== undefined && !SAFE_SESSION_ID_RE.test(sid)) {
            this.sendJsonResponse(res, 400, { error: 'Invalid Mcp-Session-Id header' });
            return;
          }
          if (sid && this.streamableSessions.delete(sid)) {
            this.emitState();
          }
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === 'GET') {
          this.sendJsonResponse(
            res,
            405,
            {
              error:
                'Method Not Allowed: standalone GET SSE stream is not offered on /mcp; use POST /mcp or legacy GET /sse',
            },
            { Allow: 'POST, DELETE, OPTIONS' },
          );
          return;
        }
      }

      if (method === 'GET' && url.pathname === '/sse') {
        const transport = new SSEServerTransport('/message', res);
        const server = this.createMcpSessionServer(remote);
        const sessionId = transport.sessionId;
        this.sessions.set(sessionId, { server, transport });

        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (this.sessions.delete(sessionId)) {
            this.emitState();
          }
          void server.close().catch(() => undefined);
        };

        res.on('close', cleanup);
        transport.onclose = cleanup;

        try {
          await server.connect(transport);
          this.emitState();
        } catch (err: unknown) {
          cleanup();
          this.logMsg(`SSE connect failed: ${(err as Error)?.message || err}`);
          if (!res.headersSent) {
            this.sendJsonResponse(res, 500, { error: 'Failed to establish SSE session' });
          }
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/message') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const session = sessionId ? this.sessions.get(sessionId) : undefined;
        if (!session) {
          this.sendJsonResponse(res, 404, {
            error: `Unknown sessionId: ${sessionId || '(missing)'}`,
          });
          return;
        }

        try {
          await session.transport.handlePostMessage(req, res);
        } catch (err: unknown) {
          this.logMsg(`POST /message error: ${(err as Error)?.message || err}`);
          if (!res.headersSent) {
            this.sendJsonResponse(res, 500, { error: (err as Error)?.message || String(err) });
          }
        }
        return;
      }

      this.sendJsonResponse(res, 404, { error: 'Not found' });
    } catch (err: unknown) {
      this.logMsg(`HTTP handler error: ${(err as Error)?.message || err}`);
      if (!res.headersSent) {
        this.sendJsonResponse(res, 500, { error: (err as Error)?.message || 'Internal server error' });
      }
    }
  }

  private createMcpSessionServer(remote?: string): Server {
    const server = new Server(
      { name: HUB_SERVER_NAME, version: HUB_SERVER_VERSION },
      { capabilities: { tools: {}, resources: {} } },
    );

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [],
    }));

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.getMergedToolsList(),
    }));

    server.setRequestHandler(CallToolRequestSchema, async request => {
      const name = request.params?.name;
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      return this.executeToolWithSecurity(name, args, remote);
    });

    return server;
  }

  private getRegistryPath(): string {
    return getDefaultRegistryPath(this.options.registryPath);
  }

  private getSharedConfigPath(): string | null {
    if (this.options.getSharedConfigPath) {
      try {
        const val = this.options.getSharedConfigPath();
        return typeof val === 'string' && val.trim().length > 0 ? path.resolve(val.trim()) : null;
      } catch {
        return null;
      }
    }
    const envConfig = process.env.GEMINI_IDE_CONFIG;
    if (typeof envConfig === 'string' && envConfig.trim().length > 0) {
      return getDefaultHubConfigPath();
    }
    if (this.options.securityStateDir) {
      return path.join(this.stateDir, 'config.json');
    }
    if (!this.persistSecurityState) {
      return null;
    }
    return getDefaultHubConfigPath();
  }

  private refreshSharedConfigSync(): HubSharedConfig | null {
    const cfgPath = this.getSharedConfigPath();
    if (!cfgPath) return null;
    let mtimeMs = -1;
    let size = -1;
    try {
      const st = fs.statSync(cfgPath);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // Missing config.json -> sentinel (-1, -1)
    }
    if (
      this.cachedSharedConfig &&
      this.cachedSharedConfig.path === cfgPath &&
      this.cachedSharedConfig.mtimeMs === mtimeMs &&
      this.cachedSharedConfig.size === size
    ) {
      return this.cachedSharedConfig.config;
    }
    const config = mtimeMs === -1 ? null : readHubSharedConfig(cfgPath);
    this.cachedSharedConfig = { path: cfgPath, mtimeMs, size, config };
    return config;
  }

  private async loadSharedConfigCached(): Promise<HubSharedConfig | null> {
    const cfgPath = this.getSharedConfigPath();
    if (!cfgPath) return null;
    let mtimeMs = -1;
    let size = -1;
    try {
      const st = await fs.promises.stat(cfgPath);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // Missing config.json -> sentinel (-1, -1)
    }
    if (
      this.cachedSharedConfig &&
      this.cachedSharedConfig.path === cfgPath &&
      this.cachedSharedConfig.mtimeMs === mtimeMs &&
      this.cachedSharedConfig.size === size
    ) {
      return this.cachedSharedConfig.config;
    }
    const config = mtimeMs === -1 ? null : readHubSharedConfig(cfgPath);
    this.cachedSharedConfig = { path: cfgPath, mtimeMs, size, config };
    return config;
  }

  private getHostMode(): 'vscode' | 'daemon' {
    return this.options.hostMode === 'daemon' ? 'daemon' : 'vscode';
  }

  private getPreferredEditorSetting(): SupportedEditor {
    if (this.options.getPreferredEditor) {
      try {
        const val = this.options.getPreferredEditor();
        if (typeof val === 'string' && SUPPORTED_EXTERNAL_EDITORS.has(val)) {
          return val as SupportedEditor;
        }
      } catch {
        // ignore option lookup failure
      }
    }
    const cachedCfg = this.refreshSharedConfigSync();
    if (cachedCfg && SUPPORTED_EXTERNAL_EDITORS.has(cachedCfg.editor)) {
      return cachedCfg.editor as SupportedEditor;
    }
    return 'auto';
  }

  private getNvimSocketSetting(): string {
    if (this.options.getNvimSocket) {
      try {
        const val = this.options.getNvimSocket();
        if (typeof val === 'string') return val.trim();
      } catch {
        // ignore option lookup failure
      }
    }
    return this.refreshSharedConfigSync()?.nvimSocket ?? '';
  }

  private getActiveEditorLabel(): string {
    if (this.getHostMode() === 'vscode') {
      return 'vscode';
    }
    const pref = this.getPreferredEditorSetting();
    if (pref !== 'auto') {
      return pref;
    }
    const live = this.cachedRegistry?.instances;
    if (live && live.length > 0) {
      return 'vscode';
    }
    if (this.getNvimSocketSetting().length > 0) {
      return 'nvim';
    }
    return 'auto';
  }

  private isTmuxObserverEnabled(): boolean {
    if (this.options.isTmuxObserverEnabled) {
      try {
        return this.options.isTmuxObserverEnabled() !== false;
      } catch {
        return true;
      }
    }
    const cfg = this.refreshSharedConfigSync();
    if (cfg) {
      return cfg.enableTmuxObserver;
    }
    return true;
  }

  private getTmuxRedactionOpts() {
    return {
      redactFn: (text: string) => redactSecrets(text, this.getLiveSecretStrings()),
      onRedacted: (n: number) => this.audit.addRedactedSecrets(n),
    };
  }

  private getRawAutoScanRoots(): string[] {
    try {
      const val = this.options.getAutoScanRoots();
      return Array.isArray(val) ? val : [];
    } catch {
      return [];
    }
  }

  private async getWorkspaceContext(probeHealth: boolean): Promise<WorkspaceContext> {
    const now = Date.now();
    const registryPath = this.getRegistryPath();

    let liveInstances: LiveBridgeInstance[];
    let registryHit = false;

    if (!probeHealth) {
      let mtimeMs = -1;
      let size = -1;
      try {
        const st = await fs.promises.stat(registryPath);
        mtimeMs = st.mtimeMs;
        size = st.size;
      } catch {
        // Missing registry file -> sentinel (-1, -1)
      }

      if (
        this.cachedRegistry &&
        this.cachedRegistry.path === registryPath &&
        this.cachedRegistry.mtimeMs === mtimeMs &&
        this.cachedRegistry.size === size &&
        now - this.cachedRegistry.checkedAt < REGISTRY_CACHE_TTL_MS
      ) {
        liveInstances = this.cachedRegistry.instances;
        registryHit = true;
      } else {
        liveInstances = await loadLiveInstances(registryPath, false);
        this.cachedRegistry = { path: registryPath, mtimeMs, size, checkedAt: now, instances: liveInstances };
      }
    } else {
      liveInstances = await loadLiveInstances(registryPath, true);
      let mtimeMs = -1;
      let size = -1;
      try {
        const st = await fs.promises.stat(registryPath);
        mtimeMs = st.mtimeMs;
        size = st.size;
      } catch {
        // ignore
      }
      this.cachedRegistry = { path: registryPath, mtimeMs, size, checkedAt: now, instances: liveInstances };
    }

    const sharedConfig = await this.loadSharedConfigCached();
    const rawSeen = new Set<string>();
    const rawConfigured: string[] = [];
    for (const rawEntry of [
      ...this.getRawAutoScanRoots(),
      ...(sharedConfig?.workspaces ?? []),
      ...(sharedConfig?.autoScanRoots ?? []),
    ]) {
      if (typeof rawEntry !== 'string' || rawEntry.trim().length === 0) continue;
      const trimmed = rawEntry.trim();
      const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
      if (rawSeen.has(key)) continue;
      rawSeen.add(key);
      rawConfigured.push(trimmed);
    }
    const scanKey = `${rawConfigured.join('\0')}\x01${process.env.AUTO_SCAN_ROOTS || ''}`;
    let configuredRoots: string[];
    let autoScanRepos: DiscoveredRepo[];
    let autoScanHit = false;

    if (!probeHealth && this.cachedAutoScan && this.cachedAutoScan.key === scanKey && now < this.cachedAutoScan.expiresAt) {
      configuredRoots = this.cachedAutoScan.configuredRoots;
      autoScanRepos = this.cachedAutoScan.autoScanRepos;
      autoScanHit = true;
    } else {
      configuredRoots = parseAutoScanRootsList(rawConfigured);
      autoScanRepos = discoverAutoScanRepos(configuredRoots);
      this.cachedAutoScan = {
        key: scanKey,
        expiresAt: now + AUTOSCAN_CACHE_TTL_MS,
        configuredRoots,
        autoScanRepos,
      };
    }

    if (
      registryHit &&
      autoScanHit &&
      this.cachedWorkspaceCtx &&
      this.cachedWorkspaceCtx.registryRef === liveInstances &&
      this.cachedWorkspaceCtx.autoScanRef === autoScanRepos
    ) {
      return this.cachedWorkspaceCtx.ctx;
    }

    const allowedRoots = getAllowedRoots(liveInstances, autoScanRepos, configuredRoots);
    const ctx: WorkspaceContext = {
      liveInstances,
      autoScanRepos,
      configuredRoots,
      allowedRoots,
      rootsAlreadyCanonical: true,
    };
    this.cachedWorkspaceCtx = {
      registryRef: liveInstances,
      autoScanRef: autoScanRepos,
      ctx,
    };
    return ctx;
  }

  private async resolveSecureWorkspacePath(
    inputPath: unknown,
    ctx: WorkspaceContext,
    workspaceId: string | undefined,
    mode: 'read' | 'write' | 'stat',
  ): Promise<{ resolved: string; matchedRoot: string; relPosix: string }> {
    const block = (msg: string): never => {
      this.audit.incBlockedPath();
      throw new PathPolicyError(msg);
    };

    if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
      throw new HubHttpError(400, 'Parameter "path" is required and must be a non-empty string.', 'invalid_path');
    }

    try {
      validateRawPathHygiene(inputPath);
    } catch (err: unknown) {
      this.audit.incBlockedPath();
      throw err;
    }

    let resolved: string;
    try {
      resolved = resolveSafePath(inputPath, ctx.allowedRoots, workspaceId, ctx);
    } catch (err: unknown) {
      this.audit.incBlockedPath();
      throw err;
    }

    const matchedRoot = ctx.allowedRoots.find(r => isPathInsideRoot(resolved, r));
    if (!matchedRoot) {
      block(`Access denied: path "${inputPath}" resolves outside allowed workspace roots.`);
    }

    const candidateAbs = path.isAbsolute(inputPath)
      ? stripWinExtendedPrefix(path.resolve(inputPath))
      : path.resolve(resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx), inputPath);

    if (
      (await isSymlinkOrJunction(candidateAbs)) ||
      (normalizePathForCompare(resolved) !== normalizePathForCompare(candidateAbs) &&
        (await isSymlinkOrJunction(resolved)))
    ) {
      block(`Access denied: symlinks and junctions are forbidden ("${inputPath}").`);
    }

    // Walk ancestors of candidateAbs up to matchedRoot to catch intermediate symlinks/junctions
    let cur = path.dirname(candidateAbs);
    const rootCmp = normalizePathForCompare(matchedRoot!);
    for (let i = 0; i < 64; i++) {
      if (!isPathInsideRoot(cur, matchedRoot!) || normalizePathForCompare(cur) === rootCmp) {
        break;
      }
      if (await isSymlinkOrJunction(cur)) {
        block(`Access denied: path traverses a symlink or junction ("${inputPath}").`);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    // Also walk ancestors of resolved up to matchedRoot (if candidateAbs wasn't under matchedRoot due to unresolved alias)
    let curRes = path.dirname(resolved);
    for (let i = 0; i < 64; i++) {
      if (!isPathInsideRoot(curRes, matchedRoot!) || normalizePathForCompare(curRes) === rootCmp) {
        break;
      }
      if (await isSymlinkOrJunction(curRes)) {
        block(`Access denied: path traverses a symlink or junction ("${inputPath}").`);
      }
      const parent = path.dirname(curRes);
      if (parent === curRes) break;
      curRes = parent;
    }

    if (mode === 'read' || mode === 'write') {
      try {
        const st = await fs.promises.lstat(resolved);
        if (isHardlinkedFile(st)) {
          block(`Access denied: hardlinked files (nlink > 1) are forbidden ("${inputPath}").`);
        }
      } catch {
        // ENOENT handled by the calling tool handler
      }
    }

    const relPosix = toPosixRelative(matchedRoot!, resolved);
    if (isSensitiveWorkspacePath(resolved, relPosix)) {
      const allowRead =
        (mode === 'read' || mode === 'stat') && this.options.isSensitiveReadAllowed?.() === true;
      if (!allowRead) {
        block(
          mode === 'write'
            ? `Access denied: modifying protected workspace path "${relPosix}" is always blocked.`
            : `Access denied: reading protected workspace path "${relPosix}" requires geminiIde.allowSensitiveRead = true.`,
        );
      }
    }

    return { resolved, matchedRoot: matchedRoot!, relPosix };
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    switch (name) {
      case 'vscode_list_workspaces':
        return this.handleListWorkspaces();
      case 'vscode_get_active_selection':
        return this.handleGetActiveSelection(args);
      case 'vscode_get_diagnostics':
        return this.handleGetDiagnostics(args);
      case 'vscode_get_open_tabs':
        return this.handleGetOpenTabs(args);
      case 'vscode_open_file':
        return this.handleOpenFile(args);
      case 'vscode_apply_edit':
        return this.handleApplyEdit(args);
      case 'repo_list_files':
        return this.handleRepoListFiles(args);
      case 'repo_read_file':
        return this.handleRepoReadFile(args);
      case 'repo_read_files':
        return this.handleRepoReadFiles(args);
      case 'repo_search_text':
        return this.handleRepoSearchText(args);
      case 'repo_write_file':
        return this.handleRepoWriteFile(args);
      case 'repo_stat':
        return this.handleRepoStat(args);
      case 'repo_read_image':
        return this.handleRepoReadImage(args);
      case 'repo_patch_file':
        return this.handleRepoPatchFile(args);
      case 'repo_move':
        return this.handleRepoMove(args);
      case 'repo_delete':
        return this.handleRepoDelete(args);
      case 'repo_undo_edit':
        return this.handleRepoUndoEdit(args);
      case 'exec_tool':
        return this.handleExecTool(args);
      case 'job_submit':
        return this.handleJobSubmit(args);
      case 'job_wait':
        return this.handleJobWait(args);
      case 'job_status':
        return this.handleJobStatus(args);
      case 'job_list':
        return this.handleJobList(args);
      case 'job_cancel':
        return this.handleJobCancel(args);
      case 'terminal_list':
        return this.handleTerminalList(args);
      case 'terminal_open':
        return this.handleTerminalOpen(args);
      case 'terminal_run':
        return this.handleTerminalRun(args);
      case 'terminal_send_input':
        return this.handleTerminalSendInput(args);
      case 'terminal_read_output':
        return this.handleTerminalReadOutput(args);
      case 'terminal_close':
        return this.handleTerminalClose(args);
      case 'project_diagnostics':
        return this.handleProjectDiagnostics(args);
      case 'editor_open_file':
        return this.handleEditorOpenFile(args);
      case 'repo_worktree_manage':
        return this.handleRepoWorktreeManage(args);
      case 'repo_run_command':
        return this.handleRepoRunCommand(args);
      case 'swarm_dispatch_cli':
        return this.handleSwarmDispatchCli(args);
      case 'swarm_cli_spawn':
        return this.handleSwarmCliSpawn(args);
      case 'swarm_cli_wait':
        return this.handleSwarmCliWait(args);
      case 'swarm_cli_status':
        return this.handleSwarmCliStatus(args);
      case 'swarm_cli_logs':
        return this.handleSwarmCliLogs(args);
      case 'swarm_cli_cancel':
        return this.handleSwarmCliCancel(args);
      case 'swarm_worktree_merge':
        return this.handleSwarmWorktreeMerge(args);
      default:
        if (this.aggregator.hasAggregatedTool(name)) {
          return this.aggregator.callAggregatedTool(name, args);
        }
        return errorResult(`Unknown tool: "${name}"`);
    }
  }

  private async handleListWorkspaces(): Promise<ToolResult> {
    const ctx = await this.getWorkspaceContext(true);
    return okResult({
      liveInstances: ctx.liveInstances.map(sanitizeInstanceForOutput),
      autoDiscoveredRepos: ctx.autoScanRepos,
      autoScanRoots: ctx.configuredRoots,
      allowedRoots: ctx.allowedRoots,
    });
  }

  private async handleGetActiveSelection(args: Record<string, unknown>): Promise<ToolResult> {
    const liveInstances = await loadLiveInstances(this.getRegistryPath(), true);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const inst = selectVsCodeInstance(liveInstances, workspaceId);
    const state = await callBridge(inst, 'GET', '/state');

    let activeEditor = (state.activeEditor as Record<string, unknown> | null) ?? null;
    if (activeEditor && typeof activeEditor === 'object') {
      activeEditor = { ...activeEditor };
      const sel = activeEditor.selection as Record<string, unknown> | undefined;
      if (sel && typeof sel.text === 'string' && sel.text.length > MAX_SNIPPET_CHARS) {
        activeEditor.selection = {
          ...sel,
          text: sel.text.slice(0, MAX_SNIPPET_CHARS),
          truncated: true,
        };
      }
      if (
        typeof activeEditor.contextSnippet === 'string' &&
        activeEditor.contextSnippet.length > MAX_SNIPPET_CHARS
      ) {
        activeEditor.contextSnippet = activeEditor.contextSnippet.slice(0, MAX_SNIPPET_CHARS);
        activeEditor.snippetTruncated = true;
      }
    }

    return okResult({
      workspaceId: inst.id,
      focused: Boolean(state.focused ?? inst.focused),
      folders: state.folders ?? inst.folders,
      activeEditor,
    });
  }

  private async resolveDiagnosticsTarget(
    rawPath: unknown,
    ctx: WorkspaceContext,
    workspaceId: string | undefined,
  ): Promise<{ safePath?: string; diagCwd: string; filterFile?: string }> {
    if (rawPath !== undefined) {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        throw new Error('Parameter "path" must be a non-empty string when provided.');
      }
      const resolvedInfo = await this.resolveSecureWorkspacePath(rawPath, ctx, workspaceId, 'stat');
      const resolvedPath = resolvedInfo.resolved;
      try {
        const st = await fs.promises.stat(resolvedPath);
        if (st.isDirectory()) {
          return { safePath: resolvedPath, diagCwd: resolvedPath };
        }
      } catch {
        // Non-existent file target falls back to closest manifest root below.
      }
      const manifests = ['tsconfig.json', 'pyproject.toml', 'ruff.toml', '.ruff.toml', 'go.mod', 'Cargo.toml'];
      let cursor = path.dirname(resolvedPath);
      const stopRoot = resolvedInfo.matchedRoot;
      let diagCwd = stopRoot;
      while (isPathInsideRoot(cursor, stopRoot)) {
        if (manifests.some(m => fs.existsSync(path.join(cursor, m)))) {
          diagCwd = cursor;
          break;
        }
        const parent = path.dirname(cursor);
        if (parent === cursor || normalizePathForCompare(cursor) === normalizePathForCompare(stopRoot)) {
          break;
        }
        cursor = parent;
      }
      return { safePath: resolvedPath, diagCwd, filterFile: resolvedPath };
    }
    const diagCwd = resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);
    return { diagCwd };
  }

  private findOwningVsCodeInstanceForTarget(
    ctx: WorkspaceContext,
    targetDirOrFile: string,
    workspaceId: string | undefined,
    hadExplicitPath: boolean,
  ): LiveBridgeInstance | null {
    if (ctx.liveInstances.length === 0) return null;
    if (hadExplicitPath) {
      return findInstanceForPath(targetDirOrFile, ctx.liveInstances, workspaceId);
    }
    if (workspaceId) {
      return (
        findInstanceForPath(targetDirOrFile, ctx.liveInstances, workspaceId) ||
        ctx.liveInstances.find(inst => {
          const trimmed = workspaceId.trim();
          const lower = trimmed.toLowerCase();
          return inst.id === trimmed || inst.folders.some(f => f.name.toLowerCase() === lower);
        }) ||
        null
      );
    }
    return findInstanceForPath(targetDirOrFile, ctx.liveInstances, undefined) || ctx.liveInstances[0];
  }

  private async runFallbackDiagnostics(
    diagCwd: string,
    filterFile: string | undefined,
    opts: { tool: 'auto' | 'tsc' | 'ruff' | 'go' | 'cargo'; severity?: 'all' | 'error' | 'warning'; maxItems: number },
  ): Promise<{
    source: 'neovim' | 'cli';
    runner: string;
    cwd: string;
    totalCount: number;
    truncated: boolean;
    durationMs: number;
    diagnostics: Array<Record<string, unknown>>;
    note?: string;
    socket?: string;
    activeFile?: string | null;
  }> {
    const filterByTargetAndSeverity = <
      T extends { file?: string; severity?: string },
    >(
      list: T[],
      baseDir: string,
    ): T[] => {
      const targetNorm = filterFile ? normalizePathForCompare(filterFile) : null;
      return list.filter(item => {
        if (targetNorm && item.file) {
          const itemAbs = path.isAbsolute(item.file) ? item.file : path.resolve(baseDir, item.file);
          if (normalizePathForCompare(itemAbs) !== targetNorm) {
            return false;
          }
        }
        if (opts.severity && opts.severity !== 'all' && item.severity && item.severity !== opts.severity) {
          return false;
        }
        return true;
      });
    };

    const nvimSocket = this.getNvimSocketSetting();
    if (opts.tool === 'auto' && nvimSocket.length > 0) {
      const nvimRes = await queryNeovimContext(nvimSocket);
      if (nvimRes.ok) {
        const filtered = filterByTargetAndSeverity(nvimRes.diagnostics, diagCwd);
        return {
          source: 'neovim',
          runner: 'neovim',
          cwd: diagCwd,
          socket: nvimRes.socket,
          activeFile: nvimRes.activeFile,
          totalCount: filtered.length,
          truncated: filtered.length > opts.maxItems,
          durationMs: 0,
          diagnostics: filtered.slice(0, opts.maxItems) as unknown as Array<Record<string, unknown>>,
        };
      }
    }

    const cliRes = await detectAndRunCliDiagnostics(diagCwd, {
      tool: opts.tool,
      maxItems: filterFile || (opts.severity && opts.severity !== 'all') ? 200 : opts.maxItems,
    });
    const filtered = filterByTargetAndSeverity(cliRes.diagnostics, cliRes.cwd);
    const limited = filtered.slice(0, opts.maxItems);
    return {
      source: 'cli',
      runner: cliRes.runner,
      cwd: cliRes.cwd,
      totalCount: filtered.length,
      truncated: cliRes.truncated || filtered.length > opts.maxItems,
      durationMs: cliRes.durationMs,
      diagnostics: limited as unknown as Array<Record<string, unknown>>,
      ...(cliRes.note ? { note: cliRes.note } : {}),
    };
  }

  private async handleGetDiagnostics(args: Record<string, unknown>): Promise<ToolResult> {
    const severity = typeof args.severity === 'string' ? args.severity : 'all';
    if (!['all', 'error', 'warning'].includes(severity)) {
      return errorResult('Invalid severity: must be "all", "error", or "warning".');
    }

    const ctx = await this.getWorkspaceContext(true);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    if (ctx.liveInstances.length === 0 && ctx.allowedRoots.length === 0) {
      return errorResult(noVsCodeMessage());
    }

    const target = await this.resolveDiagnosticsTarget(args.path, ctx, workspaceId);
    const inst = this.findOwningVsCodeInstanceForTarget(
      ctx,
      target.safePath ?? target.diagCwd,
      workspaceId,
      args.path !== undefined,
    );

    if (inst) {
      const params = new URLSearchParams({ severity });
      if (target.safePath) params.set('path', target.safePath);
      try {
        const data = await callBridge(inst, 'GET', `/diagnostics?${params.toString()}`);
        const items = Array.isArray(data.items) ? data.items.slice(0, 200) : [];
        return okResult({
          workspaceId: inst.id,
          total: typeof data.total === 'number' ? data.total : items.length,
          items,
        });
      } catch (err: unknown) {
        if (ctx.allowedRoots.length === 0) {
          throw err;
        }
      }
    }

    const fallback = await this.runFallbackDiagnostics(target.diagCwd, target.filterFile, {
      tool: 'auto',
      severity: severity as 'all' | 'error' | 'warning',
      maxItems: 200,
    });
    return okResult({
      workspaceId: null,
      fallback: true,
      source: fallback.source,
      runner: fallback.runner,
      cwd: fallback.cwd,
      total: fallback.totalCount,
      truncated: fallback.truncated,
      items: fallback.diagnostics,
      ...(fallback.note ? { note: fallback.note } : {}),
    });
  }

  private async handleProjectDiagnostics(args: Record<string, unknown>): Promise<ToolResult> {
    const toolRaw = typeof args.tool === 'string' ? args.tool.trim() : 'auto';
    if (!SUPPORTED_DIAG_TOOLS.has(toolRaw)) {
      return errorResult('Parameter "tool" must be one of "auto", "tsc", "ruff", "go", or "cargo".');
    }
    const maxItems = args.maxItems !== undefined ? clampInt(args.maxItems, 1, 200, 100) : 100;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const ctx = await this.getWorkspaceContext(true);
    const target = await this.resolveDiagnosticsTarget(args.path, ctx, workspaceId);

    if (toolRaw === 'auto') {
      const inst = this.findOwningVsCodeInstanceForTarget(
        ctx,
        target.safePath ?? target.diagCwd,
        workspaceId,
        args.path !== undefined,
      );
      if (inst) {
        const params = new URLSearchParams({ severity: 'all' });
        if (target.safePath) params.set('path', target.safePath);
        try {
          const data = await callBridge(inst, 'GET', `/diagnostics?${params.toString()}`);
          const rawItems = Array.isArray(data.items) ? data.items : [];
          const items = rawItems.slice(0, maxItems);
          const totalCount = typeof data.total === 'number' ? data.total : rawItems.length;
          return okResult({
            ok: true,
            source: 'vscode',
            runner: 'vscode',
            workspaceId: inst.id,
            cwd: target.diagCwd,
            totalCount,
            truncated: totalCount > items.length || rawItems.length > items.length,
            diagnostics: items,
          });
        } catch {
          // Fall through cleanly to Neovim RPC or CLI diagnostics if VS Code window closed mid-call.
        }
      }
    }

    const fallback = await this.runFallbackDiagnostics(target.diagCwd, target.filterFile, {
      tool: toolRaw as 'auto' | 'tsc' | 'ruff' | 'go' | 'cargo',
      maxItems,
    });
    return okResult({
      ok: true,
      ...fallback,
    });
  }

  private async handleGetOpenTabs(args: Record<string, unknown>): Promise<ToolResult> {
    const liveInstances = await loadLiveInstances(this.getRegistryPath(), true);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const inst = selectVsCodeInstance(liveInstances, workspaceId);
    const state = await callBridge(inst, 'GET', '/state');
    const openTabs = Array.isArray(state.openTabs) ? state.openTabs : [];
    const activeEditor = state.activeEditor as { path?: string } | null | undefined;

    return okResult({
      workspaceId: inst.id,
      focused: Boolean(state.focused ?? inst.focused),
      activeFile: activeEditor?.path ?? inst.activeFile ?? null,
      openTabs,
    });
  }

  private async openFileWithEditorOrVsCode(
    args: Record<string, unknown>,
    requestedEditor: SupportedEditor,
    includeFallbackFlag: boolean,
  ): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }
    const line = args.line !== undefined ? clampInt(args.line, 1, 10_000_000, 1) : undefined;
    const column = args.column !== undefined ? clampInt(args.column, 1, 1_000_000, 1) : undefined;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const ctx = await this.getWorkspaceContext(true);
    if (ctx.liveInstances.length === 0 && ctx.allowedRoots.length === 0) {
      return errorResult(noVsCodeMessage());
    }

    const safePath = (await this.resolveSecureWorkspacePath(args.path, ctx, workspaceId, 'read')).resolved;
    if ((requestedEditor === 'auto' || requestedEditor === 'vscode') && ctx.liveInstances.length > 0) {
      const inst = findInstanceForPath(safePath, ctx.liveInstances, workspaceId);
      if (inst) {
        const payload: Record<string, unknown> = { path: safePath };
        if (line !== undefined) payload.line = line;
        if (column !== undefined) payload.column = column;
        const result = await callBridge(inst, 'POST', '/open-file', payload);
        return okResult({
          editor: 'vscode',
          opened: true,
          workspaceId: inst.id,
          path: safePath,
          ...result,
        });
      }
    }

    const extRes = await openFileInExternalEditor(safePath, {
      editor: requestedEditor,
      line,
      column,
      nvimSocket: this.getNvimSocketSetting(),
    });
    if (!extRes.ok) {
      return errorResult(extRes.message);
    }
    return okResult({
      ...(includeFallbackFlag ? { fallback: true } : {}),
      ...extRes,
    });
  }

  private async handleOpenFile(args: Record<string, unknown>): Promise<ToolResult> {
    return this.openFileWithEditorOrVsCode(args, this.getPreferredEditorSetting(), true);
  }

  private async handleEditorOpenFile(args: Record<string, unknown>): Promise<ToolResult> {
    let requestedEditor: SupportedEditor;
    if (args.editor !== undefined) {
      if (typeof args.editor !== 'string' || !SUPPORTED_EXTERNAL_EDITORS.has(args.editor.trim())) {
        return errorResult(
          'Parameter "editor" must be one of "auto", "vscode", "cursor", "nvim", "vim", "idea", "webstorm", "pycharm", "zed", "subl", or "none".',
        );
      }
      requestedEditor = args.editor.trim() as SupportedEditor;
    } else {
      requestedEditor = this.getPreferredEditorSetting();
    }
    return this.openFileWithEditorOrVsCode(args, requestedEditor, false);
  }

  private async handleApplyEdit(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }
    if (typeof args.newText !== 'string') {
      return errorResult('Parameter "newText" is required and must be a string.');
    }
    if (args.newText.length > MAX_EDIT_TEXT_CHARS) {
      return errorResult(
        `Parameter "newText" exceeds maximum length of ${MAX_EDIT_TEXT_CHARS} characters.`,
      );
    }

    const hasOldTextParam = args.oldText !== undefined;
    const hasRange = args.startLine !== undefined || args.endLine !== undefined;

    if (hasOldTextParam && hasRange) {
      return errorResult(
        'Conflicting edit parameters: provide EITHER "oldText" OR ("startLine" and "endLine"), not both.',
      );
    }
    if (!hasOldTextParam && !hasRange) {
      return errorResult(
        'Provide either non-empty "oldText" (exact unique text to replace) OR both "startLine" and "endLine" (1-based inclusive line range).',
      );
    }
    if (hasOldTextParam && (typeof args.oldText !== 'string' || args.oldText.length === 0)) {
      return errorResult('Parameter "oldText" must be a non-empty string.');
    }

    let startLine: number | undefined;
    let endLine: number | undefined;
    if (hasRange) {
      startLine = Number(args.startLine);
      endLine = Number(args.endLine);
      if (
        !Number.isInteger(startLine) ||
        !Number.isInteger(endLine) ||
        startLine < 1 ||
        endLine < startLine
      ) {
        return errorResult('Line range requires positive integers with endLine >= startLine.');
      }
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(true);
    if (ctx.liveInstances.length === 0) {
      return errorResult(noVsCodeMessage());
    }

    const safePath = (await this.resolveSecureWorkspacePath(args.path, ctx, workspaceId, 'write')).resolved;
    const inst = findInstanceForPath(safePath, ctx.liveInstances, workspaceId);
    if (!inst) {
      return errorResult(
        `No open VS Code window owns "${safePath}". Open its repository folder in VS Code to apply edits with native Undo.`,
      );
    }

    const body: Record<string, unknown> = {
      path: safePath,
      newText: args.newText,
      save: args.save !== undefined ? Boolean(args.save) : true,
    };
    if (hasOldTextParam) {
      body.oldText = args.oldText;
    } else {
      body.startLine = startLine;
      body.endLine = endLine;
    }

    const result = await callBridge(inst, 'POST', '/apply-edit', body);
    this.fastCache.invalidatePath(safePath);
    this.fastCache.invalidateAllDirs();
    return okResult({ workspaceId: inst.id, path: safePath, ...result });
  }

  private async handleRepoListFiles(args: Record<string, unknown>): Promise<ToolResult> {
    const ctx = await this.getWorkspaceContext(false);
    const maxDepth = clampInt(args.maxDepth, 0, 8, 2);
    const maxEntries = clampInt(args.maxEntries, 1, MAX_LIST_ENTRIES, 200);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const allowSensitive = this.options.isSensitiveReadAllowed?.() === true;

    const targetDir =
      typeof args.path === 'string' && args.path.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.path, ctx, workspaceId, 'read')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    const matchedRoot =
      ctx.allowedRoots.find(r => isPathInsideRoot(targetDir, r)) ?? targetDir;

    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(targetDir);
    } catch {
      return errorResult(`Directory not found: "${targetDir}"`);
    }
    if (stat.isSymbolicLink() || (await isSymlinkOrJunction(targetDir))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${targetDir}").`);
    }
    if (!stat.isDirectory()) {
      return errorResult(`Path is not a directory: "${targetDir}"`);
    }

    interface CachedDirListResult {
      root: string;
      maxDepth: number;
      maxEntries: number;
      truncated: boolean;
      engine: 'rg' | 'node';
      count: number;
      entries: Array<{ path: string; type: 'file' | 'dir' }>;
    }

    const dirCacheKey = `${normalizePathForCompare(targetDir)}\0${normalizePathForCompare(matchedRoot)}\0${maxDepth}\0${maxEntries}\0${allowSensitive ? '1' : '0'}`;
    const cachedDir = this.fastCache.getDirList<CachedDirListResult>(dirCacheKey, stat.mtimeMs);
    if (cachedDir) {
      return okResult({
        ...cachedDir,
        durationMs: 0,
        cached: true,
      });
    }

    const fastLimit = Math.min(Math.max(maxEntries * 4, 400), 2000);
    const fastList: FastFileListResult = await listWorkspaceFilesFast({
      targetDir,
      baseForRel: targetDir,
      maxFiles: fastLimit,
      skipDirNames: SKIP_DIR_NAMES,
      allowSensitiveRead: allowSensitive,
      isSensitive: absPath =>
        isSensitiveWorkspacePath(absPath, toPosixRelative(matchedRoot, absPath)),
    });

    const entryMap = new Map<string, 'file' | 'dir'>();
    for (const relFile of fastList.files) {
      const parts = relFile.split('/').filter(Boolean);
      if (parts.length === 0) continue;
      const maxDirDepth = Math.min(parts.length - 2, maxDepth);
      for (let d = 0; d <= maxDirDepth; d++) {
        const dirRel = parts.slice(0, d + 1).join('/');
        if (!entryMap.has(dirRel)) {
          entryMap.set(dirRel, 'dir');
        }
      }
      if (parts.length - 1 <= maxDepth) {
        entryMap.set(relFile, 'file');
      }
    }

    // Ensure immediate top-level entries (including empty directories) are always visible.
    try {
      const topDirents = await fs.promises.readdir(targetDir, { withFileTypes: true });
      for (const d of topDirents) {
        if (SKIP_DIR_NAMES.has(d.name)) continue;
        if (d.isSymbolicLink()) continue;
        if (entryMap.has(d.name)) continue;
        const full = path.join(targetDir, d.name);
        if (await isSymlinkOrJunction(full)) continue;
        const isDir = d.isDirectory();
        const isFile = d.isFile();
        if (!isDir && !isFile) continue;
        const relFromRoot = toPosixRelative(matchedRoot, full);
        if (!allowSensitive && isSensitiveWorkspacePath(full, relFromRoot)) {
          continue;
        }
        entryMap.set(d.name, isDir ? 'dir' : 'file');
      }
    } catch {
      // Ignore top-level empty-dir supplement errors; fastList already succeeded.
    }

    const allEntries: Array<{ path: string; type: 'file' | 'dir' }> = Array.from(
      entryMap.entries(),
      ([p, type]) => ({ path: p, type }),
    );
    allEntries.sort((a, b) => a.path.localeCompare(b.path));

    const truncated = fastList.truncated || allEntries.length > maxEntries;
    const entries = allEntries.slice(0, maxEntries);

    const payload: CachedDirListResult = {
      root: targetDir,
      maxDepth,
      maxEntries,
      truncated,
      engine: fastList.engine,
      count: entries.length,
      entries,
    };
    this.fastCache.setDirList(dirCacheKey, payload, stat.mtimeMs);

    return okResult({
      ...payload,
      durationMs: fastList.durationMs,
      cached: false,
    });
  }

  private async handleRepoReadFile(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }

    const ctx = await this.getWorkspaceContext(false);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const safePath = (await this.resolveSecureWorkspacePath(args.path, ctx, workspaceId, 'read')).resolved;

    let preStat: fs.Stats;
    try {
      preStat = await fs.promises.lstat(safePath);
    } catch {
      return errorResult(`File not found: "${safePath}"`);
    }
    if (preStat.isSymbolicLink()) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${safePath}").`);
    }
    if (!preStat.isFile()) {
      return errorResult(`Path is not a file: "${safePath}"`);
    }
    if (isHardlinkedFile(preStat)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: hardlinked files (nlink > 1) are forbidden ("${safePath}").`);
    }
    if (preStat.size > MAX_READ_FILE_BYTES) {
      return errorResult(
        `File "${safePath}" is ${preStat.size} bytes (exceeds ${MAX_READ_FILE_BYTES} byte safety limit).`,
      );
    }

    let text: string;
    let cached = false;
    const cachedText = this.fastCache.getFile(safePath, preStat.mtimeMs, preStat.size);
    if (cachedText !== null) {
      text = cachedText;
      cached = true;
    } else {
      let fh: fs.promises.FileHandle;
      try {
        fh = await fs.promises.open(safePath, 'r');
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EISDIR') {
          return errorResult(`Path is not a file: "${safePath}"`);
        }
        return errorResult(`File not found: "${safePath}"`);
      }

      let buf: Buffer;
      let fhStat: fs.Stats;
      try {
        fhStat = await fh.stat();
        if (!fhStat.isFile()) {
          return errorResult(`Path is not a file: "${safePath}"`);
        }
        if (isHardlinkedFile(fhStat)) {
          this.audit.incBlockedPath();
          return errorResult(`Access denied: hardlinked files (nlink > 1) are forbidden ("${safePath}").`);
        }
        if (fhStat.size > MAX_READ_FILE_BYTES) {
          return errorResult(
            `File "${safePath}" is ${fhStat.size} bytes (exceeds ${MAX_READ_FILE_BYTES} byte safety limit).`,
          );
        }
        buf = await fh.readFile();
      } finally {
        await fh.close().catch(() => undefined);
      }

      if (isLikelyBinaryBuffer(buf)) {
        return errorResult(`File "${safePath}" appears to be binary and cannot be read as UTF-8 text.`);
      }

      text = buf.toString('utf8');
      this.fastCache.setFile(safePath, fhStat.mtimeMs, fhStat.size, text);
    }

    const lines = text.length === 0 ? [] : text.split(/\r?\n/);
    const totalLines = lines.length;

    const startLine = clampInt(args.startLine, 1, 10_000_000, 1);
    if (totalLines === 0 || startLine > totalLines) {
      return okResult({
        path: safePath,
        totalLines,
        startLine,
        endLine: totalLines,
        truncated: false,
        cached,
        content: '',
      });
    }

    const requestedEnd =
      args.endLine !== undefined
        ? clampInt(args.endLine, startLine, startLine + MAX_READ_LINES - 1, startLine + DEFAULT_READ_LINES - 1)
        : startLine + DEFAULT_READ_LINES - 1;
    const maxAllowedEnd = Math.min(totalLines, startLine + MAX_READ_LINES - 1, requestedEnd);

    const selectedLines: string[] = [];
    let byteCount = 0;
    let byteTruncated = false;

    for (let lineNo = startLine; lineNo <= maxAllowedEnd; lineNo++) {
      const lineText = lines[lineNo - 1];
      const sepBytes = selectedLines.length > 0 ? 1 : 0;
      const lineBytes = Buffer.byteLength(lineText, 'utf8');
      if (byteCount + sepBytes + lineBytes > MAX_READ_OUTPUT_BYTES) {
        if (selectedLines.length === 0) {
          selectedLines.push(
            Buffer.from(lineText, 'utf8').subarray(0, MAX_READ_OUTPUT_BYTES).toString('utf8'),
          );
        }
        byteTruncated = true;
        break;
      }
      selectedLines.push(lineText);
      byteCount += sepBytes + lineBytes;
    }

    const actualEndLine =
      selectedLines.length > 0 ? startLine + selectedLines.length - 1 : Math.min(startLine, totalLines);
    const truncated = byteTruncated || actualEndLine < totalLines;

    return okResult({
      path: safePath,
      totalLines,
      startLine,
      endLine: actualEndLine,
      truncated,
      cached,
      content: selectedLines.join('\n'),
    });
  }

  private async handleRepoReadFiles(args: Record<string, unknown>): Promise<ToolResult> {
    if (!Array.isArray(args.files) || args.files.length === 0 || args.files.length > MAX_BATCH_READ_FILES) {
      return errorResult(
        `Parameter "files" must be a non-empty array of 1..${MAX_BATCH_READ_FILES} file descriptors.`,
      );
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const maxTotalBytes = clampInt(
      args.maxTotalBytes,
      MIN_BATCH_READ_BYTES,
      MAX_BATCH_READ_BYTES,
      MAX_BATCH_READ_BYTES,
    );
    const ctx = await this.getWorkspaceContext(false);

    const mergedResults: Array<BatchReadFileResultItem | null> = new Array(args.files.length).fill(null);
    const validEntries: Array<{
      index: number;
      spec: { absPath: string; displayPath: string; startLine?: number; endLine?: number };
    }> = [];

    for (let i = 0; i < args.files.length; i++) {
      const raw = args.files[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        mergedResults[i] = {
          path: '',
          ok: false,
          error: `Entry #${i + 1} must be an object with a non-empty string "path".`,
        };
        continue;
      }

      const item = raw as Record<string, unknown>;
      if (typeof item.path !== 'string' || item.path.trim().length === 0) {
        mergedResults[i] = {
          path: String(item.path ?? ''),
          ok: false,
          error: `Entry #${i + 1}: "path" must be a non-empty string.`,
        };
        continue;
      }

      const displayPath = item.path.trim();
      let startLine: number | undefined;
      let endLine: number | undefined;

      if (item.startLine !== undefined) {
        if (typeof item.startLine !== 'number' || !Number.isInteger(item.startLine) || item.startLine < 1) {
          mergedResults[i] = {
            path: displayPath,
            ok: false,
            error: `Entry #${i + 1}: "startLine" must be a positive integer (>= 1).`,
          };
          continue;
        }
        startLine = item.startLine;
      }

      if (item.endLine !== undefined) {
        if (typeof item.endLine !== 'number' || !Number.isInteger(item.endLine) || item.endLine < 1) {
          mergedResults[i] = {
            path: displayPath,
            ok: false,
            error: `Entry #${i + 1}: "endLine" must be a positive integer (>= 1).`,
          };
          continue;
        }
        endLine = item.endLine;
      }

      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        mergedResults[i] = {
          path: displayPath,
          ok: false,
          error: `Entry #${i + 1}: "endLine" (${endLine}) must be >= "startLine" (${startLine}).`,
        };
        continue;
      }

      try {
        const { resolved } = await this.resolveSecureWorkspacePath(displayPath, ctx, workspaceId, 'read');
        validEntries.push({
          index: i,
          spec: {
            absPath: resolved,
            displayPath,
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
          },
        });
      } catch (err: unknown) {
        mergedResults[i] = {
          path: displayPath,
          ok: false,
          error: (err as Error)?.message || String(err),
        };
      }
    }

    let totalBytes = 0;
    let truncated = false;
    let durationMs = 0;
    let cacheHits = 0;
    let redactedCount = 0;

    if (validEntries.length > 0) {
      const extraSecrets = this.getLiveSecretStrings();
      const batchRes = await readWorkspaceFilesBatch({
        items: validEntries.map(v => v.spec),
        maxConcurrency: BATCH_READ_CONCURRENCY,
        maxTotalBytes,
        maxFileBytes: Math.max(256 * 1024, maxTotalBytes),
        cache: this.fastCache,
        redactFn: text => redactSecrets(text, extraSecrets),
      });

      totalBytes = batchRes.totalBytes;
      truncated = batchRes.truncated;
      durationMs = batchRes.durationMs;
      cacheHits = batchRes.cacheHits;
      redactedCount = batchRes.redactedCount;

      if (redactedCount > 0) {
        this.audit.addRedactedSecrets(redactedCount);
      }

      for (let j = 0; j < validEntries.length; j++) {
        const slot = validEntries[j].index;
        mergedResults[slot] = batchRes.results[j] ?? {
          path: validEntries[j].spec.displayPath,
          ok: false,
          error: 'No result returned for batch item.',
        };
      }
    }

    const finalFiles = mergedResults.map(
      (r, idx) =>
        r ?? {
          path: String((args.files as Array<Record<string, unknown>>)[idx]?.path ?? ''),
          ok: false,
          error: 'Failed to read file.',
        },
    );
    const succeeded = finalFiles.filter(f => f.ok).length;
    const failed = finalFiles.length - succeeded;

    return okResult({
      ok: succeeded > 0,
      count: finalFiles.length,
      succeeded,
      failed,
      totalBytes,
      truncated,
      cacheHits,
      redactedCount,
      durationMs,
      files: finalFiles,
    });
  }

  private async handleRepoSearchText(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.query !== 'string' || args.query.length === 0) {
      return errorResult('Parameter "query" is required and must be a non-empty string.');
    }
    if (args.query.length > 500) {
      return errorResult('Parameter "query" exceeds maximum length of 500 characters.');
    }

    const ctx = await this.getWorkspaceContext(false);
    const maxMatches = clampInt(args.maxMatches, 1, MAX_SEARCH_MATCHES, 50);
    const caseSensitive = Boolean(args.caseSensitive);
    const allowSensitive = this.options.isSensitiveReadAllowed?.() === true;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const targetPath =
      typeof args.path === 'string' && args.path.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.path, ctx, workspaceId, 'read')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.lstat(targetPath);
    } catch {
      return errorResult(`Search path not found: "${targetPath}"`);
    }
    if (rootStat.isSymbolicLink() || (await isSymlinkOrJunction(targetPath))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${targetPath}").`);
    }

    const baseForRel = rootStat.isDirectory() ? targetPath : path.dirname(targetPath);
    const matchedRoot =
      ctx.allowedRoots.find(r => isPathInsideRoot(targetPath, r)) ?? baseForRel;

    const rgResult = await tryRipgrepSearch({
      targetPath,
      baseForRel,
      query: args.query,
      caseSensitive,
      maxMatches,
      skipDirNames: SKIP_DIR_NAMES,
      allowSensitiveRead: allowSensitive,
    });
    if (rgResult !== null) {
      return okResult({
        root: targetPath,
        query: args.query,
        caseSensitive,
        engine: 'ripgrep',
        searchedFiles: rgResult.searchedFiles,
        skippedLargeOrBinary: rgResult.skippedLargeOrBinary,
        truncated: rgResult.truncated,
        matchCount: rgResult.matches.length,
        matches: rgResult.matches,
      });
    }

    const needle = caseSensitive ? args.query : args.query.toLowerCase();
    const needleBuf = caseSensitive ? Buffer.from(needle, 'utf8') : null;
    const lowerAsciiNeedle = !caseSensitive && isPureAscii(needle) ? Buffer.from(needle, 'ascii') : null;
    const visitedDirs = new Set<string>();
    const matches: Array<{ path: string; line: number; column: number; preview: string }> = [];
    let searchedFiles = 0;
    let skippedLargeOrBinary = 0;
    let truncated = false;

    const searchFile = async (filePath: string, displayPath: string): Promise<void> => {
      if (truncated) return;

      const relFromRoot = toPosixRelative(matchedRoot, filePath);
      if (!allowSensitive && isSensitiveWorkspacePath(filePath, relFromRoot)) {
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      if (ext && SKIP_BINARY_EXTENSIONS.has(ext)) {
        skippedLargeOrBinary++;
        return;
      }

      let fh: fs.promises.FileHandle;
      try {
        fh = await fs.promises.open(filePath, 'r');
      } catch {
        return;
      }

      let buf: Buffer;
      try {
        const st = await fh.stat();
        if (!st.isFile() || isHardlinkedFile(st)) return;
        if (st.size > MAX_SEARCH_FILE_BYTES) {
          skippedLargeOrBinary++;
          return;
        }
        buf = await fh.readFile();
      } catch {
        return;
      } finally {
        await fh.close().catch(() => undefined);
      }

      if (truncated) return;

      if (isLikelyBinaryBuffer(buf)) {
        skippedLargeOrBinary++;
        return;
      }

      searchedFiles++;

      // Fast zero-allocation buffer pre-filter before decoding UTF-8
      if (needleBuf !== null) {
        if (buf.indexOf(needleBuf) === -1) return;
      } else if (lowerAsciiNeedle !== null) {
        if (!bufferContainsAsciiIgnoreCase(buf, lowerAsciiNeedle)) return;
      }

      const content = buf.toString('utf8');
      if (needleBuf === null && lowerAsciiNeedle === null) {
        if (!content.toLowerCase().includes(needle)) return;
      }

      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (truncated) return;
        const line = lines[i];
        const lineHaystack = caseSensitive ? line : line.toLowerCase();
        const idx = lineHaystack.indexOf(needle);
        if (idx === -1) continue;

        matches.push({
          path: displayPath,
          line: i + 1,
          column: idx + 1,
          preview: line.trim().slice(0, 300),
        });

        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
      }
    };

    const runFileBatch = async (batch: Array<{ filePath: string; displayPath: string }>): Promise<void> => {
      if (batch.length === 0 || truncated) return;
      let cursor = 0;
      const workerCount = Math.min(SEARCH_CONCURRENCY, batch.length);
      const workers: Array<Promise<void>> = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push(
          (async () => {
            while (!truncated) {
              const idx = cursor++;
              if (idx >= batch.length) break;
              const item = batch[idx];
              await searchFile(item.filePath, item.displayPath);
            }
          })(),
        );
      }
      await Promise.all(workers);
    };

    if (rootStat.isFile()) {
      await searchFile(targetPath, path.basename(targetPath));
    } else if (rootStat.isDirectory()) {
      const dirQueue: string[] = [targetPath];
      const pendingFiles: Array<{ filePath: string; displayPath: string }> = [];

      while (dirQueue.length > 0 && !truncated) {
        const dir = dirQueue.shift()!;
        if (visitedDirs.has(dir)) continue;
        visitedDirs.add(dir);

        let dirents: fs.Dirent[];
        try {
          dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const d of dirents) {
          if (truncated) break;
          if (SKIP_DIR_NAMES.has(d.name)) continue;
          if (d.isSymbolicLink()) continue;

          const full = path.join(dir, d.name);
          if (await isSymlinkOrJunction(full)) continue;

          const isDir = d.isDirectory();
          const isFile = d.isFile();
          const relFromRoot = toPosixRelative(matchedRoot, full);
          if (!allowSensitive && isSensitiveWorkspacePath(full, relFromRoot)) {
            continue;
          }

          if (isDir) {
            dirQueue.push(full);
          } else if (isFile) {
            pendingFiles.push({ filePath: full, displayPath: toPosixRelative(baseForRel, full) });
            if (pendingFiles.length >= 64) {
              const chunk = pendingFiles.splice(0, pendingFiles.length);
              await runFileBatch(chunk);
            }
          }
        }
      }

      if (pendingFiles.length > 0 && !truncated) {
        await runFileBatch(pendingFiles);
      }
    }

    if (matches.length > maxMatches) {
      matches.length = maxMatches;
      truncated = true;
    }

    return okResult({
      root: targetPath,
      query: args.query,
      caseSensitive,
      engine: 'node',
      searchedFiles,
      skippedLargeOrBinary,
      truncated,
      matchCount: matches.length,
      matches,
    });
  }

  private async handleRepoWriteFile(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }
    if (typeof args.content !== 'string') {
      return errorResult('Parameter "content" is required and must be a string.');
    }

    const byteLength = Buffer.byteLength(args.content, 'utf8');
    if (byteLength > MAX_WRITE_FILE_BYTES) {
      return errorResult(
        `Content is ${byteLength} bytes, exceeding maximum allowed size of ${MAX_WRITE_FILE_BYTES} bytes (2 MB).`,
      );
    }

    const createDirs = args.createDirs !== undefined ? Boolean(args.createDirs) : true;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);

    const { resolved: safePath, matchedRoot } = await this.resolveSecureWorkspacePath(
      args.path,
      ctx,
      workspaceId,
      'write',
    );
    const canonicalRoots = ctx.allowedRoots;

    // Reject overwriting a directory
    try {
      const existingStat = await fs.promises.lstat(safePath);
      if (existingStat.isDirectory()) {
        return errorResult(`Cannot write file: "${safePath}" is an existing directory.`);
      }
    } catch {
      // File does not exist yet — allowed.
    }

    const parentDir = path.dirname(safePath);
    const realParent = resolveRealPathSafe(parentDir);
    if (!canonicalRoots.some(r => isPathInsideRoot(realParent, r))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: parent directory for "${args.path}" resolves outside allowed roots.`);
    }

    let parentExists = true;
    try {
      await fs.promises.access(parentDir);
    } catch {
      parentExists = false;
    }

    if (!parentExists) {
      if (!createDirs) {
        return errorResult(
          `Parent directory "${parentDir}" does not exist and createDirs is false.`,
        );
      }
      await fs.promises.mkdir(parentDir, { recursive: true });
    }

    if (await isSymlinkOrJunction(parentDir)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: parent directory "${parentDir}" is a symlink or junction.`);
    }

    // Re-verify resolved path after mkdir in case any path component changed.
    const verifiedPath = resolveRealPathSafe(safePath);
    if (!canonicalRoots.some(r => isPathInsideRoot(verifiedPath, r))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: target "${args.path}" resolves outside allowed roots.`);
    }
    const relVerified = toPosixRelative(matchedRoot, verifiedPath);
    if (isSensitiveWorkspacePath(verifiedPath, relVerified)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: modifying protected workspace path "${relVerified}" is always blocked.`);
    }

    const snapshot = await this.undo.captureBeforeMutation(verifiedPath);
    await atomicWriteFile(verifiedPath, args.content);
    this.fastCache.invalidatePath(verifiedPath);
    if (safePath !== verifiedPath) {
      this.fastCache.invalidatePath(safePath);
    }
    this.fastCache.invalidateAllDirs();
    this.emitState();
    const lineCount = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;

    return okResult({
      ok: true,
      path: verifiedPath,
      bytesWritten: byteLength,
      lines: lineCount,
      existedBefore: snapshot.existedBefore,
      undoId: snapshot.undoId,
    });
  }

  private async handleRepoStat(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const { resolved: safePath } = await this.resolveSecureWorkspacePath(
      args.path,
      ctx,
      workspaceId,
      'stat',
    );

    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(safePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return okResult({
          path: safePath,
          exists: false,
          type: null,
          size: 0,
          mtimeMs: null,
          mtimeIso: null,
          isBinary: false,
          lineCount: null,
        });
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${safePath}").`);
    }

    const type: 'file' | 'dir' | 'other' = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    let isBinary = false;
    let lineCount: number | null = null;

    if (st.isFile() && !isHardlinkedFile(st)) {
      if (st.size === 0) {
        lineCount = 0;
      } else if (st.size <= MAX_WRITE_FILE_BYTES) {
        const buf = await fs.promises.readFile(safePath);
        isBinary = isLikelyBinaryBuffer(buf);
        if (!isBinary) {
          const text = buf.toString('utf8');
          lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length;
        }
      } else {
        const fh = await fs.promises.open(safePath, 'r');
        try {
          const head = Buffer.allocUnsafe(Math.min(8192, st.size));
          const { bytesRead } = await fh.read(head, 0, head.length, 0);
          isBinary = isLikelyBinaryBuffer(head.subarray(0, bytesRead));
        } finally {
          await fh.close().catch(() => undefined);
        }
      }
    }

    return okResult({
      path: safePath,
      exists: true,
      type,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mtimeIso: new Date(st.mtimeMs).toISOString(),
      isBinary,
      lineCount,
    });
  }

  private async handleRepoReadImage(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const { resolved: safePath } = await this.resolveSecureWorkspacePath(
      args.path,
      ctx,
      workspaceId,
      'read',
    );

    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(safePath, 'r');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EISDIR') {
        return errorResult(`Path is not a file: "${safePath}"`);
      }
      return errorResult(`Image file not found: "${safePath}"`);
    }

    let buf: Buffer;
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        return errorResult(`Path is not a file: "${safePath}"`);
      }
      if (isHardlinkedFile(st)) {
        this.audit.incBlockedPath();
        return errorResult(`Access denied: hardlinked files (nlink > 1) are forbidden ("${safePath}").`);
      }
      if (st.size === 0 || st.size > MAX_IMAGE_BYTES) {
        return errorResult(
          `Image "${safePath}" is ${st.size} bytes (must be 1..${MAX_IMAGE_BYTES} bytes).`,
        );
      }
      buf = await fh.readFile();
    } finally {
      await fh.close().catch(() => undefined);
    }

    const detected = detectImageByMagic(buf);
    if (!detected) {
      return errorResult(
        `File "${safePath}" is not a valid PNG, JPEG, GIF, or WebP image (magic-byte check failed).`,
      );
    }

    return {
      content: [
        {
          type: 'image',
          data: buf.toString('base64'),
          mimeType: detected.mimeType,
        },
        {
          type: 'text',
          text: JSON.stringify({
            path: safePath,
            mimeType: detected.mimeType,
            bytes: buf.length,
            ...(detected.width !== null ? { width: detected.width } : {}),
            ...(detected.height !== null ? { height: detected.height } : {}),
          }),
        },
      ],
    };
  }

  private async handleRepoPatchFile(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > MAX_PATCH_EDITS) {
      return errorResult(
        `Parameter "edits" must be a non-empty array of at most ${MAX_PATCH_EDITS} edits.`,
      );
    }

    const parsedEdits: Array<{ target: string; replacement: string; replaceAll: boolean }> = [];
    for (let i = 0; i < args.edits.length; i++) {
      const item = args.edits[i] as Record<string, unknown> | null;
      if (!item || typeof item !== 'object' || typeof item.target !== 'string' || item.target.length === 0) {
        return errorResult(`Edit #${i + 1}: "target" must be a non-empty string.`);
      }
      if (typeof item.replacement !== 'string') {
        return errorResult(`Edit #${i + 1}: "replacement" must be a string.`);
      }
      parsedEdits.push({
        target: item.target,
        replacement: item.replacement,
        replaceAll: Boolean(item.replaceAll),
      });
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const { resolved: safePath } = await this.resolveSecureWorkspacePath(
      args.path,
      ctx,
      workspaceId,
      'write',
    );

    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(safePath, 'r');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EISDIR') {
        return errorResult(`Path is a directory, not a file: "${safePath}"`);
      }
      return errorResult(`File not found: "${safePath}"`);
    }

    let buf: Buffer;
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        return errorResult(`Path is not a regular file: "${safePath}"`);
      }
      if (isHardlinkedFile(st)) {
        this.audit.incBlockedPath();
        return errorResult(`Access denied: hardlinked files (nlink > 1) are forbidden ("${safePath}").`);
      }
      if (st.size > MAX_WRITE_FILE_BYTES) {
        return errorResult(
          `File "${safePath}" is ${st.size} bytes, exceeding ${MAX_WRITE_FILE_BYTES} byte patch limit.`,
        );
      }
      buf = await fh.readFile();
    } finally {
      await fh.close().catch(() => undefined);
    }

    if (isLikelyBinaryBuffer(buf)) {
      return errorResult(`File "${safePath}" appears to be binary and cannot be patched as text.`);
    }

    let updated = buf.toString('utf8');
    let totalReplacements = 0;
    for (let i = 0; i < parsedEdits.length; i++) {
      const ed = parsedEdits[i];
      const count = countOccurrences(updated, ed.target);
      if (count === 0) {
        return errorResult(`Edit #${i + 1} failed: target text not found in "${safePath}".`);
      }
      if (count > 1 && !ed.replaceAll) {
        return errorResult(
          `Edit #${i + 1} is ambiguous: target matched ${count} times (provide more surrounding context or set replaceAll: true).`,
        );
      }
      if (ed.replaceAll) {
        updated = updated.split(ed.target).join(ed.replacement);
        totalReplacements += count;
      } else {
        const idx = updated.indexOf(ed.target);
        updated = updated.slice(0, idx) + ed.replacement + updated.slice(idx + ed.target.length);
        totalReplacements += 1;
      }
    }

    const bytesWritten = Buffer.byteLength(updated, 'utf8');
    if (bytesWritten > MAX_WRITE_FILE_BYTES) {
      return errorResult(
        `Patched content is ${bytesWritten} bytes, exceeding ${MAX_WRITE_FILE_BYTES} byte limit.`,
      );
    }

    const snapshot = await this.undo.captureBeforeMutation(safePath);
    await atomicWriteFile(safePath, updated);
    this.fastCache.invalidatePath(safePath);
    this.fastCache.invalidateAllDirs();
    this.emitState();

    return okResult({
      ok: true,
      path: safePath,
      editsApplied: parsedEdits.length,
      replacements: totalReplacements,
      bytesWritten,
      undoId: snapshot.undoId,
    });
  }

  private async handleRepoMove(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.src !== 'string' || args.src.trim().length === 0) {
      return errorResult('Parameter "src" is required and must be a non-empty string.');
    }
    if (typeof args.dst !== 'string' || args.dst.trim().length === 0) {
      return errorResult('Parameter "dst" is required and must be a non-empty string.');
    }
    const overwrite = Boolean(args.overwrite);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);

    const { resolved: srcPath } = await this.resolveSecureWorkspacePath(
      args.src,
      ctx,
      workspaceId,
      'write',
    );
    const { resolved: dstPath, matchedRoot: dstRoot } = await this.resolveSecureWorkspacePath(
      args.dst,
      ctx,
      workspaceId,
      'write',
    );

    if (normalizePathForCompare(srcPath) === normalizePathForCompare(dstPath)) {
      return errorResult('Source and destination paths refer to the same location.');
    }
    if (ctx.allowedRoots.some(r => normalizePathForCompare(r) === normalizePathForCompare(srcPath))) {
      this.audit.incBlockedPath();
      return errorResult('Access denied: cannot move an allowed workspace root itself.');
    }

    let srcStat: fs.Stats;
    try {
      srcStat = await fs.promises.lstat(srcPath);
    } catch {
      return errorResult(`Source path not found: "${srcPath}"`);
    }
    if (srcStat.isSymbolicLink() || (await isSymlinkOrJunction(srcPath))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${srcPath}").`);
    }
    if (!srcStat.isFile() && !srcStat.isDirectory()) {
      return errorResult(`Source is neither a regular file nor a directory: "${srcPath}"`);
    }
    if (isHardlinkedFile(srcStat)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: hardlinked files (nlink > 1) cannot be moved ("${srcPath}").`);
    }

    const matchedSrcRoot = ctx.allowedRoots.find(r => isPathInsideRoot(srcPath, r)) ?? srcPath;

    if (srcStat.isDirectory()) {
      if (isPathInsideRoot(dstPath, srcPath)) {
        return errorResult(`Cannot move directory "${srcPath}" into itself or a subdirectory.`);
      }
      // Inspect directory tree (bounded) for symlinks, hardlinks, and sensitive files.
      let count = 0;
      const queue = [srcPath];
      while (queue.length > 0) {
        const dir = queue.shift()!;
        const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const d of dirents) {
          count++;
          if (count > MAX_MOVE_ENTRIES) {
            return errorResult(
              `Directory move aborted: entry count exceeds ${MAX_MOVE_ENTRIES} safety cap.`,
            );
          }
          const full = path.join(dir, d.name);
          if (d.isSymbolicLink() || (await isSymlinkOrJunction(full))) {
            this.audit.incBlockedPath();
            return errorResult(`Access denied: moved directory contains symlink/junction "${full}".`);
          }
          const relFromRoot = toPosixRelative(matchedSrcRoot, full);
          if (isSensitiveWorkspacePath(full, relFromRoot)) {
            this.audit.incBlockedPath();
            return errorResult(
              `Access denied: moved directory contains protected path "${relFromRoot}".`,
            );
          }
          const st = await fs.promises.lstat(full);
          if (st.isDirectory()) {
            queue.push(full);
          } else if (isHardlinkedFile(st)) {
            this.audit.incBlockedPath();
            return errorResult(`Access denied: moved directory contains hardlinked file "${full}".`);
          }
        }
      }
    }

    let overwritten = false;
    try {
      const dstStat = await fs.promises.lstat(dstPath);
      if (dstStat.isSymbolicLink() || (await isSymlinkOrJunction(dstPath))) {
        this.audit.incBlockedPath();
        return errorResult(`Access denied: destination is a symlink or junction ("${dstPath}").`);
      }
      if (dstStat.isDirectory()) {
        return errorResult(`Cannot overwrite existing directory at destination "${dstPath}".`);
      }
      if (!overwrite) {
        return errorResult(
          `Destination "${dstPath}" already exists (pass overwrite: true to replace a file).`,
        );
      }
      if (srcStat.isDirectory()) {
        return errorResult(`Cannot overwrite file "${dstPath}" with a directory.`);
      }
      if (isHardlinkedFile(dstStat)) {
        this.audit.incBlockedPath();
        return errorResult(`Access denied: cannot overwrite hardlinked destination "${dstPath}".`);
      }
      overwritten = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    const dstParent = path.dirname(dstPath);
    const realDstParent = resolveRealPathSafe(dstParent);
    if (!ctx.allowedRoots.some(r => isPathInsideRoot(realDstParent, r))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: destination parent resolves outside allowed roots.`);
    }
    await fs.promises.mkdir(dstParent, { recursive: true });
    if (await isSymlinkOrJunction(dstParent)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: destination parent is a symlink or junction.`);
    }

    const verifiedDst = resolveRealPathSafe(dstPath);
    if (
      !ctx.allowedRoots.some(r => isPathInsideRoot(verifiedDst, r)) ||
      isSensitiveWorkspacePath(verifiedDst, toPosixRelative(dstRoot, verifiedDst))
    ) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: destination resolves outside allowed policy.`);
    }

    try {
      await fs.promises.rename(srcPath, verifiedDst);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EXDEV' && srcStat.isFile()) {
        const content = await fs.promises.readFile(srcPath);
        await atomicWriteFile(verifiedDst, content);
        await fs.promises.unlink(srcPath);
      } else {
        throw err;
      }
    }

    if (srcStat.isDirectory()) {
      this.fastCache.clear();
    } else {
      this.fastCache.invalidatePath(srcPath);
      this.fastCache.invalidatePath(verifiedDst);
      if (dstPath !== verifiedDst) {
        this.fastCache.invalidatePath(dstPath);
      }
      this.fastCache.invalidateAllDirs();
    }

    return okResult({
      ok: true,
      src: srcPath,
      dst: verifiedDst,
      type: srcStat.isDirectory() ? 'dir' : 'file',
      overwritten,
    });
  }

  private async handleRepoDelete(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }

    const allowEmptyDir = Boolean(args.allowEmptyDir);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const { resolved: safePath } = await this.resolveSecureWorkspacePath(
      args.path,
      ctx,
      workspaceId,
      'write',
    );

    if (ctx.allowedRoots.some(r => normalizePathForCompare(r) === normalizePathForCompare(safePath))) {
      this.audit.incBlockedPath();
      return errorResult('Access denied: cannot delete an allowed workspace root itself.');
    }

    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(safePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return errorResult(`Path not found: "${safePath}"`);
      }
      throw err;
    }

    if (st.isSymbolicLink() || (await isSymlinkOrJunction(safePath))) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: symlinks and junctions are forbidden ("${safePath}").`);
    }

    if (st.isDirectory()) {
      if (!allowEmptyDir) {
        return errorResult(
          `Path "${safePath}" is a directory; pass allowEmptyDir: true to delete an empty directory.`,
        );
      }
      const children = await fs.promises.readdir(safePath);
      if (children.length > 0) {
        return errorResult(
          `Refusing to delete non-empty directory "${safePath}" (${children.length} entries; recursive deletion is disabled).`,
        );
      }
      await fs.promises.rmdir(safePath);
      this.fastCache.invalidateAllDirs();
      return okResult({
        ok: true,
        path: safePath,
        deletedType: 'dir',
        undoId: null,
      });
    }

    if (!st.isFile()) {
      return errorResult(`Cannot delete non-regular file: "${safePath}"`);
    }
    if (isHardlinkedFile(st)) {
      this.audit.incBlockedPath();
      return errorResult(`Access denied: hardlinked files (nlink > 1) are forbidden ("${safePath}").`);
    }

    const snapshot = await this.undo.captureBeforeMutation(safePath);
    await fs.promises.unlink(safePath);
    this.fastCache.invalidatePath(safePath);
    this.fastCache.invalidateAllDirs();
    this.emitState();

    return okResult({
      ok: true,
      path: safePath,
      deletedType: 'file',
      undoId: snapshot.undoId,
    });
  }

  private async handleRepoUndoEdit(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.undoId !== 'string' || !SAFE_UNDO_ID_RE.test(args.undoId.trim())) {
      return errorResult('Parameter "undoId" is required and must be a valid undo identifier.');
    }
    const result = await this.undo.undo(args.undoId.trim());
    if (result.path) {
      this.fastCache.invalidatePath(result.path);
    }
    this.fastCache.invalidateAllDirs();
    this.emitState();
    return okResult(result);
  }

  private async handleExecTool(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.tool !== 'string' || args.tool.trim().length === 0) {
      return errorResult('Parameter "tool" is required and must be an allowlisted tool name.');
    }
    const toolName = args.tool.trim();

    let cmdArgs: string[] = [];
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || !args.args.every(a => typeof a === 'string')) {
        return errorResult('Parameter "args" must be an array of strings when provided.');
      }
      if (args.args.length > 64) {
        return errorResult('Parameter "args" exceeds maximum length of 64 items.');
      }
      cmdArgs = args.args;
    }

    const timeoutSec = clampInt(args.timeoutSec, 1, MAX_EXEC_TOOL_TIMEOUT_SEC, 30);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.cwd, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let cwdStat: fs.Stats;
    try {
      cwdStat = await fs.promises.stat(safeCwd);
    } catch {
      return errorResult(`Working directory not found: "${safeCwd}"`);
    }
    if (!cwdStat.isDirectory()) {
      return errorResult(`Working directory is not a directory: "${safeCwd}"`);
    }

    const built = buildAllowlistedExecCommand(toolName, cmdArgs, safeCwd);
    const res = await execProcessBounded(built.command, built.args, {
      cwd: built.cwd,
      env: buildSafeSubprocessEnv(),
      timeoutMs: timeoutSec * 1000,
      maxStreamBytes: EXEC_TOOL_STREAM_BYTES,
    });

    return okResult({
      ok: !res.timedOut && res.exitCode === 0,
      tool: toolName,
      args: cmdArgs,
      cwd: built.cwd,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      truncated: res.truncated,
      durationMs: res.durationMs,
      stdout: res.stdout,
      stderr: res.stderr,
    });
  }

  private async handleJobSubmit(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.tool !== 'string' || args.tool.trim().length === 0) {
      return errorResult('Parameter "tool" is required and must be an allowlisted tool name.');
    }
    const toolName = args.tool.trim();

    let cmdArgs: string[] = [];
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || !args.args.every(a => typeof a === 'string')) {
        return errorResult('Parameter "args" must be an array of strings when provided.');
      }
      if (args.args.length > 64) {
        return errorResult('Parameter "args" exceeds maximum length of 64 items.');
      }
      cmdArgs = args.args;
    }

    const timeoutSec = clampInt(args.timeoutSec, 5, 600, 120);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.cwd, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let cwdStat: fs.Stats;
    try {
      cwdStat = await fs.promises.stat(safeCwd);
    } catch {
      return errorResult(`Working directory not found: "${safeCwd}"`);
    }
    if (!cwdStat.isDirectory()) {
      return errorResult(`Working directory is not a directory: "${safeCwd}"`);
    }

    const job = this.jobQueue.submit({
      tool: toolName,
      args: cmdArgs,
      cwd: safeCwd,
      timeoutSec,
    });
    this.emitState();
    return okResult({ ok: true, job });
  }

  private async handleJobWait(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.jobId !== 'string' || !SAFE_JOB_ID_RE.test(args.jobId.trim())) {
      return errorResult('Parameter "jobId" is required and must be a valid job identifier.');
    }
    const waitSec = clampInt(args.waitSec, 1, 25, 20);
    const waited = await this.jobQueue.wait(args.jobId.trim(), waitSec);
    this.emitState();
    return okResult(waited);
  }

  private handleJobStatus(args: Record<string, unknown>): ToolResult {
    if (typeof args.jobId !== 'string' || !SAFE_JOB_ID_RE.test(args.jobId.trim())) {
      return errorResult('Parameter "jobId" is required and must be a valid job identifier.');
    }
    const info = this.jobQueue.get(args.jobId.trim());
    if (!info) {
      return errorResult(`Unknown jobId: ${args.jobId.trim()}`);
    }
    return okResult(info);
  }

  private handleJobList(args: Record<string, unknown>): ToolResult {
    const limit = clampInt(args.limit, 1, 200, 20);
    return okResult(this.jobQueue.list(limit));
  }

  private handleJobCancel(args: Record<string, unknown>): ToolResult {
    if (typeof args.jobId !== 'string' || !SAFE_JOB_ID_RE.test(args.jobId.trim())) {
      return errorResult('Parameter "jobId" is required and must be a valid job identifier.');
    }
    const job = this.jobQueue.cancel(args.jobId.trim());
    if (!job) {
      return errorResult(`Unknown jobId: ${args.jobId.trim()}`);
    }
    this.emitState();
    return okResult({ ok: true, job });
  }

  private async handleRepoWorktreeManage(args: Record<string, unknown>): Promise<ToolResult> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action !== 'list' && action !== 'create' && action !== 'remove') {
      return errorResult('Parameter "action" must be one of "list", "create", or "remove".');
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const repoDir =
      typeof args.repoPath === 'string' && args.repoPath.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.repoPath, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let repoStat: fs.Stats;
    try {
      repoStat = fs.statSync(repoDir);
    } catch {
      return errorResult(`Repository directory not found: "${repoDir}"`);
    }
    if (!repoStat.isDirectory()) {
      return errorResult(`Path is not a directory: "${repoDir}"`);
    }

    const gitPrefix = getSafeGitPrefixArgs(this.getEmptyGitHooksDir());
    const safeEnv = buildSafeSubprocessEnv();

    if (action === 'list') {
      const res = await execFileSafe('git', [...gitPrefix, 'worktree', 'list', '--porcelain'], {
        cwd: repoDir,
        timeoutMs: 15_000,
        env: safeEnv,
      });
      if (res.exitCode !== 0) {
        return errorResult(`git worktree list failed: ${res.stderr || res.stdout || 'unknown error'}`);
      }
      return okResult({
        ok: true,
        action: 'list',
        repoDir,
        worktrees: parseGitWorktreePorcelain(res.stdout),
      });
    }

    const worktreesRoot = path.resolve(repoDir, '.worktrees');
    const canonicalRoots = ctx.allowedRoots.map(r => resolveRealPathSafe(r));

    if (action === 'create') {
      const branchName = validateGitIdentifier(args.branchName, 'branchName');
      const rawDirName =
        typeof args.dirName === 'string' && args.dirName.trim().length > 0
          ? args.dirName
          : branchName.replace(/\//g, '-');
      const dirName = validateGitIdentifier(rawDirName, 'dirName');
      const baseRef =
        typeof args.baseRef === 'string' && args.baseRef.trim().length > 0
          ? validateGitIdentifier(args.baseRef, 'baseRef')
          : undefined;

      const worktreePath = path.resolve(worktreesRoot, dirName);
      if (
        normalizePathForCompare(worktreePath) === normalizePathForCompare(worktreesRoot) ||
        !isPathInsideRoot(worktreePath, worktreesRoot)
      ) {
        return errorResult(`Invalid dirName "${dirName}": escapes .worktrees directory.`);
      }
      const realParent = resolveRealPathSafe(path.dirname(worktreePath));
      if (!canonicalRoots.some(r => isPathInsideRoot(realParent, r))) {
        return errorResult(`Access denied: worktree path resolves outside allowed roots.`);
      }

      fs.mkdirSync(worktreesRoot, { recursive: true });

      const branchCheck = await execFileSafe(
        'git',
        [...gitPrefix, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
        { cwd: repoDir, timeoutMs: 10_000, env: safeEnv },
      );
      const gitArgs =
        branchCheck.exitCode === 0
          ? [...gitPrefix, 'worktree', 'add', worktreePath, branchName]
          : [...gitPrefix, 'worktree', 'add', '-b', branchName, worktreePath, ...(baseRef ? [baseRef] : [])];

      const res = await execFileSafe('git', gitArgs, {
        cwd: repoDir,
        timeoutMs: 30_000,
        env: safeEnv,
      });
      if (res.exitCode !== 0) {
        return errorResult(`git worktree add failed: ${res.stderr || res.stdout || 'unknown error'}`);
      }
      return okResult({
        ok: true,
        action: 'create',
        repoDir,
        branchName,
        worktreePath,
        stdout: res.stdout,
        stderr: res.stderr,
      });
    }

    // action === 'remove'
    const dirName = validateGitIdentifier(args.dirName, 'dirName');
    const worktreePath = path.resolve(worktreesRoot, dirName);
    if (
      normalizePathForCompare(worktreePath) === normalizePathForCompare(worktreesRoot) ||
      !isPathInsideRoot(worktreePath, worktreesRoot)
    ) {
      return errorResult(`Invalid dirName "${dirName}": escapes .worktrees directory.`);
    }

    const realWorktreesRoot = resolveRealPathSafe(worktreesRoot);
    const realWorktreePath = resolveRealPathSafe(worktreePath);
    const realParent = resolveRealPathSafe(path.dirname(worktreePath));
    if (
      !canonicalRoots.some(r => isPathInsideRoot(realWorktreePath, r)) ||
      !canonicalRoots.some(r => isPathInsideRoot(realParent, r)) ||
      normalizePathForCompare(realWorktreePath) === normalizePathForCompare(realWorktreesRoot) ||
      !isPathInsideRoot(realWorktreePath, realWorktreesRoot)
    ) {
      return errorResult(`Access denied: worktree path resolves outside allowed .worktrees root.`);
    }

    const res = await execFileSafe('git', [...gitPrefix, 'worktree', 'remove', worktreePath], {
      cwd: repoDir,
      timeoutMs: 30_000,
      env: safeEnv,
    });
    if (res.exitCode !== 0) {
      return errorResult(`git worktree remove failed: ${res.stderr || res.stdout || 'unknown error'}`);
    }
    return okResult({
      ok: true,
      action: 'remove',
      repoDir,
      worktreePath,
      stdout: res.stdout,
      stderr: res.stderr,
    });
  }

  private async handleRepoRunCommand(args: Record<string, unknown>): Promise<ToolResult> {
    if (this.options.isShellToolEnabled?.() !== true) {
      return errorResult(
        'repo_run_command is disabled by default. Enable "geminiIde.enableShellTool" in VS Code Settings to allow command execution.',
      );
    }

    if (typeof args.command !== 'string' || args.command.trim().length === 0) {
      return errorResult('Parameter "command" is required and must be a non-empty string.');
    }
    const command = args.command.trim();
    if (command.includes('\0') || command.includes('\n') || command.includes('\r')) {
      return errorResult('Parameter "command" contains disallowed control characters.');
    }

    let cmdArgs: string[] = [];
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || !args.args.every(a => typeof a === 'string')) {
        return errorResult('Parameter "args" must be an array of strings when provided.');
      }
      if (args.args.length > 64) {
        return errorResult('Parameter "args" exceeds maximum length of 64 items.');
      }
      cmdArgs = args.args;
    }

    const timeoutMs = clampInt(args.timeoutMs, 1000, MAX_SHELL_TIMEOUT_MS, DEFAULT_SHELL_TIMEOUT_MS);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.cwd, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let cwdStat: fs.Stats;
    try {
      cwdStat = fs.statSync(safeCwd);
    } catch {
      return errorResult(`Working directory not found: "${safeCwd}"`);
    }
    if (!cwdStat.isDirectory()) {
      return errorResult(`Working directory is not a directory: "${safeCwd}"`);
    }

    const res = await execFileSafe(command, cmdArgs, {
      cwd: safeCwd,
      timeoutMs,
      maxOutputBytes: MAX_CMD_OUTPUT_BYTES,
      env: buildSafeSubprocessEnv(),
    });

    if (res.spawnError) {
      return errorResult(`Failed to execute "${command}": ${res.spawnError}`);
    }

    return okResult({
      ok: res.exitCode === 0 && !res.timedOut,
      command,
      args: cmdArgs,
      cwd: safeCwd,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      truncated: res.truncated,
      stdout: res.stdout,
      stderr: res.stderr,
    });
  }

  private async handleSwarmDispatchCli(args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.isCliWorkersEnabled()) {
      return errorResult(
        'swarm_dispatch_cli is disabled by default. Enable "geminiIde.enableCliWorkers" in VS Code Settings or run "ge-hub config set enableCliWorkers true" (or pass --enable-cli-workers to ge-hub run) to allow CLI worker dispatch.',
      );
    }

    const agent = typeof args.agent === 'string' ? args.agent.trim() : '';
    if (!ALLOWED_CLI_AGENTS.has(agent)) {
      return errorResult('Parameter "agent" must be one of "claude", "codex", "gemini", or "agy".');
    }
    if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
      return errorResult('Parameter "prompt" is required and must be a non-empty string.');
    }
    if (args.prompt.length > MAX_SWARM_PROMPT_CHARS) {
      return errorResult('Parameter "prompt" exceeds maximum length of 100,000 characters.');
    }

    const timeoutMs = clampInt(args.timeoutMs, 5_000, MAX_CLI_TIMEOUT_MS, DEFAULT_CLI_TIMEOUT_MS);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(args.cwd, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let cwdStat: fs.Stats;
    try {
      cwdStat = fs.statSync(safeCwd);
    } catch {
      return errorResult(`Working directory not found: "${safeCwd}"`);
    }
    if (!cwdStat.isDirectory()) {
      return errorResult(`Working directory is not a directory: "${safeCwd}"`);
    }

    const { command, args: cliArgs } = resolveCliAgentCommand(
      agent as SwarmCliEngine,
      args.prompt,
    );
    const safeEnv = buildSafeSubprocessEnv();
    const gitPrefix = getSafeGitPrefixArgs(this.getEmptyGitHooksDir());

    const res = await execFileSafe(command, cliArgs, {
      cwd: safeCwd,
      timeoutMs,
      maxOutputBytes: MAX_CMD_OUTPUT_BYTES,
      env: safeEnv,
    });

    const diffRes = await execFileSafe('git', [...gitPrefix, 'diff', '--stat'], {
      cwd: safeCwd,
      timeoutMs: 10_000,
      maxOutputBytes: 8 * 1024,
      env: safeEnv,
    });
    const gitDiffStat = diffRes.exitCode === 0 ? diffRes.stdout.trim() : '';

    if (res.spawnError) {
      return errorResult(`Failed to launch CLI agent "${agent}" (${command}): ${res.spawnError}`);
    }

    return okResult({
      ok: res.exitCode === 0 && !res.timedOut,
      agent,
      cwd: safeCwd,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      truncated: res.truncated,
      stdout: res.stdout,
      stderr: res.stderr,
      gitDiffStat,
    });
  }

  private checkTerminalPolicy(isWriteOp: boolean): ToolResult | null {
    if ((this.options.isTerminalControlEnabled?.() ?? true) === false) {
      return errorResult(
        'Interactive terminal control is disabled. Enable "geminiIde.enableTerminalControl" in VS Code Settings.',
      );
    }
    if (isWriteOp && this.options.isTerminalReadOnly?.() === true) {
      return errorResult(
        'Interactive terminals are currently in read-only mode ("geminiIde.terminalReadOnly" = true). Only terminal_list and terminal_read_output are allowed.',
      );
    }
    return null;
  }

  private async resolveVsCodeTerminalInstance(
    terminalId: string,
    workspaceId?: string,
  ): Promise<LiveBridgeInstance> {
    const liveInstances = await loadLiveInstances(this.getRegistryPath(), true);
    if (liveInstances.length === 0) {
      throw new Error(noVsCodeMessage());
    }
    if (workspaceId) {
      return selectVsCodeInstance(liveInstances, workspaceId);
    }
    const cachedInstId = this.vscTerminalOwnerCache.get(terminalId);
    if (cachedInstId) {
      const cached = liveInstances.find(inst => inst.id === cachedInstId);
      if (cached) return cached;
    }
    if (liveInstances.length === 1) {
      return liveInstances[0];
    }
    const probes = await Promise.allSettled(
      liveInstances.map(async inst => {
        const res = await callBridge(inst, 'GET', '/terminals', undefined, 2000);
        const list = Array.isArray(res.terminals) ? (res.terminals as Array<{ id?: string }>) : [];
        return list.some(t => t && t.id === terminalId) ? inst : null;
      }),
    );
    for (const r of probes) {
      if (r.status === 'fulfilled' && r.value) {
        this.vscTerminalOwnerCache.set(terminalId, r.value.id);
        return r.value;
      }
    }
    return liveInstances[0];
  }

  private async resolveTerminalCwd(
    rawCwd: unknown,
    workspaceId?: string,
  ): Promise<string> {
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof rawCwd === 'string' && rawCwd.trim().length > 0
        ? (await this.resolveSecureWorkspacePath(rawCwd, ctx, workspaceId, 'stat')).resolved
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let cwdStat: fs.Stats;
    try {
      cwdStat = await fs.promises.stat(safeCwd);
    } catch {
      throw new Error(`Working directory not found: "${safeCwd}"`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`Working directory is not a directory: "${safeCwd}"`);
    }
    return safeCwd;
  }

  private async handleTerminalList(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(false);
    if (blocked) return blocked;

    const managed = this.terminals.list();
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(true);

    let targets: LiveBridgeInstance[] = [];
    if (ctx.liveInstances.length > 0) {
      targets = workspaceId
        ? [selectVsCodeInstance(ctx.liveInstances, workspaceId)]
        : ctx.liveInstances;
    }

    const vscodeTerminals: Array<Record<string, unknown>> = [];
    const bridgeErrors: string[] = [];

    if (targets.length > 0) {
      const results = await Promise.allSettled(
        targets.map(async inst => {
          const data = await callBridge(inst, 'GET', '/terminals', undefined, 2000);
          return { inst, data };
        }),
      );
      // Iterate in reverse so focused/most-recent instances win owner cache on ID collisions
      for (let i = results.length - 1; i >= 0; i--) {
        const r = results[i];
        if (r.status !== 'fulfilled') {
          bridgeErrors.push((r.reason as Error)?.message || String(r.reason));
          continue;
        }
        const items = Array.isArray(r.value.data.terminals)
          ? (r.value.data.terminals as Array<Record<string, unknown>>)
          : [];
        for (const item of items) {
          if (!item || typeof item.id !== 'string') continue;
          this.vscTerminalOwnerCache.set(item.id, r.value.inst.id);
        }
      }
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const items = Array.isArray(r.value.data.terminals)
          ? (r.value.data.terminals as Array<Record<string, unknown>>)
          : [];
        for (const item of items) {
          if (!item || typeof item.id !== 'string') continue;
          vscodeTerminals.push({
            workspaceId: r.value.inst.id,
            ...item,
          });
        }
      }
    }

    const tmuxPanes = this.isTmuxObserverEnabled() ? await listTmuxPanes() : [];
    const combined = [...managed, ...vscodeTerminals, ...tmuxPanes];
    return okResult({
      ok: true,
      managedCount: managed.length,
      vscodeCount: vscodeTerminals.length,
      tmuxCount: tmuxPanes.length,
      total: combined.length,
      terminals: combined,
      ...(bridgeErrors.length > 0 ? { bridgeWarnings: bridgeErrors } : {}),
    });
  }

  private async handleTerminalOpen(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(true);
    if (blocked) return blocked;

    const shellRaw = typeof args.shell === 'string' ? args.shell.trim() : 'auto';
    if (!ALLOWED_TERMINAL_SHELLS.has(shellRaw)) {
      return errorResult('Parameter "shell" must be one of "auto", "powershell", "cmd", "zsh", "bash", or "sh".');
    }

    const name = typeof args.name === 'string' && args.name.trim().length > 0
      ? args.name.trim().slice(0, 80)
      : undefined;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const safeCwd = await this.resolveTerminalCwd(args.cwd, workspaceId);

    const terminal = this.terminals.open({
      ...(name ? { name } : {}),
      cwd: safeCwd,
      shell: shellRaw as TerminalShellKind,
    });
    this.emitState();

    return okResult({
      ok: true,
      terminal,
    });
  }

  private async handleTerminalRun(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(true);
    if (blocked) return blocked;

    if (typeof args.command !== 'string' || args.command.trim().length === 0) {
      return errorResult('Parameter "command" is required and must be a non-empty string.');
    }
    const command = args.command;
    if (command.includes('\0') || command.length > 32_768) {
      return errorResult('Parameter "command" contains disallowed characters or exceeds 32 KB.');
    }

    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 100, 30_000, 8_000) : undefined;
    const idleMs = args.idleMs !== undefined ? clampInt(args.idleMs, 50, 10_000, 250) : undefined;
    let waitForPattern: string | undefined;
    if (args.waitForPattern !== undefined) {
      if (typeof args.waitForPattern !== 'string' || args.waitForPattern.length === 0 || args.waitForPattern.length > 512) {
        return errorResult('Parameter "waitForPattern" must be a non-empty string (<= 512 chars).');
      }
      waitForPattern = args.waitForPattern;
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const hasExplicitTid = typeof args.terminalId === 'string' && args.terminalId.trim().length > 0;

    if (hasExplicitTid) {
      const tid = String(args.terminalId).trim();
      if (!SAFE_TERMINAL_ID_RE.test(tid)) {
        return errorResult('Parameter "terminalId" contains invalid characters.');
      }
      // Validate optional cwd even when targeting an explicit terminalId if caller passed it.
      if (args.cwd !== undefined && typeof args.cwd === 'string' && args.cwd.trim().length > 0) {
        await this.resolveTerminalCwd(args.cwd, workspaceId);
      }

      if (tid.startsWith('vsc-term-')) {
        const inst = await this.resolveVsCodeTerminalInstance(tid, workspaceId);
        const bridgeRes = await callBridge(
          inst,
          'POST',
          '/terminals/run',
          {
            terminalId: tid,
            command,
            ...(waitMs !== undefined ? { waitMs } : {}),
            ...(waitForPattern !== undefined ? { waitForPattern } : {}),
          },
          (waitMs ?? 8_000) + 5_000,
        );
        return okResult({ workspaceId: inst.id, ...bridgeRes });
      }

      if (tid.startsWith('tmux-')) {
        const tmuxRes = await runInTmuxPane(tid, command, {
          ...(waitMs !== undefined ? { waitMs } : {}),
          ...(waitForPattern !== undefined ? { waitForPattern } : {}),
          ...this.getTmuxRedactionOpts(),
        });
        return okResult(tmuxRes);
      }

      const runRes = await this.terminals.run(tid, command, {
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(waitForPattern !== undefined ? { waitForPattern } : {}),
        ...(idleMs !== undefined ? { idleMs } : {}),
      });
      this.emitState();
      return okResult(runRes);
    }

    const shellRaw = typeof args.shell === 'string' ? args.shell.trim() : 'auto';
    if (!ALLOWED_TERMINAL_SHELLS.has(shellRaw)) {
      return errorResult('Parameter "shell" must be one of "auto", "powershell", "cmd", "zsh", "bash", or "sh".');
    }

    const hasExplicitCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0;
    const safeCwd = await this.resolveTerminalCwd(args.cwd, workspaceId);
    const canonicalizeForTermMatch = (p: string): string => {
      try {
        if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
          return stripWinExtendedPrefix(fs.realpathSync.native(p));
        }
      } catch {
        // fall back to resolveRealPathSafe
      }
      return resolveRealPathSafe(p);
    };
    const canonicalSafeCwd = canonicalizeForTermMatch(safeCwd);
    const targetCwdNorm = normalizePathForCompare(canonicalSafeCwd);

    // Reuse the most recent running managed terminal matching cwd (or inside workspace root if cwd omitted)
    const candidates = this.terminals
      .list()
      .filter(t => {
        if (t.status !== 'running') return false;
        const termCwdCanonical = canonicalizeForTermMatch(t.cwd);
        const termCwdNorm = normalizePathForCompare(termCwdCanonical);
        const cwdMatches = hasExplicitCwd
          ? termCwdNorm === targetCwdNorm
          : termCwdNorm === targetCwdNorm || isPathInsideRoot(termCwdCanonical, canonicalSafeCwd);
        if (!cwdMatches) return false;
        if (shellRaw !== 'auto' && t.shell.toLowerCase() !== shellRaw.toLowerCase()) return false;
        return true;
      })
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    const terminalId =
      candidates.length > 0
        ? candidates[0].id
        : this.terminals.open({ cwd: safeCwd, shell: shellRaw as TerminalShellKind }).id;

    const runRes = await this.terminals.run(terminalId, command, {
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(waitForPattern !== undefined ? { waitForPattern } : {}),
      ...(idleMs !== undefined ? { idleMs } : {}),
    });
    this.emitState();
    return okResult(runRes);
  }

  private async handleTerminalSendInput(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(true);
    if (blocked) return blocked;

    if (typeof args.terminalId !== 'string' || !SAFE_TERMINAL_ID_RE.test(args.terminalId.trim())) {
      return errorResult('Parameter "terminalId" is required and must be a valid terminal ID.');
    }
    const tid = args.terminalId.trim();

    const hasText = args.text !== undefined;
    const hasSignal = args.signal !== undefined;
    if (!hasText && !hasSignal) {
      return errorResult('Provide "text" and/or "signal" ("ctrl+c", "ctrl+d", "enter", "escape").');
    }

    let text: string | undefined;
    if (hasText) {
      if (typeof args.text !== 'string' || args.text.includes('\0') || args.text.length > 16_384) {
        return errorResult('Parameter "text" must be a string (<= 16 KB) without NUL bytes.');
      }
      text = args.text;
    }

    let signal: TerminalSignalKind | undefined;
    if (hasSignal) {
      if (typeof args.signal !== 'string' || !ALLOWED_TERMINAL_SIGNALS.has(args.signal)) {
        return errorResult('Parameter "signal" must be one of "ctrl+c", "ctrl+d", "enter", or "escape".');
      }
      signal = args.signal as TerminalSignalKind;
    }

    const appendNewline = args.appendNewline !== undefined ? Boolean(args.appendNewline) : undefined;
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 50, 15_000, 300) : undefined;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    if (tid.startsWith('vsc-term-')) {
      const inst = await this.resolveVsCodeTerminalInstance(tid, workspaceId);
      const bridgeRes = await callBridge(
        inst,
        'POST',
        '/terminals/send',
        {
          terminalId: tid,
          ...(text !== undefined ? { text } : {}),
          ...(appendNewline !== undefined ? { appendNewline } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
        },
        (waitMs ?? 300) + 5_000,
      );
      return okResult({ workspaceId: inst.id, ...bridgeRes });
    }

    if (tid.startsWith('tmux-')) {
      const tmuxRes = await sendTmuxInput(tid, {
        ...(text !== undefined ? { text } : {}),
        ...(appendNewline !== undefined ? { appendNewline } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...this.getTmuxRedactionOpts(),
      });
      return okResult(tmuxRes);
    }

    const res = await this.terminals.sendInput(tid, {
      ...(text !== undefined ? { text } : {}),
      ...(appendNewline !== undefined ? { appendNewline } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}),
    });
    this.emitState();
    return okResult(res);
  }

  private async handleTerminalReadOutput(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(false);
    if (blocked) return blocked;

    if (typeof args.terminalId !== 'string' || !SAFE_TERMINAL_ID_RE.test(args.terminalId.trim())) {
      return errorResult('Parameter "terminalId" is required and must be a valid terminal ID.');
    }
    const tid = args.terminalId.trim();

    const sinceOffset =
      args.sinceOffset !== undefined ? clampInt(args.sinceOffset, 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
    const lastLines =
      args.lastLines !== undefined ? clampInt(args.lastLines, 1, 2000, 100) : undefined;
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 50, 30_000, 1_000) : undefined;
    const rawAnsi = args.rawAnsi !== undefined ? Boolean(args.rawAnsi) : undefined;
    let waitForPattern: string | undefined;
    if (args.waitForPattern !== undefined) {
      if (typeof args.waitForPattern !== 'string' || args.waitForPattern.length === 0 || args.waitForPattern.length > 512) {
        return errorResult('Parameter "waitForPattern" must be a non-empty string (<= 512 chars).');
      }
      waitForPattern = args.waitForPattern;
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    if (tid.startsWith('vsc-term-')) {
      const inst = await this.resolveVsCodeTerminalInstance(tid, workspaceId);
      const bridgeRes = await callBridge(
        inst,
        'POST',
        '/terminals/read',
        {
          terminalId: tid,
          ...(sinceOffset !== undefined ? { sinceOffset } : {}),
          ...(lastLines !== undefined ? { lastLines } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
          ...(waitForPattern !== undefined ? { waitForPattern } : {}),
          ...(rawAnsi !== undefined ? { rawAnsi } : {}),
        },
        (waitMs ?? 1_000) + 5_000,
      );
      return okResult({ workspaceId: inst.id, ...bridgeRes });
    }

    if (tid.startsWith('tmux-')) {
      const tmuxRes = await readTmuxPaneOutput(tid, {
        ...(lastLines !== undefined ? { lastLines } : {}),
        ...(rawAnsi !== undefined ? { rawAnsi } : {}),
        ...this.getTmuxRedactionOpts(),
      });
      return okResult(tmuxRes);
    }

    const res = await this.terminals.readOutput(tid, {
      ...(sinceOffset !== undefined ? { sinceOffset } : {}),
      ...(lastLines !== undefined ? { lastLines } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(waitForPattern !== undefined ? { waitForPattern } : {}),
      ...(rawAnsi !== undefined ? { rawAnsi } : {}),
    });
    return okResult(res);
  }

  private async handleTerminalClose(args: Record<string, unknown>): Promise<ToolResult> {
    const blocked = this.checkTerminalPolicy(true);
    if (blocked) return blocked;

    if (typeof args.terminalId !== 'string' || !SAFE_TERMINAL_ID_RE.test(args.terminalId.trim())) {
      return errorResult('Parameter "terminalId" is required and must be a valid terminal ID.');
    }
    const tid = args.terminalId.trim();
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    if (tid.startsWith('vsc-term-')) {
      const inst = await this.resolveVsCodeTerminalInstance(tid, workspaceId);
      const bridgeRes = await callBridge(inst, 'POST', '/terminals/close', { terminalId: tid });
      this.vscTerminalOwnerCache.delete(tid);
      return okResult({ workspaceId: inst.id, ...bridgeRes });
    }

    if (tid.startsWith('tmux-')) {
      return errorResult(
        `Cannot close external tmux pane "${tid}" via terminal_close. Send "exit" with terminal_send_input instead.`,
      );
    }

    const res = await this.terminals.close(tid);
    this.emitState();
    return okResult(res);
  }

  private resolveGitBaseRepoWithinRoot(safeCwd: string, matchedRoot: string): string {
    let cursor = safeCwd;
    const stopCmp = normalizePathForCompare(matchedRoot);
    for (let i = 0; i < 64; i++) {
      if (!isPathInsideRoot(cursor, matchedRoot)) break;
      if (fs.existsSync(path.join(cursor, '.git'))) {
        return cursor;
      }
      if (normalizePathForCompare(cursor) === stopCmp) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return safeCwd;
  }

  private async parseAndSpawnSwarmBatch(args: Record<string, unknown>): Promise<SwarmCliRunRecord[]> {
    if (!this.isCliWorkersEnabled()) {
      throw new HubHttpError(
        403,
        'CLI swarm workers are disabled by default. Enable "geminiIde.enableCliWorkers" in VS Code Settings or run "ge-hub config set enableCliWorkers true" (or pass --enable-cli-workers to ge-hub run).',
        'cli_workers_disabled',
      );
    }

    if (!Array.isArray(args.workers) || args.workers.length === 0 || args.workers.length > MAX_SWARM_BATCH_WORKERS) {
      throw new HubHttpError(
        400,
        `Parameter "workers" must be a non-empty array of 1..${MAX_SWARM_BATCH_WORKERS} worker specs.`,
        'invalid_workers',
      );
    }

    this.swarmPool.setMaxConcurrent(this.getMaxCliSwarmWorkers());
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    // eslint-disable-next-line no-control-regex
    const ctrlRe = /[\u0000-\u001f\u007f]/;
    const specs: SwarmCliSpawnSpec[] = [];

    for (let i = 0; i < args.workers.length; i++) {
      const raw = args.workers[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new HubHttpError(400, `workers[${i}] must be an object.`, 'invalid_worker');
      }
      const item = raw as Record<string, unknown>;

      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (name.length === 0 || name.length > 80 || ctrlRe.test(name)) {
        throw new HubHttpError(
          400,
          `workers[${i}].name must be a non-empty string (<= 80 chars, no control characters).`,
          'invalid_worker',
        );
      }

      let role: string | undefined;
      if (item.role !== undefined && item.role !== null) {
        if (typeof item.role !== 'string' || item.role.trim().length > 64 || ctrlRe.test(item.role)) {
          throw new HubHttpError(
            400,
            `workers[${i}].role must be a string (<= 64 chars, no control characters).`,
            'invalid_worker',
          );
        }
        const trimmedRole = item.role.trim();
        if (trimmedRole.length > 0) role = trimmedRole;
      }

      const engine = typeof item.engine === 'string' ? item.engine.trim() : '';
      if (!ALLOWED_CLI_AGENTS.has(engine)) {
        throw new HubHttpError(
          400,
          `workers[${i}].engine must be one of "claude", "codex", "gemini", or "agy".`,
          'invalid_engine',
        );
      }

      if (typeof item.prompt !== 'string' || item.prompt.trim().length === 0) {
        throw new HubHttpError(
          400,
          `workers[${i}].prompt is required and must be a non-empty string.`,
          'invalid_prompt',
        );
      }
      if (item.prompt.length > MAX_SWARM_PROMPT_CHARS) {
        throw new HubHttpError(
          400,
          `workers[${i}].prompt exceeds maximum length of ${MAX_SWARM_PROMPT_CHARS} characters.`,
          'invalid_prompt',
        );
      }

      let model: string | undefined;
      if (item.model !== undefined && item.model !== null && item.model !== '') {
        if (typeof item.model !== 'string') {
          throw new HubHttpError(400, `workers[${i}].model must be a string.`, 'invalid_model');
        }
        const trimmedModel = item.model.trim();
        if (trimmedModel.length > 0) {
          if (trimmedModel.startsWith('-') || !SAFE_SWARM_MODEL_RE.test(trimmedModel)) {
            throw new HubHttpError(
              400,
              `workers[${i}].model contains disallowed characters or leading dash.`,
              'invalid_model',
            );
          }
          model = trimmedModel;
        }
      }

      const worktree = item.worktree === true;
      const timeoutSec =
        item.timeoutSec !== undefined && item.timeoutSec !== null
          ? clampInt(item.timeoutSec, 5, 1800, 300)
          : undefined;

      let safeCwd: string;
      let matchedRoot: string;
      if (typeof item.cwd === 'string' && item.cwd.trim().length > 0) {
        const resolvedInfo = await this.resolveSecureWorkspacePath(item.cwd, ctx, workspaceId, 'stat');
        safeCwd = resolvedInfo.resolved;
        matchedRoot = resolvedInfo.matchedRoot;
      } else {
        safeCwd = resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);
        matchedRoot = ctx.allowedRoots.find(r => isPathInsideRoot(safeCwd, r)) ?? safeCwd;
      }

      let cwdStat: fs.Stats;
      try {
        cwdStat = fs.statSync(safeCwd);
      } catch {
        throw new HubHttpError(400, `workers[${i}].cwd directory not found: "${safeCwd}"`, 'invalid_cwd');
      }
      if (!cwdStat.isDirectory()) {
        throw new HubHttpError(400, `workers[${i}].cwd is not a directory: "${safeCwd}"`, 'invalid_cwd');
      }

      const baseRepoDir = worktree ? this.resolveGitBaseRepoWithinRoot(safeCwd, matchedRoot) : undefined;
      specs.push({
        name,
        ...(role !== undefined ? { role } : {}),
        engine: engine as SwarmCliEngine,
        prompt: item.prompt,
        cwd: safeCwd,
        ...(model !== undefined ? { model } : {}),
        ...(worktree ? { worktree: true, baseRepoDir } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      });
    }

    const runs = await this.swarmPool.spawnBatch(specs);
    this.emitState();
    return runs;
  }

  private async reviewSwarmWorktreeRedacted(runId: string): Promise<SwarmWorktreeReview> {
    const rev = await this.swarmPool.reviewWorktree(runId);
    const secrets = this.getLiveSecretStrings();
    const statusRed = redactSecrets(rev.statusShort, secrets);
    const statRed = redactSecrets(rev.diffStat, secrets);
    const diffRed = redactSecrets(rev.diff, secrets);
    const totalRedacted = statusRed.count + statRed.count + diffRed.count;
    if (totalRedacted > 0) {
      this.audit.addRedactedSecrets(totalRedacted);
    }
    return {
      ...rev,
      statusShort: statusRed.text,
      diffStat: statRed.text,
      diff: diffRed.text,
    };
  }

  private async mergeSwarmWorktreeRedacted(
    runId: string,
    opts: { strategy?: 'merge' | 'squash'; cleanup?: boolean },
  ): Promise<SwarmWorktreeMergeResult> {
    const res = await this.swarmPool.mergeWorktree(runId, opts);
    const secrets = this.getLiveSecretStrings();
    const msgRed = redactSecrets(res.message, secrets);
    if (msgRed.count > 0) {
      this.audit.addRedactedSecrets(msgRed.count);
    }
    this.emitState();
    return {
      ...res,
      message: msgRed.text,
    };
  }

  private async handleSwarmCliSpawn(args: Record<string, unknown>): Promise<ToolResult> {
    const runs = await this.parseAndSpawnSwarmBatch(args);
    return okResult({
      ok: true,
      spawnedCount: runs.length,
      runs,
      summary: this.swarmPool.getSummary(),
    });
  }

  private async handleSwarmCliWait(args: Record<string, unknown>): Promise<ToolResult> {
    let runIds: string[] | undefined;
    if (args.runIds !== undefined) {
      if (!Array.isArray(args.runIds) || args.runIds.length > 50) {
        return errorResult('Parameter "runIds" must be an array of at most 50 valid run IDs.');
      }
      runIds = [];
      for (const raw of args.runIds) {
        if (typeof raw !== 'string' || !SAFE_SWARM_RUN_ID_RE.test(raw.trim())) {
          return errorResult(`Invalid runId in "runIds": "${String(raw)}"`);
        }
        runIds.push(raw.trim());
      }
    }

    let waitFor: 'any' | 'all' = 'any';
    if (args.waitFor !== undefined) {
      if (args.waitFor !== 'any' && args.waitFor !== 'all') {
        return errorResult('Parameter "waitFor" must be "any" or "all".');
      }
      waitFor = args.waitFor;
    }

    const timeoutSec = clampInt(args.timeoutSec, 1, 60, 25);
    const waitRes = await this.swarmPool.wait({
      ...(runIds !== undefined ? { runIds } : {}),
      waitFor,
      timeoutSec,
    });
    return okResult({ ok: true, ...waitRes });
  }

  private async handleSwarmCliStatus(args: Record<string, unknown>): Promise<ToolResult> {
    const limit = args.limit !== undefined ? clampInt(args.limit, 1, 100, 50) : undefined;
    const summary = limit !== undefined ? this.swarmPool.list(limit) : this.swarmPool.getSummary();
    return okResult({
      ok: true,
      cliWorkersEnabled: this.isCliWorkersEnabled(),
      ...summary,
      installedEngines: detectInstalledCliAgents(),
    });
  }

  private async handleSwarmCliLogs(args: Record<string, unknown>): Promise<ToolResult> {
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
    if (!runId || !SAFE_SWARM_RUN_ID_RE.test(runId)) {
      return errorResult('Parameter "runId" is required and must be a valid run ID.');
    }
    if (!this.swarmPool.get(runId)) {
      return errorResult(`Unknown swarm runId: "${runId}"`);
    }
    const sinceOffset =
      args.sinceOffset !== undefined ? clampInt(args.sinceOffset, 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
    const lastLines =
      args.lastLines !== undefined ? clampInt(args.lastLines, 1, 2000, 200) : undefined;
    const logs = this.swarmPool.readLogs(runId, {
      ...(sinceOffset !== undefined ? { sinceOffset } : {}),
      ...(lastLines !== undefined ? { lastLines } : {}),
    });
    return okResult(logs);
  }

  private async handleSwarmCliCancel(args: Record<string, unknown>): Promise<ToolResult> {
    const all = args.all === true;
    const runId = typeof args.runId === 'string' ? args.runId.trim() : undefined;
    if (!all && (!runId || runId.length === 0)) {
      return errorResult('Provide either "runId" or "all": true.');
    }
    if (runId !== undefined && runId.length > 0 && !SAFE_SWARM_RUN_ID_RE.test(runId)) {
      return errorResult('Parameter "runId" must be a valid run ID.');
    }
    const res = this.swarmPool.cancel(runId && runId.length > 0 ? runId : undefined, all);
    this.emitState();
    return okResult({ ...res, summary: this.swarmPool.getSummary() });
  }

  private async handleSwarmWorktreeMerge(args: Record<string, unknown>): Promise<ToolResult> {
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
    if (!runId || !SAFE_SWARM_RUN_ID_RE.test(runId)) {
      return errorResult('Parameter "runId" is required and must be a valid run ID.');
    }
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action !== 'review' && action !== 'merge') {
      return errorResult('Parameter "action" must be "review" or "merge".');
    }
    if (!this.swarmPool.get(runId)) {
      return errorResult(`Unknown swarm runId: "${runId}"`);
    }
    if (action === 'review') {
      const review = await this.reviewSwarmWorktreeRedacted(runId);
      return okResult(review);
    }

    let strategy: 'merge' | 'squash' = 'merge';
    if (args.strategy !== undefined) {
      if (args.strategy !== 'merge' && args.strategy !== 'squash') {
        return errorResult('Parameter "strategy" must be "merge" or "squash".');
      }
      strategy = args.strategy;
    }
    const cleanup = args.cleanup === undefined ? true : Boolean(args.cleanup);
    const merged = await this.mergeSwarmWorktreeRedacted(runId, { strategy, cleanup });
    return okResult(merged);
  }

  private sendSwarmRestError(res: ServerResponse, err: unknown): void {
    const statusCode =
      err instanceof PathPolicyError
        ? err.statusCode
        : err instanceof HubHttpError
          ? err.statusCode
          : 400;
    const message = (err as Error)?.message || String(err);
    this.sendJsonResponse(res, statusCode, { ok: false, error: message }, { 'Cache-Control': 'no-store' });
  }

  private decodeSwarmRunIdParam(rawSegment: string): string {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment).trim();
    } catch {
      throw new HubHttpError(400, 'Malformed runId URL encoding.', 'invalid_run_id');
    }
    if (!decoded || !SAFE_SWARM_RUN_ID_RE.test(decoded)) {
      throw new HubHttpError(400, `Invalid runId: "${decoded}"`, 'invalid_run_id');
    }
    return decoded;
  }

  private async handleSwarmRestRequest(
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
    remote: string,
  ): Promise<boolean> {
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/swarm/agents') {
      const rawLimit = url.searchParams.get('limit');
      const summary =
        rawLimit !== null && rawLimit.trim().length > 0
          ? this.swarmPool.list(clampInt(rawLimit, 1, 100, 50))
          : this.swarmPool.getSummary();
      this.sendJsonResponse(
        res,
        200,
        {
          ok: true,
          cliWorkersEnabled: this.isCliWorkersEnabled(),
          ...summary,
          installedEngines: detectInstalledCliAgents(),
        },
        { 'Cache-Control': 'no-store' },
      );
      return true;
    }

    if (method === 'POST' && pathname === '/swarm/agents/spawn') {
      try {
        const body = await readBoundedJsonBody(req, MAX_MCP_BODY_BYTES);
        if (!body.parsed || typeof body.parsed !== 'object' || Array.isArray(body.parsed)) {
          throw new HubHttpError(400, 'Request body must be a JSON object with a "workers" array.', 'invalid_body');
        }
        const runs = await this.parseAndSpawnSwarmBatch(body.parsed as Record<string, unknown>);
        this.audit.record({
          event: 'swarm_rest_spawn',
          ok: true,
          remote,
          detail: { count: runs.length },
        });
        this.sendJsonResponse(
          res,
          200,
          {
            ok: true,
            spawnedCount: runs.length,
            runs,
            summary: this.swarmPool.getSummary(),
          },
          { 'Cache-Control': 'no-store' },
        );
      } catch (err: unknown) {
        this.audit.record({
          event: 'swarm_rest_spawn',
          ok: false,
          remote,
          detail: { error: (err as Error)?.message || String(err) },
        });
        this.sendSwarmRestError(res, err);
      }
      return true;
    }

    if (method === 'POST' && pathname === '/swarm/agents/cancel-all') {
      const result = this.swarmPool.cancel(undefined, true);
      this.emitState();
      this.audit.record({
        event: 'swarm_rest_cancel_all',
        ok: result.ok,
        remote,
        detail: { cancelledCount: result.cancelled.length },
      });
      this.sendJsonResponse(
        res,
        200,
        {
          ...result,
          summary: this.swarmPool.getSummary(),
        },
        { 'Cache-Control': 'no-store' },
      );
      return true;
    }

    const logsMatch = /^\/swarm\/agents\/([^/]+)\/logs$/.exec(pathname);
    if (method === 'GET' && logsMatch) {
      try {
        const runId = this.decodeSwarmRunIdParam(logsMatch[1]);
        if (!this.swarmPool.get(runId)) {
          throw new HubHttpError(404, `Unknown swarm runId: "${runId}"`, 'run_not_found');
        }
        const rawSince = url.searchParams.get('sinceOffset');
        const rawLast = url.searchParams.get('lastLines');
        const sinceOffset =
          rawSince !== null && rawSince.trim().length > 0
            ? clampInt(rawSince, 0, Number.MAX_SAFE_INTEGER, 0)
            : undefined;
        const lastLines =
          rawLast !== null && rawLast.trim().length > 0
            ? clampInt(rawLast, 1, 2000, 200)
            : undefined;
        const logs = this.swarmPool.readLogs(runId, {
          ...(sinceOffset !== undefined ? { sinceOffset } : {}),
          ...(lastLines !== undefined ? { lastLines } : {}),
        });
        this.sendJsonResponse(res, 200, logs, { 'Cache-Control': 'no-store' });
      } catch (err: unknown) {
        this.sendSwarmRestError(res, err);
      }
      return true;
    }

    const cancelMatch = /^\/swarm\/agents\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      try {
        const runId = this.decodeSwarmRunIdParam(cancelMatch[1]);
        if (!this.swarmPool.get(runId)) {
          throw new HubHttpError(404, `Unknown swarm runId: "${runId}"`, 'run_not_found');
        }
        const result = this.swarmPool.cancel(runId, false);
        this.emitState();
        this.audit.record({
          event: 'swarm_rest_cancel',
          ok: result.ok,
          remote,
          detail: { runId, cancelled: result.cancelled },
        });
        this.sendJsonResponse(
          res,
          200,
          {
            ...result,
            summary: this.swarmPool.getSummary(),
          },
          { 'Cache-Control': 'no-store' },
        );
      } catch (err: unknown) {
        this.sendSwarmRestError(res, err);
      }
      return true;
    }

    const mergeMatch = /^\/swarm\/agents\/([^/]+)\/merge$/.exec(pathname);
    if (method === 'POST' && mergeMatch) {
      try {
        const runId = this.decodeSwarmRunIdParam(mergeMatch[1]);
        if (!this.swarmPool.get(runId)) {
          throw new HubHttpError(404, `Unknown swarm runId: "${runId}"`, 'run_not_found');
        }
        const body = await readBoundedJsonBody(req, MAX_MCP_BODY_BYTES);
        if (!body.parsed || typeof body.parsed !== 'object' || Array.isArray(body.parsed)) {
          throw new HubHttpError(400, 'Request body must be a JSON object.', 'invalid_body');
        }
        const payload = body.parsed as Record<string, unknown>;
        const action = typeof payload.action === 'string' ? payload.action.trim() : '';
        if (action !== 'review' && action !== 'merge') {
          throw new HubHttpError(400, 'Parameter "action" must be "review" or "merge".', 'invalid_action');
        }

        if (action === 'review') {
          const review = await this.reviewSwarmWorktreeRedacted(runId);
          this.sendJsonResponse(res, 200, review, { 'Cache-Control': 'no-store' });
          return true;
        }

        let strategy: 'merge' | 'squash' = 'merge';
        if (payload.strategy !== undefined) {
          if (payload.strategy !== 'merge' && payload.strategy !== 'squash') {
            throw new HubHttpError(400, 'Parameter "strategy" must be "merge" or "squash".', 'invalid_strategy');
          }
          strategy = payload.strategy;
        }
        const cleanup = payload.cleanup === undefined ? true : Boolean(payload.cleanup);
        const merged = await this.mergeSwarmWorktreeRedacted(runId, { strategy, cleanup });
        this.audit.record({
          event: 'swarm_rest_merge',
          ok: merged.ok,
          remote,
          detail: { runId, strategy, cleanup, merged: merged.merged, conflict: merged.conflict },
        });
        this.sendJsonResponse(res, 200, merged, { 'Cache-Control': 'no-store' });
      } catch (err: unknown) {
        this.audit.record({
          event: 'swarm_rest_merge',
          ok: false,
          remote,
          detail: { error: (err as Error)?.message || String(err) },
        });
        this.sendSwarmRestError(res, err);
      }
      return true;
    }

    return false;
  }
}
