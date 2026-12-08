import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HubHttpError,
  buildSafeSubprocessEnv,
  getHubStateDir,
  redactSecrets,
  validateRawPathHygiene,
} from './hubSecurity.ts';
import { killProcessTree } from './hubExecAndJobs.ts';

// ---------------------------------------------------------------------------
// Public Types & Interfaces
// ---------------------------------------------------------------------------

export type TerminalShellKind = 'auto' | 'powershell' | 'cmd' | 'zsh' | 'bash' | 'sh';
export type TerminalSignalKind = 'ctrl+c' | 'ctrl+d' | 'enter' | 'escape';

export interface TerminalCommandEntry {
  command: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

export interface TerminalInfo {
  id: string;
  kind: 'managed' | 'vscode' | 'tmux';
  name: string;
  shell: string;
  cwd: string;
  pid: number | null;
  status: 'running' | 'exited';
  exitCode: number | null;
  active?: boolean;
  hasShellIntegration?: boolean;
  lastCommand: string | null;
  bufferedBytes: number;
  nextOffset: number;
  createdAt: number;
  lastActivityAt: number;
  recentCommands?: TerminalCommandEntry[];
}

export interface TerminalRunResult {
  ok: boolean;
  terminalId: string;
  kind: 'managed' | 'vscode' | 'tmux';
  command: string;
  completed: boolean;
  exitCode: number | null;
  output: string;
  matchedPattern?: boolean;
  nextOffset: number;
  truncated: boolean;
  durationMs: number;
}

export interface TerminalReadResult {
  ok: boolean;
  terminalId: string;
  kind: 'managed' | 'vscode' | 'tmux';
  status: 'running' | 'exited';
  exitCode: number | null;
  output: string;
  startOffset: number;
  nextOffset: number;
  truncated: boolean;
  matchedPattern?: boolean;
  recentCommands?: TerminalCommandEntry[];
}

export interface TerminalManagerOptions {
  maxTerminals?: number;
  maxBufferBytes?: number;
  redactFn?: (text: string) => { text: string; count: number };
  onRedacted?: (n: number) => void;
  onTerminalOpen?: (
    info: TerminalInfo,
    writeToStdin: (data: string) => void,
    closeTerminal: () => Promise<void>,
  ) => void;
  onTerminalOutput?: (terminalId: string, rawChunk: string) => void;
  onTerminalExit?: (terminalId: string, exitCode: number | null) => void;
}

// ---------------------------------------------------------------------------
// ANSI stripping & safe pattern compilation
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const DCS_ETC_RE = /\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESC_SEQ_RE = /\x1b(?:[()#%*+\-./][0-9A-Za-z@]|[0-9;<=>?@A-Z\\^_`a-z|~-])/g;

export function stripAnsi(input: string): string {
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

const NESTED_QUANTIFIER_RE = /(?:[+*?}]|\{\d+,\d*\})[^()[\]]*\)[^()[\]]*(?:[+*?]|{\d+)/;

export function compileSafeRegExp(pattern: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new HubHttpError(400, 'waitForPattern must be a non-empty string', 'invalid_pattern');
  }
  if (pattern.length > 512) {
    throw new HubHttpError(400, 'waitForPattern exceeds maximum length of 512 characters', 'invalid_pattern');
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    throw new HubHttpError(400, 'waitForPattern contains nested quantifiers (ReDoS risk)', 'invalid_pattern');
  }
  try {
    return new RegExp(pattern, 'm');
  } catch (err) {
    throw new HubHttpError(400, `Invalid waitForPattern RegExp: ${(err as Error).message}`, 'invalid_pattern');
  }
}

// ---------------------------------------------------------------------------
// O(1)-RAM TerminalRingBuffer
// ---------------------------------------------------------------------------

export const DEFAULT_TERMINAL_BUFFER_BYTES = 131_072; // 128 KiB
const MIN_BUFFER_BYTES = 256;

function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  const limit = Math.min(3, buf.length);
  while (i < limit && (buf[i] & 0xc0) === 0x80) i++;
  return i === 0 ? buf : buf.subarray(i);
}

export class TerminalRingBuffer {
  private readonly maxBytes: number;
  private ring: Buffer | null = null;
  private writePos = 0;
  private bufferedLen = 0;
  private totalBytes = 0;

  constructor(maxBytes: number = DEFAULT_TERMINAL_BUFFER_BYTES) {
    this.maxBytes = Math.max(MIN_BUFFER_BYTES, Math.floor(maxBytes));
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
    rawAnsi?: boolean;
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

    const oldestPhysical =
      this.bufferedLen < this.maxBytes ? 0 : this.writePos;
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
    if (!opts?.rawAnsi) {
      text = stripAnsi(text);
    }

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
// Shell Resolution & Invocation Helpers
// ---------------------------------------------------------------------------

type ResolvedShell = Exclude<TerminalShellKind, 'auto'>;

const MAX_RECENT_COMMANDS = 20;
const MAX_SENTINEL_HOLDBACK = 160;
const DEFAULT_RUN_WAIT_MS = 8_000;
const MIN_RUN_WAIT_MS = 100;
const MAX_RUN_WAIT_MS = 30_000;
const DEFAULT_SEND_WAIT_MS = 300;
const MAX_SEND_WAIT_MS = 15_000;
const DEFAULT_READ_WAIT_MS = 0;
const MAX_READ_WAIT_MS = 30_000;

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

function getEnvPath(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && typeof env[key] === 'string') return env[key] as string;
  }
  return '';
}

function findInPath(
  names: string[],
  skipPred?: (fullPath: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathVal = getEnvPath(env);
  if (!pathVal) return null;
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutableFile(full) && (!skipPred || !skipPred(full))) {
        return full;
      }
    }
  }
  return null;
}

function ensureEmptyZdotDir(): string {
  for (const candidate of [
    path.join(getHubStateDir(), 'empty-zdotdir'),
    path.join(os.tmpdir(), `gemini-ide-empty-zdotdir-${process.pid}`),
  ]) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isDirectory() && fs.readdirSync(candidate).length === 0) {
        return candidate;
      }
    } catch {
      // try next fallback
    }
  }
  return '';
}

