import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  HubHttpError,
  buildSafeSubprocessEnv,
  getSafeGitPrefixArgs,
  redactSecrets,
  validateRawPathHygiene,
} from './hubSecurity.ts';
import { killProcessTree } from './hubExecAndJobs.ts';

// ---------------------------------------------------------------------------
// Public Contract Types
// ---------------------------------------------------------------------------

export type SwarmCliEngine = 'claude' | 'codex' | 'gemini' | 'agy';

export type SwarmCliRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

export interface SwarmCliSpawnSpec {
  name: string;
  role?: string;
  engine: SwarmCliEngine;
  prompt: string;
  cwd: string;
  model?: string;
  worktree?: boolean;
  baseRepoDir?: string;
  timeoutSec?: number;
}

export interface SwarmCliRunRecord {
  runId: string;
  name: string;
  role: string;
  engine: SwarmCliEngine;
  model: string | null;
  status: SwarmCliRunStatus;
  cwd: string;
  baseRepoDir: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  pid: number | null;
  exitCode: number | null;
  error: string | null;
  gitDiffStat: string;
  changedFiles: string[];
  bufferedBytes: number;
  nextOffset: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  timeoutSec: number;
}

export interface SwarmCliPoolSummary {
  maxConcurrent: number;
  queued: number;
  running: number;
  completed: number;
  total: number;
  runs: SwarmCliRunRecord[];
}

export interface SwarmWorktreeReview {
  ok: boolean;
  runId: string;
  name: string;
  worktreePath: string;
  worktreeBranch: string;
  baseRepoDir: string;
  statusShort: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
}

export interface SwarmWorktreeMergeResult {
  ok: boolean;
  runId: string;
  name: string;
  strategy: 'merge' | 'squash';
  merged: boolean;
  conflict: boolean;
  conflictFiles: string[];
  cleanedUp: boolean;
  message: string;
}

export interface HubSwarmAgentPoolOptions {
  maxConcurrent?: number;
  maxHistory?: number;
  redactFn?: (text: string) => { text: string; count: number };
  onRedacted?: (n: number) => void;
  resolveCliCommand?: (
    engine: SwarmCliEngine,
    prompt: string,
    model?: string,
  ) => { command: string; args: string[] };
}

// ---------------------------------------------------------------------------
// Constants & Hygiene Helpers
// ---------------------------------------------------------------------------

export const SWARM_CLI_ENGINES: readonly SwarmCliEngine[] = ['claude', 'codex', 'gemini', 'agy'];
const ENGINE_SET = new Set<string>(SWARM_CLI_ENGINES);

