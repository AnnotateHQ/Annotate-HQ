import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import Modal from './Modal';

// Placed in a "space-y-5" page, the backdrop must not take that page's top margin, which
// would leave an uncovered strip above it.
describe('the backdrop', () => {
  it('takes no margin from the page it is placed in', () => {
    render(
      <div className="space-y-5">
        <p>Heading</p>
        <Modal open onClose={() => {}} title="New workspace">
          <input aria-label="Name" />
        </Modal>
      </div>,
    );
    const backdrop = document.querySelector('.overlay-backdrop') as HTMLElement;
    expect(backdrop.style.margin).toBe('0px');
  });
});

describe('Enter in a dialog', () => {
  function open(onSubmit?: () => void) {
    render(
      <Modal open onClose={() => {}} title="New Sample" onSubmit={onSubmit}>
        <input aria-label="Sample name" />
        <textarea aria-label="Notes" />
        <input type="checkbox" aria-label="Keep" />
      </Modal>,
    );
  }

  it('sends the dialog from a one-line box', () => {
    const onSubmit = vi.fn();
    open(onSubmit);
    fireEvent.keyDown(screen.getByLabelText('Sample name'), { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('not from a text area or a tick box, nor with Shift', () => {
    const onSubmit = vi.fn();
    open(onSubmit);
    fireEvent.keyDown(screen.getByLabelText('Notes'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByLabelText('Keep'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByLabelText('Sample name'), { key: 'Enter', shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('neither sends nor closes on Enter or Escape typed into an input method', () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="New Sample" onSubmit={onSubmit}>
        <input aria-label="Sample name" />
      </Modal>,
    );
    const box = screen.getByLabelText('Sample name');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a dialog without onSubmit ignores Enter', () => {
    open();
    expect(() =>
      fireEvent.keyDown(screen.getByLabelText('Sample name'), { key: 'Enter' }),
    ).not.toThrow();
  });
});

/**
 * Backdrop dismissal has to survive a text selection that runs past the panel
 * edge. A click event fires on the nearest common ancestor of its mousedown and
 * mouseup, so releasing a drag over the backdrop reports a backdrop click even
 * though the gesture began inside the dialog. Closing on that would lose
 * whatever the user had typed.
 */
describe('Modal backdrop dismissal', () => {
  function open() {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="New Sample">
        <input aria-label="Sample name" />
      </Modal>,
    );
    return {
      onClose,
      backdrop: document.querySelector('.overlay-backdrop') as HTMLElement,
      panel: document.querySelector('.overlay-panel') as HTMLElement,
    };
  }

  it('closes when the press and the release both land on the backdrop', () => {
    const { onClose, backdrop } = open();
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when a drag starts inside the panel and ends on the backdrop', () => {
    const { onClose, panel, backdrop } = open();
    fireEvent.mouseDown(panel);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open for a plain click inside the panel', () => {
    const { onClose, panel } = open();
    fireEvent.mouseDown(panel);
    fireEvent.click(panel);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a press on the backdrop that releases inside the panel does not close', () => {
    const { onClose, backdrop, panel } = open();
    fireEvent.mouseDown(backdrop);
    fireEvent.click(panel);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('still closes on Escape and on the header button', () => {
    const { onClose } = open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByRole('button')[0] as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

/**
 * Marked aria-modal, the dialog promises that the page behind it is out of
 * reach. So Tab must stay inside it, and a dialog without an autoFocus field
 * must still take focus when it opens, rather than leave it on the button
 * behind the backdrop.
 */
describe('Modal keyboard focus', () => {
  function Harness({
    withField = true,
    autoFocusField = false,
  }: {
    withField?: boolean;
    autoFocusField?: boolean;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open it</button>
        <button>Behind</button>
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          title="Dialog"
          footer={
            <>
              <button onClick={() => setOpen(false)}>Cancel</button>
              <button>Save</button>
            </>
          }
        >
          {withField ? (
            <input aria-label="Name" autoFocus={autoFocusField} />
          ) : (
            <p>Nothing to type.</p>
          )}
        </Modal>
      </>
    );
  }

  function openWithKeyboard() {
    const opener = screen.getByRole('button', { name: 'Open it' });
    opener.focus();
    fireEvent.click(opener);
    return opener;
  }

  it('moves focus to the first field on open', () => {
    render(<Harness />);
    openWithKeyboard();
    expect(screen.getByLabelText('Name')).toHaveFocus();
  });

  it('without a field, focuses the first button of the content or footer, not the close button', () => {
    render(<Harness withField={false} />);
    openWithKeyboard();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('keeps Tab and Shift+Tab inside the dialog', () => {
    render(<Harness />);
    openWithKeyboard();
    const save = screen.getByRole('button', { name: 'Save' });
    const close = screen.getByRole('button', { name: 'Close' });
    save.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    // Focus wraps around to the first focusable element, the header's close button.
    expect(close).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(save).toHaveFocus();
  });

  it('pulls focus back in when it has left the dialog', () => {
    render(<Harness />);
    openWithKeyboard();
    screen.getByRole('button', { name: 'Behind', hidden: true }).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('gives focus back to the opener on close', () => {
    render(<Harness />);
    const opener = openWithKeyboard();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(opener).toHaveFocus();
  });

  // A field with autoFocus takes focus before the dialog's own code runs.
  it('gives focus back to the opener on close when a field had autoFocus', () => {
    render(<Harness autoFocusField />);
    const opener = openWithKeyboard();
    expect(screen.getByLabelText('Name')).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(opener).toHaveFocus();
  });

  it('Escape closes only the dialog on top', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(
      <>
        <Modal open onClose={outer} title="Outer">
          <p>outer</p>
        </Modal>
        <Modal open onClose={inner} title="Inner">
          <p>inner</p>
        </Modal>
      </>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  // A dialog left open in a page kept inert behind "Your session has ended" must not pull Tab
  // focus back towards that page (away from the panel's password field), and must not close
  // unseen on Escape.
  it('leaves Tab and Escape to the session panel while its page is kept inert', () => {
    const onClose = vi.fn();
    render(
      <>
        <div inert>
          <Modal open onClose={onClose} title="Behind the panel">
            <input aria-label="Name" />
          </Modal>
        </div>
        <input aria-label="Password" />
      </>,
    );
    const password = screen.getByLabelText('Password');
    password.focus();
    const tab = fireEvent.keyDown(document, { key: 'Tab' });
    expect(tab).toBe(true);
    expect(password).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
