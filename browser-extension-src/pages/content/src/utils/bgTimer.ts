// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Unthrottled Background Tab Timer & Keep-Alive Engine.
 *
 * Chromium and Firefox aggressively throttle `setTimeout` (~1s+) and completely pause
 * `requestAnimationFrame` in hidden tabs. This module maintains a ref-counted persistent
 * runtime port (`mcp-tab-bg-keepalive`) to the Background Service Worker (which is exempt
 * from tab timer throttling) and provides background-safe timers, delays, and Web Locks.
 */

export const TAB_BG_KEEPALIVE_PORT = 'mcp-tab-bg-keepalive';

const KEEPALIVE_PING_INTERVAL_MS = 20_000;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 10_000;
const LOCAL_FALLBACK_GRACE_MS = 1_500;

interface RuntimePortLike {
  name?: string;
  postMessage?: (msg: unknown) => void;
  disconnect?: () => void;
  onMessage?: {
    addListener?: (fn: (msg: any) => void) => void;
    removeListener?: (fn: (msg: any) => void) => void;
  };
  onDisconnect?: {
    addListener?: (fn: () => void) => void;
    removeListener?: (fn: () => void) => void;
  };
}

interface PendingDelayEntry {
  id: number;
  fireAt: number;
  done: boolean;
  sentOnPort: RuntimePortLike | null;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
  cb: () => void;
}

let keepaliveRefCount = 0;
let activePort: RuntimePortLike | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let nextDelayId = 1;
let unloadListenerBound = false;

const pendingDelays = new Map<number, PendingDelayEntry>();

function getExtensionApi(): any {
  const api = (globalThis as any).browser ?? (globalThis as any).chrome;
  return api;
}

function hasConnectableRuntime(api: any): boolean {
  if (!api?.runtime || typeof api.runtime.connect !== 'function') {
    return false;
  }
  if ('id' in api.runtime && !api.runtime.id) {
    return false;
  }
  return true;
}

function unrefIfNode(handle: unknown): void {
  if (handle && typeof (handle as { unref?: () => void }).unref === 'function') {
    try {
      (handle as { unref: () => void }).unref();
    } catch {
      // ignore in non-Node timer implementations
    }
  }
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function firePendingEntry(entry: PendingDelayEntry): void {
  if (entry.done) return;
  entry.done = true;
  if (entry.fallbackTimer !== null) {
    clearTimeout(entry.fallbackTimer);
    entry.fallbackTimer = null;
  }
  entry.sentOnPort = null;
  pendingDelays.delete(entry.id);
  entry.cb();
}

function rearmPortDelaysForLocalFallback(port: RuntimePortLike): void {
  const now = Date.now();
  for (const entry of pendingDelays.values()) {
    if (entry.done || entry.sentOnPort !== port) continue;
    entry.sentOnPort = null;
    if (entry.fallbackTimer !== null) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
    const remainingMs = Math.max(0, entry.fireAt - now);
    entry.fallbackTimer = setTimeout(() => {
      firePendingEntry(entry);
    }, remainingMs);
  }
}

function startHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  heartbeatTimer = setInterval(() => {
    if (!activePort) {
      stopHeartbeat();
      return;
    }
    try {
      activePort.postMessage?.({ type: 'mcp:bg-ping' });
    } catch {
      handlePortDisconnect(activePort);
    }
  }, KEEPALIVE_PING_INTERVAL_MS);
  unrefIfNode(heartbeatTimer);
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null || keepaliveRefCount <= 0 || activePort !== null) {
    return;
  }
  const api = getExtensionApi();
  if (!hasConnectableRuntime(api)) {
    return;
  }
  const delay = Math.min(
    RECONNECT_BASE_DELAY_MS * Math.pow(2, reconnectAttempts),
    RECONNECT_MAX_DELAY_MS,
  );
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (keepaliveRefCount <= 0 || activePort !== null) {
      return;
    }
    const port = connectPort();
    if (!port && keepaliveRefCount > 0) {
      scheduleReconnect();
    }
  }, delay);
  unrefIfNode(reconnectTimer);
}

