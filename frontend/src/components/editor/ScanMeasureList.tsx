import { Trash2, X } from 'lucide-react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { usePlaybackStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { getAnnotators } from '../../api/agreement';
import { useShownMeasures } from '../../hooks/editor/useShownMeasures';
import {
  measureAngle,
  measureEllipse,
  measureLength,
  measurePlace,
  type Measure,
} from '../../lib/scanMeasure';
import { realValue, showReal } from '../../lib/scanSeries';
import type { ScanMeta } from '../../types';

/** The list of measurements, each with its slice, or with its plane for one made
 *  on a side view. Clicking one goes to its slice or plane. Someone else's
 *  measurement shows its author's name, and only the user's own can be
 *  removed. */
export default function ScanMeasureList({ meta }: { meta: ScanMeta }) {
  const measures = useShownMeasures();
  const volume = useScanStore((s) => s.volume);
  const remove = useScanStore((s) => s.removeMeasure);
  const clear = useScanStore((s) => s.clearMeasures);
  const { sampleId } = useParams<{ sampleId: string }>();
  const othersShown = measures.some((m) => m.createdById);
  // The same query as the Objects list's, for the annotators' names.
  const { data: annotators } = useQuery({
    queryKey: ['agreement-annotators', sampleId],
    queryFn: () => getAnnotators(sampleId!),
    enabled: !!sampleId && othersShown,
    staleTime: 60_000,
  });
  if (measures.length === 0) return null;
  const nameOf = (id: string) => annotators?.find((a) => a.id === id)?.full_name ?? 'Annotator';
  const anyOwn = measures.some((m) => !m.createdById);
  const unit = meta.hounsfield ? ' HU' : '';
  const describe = (m: Measure): string => {
    if (m.kind === 'length') return `${measureLength(m, meta.spacing).toFixed(1)} mm`;
    if (m.kind === 'angle') return `${measureAngle(m, meta.spacing).toFixed(1)}°`;
    const st = volume ? measureEllipse(volume, m, meta.spacing) : null;
    if (!st) return 'Ellipse';
    // Show real values, as on the image, not the stored numbers of a scan whose
    // values are stored scaled.
    const mean = showReal(meta, realValue(meta, st.mean));
    const sd = showReal(meta, st.sd * Math.abs(meta.scale?.slope ?? 1));
    return `Mean ${mean}${unit} ± ${sd}, ${(st.areaMm2 / 100).toFixed(2)} cm²`;
  };
  // A side view's measurement: that view moves to its plane.
  const goTo = (m: Measure) => {
    if (!m.plane) {
      usePlaybackStore.getState().setCurrentFrame(m.z);
      return;
    }
    const scan = useScanStore.getState();
    const c = scan.cross;
    scan.setCross(m.plane === 'coronal' ? { x: c.x, y: m.z } : { x: m.z, y: c.y });
  };
  return (
    <ul className="mt-1.5 space-y-0.5" aria-label="Measurements">
      {measures.map((m) => (
        <li key={m.id} className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => goTo(m)}
            className="flex-1 min-w-0 truncate text-left hover:text-white tabular-nums"
            title={m.plane ? 'Go to its plane' : 'Go to its slice'}
          >
            <span className="text-gray-500">{measurePlace(m)}</span> {describe(m)}
            {m.createdById && <span className="text-gray-500"> · {nameOf(m.createdById)}</span>}
          </button>
          {!m.createdById && (
            <button
              type="button"
              onClick={() => remove(m.id)}
              aria-label="Remove this measurement"
              className="p-0.5 rounded text-gray-500 hover:text-white hover:bg-[#1f2937]"
            >
              <X size={12} />
            </button>
          )}
        </li>
      ))}
      {anyOwn && (
        <li>
          <button
            type="button"
            onClick={clear}
            className="flex items-center gap-1 text-gray-400 hover:text-white"
            title={othersShown ? 'Removes your measurements' : undefined}
          >
            <Trash2 size={11} /> Clear all
          </button>
        </li>
      )}
    </ul>
  );
}
