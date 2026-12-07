import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  HubHttpError,
  atomicWriteFile,
  buildSafeSubprocessEnv,
  getHubStateDir,
  getSafeGitPrefixArgs,
  isSensitiveWorkspacePath,
  redactSecrets,
  validateRawPathHygiene,
} from './hubSecurity.ts';

// ---------------------------------------------------------------------------
// Bounded process execution with O(1)-RAM head (1/3) + rolling tail (2/3)
// ---------------------------------------------------------------------------

export interface BoundedExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export const DEFAULT_MAX_STREAM_BYTES = 262_144; // 256 KiB per stream
const MIN_MAX_STREAM_BYTES = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Metacharacters that can trigger command injection or env expansion in cmd.exe
const CMD_SHIM_UNSAFE_RE = /[\r\n\0"&|<>^%!]/;

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const maxScan = Math.min(4, buf.length);
  for (let back = 1; back <= maxScan; back++) {
    const b = buf[buf.length - back];
    if ((b & 0x80) === 0) return buf; // ASCII
    if ((b & 0xc0) === 0xc0) {
      // UTF-8 lead byte
      let expected = 2;
      if ((b & 0xf8) === 0xf0) expected = 4;
      else if ((b & 0xf0) === 0xe0) expected = 3;
      return back < expected ? buf.subarray(0, buf.length - back) : buf;
    }
  }
  return buf;
}

function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return i === 0 ? buf : buf.subarray(i);
}

class BoundedStreamBuffer {
  private readonly maxBytes: number;
  private readonly headCap: number;
  private readonly tailCap: number;
  private readonly headChunks: Buffer[] = [];
  private headLen = 0;
  private tailBuf: Buffer | null = null;
  private tailPos = 0;
  private tailLen = 0;
  private totalBytes = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(MIN_MAX_STREAM_BYTES, Math.floor(maxBytes));
    this.headCap = Math.floor(this.maxBytes / 3);
    this.tailCap = this.maxBytes - this.headCap;
  }

  get truncated(): boolean {
    return this.totalBytes > this.maxBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    let offset = 0;

    if (this.headLen < this.headCap) {
      const take = Math.min(this.headCap - this.headLen, chunk.length);
      // Copy slice so we never pin a large parent Buffer slab.
      this.headChunks.push(take === chunk.length ? Buffer.from(chunk) : Buffer.from(chunk.subarray(0, take)));
      this.headLen += take;
      offset = take;
    }

    const remLen = chunk.length - offset;
    if (remLen <= 0 || this.tailCap <= 0) return;

    if (!this.tailBuf) {
      this.tailBuf = Buffer.allocUnsafe(this.tailCap);
    }

    if (remLen >= this.tailCap) {
      chunk.copy(this.tailBuf, 0, chunk.length - this.tailCap, chunk.length);
      this.tailPos = 0;
      this.tailLen = this.tailCap;
      return;
    }

    const first = Math.min(remLen, this.tailCap - this.tailPos);
    chunk.copy(this.tailBuf, this.tailPos, offset, offset + first);
    const second = remLen - first;
    if (second > 0) {
      chunk.copy(this.tailBuf, 0, offset + first, chunk.length);
    }
    this.tailPos = (this.tailPos + remLen) % this.tailCap;
    this.tailLen = Math.min(this.tailCap, this.tailLen + remLen);
  }

  toString(): string {
    if (this.totalBytes === 0) return '';

    const headAll = this.headChunks.length === 1 ? this.headChunks[0] : Buffer.concat(this.headChunks, this.headLen);
    if (!this.truncated) {
      if (!this.tailBuf || this.tailLen === 0) return headAll.toString('utf8');
      const tailPart = this.tailBuf.subarray(0, this.tailLen);
      return Buffer.concat([headAll, tailPart], headAll.length + tailPart.length).toString('utf8');
    }

    const tailOrdered =
      this.tailBuf && this.tailLen > 0
        ? this.tailPos === 0
          ? Buffer.from(this.tailBuf.subarray(0, this.tailLen))
          : Buffer.concat(
              [this.tailBuf.subarray(this.tailPos, this.tailLen), this.tailBuf.subarray(0, this.tailPos)],
              this.tailLen,
            )
        : Buffer.alloc(0);

    // Reserve space for the truncation banner so final output never exceeds maxBytes.
    const roughOmitted = Math.max(1, this.totalBytes - headAll.length - tailOrdered.length);
    const markerReserve = Buffer.byteLength(`\n... [truncated ${roughOmitted} bytes] ...\n`, 'utf8') + 8;
    const trimHead = Math.min(headAll.length, Math.floor(markerReserve / 3));
    const trimTail = Math.min(tailOrdered.length, markerReserve - trimHead);

    const cleanHead = trimIncompleteTrailingUtf8(headAll.subarray(0, headAll.length - trimHead));
    const cleanTail = trimLeadingUtf8Continuations(tailOrdered.subarray(trimTail));
    const omitted = Math.max(1, this.totalBytes - cleanHead.length - cleanTail.length);
    const marker = `\n... [truncated ${omitted} bytes] ...\n`;
    return `${cleanHead.toString('utf8')}${marker}${cleanTail.toString('utf8')}`;
  }
}

