/**
 * Shadow DOM traversal and deep observation utilities for Web-Component-based
 * chat surfaces (notably Gemini Enterprise Business at business.gemini.google,
 * which mounts its composer and conversation tree across hundreds of open Lit
 * ShadowRoots).
 */

export const GEMINI_BUSINESS_HOST = 'business.gemini.google';

const ELEMENT_NODE = 1;
const DOCUMENT_NODE = 9;
const DOCUMENT_FRAGMENT_NODE = 11;

export function isGeminiBusinessHost(): boolean {
  if (typeof location === 'undefined') return false;
  return location.hostname.toLowerCase() === GEMINI_BUSINESS_HOST;
}

const isOwnExtensionHost = (el: Element): boolean => {
  const id = el.id || '';
  if (id.startsWith('mcp-') || id.includes('superassistant') || id.includes('sidebar-shadow-host')) {
    return true;
  }
  if (el.classList.contains('function-block')) return true;
  if (el.hasAttribute('data-mcp-extension-root')) return true;
  return false;
};

const SHADOW_ROOT_CACHE_TTL_MS = 250;
const MAX_COLLECTED_ROOTS = 4000;

interface ShadowRootCacheEntry {
  root: ParentNode;
  roots: ParentNode[];
  at: number;
}

let shadowRootCache: ShadowRootCacheEntry | null = null;

// Reusable scratch buffers for synchronous DFS walks to avoid per-walk Set/Array allocations.
const walkVisited = new Set<ParentNode>();
const walkStack: ParentNode[] = [];

const nowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

const isDefaultDocumentRoot = (root: ParentNode): boolean =>
  typeof document !== 'undefined' && root === (document as unknown as ParentNode);

/** Drop the cached ShadowRoot list so the next `collectShadowRoots()` call re-walks the page. */
export function invalidateShadowRootCache(): void {
  shadowRootCache = null;
}

const walkShadowRoots = (root: ParentNode): ParentNode[] => {
  const roots: ParentNode[] = [];
  walkVisited.clear();
  walkStack.length = 0;
  walkStack.push(root);

  try {
    while (walkStack.length > 0 && roots.length < MAX_COLLECTED_ROOTS) {
      const current = walkStack.pop()!;
      if (walkVisited.has(current)) continue;
      walkVisited.add(current);
      roots.push(current);

      let elements: ArrayLike<Element>;
      try {
        elements = current.querySelectorAll('*');
      } catch {
        continue;
      }
      // Push in reverse document order so pops visit hosts in pre-order DFS document order.
      for (let i = elements.length - 1; i >= 0; i--) {
        const el = elements[i];
        const sr = el.shadowRoot;
        if (sr && !walkVisited.has(sr) && !isOwnExtensionHost(el)) {
          walkStack.push(sr);
        }
      }
    }
  } finally {
    walkVisited.clear();
    walkStack.length = 0;
  }

  return roots;
};

/**
 * Internal read-only accessor for the default `document` root list. Avoids copying the cached
 * array on read-only internal traversals (`querySelectorDeep` / `querySelectorAllDeep`).
 */
const getCachedDocumentShadowRoots = (root: ParentNode, bypassCache: boolean = false): readonly ParentNode[] => {
  if (!bypassCache && shadowRootCache && shadowRootCache.root === root) {
    if (nowMs() - shadowRootCache.at < SHADOW_ROOT_CACHE_TTL_MS) {
      return shadowRootCache.roots;
    }
  }

  const roots = walkShadowRoots(root);
  shadowRootCache = { root, roots, at: nowMs() };
  return roots;
};

/**
 * Collect `root` plus every reachable open ShadowRoot below it (skipping own-extension hosts and
 * cycles, bounded at 4000 roots) in pre-order DFS document order. Each element belongs to exactly
 * one root tree, so one walk is O(N) in page elements.
 *
 * For the default `document` root the list is cached for 250 ms so several deep queries within one
 * tick share a single walk. The cache is dropped when `createDeepShadowObserver` attaches a new
 * ShadowRoot or `invalidateShadowRootCache()` is called; detached roots are filtered from cached
 * results. `bypassCache` forces a fresh walk (and refreshes the cache for `document`).
 */
export function collectShadowRoots(
  root: ParentNode | undefined = typeof document !== 'undefined' ? (document as unknown as ParentNode) : undefined,
  bypassCache: boolean = false,
): ParentNode[] {
  if (!root) return [];

  if (isDefaultDocumentRoot(root)) {
    const cached = getCachedDocumentShadowRoots(root, bypassCache);
    const len = cached.length;
    let hasDetached = false;
    for (let i = 0; i < len; i++) {
      const r = cached[i];
      if (r !== root && (r as unknown as Node).isConnected === false) {
        hasDetached = true;
        break;
      }
    }
    if (!hasDetached) {
      return cached.slice();
    }
    const out: ParentNode[] = [];
    for (let i = 0; i < len; i++) {
      const r = cached[i];
      if (r === root || (r as unknown as Node).isConnected !== false) {
        out.push(r);
      }
    }
    return out;
  }

  return walkShadowRoots(root);
}

