/**
 * Virtual "swarm" tool server. Coordinates up to 4 concurrent Gemini Enterprise
 * worker tabs on business.gemini.google with a shared message board persisted in
 * chrome.storage.local['mcp_ge_swarm_v1'].
 */
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('SwarmTools');

export const SWARM_STORAGE_KEY = 'mcp_ge_swarm_v1';
export const MAX_CONCURRENT_SWARM_WORKERS = 4;
const MAX_BOARD_MESSAGES = 250;
const SWARM_WORKER_URL = 'https://business.gemini.google';

export type SwarmWorkerStatus = 'spawning' | 'working' | 'waiting' | 'done' | 'error' | 'closed';

export interface SwarmWorker {
  name: string;
  role: string;
  brief: string;
  model?: string;
  worktreePath?: string;
  tabId: number | null;
  status: SwarmWorkerStatus;
  createdAt: number;
  updatedAt: number;
  lastReportAt?: number;
  lastReportSnippet?: string;
  lastError?: string;
}

export interface SwarmMessage {
  seq: number;
  ts: number;
  from: string;
  target: string;
  text: string;
  isDone?: boolean;
  error?: string;
}

export interface SwarmStoreData {
  version: 1;
  seq: number;
  workers: Record<string, SwarmWorker>;
  messages: SwarmMessage[];
}

export interface SwarmTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
}

interface PendingAssignment {
  workerName: string;
  role: string;
  brief: string;
  model?: string;
  worktreePath?: string;
  createdAt: number;
}

const pendingAssignmentsByTab = new Map<number, PendingAssignment>();

const createEmptySwarmStore = (): SwarmStoreData => ({
  version: 1,
  seq: 0,
  workers: {},
  messages: [],
});

// Serialize all swarm state mutations so concurrent spawns, reports, and tab closes stay consistent.
let swarmQueue: Promise<unknown> = Promise.resolve();

function enqueueSwarm<T>(op: () => Promise<T>): Promise<T> {
  const next = swarmQueue.then(op, op);
  swarmQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const defineTool = (name: string, description: string, inputSchema: Record<string, unknown>): SwarmTool => ({
  name,
  description,
  input_schema: inputSchema,
  schema: JSON.stringify(inputSchema),
});

const noArgs = { type: 'object', properties: {}, additionalProperties: false } as const;

const SWARM_TOOLS: SwarmTool[] = [
  defineTool(
    'swarm_spawn_workers',
    'Spawn 1 to 4 concurrent Gemini Enterprise worker tabs on business.gemini.google and assign each worker its role, brief, optional model, and optional git worktreePath. Maximum 4 active workers are allowed at once.',
    {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          description: 'List of worker definitions to spawn (1..4 active total).',
          minItems: 1,
          maxItems: MAX_CONCURRENT_SWARM_WORKERS,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Unique worker identifier (e.g. "backend-api", "ui-tests").' },
              role: { type: 'string', description: 'Worker role or specialty.' },
              brief: { type: 'string', description: 'Self-contained task instructions for the worker.' },
              model: { type: 'string', description: 'Optional Gemini Enterprise model label to select.' },
              worktreePath: { type: 'string', description: 'Optional git worktree path owned by this worker.' },
            },
            required: ['name', 'role', 'brief'],
            additionalProperties: false,
          },
        },
      },
      required: ['workers'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_status',
    'Prune any closed worker tabs and return the live Swarm worker roster together with the current board head sequence number (headSeq).',
    noArgs,
  ),
  defineTool(
    'swarm_read_board',
    'Read messages posted to the shared Swarm message board after an optional sequence number `since` (default limit 30).',
    {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Return only messages with seq strictly greater than this number.' },
        limit: { type: 'number', description: 'Maximum messages to return (default 30, max 100).' },
      },
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_post',
    'Post a message to the shared Swarm board. If `target` matches an active worker name (or "all"), delivers the prompt directly to the worker tab(s).',
    {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target worker name (or "all" / "board").' },
        message: { type: 'string', description: 'Message or follow-up instruction to deliver.' },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_focus_worker',
    'Focus the browser tab and window of a live Swarm worker by name.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the worker whose tab should be focused.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'swarm_close_worker',
    'Close one Swarm worker tab by `name`, or close all open worker tabs when `all: true`, marking them closed in the roster.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Worker name to close (omit when using all: true).' },
        all: { type: 'boolean', description: 'Set true to close every active worker tab.' },
      },
      additionalProperties: false,
    },
  ),
];

