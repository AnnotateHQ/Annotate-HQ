import { MapPin } from 'lucide-react';
import { useFrameNaming } from '../../lib/frameNaming';
import { frameSteps } from '../../lib/runFrames';
import { numberBoxKeys, type useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';

/** One of the two boxes. `value` uses the numbering shown to the user (a scan's slices
 *  count from 1). */
export interface FrameBox {
  value: string;
  /** Receives the box's text exactly as typed. Without it, the box only shows
   *  its value, and has no button. */
  onChange?: (typed: string) => void;
  /** Puts the current frame in the box. */
  onPin?: () => void;
  placeholder?: string;
  /** Hover text. */
  title?: string;
}

interface FrameRangeFieldsProps {
  from: FrameBox;
  to: FrameBox;
  /** The smallest and largest numbers the boxes accept, in the numbering shown to the user. */
  min: number;
  max?: number;
  /** "From frame" rather than "From", when no heading above names the frames. */
  wordInLabels?: boolean;
  /** Small boxes in a row with an arrow between them, for a narrow panel. */
  compact?: boolean;
}

/** The From and To boxes of a frame range, each with a button that puts the current frame in
 *  it, except a box that only shows its value. */
export default function FrameRangeFields({
  from,
  to,
  min,
  max,
  wordInLabels = false,
  compact = false,
}: FrameRangeFieldsProps) {
  const naming = useFrameNaming();
  const box = (end: 'From' | 'To', field: FrameBox) => (
    <label
      className={
        compact
          ? 'block text-[0.6875rem] font-medium text-slate-600 dark:text-slate-300'
          : 'text-xs text-slate-500 dark:text-slate-400'
      }
    >
      {wordInLabels ? `${end} ${naming.word}` : end}
      <span className={compact ? 'mt-1 flex items-center gap-1' : 'flex items-center gap-0.5'}>
        <input
          type={field.onChange ? 'number' : 'text'}
          className={`${
            compact
              ? 'w-16 border border-slate-300 dark:border-slate-600 rounded px-1.5 py-1 text-xs dark:[color-scheme:dark]'
              : 'flex-1 min-w-0 border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-sm dark:[color-scheme:dark]'
          } ${
            field.onChange
              ? 'dark:bg-gray-950'
              : 'bg-slate-50 text-slate-500 dark:bg-gray-900 dark:text-slate-400 cursor-default'
          }`}
          min={min}
          max={max}
          placeholder={field.placeholder}
          title={field.title}
          value={field.value}
          readOnly={!field.onChange}
          onKeyDown={numberBoxKeys}
          onChange={(e) => field.onChange?.(e.target.value)}
        />
        {field.onChange && field.onPin ? (
          <button
            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            title={`Use the current ${naming.word}`}
            aria-label={`Set ${end} to the current ${naming.word}`}
            onClick={field.onPin}
          >
            <MapPin size={12} />
          </button>
        ) : (
          // The button's room, so that both boxes are as wide.
          <span className="w-5 shrink-0" />
        )}
      </span>
    </label>
  );
  if (compact) {
    return (
      <div className="flex items-end gap-2">
        {box('From', from)}
        <span className="pb-1.5 text-slate-300">→</span>
        {box('To', to)}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-2">
      {box('From', from)}
      {box('To', to)}
    </div>
  );
}

interface FrameStepFieldProps {
  step: number;
  onChange: (step: number) => void;
  keysBack: ReturnType<typeof useKeysBackAfterPick>;
  className: string;
}

/** The "How often" select: every frame, or one frame in every N. */
export function FrameStepField({ step, onChange, keysBack, className }: FrameStepFieldProps) {
  const naming = useFrameNaming();
  return (
    <label className="block text-xs text-slate-500 dark:text-slate-400">
      How often
      <select
        className={className}
        data-own-keys
        value={step}
        {...keysBack.props}
        onChange={(e) => {
          onChange(Number(e.target.value));
          keysBack.picked(e.currentTarget);
        }}
      >
        {frameSteps(naming.word).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