export const DEFAULT_SWARM_LOG_BUFFER_BYTES = 262_144; // 256 KiB per run
const MAX_REVIEW_DIFF_BYTES = 65_536; // 64 KiB for reviewWorktree
const DEFAULT_MAX_CONCURRENT = 6;
const MIN_MAX_CONCURRENT = 1;
const MAX_MAX_CONCURRENT = 10;
const MAX_BATCH_SIZE = 10;
const DEFAULT_MAX_HISTORY = 200;
const DEFAULT_TIMEOUT_SEC = 300;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 3600;
const DEFAULT_WAIT_TIMEOUT_SEC = 30;
const MIN_WAIT_TIMEOUT_SEC = 0.05;
const MAX_WAIT_TIMEOUT_SEC = 300;
const MAX_PROMPT_CHARS = 200_000;
const MAX_CHANGED_FILES = 200;
const GIT_CMD_TIMEOUT_MS = 30_000;
const GIT_QUICK_TIMEOUT_MS = 10_000;

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CMD_SHIM_UNSAFE_RE = /[\r\n\0"&|<>^%!]/;

// ANSI escape stripping
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const DCS_ETC_RE = /\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESC_SEQ_RE = /\x1b(?:[()#%*+\-./][0-9A-Za-z@]|[0-9;<=>?@A-Z\\^_`a-z|~-])/g;

function stripAnsi(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return '';
  return input
    .replace(OSC_RE, '')
    .replace(DCS_ETC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_SEQ_RE, '')
    .replace(/\x1b/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function isTerminalStatus(status: SwarmCliRunStatus): boolean {
  return status !== 'queued' && status !== 'running';
}

function clampMaxConcurrent(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_MAX_CONCURRENT;
  return Math.max(MIN_MAX_CONCURRENT, Math.min(MAX_MAX_CONCURRENT, Math.floor(n)));
}

function sanitizeWorktreeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return slug || 'agent';
}

function cloneRecord(rec: SwarmCliRunRecord): SwarmCliRunRecord {
  return {
    ...rec,
    changedFiles: [...rec.changedFiles],
  };
}

// ---------------------------------------------------------------------------
// Bounded O(1)-RAM Ring Buffer (256 KiB per run)
// ---------------------------------------------------------------------------

function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  const limit = Math.min(3, buf.length);
  while (i < limit && (buf[i] & 0xc0) === 0x80) i++;
  return i === 0 ? buf : buf.subarray(i);
}

class SwarmLogRingBuffer {
  private readonly maxBytes: number;
  private ring: Buffer | null = null;
  private writePos = 0;
  private bufferedLen = 0;
  private totalBytes = 0;

  constructor(maxBytes: number = DEFAULT_SWARM_LOG_BUFFER_BYTES) {
    this.maxBytes = Math.max(256, Math.floor(maxBytes));
  }

  append(chunk: string): number {
    if (typeof chunk !== 'string' || chunk.length === 0) return this.totalBytes;
    const buf = Buffer.from(chunk, 'utf8');
    if (buf.length === 0) return this.totalBytes;

    if (!this.ring) {
      this.ring = Buffer.allocUnsafe(this.maxBytes);
    }

    this.totalBytes += buf.length;

    if (buf.length >= this.maxBytes) {
      buf.copy(this.ring, 0, buf.length - this.maxBytes, buf.length);
      this.writePos = 0;
      this.bufferedLen = this.maxBytes;
      return this.totalBytes;
    }

    const first = Math.min(buf.length, this.maxBytes - this.writePos);
    buf.copy(this.ring, this.writePos, 0, first);
    const second = buf.length - first;
    if (second > 0) {
      buf.copy(this.ring, 0, first, buf.length);
    }
    this.writePos = (this.writePos + buf.length) % this.maxBytes;
    this.bufferedLen = Math.min(this.maxBytes, this.bufferedLen + buf.length);
    return this.totalBytes;
  }

  getOffset(): number {
    return this.totalBytes;
  }

  getBufferedBytes(): number {
    return this.bufferedLen;
  }

  read(opts?: {
    sinceOffset?: number;
    lastLines?: number;
  }): { text: string; startOffset: number; nextOffset: number; truncated: boolean } {
    const ringStart = this.totalBytes - this.bufferedLen;
    const nextOffset = this.totalBytes;
    const hasSince = typeof opts?.sinceOffset === 'number' && Number.isFinite(opts.sinceOffset);
    const requested = hasSince ? Math.max(0, Math.floor(opts!.sinceOffset!)) : ringStart;

    let truncated = requested < ringStart;
    const effectiveStart = Math.min(nextOffset, Math.max(ringStart, requested));
    const byteCount = nextOffset - effectiveStart;

    if (byteCount <= 0 || !this.ring || this.bufferedLen === 0) {
      return { text: '', startOffset: effectiveStart, nextOffset, truncated };
    }

    const oldestPhysical = this.bufferedLen < this.maxBytes ? 0 : this.writePos;
    const skipFromOldest = effectiveStart - ringStart;
    const startPhysical = (oldestPhysical + skipFromOldest) % this.maxBytes;

    let sliceBuf: Buffer;
    if (startPhysical + byteCount <= this.maxBytes) {
      sliceBuf = Buffer.from(this.ring.subarray(startPhysical, startPhysical + byteCount));
    } else {
      const firstLen = this.maxBytes - startPhysical;
      sliceBuf = Buffer.concat(
        [
          this.ring.subarray(startPhysical, this.maxBytes),
          this.ring.subarray(0, byteCount - firstLen),
        ],
        byteCount,
      );
    }

    if (effectiveStart > 0 && effectiveStart === ringStart) {
      sliceBuf = trimLeadingUtf8Continuations(sliceBuf);
    }

    let text = sliceBuf.toString('utf8');

    const lastLines =
      typeof opts?.lastLines === 'number' && Number.isFinite(opts.lastLines) && opts.lastLines > 0
        ? Math.floor(opts.lastLines)
        : 0;
    if (lastLines > 0 && text.length > 0) {
      const hasTrailingNl = text.endsWith('\n');
      const body = hasTrailingNl ? text.slice(0, -1) : text;
      const lines = body.split('\n');
      if (lines.length > lastLines) {
        text = lines.slice(-lastLines).join('\n') + (hasTrailingNl ? '\n' : '');
        truncated = true;
      }
    }

    return { text, startOffset: effectiveStart, nextOffset, truncated };
  }
}

// ---------------------------------------------------------------------------
// Cross-OS Executable & CLI Resolution (PATH + well-known locations, zero shell)
// ---------------------------------------------------------------------------

function normPathCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getPathValue(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === 'string') return env.PATH;
  if (typeof env.Path === 'string') return env.Path;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && typeof env[key] === 'string') return env[key] as string;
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

function resolveExecutableFromPath(
  binaryName: string,
  excludedCwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathStr = getPathValue(env);
  if (!pathStr) return null;

  const excluded = excludedCwd ? normPathCompare(excludedCwd) : null;
  const dirs = pathStr.split(path.delimiter);
  const candidates =
    process.platform === 'win32'
      ? [`${binaryName}.exe`, `${binaryName}.com`, `${binaryName}.cmd`, `${binaryName}.bat`]
      : [binaryName];

  for (const rawDir of dirs) {
    const trimmed = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || trimmed === '.' || !path.isAbsolute(trimmed)) continue;
    if (excluded && normPathCompare(trimmed) === excluded) continue;

    for (const fileName of candidates) {
      const full = path.join(trimmed, fileName);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

function getWellKnownCliCandidates(engine: SwarmCliEngine): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const common = [
      path.join(home, '.local', 'bin', `${engine}.exe`),
      path.join(home, '.local', 'bin', `${engine}.cmd`),
      path.join(appData, 'npm', `${engine}.cmd`),
    ];
    if (engine === 'claude') {
      return [
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(localAppData, 'Programs', 'claude', 'claude.exe'),
        ...common,
      ];
    }
    if (engine === 'codex') {
      return [
        path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        ...common,
      ];
    }
    if (engine === 'agy') {
      return [
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        ...common,
      ];
    }
    return common;
  }

  return [
    path.join(home, '.local', 'bin', engine),
    path.join('/opt/homebrew/bin', engine),
    path.join('/usr/local/bin', engine),
    path.join('/usr/bin', engine),
  ];
}

function findCliExecutable(engine: SwarmCliEngine, env: NodeJS.ProcessEnv = process.env): string | null {
  const onPath = resolveExecutableFromPath(engine, undefined, env);
  if (onPath) return onPath;

  const seen = new Set<string>();
  for (const candidate of getWellKnownCliCandidates(engine)) {
    const key = normPathCompare(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function detectInstalledCliAgents(): Array<{
  engine: SwarmCliEngine;
  installed: boolean;
  path: string | null;
}> {
  return SWARM_CLI_ENGINES.map(engine => {
    const resolved = findCliExecutable(engine);
    return {
      engine,
      installed: resolved !== null,
      path: resolved,
    };
  });
}

function findNodeExecutable(preferredDir?: string): string | null {
  if (preferredDir) {
    const sibling = path.join(preferredDir, process.platform === 'win32' ? 'node.exe' : 'node');
    if (isExecutableFile(sibling)) return sibling;
  }
  const execBase = path.basename(process.execPath).toLowerCase();
  if ((execBase === 'node.exe' || execBase === 'node') && isExecutableFile(process.execPath)) {
    return process.execPath;
  }
  return resolveExecutableFromPath('node');
}

/**
 * Unwraps standard Windows npm/pnpm `.cmd`/`.bat` shims directly to `node <script>`
 * (or target `.exe`) so child processes can be spawned with `shell: false` even
 * when prompts contain newlines, quotes, `%`, `&`, `|`, or other cmd metacharacters.
 */
export function unwrapWindowsCmdShim(
  cmdPath: string,
  args: string[],
): { command: string; args: string[] } | null {
  if (!/\.(?:cmd|bat)$/i.test(cmdPath)) return null;
  let content: string;
  try {
    const st = fs.statSync(cmdPath);
    if (!st.isFile() || st.size > 32 * 1024) return null;
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }

  const dir = path.dirname(cmdPath);

  // 1. Standard npm/pnpm/yarn Node.js shim pointing to "%dp0%\...\cli.js" or "%~dp0\...\cli.js"
  const jsMatch = content.match(/"%(?:~dp0|dp0%)\\?([^"\r\n]+\.(?:js|cjs|mjs))"/i);
  if (jsMatch && jsMatch[1]) {
    const scriptPath = path.resolve(dir, jsMatch[1].replace(/\\/g, path.sep));
    try {
      if (fs.statSync(scriptPath).isFile()) {
        const nodeBin = findNodeExecutable(dir);
        if (nodeBin) {
          return { command: nodeBin, args: [scriptPath, ...args] };
        }
      }
    } catch {
      // fall through
    }
  }

  // 2. Thin `.cmd` wrapper forwarding %* to a relative native `.exe`
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    if (!line.includes('%*')) continue;
    const exeMatch = line.match(/"%(?:~dp0|dp0%)\\?([^"\r\n]+\.exe)"/i);
    if (exeMatch && exeMatch[1]) {
      const exePath = path.resolve(dir, exeMatch[1].replace(/\\/g, path.sep));
      if (path.basename(exePath).toLowerCase() !== 'node.exe' && isExecutableFile(exePath)) {
        return { command: exePath, args: [...args] };
      }
    }
  }

  return null;
}

function defaultResolveCliCommand(
  engine: SwarmCliEngine,
  prompt: string,
  model?: string,
): { command: string; args: string[] } {
  const command = findCliExecutable(engine);
  if (!command) {
    throw new HubHttpError(
      400,
      `CLI agent "${engine}" is not installed or not found on PATH`,
      'cli_not_found',
    );
  }

  const cleanModel = typeof model === 'string' && model.trim().length > 0 ? model.trim() : undefined;

  switch (engine) {
    case 'claude':
      return {
        command,
        args: cleanModel ? ['-p', prompt, '--model', cleanModel] : ['-p', prompt],
      };
    case 'codex':
      return {
        command,
        args: cleanModel ? ['exec', '--model', cleanModel, prompt] : ['exec', prompt],
      };
    case 'gemini':
      return {
        command,
        args: cleanModel ? ['-p', prompt, '--model', cleanModel] : ['-p', prompt],
      };
    case 'agy':
      return {
        command,
        args: cleanModel ? ['-p', prompt, '--model', cleanModel] : ['-p', prompt],
      };
  }
}

function spawnSafeNoShell(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable> {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const unwrapped = unwrapWindowsCmdShim(command, args);
    if (unwrapped) {
      return childProcess.spawn(unwrapped.command, unwrapped.args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    }

    // Fallback: only invoke cmd.exe if command and EVERY argument are strictly free of cmd metacharacters.
    if (CMD_SHIM_UNSAFE_RE.test(command) || args.some(a => CMD_SHIM_UNSAFE_RE.test(a))) {
      throw new HubHttpError(
        400,
        'Refusing to pass shell metacharacters to an unwrappable Windows .cmd/.bat shim',
        'unsafe_cmd_arg',
      );
    }

    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    const quotedParts = [command, ...args].map(part => `"${part}"`).join(' ');
    return childProcess.spawn(comspec, ['/d', '/s', '/c', `"${quotedParts}"`], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
      shell: false,
    });
  }

  return childProcess.spawn(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
    shell: false,
  });
}

// ---------------------------------------------------------------------------
// Bounded Safe Git Runner
// ---------------------------------------------------------------------------

interface GitExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

function runGitBounded(
  gitArgs: string[],
  cwd: string,
  opts?: { timeoutMs?: number; maxBytes?: number },
): Promise<GitExecResult> {
  const gitBin = resolveExecutableFromPath('git', cwd);
  if (!gitBin) {
    return Promise.reject(
      new HubHttpError(400, 'git executable not found on PATH (excluding cwd)', 'git_not_found'),
    );
  }

  const fullArgs = [...getSafeGitPrefixArgs(), '--no-pager', ...gitArgs];
  const timeoutMs = Math.max(500, Math.floor(opts?.timeoutMs ?? GIT_CMD_TIMEOUT_MS));
  const maxBytes = Math.max(512, Math.floor(opts?.maxBytes ?? 262_144));
  const env = buildSafeSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' });

  return new Promise<GitExecResult>((resolve, reject) => {
    let child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
    try {
      child = spawnSafeNoShell(gitBin, fullArgs, { cwd, env });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks, stdoutLen).toString('utf8'),
        stderr: Buffer.concat(stderrChunks, stderrLen).toString('utf8'),
        truncated,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (typeof child.pid === 'number' && child.pid > 0) {
        killProcessTree(child.pid);
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, 2000);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (stdoutLen >= maxBytes) {
        truncated = true;
        return;
      }
      const take = Math.min(buf.length, maxBytes - stdoutLen);
      if (take < buf.length) truncated = true;
      stdoutChunks.push(take === buf.length ? Buffer.from(buf) : Buffer.from(buf.subarray(0, take)));
      stdoutLen += take;
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (stderrLen >= maxBytes) return;
      const take = Math.min(buf.length, maxBytes - stderrLen);
      stderrChunks.push(take === buf.length ? Buffer.from(buf) : Buffer.from(buf.subarray(0, take)));
      stderrLen += take;
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', code => {
      finish(code);
    });
  });
}