const SWARM_TOOL_NAMES = new Set(SWARM_TOOLS.map(t => t.name));

export function getSwarmTools(): SwarmTool[] {
  return [...SWARM_TOOLS];
}

export function isSwarmVirtualTool(toolName: string): boolean {
  return SWARM_TOOL_NAMES.has(toolName);
}

const textResult = (payload: unknown, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

function sanitizeWorkerName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').slice(0, 64) : '';
}

function normalizeStore(raw: unknown): SwarmStoreData {
  if (!raw || typeof raw !== 'object') return createEmptySwarmStore();
  const obj = raw as Record<string, unknown>;
  const seq = Number.isFinite(Number(obj.seq)) && Number(obj.seq) >= 0 ? Math.floor(Number(obj.seq)) : 0;

  const workers: Record<string, SwarmWorker> = {};
  if (obj.workers && typeof obj.workers === 'object') {
    for (const [key, val] of Object.entries(obj.workers as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const w = val as Record<string, unknown>;
      const name = sanitizeWorkerName(w.name ?? key);
      if (!name) continue;
      const validStatuses: SwarmWorkerStatus[] = ['spawning', 'working', 'waiting', 'done', 'error', 'closed'];
      const status = validStatuses.includes(w.status as SwarmWorkerStatus) ? (w.status as SwarmWorkerStatus) : 'closed';
      workers[name] = {
        name,
        role: typeof w.role === 'string' ? w.role : 'worker',
        brief: typeof w.brief === 'string' ? w.brief : '',
        ...(typeof w.model === 'string' && w.model.trim() ? { model: w.model.trim() } : {}),
        ...(typeof w.worktreePath === 'string' && w.worktreePath.trim() ? { worktreePath: w.worktreePath.trim() } : {}),
        tabId: typeof w.tabId === 'number' && Number.isFinite(w.tabId) ? w.tabId : null,
        status,
        createdAt: Number.isFinite(Number(w.createdAt)) ? Number(w.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(w.updatedAt)) ? Number(w.updatedAt) : Date.now(),
        ...(Number.isFinite(Number(w.lastReportAt)) ? { lastReportAt: Number(w.lastReportAt) } : {}),
        ...(typeof w.lastReportSnippet === 'string' ? { lastReportSnippet: w.lastReportSnippet } : {}),
        ...(typeof w.lastError === 'string' ? { lastError: w.lastError } : {}),
      };
    }
  }

  const messages: SwarmMessage[] = Array.isArray(obj.messages)
    ? obj.messages
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .slice(-MAX_BOARD_MESSAGES)
        .map(m => ({
          seq: Number.isFinite(Number(m.seq)) ? Math.floor(Number(m.seq)) : 0,
          ts: Number.isFinite(Number(m.ts)) ? Number(m.ts) : Date.now(),
          from: typeof m.from === 'string' ? m.from : 'system',
          target: typeof m.target === 'string' ? m.target : 'board',
          text: typeof m.text === 'string' ? m.text : '',
          ...(m.isDone !== undefined ? { isDone: Boolean(m.isDone) } : {}),
          ...(typeof m.error === 'string' && m.error ? { error: m.error } : {}),
        }))
    : [];

  return { version: 1, seq, workers, messages };
}

async function readSwarmRaw(): Promise<SwarmStoreData> {
  try {
    const stored = await chrome.storage.local.get<Record<string, unknown>>(SWARM_STORAGE_KEY);
    return normalizeStore(stored?.[SWARM_STORAGE_KEY]);
  } catch (error) {
    logger.warn('[SwarmTools] Failed to read swarm storage, using empty defaults:', error);
    return createEmptySwarmStore();
  }
}

async function writeSwarmRaw(data: SwarmStoreData): Promise<void> {
  if (data.messages.length > MAX_BOARD_MESSAGES) {
    data.messages = data.messages.slice(data.messages.length - MAX_BOARD_MESSAGES);
  }
  await chrome.storage.local.set({ [SWARM_STORAGE_KEY]: data });
}

function appendMessage(
  data: SwarmStoreData,
  from: string,
  target: string,
  text: string,
  extra?: { isDone?: boolean; error?: string },
): SwarmMessage {
  const msg: SwarmMessage = {
    seq: ++data.seq,
    ts: Date.now(),
    from,
    target,
    text,
    ...(extra?.isDone !== undefined ? { isDone: extra.isDone } : {}),
    ...(extra?.error ? { error: extra.error } : {}),
  };
  data.messages.push(msg);
  if (data.messages.length > MAX_BOARD_MESSAGES) {
    data.messages = data.messages.slice(data.messages.length - MAX_BOARD_MESSAGES);
  }
  return msg;
}

async function tabExists(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

/** Verify all non-closed worker tabs are still alive; mark gone tabs as 'closed'. */
async function pruneClosedTabsInPlace(data: SwarmStoreData): Promise<boolean> {
  let changed = false;
  const candidates = Object.values(data.workers).filter(w => w.status !== 'closed');
  await Promise.all(
    candidates.map(async worker => {
      if (worker.tabId === null) {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
        return;
      }
      const alive = await tabExists(worker.tabId);
      if (!alive) {
        pendingAssignmentsByTab.delete(worker.tabId);
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
      }
    }),
  );
  return changed;
}

function countActiveWorkers(data: SwarmStoreData): number {
  return Object.values(data.workers).filter(w => w.status !== 'closed').length;
}

async function handleSwarmTabRemoved(tabId: number): Promise<void> {
  pendingAssignmentsByTab.delete(tabId);
  await enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let changed = false;
    for (const worker of Object.values(data.workers)) {
      if (worker.tabId === tabId && worker.status !== 'closed') {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      await writeSwarmRaw(data);
    }
  });
}

let tabRemovedListenerRegistered = false;

/** Register lifecycle cleanup listeners once at background startup. */
export function initSwarmTools(): void {
  if (tabRemovedListenerRegistered) return;
  tabRemovedListenerRegistered = true;
  chrome.tabs.onRemoved.addListener(tabId => {
    void handleSwarmTabRemoved(tabId).catch(err =>
      logger.warn('[SwarmTools] Error handling tab removal cleanup:', err),
    );
  });
}

interface SpawnInputWorker {
  name: string;
  role: string;
  brief: string;
  model?: string;
  worktreePath?: string;
}

async function spawnWorkers(args: Record<string, unknown>) {
  const rawWorkers = args.workers;
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
    return textResult({ ok: false, error: 'workers must be a non-empty array of worker specs.' }, true);
  }

  const parsed: SpawnInputWorker[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < rawWorkers.length; i++) {
    const item = rawWorkers[i];
    if (!item || typeof item !== 'object') {
      return textResult({ ok: false, error: `workers[${i}] must be an object.` }, true);
    }
    const obj = item as Record<string, unknown>;
    const name = sanitizeWorkerName(obj.name);
    const role = typeof obj.role === 'string' ? obj.role.trim().slice(0, 120) : '';
    const brief = typeof obj.brief === 'string' ? obj.brief.trim() : '';
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 120) : undefined;
    const worktreePath =
      typeof obj.worktreePath === 'string' && obj.worktreePath.trim() ? obj.worktreePath.trim().slice(0, 400) : undefined;

    if (!name) return textResult({ ok: false, error: `workers[${i}].name is required.` }, true);
    if (!role) return textResult({ ok: false, error: `workers[${i}].role is required.` }, true);
    if (!brief) return textResult({ ok: false, error: `workers[${i}].brief is required.` }, true);
    if (seenNames.has(name)) {
      return textResult({ ok: false, error: `Duplicate worker name "${name}" in request.` }, true);
    }
    seenNames.add(name);
    parsed.push({ name, role, brief, model, worktreePath });
  }

  if (parsed.length > MAX_CONCURRENT_SWARM_WORKERS) {
    return textResult(
      {
        ok: false,
        error: `Cannot spawn ${parsed.length} workers: maximum ${MAX_CONCURRENT_SWARM_WORKERS} concurrent active workers allowed.`,
      },
      true,
    );
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const activeCount = countActiveWorkers(data);
    if (activeCount + parsed.length > MAX_CONCURRENT_SWARM_WORKERS) {
      await writeSwarmRaw(data);
      return textResult(
        {
          ok: false,
          error: `Worker limit exceeded: ${activeCount} active worker(s) already running, requested ${parsed.length}, maximum is ${MAX_CONCURRENT_SWARM_WORKERS}. Close finished workers with swarm_close_worker first.`,
          activeCount,
          maxWorkers: MAX_CONCURRENT_SWARM_WORKERS,
        },
        true,
      );
    }

    for (const req of parsed) {
      const existing = data.workers[req.name];
      if (existing && existing.status !== 'closed') {
        await writeSwarmRaw(data);
        return textResult(
          {
            ok: false,
            error: `Worker "${req.name}" is already active (status: ${existing.status}, tabId: ${existing.tabId}). Choose another name or close it first.`,
          },
          true,
        );
      }
    }

    const spawned: Array<{
      name: string;
      tabId: number;
      status: 'spawning';
      worktreePath?: string;
    }> = [];
    const createdTabIds: number[] = [];

    try {
      for (const req of parsed) {
        const tab = await chrome.tabs.create({ url: SWARM_WORKER_URL, active: false });
        if (typeof tab.id !== 'number') {
          throw new Error(`Browser failed to assign a tabId for worker "${req.name}".`);
        }
        createdTabIds.push(tab.id);

        const now = Date.now();
        const worker: SwarmWorker = {
          name: req.name,
          role: req.role,
          brief: req.brief,
          ...(req.model ? { model: req.model } : {}),
          ...(req.worktreePath ? { worktreePath: req.worktreePath } : {}),
          tabId: tab.id,
          status: 'spawning',
          createdAt: now,
          updatedAt: now,
        };
        data.workers[req.name] = worker;

        pendingAssignmentsByTab.set(tab.id, {
          workerName: req.name,
          role: req.role,
          brief: req.brief,
          model: req.model,
          worktreePath: req.worktreePath,
          createdAt: now,
        });

        appendMessage(
          data,
          'coordinator',
          req.name,
          `[spawn] role=${req.role}${req.model ? ` model=${req.model}` : ''}${req.worktreePath ? ` worktree=${req.worktreePath}` : ''}\n${req.brief}`,
        );

        spawned.push({
          name: req.name,
          tabId: tab.id,
          status: 'spawning',
          ...(req.worktreePath ? { worktreePath: req.worktreePath } : {}),
        });
      }

      await writeSwarmRaw(data);
      return textResult({ ok: true, spawned, headSeq: data.seq });
    } catch (err) {
      // Roll back any tabs created before the failure so no orphan tabs remain.
      for (const tabId of createdTabIds) {
        pendingAssignmentsByTab.delete(tabId);
        try {
          await chrome.tabs.remove(tabId);
        } catch {
          // Ignore cleanup errors.
        }
      }
      throw err;
    }
  });
}

