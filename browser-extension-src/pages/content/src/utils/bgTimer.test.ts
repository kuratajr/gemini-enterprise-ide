// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  TAB_BG_KEEPALIVE_PORT,
  bgDelay,
  bgSetTimeout,
  ensureTabBackgroundKeepalive,
  isTabHidden,
  releaseTabBackgroundKeepalive,
  withBackgroundTaskLock,
} from './bgTimer';
import { debounce, scheduleWork } from '../render_prescript/src/utils/performance';

interface MockPort {
  name: string;
  posted: any[];
  disconnected: boolean;
  throwOnPostMessage: boolean;
  postMessage: (msg: any) => void;
  disconnect: () => void;
  onMessage: { addListener: (fn: (msg: any) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  emitMessage: (msg: any) => void;
  emitDisconnect: () => void;
}

function createMockPort(name: string): MockPort {
  const messageListeners: Array<(msg: any) => void> = [];
  const disconnectListeners: Array<() => void> = [];

  const port: MockPort = {
    name,
    posted: [],
    disconnected: false,
    throwOnPostMessage: false,
    postMessage(msg: any) {
      if (port.throwOnPostMessage || port.disconnected) {
        throw new Error('Attempting to use a disconnected port object');
      }
      port.posted.push(msg);
    },
    disconnect() {
      port.disconnected = true;
    },
    onMessage: {
      addListener(fn: (msg: any) => void) {
        messageListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener(fn: () => void) {
        disconnectListeners.push(fn);
      },
    },
    emitMessage(msg: any) {
      for (const fn of [...messageListeners]) {
        fn(msg);
      }
    },
    emitDisconnect() {
      port.disconnected = true;
      for (const fn of [...disconnectListeners]) {
        fn();
      }
    },
  };

  return port;
}

const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function setGlobalProp(key: string, value: unknown): void {
  if (!savedDescriptors.has(key)) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function restoreGlobalProps(): void {
  for (const [key, desc] of savedDescriptors.entries()) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
  savedDescriptors.clear();
}

function setDocumentVisibility(visibilityState: 'visible' | 'hidden', hidden?: boolean): void {
  setGlobalProp('document', {
    visibilityState,
    hidden: hidden ?? visibilityState === 'hidden',
  });
}

function installMockExtensionRuntime(target: 'chrome' | 'browser' = 'chrome') {
  const ports: MockPort[] = [];
  const connectCalls: Array<{ name: string }> = [];

  const runtime = {
    id: 'test-extension-id',
    connect(info: { name: string }) {
      connectCalls.push(info);
      const port = createMockPort(info.name);
      ports.push(port);
      return port;
    },
  };

  if (target === 'browser') {
    setGlobalProp('browser', { runtime });
  } else {
    setGlobalProp('browser', undefined);
    setGlobalProp('chrome', { runtime });
  }

  return { ports, connectCalls, runtime };
}

beforeEach(() => {
  releaseTabBackgroundKeepalive();
  setGlobalProp('browser', undefined);
  setGlobalProp('chrome', undefined);
  setDocumentVisibility('visible', false);
});

afterEach(() => {
  // Drain multiple times in case a test left refCount > 1
  for (let i = 0; i < 5; i++) {
    releaseTabBackgroundKeepalive();
  }
  restoreGlobalProps();
});

describe('isTabHidden', () => {
  test('safely handles missing document and visibility flags', () => {
    setGlobalProp('document', undefined);
    assert.equal(isTabHidden(), false);

    setDocumentVisibility('visible', false);
    assert.equal(isTabHidden(), false);

    setDocumentVisibility('hidden', false);
    assert.equal(isTabHidden(), true);

    setDocumentVisibility('visible', true);
    assert.equal(isTabHidden(), true);
  });
});

describe('bgSetTimeout and bgDelay in visible mode', () => {
  test('uses native setTimeout without connecting SW port and cancel prevents invocation', async () => {
    const { connectCalls } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('visible', false);

    let fired = 0;
    let cancelledFired = 0;

    const cancel = bgSetTimeout(() => {
      cancelledFired += 1;
    }, 15);
    cancel();

    await new Promise<void>(resolve => {
      bgSetTimeout(() => {
        fired += 1;
        resolve();
      }, 15);
    });

    await bgDelay(20);

    assert.equal(fired, 1);
    assert.equal(cancelledFired, 0);
    assert.equal(connectCalls.length, 0);
  });

  test('fires ms <= 0 asynchronously in visible mode and supports cancel', async () => {
    setDocumentVisibility('visible', false);
    let syncCheck = false;
    let cancelled = 0;

    const cancelZero = bgSetTimeout(() => {
      cancelled += 1;
    }, 0);
    cancelZero();

    const p = new Promise<void>(resolve => {
      bgSetTimeout(() => {
        syncCheck = true;
        resolve();
      }, 0);
    });

    assert.equal(syncCheck, false, 'should yield asynchronously rather than firing synchronously');
    await p;
    assert.equal(syncCheck, true);
    assert.equal(cancelled, 0);
  });
});

describe('bgSetTimeout in hidden mode via SW keepalive port', () => {
  test('routes mcp:bg-delay -> mcp:bg-delay-fire once even across fallback window, and cancel sends mcp:bg-delay-cancel', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { ports, connectCalls } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('hidden', true);

    let firedCount = 0;
    bgSetTimeout(() => {
      firedCount += 1;
    }, 50);

    assert.equal(connectCalls.length, 1);
    assert.equal(connectCalls[0].name, TAB_BG_KEEPALIVE_PORT);
    assert.equal(TAB_BG_KEEPALIVE_PORT, 'mcp-tab-bg-keepalive');

    const port = ports[0];
    const delayMsg = port.posted.find(m => m.type === 'mcp:bg-delay');
    assert.ok(delayMsg, 'expected mcp:bg-delay message to be posted to SW');
    assert.equal(delayMsg.ms, 50);
    assert.equal(typeof delayMsg.id, 'number');

    // SW fires the delay
    port.emitMessage({ type: 'mcp:bg-delay-fire', id: delayMsg.id });
    assert.equal(firedCount, 1);

    // Duplicate SW fire AND advancing past local fallback (50 + 1500ms) must not re-fire
    port.emitMessage({ type: 'mcp:bg-delay-fire', id: delayMsg.id });
    t.mock.timers.tick(2_000);
    assert.equal(firedCount, 1);

    // Schedule a second delay and cancel it before SW responds
    let cancelledCount = 0;
    const cancel = bgSetTimeout(() => {
      cancelledCount += 1;
    }, 100);

    const secondDelayMsg = port.posted.filter(m => m.type === 'mcp:bg-delay')[1];
    assert.ok(secondDelayMsg);
    assert.equal(secondDelayMsg.ms, 100);

    cancel();
    const cancelMsg = port.posted.find(
      m => m.type === 'mcp:bg-delay-cancel' && m.id === secondDelayMsg.id,
    );
    assert.ok(cancelMsg, 'expected mcp:bg-delay-cancel message on cancel');

    // Late SW fire + advancing timers must not trigger cancelled callback
    port.emitMessage({ type: 'mcp:bg-delay-fire', id: secondDelayMsg.id });
    t.mock.timers.tick(2_000);
    assert.equal(cancelledCount, 0);
  });

  test('prefers globalThis.browser over globalThis.chrome when both exist', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const chromeMock = installMockExtensionRuntime('chrome');
    const browserMock = installMockExtensionRuntime('browser');
    setDocumentVisibility('hidden', true);

    let fired = 0;
    bgSetTimeout(() => {
      fired += 1;
    }, 30);

    assert.equal(browserMock.connectCalls.length, 1);
    assert.equal(chromeMock.connectCalls.length, 0);

    const msg = browserMock.ports[0].posted[0];
    assert.equal(msg.type, 'mcp:bg-delay');
    browserMock.ports[0].emitMessage({ type: 'mcp:bg-delay-fire', id: msg.id });
    assert.equal(fired, 1);
  });

  test('hidden ms <= 0 fires immediately via MessageChannel and falls back to SW 1ms when MessageChannel is absent', async () => {
    setDocumentVisibility('hidden', true);

    let mcFired = 0;
    let mcCancelled = 0;
    const cancel = bgSetTimeout(() => {
      mcCancelled += 1;
    }, 0);
    cancel();

    await new Promise<void>(resolve => {
      bgSetTimeout(() => {
        mcFired += 1;
        resolve();
      }, 0);
    });

    assert.equal(mcFired, 1);
    assert.equal(mcCancelled, 0);

    // Without MessageChannel, hidden ms <= 0 falls back to SW micro-delay (1ms)
    const { ports } = installMockExtensionRuntime('chrome');
    setGlobalProp('MessageChannel', undefined);

    let swMicroFired = 0;
    bgSetTimeout(() => {
      swMicroFired += 1;
    }, 0);

    const msg = ports[0].posted.find(m => m.type === 'mcp:bg-delay');
    assert.ok(msg);
    assert.equal(msg.ms, 1);
    ports[0].emitMessage({ type: 'mcp:bg-delay-fire', id: msg.id });
    assert.equal(swMicroFired, 1);
  });
});

describe('Port disconnect, unavailable runtime, and keepalive lifecycle', () => {
  test('falls back safely to local timer when extension runtime is unavailable or connect throws', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    setDocumentVisibility('hidden', true);
    setGlobalProp('browser', undefined);
    setGlobalProp('chrome', undefined);

    let firedNoApi = 0;
    bgSetTimeout(() => {
      firedNoApi += 1;
    }, 40);

    t.mock.timers.tick(39);
    assert.equal(firedNoApi, 0);
    t.mock.timers.tick(1);
    assert.equal(firedNoApi, 1);

    // runtime.connect throws
    setGlobalProp('chrome', {
      runtime: {
        id: 'broken-id',
        connect() {
          throw new Error('Extension context invalidated');
        },
      },
    });

    let firedOnThrow = 0;
    bgSetTimeout(() => {
      firedOnThrow += 1;
    }, 25);

    t.mock.timers.tick(25);
    assert.equal(firedOnThrow, 1);
  });

  test('port disconnect mid-delay re-arms local fallback safely without throwing or double-firing', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { ports } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('hidden', true);

    let fired = 0;
    bgSetTimeout(() => {
      fired += 1;
    }, 50);

    const port = ports[0];
    assert.equal(port.posted[0].type, 'mcp:bg-delay');

    // Advance 10ms, then simulate SW restart/disconnect
    t.mock.timers.tick(10);
    port.emitDisconnect();
    assert.equal(fired, 0);

    // Remaining ~40ms fires via local fallback (no extra 1500ms stall)
    t.mock.timers.tick(40);
    assert.equal(fired, 1);

    // Advancing far past original 1550ms fallback never double-fires
    t.mock.timers.tick(3_000);
    assert.equal(fired, 1);
  });

  test('postMessage throw falls back immediately to local timer without throwing', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { ports } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('hidden', true);

    ensureTabBackgroundKeepalive();
    ports[0].throwOnPostMessage = true;

    let fired = 0;
    assert.doesNotThrow(() => {
      bgSetTimeout(() => {
        fired += 1;
      }, 30);
    });

    t.mock.timers.tick(30);
    assert.equal(fired, 1);
  });

