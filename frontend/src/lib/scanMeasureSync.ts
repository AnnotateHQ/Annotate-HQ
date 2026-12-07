/**
 * Saving the user's measurements on a CT sample with their work. The user's
 * own measurements are those with no author (createdById); other people's,
 * shown to those who see every annotator's work, are never sent.
 */
import type { ScanMeasurePayload, ScanMeasureRow } from '../api/scanMeasures';
import type { Measure, XY } from './scanMeasure';
import { useScanStore } from '../stores/editor/scanStore';
import { useAnnotationStore } from '../stores/editor';

/** A measurement as it is sent to the server. */
function toPayload(m: Measure): ScanMeasurePayload {
  return {
    kind: m.kind,
    plane: m.plane ?? null,
    z: m.z,
    points: m.kind === 'angle' ? [m.a, m.vertex, m.b] : [m.a, m.b],
  };
}

/** The user's own measurements, as they are sent. */
export function ownMeasures(measures: Measure[]): ScanMeasurePayload[] {
  return measures.filter((m) => !m.createdById).map(toPayload);
}

/** What the user's own measurements are, to tell whether they changed. */
export function ownMeasuresKey(measures: Measure[]): string {
  return JSON.stringify(ownMeasures(measures));
}

/** The author given to a measurement whose account was deleted: it is not the
 *  user's own, so it cannot be removed or saved again as theirs. */
const NO_AUTHOR = 'deleted-account';

/** A measurement as the server gives it. The user's own get no author. */
export function fromRow(row: ScanMeasureRow, userId: string | undefined): Measure {
  const [a, second, third] = row.points;
  const on = {
    id: row.id,
    z: row.z,
    ...(row.plane ? { plane: row.plane } : {}),
    ...(row.created_by_id === userId ? {} : { createdById: row.created_by_id ?? NO_AUTHOR }),
  };
  const xy = (p: XY | undefined): XY => [p?.[0] ?? 0, p?.[1] ?? 0];
  if (row.kind === 'angle') {
    return { ...on, kind: 'angle', a: xy(a), vertex: xy(second), b: xy(third) };
  }
  return { ...on, kind: row.kind, a: xy(a), b: xy(second) };
}

/** The user's own measurements on ``sampleId`` when they differ from what is
 *  stored and may be saved, else null: none are loaded for this sample, or the
 *  sample is read-only for the user. */
export function pendingMeasures(
  sampleId: string,
): { measures: ScanMeasurePayload[]; key: string } | null {
  const scan = useScanStore.getState();
  if (scan.measuresSample !== sampleId || useAnnotationStore.getState().readOnly) return null;
  const key = ownMeasuresKey(scan.measures);
  return key === scan.savedMeasures ? null : { measures: ownMeasures(scan.measures), key };
}
