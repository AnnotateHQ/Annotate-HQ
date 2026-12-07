import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ErrorBoundary from './ErrorBoundary';

function Broken(): never {
  throw new Error("Cannot read properties of undefined (reading 'frames')");
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('says plainly that the page stopped, without the error itself', () => {
    vi.stubEnv('DEV', false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText(/stopped because of an error/)).toBeInTheDocument();
    expect(screen.queryByText(/Cannot read properties/)).not.toBeInTheDocument();
  });

  // A page that stopped is left like any page, with no full reload, which
  // would lose what other pages keep in memory.
  it('starts again when its reset key changes (the next page)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true;
    function Page() {
      if (broken) throw new Error('boom');
      return <p>Next page</p>;
    }
    const view = render(
      <ErrorBoundary resetKey="/a">
        <Page />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    broken = false;
    view.rerender(
      <ErrorBoundary resetKey="/b">
        <Page />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Next page')).toBeInTheDocument();
  });

  it('shows the given fallback, whose reset renders the children again', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true;
    function Panel() {
      if (broken) throw new Error('boom');
      return <p>Panel back</p>;
    }
    render(
      <ErrorBoundary fallback={(reset) => <button onClick={reset}>Try again</button>}>
        <Panel />
      </ErrorBoundary>,
    );
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Panel back')).toBeInTheDocument();
  });
});
