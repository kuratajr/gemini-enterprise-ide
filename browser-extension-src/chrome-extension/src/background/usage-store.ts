import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('UsageStore');

export const USAGE_STORAGE_KEY = 'mcp_ge_usage_v1';
const MAX_USAGE_EVENTS = 2000;
const MAX_TOOL_NAMES_PER_EVENT = 50;
const MAX_ERROR_SNIPPET_LENGTH = 500;

export interface UsageEventRecord {
  id: string;
  ts: number;
  model: string;
  sessionId: string;
  estInTokens: number;
  estOutTokens: number;
  ttftMs: number | null;
  durationMs: number;
  tokPerSec: number | null;
  toolCalls: number;
  toolErrors: number;
  toolNames: string[];
  rateLimited: boolean;
  errorSnippet?: string;
}

export interface ModelSoftCap {
  hourlyLimit?: number;
  dailyLimit?: number;
}

export interface UsageStoreData {
  version: 1;
  events: UsageEventRecord[];
  softCaps: Record<string, ModelSoftCap>;
  lastRateLimitByModel: Record<string, { ts: number; message: string }>;
}

const createEmptyUsageStore = (): UsageStoreData => ({
  version: 1,
  events: [],
  softCaps: {},
  lastRateLimitByModel: {},
});

// Serialize all storage read-modify-write transitions so concurrent messages never drop updates.
let operationQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(op: () => Promise<T>): Promise<T> {
  const next = operationQueue.then(op, op);
  operationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n);
}

function toPositiveNullableNumber(value: unknown, decimals = 2): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function normalizeModelName(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed.slice(0, 120) : 'Auto';
}

function sanitizeEvent(raw: unknown): UsageEventRecord {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawTs = Number(obj.ts);
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.round(rawTs) : Date.now();
  const rawId = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim().slice(0, 96) : '';
  const id = rawId || `evt-${ts}-${Math.random().toString(36).slice(2, 8)}`;

  const toolNames = Array.isArray(obj.toolNames)
    ? obj.toolNames
        .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
        .map(name => name.trim().slice(0, 120))
        .slice(0, MAX_TOOL_NAMES_PER_EVENT)
    : [];

  const rawSnippet = typeof obj.errorSnippet === 'string' ? obj.errorSnippet.trim() : '';
  const errorSnippet = rawSnippet.length > 0 ? rawSnippet.slice(0, MAX_ERROR_SNIPPET_LENGTH) : undefined;

  const ttftMs = toPositiveNullableNumber(obj.ttftMs, 0);
  const tokPerSec = toPositiveNullableNumber(obj.tokPerSec, 2);

  const record: UsageEventRecord = {
    id,
    ts,
    model: normalizeModelName(obj.model),
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId.trim().slice(0, 160) : '',
    estInTokens: toNonNegativeInt(obj.estInTokens, 0),
    estOutTokens: toNonNegativeInt(obj.estOutTokens, 0),
    ttftMs,
    durationMs: toNonNegativeInt(obj.durationMs, 0),
    tokPerSec,
    toolCalls: toNonNegativeInt(obj.toolCalls, toolNames.length),
    toolErrors: toNonNegativeInt(obj.toolErrors, 0),
    toolNames,
    rateLimited: Boolean(obj.rateLimited),
  };

  if (errorSnippet !== undefined) {
    record.errorSnippet = errorSnippet;
  }

  return record;
}

function sanitizeSoftCaps(raw: unknown): Record<string, ModelSoftCap> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ModelSoftCap> = {};
  for (const [rawModel, rawCap] of Object.entries(raw as Record<string, unknown>)) {
    const model = rawModel.trim().slice(0, 120);
    if (!model || !rawCap || typeof rawCap !== 'object') continue;
    const capObj = rawCap as Record<string, unknown>;
    const cap: ModelSoftCap = {};

    if (capObj.hourlyLimit !== undefined && capObj.hourlyLimit !== null && capObj.hourlyLimit !== '') {
      const h = Number(capObj.hourlyLimit);
      if (Number.isFinite(h) && h > 0) {
        cap.hourlyLimit = Math.round(h);
      }
    }
    if (capObj.dailyLimit !== undefined && capObj.dailyLimit !== null && capObj.dailyLimit !== '') {
      const d = Number(capObj.dailyLimit);
      if (Number.isFinite(d) && d > 0) {
        cap.dailyLimit = Math.round(d);
      }
    }

    if (cap.hourlyLimit !== undefined || cap.dailyLimit !== undefined) {
      out[model] = cap;
    }
  }
  return out;
}

function sanitizeRateLimits(raw: unknown): Record<string, { ts: number; message: string }> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, { ts: number; message: string }> = {};
  for (const [rawModel, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    const model = rawModel.trim().slice(0, 120);
    if (!model || !rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as Record<string, unknown>;
    const ts = Number(entry.ts);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const message =
      typeof entry.message === 'string' && entry.message.trim().length > 0
        ? entry.message.trim().slice(0, MAX_ERROR_SNIPPET_LENGTH)
        : 'Rate limit detected';
    out[model] = { ts: Math.round(ts), message };
  }
  return out;
}

function normalizeStoreData(raw: unknown): UsageStoreData {
  if (!raw || typeof raw !== 'object') return createEmptyUsageStore();
  const obj = raw as Record<string, unknown>;
  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  const events = rawEvents.slice(-MAX_USAGE_EVENTS).map(sanitizeEvent);

  return {
    version: 1,
    events,
    softCaps: sanitizeSoftCaps(obj.softCaps),
    lastRateLimitByModel: sanitizeRateLimits(obj.lastRateLimitByModel),
  };
}

async function readStoreRaw(): Promise<UsageStoreData> {
  try {
    const stored = await chrome.storage.local.get<Record<string, unknown>>(USAGE_STORAGE_KEY);
    return normalizeStoreData(stored?.[USAGE_STORAGE_KEY]);
  } catch (error) {
    logger.warn('[UsageStore] Failed to read usage store, returning empty defaults:', error);
    return createEmptyUsageStore();
  }
}

async function writeStoreRaw(data: UsageStoreData): Promise<void> {
  await chrome.storage.local.set({ [USAGE_STORAGE_KEY]: data });
}

export async function getUsageStoreData(): Promise<UsageStoreData> {
  return enqueue(() => readStoreRaw());
}

export async function recordUsageEvent(rawEvent: Partial<UsageEventRecord>): Promise<UsageEventRecord> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    const event = sanitizeEvent(rawEvent);

    data.events.push(event);
    if (data.events.length > MAX_USAGE_EVENTS) {
      data.events = data.events.slice(data.events.length - MAX_USAGE_EVENTS);
    }

    if (event.rateLimited) {
      data.lastRateLimitByModel[event.model] = {
        ts: event.ts,
        message: event.errorSnippet || 'Rate limit / quota warning detected in session',
      };
    }

    await writeStoreRaw(data);
    return event;
  });
}

export async function setUsageSoftCaps(rawSoftCaps: Record<string, ModelSoftCap>): Promise<UsageStoreData> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    data.softCaps = sanitizeSoftCaps(rawSoftCaps);
    await writeStoreRaw(data);
    return data;
  });
}

export async function clearUsageHistory(): Promise<UsageStoreData> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    data.events = [];
    data.lastRateLimitByModel = {};
    await writeStoreRaw(data);
    return data;
  });
}
