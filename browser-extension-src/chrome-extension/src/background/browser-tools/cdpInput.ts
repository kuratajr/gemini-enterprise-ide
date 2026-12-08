/**
 * Optional Chromium DevTools Protocol (CDP) trusted mouse input via `debugger` API.
 *
 * Uses `globalThis.browser ?? globalThis.chrome` exclusively (zero bare `chrome.`)
 * so Firefox MV3 stays 100% clean. Gracefully degrades with `{ ok: false, supported: false }`
 * on Firefox or whenever the Chromium `debugger` API/permission is unavailable.
 * Actual `debugger.attach()` calls for trusted mouse input remain opt-in behind
 * `mcp_browser_cdp_enabled`, while `captureCdpScreenshot` supports zero-focus
 * background tab screenshots on Chromium via `Page.captureScreenshot`.
 */

export type CdpMouseAction = 'move' | 'click' | 'double_click' | 'right_click' | 'drag';

export interface CdpMouseActionOptions {
  action: CdpMouseAction;
  x: number;
  y: number;
  toX?: number;
  toY?: number;
  fromX?: number;
  fromY?: number;
  steps?: number;
}

export interface CdpMouseActionResult {
  ok: boolean;
  supported: boolean;
  error?: string;
  x?: number;
  y?: number;
}

export interface CdpScreenshotResult {
  ok: boolean;
  dataUrl?: string;
  error?: string;
}

interface DebuggerTarget {
  tabId: number;
}

interface DebuggerApiLike {
  attach: (target: DebuggerTarget, requiredVersion: string, callback?: () => void) => unknown;
  detach: (target: DebuggerTarget, callback?: () => void) => unknown;
  sendCommand: (
    target: DebuggerTarget,
    method: string,
    commandParams?: Record<string, unknown>,
    callback?: (result?: unknown) => void,
  ) => unknown;
  onDetach?: {
    addListener?: (listener: (source: { tabId?: number }, reason?: string) => void) => void;
  };
}

interface ExtensionApiLike {
  debugger?: DebuggerApiLike;
  permissions?: {
    contains?: (permissions: { permissions?: string[]; origins?: string[] }) => Promise<boolean> | boolean;
  };
  tabs?: {
    onRemoved?: {
      addListener?: (listener: (tabId: number) => void) => void;
    };
  };
  runtime?: {
    lastError?: { message?: string };
  };
}

interface AttachedTabState {
  tabId: number;
  attachedAt: number;
  lastUsedAt: number;
  lastX: number | null;
  lastY: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const CDP_PROTOCOL_VERSION = '1.3';
const IDLE_DETACH_MS = 15_000;

const attachedTabs = new Map<number, AttachedTabState>();
const attachPromises = new Map<number, Promise<AttachedTabState>>();
let tabsRemovedListenerRegistered = false;
let debuggerDetachListenerRegistered = false;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const getApi = (): ExtensionApiLike | undefined => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (globalThis as any).browser ?? (globalThis as any).chrome;
  return api as ExtensionApiLike | undefined;
};

const isFirefoxUserAgent = (): boolean =>
  typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && /Firefox/i.test(navigator.userAgent);

const getDebuggerApi = (api: ExtensionApiLike | undefined): DebuggerApiLike | null => {
  const dbg = api?.debugger;
  if (
    dbg &&
    typeof dbg.attach === 'function' &&
    typeof dbg.detach === 'function' &&
    typeof dbg.sendCommand === 'function'
  ) {
    return dbg;
  }
  return null;
};

function clearTabState(tabId: number): void {
  const state = attachedTabs.get(tabId);
  if (state?.idleTimer != null) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  attachedTabs.delete(tabId);
  attachPromises.delete(tabId);
}

function ensureLifecycleListeners(api: ExtensionApiLike | undefined): void {
  if (!api) return;
  if (!tabsRemovedListenerRegistered && typeof api.tabs?.onRemoved?.addListener === 'function') {
    tabsRemovedListenerRegistered = true;
    try {
      api.tabs.onRemoved.addListener((tabId: number) => {
        clearTabState(tabId);
      });
    } catch {
      tabsRemovedListenerRegistered = false;
    }
  }
  if (!debuggerDetachListenerRegistered && typeof api.debugger?.onDetach?.addListener === 'function') {
    debuggerDetachListenerRegistered = true;
    try {
      api.debugger.onDetach.addListener((source: { tabId?: number }) => {
        if (typeof source?.tabId === 'number') {
          clearTabState(source.tabId);
        }
      });
    } catch {
      debuggerDetachListenerRegistered = false;
    }
  }
}

