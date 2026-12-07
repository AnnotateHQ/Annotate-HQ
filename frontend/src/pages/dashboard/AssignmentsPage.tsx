import { useEffect, useState, useMemo } from 'react';
import { formatDurationShort } from '@/lib/time';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  ClipboardList,
  AlertCircle,
  ExternalLink,
  Search,
  ChevronDown,
  ChevronRight,
  Layers,
  Database,
  Users,
  ArrowUpRight,
  Building2,
  Undo2,
} from 'lucide-react';
import { fetchMyEnrichedSamples } from '@/api/samples';
import { clipsSummary } from '@/lib/sampleClips';
import { fetchOrganizations } from '@/api/organizations';
import { useAuthStore } from '@/stores/authStore';
import WorkspaceKindBadge from '@/components/dashboard/WorkspaceKindBadge';
import type { WorkspaceKind } from '@/types';
import { ROLE_LABEL, ROLE_SHORT } from '@/lib/roles';
import { STATUS, STATUS_ORDER } from '@/lib/status';
import { sentBackNotice, sentBackText } from '@/lib/sentBack';
import type { EnrichedSample, Sample } from '@/types';
import { extractErrorMessage, isUnreachableError } from '@/lib/apiErrors';
import { localStore } from '@/lib/safeStorage';
import { formatNumber } from '@/lib/formatNumber';
import { rangeAndKept } from '@/lib/sampleRange';

type Filter = 'all' | Sample['status'];

interface OrgGroup {
  org_slug: string;
  org_name: string;
  workspaces: WorkspaceGroup[];
  totalSamples: number;
}

interface WorkspaceGroup {
  workspace_id: string;
  workspace_name: string;
  workspace_kind: WorkspaceKind;
  org_slug: string;
  datasets: DatasetGroup[];
  totalSamples: number;
  totalTime: number;
}

interface DatasetGroup {
  dataset_id: string;
  dataset_name: string;
  workspace_id: string;
  org_slug: string;
  samples: EnrichedSample[];
  totalTime: number;
}

type OpenGroups = { orgs: string[]; workspaces: string[]; datasets: string[] };

/** The storage key for the groups this person has opened. It is per person
 *  because a shared computer can have several users. Only ids are stored, and
 *  they grant no access. */
const openGroupsName = (userId: string | undefined) => `assignmentsOpen.${userId ?? ''}`;
/** The storage key earlier versions used, read as a fallback. */
const legacyOpenGroupsKey = (userId: string | undefined) =>
  `annotatehq-assignments-open:${userId ?? ''}`;

/** With this many samples or fewer in total, every group starts open. */
const FEW_SAMPLES = 3;

function readOpenGroups(userId: string | undefined): OpenGroups {
  try {
    const saved = localStore.get(openGroupsName(userId), legacyOpenGroupsKey(userId));
    const stored = JSON.parse(saved ?? 'null') as {
      orgs?: unknown;
      workspaces?: unknown;
      datasets?: unknown;
    } | null;
    const ids = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    return {
      orgs: ids(stored?.orgs),
      workspaces: ids(stored?.workspaces),
      datasets: ids(stored?.datasets),
    };
  } catch {
    return { orgs: [], workspaces: [], datasets: [] };
  }
}

