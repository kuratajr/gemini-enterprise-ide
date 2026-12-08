export interface ToolExecTaskOptions<T> {
  readOnly: boolean;
  /**
   * Optional resource barrier key (e.g. `'browser:101'`, `'terminal:term-1'`, `'swarm:swarm_post'`).
   * - `readOnly: false` WITH a `resourceKey` only serializes against tasks sharing that same
   *   `resourceKey` (and unkeyed global barriers), letting different resources execute concurrently.
   * - `readOnly: false` WITHOUT a `resourceKey` remains a strict global barrier.
   * - `readOnly: true` runs concurrently up to `maxReadConcurrency`, waiting only for active/pending
   *   unkeyed global barriers or matching `resourceKey` write barriers.
   */
  resourceKey?: string;
  task: () => Promise<T>;
}

export interface ToolExecBarrierSchedulerOptions {
  maxReadConcurrency?: number;
  speculativeTtlMs?: number;
  speculativeMaxEntries?: number;
  now?: () => number;
}

interface QueuedTask {
  readOnly: boolean;
  resourceKey?: string;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

interface SpeculativeEntry {
  promise: Promise<unknown>;
  createdAt: number;
  failed: boolean;
}

const DEFAULT_MAX_READ_CONCURRENCY = 10;
const MIN_READ_CONCURRENCY = 1;
const MAX_READ_CONCURRENCY = 16;
const DEFAULT_SPECULATIVE_TTL_MS = 30_000;
const DEFAULT_SPECULATIVE_MAX_ENTRIES = 64;

const normalizeMaxReadConcurrency = (
  options?: number | ToolExecBarrierSchedulerOptions,
): number => {
  const raw =
    typeof options === 'number'
      ? options
      : options?.maxReadConcurrency ?? DEFAULT_MAX_READ_CONCURRENCY;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_READ_CONCURRENCY;
  }
  return Math.min(MAX_READ_CONCURRENCY, Math.max(MIN_READ_CONCURRENCY, Math.floor(raw)));
};

const normalizePositiveInt = (raw: unknown, fallback: number): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    return fallback;
  }
  return Math.floor(raw);
};

const normalizeResourceKey = (raw?: string): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const BROWSER_TAB_SCOPED_TOOLS = new Set<string>([
  'browser_interact_tab',
  'browser_navigate',
  'browser_focus_tab',
  'browser_close_tab',
  'browser_read_tab',
  'browser_screenshot_tab',
  'browser_snapshot_tab',
  'browser_wait',
  'browser_get_selection',
]);

const BROWSER_POOL_PARALLEL_TOOLS = new Set<string>([
  'browser_open_tab',
  'browser_parallel_run',
]);

const TERMINAL_SCOPED_TOOLS = new Set<string>([
  'terminal_run',
  'terminal_send_input',
  'terminal_close',
  'terminal_read_output',
]);

const SWARM_SCOPED_TOOLS = new Set<string>([
  'swarm_spawn_workers',
  'swarm_post',
  'swarm_cli_spawn',
]);

let browserPoolKeySeq = 0;

const parseNumericTabId = (raw: unknown): number | null => {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
};

const parseTerminalId = (raw: unknown): string | null => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return null;
};

/**
 * Derive a per-resource barrier key for an MCP tool invocation so independent resources
 * (different browser tabs, different terminals, concurrent tab opens/runs, swarm actions)
 * execute in parallel while operations targeting the same resource serialize safely.
 *
 * Returns `undefined` for workspace/filesystem edits or unrecognized tools so they keep
 * strict global barrier semantics.
 */
export const deriveToolResourceKey = (
  toolName: string,
  params?: Record<string, unknown>,
  callId?: string,
): string | undefined => {
  const cleanName = typeof toolName === 'string' ? toolName.trim() : '';
  if (!cleanName) return undefined;

  if (BROWSER_TAB_SCOPED_TOOLS.has(cleanName)) {
    const tabId = parseNumericTabId(params?.tabId);
    return tabId !== null ? `browser:${tabId}` : undefined;
  }

  if (BROWSER_POOL_PARALLEL_TOOLS.has(cleanName)) {
    const rawCallId =
      typeof callId === 'string' && callId.trim().length > 0
        ? callId.trim()
        : typeof params?.callId === 'string' && params.callId.trim().length > 0
          ? params.callId.trim()
          : typeof params?.call_id === 'string' && params.call_id.trim().length > 0
            ? params.call_id.trim()
            : `seq-${++browserPoolKeySeq}`;
    return `browser:pool:${rawCallId}`;
  }

  if (TERMINAL_SCOPED_TOOLS.has(cleanName)) {
    const terminalId = parseTerminalId(params?.terminalId);
    return terminalId !== null ? `terminal:${terminalId}` : undefined;
  }

  if (SWARM_SCOPED_TOOLS.has(cleanName)) {
    return `swarm:${cleanName}`;
  }

  return undefined;
};

