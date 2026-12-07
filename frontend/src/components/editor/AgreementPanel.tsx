import { frameNaming } from '../../lib/frameNaming';
import { eventWords } from '../../lib/eventWords';
import { formatNumber } from '../../lib/formatNumber';
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getAgreement, type AgreementResult, type FrameRange } from '../../api/agreement';
import { usePlaybackStore } from '../../stores/editor';
import {
  agreementStrip,
  agreementStripOfClips,
  agreementBand,
  inRanges,
  shapeStretch,
  stripPosition,
  type StripBin,
} from '@/lib/agreementStrip';
import { joinClips } from '@/lib/sampleClips';

interface Props {
  sampleId: string;
  /** Whether the panel is visible. The editor keeps the sidebar mounted while
   *  it is collapsed, and every save marks the agreement data stale, so the
   *  query runs only while the panel is visible: each computation can take
   *  the server a second or two. */
  active?: boolean;
}

/** Gwet's AC1 or kappa on the Landis and Koch scale, for the details of
 *  the events figure. */
function kappaText(v: number): string {
  const scale =
    v >= 0.81
      ? 'Almost perfect'
      : v >= 0.61
        ? 'Substantial'
        : v >= 0.41
          ? 'Moderate'
          : v >= 0.21
            ? 'Fair'
            : v >= 0.0
              ? 'Slight'
              : 'Poor';
  return `${v.toFixed(3)} (${scale})`;
}

/** A share as a whole percentage. 100% and 0% are kept for exact values, so
 *  99.6% does not read as full agreement. */
function percent(value: number): string {
  let p = Math.round(value * 100);
  if (p === 100 && value < 1) p = 99;
  if (p === 0 && value > 0) p = 1;
  return `${p}%`;
}

/** A share as a percentage, coloured green from 75%, amber from 50%, red
 *  below (the thresholds of agreementBand). */
function formatShare(value: number): { text: string; color: string } {
  const text = percent(value);
  if (value >= 0.75) return { text, color: 'text-emerald-700 dark:text-emerald-400' };
  if (value >= 0.5) return { text, color: 'text-amber-600 dark:text-amber-400' };
  return { text, color: 'text-red-600 dark:text-red-400' };
}

const COLOURS = 'Green from 75%, amber from 50%, red below.';

const muted = 'text-gray-500 dark:text-gray-400';

/** The name of a range: "Frames 0–9" on a video, "Slices 1–10" on a CT scan. */
function binName(first: number, last: number): string {
  const n = frameNaming();
  return `${n.Words} ${n.show(first)}–${n.show(last)}`;
}

/**
 * The agreement between a sample's annotators, in the Issues tab: who
 * annotated, one figure for shapes with the strip of where they agree, one
 * for events. The panel shows only the figures; what each one is made of is
 * in its hover text.
 */
