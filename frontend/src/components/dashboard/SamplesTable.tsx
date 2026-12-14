import { useMemo, useState } from 'react';
import {
  Plus,
  Search,
  Database,
  User,
  UserCheck,
  Check,
  X,
  Pencil,
  Trash2,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Undo2,
} from 'lucide-react';
import SampleAssigneeCell from './SampleAssigneeCell';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { STATUS, STATUS_ORDER } from '@/lib/status';
import { annotatorProgress } from '@/lib/annotatorProgress';
import { isBlankName } from '@/lib/names';
import { clipsCount, clipsSummary } from '@/lib/sampleClips';
import { formatFps } from '@/lib/streamQuality';
import { formatDate, formatDurationShort } from '@/lib/time';
import { sentBackNotice, sentBackText } from '@/lib/sentBack';
import { useAuthStore } from '@/stores/authStore';
import type { Sample, OrganizationMember } from '@/types';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { formatNumber } from '@/lib/formatNumber';
import { keptText, rangeText } from '@/lib/sampleRange';

const WORKFLOW_STEPS: {
  key: Sample['status'];
  label: string;
  dot: string;
  active: string;
  bar: string;
}[] = [
  {
    key: 'pending',
    label: 'Pending',
    dot: 'bg-slate-300',
    active: 'bg-slate-500 ring-slate-200',
    bar: 'bg-slate-300',
  },
  {
    key: 'in_progress',
    label: 'In Progress',
    dot: 'bg-amber-300',
    active: 'bg-amber-500 ring-amber-200',
    bar: 'bg-amber-300',
  },
  {
    key: 'completed',
    label: 'Completed',
    dot: 'bg-blue-300',
    active: 'bg-blue-500 ring-blue-200',
    bar: 'bg-blue-300',
  },
  {
    key: 'review',
    label: 'In Review',
    dot: 'bg-purple-300',
    active: 'bg-purple-500 ring-purple-200',
    bar: 'bg-purple-300',
  },
  {
    key: 'approved',
    label: 'Approved',
    dot: 'bg-emerald-300',
    active: 'bg-emerald-500 ring-emerald-200',
    bar: 'bg-emerald-300',
  },
];

const NEXT_STATUSES: Record<string, StatusAction[]> = {
  pending: [
    {
      label: 'Start Working',
      status: 'in_progress',
      style: 'text-amber-600 hover:text-amber-800',
    },
  ],
  in_progress: [
    { label: 'Mark Complete', status: 'completed', style: 'text-blue-600 hover:text-blue-800' },
    { label: 'Back to Pending', status: 'pending', style: 'text-slate-500 hover:text-slate-700' },
  ],
  completed: [
    {
      label: 'Start Review',
      status: 'review',
      style: 'text-purple-600 hover:text-purple-800',
    },
    {
      label: 'Re-open for Editing',
      status: 'in_progress',
      style: 'text-amber-600 hover:text-amber-800',
    },
  ],
  review: [
    { label: 'Approve', status: 'approved', style: 'text-emerald-600 hover:text-emerald-800' },
    {
      label: 'Request Changes',
      status: 'in_progress',
      style: 'text-amber-600 hover:text-amber-800',
    },
  ],
  approved: [
    { label: 'Re-open Review', status: 'review', style: 'text-purple-600 hover:text-purple-800' },
  ],
};

type StatusAction = {
  label: string;
  status: Sample['status'];
  style: string;
  title?: string;
  disabled?: boolean;
};

// The status changes each role may make, matching the server's rules
// (allowed_status_transitions in backend/src/services/access.py).
const ANNOTATOR_MOVES = new Set([
  'pending>in_progress',
  'in_progress>completed',
  'completed>in_progress',
]);
const REVIEWER_MOVES = new Set([
  'completed>review',
  'review>approved',
  'review>in_progress',
  'approved>review',
]);

/**
 * The workflow actions this person may take on this sample.
 *
 * Anyone annotating the sample (a manager included) gets the annotator's actions. An
 * annotator's Mark Complete marks only their own part, and the sample becomes complete once
 * every annotator has marked theirs.
 */
