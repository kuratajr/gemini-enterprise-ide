import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import {
  CHAT_LAYOUT_STORAGE_KEY,
  CHAT_LAYOUT_STYLE_ID,
  ChatLayoutController,
  DEFAULT_CHAT_LAYOUT_MODE,
  buildChatLayoutCss,
  normalizeChatLayoutMode,
  type ChatLayoutMode,
} from './chatLayoutOptimizer';
import { invalidateShadowRootCache } from '../utils/shadowDomTraversal';

const NODE_TYPES = {
  ELEMENT_NODE: 1,
  DOCUMENT_NODE: 9,
  DOCUMENT_FRAGMENT_NODE: 11,
} as const;

class MockNode {
  readonly nodeType: number;
  parentNode: MockContainerNode | null = null;
  isConnected = true;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }
}

class MockContainerNode extends MockNode {
  readonly children: MockElement[] = [];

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
    const trimmed = selector.trim();
    const results: MockElement[] = [];
    const walk = (container: MockContainerNode): void => {
      for (const child of container.children) {
        if (trimmed === '*' || child.matches(trimmed)) {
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
  textContent: string = '';
  shadowRoot: MockShadowRoot | null = null;
  private readonly classes: Set<string>;
  private readonly attrs: Record<string, string>;
  readonly classList: { contains: (cls: string) => boolean };

  constructor(
    tag: string,
    opts: { id?: string; classes?: string[]; attrs?: Record<string, string> } = {},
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
    this.classList = {
      contains: (cls: string) => this.classes.has(cls),
    };
    if (parent) {
      parent.appendChild(this);
    }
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
    }
  }

  matches(selector: string): boolean {
    if (selector === '*') return true;
    if (selector.startsWith('#')) {
      return this.id === selector.slice(1);
    }
    if (selector.startsWith('.')) {
      return this.classes.has(selector.slice(1));
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
}

class MockDocument extends MockContainerNode {
  readonly documentElement: MockElement;
  readonly head: MockElement;
  readonly body: MockElement;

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
}

class MockMutationObserver {
  static instances: MockMutationObserver[] = [];

  readonly callback: (records: MutationRecord[]) => void;
  readonly observedTargets: Node[] = [];
  disconnectCalls = 0;

  constructor(callback: (records: MutationRecord[]) => void) {
    this.callback = callback;
    MockMutationObserver.instances.push(this);
  }

  observe(target: Node): void {
    this.observedTargets.push(target);
  }

  disconnect(): void {
    this.disconnectCalls++;
  }

  trigger(records: Array<Partial<MutationRecord>>): void {
    this.callback(records as MutationRecord[]);
  }
}

type StorageChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

interface MockBrowserHarness {
  storageData: Record<string, unknown>;
  listeners: Set<StorageChangeListener>;
  emitChange: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName?: string) => void;
  api: {
    storage: {
      local: {
        get: (key: string) => Promise<Record<string, unknown>>;
      };
      onChanged: {
        addListener: (fn: StorageChangeListener) => void;
        removeListener: (fn: StorageChangeListener) => void;
      };
    };
  };
}

function createMockBrowserHarness(initial: Record<string, unknown> = {}): MockBrowserHarness {
  const storageData: Record<string, unknown> = { ...initial };
  const listeners = new Set<StorageChangeListener>();
  return {
    storageData,
    listeners,
    emitChange(changes, areaName = 'local') {
      for (const fn of Array.from(listeners)) {
        fn(changes, areaName);
      }
    },
    api: {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: storageData[key] }),
        },
        onChanged: {
          addListener: fn => {
            listeners.add(fn);
          },
          removeListener: fn => {
            listeners.delete(fn);
          },
        },
      },
    },
  };
}

const savedGlobals = {
  document: (globalThis as any).document,
  MutationObserver: (globalThis as any).MutationObserver,
  browser: (globalThis as any).browser,
  chrome: (globalThis as any).chrome,
};

