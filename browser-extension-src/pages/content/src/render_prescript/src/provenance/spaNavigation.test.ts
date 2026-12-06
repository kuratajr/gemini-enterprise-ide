// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/provenance/spaNavigation.test.ts
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

type Listener = (event?: any) => void;

class MockNode {
  parentElement: MockElement | null = null;
}

class MockElement extends MockNode {
  readonly children: MockElement[] = [];
  readonly tagName: string;
  textContent: string;

  constructor(
    private readonly tag: string,
    private readonly attrs: Record<string, string> = {},
    parent: MockElement | null = null,
    textContent = '',
  ) {
    super();
    this.tagName = tag.toUpperCase();
    this.textContent = textContent;
    this.parentElement = parent;
    if (parent) {
      parent.children.push(this);
    }
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getAttribute(name: string): string | null {
    return this.hasAttribute(name) ? this.attrs[name] : null;
  }

  contains(other: MockNode | null): boolean {
    let cur: MockNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  private matchesSingleSelector(token: string): boolean {
    const t = token.trim().toLowerCase();
    if (!t) return false;
    const tagAttrMatch = /^([a-z0-9-]+)\[([a-z0-9-]+)\]$/.exec(t);
    if (tagAttrMatch) {
      const [, tagName, attr] = tagAttrMatch;
      return this.tag.toLowerCase() === tagName && this.hasAttribute(attr);
    }
    if (t === this.tag.toLowerCase()) return true;
    const eqMatch = /^\[([a-z0-9-]+)=([^\]]+)\]$/.exec(t);
    if (eqMatch) {
      const [, attr, val] = eqMatch;
      return (this.attrs[attr] || '').toLowerCase() === val.replace(/^["']|["']$/g, '');
    }
    const containsMatch = /^\[([a-z0-9-]+)\*=([^\]]+)\]$/.exec(t);
    if (containsMatch) {
      const [, attr, val] = containsMatch;
      return (this.attrs[attr] || '').toLowerCase().includes(val.replace(/^["']|["']$/g, ''));
    }
    const presenceMatch = /^\[([a-z0-9-]+)\]$/.exec(t);
    if (presenceMatch) {
      return this.hasAttribute(presenceMatch[1]);
    }
    return false;
  }

  querySelectorAll(selector: string): MockElement[] {
    const tokens = selector.split(',').map(s => s.trim());
    const found: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (tokens.some(token => child.matchesSingleSelector(token))) {
          found.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  closest(selector: string): MockElement | null {
    const tokens = selector.split(',').map(s => s.trim());
    let cur: MockElement | null = this;
    while (cur) {
      if (tokens.some(token => cur!.matchesSingleSelector(token))) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
}

const captureListeners = new Map<string, Listener[]>();
const bubbleListeners = new Map<string, Listener[]>();
const navListeners = new Map<string, Listener[]>();

const mockLocation = {
  origin: 'https://gemini.google.com',
  pathname: '/app',
  search: '',
};

const mockHistory = {
  pushState(_data: unknown, _unused: string, url?: string | URL | null) {
    if (url != null) {
      const parsed = new URL(String(url), mockLocation.origin);
      mockLocation.pathname = parsed.pathname;
      mockLocation.search = parsed.search;
    }
  },
  replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
    if (url != null) {
      const parsed = new URL(String(url), mockLocation.origin);
      mockLocation.pathname = parsed.pathname;
      mockLocation.search = parsed.search;
    }
  },
};

const mockWindow = {
  history: mockHistory,
  navigation: {
    addEventListener(type: string, fn: Listener) {
      const list = navListeners.get(type) ?? [];
      list.push(fn);
      navListeners.set(type, list);
    },
  },
  addEventListener(type: string, fn: Listener, capture?: boolean | AddEventListenerOptions) {
    const isCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
    const bucket = isCapture ? captureListeners : bubbleListeners;
    const list = bucket.get(type) ?? [];
    list.push(fn);
    bucket.set(type, list);
  },
  setInterval() {
    // Avoid keeping the Node test runner alive with a 150ms polling interval.
    return 0;
  },
};

Object.assign(globalThis, {
  Node: MockNode,
  Element: MockElement,
  location: mockLocation,
  document: { documentElement: null, body: null },
  window: mockWindow,
});

import {
  ensureSpaNavigationTracking,
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasUserInitiatedRouteChange,
} from './spaNavigation';

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const waitMacrotask = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const fireWindowClickCapture = (target: MockElement): void => {
  for (const fn of captureListeners.get('click') ?? []) {
    fn({ target, isTrusted: true, eventPhase: 1 });
  }
};

const fireWindowClickBubble = (target: MockElement): void => {
  for (const fn of bubbleListeners.get('click') ?? []) {
    fn({ target, isTrusted: true, eventPhase: 3 });
  }
};

const fireCurrentEntryChange = (): void => {
  for (const fn of navListeners.get('currententrychange') ?? []) {
    fn({});
  }
};

ensureSpaNavigationTracking();

beforeEach(() => {
  mockLocation.pathname = '/app';
  mockLocation.search = '';
  resetSpaNavigationForTests();
});

test('trusted click microtask checkpoint before target handler preserves click state for Main World pushState', async () => {
  const button = new MockElement('button');
  const events: string[] = [];
  const unsubscribe = registerSpaRouteListener(kind => events.push(kind));

  try {
    // 1. Capture phase runs on window.
    fireWindowClickCapture(button);
    // 2. Trusted browser clicks run a microtask checkpoint before invoking target handler.
    await flushMicrotasks();
    // 3. Target handler in Main World updates URL (bypassing Isolated World history wrapper)
    //    and triggers Navigation API currententrychange.
    mockLocation.pathname = '/app/existing-trusted-1';
    fireCurrentEntryChange();

    assert.equal(
      wasUserInitiatedRouteChange('/app', '/app/existing-trusted-1'),
      true,
      'Main World pushState after capture microtask checkpoint must still be attributed to user click',
    );

    // 4. Bubble phase completes.
    fireWindowClickBubble(button);
    assert.equal(wasUserInitiatedRouteChange('/app', '/app/existing-trusted-1'), true);
    assert.ok(events.includes('check'));
  } finally {
    unsubscribe();
  }
});

test('trusted click with stopPropagation attributes Main World route change via macrotask fallback', async () => {
  const button = new MockElement('button');
  const events: string[] = [];
  const unsubscribe = registerSpaRouteListener(kind => events.push(kind));

  try {
    fireWindowClickCapture(button);
    await flushMicrotasks();

    // Target handler calls stopPropagation() and changes path in Main World without bubbling.
    mockLocation.pathname = '/app/existing-trusted-stop-2';
    await waitMacrotask();

    assert.equal(
      wasUserInitiatedRouteChange('/app', '/app/existing-trusted-stop-2'),
      true,
      'stopPropagation route change must be attributed by macrotask finalizeClickState',
    );
    assert.ok(events.includes('check'));
  } finally {
    unsubscribe();
  }
});

test('non-nav stopPropagation button click cleans up click state before later platform pushState', async () => {
  const button = new MockElement('button');

  fireWindowClickCapture(button);
  await flushMicrotasks();
  // Button does not navigate and calls stopPropagation(); wait for macrotask cleanup.
  await waitMacrotask();

  // Later platform allocates formal first-turn ID.
  mockLocation.pathname = '/app/formal-assigned-3';
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-assigned-3'),
    false,
    'Unrelated non-nav button click must not taint subsequent platform ID migration',
  );
});

test('noteSubmissionGesture cancels pending macrotask click state', async () => {
  const button = new MockElement('button');

  fireWindowClickCapture(button);
  noteSubmissionGesture();
  mockLocation.pathname = '/app/formal-assigned-4';
  await waitMacrotask();

  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-assigned-4'),
    false,
    'Explicit submission gesture must clear pending click attribution',
  );
});

test('sidebar toggle button inside nav/aside does not taint platform migration or same-path checks', async () => {
  const nav = new MockElement('nav');
  const toggleBtn = new MockElement(
    'button',
    { 'aria-expanded': 'false', 'aria-label': 'Main menu' },
    nav,
  );

  fireWindowClickCapture(toggleBtn);
  fireWindowClickBubble(toggleBtn);
  await waitMacrotask();

  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app'),
    false,
    'Same-path check after sidebar toggle must return false',
  );
  mockLocation.pathname = '/app/formal-after-sidebar-toggle';
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-after-sidebar-toggle'),
    false,
    'Sidebar toggle click without route change must not taint subsequent platform ID migration',
  );
});

test('same-path check returns false even after explicit history item click without URL change, while actual route switch returns true', async () => {
  mockLocation.pathname = '/app/current-1';
  const aside = new MockElement('aside');
  const item = new MockElement('button', { role: 'listitem', 'data-test-id': 'conversation-1' }, aside);

  fireWindowClickCapture(item);
  fireWindowClickBubble(item);

  assert.equal(
    wasUserInitiatedRouteChange('/app/current-1', '/app/current-1'),
    false,
    'Same-path check must always return false when URL has not changed',
  );

  mockLocation.pathname = '/app/history-target-2';
  assert.equal(
    wasUserInitiatedRouteChange('/app/current-1', '/app/history-target-2'),
    true,
    'Explicit history listitem click followed by actual route switch must return true',
  );
});

test('sidebar toggle with stopPropagation does not attribute same-turn microtask platform pushState as user navigation', async () => {
  const aside = new MockElement('aside');
  const toggleBtn = new MockElement(
    'button',
    { 'aria-label': 'Expand sidebar' },
    aside,
  );

  fireWindowClickCapture(toggleBtn);
  // Target handler calls stopPropagation() (no bubble), while platform allocates formal ID in a microtask.
  await Promise.resolve();
  mockHistory.pushState({}, '', '/app/formal-sidebar-microtask-1');

  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-sidebar-microtask-1'),
    false,
    'Same-turn microtask platform pushState during sidebar toggle stopPropagation must not be attributed to user navigation',
  );

  await waitMacrotask();
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-sidebar-microtask-1'),
    false,
    'Macrotask finalization after sidebar toggle stopPropagation must not taint platform ID migration',
  );
});

test('history conversation buttons with toggle-like title, side-nav testid, or aria-pressed/controls still count as user navigation', async () => {
  const aside = new MockElement('aside');
  const cases: Array<{ label: string; target: MockElement; toPath: string }> = [
    {
      label: 'listitem button whose aria-label matches sidebar toggle text',
      target: new MockElement('button', { role: 'listitem', 'data-test-id': 'conversation-1', 'aria-label': 'Expand sidebar' }, aside),
      toPath: '/app/history-toggle-title-1',
    },
    {
      label: 'button with side-nav-conversation data-test-id',
      target: new MockElement('button', { 'data-test-id': 'side-nav-conversation-2' }, aside),
      toPath: '/app/history-sidenav-testid-2',
    },
    {
      label: 'listitem button with aria-pressed and aria-controls pointing to chat-panel',
      target: new MockElement('button', { role: 'listitem', 'data-test-id': 'conversation-3', 'aria-pressed': 'false', 'aria-controls': 'chat-panel' }, aside),
      toPath: '/app/history-aria-pressed-3',
    },
    {
      label: 'listitem button whose own conversation title/aria-label is More options',
      target: new MockElement('button', { role: 'listitem', 'data-test-id': 'conversation-more-options', 'aria-label': 'More options' }, aside),
      toPath: '/app/history-more-options-title-5',
    },
    {
      label: 'plain history button whose title discusses sidebar toggle',
      target: new MockElement('button', { title: '修复侧栏开关问题' }, aside),
      toPath: '/app/history-plain-title-4',
    },
  ];

  for (const c of cases) {
    mockLocation.pathname = '/app';
    resetSpaNavigationForTests();
    fireWindowClickCapture(c.target);
    mockHistory.pushState({}, '', c.toPath);
    fireWindowClickBubble(c.target);
    assert.equal(
      wasUserInitiatedRouteChange('/app', c.toPath),
      true,
      `Expected user navigation for ${c.label}`,
    );
  }
});

test('more-options popup button inside a conversation listitem remains a UI toggle and does not taint platform migration', async () => {
  const listitem = new MockElement('div', { role: 'listitem', 'data-test-id': 'conversation-row-1' });
  const moreBtn = new MockElement('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'More options', 'data-test-id': 'actions-menu-button' }, listitem);

  fireWindowClickCapture(moreBtn);
  await Promise.resolve();
  mockHistory.pushState({}, '', '/app/formal-during-more-options-1');

  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-more-options-1'),
    false,
    'More-options menu button inside a history row must remain a UI toggle',
  );
  await waitMacrotask();
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-more-options-1'),
    false,
  );
});

test('nested button inside conversation listitem with toggle-like title still counts as user navigation, while collapse toggle inside conversations-list container stays UI toggle', async () => {
  const row = new MockElement('div', { role: 'listitem', 'data-test-id': 'conversation-row-2' });
  const nestedBtn = new MockElement('button', { 'aria-label': 'Expand sidebar' }, row);

  fireWindowClickCapture(nestedBtn);
  mockHistory.pushState({}, '', '/app/history-nested-toggle-title-1');
  fireWindowClickBubble(nestedBtn);
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/history-nested-toggle-title-1'),
    true,
    'Nested button inside a conversation listitem must count as user navigation',
  );

  mockLocation.pathname = '/app';
  resetSpaNavigationForTests();
  const listContainer = new MockElement('div', { 'data-test-id': 'conversations-list' });
  const collapseBtn = new MockElement('button', { 'aria-label': '展开侧栏' }, listContainer);

  fireWindowClickCapture(collapseBtn);
  await Promise.resolve();
  mockHistory.pushState({}, '', '/app/formal-during-zh-sidebar-toggle-1');
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-zh-sidebar-toggle-1'),
    false,
    'Chinese sidebar toggle inside conversations-list container must not taint platform migration',
  );
  await waitMacrotask();
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-zh-sidebar-toggle-1'),
    false,
  );
});

