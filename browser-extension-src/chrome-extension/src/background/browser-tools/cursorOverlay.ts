/**
 * Visual AI Cursor Overlay engine and pure coordinate helpers for v0.7.0.
 *
 * `animateAiCursorInPage` and `hideAiCursorInPage` are injected into target
 * tabs via `scripting.executeScript({ func })`, so they MUST remain 100%
 * self-contained with zero imports, closures, or module-scope references.
 */

export type AiCursorMode = 'fast' | 'normal' | 'off';

export interface CursorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Normalize persisted or caller-provided cursor mode, defaulting to 'fast'. */
export function normalizeCursorMode(raw: unknown): AiCursorMode {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'fast' || normalized === 'normal' || normalized === 'off') {
      return normalized;
    }
  }
  return 'fast';
}

/**
 * Compute the target click/hover point for an element bounding rect.
 * When a viewport is supplied, prefers the center of the visible intersection
 * with the viewport and clamps to valid viewport pixel bounds [0, size - 1].
 */
export function computeElementCenter(
  rect: CursorRect,
  viewport?: { width: number; height: number },
): { x: number; y: number } {
  const left = Number.isFinite(rect.left) ? rect.left : 0;
  const top = Number.isFinite(rect.top) ? rect.top : 0;
  const width = Number.isFinite(rect.width) ? rect.width : 0;
  const height = Number.isFinite(rect.height) ? rect.height : 0;

  let x = left + width / 2;
  let y = top + height / 2;

  if (viewport) {
    if (Number.isFinite(viewport.width) && viewport.width > 0) {
      const right = left + width;
      const visLeft = Math.max(0, left);
      const visRight = Math.min(viewport.width, right);
      if (visRight > visLeft) {
        x = (visLeft + visRight) / 2;
      }
      x = Math.min(Math.max(x, 0), Math.max(0, viewport.width - 1));
    }
    if (Number.isFinite(viewport.height) && viewport.height > 0) {
      const bottom = top + height;
      const visTop = Math.max(0, top);
      const visBottom = Math.min(viewport.height, bottom);
      if (visBottom > visTop) {
        y = (visTop + visBottom) / 2;
      }
      y = Math.min(Math.max(y, 0), Math.max(0, viewport.height - 1));
    }
  }

  return {
    x: Math.round(x) || 0,
    y: Math.round(y) || 0,
  };
}

/**
 * Generate a smooth cubic ease-out cursor trajectory from `from` to `to`.
 * Always returns between 1 and 120 finite points ending at `to` (and starting
 * at `from` whenever `steps >= 2`).
 */
export function computeCursorTrajectory(
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 12,
): Array<{ x: number; y: number }> {
  const startX = Number.isFinite(from.x) ? from.x : 0;
  const startY = Number.isFinite(from.y) ? from.y : 0;
  const endX = Number.isFinite(to.x) ? to.x : 0;
  const endY = Number.isFinite(to.y) ? to.y : 0;

  const rawSteps = Number.isFinite(steps) ? Math.round(steps) : 12;
  const count = Math.min(Math.max(rawSteps, 1), 120);

  if (count === 1) {
    return [{ x: endX, y: endY }];
  }

  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < count; i++) {
    if (i === 0) {
      points.push({ x: startX, y: startY });
      continue;
    }
    if (i === count - 1) {
      points.push({ x: endX, y: endY });
      continue;
    }
    const t = i / (count - 1);
    const eased = 1 - Math.pow(1 - t, 3);
    const x = Math.round((startX + (endX - startX) * eased) * 100) / 100;
    const y = Math.round((startY + (endY - startY) * eased) * 100) / 100;
    points.push({ x: x || 0, y: y || 0 });
  }
  return points;
}

/**
 * Render and smoothly glide the Shadow DOM AI Cursor Overlay inside a page.
 * Runs in the page via `scripting.executeScript({ func })` — MUST stay 100%
 * self-contained (no imports, no module-scope variables, no `.innerHTML`).
 */