function installDom(doc: MockDocument, browserApi?: unknown): void {
  (globalThis as any).document = doc;
  (globalThis as any).MutationObserver = MockMutationObserver;
  (globalThis as any).browser = browserApi;
  (globalThis as any).chrome = undefined;
  invalidateShadowRootCache();
}

beforeEach(() => {
  MockMutationObserver.instances = [];
  invalidateShadowRootCache();
});

after(() => {
  (globalThis as any).document = savedGlobals.document;
  (globalThis as any).MutationObserver = savedGlobals.MutationObserver;
  (globalThis as any).browser = savedGlobals.browser;
  (globalThis as any).chrome = savedGlobals.chrome;
  invalidateShadowRootCache();
});

test('normalizeChatLayoutMode accepts valid modes and defaults unrecognized input to pro-wide', () => {
  assert.equal(CHAT_LAYOUT_STORAGE_KEY, 'mcp_chat_layout_mode');
  assert.equal(DEFAULT_CHAT_LAYOUT_MODE, 'pro-wide');

  assert.equal(normalizeChatLayoutMode('pro-wide'), 'pro-wide');
  assert.equal(normalizeChatLayoutMode('ultra-wide'), 'ultra-wide');
  assert.equal(normalizeChatLayoutMode('native'), 'native');
  assert.equal(normalizeChatLayoutMode('  ULTRA-WIDE  '), 'ultra-wide');
  assert.equal(normalizeChatLayoutMode('Native'), 'native');

  assert.equal(normalizeChatLayoutMode(undefined), 'pro-wide');
  assert.equal(normalizeChatLayoutMode(null), 'pro-wide');
  assert.equal(normalizeChatLayoutMode(''), 'pro-wide');
  assert.equal(normalizeChatLayoutMode('compact'), 'pro-wide');
  assert.equal(normalizeChatLayoutMode(123), 'pro-wide');
  assert.equal(normalizeChatLayoutMode({}), 'pro-wide');
});

test('buildChatLayoutCss returns empty string for native mode on both gemini and business', () => {
  assert.equal(buildChatLayoutCss('gemini', 'native'), '');
  assert.equal(buildChatLayoutCss('business', 'native'), '');
});

