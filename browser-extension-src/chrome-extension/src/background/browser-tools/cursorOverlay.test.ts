import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import {
  animateAiCursorInPage,
  computeCursorTrajectory,
  computeElementCenter,
  hideAiCursorInPage,
  normalizeCursorMode,
} from './cursorOverlay';
import {
  doInteract,
  extractReadableContent,
  extractSelection,
  snapshotInteractive,
  waitInPage,
} from './extractor';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Compile a TypeScript module the same way Vite builds the extension
 * (`esbuild`, `target: 'esnext'`, `keepNames: false` — zero `__name` helper),
 * extract a named exported function via `toString()`, and return its standalone
 * source text for strict zero-helper VM execution.
 */
function compileViteExportedFn(relFile: string, exportName: string): string {
  const source = readFileSync(join(here, relFile), 'utf8');
  const { code } = esbuild.transformSync(source, {
    loader: 'ts',
    format: 'cjs',
    target: 'esnext',
    keepNames: false,
  });
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  vm.runInNewContext(code, { exports: exportsObj, module: moduleObj });
  const fn = (moduleObj.exports as Record<string, unknown>)[exportName];
  assert.equal(typeof fn, 'function', `Expected exported function ${exportName} in ${relFile}`);
  return (fn as (...args: never[]) => unknown).toString();
}

const viteAnimateFnSrc = compileViteExportedFn('cursorOverlay.ts', 'animateAiCursorInPage');
const viteHideFnSrc = compileViteExportedFn('cursorOverlay.ts', 'hideAiCursorInPage');
const viteDoInteractFnSrc = compileViteExportedFn('extractor.ts', 'doInteract');

// ---------------------------------------------------------------------------
// Minimal deterministic DOM + fake-clock sandbox for isolated VM execution.
// Mirrors `chrome.scripting.executeScript({ func })` serialization semantics:
// serialized functions run in a fresh V8 context with ZERO module closure.
// ---------------------------------------------------------------------------

interface RecordedEvent {
  type: string;
  targetTag: string;
  targetId: string;
  bubbles: boolean;
  composed: boolean;
  clientX?: number;
  clientY?: number;
  screenX?: number;
  screenY?: number;
  button?: number;
  buttons?: number;
  detail?: number;
  inputType?: string;
  data?: string | null;
  key?: string;
  ctrlKey?: boolean;
}

class MockClassList {
  private set = new Set<string>();
  constructor(private onChange: (val: string) => void) {}
  setFromString(cls: string) {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  add(...tokens: string[]) {
    tokens.forEach(t => this.set.add(t));
    this.onChange(Array.from(this.set).join(' '));
  }
  remove(...tokens: string[]) {
    tokens.forEach(t => this.set.delete(t));
    this.onChange(Array.from(this.set).join(' '));
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class MockNode {
  tagName: string;
  id = '';
  style: Record<string, string> = {};
  children: MockNode[] = [];
  parentNode: MockNode | null = null;
  shadowRoot: MockShadowRoot | null = null;
  attributes = new Map<string, string>();
  textContent = '';
  isContentEditable = false;
  scrollHeight = 100;
  clientHeight = 100;
  scrollTop = 0;
  offsetWidth = 10;
  classList: MockClassList;
  private _className = '';
  private listeners = new Map<string, Array<{ fn: (ev: unknown) => void; once?: boolean }>>();
  rect = { left: 100, top: 200, width: 120, height: 40 };
  scrollCalls: unknown[] = [];
  focusCalls = 0;
  dispatchedEvents: RecordedEvent[] = [];

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    this.classList = new MockClassList(v => {
      this._className = v;
    });
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this._className = val;
    this.classList.setFromString(val);
  }

  get innerHTML(): string {
    throw new Error('innerHTML getter forbidden in overlay/interact code');
  }

  set innerHTML(_val: string) {
    throw new Error('innerHTML assignment forbidden in overlay/interact code');
  }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val));
    if (name === 'id') this.id = String(val);
    if (name === 'class') this.className = String(val);
    if (name === 'contenteditable' && (val === 'true' || val === '')) {
      this.isContentEditable = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  appendChild<T extends MockNode>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  attachShadow(init: { mode: 'open' | 'closed' }) {
    this.shadowRoot = new MockShadowRoot(init.mode);
    return this.shadowRoot;
  }

  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
  }

  scrollIntoView(opts?: unknown) {
    this.scrollCalls.push(opts);
  }

  focus(_opts?: unknown) {
    this.focusCalls += 1;
  }

  addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean }) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once: opts?.once });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter(entry => entry.fn !== fn),
    );
  }

  dispatchEvent(ev: Record<string, unknown>): boolean {
    const rec: RecordedEvent = {
      type: String(ev.type),
      targetTag: this.tagName,
      targetId: this.id,
      bubbles: Boolean(ev.bubbles),
      composed: Boolean(ev.composed),
      clientX: typeof ev.clientX === 'number' ? ev.clientX : undefined,
      clientY: typeof ev.clientY === 'number' ? ev.clientY : undefined,
      screenX: typeof ev.screenX === 'number' ? ev.screenX : undefined,
      screenY: typeof ev.screenY === 'number' ? ev.screenY : undefined,
      button: typeof ev.button === 'number' ? ev.button : undefined,
      buttons: typeof ev.buttons === 'number' ? ev.buttons : undefined,
      detail: typeof ev.detail === 'number' ? ev.detail : undefined,
      inputType: typeof ev.inputType === 'string' ? ev.inputType : undefined,
      data: ev.data !== undefined ? (ev.data as string | null) : undefined,
      key: typeof ev.key === 'string' ? ev.key : undefined,
      ctrlKey: typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined,
    };
    this.dispatchedEvents.push(rec);
    const list = [...(this.listeners.get(rec.type) ?? [])];
    for (const entry of list) {
      entry.fn(ev);
      if (entry.once) this.removeEventListener(rec.type, entry.fn);
    }
    return true;
  }

  querySelector(selector: string): MockNode | null {
    const matches = (node: MockNode): boolean => {
      if (selector.startsWith('.')) {
        return node.classList.contains(selector.slice(1));
      }
      if (selector.startsWith('#')) {
        return node.id === selector.slice(1);
      }
      const attrMatch = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
      if (attrMatch) {
        return node.getAttribute(attrMatch[1]) === attrMatch[2];
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = (nodes: MockNode[]): MockNode | null => {
      for (const n of nodes) {
        if (matches(n)) return n;
        const found = walk(n.children);
        if (found) return found;
      }
      return null;
    };
    return walk(this.children);
  }
}

class MockShadowRoot extends MockNode {
  mode: 'open' | 'closed';
  constructor(mode: 'open' | 'closed') {
    super('#SHADOW-ROOT');
    this.mode = mode;
  }
}

class MockInputElement extends MockNode {
  private _nativeValue = '';
  private _nativeChecked = false;
  nativeValueSetterCalls = 0;
  nativeCheckedSetterCalls = 0;
  form: { requestSubmitCalls: number; requestSubmit: () => void } | null = null;

  constructor(tag: 'INPUT' | 'TEXTAREA' = 'INPUT') {
    super(tag);
  }

  get value(): string {
    return this._nativeValue;
  }

  set value(v: string) {
    this.nativeValueSetterCalls += 1;
    this._nativeValue = String(v);
  }

  get checked(): boolean {
    return this._nativeChecked;
  }

  set checked(v: boolean) {
    this.nativeCheckedSetterCalls += 1;
    this._nativeChecked = Boolean(v);
  }
}

class MockTextAreaElement extends MockNode {
  private _nativeValue = '';
  nativeValueSetterCalls = 0;

  constructor() {
    super('TEXTAREA');
  }

  get value(): string {
    return this._nativeValue;
  }

  set value(v: string) {
    this.nativeValueSetterCalls += 1;
    this._nativeValue = String(v);
  }
}

class MockSelectElement extends MockNode {
  options: Array<{ value: string; textContent: string }> = [];
  private _value = '';
  nativeSelectSetterCalls = 0;

  constructor() {
    super('SELECT');
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this.nativeSelectSetterCalls += 1;
    this._value = String(v);
  }
}

class MockDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  composed: boolean;
  [key: string]: unknown;

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.composed = Boolean(init.composed);
    Object.assign(this, init);
  }
}

