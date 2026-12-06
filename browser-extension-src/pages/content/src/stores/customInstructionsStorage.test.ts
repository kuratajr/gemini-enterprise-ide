// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsStorage.test.ts
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';
import {
  CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  cleanupLegacyCustomInstructionsFromPageStorage,
  createCustomInstructionsExportFile,
  getCustomInstructionsFileSizeLimit,
  getCustomInstructionsUtf8ByteLength,
  loadAndMigrateCustomInstructions,
  parseCustomInstructionsImport,
  preflightCustomInstructionsImportFile,
  resetCustomInstructionsStorageForTesting,
  resolveInitialCustomInstructions,
  saveCustomInstructionsToChromeStorage,
  serializeCustomInstructionsExport,
  subscribeCustomInstructionsStorageChanges,
  writeCustomInstructionsFilteredPageBlob,
  type CustomInstructionsValue,
} from './customInstructionsStorage';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const globalScope = globalThis as unknown as { chrome?: unknown; localStorage?: unknown };
const LEGACY_UI_STORE_KEY = 'mcp-super-assistant-ui-store';

/** Production receiver/handler; tests wire it behind the production sender. */
const mutationTransport = (message: unknown) =>
  new Promise(resolve => {
    handleCustomInstructionsMutation(message, resolve);
  });

beforeEach(() => {
  resetCustomInstructionsStorageForTesting();
  globalScope.chrome = undefined;
  globalScope.localStorage = undefined;
});

function installChromeMock(initialData: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initialData };
  const listeners = new Set<StorageChangeListener>();

  const chromeMock = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        async get(key: string) {
          return key in data ? { [key]: data[key] } : {};
        },
        async set(items: Record<string, unknown>) {
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: data[key], newValue };
            data[key] = newValue;
          }
          for (const listener of listeners) {
            listener(changes, 'local');
          }
        },
        async remove(key: string) {
          delete data[key];
        },
      },
      onChanged: {
        addListener(listener: StorageChangeListener) {
          listeners.add(listener);
        },
        removeListener(listener: StorageChangeListener) {
          listeners.delete(listener);
        },
      },
    },
  };

  const previousChrome = globalScope.chrome;
  globalScope.chrome = chromeMock;

  return {
    data,
    emit(changes: Record<string, chrome.storage.StorageChange>, areaName = 'local') {
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    },
    listenerCount() {
      return listeners.size;
    },
    restore() {
      globalScope.chrome = previousChrome;
    },
  };
}

function installLocalStorageMock(initialValue: CustomInstructionsValue | null) {
  const data = new Map<string, string>();
  if (initialValue) {
    data.set(LEGACY_UI_STORE_KEY, JSON.stringify({ state: { preferences: initialValue }, version: 0 }));
  }

  const previousLocalStorage = globalScope.localStorage;
  globalScope.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
  };

  return {
    data,
    restore() {
      globalScope.localStorage = previousLocalStorage;
    },
  };
}

const recordFrom = (value: unknown) =>
  value as { customInstructions?: unknown; customInstructionsEnabled?: unknown; updatedAt?: unknown } | undefined;

test('resolveInitialCustomInstructions: a valid chrome record wins over non-empty legacy data', () => {
  const result = resolveInitialCustomInstructions(
    { customInstructions: '', customInstructionsEnabled: false, updatedAt: 1 },
    { customInstructions: 'legacy prompt', customInstructionsEnabled: true },
  );

  assert.deepEqual(result.value, { customInstructions: '', customInstructionsEnabled: false });
  assert.equal(result.shouldPersistToChrome, false);
  assert.equal(result.source, 'chrome');
});

test('resolveInitialCustomInstructions: non-empty legacy data migrates when chrome has no record', () => {
  const result = resolveInitialCustomInstructions(undefined, {
    customInstructions: 'legacy prompt',
    customInstructionsEnabled: false,
  });

  assert.deepEqual(result.value, { customInstructions: 'legacy prompt', customInstructionsEnabled: false });
  assert.equal(result.shouldPersistToChrome, true);
  assert.equal(result.source, 'legacy');
});

test('resolveInitialCustomInstructions: enabled-but-empty legacy data also migrates', () => {
  const result = resolveInitialCustomInstructions(
    undefined,
    { customInstructions: '', customInstructionsEnabled: true },
  );

  assert.deepEqual(result.value, { customInstructions: '', customInstructionsEnabled: true });
  assert.equal(result.shouldPersistToChrome, true);
  assert.equal(result.source, 'legacy');
});

