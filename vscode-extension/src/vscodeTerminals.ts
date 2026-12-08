import * as vscode from 'vscode';
import {
  TerminalRingBuffer,
  stripAnsi,
  type TerminalInfo,
  type TerminalReadResult,
  type TerminalRunResult,
  type TerminalSignalKind,
} from './hubTerminals';
import { redactSecrets } from './hubSecurity';

const DEFAULT_BUFFER_BYTES = 131_072;
const MAX_PENDING_MIRROR_BYTES = 65_536;
const MAX_RECENT_COMMANDS = 20;
const MAX_PATTERN_LENGTH = 256;
const PID_RESOLVE_TIMEOUT_MS = 250;
const EXECUTION_END_FLUSH_MS = 30;
const MIN_RUN_WAIT_MS = 100;
const MAX_RUN_WAIT_MS = 30_000;
const DEFAULT_RUN_WAIT_MS = 8_000;
const MAX_SEND_WAIT_MS = 15_000;
const DEFAULT_SEND_WAIT_MS = 200;

/**
 * Lightweight local interfaces for VS Code 1.93+ Terminal Shell Integration APIs
 * so this module compiles strictly under `@types/vscode ^1.85.0` while feature-detecting
 * the live APIs at runtime.
 */
interface VsCodeShellExecution {
  readonly commandLine?: { readonly value?: string; readonly confidence?: number };
  readonly cwd?: vscode.Uri;
  read(): AsyncIterable<string>;
}

interface VsCodeShellIntegration {
  readonly cwd: vscode.Uri | undefined;
  executeCommand(commandLine: string): VsCodeShellExecution;
  executeCommand(executable: string, args: string[]): VsCodeShellExecution;
}

function getShellIntegration(terminal: vscode.Terminal): VsCodeShellIntegration | undefined {
  return (terminal as unknown as { shellIntegration?: VsCodeShellIntegration }).shellIntegration;
}

interface ShellExecutionStartEvent {
  readonly terminal: vscode.Terminal;
  readonly execution: VsCodeShellExecution;
  readonly shellIntegration?: VsCodeShellIntegration;
}

interface ShellExecutionEndEvent {
  readonly terminal: vscode.Terminal;
  readonly execution: VsCodeShellExecution;
  readonly exitCode: number | undefined;
  readonly shellIntegration?: VsCodeShellIntegration;
}

interface ShellIntegrationChangeEvent {
  readonly terminal: vscode.Terminal;
  readonly shellIntegration?: VsCodeShellIntegration;
}

interface WindowWithShellIntegration {
  onDidStartTerminalShellExecution?: (
    listener: (e: ShellExecutionStartEvent) => void,
  ) => vscode.Disposable;
  onDidEndTerminalShellExecution?: (
    listener: (e: ShellExecutionEndEvent) => void,
  ) => vscode.Disposable;
  onDidChangeTerminalShellIntegration?: (
    listener: (e: ShellIntegrationChangeEvent) => void,
  ) => vscode.Disposable;
}

export class VsCodeTerminalError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'VsCodeTerminalError';
    this.statusCode = statusCode;
  }
}

export interface VsCodeTerminalBridgeOptions {
  maxBufferBytes?: number;
  redactFn?: (text: string) => { text: string; count: number };
  onRedacted?: (count: number) => void;
  onChange?: () => void;
  log?: (msg: string) => void;
}

export interface VsCodeRunTerminalResult extends TerminalRunResult {
  shellIntegrationUnavailable?: boolean;
}

export interface VsCodeSendTerminalResult {
  ok: boolean;
  terminalId: string;
  sent: string;
  output: string;
  nextOffset: number;
  status: 'running' | 'exited';
}

