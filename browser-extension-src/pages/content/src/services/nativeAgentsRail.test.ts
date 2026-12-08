import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, test } from 'node:test';
import {
  NATIVE_AGENTS_RAIL_HOST_ID,
  NATIVE_AGENT_DRAWER_HOST_ID,
  NativeAgentsRailController,
  SWARM_STORAGE_KEY,
  UI_LANGUAGE_STORAGE_KEY,
  extractCompactPreviewLine,
  findAgentsNavAnchor,
  formatAgentStatusMeta,
  formatCompactModelLabel,
  sortNativeAgents,
  type NativeAgentItem,
} from './nativeAgentsRail';
import { invalidateShadowRootCache } from '../utils/shadowDomTraversal';

const NODE_TYPES = {
  ELEMENT_NODE: 1,
  DOCUMENT_NODE: 9,
  DOCUMENT_FRAGMENT_NODE: 11,
} as const;

type ListenerFn = (event: any) => void;

class MockNode {
  readonly nodeType: number;
  parentNode: MockContainerNode | null = null;
  isConnected = true;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this as unknown as MockElement);
    if (idx === -1 || idx + 1 >= this.parentNode.children.length) return null;
    return this.parentNode.children[idx + 1] ?? null;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }
}

class MockContainerNode extends MockNode {
  readonly children: MockElement[] = [];

  get firstChild(): MockElement | null {
    return this.children[0] ?? null;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  appendChild<T extends MockNode>(child: T): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.isConnected = true;
    if (child instanceof MockElement) {
      this.children.push(child);
    }
    return child;
  }

  insertBefore<T extends MockNode>(newNode: T, refNode: MockNode | null): T {
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    newNode.parentNode = this;
    newNode.isConnected = true;
    if (newNode instanceof MockElement) {
      if (!refNode) {
        this.children.push(newNode);
      } else {
        const idx = this.children.indexOf(refNode as unknown as MockElement);
        if (idx === -1) {
          this.children.push(newNode);
        } else {
          this.children.splice(idx, 0, newNode);
        }
      }
    }
    return newNode;
  }

