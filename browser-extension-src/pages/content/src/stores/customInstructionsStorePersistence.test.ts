// Isolated integration acceptance for the production store + initialization +
// save entry points. Mocked boundaries: `window.location`, `localStorage` and
// `chrome.storage.local`/`onChanged`. Real Chrome was not exercised here.
// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsStorePersistence.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const PAGE_KEY = 'mcp-super-assistant-ui-store';
const INSTRUCTION_KEY = 'mcp_custom_instructions';

const pageData = new Map<string, string>();
const pageStorage = {
  getItem: (key: string) => pageData.get(key) ?? null,
  setItem: (key: string, value: string) => {
    pageData.set(key, value);
  },
  removeItem: (key: string) => {
    pageData.delete(key);
  },
  clear: () => pageData.clear(),
  key: (index: number) => Array.from(pageData.keys())[index] ?? null,
  get length() {
    return pageData.size;
  },
};

const globalScope = globalThis as unknown as { chrome?: unknown; localStorage?: unknown; window?: unknown };
globalScope.localStorage = pageStorage;
globalScope.window = {
  location: { href: 'https://aistudio.google.com/', hostname: 'aistudio.google.com' },
};

interface ChromeController {
  data: Record<string, unknown>;
  listeners: Set<StorageChangeListener>;
  readError: boolean;
  writeError: boolean;
  setCalls: number;
  emit: (value: { customInstructions: string; customInstructionsEnabled: boolean }) => void;
}

function installChromeController(): ChromeController {
  const state: ChromeController = {
    data: {},
    listeners: new Set(),
    readError: false,
    writeError: false,
    setCalls: 0,
    emit(value) {
      const changes: Record<string, chrome.storage.StorageChange> = {
        [INSTRUCTION_KEY]: { newValue: value },
      };
      for (const listener of state.listeners) {
        listener(changes, 'local');
      }
    },
  };

  globalScope.chrome = {
    runtime: {
      sendMessage: (message: unknown) =>
        new Promise(resolve => {
          handleCustomInstructionsMutation(message, resolve);
        }),
    },
    storage: {
      local: {
        get: async (key: string) => {
          if (state.readError) {
            throw new Error('read failed');
          }
          return key in state.data ? { [key]: state.data[key] } : {};
        },
        set: async (items: Record<string, unknown>) => {
          state.setCalls += 1;
          if (state.writeError) {
            throw new Error('write failed');
          }
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: state.data[key], newValue };
            state.data[key] = newValue;
          }
          for (const listener of state.listeners) {
            listener(changes, 'local');
          }
        },
        remove: async (key: string) => {
          delete state.data[key];
        },
      },
      onChanged: {
        addListener: (listener: StorageChangeListener) => state.listeners.add(listener),
        removeListener: (listener: StorageChangeListener) => state.listeners.delete(listener),
      },
    },
  };

  return state;
}

let chromeState = installChromeController();

const storageModule = await import('./customInstructionsStorage');
const uiModule = await import('./ui.store');
await import('./index');

const { initialUserPreferences, useUIStore } = uiModule;

interface ScenarioSeed {
  pagePreferences?: Record<string, unknown>;
  chromeRecord?: Record<string, unknown>;
}

function resetScenario(seed: ScenarioSeed = {}): void {
  storageModule.resetCustomInstructionsStorageForTesting();
  pageData.clear();
  chromeState = installChromeController();

  useUIStore.setState({
    preferences: { ...initialUserPreferences },
    theme: 'system',
    mcpEnabled: true,
  });

  if (seed.pagePreferences) {
    pageData.set(
      PAGE_KEY,
      JSON.stringify({
        state: {
          preferences: seed.pagePreferences,
          sidebar: { width: 320, position: 'left', isVisible: true, isMinimized: false },
          theme: 'system',
          mcpEnabled: true,
        },
        version: 0,
      }),
    );
  }

  if (seed.chromeRecord) {
    chromeState.data[INSTRUCTION_KEY] = seed.chromeRecord;
  }
}

function readPageBlob(): { state?: { preferences?: Record<string, unknown>; sidebar?: Record<string, unknown> } } {
  return JSON.parse(pageData.get(PAGE_KEY) ?? '{}');
}

function readPagePreferences(): Record<string, unknown> {
  return readPageBlob().state?.preferences ?? {};
}