export async function animateAiCursorInPage(
  targetX: number,
  targetY: number,
  actionLabel: string,
  rect: CursorRect | null,
  mode: 'fast' | 'normal' | 'off',
  isClick: boolean,
): Promise<{ ok: boolean; x: number; y: number }> {
  const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 720;
  const endX = Number.isFinite(targetX) ? Math.min(Math.max(targetX, 0), Math.max(0, vw - 1)) : Math.round(vw / 2);
  const endY = Number.isFinite(targetY) ? Math.min(Math.max(targetY, 0), Math.max(0, vh - 1)) : Math.round(vh / 2);
  const resolvedMode: 'fast' | 'normal' | 'off' =
    mode === 'normal' || mode === 'off' || mode === 'fast' ? mode : 'fast';

  const win = window as unknown as Record<string, unknown>;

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

  if (resolvedMode === 'off') {
    const existingHost = document.getElementById('mcp-ge-ai-cursor-host') as HTMLElement | null;
    if (existingHost) {
      existingHost.style.display = 'none';
      existingHost.style.visibility = 'hidden';
      existingHost.style.opacity = '0';
    }
    win.__mcpAiCursorPos = { x: endX, y: endY };
    return { ok: true, x: endX, y: endY };
  }

  const mountTarget = document.documentElement || document.body;
  if (!mountTarget) {
    win.__mcpAiCursorPos = { x: endX, y: endY };
    return { ok: false, x: endX, y: endY };
  }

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

  host.style.display = 'block';
  host.style.visibility = 'visible';
  host.style.opacity = '1';

  const shadow = host.shadowRoot!;
  const rootEl = shadow.querySelector('.mcp-ai-root') as HTMLElement;
  const highlightEl = shadow.querySelector('.mcp-ai-highlight') as HTMLElement;
  const rippleEl = shadow.querySelector('.mcp-ai-ripple') as HTMLElement;
  const pointerEl = shadow.querySelector('.mcp-ai-pointer') as HTMLElement;
  const badgeEl = shadow.querySelector('.mcp-ai-badge') as HTMLElement;
  const labelEl = shadow.querySelector('.mcp-ai-label') as HTMLElement;

  rootEl.style.transition = 'opacity 240ms ease';
  rootEl.style.opacity = '1';

  const rawLabel = typeof actionLabel === 'string' ? actionLabel.trim() : '';
  const badgeText = !rawLabel ? 'AI' : /^AI\b/i.test(rawLabel) ? rawLabel : 'AI \u00b7 ' + rawLabel;
  labelEl.textContent = badgeText;

  const isTypingAction = /fill|type|input/i.test(rawLabel);
  if (isTypingAction) {
    highlightEl.classList.add('mcp-ai-typing');
    badgeEl.classList.add('mcp-ai-badge-typing');
  } else {
    highlightEl.classList.remove('mcp-ai-typing');
    badgeEl.classList.remove('mcp-ai-badge-typing');
  }

  badgeEl.style.left = endX > vw - 140 ? '-96px' : '19px';
  badgeEl.style.top = endY > vh - 56 ? '-28px' : '18px';

  if (
    rect &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  ) {
    highlightEl.style.left = Math.round(rect.left) + 'px';
    highlightEl.style.top = Math.round(rect.top) + 'px';
    highlightEl.style.width = Math.max(2, Math.round(rect.width)) + 'px';
    highlightEl.style.height = Math.max(2, Math.round(rect.height)) + 'px';
    highlightEl.style.opacity = '1';
  } else {
    highlightEl.style.opacity = '0';
  }

  const prev = win.__mcpAiCursorPos as { x?: number; y?: number } | undefined;
  const startX = typeof prev?.x === 'number' && Number.isFinite(prev.x) ? prev.x : Math.round(vw / 2);
  const startY = typeof prev?.y === 'number' && Number.isFinite(prev.y) ? prev.y : Math.round(vh / 2);
  const durationMs = resolvedMode === 'normal' ? 260 : 130;

  const isHiddenTab = document.visibilityState === 'hidden' || document.hidden === true;
  const dist = Math.hypot(endX - startX, endY - startY);

  pointerEl.classList.remove('mcp-ai-clicking');

  if (!isHiddenTab && dist >= 1 && durationMs > 0) {
    pointerEl.style.transform = 'translate3d(' + startX + 'px, ' + startY + 'px, 0)';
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
        pointerEl.style.transform = 'translate3d(' + endX + 'px, ' + endY + 'px, 0)';
        if (win.__mcpAiCursorAnimCancel === cancel) {
          win.__mcpAiCursorAnimCancel = null;
        }
        resolve();
      };

      const cancel = () => {
        finish();
      };
      win.__mcpAiCursorAnimCancel = cancel;

      // Safety timer guarantees completion even in throttled background tabs.
      const fallbackTimer = setTimeout(finish, durationMs + 25);

      const tick = () => {
        if (done) return;
        const elapsed = nowFn() - startedAt;
        const t = Math.min(1, Math.max(0, elapsed / durationMs));
        const eased = 1 - Math.pow(1 - t, 3);
        const curX = Math.round((startX + (endX - startX) * eased) * 100) / 100;
        const curY = Math.round((startY + (endY - startY) * eased) * 100) / 100;
        pointerEl.style.transform = 'translate3d(' + curX + 'px, ' + curY + 'px, 0)';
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
    // while positioning the Shadow DOM cursor directly at (endX, endY).
    pointerEl.style.transform = 'translate3d(' + endX + 'px, ' + endY + 'px, 0)';
  }

  win.__mcpAiCursorPos = { x: endX, y: endY };

  if (isClick) {
    rippleEl.style.left = endX + 'px';
    rippleEl.style.top = endY + 'px';
    if (!isHiddenTab) {
      rippleEl.classList.remove('mcp-ai-ripple-active');
      void rippleEl.offsetWidth;
      rippleEl.classList.add('mcp-ai-ripple-active');
      pointerEl.classList.add('mcp-ai-clicking');
      setTimeout(() => {
        pointerEl.classList.remove('mcp-ai-clicking');
      }, 140);
    }
  }

  win.__mcpAiCursorFadeTimer = setTimeout(() => {
    rootEl.style.opacity = '0';
    highlightEl.style.opacity = '0';
    win.__mcpAiCursorFadeTimer = null;
  }, 1500);

  return { ok: true, x: endX, y: endY };
}

/**
 * Immediately hide the AI Cursor Overlay without losing the last cursor coordinates.
 * Runs in the page via `scripting.executeScript({ func })` — MUST stay 100% self-contained.
 */
export function hideAiCursorInPage(): void {
  const win = window as unknown as Record<string, unknown>;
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
  const host = document.getElementById('mcp-ge-ai-cursor-host') as HTMLElement | null;
  if (!host) return;
  host.style.display = 'none';
  host.style.visibility = 'hidden';
  host.style.opacity = '0';
  const shadow = host.shadowRoot;
  if (shadow) {
    const rootEl = shadow.querySelector('.mcp-ai-root') as HTMLElement | null;
    if (rootEl) {
      rootEl.style.transition = 'none';
      rootEl.style.opacity = '0';
    }
    const highlightEl = shadow.querySelector('.mcp-ai-highlight') as HTMLElement | null;
    if (highlightEl) {
      highlightEl.style.opacity = '0';
    }
  }
}