test('buildChatLayoutCss emits pro-wide (1120px) and ultra-wide (1440px) styles for gemini', () => {
  const proCss = buildChatLayoutCss('gemini', 'pro-wide');
  const ultraCss = buildChatLayoutCss('gemini', 'ultra-wide');

  assert.match(proCss, /--mcp-chat-max-w:\s*1120px/);
  assert.ok(proCss.includes('min(1120px, 92%)'));
  assert.ok(!proCss.includes('1440px'));

  assert.match(ultraCss, /--mcp-chat-max-w:\s*1440px/);
  assert.ok(ultraCss.includes('min(1440px, 96%)'));
  assert.ok(!ultraCss.includes('1120px'));

  for (const css of [proCss, ultraCss]) {
    for (const selector of [
      '.conversation-container',
      'infinite-scroller',
      'user-query',
      'model-response',
      '.response-container',
      '.input-area-container',
      'input-container',
      '.bottom-container',
      '.function-block',
      'line-height: 1.58',
      'overflow-x: auto',
    ]) {
      assert.ok(css.includes(selector), `Expected gemini CSS to include "${selector}"`);
    }
    assert.ok(!/#fff(?:fff)?\b/i.test(css), 'CSS must not hardcode white hex backgrounds');
    assert.ok(!/background(?:-color)?\s*:\s*white\b/i.test(css), 'CSS must not hardcode white backgrounds');
  }
});

test('buildChatLayoutCss emits pro-wide (1120px) and ultra-wide (1440px) styles for business', () => {
  const proCss = buildChatLayoutCss('business', 'pro-wide');
  const ultraCss = buildChatLayoutCss('business', 'ultra-wide');

  assert.match(proCss, /--mcp-chat-max-w:\s*1120px/);
  assert.ok(proCss.includes('min(1120px, 92%)'));
  assert.ok(!proCss.includes('1440px'));

  assert.match(ultraCss, /--mcp-chat-max-w:\s*1440px/);
  assert.ok(ultraCss.includes('min(1440px, 96%)'));
  assert.ok(!ultraCss.includes('1120px'));

  for (const css of [proCss, ultraCss]) {
    for (const selector of [
      '.conversation-container',
      '.turns-container',
      '.turn',
      'ucs-conversation',
      'ucs-summary',
      'ucs-search-bar',
      '.search-bar-container',
      '.markdown-document',
      'div.markdown-document',
      '.function-block',
      'line-height: 1.58',
      'overflow-x: auto',
    ]) {
      assert.ok(css.includes(selector), `Expected business CSS to include "${selector}"`);
    }
    assert.ok(!/#fff(?:fff)?\b/i.test(css), 'CSS must not hardcode white hex backgrounds');
    assert.ok(!/background(?:-color)?\s*:\s*white\b/i.test(css), 'CSS must not hardcode white backgrounds');
  }
});

interface ParsedCssRule {
  selectors: string[];
  body: string;
}

function parseTopLevelCssRules(css: string): ParsedCssRule[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: ParsedCssRule[] = [];
  let i = 0;

  while (i < withoutComments.length) {
    const openIdx = withoutComments.indexOf('{', i);
    if (openIdx === -1) break;
    const header = withoutComments.slice(i, openIdx).trim();

    let depth = 1;
    let j = openIdx + 1;
    while (j < withoutComments.length && depth > 0) {
      if (withoutComments[j] === '{') depth++;
      else if (withoutComments[j] === '}') depth--;
      j++;
    }
    assert.equal(depth, 0, `Unbalanced CSS braces near "${header}"`);
    const body = withoutComments.slice(openIdx + 1, j - 1).trim();

    if (header.startsWith('@')) {
      rules.push(...parseTopLevelCssRules(body));
    } else if (header.length > 0) {
      const selectors = header
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      rules.push({ selectors, body });
    }
    i = j;
  }

  return rules;
}

test('buildChatLayoutCss (business) avoids inner ucs-search-bar pill border/radius/shadow conflicts and enforces overflow-proof composer layout', () => {
  for (const [mode, widthExpr] of [
    ['pro-wide', 'min(1120px, 92%)'],
    ['ultra-wide', 'min(1440px, 96%)'],
  ] as const) {
    const css = buildChatLayoutCss('business', mode);
    const rules = parseTopLevelCssRules(css);

    // Must never apply invasive inner border, border-radius, or box-shadow to ucs-search-bar composer containers
    const innerComposerSelectors = new Set([
      ':host(ucs-search-bar) .search-bar-container',
      ':host(ucs-search-bar) .search-bar',
      ':host(ucs-search-bar) .input-container',
      'ucs-search-bar .search-bar-container',
      '.input-container',
      '.search-bar',
      '.search-bar-container',
    ]);
    for (const rule of rules) {
      const touchesInnerComposer = rule.selectors.some(sel => innerComposerSelectors.has(sel));
      if (!touchesInnerComposer) continue;
      assert.ok(
        !/\bborder(?:-radius|-color)?\s*:/i.test(rule.body),
        `Business ${mode} composer rule (${rule.selectors.join(', ')}) must not override native border/border-radius`,
      );
      assert.ok(
        !/\bbox-shadow\s*:/i.test(rule.body),
        `Business ${mode} composer rule (${rule.selectors.join(', ')}) must not inject invasive box-shadow`,
      );
    }
    assert.ok(!css.includes('border-radius: 18px'), 'Business CSS must not emit legacy inner border-radius: 18px');

    // Outer composer container chain widens harmoniously
    const outerChainRule = rules.find(
      rule =>
        rule.selectors.includes('ucs-search-bar') &&
        rule.selectors.includes(':host(ucs-search-bar)') &&
        rule.selectors.includes('.search-bar-wrapper') &&
        rule.selectors.includes('.search-bar-container') &&
        rule.selectors.includes('.search-bar') &&
        rule.selectors.includes('.input-container') &&
        rule.selectors.includes('.omnibar') &&
        rule.selectors.includes('.search-box') &&
        rule.selectors.includes('.search-box-container'),
    );
    assert.ok(outerChainRule, `Expected harmonized outer composer chain rule for business:${mode}`);
    assert.match(outerChainRule.body, /width:\s*100%\s*!important/);
    assert.ok(outerChainRule.body.includes(`max-width: var(--mcp-chat-width, ${widthExpr}) !important`));
    assert.match(outerChainRule.body, /min-width:\s*0\s*!important/);
    assert.match(outerChainRule.body, /box-sizing:\s*border-box\s*!important/);

    // Inner children inside :host(ucs-search-bar) stretch cleanly to 100% without clipping
    const innerChildrenRule = rules.find(
      rule =>
        rule.selectors.includes(':host(ucs-search-bar) .search-bar-wrapper') &&
        rule.selectors.includes(':host(ucs-search-bar) .search-bar-container') &&
        rule.selectors.includes(':host(ucs-search-bar) .search-bar') &&
        rule.selectors.includes(':host(ucs-search-bar) .input-container') &&
        rule.selectors.includes(':host(ucs-search-bar) .omnibar') &&
        rule.selectors.includes(':host(ucs-search-bar) .search-box') &&
        rule.selectors.includes(':host(ucs-search-bar) .search-box-container'),
    );
    assert.ok(innerChildrenRule, `Expected :host(ucs-search-bar) inner width rule for business:${mode}`);
    assert.match(innerChildrenRule.body, /width:\s*100%\s*!important/);
    assert.match(innerChildrenRule.body, /max-width:\s*100%\s*!important/);
    assert.match(innerChildrenRule.body, /min-width:\s*0\s*!important/);
    assert.match(innerChildrenRule.body, /box-sizing:\s*border-box\s*!important/);

    // Action toolbar inside ucs-search-bar ShadowRoot wraps safely with gaps and visible overflow
    const actionsRule = rules.find(
      rule =>
        rule.selectors.includes(':host(ucs-search-bar) div.actions-buttons') &&
        rule.selectors.includes(':host(ucs-search-bar) div.actions-buttons.omnibar') &&
        rule.selectors.includes(':host(ucs-search-bar) .actions-buttons') &&
        rule.selectors.includes(':host(ucs-search-bar) .actions-container'),
    );
    assert.ok(actionsRule, `Expected overflow-proof actions toolbar rule for business:${mode}`);
    assert.match(actionsRule.body, /display:\s*flex\s*!important/);
    assert.match(actionsRule.body, /flex-wrap:\s*wrap\s*!important/);
    assert.match(actionsRule.body, /align-items:\s*center\s*!important/);
    assert.match(actionsRule.body, /width:\s*100%\s*!important/);
    assert.match(actionsRule.body, /max-width:\s*100%\s*!important/);
    assert.match(actionsRule.body, /min-width:\s*0\s*!important/);
    assert.match(actionsRule.body, /box-sizing:\s*border-box\s*!important/);
    assert.match(actionsRule.body, /row-gap:\s*6px\s*!important/);
    assert.match(actionsRule.body, /column-gap:\s*4px\s*!important/);
    assert.match(actionsRule.body, /overflow:\s*visible\s*!important/);

    // div.actions-gap shrinks gracefully before wrapping
    const gapRule = rules.find(
      rule =>
        rule.selectors.includes('div.actions-gap') &&
        rule.selectors.includes(':host(ucs-search-bar) div.actions-gap'),
    );
    assert.ok(gapRule, `Expected div.actions-gap flex shrink rule for business:${mode}`);
    assert.match(gapRule.body, /flex:\s*1 1 8px\s*!important/);
    assert.match(gapRule.body, /min-width:\s*4px\s*!important/);

    // Disclaimer footer below composer stays centered and aligned to chat width
    const disclaimerRule = rules.find(
      rule => rule.selectors.includes('.disclaimer') && rule.selectors.includes('.disclaimer-container'),
    );
    assert.ok(disclaimerRule, `Expected centered disclaimer footer rule for business:${mode}`);
    assert.ok(disclaimerRule.body.includes(`max-width: var(--mcp-chat-width, ${widthExpr}) !important`));
    assert.match(disclaimerRule.body, /margin-inline:\s*auto\s*!important/);
    assert.match(disclaimerRule.body, /text-align:\s*center/);
  }
});

test('buildChatLayoutCss (gemini) prevents composer double-bordering and wraps action toolbars cleanly', () => {
  for (const mode of ['pro-wide', 'ultra-wide'] as const) {
    const css = buildChatLayoutCss('gemini', mode);
    const rules = parseTopLevelCssRules(css);

    // Base .text-input-field rule must not double-border or override native border-radius
    const baseTextFieldRule = rules.find(
      rule =>
        rule.selectors.includes('.input-area-container .text-input-field') &&
        rule.selectors.includes('input-container .text-input-field') &&
        rule.selectors.includes('.bottom-container .text-input-field'),
    );
    assert.ok(baseTextFieldRule, `Expected base .text-input-field rule for gemini:${mode}`);
    assert.match(baseTextFieldRule.body, /width:\s*100%\s*!important/);
    assert.match(baseTextFieldRule.body, /max-width:\s*100%\s*!important/);
    assert.match(baseTextFieldRule.body, /min-width:\s*0\s*!important/);
    assert.match(baseTextFieldRule.body, /box-sizing:\s*border-box\s*!important/);
    assert.ok(!/\bborder(?:-radius|-color)?\s*:/i.test(baseTextFieldRule.body), 'Must not double-border .text-input-field');
    assert.ok(!/\bbox-shadow\s*:/i.test(baseTextFieldRule.body), 'Must not force unfocused box-shadow on .text-input-field');

    // Subtle :focus-within shadow only, never fighting border or border-radius
    const focusRule = rules.find(
      rule =>
        rule.selectors.includes('.input-area-container .text-input-field:focus-within') &&
        rule.selectors.includes('input-container .text-input-field:focus-within') &&
        rule.selectors.includes('.bottom-container .text-input-field:focus-within'),
    );
    assert.ok(focusRule, `Expected subtle :focus-within rule for gemini:${mode}`);
    assert.match(focusRule.body, /box-shadow:\s*var\(--mcp-composer-shadow\)/);
    assert.ok(!/\bborder(?:-radius|-color)?\s*:/i.test(focusRule.body), 'Focus rule must not override native border/radius');

    // Action containers wrap cleanly without overflow
    const actionsRule = rules.find(
      rule =>
        rule.selectors.includes('.leading-actions-wrapper') &&
        rule.selectors.includes('.input-area .actions') &&
        rule.selectors.includes('.chat-input-actions'),
    );
    assert.ok(actionsRule, `Expected overflow-proof action wrapper rule for gemini:${mode}`);
    assert.match(actionsRule.body, /flex-wrap:\s*wrap/);
    assert.match(actionsRule.body, /max-width:\s*100%/);
    assert.match(actionsRule.body, /min-width:\s*0/);
    assert.match(actionsRule.body, /box-sizing:\s*border-box/);
  }
});

test('ChatLayoutController mounts, updates in place, removes on native, and cleans up on stop (gemini)', () => {
  const doc = new MockDocument();
  const harness = createMockBrowserHarness();
  installDom(doc, harness.api);

  const controller = new ChatLayoutController();
  assert.equal(controller.getMode(), 'pro-wide');

  controller.start('gemini');

  const initialStyles = doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`);
  assert.equal(initialStyles.length, 1);
  assert.ok(initialStyles[0].textContent.includes('1120px'));
  assert.equal(initialStyles[0].getAttribute('data-mcp-layout-mode'), 'pro-wide');
  assert.equal(harness.listeners.size, 1);

  controller.setMode('ultra-wide');
  assert.equal(controller.getMode(), 'ultra-wide');
  const updatedStyles = doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`);
  assert.equal(updatedStyles.length, 1);
  assert.equal(updatedStyles[0], initialStyles[0]);
  assert.ok(updatedStyles[0].textContent.includes('1440px'));
  assert.equal(updatedStyles[0].getAttribute('data-mcp-layout-mode'), 'ultra-wide');

  controller.setMode('native');
  assert.equal(controller.getMode(), 'native');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);

  controller.setMode('pro-wide');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);

  controller.stop();
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(harness.listeners.size, 0);
  assert.ok(MockMutationObserver.instances.every(obs => obs.disconnectCalls >= 1));
});