test('inline Options menu button without aria-haspopup inside a conversation listitem stays a UI toggle and does not cancel platform migration', async () => {
  const row = new MockElement('div', { role: 'listitem', 'data-test-id': 'conversation-row-3' });
  const optionsBtn = new MockElement('button', { 'aria-label': 'Options' }, row);

  fireWindowClickCapture(optionsBtn);
  await Promise.resolve();
  mockHistory.pushState({}, '', '/app/formal-during-inline-options-1');

  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-inline-options-1'),
    false,
    'Inline Options menu button inside a conversation row must stay a UI toggle',
  );
  await waitMacrotask();
  assert.equal(
    wasUserInitiatedRouteChange('/app', '/app/formal-during-inline-options-1'),
    false,
  );
});

test('same-row sibling primary button vs menu button distinguishes role across titles, labels, testids, and nested icon/text children', async () => {
  const makeRowFixture = (opts: {
    primaryTitle: string;
    menuLabel: string;
    menuTestId?: string;
  }) => {
    const aside = new MockElement('aside');
    const row = new MockElement('div', { role: 'listitem', 'data-test-id': 'conversation-row-shared' }, aside);
    const primary = new MockElement(
      'button',
      { 'aria-label': opts.primaryTitle },
      row,
      opts.primaryTitle,
    );
    const primaryTextChild = new MockElement('span', {}, primary, opts.primaryTitle);
    const menuAttrs: Record<string, string> = { 'aria-label': opts.menuLabel };
    if (opts.menuTestId) menuAttrs['data-testid'] = opts.menuTestId;
    const menu = new MockElement('button', menuAttrs, row, '⋮');
    const menuIconChild = new MockElement('svg', {}, menu);
    return { row, primary, primaryTextChild, menu, menuIconChild };
  };

  // Primary button (including nested text child) must count as user navigation even when titled Options / More options / Actions menu / 选项
  for (const primaryTitle of ['Weather forecast', 'More options', 'Options', 'Actions menu', '选项']) {
    for (const clickChild of [false, true]) {
      mockLocation.pathname = '/app';
      resetSpaNavigationForTests();
      const { primary, primaryTextChild } = makeRowFixture({
        primaryTitle,
        menuLabel: 'Options',
        menuTestId: 'conversation-options',
      });
      const target = clickChild ? primaryTextChild : primary;
      const toPath = `/app/existing-primary-${encodeURIComponent(primaryTitle)}`;
      fireWindowClickCapture(target);
      mockHistory.pushState({}, '', toPath);
      fireWindowClickBubble(target);
      assert.equal(
        wasUserInitiatedRouteChange('/app', toPath),
        true,
        `Primary button titled "${primaryTitle}" (child=${clickChild}) must be treated as user navigation`,
      );
    }
  }

  // Sibling menu button (including nested icon child) must stay a UI toggle for Options / Actions menu / 选项 even with conversation-options testid
  for (const menuLabel of ['Options', 'Actions menu', '选项']) {
    for (const menuTestId of [undefined, 'conversation-options']) {
      for (const clickChild of [false, true]) {
        mockLocation.pathname = '/app';
        resetSpaNavigationForTests();
        const { menu, menuIconChild } = makeRowFixture({
          primaryTitle: 'Weather forecast',
          menuLabel,
          menuTestId,
        });
        const target = clickChild ? menuIconChild : menu;
        const toPath = `/app/formal-menu-${encodeURIComponent(menuLabel)}-${menuTestId || 'none'}`;
        fireWindowClickCapture(target);
        await Promise.resolve();
        mockHistory.pushState({}, '', toPath);
        assert.equal(
          wasUserInitiatedRouteChange('/app', toPath),
          false,
          `Sibling menu "${menuLabel}" (testid=${menuTestId || 'none'}, child=${clickChild}) must not taint platform migration`,
        );
        await waitMacrotask();
        assert.equal(wasUserInitiatedRouteChange('/app', toPath), false);
      }
    }
  }
});