export default function AgreementPanel({ sampleId, active = true }: Props) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['agreement', sampleId],
    queryFn: () => getAgreement(sampleId),
    enabled: !!sampleId && active,
    staleTime: 30_000,
  });

  if (isLoading) {
    return <div className={`p-3 text-xs ${muted}`}>Computing agreement...</div>;
  }

  if (error) {
    return <div className={`p-3 text-xs ${muted}`}>Agreement is not available for your role.</div>;
  }

  const naming = frameNaming();
  const words = eventWords(naming.word === 'slice');
  const enough = !!data && data.annotator_count >= 2;
  const spatial = data?.spatial_agreement;
  const tags = data?.tag_agreement;
  const hasShapes =
    !!spatial &&
    (spatial.frames_compared > 0 || spatial.frames_one_annotator > 0 || !!spatial.not_computed);
  const hasTags = !!tags && ((tags.tagged_frames ?? 0) > 0 || !!tags.not_computed);

  return (
    <div className="p-3 space-y-3 text-xs">
      <div>
        <div className="font-medium text-gray-700 dark:text-gray-200">Agreement</div>
        {data && data.annotators.length > 0 && (
          <div className={`mt-0.5 ${muted}`}>
            {data.annotators.map((a, i) => (
              <span key={a.id}>
                {i > 0 && ' · '}
                <span title={`${formatNumber(a.annotation_count)} annotations`}>{a.full_name}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {!enough ? (
        <div className={muted}>
          {data?.annotator_count === 1 ? 'One annotator so far.' : 'No annotations yet.'}
        </div>
      ) : (
        <>
          {!hasShapes && !hasTags && <div className={muted}>Nothing to compare yet.</div>}
          {/* One figure per kind: the overall figure the API also gives mixes
              both, so a few differing event ranges would hide shapes that
              agree well. */}
          {hasShapes && <ShapesFigure data={data} />}
          {hasTags && <EventsFigure data={data} words={words} />}
        </>
      )}
    </div>
  );
}

/** A figure's row: its name, and its value on the right. */
function FigureRow({
  name,
  value,
  color,
  title,
}: {
  name: string;
  value: string;
  color: string;
  title: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-gray-600 dark:text-gray-300">{name}</span>
      <span title={title} className={`cursor-help text-lg font-semibold ${color}`}>
        {value}
      </span>
    </div>
  );
}

/** The shapes figure: the mean IoU over the frames two annotators or more
 *  drew on. Frames drawn by one annotator only are not in it; they are the
 *  strip's grey bars. */
function ShapesFigure({ data }: { data: AgreementResult }) {
  const spatial = data.spatial_agreement;
  const naming = frameNaming();
  const both = data.annotator_count === 2 ? 'both annotators' : 'two annotators or more';
  const details: string[] = [];
  let value: string;
  let color: string;
  if (spatial.mean_iou !== null) {
    const iou = formatShare(spatial.mean_iou);
    const approximate = spatial.method === 'box';
    value = approximate ? `≈ ${iou.text}` : iou.text;
    color = iou.color;
    details.push(`Mean IoU on ${naming.count(spatial.frames_compared)} drawn by ${both}.`);
    if (approximate) details.push('Approximate: compared by the boxes around the shapes.');
  } else if (spatial.not_computed) {
    value = 'Not computed';
    color = `text-sm font-normal ${muted}`;
    details.push(`Not computed: ${spatial.not_computed}.`);
  } else {
    value = 'Not compared';
    color = `text-sm font-normal ${muted}`;
    details.push(`No ${naming.word} has shapes from two annotators yet.`);
  }
  if (spatial.frames_some_empty > 0) {
    details.push(
      `${naming.count(spatial.frames_some_empty)} where some annotators drew nothing: compared between those who drew.`,
    );
  }
  if (spatial.frames_one_annotator > 0) {
    details.push(
      `${naming.count(spatial.frames_one_annotator)} drawn by one annotator only, not in the IoU` +
        (spatial.mean_iou_all !== null
          ? `. Counted as 0, the mean IoU is ${percent(spatial.mean_iou_all)}.`
          : '.'),
    );
  }
  if (spatial.mean_iou !== null) details.push(COLOURS);
  return (
    <div data-testid="agreement-shapes">
      <FigureRow name="Shapes" value={value} color={color} title={details.join('\n')} />
      {/* Without the scores (not computed), the strip would show only the
          frames drawn by one annotator, so it is left out. */}
      {!spatial.not_computed && (
        <AgreementStrip
          perFrame={spatial.per_frame}
          alone={spatial.one_annotator_ranges}
          someEmpty={spatial.some_empty_ranges}
        />
      )}
    </div>
  );
}

/** The events figure: the share of the frames tagged by two annotators or
 *  more on which they chose the same events, as the shapes figure leaves out
 *  a frame drawn by one annotator only. AC1 and kappa, which count every
 *  annotator, are in its hover text. */
function EventsFigure({
  data,
  words,
}: {
  data: AgreementResult;
  words: ReturnType<typeof eventWords>;
}) {
  const tags = data.tag_agreement;
  const naming = frameNaming();
  const both = data.annotator_count === 2 ? 'both annotators' : 'two annotators or more';
  const details: string[] = [];
  let value: string;
  let color: string;
  if (
    tags.same_events_shared !== null &&
    tags.same_events_shared_frames !== null &&
    tags.shared_tagged_frames !== null
  ) {
    const share = formatShare(tags.same_events_shared);
    value = share.text;
    color = share.color;
    details.push(
      `Same ${words.many} on ${formatNumber(tags.same_events_shared_frames)} of the ${naming.count(tags.shared_tagged_frames)} tagged by ${both}. ` +
        `An annotator with nothing on a ${naming.word} is not counted on it.`,
    );
  } else if (tags.not_computed) {
    value = 'Not computed';
    color = `text-sm font-normal ${muted}`;
    details.push(`Not computed: ${tags.not_computed}.`);
  } else {
    value = 'Not compared';
    color = `text-sm font-normal ${muted}`;
    details.push(`No ${naming.word} was tagged by ${both} yet.`);
  }
  const alone =
    tags.tagged_frames !== null && tags.shared_tagged_frames !== null
      ? tags.tagged_frames - tags.shared_tagged_frames
      : 0;
  if (alone > 0) details.push(`${naming.count(alone)} tagged by one annotator only, not in it.`);
  if (tags.gwet_ac1 !== null) {
    // AC1 comes first because skewed prevalence does not deflate it.
    const kappa = tags.cohens_kappa ?? tags.fleiss_kappa;
    details.push(
      `AC1 ${kappaText(tags.gwet_ac1)}` +
        (kappa !== null
          ? ` · ${tags.cohens_kappa !== null ? "Cohen's" : "Fleiss'"} κ ${kappa.toFixed(3)}`
          : '') +
        `: every annotator, on every tagged ${naming.word} and every ${words.one}, corrected for chance. ` +
        '1 = all agree everywhere, 0 = no better than chance.',
    );
  }
  if (tags.same_events_shared !== null) details.push(COLOURS);
  return (
    <div data-testid="agreement-events">
      <FigureRow name={words.mode} value={value} color={color} title={details.join('\n')} />
    </div>
  );
}

const BAND_COLOR = { good: 'bg-emerald-500', fair: 'bg-yellow-500', poor: 'bg-red-500' } as const;

/** What a bar's tooltip says: its lowest score, and how many of its frames
 *  were drawn by one annotator only. */
function binTitle(bin: StripBin): string {
  const n = frameNaming();
  const lone =
    bin.alone > 0 ? `${n.count(bin.alone)} drawn by one annotator only, not in the IoU` : '';
  if (bin.worst === null) {
    return `${binName(bin.first, bin.last)}: ${lone || 'nothing to compare'}`;
  }
  const scored = `lowest IoU ${(bin.worst * 100).toFixed(0)}% (${n.count(bin.scored)} compared)`;
  return `${binName(bin.first, bin.last)}: ${scored}${lone ? `; ${lone}` : ''}`;
}

/**
 * Shape agreement along the stretch that has shapes, from the first frame
 * anyone drew a shape on to the last, with the playhead marked when it is in
 * that stretch. It shows where the annotators' shapes agree, where they do
 * not, where one annotator drew alone (grey bars), and where the reviewer
 * currently is. Each bar covers a stretch of frames and shows the lowest
 * score in that stretch (in its hover text); a gap has no shapes. Clicking a
 * bar seeks to the start of its stretch. Under it: the stretch's first and
 * last frame, and the score of the frame the playhead is on.
 */
function AgreementStrip({
  perFrame,
  alone,
  someEmpty,
}: {
  perFrame: Record<string, number>;
  alone: FrameRange[];
  someEmpty: FrameRange[];
}) {
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const goToFrame = usePlaybackStore((s) => s.goToFrame);
  const clips = usePlaybackStore((s) => s.clips);
  const joined = useMemo(() => (clips ? joinClips(clips) : null), [clips]);
  const stretch = useMemo(() => shapeStretch(perFrame, alone), [perFrame, alone]);
  // The bins do not depend on the playhead, so playback does not rebuild them.
  const bins = useMemo(() => {
    if (!stretch) return [];
    const [first, last] = stretch;
    return joined
      ? agreementStripOfClips(perFrame, alone, joined, first, last)
      : agreementStrip(perFrame, alone, first, last);
  }, [perFrame, alone, joined, stretch]);
  if (!stretch) return null;
  const [first, last] = stretch;
  const naming = frameNaming();
  const here = perFrame[String(currentFrame)];
  const inside = currentFrame >= first && currentFrame <= last;

  return (
    <div className="mt-1.5" data-testid="agreement-strip">
      <div className="relative h-8 flex items-end gap-px rounded bg-gray-100 dark:bg-gray-900">
        {bins.map((bin) => (
          <button
            key={bin.first}
            type="button"
            onClick={() => goToFrame(bin.first)}
            className="flex-1 min-w-px h-full flex items-end"
            title={binTitle(bin)}
            aria-label={`Go to ${naming.word} ${naming.show(bin.first)}`}
          >
            {bin.worst !== null ? (
              <span
                className={`block w-full rounded-t ${BAND_COLOR[agreementBand(bin.worst)]}`}
                style={{ height: `${Math.max(bin.worst * 100, 6)}%` }}
              />
            ) : (
              bin.alone > 0 && (
                <span className="block w-full h-full rounded-t bg-gray-300 dark:bg-gray-600" />
              )
            )}
          </button>
        ))}
        {/* The playhead, only while it is in the stretch with shapes. */}
        {inside && (
          <div
            data-testid="agreement-playhead"
            className="pointer-events-none absolute -top-1 -bottom-1 w-0.5 bg-slate-900 dark:bg-gray-100"
            style={{
              left: `${
                joined
                  ? stripPosition(
                      joined.cellOf(currentFrame),
                      joined.cellOf(first),
                      joined.cellOf(last),
                    )
                  : stripPosition(currentFrame, first, last)
              }%`,
            }}
          />
        )}
      </div>
      {/* The two ends of the stretch, and the frame the playhead is on. */}
      <div className="mt-0.5 flex items-baseline justify-between gap-2 tabular-nums">
        <span className="text-[0.625rem] text-gray-400 dark:text-gray-500">
          {formatNumber(naming.show(first))}
        </span>
        <span data-testid="agreement-here" className={muted}>
          {naming.Word} {formatNumber(naming.show(currentFrame))}
          {here !== undefined ? (
            <span
              className={`font-medium ${formatShare(here).color}`}
              title={
                inRanges(someEmpty, currentFrame) ? 'Some annotators drew nothing here.' : undefined
              }
            >
              : {percent(here)}
            </span>
          ) : (
            inRanges(alone, currentFrame) && ': one annotator'
          )}
        </span>
        <span className="text-[0.625rem] text-gray-400 dark:text-gray-500">
          {formatNumber(naming.show(last))}
        </span>
      </div>
    </div>
  );
}
