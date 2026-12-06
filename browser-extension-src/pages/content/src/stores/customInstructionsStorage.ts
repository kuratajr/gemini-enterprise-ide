/**
 * Chrome-local persistence for custom instructions.
 *
 * Custom instructions used to live only in the host page's `localStorage`
 * (Zustand persist blob `mcp-super-assistant-ui-store`), which made them
 * origin-local (gemini.google.com vs aistudio.google.com) and easy to lose.
 * `chrome.storage.local` is extension-wide, survives site data clearing and has
 * a 10 MB quota, which comfortably fits long system prompts (unlike
 * `chrome.storage.sync` with its 8 KB per-item limit).
 *
 * All migration decisions and user edits are sent to the background owner
 * (`chrome-extension/src/background/custom-instructions.ts`). That owner
 * performs the read-and-conditionally-write as one extension-wide serialized
 * operation, so a delayed migration in one tab can never overwrite a confirmed
 * save from another tab. Content contexts never write chrome storage directly.
 *
 * The Zustand store keeps its synchronous `localStorage` adapter for every
 * other preference (SidebarManager reads that blob synchronously), but two
 * guards keep the instruction fields out of it:
 *
 * 1. `writeCustomInstructionsFilteredPageBlob` strips the two fields from every
 *    Zustand write.
 * 2. While an origin still has the old fields in its blob and chrome has not
 *    been confirmed yet, those exact old values are merged back so an early
 *    unrelated write cannot erase the only legacy copy. Once the owner confirms
 *    an authoritative record, the fields are removed from that origin's blob
 *    without touching any other value.
 */
import { createLogger } from '@extension/shared/lib/logger';
import {
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  isValidCustomInstructionsRecord,
  resolveInitialCustomInstructions,
  type CustomInstructionsMutationMode,
  type CustomInstructionsMutationResponse,
  type CustomInstructionsRecord,
  type CustomInstructionsResolution,
  type CustomInstructionsSource,
  type CustomInstructionsValue,
} from '@extension/shared/lib/custom-instructions';

export { CUSTOM_INSTRUCTIONS_STORAGE_KEY };
export type {
  CustomInstructionsRecord,
  CustomInstructionsResolution,
  CustomInstructionsSource,
  CustomInstructionsValue,
};
export { resolveInitialCustomInstructions };

const logger = createLogger('customInstructionsStorage');

export const CUSTOM_INSTRUCTIONS_EXPORT_TYPE = 'mcp-superassistant-custom-instructions';
export const CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME = 'mcp-superassistant-custom-instructions.json';

/** Plain-text import/file limit: 512 KiB of UTF-8 text. */
export const CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES = 512 * 1024;

/**
 * JSON import/export limit. A 512 KiB plain-text prompt can serialize to up to
 * 6 bytes per input byte (worst case `\u0000`-style control escapes), plus the
 * small metadata envelope. This bound therefore covers every accepted plain
 * text backup while keeping JSON files bounded.
 */
export const CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES = CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES * 6 + 64 * 1024;

/** Zustand persist key owned by `useUIStore` (must keep its synchronous localStorage adapter). */
const LEGACY_UI_STORE_STORAGE_KEY = 'mcp-super-assistant-ui-store';

const CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS = ['customInstructions', 'customInstructionsEnabled'] as const;

export interface CustomInstructionsLoadResult {
  value: CustomInstructionsValue;
  shouldPersistToChrome: boolean;
  source: CustomInstructionsSource | 'unavailable';
  /** True when the owner wrote this context's legacy value to chrome. */
  migrated: boolean;
  /** True when a newer local save happened while the owner request was in flight. */
  stale: boolean;
  /** True when chrome storage read/migration failed; keep legacy and retry later. */
  storageError: boolean;
  /** True when the owner confirmed an authoritative record decision. */
  confirmed: boolean;
}

export interface CustomInstructionsStorageUpdate extends CustomInstructionsValue {
  source: 'startup' | 'cross-tab';
}

export type CustomInstructionsImportErrorCode = 'too_large' | 'invalid_json' | 'missing_field';

export type CustomInstructionsImportResult =
  | { ok: true; value: CustomInstructionsValue }
  | { ok: false; error: CustomInstructionsImportErrorCode };

export type CustomInstructionsExportResult = { ok: true; json: string } | { ok: false; error: 'too_large' };

/** Increments on every local save so an in-flight startup response can be discarded. */
let localWriteRevision = 0;
/** Increments whenever a cross-tab notification is applied during this page's lifetime. */
let remoteApplyRevision = 0;

let storageApplier: ((update: CustomInstructionsStorageUpdate) => void) | null = null;
let initializationPromise: Promise<boolean> | null = null;
let storageSubscription: (() => void) | null = null;

