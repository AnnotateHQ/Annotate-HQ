import { useCallback, useMemo, useRef, useState, type ElementType, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  Clock3,
  EyeOff,
  Hourglass,
  ListChecks,
  Search,
  Undo2,
  UserX,
  Users,
} from 'lucide-react';
import type { Dataset, OrganizationMember, Sample } from '@/types';
import type { TimeLog, WorkRow } from '@/api/samples';
import { STATUS, STATUS_ORDER, type SampleStatus } from '@/lib/status';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { doneAnnotatorIds, peopleWaitedFor, waitingFor } from '@/lib/waitingFor';
import {
  IDLE_DAYS,
  REVIEW_DAYS,
  involves,
  needsAttention,
  nobodyAssigned,
  partsDone,
  partsOf,
  seesWorkOf,
  sinceOf,
  type Attention,
  type AttentionKind,
  type Part,
  type Viewer,
} from '@/lib/currentState';
import { daysSince, formatAgo, formatDateTime, formatDurationShort } from '@/lib/time';
import { formatNumber } from '@/lib/formatNumber';
import { shareText } from '@/lib/stats';
import { orgRoleBadge } from '@/lib/roles';
import { PipelineBar, SectionHeader } from '@/components/stats/primitives';
import { STATUS_CLS, type PipelineCounts } from '@/components/stats/meta';
import { initials } from '@/lib/initials';

/** Rows of the sample table shown at first, and added by each "Show more". */
const PAGE = 100;
/** Samples named in an attention group before "and N more". */
const NAMES_SHOWN = 6;

/** The status filter: a status, or the samples sent back for changes. */
type StatusFilter = SampleStatus | 'sent_back' | '';

const TH = 'py-2.5 px-3 font-semibold whitespace-nowrap';
const TD = 'py-2.5 px-3 align-top';

interface Props {
  samples: Sample[];
  datasetMap: Map<string, Dataset>;
  /** Workspace names by id, given when the samples span several workspaces. */
  workspaceNames?: Map<string, string>;
  members: OrganizationMember[];
  timeLogs: TimeLog[];
  work: WorkRow[];
  /** When each sample last changed status, by sample id. */
  statusSince: Record<string, string>;
  /** The moment the ages are counted from; now by default. */
  now?: number;
  /** Who is looking: other people's work is shown only where the server
   *  gives it (seesWorkOf). Everything is shown when left out. */
  viewer?: Viewer;
}

/**
 * Where the work is now: how many samples are at each status, what needs
 * attention, each person's open work, and every sample with its people.
 */