async function getStatus() {
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    const workers = Object.values(data.workers).sort((a, b) => b.updatedAt - a.updatedAt);
    const activeCount = countActiveWorkers(data);
    return textResult({
      ok: true,
      headSeq: data.seq,
      activeCount,
      maxWorkers: MAX_CONCURRENT_SWARM_WORKERS,
      workers,
    });
  });
}

async function readBoard(args: Record<string, unknown>) {
  const sinceRaw = args.since != null ? Number(args.since) : 0;
  const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0;
  const limitRaw = args.limit != null ? Number(args.limit) : 30;
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 30;

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const filtered = since > 0 ? data.messages.filter(m => m.seq > since) : data.messages;
    const messages = since > 0 ? filtered.slice(0, limit) : filtered.slice(-limit);
    return textResult({
      ok: true,
      headSeq: data.seq,
      since,
      count: messages.length,
      messages,
    });
  });
}

async function postToBoard(args: Record<string, unknown>) {
  const target = sanitizeWorkerName(args.target) || 'board';
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) {
    return textResult({ ok: false, error: 'message must be a non-empty string.' }, true);
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const entry = appendMessage(data, 'coordinator', target, message);

    const targetsToDeliver: SwarmWorker[] = [];
    if (target.toLowerCase() === 'all') {
      for (const w of Object.values(data.workers)) {
        if (w.status !== 'closed' && w.tabId !== null) targetsToDeliver.push(w);
      }
    } else if (data.workers[target]) {
      const w = data.workers[target];
      if (w.status !== 'closed' && w.tabId !== null) {
        targetsToDeliver.push(w);
      }
    }

    const deliveries: Array<{ workerName: string; tabId: number; delivered: boolean; error?: string }> = [];
    for (const worker of targetsToDeliver) {
      const tabId = worker.tabId as number;
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'mcp:swarm-deliver-prompt',
          workerName: worker.name,
          prompt: message,
        });
        worker.status = 'working';
        worker.updatedAt = Date.now();
        deliveries.push({ workerName: worker.name, tabId, delivered: true });
      } catch (err) {
        deliveries.push({
          workerName: worker.name,
          tabId,
          delivered: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await writeSwarmRaw(data);
    return textResult({
      ok: true,
      seq: entry.seq,
      target,
      delivered: deliveries.some(d => d.delivered),
      deliveries,
    });
  });
}

