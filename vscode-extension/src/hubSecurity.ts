import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Shared error type
// ---------------------------------------------------------------------------

export class HubHttpError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, message: string, code: string = 'hub_error') {
    super(message);
    this.name = 'HubHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function getHubStateDir(): string {
  return path.join(os.homedir(), '.gemini-enterprise-ide');
}

// ---------------------------------------------------------------------------
// Layer 1: Origin guard + CORS (no wildcard, ever)
// ---------------------------------------------------------------------------

export const DEFAULT_CORS_ALLOW_HEADERS =
  'content-type, authorization, accept, mcp-session-id, mcp-protocol-version, last-event-id';

const CORS_EXPOSE_HEADERS = 'mcp-session-id, mcp-protocol-version';
const EXTENSION_ORIGIN_RE = /^(?:chrome|moz|safari-web)-extension:\/\/[A-Za-z0-9._-]+$/i;
const HEADER_TOKEN_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_REFLECTED_HEADERS = 32;

export interface OriginGuardResult {
  allowed: boolean;
  isExtensionOrigin: boolean;
  corsOrigin: string | null;
  statusCode?: number;
  error?: string;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export function evaluateOriginGuard(req: http.IncomingMessage): OriginGuardResult {
  const rawOrigin = firstHeaderValue(req.headers.origin);
  if (rawOrigin === undefined || rawOrigin.trim().length === 0) {
    return { allowed: true, isExtensionOrigin: false, corsOrigin: null };
  }
  const origin = rawOrigin.trim();
  if (EXTENSION_ORIGIN_RE.test(origin)) {
    return { allowed: true, isExtensionOrigin: true, corsOrigin: origin };
  }
  return {
    allowed: false,
    isExtensionOrigin: false,
    corsOrigin: null,
    statusCode: 403,
    error: 'Cross-origin web requests to loopback MCP Hub are forbidden',
  };
}

function sanitizeRequestedHeaders(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (!HEADER_TOKEN_RE.test(name)) continue;
    if (!out.includes(name)) out.push(name);
    if (out.length >= MAX_REFLECTED_HEADERS) break;
  }
  return out;
}