export default function CurrentState({
  samples,
  datasetMap,
  workspaceNames,
  members,
  timeLogs,
  work,
  statusSince,
  now: nowProp,
  viewer,
}: Props) {
  const [now] = useState(() => nowProp ?? Date.now());
  const parts = useMemo(() => partsOf(timeLogs, work), [timeLogs, work]);
  const [status, setStatus] = useState<StatusFilter>('');
  const [person, setPerson] = useState('');
  const [datasetId, setDatasetId] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const tableRef = useRef<HTMLDivElement>(null);

  const memberById = useMemo(() => new Map(members.map((m) => [m.user_id, m])), [members]);
  const nameOf = useCallback(
    (uid: string) => {
      const m = memberById.get(uid);
      return m?.full_name || m?.email || 'Former member';
    },
    [memberById],
  );
  const partOf = useCallback(
    (sid: string, uid: string): Part | undefined => parts.get(`${sid}:${uid}`),
    [parts],
  );
  const placeOf = (s: Sample) => {
    const ds = datasetMap.get(s.dataset_id);
    const ws = ds && workspaceNames ? workspaceNames.get(ds.workspace_id) : undefined;
    return [ws, ds?.name].filter(Boolean).join(' / ');
  };
  // A filter chosen above the table brings the table into view.
  const showTable = () =>
    tableRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });

  const counts = useMemo(() => {
    const c = Object.fromEntries(STATUS_ORDER.map((k) => [k, 0])) as PipelineCounts;
    for (const s of samples) c[s.status] += 1;
    return c;
  }, [samples]);
  const attention = useMemo(
    () => needsAttention(samples, parts, statusSince, now, viewer),
    [samples, parts, statusSince, now, viewer],
  );

  const datasetsShown = useMemo(() => {
    const ids = new Set(samples.map((s) => s.dataset_id));
    return [...ids]
      .map((id) => datasetMap.get(id))
      .filter((d): d is Dataset => !!d)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [samples, datasetMap]);
  const involved = useMemo(() => {
    const ids = new Set<string>();
    for (const s of samples)
      for (const id of [...annotatorIdsOf(s), ...reviewerIdsOf(s)]) ids.add(id);
    return [...ids].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  }, [samples, nameOf]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = samples.filter(
      (s) =>
        (!status ||
          (status === 'sent_back'
            ? s.status === 'in_progress' && !!s.sent_back
            : s.status === status)) &&
        (!datasetId || s.dataset_id === datasetId) &&
        (!person || involves(s, person)) &&
        (!q || s.name.toLowerCase().includes(q)),
    );
    // The order of the work, sent back first among those in progress, then the longest waiting.
    const order = (s: Sample) =>
      STATUS_ORDER.indexOf(s.status) * 2 + (s.status === 'in_progress' && !s.sent_back ? 1 : 0);
    return rows.sort(
      (a, b) =>
        order(a) - order(b) ||
        new Date(sinceOf(a, statusSince)).getTime() - new Date(sinceOf(b, statusSince)).getTime(),
    );
  }, [samples, status, datasetId, person, query, statusSince]);
  const filtering = !!(status || datasetId || person || query.trim());
  const clear = () => {
    setStatus('');
    setPerson('');
    setDatasetId('');
    setQuery('');
    setLimit(PAGE);
  };

  return (
    <div className="space-y-5" data-testid="current-state">
      <StatusOverview
        samples={samples}
        counts={counts}
        chosen={status}
        since={statusSince}
        now={now}
        onChoose={(k) => {
          setStatus(k === status ? '' : k);
          setLimit(PAGE);
          if (k !== status) showTable();
        }}
      >
        <NeedsAttention items={attention} names={(ids) => ids.map(nameOf).join(', ')} />
      </StatusOverview>

      <People
        samples={samples}
        involved={involved}
        members={members}
        partOf={partOf}
        nameOf={nameOf}
        now={now}
        chosen={person}
        onChoose={(id) => {
          setPerson(id === person ? '' : id);
          setLimit(PAGE);
          if (id !== person) showTable();
        }}
      />

      <div ref={tableRef} className="page-section overflow-hidden" data-testid="sample-table">
        <SectionHeader
          title="Samples"
          icon={ListChecks}
          badge={
            filtering
              ? `${formatNumber(filtered.length)} of ${formatNumber(samples.length)}`
              : formatNumber(samples.length)
          }
        />
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-5 py-3">
          <label className="relative">
            <span className="sr-only">Find a sample</span>
            <Search
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              className="input h-8 w-48 pl-8 text-xs"
              placeholder="Find a sample"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(PAGE);
              }}
            />
          </label>
          <select
            className="input h-8 w-auto text-xs"
            aria-label="Status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as StatusFilter);
              setLimit(PAGE);
            }}
          >
            <option value="">All statuses</option>
            {STATUS_ORDER.map((k) => (
              <option key={k} value={k}>
                {STATUS[k].label}
              </option>
            ))}
            <option value="sent_back">Sent back</option>
          </select>
          {datasetsShown.length > 1 && (
            <select
              className="input h-8 w-auto text-xs"
              aria-label="Dataset"
              value={datasetId}
              onChange={(e) => {
                setDatasetId(e.target.value);
                setLimit(PAGE);
              }}
            >
              <option value="">All datasets</option>
              {datasetsShown.map((d) => (
                <option key={d.id} value={d.id}>
                  {workspaceNames
                    ? `${workspaceNames.get(d.workspace_id) ?? ''} / ${d.name}`
                    : d.name}
                </option>
              ))}
            </select>
          )}
          <select
            className="input h-8 w-auto text-xs"
            aria-label="Person"
            value={person}
            onChange={(e) => {
              setPerson(e.target.value);
              setLimit(PAGE);
            }}
          >
            <option value="">Anyone</option>
            {involved.map((id) => (
              <option key={id} value={id}>
                {nameOf(id)}
              </option>
            ))}
          </select>
          {filtering && (
            <button className="btn-secondary h-8 text-xs" onClick={clear}>
              Clear filters
            </button>
          )}
        </div>
        {filtered.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-500">No sample matches these filters.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-900 uppercase tracking-wider">
                  <th className={`${TH} text-left`}>Sample</th>
                  <th className={`${TH} text-left`}>Status</th>
                  <th className={`${TH} text-left`}>Annotators</th>
                  <th className={`${TH} text-left`}>Reviewer</th>
                  <th className={`${TH} text-left`}>Waiting for</th>
                  <th className={`${TH} text-right`} title="When the sample got its status">
                    Since
                  </th>
                  <th className={`${TH} text-right`} title="The last work of anyone on the sample">
                    Last work
                  </th>
                  <th className={`${TH} text-right`}>Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filtered.slice(0, limit).map((s) => (
                  <SampleRow
                    key={s.id}
                    s={s}
                    place={placeOf(s)}
                    since={sinceOf(s, statusSince)}
                    scan={datasetMap.get(s.dataset_id)?.media_kind === 'ct'}
                    now={now}
                    nameOf={nameOf}
                    partOf={partOf}
                    viewer={viewer}
                  />
                ))}
              </tbody>
            </table>
            {filtered.length > limit && (
              <div className="border-t border-slate-100 px-4 py-2 text-center">
                <button className="btn-secondary text-xs" onClick={() => setLimit(limit + PAGE)}>
                  Show {Math.min(PAGE, filtered.length - limit)} more
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** One bar of the samples by status, with a count per status that lists only those samples,
 *  and below them what needs attention (the children). */
function StatusOverview({
  samples,
  counts,
  chosen,
  since,
  now,
  onChoose,
  children,
}: {
  samples: Sample[];
  counts: PipelineCounts;
  chosen: StatusFilter;
  since: Record<string, string>;
  now: number;
  onChoose: (k: SampleStatus) => void;
  children: ReactNode;
}) {
  const total = samples.length;
  const note = (k: SampleStatus): string => {
    const rows = samples.filter((s) => s.status === k);
    if (rows.length === 0) return '';
    if (k === 'pending') {
      const nobody = rows.filter((s) => annotatorIdsOf(s).length === 0).length;
      return nobody > 0 ? `${formatNumber(nobody)} with no annotator` : '';
    }
    if (k === 'in_progress') {
      const back = rows.filter((s) => s.sent_back).length;
      if (back > 0) return `${formatNumber(back)} sent back`;
      let done = 0;
      let of = 0;
      for (const s of rows) {
        const p = partsDone(s);
        done += p.done;
        of += p.of;
      }
      return of > 0 ? `${done} of ${of} parts complete` : '';
    }
    if (k === 'completed' || k === 'review') {
      const d = Math.max(...rows.map((s) => daysSince(sinceOf(s, since), now)));
      return d === 0 ? 'since today' : `oldest ${d} day${d === 1 ? '' : 's'}`;
    }
    return `${shareText(rows.length, total)} of all`;
  };
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Samples' Status"
        icon={Hourglass}
        badge={`${formatNumber(total)} sample${total === 1 ? '' : 's'}`}
      />
      <div className="page-section-body space-y-3">
        <PipelineBar counts={counts} total={total} height={10} />
        <div
          className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5"
          data-testid="status-counts"
        >
          {STATUS_ORDER.map((k) => {
            const on = chosen === k;
            const n = counts[k];
            return (
              <button
                key={k}
                aria-pressed={on}
                onClick={() => onChoose(k)}
                className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                  on
                    ? 'border-slate-300 bg-slate-50 ring-1 ring-slate-300'
                    : 'border-slate-100 hover:border-slate-200 hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-slate-600">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: STATUS[k].hex }}
                  />
                  {STATUS[k].label}
                </span>
                <span
                  className={`mt-0.5 block text-xl font-semibold tabular-nums ${
                    n > 0 ? 'text-slate-900' : 'text-slate-300'
                  }`}
                >
                  {formatNumber(n)}
                </span>
                <span className="block min-h-[1rem] text-xs text-slate-400">{note(k)}</span>
              </button>
            );
          })}
        </div>
      </div>
      {children}
    </div>
  );
}

/** How each kind of problem is shown, in the order they are listed. */
const GROUPS: {
  key: string;
  kind: AttentionKind;
  role?: 'annotator' | 'reviewer';
  title: string;
  icon: ElementType;
  tint: string;
}[] = [
  {
    key: 'no-annotator',
    kind: 'nobody',
    role: 'annotator',
    title: 'No annotator assigned',
    icon: UserX,
    tint: 'bg-red-50 text-red-600',
  },
  {
    key: 'no-reviewer',
    kind: 'nobody',
    role: 'reviewer',
    title: 'No reviewer assigned',
    icon: UserX,
    tint: 'bg-red-50 text-red-600',
  },
  {
    key: 'sent-back',
    kind: 'sent_back',
    title: 'Sent back for changes',
    icon: Undo2,
    tint: 'bg-red-50 text-red-600',
  },
  {
    key: 'review-waits',
    kind: 'review_waits',
    title: `Waiting ${REVIEW_DAYS} days or more for review`,
    icon: Clock3,
    tint: 'bg-blue-50 text-blue-600',
  },
  {
    key: 'idle',
    kind: 'idle',
    title: `No work for ${IDLE_DAYS} days or more`,
    icon: Hourglass,
    tint: 'bg-amber-50 text-amber-600',
  },
  {
    key: 'no-work',
    kind: 'no_work',
    title: `No work yet after ${IDLE_DAYS} days`,
    icon: EyeOff,
    tint: 'bg-amber-50 text-amber-600',
  },
];

/** What is stuck, one line per kind, the samples named with whom they wait for. */
function NeedsAttention({
  items,
  names,
}: {
  items: Attention[];
  names: (ids: string[]) => string;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const days = (n: number) => (n <= 0 ? 'today' : n === 1 ? '1 day' : `${n} days`);
  const extra = (a: Attention): string | null => {
    if (a.kind === 'nobody') return null;
    if (a.kind === 'sent_back')
      return a.userIds.length > 0 ? `waiting for ${names(a.userIds)}` : null;
    return `${names(a.userIds)}, ${days(a.days)}`;
  };
  const hover = (a: Attention): string | undefined =>
    a.kind === 'sent_back' && a.sample.sent_back
      ? `Sent back${a.sample.sent_back.by_name ? ` by ${a.sample.sent_back.by_name}` : ''} ${formatDateTime(a.sample.sent_back.at)}`
      : undefined;
  const groups = GROUPS.map((g) => ({
    ...g,
    items: items.filter(
      (a) => a.kind === g.kind && (!g.role || nobodyAssigned(a.sample) === g.role),
    ),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="border-t border-slate-200" data-testid="needs-attention">
      <h4 className="flex items-center gap-2 px-5 pt-4 text-sm font-semibold text-slate-900">
        <AlertTriangle size={14} /> Needs attention
        {items.length > 0 && <span className="badge-slate">{formatNumber(items.length)}</span>}
      </h4>
      {groups.length === 0 ? (
        <p className="flex items-center gap-2 px-5 py-3 text-sm text-slate-600">
          <CheckCircle2 size={16} className="text-emerald-500" /> Nothing needs attention.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {groups.map((g) => {
            const all = open.has(g.key);
            const shown = all ? g.items : g.items.slice(0, NAMES_SHOWN);
            const Icon = g.icon;
            return (
              <li key={g.key} className="flex gap-3 px-5 py-3" data-testid={`attention-${g.key}`}>
                <span
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${g.tint}`}
                >
                  <Icon size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                    {g.title}
                    <span className="badge-slate">{formatNumber(g.items.length)}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-1 gap-y-1 text-sm text-slate-600">
                    {shown.map((a, i) => {
                      const more = extra(a);
                      return (
                        <span key={a.sample.id} title={hover(a)}>
                          <Link
                            to={`/editor/${a.sample.id}`}
                            className="font-medium text-slate-800 hover:text-brand-700 hover:underline"
                          >
                            {a.sample.name}
                          </Link>
                          {more && <span className="text-slate-500"> ({more})</span>}
                          {i < shown.length - 1 && ','}
                        </span>
                      );
                    })}
                    {g.items.length > NAMES_SHOWN && (
                      <button
                        className="text-brand-600 hover:text-brand-800"
                        onClick={() => {
                          const next = new Set(open);
                          if (all) next.delete(g.key);
                          else next.add(g.key);
                          setOpen(next);
                        }}
                      >
                        {all ? 'show fewer' : `and ${g.items.length - NAMES_SHOWN} more`}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** One row per person with a part in the samples: their open work, progress, time and last work. */
function People({
  samples,
  involved,
  members,
  partOf,
  nameOf,
  now,
  chosen,
  onChoose,
}: {
  samples: Sample[];
  involved: string[];
  members: OrganizationMember[];
  partOf: (sid: string, uid: string) => Part | undefined;
  nameOf: (uid: string) => string;
  now: number;
  chosen: string;
  onChoose: (uid: string) => void;
}) {
  const rows = useMemo(() => {
    const waiting = new Map(peopleWaitedFor(samples).map((p) => [p.userId, p]));
    const out = involved.map((id) => {
      let parts = 0;
      let done = 0;
      let seconds = 0;
      let lastAt: string | null = null;
      for (const s of samples) {
        const annotator = annotatorIdsOf(s).includes(id);
        if (annotator) {
          parts += 1;
          if (doneAnnotatorIds(s).has(id)) done += 1;
        }
        if (!annotator && !reviewerIdsOf(s).includes(id)) continue;
        const p = partOf(s.id, id);
        if (!p) continue;
        seconds += p.seconds;
        if (p.lastAt && (!lastAt || new Date(p.lastAt) > new Date(lastAt))) lastAt = p.lastAt;
      }
      const w = waiting.get(id);
      return {
        id,
        toAnnotate: w?.toAnnotate.length ?? 0,
        toReview: w?.toReview.length ?? 0,
        parts,
        done,
        seconds,
        lastAt,
      };
    });
    return out.sort(
      (a, b) =>
        b.toAnnotate + b.toReview - (a.toAnnotate + a.toReview) ||
        nameOf(a.id).localeCompare(nameOf(b.id)),
    );
  }, [samples, involved, partOf, nameOf]);
  const inThese = new Set(involved);
  const none = members.filter((m) => m.role === 'annotator' && !inThese.has(m.user_id));
  const open = rows.filter((r) => r.toAnnotate + r.toReview > 0).length;

  return (
    <div className="page-section overflow-hidden" data-testid="people">
      <SectionHeader
        title="People"
        icon={Users}
        badge={rows.length > 0 ? `${open} of ${rows.length} with open work` : undefined}
      />
      {rows.length === 0 ? (
        <p className="px-5 py-4 text-sm text-slate-500">Nobody is assigned to these samples.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-900 uppercase tracking-wider">
                <th className={`${TH} text-left`}>Person</th>
                <th className={`${TH} text-right`} title="Samples waiting for their annotation">
                  To annotate
                </th>
                <th className={`${TH} text-right`} title="Samples waiting for their review">
                  To review
                </th>
                <th
                  className={`${TH} w-48 text-left`}
                  title="Their annotator parts marked complete"
                >
                  Marked complete
                </th>
                <th className={`${TH} text-right`}>Time</th>
                <th className={`${TH} text-right`}>Last work</th>
                <th className={`${TH} w-28`}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {rows.map((r) => {
                const member = members.find((m) => m.user_id === r.id);
                const on = chosen === r.id;
                return (
                  <tr
                    key={r.id}
                    data-testid={`person-${r.id}`}
                    className={on ? 'bg-brand-50/40' : 'hover:bg-slate-50/50'}
                  >
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-50 text-[0.625rem] font-bold text-brand-700"
                        >
                          {initials(nameOf(r.id))}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate font-medium text-slate-900">{nameOf(r.id)}</p>
                          {member && (
                            <p className="text-[0.625rem] text-slate-400">
                              {orgRoleBadge(member.role)?.label}
                            </p>
                          )}
                        </div>
                      </div>
                    </td>
                    <Count n={r.toAnnotate} />
                    <Count n={r.toReview} />
                    <td className="py-2.5 px-3">
                      {r.parts > 0 ? (
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-20 rounded-full bg-slate-100">
                            <div
                              className="h-1.5 rounded-full bg-emerald-500"
                              style={{ width: `${(r.done / r.parts) * 100}%` }}
                            />
                          </div>
                          <span className="whitespace-nowrap text-slate-600">
                            {r.done} of {r.parts}
                          </span>
                        </div>
                      ) : (
                        <span className="text-slate-300">–</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                      {formatDurationShort(r.seconds)}
                    </td>
                    <td
                      className="whitespace-nowrap py-2.5 px-3 text-right text-slate-600"
                      title={r.lastAt ? formatDateTime(r.lastAt) : undefined}
                    >
                      {r.lastAt ? (
                        formatAgo(r.lastAt, now)
                      ) : (
                        <span className="text-slate-300">–</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        aria-pressed={on}
                        onClick={() => onChoose(r.id)}
                        className="text-[0.6875rem] font-medium text-brand-600 hover:text-brand-800"
                      >
                        {on ? 'All samples' : 'Their samples'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {none.length > 0 && (
        <p className="border-t border-slate-100 px-5 py-2 text-xs text-slate-500">
          <span className="font-medium text-slate-600">On no sample here:</span>{' '}
          {none
            .slice(0, 12)
            .map((m) => m.full_name || m.email || 'Unnamed')
            .join(', ')}
          {none.length > 12 && ` and ${none.length - 12} more`}
        </p>
      )}
    </div>
  );
}

function Count({ n }: { n: number }) {
  return (
    <td className="py-2.5 px-3 text-right font-mono font-medium">
      {n > 0 ? (
        <span className="text-slate-900">{formatNumber(n)}</span>
      ) : (
        <span className="text-slate-300">–</span>
      )}
    </td>
  );
}

function SampleRow({
  s,
  place,
  since,
  scan,
  now,
  nameOf,
  partOf,
  viewer,
}: {
  s: Sample;
  place: string;
  since: string;
  /** A CT sample: its frames are slices, counted from 1. */
  scan: boolean;
  now: number;
  nameOf: (uid: string) => string;
  partOf: (sid: string, uid: string) => Part | undefined;
  viewer?: Viewer;
}) {
  const done = doneAnnotatorIds(s);
  const annotators = annotatorIdsOf(s);
  const reviewers = reviewerIdsOf(s);
  const w = waitingFor(s);
  const nobody = nobodyAssigned(s);
  const where = (f: number) => (scan ? `slice ${f + 1}` : `frame ${f}`);
  const doneAt = (uid: string) =>
    s.assignments?.find((a) => a.user_id === uid && a.role === 'annotator')?.completed_at;
  // The latest work of anyone on the sample.
  const lastAt = [...annotators, ...reviewers]
    .map((id) => partOf(s.id, id)?.lastAt)
    .reduce<string | null>(
      (late, d) => (d && (!late || new Date(d) > new Date(late)) ? d : late),
      null,
    );
  const { done: partsMarked, of } = partsDone(s);

  const person = (id: string, annotator: boolean): ReactNode => {
    // Another person's work the viewer is not shown: neither time and count
    // nor "no work yet", which would not be true.
    const shown = seesWorkOf(s, id, viewer);
    const p = shown ? partOf(s.id, id) : undefined;
    const marked = annotator && done.has(id);
    const at = doneAt(id);
    const facts = [
      p && p.seconds > 0 ? formatDurationShort(p.seconds) : null,
      p && p.annotations > 0
        ? `${formatNumber(p.annotations)} annotation${p.annotations === 1 ? '' : 's'}`
        : null,
    ].filter(Boolean);
    const hover = [
      annotator
        ? marked
          ? `Marked complete${at ? ` ${formatDateTime(at)}` : ''}`
          : 'Not marked complete'
        : null,
      !shown
        ? null
        : p?.lastAt
          ? `Last work ${formatDateTime(p.lastAt)}${p.lastFrame !== null ? `, on ${where(p.lastFrame)}` : ''}`
          : 'No work yet',
    ]
      .filter(Boolean)
      .join('\n');
    return (
      <li key={id} className="flex items-baseline gap-1.5" title={hover}>
        {annotator &&
          (marked ? (
            <span role="img" aria-label="marked their part complete">
              <Check size={12} className="translate-y-0.5 text-emerald-600" />
            </span>
          ) : (
            <span role="img" aria-label="not marked complete">
              <Circle size={10} className="text-slate-300" />
            </span>
          ))}
        <span className="whitespace-nowrap text-slate-800">{nameOf(id)}</span>
        {facts.length > 0 ? (
          <span className="whitespace-nowrap text-slate-400">{facts.join(' · ')}</span>
        ) : (
          annotator &&
          shown &&
          !marked &&
          s.status !== 'approved' && (
            <span className="whitespace-nowrap text-amber-600">no work yet</span>
          )
        )}
      </li>
    );
  };

  return (
    <tr className="hover:bg-slate-50/50">
      <td className={TD}>
        <Link
          to={`/editor/${s.id}`}
          className="whitespace-nowrap font-medium text-slate-900 hover:text-brand-700 hover:underline"
        >
          {s.name}
        </Link>
        <p className="whitespace-nowrap text-[0.625rem] text-slate-400">{place}</p>
      </td>
      <td className={TD}>
        <div className="flex flex-wrap items-center gap-1">
          <span
            className={`inline-block whitespace-nowrap rounded border px-2 py-0.5 text-xs font-medium ${STATUS_CLS[s.status]}`}
          >
            {STATUS[s.status].label}
          </span>
          {s.status === 'in_progress' && s.sent_back && (
            <span
              className="inline-block whitespace-nowrap rounded border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700"
              title={`Sent back${s.sent_back.by_name ? ` by ${s.sent_back.by_name}` : ''} ${formatDateTime(s.sent_back.at)}`}
            >
              Sent back
            </span>
          )}
          {s.issue_count > 0 && (
            <span className="badge-amber whitespace-nowrap">
              {s.issue_count} open issue{s.issue_count === 1 ? '' : 's'}
            </span>
          )}
        </div>
        {of > 0 && (s.status === 'pending' || s.status === 'in_progress') && (
          <p className="mt-1 text-[0.625rem] text-slate-400">
            {partsMarked} of {of} marked complete
          </p>
        )}
      </td>
      <td className={TD}>
        {annotators.length === 0 ? (
          <span className="text-slate-300">–</span>
        ) : (
          <ul className="space-y-1">{annotators.map((id) => person(id, true))}</ul>
        )}
      </td>
      <td className={TD}>
        {reviewers.length === 0 ? (
          <span className="text-slate-300">–</span>
        ) : (
          <ul className="space-y-1">{reviewers.map((id) => person(id, false))}</ul>
        )}
      </td>
      <td className={TD}>
        {nobody ? (
          <span className="whitespace-nowrap font-medium text-red-600">No {nobody}</span>
        ) : !w || w.ids.length === 0 ? (
          <span className="text-slate-300">–</span>
        ) : (
          <span className="font-medium text-slate-800">{w.ids.map(nameOf).join(', ')}</span>
        )}
      </td>
      <td
        className={`${TD} whitespace-nowrap text-right text-slate-600`}
        title={formatDateTime(since)}
      >
        {formatAgo(since, now)}
      </td>
      <td
        className={`${TD} whitespace-nowrap text-right text-slate-600`}
        title={lastAt ? formatDateTime(lastAt) : undefined}
      >
        {lastAt ? formatAgo(lastAt, now) : <span className="text-slate-300">–</span>}
      </td>
      <td className={`${TD} whitespace-nowrap text-right font-mono text-slate-700`}>
        {formatDurationShort(s.time_spent_seconds)}
      </td>
    </tr>
  );
}