interface CommandHistoryEntry {
  command: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

interface UserTerminalEntry {
  id: string;
  terminal: vscode.Terminal;
  buffer: TerminalRingBuffer;
  createdAt: number;
  lastActivityAt: number;
  lastCommand: string | null;
  recentCommands: CommandHistoryEntry[];
  activeExecutions: Map<VsCodeShellExecution, CommandHistoryEntry>;
  outputListeners: Set<(chunk: string) => void>;
  endListeners: Set<(ev: { execution: VsCodeShellExecution; exitCode: number | null }) => void>;
  closed: boolean;
  exitCode: number | null;
}

interface ManagedMirrorEntry {
  id: string;
  terminal: vscode.Terminal;
  writeEmitter: vscode.EventEmitter<string>;
  closeEmitter: vscode.EventEmitter<number | void>;
  opened: boolean;
  closedByHub: boolean;
  disposed: boolean;
  pendingChunks: string[];
  pendingBytes: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

const NESTED_QUANTIFIER_RE = /(?:[+*?}]|\{\d+,\d*\})[^()[\]]*\)[^()[\]]*(?:[+*?]|{\d+)/;

function compilePattern(pattern?: string): RegExp | null {
  if (pattern === undefined || pattern === '') return null;
  if (typeof pattern !== 'string') {
    throw new VsCodeTerminalError(400, 'waitForPattern must be a string');
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new VsCodeTerminalError(400, `waitForPattern exceeds ${MAX_PATTERN_LENGTH} characters`);
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    throw new VsCodeTerminalError(400, 'waitForPattern contains nested quantifiers (ReDoS risk)');
  }
  try {
    return new RegExp(pattern, 'm');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new VsCodeTerminalError(400, `Invalid waitForPattern RegExp: ${msg}`);
  }
}

function normalizeCrlfForPty(chunk: string): string {
  return chunk.replace(/\r?\n/g, '\r\n');
}

function extractTerminalCwd(terminal: vscode.Terminal): string {
  const siCwd = getShellIntegration(terminal)?.cwd;
  if (siCwd && typeof siCwd.fsPath === 'string' && siCwd.fsPath.length > 0) {
    return siCwd.fsPath;
  }
  const opts = terminal.creationOptions as vscode.TerminalOptions | undefined;
  if (opts && opts.cwd) {
    if (typeof opts.cwd === 'string') return opts.cwd;
    if (typeof opts.cwd.fsPath === 'string') return opts.cwd.fsPath;
  }
  return '';
}

function extractTerminalShell(terminal: vscode.Terminal): string {
  const opts = terminal.creationOptions as vscode.TerminalOptions | undefined;
  if (opts && typeof opts.shellPath === 'string' && opts.shellPath.trim().length > 0) {
    return opts.shellPath.trim();
  }
  return 'vscode';
}

async function resolveProcessIdBounded(terminal: vscode.Terminal): Promise<number | null> {
  try {
    const pid = await Promise.race<number | undefined>([
      Promise.resolve(terminal.processId),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), PID_RESOLVE_TIMEOUT_MS)),
    ]);
    return typeof pid === 'number' && Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Bridges VS Code's live integrated terminals and hosts Pseudoterminal mirrors for
 * Hub-managed interactive terminals so users can watch and type in them live inside VS Code.
 */
export class VsCodeTerminalBridge implements vscode.Disposable {
  private readonly maxBufferBytes: number;
  private readonly redactFn: (text: string) => { text: string; count: number };
  private readonly onRedacted?: (count: number) => void;
  private readonly onChange?: () => void;
  private readonly log?: (msg: string) => void;

  private nextUserSeq = 1;
  private readonly userEntries = new Map<string, UserTerminalEntry>();
  private readonly terminalToId = new WeakMap<vscode.Terminal, string>();
  private readonly managedTerminalSet = new WeakSet<vscode.Terminal>();
  private readonly pumpedExecutions = new WeakSet<VsCodeShellExecution>();
  private readonly completedExecutions = new WeakMap<VsCodeShellExecution, number | null>();
  private readonly managedMirrors = new Map<string, ManagedMirrorEntry>();
  private readonly disposables: vscode.Disposable[] = [];
  private creatingMirrorTerminal = false;
  private disposed = false;

