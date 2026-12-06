// Cross-context regression for the custom-instruction migration/edit race.
//
// Harness replacements (no real Chrome / no user data):
// - The content bundle is built from the real production entry
//   (`stores/index` + `ui.store` + `customInstructionsStorage`) with esbuild.
// - Each context is an independent evaluation of that bundle, so module-local
//   state (revision counter, subscription, store singleton) is per-context.
// - `chrome.runtime.sendMessage` is replaced by an in-process bridge that calls
//   the real production `handleCustomInstructionsMutation` background handler.
// - `chrome.storage.local` is a shared disk-backed extension-store double; its
//   `set` broadcasts `chrome.storage.onChanged` to every context.
// - Each content context has its own file-backed page `localStorage`.
// - Real background routing (`background/index.ts` onMessage) and real Chrome
//   were not exercised; the handler itself is the production one.
//
// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsCrossContext.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';
import {
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
} from '@extension/shared/lib/custom-instructions';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const repoRoot = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const nodeRequire = createRequire(import.meta.url);
const PAGE_KEY = 'mcp-super-assistant-ui-store';

const bundleResult = await build({
  stdin: {
    contents: `
      import './index';
      export { useUIStore } from './ui.store';
      export { initializeCustomInstructionsStorage } from './customInstructionsStorage';
    `,
    resolveDir: path.resolve(repoRoot, 'pages/content/src/stores'),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  external: ['react'],
  alias: { '@src': path.resolve(repoRoot, 'pages/content/src') },
  plugins: [
    {
      name: 'stub-unrelated-stores',
      setup(b) {
        b.onResolve({ filter: /^\.\/(app|connection|tool|adapter|config)\.store$/ }, args => ({
          path: args.path,
          namespace: 'stores',
        }));
        b.onLoad({ filter: /.*/, namespace: 'stores' }, args => {
          const name = args.path.slice(2).split('.')[0];
          return {
            contents: `export const use${name[0].toUpperCase()}${name.slice(1)}Store = { subscribe() {} };`,
          };
        });
        b.onResolve({ filter: /^\.\.\/events$/ }, () => ({ path: 'events', namespace: 'other' }));
        b.onLoad({ filter: /.*/, namespace: 'other' }, () => ({
          contents: 'export const eventBus = { emit() {} };',
        }));
      },
    },
  ],
});
const bundleCode = bundleResult.outputFiles![0].text;

interface ContentPreferences {
  customInstructions: string;
  customInstructionsEnabled: boolean;
  autoSubmit?: boolean;
}

interface ContentModule {
  useUIStore: {
    getState: () => {
      preferences: ContentPreferences;
      updatePreferences: (prefs: { customInstructions: string; customInstructionsEnabled: boolean }) => void;
    };
  };
  initializeCustomInstructionsStorage: () => Promise<boolean>;
}

interface PageStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

interface ContentContext {
  name: string;
  module: ContentModule;
  listeners: Set<StorageChangeListener>;
  pageFile: string;
  /** Optional delivery gate for the context's outbound mutation request. */
  gate?: (message: unknown) => Promise<void>;
  /** Optional gate after the owner answered but before the reply reaches the context. */
  responseGate?: (message: unknown, response: unknown) => Promise<void>;
}

function createPageStorage(file: string): PageStorage {
  return {
    getItem: (key: string) => (key === PAGE_KEY && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    setItem: (key: string, value: string) => {
      if (key === PAGE_KEY) {
        fs.writeFileSync(file, value);
      }
    },
    removeItem: (key: string) => {
      if (key === PAGE_KEY && fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    },
  };
}

interface Owner {
  handle: (message: unknown) => Promise<unknown>;
}

function createContext(name: string, pageFile: string, owner: Owner): ContentContext {
  const context: ContentContext = {
    name,
    module: {} as ContentModule,
    listeners: new Set(),
    pageFile,
  };

  const chromeShim = {
    runtime: {
      getURL: () => '',
      sendMessage: async (message: unknown) => {
        const type = (message as { type?: string } | null)?.type;
        if (type !== CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE) {
          return {};
        }
        if (context.gate) {
          await context.gate(message);
        }
        const response = await owner.handle(message);
        if (context.responseGate) {
          await context.responseGate(message, response);
        }
        return response;
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: {
        addListener: (listener: StorageChangeListener) => context.listeners.add(listener),
        removeListener: (listener: StorageChangeListener) => context.listeners.delete(listener),
      },
    },
  };

  const moduleShim = { exports: {} as ContentModule };
  const factory = new Function('require', 'module', 'exports', 'chrome', 'localStorage', bundleCode);
  factory(nodeRequire, moduleShim, moduleShim.exports, chromeShim, createPageStorage(pageFile));
  context.module = moduleShim.exports;
  return context;
}

interface Harness {
  dir: string;
  durableFile: string;
  contexts: ContentContext[];
  createContext: (name: string, pageFile: string) => ContentContext;
  readDurable: () => Record<string, unknown>;
  broadcast: (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;
}

function createHarness(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue6-gen3-'));
  const durableFile = path.join(dir, 'extension.json');
  const contexts: ContentContext[] = [];

  const readDurable = (): Record<string, unknown> => {
    if (!fs.existsSync(durableFile)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(durableFile, 'utf8')) as Record<string, unknown>;
  };

  const broadcast = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    for (const context of contexts) {
      for (const listener of context.listeners) {
        listener(changes, areaName);
      }
    }
  };

  // The production background handler reads/writes through the global chrome.
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { getURL: () => '', sendMessage: async () => ({}) },
    storage: {
      local: {
        get: async (key: string) => {
          const data = readDurable();
          return key in data ? { [key]: data[key] } : {};
        },
        set: async (items: Record<string, unknown>) => {
          const data = readDurable();
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: data[key], newValue };
            data[key] = newValue;
          }
          fs.writeFileSync(durableFile, JSON.stringify(data));
          broadcast(changes, 'local');
        },
        remove: async (key: string) => {
          const data = readDurable();
          delete data[key];
          fs.writeFileSync(durableFile, JSON.stringify(data));
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };

  const owner: Owner = {
    handle: message =>
      new Promise(resolve => {
        handleCustomInstructionsMutation(message, resolve);
      }),
  };

  return {
    dir,
    durableFile,
    contexts,
    readDurable,
    broadcast,
    createContext(name, pageFile) {
      const context = createContext(name, pageFile, owner);
      contexts.push(context);
      return context;
    },
  };
}

function seedLegacyPage(file: string, value: { customInstructions: string; customInstructionsEnabled: boolean }): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      state: {
        preferences: {
          ...value,
          autoSubmit: true,
        },
        sidebar: { width: 345, position: 'left', isVisible: false, isMinimized: false },
        theme: 'system',
        mcpEnabled: true,
      },
      version: 0,
    }),
  );
}

