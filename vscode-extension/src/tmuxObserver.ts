import os from 'node:os';
import { HubHttpError, buildSafeSubprocessEnv, redactSecrets } from './hubSecurity.ts';
import { execProcessBounded } from './hubExecAndJobs.ts';
import {
  compileSafeRegExp,
  stripAnsi,
  type TerminalInfo,
  type TerminalReadResult,
  type TerminalRunResult,
  type TerminalSignalKind,
} from './hubTerminals.ts';

// ---------------------------------------------------------------------------
// Constants & Pane ID Validation
// ---------------------------------------------------------------------------

export const TMUX_LIST_FORMAT =
  '#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_pid}\t#{pane_active}\t#{pane_dead}';

const TMUX_PANE_TARGET_RE = /^%\d{1,10}$/;
const DEFAULT_CAPTURE_LINES = 200;
const MAX_CAPTURE_LINES = 5000;
const DEFAULT_SEND_WAIT_MS = 200;
const MAX_SEND_WAIT_MS = 15_000;
const DEFAULT_RUN_WAIT_MS = 4_000;
const MIN_RUN_WAIT_MS = 100;
const MAX_RUN_WAIT_MS = 30_000;
const RUN_POLL_INTERVAL_MS = 150;
const MAX_INPUT_TEXT_CHARS = 65_536;

const TMUX_SIGNAL_KEYS: Record<TerminalSignalKind, string> = {
  'ctrl+c': 'C-c',
  'ctrl+d': 'C-d',
  enter: 'Enter',
  escape: 'Escape',
};

export function validateTmuxPaneId(paneId: string): string {
  if (typeof paneId !== 'string') {
    throw new HubHttpError(400, 'tmux paneId must be a string', 'invalid_tmux_pane');
  }
  const normalized = paneId.startsWith('tmux-') ? paneId.slice('tmux-'.length) : paneId;
  if (!TMUX_PANE_TARGET_RE.test(normalized)) {
    throw new HubHttpError(
      400,
      `Invalid tmux pane ID "${paneId}". Expected "%<digits>" or "tmux-%<digits>".`,
      'invalid_tmux_pane',
    );
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Pure Parsers & Formatters (testable on all platforms including Windows)
// ---------------------------------------------------------------------------

export function parseTmuxPaneList(stdout: string, now: number = Date.now()): TerminalInfo[] {
  if (typeof stdout !== 'string' || stdout.length === 0) return [];
  const seen = new Set<string>();
  const items: TerminalInfo[] = [];

  for (const rawLine of stdout.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.trim().length === 0) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 7) continue;

    const paneId = parts[0].trim();
    if (!TMUX_PANE_TARGET_RE.test(paneId) || seen.has(paneId)) continue;
    seen.add(paneId);

    const location = parts[1].trim();
    const currentCommand = parts[2].trim();
    const currentPath = parts[3].trim();
    const rawPid = parts[4].trim();
    const rawActive = parts[5].trim();
    const rawDead = parts[6].trim();

    const parsedPid = /^\d+$/.test(rawPid) ? Number.parseInt(rawPid, 10) : null;
    const pid = parsedPid !== null && parsedPid > 0 ? parsedPid : null;
    const isDead = rawDead === '1';

    items.push({
      id: `tmux-${paneId}`,
      kind: 'tmux',
      name: location.length > 0 ? location : paneId,
      shell: currentCommand.length > 0 ? currentCommand : 'tmux',
      cwd: currentPath,
      pid,
      status: isDead ? 'exited' : 'running',
      exitCode: null,
      active: rawActive === '1',
      hasShellIntegration: false,
      lastCommand: currentCommand.length > 0 ? currentCommand : null,
      bufferedBytes: 0,
      nextOffset: 0,
      createdAt: now,
      lastActivityAt: now,
    });
  }

  return items;
}