function isMutationResponse(value: unknown): value is CustomInstructionsMutationResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<CustomInstructionsMutationResponse>;
  if (candidate.ok === true) {
    const record = (candidate as { record?: unknown }).record;
    return (
      typeof (candidate as { written?: unknown }).written === 'boolean' &&
      (record === null || isValidCustomInstructionsRecord(record))
    );
  }
  if (candidate.ok === false) {
    return candidate.error === 'invalid_request' || candidate.error === 'storage_error';
  }
  return false;
}

/**
 * Ask the background owner to migrate or edit. Returns null on transport
 * failure; callers must keep the legacy copy and retry instead of writing
 * chrome storage directly.
 */
async function requestCustomInstructionsMutation(
  mode: CustomInstructionsMutationMode,
  value: CustomInstructionsValue,
): Promise<CustomInstructionsMutationResponse | null> {
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      return null;
    }

    const response: unknown = await chrome.runtime.sendMessage({
      type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
      mode,
      value,
    });
    return isMutationResponse(response) ? response : null;
  } catch (error) {
    // Never log instruction content; only the transport failure.
    logger.warn('[customInstructionsStorage] Mutation request failed:', error);
    return null;
  }
}

export function readLegacyCustomInstructionsFromLocalStorage(): CustomInstructionsValue | null {
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }

    const raw = localStorage.getItem(LEGACY_UI_STORE_STORAGE_KEY);
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw) as { state?: { preferences?: unknown } } | null;
    const preferences = parsed?.state?.preferences;
    if (!preferences || typeof preferences !== 'object') {
      return null;
    }

    const candidate = preferences as Partial<CustomInstructionsValue>;
    return {
      customInstructions: typeof candidate.customInstructions === 'string' ? candidate.customInstructions : '',
      customInstructionsEnabled:
        typeof candidate.customInstructionsEnabled === 'boolean' ? candidate.customInstructionsEnabled : false,
    };
  } catch {
    return null;
  }
}

/**
 * Persist a user edit/import via the extension-wide owner. Bumps the revision
 * synchronously so a startup response that is still in flight is discarded
 * instead of overwriting this newer value. On success, any legacy copy in this
 * origin's page blob is no longer needed and is cleaned up.
 */
export async function saveCustomInstructionsToChromeStorage(value: CustomInstructionsValue): Promise<boolean> {
  localWriteRevision += 1;
  const response = await requestCustomInstructionsMutation('edit', value);
  if (response?.ok) {
    cleanupLegacyCustomInstructionsFromPageStorage();
    return true;
  }
  return false;
}

export async function loadAndMigrateCustomInstructions(): Promise<CustomInstructionsLoadResult> {
  const revisionAtStart = localWriteRevision;
  const legacyStored = readLegacyCustomInstructionsFromLocalStorage();

  const response = await requestCustomInstructionsMutation(
    'migrate',
    legacyStored ?? { customInstructions: '', customInstructionsEnabled: false },
  );

  if (!response || !response.ok) {
    // Do NOT treat a broken extension store as "no record": keep the legacy
    // copy and let a later initialization retry.
    return {
      value: { customInstructions: '', customInstructionsEnabled: false },
      shouldPersistToChrome: false,
      source: 'unavailable',
      migrated: false,
      stale: false,
      storageError: true,
      confirmed: false,
    };
  }

  const stale = localWriteRevision !== revisionAtStart;

  if (!response.record) {
    return {
      value: { customInstructions: '', customInstructionsEnabled: false },
      shouldPersistToChrome: false,
      source: 'default',
      migrated: false,
      stale,
      storageError: false,
      confirmed: true,
    };
  }

  return {
    value: {
      customInstructions: response.record.customInstructions,
      customInstructionsEnabled: response.record.customInstructionsEnabled,
    },
    shouldPersistToChrome: false,
    source: response.written ? 'legacy' : 'chrome',
    migrated: response.written && !stale,
    stale,
    storageError: false,
    confirmed: true,
  };
}

/** Subscribe to `chrome.storage.local` changes for the custom-instructions key (cross-tab sync). */
export function subscribeCustomInstructionsStorageChanges(
  listener: (value: CustomInstructionsValue) => void,
): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return () => {};
  }

  const handleChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') {
      return;
    }

    const change = changes[CUSTOM_INSTRUCTIONS_STORAGE_KEY];
    if (!change || !isValidCustomInstructionsRecord(change.newValue)) {
      return;
    }

    listener({
      customInstructions: change.newValue.customInstructions,
      customInstructionsEnabled: change.newValue.customInstructionsEnabled,
    });
  };

  chrome.storage.onChanged.addListener(handleChanged);
  return () => chrome.storage.onChanged.removeListener(handleChanged);
}

