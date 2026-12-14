import { useLayoutEffect, type RefObject } from 'react';

/** The gap kept between a menu and the window's left edge, in px. */
const MARGIN = 4;

/**
 * Keeps a menu that opens below its button, lined up with the button's right
 * edge, inside the window: on a narrow screen the button can be near the left
 * edge, and a menu wider than the room to its left would start off screen. It
 * is then moved right, before it is painted.
 */
export function useInWindow(ref: RefObject<HTMLElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    el.style.right = '';
    const { left } = el.getBoundingClientRect();
    if (left < MARGIN) el.style.right = `${left - MARGIN}px`;
  }, [ref, open]);
}
