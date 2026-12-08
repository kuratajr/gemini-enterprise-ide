// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import {
  GEMINI_BUSINESS_HOST,
  closestAcrossShadow,
  collectShadowRoots,
  createDeepShadowObserver,
  invalidateShadowRootCache,
  isGeminiBusinessHost,
  isInsideGeminiBusinessUserMessage,
  querySelectorAllDeep,
  querySelectorAllSiteAware,
  querySelectorDeep,
  querySelectorInNodeRootOrDeep,
} from './shadowDomTraversal';

const NODE_TYPES = {
  ELEMENT_NODE: 1,
  TEXT_NODE: 3,
  DOCUMENT_NODE: 9,
  DOCUMENT_FRAGMENT_NODE: 11,
} as const;

const SIMPLE_SELECTOR_PATTERN =
  /^(?:[a-zA-Z][a-zA-Z0-9-]*|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[a-zA-Z0-9_-]+(?:=(?:"[^"]*"|'[^']*'|[^\]\s]+))?\])+$/;

const SIMPLE_TOKEN_PATTERN =
  /(^[a-zA-Z][a-zA-Z0-9-]*)|#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/g;

const parseSelectorParts = (selector: string): string[] => {
  const parts = selector.split(',').map(part => part.trim());
  if (parts.length === 0 || parts.some(part => !part || (part !== '*' && !SIMPLE_SELECTOR_PATTERN.test(part)))) {
    throw new SyntaxError(`Invalid selector: ${selector}`);
  }
  return parts;
};

class MockNode {
  readonly nodeType: number;
  parentNode: MockNode | null = null;
  isConnected = true;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get parentElement(): MockElement | null {
    return this.parentNode instanceof MockElement ? this.parentNode : null;
  }

  getRootNode(): MockNode {
    let cur: MockNode = this;
    let guard = 0;
    while (cur.parentNode && guard < 256) {
      cur = cur.parentNode;
      guard++;
    }
    return cur;
  }
}

class MockContainerNode extends MockNode {
  readonly children: MockElement[] = [];

  appendChild(child: MockElement): MockElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  querySelectorAll(selector: string): MockElement[] {
    const parts = parseSelectorParts(selector);
    const found: MockElement[] = [];
    const walk = (container: MockContainerNode): void => {
      for (const child of container.children) {
        if (parts.some(part => child.matchesSinglePart(part))) {
          found.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return found;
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

class MockDocument extends MockContainerNode {
  body: MockElement | null = null;

  constructor() {
    super(NODE_TYPES.DOCUMENT_NODE);
  }
}

interface MockElementInit {
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  props?: Record<string, unknown>;
}

class MockElement extends MockContainerNode {
  readonly tagName: string;
  id: string;
  shadowRoot: MockShadowRoot | null = null;
  readonly classList: { contains: (cls: string) => boolean };
  private readonly classes: Set<string>;
  private readonly attrs: Record<string, string>;

  constructor(tag: string, init: MockElementInit = {}, parent: MockContainerNode | null = null) {
    super(NODE_TYPES.ELEMENT_NODE);
    this.tagName = tag.toUpperCase();
    this.id = init.id ?? '';
    this.classes = new Set(init.classes ?? []);
    this.attrs = { ...(init.attrs ?? {}) };
    if (this.id) {
      this.attrs.id = this.id;
    }
    this.classList = {
      contains: (cls: string) => this.classes.has(cls),
    };
    if (init.props) {
      Object.assign(this, init.props);
    }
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

  matchesSinglePart(part: string): boolean {
    if (part === '*') return true;
    SIMPLE_TOKEN_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SIMPLE_TOKEN_PATTERN.exec(part)) !== null) {
      const [, tag, id, cls, attr, dqVal, sqVal, bareVal] = match;
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      if (id && this.id !== id) return false;
      if (cls && !this.classes.has(cls)) return false;
      if (attr) {
        const expectedVal = dqVal ?? sqVal ?? bareVal;
        if (expectedVal === undefined) {
          if (!this.hasAttribute(attr)) return false;
        } else if (this.getAttribute(attr) !== expectedVal) {
          return false;
        }
      }
    }
    return true;
  }

  matches(selector: string): boolean {
    const parts = parseSelectorParts(selector);
    return parts.some(part => this.matchesSinglePart(part));
  }
}

class MockTextNode extends MockNode {
  constructor(parent: MockElement | null = null) {
    super(NODE_TYPES.TEXT_NODE);
    this.parentNode = parent;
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

  trigger(records: Array<{ type: string; addedNodes: Node[] }>): void {
    this.callback(records as unknown as MutationRecord[]);
  }
}

const g = globalThis as Record<string, unknown>;
const hadNode = 'Node' in g;
const prevNode = g.Node;
const hadDocument = 'document' in g;
const prevDocument = g.document;
const hadLocation = 'location' in g;
const prevLocation = g.location;
const hadMutationObserver = 'MutationObserver' in g;
const prevMutationObserver = g.MutationObserver;

const setHost = (hostname: string | undefined): void => {
  if (hostname === undefined) {
    delete g.location;
  } else {
    g.location = { hostname };
  }
};

const setDocument = (doc: MockDocument | undefined): void => {
  if (doc === undefined) {
    delete g.document;
  } else {
    g.document = doc;
  }
};

beforeEach(() => {
  // Keep global `Node` intentionally undefined to prove Node.js runtime safety.
  delete g.Node;
  delete g.MutationObserver;
  MockMutationObserver.instances = [];
  invalidateShadowRootCache();
  setDocument(new MockDocument());
  setHost(GEMINI_BUSINESS_HOST);
});

after(() => {
  if (hadNode) g.Node = prevNode;
  else delete g.Node;

  if (hadDocument) g.document = prevDocument;
  else delete g.document;

  if (hadLocation) g.location = prevLocation;
  else delete g.location;

  if (hadMutationObserver) g.MutationObserver = prevMutationObserver;
  else delete g.MutationObserver;
});

/**
 * Helper matching the real business.gemini.google Shadow DOM hierarchy:
 * ucs-standalone-app >> ucs-conversation >> ucs-chat-message >> ucs-markdown >> ucs-code-block >> pre
 */
const buildGeminiBusinessChatTree = (messageType?: string) => {
  const doc = new MockDocument();
  const app = new MockElement('ucs-standalone-app', {}, doc);
  const appShadow = app.attachShadow();

  const conversation = new MockElement('ucs-conversation', {}, appShadow);
  const convShadow = conversation.attachShadow();

  const chatMessage = new MockElement(
    'ucs-chat-message',
    messageType !== undefined ? { props: { message: { type: messageType } } } : {},
    convShadow,
  );
  const msgShadow = chatMessage.attachShadow();

  const markdown = new MockElement('ucs-markdown', {}, msgShadow);
  const mdShadow = markdown.attachShadow();

  const codeBlock = new MockElement('ucs-code-block', {}, mdShadow);
  const codeShadow = codeBlock.attachShadow();

  const pre = new MockElement('pre', { classes: ['code-content'] }, codeShadow);

  return { doc, app, conversation, chatMessage, markdown, codeBlock, pre };
};

test('Node runtime safety: all exported helpers work cleanly when Node, document, location, and MutationObserver are undefined', () => {
  delete g.Node;
  delete g.document;
  delete g.location;
  delete g.MutationObserver;

  const { chatMessage, pre } = buildGeminiBusinessChatTree('query');

  assert.equal(isGeminiBusinessHost(), false);
  assert.equal(querySelectorDeep('pre'), null);
  assert.deepEqual(querySelectorAllDeep('pre'), []);
  assert.equal(closestAcrossShadow(pre as unknown as Node, 'ucs-chat-message'), chatMessage);
  assert.equal(isInsideGeminiBusinessUserMessage(pre as unknown as Element), false);
  assert.equal(querySelectorInNodeRootOrDeep(null, 'pre'), null);
  assert.deepEqual(querySelectorAllSiteAware('pre'), []);

  const handle = createDeepShadowObserver(() => {});
  assert.doesNotThrow(() => handle.disconnect());
});

test('isGeminiBusinessHost handles undefined location, exact host, case insensitivity, and other hosts', () => {
  setHost(undefined);
  assert.equal(isGeminiBusinessHost(), false);

  setHost('business.gemini.google');
  assert.equal(isGeminiBusinessHost(), true);

  setHost('BUSINESS.GEMINI.GOOGLE');
  assert.equal(isGeminiBusinessHost(), true);

  setHost('gemini.google.com');
  assert.equal(isGeminiBusinessHost(), false);

  setHost('sub.business.gemini.google');
  assert.equal(isGeminiBusinessHost(), false);
});

test('querySelectorDeep finds direct light-DOM matches first and traverses nested ShadowRoots in pre-order DFS order', () => {
  const { doc, pre } = buildGeminiBusinessChatTree('response');
  setDocument(doc);

  // Traverses 5 nested open ShadowRoots when root is passed explicitly or defaulted to document.
  assert.equal(querySelectorDeep('pre.code-content', doc as unknown as ParentNode), pre);
  assert.equal(querySelectorDeep('pre'), pre);
  assert.equal(querySelectorDeep('.does-not-exist', doc as unknown as ParentNode), null);

  // Pre-order DFS: a deeper match inside the first sibling ShadowRoot must beat a shallower match in a later sibling.
  const orderDoc = new MockDocument();
  const firstMsg = new MockElement('ucs-chat-message', { id: 'msg-1' }, orderDoc);
  const firstShadow = firstMsg.attachShadow();
  const firstInnerHost = new MockElement('ucs-code-block', {}, firstShadow);
  const firstInnerShadow = firstInnerHost.attachShadow();
  const firstNestedHit = new MockElement('pre', { id: 'first-nested' }, firstInnerShadow);

  const secondMsg = new MockElement('ucs-chat-message', { id: 'msg-2' }, orderDoc);
  const secondShadow = secondMsg.attachShadow();
  new MockElement('pre', { id: 'second-shallow' }, secondShadow);

  assert.equal(querySelectorDeep('pre', orderDoc as unknown as ParentNode), firstNestedHit);

  // Direct light-DOM match wins before ShadowRoot descent.
  const lightPre = new MockElement('pre', { id: 'light-pre' }, orderDoc);
  assert.equal(querySelectorDeep('pre', orderDoc as unknown as ParentNode), lightPre);
});

test('querySelectorDeep returns null safely on invalid selectors and handles cyclic ShadowRoots', () => {
  const doc = new MockDocument();
  const hostA = new MockElement('div', {}, doc);
  const shadowA = hostA.attachShadow();
  const hostB = new MockElement('div', {}, shadowA);
  // Introduce a cycle back to shadowA.
  hostB.shadowRoot = shadowA;

  assert.equal(querySelectorDeep('pre', doc as unknown as ParentNode), null);
  assert.equal(querySelectorDeep('div[', doc as unknown as ParentNode), null);
});

test('querySelectorAllDeep preserves exact pre-order DFS chronological order across siblings and nested ShadowRoots without duplicates', () => {
  const doc = new MockDocument();
  const lightPre = new MockElement('pre', { id: '0-light' }, doc);

  const msg1 = new MockElement('ucs-chat-message', { id: 'msg-1' }, doc);
  const shadow1 = msg1.attachShadow();
  const pre1 = new MockElement('pre', { id: '1-msg1-direct' }, shadow1);

  const nestedHost = new MockElement('ucs-code-block', {}, shadow1);
  const nestedShadow = nestedHost.attachShadow();
  const pre1Nested = new MockElement('pre', { id: '2-msg1-nested' }, nestedShadow);

  const msg2 = new MockElement('ucs-chat-message', { id: 'msg-2' }, doc);
  const shadow2 = msg2.attachShadow();
  const pre2 = new MockElement('pre', { id: '3-msg2-direct' }, shadow2);

  const msg3 = new MockElement('ucs-chat-message', { id: 'msg-3' }, doc);
  const shadow3 = msg3.attachShadow();
  const pre3 = new MockElement('pre', { id: '4-msg3-direct' }, shadow3);

  // Cyclic pointer back to shadow1 must not cause infinite recursion or duplicate entries.
  const cyclic = new MockElement('div', {}, shadow3);
  cyclic.shadowRoot = shadow1;

  setDocument(doc);
  const found = querySelectorAllDeep('pre');

  assert.deepEqual(found, [lightPre, pre1, pre1Nested, pre2, pre3]);
  assert.deepEqual(querySelectorAllDeep('invalid[', doc as unknown as ParentNode), []);
});

test('querySelectorDeep and querySelectorAllDeep skip all own-extension ShadowRoot hosts', () => {
  const doc = new MockDocument();

  // Every host criterion handled by isOwnExtensionHost:
  const skippedHosts = [
    new MockElement('div', { id: 'mcp-sidebar-root' }, doc),
    new MockElement('div', { id: 'custom-superassistant-host' }, doc),
    new MockElement('div', { id: 'app-sidebar-shadow-host' }, doc),
    new MockElement('div', { classes: ['function-block'] }, doc),
    new MockElement('div', { attrs: { 'data-mcp-extension-root': 'true' } }, doc),
  ];

  for (const [index, host] of skippedHosts.entries()) {
    const sr = host.attachShadow();
    new MockElement('pre', { id: `skipped-pre-${index}` }, sr);
  }

  // Non-extension ShadowRoot in the same document must still be traversed.
  const pageHost = new MockElement('ucs-code-block', { id: 'page-code-block' }, doc);
  const pageShadow = pageHost.attachShadow();
  const pagePre = new MockElement('pre', { id: 'page-pre' }, pageShadow);

  assert.equal(querySelectorDeep('pre', doc as unknown as ParentNode), pagePre);
  assert.deepEqual(querySelectorAllDeep('pre', doc as unknown as ParentNode), [pagePre]);
});

test('closestAcrossShadow resolves self, light-DOM ancestors, multi-level ShadowRoot hosts, text nodes, invalid selectors, and cycles', () => {
  const { app, chatMessage, pre } = buildGeminiBusinessChatTree('query');
  const textInsidePre = new MockTextNode(pre);

  assert.equal(closestAcrossShadow(null, 'ucs-chat-message'), null);
  assert.equal(closestAcrossShadow(pre as unknown as Node, 'pre'), pre);
  assert.equal(closestAcrossShadow(pre as unknown as Node, 'ucs-chat-message'), chatMessage);
  assert.equal(closestAcrossShadow(pre as unknown as Node, 'ucs-standalone-app'), app);
  assert.equal(closestAcrossShadow(textInsidePre as unknown as Node, 'ucs-chat-message'), chatMessage);
  assert.equal(closestAcrossShadow(pre as unknown as Node, '.non-existent'), null);
  assert.equal(closestAcrossShadow(pre as unknown as Node, 'div['), null);

  // Light-DOM ancestor traversal without ShadowRoot.
  const outer = new MockElement('section', { classes: ['wrapper'] });
  const inner = new MockElement('span', {}, outer);
  assert.equal(closestAcrossShadow(inner as unknown as Node, 'section.wrapper'), outer);

  // Corrupted cyclic parentNode chain must terminate cleanly via guard limit.
  const a = new MockElement('div');
  const b = new MockElement('div');
  a.parentNode = b;
  b.parentNode = a;
  assert.equal(closestAcrossShadow(a as unknown as Node, 'ucs-chat-message'), null);
});

test('isInsideGeminiBusinessUserMessage detects query messages and .question-block/.question-wrapper across ShadowRoots only on business.gemini.google', () => {
  const queryTree = buildGeminiBusinessChatTree('query');
  const responseTree = buildGeminiBusinessChatTree('response');
  const missingMetaTree = buildGeminiBusinessChatTree(undefined);
  const standalonePre = new MockElement('pre');

  // 1-on-1 ucs-conversation user prompts wrapped in .question-block or .question-wrapper across ShadowRoots.
  const convDoc = new MockDocument();
  const qBlock = new MockElement('div', { classes: ['question-block'] }, convDoc);
  const qCodeBlock = new MockElement('ucs-code-block', {}, qBlock);
  const qCodeShadow = qCodeBlock.attachShadow();
  const qBlockPre = new MockElement('pre', {}, qCodeShadow);

  const qWrapper = new MockElement('div', { classes: ['question-wrapper'] }, convDoc);
  const qWrapperMarkdown = new MockElement('ucs-fast-markdown', {}, qWrapper);
  const qWrapperShadow = qWrapperMarkdown.attachShadow();
  const qWrapperPre = new MockElement('pre', {}, qWrapperShadow);

  const answerBlock = new MockElement('div', { classes: ['response-block'] }, convDoc);
  const answerPre = new MockElement('pre', {}, answerBlock);

  setHost(GEMINI_BUSINESS_HOST);
  assert.equal(isInsideGeminiBusinessUserMessage(queryTree.pre as unknown as Element), true);
  assert.equal(isInsideGeminiBusinessUserMessage(qBlockPre as unknown as Element), true);
  assert.equal(isInsideGeminiBusinessUserMessage(qWrapperPre as unknown as Element), true);
  assert.equal(isInsideGeminiBusinessUserMessage(responseTree.pre as unknown as Element), false);
  assert.equal(isInsideGeminiBusinessUserMessage(missingMetaTree.pre as unknown as Element), false);
  assert.equal(isInsideGeminiBusinessUserMessage(answerPre as unknown as Element), false);
  assert.equal(isInsideGeminiBusinessUserMessage(standalonePre as unknown as Element), false);

  // On non-business hosts, always returns false even for matching DOM structures.
  setHost('gemini.google.com');
  assert.equal(isInsideGeminiBusinessUserMessage(queryTree.pre as unknown as Element), false);
  assert.equal(isInsideGeminiBusinessUserMessage(qBlockPre as unknown as Element), false);
  assert.equal(isInsideGeminiBusinessUserMessage(qWrapperPre as unknown as Element), false);
});

test('querySelectorInNodeRootOrDeep checks parentElement.shadowRoot for slotted Light-DOM children before falling back to deep search', () => {
  const doc = new MockDocument();
  const markdownHost = new MockElement('ucs-fast-markdown', {}, doc);
  const markdownShadow = markdownHost.attachShadow();

  // Slotted <pre> is a Light-DOM child of <ucs-code-block>, while the Tool Card lives in ucs-code-block.shadowRoot.
  const codeBlockHost = new MockElement('ucs-code-block', {}, markdownShadow);
  const codeBlockShadow = codeBlockHost.attachShadow();
  const mountedCard = new MockElement(
    'div',
    { classes: ['function-block'], attrs: { 'data-block-id': 'block-42' } },
    codeBlockShadow,
  );
  const slottedPre = new MockElement('pre', {}, codeBlockHost);

  // Even without global document / on non-business host, parentElement.shadowRoot is checked before deep fallback.
  setDocument(undefined);
  setHost('gemini.google.com');
  assert.equal(
    querySelectorInNodeRootOrDeep(slottedPre as unknown as Node, '.function-block[data-block-id="block-42"]'),
    mountedCard,
  );
  assert.equal(querySelectorInNodeRootOrDeep(slottedPre as unknown as Node, 'bad['), null);
});

test('querySelectorInNodeRootOrDeep prefers local ShadowRoot and respects site-aware fallback', () => {
  const doc = new MockDocument();
  setDocument(doc);

  const hostA = new MockElement('ucs-chat-message', {}, doc);
  const shadowA = hostA.attachShadow();
  const blockA = new MockElement('div', { classes: ['function-block'], attrs: { 'data-id': 'local' } }, shadowA);
  const anchorA = new MockElement('pre', {}, shadowA);

  const hostB = new MockElement('ucs-chat-message', {}, doc);
  const shadowB = hostB.attachShadow();
  const blockB = new MockElement('div', { classes: ['function-block'], attrs: { 'data-id': 'remote' } }, shadowB);

  // Local ShadowRoot hit takes precedence over other ShadowRoots.
  assert.equal(querySelectorInNodeRootOrDeep(anchorA as unknown as Node, '.function-block'), blockA);

  // On business.gemini.google, falls back to deep search across ShadowRoots.
  setHost(GEMINI_BUSINESS_HOST);
  assert.equal(querySelectorInNodeRootOrDeep(anchorA as unknown as Node, '[data-id="remote"]'), blockB);
  assert.equal(querySelectorInNodeRootOrDeep(null, '[data-id="remote"]'), blockB);

  // On standard hosts, falls back only to light-DOM document.querySelector and catches invalid selectors.
  setHost('gemini.google.com');
  assert.equal(querySelectorInNodeRootOrDeep(anchorA as unknown as Node, '[data-id="remote"]'), null);
  assert.equal(querySelectorInNodeRootOrDeep(null, 'bad['), null);
  const lightFallback = new MockElement('div', { attrs: { 'data-id': 'remote' } }, doc);
  assert.equal(querySelectorInNodeRootOrDeep(anchorA as unknown as Node, '[data-id="remote"]'), lightFallback);
});

test('querySelectorAllSiteAware searches deeply on business.gemini.google and shallowly elsewhere', () => {
  const doc = new MockDocument();
  const lightPre = new MockElement('pre', { id: 'light' }, doc);
  const host = new MockElement('ucs-code-block', {}, doc);
  const sr = host.attachShadow();
  const shadowPre = new MockElement('pre', { id: 'shadow' }, sr);
  setDocument(doc);

  setHost(GEMINI_BUSINESS_HOST);
  assert.deepEqual(querySelectorAllSiteAware('pre'), [lightPre, shadowPre]);

  setHost('gemini.google.com');
  assert.deepEqual(querySelectorAllSiteAware('pre'), [lightPre]);
  assert.deepEqual(querySelectorAllSiteAware('bad['), []);
});

test('createDeepShadowObserver uses a single MutationObserver, discovers initial async custom-element ShadowRoots, skips extension hosts, and disconnects cleanly', async () => {
  g.MutationObserver = MockMutationObserver;

  const doc = new MockDocument();
  const body = new MockElement('body', {}, doc);
  doc.body = body;

  const existingHost = new MockElement('ucs-conversation', {}, body);
  const existingShadow = existingHost.attachShadow();

  // Un-upgraded Lit custom element inside existingShadow whose ShadowRoot mounts asynchronously.
  const asyncCustomEl = new MockElement('ucs-code-block', {}, existingShadow);

  // Own-extension host ShadowRoot must NOT be observed.
  const extHost = new MockElement('div', { id: 'mcp-sidebar-shadow-host' }, body);
  const extShadow = extHost.attachShadow();

  const received: MutationRecord[][] = [];
  const handle = createDeepShadowObserver(records => received.push(records), body as unknown as Node);

  // Exactly one shared MutationObserver instance observes root + non-extension ShadowRoots.
  assert.equal(MockMutationObserver.instances.length, 1);
  const obs = MockMutationObserver.instances[0];
  assert.deepEqual(obs.observedTargets, [body, existingShadow]);
  assert.ok(!obs.observedTargets.includes(extShadow as unknown as Node));

  // Simulate Lit upgrading `asyncCustomEl` and attaching its ShadowRoot before microtask runs.
  const asyncShadow = asyncCustomEl.attachShadow();
  await Promise.resolve();

  assert.equal(MockMutationObserver.instances.length, 1);
  assert.ok(obs.observedTargets.includes(asyncShadow as unknown as Node));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], []);

  // Dynamically added node attaches its ShadowRoot on the same observer.
  const dynamicHost = new MockElement('ucs-chat-message', {}, existingShadow);
  const dynamicShadow = dynamicHost.attachShadow();
  obs.trigger([{ type: 'childList', addedNodes: [dynamicHost as unknown as Node] }]);
  assert.equal(MockMutationObserver.instances.length, 1);
  assert.ok(obs.observedTargets.includes(dynamicShadow as unknown as Node));
  assert.equal(received.length, 2);

  // Disconnect detaches the single observer and blocks further callbacks.
  handle.disconnect();
  assert.equal(obs.disconnectCalls, 1);
  obs.trigger([{ type: 'childList', addedNodes: [] }]);
  assert.equal(received.length, 2);
});

/**
 * doc
 *  ├─ msg-1 >> [s1] ├─ pre
 *  │                └─ code >> [s1n]
 *  ├─ mcp-sidebar-shadow-host >> [ext]   (own extension host, skipped)
 *  ├─ msg-2 >> [s2] └─ cyclic (shadowRoot -> s1)
 *  └─ msg-3 >> [s3]
 */
const buildRootOrderTree = () => {
  const doc = new MockDocument();
  const msg1 = new MockElement('ucs-chat-message', { id: 'msg-1' }, doc);
  const s1 = msg1.attachShadow();
  new MockElement('pre', {}, s1);
  const nestedHost = new MockElement('ucs-code-block', {}, s1);
  const s1n = nestedHost.attachShadow();

  const extHost = new MockElement('div', { id: 'mcp-sidebar-shadow-host' }, doc);
  const ext = extHost.attachShadow();

  const msg2 = new MockElement('ucs-chat-message', { id: 'msg-2' }, doc);
  const s2 = msg2.attachShadow();
  const cyclic = new MockElement('div', {}, s2);
  cyclic.shadowRoot = s1;

  const msg3 = new MockElement('ucs-chat-message', { id: 'msg-3' }, doc);
  const s3 = msg3.attachShadow();

  return { doc, s1, s1n, ext, s2, s3 };
};

test('collectShadowRoots returns root + reachable ShadowRoots in pre-order DFS order, skipping own-extension hosts and cycles', () => {
  const { doc, s1, s1n, ext, s2, s3 } = buildRootOrderTree();

  // Explicit non-document root: uncached walk.
  const roots = collectShadowRoots(doc as unknown as ParentNode);
  assert.deepEqual(roots, [doc, s1, s1n, s2, s3]);
  assert.ok(!roots.includes(ext as unknown as ParentNode));

  // Default document root produces the identical order.
  setDocument(doc);
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s2, s3]);

  // No document -> empty list.
  setDocument(undefined);
  assert.deepEqual(collectShadowRoots(), []);
});

test('collectShadowRoots caches the default document walk, honours bypassCache and invalidateShadowRootCache, and never caches explicit roots', () => {
  const { doc, s1, s1n, s2, s3 } = buildRootOrderTree();
  setDocument(doc);

  const first = collectShadowRoots();
  assert.deepEqual(first, [doc, s1, s1n, s2, s3]);

  // Mutating the returned copy must not corrupt the cache.
  first.length = 0;

  // A ShadowRoot attached after the walk is not visible while the cache is warm.
  const lateHost = new MockElement('ucs-summary', {}, doc);
  const lateShadow = lateHost.attachShadow();
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s2, s3]);

  // Explicit (non-document) roots always walk fresh.
  assert.deepEqual(collectShadowRoots(s1 as unknown as ParentNode), [s1, s1n]);

  // bypassCache forces a fresh walk and refreshes the cache.
  assert.deepEqual(collectShadowRoots(undefined, true), [doc, s1, s1n, s2, s3, lateShadow]);
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s2, s3, lateShadow]);

  // invalidateShadowRootCache drops the cache.
  const lateHost2 = new MockElement('ucs-summary', {}, doc);
  const lateShadow2 = lateHost2.attachShadow();
  assert.ok(!collectShadowRoots().includes(lateShadow2 as unknown as ParentNode));
  invalidateShadowRootCache();
  assert.ok(collectShadowRoots().includes(lateShadow2 as unknown as ParentNode));

  // Deep queries on the default document reuse the same cached root list.
  const lateHost3 = new MockElement('ucs-summary', {}, doc);
  const lateShadow3 = lateHost3.attachShadow();
  new MockElement('pre', { id: 'late-pre' }, lateShadow3);
  assert.equal(querySelectorDeep('#late-pre'), null);
  invalidateShadowRootCache();
  assert.ok(querySelectorDeep('#late-pre'));
});

