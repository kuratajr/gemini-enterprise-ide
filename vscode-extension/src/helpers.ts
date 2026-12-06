import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

export interface RegistryFolder {
  name: string;
  path: string;
}

export interface RegistryInstanceEntry {
  id: string;
  pid: number;
  port: number;
  token: string;
  folders: RegistryFolder[];
  activeFile: string | null;
  focused: boolean;
  updatedAt: number;
}

export interface RegistryFile {
  version: 1;
  instances: Record<string, RegistryInstanceEntry>;
}

export interface UniqueReplacementResult {
  ok: true;
  startOffset: number;
  endOffset: number;
  normalizedNewText: string;
}

export interface UniqueReplacementError {
  ok: false;
  error: string;
}

export type PathJailResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; statusCode: number; error: string };

export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_TEXT_SNIPPET_CHARS = 20_000;
export const MAX_DIAGNOSTICS_ITEMS = 200;

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function getDefaultRegistryPath(): string {
  return path.join(os.homedir(), '.vscode-mcp-bridge', 'registry.json');
}

export function generateAuthToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export function generateInstanceId(): string {
  return `vscode-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Constant-time Bearer token verification using `crypto.timingSafeEqual`.
 */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const candidate = authHeader.slice('Bearer '.length);
  if (candidate.length === 0 || expectedToken.length === 0) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Check whether a PID is still alive (`EPERM` means alive under another owner).
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

/**
 * Normalize a path for prefix containment checks (case-insensitive on Windows).
 */
export function normalizeForPrefixCompare(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let normalized = path.resolve(targetPath);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && normalized.endsWith(path.sep)) {
    normalized = normalized.slice(0, -1);
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Resolve symlinks on an existing path, or on its deepest existing ancestor directory
 * for paths that do not yet exist on disk.
 */
export function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk upward until an existing ancestor can be realpath-resolved.
    const trailingSegments: string[] = [];
    let current = abs;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync(current);
        return path.join(realAncestor, ...trailingSegments);
      } catch {
        // Keep climbing.
      }
    }
  }
}

/**
 * Check whether `candidateRealPath` is equal to or strictly inside `rootRealPath`.
 */
export function isPathWithinOrEqual(
  candidateRealPath: string,
  rootRealPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizeForPrefixCompare(candidateRealPath, platform);
  const normRoot = normalizeForPrefixCompare(rootRealPath, platform);
  if (normCandidate === normRoot) {
    return true;
  }
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(prefix);
}

/**
 * Validate that `inputPath` resolves inside one of the open VS Code workspace folders,
 * defending against `..` traversal, symlink escapes, null bytes, and sibling-prefix traps.
 */
export function resolvePathInWorkspace(
  inputPath: string,
  workspaceFolderPaths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): PathJailResult {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    return { ok: false, statusCode: 400, error: 'path must be a non-empty string' };
  }
  if (inputPath.includes('\0')) {
    return { ok: false, statusCode: 400, error: 'path contains null byte' };
  }
  if (workspaceFolderPaths.length === 0) {
    return { ok: false, statusCode: 403, error: 'No workspace folders are open; path access denied' };
  }

  const realRoots = workspaceFolderPaths.map(folder => resolveRealPathBestEffort(folder));

  let candidateAbsolute: string;
  if (path.isAbsolute(inputPath)) {
    candidateAbsolute = path.resolve(inputPath);
  } else {
    // For relative paths, prefer a workspace folder where the file exists; else first folder.
    let matchedCandidate: string | null = null;
    for (const root of realRoots) {
      const attempt = path.resolve(root, inputPath);
      if (fs.existsSync(attempt)) {
        matchedCandidate = attempt;
        break;
      }
    }
    candidateAbsolute = matchedCandidate ?? path.resolve(realRoots[0], inputPath);
  }

  const candidateReal = resolveRealPathBestEffort(candidateAbsolute);

  for (const rootReal of realRoots) {
    if (isPathWithinOrEqual(candidateReal, rootReal, platform)) {
      return { ok: true, resolvedPath: candidateReal };
    }
  }

  return {
    ok: false,
    statusCode: 403,
    error: 'Path resolves outside open VS Code workspace folders',
  };
}

/**
 * Truncate text cleanly at `maxChars`.
 */
export function truncateText(text: string, maxChars: number = MAX_TEXT_SNIPPET_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, maxChars);
}

/**
 * Normalize line endings of `text` to CRLF when targeting a CRLF document.
 */
export function normalizeLineEndings(text: string, useCrlf: boolean): string {
  if (!useCrlf) {
    return text;
  }
  return text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
}

/**
 * Locate a unique occurrence of `oldText` in `content`.
 * If the document uses CRLF and `oldText` contains LF-only newlines, retries with CRLF-normalized `oldText`.
 * Rejects 0 matches or >1 matches so edits are never applied ambiguously.
 */
export function findUniqueReplacement(
  content: string,
  oldText: string,
  newText: string,
  isCrlf: boolean,
): UniqueReplacementResult | UniqueReplacementError {
  if (oldText.length === 0) {
    return { ok: false, error: 'oldText must be a non-empty string' };
  }

  let needle = oldText;
  let replacement = newText;
  let firstIdx = content.indexOf(needle);

  if (firstIdx === -1 && isCrlf && !oldText.includes('\r\n') && oldText.includes('\n')) {
    const crlfOld = normalizeLineEndings(oldText, true);
    const crlfIdx = content.indexOf(crlfOld);
    if (crlfIdx !== -1) {
      needle = crlfOld;
      replacement = normalizeLineEndings(newText, true);
      firstIdx = crlfIdx;
    }
  }

  if (firstIdx === -1) {
    return { ok: false, error: 'oldText was not found in the target document' };
  }

  const secondIdx = content.indexOf(needle, firstIdx + 1);
  if (secondIdx !== -1) {
    return {
      ok: false,
      error: 'oldText matched multiple locations in the target document; provide more surrounding context',
    };
  }

  return {
    ok: true,
    startOffset: firstIdx,
    endOffset: firstIdx + needle.length,
    normalizedNewText: replacement,
  };
}

/**
 * Read a RegistryFile from disk, returning an empty v1 structure if missing or corrupted.
 */
export function readRegistryFile(registryPath: string): RegistryFile {
  try {
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RegistryFile>;
    if (parsed && parsed.version === 1 && parsed.instances && typeof parsed.instances === 'object') {
      return {
        version: 1,
        instances: { ...parsed.instances },
      };
    }
  } catch {
    // Missing or unreadable registry -> start fresh
  }
  return { version: 1, instances: {} };
}

function pruneDeadInstances(registry: RegistryFile): void {
  for (const [id, entry] of Object.entries(registry.instances)) {
    if (!entry || typeof entry.pid !== 'number' || !isProcessAlive(entry.pid)) {
      delete registry.instances[id];
    }
  }
}

function writeRegistryAtomicOnce(registryPath: string, registry: RegistryFile): void {
  const dir = path.dirname(registryPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${registryPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(registry, null, 2) + '\n';

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, registryPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

/**
 * Async atomic read-modify-write for `registry.json` with dead-PID pruning and Windows EPERM/EBUSY retry.
 */
export async function updateRegistryAtomically(
  registryPath: string,
  mutate: (registry: RegistryFile) => void,
  maxAttempts: number = 6,
): Promise<RegistryFile> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const registry = readRegistryFile(registryPath);
      pruneDeadInstances(registry);
      mutate(registry);
      writeRegistryAtomicOnce(registryPath, registry);
      return registry;
    } catch (err: unknown) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = 25 * attempt;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

/**
 * Synchronous atomic read-modify-write for fast cleanup during VS Code `deactivate()`.
 */
export function updateRegistryAtomicallySync(
  registryPath: string,
  mutate: (registry: RegistryFile) => void,
  maxAttempts: number = 4,
): void {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const registry = readRegistryFile(registryPath);
      pruneDeadInstances(registry);
      mutate(registry);
      writeRegistryAtomicOnce(registryPath, registry);
      return;
    } catch (err: unknown) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      // Short spin-sleep fallback for sync deactivate only (20ms)
      const until = Date.now() + 20 * attempt;
      while (Date.now() < until) {
        // wait briefly for Windows rename lock to clear
      }
    }
  }

  throw lastError;
}

export type BodyReadResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; statusCode: number; error: string };

/**
 * Read and parse a JSON HTTP request body enforcing a strict byte-size cap.
 */
export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
): Promise<BodyReadResult> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return {
        ok: false,
        statusCode: 413,
        error: `Request body exceeds maximum size of ${maxBytes} bytes`,
      };
    }
  }

  return new Promise<BodyReadResult>(resolve => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: BodyReadResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish({
          ok: false,
          statusCode: 413,
          error: `Request body exceeds maximum size of ${maxBytes} bytes`,
        });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ ok: false, statusCode: 400, error: 'JSON body must be an object' });
          return;
        }
        finish({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        finish({ ok: false, statusCode: 400, error: 'Invalid JSON body' });
      }
    });

    req.on('error', () => {
      finish({ ok: false, statusCode: 400, error: 'Failed to read request body' });
    });
  });
}

export interface DetectedBrowser {
  name: 'Microsoft Edge' | 'Google Chrome';
  executable: string;
}

/**
 * Validate a chat URL before passing it to `--app=<url>`.
 * Only `https://` and `http://` URLs are permitted.
 */
export function validateChatUrl(rawUrl: string | undefined, fallback: string = 'https://business.gemini.google'): string {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!candidate) {
    return fallback;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // fall through to default
  }
  return fallback;
}

