import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { useRef } from 'react';
import { useInWindow } from './useInWindow';

function Menu({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useInWindow(ref, open);
  return open ? <div ref={ref} data-testid="menu" /> : null;
}

const at = (left: number) =>
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left,
    right: left + 192,
    top: 0,
    bottom: 40,
    width: 192,
    height: 40,
  } as DOMRect);

describe('useInWindow', () => {
  afterEach(() => vi.restoreAllMocks());

  it('moves a menu that would start off the left edge back inside the window', () => {
    at(-15);
    const { getByTestId } = render(<Menu open />);
    expect(getByTestId('menu').style.right).toBe('-19px');
  });

  it('leaves a menu that fits where it is', () => {
    at(200);
    const { getByTestId } = render(<Menu open />);
    expect(getByTestId('menu').style.right).toBe('');
  });
});