/** Wiring point so this module stays free of a circular import on `ui.store`. */
export function setCustomInstructionsStorageApplier(
  applier: (update: CustomInstructionsStorageUpdate) => void,
): void {
  storageApplier = applier;
}

function ensureStorageSubscription(): void {
  if (storageSubscription) {
    return;
  }

  storageSubscription = subscribeCustomInstructionsStorageChanges(value => {
    remoteApplyRevision += 1;
    storageApplier?.({ ...value, source: 'cross-tab' });
    // The notification proves chrome holds a record; the page legacy copy is
    // no longer the only source and can be removed.
    cleanupLegacyCustomInstructionsFromPageStorage();
  });
}

interface PersistedPageBlob {
  state?: { preferences?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}

function parsePageBlob(raw: string | null): PersistedPageBlob | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as PersistedPageBlob) : null;
  } catch {
    return null;
  }
}

function readInstructionFields(preferences: Record<string, unknown>): Partial<CustomInstructionsValue> | null {
  const fields: Partial<CustomInstructionsValue> = {};
  if (typeof preferences.customInstructions === 'string') {
    fields.customInstructions = preferences.customInstructions;
  }
  if (typeof preferences.customInstructionsEnabled === 'boolean') {
    fields.customInstructionsEnabled = preferences.customInstructionsEnabled;
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

/**
 * Zustand persist storage adapter hook: write a page blob that never contains
 * the custom-instruction fields, while preserving the fields that already
 * existed in this origin's blob (the pre-chrome legacy copy) until cleanup.
 */
export function writeCustomInstructionsFilteredPageBlob(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  storageKey: string,
  nextSerializedState: string,
): void {
  try {
    const existingBlob = parsePageBlob(storage.getItem(storageKey));
    const nextBlob = parsePageBlob(nextSerializedState);
    if (!nextBlob) {
      return;
    }

    const preferences = nextBlob.state?.preferences;
    if (!preferences || typeof preferences !== 'object') {
      storage.setItem(storageKey, nextSerializedState);
      return;
    }

    for (const key of CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS) {
      delete preferences[key];
    }

    const existingPreferences = existingBlob?.state?.preferences;
    const legacyFields =
      existingPreferences && typeof existingPreferences === 'object'
        ? readInstructionFields(existingPreferences)
        : null;
    if (legacyFields) {
      Object.assign(preferences, legacyFields);
    }

    storage.setItem(storageKey, JSON.stringify(nextBlob));
  } catch (error) {
    logger.warn('[customInstructionsStorage] Failed to filter page storage blob:', error);
  }
}

/**
 * Remove the legacy instruction fields from this origin's page blob without
 * touching any other persisted value. Only call after the owner has confirmed
 * an authoritative record (or only default fields were present).
 */
export function cleanupLegacyCustomInstructionsFromPageStorage(
  storageKey: string = LEGACY_UI_STORE_STORAGE_KEY,
): void {
  try {
    if (typeof localStorage === 'undefined') {
      return;
    }

    const raw = localStorage.getItem(storageKey);
    const blob = parsePageBlob(raw);
    const preferences = blob?.state?.preferences;
    if (!raw || !blob || !preferences || typeof preferences !== 'object') {
      return;
    }

    let changed = false;
    for (const key of CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(preferences, key)) {
        delete preferences[key];
        changed = true;
      }
    }

    if (changed) {
      localStorage.setItem(storageKey, JSON.stringify(blob));
    }
  } catch (error) {
    logger.warn('[customInstructionsStorage] Failed to clean legacy page storage fields:', error);
  }
}

/**
 * Idempotent startup initializer: register the cross-tab listener BEFORE asking
 * the background owner to migrate, so a remote change that lands while the
 * request is in flight is applied and cannot be overwritten by a stale reply.
 * Returns false when the owner request failed; a later call retries.
 */
export function initializeCustomInstructionsStorage(): Promise<boolean> {
  if (initializationPromise) {
    return initializationPromise;
  }

  const run = (async (): Promise<boolean> => {
    if (!storageApplier) {
      logger.warn('[customInstructionsStorage] No applier registered; skipping initialization');
      return false;
    }

    // No lost-update window: subscribe before the migrate request, not after it.
    ensureStorageSubscription();
    const remoteRevisionAtStart = remoteApplyRevision;

    const loadResult = await loadAndMigrateCustomInstructions();
    if (loadResult.storageError) {
      // Keep the page legacy copy untouched and retry on a later call.
      return false;
    }

    // If a cross-tab change was applied while the request was in flight, it is
    // at least as new as this reply; never let the reply clobber it.
    if (!loadResult.stale && remoteApplyRevision === remoteRevisionAtStart && loadResult.source !== 'default') {
      storageApplier({ ...loadResult.value, source: 'startup' });
    }

    if (loadResult.confirmed) {
      cleanupLegacyCustomInstructionsFromPageStorage();
    }

    return true;
  })();

  initializationPromise = run.then(
    success => {
      if (!success) {
        initializationPromise = null;
      }
      return success;
    },
    error => {
      initializationPromise = null;
      logger.warn('[customInstructionsStorage] Initialization failed:', error);
      return false;
    },
  );

  return initializationPromise;
}

export function serializeCustomInstructionsExport(value: CustomInstructionsValue, now: Date = new Date()): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
      customInstructions: value.customInstructions,
      customInstructionsEnabled: value.customInstructionsEnabled,
      exportedAt: now.toISOString(),
    },
    null,
    2,
  );
}

