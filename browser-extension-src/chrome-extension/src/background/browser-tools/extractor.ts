/**
 * Self-contained page extractors injected into target tabs via
 * `chrome.scripting.executeScript({ func })`. Chrome serializes these functions
 * and runs them in the page context, so they MUST NOT reference any import,
 * module-scope variable, or closure — everything they need is passed as args.
 */

export interface ExtractedContent {
  title: string;
  url: string;
  content: string;
  truncated: boolean;
}

export interface ExtractedSelection {
  title: string;
  url: string;
  selection: string;
}

/** Readability-style main-content extraction. Runs in the page. */
export function extractReadableContent(
  mode: 'article' | 'full_text',
  maxChars: number,
  includeLinks = true,
): ExtractedContent {
  const stripSelectors = 'script,style,noscript,nav,header,footer,aside,svg,iframe,form,button,template';
  const clean = (root: Element): string => {
    const clone = root.cloneNode(true) as Element;
    clone.querySelectorAll(stripSelectors).forEach(n => n.remove());
    if (includeLinks) {
      // Inline surviving anchors as markdown [text](absolute-url). stripSelectors
      // omits `a`, so nav/footer/aside menu links are already gone above.
      const MAX_LINKS = 100;
      const pageBase = location.href.split('#')[0];
      const seen = new Set<string>();
      let n = 0;
      clone.querySelectorAll('a[href]').forEach(a => {
        if (n >= MAX_LINKS) return;
        const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) return; // image-only / empty
        const raw = a.getAttribute('href') || '';
        let abs: string;
        try {
          abs = new URL(raw, location.href).href;
        } catch {
          return;
        }
        if (!/^https?:/i.test(abs)) return; // skip javascript:/mailto:/tel:
        if (abs.split('#')[0] === pageBase) return; // skip in-page anchors
        if (text === abs) return; // text already is the url
        if (seen.has(abs)) return; // dedupe hrefs (keep first)
        seen.add(abs);
        n++;
        a.replaceWith(document.createTextNode(` [${text}](${abs}) `));
      });
    }
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  };

  let root: Element = document.body;
  if (mode === 'article') {
    const articles = document.querySelectorAll('article');
    const main = document.querySelector('main') || document.querySelector('[role="main"]');
    if (articles.length === 1) {
      root = articles[0];
    } else if (articles.length > 1) {
      // Feed pages (X/Threads/Mastodon) wrap every post AND reply in its own
      // <article>; the first one is just the head post. Use the shared
      // container so replies are included, in DOM order.
      root = main || document.body;
    } else if (main) {
      root = main;
    } else {
      // ponytail: paragraph-density heuristic for the largest coherent text block.
      // Upgrade to a real readability port only if extraction quality complaints show up.
      let best: Element | null = null;
      let bestScore = 0;
      document.querySelectorAll('div,section,article,main').forEach(el => {
        let score = 0;
        el.querySelectorAll(':scope > p, :scope > h1, :scope > h2, :scope > h3, :scope > ul, :scope > ol').forEach(
          p => {
            score += (p.textContent || '').length;
          },
        );
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      });
      if (best && bestScore > 200) root = best;
    }
  }

  const full = clean(root);
  const truncated = full.length > maxChars;
  return {
    title: document.title,
    url: location.href,
    content: truncated ? full.slice(0, maxChars) : full,
    truncated,
  };
}

/** Current selection text. Runs in the page. */
export function extractSelection(): ExtractedSelection {
  const sel = window.getSelection();
  return {
    title: document.title,
    url: location.href,
    selection: sel ? sel.toString().replace(/\s+/g, ' ').trim() : '',
  };
}

export interface SnapshotRow {
  index: number;
  tag: string;
  type: string;
  label: string;
}

export interface InteractiveSnapshot {
  title: string;
  url: string;
  elements: SnapshotRow[];
}

/**
 * Tag visible interactive elements with data-mcp-idx and return a compact list.
 * Attributes persist in the page so a later doInteract() can target by index
 * across executeScript round trips. Runs in the page — self-contained.
 */
export function snapshotInteractive(maxElements: number, query: string, scope: string): InteractiveSnapshot {
  // Clear stale indices from any previous snapshot before re-tagging.
  document.querySelectorAll('[data-mcp-idx]').forEach(el => el.removeAttribute('data-mcp-idx'));
  let root: Document | Element = document;
  if (scope) {
    try {
      root = document.querySelector(scope) || document;
    } catch (e) {
      root = document;
    }
  }
  const sel =
    'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[contenteditable="true"]';
  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  // Role-aware type: prefer explicit ARIA role, else map the tag/input to an implicit role.
  const typeOf = (el: Element): string => {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'input') return el.getAttribute('type') || 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (el.getAttribute('contenteditable') === 'true') return 'textbox';
    return el.getAttribute('type') || '';
  };
  const q = (query || '').toLowerCase();
  const rows: SnapshotRow[] = [];
  let i = 0;
  root.querySelectorAll(sel).forEach(el => {
    if (i >= maxElements || !isVisible(el)) return;
    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el as HTMLInputElement).value ||
      el.textContent ||
      el.getAttribute('name') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (q && label.toLowerCase().indexOf(q) < 0) return;
    el.setAttribute('data-mcp-idx', String(i));
    rows.push({ index: i, tag: el.tagName.toLowerCase(), type: typeOf(el), label });
    i++;
  });
  return { title: document.title, url: location.href, elements: rows };
}

export interface InteractResult {
  ok: boolean;
  note: string;
  url: string;
  title: string;
  urlChanged?: boolean;
  value?: string;
  x?: number;
  y?: number;
  rect?: { left: number; top: number; width: number; height: number };
}

/**
 * Perform one interaction on an element targeted by data-mcp-idx, CSS selector,
 * or explicit viewport coordinates. Runs in the page — 100% self-contained
 * (no imports, no module-scope variables, no `.innerHTML`).
 */