function readPagePreferences(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) {
    return {};
  }
  const blob = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    state?: { preferences?: Record<string, unknown> };
  };
  return blob.state?.preferences ?? {};
}

function assertPageHasNoInstructionCopy(file: string): void {
  const preferences = readPagePreferences(file);
  assert.equal('customInstructions' in preferences, false, `${file} still has customInstructions`);
  assert.equal('customInstructionsEnabled' in preferences, false, `${file} still has customInstructionsEnabled`);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function cleanup(harness: Harness): void {
  fs.rmSync(harness.dir, { recursive: true, force: true });
}

test('delayed A migration cannot overwrite B save; notification during startup wins', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'issue6 legacy', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);

    // Hold A's migrate request before the owner sees it. Its content snapshot
    // says "no record"; B's confirmed save lands while it is paused.
    let releaseA!: () => void;
    const aRelease = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    let aMigrateHeld = false;
    tabA.gate = async message => {
      if ((message as { mode?: string }).mode === 'migrate') {
        aMigrateHeld = true;
        await aRelease;
      }
    };

    const initA = tabA.module.initializeCustomInstructionsStorage();
    await waitFor(() => aMigrateHeld, 'A migrate held');

    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    tabB.module.useUIStore.getState().updatePreferences({
      customInstructions: 'issue6 newer',
      customInstructionsEnabled: false,
    });

    await waitFor(
      () => (harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as { customInstructions?: string } | undefined)?.customInstructions === 'issue6 newer',
      'B durable save',
    );
    const durableAfterB = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
      customInstructionsEnabled: boolean;
    };
    assert.equal(durableAfterB.customInstructionsEnabled, false);
    await waitFor(() => !('customInstructions' in readPagePreferences(pageB)), 'B page cleanup');

    // A's listener was registered before its request; B's notification must
    // have reached A even though A's startup reply is still pending.
    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructions === 'issue6 newer',
      'A notification before startup reply',
    );
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructionsEnabled, false);

    releaseA();
    assert.equal(await initA, true);

    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructionsEnabled, false);

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
      customInstructionsEnabled: boolean;
    };
    assert.equal(durable.customInstructions, 'issue6 newer');
    assert.equal(durable.customInstructionsEnabled, false);

    assertPageHasNoInstructionCopy(pageA);
    assertPageHasNoInstructionCopy(pageB);
    assert.equal(readPagePreferences(pageA).autoSubmit, true);
    assert.equal(
      (JSON.parse(fs.readFileSync(pageA, 'utf8')) as { state?: { sidebar?: { width?: number } } }).state?.sidebar?.width,
      345,
    );

    // Fresh content restart at A and a brand-new origin both restore chrome.
    const tabA2 = harness.createContext('A2', pageA);
    assert.equal(await tabA2.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabA2.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
    assertPageHasNoInstructionCopy(pageA);

    const pageC = path.join(harness.dir, 'origin-C.json');
    const tabC = harness.createContext('C', pageC);
    assert.equal(await tabC.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assertPageHasNoInstructionCopy(pageC);
  } finally {
    cleanup(harness);
  }
});