function handlePortMessage(port: RuntimePortLike, msg: any): void {
  if (port !== activePort || !msg || typeof msg !== 'object') {
    return;
  }
  if (msg.type === 'mcp:bg-delay-fire' && typeof msg.id === 'number') {
    const entry = pendingDelays.get(msg.id);
    if (entry) {
      firePendingEntry(entry);
    }
    return;
  }
  if (msg.type === 'mcp:bg-pong') {
    reconnectAttempts = 0;
  }
}

function handlePortDisconnect(port: RuntimePortLike): void {
  if (activePort !== port) {
    return;
  }
  activePort = null;
  stopHeartbeat();
  rearmPortDelaysForLocalFallback(port);
  if (keepaliveRefCount > 0) {
    scheduleReconnect();
  }
}

function bindPageUnloadCleanup(): void {
  if (unloadListenerBound) return;
  const win = (globalThis as any).window;
  if (!win || typeof win.addEventListener !== 'function') {
    return;
  }
  unloadListenerBound = true;
  try {
    win.addEventListener(
      'pagehide',
      () => {
        keepaliveRefCount = 0;
        disconnectPortCleanly();
      },
      { once: true },
    );
  } catch {
    unloadListenerBound = false;
  }
}

function connectPort(): RuntimePortLike | null {
  if (activePort) {
    return activePort;
  }
  const api = getExtensionApi();
  if (!hasConnectableRuntime(api)) {
    return null;
  }
  clearReconnectTimer();

  let port: RuntimePortLike | null = null;
  try {
    port = api.runtime.connect({ name: TAB_BG_KEEPALIVE_PORT });
  } catch {
    return null;
  }
  if (!port) {
    return null;
  }

  activePort = port;
  reconnectAttempts = 0;

  try {
    port.onMessage?.addListener?.((msg: any) => {
      handlePortMessage(port!, msg);
    });
    port.onDisconnect?.addListener?.(() => {
      handlePortDisconnect(port!);
    });
  } catch {
    activePort = null;
    try {
      port.disconnect?.();
    } catch {
      // ignore disconnect errors during failed setup
    }
    return null;
  }

  startHeartbeat();
  bindPageUnloadCleanup();
  return port;
}

function disconnectPortCleanly(): void {
  stopHeartbeat();
  clearReconnectTimer();
  reconnectAttempts = 0;

  const port = activePort;
  activePort = null;
  if (!port) {
    return;
  }

  rearmPortDelaysForLocalFallback(port);
  try {
    port.disconnect?.();
  } catch {
    // ignore disconnect errors on already-closed ports
  }
}

/**
 * Safely checks whether the current tab is hidden/backgrounded.
 */
export function isTabHidden(): boolean {
  try {
    const doc = (globalThis as any).document;
    if (!doc) return false;
    return doc.visibilityState === 'hidden' || doc.hidden === true;
  } catch {
    return false;
  }
}

/**
 * Acquires a ref-counted, idempotent persistent keep-alive port to the Background SW
 * with automatic reconnect on disconnect and a 20s heartbeat ping.
 */
export function ensureTabBackgroundKeepalive(): void {
  keepaliveRefCount += 1;
  const port = connectPort();
  if (!port) {
    scheduleReconnect();
  }
}

/**
 * Releases a keep-alive reference and cleanly disconnects the persistent port
 * when the final holder tears down (or when tearing down a lazily opened port).
 */
export function releaseTabBackgroundKeepalive(): void {
  if (keepaliveRefCount > 1) {
    keepaliveRefCount -= 1;
    return;
  }
  keepaliveRefCount = 0;
  disconnectPortCleanly();
}

