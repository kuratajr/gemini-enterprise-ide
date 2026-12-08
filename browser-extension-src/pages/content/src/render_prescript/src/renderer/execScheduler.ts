export interface ToolExecTaskOptions<T> {
  readOnly: boolean;
  task: () => Promise<T>;
}

export interface ToolExecBarrierSchedulerOptions {
  maxReadConcurrency?: number;
}

interface QueuedTask {
  readOnly: boolean;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

const DEFAULT_MAX_READ_CONCURRENCY = 6;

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
  return Math.max(1, Math.floor(raw));
};

/**
 * Pure Read/Write Barrier Scheduler for MCP tool auto-execution.
 *
 * - Consecutive `readOnly: true` tasks run concurrently up to `maxReadConcurrency` (default 6).
 * - Any `readOnly: false` (mutating/exec) task acts as a strict FIFO barrier:
 *   it waits until all previously enqueued tasks settle, executes exclusively,
 *   and only then releases subsequent queued tasks.
 * - Errors/rejections (including synchronous throws) reject only that task's
 *   returned promise and never stall or corrupt subsequent tasks.
 */
export class ToolExecBarrierScheduler {
  private readonly maxReadConcurrency: number;
  private readonly queue: QueuedTask[] = [];
  private activeReads = 0;
  private activeWrite = false;
  private draining = false;

  constructor(options: number | ToolExecBarrierSchedulerOptions = DEFAULT_MAX_READ_CONCURRENCY) {
    this.maxReadConcurrency = normalizeMaxReadConcurrency(options);
  }

  enqueue<T>(opts: ToolExecTaskOptions<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        readOnly: Boolean(opts.readOnly),
        task: opts.task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.drain();
    });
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