export function getCustomInstructionsUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/** The UI pre-check and parser share this limit so a file is never read just to be rejected. */
export function getCustomInstructionsFileSizeLimit(fileName?: string): number {
  return fileName?.toLowerCase().endsWith('.json')
    ? CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES
    : CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES;
}

export interface CustomInstructionsImportFileInfo {
  name?: string;
  size: number;
}

export type CustomInstructionsImportPreflightResult = { ok: true } | { ok: false; error: 'too_large' };

/**
 * Metadata-only preflight: it cannot read file contents, so callers can prove
 * an oversized file is rejected before `file.text()` or any other read.
 */
export function preflightCustomInstructionsImportFile(
  file: CustomInstructionsImportFileInfo,
): CustomInstructionsImportPreflightResult {
  return file.size > getCustomInstructionsFileSizeLimit(file.name) ? { ok: false, error: 'too_large' } : { ok: true };
}

/**
 * Build an export only when its serialized JSON is guaranteed to pass the JSON
 * import bound. Never truncates; returns `too_large` so the UI can refuse.
 */
export function createCustomInstructionsExportFile(
  value: CustomInstructionsValue,
  now: Date = new Date(),
): CustomInstructionsExportResult {
  const json = serializeCustomInstructionsExport(value, now);
  if (getCustomInstructionsUtf8ByteLength(json) > CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES) {
    return { ok: false, error: 'too_large' };
  }
  return { ok: true, json };
}

function isExportableCustomInstructions(value: CustomInstructionsValue): boolean {
  return getCustomInstructionsUtf8ByteLength(serializeCustomInstructionsExport(value)) <= CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES;
}

/**
 * Parse an imported file. `.json` (or text that looks like JSON) expects the
 * export shape above; anything else is treated as plain text instructions.
 *
 * Plain text keeps the 512 KiB file cap. JSON gets the larger, escape-aware
 * file cap, but the parsed content must still re-serialize within that cap so
 * an accepted backup can always be exported again without truncation.
 */
export function parseCustomInstructionsImport(rawText: string, fileName?: string): CustomInstructionsImportResult {
  const trimmed = rawText.trim();
  const looksLikeJson = (fileName?.toLowerCase().endsWith('.json') ?? false) || trimmed.startsWith('{');
  const fileLimit = looksLikeJson ? CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES : CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES;

  if (getCustomInstructionsUtf8ByteLength(rawText) > fileLimit) {
    return { ok: false, error: 'too_large' };
  }

  if (!looksLikeJson) {
    const value: CustomInstructionsValue = {
      customInstructions: rawText,
      customInstructionsEnabled: trimmed.length > 0,
    };
    return isExportableCustomInstructions(value) ? { ok: true, value } : { ok: false, error: 'too_large' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'missing_field' };
  }

  const candidate = parsed as Partial<CustomInstructionsValue>;
  if (typeof candidate.customInstructions !== 'string') {
    return { ok: false, error: 'missing_field' };
  }

  const value: CustomInstructionsValue = {
    customInstructions: candidate.customInstructions,
    customInstructionsEnabled:
      typeof candidate.customInstructionsEnabled === 'boolean'
        ? candidate.customInstructionsEnabled
        : candidate.customInstructions.trim().length > 0,
  };

  return isExportableCustomInstructions(value) ? { ok: true, value } : { ok: false, error: 'too_large' };
}

/** Test-only reset for module-level single-flight/listener/revision state. */
export function resetCustomInstructionsStorageForTesting(): void {
  storageSubscription?.();
  storageSubscription = null;
  initializationPromise = null;
  localWriteRevision = 0;
  remoteApplyRevision = 0;
}