test('ChatLayoutController injects into Light DOM and nested open ShadowRoots on business and cleans up', () => {
  const doc = new MockDocument();
  const appHost = new MockElement('ucs-standalone-app', {}, doc.body);
  const appShadow = appHost.attachShadow();
  const convHost = new MockElement('ucs-conversation', {}, appShadow);
  const convShadow = convHost.attachShadow();
  const summaryHost = new MockElement('ucs-summary', {}, convShadow);
  const summaryShadow = summaryHost.attachShadow();
  const searchBarHost = new MockElement('ucs-search-bar', {}, convShadow);
  const searchBarShadow = searchBarHost.attachShadow();
  const rippleHost = new MockElement('md-ripple', {}, convShadow);
  const rippleShadow = rippleHost.attachShadow();
  const ownSidebarHost = new MockElement('div', { id: 'mcp-sidebar-shadow-host' }, doc.body);
  const ownSidebarShadow = ownSidebarHost.attachShadow();

  const harness = createMockBrowserHarness();
  installDom(doc, harness.api);

  const controller = new ChatLayoutController();
  controller.start('business');

  // Light DOM + business ShadowRoots receive style; md-ripple and own extension ShadowRoot are skipped
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(appShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(convShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(summaryShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(searchBarShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(rippleShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(ownSidebarShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.ok(summaryShadow.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1120px'));
  const searchBarCss = searchBarShadow.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent;
  assert.ok(searchBarCss.includes('flex-wrap: wrap !important'));
  assert.ok(searchBarCss.includes('div.actions-gap'));

  // Live mode update propagates across every ShadowRoot in place
  controller.setMode('ultra-wide');
  assert.ok(doc.head.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1440px'));
  assert.ok(convShadow.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1440px'));
  assert.ok(summaryShadow.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1440px'));
  assert.ok(searchBarShadow.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1440px'));

  // Native removes all injected styles across Light DOM and ShadowRoots
  controller.setMode('native');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(appShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(convShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(summaryShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(searchBarShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);

  // Restore then stop() removes everything and disconnects listeners/observers
  controller.setMode('pro-wide');
  assert.equal(summaryShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);
  assert.equal(searchBarShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);

  controller.stop();
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(appShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(convShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(summaryShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(searchBarShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
  assert.equal(harness.listeners.size, 0);
  assert.ok(MockMutationObserver.instances.some(obs => obs.disconnectCalls >= 1));
});

test('ChatLayoutController loads initial mode from storage.local and syncs live via storage.onChanged', async () => {
  const doc = new MockDocument();
  const harness = createMockBrowserHarness({ [CHAT_LAYOUT_STORAGE_KEY]: 'ultra-wide' });
  installDom(doc, harness.api);

  const controller = new ChatLayoutController();
  controller.start('gemini');

  // Wait a microtask turn for async storage.local.get to resolve
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(controller.getMode(), 'ultra-wide');
  assert.ok(doc.head.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1440px'));

  // Unrelated storage area or key must be ignored
  harness.emitChange({ [CHAT_LAYOUT_STORAGE_KEY]: { newValue: 'native' } }, 'sync');
  assert.equal(controller.getMode(), 'ultra-wide');
  harness.emitChange({ unrelated_key: { newValue: 'native' } }, 'local');
  assert.equal(controller.getMode(), 'ultra-wide');

  // Live switch to native removes <style> immediately
  harness.emitChange({ [CHAT_LAYOUT_STORAGE_KEY]: { oldValue: 'ultra-wide', newValue: 'native' } }, 'local');
  assert.equal(controller.getMode(), 'native');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);

  // Live switch back to pro-wide restores <style>
  harness.emitChange({ [CHAT_LAYOUT_STORAGE_KEY]: { oldValue: 'native', newValue: 'pro-wide' } }, 'local');
  assert.equal(controller.getMode(), 'pro-wide');
  assert.ok(doc.head.querySelector(`#${CHAT_LAYOUT_STYLE_ID}`)!.textContent.includes('1120px'));

  controller.stop();
});

test('ChatLayoutController prevents stale async storage read from overwriting explicit setMode or stop', async () => {
  const doc = new MockDocument();
  let resolveGet: ((val: Record<string, unknown>) => void) | null = null;
  const deferredApi = {
    storage: {
      local: {
        get: () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveGet = resolve;
          }),
      },
      onChanged: {
        addListener: () => {},
        removeListener: () => {},
      },
    },
  };
  installDom(doc, deferredApi);

  const controller = new ChatLayoutController();
  controller.start('gemini');
  controller.setMode('ultra-wide');

  resolveGet!({ [CHAT_LAYOUT_STORAGE_KEY]: 'native' });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(controller.getMode(), 'ultra-wide');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);

  controller.stop();

  // Also ensure a pending get after stop() does not re-inject
  let resolveSecondGet: ((val: Record<string, unknown>) => void) | null = null;
  deferredApi.storage.local.get = () =>
    new Promise<Record<string, unknown>>(resolve => {
      resolveSecondGet = resolve;
    });

  controller.start('gemini');
  controller.stop();
  resolveSecondGet!({ [CHAT_LAYOUT_STORAGE_KEY]: 'ultra-wide' });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
});

test('ChatLayoutController propagates styles to dynamically mounted business ShadowRoots via observer', async () => {
  const doc = new MockDocument();
  const appHost = new MockElement('ucs-standalone-app', {}, doc.body);
  const appShadow = appHost.attachShadow();
  const harness = createMockBrowserHarness();
  installDom(doc, harness.api);

  const controller = new ChatLayoutController();
  controller.start('business');
  assert.equal(appShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);

  // Dynamically mount a new conversation ShadowRoot and notify the deep observer
  const lateConv = new MockElement('ucs-conversation', {}, appShadow);
  const lateConvShadow = lateConv.attachShadow();
  const deepObserver = MockMutationObserver.instances[0];
  assert.ok(deepObserver, 'Expected deep shadow observer to be created for business site');
  deepObserver.trigger([
    {
      type: 'childList',
      addedNodes: [lateConv] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    },
  ]);

  await new Promise(resolve => setTimeout(resolve, 160));

  const lateStyles = lateConvShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`);
  assert.equal(lateStyles.length, 1);
  assert.ok(lateStyles[0].textContent.includes('1120px'));

  controller.stop();
  assert.equal(lateConvShadow.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
});

test('ChatLayoutController operates safely when storage APIs are unavailable', () => {
  const doc = new MockDocument();
  installDom(doc, undefined);

  const controller = new ChatLayoutController();
  controller.start('gemini');
  assert.equal(controller.getMode(), 'pro-wide');
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 1);

  const modes: ChatLayoutMode[] = ['ultra-wide', 'native', 'pro-wide'];
  for (const mode of modes) {
    controller.setMode(mode);
    assert.equal(controller.getMode(), mode);
  }
  controller.stop();
  assert.equal(doc.head.querySelectorAll(`#${CHAT_LAYOUT_STYLE_ID}`).length, 0);
});