async function getGitCommitIdentityArgs(repoDir: string): Promise<string[]> {
  const args: string[] = [];
  const nameRes = await runGitBounded(['config', '--get', 'user.name'], repoDir, {
    timeoutMs: GIT_QUICK_TIMEOUT_MS,
    maxBytes: 4096,
  }).catch(() => null);
  if (!nameRes || nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
    args.push('-c', 'user.name=Swarm Agent');
  }

  const emailRes = await runGitBounded(['config', '--get', 'user.email'], repoDir, {
    timeoutMs: GIT_QUICK_TIMEOUT_MS,
    maxBytes: 4096,
  }).catch(() => null);
  if (!emailRes || emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
    args.push('-c', 'user.email=swarm-agent@local.invalid');
  }
  return args;
}

async function listUntrackedFiles(repoDir: string): Promise<string[]> {
  const res = await runGitBounded(['ls-files', '--others', '--exclude-standard', '-z'], repoDir, {
    timeoutMs: GIT_QUICK_TIMEOUT_MS,
    maxBytes: 64 * 1024,
  }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.stdout.length === 0) return [];
  return res.stdout
    .split('\0')
    .filter(f => f.length > 0)
    .slice(0, MAX_CHANGED_FILES);
}

function formatUntrackedFileDiff(
  relPath: string,
  fullPath: string,
  budgetBytes: number,
): { text: string; truncated: boolean } {
  if (budgetBytes <= 0) return { text: '', truncated: true };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fullPath);
  } catch {
    return { text: '', truncated: false };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    return { text: '', truncated: false };
  }

  const readCap = Math.min(st.size, Math.max(256, budgetBytes));
  let buf: Buffer;
  let fileTruncated = st.size > readCap;
  let fd: number | null = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    buf = Buffer.allocUnsafe(readCap);
    const bytesRead = fs.readSync(fd, buf, 0, readCap, 0);
    buf = buf.subarray(0, bytesRead);
  } catch {
    return { text: '', truncated: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  // Binary check on sample
  const checkLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }

  const posixRel = relPath.replace(/\\/g, '/');
  if (isBinary) {
    const snippet = `diff --git a/${posixRel} b/${posixRel}\nnew file mode 100644\nBinary file (${st.size} bytes)\n`;
    const snBytes = Buffer.byteLength(snippet, 'utf8');
    if (snBytes > budgetBytes) {
      return { text: Buffer.from(snippet, 'utf8').subarray(0, budgetBytes).toString('utf8'), truncated: true };
    }
    return { text: snippet, truncated: false };
  }

  const content = buf.toString('utf8').replace(/\r\n/g, '\n');
  const lines = content.length === 0 ? [] : content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
  const header = `diff --git a/${posixRel} b/${posixRel}\nnew file mode 100644\n--- /dev/null\n+++ b/${posixRel}\n@@ -0,0 +1,${lines.length} @@\n`;
  const body = lines.map(l => `+${l}`).join('\n') + (lines.length > 0 ? '\n' : '');
  const full = header + body;

  if (Buffer.byteLength(full, 'utf8') <= budgetBytes) {
    return { text: full, truncated: fileTruncated };
  }
  const clipped = Buffer.from(full, 'utf8').subarray(0, budgetBytes).toString('utf8');
  return { text: clipped, truncated: true };
}

// ---------------------------------------------------------------------------
// Internal Run State
// ---------------------------------------------------------------------------

interface InternalRun {
  record: SwarmCliRunRecord;
  command: string;
  args: string[];
  baseCommit: string | null;
  logBuffer: SwarmLogRingBuffer;
  child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  killGraceTimer: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// HubSwarmAgentPool
// ---------------------------------------------------------------------------

export class HubSwarmAgentPool {
  private maxConcurrent: number;
  private readonly maxHistory: number;
  private readonly redactFn: (text: string) => { text: string; count: number };
  private readonly onRedacted?: (n: number) => void;
  private readonly resolveCliCommand: (
    engine: SwarmCliEngine,
    prompt: string,
    model?: string,
  ) => { command: string; args: string[] };

  private readonly runs = new Map<string, InternalRun>();
  private readonly queue: string[] = [];
  private readonly runningIds = new Set<string>();
  private readonly cancelledIds = new Set<string>();
  private readonly activeWorkers = new Set<Promise<void>>();
  private readonly waiters = new Set<() => void>();
  private readonly repoLocks = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(opts?: HubSwarmAgentPoolOptions) {
    this.maxConcurrent = clampMaxConcurrent(opts?.maxConcurrent);
    this.maxHistory =
      typeof opts?.maxHistory === 'number' && Number.isFinite(opts.maxHistory)
        ? Math.max(10, Math.min(2000, Math.floor(opts.maxHistory)))
        : DEFAULT_MAX_HISTORY;
    this.redactFn = opts?.redactFn ?? (text => redactSecrets(text));
    this.onRedacted = opts?.onRedacted;
    this.resolveCliCommand = opts?.resolveCliCommand ?? defaultResolveCliCommand;
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = clampMaxConcurrent(n);
    this.drain();
  }