export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    let killed = false;
    try {
      const res = childProcess.spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      killed = !res.error && res.status === 0;
    } catch {
      // fallback below
    }
    if (!killed) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch {
    // process may not be a group leader; fall back to direct pid
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already exited
  }
}

function spawnSafe(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable> {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    if (CMD_SHIM_UNSAFE_RE.test(command) || args.some(a => CMD_SHIM_UNSAFE_RE.test(a))) {
      throw new HubHttpError(
        400,
        'Unsafe batch metacharacter in Windows .cmd/.bat command or arguments',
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

export function execProcessBounded(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxStreamBytes?: number;
    onSpawn?: (pid: number) => void;
  },
): Promise<BoundedExecResult> {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const maxBytes = options.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES;
    const timeoutMs = Math.max(50, Math.floor(options.timeoutMs));
    const stdoutBuf = new BoundedStreamBuffer(maxBytes);
    const stderrBuf = new BoundedStreamBuffer(maxBytes);
    const env = options.env ?? buildSafeSubprocessEnv();

    let child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
    try {
      child = spawnSafe(command, args, { cwd: options.cwd, env });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let timedOut = false;
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killGraceTimer !== null) {
        clearTimeout(killGraceTimer);
        killGraceTimer = null;
      }
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        exitCode,
        signal,
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        timedOut,
        truncated: stdoutBuf.truncated || stderrBuf.truncated,
        durationMs: Math.max(0, Date.now() - startMs),
      });
    };

    const timeoutTimer = setTimeout(() => {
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
      killGraceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null, 'SIGKILL');
      }, 2000);
    }, timeoutMs);

    if (typeof child.pid === 'number' && child.pid > 0 && options.onSpawn) {
      try {
        options.onSpawn(child.pid);
      } catch {
        // do not leak process if callback throws
      }
    }

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdoutBuf.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrBuf.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

// ---------------------------------------------------------------------------
// Allowlisted executable resolution (PATH only, strictly excluding CWD)
// ---------------------------------------------------------------------------

export const ALLOWED_EXEC_TOOLS = [
  'git',
  'rg',
  'tsc',
  'npm_test',
  'pnpm_test',
  'bun_test',
  'pytest',
  'go_test',
  'cargo_check',
] as const;

export type AllowedExecTool = (typeof ALLOWED_EXEC_TOOLS)[number];

const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_EXEC_TOOLS);
const MAX_EXEC_ARGS = 64;
const MAX_SINGLE_ARG_LEN = 4096;

const GIT_ALLOWED_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'branch',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'tag',
  'stash',
  'worktree',
]);

const GIT_FORBIDDEN_LONG_FLAGS = [
  '--config-env',
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--exec-path',
  '--ext-diff',
  '--textconv',
  '--no-index',
  '--output',
  '--git-dir',
  '--work-tree',
  '--super-prefix',
  '--namespace',
  '--paginate',
];

const RG_FORBIDDEN_LONG_FLAGS = [
  '--pre',
  '--pre-glob',
  '--search-zip',
  '--follow',
  '--file',
  '--ignore-file',
  '--hostname-bin',
];

// Short flags in rg that consume the remainder of the token as a value (so `-e fooz` is not `-z`).
const RG_SHORT_VALUE_FLAGS = new Set(['e', 'g', 't', 'T', 'm', 'A', 'B', 'C', 'M', 'j', 'd', 'E', 'r']);
const RG_FORBIDDEN_SHORT_FLAGS = new Set(['z', 'L', 'f']);

const NPM_FORBIDDEN_PRE_FLAGS = [
  '--script-shell',
  '--userconfig',
  '--globalconfig',
  '--prefix',
  '--cache',
  '--registry',
  '--eval',
];

const PNPM_FORBIDDEN_PRE_FLAGS = ['--config', '--dir', '--script-shell', '--prefix', '--global-dir'];
const BUN_FORBIDDEN_PRE_FLAGS = [
  '--preload',
  '--config',
  '--cwd',
  '--eval',
  '--print',
  '--env-file',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
];
const GO_FORBIDDEN_FLAGS = ['-exec', '--exec', '-toolexec', '--toolexec'];
const CARGO_FORBIDDEN_FLAGS = ['--config'];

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