function readChromeRecord(): Record<string, unknown> | undefined {
  return chromeState.data[INSTRUCTION_KEY] as Record<string, unknown> | undefined;
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('fresh origin: a valid chrome record is used but never copied into the page blob', async () => {
  resetScenario({ pagePreferences: { autoSubmit: true } });
  chromeState.data[INSTRUCTION_KEY] = {
    customInstructions: 'chrome text',
    customInstructionsEnabled: true,
  };

  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  assert.equal(useUIStore.getState().preferences.customInstructions, 'chrome text');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, true);

  let pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);

  // An unrelated preference write must not introduce the fields.
  useUIStore.getState().updatePreferences({ autoSubmit: false });
  pagePreferences = readPagePreferences();
  assert.equal(pagePreferences.autoSubmit, false);
  assert.equal('customInstructions' in pagePreferences, false);

  // A save goes to chrome only.
  useUIStore.getState().updatePreferences({ customInstructions: 'edited on site', customInstructionsEnabled: false });
  await flush();
  assert.equal(readChromeRecord()?.customInstructions, 'edited on site');
  assert.equal(readChromeRecord()?.customInstructionsEnabled, false);
  pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);

  assert.equal(readPageBlob().state?.sidebar?.width, 320);
});

test('legacy origin: early unrelated writes keep the old copy, then migration cleans only those fields', async () => {
  resetScenario({
    pagePreferences: {
      autoSubmit: true,
      customInstructions: 'legacy text',
      customInstructionsEnabled: true,
    },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(useUIStore.getState().preferences.customInstructions, 'legacy text');

  // SidebarManager-style synchronous preference write before chrome hydration.
  useUIStore.getState().resizeSidebar(345);
  useUIStore.getState().setSidebarVisibility(false);

  let pagePreferences = readPagePreferences();
  assert.equal(pagePreferences.customInstructions, 'legacy text');
  assert.equal(pagePreferences.customInstructionsEnabled, true);
  assert.equal(readPageBlob().state?.sidebar?.width, 345);
  assert.equal(readPageBlob().state?.sidebar?.isVisible, false);

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(readChromeRecord()?.customInstructions, 'legacy text');
  assert.equal(readChromeRecord()?.customInstructionsEnabled, true);

  pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
  assert.equal(readPageBlob().state?.sidebar?.width, 345);
  assert.equal(readPageBlob().state?.sidebar?.isVisible, false);
});

test('an intentional empty/disabled chrome record wins and removes the legacy page copy', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
    chromeRecord: { customInstructions: '', customInstructionsEnabled: false },
  });
  await useUIStore.persist.rehydrate();

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(useUIStore.getState().preferences.customInstructions, '');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);

  const pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
});

test('a fresh site with no chrome record writes no empty tombstone', async () => {
  resetScenario({ pagePreferences: { autoSubmit: true } });
  await useUIStore.persist.rehydrate();

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);
  assert.equal('customInstructions' in readPagePreferences(), false);
});

test('old default-only page fields are cleaned without writing an empty chrome record', async () => {
  resetScenario({
    pagePreferences: { customInstructions: '', customInstructionsEnabled: false, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);

  const pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
});

test('read failure cannot overwrite a valid record or drop the legacy copy; retry applies chrome', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'older legacy', customInstructionsEnabled: true },
    chromeRecord: { customInstructions: 'newer chrome', customInstructionsEnabled: true },
  });
  await useUIStore.persist.rehydrate();
  chromeState.readError = true;

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), false);
  assert.equal(readChromeRecord()?.customInstructions, 'newer chrome');
  assert.equal(readPagePreferences().customInstructions, 'older legacy');

  chromeState.readError = false;
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(useUIStore.getState().preferences.customInstructions, 'newer chrome');
  assert.equal('customInstructions' in readPagePreferences(), false);
});

test('migration write failure keeps the legacy copy; retry completes migration and cleanup', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();
  chromeState.writeError = true;

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), false);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);
  assert.equal(readPagePreferences().customInstructions, 'legacy text');

  chromeState.writeError = false;
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(readChromeRecord()?.customInstructions, 'legacy text');
  assert.equal('customInstructions' in readPagePreferences(), false);
  assert.equal(readPagePreferences().autoSubmit, true);
});

test('cross-tab changes update the store without a write-back or page copy', async () => {
  resetScenario({
    pagePreferences: { autoSubmit: true },
    chromeRecord: { customInstructions: 'initial', customInstructionsEnabled: true },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  const writesBefore = chromeState.setCalls;
  chromeState.emit({ customInstructions: 'from another tab', customInstructionsEnabled: false });

  assert.equal(useUIStore.getState().preferences.customInstructions, 'from another tab');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);
  assert.equal(chromeState.setCalls, writesBefore);

  const pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
  assert.equal(readPageBlob().state?.sidebar?.width, 320);
});

test('reload boundary: cleaned page storage plus chrome restores the full value and boolean', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  // Simulate a new page load: unsubscribe, reset in-memory defaults, then
  // rehydrate from the actual serialized page blob and initialize again.
  storageModule.resetCustomInstructionsStorageForTesting();
  useUIStore.setState({ preferences: { ...initialUserPreferences } });
  await useUIStore.persist.rehydrate();

  assert.equal(useUIStore.getState().preferences.customInstructions, '');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  assert.equal(useUIStore.getState().preferences.customInstructions, 'legacy text');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, true);
  assert.equal('customInstructions' in readPagePreferences(), false);
});