function statusActionsFor(
  s: Sample,
  userId: string | undefined,
  canManage: boolean,
): StatusAction[] {
  const annotating = !!userId && annotatorIdsOf(s).includes(userId);
  const reviewing = !!userId && reviewerIdsOf(s).includes(userId);
  const mayMove = (to: Sample['status']) => {
    const key = `${s.status}>${to}`;
    if (annotating && !reviewing) return ANNOTATOR_MOVES.has(key);
    if (canManage) return true;
    return (annotating && ANNOTATOR_MOVES.has(key)) || (reviewing && REVIEWER_MOVES.has(key));
  };
  const p = annotatorProgress(s, userId);
  const notFinished: StatusAction = {
    label: 'Not finished',
    status: 'in_progress',
    style: 'text-amber-600 hover:text-amber-800',
    title: 'Take back your Mark Complete to keep working',
  };
  return (NEXT_STATUSES[s.status] ?? []).flatMap((a): StatusAction[] => {
    if (!mayMove(a.status)) return [];
    if (a.status === 'completed') {
      if (annotating) {
        return p.mineDone
          ? [notFinished]
          : [
              {
                ...a,
                title: 'Mark your part complete. The sample is complete once every annotator has.',
              },
            ];
      }
      const waiting = p.total - p.done;
      return waiting > 0
        ? [
            {
              ...a,
              disabled: true,
              title: `Waiting for ${waiting} annotator${waiting === 1 ? '' : 's'} to mark their part complete`,
            },
          ]
        : [a];
    }
    if (s.status === 'completed' && a.status === 'in_progress' && annotating) {
      return [notFinished];
    }
    return [a];
  });
}

interface RenameState {
  id: string | null;
  name: string;
  onStart: (id: string, name: string) => void;
  onChange: (name: string) => void;
  onCancel: () => void;
  onSubmit: (sampleId: string, name: string) => void;
}

interface Props {
  samples: Sample[];
  /** True for a CT scan: ranges are shown in slices, counted from 1. */
  slices?: boolean;
  /** The video's frame rate, shown on a clips sample as on the others. */
  fps?: number | null;
  members: OrganizationMember[];
  canManageAssignments: boolean;
  isLoading: boolean;
  videoStatus: string;
  statusPending: boolean;
  onNewSample: () => void;
  onOpen: (id: string) => void;
  /** Sends the new list of people for one role on a sample. Only the edited role is sent, so
   *  a colleague's change to the other role is not overwritten. `shown` is the list the row
   *  displayed, which tells which people the change adds and removes. */
  onAssign: (
    sampleId: string,
    role: 'annotator' | 'reviewer',
    ids: string[],
    shown: string[],
  ) => void;
  onStatus: (sampleId: string, status: Sample['status']) => void;
  onDelete: (id: string) => void;
  rename: RenameState;
}

/** Rows per page. Drawing every row is slow for a large dataset (about 2.5 s for 380
 *  samples), while a page of 100 draws quickly. The filters and the search still apply to
 *  all samples. */
const SAMPLES_PAGE_SIZE = 100;

type SortKey = 'name' | 'status' | 'created';
type SortDir = 'asc' | 'desc';

/** The direction a column starts in when first chosen: names A to Z, statuses
 *  in pipeline order, the newest samples first (as the server lists them). */
const FIRST_DIR: Record<SortKey, SortDir> = { name: 'asc', status: 'asc', created: 'desc' };

// Numeric, so "Sample 2" comes before "Sample 10".
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareSamples(a: Sample, b: Sample, key: SortKey): number {
  if (key === 'name') return byName.compare(a.name, b.name);
  if (key === 'status') return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
  return (a.created_at ?? '').localeCompare(b.created_at ?? '');
}

/** Samples toolbar (new + status filter + search) and the per-sample table
 *  (rename, assignees, status, workflow actions), sorted and in pages. Owns
 *  only filter/search/sort/page UI state; all data mutations are passed in
 *  from DatasetDetailPage. */