function resolveExecutableFromPath(binaryName: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathStr = getPathValue(env);
  if (!pathStr) return null;

  const excludedCwd = normPathCompare(cwd);
  const dirs = pathStr.split(path.delimiter);
  const candidates =
    process.platform === 'win32'
      ? [`${binaryName}.exe`, `${binaryName}.com`, `${binaryName}.cmd`, `${binaryName}.bat`]
      : [binaryName];

  for (const rawDir of dirs) {
    const trimmed = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || trimmed === '.' || !path.isAbsolute(trimmed)) continue;
    const normDir = normPathCompare(trimmed);
    if (normDir === excludedCwd) continue;

    for (const fileName of candidates) {
      const full = path.join(trimmed, fileName);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

function requireExecutableFromPath(binaryName: string, cwd: string): string {
  const resolved = resolveExecutableFromPath(binaryName, cwd);
  if (!resolved) {
    throw new HubHttpError(400, `Executable "${binaryName}" not found on PATH (excluding cwd)`, 'tool_not_found');
  }
  return resolved;
}

function matchesFlag(arg: string, forbidden: readonly string[]): boolean {
  const low = arg.toLowerCase();
  return forbidden.some(f => low === f || low.startsWith(`${f}=`));
}

function validateArgsHygiene(args: string[]): void {
  if (!Array.isArray(args)) {
    throw new HubHttpError(400, 'args must be an array of strings', 'invalid_args');
  }
  if (args.length > MAX_EXEC_ARGS) {
    throw new HubHttpError(400, `Too many arguments (${args.length} > ${MAX_EXEC_ARGS})`, 'too_many_args');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new HubHttpError(400, 'Every argument must be a string', 'invalid_args');
    }
    if (arg.length > MAX_SINGLE_ARG_LEN) {
      throw new HubHttpError(400, `Argument exceeds ${MAX_SINGLE_ARG_LEN} characters`, 'invalid_args');
    }
    if (CONTROL_CHAR_RE.test(arg)) {
      throw new HubHttpError(400, 'Forbidden NUL or control character in argument', 'invalid_args');
    }
  }
}

function validateGitArgs(args: string[]): string[] {
  let idx = 0;
  while (idx < args.length && args[idx].startsWith('-')) {
    const tok = args[idx];
    if (tok === '--no-pager') {
      idx++;
      continue;
    }
    throw new HubHttpError(403, `Forbidden leading git option: ${tok}`, 'forbidden_flag');
  }

  const rest = args.slice(idx);
  if (rest.length === 0) {
    throw new HubHttpError(400, 'git requires an allowlisted subcommand', 'missing_subcommand');
  }
  const subcmd = rest[0];
  if (!GIT_ALLOWED_SUBCOMMANDS.has(subcmd)) {
    throw new HubHttpError(403, `git subcommand not allowed: ${subcmd}`, 'forbidden_subcommand');
  }

  let afterDashDash = false;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (afterDashDash) continue;
    if (a === '--') {
      afterDashDash = true;
      continue;
    }
    if (!a.startsWith('-')) continue;
    if (a === '-c' || (a.startsWith('-c') && !a.startsWith('--'))) {
      throw new HubHttpError(403, `Forbidden git config flag: ${a}`, 'forbidden_flag');
    }
    if (matchesFlag(a, GIT_FORBIDDEN_LONG_FLAGS)) {
      throw new HubHttpError(403, `Forbidden git flag: ${a}`, 'forbidden_flag');
    }
  }

  return [...getSafeGitPrefixArgs(), '--no-pager', ...rest];
}

function validateRgArgs(args: string[]): string[] {
  let afterDashDash = false;
  for (const a of args) {
    if (afterDashDash) continue;
    if (a === '--') {
      afterDashDash = true;
      continue;
    }
    if (!a.startsWith('-') || a === '-') continue;
    if (a.startsWith('--')) {
      if (matchesFlag(a, RG_FORBIDDEN_LONG_FLAGS)) {
        throw new HubHttpError(403, `Forbidden ripgrep flag: ${a}`, 'forbidden_flag');
      }
      continue;
    }
    // Inspect short flag cluster (e.g. -iz, -zn), stopping when a value-taking short flag starts.
    const chars = a.slice(1);
    for (const ch of chars) {
      if (RG_FORBIDDEN_SHORT_FLAGS.has(ch)) {
        throw new HubHttpError(403, `Forbidden ripgrep short flag: ${a}`, 'forbidden_flag');
      }
      if (RG_SHORT_VALUE_FLAGS.has(ch)) break;
    }
  }
  return [...args];
}

function rejectForbiddenBeforeDashDash(
  args: string[],
  forbiddenLong: readonly string[],
  forbiddenShort: readonly string[],
  toolLabel: string,
): void {
  for (const a of args) {
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    if (matchesFlag(a, forbiddenLong)) {
      throw new HubHttpError(403, `Forbidden ${toolLabel} flag: ${a}`, 'forbidden_flag');
    }
    if (!a.startsWith('--')) {
      for (const s of forbiddenShort) {
        if (a === s || a.startsWith(s)) {
          throw new HubHttpError(403, `Forbidden ${toolLabel} flag: ${a}`, 'forbidden_flag');
        }
      }
    }
  }
}