export default function AssignmentsPage() {
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const currentUserId = useAuthStore((s) => s.user?.id);
  // Tracked as what is OPEN, not what is closed, so everything starts collapsed
  // and stays that way until asked for. Tracking the closed ones instead would
  // silently re-expand every group that appears later (a filter change, a slow
  // load), since a new id is never in the closed set.
  //
  // The open groups are remembered between visits, so the same groups do not
  // have to be opened again each time to reach the work.
  const [expandedOrgs, setExpandedOrgs] = useState<Set<string>>(
    () => new Set(readOpenGroups(currentUserId).orgs),
  );
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(
    () => new Set(readOpenGroups(currentUserId).workspaces),
  );
  const [expandedDatasets, setExpandedDatasets] = useState<Set<string>>(
    () => new Set(readOpenGroups(currentUserId).datasets),
  );
  // With only a few samples every group starts open. This set has the groups
  // closed since then.
  const [closedOfFew, setClosedOfFew] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    // If storage is unavailable nothing is saved, and the groups start
    // collapsed next time.
    localStore.set(
      openGroupsName(currentUserId),
      JSON.stringify({
        orgs: [...expandedOrgs],
        workspaces: [...expandedWorkspaces],
        datasets: [...expandedDatasets],
      }),
      legacyOpenGroupsKey(currentUserId),
    );
  }, [currentUserId, expandedOrgs, expandedWorkspaces, expandedDatasets]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['my-samples-enriched'],
    queryFn: fetchMyEnrichedSamples,
  });
  const samples = useMemo(() => data ?? [], [data]);
  // Nothing loaded at all. The counts and the empty state are then hidden,
  // since they would suggest there are no assignments (zeros everywhere while
  // the network is down).
  const failed = isError && !data;

  // Organization names (the enriched sample has only the slug), so each
  // workspace can show which organization it belongs to.
  const { data: orgs = [] } = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
  });
  const orgNameBySlug = useMemo(() => new Map(orgs.map((o) => [o.slug, o.name])), [orgs]);

  const counts = {
    all: samples.length,
    pending: samples.filter((s) => s.status === 'pending').length,
    in_progress: samples.filter((s) => s.status === 'in_progress').length,
    completed: samples.filter((s) => s.status === 'completed').length,
    review: samples.filter((s) => s.status === 'review').length,
    approved: samples.filter((s) => s.status === 'approved').length,
  };

  const filtered = useMemo(() => {
    return samples.filter((s) => {
      if (filter !== 'all' && s.status !== filter) return false;
      if (search) {
        const q = search.toLowerCase();
        if (
          !s.name.toLowerCase().includes(q) &&
          !s.dataset_name.toLowerCase().includes(q) &&
          !s.workspace_name.toLowerCase().includes(q)
        )
          return false;
      }
      return true;
    });
  }, [samples, filter, search]);

  // Group: organization → workspace → dataset → samples
  const orgGroups = useMemo<OrgGroup[]>(() => {
    const wsMap = new Map<string, WorkspaceGroup>();
    for (const s of filtered) {
      let ws = wsMap.get(s.workspace_id);
      if (!ws) {
        ws = {
          workspace_id: s.workspace_id,
          workspace_name: s.workspace_name || 'Unnamed Workspace',
          workspace_kind: s.workspace_kind ?? 'video',
          org_slug: s.organization_slug,
          datasets: [],
          totalSamples: 0,
          totalTime: 0,
        };
        wsMap.set(s.workspace_id, ws);
      }
      ws.totalSamples++;
      ws.totalTime += s.time_spent_seconds ?? 0;

      let ds = ws.datasets.find((d) => d.dataset_id === s.dataset_id);
      if (!ds) {
        ds = {
          dataset_id: s.dataset_id,
          dataset_name: s.dataset_name || 'Unnamed Dataset',
          workspace_id: s.workspace_id,
          org_slug: s.organization_slug,
          samples: [],
          totalTime: 0,
        };
        ws.datasets.push(ds);
      }
      ds.samples.push(s);
      ds.totalTime += s.time_spent_seconds ?? 0;
    }
    // Roll the workspaces up under their organization.
    const orgMap = new Map<string, OrgGroup>();
    for (const ws of wsMap.values()) {
      let og = orgMap.get(ws.org_slug);
      if (!og) {
        og = {
          org_slug: ws.org_slug,
          org_name: orgNameBySlug.get(ws.org_slug) ?? ws.org_slug,
          workspaces: [],
          totalSamples: 0,
        };
        orgMap.set(ws.org_slug, og);
      }
      og.workspaces.push(ws);
      og.totalSamples += ws.totalSamples;
    }
    for (const og of orgMap.values()) {
      og.workspaces.sort((a, b) => b.totalSamples - a.totalSamples);
    }
    return [...orgMap.values()].sort((a, b) => b.totalSamples - a.totalSamples);
  }, [filtered, orgNameBySlug]);

  // A few samples are shown at once, so that a single assigned sample is not
  // hidden under three closed levels. Their groups still close on a click, for
  // this visit only.
  const few = samples.length <= FEW_SAMPLES;
  const toggle =
    (set: React.Dispatch<React.SetStateAction<Set<string>>>) =>
    (id: string): void =>
      set((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });

  const toggleOrg = toggle(few ? setClosedOfFew : setExpandedOrgs);
  const toggleWorkspace = toggle(few ? setClosedOfFew : setExpandedWorkspaces);
  const toggleDataset = toggle(few ? setClosedOfFew : setExpandedDatasets);

  // A search is a request to see the matches, so it opens everything for as
  // long as it is active. Without this the box would look broken: the counts
  // would narrow while the samples stayed hidden inside groups the user would
  // have to guess at. Status filters do not do this: they are for browsing,
  // and browsing is what the collapsed default is for.
  const searching = search.trim() !== '';
  const isOpen = (expanded: Set<string>, id: string) =>
    searching || (few ? !closedOfFew.has(id) : expanded.has(id));

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <h2 className="section-heading text-base">My Assignments</h2>

      {/* Summary cards: as many to a row as the page has room for, each wide
          enough for its label. A fixed six per row would make "APPROVED"
          overflow its tile at 768 px with the sidebar open. */}
      {!failed && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-2">
          {[
            { key: 'all' as Filter, label: 'Total', cls: '' },
            ...STATUS_ORDER.map((k) => ({
              key: k,
              label: STATUS[k].label,
              cls: STATUS[k].text,
            })),
          ].map((c) => (
            <button
              key={c.key}
              onClick={() => setFilter(c.key)}
              aria-pressed={filter === c.key}
              className={`stat-card px-2 cursor-pointer transition-all ${
                filter === c.key ? 'ring-2 ring-brand-500 ring-offset-1' : 'hover:shadow-md'
              }`}
            >
              <div className={`stat-card-value text-xl ${c.cls}`}>{counts[c.key]}</div>
              <div className="stat-card-label">{c.label}</div>
            </button>
          ))}
        </div>
      )}

      {/* Filter pills + search */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap gap-1">
          {(['all', ...STATUS_ORDER] as Filter[]).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              aria-pressed={filter === f}
              className={`rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors ${
                filter === f
                  ? 'bg-brand-600 text-white'
                  : 'bg-white border border-slate-200 text-slate-500 hover:bg-slate-50'
              }`}
            >
              {f === 'all' ? 'All' : STATUS[f].label}
            </button>
          ))}
        </div>
        <div className="relative flex-1 min-w-[12rem] max-w-xs ml-auto">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            className="input pl-8 py-1"
            aria-label="Search samples, datasets, workspaces"
            placeholder="Search samples, datasets, workspaces…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Loading / Error */}
      {isLoading && <p className="text-sm text-slate-400">Loading…</p>}
      {isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
        >
          <AlertCircle size={15} className="flex-shrink-0" />
          <span className="min-w-0 flex-1">
            {isUnreachableError(error)
              ? data
                ? 'The server could not be reached, so this list may be out of date.'
                : 'The server could not be reached, so your assignments cannot be shown. Check your connection, then try again.'
              : `Your assignments could not be loaded: ${extractErrorMessage(error)}`}
          </span>
          <button className="btn-secondary text-xs" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      )}

      {/* Empty */}
      {!isLoading && !failed && filtered.length === 0 && (
        <div className="page-section">
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="w-16 h-16 rounded-2xl bg-slate-100 flex items-center justify-center mb-4">
              <ClipboardList size={28} className="text-slate-300" />
            </div>
            <p className="text-sm font-medium text-slate-500">
              {samples.length === 0 ? 'No assignments yet' : 'No matching assignments'}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              {samples.length === 0
                ? 'Samples assigned to you will appear here'
                : 'Adjust your search or filter'}
            </p>
          </div>
        </div>
      )}

      {/* ── Workspace → Dataset → Sample hierarchy ── */}
      {orgGroups.length > 0 && (
        <div className="space-y-3">
          {orgGroups.map((org) => {
            const orgExpanded = isOpen(expandedOrgs, org.org_slug);
            return (
              <div key={org.org_slug} className="page-section overflow-hidden">
                {/* Organization header. It is a button so that keyboard users
                    can open it too. */}
                <button
                  type="button"
                  aria-expanded={orgExpanded}
                  onClick={() => toggleOrg(org.org_slug)}
                  className="w-full px-4 py-3 flex items-center gap-3 hover:bg-slate-50 transition-colors text-left border-b border-slate-100 cursor-pointer"
                >
                  {orgExpanded ? (
                    <ChevronDown size={15} className="text-slate-400 flex-shrink-0" />
                  ) : (
                    <ChevronRight size={15} className="text-slate-400 flex-shrink-0" />
                  )}
                  <Building2 size={15} className="text-brand-600 flex-shrink-0" />
                  <span className="font-semibold text-slate-900 truncate">{org.org_name}</span>
                  <span className="text-[0.625rem] text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full">
                    {org.workspaces.length} workspace{org.workspaces.length !== 1 ? 's' : ''} ·{' '}
                    {formatNumber(org.totalSamples)} sample{org.totalSamples !== 1 ? 's' : ''}
                  </span>
                </button>
                {orgExpanded && (
                  <div>
                    {org.workspaces.map((ws) => {
                      const wsExpanded = isOpen(expandedWorkspaces, ws.workspace_id);
                      return (
                        <div
                          key={ws.workspace_id}
                          className="border-b border-slate-100 last:border-b-0"
                        >
                          {/* Workspace header: the toggle is a button, with the
                              Open link beside it (a link cannot sit inside one). */}
                          <div className="w-full px-4 py-3 flex items-center gap-3 hover:bg-slate-50 transition-colors border-b border-slate-100">
                            <button
                              type="button"
                              aria-expanded={wsExpanded}
                              onClick={() => toggleWorkspace(ws.workspace_id)}
                              // Wraps rather than squeezing the name when the row is narrow
                              // (768 px with the sidebar open).
                              className="flex flex-1 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-left cursor-pointer"
                            >
                              {wsExpanded ? (
                                <ChevronDown size={14} className="text-slate-400 flex-shrink-0" />
                              ) : (
                                <ChevronRight size={14} className="text-slate-400 flex-shrink-0" />
                              )}
                              <Layers size={14} className="text-brand-600 flex-shrink-0" />
                              <span className="font-semibold text-sm text-slate-900 truncate">
                                {ws.workspace_name}
                              </span>
                              <WorkspaceKindBadge kind={ws.workspace_kind} />
                              <span className="text-[0.625rem] text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full">
                                {formatNumber(ws.totalSamples)} sample
                                {ws.totalSamples !== 1 ? 's' : ''}
                              </span>
                              {/* Shown only when time has been logged, with a
                                  word saying what the number is, since no
                                  column heading names it. */}
                              {ws.totalTime > 0 && (
                                <span className="ml-auto text-xs font-mono text-slate-500 flex-shrink-0">
                                  {`${formatDurationShort(ws.totalTime)} logged`}
                                </span>
                              )}
                            </button>
                            <div className="flex items-center gap-3 flex-shrink-0">
                              <Link
                                to={`/org/${ws.org_slug}/ws/${ws.workspace_id}`}
                                className="flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 hover:bg-brand-50 rounded px-2 py-1 transition-colors"
                                title="Open workspace"
                              >
                                <ArrowUpRight size={13} /> Open
                              </Link>
                            </div>
                          </div>

                          {/* Datasets under workspace */}
                          {wsExpanded && (
                            <div className="divide-y divide-slate-50">
                              {ws.datasets.map((ds) => {
                                const dsExpanded = isOpen(expandedDatasets, ds.dataset_id);
                                return (
                                  <div key={ds.dataset_id}>
                                    {/* Dataset header: a button and a link, as above. */}
                                    <div className="w-full pl-10 pr-4 py-2.5 flex items-center gap-3 hover:bg-slate-50 transition-colors">
                                      <button
                                        type="button"
                                        aria-expanded={dsExpanded}
                                        onClick={() => toggleDataset(ds.dataset_id)}
                                        className="flex flex-1 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-left cursor-pointer"
                                      >
                                        {dsExpanded ? (
                                          <ChevronDown
                                            size={13}
                                            className="text-slate-400 flex-shrink-0"
                                          />
                                        ) : (
                                          <ChevronRight
                                            size={13}
                                            className="text-slate-400 flex-shrink-0"
                                          />
                                        )}
                                        <Database
                                          size={13}
                                          className="text-slate-400 flex-shrink-0"
                                        />
                                        <span className="font-medium text-sm text-slate-700 truncate">
                                          {ds.dataset_name}
                                        </span>
                                        <span className="text-[0.625rem] text-slate-400 bg-slate-50 px-1.5 py-0.5 rounded-full">
                                          {ds.samples.length}
                                        </span>
                                        {ds.totalTime > 0 && (
                                          <span className="ml-auto text-xs font-mono text-slate-400 flex-shrink-0">
                                            {`${formatDurationShort(ds.totalTime)} logged`}
                                          </span>
                                        )}
                                      </button>
                                      <div className="flex items-center gap-3 flex-shrink-0">
                                        <Link
                                          to={`/org/${ds.org_slug}/ws/${ds.workspace_id}/ds/${ds.dataset_id}`}
                                          className="flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 hover:bg-brand-50 rounded px-2 py-1 transition-colors"
                                          title="Open dataset"
                                        >
                                          <ArrowUpRight size={12} /> Open
                                        </Link>
                                      </div>
                                    </div>

                                    {/* Samples under dataset */}
                                    {dsExpanded && (
                                      <div className="divide-y divide-slate-50">
                                        {ds.samples.map((s) => {
                                          const cfg = STATUS[s.status];
                                          const others = (s.participants ?? []).filter(
                                            (p) => p.user_id !== currentUserId,
                                          );
                                          const annTotal = Object.values(
                                            s.annotation_counts ?? {},
                                          ).reduce((a, b) => a + b, 0);
                                          const sentBack = sentBackNotice(
                                            s,
                                            currentUserId,
                                            !!s.my_roles?.includes('annotator'),
                                          );
                                          // A CT scan's slices, counted from 1.
                                          const scan = ws.workspace_kind === 'ct';
                                          const frames =
                                            s.sample_type === 'clips'
                                              ? clipsSummary(s.keyframes?.clips ?? [], scan)
                                              : rangeAndKept(s, scan);
                                          return (
                                            <div
                                              key={s.id}
                                              className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-20 pr-4 py-2 hover:bg-slate-50/50 transition-colors"
                                            >
                                              {/* The name, then its supporting details in one
                                                  muted style, so that the frames, time, counts,
                                                  co-workers and issues do not compete with the
                                                  name for attention. Below 12rem of room the
                                                  columns go to a second line instead of
                                                  squeezing it. */}
                                              <div className="flex-1 min-w-[12rem]">
                                                <div className="flex items-center gap-1.5 min-w-0">
                                                  <span className="text-sm text-slate-900 truncate">
                                                    {s.name}
                                                  </span>
                                                  {/* Shown when a reviewer asked for
                                                      changes, the only reason a finished
                                                      sample comes back to this list. */}
                                                  {sentBack && (
                                                    <span
                                                      className="inline-flex items-center gap-0.5 flex-shrink-0 rounded-full bg-amber-50 border border-amber-300 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-800"
                                                      title={`${sentBackText(sentBack)}.`}
                                                    >
                                                      <Undo2 size={9} aria-hidden /> Sent back
                                                    </span>
                                                  )}
                                                </div>
                                                <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap mt-0.5 text-[0.6875rem] text-slate-500">
                                                  <span className="mono">{frames}</span>
                                                  {s.time_spent_seconds > 0 && (
                                                    <>
                                                      <span className="text-slate-300">
                                                        &middot;
                                                      </span>
                                                      <span className="mono">
                                                        {formatDurationShort(s.time_spent_seconds)}
                                                      </span>
                                                    </>
                                                  )}
                                                  {annTotal > 0 && (
                                                    <>
                                                      <span className="text-slate-300">
                                                        &middot;
                                                      </span>
                                                      <span className="mono">
                                                        {formatNumber(annTotal)} ann.
                                                      </span>
                                                    </>
                                                  )}
                                                  {others.length > 0 && (
                                                    <>
                                                      <span className="text-slate-300">
                                                        &middot;
                                                      </span>
                                                      <Users
                                                        size={11}
                                                        className="text-slate-400 flex-shrink-0"
                                                      />
                                                      <span className="truncate">
                                                        {others
                                                          .map(
                                                            (p) =>
                                                              p.full_name +
                                                              ' (' +
                                                              ROLE_SHORT[p.role] +
                                                              ')',
                                                          )
                                                          .join(', ')}
                                                      </span>
                                                    </>
                                                  )}
                                                  {/* Issues keep their colour: they are the one
                                                      thing here that asks for action. */}
                                                  {s.issue_count > 0 && (
                                                    <>
                                                      <span className="text-slate-300">
                                                        &middot;
                                                      </span>
                                                      <span className="inline-flex items-center gap-1 font-medium text-amber-700">
                                                        <AlertCircle size={11} />
                                                        {s.issue_count} issue
                                                        {s.issue_count !== 1 ? 's' : ''}
                                                      </span>
                                                    </>
                                                  )}
                                                </div>
                                              </div>

                                              {/* Fixed columns from here, so role and status line up
                                                  down the list and can be read in one vertical
                                                  sweep rather than hunted for in every row. */}
                                              <div className="ml-auto flex flex-shrink-0 items-center gap-3">
                                                <div className="flex-shrink-0 w-24 text-right">
                                                  {s.my_roles?.length ? (
                                                    <span className="text-[0.6875rem] font-medium text-slate-600">
                                                      {s.my_roles
                                                        .map((r) => ROLE_LABEL[r])
                                                        .join(' + ')}
                                                    </span>
                                                  ) : null}
                                                </div>
                                                <div className="flex-shrink-0 w-24 flex justify-end">
                                                  <span className={cfg.badge}>{cfg.label}</span>
                                                </div>
                                                <Link
                                                  to={'/editor/' + s.id}
                                                  className="btn-ghost gap-1 text-xs py-1 px-2 flex-shrink-0"
                                                  title="Open in editor"
                                                >
                                                  <ExternalLink size={12} />
                                                  Open
                                                </Link>
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