test('A migration confirmed first; later B edit (enabled=false) remains authoritative', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'issue6 legacy', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    assert.equal(await tabA.module.initializeCustomInstructionsStorage(), true);
    const durableAfterA = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
    };
    assert.equal(durableAfterA.customInstructions, 'issue6 legacy');
    assertPageHasNoInstructionCopy(pageA);

    const tabB = harness.createContext('B', pageB);
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    tabB.module.useUIStore.getState().updatePreferences({
      customInstructions: 'issue6 newer off',
      customInstructionsEnabled: false,
    });

    await waitFor(
      () => (harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as { customInstructions?: string } | undefined)?.customInstructions === 'issue6 newer off',
      'B durable save',
    );
    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructions === 'issue6 newer off',
      'A receives B save',
    );
    await waitFor(() => !('customInstructions' in readPagePreferences(pageB)), 'B page cleanup');

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
      customInstructionsEnabled: boolean;
    };
    assert.equal(durable.customInstructions, 'issue6 newer off');
    assert.equal(durable.customInstructionsEnabled, false);
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assertPageHasNoInstructionCopy(pageA);

    const pageC = path.join(harness.dir, 'origin-C.json');
    const tabC = harness.createContext('C', pageC);
    assert.equal(await tabC.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer off');
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assertPageHasNoInstructionCopy(pageC);
  } finally {
    cleanup(harness);
  }
});

test('intentional clear after a confirmed migration is not resurrected by the legacy copy', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'issue6 legacy', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);
    assert.equal(await tabA.module.initializeCustomInstructionsStorage(), true);
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);

    tabB.module.useUIStore.getState().updatePreferences({ customInstructions: '', customInstructionsEnabled: false });

    await waitFor(() => {
      const record = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as
        | { customInstructions: string; customInstructionsEnabled: boolean }
        | undefined;
      return record?.customInstructions === '' && record.customInstructionsEnabled === false;
    }, 'intentional clear durable');
    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructionsEnabled === false,
      'A receives clear',
    );
    await waitFor(() => !('customInstructions' in readPagePreferences(pageB)), 'B page cleanup');

    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, '');
    assertPageHasNoInstructionCopy(pageA);

    const pageC = path.join(harness.dir, 'origin-C.json');
    const tabC = harness.createContext('C', pageC);
    assert.equal(await tabC.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructions, '');
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructionsEnabled, false);

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
      customInstructionsEnabled: boolean;
    };
    assert.equal(durable.customInstructions, '');
    assert.equal(durable.customInstructionsEnabled, false);
  } finally {
    cleanup(harness);
  }
});

test('an older held startup reply cannot clobber a newer notification applied first', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'issue6 legacy', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);

    let releaseReply!: () => void;
    const replyRelease = new Promise<void>(resolve => {
      releaseReply = resolve;
    });
    let aReplyHeld = false;
    tabA.responseGate = async message => {
      if ((message as { mode?: string }).mode === 'migrate') {
        aReplyHeld = true;
        await replyRelease;
      }
    };

    const initA = tabA.module.initializeCustomInstructionsStorage();
    await waitFor(() => aReplyHeld, 'A startup reply held');

    // A's migration already wrote legacy; its reply is older than what follows.
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    tabB.module.useUIStore.getState().updatePreferences({
      customInstructions: 'issue6 newer',
      customInstructionsEnabled: false,
    });
    await waitFor(
      () => (harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as { customInstructions?: string } | undefined)?.customInstructions === 'issue6 newer',
      'B durable save',
    );
    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructions === 'issue6 newer',
      'A applies B notification before the old reply',
    );
    await waitFor(() => !('customInstructions' in readPagePreferences(pageB)), 'B page cleanup');

    releaseReply();
    assert.equal(await initA, true);

    // Without the listener-before-request / remote-revision guard, applying A's
    // older migration reply here would restore 'issue6 legacy'.
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructionsEnabled, false);

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as {
      customInstructions: string;
      customInstructionsEnabled: boolean;
    };
    assert.equal(durable.customInstructions, 'issue6 newer');
    assert.equal(durable.customInstructionsEnabled, false);
    assertPageHasNoInstructionCopy(pageA);

    const pageC = path.join(harness.dir, 'origin-C.json');
    const tabC = harness.createContext('C', pageC);
    assert.equal(await tabC.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabC.module.useUIStore.getState().preferences.customInstructions, 'issue6 newer');
  } finally {
    cleanup(harness);
  }
});
