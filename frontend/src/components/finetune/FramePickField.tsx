import type { FrameNaming } from '../../lib/frameNaming';
import { formatNumber } from '../../lib/formatNumber';
import {
  ALL_FRAMES,
  FRAME_PICK_MAX,
  FRAME_PICK_START,
  framePickValid,
  type FramePick,
} from '../../lib/framePick';

interface Props {
  /** The list's id, for the caller's label. */
  id: string;
  value: FramePick;
  onChange: (pick: FramePick) => void;
  naming: FrameNaming;
  /** The frames to choose from and how many the choice takes, for the line
   *  under the field (null while they are not known). */
  counts?: { total: number; picked: number } | null;
  /** What the frames to choose from are, after "Every frame" (empty: every
   *  frame the samples give). */
  withWhat?: string;
  selectClassName: string;
  inputClassName: string;
  noteClassName: string;
  errorClassName?: string;
}

/**
 * Which of the frames to take (lib/framePick): every one, one in
 * N, or N at random, with a box for N. The export and the training forms use
 * it, so all of them offer the same choices.
 */
export default function FramePickField({
  id,
  value,
  onChange,
  naming,
  counts,
  withWhat = 'with shapes',
  selectClassName,
  inputClassName,
  noteClassName,
  errorClassName = 'text-xs text-red-600',
}: Props) {
  const usable = framePickValid(value);
  const which = withWhat ? ` ${withWhat}` : '';
  return (
    <>
      <div className="flex items-center gap-2">
        <select
          id={id}
          data-own-keys
          value={value.kind}
          onChange={(e) => {
            const kind = e.target.value as FramePick['kind'];
            onChange(kind === 'all' ? ALL_FRAMES : { kind, n: FRAME_PICK_START[kind] });
          }}
          className={selectClassName}
        >
          <option value="all">{`Every ${naming.word}${which}`}</option>
          <option value="step">One in N</option>
          <option value="random">N at random</option>
        </select>
        {value.kind !== 'all' && (
          <input
            type="number"
            aria-label={
              value.kind === 'step' ? `One ${naming.word} in` : `${naming.Words} at random`
            }
            aria-invalid={!usable}
            min={1}
            max={FRAME_PICK_MAX[value.kind]}
            step={1}
            value={Number.isNaN(value.n) ? '' : value.n}
            onChange={(e) =>
              onChange({
                kind: value.kind,
                n: e.target.value === '' ? Number.NaN : Number(e.target.value),
              })
            }
            className={inputClassName}
          />
        )}
      </div>
      {value.kind !== 'all' &&
        (!usable ? (
          <p className={errorClassName}>
            N: a whole number from 1 to {formatNumber(FRAME_PICK_MAX[value.kind])}.
          </p>
        ) : counts ? (
          <p className={noteClassName}>
            {`${formatNumber(counts.picked)} of the ${naming.count(counts.total)}${which}.`}
          </p>
        ) : null)}
    </>
  );
}