  removeChild<T extends MockNode>(child: T): T {
    if (child instanceof MockElement) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
      }
    }
    child.parentNode = null;
    child.isConnected = false;
    return child;
  }

  querySelectorAll(selector: string): MockElement[] {
    const parts = selector
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const results: MockElement[] = [];
    const walk = (container: MockContainerNode): void => {
      for (const child of container.children) {
        if (parts.some(p => child.matches(p))) {
          results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockShadowRoot extends MockContainerNode {
  readonly host: MockElement;

  constructor(host: MockElement) {
    super(NODE_TYPES.DOCUMENT_FRAGMENT_NODE);
    this.host = host;
  }
}

class MockElement extends MockContainerNode {
  readonly tagName: string;
  id: string;
  private _textContent = '';
  shadowRoot: MockShadowRoot | null = null;
  value = '';
  type = '';
  disabled = false;
  rows = 2;
  open = false;
  scrollTop = 0;
  scrollHeight = 120;
  clientHeight = 120;
  readonly style: Record<string, string> = {};
  private readonly classes: Set<string>;
  private readonly attrs: Record<string, string>;
  private readonly listeners = new Map<string, Set<ListenerFn>>();
  private customRect: { width: number; height: number } | null = null;
  readonly classList: { contains: (cls: string) => boolean; add: (cls: string) => void; remove: (cls: string) => void };

  constructor(
    tag: string,
    opts: {
      id?: string;
      classes?: string[];
      attrs?: Record<string, string>;
      text?: string;
      rect?: { width: number; height: number };
    } = {},
    parent: MockContainerNode | null = null,
  ) {
    super(NODE_TYPES.ELEMENT_NODE);
    this.tagName = tag.toUpperCase();
    this.id = opts.id ?? '';
    this.classes = new Set(opts.classes ?? []);
    this.attrs = { ...(opts.attrs ?? {}) };
    if (this.id) {
      this.attrs.id = this.id;
    }
    if (opts.text !== undefined) {
      this._textContent = opts.text;
    }
    if (opts.rect) {
      this.customRect = opts.rect;
    }
    this.classList = {
      contains: (cls: string) => this.classes.has(cls),
      add: (cls: string) => {
        this.classes.add(cls);
      },
      remove: (cls: string) => {
        this.classes.delete(cls);
      },
    };
    if (parent) {
      parent.appendChild(this);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map(c => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = String(val ?? '');
    // Setting textContent clears child nodes in real DOM
    while (this.children.length > 0) {
      this.removeChild(this.children[0]);
    }
  }

  override appendChild<T extends MockNode>(child: T): T {
    const out = super.appendChild(child);
    // Keep <select>.value synced to first <option> when unset
    if (this.tagName === 'SELECT' && !this.value && child instanceof MockElement && child.tagName === 'OPTION') {
      this.value = child.value;
    }
    return out;
  }

  setMockRect(rect: { width: number; height: number } | null): void {
    this.customRect = rect;
  }

  getBoundingClientRect(): { width: number; height: number; top: number; left: number; right: number; bottom: number } {
    const r = this.customRect ?? { width: 220, height: 36 };
    return { width: r.width, height: r.height, top: 0, left: 0, right: r.width, bottom: r.height };
  }

  attachShadow(): MockShadowRoot {
    const sr = new MockShadowRoot(this);
    this.shadowRoot = sr;
    return sr;
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getAttribute(name: string): string | null {
    return this.hasAttribute(name) ? this.attrs[name] : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === 'id') {
      this.id = value;
    } else if (name === 'class') {
      this.classes.clear();
      for (const token of value.split(/\s+/).filter(Boolean)) {
        this.classes.add(token);
      }
    }
  }

  addEventListener(type: string, fn: ListenerFn): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: ListenerFn): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: { type: string; preventDefault?: () => void; key?: string }): void {
    const set = this.listeners.get(event.type);
    if (!set) return;
    for (const fn of set) {
      fn(event);
    }
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', preventDefault: () => {} });
  }

  focus(): void {
    // no-op for unit tests
  }

  matches(selector: string): boolean {
    const s = selector.trim();
    if (!s || s === '*') return true;
    if (s.startsWith('#')) {
      return this.id === s.slice(1);
    }
    if (s.startsWith('.')) {
      return this.classes.has(s.slice(1));
    }
    const attrMatch = s.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
    if (attrMatch) {
      const [, tagPart, attrName, attrVal] = attrMatch;
      if (tagPart && this.tagName !== tagPart.toUpperCase()) return false;
      if (attrVal === undefined) return this.hasAttribute(attrName);
      return this.getAttribute(attrName) === attrVal;
    }
    return this.tagName === s.toUpperCase();
  }
}

class MockDocument extends MockContainerNode {
  readonly documentElement: MockElement;
  readonly head: MockElement;
  readonly body: MockElement;
  visibilityState: 'visible' | 'hidden' = 'visible';
  private readonly docListeners = new Map<string, Set<ListenerFn>>();

  constructor() {
    super(NODE_TYPES.DOCUMENT_NODE);
    this.documentElement = new MockElement('html', {}, this);
    this.head = new MockElement('head', {}, this.documentElement);
    this.body = new MockElement('body', {}, this.documentElement);
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag);
  }

  getElementById(id: string): MockElement | null {
    return this.querySelector(`#${id}`);
  }

  addEventListener(type: string, fn: ListenerFn): void {
    let set = this.docListeners.get(type);
    if (!set) {
      set = new Set();
      this.docListeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: ListenerFn): void {
    this.docListeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: { type: string; key?: string }): void {
    const set = this.docListeners.get(event.type);
    if (!set) return;
    for (const fn of set) {
      fn(event);
    }
  }

  listenerCount(type: string): number {
    return this.docListeners.get(type)?.size ?? 0;
  }
}

interface MockBrowserHarness {
  storageData: Record<string, unknown>;
  sentMessages: Array<Record<string, unknown>>;
  listeners: Set<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void>;
  setMessageHandler: (fn: (msg: Record<string, unknown>) => unknown) => void;
  emitStorageChange: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area?: string) => void;
  api: Record<string, unknown>;
}

function createMockBrowserHarness(): MockBrowserHarness {
  const storageData: Record<string, unknown> = {};
  const sentMessages: Array<Record<string, unknown>> = [];
  const listeners = new Set<
    (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
  >();
  let messageHandler: (msg: Record<string, unknown>) => unknown = () => ({ ok: true });

  const api = {
    runtime: {
      sendMessage: async (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        return await Promise.resolve(messageHandler(msg));
      },
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (Object.prototype.hasOwnProperty.call(storageData, k)) {
              out[k] = storageData[k];
            }
          }
          return out;
        },
      },
      onChanged: {
        addListener: (fn: any) => {
          listeners.add(fn);
        },
        removeListener: (fn: any) => {
          listeners.delete(fn);
        },
      },
    },
  };

  return {
    storageData,
    sentMessages,
    listeners,
    setMessageHandler: fn => {
      messageHandler = fn;
    },
    emitStorageChange: (changes, area = 'local') => {
      for (const [k, rec] of Object.entries(changes)) {
        storageData[k] = rec.newValue;
      }
      for (const fn of listeners) {
        fn(changes, area);
      }
    },
    api,
  };
}

const originalDocument = (globalThis as any).document;
const originalBrowser = (globalThis as any).browser;
const originalWindow = (globalThis as any).window;
const originalMutationObserver = (globalThis as any).MutationObserver;

let mockDoc: MockDocument;
let mockBrowser: MockBrowserHarness;
const activeControllers: NativeAgentsRailController[] = [];

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 15));
}

