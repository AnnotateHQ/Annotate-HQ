/** A mouse wheel's notch, in px of deltaY; a trackpad sends many smaller moves. */
const WHEEL_NOTCH = 40;

/**
 * One step (+1 or -1) for a wheel move, or 0 while a trackpad's small moves
 * have not yet added up to a notch. `rest` keeps the running total between
 * events (a ref can serve as one).
 */
export function wheelStep(rest: { current: number }, deltaY: number): -1 | 0 | 1 {
  if (deltaY === 0) return 0;
  const notch = Math.abs(deltaY) >= WHEEL_NOTCH;
  rest.current = notch ? 0 : rest.current + deltaY;
  if (!notch && Math.abs(rest.current) < WHEEL_NOTCH) return 0;
  const step = (notch ? deltaY : rest.current) > 0 ? 1 : -1;
  rest.current = 0;
  return step;
}