  constructor(options: VsCodeTerminalBridgeOptions = {}) {
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_BUFFER_BYTES;
    this.redactFn = options.redactFn ?? (text => redactSecrets(text));
    this.onRedacted = options.onRedacted;
    this.onChange = options.onChange;
    this.log = options.log;

    // Seed all currently open VS Code user terminals
    for (const term of vscode.window.terminals) {
      this.trackUserTerminal(term);
    }

    this.disposables.push(
      vscode.window.onDidOpenTerminal(terminal => {
        if (this.disposed || this.creatingMirrorTerminal || this.managedTerminalSet.has(terminal)) {
          return;
        }
        this.trackUserTerminal(terminal);
        this.notifyChanged();
      }),
      vscode.window.onDidCloseTerminal(terminal => {
        if (this.disposed) return;
        this.handleTerminalClosed(terminal);
      }),
      vscode.window.onDidChangeActiveTerminal(() => {
        if (!this.disposed) this.notifyChanged();
      }),
    );

    // Safely attach VS Code 1.93+ Shell Integration listeners when available at runtime
    const winExt = vscode.window as unknown as WindowWithShellIntegration;
    if (typeof winExt.onDidChangeTerminalShellIntegration === 'function') {
      this.disposables.push(
        winExt.onDidChangeTerminalShellIntegration(event => {
          if (this.disposed || this.managedTerminalSet.has(event.terminal)) return;
          const entry = this.trackUserTerminal(event.terminal);
          if (entry) {
            entry.lastActivityAt = Date.now();
            this.notifyChanged();
          }
        }),
      );
    }

    if (typeof winExt.onDidStartTerminalShellExecution === 'function') {
      this.disposables.push(
        winExt.onDidStartTerminalShellExecution(event => {
          if (this.disposed || this.managedTerminalSet.has(event.terminal)) return;
          const entry = this.trackUserTerminal(event.terminal);
          if (!entry) return;
          this.handleShellExecutionStart(entry, event.execution);
        }),
      );
    }

    if (typeof winExt.onDidEndTerminalShellExecution === 'function') {
      this.disposables.push(
        winExt.onDidEndTerminalShellExecution(event => {
          if (this.disposed || this.managedTerminalSet.has(event.terminal)) return;
          const entry = this.getEntryByTerminal(event.terminal);
          if (!entry) return;
          this.handleShellExecutionEnd(entry, event.execution, event.exitCode);
        }),
      );
    }
  }

  getCounts(): { managedMirrors: number; vscodeTerminals: number } {
    this.syncOpenUserTerminals();
    return {
      managedMirrors: this.managedMirrors.size,
      vscodeTerminals: this.userEntries.size,
    };
  }

  // --- Managed Terminal Mirroring (Pseudoterminal inside VS Code Terminal Panel) ---