beforeEach(() => {
  while (activeControllers.length > 0) {
    activeControllers.pop()?.stop();
  }
  mockDoc = new MockDocument();
  mockBrowser = createMockBrowserHarness();
  (globalThis as any).document = mockDoc;
  (globalThis as any).browser = mockBrowser.api;
  (globalThis as any).window = {
    matchMedia: () => ({ matches: false }),
  };
  (globalThis as any).MutationObserver = undefined;
  invalidateShadowRootCache();
});

after(() => {
  while (activeControllers.length > 0) {
    activeControllers.pop()?.stop();
  }
  (globalThis as any).document = originalDocument;
  (globalThis as any).browser = originalBrowser;
  (globalThis as any).window = originalWindow;
  (globalThis as any).MutationObserver = originalMutationObserver;
  invalidateShadowRootCache();
});

// ---------------------------------------------------------------------------
// 1. formatAgentStatusMeta (EN & VI across all statuses)
// ---------------------------------------------------------------------------
test('formatAgentStatusMeta covers all core statuses in EN and VI', () => {
  const cases: Array<{
    status: string;
    enLabel: string;
    viLabel: string;
    pulse: boolean;
    color: string;
  }> = [
    { status: 'spawning', enLabel: 'Spawning', viLabel: 'Đang mở', pulse: true, color: '#3b82f6' },
    { status: 'working', enLabel: 'Working', viLabel: 'Đang chạy', pulse: true, color: '#22c55e' },
    { status: 'waiting', enLabel: 'Waiting', viLabel: 'Chờ phản hồi', pulse: false, color: '#38bdf8' },
    { status: 'auth_required', enLabel: 'Sign-in needed', viLabel: 'Cần chọn TK', pulse: true, color: '#f59e0b' },
    { status: 'done', enLabel: 'Done', viLabel: 'Hoàn tất', pulse: false, color: '#10b981' },
    { status: 'error', enLabel: 'Error', viLabel: 'Lỗi', pulse: false, color: '#ef4444' },
    { status: 'closed', enLabel: 'Closed', viLabel: 'Đã đóng', pulse: false, color: '#94a3b8' },
  ];

  for (const c of cases) {
    const en = formatAgentStatusMeta(c.status, 'en');
    const vi = formatAgentStatusMeta(c.status, 'vi');
    assert.equal(en.label, c.enLabel, `EN label mismatch for ${c.status}`);
    assert.equal(vi.label, c.viLabel, `VI label mismatch for ${c.status}`);
    assert.equal(en.pulse, c.pulse, `pulse mismatch for ${c.status}`);
    assert.equal(vi.pulse, c.pulse, `VI pulse mismatch for ${c.status}`);
    assert.equal(en.color, c.color, `color mismatch for ${c.status}`);
    assert.equal(vi.color, c.color, `VI color mismatch for ${c.status}`);
  }

  // Case-insensitive + CLI aliases + unknown fallback
  assert.equal(formatAgentStatusMeta('RUNNING', 'en').label, 'Working');
  assert.equal(formatAgentStatusMeta('queued', 'vi').label, 'Đang chờ');
  assert.equal(formatAgentStatusMeta('completed', 'en').label, 'Done');
  assert.equal(formatAgentStatusMeta('failed', 'en').label, 'Error');
  assert.equal(formatAgentStatusMeta('cancelled', 'vi').label, 'Đã đóng');
  assert.equal(formatAgentStatusMeta('', 'en').label, 'Unknown');
  assert.equal(formatAgentStatusMeta('', 'vi').label, 'Không rõ');
});