/**
 * Find the first element matching `selector` within `root` or any descendant open ShadowRoot
 * in pre-order depth-first document order.
 */
export function querySelectorDeep<T extends Element = HTMLElement>(
  selector: string,
  root: ParentNode | undefined = typeof document !== 'undefined' ? document : undefined,
): T | null {
  if (!root) return null;

  if (isDefaultDocumentRoot(root)) {
    const roots = getCachedDocumentShadowRoots(root);
    for (let i = 0; i < roots.length; i++) {
      const r = roots[i];
      if (r !== root && (r as unknown as Node).isConnected === false) continue;
      try {
        const hit = r.querySelector<T>(selector);
        if (hit) return hit;
      } catch {
        return null;
      }
    }
    return null;
  }

  const stack: ParentNode[] = [root];
  const visited = new Set<ParentNode>();

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);

    try {
      const hit = current.querySelector<T>(selector);
      if (hit) return hit;
    } catch {
      return null;
    }

    const elements = current.querySelectorAll('*');
    for (let i = elements.length - 1; i >= 0; i--) {
      const el = elements[i];
      const sr = el.shadowRoot;
      if (sr && !visited.has(sr) && !isOwnExtensionHost(el)) {
        stack.push(sr);
      }
    }
  }

  return null;
}

/**
 * Collect all elements matching `selector` across `root` and every descendant open ShadowRoot
 * in pre-order depth-first document order.
 */
export function querySelectorAllDeep<T extends Element = HTMLElement>(
  selector: string,
  root: ParentNode | undefined = typeof document !== 'undefined' ? document : undefined,
): T[] {
  if (!root) return [];

  const results: T[] = [];
  const seen = new Set<Element>();

  if (isDefaultDocumentRoot(root)) {
    const roots = getCachedDocumentShadowRoots(root);
    for (let r = 0; r < roots.length; r++) {
      const currentRoot = roots[r];
      if (currentRoot !== root && (currentRoot as unknown as Node).isConnected === false) continue;
      try {
        const matches = currentRoot.querySelectorAll<T>(selector);
        for (let i = 0; i < matches.length; i++) {
          const m = matches[i];
          if (!seen.has(m)) {
            seen.add(m);
            results.push(m);
          }
        }
      } catch {
        return results;
      }
    }
    return results;
  }

  const visitedRoots = new Set<ParentNode>();
  const stack: ParentNode[] = [root];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visitedRoots.has(current)) continue;
    visitedRoots.add(current);

    try {
      const matches = current.querySelectorAll<T>(selector);
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (!seen.has(m)) {
          seen.add(m);
          results.push(m);
        }
      }
    } catch {
      return results;
    }

    const elements = current.querySelectorAll('*');
    for (let i = elements.length - 1; i >= 0; i--) {
      const el = elements[i];
      const sr = el.shadowRoot;
      if (sr && !visitedRoots.has(sr) && !isOwnExtensionHost(el)) {
        stack.push(sr);
      }
    }
  }

  return results;
}

/**
 * Walk upward from `el` crossing ShadowRoot boundaries (`ShadowRoot.host`) until
 * an ancestor matches `selector`.
 */
export function closestAcrossShadow<T extends Element = HTMLElement>(
  el: Node | null,
  selector: string,
): T | null {
  let cur: Node | null = el;
  let guard = 0;
  while (cur && guard < 128) {
    guard++;
    if (cur.nodeType === ELEMENT_NODE) {
      const element = cur as Element;
      try {
        if (element.matches(selector)) return element as T;
      } catch {
        return null;
      }
      cur = element.parentNode;
    } else if (cur.nodeType === DOCUMENT_FRAGMENT_NODE && 'host' in cur) {
      cur = (cur as ShadowRoot).host;
    } else {
      cur = cur.parentNode;
    }
  }
  return null;
}

/**
 * On business.gemini.google, room chats use `ucs-chat-message` with `message?.type === 'query'`,
 * while 1-on-1 `ucs-conversation` chats render user prompts inside `.question-block` / `.question-wrapper`.
 */
export function isInsideGeminiBusinessUserMessage(el: Element): boolean {
  if (!isGeminiBusinessHost()) return false;
  const msg = closestAcrossShadow<HTMLElement & { message?: { type?: string } }>(el, 'ucs-chat-message');
  if (msg?.message?.type === 'query') return true;
  return Boolean(closestAcrossShadow(el, '.question-block, .question-wrapper'));
}

/**
 * Query inside the node's own ShadowRoot/Document (and host `parentElement.shadowRoot` for
 * slotted Light-DOM children such as `<pre>` inside `<ucs-code-block>`) first; fall back to
 * a deep search on Shadow-DOM hosts (business.gemini.google) or `document.querySelector` elsewhere.
 */