export async function doInteract(
  action: string,
  index: number | string | null,
  selector: string | null,
  value: string | null,
  modifiers: string[] | null,
  getKind: string | null,
  attrName: string | null,
  cursorMode?: 'fast' | 'normal' | 'off',
  coords?: {
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    toIndex?: number | null;
    toSelector?: string | null;
  } | null,
): Promise<InteractResult> {
  const before = location.href;
  const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 720;
  const mode: 'fast' | 'normal' | 'off' =
    cursorMode === 'normal' || cursorMode === 'off' || cursorMode === 'fast' ? cursorMode : 'fast';

  const clampPt = (px: number, py: number): { x: number; y: number } => ({
    x: Math.round(Math.min(Math.max(Number.isFinite(px) ? px : vw / 2, 0), Math.max(0, vw - 1))) || 0,
    y: Math.round(Math.min(Math.max(Number.isFinite(py) ? py : vh / 2, 0), Math.max(0, vh - 1))) || 0,
  });

  const findEl = (idx: number | string | null | undefined, sel: string | null | undefined): Element | null => {
    let found: Element | null = null;
    if (idx != null && idx !== '') {
      found = document.querySelector('[data-mcp-idx="' + String(idx) + '"]');
    }
    if (!found && sel) {
      try {
        found = document.querySelector(sel);
      } catch {
        /* invalid selector */
      }
    }
    return found;
  };

  const scrollCenter = (target: Element) => {
    const html = target as HTMLElement;
    if (typeof html.scrollIntoView !== 'function') return;
    try {
      html.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    } catch {
      try {
        html.scrollIntoView({ block: 'center' });
      } catch {
        /* ignore */
      }
    }
  };

  const getRectAndCenter = (
    target: Element,
  ): { x: number; y: number; rect: { left: number; top: number; width: number; height: number } } => {
    const r = target.getBoundingClientRect();
    const rect = {
      left: Math.round(r.left * 100) / 100,
      top: Math.round(r.top * 100) / 100,
      width: Math.round(r.width * 100) / 100,
      height: Math.round(r.height * 100) / 100,
    };
    const visLeft = Math.max(0, r.left);
    const visRight = Math.min(vw, r.left + r.width);
    const visTop = Math.max(0, r.top);
    const visBottom = Math.min(vh, r.top + r.height);
    const rawX = visRight > visLeft ? (visLeft + visRight) / 2 : r.left + r.width / 2;
    const rawY = visBottom > visTop ? (visTop + visBottom) / 2 : r.top + r.height / 2;
    const pt = clampPt(rawX, rawY);
    return { x: pt.x, y: pt.y, rect };
  };

  const ensureCursorOverlay = () => {
    const mountTarget = document.documentElement || document.body;
    if (!mountTarget) return null;
    let host = document.getElementById('mcp-ge-ai-cursor-host') as HTMLElement | null;
    if (host && (!host.shadowRoot || !host.shadowRoot.querySelector('.mcp-ai-root'))) {
      host.remove();
      host = null;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = 'mcp-ge-ai-cursor-host';
      host.setAttribute('data-mcp-ai-cursor', 'true');
      host.setAttribute('aria-hidden', 'true');
      host.style.position = 'fixed';
      host.style.inset = '0';
      host.style.pointerEvents = 'none';
      host.style.zIndex = '2147483647';
      host.style.margin = '0';
      host.style.padding = '0';
      host.style.border = '0';
      host.style.background = 'transparent';
      host.style.overflow = 'visible';

      const shadow = host.attachShadow({ mode: 'open' });
      const styleEl = document.createElement('style');
      styleEl.textContent = [
        ':host { all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }',
        '.mcp-ai-root { position: fixed; inset: 0; pointer-events: none; opacity: 1; transition: opacity 240ms ease; }',
        '.mcp-ai-highlight { position: fixed; box-sizing: border-box; border: 2px solid rgba(56, 189, 248, 0.92); background: rgba(56, 189, 248, 0.11); border-radius: 6px; box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.35), 0 0 18px rgba(56, 189, 248, 0.35); opacity: 0; transition: opacity 140ms ease, left 90ms ease, top 90ms ease, width 90ms ease, height 90ms ease; }',
        '.mcp-ai-highlight.mcp-ai-typing { border-color: rgba(168, 85, 247, 0.95); background: rgba(168, 85, 247, 0.13); box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.42), 0 0 22px rgba(168, 85, 247, 0.56); animation: mcp-ai-typing-glow 900ms ease-in-out infinite; }',
        '.mcp-ai-pointer { position: fixed; left: 0; top: 0; pointer-events: none; will-change: transform; transform-origin: 0 0; }',
        '.mcp-ai-arrow { display: block; width: 24px; height: 24px; overflow: visible; filter: drop-shadow(0 2px 8px rgba(56, 189, 248, 0.72)) drop-shadow(0 1px 2px rgba(15, 23, 42, 0.55)); transition: transform 100ms ease; }',
        '.mcp-ai-pointer.mcp-ai-clicking .mcp-ai-arrow { transform: scale(0.84); }',
        '.mcp-ai-badge { position: absolute; left: 19px; top: 18px; display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; background: rgba(15, 23, 42, 0.92); border: 1px solid rgba(56, 189, 248, 0.65); color: #f8fafc; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 11px; font-weight: 600; line-height: 1.25; letter-spacing: 0.015em; white-space: nowrap; box-shadow: 0 4px 14px rgba(15, 23, 42, 0.36), 0 0 12px rgba(56, 189, 248, 0.28); }',
        '.mcp-ai-badge.mcp-ai-badge-typing { border-color: rgba(168, 85, 247, 0.85); box-shadow: 0 4px 14px rgba(15, 23, 42, 0.36), 0 0 14px rgba(168, 85, 247, 0.45); }',
        '.mcp-ai-dot { width: 6px; height: 6px; border-radius: 999px; background: #38bdf8; box-shadow: 0 0 8px #38bdf8; flex-shrink: 0; }',
        '.mcp-ai-badge.mcp-ai-badge-typing .mcp-ai-dot { background: #c084fc; box-shadow: 0 0 8px #c084fc; }',
        '.mcp-ai-ripple { position: fixed; left: 0; top: 0; width: 14px; height: 14px; margin-left: -7px; margin-top: -7px; border-radius: 999px; border: 2px solid rgba(56, 189, 248, 0.95); background: rgba(56, 189, 248, 0.22); box-shadow: 0 0 14px rgba(56, 189, 248, 0.6); pointer-events: none; opacity: 0; transform: scale(0.4); }',
        '.mcp-ai-ripple.mcp-ai-ripple-active { animation: mcp-ai-ripple-pulse 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards; }',
        '@keyframes mcp-ai-ripple-pulse { 0% { opacity: 0.95; transform: scale(0.4); } 100% { opacity: 0; transform: scale(3.1); } }',
        '@keyframes mcp-ai-typing-glow { 0%, 100% { box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.35), 0 0 16px rgba(168, 85, 247, 0.45); } 50% { box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.6), 0 0 26px rgba(168, 85, 247, 0.72); } }',
      ].join('\n');

      const rootEl = document.createElement('div');
      rootEl.className = 'mcp-ai-root';

      const highlightEl = document.createElement('div');
      highlightEl.className = 'mcp-ai-highlight';

      const rippleEl = document.createElement('div');
      rippleEl.className = 'mcp-ai-ripple';

      const pointerEl = document.createElement('div');
      pointerEl.className = 'mcp-ai-pointer';

      const svgNs = 'http://www.w3.org/2000/svg';
      const svgEl = document.createElementNS(svgNs, 'svg');
      svgEl.setAttribute('class', 'mcp-ai-arrow');
      svgEl.setAttribute('viewBox', '0 0 24 24');
      svgEl.setAttribute('width', '24');
      svgEl.setAttribute('height', '24');

      const pathEl = document.createElementNS(svgNs, 'path');
      pathEl.setAttribute('d', 'M1 1 L1 18.5 L5.8 14.3 L9.3 21.8 L12.1 20.5 L8.6 13.1 L15.2 13.1 Z');
      pathEl.setAttribute('fill', '#38bdf8');
      pathEl.setAttribute('stroke', '#ffffff');
      pathEl.setAttribute('stroke-width', '1.6');
      pathEl.setAttribute('stroke-linejoin', 'round');
      svgEl.appendChild(pathEl);

      const badgeEl = document.createElement('div');
      badgeEl.className = 'mcp-ai-badge';

      const dotEl = document.createElement('span');
      dotEl.className = 'mcp-ai-dot';

      const labelEl = document.createElement('span');
      labelEl.className = 'mcp-ai-label';
      labelEl.textContent = 'AI';

      badgeEl.appendChild(dotEl);
      badgeEl.appendChild(labelEl);
      pointerEl.appendChild(svgEl);
      pointerEl.appendChild(badgeEl);

      rootEl.appendChild(highlightEl);
      rootEl.appendChild(rippleEl);
      rootEl.appendChild(pointerEl);

      shadow.appendChild(styleEl);
      shadow.appendChild(rootEl);
      mountTarget.appendChild(host);
    }

    const shadow = host.shadowRoot!;
    return {
      host,
      rootEl: shadow.querySelector('.mcp-ai-root') as HTMLElement,
      highlightEl: shadow.querySelector('.mcp-ai-highlight') as HTMLElement,
      rippleEl: shadow.querySelector('.mcp-ai-ripple') as HTMLElement,
      pointerEl: shadow.querySelector('.mcp-ai-pointer') as HTMLElement,
      badgeEl: shadow.querySelector('.mcp-ai-badge') as HTMLElement,
      labelEl: shadow.querySelector('.mcp-ai-label') as HTMLElement,
    };
  };

  const scheduleCursorFade = (overlay: NonNullable<ReturnType<typeof ensureCursorOverlay>>) => {
    const win = window as unknown as Record<string, unknown>;
    if (win.__mcpAiCursorFadeTimer != null) {
      clearTimeout(win.__mcpAiCursorFadeTimer as ReturnType<typeof setTimeout>);
    }
    win.__mcpAiCursorFadeTimer = setTimeout(() => {
      overlay.rootEl.style.opacity = '0';
      overlay.highlightEl.style.opacity = '0';
      win.__mcpAiCursorFadeTimer = null;
    }, 1500);
  };

  const animateCursor = async (
    targetX: number,
    targetY: number,
    actionLabel: string,
    rect: { left: number; top: number; width: number; height: number } | null,
    isClick: boolean,
    skipAutoFade = false,
  ): Promise<void> => {
    const win = window as unknown as Record<string, unknown>;
    const pt = clampPt(targetX, targetY);

    if (typeof win.__mcpAiCursorAnimCancel === 'function') {
      try {
        (win.__mcpAiCursorAnimCancel as () => void)();
      } catch {
        /* ignore */
      }
      win.__mcpAiCursorAnimCancel = null;
    }
    if (win.__mcpAiCursorFadeTimer != null) {
      clearTimeout(win.__mcpAiCursorFadeTimer as ReturnType<typeof setTimeout>);
      win.__mcpAiCursorFadeTimer = null;
    }

    if (mode === 'off') {
      const existingHost = document.getElementById('mcp-ge-ai-cursor-host') as HTMLElement | null;
      if (existingHost) {
        existingHost.style.display = 'none';
        existingHost.style.visibility = 'hidden';
        existingHost.style.opacity = '0';
      }
      win.__mcpAiCursorPos = { x: pt.x, y: pt.y };
      return;
    }

    const overlay = ensureCursorOverlay();
    if (!overlay) {
      win.__mcpAiCursorPos = { x: pt.x, y: pt.y };
      return;
    }

    overlay.host.style.display = 'block';
    overlay.host.style.visibility = 'visible';
    overlay.host.style.opacity = '1';
    overlay.rootEl.style.transition = 'opacity 240ms ease';
    overlay.rootEl.style.opacity = '1';

    const cleanLabel = (actionLabel || '').trim();
    overlay.labelEl.textContent = !cleanLabel
      ? 'AI'
      : /^AI\b/i.test(cleanLabel)
        ? cleanLabel
        : 'AI \u00b7 ' + cleanLabel;

    const isTyping = /fill|type|input/i.test(cleanLabel);
    if (isTyping) {
      overlay.highlightEl.classList.add('mcp-ai-typing');
      overlay.badgeEl.classList.add('mcp-ai-badge-typing');
    } else {
      overlay.highlightEl.classList.remove('mcp-ai-typing');
      overlay.badgeEl.classList.remove('mcp-ai-badge-typing');
    }

    overlay.badgeEl.style.left = pt.x > vw - 140 ? '-96px' : '19px';
    overlay.badgeEl.style.top = pt.y > vh - 56 ? '-28px' : '18px';

    if (
      rect &&
      Number.isFinite(rect.left) &&
      Number.isFinite(rect.top) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0
    ) {
      overlay.highlightEl.style.left = Math.round(rect.left) + 'px';
      overlay.highlightEl.style.top = Math.round(rect.top) + 'px';
      overlay.highlightEl.style.width = Math.max(2, Math.round(rect.width)) + 'px';
      overlay.highlightEl.style.height = Math.max(2, Math.round(rect.height)) + 'px';
      overlay.highlightEl.style.opacity = '1';
    } else {
      overlay.highlightEl.style.opacity = '0';
    }

    const prev = win.__mcpAiCursorPos as { x?: number; y?: number } | undefined;
    const startX = typeof prev?.x === 'number' && Number.isFinite(prev.x) ? prev.x : Math.round(vw / 2);
    const startY = typeof prev?.y === 'number' && Number.isFinite(prev.y) ? prev.y : Math.round(vh / 2);
    const durationMs = mode === 'normal' ? 260 : 130;

    const isHiddenTab = document.visibilityState === 'hidden' || document.hidden === true;

    overlay.pointerEl.classList.remove('mcp-ai-clicking');

    if (!isHiddenTab && Math.hypot(pt.x - startX, pt.y - startY) >= 1) {
      overlay.pointerEl.style.transform = 'translate3d(' + startX + 'px, ' + startY + 'px, 0)';
      await new Promise<void>(resolve => {
        const nowFn =
          typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? () => performance.now()
            : () => Date.now();
        const startedAt = nowFn();
        let done = false;
        let rafId = 0;

        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(fallbackTimer);
          if (rafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
          }
          overlay.pointerEl.style.transform = 'translate3d(' + pt.x + 'px, ' + pt.y + 'px, 0)';
          if (win.__mcpAiCursorAnimCancel === finish) {
            win.__mcpAiCursorAnimCancel = null;
          }
          resolve();
        };

        win.__mcpAiCursorAnimCancel = finish;
        const fallbackTimer = setTimeout(finish, durationMs + 25);

        const tick = () => {
          if (done) return;
          const t = Math.min(1, Math.max(0, (nowFn() - startedAt) / durationMs));
          const eased = 1 - Math.pow(1 - t, 3);
          const curX = Math.round((startX + (pt.x - startX) * eased) * 100) / 100;
          const curY = Math.round((startY + (pt.y - startY) * eased) * 100) / 100;
          overlay.pointerEl.style.transform = 'translate3d(' + curX + 'px, ' + curY + 'px, 0)';
          if (t >= 1) {
            finish();
          } else if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(tick);
          } else {
            setTimeout(tick, 16);
          }
        };

        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(tick);
        } else {
          setTimeout(tick, 16);
        }
      });
    } else {
      // Background/hidden tab (or zero distance): skip rAF glide loop immediately (0ms stall)
      // while positioning the Shadow DOM cursor directly at (pt.x, pt.y).
      overlay.pointerEl.style.transform = 'translate3d(' + pt.x + 'px, ' + pt.y + 'px, 0)';
    }

    win.__mcpAiCursorPos = { x: pt.x, y: pt.y };

    if (isClick) {
      overlay.rippleEl.style.left = pt.x + 'px';
      overlay.rippleEl.style.top = pt.y + 'px';
      if (!isHiddenTab) {
        overlay.rippleEl.classList.remove('mcp-ai-ripple-active');
        void overlay.rippleEl.offsetWidth;
        overlay.rippleEl.classList.add('mcp-ai-ripple-active');
        overlay.pointerEl.classList.add('mcp-ai-clicking');
        setTimeout(() => {
          overlay.pointerEl.classList.remove('mcp-ai-clicking');
        }, 140);
      }
    }

    if (!skipAutoFade) {
      scheduleCursorFade(overlay);
    }
  };

  const dispatchPointerEvent = (
    target: EventTarget,
    type: string,
    cx: number,
    cy: number,
    button: number,
    buttons: number,
    detail = 0,
  ) => {
    const sx = Math.round((window.screenX || 0) + cx);
    const sy = Math.round((window.screenY || 0) + cy);
    const isPointerType = type.indexOf('pointer') === 0;
    if (isPointerType && typeof PointerEvent === 'function') {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: cx,
          clientY: cy,
          screenX: sx,
          screenY: sy,
          button,
          buttons,
          detail,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          width: 1,
          height: 1,
          pressure: buttons > 0 ? 0.5 : 0,
        }),
      );
      return;
    }
    if (typeof MouseEvent === 'function') {
      target.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: cx,
          clientY: cy,
          screenX: sx,
          screenY: sy,
          button,
          buttons,
          detail,
        }),
      );
      return;
    }
    target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, composed: true }));
  };

  const focusWithEvent = (target: Element) => {
    let focusFired = false;
    const markFired = () => {
      focusFired = true;
    };
    if (typeof target.addEventListener === 'function') {
      target.addEventListener('focus', markFired, { once: true });
    }
    const html = target as HTMLElement;
    if (typeof html.focus === 'function') {
      try {
        html.focus({ preventScroll: true });
      } catch {
        try {
          html.focus();
        } catch {
          /* ignore */
        }
      }
    }
    if (typeof target.removeEventListener === 'function') {
      target.removeEventListener('focus', markFired);
    }
    if (!focusFired) {
      if (typeof FocusEvent === 'function') {
        target.dispatchEvent(new FocusEvent('focus', { bubbles: false, composed: true }));
      } else {
        target.dispatchEvent(new Event('focus', { bubbles: false, composed: true }));
      }
    }
  };

  const dispatchHoverSequence = (target: EventTarget, cx: number, cy: number, buttons = 0) => {
    dispatchPointerEvent(target, 'pointerover', cx, cy, 0, buttons);
    dispatchPointerEvent(target, 'mouseover', cx, cy, 0, buttons);
    dispatchPointerEvent(target, 'pointerenter', cx, cy, 0, buttons);
    dispatchPointerEvent(target, 'mouseenter', cx, cy, 0, buttons);
    dispatchPointerEvent(target, 'pointermove', cx, cy, 0, buttons);
    dispatchPointerEvent(target, 'mousemove', cx, cy, 0, buttons);
  };

  const dispatchClickSequence = (
    target: Element,
    cx: number,
    cy: number,
    kind: 'click' | 'double_click' | 'right_click',
  ) => {
    dispatchHoverSequence(target, cx, cy, 0);
    if (kind === 'right_click') {
      dispatchPointerEvent(target, 'pointerdown', cx, cy, 2, 2, 1);
      dispatchPointerEvent(target, 'mousedown', cx, cy, 2, 2, 1);
      focusWithEvent(target);
      dispatchPointerEvent(target, 'pointerup', cx, cy, 2, 0, 1);
      dispatchPointerEvent(target, 'mouseup', cx, cy, 2, 0, 1);
      dispatchPointerEvent(target, 'contextmenu', cx, cy, 2, 0, 1);
      return;
    }
    dispatchPointerEvent(target, 'pointerdown', cx, cy, 0, 1, 1);
    dispatchPointerEvent(target, 'mousedown', cx, cy, 0, 1, 1);
    focusWithEvent(target);
    dispatchPointerEvent(target, 'pointerup', cx, cy, 0, 0, 1);
    dispatchPointerEvent(target, 'mouseup', cx, cy, 0, 0, 1);
    dispatchPointerEvent(target, 'click', cx, cy, 0, 0, 1);
    if (kind === 'double_click') {
      dispatchPointerEvent(target, 'pointerdown', cx, cy, 0, 1, 2);
      dispatchPointerEvent(target, 'mousedown', cx, cy, 0, 1, 2);
      dispatchPointerEvent(target, 'pointerup', cx, cy, 0, 0, 2);
      dispatchPointerEvent(target, 'mouseup', cx, cy, 0, 0, 2);
      dispatchPointerEvent(target, 'click', cx, cy, 0, 0, 2);
      dispatchPointerEvent(target, 'dblclick', cx, cy, 0, 0, 2);
    }
  };

  const hasCoords =
    coords != null &&
    typeof coords.x === 'number' &&
    Number.isFinite(coords.x) &&
    typeof coords.y === 'number' &&
    Number.isFinite(coords.y);

  const hasTargetQuery = (index != null && index !== '') || !!selector;
  let el = findEl(index, selector);
  const coordOnlyAction =
    action === 'click_at' ||
    ((action === 'move' ||
      action === 'hover' ||
      action === 'drag' ||
      action === 'click' ||
      action === 'double_click' ||
      action === 'right_click') &&
      !hasTargetQuery &&
      !el &&
      hasCoords);

  // Elements NOT required for: scroll, press (falls back to activeElement/body), get:exists, coordinate-based actions.
  const need = !(
    action === 'scroll' ||
    action === 'press' ||
    action === 'press_enter' ||
    (action === 'get' && getKind === 'exists') ||
    coordOnlyAction
  );

  if (need && !el) {
    return {
      ok: false,
      note: 'No element matched index/selector. Run browser_snapshot_tab first.',
      url: before,
      title: document.title,
    };
  }

  let outX: number | undefined;
  let outY: number | undefined;
  let outRect: { left: number; top: number; width: number; height: number } | undefined;

  const fire = (n: EventTarget, t: string) => n.dispatchEvent(new Event(t, { bubbles: true, composed: true }));

  try {
    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      if (el) {
        scrollCenter(el);
        const pos = getRectAndCenter(el);
        outX = pos.x;
        outY = pos.y;
        outRect = pos.rect;
        await animateCursor(pos.x, pos.y, action, pos.rect, true);
        dispatchClickSequence(el, pos.x, pos.y, action);
      } else if (hasCoords) {
        const pt = clampPt(coords!.x!, coords!.y!);
        outX = pt.x;
        outY = pt.y;
        const hitEl =
          (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(pt.x, pt.y) : null) ||
          document.body ||
          document.documentElement;
        if (!hitEl) {
          return {
            ok: false,
            note: 'No target element at (' + pt.x + ', ' + pt.y + ').',
            url: before,
            title: document.title,
            x: pt.x,
            y: pt.y,
          };
        }
        el = hitEl;
        const hitPos = getRectAndCenter(hitEl);
        outRect = hitPos.rect;
        const highlightRect = hitEl === document.body || hitEl === document.documentElement ? null : hitPos.rect;
        await animateCursor(pt.x, pt.y, action, highlightRect, true);
        dispatchClickSequence(hitEl, pt.x, pt.y, action);
      }
    } else if (action === 'click_at') {
      if (!hasCoords) {
        return {
          ok: false,
          note: 'click_at requires numeric coords { x, y }.',
          url: before,
          title: document.title,
        };
      }
      const pt = clampPt(coords!.x!, coords!.y!);
      outX = pt.x;
      outY = pt.y;
      const hitEl =
        (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(pt.x, pt.y) : null) ||
        document.body ||
        document.documentElement;
      if (!hitEl) {
        return {
          ok: false,
          note: 'No target element at (' + pt.x + ', ' + pt.y + ').',
          url: before,
          title: document.title,
          x: pt.x,
          y: pt.y,
        };
      }
      el = hitEl;
      const hitPos = getRectAndCenter(hitEl);
      outRect = hitPos.rect;
      const highlightRect = hitEl === document.body || hitEl === document.documentElement ? null : hitPos.rect;
      await animateCursor(pt.x, pt.y, 'click', highlightRect, true);
      dispatchClickSequence(hitEl, pt.x, pt.y, 'click');
    } else if (action === 'move' || action === 'hover') {
      let targetEl: Element | null = el;
      let cx: number;
      let cy: number;
      let highlightRect: { left: number; top: number; width: number; height: number } | null = null;
      if (targetEl) {
        scrollCenter(targetEl);
        const pos = getRectAndCenter(targetEl);
        cx = pos.x;
        cy = pos.y;
        highlightRect = pos.rect;
        outRect = pos.rect;
      } else if (hasCoords) {
        const pt = clampPt(coords!.x!, coords!.y!);
        cx = pt.x;
        cy = pt.y;
        targetEl =
          (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(cx, cy) : null) ||
          document.body ||
          document.documentElement;
        if (targetEl) {
          el = targetEl;
          const pos = getRectAndCenter(targetEl);
          outRect = pos.rect;
          highlightRect = targetEl === document.body || targetEl === document.documentElement ? null : pos.rect;
        }
      } else {
        return {
          ok: false,
          note: action + ' requires target index/selector or numeric coords { x, y }.',
          url: before,
          title: document.title,
        };
      }
      outX = cx;
      outY = cy;
      await animateCursor(cx, cy, action, highlightRect, false);
      if (targetEl) {
        dispatchHoverSequence(targetEl, cx, cy, 0);
      }
    } else if (action === 'drag') {
      let srcEl: Element | null = el;
      let srcX: number;
      let srcY: number;
      let srcRect: { left: number; top: number; width: number; height: number } | null = null;
      if (srcEl) {
        scrollCenter(srcEl);
        const pos = getRectAndCenter(srcEl);
        srcX = pos.x;
        srcY = pos.y;
        srcRect = pos.rect;
      } else if (hasCoords) {
        const pt = clampPt(coords!.x!, coords!.y!);
        srcX = pt.x;
        srcY = pt.y;
        srcEl =
          (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(srcX, srcY) : null) ||
          document.body ||
          document.documentElement;
        if (srcEl) {
          el = srcEl;
          const pos = getRectAndCenter(srcEl);
          srcRect = srcEl === document.body || srcEl === document.documentElement ? null : pos.rect;
        }
      } else {
        return {
          ok: false,
          note: 'drag requires a source element (index/selector) or coords { x, y }.',
          url: before,
          title: document.title,
        };
      }

      if (!srcEl) {
        return { ok: false, note: 'No drag source element found.', url: before, title: document.title };
      }

      let dstEl: Element | null = null;
      let dstX: number;
      let dstY: number;
      let dstRect: { left: number; top: number; width: number; height: number } | null = null;

      if (coords && (coords.toIndex != null || coords.toSelector)) {
        dstEl = findEl(coords.toIndex, coords.toSelector);
        if (!dstEl) {
          return {
            ok: false,
            note: 'No drag destination element matched toIndex/toSelector.',
            url: before,
            title: document.title,
          };
        }
        const rawDstRect = dstEl.getBoundingClientRect();
        if (rawDstRect.bottom < 0 || rawDstRect.top > vh || rawDstRect.right < 0 || rawDstRect.left > vw) {
          scrollCenter(dstEl);
        }
        const dpos = getRectAndCenter(dstEl);
        dstX = dpos.x;
        dstY = dpos.y;
        dstRect = dpos.rect;
      } else if (
        coords &&
        typeof coords.toX === 'number' &&
        Number.isFinite(coords.toX) &&
        typeof coords.toY === 'number' &&
        Number.isFinite(coords.toY)
      ) {
        const pt = clampPt(coords.toX, coords.toY);
        dstX = pt.x;
        dstY = pt.y;
        dstEl =
          (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(dstX, dstY) : null) || srcEl;
        if (dstEl) {
          const dpos = getRectAndCenter(dstEl);
          dstRect = dstEl === document.body || dstEl === document.documentElement ? null : dpos.rect;
        }
      } else {
        return {
          ok: false,
          note: 'drag requires a destination (toIndex/toSelector or numeric toX/toY).',
          url: before,
          title: document.title,
        };
      }

      await animateCursor(srcX, srcY, 'drag', srcRect, false, true);
      dispatchHoverSequence(srcEl, srcX, srcY, 0);
      dispatchPointerEvent(srcEl, 'pointerdown', srcX, srcY, 0, 1, 1);
      dispatchPointerEvent(srcEl, 'mousedown', srcX, srcY, 0, 1, 1);
      focusWithEvent(srcEl);

      const useHtml5Drag =
        srcEl.getAttribute('draggable') === 'true' && typeof DragEvent === 'function';
      let dataTransfer: DataTransfer | undefined;
      if (useHtml5Drag) {
        try {
          if (typeof DataTransfer === 'function') dataTransfer = new DataTransfer();
        } catch {
          dataTransfer = undefined;
        }
        try {
          srcEl.dispatchEvent(
            new DragEvent('dragstart', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: srcX,
              clientY: srcY,
              dataTransfer,
            }),
          );
        } catch {
          /* ignore */
        }
      }

      const overlay = mode === 'off' ? null : ensureCursorOverlay();
      const win = window as unknown as Record<string, unknown>;
      const isHiddenDrag = document.visibilityState === 'hidden' || document.hidden === true;
      const dragSteps = mode === 'normal' ? 14 : mode === 'fast' ? 8 : 5;
      const stepDelay = isHiddenDrag ? 0 : mode === 'normal' ? 16 : mode === 'fast' ? 12 : 0;
      let lastOver: Element = srcEl;

      for (let k = 1; k <= dragSteps; k++) {
        const t = k / dragSteps;
        const eased = 1 - Math.pow(1 - t, 3);
        const px = Math.round(srcX + (dstX - srcX) * eased);
        const py = Math.round(srcY + (dstY - srcY) * eased);

        if (overlay) {
          overlay.pointerEl.style.transform = 'translate3d(' + px + 'px, ' + py + 'px, 0)';
          overlay.badgeEl.style.left = px > vw - 140 ? '-96px' : '19px';
          overlay.badgeEl.style.top = py > vh - 56 ? '-28px' : '18px';
        }
        win.__mcpAiCursorPos = { x: px, y: py };

        const curTarget =
          (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(px, py) : null) ||
          (k === dragSteps ? dstEl : srcEl) ||
          srcEl;
        if (curTarget !== lastOver) {
          dispatchPointerEvent(lastOver, 'pointerout', px, py, 0, 1);
          dispatchPointerEvent(lastOver, 'mouseout', px, py, 0, 1);
          dispatchPointerEvent(curTarget, 'pointerover', px, py, 0, 1);
          dispatchPointerEvent(curTarget, 'mouseover', px, py, 0, 1);
          dispatchPointerEvent(curTarget, 'pointerenter', px, py, 0, 1);
          dispatchPointerEvent(curTarget, 'mouseenter', px, py, 0, 1);
          lastOver = curTarget;
        }
        dispatchPointerEvent(curTarget, 'pointermove', px, py, 0, 1);
        dispatchPointerEvent(curTarget, 'mousemove', px, py, 0, 1);

        if (stepDelay > 0) {
          await new Promise<void>(r => setTimeout(r, stepDelay));
        }
      }

      const dropTarget =
        dstEl || (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(dstX, dstY) : null) || srcEl;

      if (overlay) {
        if (dstRect && dstRect.width > 0 && dstRect.height > 0) {
          overlay.highlightEl.style.left = Math.round(dstRect.left) + 'px';
          overlay.highlightEl.style.top = Math.round(dstRect.top) + 'px';
          overlay.highlightEl.style.width = Math.max(2, Math.round(dstRect.width)) + 'px';
          overlay.highlightEl.style.height = Math.max(2, Math.round(dstRect.height)) + 'px';
          overlay.highlightEl.style.opacity = '1';
        }
        scheduleCursorFade(overlay);
      }

      if (useHtml5Drag) {
        try {
          dropTarget.dispatchEvent(
            new DragEvent('dragenter', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: dstX,
              clientY: dstY,
              dataTransfer,
            }),
          );
          dropTarget.dispatchEvent(
            new DragEvent('dragover', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: dstX,
              clientY: dstY,
              dataTransfer,
            }),
          );
          dropTarget.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: dstX,
              clientY: dstY,
              dataTransfer,
            }),
          );
          srcEl.dispatchEvent(
            new DragEvent('dragend', {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: dstX,
              clientY: dstY,
              dataTransfer,
            }),
          );
        } catch {
          /* ignore */
        }
      }

      dispatchPointerEvent(dropTarget, 'pointerup', dstX, dstY, 0, 0, 1);
      dispatchPointerEvent(dropTarget, 'mouseup', dstX, dstY, 0, 0, 1);

      outX = dstX;
      outY = dstY;
      outRect = dstRect || srcRect || undefined;
    } else if (action === 'fill') {
      scrollCenter(el!);
      const pos = getRectAndCenter(el!);
      outX = pos.x;
      outY = pos.y;
      outRect = pos.rect;
      await animateCursor(pos.x, pos.y, 'fill', pos.rect, false);

      dispatchHoverSequence(el!, pos.x, pos.y, 0);
      dispatchPointerEvent(el!, 'pointerdown', pos.x, pos.y, 0, 1, 1);
      dispatchPointerEvent(el!, 'mousedown', pos.x, pos.y, 0, 1, 1);
      focusWithEvent(el!);
      dispatchPointerEvent(el!, 'pointerup', pos.x, pos.y, 0, 0, 1);
      dispatchPointerEvent(el!, 'mouseup', pos.x, pos.y, 0, 0, 1);

      const text = value ?? '';
      const tag = (el!.tagName || '').toUpperCase();
      const htmlEl = el as HTMLElement;
      const isContentEditable =
        htmlEl.isContentEditable === true ||
        el!.getAttribute('contenteditable') === 'true' ||
        el!.getAttribute('contenteditable') === '';

      if (tag === 'TEXTAREA' || tag === 'INPUT' || (!isContentEditable && 'value' in htmlEl)) {
        const proto =
          tag === 'TEXTAREA'
            ? typeof HTMLTextAreaElement !== 'undefined'
              ? HTMLTextAreaElement.prototype
              : null
            : typeof HTMLInputElement !== 'undefined'
              ? HTMLInputElement.prototype
              : null;
        const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
        if (typeof nativeSetter === 'function') {
          nativeSetter.call(el, text);
        } else {
          (el as HTMLInputElement).value = text;
        }
        const inputEv =
          typeof InputEvent === 'function'
            ? new InputEvent('input', {
                inputType: 'insertText',
                data: text,
                bubbles: true,
                composed: true,
              })
            : new Event('input', { bubbles: true, composed: true });
        el!.dispatchEvent(inputEv);
        el!.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      } else {
        // Contenteditable / rich textbox handling.
        let inserted = false;
        try {
          const selObj = typeof window.getSelection === 'function' ? window.getSelection() : null;
          if (selObj && typeof document.createRange === 'function') {
            const range = document.createRange();
            range.selectNodeContents(htmlEl);
            selObj.removeAllRanges();
            selObj.addRange(range);
          }
          if (typeof document.execCommand === 'function') {
            inserted = text.length > 0 ? document.execCommand('insertText', false, text) : document.execCommand('delete', false);
          }
        } catch {
          inserted = false;
        }
        if (!inserted || (htmlEl.textContent || '') !== text) {
          htmlEl.textContent = text;
          try {
            const selObj = typeof window.getSelection === 'function' ? window.getSelection() : null;
            if (selObj && typeof document.createRange === 'function') {
              const range = document.createRange();
              range.selectNodeContents(htmlEl);
              range.collapse(false);
              selObj.removeAllRanges();
              selObj.addRange(range);
            }
          } catch {
            /* ignore */
          }
          const inputEv =
            typeof InputEvent === 'function'
              ? new InputEvent('input', {
                  inputType: 'insertText',
                  data: text,
                  bubbles: true,
                  composed: true,
                })
              : new Event('input', { bubbles: true, composed: true });
          htmlEl.dispatchEvent(inputEv);
        }
        htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      }
    } else if (action === 'select') {
      scrollCenter(el!);
      const pos = getRectAndCenter(el!);
      outX = pos.x;
      outY = pos.y;
      outRect = pos.rect;
      await animateCursor(pos.x, pos.y, 'select', pos.rect, false);

      const v = value ?? '';
      const select = el as HTMLSelectElement;
      const opt = Array.from(select.options || []).find(o => o.value === v || (o.textContent || '').trim() === v);
      if (opt) {
        const nativeSelectSetter =
          typeof HTMLSelectElement !== 'undefined'
            ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
            : undefined;
        if (typeof nativeSelectSetter === 'function') {
          nativeSelectSetter.call(select, opt.value);
        } else {
          select.value = opt.value;
        }
        fire(select, 'input');
        fire(select, 'change');
      } else {
        return {
          ok: false,
          note: 'No matching option "' + v + '".',
          url: before,
          title: document.title,
          x: pos.x,
          y: pos.y,
          rect: pos.rect,
        };
      }
    } else if (action === 'scroll') {
      const to =
        value === 'top' ? 0 : value === 'bottom' ? document.body.scrollHeight : parseInt(value ?? '', 10) || 600;
      if (el && (el as HTMLElement).scrollHeight > (el as HTMLElement).clientHeight) {
        const html = el as HTMLElement;
        const targetTop = value === 'top' ? 0 : value === 'bottom' ? html.scrollHeight : html.scrollTop + to;
        if (typeof html.scrollTo === 'function') {
          html.scrollTo({ top: targetTop, behavior: 'instant' as ScrollBehavior });
        } else {
          html.scrollTop = targetTop;
        }
      } else {
        window.scrollTo({
          top: value === 'top' || value === 'bottom' ? to : window.scrollY + to,
          behavior: 'instant' as ScrollBehavior,
        });
      }
    } else if (action === 'check' || action === 'uncheck') {
      const want = action === 'check';
      scrollCenter(el!);
      const pos = getRectAndCenter(el!);
      outX = pos.x;
      outY = pos.y;
      outRect = pos.rect;
      await animateCursor(pos.x, pos.y, action, pos.rect, true);

      if ('checked' in (el as HTMLElement)) {
        const inputEl = el as HTMLInputElement;
        if (inputEl.checked !== want) {
          const nativeCheckedSetter =
            typeof HTMLInputElement !== 'undefined'
              ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set
              : undefined;
          if (typeof nativeCheckedSetter === 'function') {
            nativeCheckedSetter.call(inputEl, want);
          } else {
            inputEl.checked = want;
          }
          fire(inputEl, 'input');
          fire(inputEl, 'change');
        }
      } else if (el!.getAttribute('role') === 'checkbox' || el!.getAttribute('role') === 'switch') {
        const current = el!.getAttribute('aria-checked') === 'true';
        if (current !== want) {
          dispatchClickSequence(el!, pos.x, pos.y, 'click');
        }
      } else {
        return {
          ok: false,
          note: 'Element is not checkable.',
          url: before,
          title: document.title,
          x: pos.x,
          y: pos.y,
          rect: pos.rect,
        };
      }
    } else if (action === 'get') {
      let v = '';
      if (getKind === 'exists') v = String(!!el);
      else if (!el) return { ok: false, note: 'No element matched.', url: before, title: document.title };
      else if (getKind === 'value') {
        v = ('value' in (el as HTMLElement) ? (el as HTMLInputElement).value : el.textContent || '').trim();
      } else if (getKind === 'attr') {
        v = el.getAttribute(attrName || '') || '';
      } else {
        v = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
      }
      if (el && typeof el.getBoundingClientRect === 'function') {
        const pos = getRectAndCenter(el);
        outX = pos.x;
        outY = pos.y;
        outRect = pos.rect;
      }
      return {
        ok: true,
        note: 'get:' + getKind,
        value: v,
        url: before,
        title: document.title,
        x: outX,
        y: outY,
        rect: outRect,
      };
    } else if (action === 'press' || action === 'press_enter') {
      const key = action === 'press_enter' ? 'Enter' : value || 'Enter';
      const tgt = (el as HTMLElement) || (document.activeElement as HTMLElement) || document.body;
      if (el && typeof el.getBoundingClientRect === 'function') {
        const pos = getRectAndCenter(el);
        outX = pos.x;
        outY = pos.y;
        outRect = pos.rect;
      }
      const mods = modifiers || [];
      const code =
        key === ' '
          ? 'Space'
          : key.length === 1
            ? /[a-z]/i.test(key)
              ? 'Key' + key.toUpperCase()
              : /[0-9]/.test(key)
                ? 'Digit' + key
                : key
            : key;
      const keyCode =
        key === 'Enter'
          ? 13
          : key === 'Tab'
            ? 9
            : key === 'Escape'
              ? 27
              : key === 'Backspace'
                ? 8
                : key === ' '
                  ? 32
                  : key.length === 1
                    ? key.toUpperCase().charCodeAt(0)
                    : 0;
      const opts: KeyboardEventInit = {
        key,
        code,
        keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        ctrlKey: mods.indexOf('ctrl') >= 0,
        shiftKey: mods.indexOf('shift') >= 0,
        altKey: mods.indexOf('alt') >= 0,
        metaKey: mods.indexOf('meta') >= 0,
      };
      if (tgt && typeof tgt.focus === 'function') {
        try {
          tgt.focus({ preventScroll: true });
        } catch {
          tgt.focus();
        }
      }
      if (tgt) {
        ['keydown', 'keypress', 'keyup'].forEach(t => tgt.dispatchEvent(new KeyboardEvent(t, opts)));
      }
      if (key === 'Enter' && tgt) {
        const form = (tgt as HTMLInputElement).form;
        if (form && typeof form.requestSubmit === 'function') {
          try {
            form.requestSubmit();
          } catch {
            /* form submission blocked */
          }
        }
      }
    } else {
      return {
        ok: false,
        note: 'Unsupported action: ' + action,
        url: before,
        title: document.title,
      };
    }
  } catch (e) {
    return {
      ok: false,
      note: 'Interaction error: ' + (e && (e as Error).message),
      url: location.href,
      title: document.title,
      x: outX,
      y: outY,
      rect: outRect,
    };
  }

  const label = el
    ? (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
    : '';
  const targetDesc =
    el && (index != null || selector)
      ? ' on [' + (index ?? selector) + '] ' + label
      : outX != null && outY != null
        ? ' at (' + outX + ', ' + outY + ')' + (label ? ' ' + label : '')
        : '';

  return {
    ok: true,
    note: action + targetDesc,
    url: location.href,
    urlChanged: location.href !== before,
    title: document.title,
    x: outX,
    y: outY,
    rect: outRect,
  };
}