// ---------------------------------------------------------------------------
// 2. extractCompactPreviewLine precedence & truncation safety
// ---------------------------------------------------------------------------
test('extractCompactPreviewLine enforces precedence, meaningful line selection, and safe truncation', () => {
  // 1) currentActivity wins over everything else
  assert.equal(
    extractCompactPreviewLine({
      currentActivity: '  Running tool read_file\nnow  ',
      livePreview: 'Earlier output line',
      lastReportSnippet: 'Final report',
      brief: 'Original brief',
    }),
    'Running tool read_file now',
  );

  // 2) livePreview takes the LAST meaningful line, skipping code fences & horizontal rules
  assert.equal(
    extractCompactPreviewLine({
      currentActivity: '   ',
      livePreview: [
        '# Analysis',
        'Step 1: inspected auth flow',
        '```ts',
        'const cid = resolveCid(url);',
        '```',
        '---',
        '   ',
      ].join('\n'),
      lastReportSnippet: 'Final report',
      brief: 'Brief fallback',
    }),
    'const cid = resolveCid(url);',
  );

  // 3) lastReportSnippet used when currentActivity and livePreview are absent
  assert.equal(
    extractCompactPreviewLine({
      lastReportSnippet: '---\n- Fixed multi-account auth redirect\nDetails follow',
      brief: 'Brief fallback',
    }),
    'Fixed multi-account auth redirect',
  );

  // 4) lastError used when no activity/preview/report
  assert.equal(
    extractCompactPreviewLine({
      lastError: 'Account sign-in required on auth.business.gemini.google',
      brief: 'Brief fallback',
    }),
    'Account sign-in required on auth.business.gemini.google',
  );

  // 5) brief fallback when nothing else exists
  assert.equal(
    extractCompactPreviewLine({
      brief: '## Audit all endpoints\nCheck latency and auth',
    }),
    'Audit all endpoints',
  );

  // 6) empty / invalid input safety
  assert.equal(extractCompactPreviewLine({}), '');
  assert.equal(extractCompactPreviewLine(null as unknown as Partial<NativeAgentItem>), '');

  // 7) truncation safety (<= 96 chars, ellipsis, control chars stripped, no broken surrogates)
  const veryLong = `${'A'.repeat(120)}\u0007\t\nend`;
  const truncated = extractCompactPreviewLine({ currentActivity: veryLong });
  assert.ok(truncated.length <= 96, `Expected <= 96 chars, got ${truncated.length}`);
  assert.ok(truncated.endsWith('…'));
  assert.ok(!/[\u0000-\u001f\u007f]/.test(truncated));

  // Emoji surrogate boundary near limit (95 'x' + 1 astral emoji = 97 UTF-16 units)
  const emojiBoundary = `${'x'.repeat(94)}🚀tail`;
  const emojiOut = extractCompactPreviewLine({ currentActivity: emojiBoundary });
  assert.ok(emojiOut.length <= 96);
  const lastCodeBeforeEllipsis = emojiOut.charCodeAt(emojiOut.length - 2);
  assert.ok(
    !(lastCodeBeforeEllipsis >= 0xd800 && lastCodeBeforeEllipsis <= 0xdbff),
    'Must not split a UTF-16 surrogate pair before ellipsis',
  );
});

