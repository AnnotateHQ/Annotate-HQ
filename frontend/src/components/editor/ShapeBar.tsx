import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { PenLine, Pentagon, Scissors, Trash2 } from 'lucide-react';
import type { Point } from '@/lib/geometry';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { formatNumber } from '@/lib/formatNumber';
import { useFrameNaming } from '@/lib/frameNaming';
import { keepDistances, simplifyOutline } from '@/lib/simplifyOutline';
import { useAuthStore } from '@/stores/authStore';
import { useAnnotationStore, useEditorUIStore, type EditorAnnotation } from '@/stores/editor';
import { refusedAsReadOnly } from '@/hooks/editor/readOnlyNotice';
import { sliderKeysBack, useKeysBackAfterPick } from '@/hooks/editor/keysBackAfterPick';

/** How far, in pixels of the image, a reduced outline may be from the outline
 *  as it is. The first step keeps every point. The slider shows them the other
 *  way round: at its right end every point is kept, and moving it to the left
 *  keeps fewer. */
const STEPS_PX = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6];
const LAST_STEP = STEPS_PX.length - 1;

type Scope = 'shape' | 'frame' | 'every';

const button =
  'flex items-center gap-1 px-2 py-0.5 rounded border border-[#334155] hover:bg-slate-700 whitespace-nowrap';

/**
 * The strip shown over the picture while an outline is selected with the
 * Select tool, in place of the tool strips. It changes the outline:
 *
 * - Points: the slider reduces the points of the outline (or of every
 *   outline of its label on this frame, or on every frame), keeping each
 *   within the distance shown (simplifyOutline). The reduced outline is
 *   drawn over the one as it is while the slider moves; nothing changes until
 *   Apply, and Ctrl+Z gives the points back.
 * - Redraw part: the next click on a dot starts redrawing part of the outline,
 *   as Shift+click on a dot does.
 * - Cut in two: picks the cut tool (Slice, or Cut shape on a CT).
 * - Delete.
 *
 * Only the user's own outlines (or the final set's while they have it) are
 * changed, in the layer of the selected one.
 */