/**
 * Pure Read/Write + Keyed Resource Barrier Scheduler for MCP tool auto-execution.
 *
 * - `readOnly: true` tasks run concurrently up to `maxReadConcurrency` (default 10, clamped 1..16),
 *   respecting active/pending unkeyed global barriers and matching `resourceKey` write barriers.
 * - `readOnly: false` WITH a `resourceKey` (e.g. `'browser:101'`, `'terminal:term-1'`) only
 *   serializes against tasks sharing the same `resourceKey` (and unkeyed global barriers),
 *   allowing mutations on distinct resources (`'browser:101'` vs `'browser:102'`) to run in parallel.
 * - `readOnly: false` WITHOUT a `resourceKey` acts as a strict global FIFO barrier:
 *   it waits until all previously enqueued tasks settle, executes exclusively,
 *   and only then releases subsequent queued tasks.
 * - Deduplicated speculative read cache (`speculateRead` / `consumeSpeculative`) lets read-only
 *   calls whose JSON line completes mid-stream start immediately and return at 0ms when consumed,
 *   bounded to 64 entries with a 30s TTL and full error isolation.
 * - Errors/rejections (including synchronous throws) reject only that task's
 *   returned promise and never stall or corrupt subsequent tasks.
 */
export class ToolExecBarrierScheduler {
  private readonly maxReadConcurrency: number;
  private readonly speculativeTtlMs: number;
  private readonly speculativeMaxEntries: number;
  private readonly nowFn: () => number;
  private readonly queue: QueuedTask[] = [];
  private readonly speculativeCache = new Map<string, SpeculativeEntry>();
  private readonly activeKeyedReads = new Map<string, number>();
  private readonly activeKeyedWrites = new Set<string>();
  private activeReads = 0;
  private activeGlobalWrite = false;
  private draining = false;

  constructor(options: number | ToolExecBarrierSchedulerOptions = DEFAULT_MAX_READ_CONCURRENCY) {
    this.maxReadConcurrency = normalizeMaxReadConcurrency(options);
    const optsObj = typeof options === 'object' && options !== null ? options : undefined;
    this.speculativeTtlMs = normalizePositiveInt(optsObj?.speculativeTtlMs, DEFAULT_SPECULATIVE_TTL_MS);
    this.speculativeMaxEntries = normalizePositiveInt(
      optsObj?.speculativeMaxEntries,
      DEFAULT_SPECULATIVE_MAX_ENTRIES,
    );
    this.nowFn = typeof optsObj?.now === 'function' ? optsObj.now : () => Date.now();
  }