export function processTmuxOutput(
  raw: string,
  opts?: {
    lastLines?: number;
    rawAnsi?: boolean;
    redactFn?: (text: string) => { text: string; count: number };
    onRedacted?: (n: number) => void;
  },
): { output: string; truncated: boolean } {
  const input = typeof raw === 'string' ? raw : '';
  const cleaned = opts?.rawAnsi ? input : stripAnsi(input);

  const redactFn = opts?.redactFn ?? (text => redactSecrets(text));
  const redacted = cleaned.length > 0 ? redactFn(cleaned) : { text: '', count: 0 };
  if (redacted.count > 0 && opts?.onRedacted) {
    try {
      opts.onRedacted(redacted.count);
    } catch {
      // ignore observer errors
    }
  }

  let output = redacted.text;
  let truncated = false;
  const lastLines =
    typeof opts?.lastLines === 'number' && Number.isFinite(opts.lastLines) && opts.lastLines > 0
      ? Math.floor(opts.lastLines)
      : 0;

  if (lastLines > 0 && output.length > 0) {
    const hasTrailingNl = output.endsWith('\n');
    const body = hasTrailingNl ? output.slice(0, -1) : output;
    const lines = body.split('\n');
    if (lines.length > lastLines) {
      output = lines.slice(-lastLines).join('\n') + (hasTrailingNl ? '\n' : '');
      truncated = true;
    }
  }

  return { output, truncated };
}

export function buildTmuxSendKeyInvocations(
  paneId: string,
  opts: { text?: string; appendNewline?: boolean; signal?: TerminalSignalKind },
): { target: string; argsList: string[][]; sentRawParts: string[] } {
  const target = validateTmuxPaneId(paneId);

  const hasText = opts?.text !== undefined;
  const hasSignal = opts?.signal !== undefined;
  if (!hasText && !hasSignal) {
    throw new HubHttpError(400, 'Either text or signal must be provided', 'invalid_input');
  }
  if (hasText) {
    if (typeof opts.text !== 'string') {
      throw new HubHttpError(400, 'text must be a string', 'invalid_input');
    }
    if (opts.text.length > MAX_INPUT_TEXT_CHARS) {
      throw new HubHttpError(400, `text exceeds maximum length of ${MAX_INPUT_TEXT_CHARS} chars`, 'invalid_input');
    }
    if (opts.text.includes('\0')) {
      throw new HubHttpError(400, 'Forbidden NUL byte in input text', 'invalid_input');
    }
  }

  const argsList: string[][] = [];
  const sentRawParts: string[] = [];

  if (hasText) {
    const text = opts.text!;
    if (text.length > 0) {
      argsList.push(['send-keys', '-t', target, '-l', '--', text]);
    }
    const appendNl = hasSignal ? opts.appendNewline === true : opts.appendNewline !== false;
    if (appendNl) {
      argsList.push(['send-keys', '-t', target, 'Enter']);
    }
    sentRawParts.push(text);
  }

  if (hasSignal) {
    const sigKey = TMUX_SIGNAL_KEYS[opts.signal!];
    if (!sigKey) {
      throw new HubHttpError(
        400,
        `Unsupported signal "${String(opts.signal)}". Expected ctrl+c, ctrl+d, enter, or escape.`,
        'invalid_signal',
      );
    }
    argsList.push(['send-keys', '-t', target, sigKey]);
    sentRawParts.push(opts.signal!);
  }

  return { target, argsList, sentRawParts };
}

export function computeTmuxOutputDelta(before: string, after: string): string {
  const prev = before.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const next = after.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (next.length === 0 || next === prev) return '';
  if (prev.length === 0) return next;
  if (next.startsWith(prev)) {
    return next.slice(prev.length).replace(/^\n/, '');
  }

  const beforeLines = prev.split('\n');
  const afterLines = next.split('\n');
  const maxOverlap = Math.min(beforeLines.length, afterLines.length);

  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    const beforeStart = beforeLines.length - overlap;
    for (let i = 0; i < overlap; i++) {
      if (beforeLines[beforeStart + i] !== afterLines[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return afterLines.slice(overlap).join('\n');
    }
  }

  // Fallback: match longest common prefix of lines when trailing prompt line changed in-place
  let commonPrefix = 0;
  while (commonPrefix < maxOverlap && beforeLines[commonPrefix] === afterLines[commonPrefix]) {
    commonPrefix++;
  }
  if (commonPrefix > 0) {
    return afterLines.slice(commonPrefix).join('\n');
  }

  return next;
}

// ---------------------------------------------------------------------------
// Subprocess Helpers (POSIX tmux invocations)
// ---------------------------------------------------------------------------

async function runTmuxCommand(
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }> {
  return execProcessBounded('tmux', args, {
    cwd: os.tmpdir(),
    env: buildSafeSubprocessEnv(),
    timeoutMs,
  });
}

function classifyTmuxError(target: string, action: string, res: { exitCode: number | null; stderr: string; timedOut: boolean }): HubHttpError {
  if (res.timedOut) {
    return new HubHttpError(504, `tmux ${action} timed out for pane ${target}`, 'tmux_timeout');
  }
  const msg = res.stderr.trim();
  if (/can't find pane|no server running|no current client|can't find session/i.test(msg)) {
    return new HubHttpError(404, `tmux pane ${target} not found: ${msg || 'no active pane'}`, 'terminal_not_found');
  }
  return new HubHttpError(500, `tmux ${action} failed (exit ${res.exitCode}): ${msg}`, 'tmux_error');
}

function mapSpawnError(err: unknown, action: string): HubHttpError {
  if (err instanceof HubHttpError) return err;
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') {
    return new HubHttpError(503, 'tmux executable not found on PATH', 'tmux_unavailable');
  }
  return new HubHttpError(500, `tmux ${action} error: ${(err as Error).message}`, 'tmux_error');
}