/**
 * Event-driven wait for a selector/text/url_substring match up to a deadline
 * using MutationObserver on document.documentElement plus a 120ms safety
 * fallback interval. Runs in the page — 100% self-contained, no imports,
 * no module-scope closures, no `.innerHTML`. ms/load waits are handled
 * service-worker-side and never reach this func.
 */
export async function waitInPage(
  kind: string,
  arg: string,
  timeoutMs: number,
): Promise<{ ok: boolean; matched: boolean; note: string; url: string; title: string }> {
  const budgetMs = Math.min(Math.max(timeoutMs || 6000, 100), 20000);
  const needle = (arg || '').toLowerCase();
  const test = (): boolean => {
    try {
      if (kind === 'selector') return !!document.querySelector(arg);
      if (kind === 'text') {
        const txt = document.body ? document.body.innerText || document.body.textContent || '' : '';
        return txt.toLowerCase().indexOf(needle) >= 0;
      }
      if (kind === 'url_substring') return location.href.indexOf(arg || '') >= 0;
    } catch {
      return false;
    }
    return false;
  };

  if (test()) {
    return { ok: true, matched: true, note: 'matched ' + kind, url: location.href, title: document.title };
  }

  return await new Promise<{ ok: boolean; matched: boolean; note: string; url: string; title: string }>(resolve => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let pollTimeout: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          /* ignore */
        }
        observer = null;
      }
      if (pollInterval != null && typeof clearInterval === 'function') {
        clearInterval(pollInterval);
        pollInterval = null;
      }
      if (pollTimeout != null) {
        clearTimeout(pollTimeout);
        pollTimeout = null;
      }
      if (deadlineTimer != null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const finish = (matched: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (matched) {
        resolve({ ok: true, matched: true, note: 'matched ' + kind, url: location.href, title: document.title });
      } else {
        resolve({
          ok: false,
          matched: false,
          note: 'timeout waiting for ' + kind + ' "' + arg + '"',
          url: location.href,
          title: document.title,
        });
      }
    };

    const check = () => {
      if (settled) return;
      if (test()) finish(true);
    };

    const root = document.documentElement || document.body;
    if (root && typeof MutationObserver === 'function') {
      try {
        observer = new MutationObserver(() => {
          check();
        });
        observer.observe(
          root,
          kind === 'text'
            ? { childList: true, subtree: true, characterData: true }
            : { childList: true, subtree: true, attributes: true },
        );
      } catch {
        observer = null;
      }
    }

    if (typeof setInterval === 'function') {
      pollInterval = setInterval(check, 120);
    } else {
      const scheduleFallback = () => {
        if (settled) return;
        pollTimeout = setTimeout(() => {
          check();
          scheduleFallback();
        }, 120);
      };
      scheduleFallback();
    }

    deadlineTimer = setTimeout(() => {
      finish(test());
    }, budgetMs);

    // Re-check once after attaching observer to close any synchronous race window.
    check();
  });
}
