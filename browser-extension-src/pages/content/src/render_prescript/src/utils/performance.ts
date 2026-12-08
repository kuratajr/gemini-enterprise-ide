import { bgSetTimeout, isTabHidden } from '../../../utils/bgTimer';

/**
 * Debounce a function to limit how often it can be called.
 * Uses `bgSetTimeout` so debounced stream and DOM work keeps running smoothly
 * even when the tab is hidden/backgrounded.
 * @param func The function to debounce
 * @param wait Wait time in milliseconds
 * @returns A debounced version of the function
 */
export const debounce = <T extends (...args: any[]) => any>(
  func: T,
  wait: number,
): ((...args: Parameters<T>) => void) => {
  let cancelPending: (() => void) | null = null;

  return (...args: Parameters<T>): void => {
    if (cancelPending !== null) {
      cancelPending();
      cancelPending = null;
    }

    cancelPending = bgSetTimeout(() => {
      cancelPending = null;
      func(...args);
    }, wait);
  };
};

/**
 * Schedule work that must run even when the tab is hidden.
 * `requestAnimationFrame` callbacks never fire in a backgrounded tab, which stalls
 * functional pipelines (event dispatch, execution/completion state). When hidden,
 * delegate to `bgSetTimeout(cb, 0)` (immediate MessageChannel + SW micro-delay fallback)
 * to avoid the 1000ms background tab timer stall; otherwise use `requestAnimationFrame`.
 */
export const scheduleWork = (cb: () => void): void => {
  if (isTabHidden()) {
    bgSetTimeout(cb, 0);
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(cb);
  } else {
    bgSetTimeout(cb, 0);
  }
};