  test('fires via ms + 1500ms local fallback when SW hangs silently and ignores late SW fire', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { ports } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('hidden', true);

    let fired = 0;
    bgSetTimeout(() => {
      fired += 1;
    }, 50);

    const delayId = ports[0].posted[0].id;
    t.mock.timers.tick(1_549);
    assert.equal(fired, 0);

    t.mock.timers.tick(1);
    assert.equal(fired, 1);

    // Late SW response after local fallback already fired must be ignored
    ports[0].emitMessage({ type: 'mcp:bg-delay-fire', id: delayId });
    assert.equal(fired, 1);
  });

  test('ensureTabBackgroundKeepalive is ref-counted, sends 20s heartbeat pings, and auto-reconnects on disconnect', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { ports, connectCalls } = installMockExtensionRuntime('chrome');

    ensureTabBackgroundKeepalive();
    ensureTabBackgroundKeepalive();
    assert.equal(connectCalls.length, 1, 'idempotent: second call reuses active port');

    // 20s heartbeat ping
    t.mock.timers.tick(20_000);
    assert.deepEqual(ports[0].posted[0], { type: 'mcp:bg-ping' });
    ports[0].emitMessage({ type: 'mcp:bg-pong', ts: Date.now() });

    // Unexpected disconnect triggers auto-reconnect while refCount > 0
    ports[0].emitDisconnect();
    t.mock.timers.tick(1_000);
    assert.equal(connectCalls.length, 2, 'auto-reconnected after disconnect');
    assert.equal(ports[1].disconnected, false);

    // First release decrements refCount 2 -> 1 without disconnecting
    releaseTabBackgroundKeepalive();
    assert.equal(ports[1].disconnected, false);

    // Second release decrements refCount 1 -> 0 and disconnects cleanly without reconnecting
    releaseTabBackgroundKeepalive();
    assert.equal(ports[1].disconnected, true);

    t.mock.timers.tick(25_000);
    assert.equal(connectCalls.length, 2, 'must not reconnect after clean release');
  });
});

