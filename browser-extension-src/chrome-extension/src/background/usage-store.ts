import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('UsageStore');

export const USAGE_STORAGE_KEY = 'mcp_ge_usage_v1';
export const LEGACY_ACCOUNT_ID = 'legacy';
export const LEGACY_ACCOUNT_LABEL = 'Lịch sử trước v0.3.1';
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const MAX_USAGE_EVENTS = 2000;
const MAX_TOOL_NAMES_PER_EVENT = 50;
const MAX_ERROR_SNIPPET_LENGTH = 500;

export interface AccountInfo {
  id: string;
  label: string;
  lastSeenAt: number;
}

export interface UsageEventRecord {
  id: string;
  ts: number;
  accountId?: string;
  accountLabel?: string;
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
  fiveHourLimit?: number;
  hourlyLimit?: number;
  dailyLimit?: number;
}

export interface RateLimitMark {
  ts: number;
  message: string;
  turnsIn5hAtLimit: number;
}

export interface UsageStoreData {
  version: 1;
  activeAccountId: string | null;
  accounts: Record<string, AccountInfo>;
  events: UsageEventRecord[];
  softCaps: Record<string, ModelSoftCap>;
  softCapsByAccount: Record<string, Record<string, ModelSoftCap>>;
  lastRateLimitByModel: Record<string, { ts: number; message: string }>;
  lastRateLimitByAccountModel: Record<string, RateLimitMark>;
}

const createEmptyUsageStore = (): UsageStoreData => ({
  version: 1,
  activeAccountId: null,
  accounts: {},
  events: [],
  softCaps: {},
  softCapsByAccount: {},
  lastRateLimitByModel: {},
  lastRateLimitByAccountModel: {},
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

function normalizeAccountId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : null;
}

function isGenericAccountLabel(label: string, accountId: string): boolean {
  if (!label) return true;
  if (label === accountId) return true;
  if (label === 'Current Account' || label === 'Account hiện tại') return true;
  if (/^Account #\S+$/i.test(label)) return true;
  return false;
}

function chooseAccountLabel(incoming: unknown, existing: string | undefined, accountId: string): string {
  const cleanIncoming = typeof incoming === 'string' ? incoming.trim().slice(0, 120) : '';
  const cleanExisting = typeof existing === 'string' ? existing.trim().slice(0, 120) : '';

  if (accountId === LEGACY_ACCOUNT_ID) {
    return cleanIncoming || cleanExisting || LEGACY_ACCOUNT_LABEL;
  }
  if (cleanIncoming && !isGenericAccountLabel(cleanIncoming, accountId)) {
    return cleanIncoming;
  }
  if (cleanExisting && !isGenericAccountLabel(cleanExisting, accountId)) {
    return cleanExisting;
  }
  return cleanIncoming || cleanExisting || (accountId === 'default' ? 'Current Account' : accountId);
}

export function makeAccountModelKey(accountId: string, model: string): string {
  return `${accountId}::${model}`;
}

function sanitizeEvent(
  raw: unknown,
  fallbackAccount?: { accountId: string; accountLabel: string },
): UsageEventRecord {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawTs = Number(obj.ts);
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.round(rawTs) : Date.now();
  const rawId = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim().slice(0, 96) : '';
  const id = rawId || `evt-${ts}-${Math.random().toString(36).slice(2, 8)}`;

  const explicitAccountId = normalizeAccountId(obj.accountId);
  const accountId = explicitAccountId ?? fallbackAccount?.accountId ?? LEGACY_ACCOUNT_ID;
  const accountLabel = chooseAccountLabel(
    obj.accountLabel,
    fallbackAccount?.accountLabel,
    accountId,
  );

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
    accountId,
    accountLabel,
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

    if (capObj.fiveHourLimit !== undefined && capObj.fiveHourLimit !== null && capObj.fiveHourLimit !== '') {
      const f = Number(capObj.fiveHourLimit);
      if (Number.isFinite(f) && f > 0) {
        cap.fiveHourLimit = Math.round(f);
      }
    }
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

    if (cap.fiveHourLimit !== undefined || cap.hourlyLimit !== undefined || cap.dailyLimit !== undefined) {
      out[model] = cap;
    }
  }
  return out;
}

function sanitizeSoftCapsByAccount(raw: unknown): Record<string, Record<string, ModelSoftCap>> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, Record<string, ModelSoftCap>> = {};
  for (const [rawAccId, rawCaps] of Object.entries(raw as Record<string, unknown>)) {
    const accountId = normalizeAccountId(rawAccId);
    if (!accountId) continue;
    out[accountId] = sanitizeSoftCaps(rawCaps);
  }
  return out;
}