function normalizeSubcommandArgs(subcommand: string, args: string[]): string[] {
  if (args.length === 0) return [subcommand];
  if (args[0] === subcommand) return [...args];
  return [subcommand, ...args];
}

export function buildAllowlistedExecCommand(
  tool: string,
  args: string[],
  cwd: string,
): { command: string; args: string[]; cwd: string } {
  if (!ALLOWED_TOOL_SET.has(tool)) {
    throw new HubHttpError(
      400,
      `Tool "${String(tool)}" is not allowlisted. Allowed: ${ALLOWED_EXEC_TOOLS.join(', ')}`,
      'tool_not_allowed',
    );
  }
  validateArgsHygiene(args);
  validateRawPathHygiene(cwd);
  const resolvedCwd = path.resolve(cwd);

  switch (tool as AllowedExecTool) {
    case 'git': {
      const safeArgs = validateGitArgs(args);
      return { command: requireExecutableFromPath('git', resolvedCwd), args: safeArgs, cwd: resolvedCwd };
    }
    case 'rg': {
      const safeArgs = validateRgArgs(args);
      return { command: requireExecutableFromPath('rg', resolvedCwd), args: safeArgs, cwd: resolvedCwd };
    }
    case 'tsc': {
      return { command: requireExecutableFromPath('tsc', resolvedCwd), args: [...args], cwd: resolvedCwd };
    }
    case 'npm_test': {
      const subArgs = normalizeSubcommandArgs('test', args);
      rejectForbiddenBeforeDashDash(subArgs.slice(1), NPM_FORBIDDEN_PRE_FLAGS, [], 'npm');
      const npmBin = requireExecutableFromPath('npm', resolvedCwd);
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(npmBin)) {
        const npmDir = path.dirname(npmBin);
        const npmCliJs = path.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
        const siblingNode = path.join(npmDir, 'node.exe');
        const nodeBin = isExecutableFile(siblingNode)
          ? siblingNode
          : resolveExecutableFromPath('node', resolvedCwd);
        if (nodeBin && fs.existsSync(npmCliJs)) {
          return { command: nodeBin, args: [npmCliJs, ...subArgs], cwd: resolvedCwd };
        }
      }
      return { command: npmBin, args: subArgs, cwd: resolvedCwd };
    }
    case 'pnpm_test': {
      const subArgs = normalizeSubcommandArgs('test', args);
      rejectForbiddenBeforeDashDash(subArgs.slice(1), PNPM_FORBIDDEN_PRE_FLAGS, ['-C'], 'pnpm');
      return { command: requireExecutableFromPath('pnpm', resolvedCwd), args: subArgs, cwd: resolvedCwd };
    }
    case 'bun_test': {
      const subArgs = normalizeSubcommandArgs('test', args);
      rejectForbiddenBeforeDashDash(subArgs.slice(1), BUN_FORBIDDEN_PRE_FLAGS, ['-r', '-c', '-e'], 'bun');
      return { command: requireExecutableFromPath('bun', resolvedCwd), args: subArgs, cwd: resolvedCwd };
    }
    case 'pytest': {
      return { command: requireExecutableFromPath('pytest', resolvedCwd), args: [...args], cwd: resolvedCwd };
    }
    case 'go_test': {
      const subArgs = args[0] === 'test' || args[0] === 'vet' ? [...args] : ['test', ...args];
      rejectForbiddenBeforeDashDash(subArgs.slice(1), GO_FORBIDDEN_FLAGS, [], 'go');
      return { command: requireExecutableFromPath('go', resolvedCwd), args: subArgs, cwd: resolvedCwd };
    }
    case 'cargo_check': {
      const subArgs =
        args[0] === 'check' || args[0] === 'test' || args[0] === 'clippy' ? [...args] : ['check', ...args];
      rejectForbiddenBeforeDashDash(subArgs.slice(1), CARGO_FORBIDDEN_FLAGS, [], 'cargo');
      return { command: requireExecutableFromPath('cargo', resolvedCwd), args: subArgs, cwd: resolvedCwd };
    }
  }
}

// ---------------------------------------------------------------------------
// Async FIFO Job Queue with atomic persistence & bounded long-poll wait
// ---------------------------------------------------------------------------

export interface HubJobRecord {
  jobId: string;
  tool: string;
  args: string[];
  cwd: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  pid: number | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  timeoutSec: number;
}

interface QueuedSpec {
  jobId: string;
  command: string;
  args: string[];
  cwd: string;
}

function isTerminalStatus(status: HubJobRecord['status']): boolean {
  return status !== 'queued' && status !== 'running';
}

function cloneJob(job: HubJobRecord): HubJobRecord {
  return { ...job, args: [...job.args] };
}

export class HubJobQueue {
  private readonly statePath: string | null;
  private readonly maxWorkers: number;
  private readonly maxQueue: number;
  private readonly maxHistory: number;
  private readonly redactFn: (text: string) => { text: string; count: number };
  private readonly onRedacted?: (n: number) => void;