export function resolveDefaultShellForPlatform(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  probeExecutable?: (candidate: string) => boolean,
): Exclude<TerminalShellKind, 'auto'> {
  if (platform === 'win32') return 'powershell';

  const isNative = platform === process.platform;
  const hasBinary = (nameOrPath: string): boolean => {
    if (probeExecutable) return probeExecutable(nameOrPath);
    if (!isNative) return true;
    if (nameOrPath.startsWith('/')) return isExecutableFile(nameOrPath);
    const effectiveEnv = getEnvPath(env) ? env : process.env;
    return Boolean(findInPath([nameOrPath], undefined, effectiveEnv));
  };

  if (platform === 'darwin') {
    if (hasBinary('/bin/zsh') || hasBinary('zsh')) return 'zsh';
    if (hasBinary('/bin/bash') || hasBinary('bash')) return 'bash';
    return 'sh';
  }

  // Linux & other POSIX platforms
  const shellEnv = typeof env?.SHELL === 'string' ? env.SHELL.trim() : '';
  if (shellEnv.endsWith('/zsh')) {
    if (!probeExecutable) return 'zsh';
    if (hasBinary(shellEnv) || hasBinary('/bin/zsh') || hasBinary('/usr/bin/zsh') || hasBinary('zsh')) {
      return 'zsh';
    }
  }

  if (hasBinary('/bin/bash') || hasBinary('/usr/bin/bash') || hasBinary('bash')) return 'bash';
  return 'sh';
}

function findPosixBinary(name: string, commonPaths: string[]): string | null {
  const fromPath = findInPath([name]);
  if (fromPath) return fromPath;
  for (const p of commonPaths) {
    if (isExecutableFile(p)) return p;
  }
  return null;
}

function resolveShellExecutable(requested: TerminalShellKind): {
  shell: ResolvedShell;
  exe: string;
  args: string[];
  envOverrides?: Record<string, string>;
} {
  const isWin = process.platform === 'win32';
  let resolved: ResolvedShell;
  if (requested === 'auto') {
    resolved = resolveDefaultShellForPlatform(process.platform, process.env);
    if (!isWin && resolved === 'zsh' && !findPosixBinary('zsh', ['/bin/zsh', '/usr/bin/zsh'])) {
      resolved = findPosixBinary('bash', ['/bin/bash', '/usr/bin/bash']) ? 'bash' : 'sh';
    } else if (!isWin && resolved === 'bash' && !findPosixBinary('bash', ['/bin/bash', '/usr/bin/bash'])) {
      resolved = 'sh';
    }
  } else if (
    requested === 'powershell' ||
    requested === 'cmd' ||
    requested === 'zsh' ||
    requested === 'bash' ||
    requested === 'sh'
  ) {
    resolved = requested;
  } else {
    throw new HubHttpError(
      400,
      `Unsupported shell "${String(requested)}". Expected auto, powershell, cmd, zsh, bash, or sh.`,
      'invalid_shell',
    );
  }

  if (resolved === 'powershell') {
    const psBootstrap = [
      '$OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
      '$__stdin = [Console]::OpenStandardInput();',
      '$__enc = [System.Text.UTF8Encoding]::new($false);',
      'function Read-LineUtf8 {',
      '  $bytes = [System.Collections.Generic.List[byte]]::new();',
      '  while (($b = $__stdin.ReadByte()) -ge 0) {',
      '    if ($b -eq 10) { break };',
      '    if ($b -eq 13 -or $b -eq 3 -or $b -eq 4 -or $b -eq 27) { continue };',
      '    $bytes.Add([byte]$b)',
      '  };',
      '  if ($b -lt 0 -and $bytes.Count -eq 0) { return $null };',
      '  return $__enc.GetString($bytes.ToArray())',
      '};',
      'function Invoke-GeB64([string]$b64, [string]$tok) {',
      '  $global:LASTEXITCODE = 0;',
      '  $__ec = 0;',
      '  try {',
      '    $__c = $__enc.GetString([Convert]::FromBase64String($b64));',
      '    Invoke-Expression $__c;',
      '    if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $__ec = [int]$LASTEXITCODE }',
      '    elseif (-not $?) { $__ec = 1 }',
      '  } catch {',
      '    if ($_.Exception.Message -notmatch "setting the console window title") {',
      '      [Console]::Error.WriteLine($_.Exception.Message)',
      '    };',
      '    $__ec = if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { [int]$LASTEXITCODE } else { 1 }',
      '  };',
      '  $__cwd64 = [Convert]::ToBase64String($__enc.GetBytes($PWD.Path));',
      '  Write-Output ("__GE_DONE_" + $tok + "__:" + $__ec + "|" + $__cwd64)',
      '};',
      'while ($null -ne ($__ln = Read-LineUtf8)) {',
      '  if ($__ln.Length -gt 0) {',
      '    try { Invoke-Expression $__ln } catch { [Console]::Error.WriteLine($_.Exception.Message) }',
      '  }',
      '}',
    ].join(' ');

    if (isWin) {
      const exe = findInPath(['powershell.exe', 'pwsh.exe']) ?? 'powershell.exe';
      return {
        shell: 'powershell',
        exe,
        args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psBootstrap],
      };
    }
    const pwsh = findInPath(['pwsh']);
    if (!pwsh) {
      throw new HubHttpError(400, 'PowerShell (pwsh) not found on PATH', 'shell_not_found');
    }
    return {
      shell: 'powershell',
      exe: pwsh,
      args: ['-NoLogo', '-NoProfile', '-Command', psBootstrap],
    };
  }

  if (resolved === 'cmd') {
    if (!isWin) {
      throw new HubHttpError(400, 'cmd shell is only supported on Windows', 'invalid_shell');
    }
    const exe = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    return { shell: 'cmd', exe, args: ['/d', '/Q', '/V:ON', '/K'] };
  }

  if (resolved === 'zsh') {
    const zdotdir = ensureEmptyZdotDir();
    const envOverrides: Record<string, string> = {
      PROMPT: '',
      RPROMPT: '',
      RPS1: '',
      PS1: '',
      ZDOTDIR: zdotdir,
    };
    if (isWin) {
      const exe = findInPath(['zsh.exe']);
      if (!exe) {
        throw new HubHttpError(400, 'zsh executable not found on Windows', 'shell_not_found');
      }
      return { shell: 'zsh', exe, args: ['-f'], envOverrides };
    }
    const exe = findPosixBinary('zsh', ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh', '/opt/homebrew/bin/zsh']);
    if (!exe) {
      throw new HubHttpError(400, 'zsh not found on PATH', 'shell_not_found');
    }
    return { shell: 'zsh', exe, args: ['-f'], envOverrides };
  }

  if (resolved === 'bash') {
    if (isWin) {
      const skipWslStub = (full: string): boolean => /\\system32\\bash\.exe$/i.test(full);
      const gitBashCandidates = [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      ];
      const gitExe = findInPath(['git.exe']);
      if (gitExe) {
        const gitRoot = path.dirname(path.dirname(gitExe));
        gitBashCandidates.unshift(path.join(gitRoot, 'bin', 'bash.exe'), path.join(gitRoot, 'usr', 'bin', 'bash.exe'));
      }
      const exe =
        findInPath(['bash.exe'], skipWslStub) ??
        gitBashCandidates.find(isExecutableFile);
      if (!exe) {
        throw new HubHttpError(400, 'bash executable not found (excluding WSL stub)', 'shell_not_found');
      }
      return { shell: 'bash', exe, args: ['--norc', '--noprofile'] };
    }
    const exe = findPosixBinary('bash', ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash']);
    if (!exe) {
      throw new HubHttpError(400, 'bash not found on PATH', 'shell_not_found');
    }
    return { shell: 'bash', exe, args: ['--norc', '--noprofile'] };
  }

  // resolved === 'sh'
  if (isWin) {
    const shCandidates = [
      'C:\\Program Files\\Git\\bin\\sh.exe',
      'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
      'C:\\Program Files (x86)\\Git\\bin\\sh.exe',
    ];
    const gitExe = findInPath(['git.exe']);
    if (gitExe) {
      const gitRoot = path.dirname(path.dirname(gitExe));
      shCandidates.unshift(path.join(gitRoot, 'bin', 'sh.exe'), path.join(gitRoot, 'usr', 'bin', 'sh.exe'));
    }
    const exe = findInPath(['sh.exe']) ?? shCandidates.find(isExecutableFile);
    if (!exe) {
      throw new HubHttpError(400, 'sh executable not found on Windows', 'shell_not_found');
    }
    return { shell: 'sh', exe, args: [] };
  }

  const exe = findPosixBinary('sh', ['/bin/sh', '/usr/bin/sh']) ?? '/bin/sh';
  return { shell: 'sh', exe, args: [] };
}

function buildWrappedCommand(shell: ResolvedShell, command: string, token: string): string {
  if (shell === 'powershell') {
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    return `Invoke-GeB64 '${b64}' '${token}'\n`;
  }
  if (shell === 'cmd') {
    const normalized = command.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '');
    return `${normalized}\r\n@echo.\r\n@echo __GE_DONE_${token}__:!ERRORLEVEL!^|!CD!\r\n`;
  }
  // zsh / bash / sh: wrap in a brace group so the shell parses the full command
  // and trailing completion sentinel before launching foreground children
  // (preventing stdin-reading commands from consuming the sentinel line), and
  // emit no spurious leading blank line before the marker.
  const clean = command.replace(/\r\n/g, '\n').replace(/\n$/, '');
  return `{\n${clean}\n}; __ge_ec=$?; printf '__GE_DONE_%s__:%d|%s\\n' '${token}' "$__ge_ec" "$PWD"\n`;
}

function canonicalizeDirPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    const raw =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
    if (raw.startsWith('\\\\?\\UNC\\')) return '\\\\' + raw.slice(8);
    if (raw.startsWith('\\\\?\\')) return raw.slice(4);
    return raw;
  } catch {
    return resolved;
  }
}

// ---------------------------------------------------------------------------
// Descendant process killing (used when Ctrl+C must interrupt on Windows)
// ---------------------------------------------------------------------------

function listDescendantPidsWin32(rootPid: number): number[] {
  const script = [
    `$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId;`,
    `$q = [System.Collections.Generic.Queue[int]]::new();`,
    `$q.Enqueue(${rootPid});`,
    `$seen = [System.Collections.Generic.HashSet[int]]::new();`,
    `$out = [System.Collections.Generic.List[int]]::new();`,
    `while ($q.Count -gt 0) {`,
    `  $p = $q.Dequeue();`,
    `  foreach ($row in $all) {`,
    `    if ($row.ParentProcessId -eq $p -and $seen.Add([int]$row.ProcessId)) {`,
    `      $out.Add([int]$row.ProcessId);`,
    `      $q.Enqueue([int]$row.ProcessId)`,
    `    }`,
    `  }`,
    `};`,
    `$out -join ","`,
  ].join(' ');
  try {
    const res = childProcess.spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'utf8', timeout: 6000 },
    );
    if (res.error || res.status !== 0 || !res.stdout) return [];
    return res.stdout
      .trim()
      .split(',')
      .map(s => Number.parseInt(s.trim(), 10))
      .filter(n => Number.isInteger(n) && n > 0 && n !== rootPid);
  } catch {
    return [];
  }
}

