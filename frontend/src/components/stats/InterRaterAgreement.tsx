import { Link } from 'react-router';
import { BarChart3 } from 'lucide-react';
import type { AgreementResult } from '@/api/agreement';
import type { Sample, Dataset } from '@/types';
import { eventWords } from '@/lib/eventWords';
import { namingFor } from '@/lib/frameNaming';
import { formatNumber } from '@/lib/formatNumber';

interface Props {
  agreementData: Record<string, AgreementResult>;
  samples: Sample[];
  datasetMap: Map<string, Dataset>;
  /** Samples whose agreement is hidden because the person annotates them (agreementHiddenCount). */
  hiddenCount?: number;
}

/** The words for a set of samples: events and frames on videos, slice marks
 *  and slices on CT scans, both when the samples mix the two. */
function wordsFor(video: boolean, ct: boolean) {
  if (ct && !video) {
    const n = namingFor('ct');
    return {
      events: eventWords(true).mode,
      event: 'slice mark',
      many: 'slice marks',
      one: 'slice',
      ones: n.words,
    };
  }
  if (ct && video) {
    return {
      events: 'Events and slice marks',
      event: 'event or slice mark',
      many: 'events or slice marks',
      one: 'frame or slice',
      ones: 'frames or slices',
    };
  }
  return {
    events: eventWords(false).mode,
    event: 'event',
    many: 'events',
    one: 'frame',
    ones: 'frames',
  };
}

const average = (values: number[]) =>
  values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;

// The same thresholds as the editor's panel and its legend.
const shareColor = (v: number) =>
  v >= 0.75 ? 'text-emerald-600' : v >= 0.5 ? 'text-yellow-600' : 'text-red-600';

/** A share, coloured by the thresholds above; a missing one shows as a dash,
 *  with why in its hover text. */
function Share({
  value,
  approx = false,
  empty = '–',
  why,
}: {
  value: number | null;
  approx?: boolean;
  empty?: string;
  why?: string;
}) {
  if (value === null) {
    return (
      <span className="text-slate-400" title={why}>
        {empty}
      </span>
    );
  }
  return (
    <span className={shareColor(value)}>
      {approx ? '≈ ' : ''}
      {(value * 100).toFixed(1)}%
    </span>
  );
}

/** One figure of a summary card, with what it is under it and, in its hover
 *  text, how it is counted. */
function CardFigure({
  children,
  caption,
  title,
}: {
  children: React.ReactNode;
  caption: string;
  title: string;
}) {
  return (
    <div title={title} className="cursor-help">
      <div className="stat-card-value text-xl">{children}</div>
      <div className="text-xs text-slate-500">{caption}</div>
    </div>
  );
}

/** Inter-rater agreement summary + per-sample table (samples with >= 2 annotators).
 *  Shapes and events each get their own figure, as in the editor's panel: the
 *  overall figure the server also gives mixes both. */
