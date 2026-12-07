import { Lock } from 'lucide-react';

/** The lock shown, where shape labels are picked, next to a label whose shapes
 *  the user's own Track run locks (useLabelLocked). */
export default function LabelLock() {
  return (
    <span
      role="img"
      aria-label="Locked until your Track run ends"
      title="Locked until your Track run ends"
      className="shrink-0 inline-flex text-amber-600 dark:text-amber-400"
    >
      <Lock size={12} aria-hidden />
    </span>
  );
}
