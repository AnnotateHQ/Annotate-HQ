import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** The gap kept between the menu and the window's edges, in px. */
const MARGIN = 4;

interface FloatingMenuProps extends HTMLAttributes<HTMLDivElement> {
  /** Where the menu opens, in window coordinates (a right click's clientX and clientY). */
  x: number;
  y: number;
  children: ReactNode;
}

/**
 * A menu that opens at a point of the window, such as a right-click menu, on
 * top of everything. It is put on the page's body, so that no view or panel
 * covers it or cuts it off (the views of a CT scan sit side by side, each
 * cutting off what goes past its edges). It opens above the point, or left of
 * it, when there is no room below or to the right.
 */
export default function FloatingMenu({ x, y, children, style, ...rest }: FloatingMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Moved before it is painted, once its size is known.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = x + width + MARGIN > window.innerWidth ? x - width : x;
    const top = y + height + MARGIN > window.innerHeight ? y - height : y;
    el.style.left = `${Math.max(MARGIN, left)}px`;
    el.style.top = `${Math.max(MARGIN, top)}px`;
  });
  return createPortal(
    <div ref={ref} style={{ ...style, position: 'fixed', left: x, top: y, zIndex: 1000 }} {...rest}>
      {children}
    </div>,
    document.body,
  );
}
