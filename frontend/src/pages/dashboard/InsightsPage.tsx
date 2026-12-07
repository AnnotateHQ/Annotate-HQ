import { useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Download,
  Flag,
  ChartNoAxesCombined,
  Search,
  Shapes,
  Type,
  type LucideIcon,
} from 'lucide-react';
import {
  fetchInsights,
  type InsightEvent,
  type InsightLabel,
  type Insights,
  type InsightSample,
} from '@/api/insights';
import {
  commonTexts,
  durations,
  eventsCsv,
  findTexts,
  formatDuration,
  formatSeconds,
  formatShare,
  objectsCsv,
  objectStretchesCsv,
  presenceCsv,
  presenceShare,
  rampColor,
  sampleFrames,
  sampleKindText,
  textLabelStats,
  textsCsv,
  togetherShare,
  transitions,
  type DurationStats,
} from '@/lib/insights';
import { fetchDatasets } from '@/api/datasets';
import { formatNumber } from '@/lib/formatNumber';
import { saveBlob } from '@/lib/saveBlob';
import { httpStatus } from '@/lib/apiErrors';
import { useWorkspaceKind } from '@/hooks/useWorkspaceKind';
import { useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import ResourceProblem from '@/components/ui/ResourceProblem';
import { isManagerRole } from '@/lib/roles';
import { useAuthStore } from '@/stores/authStore';
import { eventWords } from '@/lib/eventWords';
import PageLoader from '@/components/ui/PageLoader';
import Tabs from '@/components/ui/Tabs';
import StatisticsView from '@/components/stats/StatisticsView';

/** Words for a video workspace, or a CT scans one (slices, not time). */
function wordsFor(ct: boolean) {
  return ct
    ? {
        videos: 'scans',
        Video: 'Scan',
        events: 'slice marks',
        Events: 'Slice marks',
        event: 'slice mark',
        anEvent: 'a slice mark',
        durations: 'Slice mark lengths',
        eventsCsv: 'slice-marks.csv',
        presenceCsv: 'objects-by-slice-mark.csv',
        frame: 'slice',
        frames: 'slices',
        Frames: 'Slices',
        image: 'slice',
        length: (n: number) =>
          `${formatNumber(Math.round(n))} slice${Math.round(n) === 1 ? '' : 's'}`,
        duration: (n: number) =>
          `${formatNumber(Math.round(n))} slice${Math.round(n) === 1 ? '' : 's'}`,
      }
    : {
        videos: 'videos',
        Video: 'Video',
        events: 'events',
        Events: 'Events',
        event: 'event',
        anEvent: 'an event',
        durations: 'Event durations',
        eventsCsv: 'events.csv',
        presenceCsv: 'objects-by-event.csv',
        frame: 'frame',
        frames: 'frames',
        Frames: 'Frames',
        image: 'image',
        length: formatSeconds,
        duration: formatDuration,
      };
}

type Words = ReturnType<typeof wordsFor>;

/** The windows of the page, as the link names them. */
type View = 'statistics' | 'shape' | 'event' | 'text';
const VIEWS: View[] = ['statistics', 'shape', 'event', 'text'];

/** What a hover over a mark shows. */
interface Tip {
  x: number;
  y: number;
  lines: string[];
}

type OnTip = (t: Tip | null) => void;

/** Saves a CSV with a UTF-8 byte-order mark, as the statistics export does:
 *  Excel on Windows reads a CSV without one in the local code page, which
 *  garbles accented names. */
function saveCsv(name: string, text: string) {
  saveBlob(new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' }), name);
}

/**
 * Insights: the workspace's statistics (as the organization's, for this
 * workspace only), then what its annotations say about its videos, in the
 * platform's order. Shape: counts and sizes, when each object
 * is drawn, where on the image, and which objects are drawn together. Events:
 * every video's timeline, how long each event lasts, which event follows
 * which, and which objects appear during each event. Text: counts, timelines,
 * a search and the most common texts. Every member has Workspace statistics; the
 * other tabs read final sets and annotators' layers, so they are for managers.
 */
export default function InsightsPage() {
  const {
    orgSlug,
    workspaceId,
    view: viewParam,
  } = useParams<{ orgSlug: string; workspaceId: string; view?: string }>();
  const navigate = useNavigate();
  const kind = useWorkspaceKind(workspaceId);
  const ct = kind === 'ct';
  const words = wordsFor(ct);
  // The organization and the workspace of the address, as on the Labels and Models pages: one
  // that does not exist, or a workspace of another organization, is said so.
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  const org = route.org;
  // Owners, admins and managers see every tab. Other members see the workspace statistics
  // only, which the server limits to the samples they work on and their own time.
  const isSuperuser = useAuthStore((s) => !!s.user?.is_superuser);
  const manages = isSuperuser || isManagerRole(org?.my_role);
  // The Shape, Event and Text tabs cover every dataset, or the one chosen.
  const [datasetId, setDatasetId] = useState('');
  const { data: datasets } = useQuery({
    queryKey: ['datasets', workspaceId],
    queryFn: () => fetchDatasets(workspaceId!),
    enabled: !!workspaceId && manages,
  });
  const byName = useMemo(
    () => [...(datasets ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [datasets],
  );
  const { data, isLoading, error } = useQuery({
    queryKey: ['insights', workspaceId, datasetId],
    queryFn: () => fetchInsights(workspaceId!, datasetId || undefined),
    enabled: !!workspaceId && manages,
  });
  const [tip, setTip] = useState<Tip | null>(null);
  const base = `/org/${orgSlug}/ws/${workspaceId}/insights`;
  const view: View = VIEWS.includes(viewParam as View) ? (viewParam as View) : 'statistics';
  // On a CT scan a length is a number of slices, not a time.
  const perSlice = useMemo(
    () => (data && ct ? { ...data, samples: data.samples.map((s) => ({ ...s, fps: 1 })) } : data),
    [data, ct],
  );

  if (route.redirectTo) return <Navigate to={route.redirectTo} replace />;
  if (route.problem)
    return (
      <ResourceProblem
        kind={route.problem.kind}
        error={route.problem.error}
        onRetry={route.problem.retry}
        back={
          route.problem.kind === 'workspace' && route.org
            ? { to: `/org/${orgSlug}`, label: `Back to ${route.org.name}` }
            : undefined
        }
      />
    );
  if (viewParam !== undefined && !VIEWS.includes(viewParam as View))
    return <Navigate to={base} replace />;
  if (!route.ready || !org) return <PageLoader />;
  if (!manages && view !== 'statistics') return <Navigate to={base} replace />;
  const back = (
    <Link
      to={`/org/${orgSlug}/ws/${workspaceId}`}
      className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 transition-colors hover:text-slate-600"
    >
      <ArrowLeft size={12} /> Datasets
    </Link>
  );
  // The figures of the Shape, Event and Text tabs: undefined while they load, when they could
  // not be loaded, and for a member who does not manage. Workspace statistics does not wait
  // for them.
  const d = perSlice;
  const counted = d?.samples ?? [];
  const totalSeconds = counted.reduce((n, s) => n + sampleFrames(s) / (s.fps || 25), 0);
  const eventCount = counted.reduce((n, s) => n + s.events.length, 0);
  const objects = counted.reduce((n, s) => n + s.objects, 0);
  const textCount = counted.reduce((n, s) => n + s.texts.length, 0);
  // The same names and icons as the Labels and Models pages. A manager always has the four
  // tabs, so every workspace has the same page.
  const views: { key: View; name: string; count?: number; icon: LucideIcon }[] = [
    { key: 'statistics', name: 'Workspace statistics', icon: BarChart3 },
    ...(manages
      ? [
          { key: 'shape' as const, name: 'Shape', count: d && objects, icon: Shapes },
          {
            key: 'event' as const,
            name: eventWords(ct).label,
            count: d && eventCount,
            icon: Flag,
          },
          { key: 'text' as const, name: 'Text', count: d && textCount, icon: Type },
        ]
      : []),
  ];
  const nothing: Record<Exclude<View, 'statistics'>, string> = {
    shape: 'No shapes yet.',
    event: `No ${words.events} yet.`,
    text: 'No texts yet.',
  };
  const empty = views.find((v) => v.key === view)?.count === 0;

  return (
    <div className="space-y-5" onMouseLeave={() => setTip(null)}>
      {back}
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-50">
          <ChartNoAxesCombined size={16} className="text-indigo-600" />
        </div>
        <h2 className="section-heading text-base">Insights</h2>
      </div>

      <Tabs
        label="Insights"
        value={view}
        onChange={(v) => {
          setTip(null);
          void navigate(v === 'statistics' ? base : `${base}/${v}`, { replace: true });
        }}
        tabs={views.map((v) => ({
          key: v.key,
          label: v.name,
          icon: v.icon,
          count: v.count,
        }))}
      />

      {view === 'statistics' && (
        <StatisticsView org={org} orgSlug={orgSlug} workspaceId={workspaceId} />
      )}

      {view !== 'statistics' && (
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Dataset"
            className="input w-auto max-w-[20rem] py-1 text-xs"
            value={datasetId}
            onChange={(e) => {
              setTip(null);
              setDatasetId(e.target.value);
            }}
          >
            <option value="">All datasets</option>
            {byName.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {ds.name}
              </option>
            ))}
          </select>
          <p className="text-xs text-slate-500">
            Each sample uses its final set if it exists, else computes it with the final set rule.
          </p>
        </div>
      )}

      {view === 'statistics' ? null : !d ? (
        isLoading ? (
          <PageLoader />
        ) : (
          <p className="text-sm text-slate-600">
            {httpStatus(error) === 403
              ? 'These tabs are for the owners, admins and managers of the organization.'
              : 'The insights could not be loaded. Reload the page to try again.'}
          </p>
        )
      ) : d.samples.length === 0 ? (
        <div className="page-section p-6 text-sm text-slate-600">
          {datasetId ? 'No annotations in this dataset yet.' : 'No annotations yet.'}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Tile label="Annotated samples" value={formatNumber(d.samples.length)} />
            <Tile
              label={ct ? 'Slices' : 'Video time'}
              value={ct ? formatNumber(Math.round(totalSeconds)) : words.length(totalSeconds)}
            />
            <Tile label="Objects drawn" value={formatNumber(objects)} />
            <Tile label={words.Events} value={formatNumber(eventCount)} />
            <Tile label="Texts" value={formatNumber(textCount)} />
          </div>

          {empty && (
            <div className="page-section p-6 text-sm text-slate-600" data-testid="insights-empty">
              {nothing[view]}
            </div>
          )}
          {!empty && view === 'shape' && (
            <ObjectsView data={d} words={words} ct={ct} onTip={setTip} />
          )}
          {!empty && view === 'event' && (
            <EventsView data={d} words={words} ct={ct} onTip={setTip} />
          )}
          {!empty && view === 'text' && <TextView data={d} words={words} ct={ct} onTip={setTip} />}
        </>
      )}

      {view !== 'statistics' && d && d.notes.length > 0 && (
        <details className="page-section p-4 text-sm text-slate-600">
          <summary className="cursor-pointer font-medium text-slate-700">
            Samples not counted ({d.notes.length})
          </summary>
          <ul className="mt-2 space-y-1">
            {d.notes.map((n, i) => (
              <li key={i}>
                <span className="text-slate-800">
                  {n.video} · {n.sample}
                </span>
                : {n.note}
              </li>
            ))}
          </ul>
        </details>
      )}

      {tip && (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 max-w-xs rounded-md bg-slate-900 px-2.5 py-1.5 text-xs text-white shadow-lg"
          style={{ left: tip.x + 12, top: tip.y + 12 }}
        >
          {tip.lines.map((l, i) => (
            <div key={i} className={i === 0 ? 'font-semibold' : 'text-slate-300'}>
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ViewProps {
  data: Insights;
  words: Words;
  ct: boolean;
  onTip: OnTip;
}

function CsvButtons({ files }: { files: { label: string; name: string; text: () => string }[] }) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {files.map((f) => (
        <button
          key={f.name}
          type="button"
          className="btn-secondary gap-1.5 text-xs"
          onClick={() => saveCsv(f.name, f.text())}
        >
          <Download size={13} /> {f.label} (CSV)
        </button>
      ))}
    </div>
  );
}

function EventsView({ data, words, ct, onTip }: ViewProps) {
  const stats = durations(data);
  const names = new Map(data.event_labels.map((l) => [l.id, l]));
  return (
    <div className="space-y-5">
      <CsvButtons
        files={[
          { label: words.Events, name: words.eventsCsv, text: () => eventsCsv(data, ct) },
          ...(data.shape_labels.length > 0 && Object.keys(data.presence).length > 0
            ? [
                {
                  label: `Objects by ${words.event}`,
                  name: words.presenceCsv,
                  text: () => presenceCsv(data, ct),
                },
              ]
            : []),
        ]}
      />
      <StretchTimeline
        title="Timelines"
        hint={`One row per sample. Click ${words.anEvent} to open it in the editor.`}
        labels={data.event_labels}
        rows={data.samples.filter((s) => s.events.length > 0)}
        items={(s) => s.events}
        tipLines={(e) => [names.get(e.label_id)?.name ?? '']}
        mode="events"
        words={words}
        ct={ct}
        onTip={onTip}
        testId="insights-timeline"
      />
      {stats.length > 0 && <Durations stats={stats} words={words} onTip={onTip} />}
      {stats.length > 1 && <Transitions data={data} words={words} />}
      {data.shape_labels.length > 0 && stats.length > 0 && <Presence data={data} words={words} />}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat-card">
      <div className="stat-card-label">{label}</div>
      <div className="stat-card-value text-xl text-slate-900">{value}</div>
    </div>
  );
}

function Section({
  title,
  hint,
  children,
  right,
}: {
  title: string;
  /** How to read the section, shown on hover over the title. */
  hint?: string;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <section className="page-section overflow-hidden">
      <div className="page-section-header band flex-wrap gap-2">
        <h3 className="text-sm font-semibold text-slate-800" title={hint}>
          {title}
        </h3>
        {right}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

function Swatch({ color }: { color: string }) {
  return (
    <span
      className="inline-block h-2.5 w-2.5 flex-shrink-0 rounded-sm"
      style={{ backgroundColor: color }}
    />
  );
}

function Legend({ labels }: { labels: InsightLabel[] }) {
  return (
    <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600" aria-label="Legend">
      {labels.map((l) => (
        <li key={l.id} className="flex items-center gap-1.5">
          <Swatch color={l.color} />
          {l.name}
        </li>
      ))}
    </ul>
  );
}

/** The editor's mode for each kind of annotation (?mode= on the editor's address). */
type EditorMode = 'events' | 'shapes' | 'text';

/** The editor on a sample's frame, in the mode of what was clicked. */
const editorAt = (sampleId: string, frame: number, mode: EditorMode) =>
  `/editor/${sampleId}?frame=${frame}&mode=${mode}`;

/** A sample's video and name, with its kind under them (clips, sampled, a range), opening
 *  it in the editor. */
function SampleName({
  s,
  ct,
  mode,
  className,
}: {
  s: InsightSample;
  ct: boolean;
  mode: EditorMode;
  className: string;
}) {
  const kind = sampleKindText(s, ct);
  return (
    <Link
      to={`/editor/${s.sample_id}?mode=${mode}`}
      className={`group min-w-0 text-xs sm:flex-shrink-0 ${className}`}
      title={`${s.dataset_name} · ${s.sample_name} · ${kind}`}
    >
      <span className="block truncate text-slate-700 group-hover:text-brand-700">
        {s.dataset_name}
        <span className="text-slate-400"> · {s.sample_name}</span>
      </span>
      <span className="block truncate text-[0.625rem] text-slate-400">{kind}</span>
    </Link>
  );
}

/** The part of the track the sample covers: all of it, or only its clips for a sample of
 *  clips, with a thin line through the gaps between them. */
function TrackBackground({ s }: { s: InsightSample }) {
  if (s.kind !== 'clips' || !s.clips) {
    return <div className="absolute inset-0 rounded-sm bg-slate-100" aria-hidden />;
  }
  const frames = s.end - s.start + 1;
  return (
    <div className="absolute inset-0" aria-hidden data-testid="clip-track">
      <div className="absolute inset-x-0 top-1/2 h-px bg-slate-200" />
      {s.clips.map(([a, b], i) => (
        <div
          key={i}
          className="absolute inset-y-0 rounded-sm bg-slate-100"
          style={{
            left: `${((a - s.start) / frames) * 100}%`,
            width: `max(2px, ${((b - a + 1) / frames) * 100}%)`,
          }}
        />
      ))}
    </div>
  );
}

/** A frame's place in its video, as the editor shows it: a time, or a slice from 1. */
function at(frame: number, s: InsightSample, ct: boolean): string {
  if (ct) return `slice ${frame + 1}`;
  const t = Math.round(frame / (s.fps || 25));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

/** One stretch on a track: placed by its frames, coloured by its label. */
function StretchMark({
  item,
  sample,
  label,
  extra,
  mode,
  words,
  ct,
  onTip,
}: {
  item: InsightEvent;
  sample: InsightSample;
  label: InsightLabel | undefined;
  extra: string[];
  mode: EditorMode;
  words: Words;
  ct: boolean;
  onTip: OnTip;
}) {
  const navigate = useNavigate();
  const frames = sample.end - sample.start + 1;
  const where = `${at(item.start, sample, ct)} to ${at(item.end, sample, ct)}`;
  return (
    <button
      type="button"
      aria-label={`${label?.name ?? ''}, ${where}`}
      className="absolute inset-y-0 rounded-sm border-x border-white hover:brightness-110 focus:outline focus:outline-2 focus:outline-slate-800"
      style={{
        left: `${((item.start - sample.start) / frames) * 100}%`,
        width: `max(3px, ${((item.end - item.start + 1) / frames) * 100}%)`,
        backgroundColor: label?.color ?? '#94a3b8',
      }}
      onMouseMove={(ev) =>
        onTip({
          x: ev.clientX,
          y: ev.clientY,
          lines: [
            ...extra,
            `${words.length((item.end - item.start + 1) / (sample.fps || 25))}, ${where}`,
            `${sample.dataset_name} · ${sample.sample_name}`,
          ],
        })
      }
      onMouseLeave={() => onTip(null)}
      onClick={() => void navigate(editorAt(sample.sample_id, item.start, mode))}
    />
  );
}

function StretchTimeline({
  title,
  hint,
  labels,
  rows,
  items,
  tipLines,
  mode,
  words,
  ct,
  onTip,
  testId,
}: {
  title: string;
  hint: string;
  labels: InsightLabel[];
  rows: InsightSample[];
  items: (s: InsightSample) => InsightEvent[];
  tipLines: (item: InsightEvent) => string[];
  mode: EditorMode;
  words: Words;
  ct: boolean;
  onTip: OnTip;
  testId: string;
}) {
  // Time: every video on one scale, so their lengths compare. Share: each
  // video fills the width, so the order of the stretches compares.
  const [scale, setScale] = useState<'time' | 'share'>('time');
  const names = new Map(labels.map((l) => [l.id, l]));
  const used = labels.filter((l) => rows.some((s) => items(s).some((e) => e.label_id === l.id)));
  const lengthOf = (s: InsightSample) => (s.end - s.start + 1) / (s.fps || 25);
  const longest = Math.max(...rows.map(lengthOf), 1e-9);
  if (rows.length === 0) return null;
  return (
    <Section
      title={title}
      hint={hint}
      right={
        <div className="flex gap-1" role="group" aria-label="Timeline scale">
          {(['time', 'share'] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={scale === k}
              onClick={() => setScale(k)}
              className={`rounded px-2 py-1 text-xs ${scale === k ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
            >
              {k === 'time' ? (ct ? 'Slices' : 'Time') : 'Normalized'}
            </button>
          ))}
        </div>
      }
    >
      <Legend labels={used} />
      <div className="space-y-1.5" data-testid={testId}>
        {rows.map((s) => {
          const widthShare = scale === 'time' ? lengthOf(s) / longest : 1;
          return (
            <div
              key={s.sample_id}
              className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3"
            >
              <SampleName s={s} ct={ct} mode={mode} className="sm:w-48" />
              <div className="relative h-5 flex-1">
                <div
                  className="absolute inset-y-0 left-0"
                  style={{ width: `${widthShare * 100}%` }}
                >
                  <TrackBackground s={s} />
                  {items(s).map((e, i) => (
                    <StretchMark
                      key={i}
                      item={e}
                      sample={s}
                      label={names.get(e.label_id)}
                      extra={tipLines(e)}
                      mode={mode}
                      words={words}
                      ct={ct}
                      onTip={onTip}
                    />
                  ))}
                </div>
              </div>
              <span className="hidden w-20 flex-shrink-0 text-right text-xs tabular-nums text-slate-500 sm:block">
                {words.length(sampleFrames(s) / (s.fps || 25))}
              </span>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function Durations({
  stats,
  words,
  onTip,
}: {
  stats: DurationStats[];
  words: Words;
  onTip: OnTip;
}) {
  const navigate = useNavigate();
  const longest = Math.max(...stats.map((s) => s.max), 1e-9);
  return (
    <Section title={words.durations} hint={`One dot per ${words.event}. Dark line: median.`}>
      <div className="space-y-2" data-testid="insights-durations">
        {stats.map((st) => (
          <div
            key={st.label.id}
            className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3"
          >
            <div className="flex items-center gap-1.5 truncate text-xs text-slate-700 sm:w-48 sm:flex-shrink-0">
              <Swatch color={st.label.color} />
              <span className="truncate">{st.label.name}</span>
            </div>
            <div className="relative h-6 flex-1 border-l border-slate-200">
              <div className="absolute inset-x-0 top-1/2 h-px bg-slate-100" />
              {st.occurrences.map((o, i) => (
                <button
                  key={i}
                  type="button"
                  aria-label={`${st.label.name}: ${words.duration(o.seconds)} in ${o.sample.sample_name}`}
                  className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full opacity-80 ring-1 ring-white hover:opacity-100"
                  style={{
                    left: `${(o.seconds / longest) * 100}%`,
                    backgroundColor: st.label.color,
                  }}
                  onMouseMove={(ev) =>
                    onTip({
                      x: ev.clientX,
                      y: ev.clientY,
                      lines: [
                        st.label.name,
                        words.duration(o.seconds),
                        `${o.sample.dataset_name} · ${o.sample.sample_name}`,
                      ],
                    })
                  }
                  onMouseLeave={() => onTip(null)}
                  onClick={() => void navigate(editorAt(o.sample.sample_id, o.start, 'events'))}
                />
              ))}
              <div
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-slate-800"
                style={{ left: `${(st.median / longest) * 100}%` }}
                aria-hidden
              />
            </div>
            <div className="text-xs tabular-nums text-slate-600 sm:w-56 sm:flex-shrink-0">
              median {words.duration(st.median)}
              <span className="text-slate-400">
                {' '}
                · {words.duration(st.min)} to {words.duration(st.max)} · {st.occurrences.length} in{' '}
                {formatNumber(st.samples)} sample{st.samples === 1 ? '' : 's'}
              </span>
            </div>
          </div>
        ))}
        {/* The scale: 0 at the left, the longest at the right. */}
        <div className="flex items-start gap-3" aria-hidden>
          <div className="hidden w-48 flex-shrink-0 sm:block" />
          <div className="relative h-4 flex-1 border-t border-slate-200 text-[0.625rem] tabular-nums text-slate-400">
            {[0, 0.25, 0.5, 0.75, 1].map((f) => (
              <span
                key={f}
                className="absolute top-0.5"
                style={{ left: `${f * 100}%`, transform: `translateX(-${f * 100}%)` }}
              >
                {words.duration(f * longest)}
              </span>
            ))}
          </div>
          <div className="hidden w-56 flex-shrink-0 sm:block" />
        </div>
      </div>
    </Section>
  );
}

/** A table of shares between labels: rows against columns, darker for more. */
function ShareMatrix({
  rows,
  cols,
  value,
  title,
  corner,
  testId,
  showShare,
  showZero = false,
}: {
  rows: InsightLabel[];
  cols: InsightLabel[];
  value: (row: InsightLabel, col: InsightLabel) => { n: number; share: number } | null;
  title: (row: InsightLabel, col: InsightLabel, n: number, share: number) => string;
  corner: string;
  testId: string;
  showShare: boolean;
  /** Counts: 0 is written, not left blank. */
  showZero?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="text-xs" data-testid={testId}>
        <thead>
          <tr>
            <th className="p-1 text-left font-normal text-slate-900">{corner}</th>
            {cols.map((l) => (
              <th
                key={l.id}
                className="max-w-[7rem] p-1 text-left font-medium text-slate-900"
                title={l.name}
              >
                <span className="line-clamp-2">{l.name}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <th className="whitespace-nowrap p-1 pr-3 text-left font-medium text-slate-900">
                <span className="flex items-center gap-1.5">
                  <Swatch color={row.color} />
                  {row.name}
                </span>
              </th>
              {cols.map((col) => {
                const v = value(row, col);
                if (!v) {
                  return (
                    <td key={col.id} className="h-9 w-16 border-2 border-white text-center">
                      <span className="text-slate-300">·</span>
                    </td>
                  );
                }
                const c = rampColor(v.share);
                return (
                  <td
                    key={col.id}
                    className="h-9 w-16 border-2 border-white text-center tabular-nums"
                    style={{ backgroundColor: c.fill, color: c.ink }}
                    title={title(row, col, v.n, v.share)}
                  >
                    {showShare ? formatShare(v.share) : v.n || showZero ? formatNumber(v.n) : ''}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Transitions({ data, words }: { data: Insights; words: Words }) {
  const counts = transitions(data);
  const used = data.event_labels.filter((l) =>
    data.samples.some((s) => s.events.some((e) => e.label_id === l.id)),
  );
  const max = Math.max(1, ...Object.values(counts).flatMap((row) => Object.values(row)));
  if (Object.keys(counts).length === 0) return null;
  return (
    <Section
      title="Transitions"
      hint={`Number of times ${words.anEvent} (row) is followed by another (column).`}
    >
      <ShareMatrix
        rows={used}
        cols={used}
        corner="From \ to"
        testId="insights-transitions"
        showShare={false}
        value={(from, to) => {
          if (from.id === to.id) return null;
          const n = counts[from.id]?.[to.id] ?? 0;
          return { n, share: n / max };
        }}
        title={(from, to, n) => `${from.name} then ${to.name}: ${n} time${n === 1 ? '' : 's'}`}
      />
    </Section>
  );
}

function Presence({ data, words }: { data: Insights; words: Words }) {
  const events = data.event_labels.filter((l) => (data.presence[l.id]?.frames ?? 0) > 0);
  if (events.length === 0) return null;
  return (
    <Section
      title={`Objects per ${words.event}`}
      hint={`Share of each ${words.event}'s ${words.frames} with shapes that show each object.`}
    >
      <ShareMatrix
        rows={events}
        cols={data.shape_labels}
        corner=""
        testId="insights-presence"
        showShare
        value={(ev, l) => {
          const share = presenceShare(data, ev.id, l.id) ?? 0;
          return { n: Math.round(share * 100), share };
        }}
        title={(ev, l, _n, share) =>
          `${l.name} on ${formatShare(share)} of the ${words.frames} of ${ev.name}`
        }
      />
    </Section>
  );
}

function ObjectsView({ data, words, ct, onTip }: ViewProps) {
  const used = data.shape_labels.filter((l) => (data.shapes[l.id]?.objects ?? 0) > 0);
  return (
    <div className="space-y-5">
      <CsvButtons
        files={[
          { label: 'Objects', name: 'objects.csv', text: () => objectsCsv(data, ct) },
          {
            label: 'Object stretches',
            name: 'object-stretches.csv',
            text: () => objectStretchesCsv(data, ct),
          },
        ]}
      />
      <ObjectTable data={data} used={used} words={words} />
      <ObjectTimeline data={data} words={words} ct={ct} onTip={onTip} />
      <WhereObjects data={data} used={used} words={words} ct={ct} onTip={onTip} />
      <Together data={data} used={used} words={words} />
    </div>
  );
}

function ObjectTable({
  data,
  used,
  words,
}: {
  data: Insights;
  used: InsightLabel[];
  words: Words;
}) {
  return (
    <Section title="Objects per label">
      <div className="overflow-x-auto">
        <table className="w-full text-xs" data-testid="insights-objects">
          <thead>
            <tr className="text-left text-slate-900">
              <th className="p-1.5 font-medium">Object</th>
              <th className="p-1.5 text-right font-medium">Objects</th>
              <th className="p-1.5 text-right font-medium">{words.Frames}</th>
              <th className="p-1.5 text-right font-medium">Samples</th>
              <th className="p-1.5 text-right font-medium">Max per {words.frame}</th>
              <th className="p-1.5 text-right font-medium">Median size</th>
              <th className="p-1.5 text-right font-medium">Under 32 × 32 px</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {used.map((l) => {
              const st = data.shapes[l.id]!;
              return (
                <tr key={l.id} className="border-t border-slate-100 tabular-nums text-slate-700">
                  <td className="p-1.5">
                    <span className="flex items-center gap-1.5">
                      <Swatch color={l.color} />
                      {l.name}
                    </span>
                  </td>
                  <td className="p-1.5 text-right">{formatNumber(st.objects)}</td>
                  <td className="p-1.5 text-right">{formatNumber(st.frames)}</td>
                  <td className="p-1.5 text-right">{formatNumber(st.samples)}</td>
                  <td className="p-1.5 text-right">{formatNumber(st.most_on_a_frame)}</td>
                  <td className="whitespace-nowrap p-1.5 text-right">
                    {st.sizes ? (
                      <>
                        {formatShare(st.sizes.median)}
                        <span className="text-slate-400">
                          {' '}
                          ({formatShare(st.sizes.p10)} to {formatShare(st.sizes.p90)})
                        </span>
                      </>
                    ) : (
                      <span className="text-slate-300">·</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap p-1.5 text-right">
                    {st.with_area ? (
                      <>
                        {formatNumber(st.small)}
                        <span className="text-slate-400">
                          {' '}
                          ({Math.round((st.small / st.with_area) * 100)}%)
                        </span>
                      </>
                    ) : (
                      <span className="text-slate-300">·</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[0.6875rem] text-slate-400">
        Median size, with the 10th and 90th percentiles in brackets. Points and lines have no size.
      </p>
    </Section>
  );
}

function ObjectTimeline({ data, words, ct, onTip }: ViewProps) {
  const rows = data.samples.filter((s) => s.object_stretches.length > 0);
  const [index, setIndex] = useState(0);
  if (rows.length === 0) return null;
  const k = Math.min(index, rows.length - 1);
  const s = rows[k]!;
  const shapes = new Map(data.shape_labels.map((l) => [l.id, l]));
  const events = new Map(data.event_labels.map((l) => [l.id, l]));
  const lanes = data.shape_labels.filter((l) =>
    s.object_stretches.some((o) => o.label_id === l.id),
  );
  const frames = s.end - s.start + 1;
  const lane = (
    name: React.ReactNode,
    items: InsightEvent[],
    names: Map<string, InsightLabel>,
    mode: EditorMode,
  ) => (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex items-center gap-1.5 truncate text-xs text-slate-700 sm:w-40 sm:flex-shrink-0">
        {name}
      </div>
      <div className="relative h-4 flex-1">
        <TrackBackground s={s} />
        {items.map((o, i) => (
          <StretchMark
            key={i}
            item={o}
            sample={s}
            label={names.get(o.label_id)}
            extra={[names.get(o.label_id)?.name ?? '']}
            mode={mode}
            words={words}
            ct={ct}
            onTip={onTip}
          />
        ))}
      </div>
    </div>
  );
  return (
    <Section
      title="Object timelines"
      hint="One sample at a time. Click a stretch to open it in the editor."
      right={
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label="Previous sample"
            disabled={k === 0}
            onClick={() => setIndex(k - 1)}
          >
            <ChevronLeft size={14} />
          </button>
          <select
            aria-label="Sample"
            className="input max-w-[16rem] py-1 text-xs"
            value={k}
            onChange={(e) => setIndex(Number(e.target.value))}
          >
            {rows.map((r, i) => (
              <option key={r.sample_id} value={i}>
                {r.dataset_name} · {r.sample_name} ({sampleKindText(r, ct)})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label="Next sample"
            disabled={k === rows.length - 1}
            onClick={() => setIndex(k + 1)}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      }
    >
      <div className="space-y-1.5" data-testid="insights-object-timeline">
        {s.events.length > 0 &&
          lane(<span className="font-medium">{words.Events}</span>, s.events, events, 'events')}
        {lanes.map((l) => (
          <div key={l.id}>
            {lane(
              <>
                <Swatch color={l.color} />
                <span className="truncate">{l.name}</span>
              </>,
              s.object_stretches.filter((o) => o.label_id === l.id),
              shapes,
              'shapes',
            )}
          </div>
        ))}
        <div className="flex items-start gap-3" aria-hidden>
          <div className="hidden w-40 flex-shrink-0 sm:block" />
          <div className="relative h-4 flex-1 border-t border-slate-200 text-[0.625rem] tabular-nums text-slate-400">
            {[0, 0.25, 0.5, 0.75, 1].map((f) => (
              <span
                key={f}
                className="absolute top-0.5"
                style={{ left: `${f * 100}%`, transform: `translateX(-${f * 100}%)` }}
              >
                {at(s.start + Math.round(f * (frames - 1)), s, ct)}
              </span>
            ))}
          </div>
        </div>
      </div>
    </Section>
  );
}

/** A grid of counts as shades: darker cells are covered more often. */
function HeatMap({
  grid,
  ratio,
  name,
  share,
  tip,
  onTip,
}: {
  grid: number[][];
  /** Width over height. */
  ratio: number;
  name: string;
  /** A cell's count as a share (0 to 1), or undefined when it has nothing to measure. */
  share: (n: number, row: number) => number | undefined;
  tip: (share: number) => string[];
  onTip: OnTip;
}) {
  const rows = grid.length;
  const cols = grid[0]?.length ?? 0;
  return (
    <svg
      role="img"
      aria-label={name}
      viewBox={`0 0 ${cols} ${rows}`}
      preserveAspectRatio="none"
      className="block w-full rounded border border-slate-200"
      style={{ aspectRatio: String(ratio) }}
      onMouseMove={(ev) => {
        const box = ev.currentTarget.getBoundingClientRect();
        const c = Math.floor(((ev.clientX - box.left) / box.width) * cols);
        const r = Math.floor(((ev.clientY - box.top) / box.height) * rows);
        const n = grid[r]?.[c];
        const v = n === undefined ? undefined : share(n, r);
        if (v === undefined) return onTip(null);
        onTip({ x: ev.clientX, y: ev.clientY, lines: tip(v) });
      }}
      onMouseLeave={() => onTip(null)}
    >
      {grid.flatMap((row, r) =>
        row.map((n, c) => (
          <rect
            key={`${r}-${c}`}
            x={c}
            y={r}
            width={1}
            height={1}
            fill={rampColor(share(n, r) ?? 0).fill}
          />
        )),
      )}
    </svg>
  );
}

function WhereObjects({
  data,
  used,
  words,
  ct,
  onTip,
}: {
  data: Insights;
  used: InsightLabel[];
  words: Words;
  ct: boolean;
  onTip: OnTip;
}) {
  const drawn = used.filter((l) => data.shapes[l.id]?.grid);
  if (drawn.length === 0) return null;
  const ratio =
    data.image.width > 0 && data.image.height > 0 ? data.image.width / data.image.height : 16 / 9;
  // CT scans: the label's boxes also from the front and from the side.
  const scan = ct ? data.scan : null;
  return (
    <Section
      title="Object positions"
      hint={
        scan
          ? "How often each part is inside the label's boxes. Coronal and sagittal: head at the top, each scan stretched to the same height. Darker: more often."
          : `How often each part of the ${words.image} is inside the label's boxes. Darker: more often.`
      }
    >
      <div
        className={
          scan
            ? 'grid grid-cols-1 gap-x-6 gap-y-4 lg:grid-cols-2'
            : 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'
        }
        data-testid="insights-where"
      >
        {drawn.map((l) => {
          const st = data.shapes[l.id]!;
          const axial = (
            <HeatMap
              grid={st.grid!}
              ratio={ratio}
              name={scan ? `Where ${l.name} is drawn, axial` : `Where ${l.name} is drawn`}
              share={(n) => (st.objects > 0 ? n / st.objects : undefined)}
              tip={(v) => [l.name, `Covered by ${Math.round(v * 100)}% of its objects`]}
              onTip={onTip}
            />
          );
          const level = (n: number, r: number) => {
            const slices = scan?.slices[r] ?? 0;
            return slices > 0 ? Math.min(1, n / slices) : undefined;
          };
          const levelTip = (v: number) => [
            l.name,
            `Inside its boxes on ${Math.round(v * 100)}% of the slices at this level`,
          ];
          return (
            <figure key={l.id} className="space-y-1.5">
              <figcaption className="flex items-center gap-1.5 text-xs text-slate-700">
                <Swatch color={l.color} />
                <span className="truncate">{l.name}</span>
                <span className="ml-auto tabular-nums text-slate-400">
                  {formatNumber(st.objects)}
                </span>
              </figcaption>
              {scan && st.side ? (
                <div className="grid grid-cols-3 items-start gap-2">
                  {(
                    [
                      ['Axial', axial],
                      [
                        'Coronal',
                        <HeatMap
                          key="coronal"
                          grid={st.side.coronal}
                          ratio={scan.width_mm / scan.height_mm}
                          name={`Where ${l.name} is drawn, coronal`}
                          share={level}
                          tip={levelTip}
                          onTip={onTip}
                        />,
                      ],
                      [
                        'Sagittal',
                        <HeatMap
                          key="sagittal"
                          grid={st.side.sagittal}
                          ratio={scan.depth_mm / scan.height_mm}
                          name={`Where ${l.name} is drawn, sagittal`}
                          share={level}
                          tip={levelTip}
                          onTip={onTip}
                        />,
                      ],
                    ] as const
                  ).map(([view, map]) => (
                    <div key={view} className="space-y-1">
                      {map}
                      <p className="text-center text-[11px] text-slate-500">{view}</p>
                    </div>
                  ))}
                </div>
              ) : (
                axial
              )}
            </figure>
          );
        })}
      </div>
    </Section>
  );
}

function Together({ data, used, words }: { data: Insights; used: InsightLabel[]; words: Words }) {
  const withFrames = used.filter((l) => (data.shapes[l.id]?.frames ?? 0) > 0);
  if (withFrames.length < 2) return null;
  const both = (a: InsightLabel, b: InsightLabel) => data.shapes[a.id]?.together[b.id] ?? 0;
  const most = Math.max(
    1,
    ...withFrames.flatMap((a) => withFrames.filter((b) => b.id !== a.id).map((b) => both(a, b))),
  );
  const caption = 'text-xs font-medium text-slate-700';
  return (
    <Section
      title="Co-occurrence"
      hint={`Left: share of the row object's ${words.frames} that also show the column object. Right: number of ${words.frames} that show both.`}
    >
      <div className="flex flex-wrap gap-x-10 gap-y-5">
        <div className="space-y-1.5">
          <p className={caption}>Share of the row object's {words.frames}</p>
          <ShareMatrix
            rows={withFrames}
            cols={withFrames}
            corner=""
            testId="insights-together"
            showShare
            value={(a, b) =>
              a.id === b.id ? null : { n: both(a, b), share: togetherShare(data, a.id, b.id) ?? 0 }
            }
            title={(a, b, n, share) =>
              `${a.name} with ${b.name}: ${formatShare(share)} of ${a.name}'s ${words.frames} (${formatNumber(n)} of ${formatNumber(data.shapes[a.id]?.frames ?? 0)})`
            }
          />
        </div>
        <div className="space-y-1.5">
          <p className={caption}>{words.Frames} with both</p>
          <ShareMatrix
            rows={withFrames}
            cols={withFrames}
            corner=""
            testId="insights-together-counts"
            showShare={false}
            showZero
            value={(a, b) => (a.id === b.id ? null : { n: both(a, b), share: both(a, b) / most })}
            title={(a, b, n) =>
              `${a.name} and ${b.name}: ${formatNumber(n)} ${n === 1 ? words.frame : words.frames} with both`
            }
          />
        </div>
      </div>
    </Section>
  );
}

/** The text with the searched words marked. */
function Marked({ text, search }: { text: string; search: string }) {
  const words = search
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (words.length === 0) return <>{text}</>;
  const parts = text.split(new RegExp(`(${words.join('|')})`, 'gi'));
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-amber-100 text-slate-900">
            {p}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/** The most results the search lists. */
const SHOWN_HITS = 100;

function TextView({ data, words, ct, onTip }: ViewProps) {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const stats = textLabelStats(data);
  const names = new Map(data.text_labels.map((l) => [l.id, l]));
  const hits = findTexts(data, search);
  const common = commonTexts(data);
  const mostCommon = common[0]?.count ?? 1;
  const textOf = (e: InsightEvent) => ('text' in e ? String(e.text) : '');
  return (
    <div className="space-y-5">
      <CsvButtons files={[{ label: 'Texts', name: 'texts.csv', text: () => textsCsv(data, ct) }]} />
      {data.texts_cut && (
        <p className="text-xs text-slate-500">
          Only the first 10,000 texts are shown here. The CSV has the same texts.
        </p>
      )}
      <Section
        title="Texts per label"
        hint={`Number of texts, and the ${ct ? 'slices' : 'time'} they cover.`}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="insights-text-labels">
            <thead>
              <tr className="text-left text-slate-900">
                <th className="p-1.5 font-medium">Label</th>
                <th className="p-1.5 text-right font-medium">Texts</th>
                <th className="p-1.5 text-right font-medium">Samples</th>
                <th className="p-1.5 text-right font-medium">{ct ? 'Slices' : 'Time'} covered</th>
                <th className="p-1.5 text-right font-medium">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {stats.map((st) => (
                <tr
                  key={st.label.id}
                  className="border-t border-slate-100 tabular-nums text-slate-700"
                >
                  <td className="p-1.5">
                    <span className="flex items-center gap-1.5">
                      <Swatch color={st.label.color} />
                      {st.label.name}
                    </span>
                  </td>
                  <td className="p-1.5 text-right">{formatNumber(st.texts)}</td>
                  <td className="p-1.5 text-right">{formatNumber(st.samples)}</td>
                  <td className="p-1.5 text-right">{words.length(st.seconds)}</td>
                  <td className="p-1.5 text-right">{formatShare(st.share)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section
        title="Search"
        hint="Texts that contain all the words. Click one to open it in the editor."
      >
        <label className="relative block max-w-md">
          <Search
            size={14}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
          />
          <input
            type="search"
            className="input w-full pl-8 text-sm"
            placeholder="Search texts"
            aria-label="Search texts"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <p className="mt-2 text-xs text-slate-500" aria-live="polite">
          {hits.length === 0
            ? 'No match.'
            : `${formatNumber(hits.length)} text${hits.length === 1 ? '' : 's'}${hits.length > SHOWN_HITS ? `, the first ${SHOWN_HITS} below` : ''}.`}
        </p>
        <ul className="mt-2 divide-y divide-slate-100" data-testid="insights-text-hits">
          {hits.slice(0, SHOWN_HITS).map(({ sample, text }, i) => {
            const label = names.get(text.label_id);
            return (
              <li key={i}>
                <button
                  type="button"
                  className="flex w-full flex-col gap-0.5 py-1.5 text-left text-xs hover:bg-slate-50 sm:flex-row sm:gap-3"
                  onClick={() => void navigate(editorAt(sample.sample_id, text.start, 'text'))}
                >
                  <span className="truncate text-slate-500 sm:w-56 sm:flex-shrink-0">
                    {sample.dataset_name} · {sample.sample_name},{' '}
                    {text.start === text.end
                      ? at(text.start, sample, ct)
                      : `${at(text.start, sample, ct)} to ${at(text.end, sample, ct)}`}
                  </span>
                  <span className="flex items-center gap-1.5 text-slate-500 sm:w-32 sm:flex-shrink-0">
                    <Swatch color={label?.color ?? '#94a3b8'} />
                    <span className="truncate">{label?.name}</span>
                  </span>
                  <span className="whitespace-pre-wrap text-slate-800">
                    <Marked text={text.text} search={search} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </Section>

      {common.length > 0 && (
        <Section title="Most common texts" hint="Click one to search for it.">
          <ul className="space-y-1" data-testid="insights-common-texts">
            {common.map((c) => (
              <li key={c.text}>
                <button
                  type="button"
                  className="flex w-full items-center gap-3 text-left text-xs hover:text-brand-700"
                  onClick={() => setSearch(c.text)}
                >
                  <span className="w-48 flex-shrink-0 truncate text-slate-700" title={c.text}>
                    {c.text}
                  </span>
                  <span className="relative h-3 flex-1">
                    <span
                      className="absolute inset-y-0 left-0 rounded-r"
                      style={{
                        width: `${(c.count / mostCommon) * 100}%`,
                        backgroundColor: rampColor(0.6).fill,
                      }}
                    />
                  </span>
                  <span className="w-12 flex-shrink-0 text-right tabular-nums text-slate-500">
                    {formatNumber(c.count)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <StretchTimeline
        title="Text timelines"
        hint="One row per sample. Click a text to open it in the editor."
        labels={data.text_labels}
        rows={data.samples.filter((s) => s.texts.length > 0)}
        items={(s) => s.texts}
        tipLines={(e) => {
          const t = textOf(e);
          return [
            names.get(e.label_id)?.name ?? '',
            ...(t ? [t.length > 140 ? `${t.slice(0, 140)}…` : t] : []),
          ];
        }}
        mode="text"
        words={words}
        ct={ct}
        onTip={onTip}
        testId="insights-text-timeline"
      />
    </div>
  );
}
