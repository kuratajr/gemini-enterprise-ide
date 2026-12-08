import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSafeSubprocessEnv,
  isHardlinkedFile,
  isSensitiveWorkspacePath,
  isSymlinkOrJunction,
  redactSecrets,
} from './hubSecurity.ts';
import { killProcessTree } from './hubExecAndJobs.ts';

// ---------------------------------------------------------------------------
// Shared Contracts (v0.8.0 Hyper-Speed Hub Engine — pure Node.js, zero vscode)
// ---------------------------------------------------------------------------

export interface FastFileListResult {
  files: string[];
  truncated: boolean;
  engine: 'rg' | 'node';
  durationMs: number;
}

export interface BatchReadFileResultItem {
  path: string;
  ok: boolean;
  content?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
  cached?: boolean;
  error?: string;
}

export interface HubFastCacheStats {
  entries: number;
  hits: number;
  misses: number;
  totalBytes: number;
}

// ---------------------------------------------------------------------------
// Internal constants & helpers
// ---------------------------------------------------------------------------

const DEFAULT_CACHE_MAX_ENTRIES = 128;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_CACHE_TTL_MS = 2500;
const DEFAULT_DIR_LIST_MAX_ENTRIES = 32;
const DEFAULT_DIR_LIST_TTL_MS = 2000;
const RG_PATH_CACHE_TTL_MS = 5000;

const DEFAULT_BATCH_CONCURRENCY = 10;
const MAX_BATCH_CONCURRENCY = 20;
const DEFAULT_BATCH_MAX_TOTAL_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_BATCH_MAX_FILE_BYTES = 256 * 1024; // 256 KiB