function invokeDebugger<T = unknown>(
  fn: ((...args: unknown[]) => unknown) | undefined,
  thisArg: unknown,
  args: unknown[],
  api: ExtensionApiLike | undefined,
): Promise<T> {
  if (typeof fn !== 'function') {
    return Promise.reject(new Error('Debugger API method is unavailable.'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (err: unknown, result?: T) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } else {
        resolve(result as T);
      }
    };
    try {
      const maybePromise = fn.apply(thisArg, [
        ...args,
        (result?: T) => {
          const lastError = api?.runtime?.lastError;
          if (lastError) {
            finish(new Error(lastError.message || String(lastError)));
          } else {
            finish(null, result);
          }
        },
      ]);
      if (maybePromise && typeof (maybePromise as Promise<T>).then === 'function') {
        (maybePromise as Promise<T>).then(
          res => finish(null, res),
          err => finish(err),
        );
      }
    } catch (err) {
      finish(err);
    }
  });
}

function scheduleIdleDetach(state: AttachedTabState): void {
  if (state.idleTimer != null) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  const timer = setTimeout(() => {
    void detachCdpTab(state.tabId);
  }, IDLE_DETACH_MS);
  // Prevent Node/test runners from keeping the event loop open for idle timers.
  const maybeNodeTimer = timer as unknown as { unref?: () => void };
  if (typeof maybeNodeTimer?.unref === 'function') {
    maybeNodeTimer.unref();
  }
  state.idleTimer = timer;
}

/**
 * Returns true when the browser runtime exposes the Chromium `debugger` API.
 * Always returns false on Firefox or when the debugger namespace is absent.
 */
export function isCdpSupported(): boolean {
  if (isFirefoxUserAgent()) return false;
  const api = getApi();
  return getDebuggerApi(api) !== null;
}

/**
 * Checks whether the Chromium `debugger` API is supported and permitted.
 * `'debugger'` is declared as a static permission on Chromium MV3 (never optional,
 * due to Chromium's kFlagCannotBeOptional), so when `isCdpSupported()` is true we
 * optionally confirm via `permissions.contains` without failing if unavailable.
 * Always returns false on Firefox.
 */
export async function hasCdpPermission(): Promise<boolean> {
  if (!isCdpSupported()) return false;
  const api = getApi();
  if (typeof api?.permissions?.contains === 'function') {
    try {
      return Boolean(await api.permissions.contains({ permissions: ['debugger'] }));
    } catch {
      return true;
    }
  }
  return true;
}

async function ensureAttached(tabId: number, api: ExtensionApiLike, dbg: DebuggerApiLike): Promise<AttachedTabState> {
  ensureLifecycleListeners(api);

  const existing = attachedTabs.get(tabId);
  if (existing) {
    if (existing.idleTimer != null) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    existing.lastUsedAt = Date.now();
    return existing;
  }

  const inflight = attachPromises.get(tabId);
  if (inflight) {
    return inflight;
  }

  const promise = (async () => {
    await invokeDebugger(dbg.attach as (...args: unknown[]) => unknown, dbg, [{ tabId }, CDP_PROTOCOL_VERSION], api);
    const now = Date.now();
    const state: AttachedTabState = {
      tabId,
      attachedAt: now,
      lastUsedAt: now,
      lastX: null,
      lastY: null,
      idleTimer: null,
    };
    attachedTabs.set(tabId, state);
    return state;
  })();

  attachPromises.set(tabId, promise);
  try {
    return await promise;
  } finally {
    if (attachPromises.get(tabId) === promise) {
      attachPromises.delete(tabId);
    }
  }
}

/**
 * Detaches the CDP debugger from a tab (if attached) and clears all timers/state.
 */
export async function detachCdpTab(tabId: number): Promise<void> {
  const wasTracked = attachedTabs.has(tabId) || attachPromises.has(tabId);
  clearTabState(tabId);
  if (!wasTracked) return;

  const api = getApi();
  const dbg = getDebuggerApi(api);
  if (!dbg) return;

  try {
    await invokeDebugger(dbg.detach as (...args: unknown[]) => unknown, dbg, [{ tabId }], api);
  } catch {
    // Ignore errors when the tab is already closed or detached.
  }
}

function clampCoord(n: number): number {
  return Math.max(0, Math.round(n * 100) / 100);
}

