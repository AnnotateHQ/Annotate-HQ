import { useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';

/** Controls lying over a view (the brush bar, a button): over them the mouse
 *  works the control, not the brush, so the brush is not shown. */
const CONTROLS =
  'button, select, input, textarea, a, label, [role="dialog"], [data-testid="brush-bar"]';

/**
 * The brush of Paint and Erase, drawn around the mouse over a scan view at the
 * size it paints: a circle as many mm across as the brush (yellow for Paint,
 * white for Erase, the colours of the stroke being drawn). ``target`` is the
 * view's picture, and ``pxPerMm`` gives how many screen pixels one mm takes on
 * it, across and down, from its size on screen.
 */
export default function ScanBrushCursor({
  target,
  pxPerMm,
}: {
  target: RefObject<HTMLElement | null>;
  pxPerMm: (rect: DOMRect) => [number, number];
}) {
  const tool = useEditorUIStore((s) => s.activeTool);
  const brushMm = useScanStore((s) => s.brushMm);
  const brushing = tool === 'paint' || tool === 'erase';
  const [at, setAt] = useState<{ x: number; y: number; rect: DOMRect } | null>(null);
  useEffect(() => {
    if (!brushing) return;
    const onMove = (e: PointerEvent) => {
      const el = target.current;
      const rect = el?.getBoundingClientRect();
      const over =
        !!rect &&
        rect.width > 0 &&
        e.clientX >= rect.left &&
        e.clientX < rect.right &&
        e.clientY >= rect.top &&
        e.clientY < rect.bottom &&
        !(e.target as Element | null)?.closest?.(CONTROLS);
      setAt(over ? { x: e.clientX, y: e.clientY, rect } : null);
    };
    const onLeave = () => setAt(null);
    window.addEventListener('pointermove', onMove);
    document.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      setAt(null);
    };
  }, [brushing, target]);
  if (!brushing || !at) return null;
  const [perX, perY] = pxPerMm(at.rect);
  const rx = Math.max(1, (brushMm / 2) * perX);
  const ry = Math.max(1, (brushMm / 2) * perY);
  return createPortal(
    <div
      data-testid="scan-brush-cursor"
      aria-hidden
      className="pointer-events-none fixed z-[60] rounded-full"
      style={{
        left: at.x - rx,
        top: at.y - ry,
        width: rx * 2,
        height: ry * 2,
        border: `1.5px solid ${tool === 'paint' ? '#facc15' : '#f8fafc'}`,
        // A dark edge so the circle shows on bright tissue too.
        boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.6)',
      }}
    />,
    document.body,
  );
}