const NODE_BFS_CONCURRENCY = 16;
const RG_LIST_TIMEOUT_MS = 15_000;
const MAX_RG_LIST_LINE_BYTES = 32 * 1024;
const RG_EARLY_KILL_CLOSE_GRACE_MS = 2000;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CMD_SHIM_UNSAFE_RE = /[\r\n\0"&|<>^%!]/;

const RG_SENSITIVE_GLOBS: readonly string[] = [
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

function normalizePathKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function toPosixRelative(baseDir: string, fullPath: string): string {
  const rel = path.relative(baseDir, fullPath);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const maxScan = Math.min(4, buf.length);
  for (let back = 1; back <= maxScan; back++) {
    const b = buf[buf.length - back];
    if ((b & 0x80) === 0) return buf; // ASCII
    if ((b & 0xc0) === 0xc0) {
      let expected = 2;
      if ((b & 0xf8) === 0xf0) expected = 4;
      else if ((b & 0xf0) === 0xe0) expected = 3;
      return back < expected ? buf.subarray(0, buf.length - back) : buf;
    }
  }
  return buf;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { text: string; bytes: number } {
  if (maxBytes <= 0 || text.length === 0) return { text: '', bytes: 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, bytes: buf.length };
  const sliced = trimIncompleteTrailingUtf8(buf.subarray(0, maxBytes));
  return { text: sliced.toString('utf8'), bytes: sliced.length };
}

// ---------------------------------------------------------------------------
// 1. HubFastCache — LRU + mtime/size-verified + TTL Hot File Cache
// ---------------------------------------------------------------------------

interface CacheEntry {
  text: string;
  mtimeMs: number;
  size: number;
  bytes: number;
  cachedAt: number;
}

interface DirListCacheEntry {
  result: unknown;
  dirMtimeMs?: number;
  cachedAt: number;
}

export class HubFastCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private readonly dirListMaxEntries: number;
  private readonly dirListTtlMs: number;
  private readonly map = new Map<string, CacheEntry>();
  private readonly dirMap = new Map<string, DirListCacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(opts?: {
    maxEntries?: number;
    maxTotalBytes?: number;
    ttlMs?: number;
    dirListMaxEntries?: number;
    dirListTtlMs?: number;
  }) {
    this.maxEntries = clampInt(opts?.maxEntries, 1, 100_000, DEFAULT_CACHE_MAX_ENTRIES);
    this.maxTotalBytes = clampInt(
      opts?.maxTotalBytes,
      1,
      512 * 1024 * 1024,
      DEFAULT_CACHE_MAX_TOTAL_BYTES,
    );
    this.ttlMs = clampInt(opts?.ttlMs, 0, 24 * 60 * 60 * 1000, DEFAULT_CACHE_TTL_MS);
    this.dirListMaxEntries = clampInt(
      opts?.dirListMaxEntries,
      1,
      10_000,
      DEFAULT_DIR_LIST_MAX_ENTRIES,
    );
    this.dirListTtlMs = clampInt(
      opts?.dirListTtlMs,
      0,
      24 * 60 * 60 * 1000,
      DEFAULT_DIR_LIST_TTL_MS,
    );
  }

  getFile(absPath: string, mtimeMs: number, size: number): string | null {
    const key = normalizePathKey(absPath);
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    const now = Date.now();
    if (now - entry.cachedAt > this.ttlMs || entry.mtimeMs !== mtimeMs || entry.size !== size) {
      this.map.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.misses++;
      return null;
    }

    // Refresh LRU order (move to most-recently-used tail of Map)
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.text;
  }

  setFile(absPath: string, mtimeMs: number, size: number, text: string): void {
    const key = normalizePathKey(absPath);
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    }

    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.maxTotalBytes) {
      return;
    }

    while (
      this.map.size > 0 &&
      (this.map.size >= this.maxEntries || this.totalBytes + bytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      }
    }

    this.map.set(key, {
      text,
      mtimeMs,
      size,
      bytes,
      cachedAt: Date.now(),
    });
    this.totalBytes += bytes;
  }

  getDirList<T = unknown>(key: string, dirMtimeMs?: number): T | null {
    const entry = this.dirMap.get(key);
    if (!entry) return null;

    const now = Date.now();
    if (
      now - entry.cachedAt > this.dirListTtlMs ||
      (dirMtimeMs !== undefined && entry.dirMtimeMs !== undefined && entry.dirMtimeMs !== dirMtimeMs)
    ) {
      this.dirMap.delete(key);
      return null;
    }

    // Refresh LRU order (move to most-recently-used tail of Map)
    this.dirMap.delete(key);
    this.dirMap.set(key, entry);
    return entry.result as T;
  }

  setDirList<T = unknown>(key: string, result: T, dirMtimeMs?: number): void {
    if (this.dirMap.has(key)) {
      this.dirMap.delete(key);
    }

    while (this.dirMap.size >= this.dirListMaxEntries) {
      const oldestKey = this.dirMap.keys().next().value;
      if (oldestKey === undefined) break;
      this.dirMap.delete(oldestKey);
    }

    this.dirMap.set(key, {
      result,
      dirMtimeMs,
      cachedAt: Date.now(),
    });
  }

  invalidateAllDirs(): void {
    this.dirMap.clear();
  }

  invalidatePath(absPath: string): void {
    const key = normalizePathKey(absPath);
    const existing = this.map.get(key);
    if (!existing) return;
    this.map.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  clear(): void {
    this.map.clear();
    this.dirMap.clear();
    this.totalBytes = 0;
  }

  getStats(): HubFastCacheStats {
    return {
      entries: this.map.size,
      hits: this.hits,
      misses: this.misses,
      totalBytes: this.totalBytes,
    };
  }
}

// ---------------------------------------------------------------------------
// 2. Native Rust Ripgrep discovery + listWorkspaceFilesFast (with Node BFS)
// ---------------------------------------------------------------------------

function getPathEnvValue(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') return v;
    }
    return '';
  }
  return typeof env.PATH === 'string' ? env.PATH : '';
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableFromPath(
  binaryName: string,
  excludeDirs: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathStr = getPathEnvValue(env);
  if (!pathStr) return null;

  const excluded = new Set(excludeDirs.map(normalizePathKey));
  const candidates =
    process.platform === 'win32'
      ? [`${binaryName}.exe`, `${binaryName}.com`, `${binaryName}.cmd`, `${binaryName}.bat`]
      : [binaryName];

  for (const rawDir of pathStr.split(path.delimiter)) {
    const trimmed = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || trimmed === '.' || !path.isAbsolute(trimmed)) continue;
    if (excluded.has(normalizePathKey(trimmed))) continue;

    for (const fileName of candidates) {
      const full = path.join(trimmed, fileName);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

interface RgPathCacheEntry {
  pathEnv: string;
  bin: string | null;
  resolvedAt: number;
}

let cachedRgFromPath: RgPathCacheEntry | null = null;
let cachedBundledRg: string | null | undefined;

export function clearRgBinaryCache(): void {
  cachedRgFromPath = null;
  cachedBundledRg = undefined;
}

function findBundledRgBinary(): string | null {
  if (cachedBundledRg !== undefined) return cachedBundledRg;

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const bases = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code') : '',
      'C:\\Program Files\\Microsoft VS Code',
      'C:\\Program Files (x86)\\Microsoft VS Code',
    ].filter(Boolean);

    const archFolder = process.arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
    const rels = [
      path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', archFolder, 'rg.exe'),
      path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg.exe'),
      path.join('resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe'),
    ];

    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      for (const rel of rels) {
        candidates.push(path.join(base, rel));
      }
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          for (const rel of rels) {
            candidates.push(path.join(base, entry.name, rel));
          }
        }
      } catch {
        // ignore unreadable VS Code root
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules.asar.unpacked/@vscode/ripgrep/bin/rg',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg',
    );
  } else {
    candidates.push(
      '/usr/share/code/resources/app/node_modules.asar.unpacked/@vscode/ripgrep/bin/rg',
      '/usr/share/code/resources/app/node_modules/@vscode/ripgrep/bin/rg',
    );
  }

  for (const c of candidates) {
    if (isExecutableFile(c)) {
      cachedBundledRg = c;
      return c;
    }
  }
  cachedBundledRg = null;
  return null;
}