  attachManagedMirror(
    info: TerminalInfo,
    writeToStdin: (data: string) => void,
    closeManaged: () => Promise<void>,
  ): void {
    if (this.disposed) return;

    // Replace any stale mirror with the same ID
    const existing = this.managedMirrors.get(info.id);
    if (existing) {
      existing.closedByHub = true;
      this.cleanupMirrorEntry(existing, true);
    }

    const writeEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number | void>();

    const mirror: ManagedMirrorEntry = {
      id: info.id,
      terminal: null as unknown as vscode.Terminal,
      writeEmitter,
      closeEmitter,
      opened: false,
      closedByHub: false,
      disposed: false,
      pendingChunks: [],
      pendingBytes: 0,
    };

    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {
        if (mirror.disposed) return;
        mirror.opened = true;
        const header = `\x1b[90m[Gemini IDE Terminal: ${info.name} (${info.shell}) — ${info.cwd}]\x1b[0m\r\n`;
        writeEmitter.fire(header);
        if (mirror.pendingChunks.length > 0) {
          const queued = mirror.pendingChunks.splice(0);
          mirror.pendingBytes = 0;
          for (const chunk of queued) {
            writeEmitter.fire(chunk);
          }
        }
      },
      handleInput: (data: string) => {
        if (mirror.disposed || mirror.closedByHub) return;
        try {
          // Translate bare CR from xterm.js into CRLF on Windows so line-buffered shells run commands cleanly
          const forwarded = data === '\r' ? (process.platform === 'win32' ? '\r\n' : '\n') : data;
          writeToStdin(forwarded);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log?.(`Mirror handleInput error (${info.id}): ${msg}`);
        }
      },
      close: () => {
        const shouldCloseManaged = !mirror.closedByHub && !this.disposed;
        this.cleanupMirrorEntry(mirror, false);
        if (shouldCloseManaged) {
          void closeManaged().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.log?.(`Failed to close managed terminal ${info.id} after mirror closed: ${msg}`);
          });
        }
      },
    };

    this.creatingMirrorTerminal = true;
    try {
      const vsTerminal = vscode.window.createTerminal({ name: info.name, pty });
      this.managedTerminalSet.add(vsTerminal);
      mirror.terminal = vsTerminal;
      this.managedMirrors.set(info.id, mirror);
      // Show in VS Code Terminal panel without stealing editor focus
      vsTerminal.show(true);
    } finally {
      this.creatingMirrorTerminal = false;
    }

    this.notifyChanged();
  }

  writeToMirror(terminalId: string, rawChunk: string): void {
    if (this.disposed || !rawChunk) return;
    const mirror = this.managedMirrors.get(terminalId);
    if (!mirror || mirror.disposed) return;

    const formatted = normalizeCrlfForPty(rawChunk);
    if (mirror.opened) {
      mirror.writeEmitter.fire(formatted);
      return;
    }

    const byteLen = Buffer.byteLength(formatted, 'utf8');
    mirror.pendingChunks.push(formatted);
    mirror.pendingBytes += byteLen;
    while (mirror.pendingBytes > MAX_PENDING_MIRROR_BYTES && mirror.pendingChunks.length > 1) {
      const dropped = mirror.pendingChunks.shift()!;
      mirror.pendingBytes -= Buffer.byteLength(dropped, 'utf8');
    }
  }

  markManagedMirrorExited(terminalId: string, exitCode: number | null): void {
    const mirror = this.managedMirrors.get(terminalId);
    if (!mirror || mirror.disposed) return;
    mirror.closedByHub = true;

    const note = `\r\n\x1b[90m[Managed terminal exited (code: ${exitCode ?? 'null'})]\x1b[0m\r\n`;
    if (mirror.opened) {
      mirror.writeEmitter.fire(note);
    } else {
      mirror.pendingChunks.push(note);
    }
    this.notifyChanged();
  }

  // --- Operations on VS Code User Terminals (`vsc-term-*`) ---

  async listUserTerminals(): Promise<TerminalInfo[]> {
    this.syncOpenUserTerminals();
    const activeTerminal = vscode.window.activeTerminal;
    const entries = Array.from(this.userEntries.values());

    const results = await Promise.all(
      entries.map(async entry => {
        const pid = await resolveProcessIdBounded(entry.terminal);
        const exitCode = entry.closed ? (entry.exitCode ?? entry.terminal.exitStatus?.code ?? null) : null;
        const info: TerminalInfo = {
          id: entry.id,
          kind: 'vscode',
          name: entry.terminal.name,
          shell: extractTerminalShell(entry.terminal),
          cwd: extractTerminalCwd(entry.terminal),
          pid,
          status: entry.closed ? 'exited' : 'running',
          exitCode,
          active: activeTerminal === entry.terminal,
          hasShellIntegration: Boolean(getShellIntegration(entry.terminal)),
          lastCommand: entry.lastCommand,
          bufferedBytes: entry.buffer.getBufferedBytes(),
          nextOffset: entry.buffer.getOffset(),
          createdAt: entry.createdAt,
          lastActivityAt: entry.lastActivityAt,
          recentCommands: entry.recentCommands.slice(-MAX_RECENT_COMMANDS),
        };
        return info;
      }),
    );

    return results;
  }

  async runInUserTerminal(
    terminalId: string,
    command: string,
    opts: { waitMs?: number; waitForPattern?: string } = {},
  ): Promise<VsCodeRunTerminalResult> {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new VsCodeTerminalError(400, 'command must be a non-empty string');
    }

    const entry = this.requireUserEntry(terminalId);
    const waitMs = clampInt(opts.waitMs, DEFAULT_RUN_WAIT_MS, MIN_RUN_WAIT_MS, MAX_RUN_WAIT_MS);
    const pattern = compilePattern(opts.waitForPattern);
    const startAt = Date.now();
    const startOffset = entry.buffer.getOffset();

    const si = getShellIntegration(entry.terminal);
    if (!si || typeof si.executeCommand !== 'function') {
      entry.lastCommand = command;
      entry.lastActivityAt = Date.now();
      entry.terminal.sendText(command, true);
      return {
        ok: true,
        terminalId: entry.id,
        kind: 'vscode',
        command,
        completed: false,
        exitCode: null,
        output: '',
        ...(pattern ? { matchedPattern: false } : {}),
        nextOffset: entry.buffer.getOffset(),
        truncated: false,
        durationMs: Math.max(1, Date.now() - startAt),
        shellIntegrationUnavailable: true,
      };
    }

    const execution = si.executeCommand(command);
    this.handleShellExecutionStart(entry, execution, command);

    let completed = this.completedExecutions.has(execution);
    let exitCode: number | null = completed ? (this.completedExecutions.get(execution) ?? null) : null;
    let matchedPattern = false;

    if (!completed) {
      await new Promise<void>(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let flushTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (flushTimer) clearTimeout(flushTimer);
          entry.outputListeners.delete(onOutput);
          entry.endListeners.delete(onEnd);
          resolve();
        };

        const onOutput = () => {
          if (entry.closed) {
            finish();
            return;
          }
          if (!pattern) return;
          const delta = entry.buffer.read({ sinceOffset: startOffset });
          if (pattern.test(delta.text)) {
            matchedPattern = true;
            finish();
          }
        };

        const onEnd = (ev: { execution: VsCodeShellExecution; exitCode: number | null }) => {
          if (ev.execution !== execution) return;
          completed = true;
          exitCode = ev.exitCode;
          // Allow trailing async chunks from execution.read() to land before slicing buffer
          flushTimer = setTimeout(finish, EXECUTION_END_FLUSH_MS);
        };

        entry.outputListeners.add(onOutput);
        entry.endListeners.add(onEnd);
        timer = setTimeout(finish, waitMs);

        // Check immediately in case output already matched or terminal closed
        if (entry.closed || pattern) onOutput();
      });
    } else {
      // Allow already-completed execution stream microtasks to flush
      await new Promise<void>(resolve => setTimeout(resolve, EXECUTION_END_FLUSH_MS));
    }

    const read = entry.buffer.read({ sinceOffset: startOffset });
    if (pattern && !matchedPattern) {
      matchedPattern = pattern.test(read.text);
    }
    const redacted = this.applyRedaction(read.text);

    return {
      ok: true,
      terminalId: entry.id,
      kind: 'vscode',
      command,
      completed,
      exitCode,
      output: redacted,
      ...(pattern ? { matchedPattern } : {}),
      nextOffset: read.nextOffset,
      truncated: read.truncated,
      durationMs: Math.max(1, Date.now() - startAt),
    };
  }

  async sendToUserTerminal(
    terminalId: string,
    opts: { text?: string; appendNewline?: boolean; signal?: TerminalSignalKind; waitMs?: number },
  ): Promise<VsCodeSendTerminalResult> {
    const entry = this.requireUserEntry(terminalId);
    const hasText = typeof opts.text === 'string';
    const hasSignal = typeof opts.signal === 'string' && opts.signal.length > 0;
    if (!hasText && !hasSignal) {
      throw new VsCodeTerminalError(400, 'Provide either text or signal');
    }
    if (hasSignal && !['ctrl+c', 'ctrl+d', 'escape', 'enter'].includes(opts.signal!)) {
      throw new VsCodeTerminalError(400, `Unsupported signal: ${String(opts.signal)}`);
    }

    const startOffset = entry.buffer.getOffset();
    const sentParts: string[] = [];

    if (hasText) {
      const appendNewline = hasSignal ? opts.appendNewline === true : opts.appendNewline !== false;
      entry.terminal.sendText(opts.text!, appendNewline);
      sentParts.push(this.applyRedaction(opts.text!));
    }

    if (hasSignal) {
      switch (opts.signal) {
        case 'ctrl+c':
          entry.terminal.sendText('\x03', false);
          sentParts.push('ctrl+c');
          break;
        case 'ctrl+d':
          entry.terminal.sendText('\x04', false);
          sentParts.push('ctrl+d');
          break;
        case 'escape':
          entry.terminal.sendText('\x1b', false);
          sentParts.push('escape');
          break;
        case 'enter':
          entry.terminal.sendText('', true);
          sentParts.push('enter');
          break;
        default:
          throw new VsCodeTerminalError(400, `Unsupported signal: ${String(opts.signal)}`);
      }
    }

    const sent = sentParts.join('+');

    entry.lastActivityAt = Date.now();
    const waitMs = clampInt(opts.waitMs, DEFAULT_SEND_WAIT_MS, 0, MAX_SEND_WAIT_MS);
    if (waitMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, waitMs));
    }

    const read = entry.buffer.read({ sinceOffset: startOffset });
    const redacted = this.applyRedaction(read.text);

    return {
      ok: true,
      terminalId: entry.id,
      sent,
      output: redacted,
      nextOffset: read.nextOffset,
      status: entry.closed ? 'exited' : 'running',
    };
  }

  async readUserTerminalOutput(
    terminalId: string,
    opts: {
      sinceOffset?: number;
      lastLines?: number;
      waitMs?: number;
      waitForPattern?: string;
      rawAnsi?: boolean;
    } = {},
  ): Promise<TerminalReadResult> {
    const entry = this.requireUserEntry(terminalId);
    const waitMs = clampInt(opts.waitMs, 0, 0, MAX_RUN_WAIT_MS);
    const pattern = compilePattern(opts.waitForPattern);

    const readNow = () =>
      entry.buffer.read({
        sinceOffset: opts.sinceOffset,
        lastLines: opts.lastLines,
        rawAnsi: opts.rawAnsi,
      });

    let read = readNow();
    let matchedPattern = pattern ? pattern.test(read.text) : false;

    const shouldWait =
      waitMs > 0 &&
      !entry.closed &&
      (pattern ? !matchedPattern : read.text.length === 0);

    if (shouldWait) {
      await new Promise<void>(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          entry.outputListeners.delete(onOutput);
          resolve();
        };

        const onOutput = () => {
          read = readNow();
          if (entry.closed) {
            if (pattern && pattern.test(read.text)) matchedPattern = true;
            finish();
            return;
          }
          if (pattern) {
            if (pattern.test(read.text)) {
              matchedPattern = true;
              finish();
            }
          } else if (read.text.length > 0) {
            finish();
          }
        };

        entry.outputListeners.add(onOutput);
        timer = setTimeout(finish, waitMs);
      });
      read = readNow();
      if (pattern && !matchedPattern) {
        matchedPattern = pattern.test(read.text);
      }
    }

    const redacted = this.applyRedaction(read.text);
    return {
      ok: true,
      terminalId: entry.id,
      kind: 'vscode',
      status: entry.closed ? 'exited' : 'running',
      exitCode: entry.closed ? entry.exitCode : null,
      output: redacted,
      startOffset: read.startOffset,
      nextOffset: read.nextOffset,
      truncated: read.truncated,
      ...(pattern ? { matchedPattern } : {}),
      recentCommands: entry.recentCommands.slice(-MAX_RECENT_COMMANDS),
    };
  }

  async closeUserTerminal(terminalId: string): Promise<{ ok: boolean; terminalId: string; closed: boolean }> {
    const entry = this.requireUserEntry(terminalId);
    entry.closed = true;
    this.userEntries.delete(entry.id);
    try {
      entry.terminal.dispose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log?.(`Error disposing user terminal ${terminalId}: ${msg}`);
    }
    this.notifyChanged();
    return {
      ok: true,
      terminalId: entry.id,
      closed: true,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const mirror of Array.from(this.managedMirrors.values())) {
      mirror.closedByHub = true;
      this.cleanupMirrorEntry(mirror, true);
    }
    this.managedMirrors.clear();

    for (const entry of this.userEntries.values()) {
      entry.outputListeners.clear();
      entry.endListeners.clear();
      entry.activeExecutions.clear();
    }
    this.userEntries.clear();

    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // ignore disposal errors on shutdown
      }
    }
  }

  // --- Internal helpers ---

  private applyRedaction(text: string): string {
    if (!text) return text;
    const res = this.redactFn(text);
    if (res.count > 0) {
      this.onRedacted?.(res.count);
    }
    return res.text;
  }

  private syncOpenUserTerminals(): void {
    const liveSet = new Set<vscode.Terminal>(vscode.window.terminals);
    for (const term of liveSet) {
      if (!this.managedTerminalSet.has(term)) {
        this.trackUserTerminal(term);
      }
    }
    for (const [id, entry] of Array.from(this.userEntries.entries())) {
      if (!liveSet.has(entry.terminal)) {
        entry.closed = true;
        this.userEntries.delete(id);
      }
    }
  }

  private trackUserTerminal(terminal: vscode.Terminal): UserTerminalEntry | null {
    if (this.managedTerminalSet.has(terminal)) return null;
    const existingId = this.terminalToId.get(terminal);
    if (existingId) {
      const existing = this.userEntries.get(existingId);
      if (existing) return existing;
    }

    const id = `vsc-term-${this.nextUserSeq++}`;
    const now = Date.now();
    const entry: UserTerminalEntry = {
      id,
      terminal,
      buffer: new TerminalRingBuffer(this.maxBufferBytes),
      createdAt: now,
      lastActivityAt: now,
      lastCommand: null,
      recentCommands: [],
      activeExecutions: new Map(),
      outputListeners: new Set(),
      endListeners: new Set(),
      closed: false,
      exitCode: null,
    };
    this.terminalToId.set(terminal, id);
    this.userEntries.set(id, entry);
    return entry;
  }

  private getEntryByTerminal(terminal: vscode.Terminal): UserTerminalEntry | null {
    const id = this.terminalToId.get(terminal);
    return id ? (this.userEntries.get(id) ?? null) : null;
  }

  private requireUserEntry(terminalId: string): UserTerminalEntry {
    if (typeof terminalId !== 'string' || terminalId.trim().length === 0) {
      throw new VsCodeTerminalError(400, 'terminalId must be a non-empty string');
    }
    this.syncOpenUserTerminals();
    const entry = this.userEntries.get(terminalId.trim());
    if (!entry || entry.closed) {
      throw new VsCodeTerminalError(404, `VS Code terminal not found: ${terminalId}`);
    }
    return entry;
  }

  private handleTerminalClosed(terminal: vscode.Terminal): void {
    const userEntry = this.getEntryByTerminal(terminal);
    if (userEntry) {
      userEntry.closed = true;
      userEntry.exitCode = terminal.exitStatus?.code ?? null;
      userEntry.lastActivityAt = Date.now();
      this.userEntries.delete(userEntry.id);
      for (const listener of Array.from(userEntry.outputListeners)) {
        try {
          listener('');
        } catch {
          // ignore
        }
      }
      this.notifyChanged();
      return;
    }

    for (const mirror of Array.from(this.managedMirrors.values())) {
      if (mirror.terminal === terminal) {
        this.cleanupMirrorEntry(mirror, false);
        this.notifyChanged();
        break;
      }
    }
  }

  private handleShellExecutionStart(
    entry: UserTerminalEntry,
    execution: VsCodeShellExecution,
    explicitCommand?: string,
  ): void {
    if (!entry.activeExecutions.has(execution)) {
      const cmdText = (explicitCommand ?? execution.commandLine?.value ?? '').trim();
      const record: CommandHistoryEntry = {
        command: cmdText,
        exitCode: null,
        startedAt: Date.now(),
        endedAt: null,
      };
      entry.activeExecutions.set(execution, record);
      if (cmdText) {
        entry.lastCommand = cmdText;
        entry.recentCommands.push(record);
        if (entry.recentCommands.length > MAX_RECENT_COMMANDS) {
          entry.recentCommands.splice(0, entry.recentCommands.length - MAX_RECENT_COMMANDS);
        }
      }
      entry.lastActivityAt = Date.now();
    }

    this.ensurePumpingExecution(entry, execution);
  }

  private handleShellExecutionEnd(
    entry: UserTerminalEntry,
    execution: VsCodeShellExecution,
    rawExitCode: number | undefined,
  ): void {
    const exitCode = typeof rawExitCode === 'number' && Number.isFinite(rawExitCode) ? rawExitCode : null;
    this.completedExecutions.set(execution, exitCode);
    const record = entry.activeExecutions.get(execution);
    if (record) {
      record.exitCode = exitCode;
      record.endedAt = Date.now();
      entry.activeExecutions.delete(execution);
    }
    entry.lastActivityAt = Date.now();

    for (const listener of Array.from(entry.endListeners)) {
      try {
        listener({ execution, exitCode });
      } catch {
        // isolate listener errors
      }
    }
  }

  private ensurePumpingExecution(entry: UserTerminalEntry, execution: VsCodeShellExecution): void {
    if (this.pumpedExecutions.has(execution)) return;
    this.pumpedExecutions.add(execution);

    void (async () => {
      try {
        const stream = execution.read();
        for await (const chunk of stream) {
          if (this.disposed) break;
          if (!chunk) continue;
          entry.buffer.append(chunk);
          entry.lastActivityAt = Date.now();
          const cleanPreview = stripAnsi(chunk);
          for (const listener of Array.from(entry.outputListeners)) {
            try {
              listener(cleanPreview);
            } catch {
              // isolate listener errors
            }
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log?.(`Shell execution stream error (${entry.id}): ${msg}`);
      }
    })();
  }

  private cleanupMirrorEntry(mirror: ManagedMirrorEntry, disposeTerminal: boolean): void {
    if (mirror.disposed) return;
    mirror.disposed = true;
    this.managedMirrors.delete(mirror.id);
    mirror.pendingChunks.length = 0;
    mirror.pendingBytes = 0;

    if (disposeTerminal && mirror.terminal) {
      try {
        mirror.terminal.dispose();
      } catch {
        // ignore
      }
    }
    try {
      mirror.writeEmitter.dispose();
    } catch {
      // ignore
    }
    try {
      mirror.closeEmitter.dispose();
    } catch {
      // ignore
    }
  }

  private notifyChanged(): void {
    try {
      this.onChange?.();
    } catch {
      // ignore UI callback errors
    }
  }
}