function listDescendantPidsPosix(rootPid: number): number[] {
  try {
    const res = childProcess.spawnSync('ps', ['-eo', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.error || res.status !== 0 || !res.stdout) return [];
    const byParent = new Map<number, number[]>();
    for (const line of res.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      const ppid = Number.parseInt(m[2], 10);
      if (!byParent.has(ppid)) byParent.set(ppid, []);
      byParent.get(ppid)!.push(pid);
    }
    const queue = [rootPid];
    const seen = new Set<number>([rootPid]);
    const descendants: number[] = [];
    while (queue.length > 0) {
      const p = queue.shift()!;
      for (const child of byParent.get(p) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          descendants.push(child);
          queue.push(child);
        }
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

function interruptDescendants(rootPid: number): number {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return 0;
  if (process.platform === 'win32') {
    const descendants = listDescendantPidsWin32(rootPid);
    for (const pid of descendants.reverse()) {
      killProcessTree(pid);
    }
    return descendants.length;
  }
  const descendants = listDescendantPidsPosix(rootPid);
  for (const pid of descendants.reverse()) {
    try {
      process.kill(pid, 'SIGINT');
    } catch {
      // already exited
    }
  }
  return descendants.length;
}

// ---------------------------------------------------------------------------
// Internal session state
// ---------------------------------------------------------------------------

interface ActiveCommandState {
  token: string;
  command: string;
  startedAt: number;
  startOffset: number;
  onComplete: (exitCode: number | null) => void;
}

interface ManagedTerminalSession {
  id: string;
  name: string;
  shell: ResolvedShell;
  shellExe: string;
  shellArgs: string[];
  cwd: string;
  envExtra?: Record<string, string>;
  envOverrides?: Record<string, string>;
  proc: childProcess.ChildProcessByStdio<
    import('node:stream').Writable,
    import('node:stream').Readable,
    import('node:stream').Readable
  >;
  buffer: TerminalRingBuffer;
  status: 'running' | 'exited';
  exitCode: number | null;
  lastCommand: string | null;
  recentCommands: TerminalCommandEntry[];
  createdAt: number;
  lastActivityAt: number;
  activeCommand: ActiveCommandState | null;
  sentinelHoldback: string;
  holdbackTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<() => void>;
  closedByUser: boolean;
  dirtyInputLine: boolean;
}

// ---------------------------------------------------------------------------
// TerminalSessionManager
// ---------------------------------------------------------------------------

export class TerminalSessionManager {
  private readonly maxTerminals: number;
  private readonly maxBufferBytes: number;
  private readonly redactFn: (text: string) => { text: string; count: number };
  private readonly onRedacted?: (n: number) => void;
  private readonly onTerminalOpen?: TerminalManagerOptions['onTerminalOpen'];
  private readonly onTerminalOutput?: TerminalManagerOptions['onTerminalOutput'];
  private readonly onTerminalExit?: TerminalManagerOptions['onTerminalExit'];

  private readonly sessions = new Map<string, ManagedTerminalSession>();
  private seq = 0;
  private disposed = false;

  constructor(opts?: TerminalManagerOptions) {
    this.maxTerminals = Math.max(1, Math.min(32, Math.floor(opts?.maxTerminals ?? 8)));
    this.maxBufferBytes = Math.max(MIN_BUFFER_BYTES, Math.floor(opts?.maxBufferBytes ?? DEFAULT_TERMINAL_BUFFER_BYTES));
    this.redactFn = opts?.redactFn ?? (text => redactSecrets(text));
    this.onRedacted = opts?.onRedacted;
    this.onTerminalOpen = opts?.onTerminalOpen;
    this.onTerminalOutput = opts?.onTerminalOutput;
    this.onTerminalExit = opts?.onTerminalExit;
  }

  open(params: { name?: string; cwd: string; shell?: TerminalShellKind; env?: Record<string, string> }): TerminalInfo {
    if (this.disposed) {
      throw new HubHttpError(503, 'TerminalSessionManager is disposed', 'manager_disposed');
    }

    const runningCount = this.countRunning();
    if (runningCount >= this.maxTerminals) {
      throw new HubHttpError(
        429,
        `Maximum open running terminals reached (${this.maxTerminals}). Close an existing terminal first.`,
        'max_terminals_reached',
      );
    }

    if (!params || typeof params.cwd !== 'string' || params.cwd.trim().length === 0) {
      throw new HubHttpError(400, 'cwd must be a non-empty directory path', 'invalid_cwd');
    }
    validateRawPathHygiene(params.cwd);
    const resolvedInputCwd = path.resolve(params.cwd);
    let cwdStat: fs.Stats;
    try {
      cwdStat = fs.statSync(resolvedInputCwd);
    } catch {
      throw new HubHttpError(400, `Terminal cwd does not exist: "${resolvedInputCwd}"`, 'invalid_cwd');
    }
    if (!cwdStat.isDirectory()) {
      throw new HubHttpError(400, `Terminal cwd is not a directory: "${resolvedInputCwd}"`, 'invalid_cwd');
    }
    const resolvedCwd = canonicalizeDirPath(resolvedInputCwd);

    const resolvedShell = resolveShellExecutable(params.shell ?? 'auto');
    const id = `term-${++this.seq}-${crypto.randomBytes(2).toString('hex')}`;
    const name =
      typeof params.name === 'string' && params.name.trim().length > 0
        ? params.name.trim().slice(0, 80)
        : `${resolvedShell.shell} (${path.basename(resolvedCwd) || resolvedCwd})`;

    const env = { ...buildSafeSubprocessEnv(params.env), ...(resolvedShell.envOverrides ?? {}) };
    const proc = this.spawnShellProcess(resolvedShell.exe, resolvedShell.args, resolvedCwd, env);
    this.initPosixShellTrap(resolvedShell.shell, proc);
    const now = Date.now();

    const session: ManagedTerminalSession = {
      id,
      name,
      shell: resolvedShell.shell,
      shellExe: resolvedShell.exe,
      shellArgs: resolvedShell.args,
      cwd: resolvedCwd,
      envExtra: params.env,
      envOverrides: resolvedShell.envOverrides,
      proc,
      buffer: new TerminalRingBuffer(this.maxBufferBytes),
      status: 'running',
      exitCode: null,
      lastCommand: null,
      recentCommands: [],
      createdAt: now,
      lastActivityAt: now,
      activeCommand: null,
      sentinelHoldback: '',
      holdbackTimer: null,
      listeners: new Set(),
      closedByUser: false,
      dirtyInputLine: false,
    };

    this.sessions.set(id, session);
    this.pruneOldExited();
    this.attachProcessListeners(session, proc);

    const info = this.toInfo(session);
    if (this.onTerminalOpen) {
      try {
        this.onTerminalOpen(
          info,
          (data: string) => this.handleMirrorStdin(session, data),
          () => this.close(id).then(() => undefined),
        );
      } catch {
        // do not abort terminal open if mirror callback throws
      }
    }
    return info;
  }

  list(): TerminalInfo[] {
    return Array.from(this.sessions.values()).map(s => this.toInfo(s));
  }

  has(terminalId: string): boolean {
    return this.sessions.has(terminalId);
  }

  get(terminalId: string): TerminalInfo | null {
    const s = this.sessions.get(terminalId);
    return s ? this.toInfo(s) : null;
  }

  async run(
    terminalId: string,
    command: string,
    opts?: { waitMs?: number; waitForPattern?: string; idleMs?: number },
  ): Promise<TerminalRunResult> {
    const session = this.requireSession(terminalId);
    if (session.status !== 'running' || !session.proc.stdin.writable) {
      throw new HubHttpError(409, `Terminal ${terminalId} is not running`, 'terminal_exited');
    }
    if (session.activeCommand !== null) {
      throw new HubHttpError(
        409,
        `Terminal ${terminalId} is already executing a command; use readOutput, sendInput, or open another terminal.`,
        'terminal_busy',
      );
    }
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new HubHttpError(400, 'command must be a non-empty string', 'invalid_command');
    }
    if (command.includes('\0')) {
      throw new HubHttpError(400, 'Forbidden NUL byte in command', 'invalid_command');
    }

    const patternRe = opts?.waitForPattern !== undefined ? compileSafeRegExp(opts.waitForPattern) : null;
    const waitMs =
      typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs)
        ? Math.max(MIN_RUN_WAIT_MS, Math.min(MAX_RUN_WAIT_MS, Math.floor(opts.waitMs)))
        : DEFAULT_RUN_WAIT_MS;
    const idleMs =
      typeof opts?.idleMs === 'number' && Number.isFinite(opts.idleMs) && opts.idleMs > 0
        ? Math.max(50, Math.min(MAX_RUN_WAIT_MS, Math.floor(opts.idleMs)))
        : null;

    const startWall = Date.now();
    const startOffset = session.buffer.getOffset();
    const token = crypto.randomBytes(6).toString('hex');
    const redactedCmd = this.redactText(command.trim());

    session.lastCommand = redactedCmd;
    session.lastActivityAt = startWall;
    const cmdEntry: TerminalCommandEntry = {
      command: redactedCmd,
      exitCode: null,
      startedAt: startWall,
      endedAt: null,
    };
    session.recentCommands.push(cmdEntry);
    if (session.recentCommands.length > MAX_RECENT_COMMANDS) {
      session.recentCommands.splice(0, session.recentCommands.length - MAX_RECENT_COMMANDS);
    }

    let completedExitCode: number | null = null;
    let isCompleted = false;

    const completionPromise = new Promise<void>(resolve => {
      session.activeCommand = {
        token,
        command: redactedCmd,
        startedAt: startWall,
        startOffset,
        onComplete: exitCode => {
          isCompleted = true;
          completedExitCode = exitCode;
          cmdEntry.exitCode = exitCode;
          cmdEntry.endedAt = Date.now();
          resolve();
        },
      };
    });

    const prefix = session.dirtyInputLine ? (session.shell === 'cmd' ? '\r\n' : '\n') : '';
    session.dirtyInputLine = false;
    const wrapped = prefix + buildWrappedCommand(session.shell, command, token);
    session.proc.stdin.write(wrapped, 'utf8');

    const outcome = await this.waitForRunOutcome(session, {
      startOffset,
      waitMs,
      idleMs,
      patternRe,
      completionPromise,
      isAlreadyCompleted: () => isCompleted,
    });

    const readRes = session.buffer.read({ sinceOffset: startOffset, rawAnsi: false });
    const safeOutput = this.redactText(readRes.text);
    const matchedPattern = patternRe ? patternRe.test(safeOutput) : undefined;

    return {
      ok: true,
      terminalId,
      kind: 'managed',
      command: redactedCmd,
      completed: isCompleted,
      exitCode: isCompleted ? completedExitCode : null,
      output: safeOutput,
      ...(matchedPattern !== undefined ? { matchedPattern } : {}),
      nextOffset: readRes.nextOffset,
      truncated: readRes.truncated || outcome.truncated,
      durationMs: Math.max(0, Date.now() - startWall),
    };
  }

  async sendInput(
    terminalId: string,
    opts: { text?: string; appendNewline?: boolean; signal?: TerminalSignalKind; waitMs?: number },
  ): Promise<{
    ok: boolean;
    terminalId: string;
    sent: string;
    output: string;
    nextOffset: number;
    status: 'running' | 'exited';
  }> {
    const session = this.requireSession(terminalId);
    if (session.status !== 'running' || !session.proc.stdin.writable) {
      throw new HubHttpError(409, `Terminal ${terminalId} is not running`, 'terminal_exited');
    }

    const hasText = opts?.text !== undefined;
    const hasSignal = opts?.signal !== undefined;
    if (!hasText && !hasSignal) {
      throw new HubHttpError(400, 'Either text or signal must be provided', 'invalid_input');
    }
    if (hasText) {
      if (typeof opts.text !== 'string') {
        throw new HubHttpError(400, 'text must be a string', 'invalid_input');
      }
      if (opts.text.length > 65_536) {
        throw new HubHttpError(400, 'text exceeds maximum length of 65536 chars', 'invalid_input');
      }
      if (opts.text.includes('\0')) {
        throw new HubHttpError(400, 'Forbidden NUL byte in input text', 'invalid_input');
      }
    }

    const nl = session.shell === 'cmd' ? '\r\n' : '\n';
    let payload = '';
    const sentParts: string[] = [];

    if (hasText) {
      const appendNl = hasSignal ? opts.appendNewline === true : opts.appendNewline !== false;
      payload += opts.text! + (appendNl ? nl : '');
      sentParts.push(this.redactText(opts.text!));
    }

    if (hasSignal) {
      switch (opts.signal) {
        case 'enter':
          payload += nl;
          sentParts.push('enter');
          break;
        case 'escape':
          payload += '\x1b';
          sentParts.push('escape');
          break;
        case 'ctrl+d':
          payload += '\x04';
          sentParts.push('ctrl+d');
          break;
        case 'ctrl+c':
          payload += '\x03';
          sentParts.push('ctrl+c');
          break;
        default:
          throw new HubHttpError(
            400,
            `Unsupported signal "${String(opts.signal)}". Expected ctrl+c, ctrl+d, enter, or escape.`,
            'invalid_signal',
          );
      }
    }

    const startOffset = session.buffer.getOffset();
    session.lastActivityAt = Date.now();
    if (payload.length > 0 && session.proc.stdin.writable) {
      session.dirtyInputLine = !payload.endsWith('\n') && !payload.endsWith('\r');
      session.proc.stdin.write(payload, 'utf8');
    }

    if (opts.signal === 'ctrl+c') {
      this.sendPosixSigintToGroup(session);
      await this.handleCtrlCInterrupt(session);
    }

    const waitMs =
      typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs)
        ? Math.max(0, Math.min(MAX_SEND_WAIT_MS, Math.floor(opts.waitMs)))
        : DEFAULT_SEND_WAIT_MS;

    if (waitMs > 0 && session.status === 'running') {
      await this.waitForOutputOrSettle(session, startOffset, waitMs);
    }

    const readRes = session.buffer.read({ sinceOffset: startOffset, rawAnsi: false });
    return {
      ok: true,
      terminalId,
      sent: sentParts.join(' + '),
      output: this.redactText(readRes.text),
      nextOffset: readRes.nextOffset,
      status: session.status,
    };
  }

  async readOutput(
    terminalId: string,
    opts?: {
      sinceOffset?: number;
      lastLines?: number;
      waitMs?: number;
      waitForPattern?: string;
      rawAnsi?: boolean;
    },
  ): Promise<TerminalReadResult> {
    const session = this.requireSession(terminalId);
    const patternRe = opts?.waitForPattern !== undefined ? compileSafeRegExp(opts.waitForPattern) : null;
    const waitMs =
      typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs)
        ? Math.max(0, Math.min(MAX_READ_WAIT_MS, Math.floor(opts.waitMs)))
        : DEFAULT_READ_WAIT_MS;

    if (waitMs > 0 && session.status === 'running') {
      await this.waitForReadCondition(session, {
        sinceOffset: opts?.sinceOffset,
        waitMs,
        patternRe,
      });
    }

    const readRes = session.buffer.read({
      sinceOffset: opts?.sinceOffset,
      lastLines: opts?.lastLines,
      rawAnsi: opts?.rawAnsi,
    });
    const output = this.redactText(readRes.text);
    const matchedPattern = patternRe
      ? patternRe.test(opts?.rawAnsi ? stripAnsi(output) : output)
      : undefined;

    return {
      ok: true,
      terminalId,
      kind: 'managed',
      status: session.status,
      exitCode: session.exitCode,
      output,
      startOffset: readRes.startOffset,
      nextOffset: readRes.nextOffset,
      truncated: readRes.truncated,
      ...(matchedPattern !== undefined ? { matchedPattern } : {}),
      recentCommands: session.recentCommands.map(c => ({ ...c })),
    };
  }

  async close(terminalId: string): Promise<{ ok: boolean; terminalId: string; closed: boolean }> {
    const session = this.requireSession(terminalId);
    if (session.status === 'exited') {
      return { ok: true, terminalId, closed: false };
    }

    session.closedByUser = true;
    this.clearHoldbackTimer(session);

    const proc = session.proc;
    const pid = proc.pid;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }

    if (typeof pid === 'number' && pid > 0) {
      killProcessTree(pid);
    } else {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }

    // Wait briefly for close event so status/exitCode settle cleanly.
    await new Promise<void>(resolve => {
      if (session.status === 'exited') {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        session.listeners.delete(onEvent);
        if (session.status !== 'exited') {
          this.finalizeExit(session, proc, session.exitCode);
        }
        resolve();
      }, 1500);
      const onEvent = (): void => {
        if (session.status === 'exited') {
          clearTimeout(timer);
          session.listeners.delete(onEvent);
          resolve();
        }
      };
      session.listeners.add(onEvent);
    });

    return { ok: true, terminalId, closed: true };
  }

  getSummary(): {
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
  } {
    const items = Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      kind: 'managed' as const,
      name: s.name,
      shell: s.shell,
      cwd: s.cwd,
      status: s.status,
      lastCommand: s.lastCommand,
      bufferedBytes: s.buffer.getBufferedBytes(),
    }));
    const running = items.filter(i => i.status === 'running').length;
    return {
      managed: items.length,
      running,
      total: items.length,
      items,
    };
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const runningIds = Array.from(this.sessions.values())
      .filter(s => s.status === 'running')
      .map(s => s.id);
    await Promise.allSettled(runningIds.map(id => this.close(id)));
    for (const session of this.sessions.values()) {
      this.clearHoldbackTimer(session);
      session.listeners.clear();
    }
    this.sessions.clear();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private requireSession(terminalId: string): ManagedTerminalSession {
    const session = this.sessions.get(terminalId);
    if (!session) {
      throw new HubHttpError(404, `Unknown terminalId: ${String(terminalId)}`, 'terminal_not_found');
    }
    return session;
  }

  private countRunning(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'running') n++;
    }
    return n;
  }

  private pruneOldExited(): void {
    const maxRetained = this.maxTerminals * 2;
    if (this.sessions.size <= maxRetained) return;
    for (const [id, s] of this.sessions) {
      if (this.sessions.size <= maxRetained) break;
      if (s.status === 'exited') this.sessions.delete(id);
    }
  }

  private toInfo(s: ManagedTerminalSession): TerminalInfo {
    return {
      id: s.id,
      kind: 'managed',
      name: s.name,
      shell: s.shell,
      cwd: s.cwd,
      pid: s.status === 'running' ? (s.proc.pid ?? null) : null,
      status: s.status,
      exitCode: s.exitCode,
      lastCommand: s.lastCommand,
      bufferedBytes: s.buffer.getBufferedBytes(),
      nextOffset: s.buffer.getOffset(),
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      recentCommands: s.recentCommands.map(c => ({ ...c })),
    };
  }

  private redactText(text: string): string {
    if (!text) return text;
    const r = this.redactFn(text);
    if (r.count > 0 && this.onRedacted) {
      try {
        this.onRedacted(r.count);
      } catch {
        // ignore observer errors
      }
    }
    return r.text;
  }

  private spawnShellProcess(
    exe: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): childProcess.ChildProcessByStdio<
    import('node:stream').Writable,
    import('node:stream').Readable,
    import('node:stream').Readable
  > {
    return childProcess.spawn(exe, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: false,
    });
  }

  private attachProcessListeners(
    session: ManagedTerminalSession,
    proc: ManagedTerminalSession['proc'],
  ): void {
    proc.stdout.on('data', (chunk: Buffer | string) => {
      if (session.proc !== proc) return;
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.handleStdoutChunk(session, str);
    });

    proc.stderr.on('data', (chunk: Buffer | string) => {
      if (session.proc !== proc) return;
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.appendOutput(session, str);
    });

    proc.on('error', err => {
      if (session.proc !== proc) return;
      this.appendOutput(session, `\n[terminal spawn error: ${err.message}]\n`);
      this.finalizeExit(session, proc, 1);
    });

    proc.on('close', code => {
      if (session.proc !== proc) return;
      this.finalizeExit(session, proc, code);
    });
  }

  private finalizeExit(
    session: ManagedTerminalSession,
    proc: ManagedTerminalSession['proc'],
    code: number | null,
  ): void {
    if (session.proc !== proc || session.status === 'exited') return;
    this.clearHoldbackTimer(session);
    if (session.sentinelHoldback.length > 0) {
      const rem = session.sentinelHoldback;
      session.sentinelHoldback = '';
      this.appendOutput(session, rem);
    }

    session.status = 'exited';
    session.exitCode = code;
    session.lastActivityAt = Date.now();

    if (session.activeCommand) {
      const active = session.activeCommand;
      session.activeCommand = null;
      active.onComplete(code);
    }

    this.notifyListeners(session);
    if (this.onTerminalExit) {
      try {
        this.onTerminalExit(session.id, code);
      } catch {
        // ignore observer errors
      }
    }
  }

  private handleStdoutChunk(session: ManagedTerminalSession, chunk: string): void {
    this.clearHoldbackTimer(session);
    const active = session.activeCommand;
    if (!active) {
      const text = session.sentinelHoldback + chunk;
      session.sentinelHoldback = '';
      this.appendOutput(session, text);
      return;
    }

    let combined = session.sentinelHoldback + chunk;
    session.sentinelHoldback = '';

    const marker = `__GE_DONE_${active.token}__:`;
    const idx = combined.indexOf(marker);
    if (idx !== -1) {
      const afterMarker = combined.slice(idx + marker.length);
      const nlMatch = /^(-?\d+)(?:\|([^\r\n]*))?(?:\r?\n|$)/.exec(afterMarker);
      if (nlMatch) {
        let before = combined.slice(0, idx);
        if (session.shell === 'cmd') {
          before = before.replace(/(?:^|\r?\n)[A-Za-z]:\\[^>\r\n]*>\s*$/, '');
        }
        if (before.length > 0) {
          this.appendOutput(session, before);
        }

        const parsedExit = Number.parseInt(nlMatch[1], 10);
        const rawCwdField = nlMatch[2];
        if (rawCwdField && rawCwdField.length > 0) {
          this.tryUpdateCwd(session, rawCwdField);
        }

        let rest = afterMarker.slice(nlMatch[0].length);
        if (session.shell === 'cmd') {
          rest = rest.replace(/^[A-Za-z]:\\[^>\r\n]*>\s*/, '');
        }

        session.activeCommand = null;
        if (rest.length > 0) {
          this.appendOutput(session, rest);
        }
        active.onComplete(Number.isFinite(parsedExit) ? parsedExit : 0);
        return;
      }

      // Marker seen, awaiting trailing digits / newline.
      if (afterMarker.length < MAX_SENTINEL_HOLDBACK) {
        const before = combined.slice(0, idx);
        if (before.length > 0) this.appendOutput(session, before);
        session.sentinelHoldback = combined.slice(idx);
        return;
      }
    }

    // Hold back only if the tail matches a partial prefix of `marker` (`__GE_DONE_<tok>__:`).
    const maxCheck = Math.min(marker.length - 1, combined.length);
    let holdLen = 0;
    for (let len = maxCheck; len >= 1; len--) {
      if (marker.startsWith(combined.slice(-len))) {
        holdLen = len;
        break;
      }
    }

    if (holdLen > 0) {
      const emit = combined.slice(0, combined.length - holdLen);
      session.sentinelHoldback = combined.slice(combined.length - holdLen);
      if (emit.length > 0) this.appendOutput(session, emit);
      session.holdbackTimer = setTimeout(() => {
        session.holdbackTimer = null;
        if (session.sentinelHoldback.length > 0) {
          const flush = session.sentinelHoldback;
          session.sentinelHoldback = '';
          this.appendOutput(session, flush);
        }
      }, 60);
      return;
    }

    this.appendOutput(session, combined);
  }

  private tryUpdateCwd(session: ManagedTerminalSession, rawField: string): void {
    try {
      let candidate = rawField.trim();
      if (session.shell === 'powershell') {
        candidate = Buffer.from(candidate, 'base64').toString('utf8').trim();
      } else if ((session.shell === 'bash' || session.shell === 'sh' || session.shell === 'zsh') && process.platform === 'win32') {
        const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(candidate);
        if (m) {
          candidate = `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
        }
      }
      if (candidate.length > 0 && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        session.cwd = canonicalizeDirPath(candidate);
      }
    } catch {
      // keep previous cwd
    }
  }

  private clearHoldbackTimer(session: ManagedTerminalSession): void {
    if (session.holdbackTimer !== null) {
      clearTimeout(session.holdbackTimer);
      session.holdbackTimer = null;
    }
  }

  private appendOutput(session: ManagedTerminalSession, rawChunk: string): void {
    if (!rawChunk) return;
    session.buffer.append(rawChunk);
    session.lastActivityAt = Date.now();
    if (this.onTerminalOutput) {
      try {
        this.onTerminalOutput(session.id, rawChunk);
      } catch {
        // ignore observer errors
      }
    }
    this.notifyListeners(session);
  }

  private notifyListeners(session: ManagedTerminalSession): void {
    for (const fn of Array.from(session.listeners)) {
      fn();
    }
  }

  private handleMirrorStdin(session: ManagedTerminalSession, data: string): void {
    if (session.status !== 'running' || !session.proc.stdin.writable || typeof data !== 'string') return;
    if (data.includes('\x03')) {
      try {
        session.proc.stdin.write(data, 'utf8');
      } catch {
        // ignore
      }
      this.sendPosixSigintToGroup(session);
      void this.handleCtrlCInterrupt(session);
      return;
    }
    const normalized =
      session.shell === 'cmd'
        ? data.replace(/\r?\n/g, '\r\n').replace(/\r(?!\n)/g, '\r\n')
        : data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    try {
      session.proc.stdin.write(normalized, 'utf8');
    } catch {
      // ignore closed pipe
    }
  }

  private initPosixShellTrap(shell: ResolvedShell, proc: ManagedTerminalSession['proc']): void {
    if (process.platform === 'win32') return;
    if (shell !== 'zsh' && shell !== 'bash' && shell !== 'sh') return;
    if (!proc.stdin.writable) return;
    try {
      // Trap SIGINT in the parent shell so process.kill(-pid, 'SIGINT') interrupts
      // foreground children (which reset caught handlers to SIG_DFL on exec) while
      // keeping the persistent shell alive.
      proc.stdin.write("trap ':' INT\n", 'utf8');
    } catch {
      // ignore closed pipe
    }
  }

  private sendPosixSigintToGroup(session: ManagedTerminalSession): void {
    if (process.platform === 'win32') return;
    const pid = session.proc.pid;
    if (typeof pid !== 'number' || pid <= 0) return;
    try {
      process.kill(-pid, 'SIGINT');
    } catch {
      // ESRCH / EPERM: process group already exited
    }
  }

  private async handleCtrlCInterrupt(session: ManagedTerminalSession): Promise<void> {
    if (session.activeCommand === null) return;

    // Allow \x03 100ms to interrupt naturally before killing descendant processes.
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    if (session.activeCommand === null || session.status !== 'running') return;

    const pid = session.proc.pid;
    if (typeof pid === 'number' && pid > 0) {
      const killedCount = interruptDescendants(pid);
      if (killedCount > 0) {
        // Give the shell up to 600ms to emit the sentinel after children terminate.
        await new Promise<void>(resolve => {
          if (session.activeCommand === null || session.status !== 'running') {
            resolve();
            return;
          }
          const t = setTimeout(() => {
            session.listeners.delete(check);
            resolve();
          }, 600);
          const check = (): void => {
            if (session.activeCommand === null || session.status !== 'running') {
              clearTimeout(t);
              session.listeners.delete(check);
              resolve();
            }
          };
          session.listeners.add(check);
        });
      }
    }

    // If a shell-internal loop (no child processes) is still wedged, recycle the shell cleanly.
    if (session.activeCommand !== null && session.status === 'running') {
      const oldProc = session.proc;
      const oldPid = oldProc.pid;
      const active = session.activeCommand;
      session.activeCommand = null;
      this.clearHoldbackTimer(session);
      session.sentinelHoldback = '';
      if (typeof oldPid === 'number' && oldPid > 0) killProcessTree(oldPid);

      const env = { ...buildSafeSubprocessEnv(session.envExtra), ...(session.envOverrides ?? {}) };
      const freshProc = this.spawnShellProcess(session.shellExe, session.shellArgs, session.cwd, env);
      this.initPosixShellTrap(session.shell, freshProc);
      session.proc = freshProc;
      this.attachProcessListeners(session, freshProc);
      this.appendOutput(session, '\n^C [interrupted]\n');
      active.onComplete(130);
    }
  }

  private waitForRunOutcome(
    session: ManagedTerminalSession,
    opts: {
      startOffset: number;
      waitMs: number;
      idleMs: number | null;
      patternRe: RegExp | null;
      completionPromise: Promise<void>;
      isAlreadyCompleted: () => boolean;
    },
  ): Promise<{ truncated: boolean }> {
    return new Promise(resolve => {
      if (opts.isAlreadyCompleted() || session.status === 'exited') {
        resolve({ truncated: false });
        return;
      }

      let settled = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (truncated: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        if (idleTimer !== null) clearTimeout(idleTimer);
        session.listeners.delete(onEvent);
        resolve({ truncated });
      };

      const armIdle = (): void => {
        if (opts.idleMs === null) return;
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (session.buffer.getOffset() > opts.startOffset) {
          idleTimer = setTimeout(() => finish(false), opts.idleMs);
        }
      };

      const checkPattern = (): boolean => {
        if (!opts.patternRe) return false;
        const snap = session.buffer.read({ sinceOffset: opts.startOffset, rawAnsi: false });
        return opts.patternRe.test(this.redactText(snap.text));
      };

      const onEvent = (): void => {
        if (opts.isAlreadyCompleted() || session.status === 'exited') {
          finish(false);
          return;
        }
        if (checkPattern()) {
          finish(false);
          return;
        }
        armIdle();
      };

      const overallTimer = setTimeout(() => finish(false), opts.waitMs);
      session.listeners.add(onEvent);
      void opts.completionPromise.then(() => finish(false));
      armIdle();
    });
  }

  private waitForOutputOrSettle(
    session: ManagedTerminalSession,
    startOffset: number,
    waitMs: number,
  ): Promise<void> {
    return new Promise(resolve => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(overall);
        if (settleTimer !== null) clearTimeout(settleTimer);
        session.listeners.delete(onEvent);
        resolve();
      };
      const settleMs = Math.min(150, Math.max(40, Math.floor(waitMs / 2)));
      const onEvent = (): void => {
        if (session.status === 'exited' || session.activeCommand === null) {
          done();
          return;
        }
        if (session.buffer.getOffset() > startOffset) {
          if (settleTimer !== null) clearTimeout(settleTimer);
          settleTimer = setTimeout(done, settleMs);
        }
      };
      const overall = setTimeout(done, waitMs);
      session.listeners.add(onEvent);
    });
  }

  private waitForReadCondition(
    session: ManagedTerminalSession,
    opts: { sinceOffset?: number; waitMs: number; patternRe: RegExp | null },
  ): Promise<void> {
    const baseOffset =
      typeof opts.sinceOffset === 'number' && Number.isFinite(opts.sinceOffset)
        ? Math.max(0, Math.floor(opts.sinceOffset))
        : 0;

    const isSatisfied = (): boolean => {
      if (session.status === 'exited') return true;
      if (opts.patternRe) {
        const snap = session.buffer.read({ sinceOffset: opts.sinceOffset, rawAnsi: false });
        return opts.patternRe.test(this.redactText(snap.text));
      }
      return session.buffer.getOffset() > baseOffset;
    };

    if (isSatisfied()) return Promise.resolve();

    return new Promise(resolve => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.listeners.delete(onEvent);
        resolve();
      };
      const onEvent = (): void => {
        if (isSatisfied()) finish();
      };
      const timer = setTimeout(finish, opts.waitMs);
      session.listeners.add(onEvent);
    });
  }
}