function buildInterpolatedPoints(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  requestedSteps?: number,
): Array<{ x: number; y: number }> {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.hypot(dx, dy);
  if (dist < 1.5) {
    return [{ x: clampCoord(toX), y: clampCoord(toY) }];
  }
  const autoSteps = Math.min(12, Math.max(5, Math.round(dist / 55)));
  const steps =
    typeof requestedSteps === 'number' && Number.isFinite(requestedSteps)
      ? Math.min(20, Math.max(1, Math.round(requestedSteps)))
      : autoSteps;

  const points: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Ease-out cubic for natural pointer deceleration into the target.
    const eased = 1 - Math.pow(1 - t, 3);
    points.push({
      x: clampCoord(fromX + dx * eased),
      y: clampCoord(fromY + dy * eased),
    });
  }
  return points;
}

async function sendCdpMouseEvent(
  api: ExtensionApiLike,
  dbg: DebuggerApiLike,
  tabId: number,
  params: {
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
    x: number;
    y: number;
    button: 'none' | 'left' | 'right' | 'middle';
    buttons: number;
    clickCount: number;
  },
): Promise<void> {
  await invokeDebugger(
    dbg.sendCommand as (...args: unknown[]) => unknown,
    dbg,
    [
      { tabId },
      'Input.dispatchMouseEvent',
      {
        ...params,
        pointerType: 'mouse',
      },
    ],
    api,
  );
}

async function dispatchMouseTrail(
  api: ExtensionApiLike,
  dbg: DebuggerApiLike,
  tabId: number,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  opts: { button: 'none' | 'left'; buttons: number; steps?: number; stepDelayMs: number },
): Promise<void> {
  const points = buildInterpolatedPoints(fromX, fromY, toX, toY, opts.steps);
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    await sendCdpMouseEvent(api, dbg, tabId, {
      type: 'mouseMoved',
      x: pt.x,
      y: pt.y,
      button: opts.button,
      buttons: opts.buttons,
      clickCount: 0,
    });
    if (i < points.length - 1 && opts.stepDelayMs > 0) {
      await sleep(opts.stepDelayMs);
    }
  }
}

/**
 * Dispatches trusted (`isTrusted: true`) mouse input via Chromium CDP
 * `Input.dispatchMouseEvent` with smooth `mouseMoved` interpolation.
 *
 * Gracefully returns `{ ok: false, supported: false }` on Firefox or if the
 * optional `'debugger'` permission is not granted.
 */