function sanitizeLegacyRateLimits(raw: unknown): Record<string, { ts: number; message: string }> {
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

function sanitizeRateLimitByAccountModel(raw: unknown): Record<string, RateLimitMark> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, RateLimitMark> = {};
  for (const [rawKey, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    const sep = rawKey.indexOf('::');
    if (sep <= 0 || sep >= rawKey.length - 2) continue;
    const accountId = normalizeAccountId(rawKey.slice(0, sep));
    const model = normalizeModelName(rawKey.slice(sep + 2));
    if (!accountId || !rawEntry || typeof rawEntry !== 'object') continue;

    const entry = rawEntry as Record<string, unknown>;
    const ts = Number(entry.ts);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const message =
      typeof entry.message === 'string' && entry.message.trim().length > 0
        ? entry.message.trim().slice(0, MAX_ERROR_SNIPPET_LENGTH)
        : 'Rate limit detected';
    const turnsIn5hAtLimit = toNonNegativeInt(entry.turnsIn5hAtLimit, 0);

    out[makeAccountModelKey(accountId, model)] = {
      ts: Math.round(ts),
      message,
      turnsIn5hAtLimit,
    };
  }
  return out;
}

function sanitizeAccounts(raw: unknown): Record<string, AccountInfo> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, AccountInfo> = {};
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== 'object') continue;
    const val = rawVal as Record<string, unknown>;
    const id = normalizeAccountId(val.id ?? rawKey);
    if (!id) continue;
    const rawSeen = Number(val.lastSeenAt);
    const lastSeenAt = Number.isFinite(rawSeen) && rawSeen > 0 ? Math.round(rawSeen) : Date.now();
    out[id] = {
      id,
      label: chooseAccountLabel(val.label, undefined, id),
      lastSeenAt,
    };
  }
  return out;
}

function normalizeStoreData(raw: unknown): UsageStoreData {
  if (!raw || typeof raw !== 'object') return createEmptyUsageStore();
  const obj = raw as Record<string, unknown>;

  const accounts = sanitizeAccounts(obj.accounts);
  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  const events = rawEvents.slice(-MAX_USAGE_EVENTS).map(item =>
    sanitizeEvent(item, {
      accountId: LEGACY_ACCOUNT_ID,
      accountLabel: LEGACY_ACCOUNT_LABEL,
    }),
  );

  // Ensure every account referenced by events exists in the accounts map so selectors stay consistent.
  for (const evt of events) {
    const accId = evt.accountId || LEGACY_ACCOUNT_ID;
    const existing = accounts[accId];
    const label = chooseAccountLabel(evt.accountLabel, existing?.label, accId);
    const lastSeenAt = Math.max(existing?.lastSeenAt ?? 0, evt.ts);
    accounts[accId] = { id: accId, label, lastSeenAt };
  }

  const activeAccountId = normalizeAccountId(obj.activeAccountId);

  return {
    version: 1,
    activeAccountId,
    accounts,
    events,
    softCaps: sanitizeSoftCaps(obj.softCaps),
    softCapsByAccount: sanitizeSoftCapsByAccount(obj.softCapsByAccount),
    lastRateLimitByModel: sanitizeLegacyRateLimits(obj.lastRateLimitByModel),
    lastRateLimitByAccountModel: sanitizeRateLimitByAccountModel(obj.lastRateLimitByAccountModel),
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

export async function setActiveAccount(accountId: string, accountLabel?: string): Promise<UsageStoreData> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    const cleanId = normalizeAccountId(accountId);
    if (!cleanId) return data;

    const existing = data.accounts[cleanId];
    const label = chooseAccountLabel(accountLabel, existing?.label, cleanId);
    data.accounts[cleanId] = {
      id: cleanId,
      label,
      lastSeenAt: Date.now(),
    };
    data.activeAccountId = cleanId;

    await writeStoreRaw(data);
    return data;
  });
}