  private readonly jobs = new Map<string, HubJobRecord>();
  private readonly queue: QueuedSpec[] = [];
  private readonly runningIds = new Set<string>();
  private readonly cancelledIds = new Set<string>();
  private readonly activeWorkers = new Set<Promise<void>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private persistChain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(opts?: {
    statePath?: string | null;
    maxWorkers?: number;
    maxQueue?: number;
    maxHistory?: number;
    redactFn?: (text: string) => { text: string; count: number };
    onRedacted?: (n: number) => void;
  }) {
    this.statePath = opts?.statePath === null ? null : (opts?.statePath ?? path.join(getHubStateDir(), 'jobs.json'));
    this.maxWorkers = Math.max(1, Math.min(16, Math.floor(opts?.maxWorkers ?? 3)));
    this.maxQueue = Math.max(1, Math.min(200, Math.floor(opts?.maxQueue ?? 20)));
    this.maxHistory = Math.max(10, Math.min(2000, Math.floor(opts?.maxHistory ?? 200)));
    this.redactFn = opts?.redactFn ?? (text => redactSecrets(text));
    this.onRedacted = opts?.onRedacted;
    this.loadPersistedState();
  }

  submit(params: { tool: string; args: string[]; cwd: string; timeoutSec?: number }): HubJobRecord {
    if (this.stopped) {
      throw new HubHttpError(503, 'Job queue is shutting down', 'queue_stopped');
    }
    const rawArgs = Array.isArray(params.args) ? params.args : [];
    const built = buildAllowlistedExecCommand(params.tool, rawArgs, params.cwd);

    if (this.queue.length >= this.maxQueue) {
      throw new HubHttpError(429, `Job queue full (max ${this.maxQueue} queued jobs)`, 'queue_full');
    }

    const rawTimeout = params.timeoutSec;
    const timeoutSec =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
        ? Math.max(5, Math.min(600, Math.floor(rawTimeout)))
        : 120;

    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const storedArgs = rawArgs.map(a => this.redactText(a));
    const record: HubJobRecord = {
      jobId,
      tool: params.tool,
      args: storedArgs,
      cwd: built.cwd,
      status: 'queued',
      pid: null,
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      error: null,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      timeoutSec,
    };

    this.jobs.set(jobId, record);
    this.queue.push({ jobId, command: built.command, args: built.args, cwd: built.cwd });
    this.pruneHistory();
    this.drain();
    this.schedulePersist();
    return cloneJob(record);
  }