export default function SamplesTable({
  samples,
  members,
  canManageAssignments,
  isLoading,
  videoStatus,
  statusPending,
  onNewSample,
  onOpen,
  onAssign,
  onStatus,
  onDelete,
  rename,
  slices = false,
  fps = null,
}: Props) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [sampleSearch, setSampleSearch] = useState('');

  // A user may open a sample only if they manage the workspace or are assigned to it as an
  // annotator or reviewer, matching the backend's require_assigned check.
  const canOpenSample = (s: Sample) =>
    canManageAssignments ||
    (!!currentUserId &&
      (annotatorIdsOf(s).includes(currentUserId) || reviewerIdsOf(s).includes(currentUserId)));

  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({
    key: 'created',
    dir: 'desc',
  });
  const [page, setPage] = useState(0);

  const filteredSamples = useMemo(() => {
    const q = sampleSearch.toLowerCase();
    const kept = samples.filter((s) => {
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      if (q && !s.name.toLowerCase().includes(q)) return false;
      return true;
    });
    // Ties keep the server's order (newest first), so sorting by status gives the same order
    // on every visit.
    const sign = sort.dir === 'asc' ? 1 : -1;
    return kept
      .map((s, i) => ({ s, i }))
      .sort((x, y) => sign * compareSamples(x.s, y.s, sort.key) || x.i - y.i)
      .map(({ s }) => s);
  }, [samples, statusFilter, sampleSearch, sort]);

  const pageCount = Math.max(1, Math.ceil(filteredSamples.length / SAMPLES_PAGE_SIZE));
  // A narrower filter, or samples deleted elsewhere, can leave the current page past the
  // end. The last page is shown instead.
  const currentPage = Math.min(page, pageCount - 1);
  const pageRows = filteredSamples.slice(
    currentPage * SAMPLES_PAGE_SIZE,
    (currentPage + 1) * SAMPLES_PAGE_SIZE,
  );
  // A new filter, search or order starts again at the first page.
  const sortBy = (key: SortKey) => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: FIRST_DIR[key] },
    );
    setPage(0);
  };

  /** A column header that sorts the table. It is a button so the keyboard can reach it, and
   *  the cell has aria-sort for screen readers. */
  const sortHeader = (key: SortKey, label: React.ReactNode, className: string) => {
    const active = sort.key === key;
    const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
    return (
      <th
        className={className}
        aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          onClick={() => sortBy(key)}
          // Black like the other headers; the arrow says which column sorts.
          className="inline-flex items-center gap-1 uppercase tracking-wider font-semibold hover:text-brand-700"
        >
          {label}
          <Icon size={10} className={active ? '' : 'opacity-50'} aria-hidden />
        </button>
      </th>
    );
  };

  return (
    <>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        {videoStatus === 'ready' && canManageAssignments && (
          <button onClick={onNewSample} className="btn-primary gap-1 text-xs py-1 px-2.5">
            <Plus size={12} /> New sample
          </button>
        )}
        <div className="flex flex-wrap gap-1" role="group" aria-label="Status">
          {['all', ...STATUS_ORDER].map((f) => (
            <button
              key={f}
              aria-pressed={statusFilter === f}
              onClick={() => {
                setStatusFilter(f);
                setPage(0);
              }}
              className={`rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors ${
                statusFilter === f
                  ? 'bg-brand-600 text-white'
                  : 'bg-white border border-slate-200 text-slate-500 hover:bg-slate-50'
              }`}
            >
              {f === 'all' ? 'All' : STATUS[f as keyof typeof STATUS].label}
            </button>
          ))}
        </div>
        <div className="relative flex-1 max-w-xs ml-auto">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            className="input pl-8 py-1"
            aria-label="Search samples"
            placeholder="Search samples…"
            value={sampleSearch}
            onChange={(e) => {
              setSampleSearch(e.target.value);
              setPage(0);
            }}
          />
        </div>
      </div>

      {/* Sample table */}
      {isLoading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : filteredSamples.length === 0 ? (
        <div className="page-section">
          <div className="flex flex-col items-center py-12 text-center">
            <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center mb-3">
              <Database size={22} className="text-slate-300" />
            </div>
            {/* Someone who cannot create samples sees only the samples assigned
                to them, so they are not told to create one. */}
            <p className="text-sm font-medium text-slate-500">
              {samples.length > 0
                ? 'No matching samples'
                : canManageAssignments
                  ? 'No samples yet'
                  : 'No samples are assigned to you in this dataset.'}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              {samples.length > 0
                ? 'Adjust your filters'
                : canManageAssignments
                  ? 'Create a sample to start annotating'
                  : 'Ask a manager if you expected some here.'}
            </p>
          </div>
        </div>
      ) : (
        // Scrolls sideways on a narrow screen rather than cutting the
        // assignee and action columns off.
        <div className="page-section overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-[0.625rem] font-semibold uppercase tracking-wider text-slate-900">
                {sortHeader('name', 'Sample', 'text-left px-4 py-2 font-semibold')}
                {sortHeader('created', 'Created', 'text-left px-3 py-2 font-semibold w-[90px]')}
                <th className="text-left px-3 py-2 font-semibold w-[140px]">
                  <span className="inline-flex items-center gap-1">
                    <User size={10} /> Annotator
                  </span>
                </th>
                <th className="text-left px-3 py-2 font-semibold w-[140px]">
                  <span className="inline-flex items-center gap-1">
                    <UserCheck size={10} /> Reviewer
                  </span>
                </th>
                {sortHeader('status', 'Status', 'text-left px-3 py-2 font-semibold w-[110px]')}
                <th className="text-left px-3 py-2 font-semibold w-[130px]">Workflow</th>
                <th className="text-right px-3 py-2 font-semibold w-[140px]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {pageRows.map((s) => {
                const currentStepIdx = WORKFLOW_STEPS.findIndex((w) => w.key === s.status);
                const currentStep = WORKFLOW_STEPS[currentStepIdx];
                const isRenaming = rename.id === s.id;
                const sentBack = sentBackNotice(
                  s,
                  currentUserId,
                  !!currentUserId && annotatorIdsOf(s).includes(currentUserId),
                );
                return (
                  <tr key={s.id} className="hover:bg-slate-50/50 transition-colors align-middle">
                    {/* Name (click to rename). The column takes the width the
                        other columns leave (max-w-0 with w-full) and the name
                        is truncated in it, so the table fits at 1280 px with
                        Actions on screen. It is never narrower than 9rem. */}
                    <td className="px-4 py-2.5 max-w-0 w-full min-w-[9rem]">
                      {isRenaming ? (
                        <form
                          className="flex items-center gap-1"
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!isBlankName(rename.name))
                              rename.onSubmit(s.id, rename.name.trim());
                          }}
                        >
                          <input
                            className="input py-0.5 text-sm flex-1"
                            aria-label="Sample name"
                            value={rename.name}
                            maxLength={MAX_LENGTH.sampleName}
                            onChange={(e) => rename.onChange(e.target.value)}
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === 'Escape' && !e.nativeEvent.isComposing)
                                rename.onCancel();
                            }}
                          />
                          <button
                            type="submit"
                            className="p-0.5 text-brand-600 hover:text-brand-800"
                            title="Save"
                            aria-label="Save"
                          >
                            <Check size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={rename.onCancel}
                            className="p-0.5 text-slate-400 hover:text-slate-600"
                            title="Cancel"
                            aria-label="Cancel"
                          >
                            <X size={13} />
                          </button>
                        </form>
                      ) : (
                        <div className="group">
                          {/* Width-bounded so a very long name without spaces
                              cannot stretch the table past the viewport and
                              push the action buttons out of reach. `truncate`
                              only clips when the box has a width limit. */}
                          <div className="inline-flex items-center gap-1 max-w-full sm:max-w-[22rem]">
                            {canOpenSample(s) ? (
                              <button
                                onClick={() => onOpen(s.id)}
                                className="text-sm font-medium text-slate-900 hover:text-brand-700 transition-colors truncate text-left"
                                title="Open in editor"
                              >
                                <span className="truncate">{s.name}</span>
                              </button>
                            ) : (
                              <span
                                className="text-sm font-medium text-slate-400 truncate text-left cursor-not-allowed"
                                title="You're not assigned to this sample"
                              >
                                {s.name}
                              </span>
                            )}
                            {/* Only managers may rename a sample (the
                                server enforces this), so nobody else sees
                                the button. */}
                            {canManageAssignments && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  rename.onStart(s.id, s.name);
                                }}
                                className="p-0.5 text-slate-300 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-brand-600 transition-all flex-shrink-0"
                                title="Rename"
                                aria-label="Rename"
                              >
                                <Pencil size={10} />
                              </button>
                            )}
                            {sentBack && (
                              <span
                                className="inline-flex items-center gap-0.5 flex-shrink-0 rounded-full bg-amber-50 border border-amber-300 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-800"
                                title={`${sentBackText(sentBack)}.`}
                              >
                                <Undo2 size={9} aria-hidden /> Sent back
                              </span>
                            )}
                          </div>
                          {/* Wraps between the items, never inside one, so
                              text such as "0m / logged" stays on one line. */}
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                            <span
                              className="mono whitespace-nowrap"
                              title={
                                s.keyframes?.clips
                                  ? [
                                      s.keyframes?.event,
                                      clipsSummary(s.keyframes?.clips ?? [], slices),
                                    ]
                                      .filter(Boolean)
                                      .join(': ')
                                  : s.keyframes?.event
                              }
                            >
                              {/* A sample of clips, also one at a reduced rate
                                  (its rate follows): how many clips. */}
                              {s.sample_type === 'clips' || s.keyframes?.clips
                                ? clipsCount(s.keyframes?.clips ?? [], slices)
                                : rangeText(s, slices)}
                            </span>
                            {s.sample_type === 'clips' && !slices && (s.keyframes?.fps ?? fps) && (
                              <>
                                <span className="text-slate-300">·</span>
                                <span className="mono whitespace-nowrap">
                                  {formatFps(s.keyframes?.fps ?? fps)} fps
                                </span>
                              </>
                            )}
                            {/* What a sampled sample kept: the target rate for
                                fps sampling, otherwise the frame count (random
                                or even sampling uses a percentage, not an fps).
                                The frame range above looks like a contiguous
                                span, so without this a sampled sample would
                                look like a full one. */}
                            {keptText(s, slices) != null && (
                              <>
                                <span className="text-slate-300">·</span>
                                <span className="mono whitespace-nowrap" title="Sampling rate">
                                  {keptText(s, slices)}
                                </span>
                              </>
                            )}
                            <span className="text-slate-300">·</span>
                            <span className="mono whitespace-nowrap">
                              {`${s.time_spent_seconds > 0 ? formatDurationShort(s.time_spent_seconds) : '0s'} logged`}
                            </span>
                            {(() => {
                              const annTotal = Object.values(s.annotation_counts ?? {}).reduce(
                                (a, b) => a + b,
                                0,
                              );
                              return annTotal > 0 ? (
                                <>
                                  <span className="text-slate-300">·</span>
                                  <span className="mono whitespace-nowrap">
                                    {formatNumber(annTotal)} ann.
                                  </span>
                                </>
                              ) : null;
                            })()}
                            {s.issue_count > 0 && (
                              <span className="inline-flex items-center whitespace-nowrap rounded-full bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-700">
                                {s.issue_count} issue{s.issue_count !== 1 ? 's' : ''}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </td>

                    {/* Created */}
                    <td className="px-3 py-2.5 text-[0.6875rem] text-slate-500 whitespace-nowrap">
                      {s.created_at ? formatDate(s.created_at) : ''}
                    </td>

                    {/* Annotators (multi) */}
                    <td className="px-3 py-2.5 align-top min-w-[8rem]">
                      <SampleAssigneeCell
                        members={members}
                        selectedIds={annotatorIdsOf(s)}
                        excludeIds={reviewerIdsOf(s)}
                        disabled={!canManageAssignments}
                        accent="annotator"
                        placeholder="+ annotator…"
                        // The server refuses annotator changes on a sample under
                        // review or approved. Reviewers can still be changed.
                        lockedReason={
                          s.status === 'review'
                            ? 'Annotators cannot be changed while the sample is under review.'
                            : s.status === 'approved'
                              ? 'Annotators cannot be changed once the sample is approved.'
                              : undefined
                        }
                        onChange={(ids) => onAssign(s.id, 'annotator', ids, annotatorIdsOf(s))}
                      />
                    </td>

                    {/* Reviewers (multi) */}
                    <td className="px-3 py-2.5 align-top min-w-[8rem]">
                      <SampleAssigneeCell
                        members={members}
                        selectedIds={reviewerIdsOf(s)}
                        excludeIds={annotatorIdsOf(s)}
                        disabled={!canManageAssignments}
                        accent="reviewer"
                        placeholder="+ reviewer…"
                        onChange={(ids) => onAssign(s.id, 'reviewer', ids, reviewerIdsOf(s))}
                      />
                    </td>

                    {/* Status badge */}
                    <td className="px-3 py-2.5">
                      {/* Each annotator marks their own part, and the sample
                          is complete once all of them have. An annotator who
                          has marked theirs sees that first; the line below
                          says how many have not yet. */}
                      {(() => {
                        const p = annotatorProgress(s, currentUserId);
                        const left = p.total - p.done;
                        const mine = s.status === 'in_progress' && p.mineDone;
                        return (
                          <>
                            {mine ? (
                              <span
                                className={`${STATUS.completed.badge} inline-flex items-center gap-1 text-[0.6875rem] whitespace-nowrap`}
                                title="You marked your part complete. The sample is complete once every annotator has."
                              >
                                <Check size={11} aria-hidden="true" /> Marked complete
                              </span>
                            ) : (
                              <span
                                className={`${STATUS[s.status].badge} text-[0.6875rem] whitespace-nowrap`}
                              >
                                {currentStep?.label ?? s.status}
                              </span>
                            )}
                            {s.status === 'in_progress' && p.total > 1 && left > 0 && (
                              <span className="block mt-0.5 text-[0.625rem] text-slate-500 whitespace-nowrap">
                                Waiting for {left} annotator{left === 1 ? '' : 's'}
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </td>

                    {/* Workflow action */}
                    <td className="px-3 py-2.5">
                      <div className="flex flex-col gap-0.5">
                        {statusActionsFor(s, currentUserId, canManageAssignments).map(
                          (action, i) => (
                            <button
                              key={`${action.status}-${action.label}`}
                              onClick={() => onStatus(s.id, action.status)}
                              disabled={statusPending || action.disabled}
                              title={action.title}
                              className={`${i === 0 ? 'text-[0.6875rem] font-medium' : 'text-[0.625rem]'} disabled:opacity-50 transition-colors text-left truncate ${action.style}`}
                            >
                              {action.label}
                            </button>
                          ),
                        )}
                      </div>
                    </td>

                    {/* Actions */}
                    <td className="px-3 py-2.5 text-right">
                      <div className="flex items-center gap-1 justify-end">
                        <button
                          onClick={() => onOpen(s.id)}
                          className="btn-primary gap-1.5 text-xs py-1 px-3"
                        >
                          <Pencil size={11} /> Annotate
                        </button>
                        {canManageAssignments && (
                          <button
                            onClick={() => onDelete(s.id)}
                            title="Delete sample"
                            aria-label="Delete sample"
                            className="p-1.5 text-slate-400 hover:text-red-500 transition-colors"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {pageCount > 1 && (
            <nav
              aria-label="Sample pages"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2 text-xs text-slate-500"
            >
              <span>
                {formatNumber(currentPage * SAMPLES_PAGE_SIZE + 1)} to{' '}
                {formatNumber(currentPage * SAMPLES_PAGE_SIZE + pageRows.length)} of{' '}
                {formatNumber(filteredSamples.length)} samples
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn-secondary text-xs py-1 px-2"
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                >
                  Previous
                </button>
                <span aria-live="polite">
                  Page {currentPage + 1} of {pageCount}
                </span>
                <button
                  type="button"
                  className="btn-secondary text-xs py-1 px-2"
                  disabled={currentPage >= pageCount - 1}
                  onClick={() => setPage(currentPage + 1)}
                >
                  Next
                </button>
              </div>
            </nav>
          )}
        </div>
      )}
    </>
  );
}