function trimCaptureTrailingBlanks(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) return '';
  return normalized.replace(/(?:\n[ \t]*)+$/, '\n');
}

// ---------------------------------------------------------------------------
// Public Runtime APIs
// ---------------------------------------------------------------------------

export async function isTmuxAvailable(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  try {
    const res = await runTmuxCommand(['-V'], 2000);
    return !res.timedOut && res.exitCode === 0;
  } catch {
    return false;
  }
}

export async function listTmuxPanes(): Promise<TerminalInfo[]> {
  if (process.platform === 'win32') return [];
  try {
    const res = await runTmuxCommand(['list-panes', '-a', '-F', TMUX_LIST_FORMAT], 3000);
    if (res.timedOut || res.exitCode !== 0) return [];
    return parseTmuxPaneList(res.stdout);
  } catch {
    return [];
  }
}

export async function readTmuxPaneOutput(
  paneId: string,
  opts?: {
    lastLines?: number;
    rawAnsi?: boolean;
    redactFn?: (text: string) => { text: string; count: number };
    onRedacted?: (n: number) => void;
  },
): Promise<TerminalReadResult> {
  const target = validateTmuxPaneId(paneId);
  const terminalId = `tmux-${target}`;

  if (process.platform === 'win32') {
    throw new HubHttpError(501, 'tmux is not supported on Windows', 'tmux_unavailable');
  }

  const lines =
    typeof opts?.lastLines === 'number' && Number.isFinite(opts.lastLines) && opts.lastLines > 0
      ? Math.max(1, Math.min(MAX_CAPTURE_LINES, Math.floor(opts.lastLines)))
      : DEFAULT_CAPTURE_LINES;

  const args = ['capture-pane', '-p'];
  if (opts?.rawAnsi) args.push('-e');
  args.push('-t', target, '-S', `-${lines}`);

  let res: Awaited<ReturnType<typeof runTmuxCommand>>;
  try {
    res = await runTmuxCommand(args, 5000);
  } catch (err) {
    throw mapSpawnError(err, 'capture-pane');
  }

  if (res.timedOut || res.exitCode !== 0) {
    throw classifyTmuxError(target, 'capture-pane', res);
  }

  const trimmed = trimCaptureTrailingBlanks(res.stdout);
  const processed = processTmuxOutput(trimmed, {
    lastLines: opts?.lastLines,
    rawAnsi: opts?.rawAnsi,
    redactFn: opts?.redactFn,
    onRedacted: opts?.onRedacted,
  });

  const nextOffset = Buffer.byteLength(processed.output, 'utf8');
  return {
    ok: true,
    terminalId,
    kind: 'tmux',
    status: 'running',
    exitCode: null,
    output: processed.output,
    startOffset: 0,
    nextOffset,
    truncated: res.truncated || processed.truncated,
  };
}