test('formatCompactModelLabel & sortNativeAgents order active and auth_required first', () => {
  assert.equal(formatCompactModelLabel('Gemini 2.5 Pro', 'chat'), '2.5 Pro');
  assert.equal(formatCompactModelLabel('Gemini 2.5 Flash', 'chat'), 'Flash');
  assert.equal(formatCompactModelLabel('Thinking', 'chat'), 'Thinking');
  assert.equal(formatCompactModelLabel('claude', 'cli'), 'claude');
  assert.equal(formatCompactModelLabel('codex', 'cli'), 'codex');
  assert.equal(formatCompactModelLabel(undefined, 'chat'), 'Auto');

  const sorted = sortNativeAgents([
    { id: 'chat:closed-1', kind: 'chat', name: 'closed-1', status: 'closed', updatedAt: 500 },
    { id: 'chat:done-1', kind: 'chat', name: 'done-1', status: 'done', updatedAt: 400 },
    { id: 'chat:work-1', kind: 'chat', name: 'work-1', status: 'working', updatedAt: 200 },
    { id: 'chat:auth-1', kind: 'chat', name: 'auth-1', status: 'auth_required', updatedAt: 100 },
    { id: 'cli:run-1', kind: 'cli', name: 'run-1', status: 'running', updatedAt: 300 },
  ]);
  assert.deepEqual(
    sorted.map(x => x.name),
    ['auth-1', 'run-1', 'work-1', 'done-1', 'closed-1'],
  );
});