function resolveRgFromPathCached(
  excludeDirs: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathEnv = getPathEnvValue(env);
  const now = Date.now();

  let entry = cachedRgFromPath;
  if (!entry || entry.pathEnv !== pathEnv || now - entry.resolvedAt > RG_PATH_CACHE_TTL_MS) {
    const bin = resolveExecutableFromPath('rg', [], env);
    entry = { pathEnv, bin, resolvedAt: now };
    cachedRgFromPath = entry;
  }

  if (entry.bin === null) return null;

  if (excludeDirs.length > 0) {
    const excluded = new Set(excludeDirs.map(normalizePathKey));
    if (excluded.has(normalizePathKey(path.dirname(entry.bin)))) {
      return resolveExecutableFromPath('rg', excludeDirs, env);
    }
  }

  return entry.bin;
}

export function resolveRgBinary(
  excludeDirs: string[],
  rgBinOverride?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (rgBinOverride === null) return null;
  if (typeof rgBinOverride === 'string') {
    const trimmed = rgBinOverride.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
    if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
      const resolved = path.resolve(trimmed);
      return isExecutableFile(resolved) ? resolved : null;
    }
    return resolveExecutableFromPath(trimmed, excludeDirs, env);
  }

  const fromPath = resolveRgFromPathCached(excludeDirs, env);
  if (fromPath) return fromPath;
  return findBundledRgBinary();
}