export function applyGuardedCorsHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  guard: OriginGuardResult,
): void {
  if (res.headersSent) return;
  res.setHeader('Vary', 'Origin');
  if (!guard.allowed || !guard.corsOrigin) return;

  const allowHeaders = DEFAULT_CORS_ALLOW_HEADERS.split(',').map(h => h.trim());
  const requested = sanitizeRequestedHeaders(firstHeaderValue(req.headers['access-control-request-headers']));
  for (const h of requested) {
    if (!allowHeaders.includes(h)) allowHeaders.push(h);
  }

  res.setHeader('Access-Control-Allow-Origin', guard.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', allowHeaders.join(', '));
  res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
}

// ---------------------------------------------------------------------------
// Bounded JSON body reader
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

export function readBoundedJsonBody(
  req: http.IncomingMessage,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<{ raw: string; parsed: unknown }> {
  return new Promise((resolve, reject) => {
    const declared = Number(firstHeaderValue(req.headers['content-length']));
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      reject(new HubHttpError(413, `Request body exceeds ${maxBytes} bytes`, 'body_too_large'));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        // Keep draining (discarding) so the caller can still send a 413 response.
        fail(new HubHttpError(413, `Request body exceeds ${maxBytes} bytes`, 'body_too_large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('error', err => fail(err));
    req.on('aborted', () => fail(new HubHttpError(400, 'Request aborted by client', 'aborted')));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      let raw = Buffer.concat(chunks, total).toString('utf8');
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      if (raw.trim().length === 0) {
        reject(new HubHttpError(400, 'Empty request body; expected JSON', 'invalid_json'));
        return;
      }
      try {
        resolve({ raw, parsed: JSON.parse(raw) as unknown });
      } catch (err) {
        reject(new HubHttpError(400, `Invalid JSON body: ${(err as Error).message}`, 'invalid_json'));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Layer 2: Bearer auth with brute-force limiter
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[0-9a-f]{64}$/i;
const AUTH_MAX_FAILURES = 10;
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_MAX_TRACKED_IPS = 256;

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function writeFileAtomicSync(target: string, content: string, mode: number): void {
  const tmp = path.join(path.dirname(target), `.ge-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file may not exist
    }
    throw err;
  }
  try {
    fs.chmodSync(target, mode);
  } catch {
    // best-effort on Windows
  }
}

export class HubAuthManager {
  private readonly tokenFilePath: string;
  private enabled: boolean;
  private token: string | null = null;
  private readonly failures = new Map<string, number[]>();

  constructor(opts?: { tokenFilePath?: string; enabled?: boolean }) {
    this.tokenFilePath = opts?.tokenFilePath ?? path.join(getHubStateDir(), 'hub-token');
    this.enabled = opts?.enabled ?? true;
  }

  getToken(): string {
    if (this.token === null) this.token = this.loadOrCreateToken();
    return this.token;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(v: boolean): void {
    this.enabled = Boolean(v);
  }

  rotateToken(): string {
    const fresh = crypto.randomBytes(32).toString('hex');
    this.persistToken(fresh);
    this.token = fresh;
    this.failures.clear();
    return fresh;
  }

  isLoopbackRemote(req: http.IncomingMessage): boolean {
    const addr = req.socket?.remoteAddress;
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }

  verifyRequest(req: http.IncomingMessage): { ok: boolean; statusCode?: number; error?: string } {
    if (!this.enabled) return { ok: true };

    const ip = req.socket?.remoteAddress ?? 'unknown';
    const now = Date.now();
    const recent = this.getRecentFailures(ip, now);
    if (recent.length >= AUTH_MAX_FAILURES) {
      return { ok: false, statusCode: 429, error: 'Too many failed authentication attempts; retry later' };
    }

    const presented = this.extractToken(req);
    if (presented === null) {
      this.recordFailure(ip, recent, now);
      return { ok: false, statusCode: 401, error: 'Missing bearer token (Authorization: Bearer <token>)' };
    }

    const expectedDigest = sha256(this.getToken());
    const presentedDigest = sha256(presented);
    if (crypto.timingSafeEqual(expectedDigest, presentedDigest)) {
      this.failures.delete(ip);
      return { ok: true };
    }

    this.recordFailure(ip, recent, now);
    return { ok: false, statusCode: 401, error: 'Invalid bearer token' };
  }

  private extractToken(req: http.IncomingMessage): string | null {
    const header = firstHeaderValue(req.headers.authorization);
    if (typeof header === 'string') {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
      if (m) return m[1];
    }
    if (typeof req.url === 'string' && req.url.includes('token=')) {
      try {
        const q = new URL(req.url, 'http://127.0.0.1').searchParams.get('token');
        if (q && q.length > 0) return q;
      } catch {
        // malformed URL
      }
    }
    return null;
  }

  private getRecentFailures(ip: string, now: number): number[] {
    const list = this.failures.get(ip);
    if (!list) return [];
    const recent = list.filter(t => now - t < AUTH_WINDOW_MS);
    if (recent.length === 0) {
      this.failures.delete(ip);
    } else if (recent.length !== list.length) {
      this.failures.set(ip, recent);
    }
    return recent;
  }

  private recordFailure(ip: string, recent: number[], now: number): void {
    const next = [...recent, now].slice(-AUTH_MAX_FAILURES);
    this.failures.delete(ip); // refresh LRU position
    this.failures.set(ip, next);
    while (this.failures.size > AUTH_MAX_TRACKED_IPS) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  private loadOrCreateToken(): string {
    try {
      const existing = fs.readFileSync(this.tokenFilePath, 'utf8').trim();
      if (TOKEN_RE.test(existing)) return existing.toLowerCase();
    } catch {
      // missing or unreadable -> generate below
    }
    const fresh = crypto.randomBytes(32).toString('hex');
    try {
      this.persistToken(fresh);
    } catch {
      // Unwritable home dir: keep an in-memory token for this session.
    }
    return fresh;
  }

  private persistToken(token: string): void {
    const dir = path.dirname(this.tokenFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best-effort on Windows
    }
    writeFileAtomicSync(this.tokenFilePath, `${token}\n`, 0o600);
  }
}

// ---------------------------------------------------------------------------
// Layer 3: Path & file jail helpers
// ---------------------------------------------------------------------------

const DRIVE_SEGMENT_RE = /^[A-Za-z]:$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function validateRawPathHygiene(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new HubHttpError(400, 'Path must be a string', 'invalid_path');
  }
  if (rawPath.includes('\0')) {
    throw new HubHttpError(400, 'Forbidden NUL byte in path', 'invalid_path');
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new HubHttpError(400, 'Forbidden control character in path', 'invalid_path');
  }
  const segments = rawPath.split(/[\\/]/);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.length === 0 || seg === '.' || seg === '..') continue;
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new HubHttpError(400, `Forbidden trailing dot/space in path segment: "${seg}"`, 'invalid_path');
    }
    if (seg.includes(':') && !(i === 0 && DRIVE_SEGMENT_RE.test(seg))) {
      throw new HubHttpError(400, `Forbidden colon/ADS in path: "${rawPath}"`, 'invalid_path');
    }
  }
  return rawPath;
}

function samePath(a: string, b: string): boolean {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

export async function isSymlinkOrJunction(filePath: string): Promise<boolean> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(filePath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return true;
  if (process.platform !== 'win32') return false;
  // Mount points / junctions not surfaced by lstat: compare the final component's real path.
  try {
    const abs = path.resolve(filePath);
    const real = await fs.promises.realpath(abs);
    const parentReal = await fs.promises.realpath(path.dirname(abs));
    const expected = path.join(parentReal, path.basename(abs));
    return !samePath(real, expected);
  } catch {
    return false;
  }
}

export function isHardlinkedFile(stat: fs.Stats): boolean {
  return stat.isFile() && stat.nlink > 1;
}

const SENSITIVE_EXACT_NAMES = new Set(['.env', 'credentials.json', '.npmrc', '.pypirc']);
const SENSITIVE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.secret'];
const SENSITIVE_PREFIXES = ['.env.', 'id_rsa', 'id_ed25519', 'secrets.'];

function isSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (SENSITIVE_PREFIXES.some(p => lower.startsWith(p))) return true;
  return SENSITIVE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

export function isSensitiveWorkspacePath(resolvedPath: string, relPosix: string): boolean {
  const relSegments = relPosix.split(/[\\/]/).filter(s => s.length > 0 && s !== '.');
  if (relSegments.some(s => s.toLowerCase() === '.git')) return true;
  const relBase = relSegments.length > 0 ? relSegments[relSegments.length - 1] : '';
  if (relBase && isSensitiveName(relBase)) return true;
  const resolvedBase = path.basename(resolvedPath);
  return resolvedBase.length > 0 && isSensitiveName(resolvedBase);
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function atomicWriteFile(targetPath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(targetPath);
  const tmp = path.join(dir, `.ge-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let mode: number | undefined;
  try {
    const st = await fs.promises.stat(targetPath);
    if (st.isFile()) mode = st.mode & 0o777;
  } catch {
    // new file
  }
  try {
    await fs.promises.writeFile(tmp, content, { flag: 'wx', mode: mode ?? 0o666 });
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmp, targetPath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (process.platform === 'win32' && RENAME_RETRY_CODES.has(code) && attempt < 4) {
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export function ensureEmptyGitHooksDir(baseDir?: string): string {
  const hooksDir = path.join(baseDir ?? getHubStateDir(), 'empty-hooks');
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(hooksDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new HubHttpError(500, `Git hooks sandbox is not a plain directory: ${hooksDir}`, 'hooks_dir_invalid');
  }
  if (fs.readdirSync(hooksDir).length > 0) {
    throw new HubHttpError(500, `Git hooks sandbox must stay empty: ${hooksDir}`, 'hooks_dir_not_empty');
  }
  return hooksDir;
}

export function getSafeGitPrefixArgs(hooksDir?: string): string[] {
  const dir = (hooksDir ?? ensureEmptyGitHooksDir()).replace(/\\/g, '/');
  return ['-c', `core.hooksPath=${dir}`, '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=false'];
}

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LANG', 'LC_ALL', 'TERM', 'NODE_ENV', 'FORCE_COLOR',
  'NO_COLOR', 'CI', 'PYTHONPATH', 'VIRTUAL_ENV', 'GOPATH', 'CARGO_HOME', 'RUSTUP_HOME', 'APPDATA',
  'LOCALAPPDATA', 'WINDIR',
];
const SAFE_ENV_KEYS_UPPER = new Set(SAFE_ENV_KEYS.map(k => k.toUpperCase()));
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildSafeSubprocessEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const isWin = process.platform === 'win32';
  for (const key of Object.keys(process.env)) {
    const allowed = isWin ? SAFE_ENV_KEYS_UPPER.has(key.toUpperCase()) : SAFE_ENV_KEYS.includes(key);
    const value = process.env[key];
    if (allowed && typeof value === 'string') env[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (!ENV_KEY_RE.test(key) || typeof value !== 'string' || value.includes('\0')) continue;
      env[key] = value;
    }
  }
  return env;
}

// ---------------------------------------------------------------------------
// Layer 4: Secret redaction
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED_SECRET]';
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$(?![\s\S]))/g;
const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{35}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]+/g,
  /\bge_sec_[A-Za-z0-9_-]+/g,
];
const URI_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi;
const MIN_EXTRA_SECRET_LEN = 12;

export function redactSecrets(text: string, extraSecrets?: string[]): { text: string; count: number } {
  if (typeof text !== 'string' || text.length === 0) return { text: typeof text === 'string' ? text : '', count: 0 };
  let out = text;
  let count = 0;

  if (extraSecrets) {
    const unique = [...new Set(extraSecrets.filter(s => typeof s === 'string' && s.length >= MIN_EXTRA_SECRET_LEN))];
    unique.sort((a, b) => b.length - a.length);
    for (const secret of unique) {
      const parts = out.split(secret);
      if (parts.length > 1) {
        count += parts.length - 1;
        out = parts.join(REDACTED);
      }
    }
  }

  // State-tracked PEM handling: a BEGIN without END (truncated output) redacts to end of text.
  out = out.replace(PEM_BLOCK_RE, () => {
    count++;
    return '[REDACTED_PRIVATE_KEY]';
  });

  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return REDACTED;
    });
  }

  out = out.replace(URI_CREDENTIALS_RE, (_m, scheme: string) => {
    count++;
    return `${scheme}[REDACTED_CREDENTIALS]@`;
  });

  return { text: out, count };
}

export function redactToolResult<T extends { content: Array<{ type: string; text?: string; [k: string]: unknown }> }>(
  result: T,
  extraSecrets?: string[],
): { result: T; redactedCount: number } {
  if (!result || !Array.isArray(result.content)) return { result, redactedCount: 0 };
  let redactedCount = 0;
  const content = result.content.map(item => {
    if (item && item.type === 'text' && typeof item.text === 'string') {
      const r = redactSecrets(item.text, extraSecrets);
      if (r.count === 0) return item;
      redactedCount += r.count;
      return { ...item, text: r.text };
    }
    return item;
  });
  if (redactedCount === 0) return { result, redactedCount: 0 };
  return { result: { ...result, content } as T, redactedCount };
}

// ---------------------------------------------------------------------------
// Layer 5: Audit log + metrics
// ---------------------------------------------------------------------------

export interface HubSecurityMetrics {
  blockedOrigins: number;
  blockedAuth: number;
  blockedPaths: number;
  redactedSecrets: number;
}

export interface HubAuditEntryInput {
  event: string;
  tool?: string;
  ok?: boolean;
  durationMs?: number;
  remote?: string;
  detail?: Record<string, unknown>;
}

export interface HubAuditEntry extends HubAuditEntryInput {
  ts: number;
}

const AUDIT_RECENT_CAP = 500;

export class HubAuditLogger {
  private readonly logDir: string | null;
  private readonly logFile: string | null;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly recent: HubAuditEntry[] = [];
  private readonly metrics: HubSecurityMetrics = { blockedOrigins: 0, blockedAuth: 0, blockedPaths: 0, redactedSecrets: 0 };
  private writeChain: Promise<void> = Promise.resolve();
  private currentSize = -1;
  private dirReady = false;

  constructor(opts?: { logDir?: string | null; maxBytes?: number; maxFiles?: number }) {
    this.logDir = opts?.logDir === null ? null : (opts?.logDir ?? path.join(getHubStateDir(), 'audit'));
    this.logFile = this.logDir ? path.join(this.logDir, 'hub-audit.log') : null;
    this.maxBytes = Math.max(4096, Math.floor(opts?.maxBytes ?? 5 * 1024 * 1024));
    this.maxFiles = Math.max(1, Math.min(20, Math.floor(opts?.maxFiles ?? 3)));
  }

  record(eventOrEntry: string | HubAuditEntryInput, detail?: Record<string, unknown>): void {
    const input: HubAuditEntryInput =
      typeof eventOrEntry === 'string' ? { event: eventOrEntry, detail } : { ...eventOrEntry };
    if (typeof eventOrEntry !== 'string' && detail) input.detail = { ...(input.detail ?? {}), ...detail };

    let line: string;
    let entry: HubAuditEntry;
    try {
      const raw = JSON.stringify({ ts: Date.now(), ...input });
      const redacted = redactSecrets(raw).text;
      entry = JSON.parse(redacted) as HubAuditEntry;
      line = `${redacted}\n`;
    } catch {
      entry = { ts: Date.now(), event: String(input.event ?? 'unknown') };
      line = `${JSON.stringify(entry)}\n`;
    }

    this.recent.push(entry);
    if (this.recent.length > AUDIT_RECENT_CAP) this.recent.splice(0, this.recent.length - AUDIT_RECENT_CAP);

    if (this.logFile) {
      this.writeChain = this.writeChain.then(() => this.appendLine(line)).catch(() => undefined);
    }
  }

  incBlockedOrigin(): void {
    this.metrics.blockedOrigins++;
  }

  incBlockedAuth(): void {
    this.metrics.blockedAuth++;
  }

  incBlockedPath(): void {
    this.metrics.blockedPaths++;
  }

  addRedactedSecrets(n: number): void {
    if (Number.isFinite(n) && n > 0) this.metrics.redactedSecrets += Math.floor(n);
  }

  getMetrics(): HubSecurityMetrics {
    return { ...this.metrics };
  }

  /** Most recent entries, oldest first. */
  getRecent(limit: number = 50): HubAuditEntry[] {
    const n = Math.max(0, Math.min(AUDIT_RECENT_CAP, Math.floor(limit)));
    return n === 0 ? [] : this.recent.slice(-n).map(e => ({ ...e }));
  }

  /** Resolves once all pending log writes have been attempted. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private async appendLine(line: string): Promise<void> {
    if (!this.logFile || !this.logDir) return;
    if (!this.dirReady) {
      await fs.promises.mkdir(this.logDir, { recursive: true, mode: 0o700 });
      this.dirReady = true;
    }
    if (this.currentSize < 0) {
      try {
        this.currentSize = (await fs.promises.stat(this.logFile)).size;
      } catch {
        this.currentSize = 0;
      }
    }
    const bytes = Buffer.byteLength(line, 'utf8');
    if (this.currentSize > 0 && this.currentSize + bytes > this.maxBytes) {
      await this.rotate();
    }
    await fs.promises.appendFile(this.logFile, line, { encoding: 'utf8', mode: 0o600 });
    this.currentSize += bytes;
  }

  private async rotate(): Promise<void> {
    if (!this.logFile) return;
    const base = this.logFile;
    if (this.maxFiles <= 1) {
      await fs.promises.unlink(base).catch(() => undefined);
    } else {
      await fs.promises.unlink(`${base}.${this.maxFiles - 1}`).catch(() => undefined);
      for (let i = this.maxFiles - 2; i >= 1; i--) {
        await fs.promises.rename(`${base}.${i}`, `${base}.${i + 1}`).catch(() => undefined);
      }
      await fs.promises.rename(base, `${base}.1`).catch(() => undefined);
    }
    this.currentSize = 0;
  }
}

// ---------------------------------------------------------------------------
// Undo snapshots
// ---------------------------------------------------------------------------

export interface UndoSnapshot {
  undoId: string;
  path: string;
  existedBefore: boolean;
  createdAt: number;
  sizeBytes: number;
}

const MAX_UNDO_SNAPSHOT_BYTES = 16 * 1024 * 1024;

export class UndoManager {
  private readonly maxSnapshots: number;
  private readonly configuredDir: string | undefined;
  private snapshotDir: string | null = null;
  private readonly snapshots: UndoSnapshot[] = [];

  constructor(opts?: { maxSnapshots?: number; snapshotDir?: string }) {
    this.maxSnapshots = Math.max(1, Math.min(1000, Math.floor(opts?.maxSnapshots ?? 20)));
    this.configuredDir = opts?.snapshotDir;
  }

  async captureBeforeMutation(filePath: string): Promise<UndoSnapshot> {
    const abs = path.resolve(filePath);
    const undoId = `undo_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    let st: fs.Stats | null = null;
    try {
      st = await fs.promises.lstat(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    let snapshot: UndoSnapshot;
    if (st === null) {
      snapshot = { undoId, path: abs, existedBefore: false, createdAt: Date.now(), sizeBytes: 0 };
    } else {
      if (!st.isFile()) {
        throw new HubHttpError(400, `Undo snapshots only support regular files: ${abs}`, 'undo_not_file');
      }
      if (st.size > MAX_UNDO_SNAPSHOT_BYTES) {
        throw new HubHttpError(413, `File too large for undo snapshot (${st.size} bytes): ${abs}`, 'undo_too_large');
      }
      const content = await fs.promises.readFile(abs);
      const dir = await this.ensureSnapshotDir();
      await fs.promises.writeFile(path.join(dir, `${undoId}.bin`), content, { mode: 0o600, flag: 'wx' });
      snapshot = { undoId, path: abs, existedBefore: true, createdAt: Date.now(), sizeBytes: content.length };
    }

    this.snapshots.push(snapshot);
    while (this.snapshots.length > this.maxSnapshots) {
      const evicted = this.snapshots.shift();
      if (evicted) await this.removeSnapshotFile(evicted);
    }
    return { ...snapshot };
  }

  async undo(undoId: string): Promise<{ ok: boolean; path: string; restoredAction: 'restored' | 'deleted' }> {
    const idx = this.snapshots.findIndex(s => s.undoId === undoId);
    if (idx === -1) {
      throw new HubHttpError(404, `Unknown or expired undoId: ${String(undoId)}`, 'undo_not_found');
    }
    const snap = this.snapshots[idx];

    if (await isSymlinkOrJunction(snap.path)) {
      throw new HubHttpError(403, `Refusing to undo through a symlink/junction: ${snap.path}`, 'undo_symlink');
    }

    let restoredAction: 'restored' | 'deleted';
    if (snap.existedBefore) {
      const content = await fs.promises.readFile(this.snapshotFile(snap));
      await fs.promises.mkdir(path.dirname(snap.path), { recursive: true });
      await atomicWriteFile(snap.path, content);
      restoredAction = 'restored';
    } else {
      try {
        const st = await fs.promises.lstat(snap.path);
        if (!st.isFile()) {
          throw new HubHttpError(409, `Path is no longer a regular file: ${snap.path}`, 'undo_conflict');
        }
        await fs.promises.unlink(snap.path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      restoredAction = 'deleted';
    }

    this.snapshots.splice(idx, 1);
    await this.removeSnapshotFile(snap);
    return { ok: true, path: snap.path, restoredAction };
  }

  list(): UndoSnapshot[] {
    return this.snapshots.map(s => ({ ...s }));
  }

  count(): number {
    return this.snapshots.length;
  }

  /** Removes the snapshot directory created by this manager (only when auto-created). */
  async dispose(): Promise<void> {
    const dir = this.snapshotDir;
    this.snapshots.length = 0;
    this.snapshotDir = null;
    if (dir && !this.configuredDir) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private snapshotFile(snap: UndoSnapshot): string {
    return path.join(this.snapshotDir ?? '', `${snap.undoId}.bin`);
  }

  private async removeSnapshotFile(snap: UndoSnapshot): Promise<void> {
    if (!snap.existedBefore || !this.snapshotDir) return;
    await fs.promises.unlink(this.snapshotFile(snap)).catch(() => undefined);
  }

  private async ensureSnapshotDir(): Promise<string> {
    if (this.snapshotDir) return this.snapshotDir;
    if (this.configuredDir) {
      await fs.promises.mkdir(this.configuredDir, { recursive: true, mode: 0o700 });
      this.snapshotDir = this.configuredDir;
    } else {
      this.snapshotDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ge-hub-undo-'));
    }
    return this.snapshotDir;
  }
}
