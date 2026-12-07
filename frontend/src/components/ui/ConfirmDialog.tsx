import { useEffect, useRef, useState } from 'react';
import Modal from './Modal';
import CapitalsHint from './CapitalsHint';
import { BLANK_NAME_PHRASE, typedNameMatches } from '@/lib/typedName';
import { isBlankName } from '@/lib/names';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called with the password typed, or '' when none is asked for. */
  onConfirm: (password: string) => void;
  title: string;
  message: string;
  confirmLabel?: string;
  /** The label of the button that backs out, when "Cancel" would be ambiguous (for example
   *  "Keep uploading" when the action is cancelling an upload). */
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  /**
   * When set, the confirm button stays disabled until this name has been typed
   * in capital letters. For deletions whose cost is out of all proportion to
   * the effort of clicking: a dataset takes its video, its samples and every
   * annotation on them, and none of it comes back. The name itself is not
   * repeated in the label (the message names it); typing it in capitals is a
   * deliberate act a reflexive copy-paste of the label cannot satisfy.
   */
  confirmName?: string;
  /** What is being deleted, for the label: "workspace", "dataset", "sample". */
  confirmNoun?: string;
  /**
   * Also ask for the person's own password, for deletions the server only
   * performs after re-authentication (for example a workspace). The confirm
   * button stays disabled until something is typed; the server checks it.
   */
  askPassword?: boolean;
  /** Keep the confirm button disabled, e.g. while the dialog still checks
   *  what confirming would do. Cancel stays available. */
  confirmDisabled?: boolean;
}

export default function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  loading = false,
  confirmName,
  confirmNoun = 'item',
  askPassword = false,
  confirmDisabled = false,
}: Props) {
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');

  // Start every visit blank. This component stays mounted between openings, so
  // a name typed for an earlier target would otherwise still be sitting in
  // the box, pre-armed against whatever is being deleted next.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setTyped('');
      setPassword('');
    }
  }

  // Set at the click, before the button can re-render as disabled, so a double click on
  // "Delete dataset" sends the delete only once. Reset on each opening, and once the request
  // has ended (`loading` back to false), so a refused request can be tried again.
  const confirmedRef = useRef(false);
  useEffect(() => {
    if (open) confirmedRef.current = false;
  }, [open]);
  useEffect(() => {
    if (!loading) confirmedRef.current = false;
  }, [loading]);

  const gated = confirmName != null;
  // A name with nothing visible in it cannot be typed; a fixed word stands
  // in for it (see BLANK_NAME_PHRASE).
  const blankName = gated && isBlankName(confirmName);
  const matches = confirmName == null || typedNameMatches(typed, confirmName);
  const ready = matches && (!askPassword || password !== '') && !confirmDisabled;
  const confirm = () => {
    if (confirmedRef.current) return;
    confirmedRef.current = true;
    onConfirm(askPassword ? password : '');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-sm"
      footer={
        <>
          <button className="btn-secondary" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </button>
          <button
            className={danger ? 'btn-danger' : 'btn-primary'}
            onClick={confirm}
            disabled={loading || !ready}
          >
            {loading ? 'Processing…' : confirmLabel}
          </button>
        </>
      }
    >
      <p className="text-sm text-slate-600 dark:text-slate-300">{message}</p>
      {gated && (
        <div className="field-stack mt-3">
          <label className="field-label" htmlFor="confirm-name">
            {blankName
              ? `This ${confirmNoun}'s name has no visible characters. Type ${BLANK_NAME_PHRASE} to confirm`
              : `Type the name of the ${confirmNoun} in capital letters to confirm`}
          </label>
          <input
            id="confirm-name"
            className="input"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && ready && !loading) confirm();
            }}
            disabled={loading}
            autoComplete="off"
            autoFocus
          />
          <CapitalsHint typed={typed} name={confirmName} />
        </div>
      )}
      {askPassword && (
        <div className="field-stack mt-3">
          <label className="field-label" htmlFor="confirm-password">
            Your password
          </label>
          <input
            id="confirm-password"
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && ready && !loading) confirm();
            }}
            disabled={loading}
            autoComplete="current-password"
            autoFocus={!gated}
          />
        </div>
      )}
    </Modal>
  );
}
