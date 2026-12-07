import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ConfirmDialog from './ConfirmDialog';

describe('ConfirmDialog', () => {
  it('confirms on one click when no phrase is required', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        onConfirm={onConfirm}
        title="Delete sample"
        message="Sure?"
        confirmLabel="Delete"
      />,
    );
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  // A double click on "Delete dataset" must confirm only once, even when the second click
  // comes before the button shows the request in progress.
  it('confirms once on a double click, again once the request has ended, and on reopening', () => {
    const onConfirm = vi.fn();
    const dialog = (props: { open?: boolean; loading?: boolean }) => (
      <ConfirmDialog
        open={props.open ?? true}
        onClose={() => {}}
        onConfirm={onConfirm}
        title="Delete dataset"
        message="Sure?"
        confirmLabel="Delete"
        loading={props.loading ?? false}
      />
    );
    const { rerender } = render(dialog({}));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    // After the request has run and been refused, the dialog can be confirmed again.
    rerender(dialog({ loading: true }));
    rerender(dialog({ loading: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(2);
    // The dialog is closed and opened again for another item.
    rerender(dialog({ open: false }));
    rerender(dialog({ open: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(3);
  });
});

/**
 * The type-to-confirm gate. Deleting a dataset destroys its video, every sample
 * and every annotation on them, so the cost of a mis-click is an entire
 * annotation effort. The name has to be typed in capital letters before the
 * button is enabled.
 */
describe('ConfirmDialog type-to-confirm', () => {
  const open = (props: Partial<React.ComponentProps<typeof ConfirmDialog>> = {}) => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        onConfirm={onConfirm}
        title="Delete Dataset"
        message='Permanently delete "Chole 12"?'
        confirmLabel="Delete dataset"
        danger
        confirmName="Chole 12"
        confirmNoun="dataset"
        {...props}
      />,
    );
    return { onConfirm, button: screen.getByRole('button', { name: 'Delete dataset' }) };
  };

  it('starts disabled and cannot be clicked through', () => {
    const { onConfirm, button } = open();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('names the rule, not the phrase', () => {
    open();
    expect(
      screen.getByLabelText('Type the name of the dataset in capital letters to confirm'),
    ).toBeInTheDocument();
  });

  it('stays disabled for a near miss', () => {
    const { button } = open();
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'CHOLE 1' } });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'Chole 12' } });
    expect(button).toBeDisabled(); // the name as written is not enough: capitals
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'chole 12' } });
    expect(button).toBeDisabled();
  });

  // The label is shown in capitals like every label, so "in capital letters"
  // reads as styling: a name typed as written is told what is missing.
  it('says the name must be in capitals when it was typed as written, and only then', () => {
    open();
    const box = screen.getByLabelText(/to confirm/i);
    fireEvent.change(box, { target: { value: 'Chole 12' } });
    expect(screen.getByRole('status')).toHaveTextContent('Type the name in capital letters.');
    fireEvent.change(box, { target: { value: 'Chole 1' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'CHOLE 12' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('arms once the name is typed in capitals', () => {
    const { onConfirm, button } = open();
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'CHOLE 12' } });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('tolerates surrounding whitespace from a paste', () => {
    const { button } = open();
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: '  CHOLE 12 ' } });
    expect(button).toBeEnabled();
  });

  it('Enter submits only once the name matches', () => {
    const { onConfirm } = open();
    const box = screen.getByLabelText(/to confirm/i);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'CHOLE 12' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a dataset with no name yet does not gate on an empty string', () => {
    const { onConfirm, button } = open({ confirmName: undefined });
    expect(screen.queryByLabelText(/to confirm/i)).not.toBeInTheDocument();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('matches what the user reads, not the exact bytes: NFD names accept NFC typing', () => {
    // "Café" pasted from a macOS filename stores the accent as a combining
    // mark (NFD); a keyboard produces the precomposed form (NFC). They render
    // identically, so the identical-looking input must count as a match.
    const { button } = open({ confirmName: 'Cafe\u0301 Videos' });
    fireEvent.change(screen.getByLabelText(/to confirm/i), {
      target: { value: 'CAF\u00C9 VIDEOS' },
    });
    expect(button).toBeEnabled();
  });

  it('collapses whitespace runs the way the rendered label does', () => {
    // HTML collapses the double space in the label, so the displayed phrase is
    // the only thing a user can faithfully retype.
    const { button } = open({ confirmName: 'Chole  12' });
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'CHOLE 12' } });
    expect(button).toBeEnabled();
  });

  it('ignores invisible format characters that render as nothing', () => {
    // A zero-width space pasted into a name renders as nothing, and nothing
    // is what a keyboard can produce for it.
    const { button } = open({ confirmName: 'My\u200BWorkspace' });
    fireEvent.change(screen.getByLabelText(/to confirm/i), {
      target: { value: 'MYWORKSPACE' },
    });
    expect(button).toBeEnabled();
  });

  it('a whitespace-only name fails closed, never open', () => {
    // Nothing typeable can match a blank phrase. Dropping the gate instead would
    // make the most destructive button a single click.
    const { onConfirm, button } = open({ confirmName: '   ' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: '   ' } });
    expect(button).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // A name made only of zero-width spaces can still exist (from before such names were
  // refused), and no typed text could match it, so the dataset could never be deleted. A
  // fixed word stands in for a name with nothing visible in it.
  it('asks for DELETE when the name has nothing visible in it', () => {
    const zw = String.fromCharCode(0x200b).repeat(2);
    const { onConfirm, button } = open({ confirmName: zw });
    const box = screen.getByLabelText(
      "This dataset's name has no visible characters. Type DELETE to confirm",
    );
    fireEvent.change(box, { target: { value: zw } });
    expect(button).toBeDisabled();
    fireEvent.change(box, { target: { value: 'DELETE' } });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalled();
  });
});

/**
 * The password gate, for deletions the server performs only after
 * re-authentication (a workspace). The button stays disabled until both the
 * name and a password are entered, and the password is passed to the caller.
 */
describe('ConfirmDialog password gate', () => {
  it('passes the typed password to the caller once name and password are in', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        onConfirm={onConfirm}
        title="Delete Workspace"
        message="Sure?"
        confirmLabel="Delete workspace"
        confirmName="Ward 4"
        confirmNoun="workspace"
        askPassword
      />,
    );
    const button = screen.getByRole('button', { name: 'Delete workspace' });
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'WARD 4' } });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 's3cret' } });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledWith('s3cret');
  });

  // The dialog stays mounted between openings, so what was typed for one target must not
  // arm the button for the next.
  it('opens blank again after being closed', () => {
    const dialog = (open: boolean) => (
      <ConfirmDialog
        open={open}
        onClose={() => {}}
        onConfirm={() => {}}
        title="Delete Workspace"
        message="Sure?"
        confirmLabel="Delete workspace"
        confirmName="Ward 4"
        confirmNoun="workspace"
        askPassword
      />
    );
    const { rerender } = render(dialog(true));
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'WARD 4' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 's3cret' } });
    expect(screen.getByRole('button', { name: 'Delete workspace' })).toBeEnabled();
    rerender(dialog(false));
    rerender(dialog(true));
    expect(screen.getByLabelText(/to confirm/i)).toHaveValue('');
    expect(screen.getByLabelText('Your password')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Delete workspace' })).toBeDisabled();
  });

  it('asks for no password unless told to', () => {
    render(<ConfirmDialog open onClose={() => {}} onConfirm={() => {}} title="T" message="M" />);
    expect(screen.queryByLabelText('Your password')).toBeNull();
  });
});
