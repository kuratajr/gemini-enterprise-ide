export interface ToolExecTaskOptions<T> {
  readOnly: boolean;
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

/**
 * Pure Read/Write Barrier Scheduler for MCP tool auto-execution.
 *
 * - Consecutive `readOnly: true` tasks run concurrently up to `maxReadConcurrency` (default 10, clamped 1..16).
 * - Any `readOnly: false` (mutating/exec) task acts as a strict FIFO barrier:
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
  private activeReads = 0;
  private activeWrite = false;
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
    if (!readOnly && this.speculativeCache.size > 0) {
      // A mutating/exec barrier can change workspace/browser state; drop pre-write speculative entries
      // so reads after the write never consume stale pre-write snapshots.
      this.speculativeCache.clear();
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        readOnly,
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

  /** Number of tasks currently executing (reads or exclusive write). */
  getActiveCount(): number {
    return this.activeReads + (this.activeWrite ? 1 : 0);
  }

  /** Configured maximum concurrent read-only tasks. */
  getMaxReadConcurrency(): number {
    return this.maxReadConcurrency;
  }

  private releaseSlot(entry: QueuedTask): void {
    if (entry.readOnly) {
      this.activeReads = Math.max(0, this.activeReads - 1);
    } else {
      this.activeWrite = false;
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
      while (this.queue.length > 0) {
        const next = this.queue[0];
        if (next.readOnly) {
          if (this.activeWrite || this.activeReads >= this.maxReadConcurrency) {
            break;
          }
          this.queue.shift();
          this.activeReads += 1;
          this.runEntry(next);
        } else {
          if (this.activeWrite || this.activeReads > 0) {
            break;
          }
          this.queue.shift();
          this.activeWrite = true;
          this.runEntry(next);
          if (this.activeWrite) {
            break;
          }
        }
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