test('resolveInitialCustomInstructions: empty legacy + absent chrome does not persist a tombstone', () => {
  const result = resolveInitialCustomInstructions(undefined, { customInstructions: '', customInstructionsEnabled: false });

  assert.deepEqual(result.value, { customInstructions: '', customInstructionsEnabled: false });
  assert.equal(result.shouldPersistToChrome, false);
  assert.equal(result.source, 'default');
});

test('resolveInitialCustomInstructions: an invalid chrome value falls back to legacy data', () => {
  const result = resolveInitialCustomInstructions(
    { customInstructions: 42, customInstructionsEnabled: true },
    { customInstructions: 'legacy', customInstructionsEnabled: true },
  );

  assert.equal(result.source, 'legacy');
  assert.equal(result.shouldPersistToChrome, true);
});

test('loadAndMigrateCustomInstructions: migrates legacy localStorage into chrome once', async () => {
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock({
    customInstructions: 'legacy prompt',
    customInstructionsEnabled: true,
  });

  try {
    const result = await loadAndMigrateCustomInstructions();

    assert.equal(result.source, 'legacy');
    assert.equal(result.migrated, true);
    assert.equal(result.stale, false);

    const stored = recordFrom(chromeMock.data[CUSTOM_INSTRUCTIONS_STORAGE_KEY]);
    assert.equal(stored?.customInstructions, 'legacy prompt');
    assert.equal(stored?.customInstructionsEnabled, true);
    assert.equal(typeof stored?.updatedAt, 'number');
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('loadAndMigrateCustomInstructions: untouched origin writes nothing to chrome', async () => {
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock(null);

  try {
    const result = await loadAndMigrateCustomInstructions();

    assert.equal(result.source, 'default');
    assert.equal(result.migrated, false);
    assert.equal(CUSTOM_INSTRUCTIONS_STORAGE_KEY in chromeMock.data, false);
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('save + load round-trips through chrome and beats stale legacy data', async () => {
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock({
    customInstructions: 'stale legacy prompt',
    customInstructionsEnabled: true,
  });

  try {
    await saveCustomInstructionsToChromeStorage({
      customInstructions: 'fresh prompt',
      customInstructionsEnabled: false,
    });

    const result = await loadAndMigrateCustomInstructions();

    assert.equal(result.source, 'chrome');
    assert.equal(result.migrated, false);
    assert.deepEqual(result.value, { customInstructions: 'fresh prompt', customInstructionsEnabled: false });
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('loadAndMigrateCustomInstructions: a save during the read marks the hydration stale', async () => {
  let resolveGet!: (value: Record<string, unknown>) => void;
  const pendingGet = new Promise<Record<string, unknown>>(resolve => {
    resolveGet = resolve;
  });

  const previousChrome = globalScope.chrome;
  globalScope.chrome = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        get: () => pendingGet,
        set: async () => {},
        remove: async () => {},
      },
      onChanged: {
        addListener: () => {},
        removeListener: () => {},
      },
    },
  };

  try {
    const loadPromise = loadAndMigrateCustomInstructions();
    const savePromise = saveCustomInstructionsToChromeStorage({
      customInstructions: 'newer prompt',
      customInstructionsEnabled: true,
    });
    resolveGet({});

    const result = await loadPromise;
    assert.equal(result.stale, true);
    assert.equal(result.migrated, false);
    await savePromise;
  } finally {
    globalScope.chrome = previousChrome;
  }
});

test('subscribeCustomInstructionsStorageChanges: local key only, listener removable', () => {
  const chromeMock = installChromeMock();
  const received: CustomInstructionsValue[] = [];

  try {
    const unsubscribe = subscribeCustomInstructionsStorageChanges(value => received.push(value));

    chromeMock.emit({
      [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
        newValue: { customInstructions: 'from another tab', customInstructionsEnabled: true },
      },
    });
    assert.equal(received.length, 1);

    chromeMock.emit(
      {
        [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
          newValue: { customInstructions: 'sync ignored', customInstructionsEnabled: true },
        },
      },
      'sync',
    );
    chromeMock.emit({ mcp_unrelated_key: { newValue: 1 } });
    chromeMock.emit({
      [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: { newValue: { customInstructions: 5, customInstructionsEnabled: true } },
    });
    assert.equal(received.length, 1);

    unsubscribe();
    assert.equal(chromeMock.listenerCount(), 0);
    chromeMock.emit({
      [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
        newValue: { customInstructions: 'after unsubscribe', customInstructionsEnabled: true },
      },
    });
    assert.equal(received.length, 1);
  } finally {
    chromeMock.restore();
  }
});

test('export -> import round-trip preserves multi-line CJK content larger than 8 KB', () => {
  const customInstructions = `系统提示：\n${'请始终遵守以下规则。\n'.repeat(1200)}结尾`;
  assert.ok(Buffer.byteLength(customInstructions, 'utf8') > 8 * 1024);

  const json = serializeCustomInstructionsExport(
    { customInstructions, customInstructionsEnabled: true },
    new Date('2026-12-04T00:00:00.000Z'),
  );
  const payload = JSON.parse(json) as Record<string, unknown>;

  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.type, CUSTOM_INSTRUCTIONS_EXPORT_TYPE);
  assert.equal(payload.exportedAt, '2026-12-04T00:00:00.000Z');

  const imported = parseCustomInstructionsImport(json, 'mcp-superassistant-custom-instructions.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, customInstructions);
  assert.equal(imported.value.customInstructionsEnabled, true);
});

test('plain .txt / .md import uses the raw text and enables non-empty content', () => {
  const imported = parseCustomInstructionsImport('# Rules\n\nBe concise.', 'rules.md');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, '# Rules\n\nBe concise.');
  assert.equal(imported.value.customInstructionsEnabled, true);

  const blank = parseCustomInstructionsImport('   \n\t ', 'rules.txt');
  if (!blank.ok) {
    assert.fail(`unexpected import error: ${blank.error}`);
  }
  assert.equal(blank.value.customInstructionsEnabled, false);
});

test('JSON import without a boolean enabled flag derives it from content', () => {
  const imported = parseCustomInstructionsImport(JSON.stringify({ customInstructions: 'only text' }), 'prompt.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructionsEnabled, true);
});

test('malformed JSON, missing fields, and oversized payloads return structured errors', () => {
  assert.deepEqual(parseCustomInstructionsImport('{not valid json', 'broken.json'), {
    ok: false,
    error: 'invalid_json',
  });

  assert.deepEqual(parseCustomInstructionsImport(JSON.stringify({ foo: 'bar' }), 'broken.json'), {
    ok: false,
    error: 'missing_field',
  });

  assert.deepEqual(parseCustomInstructionsImport(JSON.stringify({ customInstructions: 42 }), 'broken.json'), {
    ok: false,
    error: 'missing_field',
  });

  assert.deepEqual(parseCustomInstructionsImport('[1,2,3]', 'array.json'), {
    ok: false,
    error: 'missing_field',
  });

  const oversized = 'a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 1);
  assert.deepEqual(parseCustomInstructionsImport(oversized, 'huge.txt'), {
    ok: false,
    error: 'too_large',
  });
});

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('page blob adapter strips instruction fields from a fresh origin', () => {
  const storage = createMemoryStorage();
  const next = JSON.stringify({
    state: {
      preferences: { autoSubmit: true, customInstructions: 'new text', customInstructionsEnabled: true },
      sidebar: { width: 333 },
    },
    version: 0,
  });

  writeCustomInstructionsFilteredPageBlob(storage, LEGACY_UI_STORE_KEY, next);

  const blob = JSON.parse(storage.data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal('customInstructions' in blob.state.preferences, false);
  assert.equal('customInstructionsEnabled' in blob.state.preferences, false);
  assert.equal(blob.state.preferences.autoSubmit, true);
  assert.equal(blob.state.sidebar.width, 333);
});

test('page blob adapter keeps the old legacy fields until they are cleaned', () => {
  const storage = createMemoryStorage({
    [LEGACY_UI_STORE_KEY]: JSON.stringify({
      state: {
        preferences: { autoSubmit: true, customInstructions: 'old text', customInstructionsEnabled: true },
      },
      version: 0,
    }),
  });
  const next = JSON.stringify({
    state: {
      preferences: { autoSubmit: false, customInstructions: 'new text', customInstructionsEnabled: false },
    },
    version: 0,
  });

  writeCustomInstructionsFilteredPageBlob(storage, LEGACY_UI_STORE_KEY, next);

  const blob = JSON.parse(storage.data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal(blob.state.preferences.customInstructions, 'old text');
  assert.equal(blob.state.preferences.customInstructionsEnabled, true);
  assert.equal(blob.state.preferences.autoSubmit, false);
});

test('cleanup removes only instruction fields from the page blob', () => {
  const storage = createMemoryStorage({
    [LEGACY_UI_STORE_KEY]: JSON.stringify({
      state: {
        preferences: { autoSubmit: true, customInstructions: 'old text', customInstructionsEnabled: true },
        sidebar: { width: 345, isVisible: false },
      },
      version: 0,
    }),
  });
  globalScope.localStorage = storage;

  cleanupLegacyCustomInstructionsFromPageStorage();

  const blob = JSON.parse(storage.data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal('customInstructions' in blob.state.preferences, false);
  assert.equal('customInstructionsEnabled' in blob.state.preferences, false);
  assert.equal(blob.state.preferences.autoSubmit, true);
  assert.equal(blob.state.sidebar.width, 345);
  assert.equal(blob.state.sidebar.isVisible, false);
});

test('read failure is unavailable, not absent, and a retry migrates legacy data', async () => {
  const data: Record<string, unknown> = {};
  let failReads = true;
  const previousChrome = globalScope.chrome;
  globalScope.chrome = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        get: async () => {
          if (failReads) {
            throw new Error('read failed');
          }
          return {};
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(data, items);
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };
  const localStorageMock = installLocalStorageMock({ customInstructions: 'legacy', customInstructionsEnabled: true });

  try {
    const first = await loadAndMigrateCustomInstructions();
    assert.equal(first.source, 'unavailable');
    assert.equal(first.storageError, true);
    assert.equal(first.migrated, false);
    assert.equal(CUSTOM_INSTRUCTIONS_STORAGE_KEY in data, false);

    failReads = false;
    const second = await loadAndMigrateCustomInstructions();
    assert.equal(second.source, 'legacy');
    assert.equal(second.storageError, false);
    assert.equal(second.migrated, true);
    assert.equal(recordFrom(data[CUSTOM_INSTRUCTIONS_STORAGE_KEY])?.customInstructions, 'legacy');
  } finally {
    globalScope.chrome = previousChrome;
    localStorageMock.restore();
  }
});

test('migration write failure keeps a retryable error and succeeds on retry', async () => {
  const data: Record<string, unknown> = {};
  let failWrites = true;
  const previousChrome = globalScope.chrome;
  globalScope.chrome = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        get: async () => ({}),
        set: async (items: Record<string, unknown>) => {
          if (failWrites) {
            throw new Error('write failed');
          }
          Object.assign(data, items);
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };
  const localStorageMock = installLocalStorageMock({ customInstructions: 'legacy', customInstructionsEnabled: true });

  try {
    const first = await loadAndMigrateCustomInstructions();
    assert.equal(first.source, 'unavailable');
    assert.equal(first.storageError, true);
    assert.equal(first.migrated, false);
    assert.equal(CUSTOM_INSTRUCTIONS_STORAGE_KEY in data, false);

    failWrites = false;
    const second = await loadAndMigrateCustomInstructions();
    assert.equal(second.storageError, false);
    assert.equal(second.migrated, true);
    assert.equal(recordFrom(data[CUSTOM_INSTRUCTIONS_STORAGE_KEY])?.customInstructions, 'legacy');
  } finally {
    globalScope.chrome = previousChrome;
    localStorageMock.restore();
  }
});

test('a slow migration write cannot land after a newer save', async () => {
  const data: Record<string, unknown> = {};
  const pendingWrites: Array<() => void> = [];
  const previousChrome = globalScope.chrome;
  globalScope.chrome = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        get: async () => ({}),
        set: (items: Record<string, unknown>) =>
          new Promise<void>(resolve => {
            pendingWrites.push(() => {
              Object.assign(data, items);
              resolve();
            });
          }),
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };
  const localStorageMock = installLocalStorageMock({ customInstructions: 'legacy', customInstructionsEnabled: true });

  try {
    const loadPromise = loadAndMigrateCustomInstructions();
    await waitFor(() => pendingWrites.length === 1, 'migration write');

    const savePromise = saveCustomInstructionsToChromeStorage({
      customInstructions: 'newer',
      customInstructionsEnabled: true,
    });
    assert.equal(pendingWrites.length, 1);

    pendingWrites.shift()?.();
    const loadResult = await loadPromise;
    assert.equal(loadResult.stale, true);

    await waitFor(() => pendingWrites.length === 1, 'save write');
    pendingWrites.shift()?.();
    await savePromise;

    assert.equal(recordFrom(data[CUSTOM_INSTRUCTIONS_STORAGE_KEY])?.customInstructions, 'newer');
  } finally {
    globalScope.chrome = previousChrome;
    localStorageMock.restore();
  }
});

test('file size pre-check limits match the format-specific byte budgets', () => {
  assert.equal(getCustomInstructionsFileSizeLimit('backup.txt'), CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  assert.equal(getCustomInstructionsFileSizeLimit('BACKUP.JSON'), CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES);
  assert.equal(getCustomInstructionsFileSizeLimit(), CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  assert.ok(CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES > CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES * 6);
});

test('plain text accepts exactly 512 KiB and rejects one byte more', () => {
  const exactText = 'a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  const accepted = parseCustomInstructionsImport(exactText, 'prompt.txt');
  if (!accepted.ok) {
    assert.fail(`unexpected import error: ${accepted.error}`);
  }
  assert.equal(accepted.value.customInstructions, exactText);
  assert.equal(accepted.value.customInstructionsEnabled, true);

  const rejected = parseCustomInstructionsImport('a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 1), 'prompt.txt');
  assert.deepEqual(rejected, { ok: false, error: 'too_large' });
});

test('oversized files are rejected by the metadata-only preflight before any content read', () => {
  // The preflight takes only name/size, so it cannot read the file at all.
  assert.deepEqual(preflightCustomInstructionsImportFile({ name: 'huge.txt', size: CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 1 }), {
    ok: false,
    error: 'too_large',
  });
  assert.deepEqual(
    preflightCustomInstructionsImportFile({ name: 'huge.json', size: CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES + 1 }),
    { ok: false, error: 'too_large' },
  );
  assert.deepEqual(preflightCustomInstructionsImportFile({ name: 'ok.txt', size: CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES }), {
    ok: true,
  });
  assert.deepEqual(preflightCustomInstructionsImportFile({ name: 'ok.json', size: CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES }), {
    ok: true,
  });
});

test('an accepted 512 KiB text exports to a JSON backup that imports back exactly', () => {
  const text = 'a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  const exported = createCustomInstructionsExportFile(
    { customInstructions: text, customInstructionsEnabled: true },
    new Date('2026-12-04T00:00:00.000Z'),
  );
  if (!exported.ok) {
    assert.fail(`unexpected export error: ${exported.error}`);
  }

  // The old bug: the JSON envelope pushed the file over the plain-text gate.
  assert.ok(getCustomInstructionsUtf8ByteLength(exported.json) > CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  assert.ok(getCustomInstructionsUtf8ByteLength(exported.json) <= CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES);

  const imported = parseCustomInstructionsImport(exported.json, 'mcp-superassistant-custom-instructions.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, text);
  assert.equal(imported.value.customInstructionsEnabled, true);
});

test('escape-heavy content round-trips without truncation', () => {
  const text = '首行 "quoted" \\ slash\n\t\r\0\u0001\u001f\u007f 中文 😀 结束';
  const exported = createCustomInstructionsExportFile({ customInstructions: text, customInstructionsEnabled: false });
  if (!exported.ok) {
    assert.fail(`unexpected export error: ${exported.error}`);
  }

  const imported = parseCustomInstructionsImport(exported.json, 'backup.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, text);
  assert.equal(imported.value.customInstructionsEnabled, false);
});

test('historical JSON with extra fields remains importable', () => {
  const historical = JSON.stringify(
    {
      schemaVersion: 1,
      type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
      customInstructions: 'old backup text',
      customInstructionsEnabled: false,
      exportedAt: '2026-01-01T00:00:00.000Z',
      extra: { ignored: true },
    },
    null,
    4,
  );

  const imported = parseCustomInstructionsImport(historical, 'old-backup.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, 'old backup text');
  assert.equal(imported.value.customInstructionsEnabled, false);
});

test('oversized JSON files are rejected by the escape-aware file bound', () => {
  const raw = `{"customInstructions":"${'a'.repeat(CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES)}"}`;
  assert.deepEqual(parseCustomInstructionsImport(raw, 'huge.json'), { ok: false, error: 'too_large' });
});

test('JSON that could not be exported back within the bound is rejected at import', () => {
  const content = 'a'.repeat(CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES - 100);
  const raw = JSON.stringify({ customInstructions: content, customInstructionsEnabled: true });
  assert.ok(getCustomInstructionsUtf8ByteLength(raw) <= CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES);

  assert.deepEqual(parseCustomInstructionsImport(raw, 'boundary.json'), { ok: false, error: 'too_large' });
});

test('longer saved instructions export without truncation when they fit the JSON bound', () => {
  const text = '中'.repeat(Math.floor((1024 * 1024) / 3));
  const exported = createCustomInstructionsExportFile({ customInstructions: text, customInstructionsEnabled: true });
  if (!exported.ok) {
    assert.fail(`unexpected export error: ${exported.error}`);
  }

  const imported = parseCustomInstructionsImport(exported.json, 'long-backup.json');
  if (!imported.ok) {
    assert.fail(`unexpected import error: ${imported.error}`);
  }
  assert.equal(imported.value.customInstructions, text);
});

test('export refuses content that cannot round-trip instead of truncating it', () => {
  const text = '\u0000'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 50_000);
  assert.deepEqual(createCustomInstructionsExportFile({ customInstructions: text, customInstructionsEnabled: true }), {
    ok: false,
    error: 'too_large',
  });
});