export async function dispatchCdpMouseAction(
  tabId: number,
  opts: CdpMouseActionOptions,
): Promise<CdpMouseActionResult> {
  if (!Number.isFinite(tabId) || tabId < 0) {
    return { ok: false, supported: isCdpSupported(), error: 'A valid numeric tabId is required.' };
  }
  if (!Number.isFinite(opts.x) || !Number.isFinite(opts.y)) {
    return { ok: false, supported: isCdpSupported(), error: 'Valid numeric x and y coordinates are required.' };
  }

  if (!isCdpSupported()) {
    return { ok: false, supported: false, error: 'CDP debugger API is not supported in this browser.' };
  }

  const permitted = await hasCdpPermission();
  if (!permitted) {
    return { ok: false, supported: false, error: 'Debugger permission is not available.' };
  }

  const api = getApi();
  const dbg = getDebuggerApi(api);
  if (!api || !dbg) {
    return { ok: false, supported: false, error: 'CDP debugger API is unavailable.' };
  }

  const targetX = clampCoord(opts.x);
  const targetY = clampCoord(opts.y);

  if (opts.action === 'drag') {
    if (!Number.isFinite(opts.toX) || !Number.isFinite(opts.toY)) {
      return { ok: false, supported: true, error: 'drag requires numeric toX and toY coordinates.' };
    }
  }

  let state: AttachedTabState | null = null;
  try {
    state = await ensureAttached(tabId, api, dbg);

    const startX =
      typeof opts.fromX === 'number' && Number.isFinite(opts.fromX)
        ? clampCoord(opts.fromX)
        : state.lastX != null
          ? state.lastX
          : clampCoord(Math.max(0, targetX - 48));
    const startY =
      typeof opts.fromY === 'number' && Number.isFinite(opts.fromY)
        ? clampCoord(opts.fromY)
        : state.lastY != null
          ? state.lastY
          : clampCoord(Math.max(0, targetY - 28));

    // Approach target smoothly so hover/mouseover/pointermove handlers fire naturally.
    await dispatchMouseTrail(api, dbg, tabId, startX, startY, targetX, targetY, {
      button: 'none',
      buttons: 0,
      steps: opts.steps,
      stepDelayMs: 6,
    });
    state.lastX = targetX;
    state.lastY = targetY;

    if (opts.action === 'move') {
      return { ok: true, supported: true, x: targetX, y: targetY };
    }

    if (opts.action === 'click') {
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await sleep(24);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mouseReleased',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      return { ok: true, supported: true, x: targetX, y: targetY };
    }

    if (opts.action === 'double_click') {
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await sleep(18);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mouseReleased',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await sleep(36);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 1,
        clickCount: 2,
      });
      await sleep(18);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mouseReleased',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 0,
        clickCount: 2,
      });
      return { ok: true, supported: true, x: targetX, y: targetY };
    }

    if (opts.action === 'right_click') {
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'right',
        buttons: 2,
        clickCount: 1,
      });
      await sleep(24);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mouseReleased',
        x: targetX,
        y: targetY,
        button: 'right',
        buttons: 0,
        clickCount: 1,
      });
      return { ok: true, supported: true, x: targetX, y: targetY };
    }

    if (opts.action === 'drag') {
      const destX = clampCoord(opts.toX as number);
      const destY = clampCoord(opts.toY as number);

      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await sleep(28);
      await dispatchMouseTrail(api, dbg, tabId, targetX, targetY, destX, destY, {
        button: 'left',
        buttons: 1,
        steps: opts.steps ?? 10,
        stepDelayMs: 12,
      });
      await sleep(24);
      await sendCdpMouseEvent(api, dbg, tabId, {
        type: 'mouseReleased',
        x: destX,
        y: destY,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      state.lastX = destX;
      state.lastY = destY;
      return { ok: true, supported: true, x: destX, y: destY };
    }

    return { ok: false, supported: true, error: `Unsupported CDP mouse action: ${String(opts.action)}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Drop tracked state if the target was closed or detached mid-flight.
    if (/detach|not attached|no tab|target closed|cannot access/i.test(message)) {
      clearTabState(tabId);
    }
    return { ok: false, supported: true, error: message };
  } finally {
    if (state && attachedTabs.has(tabId)) {
      state.lastUsedAt = Date.now();
      scheduleIdleDetach(state);
    }
  }
}

/**
 * Captures a JPEG screenshot of a tab directly via Chromium CDP
 * `Page.captureScreenshot` WITHOUT activating the tab or focusing any window.
 *
 * Reuses any existing attached debugger session for `tabId` and refreshes the
 * 15s idle auto-detach timer. Returns `{ ok: false }` gracefully on Firefox or
 * if the debugger API/attach fails.
 */
export async function captureCdpScreenshot(tabId: number, quality = 65): Promise<CdpScreenshotResult> {
  if (!Number.isFinite(tabId) || tabId < 0) {
    return { ok: false, error: 'A valid numeric tabId is required.' };
  }

  if (!isCdpSupported()) {
    return { ok: false, error: 'CDP debugger API is not supported in this browser.' };
  }

  const permitted = await hasCdpPermission();
  if (!permitted) {
    return { ok: false, error: 'Debugger permission is not available.' };
  }

  const api = getApi();
  const dbg = getDebuggerApi(api);
  if (!api || !dbg) {
    return { ok: false, error: 'CDP debugger API is unavailable.' };
  }

  const clampedQuality = Number.isFinite(quality) ? Math.min(100, Math.max(1, Math.round(quality))) : 65;

  let state: AttachedTabState | null = null;
  try {
    state = await ensureAttached(tabId, api, dbg);
    const res = (await invokeDebugger<{ data?: string }>(
      dbg.sendCommand as (...args: unknown[]) => unknown,
      dbg,
      [{ tabId }, 'Page.captureScreenshot', { format: 'jpeg', quality: clampedQuality }],
      api,
    )) as { data?: string } | undefined;

    const rawData = typeof res?.data === 'string' ? res.data.trim() : '';
    if (!rawData) {
      return { ok: false, error: 'CDP Page.captureScreenshot returned empty image data.' };
    }

    const dataUrl = rawData.startsWith('data:') ? rawData : `data:image/jpeg;base64,${rawData}`;
    return { ok: true, dataUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/detach|not attached|no tab|target closed|cannot access/i.test(message)) {
      clearTabState(tabId);
    }
    return { ok: false, error: message };
  } finally {
    if (state && attachedTabs.has(tabId)) {
      state.lastUsedAt = Date.now();
      scheduleIdleDetach(state);
    }
  }
}
