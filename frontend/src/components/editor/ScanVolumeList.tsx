import { useMemo } from 'react';
import { useAnnotationStore, useEditorUIStore, useViewportStore } from '../../stores/editor';
import { labelVolumes, type LabelVolume } from '../../lib/scanMeasure';
import { useAuthStore } from '../../stores/authStore';
import { isOwnAnnotation } from '../../lib/annotationOwnership';
import type { EditorAnnotation } from '../../stores/editor/types';
import type { ScanMeta } from '../../types';

/** The same annotations, in the same order: nothing in them changed. */
function sameItems(a: readonly EditorAnnotation[], b: readonly EditorAnnotation[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Each label's volume, by scan, kept while its shapes are the same objects. Every change to the
 * annotations (a slice mark, a text, one shape) gives a new list, and computing every volume
 * again took seconds on a scan with thousands of shapes. Only the label whose shapes changed is
 * computed again.
 */
type Computed = Map<
  string,
  { items: EditorAnnotation[]; scale: number; volume: LabelVolume | undefined }
>;
const computed = new WeakMap<ScanMeta, Computed>();

function volumeOf(
  meta: ScanMeta,
  scale: number,
  key: string,
  items: EditorAnnotation[],
): LabelVolume | undefined {
  let byGroup = computed.get(meta);
  if (!byGroup) computed.set(meta, (byGroup = new Map() as Computed));
  const before = byGroup.get(key);
  if (before && before.scale === scale && sameItems(before.items, items)) return before.volume;
  const [volume] = labelVolumes(
    items.map((a) => ({
      labelId: a.labelId,
      labelName: a.labelName,
      color: a.labelColor,
      frame: a.frameNumber,
      points: a.geometry,
    })),
    scale,
    meta.spacing,
    meta.shape[2],
    meta.shape[1],
  );
  byGroup.set(key, { items, scale, volume });
  return volume;
}

/**
 * Each label's volume, computed from the shapes on the slices of the layer the user works on:
 * their own shapes, or the final set while they have it or once the sample is approved. Other
 * annotators' layers are never counted, so a reviewer sees volumes once they have built the final
 * set.
 */
export default function ScanVolumeList({ meta }: { meta: ScanMeta }) {
  const annotations = useAnnotationStore((s) => s.annotations);
  const finalLayer = useAnnotationStore((s) => s.finalLayer);
  const finalFrozen = useAnnotationStore((s) => s.finalFrozen);
  const videoSize = useViewportStore((s) => s.videoSize);
  const hidden = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const uid = useAuthStore((s) => s.user?.id);
  const volumes = useMemo(() => {
    const scale = videoSize.width > 0 ? meta.shape[2] / videoSize.width : 1;
    // On an approved sample, the final set for those who see it (annotators never get its rows).
    const final = finalLayer || (finalFrozen && annotations.some((a) => a.isFinal));
    // The working layer's shapes, label by label.
    const byLabel = new Map<string, EditorAnnotation[]>();
    for (const a of annotations) {
      if (a.visible === false || a.type !== 'polygon' || a.geometry.length < 3) continue;
      if (final ? !a.isFinal : a.isFinal || !isOwnAnnotation(a, uid)) continue;
      if (a.createdById && !a.isFinal && hidden.has(a.createdById)) continue;
      const items = byLabel.get(a.labelId);
      if (items) items.push(a);
      else byLabel.set(a.labelId, [a]);
    }
    const layer = final ? 'final' : 'own';
    // The largest first.
    return [...byLabel]
      .flatMap(([labelId, items]) => volumeOf(meta, scale, `${layer} ${labelId}`, items) ?? [])
      .sort((p, q) => q.ml - p.ml);
  }, [annotations, finalLayer, finalFrozen, hidden, uid, videoSize.width, meta]);
  if (volumes.length === 0) return null;
  return (
    <div>
      <div className="font-medium text-gray-200 mb-1">Volumes</div>
      <ul className="space-y-0.5 tabular-nums" aria-label="Volumes">
        {volumes.map((v) => (
          <li key={v.labelId} className="flex items-center gap-1.5">
            <span
              className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
              style={{ background: v.color }}
            />
            <span className="flex-1 min-w-0 truncate">{v.labelName}</span>
            <span>{v.ml >= 10 ? v.ml.toFixed(0) : v.ml.toFixed(1)} mL</span>
            <span className="text-gray-500 w-16 text-right">
              {v.slices} slice{v.slices === 1 ? '' : 's'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