function tryListWithRipgrep(params: {
  rgBin: string;
  targetDir: string;
  baseForRel: string;
  maxFiles: number;
  skipDirNames: Set<string>;
  allowSensitive: boolean;
  isSensitive: (absPath: string, relPath: string) => boolean;
}): Promise<{ files: string[]; truncated: boolean } | null> {
  const rgArgs: string[] = [
    '--files',
    '--hidden',
    '--no-ignore',
    '--color=never',
  ];

  for (const dirName of params.skipDirNames) {
    if (!dirName || CONTROL_CHAR_RE.test(dirName)) continue;
    rgArgs.push('--glob', `!**/${dirName}/**`);
  }

  if (!params.allowSensitive) {
    for (const g of RG_SENSITIVE_GLOBS) {
      rgArgs.push('--glob', g);
    }
  }

  rgArgs.push('--', '.');

  // Refuse Windows .cmd/.bat shims when glob arguments contain batch metacharacters (such as `!`).
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(params.rgBin)) {
    if (CMD_SHIM_UNSAFE_RE.test(params.rgBin) || rgArgs.some(a => CMD_SHIM_UNSAFE_RE.test(a))) {
      return Promise.resolve(null);
    }
  }

  return new Promise<{ files: string[]; truncated: boolean } | null>(resolve => {
    let child: childProcess.ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
    try {
      child = childProcess.spawn(params.rgBin, rgArgs, {
        cwd: params.targetDir,
        env: buildSafeSubprocessEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        shell: false,
      });
    } catch {
      resolve(null);
      return;
    }

    const files: string[] = [];
    let truncated = false;
    let stoppedEarly = false;
    let timedOut = false;
    let settled = false;
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const lineBuf = Buffer.allocUnsafe(MAX_RG_LIST_LINE_BYTES);
    let lineLen = 0;
    let droppingLine = false;

    const finish = (result: { files: string[]; truncated: boolean } | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (closeGraceTimer !== null) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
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
          // already exited
        }
      }
      // Guard against a stalled close event after forced termination.
      closeGraceTimer = setTimeout(() => {
        if (timedOut && files.length === 0) {
          finish(null);
        } else {
          finish({ files, truncated: truncated || timedOut });
        }
      }, RG_EARLY_KILL_CLOSE_GRACE_MS);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopRgEarly();
    }, RG_LIST_TIMEOUT_MS);

    const processLine = (rawLine: string): void => {
      if (stoppedEarly || rawLine.length === 0) return;

      const absPath = path.resolve(params.targetDir, rawLine);
      const relFromTarget = path.relative(params.targetDir, absPath);
      if (
        !relFromTarget ||
        relFromTarget === '.' ||
        relFromTarget.startsWith('..') ||
        path.isAbsolute(relFromTarget)
      ) {
        return;
      }

      const targetSegments = relFromTarget.split(path.sep);
      if (targetSegments.slice(0, -1).some(seg => params.skipDirNames.has(seg))) {
        return;
      }

      const relFromBase = toPosixRelative(params.baseForRel, absPath);
      const displayRel =
        relFromBase === '.' || relFromBase.startsWith('..')
          ? relFromTarget.split(path.sep).join('/')
          : relFromBase;

      if (!params.allowSensitive && params.isSensitive(absPath, displayRel)) {
        return;
      }

      if (files.length >= params.maxFiles) {
        truncated = true;
        stopRgEarly();
        return;
      }

      files.push(displayRel);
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
          if (lineLen + segLen > MAX_RG_LIST_LINE_BYTES) {
            droppingLine = true;
            lineLen = 0;
          } else if (segLen > 0) {
            buf.copy(lineBuf, lineLen, pos, end);
            lineLen += segLen;
          }
        }

        if (nlIdx !== -1) {
          if (!droppingLine && lineLen > 0) {
            const actualLen = lineBuf[lineLen - 1] === 0x0d ? lineLen - 1 : lineLen;
            if (actualLen > 0) {
              processLine(lineBuf.subarray(0, actualLen).toString('utf8'));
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
          processLine(lineBuf.subarray(0, actualLen).toString('utf8'));
        }
      }

      if (timedOut && files.length === 0) {
        finish(null);
        return;
      }
      // ripgrep --files exit codes: 0 = files found, 1 = no files found, 2 = error
      if (!stoppedEarly && code !== 0 && code !== 1 && files.length === 0) {
        finish(null);
        return;
      }

      finish({
        files,
        truncated: truncated || timedOut,
      });
    });
  });
}

async function listWorkspaceFilesNodeBfs(params: {
  targetDir: string;
  baseForRel: string;
  maxFiles: number;
  skipDirNames: Set<string>;
  allowSensitive: boolean;
  isSensitive: (absPath: string, relPath: string) => boolean;
}): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const visitedDirs = new Set<string>([normalizePathKey(params.targetDir)]);
  let currentLevel: string[] = [params.targetDir];

  while (currentLevel.length > 0 && !truncated) {
    const nextLevel: string[] = [];
    let cursor = 0;
    const workerCount = Math.min(NODE_BFS_CONCURRENCY, currentLevel.length);

    const workers: Array<Promise<void>> = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (!truncated) {
            const idx = cursor++;
            if (idx >= currentLevel.length) break;
            const dir = currentLevel[idx];

            let dirents: fs.Dirent[];
            try {
              dirents = await fs.promises.readdir(dir, { withFileTypes: true });
            } catch {
              continue;
            }

            // Sort per-directory entries for deterministic traversal order across OS/filesystems
            dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

            for (const d of dirents) {
              if (truncated) return;
              if (d.isSymbolicLink()) continue;

              const full = path.join(dir, d.name);
              let isDir = d.isDirectory();
              let isFile = d.isFile();

              // Fallback lstat for filesystems where dirent d_type is DT_UNKNOWN
              if (!isDir && !isFile) {
                try {
                  const st = await fs.promises.lstat(full);
                  if (st.isSymbolicLink()) continue;
                  isDir = st.isDirectory();
                  isFile = st.isFile();
                } catch {
                  continue;
                }
              }

              if (!isDir && !isFile) continue;

              if (isDir) {
                if (params.skipDirNames.has(d.name)) continue;
                if (!params.allowSensitive && d.name.toLowerCase() === '.git') continue;
                if (process.platform === 'win32' && (await isSymlinkOrJunction(full))) continue;

                const dirKey = normalizePathKey(full);
                if (!visitedDirs.has(dirKey)) {
                  visitedDirs.add(dirKey);
                  nextLevel.push(full);
                }
                continue;
              }

              // Regular file
              const relFromBase = toPosixRelative(params.baseForRel, full);
              const displayRel =
                relFromBase === '.' || relFromBase.startsWith('..')
                  ? toPosixRelative(params.targetDir, full)
                  : relFromBase;

              if (!params.allowSensitive && params.isSensitive(full, displayRel)) {
                continue;
              }

              if (truncated) return;
              if (files.length >= params.maxFiles) {
                truncated = true;
                return;
              }
              files.push(displayRel);
            }
          }
        })(),
      );
    }

    await Promise.all(workers);
    currentLevel = nextLevel;
  }

  return { files, truncated };
}