function createIsolatedPageSandbox(options?: {
  visibilityState?: 'visible' | 'hidden';
  hidden?: boolean;
  freezeRaf?: boolean;
  freezeTimers?: boolean;
}) {
  let now = 0;
  let nextTimerId = 1;
  let rafCalls = 0;
  const timers = new Map<number, { fireAt: number; delay: number; cb: () => void; cleared: boolean }>();
  const scheduledDelays: number[] = [];

  const docEl = new MockNode('HTML');
  const body = new MockNode('BODY');
  body.scrollHeight = 2400;
  docEl.appendChild(body);

  const elementsByPoint = new Map<string, MockNode>();
  let scrollToCalls: Array<Record<string, unknown>> = [];

  const documentObj = {
    title: 'Test Page',
    visibilityState: options?.visibilityState ?? 'visible',
    hidden: options?.hidden ?? (options?.visibilityState === 'hidden'),
    documentElement: docEl,
    body,
    activeElement: body as MockNode,
    createElement: (tag: string) => new MockNode(tag),
    createElementNS: (_ns: string, tag: string) => new MockNode(tag),
    getElementById: (id: string) => docEl.querySelector('#' + id),
    querySelector: (sel: string) => docEl.querySelector(sel),
    elementFromPoint: (x: number, y: number) => elementsByPoint.get(`${x},${y}`) ?? body,
  };

  const setTimeoutMock = (cb: () => void, delay = 0) => {
    const id = nextTimerId++;
    const safeDelay = Number(delay) || 0;
    scheduledDelays.push(safeDelay);
    const entry = { fireAt: now + safeDelay, delay: safeDelay, cb, cleared: false };
    timers.set(id, entry);
    // Short timers (< 500ms, e.g., animation steps / fallback timers) auto-complete asynchronously
    // via microtask/macrotask so awaiting `animateAiCursorInPage` / `doInteract` resolves promptly
    // without blocking tests, while the 1500ms idle fade timer stays inspectable on the clock.
    if (!options?.freezeTimers && safeDelay < 500) {
      queueMicrotask(() => {
        if (!entry.cleared) {
          entry.cleared = true;
          timers.delete(id);
          if (entry.fireAt > now) now = entry.fireAt;
          entry.cb();
        }
      });
    }
    return id;
  };

  const clearTimeoutMock = (id: number) => {
    const entry = timers.get(id);
    if (entry) {
      entry.cleared = true;
      timers.delete(id);
    }
  };

  const rafMock = (cb: () => void) => {
    rafCalls += 1;
    const id = nextTimerId++;
    const entry = { fireAt: now + 16, delay: 16, cb, cleared: false };
    timers.set(id, entry);
    if (!options?.freezeRaf) {
      queueMicrotask(() => {
        if (!entry.cleared) {
          entry.cleared = true;
          timers.delete(id);
          now += 40;
          entry.cb();
        }
      });
    }
    return id;
  };

  const cancelRafMock = (id: number) => clearTimeoutMock(id);

  const windowObj: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 720,
    screenX: 100,
    screenY: 50,
    scrollY: 0,
    scrollTo: (opts: Record<string, unknown>) => {
      scrollToCalls.push(opts);
      if (typeof opts.top === 'number') windowObj.scrollY = opts.top;
    },
    document: documentObj,
    location: { href: 'https://example.test/page' },
    HTMLInputElement: MockInputElement,
    HTMLTextAreaElement: MockTextAreaElement,
    HTMLSelectElement: MockSelectElement,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    requestAnimationFrame: rafMock,
    cancelAnimationFrame: cancelRafMock,
    performance: { now: () => now },
  };
  windowObj.window = windowObj;

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: documentObj,
    location: windowObj.location,
    Event: MockDomEvent,
    MouseEvent: MockDomEvent,
    PointerEvent: MockDomEvent,
    FocusEvent: MockDomEvent,
    InputEvent: MockDomEvent,
    KeyboardEvent: MockDomEvent,
    DragEvent: MockDomEvent,
    HTMLInputElement: MockInputElement,
    HTMLTextAreaElement: MockTextAreaElement,
    HTMLSelectElement: MockSelectElement,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    requestAnimationFrame: rafMock,
    cancelAnimationFrame: cancelRafMock,
    performance: { now: () => now },
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
    Date,
    RegExp,
    parseInt,
    Error,
  };

  const context = vm.createContext(sandbox);

  const runSerializedSource = <T extends (...args: never[]) => unknown>(fnSrc: string): T =>
    vm.runInContext('(' + fnSrc + ')', context) as T;

  const advanceTime = (ms: number) => {
    now += ms;
    const due = Array.from(timers.entries())
      .filter(([, t]) => !t.cleared && t.fireAt <= now)
      .sort((a, b) => a[1].fireAt - b[1].fireAt);
    for (const [id, entry] of due) {
      if (entry.cleared) continue;
      entry.cleared = true;
      timers.delete(id);
      entry.cb();
    }
  };

  return {
    windowObj,
    documentObj,
    body,
    docEl,
    elementsByPoint,
    scheduledDelays,
    scrollToCalls,
    getRafCalls: () => rafCalls,
    runSerializedSource,
    advanceTime,
  };
}

// ---------------------------------------------------------------------------
// 1. Pure helper tests: normalizeCursorMode
// ---------------------------------------------------------------------------

test('normalizeCursorMode handles valid modes case-insensitively and defaults to fast', () => {
  assert.equal(normalizeCursorMode('fast'), 'fast');
  assert.equal(normalizeCursorMode('normal'), 'normal');
  assert.equal(normalizeCursorMode('off'), 'off');
  assert.equal(normalizeCursorMode('  NORMAL  '), 'normal');
  assert.equal(normalizeCursorMode('Off'), 'off');
  assert.equal(normalizeCursorMode('FAST'), 'fast');

  assert.equal(normalizeCursorMode(undefined), 'fast');
  assert.equal(normalizeCursorMode(null), 'fast');
  assert.equal(normalizeCursorMode(''), 'fast');
  assert.equal(normalizeCursorMode('turbo'), 'fast');
  assert.equal(normalizeCursorMode(false), 'fast');
  assert.equal(normalizeCursorMode(42), 'fast');
  assert.equal(normalizeCursorMode({}), 'fast');
});

// ---------------------------------------------------------------------------
// 2. Pure helper tests: computeElementCenter
// ---------------------------------------------------------------------------

test('computeElementCenter computes center without viewport and clamps inside viewport', () => {
  assert.deepEqual(computeElementCenter({ left: 100, top: 200, width: 80, height: 40 }), { x: 140, y: 220 });

  assert.deepEqual(
    computeElementCenter({ left: 100, top: 200, width: 80, height: 40 }, { width: 1280, height: 720 }),
    { x: 140, y: 220 },
  );

  // Partially offscreen left: prefers visible intersection [0, 60] => center 30
  assert.deepEqual(
    computeElementCenter({ left: -40, top: 100, width: 100, height: 40 }, { width: 1280, height: 720 }),
    { x: 30, y: 120 },
  );

  // Partially offscreen bottom-right: visible [1200, 1280] x [680, 720] => (1240, 700)
  assert.deepEqual(
    computeElementCenter({ left: 1200, top: 680, width: 200, height: 100 }, { width: 1280, height: 720 }),
    { x: 1240, y: 700 },
  );

  // Completely offscreen negative and positive clamps into [0, size - 1]
  assert.deepEqual(
    computeElementCenter({ left: -200, top: -150, width: 50, height: 50 }, { width: 1280, height: 720 }),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    computeElementCenter({ left: 1500, top: 900, width: 50, height: 50 }, { width: 1280, height: 720 }),
    { x: 1279, y: 719 },
  );

  // Non-finite numbers do not produce NaN
  const safe = computeElementCenter(
    { left: Number.NaN, top: Number.POSITIVE_INFINITY, width: Number.NaN, height: 20 },
    { width: 1000, height: 500 },
  );
  assert.equal(Number.isFinite(safe.x), true);
  assert.equal(Number.isFinite(safe.y), true);
});