test('collectShadowRoots cache expires after the 250 ms TTL', async () => {
  const { doc, s1, s1n, s2, s3 } = buildRootOrderTree();
  setDocument(doc);
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s2, s3]);

  const lateHost = new MockElement('ucs-summary', {}, doc);
  const lateShadow = lateHost.attachShadow();
  assert.ok(!collectShadowRoots().includes(lateShadow as unknown as ParentNode));

  // Still warm under the 250 ms TTL.
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.ok(!collectShadowRoots().includes(lateShadow as unknown as ParentNode));

  // Expired past 250 ms TTL.
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.ok(collectShadowRoots().includes(lateShadow as unknown as ParentNode));
});

test('collectShadowRoots filters detached roots out of cached results', () => {
  const { doc, s1, s1n, s2, s3 } = buildRootOrderTree();
  setDocument(doc);
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s2, s3]);

  // Simulate Lit tearing down msg-2 (its ShadowRoot becomes disconnected) inside the TTL window.
  s2.isConnected = false;
  assert.deepEqual(collectShadowRoots(), [doc, s1, s1n, s3]);
});

test('createDeepShadowObserver invalidates the cached root list when it attaches a new ShadowRoot', () => {
  g.MutationObserver = MockMutationObserver;

  const doc = new MockDocument();
  const body = new MockElement('body', {}, doc);
  doc.body = body;
  const existingHost = new MockElement('ucs-conversation', {}, body);
  const existingShadow = existingHost.attachShadow();
  setDocument(doc);

  const handle = createDeepShadowObserver(() => {}, body as unknown as Node);
  const obs = MockMutationObserver.instances[0];

  // Warm the cache after the observer finished its initial scan.
  assert.deepEqual(collectShadowRoots(), [doc, existingShadow]);

  const dynamicHost = new MockElement('ucs-chat-message', {}, existingShadow);
  const dynamicShadow = dynamicHost.attachShadow();
  assert.deepEqual(collectShadowRoots(), [doc, existingShadow]);

  // Observer attaches the new ShadowRoot -> cache dropped -> next collect sees it without bypass.
  obs.trigger([{ type: 'childList', addedNodes: [dynamicHost as unknown as Node] }]);
  assert.deepEqual(collectShadowRoots(), [doc, existingShadow, dynamicShadow]);

  handle.disconnect();
});