export async function recordUsageEvent(rawEvent: Partial<UsageEventRecord>): Promise<UsageEventRecord> {
  return enqueue(async () => {
    const data = await readStoreRaw();

    const explicitAccountId = normalizeAccountId(rawEvent?.accountId);
    const resolvedAccountId = explicitAccountId || data.activeAccountId || 'default';
    const existingAccount = data.accounts[resolvedAccountId];
    const resolvedLabel = chooseAccountLabel(rawEvent?.accountLabel, existingAccount?.label, resolvedAccountId);

    const event = sanitizeEvent(
      {
        ...rawEvent,
        accountId: resolvedAccountId,
        accountLabel: resolvedLabel,
      },
      { accountId: resolvedAccountId, accountLabel: resolvedLabel },
    );

    data.accounts[resolvedAccountId] = {
      id: resolvedAccountId,
      label: resolvedLabel,
      lastSeenAt: Math.max(existingAccount?.lastSeenAt ?? 0, event.ts, Date.now()),
    };
    data.activeAccountId = resolvedAccountId;

    data.events.push(event);
    if (data.events.length > MAX_USAGE_EVENTS) {
      data.events = data.events.slice(data.events.length - MAX_USAGE_EVENTS);
    }

    if (event.rateLimited) {
      const windowStart = event.ts - FIVE_HOURS_MS;
      let turnsIn5hAtLimit = 0;
      for (const item of data.events) {
        if ((item.accountId || LEGACY_ACCOUNT_ID) !== resolvedAccountId) continue;
        if (item.model !== event.model) continue;
        if (item.ts >= windowStart && item.ts <= event.ts) {
          turnsIn5hAtLimit += 1;
        }
      }

      const message = event.errorSnippet || 'Rate limit detected';
      data.lastRateLimitByAccountModel[makeAccountModelKey(resolvedAccountId, event.model)] = {
        ts: event.ts,
        message,
        turnsIn5hAtLimit,
      };
      data.lastRateLimitByModel[event.model] = {
        ts: event.ts,
        message,
      };
    }

    await writeStoreRaw(data);
    return event;
  });
}

export async function setUsageSoftCaps(
  rawSoftCaps: Record<string, ModelSoftCap>,
  accountId?: string | null,
): Promise<UsageStoreData> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    const sanitized = sanitizeSoftCaps(rawSoftCaps);
    const cleanAccountId = normalizeAccountId(accountId);

    if (cleanAccountId) {
      data.softCapsByAccount[cleanAccountId] = sanitized;
    } else {
      data.softCaps = sanitized;
      if (data.activeAccountId) {
        data.softCapsByAccount[data.activeAccountId] = sanitized;
      }
    }

    await writeStoreRaw(data);
    return data;
  });
}

export const setSoftCaps = setUsageSoftCaps;

export async function clearUsageHistory(accountId?: string | null): Promise<UsageStoreData> {
  return enqueue(async () => {
    const data = await readStoreRaw();
    const cleanAccountId = normalizeAccountId(accountId);

    if (cleanAccountId) {
      data.events = data.events.filter(evt => (evt.accountId || LEGACY_ACCOUNT_ID) !== cleanAccountId);
      const prefix = `${cleanAccountId}::`;
      for (const key of Object.keys(data.lastRateLimitByAccountModel)) {
        if (key.startsWith(prefix)) {
          delete data.lastRateLimitByAccountModel[key];
        }
      }
    } else {
      data.events = [];
      data.lastRateLimitByModel = {};
      data.lastRateLimitByAccountModel = {};
    }

    await writeStoreRaw(data);
    return data;
  });
}