  async wait(
    jobId: string,
    waitSec?: number,
  ): Promise<{ completed: boolean; queuePosition: number; job: HubJobRecord }> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new HubHttpError(404, `Unknown jobId: ${String(jobId)}`, 'job_not_found');
    }
    if (isTerminalStatus(job.status)) {
      return { completed: true, queuePosition: 0, job: cloneJob(job) };
    }

    const clampedSec =
      typeof waitSec === 'number' && Number.isFinite(waitSec) ? Math.max(1, Math.min(25, waitSec)) : 15;
    const waitMs = Math.round(clampedSec * 1000);

    await new Promise<void>(resolve => {
      let set = this.waiters.get(jobId);
      if (!set) {
        set = new Set();
        this.waiters.set(jobId, set);
      }
      const onDone = (): void => {
        clearTimeout(timer);
        set?.delete(onDone);
        if (set && set.size === 0) this.waiters.delete(jobId);
        resolve();
      };
      const timer = setTimeout(onDone, waitMs);
      set.add(onDone);
    });

    const latest = this.jobs.get(jobId) ?? job;
    return {
      completed: isTerminalStatus(latest.status),
      queuePosition: this.getQueuePosition(jobId),
      job: cloneJob(latest),
    };
  }

  get(jobId: string): { queuePosition: number; job: HubJobRecord } | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return { queuePosition: this.getQueuePosition(jobId), job: cloneJob(job) };
  }

  list(limit: number = 50): { queued: number; running: number; jobs: HubJobRecord[] } {
    const cap = Math.max(1, Math.min(this.maxHistory, Math.floor(limit)));
    const all = Array.from(this.jobs.values()).reverse().slice(0, cap).map(cloneJob);
    return {
      queued: this.queue.length,
      running: this.runningIds.size,
      jobs: all,
    };
  }

  cancel(jobId: string): HubJobRecord | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (isTerminalStatus(job.status)) return cloneJob(job);

    this.cancelledIds.add(jobId);

    const qIdx = this.queue.findIndex(q => q.jobId === jobId);
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1);
    }

    const pidToKill = job.pid;
    job.status = 'cancelled';
    job.error = 'Cancelled by user';
    job.finishedAt = Date.now();
    job.pid = null;

    if (pidToKill !== null && pidToKill > 0) {
      killProcessTree(pidToKill);
    }

    this.notifyWaiters(jobId);
    this.schedulePersist();
    this.drain();
    return cloneJob(job);
  }

  getSummary(): {
    queued: number;
    running: number;
    total: number;
    recent: Array<{ jobId: string; tool: string; status: string; createdAt: number; durationMs: number | null }>;
  } {
    const recent = Array.from(this.jobs.values())
      .slice(-10)
      .reverse()
      .map(j => ({
        jobId: j.jobId,
        tool: j.tool,
        status: j.status,
        createdAt: j.createdAt,
        durationMs: j.startedAt !== null && j.finishedAt !== null ? Math.max(0, j.finishedAt - j.startedAt) : null,
      }));
    return {
      queued: this.queue.length,
      running: this.runningIds.size,
      total: this.jobs.size,
      recent,
    };
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    const now = Date.now();

    while (this.queue.length > 0) {
      const spec = this.queue.shift()!;
      this.cancelledIds.add(spec.jobId);
      const job = this.jobs.get(spec.jobId);
      if (job && !isTerminalStatus(job.status)) {
        job.status = 'cancelled';
        job.error = 'Hub shutting down';
        job.finishedAt = now;
        this.notifyWaiters(spec.jobId);
      }
    }

    for (const jobId of Array.from(this.runningIds)) {
      this.cancelledIds.add(jobId);
      const job = this.jobs.get(jobId);
      if (job) {
        const pid = job.pid;
        job.status = 'cancelled';
        job.error = 'Hub shutting down';
        job.finishedAt = now;
        job.pid = null;
        if (pid !== null && pid > 0) killProcessTree(pid);
        this.notifyWaiters(jobId);
      }
    }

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

    this.schedulePersist();
    await this.persistChain;
  }

  private getQueuePosition(jobId: string): number {
    const idx = this.queue.findIndex(q => q.jobId === jobId);
    return idx === -1 ? 0 : idx + 1;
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

  private notifyWaiters(jobId: string): void {
    const set = this.waiters.get(jobId);
    if (!set) return;
    for (const fn of Array.from(set)) fn();
  }

  private drain(): void {
    if (this.stopped) return;
    while (this.runningIds.size < this.maxWorkers && this.queue.length > 0) {
      const spec = this.queue.shift()!;
      const job = this.jobs.get(spec.jobId);
      if (!job || this.cancelledIds.has(spec.jobId) || isTerminalStatus(job.status)) continue;

      this.runningIds.add(spec.jobId);
      job.status = 'running';
      job.startedAt = Date.now();
      this.schedulePersist();

      const workerPromise = this.runJob(spec, job).finally(() => {
        this.runningIds.delete(spec.jobId);
        this.activeWorkers.delete(workerPromise);
        this.notifyWaiters(spec.jobId);
        this.pruneHistory();
        this.schedulePersist();
        this.drain();
      });
      this.activeWorkers.add(workerPromise);
    }
  }

  private async runJob(spec: QueuedSpec, job: HubJobRecord): Promise<void> {
    try {
      const result = await execProcessBounded(spec.command, spec.args, {
        cwd: spec.cwd,
        env: buildSafeSubprocessEnv(),
        timeoutMs: job.timeoutSec * 1000,
        onSpawn: pid => {
          if (this.cancelledIds.has(spec.jobId)) {
            killProcessTree(pid);
            return;
          }
          job.pid = pid;
        },
      });

      job.stdout = this.redactText(result.stdout);
      job.stderr = this.redactText(result.stderr);
      job.truncated = result.truncated;
      job.exitCode = result.exitCode;
      job.pid = null;

      if (!this.cancelledIds.has(spec.jobId)) {
        job.finishedAt = Date.now();
        if (result.timedOut) {
          job.status = 'timed_out';
          job.error = `Timed out after ${job.timeoutSec}s`;
        } else if (result.exitCode === 0) {
          job.status = 'succeeded';
        } else {
          job.status = 'failed';
          job.error =
            result.exitCode !== null
              ? `Process exited with code ${result.exitCode}`
              : `Process terminated by signal ${result.signal ?? 'unknown'}`;
        }
      }
    } catch (err) {
      job.pid = null;
      if (!this.cancelledIds.has(spec.jobId)) {
        job.status = 'failed';
        job.finishedAt = Date.now();
        job.error = this.redactText((err as Error).message || String(err));
      }
    }
  }

  private pruneHistory(): void {
    if (this.jobs.size <= this.maxHistory) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= this.maxHistory) break;
      if (isTerminalStatus(job.status)) {
        this.jobs.delete(id);
        this.cancelledIds.delete(id);
      }
    }
  }

  private loadPersistedState(): void {
    if (!this.statePath) return;
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { jobs?: unknown }).jobs)
          ? (parsed as { jobs: unknown[] }).jobs
          : [];
      const now = Date.now();
      let dirty = false;
      for (const item of list.slice(-this.maxHistory)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<HubJobRecord>;
        if (typeof rec.jobId !== 'string' || typeof rec.tool !== 'string') continue;
        const wasActive = rec.status === 'queued' || rec.status === 'running';
        if (wasActive) dirty = true;
        const normalized: HubJobRecord = {
          jobId: rec.jobId,
          tool: rec.tool,
          args: Array.isArray(rec.args) ? rec.args.map(String) : [],
          cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
          status: wasActive ? 'failed' : (rec.status ?? 'failed'),
          pid: null,
          exitCode: typeof rec.exitCode === 'number' ? rec.exitCode : null,
          stdout: typeof rec.stdout === 'string' ? rec.stdout : '',
          stderr: typeof rec.stderr === 'string' ? rec.stderr : '',
          truncated: Boolean(rec.truncated),
          error: wasActive ? 'Interrupted by hub restart' : (typeof rec.error === 'string' ? rec.error : null),
          createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : now,
          startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : null,
          finishedAt: wasActive ? now : (typeof rec.finishedAt === 'number' ? rec.finishedAt : null),
          timeoutSec: typeof rec.timeoutSec === 'number' ? rec.timeoutSec : 120,
        };
        this.jobs.set(normalized.jobId, normalized);
      }
      if (dirty) this.schedulePersist();
    } catch {
      // ignore missing/corrupted state file
    }
  }

  private schedulePersist(): void {
    if (!this.statePath) return;
    const target = this.statePath;
    const snapshot = JSON.stringify({ version: 1, jobs: Array.from(this.jobs.values()) }, null, 2);
    this.persistChain = this.persistChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await atomicWriteFile(target, snapshot);
      })
      .catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Streaming Ripgrep search with O(1)-RAM 32 KiB JSON line guard