export async function focusSwarmWorkerByName(rawName: string): Promise<{ ok: boolean; name?: string; tabId?: number; error?: string }> {
  const name = sanitizeWorkerName(rawName);
  if (!name) return { ok: false, error: 'Worker name is required.' };

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const worker = data.workers[name];
    if (!worker) {
      await writeSwarmRaw(data);
      return { ok: false, error: `Unknown worker "${name}".` };
    }
    if (worker.status === 'closed' || worker.tabId === null) {
      await writeSwarmRaw(data);
      return { ok: false, error: `Worker "${name}" is already closed.` };
    }

    try {
      const tab = await chrome.tabs.get(worker.tabId);
      await chrome.tabs.update(worker.tabId, { active: true });
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return { ok: true, name: worker.name, tabId: worker.tabId };
    } catch {
      worker.status = 'closed';
      worker.updatedAt = Date.now();
      await writeSwarmRaw(data);
      return { ok: false, error: `Worker "${name}" tab is no longer open.` };
    }
  });
}

export async function closeSwarmWorkerByName(
  rawName?: string,
  closeAll = false,
): Promise<{ ok: boolean; closed: string[]; closedCount: number; error?: string }> {
  const name = rawName ? sanitizeWorkerName(rawName) : '';
  if (!closeAll && !name) {
    return { ok: false, closed: [], closedCount: 0, error: 'Provide either `name` or `all: true`.' };
  }

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    await pruneClosedTabsInPlace(data);

    const targets: SwarmWorker[] = closeAll
      ? Object.values(data.workers).filter(w => w.status !== 'closed')
      : data.workers[name]
        ? [data.workers[name]]
        : [];

    if (!closeAll && targets.length === 0) {
      await writeSwarmRaw(data);
      return { ok: false, closed: [], closedCount: 0, error: `Unknown worker "${name}".` };
    }

    const closed: string[] = [];
    for (const worker of targets) {
      if (worker.tabId !== null) {
        pendingAssignmentsByTab.delete(worker.tabId);
        try {
          await chrome.tabs.remove(worker.tabId);
        } catch {
          // Tab already closed.
        }
      }
      if (worker.status !== 'closed') {
        worker.status = 'closed';
        worker.updatedAt = Date.now();
        closed.push(worker.name);
      }
    }

    if (closed.length > 0) {
      appendMessage(
        data,
        'system',
        closeAll ? 'all' : closed.join(', '),
        closeAll ? `[closed] Stopped all workers (${closed.join(', ')}).` : `[closed] Closed worker ${closed.join(', ')}.`,
      );
    }

    await writeSwarmRaw(data);
    return { ok: true, closed, closedCount: closed.length };
  });
}