test('history link destination matching: same-tab actual jump cancels, while cancelled click or target=_blank allows later platform ID assignment', async () => {
  // 1. Clicking link to B and navigating to B in current tab -> true
  {
    const aside = new MockElement('aside');
    const link = new MockElement('a', { href: '/app/saved-B' }, aside, 'Saved chat B');
    fireWindowClickCapture(link);
    mockHistory.pushState({}, '', '/app/saved-B');
    fireWindowClickBubble(link);
    assert.equal(
      wasUserInitiatedRouteChange('/app', '/app/saved-B'),
      true,
      'Navigating to the clicked link destination in current tab must be attributed as user navigation',
    );
  }

  // 2. Clicking link to B is cancelled (URL stays /app), later platform assigns C -> false
  {
    mockLocation.pathname = '/app';
    resetSpaNavigationForTests();
    const aside = new MockElement('aside');
    const link = new MockElement('a', { href: '/app/saved-B' }, aside, 'Saved chat B');
    fireWindowClickCapture(link);
    fireWindowClickBubble(link);
    await waitMacrotask();
    mockHistory.pushState({}, '', '/app/assigned-C');
    assert.equal(
      wasUserInitiatedRouteChange('/app', '/app/assigned-C'),
      false,
      'Cancelled link click to B must not taint subsequent platform assignment of C',
    );
  }

  // 3. Clicking link with target=_blank to B, later platform assigns C (or even B) in source tab -> false
  {
    mockLocation.pathname = '/app';
    resetSpaNavigationForTests();
    const aside = new MockElement('aside');
    const link = new MockElement('a', { href: '/app/saved-B', target: '_blank' }, aside, 'Saved chat B');
    fireWindowClickCapture(link);
    fireWindowClickBubble(link);
    await waitMacrotask();
    mockHistory.pushState({}, '', '/app/assigned-C');
    assert.equal(
      wasUserInitiatedRouteChange('/app', '/app/assigned-C'),
      false,
      'target=_blank link click must not taint source tab platform assignment',
    );
  }
});