export default function ShapeBar({
  shape,
  unitsPerPixel,
  status = null,
}: {
  shape: EditorAnnotation;
  /** Annotation units in one pixel of the image (a voxel's side on a CT). */
  unitsPerPixel: number;
  status?: ReactNode;
}) {
  const n = useFrameNaming();
  const uid = useAuthStore((s) => s.user?.id);
  const annotations = useAnnotationStore((s) => s.annotations);
  const setOutlinePreview = useAnnotationStore((s) => s.setOutlinePreview);
  const redrawArmed = useEditorUIStore((s) => s.redrawArmed);
  const setRedrawArmed = useEditorUIStore((s) => s.setRedrawArmed);
  const scopeKeys = useKeysBackAfterPick();
  const [step, setStep] = useState(0);
  const [scope, setScope] = useState<Scope>('shape');

  const targets = useMemo(() => {
    if (scope === 'shape') return [shape];
    const final = shape.isFinal ?? false;
    return annotations.filter(
      (a) =>
        a.labelId === shape.labelId &&
        a.type === 'polygon' &&
        a.visible &&
        (a.isFinal ?? false) === final &&
        isOwnAnnotation(a, uid) &&
        (scope === 'every' || a.frameNumber === shape.frameNumber),
    );
  }, [annotations, scope, shape, uid]);

  const tolerance = STEPS_PX[step]! * unitsPerPixel;
  const sliding = tolerance > 0;
  // Computed once per outline while the slider is away from its start, then
  // read for every step (keepDistances).
  const distances = useMemo(
    () => (sliding ? new Map(targets.map((a) => [a.id, keepDistances(a.geometry)])) : null),
    [targets, sliding],
  );
  const preview = useMemo(() => {
    if (!distances) return null;
    const out = new Map<string, Point[]>();
    for (const a of targets) {
      const reduced = simplifyOutline(a.geometry, tolerance, distances.get(a.id));
      if (reduced.length < a.geometry.length) out.set(a.id, reduced);
    }
    return out;
  }, [targets, distances, tolerance]);

  useEffect(() => setOutlinePreview(preview), [preview, setOutlinePreview]);
  useEffect(
    () => () => {
      setOutlinePreview(null);
      setRedrawArmed(false);
    },
    [setOutlinePreview, setRedrawArmed],
  );

  const total = targets.reduce((sum, a) => sum + a.geometry.length, 0);
  const kept = preview
    ? targets.reduce((sum, a) => sum + (preview.get(a.id)?.length ?? a.geometry.length), 0)
    : total;
  const shapes = targets.length === 1 ? '' : ` on ${formatNumber(targets.length)} shapes`;

  const apply = () => {
    if (!preview || preview.size === 0) {
      setStep(0);
      return;
    }
    if (refusedAsReadOnly()) return;
    if (useAnnotationStore.getState().reshapeMany(preview)) setStep(0);
  };

  const remove = () => {
    if (refusedAsReadOnly()) return;
    const ann = useAnnotationStore.getState();
    ann.removeAnnotation(shape.id);
    ann.setSelectedAnnotationId(null);
  };

  return (
    <div
      className="absolute top-0 left-0 right-0 z-40 flex flex-wrap items-center gap-x-3 gap-y-1 bg-[#1e293b] border-b border-[#334155] px-3 py-1 text-xs text-white"
      data-testid="shape-bar"
    >
      <span className="flex items-center gap-1 font-medium max-w-[10rem] truncate">
        <Pentagon size={12} className="shrink-0" style={{ color: shape.labelColor }} />
        {shape.labelName}
      </span>
      <label className="flex items-center gap-1.5">
        <span className="text-gray-300">Points</span>
        <input
          type="range"
          aria-label="Points"
          min={0}
          max={LAST_STEP}
          step={1}
          value={LAST_STEP - step}
          {...sliderKeysBack}
          onChange={(e) => setStep(LAST_STEP - Number(e.target.value))}
          className="w-28 h-1.5 accent-purple-400"
        />
      </label>
      <span data-testid="shape-bar-points" className="whitespace-nowrap">
        {sliding
          ? `${formatNumber(kept)} of ${formatNumber(total)} points${shapes}`
          : `${formatNumber(total)} points${shapes}`}
        {sliding && (
          <span className="text-gray-400"> · up to {STEPS_PX[step]} px from the outline</span>
        )}
      </span>
      <select
        data-own-keys
        aria-label="Outlines changed"
        value={scope}
        {...scopeKeys.props}
        onChange={(e) => {
          setScope(e.target.value as Scope);
          scopeKeys.picked(e.currentTarget);
        }}
        className="select-dark max-w-[14rem]"
      >
        <option value="shape">This shape</option>
        <option value="frame">
          {shape.labelName} on this {n.word}
        </option>
        <option value="every">
          {shape.labelName} on every {n.word}
        </option>
      </select>
      {sliding && (
        <>
          <button
            type="button"
            onClick={apply}
            className="px-2 py-0.5 rounded bg-purple-600 hover:bg-purple-700 font-medium"
          >
            Apply
          </button>
          <button type="button" onClick={() => setStep(0)} className={button}>
            Cancel
          </button>
        </>
      )}
      <span className="flex items-center gap-2 border-l border-[#334155] pl-3">
        <button
          type="button"
          aria-pressed={redrawArmed}
          title="Shift+click on a dot"
          onClick={() => setRedrawArmed(!redrawArmed)}
          className={`${button} ${redrawArmed ? 'bg-purple-600 border-purple-500 hover:bg-purple-700' : ''}`}
        >
          <PenLine size={12} />
          Redraw part
        </button>
        {redrawArmed && <span className="text-gray-300">Click a dot of the outline to start</span>}
        <button
          type="button"
          title="Alt+J"
          onClick={() => useEditorUIStore.getState().setActiveTool('slice')}
          className={button}
        >
          <Scissors size={12} />
          Cut in two
        </button>
        <button type="button" title="T or Delete" onClick={remove} className={button}>
          <Trash2 size={12} />
          Delete
        </button>
      </span>
      {status && <div className="border-l border-[#334155] pl-3">{status}</div>}
    </div>
  );
}