  async spawnBatch(specs: SwarmCliSpawnSpec[]): Promise<SwarmCliRunRecord[]> {
    if (this.disposed) {
      throw new HubHttpError(503, 'Swarm agent pool is disposed', 'pool_disposed');
    }
    if (!Array.isArray(specs) || specs.length === 0) {
      throw new HubHttpError(400, 'specs must be a non-empty array (1..10 items)', 'invalid_specs');
    }
    if (specs.length > MAX_BATCH_SIZE) {
      throw new HubHttpError(
        400,
        `Too many agents in one batch (${specs.length} > ${MAX_BATCH_SIZE})`,
        'batch_too_large',
      );
    }

    // Phase 1: Validate every spec and resolve CLI commands before mutating any git state.
    interface ValidatedSpec {
      name: string;
      role: string;
      engine: SwarmCliEngine;
      model: string | null;
      prompt: string;
      resolvedCwd: string;
      worktree: boolean;
      resolvedBaseRepoDir: string | null;
      timeoutSec: number;
      command: string;
      args: string[];
    }

    const validated: ValidatedSpec[] = [];
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (!spec || typeof spec !== 'object') {
        throw new HubHttpError(400, `specs[${i}] must be an object`, 'invalid_spec');
      }
      const name = typeof spec.name === 'string' ? spec.name.trim() : '';
      if (!name || name.length > 80 || CONTROL_CHAR_RE.test(name)) {
        throw new HubHttpError(
          400,
          `specs[${i}].name must be a non-empty string (<= 80 chars, no control chars)`,
          'invalid_name',
        );
      }
      const role = typeof spec.role === 'string' && spec.role.trim().length > 0 ? spec.role.trim().slice(0, 80) : 'worker';
      if (typeof spec.engine !== 'string' || !ENGINE_SET.has(spec.engine)) {
        throw new HubHttpError(
          400,
          `specs[${i}].engine must be one of: ${SWARM_CLI_ENGINES.join(', ')}`,
          'invalid_engine',
        );
      }
      const engine = spec.engine as SwarmCliEngine;
      if (typeof spec.prompt !== 'string' || spec.prompt.trim().length === 0) {
        throw new HubHttpError(400, `specs[${i}].prompt must be a non-empty string`, 'invalid_prompt');
      }
      if (spec.prompt.includes('\0')) {
        throw new HubHttpError(400, `specs[${i}].prompt must not contain NUL bytes`, 'invalid_prompt');
      }
      if (spec.prompt.length > MAX_PROMPT_CHARS) {
        throw new HubHttpError(
          400,
          `specs[${i}].prompt exceeds maximum length of ${MAX_PROMPT_CHARS} chars`,
          'prompt_too_large',
        );
      }

      let model: string | null = null;
      if (spec.model !== undefined && spec.model !== null && spec.model !== '') {
        if (typeof spec.model !== 'string' || !MODEL_NAME_RE.test(spec.model.trim())) {
          throw new HubHttpError(400, `specs[${i}].model is invalid`, 'invalid_model');
        }
        model = spec.model.trim();
      }

      if (typeof spec.cwd !== 'string' || spec.cwd.trim().length === 0) {
        throw new HubHttpError(400, `specs[${i}].cwd must be a non-empty directory path`, 'invalid_cwd');
      }
      validateRawPathHygiene(spec.cwd);
      const resolvedCwd = path.resolve(spec.cwd);
      let cwdStat: fs.Stats;
      try {
        cwdStat = fs.statSync(resolvedCwd);
      } catch {
        throw new HubHttpError(400, `Working directory does not exist: "${resolvedCwd}"`, 'invalid_cwd');
      }
      if (!cwdStat.isDirectory()) {
        throw new HubHttpError(400, `Working directory is not a directory: "${resolvedCwd}"`, 'invalid_cwd');
      }

      let resolvedBaseRepoDir: string | null = null;
      if (spec.baseRepoDir !== undefined && spec.baseRepoDir !== null && spec.baseRepoDir !== '') {
        if (typeof spec.baseRepoDir !== 'string') {
          throw new HubHttpError(400, `specs[${i}].baseRepoDir must be a string`, 'invalid_base_repo');
        }
        validateRawPathHygiene(spec.baseRepoDir);
        resolvedBaseRepoDir = path.resolve(spec.baseRepoDir);
        let baseStat: fs.Stats;
        try {
          baseStat = fs.statSync(resolvedBaseRepoDir);
        } catch {
          throw new HubHttpError(
            400,
            `baseRepoDir does not exist: "${resolvedBaseRepoDir}"`,
            'invalid_base_repo',
          );
        }
        if (!baseStat.isDirectory()) {
          throw new HubHttpError(
            400,
            `baseRepoDir is not a directory: "${resolvedBaseRepoDir}"`,
            'invalid_base_repo',
          );
        }
      }

      const timeoutSec =
        typeof spec.timeoutSec === 'number' && Number.isFinite(spec.timeoutSec)
          ? Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, Math.floor(spec.timeoutSec)))
          : DEFAULT_TIMEOUT_SEC;

      const resolvedCmd = this.resolveCliCommand(engine, spec.prompt, model ?? undefined);
      if (!resolvedCmd || typeof resolvedCmd.command !== 'string' || resolvedCmd.command.trim().length === 0) {
        throw new HubHttpError(500, `Failed to resolve CLI command for engine "${engine}"`, 'cli_resolve_failed');
      }