export function querySelectorInNodeRootOrDeep<T extends Element = HTMLElement>(
  node: Node | null | undefined,
  selector: string,
): T | null {
  if (node) {
    const root = node.getRootNode();
    if (root && 'querySelector' in root) {
      try {
        const local = (root as ParentNode).querySelector<T>(selector);
        if (local) return local;
      } catch {
        // ignore invalid selector here
      }
    }
    if (node.nodeType === ELEMENT_NODE) {
      const hostShadow = (node as Element).parentElement?.shadowRoot;
      if (hostShadow) {
        try {
          const hostHit = hostShadow.querySelector<T>(selector);
          if (hostHit) return hostHit;
        } catch {
          // ignore invalid selector here
        }
      }
    }
  }
  if (typeof document === 'undefined') return null;
  if (isGeminiBusinessHost()) {
    return querySelectorDeep<T>(selector, document);
  }
  try {
    return document.querySelector<T>(selector);
  } catch {
    return null;
  }
}

/**
 * Query all matching elements across open ShadowRoots on business.gemini.google,
 * or standard document.querySelectorAll on regular Light-DOM sites.
 */
export function querySelectorAllSiteAware<T extends Element = HTMLElement>(selector: string): T[] {
  if (typeof document === 'undefined') return [];
  if (isGeminiBusinessHost()) {
    return querySelectorAllDeep<T>(selector, document);
  }
  try {
    return Array.from(document.querySelectorAll<T>(selector));
  } catch {
    return [];
  }
}

export interface DeepShadowObserverHandle {
  disconnect: () => void;
}

/**
 * Observes `root` and every descendant open ShadowRoot (including ShadowRoots mounted
 * dynamically later by Lit/Web Components) with a single shared MutationObserver and
 * disconnect handle.
 */
export function createDeepShadowObserver(
  onMutations: (mutations: MutationRecord[]) => void,
  root: Node | null | undefined = typeof document !== 'undefined' ? document.body : null,
  options: MutationObserverInit = { childList: true, subtree: true, characterData: true },
): DeepShadowObserverHandle {
  if (!root || typeof MutationObserver === 'undefined') {
    return { disconnect: () => {} };
  }

  const observedRoots = new WeakSet<Node>();
  const pendingCustomElements = new WeakSet<Element>();
  const pendingUpgradeBatch: Element[] = [];
  let upgradeFlushScheduled = false;
  let disconnected = false;

  const flushPendingUpgrades = (): void => {
    upgradeFlushScheduled = false;
    if (disconnected) {
      pendingUpgradeBatch.length = 0;
      return;
    }
    const batch = pendingUpgradeBatch.splice(0, pendingUpgradeBatch.length);
    let attachedAny = false;
    for (let i = 0; i < batch.length; i++) {
      const el = batch[i];
      pendingCustomElements.delete(el);
      if (!el.isConnected || !el.shadowRoot || observedRoots.has(el.shadowRoot)) continue;
      attachToNode(el.shadowRoot);
      scanRootChildren(el.shadowRoot);
      attachedAny = true;
    }
    if (attachedAny && !disconnected) {
      onMutations([]);
    }
  };

  const observer = new MutationObserver(mutations => {
    if (disconnected) return;

    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.type === 'childList' && m.addedNodes.length > 0) {
        for (let j = 0; j < m.addedNodes.length; j++) {
          const added = m.addedNodes[j];
          if (added.nodeType === ELEMENT_NODE) {
            scanSubtreeForShadowRoots(added as Element);
          }
        }
      }
    }

    onMutations(mutations);
  });

  const attachToNode = (target: Node): void => {
    if (disconnected || observedRoots.has(target)) return;
    observedRoots.add(target);
    observer.observe(target, options);
    if (target !== root) {
      // A newly observed ShadowRoot changes the reachable root set.
      invalidateShadowRootCache();
    }
  };

  const inspectElement = (el: Element): void => {
    if (disconnected || isOwnExtensionHost(el)) return;
    if (el.shadowRoot) {
      if (!observedRoots.has(el.shadowRoot)) {
        attachToNode(el.shadowRoot);
        scanRootChildren(el.shadowRoot);
      }
    } else if (el.tagName && el.tagName.includes('-') && !pendingCustomElements.has(el)) {
      pendingCustomElements.add(el);
      pendingUpgradeBatch.push(el);
      // Coalesce async Lit custom-element ShadowRoot upgrades into a single microtask flush.
      if (!upgradeFlushScheduled) {
        upgradeFlushScheduled = true;
        queueMicrotask(flushPendingUpgrades);
      }
    }
  };

  const scanRootChildren = (container: ParentNode): void => {
    if (container.nodeType === ELEMENT_NODE && (container as Element).childElementCount === 0) {
      return;
    }
    const all = container.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      inspectElement(all[i]);
    }
  };

  const scanSubtreeForShadowRoots = (element: Element): void => {
    if (disconnected || isOwnExtensionHost(element)) return;
    inspectElement(element);
    if (element.childElementCount !== 0) {
      scanRootChildren(element);
    }
  };

  attachToNode(root);
  if (
    root.nodeType === ELEMENT_NODE ||
    root.nodeType === DOCUMENT_NODE ||
    root.nodeType === DOCUMENT_FRAGMENT_NODE
  ) {
    scanRootChildren(root as ParentNode);
  }

  return {
    disconnect: () => {
      disconnected = true;
      observer.disconnect();
    },
  };
}