export async function sendTmuxInput(
  paneId: string,
  opts: {
    text?: string;
    appendNewline?: boolean;
    signal?: TerminalSignalKind;
    waitMs?: number;
    redactFn?: (text: string) => { text: string; count: number };
    onRedacted?: (n: number) => void;
  },
): Promise<{
  ok: boolean;
  terminalId: string;
  sent: string;
  output: string;
  nextOffset: number;
  status: 'running' | 'exited';
}> {
  const { target, argsList, sentRawParts } = buildTmuxSendKeyInvocations(paneId, opts);
  const terminalId = `tmux-${target}`;

  if (process.platform === 'win32') {
    throw new HubHttpError(501, 'tmux is not supported on Windows', 'tmux_unavailable');
  }

  for (const args of argsList) {
    let res: Awaited<ReturnType<typeof runTmuxCommand>>;
    try {
      res = await runTmuxCommand(args, 5000);
    } catch (err) {
      throw mapSpawnError(err, 'send-keys');
    }
    if (res.timedOut || res.exitCode !== 0) {
      throw classifyTmuxError(target, 'send-keys', res);
    }
  }

  const waitMs =
    typeof opts?.waitMs === 'number' && Number.isFinite(opts.waitMs)
      ? Math.max(0, Math.min(MAX_SEND_WAIT_MS, Math.floor(opts.waitMs)))
      : DEFAULT_SEND_WAIT_MS;
  if (waitMs > 0) {
    await new Promise<void>(resolve => setTimeout(resolve, waitMs));
  }

  const redactFn = opts?.redactFn ?? (text => redactSecrets(text));
  const redactOne = (s: string): string => {
    if (!s) return s;
    const r = redactFn(s);
    if (r.count > 0 && opts?.onRedacted) {
      try {
        opts.onRedacted(r.count);
      } catch {
        // ignore observer errors
      }
    }
    return r.text;
  };

  let output = '';
  let nextOffset = 0;
  let status: 'running' | 'exited' = 'running';
  try {
    const snap = await readTmuxPaneOutput(target, {
      lastLines: 80,
      rawAnsi: false,
      redactFn: opts?.redactFn,
      onRedacted: opts?.onRedacted,
    });
    output = snap.output;
    nextOffset = snap.nextOffset;
  } catch (err) {
    if (err instanceof HubHttpError && err.statusCode === 404) {
      status = 'exited';
    } else {
      throw err;
    }
  }

  return {
    ok: true,
    terminalId,
    sent: sentRawParts.map(redactOne).join(' + '),
    output,
    nextOffset,
    status,
  };
}

export async function runInTmuxPane(
  paneId: string,
  command: string,
  opts?: {
    waitMs?: number;
    waitForPattern?: string;
    redactFn?: (text: string) => { text: string; count: number };
    onRedacted?: (n: number) => void;
  },
): Promise<TerminalRunResult> {
  const target = validateTmuxPaneId(paneId);
  const terminalId = `tmux-${target}`;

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

  if (process.platform === 'win32') {
    throw new HubHttpError(501, 'tmux is not supported on Windows', 'tmux_unavailable');
  }

  const redactFn = opts?.redactFn ?? (text => redactSecrets(text));
  const redactText = (s: string): string => {
    if (!s) return s;
    const r = redactFn(s);
    if (r.count > 0 && opts?.onRedacted) {
      try {
        opts.onRedacted(r.count);
      } catch {
        // ignore observer errors
      }
    }
    return r.text;
  };

  const startWall = Date.now();
  const cleanCommand = command.replace(/\r?\n$/, '');
  const redactedCmd = redactText(command.trim());

  const beforeSnap = await readTmuxPaneOutput(target, {
    lastLines: DEFAULT_CAPTURE_LINES,
    rawAnsi: false,
    redactFn: opts?.redactFn,
    onRedacted: opts?.onRedacted,
  });

  await sendTmuxInput(target, {
    text: cleanCommand,
    appendNewline: true,
    waitMs: 0,
    redactFn: opts?.redactFn,
    onRedacted: opts?.onRedacted,
  });

  let latestOutput = beforeSnap.output;
  let latestTruncated = false;
  let delta = '';
  let matchedPattern: boolean | undefined = patternRe ? false : undefined;
  const deadline = startWall + waitMs;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(RUN_POLL_INTERVAL_MS, remaining)));

    try {
      const snap = await readTmuxPaneOutput(target, {
        lastLines: DEFAULT_CAPTURE_LINES,
        rawAnsi: false,
        redactFn: opts?.redactFn,
        onRedacted: opts?.onRedacted,
      });
      latestOutput = snap.output;
      latestTruncated = snap.truncated;
      delta = computeTmuxOutputDelta(beforeSnap.output, latestOutput);
      if (patternRe && patternRe.test(delta)) {
        matchedPattern = true;
        break;
      }
    } catch (err) {
      if (err instanceof HubHttpError && err.statusCode === 404) {
        break;
      }
      throw err;
    }
  }

  const safeDelta = redactText(delta);
  if (patternRe && !matchedPattern) {
    matchedPattern = patternRe.test(safeDelta);
  }

  return {
    ok: true,
    terminalId,
    kind: 'tmux',
    command: redactedCmd,
    completed: matchedPattern === true,
    exitCode: null,
    output: safeDelta,
    ...(matchedPattern !== undefined ? { matchedPattern } : {}),
    nextOffset: Buffer.byteLength(latestOutput, 'utf8'),
    truncated: latestTruncated,
    durationMs: Math.max(0, Date.now() - startWall),
  };
}