export async function listWorkspaceFilesFast(opts: {
  targetDir: string;
  baseForRel: string;
  maxFiles: number;
  skipDirNames: Set<string>;
  allowSensitiveRead?: boolean;
  isSensitive?: (absPath: string, relPath: string) => boolean;
  rgBinOverride?: string | null;
}): Promise<FastFileListResult> {
  const startedAt = Date.now();
  const resolvedTargetDir = path.resolve(opts.targetDir);
  const resolvedBaseForRel = path.resolve(opts.baseForRel);
  const maxFiles = clampInt(opts.maxFiles, 1, 1_000_000, 200);
  const allowSensitive = opts.allowSensitiveRead === true;
  const sensitiveFn = opts.isSensitive ?? isSensitiveWorkspacePath;

  // Validate target directory before spawning rg or walking
  try {
    const st = await fs.promises.lstat(resolvedTargetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { files: [], truncated: false, engine: 'node', durationMs: Math.max(0, Date.now() - startedAt) };
    }
    if (process.platform === 'win32' && (await isSymlinkOrJunction(resolvedTargetDir))) {
      return { files: [], truncated: false, engine: 'node', durationMs: Math.max(0, Date.now() - startedAt) };
    }
  } catch {
    return { files: [], truncated: false, engine: 'node', durationMs: Math.max(0, Date.now() - startedAt) };
  }

  const rgBin = resolveRgBinary([resolvedTargetDir, resolvedBaseForRel], opts.rgBinOverride);
  if (rgBin) {
    const rgRes = await tryListWithRipgrep({
      rgBin,
      targetDir: resolvedTargetDir,
      baseForRel: resolvedBaseForRel,
      maxFiles,
      skipDirNames: opts.skipDirNames,
      allowSensitive,
      isSensitive: sensitiveFn,
    });
    if (rgRes !== null) {
      rgRes.files.sort();
      return {
        files: rgRes.files,
        truncated: rgRes.truncated,
        engine: 'rg',
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
    if (opts.rgBinOverride === undefined) {
      cachedRgFromPath = null;
    }
  }

  const nodeRes = await listWorkspaceFilesNodeBfs({
    targetDir: resolvedTargetDir,
    baseForRel: resolvedBaseForRel,
    maxFiles,
    skipDirNames: opts.skipDirNames,
    allowSensitive,
    isSensitive: sensitiveFn,
  });
  nodeRes.files.sort();

  return {
    files: nodeRes.files,
    truncated: nodeRes.truncated,
    engine: 'node',
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

// ---------------------------------------------------------------------------
// 3. readWorkspaceFilesBatch — Parallel multi-file reader with Hot File Cache
// ---------------------------------------------------------------------------

interface PreparedBatchItem {
  ok: boolean;
  displayPath: string;
  content?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  cached?: boolean;
  redactedCount: number;
  error?: string;
}

async function readSingleBatchItem(
  item: { absPath: string; displayPath: string; startLine?: number; endLine?: number },
  opts: {
    maxFileBytes: number;
    cache?: HubFastCache;
    redactFn: (text: string) => { text: string; count: number };
  },
): Promise<PreparedBatchItem> {
  const absPath = path.resolve(item.absPath);
  const displayPath = item.displayPath;

  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: false, displayPath, redactedCount: 0, error: `File not found: "${displayPath}"` };
    }
    return {
      ok: false,
      displayPath,
      redactedCount: 0,
      error: `Failed to stat "${displayPath}": ${(err as Error).message}`,
    };
  }

  if (lstat.isSymbolicLink() || (process.platform === 'win32' && (await isSymlinkOrJunction(absPath)))) {
    return {
      ok: false,
      displayPath,
      redactedCount: 0,
      error: `Access denied: symlinks and junctions are forbidden ("${displayPath}").`,
    };
  }
  if (!lstat.isFile()) {
    return { ok: false, displayPath, redactedCount: 0, error: `Path is not a file: "${displayPath}"` };
  }
  if (isHardlinkedFile(lstat)) {
    return {
      ok: false,
      displayPath,
      redactedCount: 0,
      error: `Access denied: hardlinked files (nlink > 1) are forbidden ("${displayPath}").`,
    };
  }
  if (lstat.size > opts.maxFileBytes) {
    return {
      ok: false,
      displayPath,
      redactedCount: 0,
      error: `File "${displayPath}" is ${lstat.size} bytes (exceeds ${opts.maxFileBytes} byte safety limit).`,
    };
  }

  let rawText: string | null = opts.cache?.getFile(absPath, lstat.mtimeMs, lstat.size) ?? null;
  let cached = false;

  if (rawText !== null) {
    cached = true;
  } else {
    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(absPath, 'r');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EISDIR') {
        return { ok: false, displayPath, redactedCount: 0, error: `Path is not a file: "${displayPath}"` };
      }
      return {
        ok: false,
        displayPath,
        redactedCount: 0,
        error: `Failed to open "${displayPath}": ${(err as Error).message}`,
      };
    }

    try {
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) {
        return { ok: false, displayPath, redactedCount: 0, error: `Path is not a file: "${displayPath}"` };
      }
      if (isHardlinkedFile(fdStat)) {
        return {
          ok: false,
          displayPath,
          redactedCount: 0,
          error: `Access denied: hardlinked files (nlink > 1) are forbidden ("${displayPath}").`,
        };
      }
      if (fdStat.size > opts.maxFileBytes) {
        return {
          ok: false,
          displayPath,
          redactedCount: 0,
          error: `File "${displayPath}" is ${fdStat.size} bytes (exceeds ${opts.maxFileBytes} byte safety limit).`,
        };
      }

      const buf = await fh.readFile();
      if (buf.length > opts.maxFileBytes) {
        return {
          ok: false,
          displayPath,
          redactedCount: 0,
          error: `File "${displayPath}" is ${buf.length} bytes (exceeds ${opts.maxFileBytes} byte safety limit).`,
        };
      }
      if (isLikelyBinaryBuffer(buf)) {
        return {
          ok: false,
          displayPath,
          redactedCount: 0,
          error: `File "${displayPath}" appears to be binary and cannot be read as UTF-8 text.`,
        };
      }

      rawText = buf.toString('utf8');
      opts.cache?.setFile(absPath, fdStat.mtimeMs, fdStat.size, rawText);
    } catch (err) {
      return {
        ok: false,
        displayPath,
        redactedCount: 0,
        error: `Failed to read "${displayPath}": ${(err as Error).message}`,
      };
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  // 1-based inclusive line slicing
  const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine =
    item.startLine !== undefined && Number.isFinite(item.startLine)
      ? Math.max(1, Math.floor(item.startLine))
      : 1;

  let slicedText: string;
  let actualEndLine: number;

  if (totalLines === 0 || startLine > totalLines) {
    slicedText = '';
    actualEndLine = totalLines;
  } else {
    const requestedEnd =
      item.endLine !== undefined && Number.isFinite(item.endLine)
        ? Math.max(startLine, Math.floor(item.endLine))
        : totalLines;
    actualEndLine = Math.min(totalLines, requestedEnd);
    slicedText = lines.slice(startLine - 1, actualEndLine).join('\n');
  }

  // Always redact BEFORE byte-budget truncation so secrets can never leak across a cut boundary.
  const redacted = opts.redactFn(slicedText);

  return {
    ok: true,
    displayPath,
    content: redacted.text,
    totalLines,
    startLine,
    endLine: actualEndLine,
    cached,
    redactedCount: redacted.count,
  };
}

