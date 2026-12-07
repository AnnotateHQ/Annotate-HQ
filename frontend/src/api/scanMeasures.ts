import api from './client';
import type { SidePlane, XY } from '../lib/scanMeasure';

/** A measurement as the server keeps it (routes/scan_measures.py): its view
 *  (no plane for the axial view), where that view is, and its points. */
export interface ScanMeasureRow {
  id: string;
  kind: 'length' | 'angle' | 'ellipse';
  plane: SidePlane | null;
  z: number;
  points: XY[];
  created_by_id: string | null;
}

export type ScanMeasurePayload = Omit<ScanMeasureRow, 'id' | 'created_by_id'>;

/** The measurements on a sample the user may see: their own, and everyone's
 *  where they see every annotator's work. */
export async function getScanMeasures(sampleId: string): Promise<ScanMeasureRow[]> {
  const { data } = await api.get<ScanMeasureRow[]>('/scan-measures', {
    params: { sample_id: sampleId },
  });
  return data;
}

/** Replaces the user's own measurements on a sample. */
export async function saveScanMeasures(
  sampleId: string,
  measures: ScanMeasurePayload[],
): Promise<ScanMeasureRow[]> {
  const { data } = await api.put<ScanMeasureRow[]>(`/scan-measures/${sampleId}`, { measures });
  return data;
}