// ---------------------------------------------------------------------------

export interface RipgrepSearchResult {
  searchedFiles: number;
  skippedLargeOrBinary: number;
  truncated: boolean;
  matches: Array<{ path: string; line: number; column: number; preview: string }>;
}

const MAX_RG_JSON_LINE_BYTES = 32 * 1024;
const RG_SEARCH_TIMEOUT_MS = 20_000;
const RG_SENSITIVE_GLOBS = [
  '!**/.git/**',
  '!**/.env',
  '!**/.env.*',
  '!**/*.pem',
  '!**/*.key',
  '!**/*.p12',
  '!**/*.pfx',
  '!**/id_rsa*',
  '!**/id_ed25519*',
  '!**/credentials.json',
  '!**/.npmrc',
  '!**/.pypirc',
  '!**/secrets.*',
  '!**/*.secret',
];

function utf8ByteOffsetToUtf16Column(lineText: string, byteOffset: number): number {
  if (!Number.isFinite(byteOffset) || byteOffset <= 0) return 1;
  const buf = Buffer.from(lineText, 'utf8');
  const clamped = Math.min(byteOffset, buf.length);
  return buf.subarray(0, clamped).toString('utf8').length + 1;
}

export async function tryRipgrepSearch(params: {
  targetPath: string;
  baseForRel: string;
  query: string;
  caseSensitive: boolean;
  maxMatches: number;
  skipDirNames: Set<string>;
  allowSensitiveRead?: boolean;
}): Promise<RipgrepSearchResult | null> {
  if (typeof params.query !== 'string' || params.query.length === 0) {
    return { searchedFiles: 0, skippedLargeOrBinary: 0, truncated: false, matches: [] };
  }

  const maxMatches = Math.max(1, Math.floor(params.maxMatches));
  const cwdForSearch = path.resolve(params.baseForRel);
  const rgBin = resolveExecutableFromPath('rg', cwdForSearch);
  if (!rgBin) return null;

  const rgArgs: string[] = [
    '--json',
    '--fixed-strings',
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--column',
    '--hidden',
    '--no-ignore',
    '--max-filesize',
    '512K',
  ];

  if (!params.caseSensitive) {
    rgArgs.push('-i');
  }

  for (const dirName of params.skipDirNames) {
    if (!dirName || CONTROL_CHAR_RE.test(dirName)) continue;
    rgArgs.push('--glob', `!**/${dirName}/**`);
  }

  if (!params.allowSensitiveRead) {
    for (const g of RG_SENSITIVE_GLOBS) {
      rgArgs.push('--glob', g);
    }
  }

  rgArgs.push('--', params.query, params.targetPath);

  return new Promise<RipgrepSearchResult | null>(resolve => {
    let child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
    try {
      child = spawnSafe(rgBin, rgArgs, { cwd: cwdForSearch, env: buildSafeSubprocessEnv() });
    } catch {
      resolve(null);
      return;
    }

    const matches: Array<{ path: string; line: number; column: number; preview: string }> = [];
    const seenFiles = new Set<string>();
    let searchedFiles = 0;
    let skippedLargeOrBinary = 0;
    let truncated = false;
    let stoppedEarly = false;
    let timedOut = false;
    let settled = false;

    const lineBuf = Buffer.allocUnsafe(MAX_RG_JSON_LINE_BYTES);
    let lineLen = 0;
    let droppingLine = false;

    const finish = (result: RipgrepSearchResult | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      resolve(result);
    };

    const stopRgEarly = (): void => {
      if (stoppedEarly) return;
      stoppedEarly = true;
      if (typeof child.pid === 'number' && child.pid > 0) {
        killProcessTree(child.pid);
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopRgEarly();
    }, RG_SEARCH_TIMEOUT_MS);

    const processJsonLine = (rawLine: string): void => {
      if (stoppedEarly) return;
      let msg: {
        type?: string;
        data?: {
          path?: { text?: string };
          lines?: { text?: string; bytes?: string };
          line_number?: number;
          submatches?: Array<{ start?: number }>;
          stats?: { searches?: number };
        };
      };
      try {
        msg = JSON.parse(rawLine) as typeof msg;
      } catch {
        return;
      }

      if (msg.type === 'summary') {
        const searches = Number(msg.data?.stats?.searches);
        if (Number.isFinite(searches) && searches > searchedFiles) searchedFiles = searches;
        return;
      }

      if (msg.type === 'begin') {
        const p = msg.data?.path?.text;
        if (typeof p === 'string' && p.length > 0) {
          seenFiles.add(path.resolve(cwdForSearch, p));
        }
        return;
      }

      if (msg.type !== 'match' || !msg.data) return;

      if (typeof msg.data.lines?.bytes === 'string' && typeof msg.data.lines?.text !== 'string') {
        skippedLargeOrBinary++;
        return;
      }

      const rawPathText = msg.data.path?.text;
      const rawLineText = msg.data.lines?.text;
      if (typeof rawPathText !== 'string' || typeof rawLineText !== 'string') return;

      const absPath = path.resolve(cwdForSearch, rawPathText);
      const relRaw = path.relative(cwdForSearch, absPath).split(path.sep).join('/');
      const displayPath = relRaw.length === 0 || relRaw.startsWith('..') ? path.basename(absPath) : relRaw;

      if (!params.allowSensitiveRead && isSensitiveWorkspacePath(absPath, displayPath)) {
        return;
      }
      const dirSegments = displayPath.split('/').slice(0, -1);
      if (dirSegments.some(seg => params.skipDirNames.has(seg))) {
        return;
      }

      seenFiles.add(absPath);

      if (matches.length >= maxMatches) {
        truncated = true;
        stopRgEarly();
        return;
      }

      const cleanLine = rawLineText.replace(/\r?\n$/, '');
      const firstSub = Array.isArray(msg.data.submatches) ? msg.data.submatches[0] : undefined;
      const column = utf8ByteOffsetToUtf16Column(cleanLine, Number(firstSub?.start ?? 0));
      const lineNum = Number(msg.data.line_number);

      matches.push({
        path: displayPath,
        line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : 1,
        column,
        preview: cleanLine.trim().slice(0, 300),
      });
    };

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stoppedEarly) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      let pos = 0;

      while (pos < buf.length && !stoppedEarly) {
        const nlIdx = buf.indexOf(0x0a, pos);
        const end = nlIdx === -1 ? buf.length : nlIdx;
        const segLen = end - pos;

        if (!droppingLine) {
          if (lineLen + segLen > MAX_RG_JSON_LINE_BYTES) {
            droppingLine = true;
            lineLen = 0;
            skippedLargeOrBinary++;
          } else if (segLen > 0) {
            buf.copy(lineBuf, lineLen, pos, end);
            lineLen += segLen;
          }
        }

        if (nlIdx !== -1) {
          if (!droppingLine && lineLen > 0) {
            const actualLen = lineBuf[lineLen - 1] === 0x0d ? lineLen - 1 : lineLen;
            if (actualLen > 0) {
              processJsonLine(lineBuf.subarray(0, actualLen).toString('utf8'));
            }
          }
          lineLen = 0;
          droppingLine = false;
          pos = nlIdx + 1;
        } else {
          break;
        }
      }
    });

    // Drain stderr without buffering to prevent pipe backpressure deadlock.
    child.stderr.resume();

    child.on('error', () => {
      finish(null);
    });

    child.on('close', code => {
      if (!stoppedEarly && !droppingLine && lineLen > 0) {
        const actualLen = lineBuf[lineLen - 1] === 0x0d ? lineLen - 1 : lineLen;
        if (actualLen > 0) {
          processJsonLine(lineBuf.subarray(0, actualLen).toString('utf8'));
        }
      }

      if (timedOut && matches.length === 0) {
        finish(null);
        return;
      }
      // ripgrep exit codes: 0 = matches found, 1 = no matches, 2 = error
      if (!stoppedEarly && code !== 0 && code !== 1 && matches.length === 0) {
        finish(null);
        return;
      }

      finish({
        searchedFiles: Math.max(searchedFiles, seenFiles.size),
        skippedLargeOrBinary,
        truncated: truncated || timedOut,
        matches,
      });
    });
  });
}
