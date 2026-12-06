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