describe('withBackgroundTaskLock', () => {
  test('uses navigator.locks.request with shared mode when available and propagates return value & errors', async () => {
    const requests: Array<{ name: string; options: any }> = [];
    setGlobalProp('navigator', {
      locks: {
        async request(name: string, options: any, cb: (lock: { name: string }) => Promise<any>) {
          requests.push({ name, options });
          return await cb({ name });
        },
      },
    });

    const result = await withBackgroundTaskLock('mcp-tool-exec', async () => 'ok-result');
    assert.equal(result, 'ok-result');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].name, 'mcp-tool-exec');
    assert.deepEqual(requests[0].options, { mode: 'shared' });

    // Task errors must propagate without re-running fn
    let attempts = 0;
    await assert.rejects(
      () =>
        withBackgroundTaskLock('mcp-tool-exec', async () => {
          attempts += 1;
          throw new Error('task-failed');
        }),
      /task-failed/,
    );
    assert.equal(attempts, 1);
  });

  test('falls back cleanly when navigator.locks is absent or rejects before invoking callback', async () => {
    setGlobalProp('navigator', {});
    const res1 = await withBackgroundTaskLock('mcp-bg-fallback', async () => 42);
    assert.equal(res1, 42);

    // SecurityError from navigator.locks.request before callback runs
    setGlobalProp('navigator', {
      locks: {
        async request() {
          throw new Error('SecurityError: opaque origin');
        },
      },
    });
    const res2 = await withBackgroundTaskLock('mcp-bg-fallback', async () => 99);
    assert.equal(res2, 99);
  });
});