/**
 * Background-safe replacement for `setTimeout` returning a cancel function.
 *
 * - Visible tab: uses fast native `setTimeout`.
 * - Hidden tab (`ms <= 0`): uses an immediate unthrottled `MessageChannel` macrotask
 *   (falling back to a 1ms SW delay / local timer if `MessageChannel` is unavailable).
 * - Hidden tab (`ms > 0`): routes `{ type: 'mcp:bg-delay', id, ms }` over the
 *   `mcp-tab-bg-keepalive` SW port PLUS arms a local fallback `setTimeout(ms + 1500)`
 *   so the callback always fires strictly once even if the SW restarts or disconnects.
 */
export function bgSetTimeout(cb: () => void, ms: number): () => void {
  const delayMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;

  if (!isTabHidden()) {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cb();
    }, delayMs);

    return () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
    };
  }

  if (delayMs <= 0 && typeof MessageChannel === 'function') {
    let done = false;
    let channel: MessageChannel | null = null;

    const closePorts = () => {
      if (!channel) return;
      const ch = channel;
      channel = null;
      try {
        ch.port1.onmessage = null;
        ch.port1.close();
        ch.port2.close();
      } catch {
        // ignore port cleanup errors
      }
    };

    try {
      channel = new MessageChannel();
      channel.port1.onmessage = () => {
        closePorts();
        if (done) return;
        done = true;
        cb();
      };
      channel.port2.postMessage(null);

      return () => {
        if (done) return;
        done = true;
        closePorts();
      };
    } catch {
      closePorts();
      // Fall through to SW micro-delay / local fallback below
    }
  }

  const effectiveMs = delayMs <= 0 ? 1 : Math.ceil(delayMs);
  const id = nextDelayId++;
  const entry: PendingDelayEntry = {
    id,
    fireAt: Date.now() + effectiveMs,
    done: false,
    sentOnPort: null,
    fallbackTimer: null,
    cb,
  };
  pendingDelays.set(id, entry);

  const port = connectPort();
  let routedToSw = false;

  if (port && typeof port.postMessage === 'function') {
    try {
      entry.sentOnPort = port;
      port.postMessage({ type: 'mcp:bg-delay', id, ms: effectiveMs });
      routedToSw = true;
    } catch {
      entry.sentOnPort = null;
      handlePortDisconnect(port);
    }
  }

  if (entry.done) {
    return () => {};
  }

  if (entry.fallbackTimer === null) {
    const fallbackMs =
      routedToSw && activePort === port ? effectiveMs + LOCAL_FALLBACK_GRACE_MS : effectiveMs;
    entry.fallbackTimer = setTimeout(() => {
      firePendingEntry(entry);
    }, fallbackMs);
  }

  return () => {
    if (entry.done) return;
    entry.done = true;
    if (entry.fallbackTimer !== null) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
    const targetPort = entry.sentOnPort;
    entry.sentOnPort = null;
    pendingDelays.delete(id);

    if (targetPort && targetPort === activePort && typeof targetPort.postMessage === 'function') {
      try {
        targetPort.postMessage({ type: 'mcp:bg-delay-cancel', id });
      } catch {
        // ignore cancel send failure if port already closed
      }
    }
  };
}

/**
 * Promise wrapper around `bgSetTimeout`.
 */
export function bgDelay(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    bgSetTimeout(resolve, ms);
  });
}

/**
 * Acquires a lightweight non-blocking shared Web Lock while `fn()` runs so Chromium
 * does not freeze a hidden tab mid-execution. Falls back cleanly to `fn()` when
 * `navigator.locks` is unavailable or blocked (e.g., opaque origins or Node tests).
 */
export async function withBackgroundTaskLock<T>(
  name: string,
  fn: () => Promise<T>,
): Promise<T> {
  const nav = (globalThis as any).navigator;
  const locks = nav?.locks;
  if (!locks || typeof locks.request !== 'function') {
    return await fn();
  }

  const lockName = typeof name === 'string' && name.length > 0 ? name : 'mcp-bg-task';
  let invoked = false;

  const runTask = async (): Promise<T> => {
    invoked = true;
    return await fn();
  };

  try {
    return await locks.request(lockName, { mode: 'shared' }, runTask);
  } catch (err) {
    if (invoked) {
      throw err;
    }
    return await fn();
  }
}