export default function InterRaterAgreement({
  agreementData,
  samples,
  datasetMap,
  hiddenCount = 0,
}: Props) {
  const entries = Object.entries(agreementData).filter(([, v]) => v.annotator_count >= 2);
  // Samples the person annotates blind, whose agreement the server leaves out.
  const hidden =
    hiddenCount > 0 ? (
      <p className="px-4 py-3 text-xs text-slate-500" data-testid="agreement-hidden">
        Agreement is hidden on {formatNumber(hiddenCount)} sample{hiddenCount === 1 ? '' : 's'} you
        annotate.
      </p>
    ) : null;
  if (entries.length === 0) {
    if (!hidden) return null;
    return (
      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3 className="section-heading flex items-center gap-2">
            <BarChart3 size={14} /> Inter-Rater Agreement
          </h3>
        </div>
        {hidden}
      </div>
    );
  }
  const sampleMap = new Map(samples.map((s) => [s.id, s]));
  const kindOf = (sid: string) => {
    const s = sampleMap.get(sid);
    return (s && datasetMap.get(s.dataset_id)?.media_kind) ?? 'video';
  };
  const kinds = new Set(entries.map(([sid]) => kindOf(sid)));
  const words = wordsFor(kinds.has('video'), kinds.has('ct'));

  // Each figure is given twice, over the same samples: on the frames with more than one
  // annotator, then on all frames (a frame one annotator drew alone counting 0). Only the
  // samples with frames that more than one annotator did are averaged: a sample that only
  // one annotator has started would otherwise count 0 in the second figure.
  const shapeRows = entries.map(([, v]) => v.spatial_agreement).filter((a) => a.mean_iou !== null);
  const avgIou = average(shapeRows.map((a) => a.mean_iou!));
  const avgIouAll = average(shapeRows.map((a) => a.mean_iou_all ?? a.mean_iou!));
  // When some samples' shapes were compared by their bounding boxes (because they had too
  // many outlines), the average includes approximations, and the card says so.
  const avgIouApprox = shapeRows.some((a) => a.method === 'box');
  const eventRows = entries
    .map(([, v]) => v.tag_agreement)
    .filter((t) => t.same_events_shared !== null);
  const avgEventsShared = average(eventRows.map((t) => t.same_events_shared!));
  // Gwet's AC1 (robust to skewed prevalence), falling back to kappa: the
  // events figure that counts every annotator.
  const tagAgree = (v: AgreementResult) =>
    v.tag_agreement.gwet_ac1 ?? v.tag_agreement.cohens_kappa ?? v.tag_agreement.fleiss_kappa;
  const avgAc1 = average(
    entries.map(([, v]) => tagAgree(v)).filter((v): v is number => v !== null),
  );

  const approxWhy =
    'Approximate: comparing the outlines would have taken longer than allowed, so the shapes were compared by the boxes around them.';
  const th = 'px-4 py-2 text-xs font-semibold text-slate-900 uppercase tracking-wider';
  const sub = 'px-4 pb-2 text-[0.6875rem] font-medium text-slate-500 text-center';
  // Why a card has no figure: no sample has anything two annotators compared.
  const noShapes = `No sample has a ${words.one} with shapes from two annotators or more.`;
  const noTags = `No sample has a ${words.one} tagged by two annotators or more.`;
  // How each figure is counted, in its hover text.
  const Ones = words.ones.charAt(0).toUpperCase() + words.ones.slice(1);
  const iouHow = `${Ones} drawn by two annotators or more: how much their shapes overlap. A ${words.one} drawn by one annotator alone is left out.`;
  const iouAllHow = `Every ${words.one} with shapes: a ${words.one} drawn by one annotator alone counts 0.`;
  const eventsHow = `${Ones} tagged by two annotators or more: the share on which they all chose the same ${words.many}. An annotator with nothing on a ${words.one} is not counted on it.`;
  const ac1How = `Every annotator, on every tagged ${words.one} and every ${words.event}, corrected for chance. 1 = all agree everywhere, 0 = no better than chance, below 0 = worse than chance.`;
  const withApprox = (how: string) =>
    avgIouApprox
      ? `${how}
${approxWhy}`
      : how;

  return (
    <div className="page-section overflow-hidden">
      <div className="page-section-header band">
        <h3 className="section-heading flex items-center gap-2">
          <BarChart3 size={14} /> Inter-Rater Agreement
        </h3>
        <span className="badge-slate">
          {formatNumber(entries.length)} sample{entries.length !== 1 ? 's' : ''} with 2+ annotators
        </span>
      </div>
      <div className="p-5">
        {/* Summary cards: one per kind, each figure with what it is under it,
            and what the measure means. */}
        <div className="grid grid-cols-2 gap-4 mb-5">
          <div className="stat-card">
            <div className="stat-card-label text-slate-900">Shapes: overlap (IoU)</div>
            <div
              className="mt-1 grid grid-cols-2 gap-3"
              data-testid="irr-shapes"
              title={avgIouApprox ? approxWhy : undefined}
            >
              <CardFigure caption="where 2+ annotators drew" title={withApprox(iouHow)}>
                <Share value={avgIou} approx={avgIouApprox} why={noShapes} />
              </CardFigure>
              <CardFigure caption={`all ${words.ones} with shapes`} title={withApprox(iouAllHow)}>
                <Share
                  value={avgIou === null ? null : avgIouAll}
                  approx={avgIouApprox}
                  why={noShapes}
                />
              </CardFigure>
            </div>
            <div className="mt-2 text-xs text-slate-400">
              IoU: how much the annotators&apos; shapes overlap. 100% = the same shapes.
            </div>
          </div>
          <div className="stat-card">
            <div className="stat-card-label text-slate-900">
              {words.events}: same {words.many}
            </div>
            <div className="mt-1 grid grid-cols-2 gap-3" data-testid="irr-events">
              <CardFigure caption="where 2+ annotators tagged" title={eventsHow}>
                <Share value={avgEventsShared} why={noTags} />
              </CardFigure>
              <CardFigure caption="AC1, every annotator" title={ac1How}>
                <span data-testid="irr-ac1" className={avgAc1 === null ? 'text-slate-400' : ''}>
                  {avgAc1 === null ? '–' : avgAc1.toFixed(2)}
                </span>
              </CardFigure>
            </div>
            <div className="mt-2 text-xs text-slate-400">
              AC1: 1 = all annotators agree everywhere, 0 = chance.
            </div>
          </div>
        </div>

        {/* Per-sample table */}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="band border-y border-slate-200">
              <tr>
                <th rowSpan={2} className={`${th} text-left`}>
                  Sample
                </th>
                <th rowSpan={2} className={`${th} text-left`}>
                  Dataset
                </th>
                <th rowSpan={2} className={`${th} text-center`}>
                  Annotators
                </th>
                <th colSpan={2} className={`${th} text-center`}>
                  Shapes: overlap (IoU)
                </th>
                <th className={`${th} text-center`}>
                  {words.events}: same {words.many}
                </th>
                <th rowSpan={2} className={`${th} text-center cursor-help`} title={ac1How}>
                  AC1
                </th>
              </tr>
              <tr>
                <th className={`${sub} cursor-help`} title={iouHow}>
                  2+ annotators
                </th>
                <th className={`${sub} cursor-help`} title={iouAllHow}>
                  All {words.ones}
                </th>
                <th className={`${sub} cursor-help`} title={eventsHow}>
                  2+ annotators
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {entries.map(([sid, ag]) => {
                const s = sampleMap.get(sid);
                const ds = s ? datasetMap.get(s.dataset_id) : undefined;
                const spatial = ag.spatial_agreement;
                const tags = ag.tag_agreement;
                const iou = spatial.mean_iou;
                const iouAll = spatial.mean_iou_all ?? iou;
                const approx = spatial.method === 'box';
                const shapesWhy = spatial.not_computed
                  ? `Not computed: ${spatial.not_computed}.`
                  : `No ${words.one} has shapes from two annotators or more.`;
                const eventsWhy = tags.not_computed
                  ? `Not computed: ${tags.not_computed}.`
                  : `No ${words.one} was tagged by two annotators or more.`;
                const k = tagAgree(ag);
                const cell = 'px-4 py-2 text-center font-mono font-medium';
                return (
                  <tr key={sid} className="hover:bg-slate-50/50">
                    <td className="px-4 py-2 font-medium text-slate-900">
                      <Link
                        to={`/editor/${sid}`}
                        className="hover:text-brand-700 transition-colors"
                      >
                        {s?.name ?? sid.slice(0, 8)}
                      </Link>
                    </td>
                    <td className="px-4 py-2 text-slate-500">{ds?.name ?? '–'}</td>
                    <td className="px-4 py-2 text-center">
                      <span className="text-xs text-slate-500">{ag.annotator_count}</span>
                    </td>
                    <td className={cell} title={approx ? approxWhy : undefined}>
                      <Share value={iou} approx={approx} why={shapesWhy} />
                    </td>
                    <td className={cell} title={approx ? approxWhy : undefined}>
                      <Share
                        value={iouAll}
                        approx={approx}
                        why={spatial.not_computed ? shapesWhy : `No shapes.`}
                      />
                    </td>
                    <td className={cell}>
                      <Share value={tags.same_events_shared} why={eventsWhy} />
                    </td>
                    <td className="px-4 py-2 text-center font-mono text-xs text-slate-500">
                      {k !== null ? k.toFixed(2) : <span className="text-slate-400">–</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {hidden}
    </div>
  );
}