describe('performance.ts scheduleWork & debounce', () => {
  test('scheduleWork uses requestAnimationFrame when visible and bypasses rAF via bgSetTimeout when hidden', async () => {
    let rafCalls = 0;
    const rafQueue: Array<() => void> = [];
    setGlobalProp('requestAnimationFrame', (cb: () => void) => {
      rafCalls += 1;
      rafQueue.push(cb);
      return rafCalls;
    });

    // Visible state -> uses rAF
    setDocumentVisibility('visible', false);
    let visibleRan = 0;
    scheduleWork(() => {
      visibleRan += 1;
    });
    assert.equal(rafCalls, 1);
    assert.equal(visibleRan, 0);
    rafQueue.shift()?.();
    assert.equal(visibleRan, 1);

    // Hidden state -> skips rAF completely and executes promptly via bgSetTimeout(cb, 0)
    setDocumentVisibility('hidden', true);
    let hiddenRan = 0;
    await new Promise<void>(resolve => {
      scheduleWork(() => {
        hiddenRan += 1;
        resolve();
      });
    });
    assert.equal(rafCalls, 1, 'requestAnimationFrame must not be called when hidden');
    assert.equal(hiddenRan, 1);
  });

  test('debounce coalesces calls in both visible and hidden modes', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });

    // Visible mode
    setDocumentVisibility('visible', false);
    const visibleCalls: string[] = [];
    const debouncedVisible = debounce((val: string) => visibleCalls.push(val), 40);

    debouncedVisible('first');
    t.mock.timers.tick(20);
    debouncedVisible('second');
    t.mock.timers.tick(39);
    assert.deepEqual(visibleCalls, []);
    t.mock.timers.tick(1);
    assert.deepEqual(visibleCalls, ['second']);

    // Hidden mode -> routes via SW port and cancels superseded calls
    const { ports } = installMockExtensionRuntime('chrome');
    setDocumentVisibility('hidden', true);
    const hiddenCalls: string[] = [];
    const debouncedHidden = debounce((val: string) => hiddenCalls.push(val), 40);

    debouncedHidden('a');
    debouncedHidden('b');

    const port = ports[0];
    const delays = port.posted.filter(m => m.type === 'mcp:bg-delay');
    const cancels = port.posted.filter(m => m.type === 'mcp:bg-delay-cancel');
    assert.equal(delays.length, 2);
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].id, delays[0].id);

    // Even if first delay somehow fires late, only second call executes
    port.emitMessage({ type: 'mcp:bg-delay-fire', id: delays[0].id });
    assert.deepEqual(hiddenCalls, []);

    port.emitMessage({ type: 'mcp:bg-delay-fire', id: delays[1].id });
    assert.deepEqual(hiddenCalls, ['b']);
  });
});
