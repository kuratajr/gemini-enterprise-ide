import childProcess from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  McpAggregator,
  loadMergedMcpServerConfigs,
  type AggregatedServerStatus,
  type ExternalMcpServersMap,
} from './mcpAggregator.ts';

export interface McpHubOptions {
  port: number;
  registryPath?: string;
  getAutoScanRoots: () => string[];
  getExtraMcpServers?: () => ExternalMcpServersMap;
  getExtraMcpConfigPath?: () => string;
  isShellToolEnabled?: () => boolean;
  isCliWorkersEnabled?: () => boolean;
  onStateChange?: (state: McpHubStatus) => void;
  log?: (msg: string) => void;
  retryIntervalMs?: number;
}

export interface McpHubStatus {
  role: 'leader' | 'standby' | 'stopped';
  port: number;
  activeSessions: number;
  lastError: string | null;
  extraServers?: AggregatedServerStatus[];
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

interface ToolResult {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
}

const HUB_SERVER_NAME = 'gemini-enterprise-ide';
const HUB_SERVER_VERSION = '0.3.2';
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
const DEFAULT_CORS_ALLOW_HEADERS =
  'Content-Type, Authorization, Accept, Cache-Control, Last-Event-ID, mcp-protocol-version, mcp-session-id';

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
const ALLOWED_CLI_AGENTS = new Set(['claude', 'codex', 'agy']);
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
  options: { cwd: string; timeoutMs: number; maxOutputBytes?: number },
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
  agent: 'claude' | 'codex' | 'agy',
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

export const HUB_TOOLS = [
  {
    name: 'vscode_list_workspaces',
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
    name: 'repo_search_text',
    description:
      'Fast recursive text search across any allowed VS Code workspace or autoScanRoots repository (skips .git, node_modules, dist, and binary/large files >512 KB; max 100 matches).',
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
    description:
      'Create or overwrite a UTF-8 file inside an allowed VS Code workspace or autoScanRoots repository (max 2 MB, strict symlink-safe path jail).',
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
    description:
      'Opt-in only (requires geminiIde.enableCliWorkers = true): dispatch a non-interactive task to a local CLI worker (claude, codex, or agy) inside a path-jailed directory and return stdout/stderr + git diff --stat.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['claude', 'codex', 'agy'],
          description: 'Allowlisted CLI worker agent: claude, codex, or agy.',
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
] as const;

export class McpHubLeader {
  private readonly options: McpHubOptions;
  private readonly retryIntervalMs: number;
  private readonly aggregator: McpAggregator;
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

  constructor(options: McpHubOptions) {
    this.options = options;
    this.port = options.port;
    this.boundPort = options.port;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.aggregator = new McpAggregator({
      log: msg => this.logMsg(msg),
      onChange: () => {
        this.cachedMergedTools = null;
        this.emitState();
      },
    });
  }

  public getStatus(): McpHubStatus {
    return {
      role: this.role,
      port: this.boundPort,
      activeSessions: this.sessions.size,
      lastError: this.lastError,
      extraServers: this.aggregator.getServerStatuses(),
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

    if (this.role === 'leader' && this.httpServerV4) {
      return this.getStatus();
    }

    await this.tryAcquireLeader();
    return this.getStatus();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearRetryTimer();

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

    await this.aggregator.stopAll();

    const srvV6 = this.httpServerV6;
    const srvV4 = this.httpServerV4;
    this.httpServerV6 = null;
    this.httpServerV4 = null;
    // Close IPv6 companion before IPv4 leader-lock socket so standby failover
    // never acquires 127.0.0.1 while [::1] is still bound by the outgoing leader.
    await this.closeHttpServer(srvV6);
    await this.closeHttpServer(srvV4);

    this.role = 'stopped';
    this.lastError = null;
    this.cachedMergedTools = null;
    this.cachedRegistry = null;
    this.cachedAutoScan = null;
    this.cachedWorkspaceCtx = null;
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

  private setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');

    const rawRequested = req.headers['access-control-request-headers'];
    const requestedHeaders =
      typeof rawRequested === 'string'
        ? rawRequested
            .replace(/[^A-Za-z0-9!#$%&'*+\-.^_`|~,\s]/g, '')
            .trim()
            .slice(0, 512)
        : '';
    res.setHeader(
      'Access-Control-Allow-Headers',
      requestedHeaders.length > 0 ? requestedHeaders : DEFAULT_CORS_ALLOW_HEADERS,
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, mcp-protocol-version');
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.setCorsHeaders(req, res);

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${this.boundPort || this.port || 3006}`);

    if (method === 'GET' && url.pathname === '/health') {
      const builtInTools = HUB_TOOLS.length;
      const aggregatedTools = this.aggregator.listAggregatedTools().length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: HUB_SERVER_VERSION,
          role: this.role,
          port: this.boundPort,
          activeSessions: this.sessions.size,
          builtInTools,
          aggregatedTools,
          tools: builtInTools + aggregatedTools,
          extraServers: this.aggregator.getServerStatuses(),
        }),
      );
      return;
    }

    if (method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/message', res);
      const server = this.createMcpSessionServer();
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
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Failed to establish SSE session' }));
        }
      }
      return;
    }

    if (method === 'POST' && url.pathname === '/message') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const session = sessionId ? this.sessions.get(sessionId) : undefined;
      if (!session) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Unknown sessionId: ${sessionId || '(missing)'}` }));
        return;
      }

      try {
        await session.transport.handlePostMessage(req, res);
      } catch (err: unknown) {
        this.logMsg(`POST /message error: ${(err as Error)?.message || err}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error)?.message || String(err) }));
        }
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private createMcpSessionServer(): Server {
    const server = new Server(
      { name: HUB_SERVER_NAME, version: HUB_SERVER_VERSION },
      { capabilities: { tools: {}, resources: {} } },
    );

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [],
    }));

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (!this.cachedMergedTools) {
        this.cachedMergedTools = [
          ...(HUB_TOOLS as unknown as Array<Record<string, unknown>>),
          ...(this.aggregator.listAggregatedTools() as unknown as Array<Record<string, unknown>>),
        ];
      }
      return { tools: this.cachedMergedTools };
    });

    server.setRequestHandler(CallToolRequestSchema, async request => {
      const name = request.params?.name;
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return await this.dispatchTool(name, args);
      } catch (err: unknown) {
        const msg = (err as Error)?.message || String(err);
        this.logMsg(`Tool "${name}" error: ${msg}`);
        return errorResult(msg);
      }
    });

    return server;
  }

  private getRegistryPath(): string {
    return getDefaultRegistryPath(this.options.registryPath);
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

    const rawConfigured = this.getRawAutoScanRoots();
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
      case 'repo_search_text':
        return this.handleRepoSearchText(args);
      case 'repo_write_file':
        return this.handleRepoWriteFile(args);
      case 'repo_worktree_manage':
        return this.handleRepoWorktreeManage(args);
      case 'repo_run_command':
        return this.handleRepoRunCommand(args);
      case 'swarm_dispatch_cli':
        return this.handleSwarmDispatchCli(args);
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

  private async handleGetDiagnostics(args: Record<string, unknown>): Promise<ToolResult> {
    const severity = typeof args.severity === 'string' ? args.severity : 'all';
    if (!['all', 'error', 'warning'].includes(severity)) {
      return errorResult('Invalid severity: must be "all", "error", or "warning".');
    }

    const ctx = await this.getWorkspaceContext(true);
    if (ctx.liveInstances.length === 0) {
      return errorResult(noVsCodeMessage());
    }

    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    let safePath: string | undefined;
    let inst: LiveBridgeInstance;

    if (args.path !== undefined) {
      if (typeof args.path !== 'string' || args.path.trim().length === 0) {
        return errorResult('Parameter "path" must be a non-empty string when provided.');
      }
      safePath = resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx);
      inst =
        findInstanceForPath(safePath, ctx.liveInstances, workspaceId) ||
        selectVsCodeInstance(ctx.liveInstances, workspaceId);
    } else {
      inst = selectVsCodeInstance(ctx.liveInstances, workspaceId);
    }

    const params = new URLSearchParams({ severity });
    if (safePath) params.set('path', safePath);

    const data = await callBridge(inst, 'GET', `/diagnostics?${params.toString()}`);
    const items = Array.isArray(data.items) ? data.items.slice(0, 200) : [];
    return okResult({
      workspaceId: inst.id,
      total: typeof data.total === 'number' ? data.total : items.length,
      items,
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

  private async handleOpenFile(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }
    const line = args.line !== undefined ? clampInt(args.line, 1, 10_000_000, 1) : undefined;
    const column = args.column !== undefined ? clampInt(args.column, 1, 1_000_000, 1) : undefined;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const ctx = await this.getWorkspaceContext(true);
    if (ctx.liveInstances.length === 0) {
      return errorResult(noVsCodeMessage());
    }

    const safePath = resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx);
    const inst = findInstanceForPath(safePath, ctx.liveInstances, workspaceId);
    if (!inst) {
      return errorResult(
        `No open VS Code window owns "${safePath}". Open its repository folder in VS Code to use vscode_open_file.`,
      );
    }

    const payload: Record<string, unknown> = { path: safePath };
    if (line !== undefined) payload.line = line;
    if (column !== undefined) payload.column = column;

    const result = await callBridge(inst, 'POST', '/open-file', payload);
    return okResult({ workspaceId: inst.id, path: safePath, ...result });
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

    const safePath = resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx);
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
    return okResult({ workspaceId: inst.id, path: safePath, ...result });
  }

  private async handleRepoListFiles(args: Record<string, unknown>): Promise<ToolResult> {
    const ctx = await this.getWorkspaceContext(false);
    const maxDepth = clampInt(args.maxDepth, 0, 8, 2);
    const maxEntries = clampInt(args.maxEntries, 1, MAX_LIST_ENTRIES, 200);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const targetDir =
      typeof args.path === 'string' && args.path.trim().length > 0
        ? resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx)
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(targetDir);
    } catch {
      return errorResult(`Directory not found: "${targetDir}"`);
    }
    if (!stat.isDirectory()) {
      return errorResult(`Path is not a directory: "${targetDir}"`);
    }

    const entries: Array<{ path: string; type: 'file' | 'dir' }> = [];
    let truncated = false;
    const canonicalRoots = ctx.allowedRoots;
    const visitedDirs = new Set<string>([targetDir]);

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (truncated) return;
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const d of dirents) {
        if (SKIP_DIR_NAMES.has(d.name)) continue;
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }

        const full = path.join(dir, d.name);
        let realFull = full;
        let isDir = d.isDirectory();
        let isFile = d.isFile();

        if (d.isSymbolicLink()) {
          try {
            realFull = resolveRealPathSafe(full);
            if (!canonicalRoots.some(r => isPathInsideRoot(realFull, r))) continue;
            const st = await fs.promises.stat(realFull);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }

        if (!isDir && !isFile) continue;

        entries.push({
          path: toPosixRelative(targetDir, full),
          type: isDir ? 'dir' : 'file',
        });

        if (isDir && depth < maxDepth && !visitedDirs.has(realFull)) {
          visitedDirs.add(realFull);
          await walk(realFull, depth + 1);
        }
      }
    };

    await walk(targetDir, 0);

    return okResult({
      root: targetDir,
      maxDepth,
      maxEntries,
      truncated,
      count: entries.length,
      entries,
    });
  }

  private async handleRepoReadFile(args: Record<string, unknown>): Promise<ToolResult> {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return errorResult('Parameter "path" is required and must be a non-empty string.');
    }

    const ctx = await this.getWorkspaceContext(false);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const safePath = resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx);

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
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) {
        return errorResult(`Path is not a file: "${safePath}"`);
      }
      if (stat.size > MAX_READ_FILE_BYTES) {
        return errorResult(
          `File "${safePath}" is ${stat.size} bytes (exceeds ${MAX_READ_FILE_BYTES} byte safety limit).`,
        );
      }
      buf = await fh.readFile();
    } finally {
      await fh.close().catch(() => undefined);
    }

    if (isLikelyBinaryBuffer(buf)) {
      return errorResult(`File "${safePath}" appears to be binary and cannot be read as UTF-8 text.`);
    }

    const text = buf.toString('utf8');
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
      content: selectedLines.join('\n'),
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
    const needle = caseSensitive ? args.query : args.query.toLowerCase();
    const needleBuf = caseSensitive ? Buffer.from(needle, 'utf8') : null;
    const lowerAsciiNeedle = !caseSensitive && isPureAscii(needle) ? Buffer.from(needle, 'ascii') : null;
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;

    const targetPath =
      typeof args.path === 'string' && args.path.trim().length > 0
        ? resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx)
        : resolveWorkspaceBaseDir(ctx.allowedRoots, workspaceId, ctx);

    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.stat(targetPath);
    } catch {
      return errorResult(`Search path not found: "${targetPath}"`);
    }

    const baseForRel = rootStat.isDirectory() ? targetPath : path.dirname(targetPath);
    const canonicalRoots = ctx.allowedRoots;
    const visitedDirs = new Set<string>();
    const matches: Array<{ path: string; line: number; column: number; preview: string }> = [];
    let searchedFiles = 0;
    let skippedLargeOrBinary = 0;
    let truncated = false;

    const searchFile = async (filePath: string, displayPath: string): Promise<void> => {
      if (truncated) return;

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
        if (!st.isFile()) return;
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

          const full = path.join(dir, d.name);
          let realFull = full;
          let isDir = d.isDirectory();
          let isFile = d.isFile();

          if (d.isSymbolicLink()) {
            try {
              realFull = resolveRealPathSafe(full);
              if (!canonicalRoots.some(r => isPathInsideRoot(realFull, r))) continue;
              const st = await fs.promises.stat(realFull);
              isDir = st.isDirectory();
              isFile = st.isFile();
            } catch {
              continue;
            }
          }

          if (isDir) {
            dirQueue.push(realFull);
          } else if (isFile) {
            pendingFiles.push({ filePath: realFull, displayPath: toPosixRelative(baseForRel, full) });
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

    const safePath = resolveSafePath(args.path, ctx.allowedRoots, workspaceId, ctx);
    const canonicalRoots = ctx.allowedRoots;

    // Reject overwriting a directory
    try {
      const existingStat = await fs.promises.stat(safePath);
      if (existingStat.isDirectory()) {
        return errorResult(`Cannot write file: "${safePath}" is an existing directory.`);
      }
    } catch {
      // File does not exist yet — allowed.
    }

    const parentDir = path.dirname(safePath);
    const realParent = resolveRealPathSafe(parentDir);
    if (!canonicalRoots.some(r => isPathInsideRoot(realParent, r))) {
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

    // Re-verify resolved path after mkdir in case any path component changed.
    const verifiedPath = resolveRealPathSafe(safePath);
    if (!canonicalRoots.some(r => isPathInsideRoot(verifiedPath, r))) {
      return errorResult(`Access denied: target "${args.path}" resolves outside allowed roots.`);
    }

    await fs.promises.writeFile(verifiedPath, args.content, 'utf8');
    const lineCount = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;

    return okResult({
      ok: true,
      path: verifiedPath,
      bytesWritten: byteLength,
      lines: lineCount,
    });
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
        ? resolveSafePath(args.repoPath, ctx.allowedRoots, workspaceId, ctx)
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

    if (action === 'list') {
      const res = await execFileSafe('git', ['worktree', 'list', '--porcelain'], {
        cwd: repoDir,
        timeoutMs: 15_000,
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
        ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
        { cwd: repoDir, timeoutMs: 10_000 },
      );
      const gitArgs =
        branchCheck.exitCode === 0
          ? ['worktree', 'add', worktreePath, branchName]
          : ['worktree', 'add', '-b', branchName, worktreePath, ...(baseRef ? [baseRef] : [])];

      const res = await execFileSafe('git', gitArgs, { cwd: repoDir, timeoutMs: 30_000 });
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

    const res = await execFileSafe('git', ['worktree', 'remove', worktreePath], {
      cwd: repoDir,
      timeoutMs: 30_000,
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
        ? resolveSafePath(args.cwd, ctx.allowedRoots, workspaceId, ctx)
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
    if (this.options.isCliWorkersEnabled?.() !== true) {
      return errorResult(
        'swarm_dispatch_cli is disabled by default. Enable "geminiIde.enableCliWorkers" in VS Code Settings to allow CLI worker dispatch.',
      );
    }

    const agent = typeof args.agent === 'string' ? args.agent.trim() : '';
    if (!ALLOWED_CLI_AGENTS.has(agent)) {
      return errorResult('Parameter "agent" must be one of "claude", "codex", or "agy".');
    }
    if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
      return errorResult('Parameter "prompt" is required and must be a non-empty string.');
    }
    if (args.prompt.length > 100_000) {
      return errorResult('Parameter "prompt" exceeds maximum length of 100,000 characters.');
    }

    const timeoutMs = clampInt(args.timeoutMs, 5_000, MAX_CLI_TIMEOUT_MS, DEFAULT_CLI_TIMEOUT_MS);
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined;
    const ctx = await this.getWorkspaceContext(false);
    const safeCwd =
      typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? resolveSafePath(args.cwd, ctx.allowedRoots, workspaceId, ctx)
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
      agent as 'claude' | 'codex' | 'agy',
      args.prompt,
    );

    const res = await execFileSafe(command, cliArgs, {
      cwd: safeCwd,
      timeoutMs,
      maxOutputBytes: MAX_CMD_OUTPUT_BYTES,
    });

    const diffRes = await execFileSafe('git', ['diff', '--stat'], {
      cwd: safeCwd,
      timeoutMs: 10_000,
      maxOutputBytes: 8 * 1024,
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
}