function findExecutableInPath(binaryNames: readonly string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const bin of binaryNames) {
      const candidate = path.join(dir, bin);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Locate Microsoft Edge (preferred) or Google Chrome across standard install paths and PATH.
 */
export function findChatBrowserExecutable(platform: NodeJS.Platform = process.platform): DetectedBrowser | null {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

    const edgeCandidates = [
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData ? [path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
    ];
    for (const candidate of edgeCandidates) {
      try {
        if (fs.statSync(candidate).isFile()) {
          return { name: 'Microsoft Edge', executable: candidate };
        }
      } catch {
        // continue
      }
    }
    const edgeInPath = findExecutableInPath(['msedge.exe']);
    if (edgeInPath) {
      return { name: 'Microsoft Edge', executable: edgeInPath };
    }

    const chromeCandidates = [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ];
    for (const candidate of chromeCandidates) {
      try {
        if (fs.statSync(candidate).isFile()) {
          return { name: 'Google Chrome', executable: candidate };
        }
      } catch {
        // continue
      }
    }
    const chromeInPath = findExecutableInPath(['chrome.exe']);
    if (chromeInPath) {
      return { name: 'Google Chrome', executable: chromeInPath };
    }

    return null;
  }

  if (platform === 'darwin') {
    const macCandidates: DetectedBrowser[] = [
      { name: 'Microsoft Edge', executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { name: 'Google Chrome', executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    ];
    for (const candidate of macCandidates) {
      try {
        if (fs.statSync(candidate.executable).isFile()) {
          return candidate;
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  const linuxEdge = findExecutableInPath(['microsoft-edge', 'microsoft-edge-stable']);
  if (linuxEdge) {
    return { name: 'Microsoft Edge', executable: linuxEdge };
  }
  const linuxChrome = findExecutableInPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
  if (linuxChrome) {
    return { name: 'Google Chrome', executable: linuxChrome };
  }
  return null;
}

export const DEFAULT_CHAT_SPLIT_RATIO = 0.35;
export const MIN_CHAT_SPLIT_RATIO = 0.25;
export const MAX_CHAT_SPLIT_RATIO = 0.55;

/**
 * Clamp the Gemini Chat split width ratio to [0.25, 0.55], defaulting to 0.35.
 */
export function clampChatSplitRatio(rawRatio: number | undefined): number {
  if (typeof rawRatio !== 'number' || !Number.isFinite(rawRatio)) {
    return DEFAULT_CHAT_SPLIT_RATIO;
  }
  return Math.min(MAX_CHAT_SPLIT_RATIO, Math.max(MIN_CHAT_SPLIT_RATIO, rawRatio));
}

/**
 * Encode a PowerShell script as UTF-16LE Base64 for `powershell.exe -EncodedCommand`.
 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Build a pure-ASCII Windows PowerShell 5.1 script that snaps VS Code (left)
 * and the Gemini Enterprise Edge/Chrome App Mode window (right) side-by-side
 * on VS Code's current monitor using taskbar-safe `rcWork` coordinates.
 *
 * Snap-only: browser launch is always executed directly by Node before running
 * this helper. Strictly excludes normal tabbed Edge/Chrome windows (including
 * zero-width-space variants such as `Microsoft\u200B Edge`).
 *
 * Security: `workspaceHint` is NEVER interpolated into the generated PowerShell
 * source. Callers pass the workspace hint via the `GEMINI_IDE_SNAP_HINT`
 * environment variable.
 */
export function buildWindowsAutoSnapScript(chatRatio: number, workspaceHint: string = ''): string {
  void workspaceHint;
  const clamped = clampChatSplitRatio(chatRatio);
  const ratioLiteral = clamped.toFixed(4);

  return [
    "$ErrorActionPreference = 'Stop'",
    `$chatRatio = ${ratioLiteral}`,
    '$hint = [string]$env:GEMINI_IDE_SNAP_HINT',
    '$maxAttempts = 24',
    'if ($env:GEMINI_IDE_SNAP_POLL_ATTEMPTS) {',
    '  $parsedAttempts = 0',
    '  if ([int]::TryParse($env:GEMINI_IDE_SNAP_POLL_ATTEMPTS, [ref]$parsedAttempts) -and $parsedAttempts -ge 1 -and $parsedAttempts -le 60) {',
    '    $maxAttempts = $parsedAttempts',
    '  }',
    '}',
    '',
    "$cs = @'",
    'using System;',
    'using System.Collections.Generic;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    '',
    'public static class GeminiIdeSnapWin32 {',
    '  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);',
    '  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);',
    '  public const uint MONITOR_DEFAULTTONEAREST = 2;',
    '  public const int SW_RESTORE = 9;',
    '  public const int GWL_EXSTYLE = -20;',
    '  public const int WS_EX_TOOLWINDOW = 0x00000080;',
    '  public const uint GW_OWNER = 4;',
    '  public const uint SWP_NOSIZE = 0x0001;',
    '  public const uint SWP_NOMOVE = 0x0002;',
    '  public const uint SWP_NOZORDER = 0x0004;',
    '  public const uint SWP_NOACTIVATE = 0x0010;',
    '  public const uint SWP_SHOWWINDOW = 0x0040;',
    '',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct RECT {',
    '    public int Left;',
    '    public int Top;',
    '    public int Right;',
    '    public int Bottom;',
    '  }',
    '',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct MONITORINFO {',
    '    public int cbSize;',
    '    public RECT rcMonitor;',
    '    public RECT rcWork;',
    '    public uint dwFlags;',
    '  }',
    '',
    '  public sealed class WindowInfo {',
    '    public IntPtr Handle;',
    '    public uint ProcessId;',
    '    public string ProcessName;',
    '    public string Title;',
    '  }',
    '',
    '  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool IsWindowVisible(IntPtr hWnd);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool IsIconic(IntPtr hWnd);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool IsZoomed(IntPtr hWnd);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern int GetWindowLong(IntPtr hWnd, int nIndex);',
    '',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
    '  private static extern int GetWindowTextLength(IntPtr hWnd);',
    '',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
    '  private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern IntPtr GetForegroundWindow();',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);',
    '',
    '  [DllImport("user32.dll")]',
    '  public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern bool SetProcessDpiAwarenessContext(IntPtr value);',
    '',
    '  [DllImport("user32.dll")]',
    '  private static extern bool SetProcessDPIAware();',
    '',
    '  public static void EnablePerMonitorDpi() {',
    '    try {',
    '      SetProcessDpiAwarenessContext(new IntPtr(-4));',
    '      return;',
    '    } catch {',
    '    }',
    '    try {',
    '      SetProcessDPIAware();',
    '    } catch {',
    '    }',
    '  }',
    '',
    '  public static string NormalizeTitle(string title) {',
    '    if (string.IsNullOrEmpty(title)) return "";',
    '    StringBuilder sb = new StringBuilder(title.Length);',
    '    for (int i = 0; i < title.Length; i++) {',
    '      char c = title[i];',
    "      if (c == '\\u200B' || c == '\\u200C' || c == '\\u200D' || c == '\\uFEFF') continue;",
    '      sb.Append(c);',
    '    }',
    '    return sb.ToString().Trim();',
    '  }',
    '',
    '  public static bool IsGeminiAppModeTitle(string rawTitle) {',
    '    string norm = NormalizeTitle(rawTitle);',
    '    if (string.IsNullOrEmpty(norm)) return false;',
    '    if (norm.IndexOf("Microsoft Edge", StringComparison.OrdinalIgnoreCase) >= 0) return false;',
    '    if (norm.IndexOf("Google Chrome", StringComparison.OrdinalIgnoreCase) >= 0) return false;',
    '    if (norm.EndsWith("- Edge", StringComparison.OrdinalIgnoreCase)) return false;',
    '    if (norm.IndexOf("Gemini Enterprise", StringComparison.OrdinalIgnoreCase) >= 0) return true;',
    '    if (norm.IndexOf("business.gemini.google", StringComparison.OrdinalIgnoreCase) >= 0) return true;',
    '    return false;',
    '  }',
    '',
    '  public static bool TryGetWorkArea(IntPtr hwnd, out RECT workArea) {',
    '    workArea = new RECT();',
    '    IntPtr mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);',
    '    if (mon == IntPtr.Zero) return false;',
    '    MONITORINFO mi = new MONITORINFO();',
    '    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));',
    '    if (!GetMonitorInfo(mon, ref mi)) return false;',
    '    workArea = mi.rcWork;',
    '    return true;',
    '  }',
    '',
    '  public static List<WindowInfo> GetTopLevelWindows() {',
    '    List<WindowInfo> list = new List<WindowInfo>();',
    '    Dictionary<uint, string> procCache = new Dictionary<uint, string>();',
    '    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {',
    '      if (!IsWindowVisible(hWnd)) return true;',
    '      if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;',
    '      int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);',
    '      if ((exStyle & WS_EX_TOOLWINDOW) != 0) return true;',
    '      int len = GetWindowTextLength(hWnd);',
    '      if (len <= 0) return true;',
    '      StringBuilder sb = new StringBuilder(len + 1);',
    '      GetWindowText(hWnd, sb, sb.Capacity);',
    '      string title = sb.ToString();',
    '      if (string.IsNullOrEmpty(title)) return true;',
    '      uint pid = 0;',
    '      GetWindowThreadProcessId(hWnd, out pid);',
    '      if (pid == 0) return true;',
    '      string procName = null;',
    '      if (!procCache.TryGetValue(pid, out procName)) {',
    '        try {',
    '          using (Process p = Process.GetProcessById((int)pid)) {',
    '            procName = p.ProcessName;',
    '          }',
    '        } catch {',
    '          procName = "";',
    '        }',
    '        procCache[pid] = procName;',
    '      }',
    '      if (string.IsNullOrEmpty(procName)) return true;',
    '      WindowInfo info = new WindowInfo();',
    '      info.Handle = hWnd;',
    '      info.ProcessId = pid;',
    '      info.ProcessName = procName;',
    '      info.Title = title;',
    '      list.Add(info);',
    '      return true;',
    '    }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '',
    '  public static IntPtr FindVsCodeWindow(string hint) {',
    '    List<WindowInfo> wins = GetTopLevelWindows();',
    '    IntPtr fg = GetForegroundWindow();',
    '    IntPtr hintMatch = IntPtr.Zero;',
    '    IntPtr fgMatch = IntPtr.Zero;',
    '    IntPtr firstMatch = IntPtr.Zero;',
    '    bool hasHint = !string.IsNullOrEmpty(hint);',
    '',
    '    for (int i = 0; i < wins.Count; i++) {',
    '      WindowInfo w = wins[i];',
    '      bool isCode =',
    '        string.Equals(w.ProcessName, "Code", StringComparison.OrdinalIgnoreCase) ||',
    '        string.Equals(w.ProcessName, "Code - Insiders", StringComparison.OrdinalIgnoreCase) ||',
    '        string.Equals(w.ProcessName, "VSCodium", StringComparison.OrdinalIgnoreCase);',
    '      if (!isCode) continue;',
    '      if (firstMatch == IntPtr.Zero) firstMatch = w.Handle;',
    '      if (w.Handle == fg && fgMatch == IntPtr.Zero) fgMatch = w.Handle;',
    '      if (hasHint && hintMatch == IntPtr.Zero &&',
    '          w.Title.IndexOf(hint, StringComparison.OrdinalIgnoreCase) >= 0) {',
    '        hintMatch = w.Handle;',
    '      }',
    '    }',
    '',
    '    if (hintMatch != IntPtr.Zero) return hintMatch;',
    '    if (fgMatch != IntPtr.Zero) return fgMatch;',
    '    return firstMatch;',
    '  }',
    '',
    '  public static IntPtr FindGeminiChatWindow() {',
    '    List<WindowInfo> wins = GetTopLevelWindows();',
    '    IntPtr fg = GetForegroundWindow();',
    '    IntPtr fgMatch = IntPtr.Zero;',
    '    IntPtr firstMatch = IntPtr.Zero;',
    '',
    '    for (int i = 0; i < wins.Count; i++) {',
    '      WindowInfo w = wins[i];',
    '      bool isBrowser =',
    '        string.Equals(w.ProcessName, "msedge", StringComparison.OrdinalIgnoreCase) ||',
    '        string.Equals(w.ProcessName, "chrome", StringComparison.OrdinalIgnoreCase);',
    '      if (!isBrowser) continue;',
    '      if (!IsGeminiAppModeTitle(w.Title)) continue;',
    '',
    '      if (w.Handle == fg) {',
    '        fgMatch = w.Handle;',
    '        break;',
    '      }',
    '      if (firstMatch == IntPtr.Zero) {',
    '        firstMatch = w.Handle;',
    '      }',
    '    }',
    '',
    '    return fgMatch != IntPtr.Zero ? fgMatch : firstMatch;',
    '  }',
    '',
    '  public static bool SnapSideBySide(IntPtr codeHwnd, IntPtr chatHwnd, double chatRatio) {',
    '    if (codeHwnd == IntPtr.Zero || chatHwnd == IntPtr.Zero) return false;',
    '    if (IsIconic(codeHwnd)) {',
    '      ShowWindow(codeHwnd, SW_RESTORE);',
    '    }',
    '',
    '    RECT rc;',
    '    if (!TryGetWorkArea(codeHwnd, out rc)) return false;',
    '',
    '    int workW = rc.Right - rc.Left;',
    '    int workH = rc.Bottom - rc.Top;',
    '    if (workW <= 0 || workH <= 0) return false;',
    '',
    '    int chatW = (int)Math.Round(workW * chatRatio);',
    '    int codeW = workW - chatW;',
    '    if (codeW <= 0 || chatW <= 0) return false;',
    '',
    '    IntPtr targetMon = MonitorFromWindow(codeHwnd, MONITOR_DEFAULTTONEAREST);',
    '',
    '    if (IsZoomed(codeHwnd) || IsIconic(codeHwnd)) {',
    '      ShowWindow(codeHwnd, SW_RESTORE);',
    '    }',
    '    if (!SetWindowPos(codeHwnd, IntPtr.Zero, rc.Left, rc.Top, codeW, workH, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW)) {',
    '      MoveWindow(codeHwnd, rc.Left, rc.Top, codeW, workH, true);',
    '    }',
    '',
    '    IntPtr chatMonBefore = MonitorFromWindow(chatHwnd, MONITOR_DEFAULTTONEAREST);',
    '    if (IsZoomed(chatHwnd) || IsIconic(chatHwnd)) {',
    '      ShowWindow(chatHwnd, SW_RESTORE);',
    '    }',
    '    if (!SetWindowPos(chatHwnd, IntPtr.Zero, rc.Left + codeW, rc.Top, chatW, workH, SWP_NOZORDER | SWP_SHOWWINDOW)) {',
    '      MoveWindow(chatHwnd, rc.Left + codeW, rc.Top, chatW, workH, true);',
    '    }',
    '    if (chatMonBefore != targetMon) {',
    '      SetWindowPos(chatHwnd, IntPtr.Zero, rc.Left + codeW, rc.Top, chatW, workH, SWP_NOZORDER | SWP_SHOWWINDOW);',
    '    }',
    '',
    '    uint raiseFlags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;',
    '    SetWindowPos(codeHwnd, HWND_TOPMOST, 0, 0, 0, 0, raiseFlags | SWP_NOACTIVATE);',
    '    SetWindowPos(codeHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, raiseFlags | SWP_NOACTIVATE);',
    '    SetWindowPos(chatHwnd, HWND_TOPMOST, 0, 0, 0, 0, raiseFlags);',
    '    SetWindowPos(chatHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, raiseFlags);',
    '    SetForegroundWindow(chatHwnd);',
    '    return true;',
    '  }',
    '}',
    "'@",
    '',
    "if (-not ('GeminiIdeSnapWin32' -as [type])) {",
    '  Add-Type -TypeDefinition $cs -Language CSharp',
    '}',
    '',
    '[GeminiIdeSnapWin32]::EnablePerMonitorDpi()',
    '$codeHwnd = [GeminiIdeSnapWin32]::FindVsCodeWindow($hint)',
    '$chatHwnd = [GeminiIdeSnapWin32]::FindGeminiChatWindow()',
    '',
    '$attempt = 0',
    'while ($chatHwnd -eq [IntPtr]::Zero -and $attempt -lt $maxAttempts) {',
    '  Start-Sleep -Milliseconds 250',
    '  $attempt++',
    '  $chatHwnd = [GeminiIdeSnapWin32]::FindGeminiChatWindow()',
    '}',
    '',
    'if ($codeHwnd -eq [IntPtr]::Zero) {',
    '  $codeHwnd = [GeminiIdeSnapWin32]::FindVsCodeWindow($hint)',
    '}',
    '',
    'if ($codeHwnd -eq [IntPtr]::Zero) { exit 3 }',
    'if ($chatHwnd -eq [IntPtr]::Zero) { exit 2 }',
    'if ([GeminiIdeSnapWin32]::SnapSideBySide($codeHwnd, $chatHwnd, $chatRatio)) { exit 0 }',
    'exit 1',
  ].join('\n');
}