export async function executeSwarmTool(
  toolName: string,
  args: Record<string, unknown>,
  _sender: chrome.runtime.MessageSender,
) {
  try {
    switch (toolName) {
      case 'swarm_spawn_workers':
        return await spawnWorkers(args);
      case 'swarm_status':
        return await getStatus();
      case 'swarm_read_board':
        return await readBoard(args);
      case 'swarm_post':
        return await postToBoard(args);
      case 'swarm_focus_worker': {
        const res = await focusSwarmWorkerByName(String(args.name ?? ''));
        return textResult(res, !res.ok);
      }
      case 'swarm_close_worker': {
        const res = await closeSwarmWorkerByName(
          args.name != null ? String(args.name) : undefined,
          Boolean(args.all),
        );
        return textResult(res, !res.ok);
      }
      default:
        return textResult({ ok: false, error: `Unknown swarm tool: ${toolName}` }, true);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[SwarmTools] ${toolName} failed:`, error);
    return textResult({ ok: false, error: message }, true);
  }
}

/** Called when a content script on business.gemini.google activates and asks if it is a spawned worker. */
export async function handleSwarmWorkerReady(sender: chrome.runtime.MessageSender): Promise<
  | {
      assigned: true;
      workerName: string;
      role: string;
      brief: string;
      model?: string;
      worktreePath?: string;
    }
  | { assigned: false }
> {
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number') return { assigned: false };

  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const pending = pendingAssignmentsByTab.get(tabId);
    let worker: SwarmWorker | undefined;

    if (pending) {
      pendingAssignmentsByTab.delete(tabId);
      worker = data.workers[pending.workerName];
    } else {
      // Recover after MV3 service worker suspension using persisted spawning state.
      worker = Object.values(data.workers).find(w => w.tabId === tabId && w.status === 'spawning');
    }

    if (!worker || worker.status === 'closed') {
      return { assigned: false };
    }

    worker.status = 'working';
    worker.updatedAt = Date.now();
    await writeSwarmRaw(data);

    return {
      assigned: true,
      workerName: worker.name,
      role: worker.role,
      brief: worker.brief,
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
    };
  });
}

/** Called by a worker tab content script when it completes a response or hits an error. */
export async function handleSwarmWorkerReport(
  payload: { workerName?: string; text?: string; isDone?: boolean; error?: string },
  sender: chrome.runtime.MessageSender,
): Promise<{ ok: boolean; seq?: number; status?: SwarmWorkerStatus; workerName?: string; error?: string }> {
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    let workerName = sanitizeWorkerName(payload.workerName);
    if (!workerName && typeof sender.tab?.id === 'number') {
      const byTab = Object.values(data.workers).find(w => w.tabId === sender.tab?.id && w.status !== 'closed');
      if (byTab) workerName = byTab.name;
    }
    if (!workerName) {
      return { ok: false, error: 'workerName is required for swarm report.' };
    }

    const text = typeof payload.text === 'string' ? payload.text : '';
    const errText = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
    const isDone = Boolean(payload.isDone);
    const nextStatus: SwarmWorkerStatus = errText ? 'error' : isDone ? 'done' : 'waiting';

    const entry = appendMessage(data, workerName, 'coordinator', text || errText || '(empty report)', {
      isDone,
      error: errText,
    });

    const worker = data.workers[workerName];
    if (worker) {
      worker.status = nextStatus;
      worker.updatedAt = entry.ts;
      worker.lastReportAt = entry.ts;
      worker.lastReportSnippet = (text || errText || '').slice(0, 240);
      if (errText) {
        worker.lastError = errText.slice(0, 500);
      } else {
        delete worker.lastError;
      }
    }

    await writeSwarmRaw(data);
    return { ok: true, seq: entry.seq, status: nextStatus, workerName };
  });
}

/** Returns pruned roster + latest 50 board messages for the Dashboard and Floating Panel. */
export async function getSwarmDashboardState(): Promise<{
  ok: true;
  seq: number;
  activeCount: number;
  maxWorkers: number;
  workers: SwarmWorker[];
  messages: SwarmMessage[];
}> {
  return enqueueSwarm(async () => {
    const data = await readSwarmRaw();
    const changed = await pruneClosedTabsInPlace(data);
    if (changed) await writeSwarmRaw(data);

    const workers = Object.values(data.workers).sort((a, b) => {
      const aOpen = a.status === 'closed' ? 1 : 0;
      const bOpen = b.status === 'closed' ? 1 : 0;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.updatedAt - a.updatedAt;
    });

    return {
      ok: true,
      seq: data.seq,
      activeCount: countActiveWorkers(data),
      maxWorkers: MAX_CONCURRENT_SWARM_WORKERS,
      workers,
      messages: data.messages.slice(-50),
    };
  });
}

/** Closes all open worker tabs and returns the updated dashboard snapshot. */
export async function stopAllSwarmWorkers() {
  const result = await closeSwarmWorkerByName(undefined, true);
  const state = await getSwarmDashboardState();
  return {
    ...state,
    closed: result.closed,
    closedCount: result.closedCount,
  };
}