// ---------------------------------------------------------------------------
// 3. ShadowRoot mounting, Live Chat Drawer, auth_required, mcp:swarm-post,
//    mcp:swarm-open-chat, fallback dock, and clean stop() teardown
// ---------------------------------------------------------------------------
test('mounts under business ShadowRoot Agents nav anchor, opens Live Chat Drawer, handles auth_required + follow-up + Open Chat + stop()', async () => {
  // Build mock `business.gemini.google` Lit Shadow DOM left navigation sidebar
  const appShell = new MockElement('ucs-standalone-app', {}, mockDoc.body);
  const appShadow = appShell.attachShadow();
  const navPanel = new MockElement('ucs-nav-panel', {}, appShadow);
  const navShadow = navPanel.attachShadow();
  const navEl = new MockElement('nav', { attrs: { role: 'navigation' } }, navShadow);
  const chatNavItem = new MockElement('a', { attrs: { href: '/home/cid/abc' }, text: 'New chat' }, navEl);
  const agentsNavItem = new MockElement('a', { attrs: { href: '/home/cid/abc/agents' }, text: 'Agents' }, navEl);
  const recentHeader = new MockElement('div', { text: 'Recent' }, navEl);

  const workersState: Array<Record<string, unknown>> = [
    {
      name: 'research-1',
      role: 'analyst',
      brief: 'Compare auth query parameter behavior across accounts',
      selectedModel: 'Gemini 2.5 Pro',
      status: 'working',
      currentActivity: 'Inspecting redirect headers',
      livePreview: 'Line 1\nChecked csesidx & authuser preservation successfully.',
      chatUrl: 'https://business.gemini.google/home/cid/abc/r/session/123',
      createdAt: Date.now() - 45_000,
      updatedAt: Date.now(),
    },
    {
      name: 'signer-2',
      role: 'worker',
      brief: 'Run parallel audit',
      requestedModel: 'Gemini 2.5 Flash',
      status: 'auth_required',
      currentActivity: 'Waiting for Google account selection',
      lastError: 'Account sign-in / chooser required on auth.business.gemini.google.',
      createdAt: Date.now() - 12_000,
      updatedAt: Date.now(),
    },
  ];

  const cliRunsState: Array<Record<string, unknown>> = [
    {
      runId: 'cli-run-7',
      name: 'codex-audit',
      role: 'reviewer',
      engine: 'codex',
      status: 'running',
      brief: 'Verify edge cases',
      worktreeBranch: 'swarm/codex-audit',
      startedAt: Date.now() - 30_000,
    },
  ];

  mockBrowser.setMessageHandler(msg => {
    if (msg.type === 'mcp:get-swarm-dashboard-state') {
      return { ok: true, maxWorkers: 8, windowMode: 'background-pool', workers: workersState, messages: [] };
    }
    if (msg.type === 'mcp:swarm-hub-agents') {
      return { ok: true, runs: cliRunsState, running: 1, queued: 0 };
    }
    if (msg.type === 'mcp:swarm-hub-logs') {
      return { ok: true, output: '[codex] 12/12 assertions passed\n', status: 'running' };
    }
    if (msg.type === 'mcp:swarm-post') {
      return { ok: true, delivered: true };
    }
    if (msg.type === 'mcp:swarm-open-chat') {
      return { ok: true };
    }
    if (msg.type === 'mcp:swarm-close-worker') {
      return { ok: true };
    }
    if (msg.type === 'mcp:swarm-hub-cancel') {
      return { ok: true };
    }
    if (msg.type === 'mcp:swarm-spawn-tabs') {
      return { ok: true, spawned: 2 };
    }
    return { ok: true };
  });

  const controller = new NativeAgentsRailController();
  activeControllers.push(controller);
  controller.start('business');
  await flushMicrotasks();

  // Verify anchor discovery & exact Lit-safe sibling placement right after Agents
  assert.equal(findAgentsNavAnchor('business', mockDoc as unknown as ParentNode, true), agentsNavItem);
  assert.equal(navEl.children[0], chatNavItem);
  assert.equal(navEl.children[1], agentsNavItem);
  const railHost = navEl.children[2];
  assert.ok(railHost, 'Expected rail host mounted right after Agents');
  assert.equal(railHost.id, NATIVE_AGENTS_RAIL_HOST_ID);
  assert.equal(railHost.getAttribute('data-mcp-mount-mode'), 'inline');
  assert.equal(navEl.children[3], recentHeader, 'Original Google sibling nodes must remain intact');
  assert.ok(railHost.shadowRoot, 'Rail host must use an isolated open ShadowRoot');

  // Verify combined list renders 3 rows sorted active/auth_required first
  const rows = railHost.shadowRoot.querySelectorAll('.agent-row');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].getAttribute('data-agent-id'), 'chat:signer-2');
  assert.equal(rows[1].getAttribute('data-agent-id'), 'chat:research-1');
  assert.equal(rows[2].getAttribute('data-agent-id'), 'cli:cli-run-7');

  // Click working chat row -> opens Live Chat Drawer
  rows[1].click();
  await flushMicrotasks();

  const drawerHost = mockDoc.getElementById(NATIVE_AGENT_DRAWER_HOST_ID);
  assert.ok(drawerHost && drawerHost.shadowRoot, 'Drawer host with open ShadowRoot should mount on click');
  const streamPre = drawerHost.shadowRoot.querySelector('[data-role="live-stream"]');
  assert.ok(streamPre);
  assert.ok(streamPre.textContent.includes('Checked csesidx & authuser preservation successfully.'));

  // Test Open Chat button -> sends mcp:swarm-open-chat
  const openChatBtn = drawerHost.shadowRoot.querySelector('[data-action="open-chat"]');
  assert.ok(openChatBtn);
  openChatBtn.click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-open-chat' && m.name === 'research-1'),
    'Open Chat must send mcp:swarm-open-chat with worker name',
  );

  // Test quick follow-up form -> sends mcp:swarm-post with { target, message }
  const followupInput = drawerHost.shadowRoot.querySelector('[data-role="followup-input"]');
  const followupForm = drawerHost.shadowRoot.querySelector('.followup-form');
  assert.ok(followupInput && followupForm);
  followupInput.value = 'Also check login_hint param';
  followupForm.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(
      m => m.type === 'mcp:swarm-post' && m.target === 'research-1' && m.message === 'Also check login_hint param',
    ),
    'Follow-up form must send mcp:swarm-post',
  );
  assert.equal(followupInput.value, '', 'Follow-up input should clear after successful delivery');

  // Switch to auth_required agent -> renders amber callout & Focus to Sign In button
  rows[0].click();
  await flushMicrotasks();
  const authCallout = drawerHost.shadowRoot.querySelector('[data-callout="auth-required"]');
  assert.ok(authCallout);
  assert.ok(authCallout.classList.contains('is-visible'), 'auth_required callout must be visible');
  assert.ok(authCallout.textContent.includes('auth.business.gemini.google'));

  const focusSignInBtn = drawerHost.shadowRoot.querySelector('[data-action="focus-sign-in"]');
  assert.ok(focusSignInBtn);
  focusSignInBtn.click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-open-chat' && m.name === 'signer-2'),
    'Focus to Sign In must send mcp:swarm-open-chat for auth_required worker',
  );

  // Switch to CLI agent -> fetches mcp:swarm-hub-logs and renders log output
  rows[2].click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-hub-logs' && m.runId === 'cli-run-7'),
    'CLI agent inspection must fetch mcp:swarm-hub-logs',
  );
  assert.ok(streamPre.textContent.includes('12/12 assertions passed'));

  // Test storage.onChanged language sync (EN -> VI)
  mockBrowser.emitStorageChange({ [UI_LANGUAGE_STORAGE_KEY]: { oldValue: 'en', newValue: 'vi' } });
  const titleEl = railHost.shadowRoot.querySelector('.rail-title');
  assert.equal(titleEl?.textContent, 'Tác vụ Agents');

  // Test storage.onChanged livePreview instant update on chat agent
  controller.openDrawer('research-1');
  mockBrowser.emitStorageChange({
    [SWARM_STORAGE_KEY]: {
      newValue: {
        workers: {
          'research-1': {
            ...workersState[0],
            livePreview: 'Instant streamed token update via storage.onChanged!',
          },
        },
      },
    },
  });
  assert.equal(streamPre.textContent, 'Instant streamed token update via storage.onChanged!');

  // Escape key closes drawer cleanly
  mockDoc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(mockDoc.getElementById(NATIVE_AGENT_DRAWER_HOST_ID), null);

  // Test inline spawn popover sends mcp:swarm-spawn-tabs
  const spawnToggleBtn = railHost.shadowRoot.querySelector('[data-action="toggle-spawn"]');
  const spawnTextarea = railHost.shadowRoot.querySelector('[data-role="spawn-brief"]');
  const spawnCount = railHost.shadowRoot.querySelector('[data-role="spawn-count"]');
  const spawnModel = railHost.shadowRoot.querySelector('[data-role="spawn-model"]');
  const spawnSubmit = railHost.shadowRoot.querySelector('[data-action="spawn-submit"]');
  assert.ok(spawnToggleBtn && spawnTextarea && spawnCount && spawnModel && spawnSubmit);
  spawnToggleBtn.click();
  spawnTextarea.value = 'Audit SQL queries';
  spawnCount.value = '2';
  spawnModel.value = 'Gemini 2.5 Pro';
  spawnSubmit.click();
  await flushMicrotasks();
  const spawnMsg = mockBrowser.sentMessages.find(m => m.type === 'mcp:swarm-spawn-tabs');
  assert.ok(spawnMsg, 'Inline spawn must dispatch mcp:swarm-spawn-tabs');
  assert.equal((spawnMsg.workers as unknown[]).length, 2);
  assert.equal(spawnMsg.model, 'Gemini 2.5 Pro');
  assert.equal(spawnMsg.targetSite, 'business');

  // Test Stop button on chat agent and CLI agent in Live Chat Drawer
  controller.openDrawer('chat:research-1');
  const drawerAfterReopen = mockDoc.getElementById(NATIVE_AGENT_DRAWER_HOST_ID);
  assert.ok(drawerAfterReopen?.shadowRoot);
  const stopBtn = drawerAfterReopen.shadowRoot.querySelector('[data-action="stop-agent"]');
  assert.ok(stopBtn);
  stopBtn.click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-close-worker' && m.name === 'research-1'),
    'Stop on chat agent must send mcp:swarm-close-worker',
  );

  controller.openDrawer('cli:cli-run-7');
  stopBtn.click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-hub-cancel' && m.runId === 'cli-run-7'),
    'Stop on CLI agent must send mcp:swarm-hub-cancel',
  );

  // Test Stop All button in header dispatches both browser stop-all and CLI cancel-all
  const stopAllBtn = railHost.shadowRoot.querySelector('[data-action="stop-all"]');
  assert.ok(stopAllBtn);
  stopAllBtn.click();
  await flushMicrotasks();
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-stop-all'),
    'Stop All must send mcp:swarm-stop-all',
  );
  assert.ok(
    mockBrowser.sentMessages.some(m => m.type === 'mcp:swarm-hub-cancel' && m.all === true),
    'Stop All must send mcp:swarm-hub-cancel with all: true when CLI runs are active',
  );

  // Clean stop() teardown removes both hosts & detaches listeners
  controller.stop();
  assert.equal(navEl.querySelector(`#${NATIVE_AGENTS_RAIL_HOST_ID}`), null);
  assert.equal(mockDoc.getElementById(NATIVE_AGENTS_RAIL_HOST_ID), null);
  assert.equal(mockDoc.getElementById(NATIVE_AGENT_DRAWER_HOST_ID), null);
  assert.equal(mockBrowser.listeners.size, 0, 'storage.onChanged listener must be detached on stop()');
  assert.equal(mockDoc.listenerCount('visibilitychange'), 0, 'visibilitychange listener must be detached on stop()');
  assert.equal(mockDoc.listenerCount('keydown'), 0, 'keydown listener must be detached on stop()');
});