  enqueue<T>(opts: ToolExecTaskOptions<T>): Promise<T> {
    const readOnly = Boolean(opts.readOnly);
    const resourceKey = normalizeResourceKey(opts.resourceKey);
    if (!readOnly && this.speculativeCache.size > 0) {
      // A mutating/exec barrier can change workspace/browser state; drop pre-write speculative entries
      // so reads after the write never consume stale pre-write snapshots.
      this.speculativeCache.clear();
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        readOnly,
        resourceKey,
        task: opts.task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.drain();
    });
  }

  /**
   * Start (or deduplicate) a speculative read-only execution keyed by `key`.
   * Dispatches through the read-only scheduler lane so concurrency caps and write barriers hold.
   */
  speculateRead<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (!key) {
      return this.enqueue({ readOnly: true, task });
    }

    const now = this.nowFn();
    this.pruneSpeculative(now);

    const existing = this.speculativeCache.get(key);
    if (existing && !existing.failed && now - existing.createdAt < this.speculativeTtlMs) {
      return existing.promise as Promise<T>;
    }
    if (existing) {
      this.speculativeCache.delete(key);
    }

    while (this.speculativeCache.size >= this.speculativeMaxEntries) {
      const oldestKey = this.speculativeCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.speculativeCache.delete(oldestKey);
    }

    const entry: SpeculativeEntry = {
      promise: null as unknown as Promise<unknown>,
      createdAt: now,
      failed: false,
    };
    const promise = this.enqueue({ readOnly: true, task });
    entry.promise = promise;
    this.speculativeCache.set(key, entry);

    // Attach rejection handler for error isolation: an unconsumed failed speculative read
    // never triggers an unhandled rejection and automatically evicts itself from cache.
    promise.then(
      undefined,
      () => {
        entry.failed = true;
        if (this.speculativeCache.get(key) === entry) {
          this.speculativeCache.delete(key);
        }
      },
    );

    return promise;
  }

  /**
   * Consume (one-shot) a previously dispatched speculative read promise, or `null` if
   * missing, expired (TTL 30s), failed, or already consumed.
   */
  consumeSpeculative<T>(key: string): Promise<T> | null {
    if (!key) return null;
    const now = this.nowFn();
    this.pruneSpeculative(now);
    const entry = this.speculativeCache.get(key);
    if (!entry) return null;
    this.speculativeCache.delete(key);
    if (entry.failed || now - entry.createdAt >= this.speculativeTtlMs) {
      return null;
    }
    return entry.promise as Promise<T>;
  }

  /** Number of non-expired speculative entries currently retained. */
  getSpeculativeCount(): number {
    this.pruneSpeculative(this.nowFn());
    return this.speculativeCache.size;
  }

  /** Clear all retained speculative read entries. */
  clearSpeculative(): void {
    this.speculativeCache.clear();
  }

  private pruneSpeculative(now: number): void {
    for (const [key, entry] of this.speculativeCache) {
      if (entry.failed || now - entry.createdAt >= this.speculativeTtlMs) {
        this.speculativeCache.delete(key);
      }
    }
  }

  /** Number of queued tasks waiting to begin execution. */
  getPendingCount(): number {
    return this.queue.length;
  }

  /** Number of tasks currently executing (reads, keyed writes, or exclusive global write). */
  getActiveCount(): number {
    return this.activeReads + (this.activeGlobalWrite ? 1 : 0) + this.activeKeyedWrites.size;
  }

  /** Configured maximum concurrent read-only tasks. */
  getMaxReadConcurrency(): number {
    return this.maxReadConcurrency;
  }

  private releaseSlot(entry: QueuedTask): void {
    if (entry.readOnly) {
      this.activeReads = Math.max(0, this.activeReads - 1);
      if (entry.resourceKey !== undefined) {
        const nextCount = (this.activeKeyedReads.get(entry.resourceKey) ?? 0) - 1;
        if (nextCount > 0) {
          this.activeKeyedReads.set(entry.resourceKey, nextCount);
        } else {
          this.activeKeyedReads.delete(entry.resourceKey);
        }
      }
    } else if (entry.resourceKey !== undefined) {
      this.activeKeyedWrites.delete(entry.resourceKey);
    } else {
      this.activeGlobalWrite = false;
    }
  }

  private runEntry(entry: QueuedTask): void {
    let taskPromise: Promise<unknown>;
    try {
      taskPromise = Promise.resolve(entry.task());
    } catch (syncError) {
      this.releaseSlot(entry);
      entry.reject(syncError);
      if (!this.draining) {
        this.drain();
      }
      return;
    }

    taskPromise.then(
      value => {
        this.releaseSlot(entry);
        this.drain();
        entry.resolve(value);
      },
      err => {
        this.releaseSlot(entry);
        this.drain();
        entry.reject(err);
      },
    );
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      const blockedKeys = new Set<string>();
      let i = 0;

      while (i < this.queue.length) {
        if (this.activeGlobalWrite) {
          break;
        }

        const next = this.queue[i];

        if (!next.readOnly && next.resourceKey === undefined) {
          // Strict global FIFO barrier: waits for every active task and every earlier queued task.
          if (i > 0 || this.activeReads > 0 || this.activeKeyedWrites.size > 0) {
            break;
          }
          this.queue.splice(i, 1);
          this.activeGlobalWrite = true;
          this.runEntry(next);
          if (this.activeGlobalWrite) {
            break;
          }
          continue;
        }

        if (!next.readOnly && next.resourceKey !== undefined) {
          const key = next.resourceKey;
          const activeReadsOnKey = this.activeKeyedReads.get(key) ?? 0;
          if (this.activeKeyedWrites.has(key) || activeReadsOnKey > 0 || blockedKeys.has(key)) {
            blockedKeys.add(key);
            i += 1;
            continue;
          }
          this.queue.splice(i, 1);
          this.activeKeyedWrites.add(key);
          this.runEntry(next);
          continue;
        }

        // readOnly === true
        const key = next.resourceKey;
        const blockedByKey = key !== undefined && (this.activeKeyedWrites.has(key) || blockedKeys.has(key));
        if (this.activeReads >= this.maxReadConcurrency || blockedByKey) {
          if (key !== undefined) {
            blockedKeys.add(key);
          }
          i += 1;
          continue;
        }

        this.queue.splice(i, 1);
        this.activeReads += 1;
        if (key !== undefined) {
          this.activeKeyedReads.set(key, (this.activeKeyedReads.get(key) ?? 0) + 1);
        }
        this.runEntry(next);
      }
    } finally {
      this.draining = false;
    }
  }
}

/** Diagnostic helper returning queued tasks waiting to execute on a scheduler. */
export const getPendingCount = (scheduler: ToolExecBarrierScheduler): number =>
  scheduler.getPendingCount();

/** Diagnostic helper returning currently active tasks on a scheduler. */
export const getActiveCount = (scheduler: ToolExecBarrierScheduler): number =>
  scheduler.getActiveCount();

const defaultSpeculativeScheduler = new ToolExecBarrierScheduler();

/**
 * Deduplicated speculative read pre-execution helper (default 30s TTL, bounded 64 entries).
 * Uses `scheduler` when supplied, or the shared module-level scheduler otherwise.
 */
export const speculateRead = <T>(
  key: string,
  task: () => Promise<T>,
  scheduler: ToolExecBarrierScheduler = defaultSpeculativeScheduler,
): Promise<T> => scheduler.speculateRead(key, task);

/**
 * One-shot consumer for a previously started speculative read, returning `null` on miss/expiry/failure.
 */
export const consumeSpeculative = <T>(
  key: string,
  scheduler: ToolExecBarrierScheduler = defaultSpeculativeScheduler,
): Promise<T> | null => scheduler.consumeSpeculative<T>(key);