export async function readWorkspaceFilesBatch(opts: {
  items: Array<{ absPath: string; displayPath: string; startLine?: number; endLine?: number }>;
  maxConcurrency?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  cache?: HubFastCache;
  redactFn?: (text: string) => { text: string; count: number };
}): Promise<{
  results: BatchReadFileResultItem[];
  totalBytes: number;
  truncated: boolean;
  durationMs: number;
  cacheHits: number;
  redactedCount: number;
}> {
  const startedAt = Date.now();
  const items = Array.isArray(opts.items) ? opts.items : [];
  if (items.length === 0) {
    return {
      results: [],
      totalBytes: 0,
      truncated: false,
      durationMs: 0,
      cacheHits: 0,
      redactedCount: 0,
    };
  }

  const maxConcurrency = clampInt(
    opts.maxConcurrency,
    1,
    MAX_BATCH_CONCURRENCY,
    DEFAULT_BATCH_CONCURRENCY,
  );
  const maxTotalBytes = clampInt(
    opts.maxTotalBytes,
    1,
    64 * 1024 * 1024,
    DEFAULT_BATCH_MAX_TOTAL_BYTES,
  );
  const maxFileBytes = clampInt(
    opts.maxFileBytes,
    1,
    64 * 1024 * 1024,
    DEFAULT_BATCH_MAX_FILE_BYTES,
  );
  const redactFn = opts.redactFn ?? redactSecrets;

  // Phase 1: Bounded parallel I/O, caching, slicing, and secret redaction
  const prepared: PreparedBatchItem[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(maxConcurrency, items.length);
  const workers: Array<Promise<void>> = [];

  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= items.length) break;
          try {
            prepared[idx] = await readSingleBatchItem(items[idx], {
              maxFileBytes,
              cache: opts.cache,
              redactFn,
            });
          } catch (err) {
            prepared[idx] = {
              ok: false,
              displayPath: items[idx].displayPath,
              redactedCount: 0,
              error: `Unexpected read error for "${items[idx].displayPath}": ${(err as Error).message}`,
            };
          }
        }
      })(),
    );
  }

  await Promise.all(workers);

  // Phase 2: Deterministic in-order maxTotalBytes budget assembly
  const results: BatchReadFileResultItem[] = [];
  let totalBytes = 0;
  let batchTruncated = false;
  let cacheHits = 0;
  let redactedCount = 0;

  for (const item of prepared) {
    if (!item.ok) {
      results.push({
        path: item.displayPath,
        ok: false,
        error: item.error ?? 'Failed to read file',
      });
      continue;
    }

    if (item.cached) cacheHits++;

    const content = item.content ?? '';
    const contentBytes = Buffer.byteLength(content, 'utf8');
    const remaining = maxTotalBytes - totalBytes;

    if (contentBytes <= remaining) {
      totalBytes += contentBytes;
      redactedCount += item.redactedCount;
      results.push({
        path: item.displayPath,
        ok: true,
        content,
        totalLines: item.totalLines,
        startLine: item.startLine,
        endLine: item.endLine,
        truncated: false,
        cached: Boolean(item.cached),
      });
      continue;
    }

    batchTruncated = true;

    if (remaining > 0) {
      const cut = truncateUtf8ToBytes(content, remaining);
      if (cut.bytes > 0) {
        totalBytes += cut.bytes;
        redactedCount += item.redactedCount;
        const startLine = item.startLine ?? 1;
        const cutLineCount = cut.text.split('\n').length;
        const cutEndLine = Math.min(item.endLine ?? startLine, startLine + cutLineCount - 1);
        results.push({
          path: item.displayPath,
          ok: true,
          content: cut.text,
          totalLines: item.totalLines,
          startLine,
          endLine: cutEndLine,
          truncated: true,
          cached: Boolean(item.cached),
        });
        continue;
      }
    }

    results.push({
      path: item.displayPath,
      ok: false,
      truncated: true,
      cached: Boolean(item.cached),
      error: `Skipped: batch maxTotalBytes budget (${maxTotalBytes} bytes) exhausted.`,
    });
  }

  return {
    results,
    totalBytes,
    truncated: batchTruncated,
    durationMs: Math.max(0, Date.now() - startedAt),
    cacheHits,
    redactedCount,
  };
}
