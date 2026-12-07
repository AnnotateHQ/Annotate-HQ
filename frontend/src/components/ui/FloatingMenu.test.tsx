import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import FloatingMenu from './FloatingMenu';

afterEach(() => vi.restoreAllMocks());

describe('FloatingMenu', () => {
  // Inside a view that cuts off what goes past its edges, a menu would be cut
  // off or covered by the next view: it is put on the page's body instead.
  it('opens on the page body at the point, on top of everything', () => {
    const { container } = render(
      <div style={{ overflow: 'hidden' }}>
        <FloatingMenu x={40} y={60}>
          <button>Delete shape</button>
        </FloatingMenu>
      </div>,
    );
    const menu = screen.getByRole('button', { name: 'Delete shape' }).parentElement!;
    expect(container.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
    expect(menu.style.left).toBe('40px');
    expect(menu.style.top).toBe('60px');
    expect(Number(menu.style.zIndex)).toBeGreaterThanOrEqual(1000);
  });

  it('opens above and left of the point when there is no room below or to the right', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 200,
      height: 150,
    } as DOMRect);
    render(
      <FloatingMenu x={window.innerWidth - 50} y={window.innerHeight - 20}>
        <button>Delete shape</button>
      </FloatingMenu>,
    );
    const menu = screen.getByRole('button', { name: 'Delete shape' }).parentElement!;
    expect(menu.style.left).toBe(`${window.innerWidth - 250}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - 170}px`);
  });
});
