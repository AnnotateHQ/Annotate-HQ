import api from './client';

/** A reviewer's current decision about one annotator's annotation. */
type AdjudicationVerdict = 'accepted' | 'corrected' | 'rejected';

export interface Adjudication {
  id: string;
  annotation_id: string;
  reviewer_id: string | null;
  reviewer_name: string | null;
  verdict: AdjudicationVerdict;
  note: string | null;
  /** The reviewer's own annotation that currently serves as the correction. */
  correction_id: string | null;
  created_at: string;
}

/** Lists the verdicts recorded on a sample. Only reviewers and managers may
 *  read them: annotators work blind and get a 403, so callers must expect that
 *  response and not show it as an error. */
export async function listAdjudications(sampleId: string): Promise<Adjudication[]> {
  const { data } = await api.get<Adjudication[]>('/adjudications', {
    params: { sample_id: sampleId },
  });
  return data;
}

export async function withdrawAdjudication(adjudicationId: string): Promise<void> {
  await api.delete(`/adjudications/${adjudicationId}`);
}