      validated.push({
        name,
        role,
        engine,
        model,
        prompt: spec.prompt,
        resolvedCwd,
        worktree: spec.worktree === true,
        resolvedBaseRepoDir,
        timeoutSec,
        command: resolvedCmd.command,
        args: Array.isArray(resolvedCmd.args) ? [...resolvedCmd.args] : [],
      });
    }

    // Phase 2: Provision git worktrees (if requested), rolling back on batch failure.
    const createdWorktrees: Array<{ baseRepoDir: string; worktreePath: string; branch: string }> = [];
    const createdInternal: InternalRun[] = [];

    try {
      for (const item of validated) {
        const shortId = crypto.randomBytes(4).toString('hex');
        const runId = `swarm_${Date.now().toString(36)}_${shortId}`;
        let effectiveCwd = item.resolvedCwd;
        let baseRepoDir = item.resolvedBaseRepoDir;
        let worktreePath: string | null = null;
        let worktreeBranch: string | null = null;
        let baseCommit: string | null = null;

        if (item.worktree) {
          const wt = await this.createWorktreeForRun(
            item.name,
            shortId,
            item.resolvedCwd,
            item.resolvedBaseRepoDir,
          );
          effectiveCwd = wt.effectiveCwd;
          baseRepoDir = wt.baseRepoDir;
          worktreePath = wt.worktreePath;
          worktreeBranch = wt.worktreeBranch;
          baseCommit = wt.baseCommit;
          createdWorktrees.push({
            baseRepoDir: wt.baseRepoDir,
            worktreePath: wt.worktreePath,
            branch: wt.worktreeBranch,
          });
        }

        const record: SwarmCliRunRecord = {
          runId,
          name: item.name,
          role: item.role,
          engine: item.engine,
          model: item.model,
          status: 'queued',
          cwd: effectiveCwd,
          baseRepoDir,
          worktreePath,
          worktreeBranch,
          pid: null,
          exitCode: null,
          error: null,
          gitDiffStat: '',
          changedFiles: [],
          bufferedBytes: 0,
          nextOffset: 0,
          createdAt: Date.now(),
          startedAt: null,
          finishedAt: null,
          timeoutSec: item.timeoutSec,
        };

        createdInternal.push({
          record,
          command: item.command,
          args: item.args,
          baseCommit,
          logBuffer: new SwarmLogRingBuffer(DEFAULT_SWARM_LOG_BUFFER_BYTES),
          child: null,
          timeoutTimer: null,
          killGraceTimer: null,
        });
      }
    } catch (err) {
      for (const wt of createdWorktrees) {
        await runGitBounded(['worktree', 'remove', '--force', wt.worktreePath], wt.baseRepoDir, {
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        }).catch(() => undefined);
        await runGitBounded(['branch', '-D', wt.branch], wt.baseRepoDir, {
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        }).catch(() => undefined);
      }
      throw err;
    }

    // Phase 3: Enqueue & non-blocking drain immediately.
    for (const run of createdInternal) {
      this.runs.set(run.record.runId, run);
      this.queue.push(run.record.runId);
    }

    this.pruneHistory();
    this.drain();

    return createdInternal.map(r => cloneRecord(r.record));
  }

  async wait(opts?: {
    runIds?: string[];
    waitFor?: 'any' | 'all';
    timeoutSec?: number;
  }): Promise<{
    settled: boolean;
    completedCount: number;
    activeCount: number;
    runs: SwarmCliRunRecord[];
  }> {
    const waitFor: 'any' | 'all' = opts?.waitFor === 'any' ? 'any' : 'all';

    let targetIds: string[];
    if (Array.isArray(opts?.runIds) && opts.runIds.length > 0) {
      targetIds = [];
      const seen = new Set<string>();
      for (const rawId of opts.runIds) {
        const id = String(rawId);
        if (seen.has(id)) continue;
        if (!this.runs.has(id)) {
          throw new HubHttpError(404, `Unknown runId: ${id}`, 'run_not_found');
        }
        seen.add(id);
        targetIds.push(id);
      }
    } else {
      targetIds = Array.from(this.runs.keys());
    }

    if (targetIds.length === 0) {
      return { settled: true, completedCount: 0, activeCount: 0, runs: [] };
    }

    const evaluate = (): {
      settled: boolean;
      completedCount: number;
      activeCount: number;
      runs: SwarmCliRunRecord[];
    } => {
      const runs: SwarmCliRunRecord[] = [];
      let completedCount = 0;
      let activeCount = 0;
      for (const id of targetIds) {
        const entry = this.runs.get(id);
        if (!entry) continue;
        runs.push(cloneRecord(entry.record));
        if (isTerminalStatus(entry.record.status)) {
          completedCount++;
        } else {
          activeCount++;
        }
      }
      const settled = waitFor === 'any' ? completedCount > 0 || activeCount === 0 : activeCount === 0;
      return { settled, completedCount, activeCount, runs };
    };

    const initial = evaluate();
    if (initial.settled) return initial;

    const timeoutSec =
      typeof opts?.timeoutSec === 'number' && Number.isFinite(opts.timeoutSec)
        ? Math.max(MIN_WAIT_TIMEOUT_SEC, Math.min(MAX_WAIT_TIMEOUT_SEC, opts.timeoutSec))
        : DEFAULT_WAIT_TIMEOUT_SEC;
    const timeoutMs = Math.round(timeoutSec * 1000);

    return new Promise(resolve => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(onStateChange);
        resolve(evaluate());
      };

      const onStateChange = (): void => {
        if (done) return;
        const state = evaluate();
        if (state.settled) {
          done = true;
          clearTimeout(timer);
          this.waiters.delete(onStateChange);
          resolve(state);
        }
      };

      const timer = setTimeout(finish, timeoutMs);
      this.waiters.add(onStateChange);
    });
  }

  list(limit: number = 50): SwarmCliPoolSummary {
    const cap =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.max(1, Math.min(this.maxHistory, Math.floor(limit)))
        : 50;

    let queued = 0;
    let running = 0;
    let completed = 0;
    const allValues = Array.from(this.runs.values());
    for (const entry of allValues) {
      if (entry.record.status === 'queued') queued++;
      else if (entry.record.status === 'running') running++;
      else completed++;
    }

    const runs = allValues
      .slice(-cap)
      .reverse()
      .map(entry => cloneRecord(entry.record));

    return {
      maxConcurrent: this.maxConcurrent,
      queued,
      running,
      completed,
      total: this.runs.size,
      runs,
    };
  }

  get(runId: string): SwarmCliRunRecord | null {
    const entry = this.runs.get(runId);
    return entry ? cloneRecord(entry.record) : null;
  }

  readLogs(
    runId: string,
    opts?: { sinceOffset?: number; lastLines?: number },
  ): {
    ok: boolean;
    runId: string;
    status: SwarmCliRunStatus;
    output: string;
    startOffset: number;
    nextOffset: number;
    truncated: boolean;
  } {
    const entry = this.requireRun(runId);
    const readRes = entry.logBuffer.read({
      sinceOffset: opts?.sinceOffset,
      lastLines: opts?.lastLines,
    });
    // Secondary ANSI + redaction pass catches sequences or secrets split across two chunks.
    const output = this.redactText(stripAnsi(readRes.text));
    return {
      ok: true,
      runId: entry.record.runId,
      status: entry.record.status,
      output,
      startOffset: readRes.startOffset,
      nextOffset: readRes.nextOffset,
      truncated: readRes.truncated,
    };
  }

  cancel(runId?: string, all?: boolean): { ok: boolean; cancelled: string[] } {
    if (all === true) {
      const cancelled: string[] = [];
      for (const [id, entry] of this.runs) {
        if (!isTerminalStatus(entry.record.status)) {
          if (this.cancelOne(id, 'Cancelled by user')) {
            cancelled.push(id);
          }
        }
      }
      this.notifyWaiters();
      this.drain();
      return { ok: true, cancelled };
    }

    if (typeof runId !== 'string' || runId.trim().length === 0) {
      throw new HubHttpError(400, 'Either runId or all=true must be provided', 'invalid_cancel');
    }

    this.requireRun(runId);
    const didCancel = this.cancelOne(runId, 'Cancelled by user');
    this.notifyWaiters();
    this.drain();
    return { ok: true, cancelled: didCancel ? [runId] : [] };
  }

  async reviewWorktree(runId: string): Promise<SwarmWorktreeReview> {
    const entry = this.requireRun(runId);
    const { worktreePath, worktreeBranch, baseRepoDir, name } = entry.record;
    if (!worktreePath || !worktreeBranch || !baseRepoDir) {
      throw new HubHttpError(400, `Run ${runId} was not started with a git worktree`, 'no_worktree');
    }
    if (!fs.existsSync(worktreePath)) {
      throw new HubHttpError(
        404,
        `Worktree directory no longer exists: ${worktreePath}`,
        'worktree_missing',
      );
    }

    const baseRef = entry.baseCommit || 'HEAD';

    const [statusRes, diffStatRes, diffRes, untrackedFiles] = await Promise.all([
      runGitBounded(['status', '--short', '-uall'], worktreePath, {
        timeoutMs: GIT_QUICK_TIMEOUT_MS,
        maxBytes: 32 * 1024,
      }),
      runGitBounded(['diff', '--stat', baseRef], worktreePath, {
        timeoutMs: GIT_QUICK_TIMEOUT_MS,
        maxBytes: 32 * 1024,
      }),
      runGitBounded(['diff', baseRef], worktreePath, {
        timeoutMs: GIT_CMD_TIMEOUT_MS,
        maxBytes: MAX_REVIEW_DIFF_BYTES,
      }),
      listUntrackedFiles(worktreePath),
    ]);

    const statusShort = this.redactText(statusRes.stdout.trimEnd());
    let diffStatRaw = diffStatRes.stdout.trimEnd();
    if (untrackedFiles.length > 0) {
      const untrackedLines = untrackedFiles.map(f => ` ${f} | (untracked)`).join('\n');
      diffStatRaw = diffStatRaw ? `${diffStatRaw}\n${untrackedLines}` : untrackedLines;
    }
    const diffStat = this.redactText(diffStatRaw);

    let diffRaw = diffRes.stdout;
    let truncated = diffRes.truncated;

    if (untrackedFiles.length > 0) {
      let currentBytes = Buffer.byteLength(diffRaw, 'utf8');
      for (const rel of untrackedFiles) {
        const remaining = MAX_REVIEW_DIFF_BYTES - currentBytes;
        if (remaining <= 64) {
          truncated = true;
          break;
        }
        const sep = diffRaw.length > 0 && !diffRaw.endsWith('\n') ? '\n' : '';
        const sepBytes = Buffer.byteLength(sep, 'utf8');
        const fullPath = path.join(worktreePath, rel);
        const formatted = formatUntrackedFileDiff(rel, fullPath, remaining - sepBytes);
        if (formatted.text.length > 0) {
          diffRaw += sep + formatted.text;
          currentBytes += sepBytes + Buffer.byteLength(formatted.text, 'utf8');
        }
        if (formatted.truncated) {
          truncated = true;
          break;
        }
      }
    }

    // Keep final diff strictly within 64 KiB budget.
    if (Buffer.byteLength(diffRaw, 'utf8') > MAX_REVIEW_DIFF_BYTES) {
      diffRaw = Buffer.from(diffRaw, 'utf8').subarray(0, MAX_REVIEW_DIFF_BYTES).toString('utf8');
      truncated = true;
    }
    const diff = this.redactText(diffRaw);

    // Refresh cached git metadata on the run record.
    entry.record.gitDiffStat = diffStat;
    const trackedChangedRes = await runGitBounded(['diff', '--name-only', baseRef], worktreePath, {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      maxBytes: 32 * 1024,
    }).catch(() => null);
    const changedSet = new Set<string>();
    if (trackedChangedRes && trackedChangedRes.exitCode === 0) {
      for (const line of trackedChangedRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) changedSet.add(trimmed);
      }
    }
    for (const u of untrackedFiles) changedSet.add(u);
    entry.record.changedFiles = Array.from(changedSet).slice(0, MAX_CHANGED_FILES);

    return {
      ok: true,
      runId,
      name,
      worktreePath,
      worktreeBranch,
      baseRepoDir,
      statusShort,
      diffStat,
      diff,
      truncated,
    };
  }

  async mergeWorktree(
    runId: string,
    opts?: { strategy?: 'merge' | 'squash'; cleanup?: boolean },
  ): Promise<SwarmWorktreeMergeResult> {
    const entry = this.requireRun(runId);
    const { worktreePath, worktreeBranch, baseRepoDir, name } = entry.record;
    if (!isTerminalStatus(entry.record.status)) {
      throw new HubHttpError(
        409,
        `Cannot merge worktree while run ${runId} is still ${entry.record.status}`,
        'run_still_active',
      );
    }
    if (!worktreePath || !worktreeBranch || !baseRepoDir) {
      throw new HubHttpError(400, `Run ${runId} was not started with a git worktree`, 'no_worktree');
    }
    if (!fs.existsSync(worktreePath)) {
      throw new HubHttpError(
        404,
        `Worktree directory no longer exists: ${worktreePath}`,
        'worktree_missing',
      );
    }

    const rawStrategy = opts?.strategy ?? 'merge';
    if (rawStrategy !== 'merge' && rawStrategy !== 'squash') {
      throw new HubHttpError(400, `Invalid merge strategy "${String(rawStrategy)}"; expected "merge" or "squash"`, 'invalid_strategy');
    }
    const strategy: 'merge' | 'squash' = rawStrategy;
    const shouldCleanup = opts?.cleanup !== false;

    return this.withRepoLock(baseRepoDir, async () => {
      // 1. Auto-commit any uncommitted (staged, unstaged, or untracked) worktree changes onto its swarm branch.
      const wtStatus = await runGitBounded(['status', '--porcelain'], worktreePath, {
        timeoutMs: GIT_QUICK_TIMEOUT_MS,
      });
      if (wtStatus.exitCode !== 0) {
        return {
          ok: false,
          runId,
          name,
          strategy,
          merged: false,
          conflict: false,
          conflictFiles: [],
          cleanedUp: false,
          message: `Failed to inspect worktree status: ${this.redactText(wtStatus.stderr.trim() || wtStatus.stdout.trim())}`,
        };
      }

      if (wtStatus.stdout.trim().length > 0) {
        const addRes = await runGitBounded(['add', '-A'], worktreePath, { timeoutMs: GIT_CMD_TIMEOUT_MS });
        if (addRes.exitCode !== 0) {
          return {
            ok: false,
            runId,
            name,
            strategy,
            merged: false,
            conflict: false,
            conflictFiles: [],
            cleanedUp: false,
            message: `Failed to stage worktree changes: ${this.redactText(addRes.stderr.trim() || addRes.stdout.trim())}`,
          };
        }

        const stagedCheck = await runGitBounded(['diff', '--cached', '--quiet'], worktreePath, {
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        });
        if (stagedCheck.exitCode === 1) {
          const idArgs = await getGitCommitIdentityArgs(worktreePath);
          const commitRes = await runGitBounded(
            [...idArgs, 'commit', '--no-verify', '-m', `swarm(${name}): auto-commit worktree changes`],
            worktreePath,
            { timeoutMs: GIT_CMD_TIMEOUT_MS },
          );
          if (commitRes.exitCode !== 0) {
            return {
              ok: false,
              runId,
              name,
              strategy,
              merged: false,
              conflict: false,
              conflictFiles: [],
              cleanedUp: false,
              message: `Failed to auto-commit worktree changes: ${this.redactText(commitRes.stderr.trim() || commitRes.stdout.trim())}`,
            };
          }
        }
      }

      // 2. Check if swarm branch has commits ahead of baseRepoDir HEAD.
      const aheadRes = await runGitBounded(['rev-list', '--count', `HEAD..${worktreeBranch}`], baseRepoDir, {
        timeoutMs: GIT_QUICK_TIMEOUT_MS,
      });
      if (aheadRes.exitCode === 0 && Number.parseInt(aheadRes.stdout.trim(), 10) === 0) {
        const cleanedUp = shouldCleanup ? await this.cleanupWorktree(baseRepoDir, worktreePath, worktreeBranch) : false;
        return {
          ok: true,
          runId,
          name,
          strategy,
          merged: false,
          conflict: false,
          conflictFiles: [],
          cleanedUp,
          message: 'Worktree branch has no commits ahead of base branch; nothing to merge.',
        };
      }

      // 3. Perform merge or squash-merge into baseRepoDir's current branch.
      const baseIdArgs = await getGitCommitIdentityArgs(baseRepoDir);
      const mergeArgs =
        strategy === 'squash'
          ? [...baseIdArgs, 'merge', '--squash', worktreeBranch]
          : [...baseIdArgs, 'merge', '--no-edit', worktreeBranch];

      const mergeRes = await runGitBounded(mergeArgs, baseRepoDir, { timeoutMs: GIT_CMD_TIMEOUT_MS });

      if (mergeRes.exitCode !== 0) {
        const unmergedRes = await runGitBounded(['diff', '--name-only', '--diff-filter=U'], baseRepoDir, {
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        });
        const conflictFiles = unmergedRes.stdout
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);

        const combinedOutput = `${mergeRes.stdout}\n${mergeRes.stderr}`;
        const isConflict =
          conflictFiles.length > 0 ||
          /\bCONFLICT\b/i.test(combinedOutput) ||
          /Automatic merge failed/i.test(combinedOutput);

        await this.abortInProgressMerge(baseRepoDir);

        if (isConflict) {
          return {
            ok: false,
            runId,
            name,
            strategy,
            merged: false,
            conflict: true,
            conflictFiles,
            cleanedUp: false,
            message: `Merge conflict in ${conflictFiles.length || 'one or more'} file(s); aborted merge cleanly and preserved worktree ${worktreePath}`,
          };
        }

        return {
          ok: false,
          runId,
          name,
          strategy,
          merged: false,
          conflict: false,
          conflictFiles: [],
          cleanedUp: false,
          message: `Git ${strategy} failed: ${this.redactText(mergeRes.stderr.trim() || mergeRes.stdout.trim())}`,
        };
      }

      // For squash strategy, commit the staged squashed changes.
      if (strategy === 'squash') {
        const stagedCheck = await runGitBounded(['diff', '--cached', '--quiet'], baseRepoDir, {
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        });
        if (stagedCheck.exitCode === 1) {
          const squashCommit = await runGitBounded(
            [...baseIdArgs, 'commit', '--no-verify', '-m', `swarm(${name}): squash-merge ${worktreeBranch}`],
            baseRepoDir,
            { timeoutMs: GIT_CMD_TIMEOUT_MS },
          );
          if (squashCommit.exitCode !== 0) {
            await this.abortInProgressMerge(baseRepoDir);
            return {
              ok: false,
              runId,
              name,
              strategy,
              merged: false,
              conflict: false,
              conflictFiles: [],
              cleanedUp: false,
              message: `Failed to commit squashed changes: ${this.redactText(squashCommit.stderr.trim() || squashCommit.stdout.trim())}`,
            };
          }
        }
      }

      // 4. Optional cleanup of worktree + branch after successful merge.
      const cleanedUp = shouldCleanup ? await this.cleanupWorktree(baseRepoDir, worktreePath, worktreeBranch) : false;

      return {
        ok: true,
        runId,
        name,
        strategy,
        merged: true,
        conflict: false,
        conflictFiles: [],
        cleanedUp,
        message:
          strategy === 'squash'
            ? `Squash-merged ${worktreeBranch} into base branch${cleanedUp ? ' and cleaned up worktree' : ''}.`
            : `Merged ${worktreeBranch} into base branch${cleanedUp ? ' and cleaned up worktree' : ''}.`,
      };
    });
  }

  getSummary(): SwarmCliPoolSummary {
    return this.list(50);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    for (const [id, entry] of this.runs) {
      if (!isTerminalStatus(entry.record.status)) {
        this.cancelOne(id, 'Swarm pool disposed');
      }
    }
    this.notifyWaiters();

    if (this.activeWorkers.size > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(Array.from(this.activeWorkers)),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private requireRun(runId: string): InternalRun {
    const entry = this.runs.get(runId);
    if (!entry) {
      throw new HubHttpError(404, `Unknown runId: ${String(runId)}`, 'run_not_found');
    }
    return entry;
  }

  private redactText(text: string): string {
    if (!text) return text;
    const res = this.redactFn(text);
    if (res.count > 0 && this.onRedacted) {
      try {
        this.onRedacted(res.count);
      } catch {
        // ignore observer errors
      }
    }
    return res.text;
  }

  private notifyWaiters(): void {
    for (const fn of Array.from(this.waiters)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  private withRepoLock<T>(baseRepoDir: string, fn: () => Promise<T>): Promise<T> {
    const key = normPathCompare(baseRepoDir);
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.repoLocks.set(key, tail);
    tail.finally(() => {
      if (this.repoLocks.get(key) === tail) {
        this.repoLocks.delete(key);
      }
    });
    return resultPromise;
  }

  private async createWorktreeForRun(
    name: string,
    shortId: string,
    resolvedCwd: string,
    explicitBaseRepoDir: string | null,
  ): Promise<{
    baseRepoDir: string;
    worktreePath: string;
    worktreeBranch: string;
    effectiveCwd: string;
    baseCommit: string;
  }> {
    const candidateBase = explicitBaseRepoDir ?? resolvedCwd;
    const topRes = await runGitBounded(['rev-parse', '--show-toplevel'], candidateBase, {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      maxBytes: 4096,
    });
    if (topRes.exitCode !== 0 || topRes.stdout.trim().length === 0) {
      throw new HubHttpError(
        400,
        `Directory is not a git repository (required for worktree: true): ${candidateBase}`,
        'not_a_git_repo',
      );
    }

    const baseRepoDir = fs.existsSync(path.join(candidateBase, '.git'))
      ? candidateBase
      : path.resolve(topRes.stdout.trim());

    const headRes = await runGitBounded(['rev-parse', '--verify', 'HEAD'], baseRepoDir, {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      maxBytes: 1024,
    });
    if (headRes.exitCode !== 0 || headRes.stdout.trim().length === 0) {
      throw new HubHttpError(
        400,
        `Git repository has no commits (HEAD missing); cannot create worktree in ${baseRepoDir}`,
        'git_no_head',
      );
    }
    const baseCommit = headRes.stdout.trim();

    const safeSlug = sanitizeWorktreeSlug(name);
    const worktreesRoot = path.join(baseRepoDir, '.worktrees');
    await fs.promises.mkdir(worktreesRoot, { recursive: true });

    const worktreePath = path.join(worktreesRoot, `swarm-${safeSlug}-${shortId}`);
    const worktreeBranch = `swarm/${safeSlug}-${shortId}`;

    const addRes = await runGitBounded(
      ['worktree', 'add', '-b', worktreeBranch, worktreePath, baseCommit],
      baseRepoDir,
      { timeoutMs: GIT_CMD_TIMEOUT_MS },
    );
    if (addRes.exitCode !== 0) {
      throw new HubHttpError(
        500,
        `Failed to create git worktree (${worktreeBranch}): ${this.redactText(addRes.stderr.trim() || addRes.stdout.trim())}`,
        'worktree_create_failed',
      );
    }

    let effectiveCwd = worktreePath;
    const rel = path.relative(baseRepoDir, resolvedCwd);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const subDirInWt = path.join(worktreePath, rel);
      try {
        if (fs.statSync(subDirInWt).isDirectory()) {
          effectiveCwd = subDirInWt;
        }
      } catch {
        // fall back to worktree root
      }
    }

    return {
      baseRepoDir,
      worktreePath,
      worktreeBranch,
      effectiveCwd,
      baseCommit,
    };
  }

  private async abortInProgressMerge(baseRepoDir: string): Promise<void> {
    const mergeHead = await runGitBounded(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], baseRepoDir, {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      maxBytes: 1024,
    }).catch(() => null);

    if (mergeHead && mergeHead.exitCode === 0) {
      await runGitBounded(['merge', '--abort'], baseRepoDir, { timeoutMs: GIT_CMD_TIMEOUT_MS }).catch(() => undefined);
    } else {
      // For conflicted `git merge --squash`, MERGE_HEAD is absent; `git reset --merge` cleanly restores index & tree.
      await runGitBounded(['reset', '--merge'], baseRepoDir, { timeoutMs: GIT_CMD_TIMEOUT_MS }).catch(() => undefined);
      const squashMsgRes = await runGitBounded(['rev-parse', '--git-path', 'SQUASH_MSG'], baseRepoDir, {
        timeoutMs: GIT_QUICK_TIMEOUT_MS,
        maxBytes: 4096,
      }).catch(() => null);
      if (squashMsgRes && squashMsgRes.exitCode === 0 && squashMsgRes.stdout.trim()) {
        const squashPath = path.resolve(baseRepoDir, squashMsgRes.stdout.trim());
        await fs.promises.unlink(squashPath).catch(() => undefined);
      }
    }
  }

  private async cleanupWorktree(
    baseRepoDir: string,
    worktreePath: string,
    worktreeBranch: string,
  ): Promise<boolean> {
    let wtRemoved = false;
    const rmRes = await runGitBounded(['worktree', 'remove', '--force', worktreePath], baseRepoDir, {
      timeoutMs: GIT_CMD_TIMEOUT_MS,
    }).catch(() => null);

    if (rmRes && rmRes.exitCode === 0) {
      wtRemoved = true;
    } else {
      await fs.promises
        .rm(worktreePath, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 })
        .catch(() => undefined);
      await runGitBounded(['worktree', 'prune'], baseRepoDir, { timeoutMs: GIT_QUICK_TIMEOUT_MS }).catch(
        () => undefined,
      );
      wtRemoved = !fs.existsSync(worktreePath);
    }

    // Remove .worktrees parent folder only if now completely empty.
    await fs.promises.rmdir(path.dirname(worktreePath)).catch(() => undefined);

    const brRes = await runGitBounded(['branch', '-D', worktreeBranch], baseRepoDir, {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
    }).catch(() => null);
    const branchDeleted = Boolean(brRes && brRes.exitCode === 0);

    return wtRemoved && branchDeleted;
  }

  private cancelOne(runId: string, reason: string): boolean {
    const entry = this.runs.get(runId);
    if (!entry || isTerminalStatus(entry.record.status)) return false;

    this.cancelledIds.add(runId);
    this.runningIds.delete(runId);

    const qIdx = this.queue.indexOf(runId);
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1);
    }

    if (entry.timeoutTimer !== null) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    if (entry.killGraceTimer !== null) {
      clearTimeout(entry.killGraceTimer);
      entry.killGraceTimer = null;
    }

    const pid = entry.record.pid;
    const child = entry.child;

    entry.record.status = 'cancelled';
    entry.record.error = reason;
    entry.record.finishedAt = Date.now();
    entry.record.pid = null;

    if (pid !== null && pid > 0) {
      killProcessTree(pid);
    } else if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }

    if (child) {
      entry.killGraceTimer = setTimeout(() => {
        entry.killGraceTimer = null;
        try {
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          // ignore
        }
      }, 500);
    }

    return true;
  }

  private drain(): void {
    if (this.disposed) return;

    while (this.runningIds.size < this.maxConcurrent && this.queue.length > 0) {
      const runId = this.queue.shift()!;
      const entry = this.runs.get(runId);
      if (!entry || this.cancelledIds.has(runId) || isTerminalStatus(entry.record.status)) continue;

      this.runningIds.add(runId);
      entry.record.status = 'running';
      entry.record.startedAt = Date.now();

      const workerPromise = this.executeRun(entry).finally(() => {
        this.runningIds.delete(runId);
        this.activeWorkers.delete(workerPromise);
        this.notifyWaiters();
        this.pruneHistory();
        this.drain();
      });
      this.activeWorkers.add(workerPromise);
    }
  }

  private async executeRun(entry: InternalRun): Promise<void> {
    const runId = entry.record.runId;
    const env = buildSafeSubprocessEnv();
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    const appendOutput = (rawText: string): void => {
      if (!rawText) return;
      const cleaned = stripAnsi(rawText);
      if (!cleaned) return;
      const redacted = this.redactText(cleaned);
      entry.logBuffer.append(redacted);
      entry.record.bufferedBytes = entry.logBuffer.getBufferedBytes();
      entry.record.nextOffset = entry.logBuffer.getOffset();
    };

    let timedOut = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    try {
      await new Promise<void>((resolve, reject) => {
        let child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
        try {
          child = spawnSafeNoShell(entry.command, entry.args, { cwd: entry.record.cwd, env });
        } catch (err) {
          reject(err);
          return;
        }

        entry.child = child;

        if (this.cancelledIds.has(runId)) {
          if (typeof child.pid === 'number' && child.pid > 0) {
            killProcessTree(child.pid);
          } else {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          entry.child = null;
          resolve();
          return;
        }

        entry.record.pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;

        let settled = false;
        const clearTimers = (): void => {
          if (entry.timeoutTimer !== null) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
          }
          if (entry.killGraceTimer !== null) {
            clearTimeout(entry.killGraceTimer);
            entry.killGraceTimer = null;
          }
        };

        const done = (code: number | null, signal: NodeJS.Signals | null): void => {
          if (settled) return;
          settled = true;
          clearTimers();
          appendOutput(stdoutDecoder.end());
          appendOutput(stderrDecoder.end());
          entry.child = null;
          entry.record.pid = null;
          exitCode = code;
          exitSignal = signal;
          resolve();
        };

        entry.timeoutTimer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          const pid = child.pid;
          if (typeof pid === 'number' && pid > 0) {
            killProcessTree(pid);
          } else {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          entry.killGraceTimer = setTimeout(() => {
            try {
              child.stdout.destroy();
              child.stderr.destroy();
            } catch {
              // ignore
            }
            done(null, 'SIGKILL');
          }, 2000);
        }, entry.record.timeoutSec * 1000);

        child.stdout.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
          appendOutput(text);
        });

        child.stderr.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
          appendOutput(text);
        });

        child.on('error', err => {
          if (settled) return;
          settled = true;
          clearTimers();
          entry.child = null;
          entry.record.pid = null;
          reject(err);
        });

        child.on('close', (code, signal) => {
          done(code, signal);
        });
      });

      entry.record.exitCode = exitCode;

      if (!this.cancelledIds.has(runId)) {
        await this.captureRunGitSummary(entry);
        if (!this.cancelledIds.has(runId)) {
          entry.record.finishedAt = Date.now();
          if (timedOut) {
            entry.record.status = 'timed_out';
            entry.record.error = `Timed out after ${entry.record.timeoutSec}s`;
          } else if (exitCode === 0) {
            entry.record.status = 'succeeded';
            entry.record.error = null;
          } else {
            entry.record.status = 'failed';
            entry.record.error =
              exitCode !== null
                ? `Process exited with code ${exitCode}`
                : `Process terminated by signal ${exitSignal ?? 'unknown'}`;
          }
        }
      }
    } catch (err) {
      entry.record.pid = null;
      entry.child = null;
      if (!this.cancelledIds.has(runId)) {
        entry.record.status = 'failed';
        entry.record.finishedAt = Date.now();
        entry.record.error = this.redactText((err as Error).message || String(err));
      }
    }
  }

  private async captureRunGitSummary(entry: InternalRun): Promise<void> {
    const dir = entry.record.worktreePath ?? entry.record.cwd;
    if (!fs.existsSync(dir)) return;

    // Fast ancestor check avoids spawning git for non-repository temp directories.
    if (!entry.record.worktreePath) {
      let cur = path.resolve(dir);
      let foundGit = false;
      while (true) {
        if (fs.existsSync(path.join(cur, '.git'))) {
          foundGit = true;
          break;
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (!foundGit) return;
    }

    const baseRef = entry.baseCommit || 'HEAD';
    const topRes = await runGitBounded(['rev-parse', '--is-inside-work-tree'], dir, {
      timeoutMs: 3000,
      maxBytes: 256,
    }).catch(() => null);
    if (!topRes || topRes.exitCode !== 0 || topRes.stdout.trim() !== 'true') return;

    const [statRes, namesRes, untracked] = await Promise.all([
      runGitBounded(['diff', '--stat', baseRef], dir, {
        timeoutMs: 5000,
        maxBytes: 16 * 1024,
      }).catch(() => null),
      runGitBounded(['diff', '--name-only', baseRef], dir, {
        timeoutMs: 5000,
        maxBytes: 16 * 1024,
      }).catch(() => null),
      listUntrackedFiles(dir),
    ]);

    let diffStat = statRes && statRes.exitCode === 0 ? statRes.stdout.trimEnd() : '';
    if (untracked.length > 0) {
      const untrackedLines = untracked.map(f => ` ${f} | (untracked)`).join('\n');
      diffStat = diffStat ? `${diffStat}\n${untrackedLines}` : untrackedLines;
    }
    entry.record.gitDiffStat = this.redactText(diffStat);

    const changed = new Set<string>();
    if (namesRes && namesRes.exitCode === 0) {
      for (const line of namesRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) changed.add(trimmed);
      }
    }
    for (const u of untracked) changed.add(u);
    entry.record.changedFiles = Array.from(changed).slice(0, MAX_CHANGED_FILES);
  }

  private pruneHistory(): void {
    if (this.runs.size <= this.maxHistory) return;
    for (const [id, entry] of this.runs) {
      if (this.runs.size <= this.maxHistory) break;
      if (isTerminalStatus(entry.record.status)) {
        this.runs.delete(id);
        this.cancelledIds.delete(id);
      }
    }
  }
}