// ---------------------------------------------------------------------------
// 3. Pure helper tests: computeCursorTrajectory
// ---------------------------------------------------------------------------

test('computeCursorTrajectory generates smooth ease-out points bounded between from and to', () => {
  const defaultPts = computeCursorTrajectory({ x: 0, y: 0 }, { x: 100, y: 200 });
  assert.equal(defaultPts.length, 12);
  assert.deepEqual(defaultPts[0], { x: 0, y: 0 });
  assert.deepEqual(defaultPts[defaultPts.length - 1], { x: 100, y: 200 });

  // Monotonically increasing & ease-out front-loaded
  for (let i = 1; i < defaultPts.length; i++) {
    assert.ok(defaultPts[i].x >= defaultPts[i - 1].x, 'x should progress monotonically');
    assert.ok(defaultPts[i].y >= defaultPts[i - 1].y, 'y should progress monotonically');
  }
  const mid = defaultPts[Math.floor(defaultPts.length / 2)];
  assert.ok(mid.x > 50, `ease-out midpoint x (${mid.x}) should exceed linear 50`);

  // Negative direction
  const reverse = computeCursorTrajectory({ x: 500, y: 400 }, { x: 100, y: 50 }, 6);
  assert.equal(reverse.length, 6);
  assert.deepEqual(reverse[0], { x: 500, y: 400 });
  assert.deepEqual(reverse[5], { x: 100, y: 50 });
  for (let i = 1; i < reverse.length; i++) {
    assert.ok(reverse[i].x <= reverse[i - 1].x);
    assert.ok(reverse[i].y <= reverse[i - 1].y);
  }

  // Step clamping
  assert.deepEqual(computeCursorTrajectory({ x: 10, y: 20 }, { x: 90, y: 80 }, 1), [{ x: 90, y: 80 }]);
  assert.deepEqual(computeCursorTrajectory({ x: 10, y: 20 }, { x: 90, y: 80 }, 0), [{ x: 90, y: 80 }]);
  assert.equal(computeCursorTrajectory({ x: 0, y: 0 }, { x: 10, y: 10 }, 500).length, 120);

  // Non-finite sanitization
  const safePts = computeCursorTrajectory({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, { x: 50, y: 60 }, 4);
  assert.equal(safePts.length, 4);
  for (const pt of safePts) {
    assert.equal(Number.isFinite(pt.x), true);
    assert.equal(Number.isFinite(pt.y), true);
  }
});

// ---------------------------------------------------------------------------
// 4. Self-containment & safe DOM serialization checks
// ---------------------------------------------------------------------------

test('all scripting.executeScript injected functions serialize cleanly without module refs, helpers, or innerHTML', () => {
  const viteCompiled = [
    { name: 'animateAiCursorInPage', src: viteAnimateFnSrc },
    { name: 'hideAiCursorInPage', src: viteHideFnSrc },
    { name: 'doInteract', src: viteDoInteractFnSrc },
    { name: 'extractReadableContent', src: compileViteExportedFn('extractor.ts', 'extractReadableContent') },
    { name: 'extractSelection', src: compileViteExportedFn('extractor.ts', 'extractSelection') },
    { name: 'snapshotInteractive', src: compileViteExportedFn('extractor.ts', 'snapshotInteractive') },
    { name: 'waitInPage', src: compileViteExportedFn('extractor.ts', 'waitInPage') },
  ];

  // Also ensure the runtime exports exist on both modules.
  for (const fn of [
    animateAiCursorInPage,
    hideAiCursorInPage,
    doInteract,
    extractReadableContent,
    extractSelection,
    snapshotInteractive,
    waitInPage,
  ]) {
    assert.equal(typeof fn, 'function');
  }

  const env = createIsolatedPageSandbox();
  for (const { name, src } of viteCompiled) {
    assert.ok(!src.includes('.innerHTML'), `${name} must never reference .innerHTML`);
    assert.ok(!src.includes('__name('), `${name} Vite build must not emit __name helper`);
    assert.ok(!src.includes('__awaiter'), `${name} Vite build must not emit __awaiter helper`);
    assert.ok(!src.includes('normalizeCursorMode'), `${name} must not call module helper normalizeCursorMode`);
    assert.ok(!src.includes('computeElementCenter'), `${name} must not call module helper computeElementCenter`);
    assert.ok(!src.includes('computeCursorTrajectory'), `${name} must not call module helper computeCursorTrajectory`);
    const compiled = env.runSerializedSource(src);
    assert.equal(typeof compiled, 'function', `${name} must compile inside a strictly isolated VM context`);
  }
});

// ---------------------------------------------------------------------------
// 5. Shadow DOM AI Cursor Overlay behavior in isolated VM
// ---------------------------------------------------------------------------

test('animateAiCursorInPage renders Shadow DOM overlay safely, persists position, ripples, fades, and hides cleanly', async () => {
  const env = createIsolatedPageSandbox();
  const animate = env.runSerializedSource<typeof animateAiCursorInPage>(viteAnimateFnSrc);
  const hide = env.runSerializedSource<typeof hideAiCursorInPage>(viteHideFnSrc);

  // Click action in fast mode
  const res1 = await animate(
    320,
    180,
    'click',
    { left: 260, top: 160, width: 120, height: 40 },
    'fast',
    true,
  );
  assert.deepEqual({ ...res1 }, { ok: true, x: 320, y: 180 });
  assert.deepEqual({ ...(env.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 320, y: 180 });

  const host = env.documentObj.getElementById('mcp-ge-ai-cursor-host');
  assert.ok(host, 'overlay host must be created');
  assert.equal(host.style.position, 'fixed');
  assert.equal(host.style.inset, '0');
  assert.equal(host.style.pointerEvents, 'none');
  assert.equal(host.style.zIndex, '2147483647');
  assert.ok(host.shadowRoot, 'host must attach open ShadowRoot');
  assert.equal(host.shadowRoot.mode, 'open');

  const labelEl = host.shadowRoot.querySelector('.mcp-ai-label');
  const highlightEl = host.shadowRoot.querySelector('.mcp-ai-highlight');
  const rippleEl = host.shadowRoot.querySelector('.mcp-ai-ripple');
  const rootEl = host.shadowRoot.querySelector('.mcp-ai-root');
  assert.equal(labelEl?.textContent, 'AI \u00b7 click');
  assert.equal(highlightEl?.style.opacity, '1');
  assert.equal(highlightEl?.classList.contains('mcp-ai-typing'), false);
  assert.equal(rippleEl?.classList.contains('mcp-ai-ripple-active'), true);
  assert.ok(env.scheduledDelays.includes(1500), 'must schedule 1500ms auto-fade timer');
  assert.ok(env.scheduledDelays.includes(155), 'fast mode fallback timer should match 130ms + 25ms');

  // Auto-fade triggers after 1500ms idle
  env.advanceTime(1500);
  assert.equal(rootEl?.style.opacity, '0');
  assert.equal(highlightEl?.style.opacity, '0');

  // Fill action with untrusted label text (safe textContent, typing glow active, normal mode 260ms)
  const untrustedLabel = 'fill <img src=x onerror=alert(1)>';
  const res2 = await animate(
    450,
    250,
    untrustedLabel,
    { left: 400, top: 230, width: 100, height: 40 },
    'normal',
    false,
  );
  assert.deepEqual({ ...res2 }, { ok: true, x: 450, y: 250 });
  assert.equal(labelEl?.textContent, 'AI \u00b7 ' + untrustedLabel);
  assert.equal(highlightEl?.classList.contains('mcp-ai-typing'), true);
  assert.equal(rootEl?.style.opacity, '1');
  assert.ok(env.scheduledDelays.includes(285), 'normal mode fallback timer should match 260ms + 25ms');

  // hideAiCursorInPage hides immediately without clearing last cursor coordinates
  hide();
  assert.equal(host.style.display, 'none');
  assert.equal(host.style.visibility, 'hidden');
  assert.equal(host.style.opacity, '0');
  assert.equal(rootEl?.style.opacity, '0');
  assert.deepEqual({ ...(env.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 450, y: 250 });

  // mode = 'off' skips showing overlay and updates last coords
  const res3 = await animate(120, 90, 'hover', null, 'off', false);
  assert.deepEqual({ ...res3 }, { ok: true, x: 120, y: 90 });
  assert.equal(host.style.display, 'none');
  assert.deepEqual({ ...(env.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 120, y: 90 });
});

// ---------------------------------------------------------------------------
// 6. Upgraded doInteract tests in isolated VM
// ---------------------------------------------------------------------------

test('doInteract dispatches full W3C pointer/mouse sequence on click, double_click, right_click, and click_at', async () => {
  const env = createIsolatedPageSandbox();
  const interact = env.runSerializedSource<typeof doInteract>(viteDoInteractFnSrc);

  const btn = new MockNode('BUTTON');
  btn.id = 'submit-btn';
  btn.textContent = 'Submit';
  btn.setAttribute('data-mcp-idx', '0');
  btn.rect = { left: 200, top: 300, width: 100, height: 40 };
  env.body.appendChild(btn);
  env.elementsByPoint.set('250,320', btn);

  // click
  const clickRes = await interact('click', 0, null, null, null, null, null, 'fast', null);
  assert.equal(clickRes.ok, true);
  assert.equal(clickRes.x, 250);
  assert.equal(clickRes.y, 320);
  assert.deepEqual({ ...clickRes.rect }, { left: 200, top: 300, width: 100, height: 40 });
  assert.equal(btn.scrollCalls.length, 1);
  assert.deepEqual({ ...(btn.scrollCalls[0] as Record<string, unknown>) }, { block: 'center', behavior: 'instant' });

  const clickTypes = btn.dispatchedEvents.map(e => e.type);
  assert.deepEqual(clickTypes, [
    'pointerover',
    'mouseover',
    'pointerenter',
    'mouseenter',
    'pointermove',
    'mousemove',
    'pointerdown',
    'mousedown',
    'focus',
    'pointerup',
    'mouseup',
    'click',
  ]);
  const downEv = btn.dispatchedEvents.find(e => e.type === 'pointerdown')!;
  assert.equal(downEv.clientX, 250);
  assert.equal(downEv.clientY, 320);
  assert.equal(downEv.screenX, 350);
  assert.equal(downEv.screenY, 370);
  assert.equal(downEv.button, 0);
  assert.equal(downEv.buttons, 1);
  assert.equal(downEv.bubbles, true);
  assert.equal(downEv.composed, true);

  // double_click
  btn.dispatchedEvents = [];
  const dblRes = await interact('double_click', null, '#submit-btn', null, null, null, null, 'off', null);
  assert.equal(dblRes.ok, true);
  assert.equal(btn.dispatchedEvents[btn.dispatchedEvents.length - 1].type, 'dblclick');
  assert.equal(btn.dispatchedEvents.filter(e => e.type === 'click').length, 2);

  // right_click
  btn.dispatchedEvents = [];
  const rightRes = await interact('right_click', 0, null, null, null, null, null, 'off', null);
  assert.equal(rightRes.ok, true);
  const ctxEv = btn.dispatchedEvents[btn.dispatchedEvents.length - 1];
  assert.equal(ctxEv.type, 'contextmenu');
  assert.equal(ctxEv.button, 2);
  const rightDown = btn.dispatchedEvents.find(e => e.type === 'pointerdown')!;
  assert.equal(rightDown.button, 2);
  assert.equal(rightDown.buttons, 2);

  // click_at
  btn.dispatchedEvents = [];
  const clickAtRes = await interact('click_at', null, null, null, null, null, null, 'fast', { x: 250, y: 320 });
  assert.equal(clickAtRes.ok, true);
  assert.equal(clickAtRes.x, 250);
  assert.equal(clickAtRes.y, 320);
  assert.equal(btn.dispatchedEvents[btn.dispatchedEvents.length - 1].type, 'click');
});

test('doInteract hover, move, and drag dispatch pointer trails with accurate coordinates', async () => {
  const env = createIsolatedPageSandbox();
  const interact = env.runSerializedSource<typeof doInteract>(viteDoInteractFnSrc);

  const src = new MockNode('DIV');
  src.id = 'drag-src';
  src.setAttribute('data-mcp-idx', '1');
  src.rect = { left: 40, top: 80, width: 60, height: 40 }; // center (70, 100)
  env.body.appendChild(src);

  const dst = new MockNode('DIV');
  dst.id = 'drag-dst';
  dst.setAttribute('data-mcp-idx', '2');
  dst.rect = { left: 340, top: 180, width: 80, height: 40 }; // center (380, 200)
  env.body.appendChild(dst);

  env.elementsByPoint.set('70,100', src);
  env.elementsByPoint.set('380,200', dst);

  // hover on element
  const hoverRes = await interact('hover', 1, null, null, null, null, null, 'fast', null);
  assert.equal(hoverRes.ok, true);
  assert.equal(hoverRes.x, 70);
  assert.equal(hoverRes.y, 100);
  assert.deepEqual(
    src.dispatchedEvents.map(e => e.type),
    ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove'],
  );

  // move by coordinates
  dst.dispatchedEvents = [];
  const moveRes = await interact('move', null, null, null, null, null, null, 'fast', { x: 380, y: 200 });
  assert.equal(moveRes.ok, true);
  assert.equal(moveRes.x, 380);
  assert.equal(moveRes.y, 200);
  assert.ok(dst.dispatchedEvents.some(e => e.type === 'pointermove' && e.clientX === 380 && e.clientY === 200));

  // drag from src index 1 to dst index 2
  src.dispatchedEvents = [];
  dst.dispatchedEvents = [];
  env.body.dispatchedEvents = [];
  const dragRes = await interact('drag', 1, null, null, null, null, null, 'fast', { toIndex: 2 });
  assert.equal(dragRes.ok, true);
  assert.equal(dragRes.x, 380);
  assert.equal(dragRes.y, 200);
  assert.ok(src.dispatchedEvents.some(e => e.type === 'pointerdown' && e.buttons === 1));
  const allMoves = [...src.dispatchedEvents, ...env.body.dispatchedEvents, ...dst.dispatchedEvents].filter(
    e => e.type === 'pointermove' && e.buttons === 1,
  );
  assert.ok(allMoves.length >= 5, `expected multi-step drag pointermove trail, got ${allMoves.length}`);
  assert.ok(dst.dispatchedEvents.some(e => e.type === 'pointerup' && e.buttons === 0));
  assert.ok(dst.dispatchedEvents.some(e => e.type === 'mouseup' && e.buttons === 0));
});

test('doInteract fill uses native prototype setters for React-controlled inputs/textareas and handles contenteditable', async () => {
  const env = createIsolatedPageSandbox();
  const interact = env.runSerializedSource<typeof doInteract>(viteDoInteractFnSrc);

  // Simulate React overriding the instance `value` property on an <input>
  const input = new MockInputElement('INPUT');
  input.id = 'react-input';
  input.setAttribute('data-mcp-idx', '3');
  input.rect = { left: 50, top: 60, width: 200, height: 32 };
  let instanceSetterCalled = false;
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() {
      return Object.getOwnPropertyDescriptor(MockInputElement.prototype, 'value')!.get!.call(this);
    },
    set(v: string) {
      instanceSetterCalled = true;
      Object.getOwnPropertyDescriptor(MockInputElement.prototype, 'value')!.set!.call(this, v);
    },
  });
  env.body.appendChild(input);

  const fillInputRes = await interact('fill', 3, null, 'Hello React', null, null, null, 'fast', null);
  assert.equal(fillInputRes.ok, true);
  assert.equal(input.value, 'Hello React');
  assert.equal(instanceSetterCalled, false, 'must bypass instance setter via native prototype setter');
  assert.equal(input.nativeValueSetterCalls, 1);

  const inputEv = input.dispatchedEvents.find(e => e.type === 'input');
  const changeEv = input.dispatchedEvents.find(e => e.type === 'change');
  assert.ok(inputEv, 'must dispatch InputEvent("input")');
  assert.equal(inputEv.inputType, 'insertText');
  assert.equal(inputEv.data, 'Hello React');
  assert.equal(inputEv.bubbles, true);
  assert.equal(inputEv.composed, true);
  assert.ok(changeEv && changeEv.bubbles, 'must dispatch change event');

  // Textarea native setter
  const textarea = new MockTextAreaElement();
  textarea.id = 'bio';
  textarea.rect = { left: 50, top: 120, width: 300, height: 80 };
  env.body.appendChild(textarea);

  const fillTaRes = await interact('fill', null, '#bio', 'Line 1\nLine 2', null, null, null, 'off', null);
  assert.equal(fillTaRes.ok, true);
  assert.equal(textarea.value, 'Line 1\nLine 2');
  assert.equal(textarea.nativeValueSetterCalls, 1);

  // Contenteditable
  const editable = new MockNode('DIV');
  editable.id = 'editor';
  editable.setAttribute('contenteditable', 'true');
  editable.rect = { left: 50, top: 220, width: 300, height: 80 };
  env.body.appendChild(editable);

  const fillCeRes = await interact('fill', null, '#editor', 'Rich text value', null, null, null, 'off', null);
  assert.equal(fillCeRes.ok, true);
  assert.equal(editable.textContent, 'Rich text value');
  const ceInput = editable.dispatchedEvents.find(e => e.type === 'input');
  assert.ok(ceInput && ceInput.inputType === 'insertText' && ceInput.data === 'Rich text value');
  assert.ok(editable.dispatchedEvents.some(e => e.type === 'change'));
});

test('doInteract supports select, check, uncheck, scroll, get, press, press_enter, and error cases', async () => {
  const env = createIsolatedPageSandbox();
  const interact = env.runSerializedSource<typeof doInteract>(viteDoInteractFnSrc);

  const sel = new MockSelectElement();
  sel.id = 'country';
  sel.options = [
    { value: 'us', textContent: 'United States' },
    { value: 'vn', textContent: 'Vietnam' },
  ];
  env.body.appendChild(sel);

  const selRes = await interact('select', null, '#country', 'Vietnam', null, null, null, 'off', null);
  assert.equal(selRes.ok, true);
  assert.equal(sel.value, 'vn');
  assert.equal(sel.nativeSelectSetterCalls, 1);

  const cb = new MockInputElement('INPUT');
  cb.id = 'agree';
  env.body.appendChild(cb);

  const checkRes = await interact('check', null, '#agree', null, null, null, null, 'off', null);
  assert.equal(checkRes.ok, true);
  assert.equal(cb.checked, true);
  assert.equal(cb.nativeCheckedSetterCalls, 1);

  const uncheckRes = await interact('uncheck', null, '#agree', null, null, null, null, 'off', null);
  assert.equal(uncheckRes.ok, true);
  assert.equal(cb.checked, false);

  const scrollRes = await interact('scroll', null, null, '400', null, null, null, 'off', null);
  assert.equal(scrollRes.ok, true);
  assert.equal(env.windowObj.scrollY, 400);

  const existsRes = await interact('get', null, '#missing', null, null, 'exists', null, 'off', null);
  assert.equal(existsRes.ok, true);
  assert.equal(existsRes.value, 'false');

  const valRes = await interact('get', null, '#country', null, null, 'value', null, 'off', null);
  assert.equal(valRes.ok, true);
  assert.equal(valRes.value, 'vn');

  cb.form = {
    requestSubmitCalls: 0,
    requestSubmit() {
      this.requestSubmitCalls += 1;
    },
  };
  const enterRes = await interact('press_enter', null, '#agree', null, ['ctrl'], null, null, 'off', null);
  assert.equal(enterRes.ok, true);
  assert.equal(cb.form.requestSubmitCalls, 1);
  assert.ok(cb.dispatchedEvents.some(e => e.type === 'keydown' && e.key === 'Enter' && e.ctrlKey === true));

  const missingRes = await interact('click', 999, null, null, null, null, null, 'off', null);
  assert.equal(missingRes.ok, false);

  const badActionRes = await interact('teleport', null, '#agree', null, null, null, null, 'off', null);
  assert.equal(badActionRes.ok, false);
});

// ---------------------------------------------------------------------------
// 7. Hidden / background-tab 0ms immediate positioning (never hangs on rAF)
// ---------------------------------------------------------------------------

test('animateAiCursorInPage skips rAF immediately (0ms) in hidden tabs while positioning Shadow DOM cursor at target', async () => {
  // Case A: document.visibilityState === 'hidden' with completely frozen rAF & timers
  const env1 = createIsolatedPageSandbox({
    visibilityState: 'hidden',
    hidden: false,
    freezeRaf: true,
    freezeTimers: true,
  });
  const animate1 = env1.runSerializedSource<typeof animateAiCursorInPage>(viteAnimateFnSrc);

  const startedAt = Date.now();
  const res1 = await animate1(
    320,
    180,
    'click',
    { left: 260, top: 160, width: 120, height: 40 },
    'normal',
    true,
  );
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual({ ...res1 }, { ok: true, x: 320, y: 180 });
  assert.equal(env1.getRafCalls(), 0, 'hidden tab must never call requestAnimationFrame');
  assert.ok(
    !env1.scheduledDelays.includes(285) && !env1.scheduledDelays.includes(155),
    `hidden tab must not schedule glide fallback timers, got: ${JSON.stringify(env1.scheduledDelays)}`,
  );
  assert.ok(elapsedMs < 100, `hidden tab cursor positioning should resolve immediately, took ${elapsedMs}ms`);

  const host1 = env1.documentObj.getElementById('mcp-ge-ai-cursor-host');
  assert.ok(host1?.shadowRoot, 'Shadow DOM cursor host must still mount in hidden tab');
  const pointer1 = host1.shadowRoot.querySelector('.mcp-ai-pointer');
  const label1 = host1.shadowRoot.querySelector('.mcp-ai-label');
  const highlight1 = host1.shadowRoot.querySelector('.mcp-ai-highlight');
  assert.equal(pointer1?.style.transform, 'translate3d(320px, 180px, 0)');
  assert.equal(label1?.textContent, 'AI \u00b7 click');
  assert.equal(highlight1?.style.opacity, '1');
  assert.deepEqual({ ...(env1.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 320, y: 180 });

  // Case B: document.hidden === true (even if visibilityState is not 'hidden')
  const env2 = createIsolatedPageSandbox({
    visibilityState: 'visible',
    hidden: true,
    freezeRaf: true,
    freezeTimers: true,
  });
  const animate2 = env2.runSerializedSource<typeof animateAiCursorInPage>(viteAnimateFnSrc);

  const res2 = await animate2(710, 415, 'hover', null, 'fast', false);
  assert.deepEqual({ ...res2 }, { ok: true, x: 710, y: 415 });
  assert.equal(env2.getRafCalls(), 0, 'document.hidden === true must also skip requestAnimationFrame');
  const pointer2 = env2.documentObj.getElementById('mcp-ge-ai-cursor-host')?.shadowRoot?.querySelector('.mcp-ai-pointer');
  assert.equal(pointer2?.style.transform, 'translate3d(710px, 415px, 0)');
  assert.deepEqual({ ...(env2.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 710, y: 415 });
});

test('doInteract inline cursor animator & drag complete immediately (0ms, 0 rAF) in hidden background tabs', async () => {
  const env = createIsolatedPageSandbox({
    visibilityState: 'hidden',
    hidden: true,
    freezeRaf: true,
    freezeTimers: true,
  });
  const interact = env.runSerializedSource<typeof doInteract>(viteDoInteractFnSrc);

  const btn = new MockNode('BUTTON');
  btn.id = 'bg-btn';
  btn.textContent = 'Run Background';
  btn.setAttribute('data-mcp-idx', '0');
  btn.rect = { left: 100, top: 140, width: 120, height: 40 }; // center (160, 160)
  env.body.appendChild(btn);
  env.elementsByPoint.set('160,160', btn);

  const dst = new MockNode('DIV');
  dst.id = 'bg-dst';
  dst.setAttribute('data-mcp-idx', '1');
  dst.rect = { left: 400, top: 260, width: 80, height: 40 }; // center (440, 280)
  env.body.appendChild(dst);
  env.elementsByPoint.set('440,280', dst);

  const input = new MockInputElement('INPUT');
  input.id = 'bg-input';
  input.setAttribute('data-mcp-idx', '2');
  input.rect = { left: 80, top: 320, width: 200, height: 32 }; // center (180, 336)
  env.body.appendChild(input);

  // 1. Click in hidden tab with frozen rAF & timers
  const clickRes = await interact('click', 0, null, null, null, null, null, 'normal', null);
  assert.equal(clickRes.ok, true);
  assert.equal(clickRes.x, 160);
  assert.equal(clickRes.y, 160);
  assert.equal(env.getRafCalls(), 0, 'doInteract click in hidden tab must not invoke rAF');
  assert.ok(btn.dispatchedEvents.some(e => e.type === 'click'), 'click event must still dispatch in hidden tab');

  const pointer = env.documentObj.getElementById('mcp-ge-ai-cursor-host')?.shadowRoot?.querySelector('.mcp-ai-pointer');
  assert.equal(pointer?.style.transform, 'translate3d(160px, 160px, 0)');
  assert.deepEqual({ ...(env.windowObj.__mcpAiCursorPos as Record<string, unknown>) }, { x: 160, y: 160 });

  // 2. Fill in hidden tab with frozen rAF & timers
  const fillRes = await interact('fill', 2, null, 'bg-value', null, null, null, 'normal', null);
  assert.equal(fillRes.ok, true);
  assert.equal(input.value, 'bg-value');
  assert.equal(env.getRafCalls(), 0, 'doInteract fill in hidden tab must not invoke rAF');
  assert.equal(pointer?.style.transform, 'translate3d(180px, 336px, 0)');

  // 3. Drag in hidden tab with frozen rAF & timers (stepDelay must be 0 so it never stalls!)
  const dragRes = await interact('drag', 0, null, null, null, null, null, 'normal', { toIndex: 1 });
  assert.equal(dragRes.ok, true);
  assert.equal(dragRes.x, 440);
  assert.equal(dragRes.y, 280);
  assert.equal(env.getRafCalls(), 0, 'doInteract drag in hidden tab must not invoke rAF');
  assert.equal(pointer?.style.transform, 'translate3d(440px, 280px, 0)');
  assert.ok(dst.dispatchedEvents.some(e => e.type === 'mouseup'));
});