test('falls back to bottom-left compact dock when left sidebar is collapsed and moves back when Agents reappears', async () => {
  mockBrowser.setMessageHandler(msg => {
    if (msg.type === 'mcp:get-swarm-dashboard-state') {
      return {
        ok: true,
        maxWorkers: 8,
        workers: [
          { name: 'bg-1', role: 'worker', status: 'working', currentActivity: 'Running tests' },
          { name: 'bg-2', role: 'worker', status: 'spawning', currentActivity: 'Opening tab' },
        ],
      };
    }
    return { ok: false };
  });

  // Start with a collapsed narrow icon-only sidebar (width < 96px)
  const sidenav = new MockElement('nav', { attrs: { role: 'navigation' } }, mockDoc.body);
  const gemsLink = new MockElement(
    'a',
    { attrs: { href: '/gems' }, text: 'Explore Gems', rect: { width: 56, height: 36 } },
    sidenav,
  );

  const controller = new NativeAgentsRailController();
  activeControllers.push(controller);
  controller.start('gemini');
  await flushMicrotasks();

  const dockedHost = mockDoc.getElementById(NATIVE_AGENTS_RAIL_HOST_ID);
  assert.ok(dockedHost && dockedHost.shadowRoot, 'Should mount docked fallback pill when >= 1 active agent');
  assert.equal(dockedHost.getAttribute('data-mcp-mount-mode'), 'docked');
  const dockPill = dockedHost.shadowRoot.querySelector('[data-action="toggle-dock"]');
  assert.ok(dockPill);
  assert.ok(dockPill.textContent.includes('2 agents running'));

  // Now expand the sidenav so Explore Gems has normal full width and reconcile
  gemsLink.setMockRect({ width: 220, height: 36 });
  controller.start('gemini');
  await flushMicrotasks();

  assert.equal(sidenav.children[0], gemsLink);
  assert.equal(sidenav.children[1], dockedHost, 'Host should move cleanly inline right after Explore Gems');
  assert.equal(dockedHost.getAttribute('data-mcp-mount-mode'), 'inline');

  controller.stop();
});

// ---------------------------------------------------------------------------
// 4. Static security & cross-browser hygiene checks on nativeAgentsRail.ts
// ---------------------------------------------------------------------------
test('nativeAgentsRail.ts contains zero unsafe HTML sinks and zero bare vendor namespace globals', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const sourcePath = path.join(testDir, 'nativeAgentsRail.ts');
  const source = fs.readFileSync(sourcePath, 'utf8');

  const unsafeHtmlPattern = new RegExp(`\\.(?:inner|outer)HTML\\s*=|insertAdjacentHTML|document\\.write`, 'i');
  assert.equal(unsafeHtmlPattern.test(source), false, 'nativeAgentsRail.ts must never use unsafe HTML sinks');

  // Allow globalThis fallback only; disallow any bare browser vendor namespace access
  const bareBrowserVendorPattern = new RegExp(`(?<!as any\\)\\.|globalThis\\.)\\bchr` + `ome\\.`, 'g');
  const matches = source.match(bareBrowserVendorPattern) ?? [];
  assert.equal(matches.length, 0, `Found bare vendor namespace references: ${matches.join(', ')}`);
});
