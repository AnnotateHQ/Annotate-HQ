import { useState, useMemo, useCallback, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Clock,
  Users,
  Database,
  Film,
  Download,
  Loader2,
  BarChart3,
  CircleDashed,
  Hourglass,
} from 'lucide-react';
import { fetchWorkspaces } from '@/api/workspaces';
import { fetchOrganizationStatistics } from '@/api/samples';
import { downloadStatisticsExport } from '@/api/exports';
import { useToastStore } from '@/stores/toastStore';
import { getBulkAgreement, type AgreementResult } from '@/api/agreement';
import { computeMemberStats, stateDurationRows } from '@/lib/stats';
import { formatNumber } from '@/lib/formatNumber';
import InterRaterAgreement from '@/components/stats/InterRaterAgreement';
import { agreementHiddenCount } from '@/lib/agreementHidden';
import type { Sample, Dataset, OrganizationDetail } from '@/types';

import {
  STATUS_COLORS,
  STATUS_LABELS,
  ANNOTATION_TYPES,
  annotationLabels,
  type DsStats,
  type WsStats,
} from '@/components/stats/meta';
import { formatDurationShort, localDateStamp } from '@/lib/time';
import { fingerprint } from '@/lib/fingerprint';
import WorkspaceDetail from '@/components/stats/WorkspaceDetail';
import CurrentState from '@/components/stats/CurrentState';
import Tabs from '@/components/ui/Tabs';
import TeamPerformance from '@/components/stats/TeamPerformance';
import { useAuthStore } from '@/stores/authStore';
import { isManagerRole } from '@/lib/roles';
import StatusDistribution from '@/components/stats/StatusDistribution';
import AnnotationsByType from '@/components/stats/AnnotationsByType';
import TimePerDataset from '@/components/stats/TimePerDataset';
import PipelineProgress from '@/components/stats/PipelineProgress';
import AvgTimeInState from '@/components/stats/AvgTimeInState';
import { extractErrorMessage, isUnreachableError, httpStatus } from '@/lib/apiErrors';
import { saveBlob } from '@/lib/saveBlob';

interface Props {
  org: OrganizationDetail;
  orgSlug: string | undefined;
  /** Given, only this workspace's datasets are counted. */
  workspaceId?: string;
  /** Shown before the export button. */
  title?: ReactNode;
}

/** The two windows of the statistics: where each sample is now, and the figures. */
type Window = 'now' | 'overview';

const NO_WORK: never[] = [];
const NO_DATES: Record<string, string> = {};

/**
 * The statistics of an organization, or of one of its workspaces, in two windows. Overview:
 * progress, team performance, time tracking and agreement. Current state: who the samples wait
 * for, and every sample with its annotators, reviewers and status. With the ZIP export for
 * managers.
 */
export default function StatisticsView({ org, orgSlug, workspaceId, title }: Props) {
  const [expandedUsers, setExpandedUsers] = useState<Set<string>>(new Set());
  // One workspace's breakdown starts open: it is the only one.
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(
    () => new Set(workspaceId ? [workspaceId] : []),
  );
  const [expandedDatasets, setExpandedDatasets] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  // Where the work is now comes first: it is what a manager acts on.
  const [shown, setShown] = useState<Window>('now');
  const toast = useToastStore((s) => s.add);

  const {
    data: allWorkspaces = [],
    isLoading: wsLoading,
    error: workspacesError,
    isLoadingError: workspacesFailed,
    refetch: refetchWorkspaces,
  } = useQuery({
    queryKey: ['workspaces', org.id],
    queryFn: () => fetchWorkspaces(org.id),
  });
  const workspaces = useMemo(
    () => (workspaceId ? allWorkspaces.filter((w) => w.id === workspaceId) : allWorkspaces),
    [allWorkspaces, workspaceId],
  );
  const workspaceNames = useMemo(
    () => new Map(allWorkspaces.map((w) => [w.id, w.name])),
    [allWorkspaces],
  );

  // Everything the figures are computed from, for every dataset, in one
  // request. Fetching dataset by dataset (three requests each) would exceed
  // the per-person request limit with a few dozen datasets, and refused time
  // logs would show as "–" (nothing logged). The query is under the
  // 'all-samples' key, which changes to samples elsewhere refresh.
  const {
    data: stats,
    isLoading: statsLoading,
    error: statsError,
    isLoadingError: statsFailed,
    refetch: refetchStats,
  } = useQuery({
    // The organization is in both keys: the server counts a workspace only within the
    // organization it is asked for.
    queryKey: workspaceId
      ? ['all-samples', 'workspace', org.id, workspaceId]
      : ['all-samples', 'organization', org.id],
    queryFn: () => fetchOrganizationStatistics(org.id, workspaceId),
  });
  const datasets = useMemo(() => stats?.datasets ?? [], [stats]);
  const samples = useMemo(() => stats?.samples ?? [], [stats]);
  // Per-dataset average time in each status, aggregated server-side: the raw
  // transition log grows without bound, so it never leaves the server.
  const durationsByDataset = useMemo(
    () => new Map(Object.entries(stats?.status_durations ?? {})),
    [stats],
  );
  // Per-(user, sample) time so statistics credit each user their OWN logged time.
  const allTimeLogs = useMemo(() => stats?.time_logs ?? [], [stats]);

  // Inter-rater agreement. Every sample is sent; the server answers for those with two or
  // more raters whose layers the person may see. The query key uses a short fingerprint of
  // the ids rather than the ids themselves (up to 20,000), which would be hashed at each render.
  const sampleIds = useMemo(() => samples.map((s) => s.id), [samples]);
  const sampleIdsKey = useMemo(() => fingerprint(sampleIds), [sampleIds]);
  const {
    data: agreementData = {},
    isError: agreementErrored,
    dataUpdatedAt: agreementLoadedAt,
  } = useQuery<Record<string, AgreementResult>>({
    queryKey: ['bulk-agreement', org.id, sampleIds.length, sampleIdsKey],
    queryFn: () => getBulkAgreement(sampleIds),
    enabled: samples.length > 0,
    staleTime: 60_000,
    // A timed-out computation is still running on the server, and a refusal
    // for too many requests (429) lasts a minute. Retrying at once would start
    // a second computation or extend the refusal, so neither is retried. Other
    // errors are retried up to twice.
    retry: (failures, err) => {
      const timedOut = (err as { code?: string } | null)?.code === 'ECONNABORTED';
      return failures < 2 && !timedOut && httpStatus(err) !== 429;
    },
  });

  // The data behind the figures failed on its first load. Every figure would
  // then show zero ("No annotation data yet"), so the failure is shown
  // instead. A failed refresh keeps the figures already shown.
  const loadError = (workspacesFailed && workspacesError) || (statsFailed && statsError) || null;
  // The page also waits for the workspaces, so it does not show "0 datasets,
  // 0 samples, No annotation data yet" while they load.
  const isLoading = wsLoading || statsLoading || !!loadError;
  // Memoized: both feed later useMemos, so a fresh identity every render would
  // silently disable that memoization.
  const members = useMemo(() => org.members, [org.members]);
  const datasetMap = useMemo(() => {
    const m = new Map<string, Dataset>();
    for (const d of datasets) m.set(d.id, d);
    return m;
  }, [datasets]);

  // ── Computed stats ──
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      review: 0,
      approved: 0,
    };
    for (const s of samples) counts[s.status] = (counts[s.status] ?? 0) + 1;
    return counts;
  }, [samples]);
  const totalSamples = samples.length;
  // "Not completed" = samples whose annotation work isn't finished yet.
  const notCompleted = (statusCounts.pending ?? 0) + (statusCounts.in_progress ?? 0);

  // Aggregate annotation counts across all samples
  const totalAnnotationCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of samples) {
      if (!s.annotation_counts) continue;
      for (const [t, c] of Object.entries(s.annotation_counts)) {
        counts[t] = (counts[t] ?? 0) + c;
      }
    }
    return counts;
  }, [samples]);
  const totalAnnotations = Object.values(totalAnnotationCounts).reduce((a, b) => a + b, 0);

  // Per-member breakdown (see lib/stats.computeMemberStats).
  const timeByUserSample = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of allTimeLogs) m.set(`${t.user_id}:${t.sample_id}`, t.seconds);
    return m;
  }, [allTimeLogs]);
  const memberStats = useMemo(
    () => computeMemberStats(samples, members, datasetMap, timeByUserSample),
    [samples, members, datasetMap, timeByUserSample],
  );
  // Only people who manage the datasets receive their colleagues' time. Anyone
  // else receives only their own rows, so the others' time would show as 0. It
  // is shown as unknown instead, unless rows for other people did come back.
  const currentUser = useAuthStore((s) => s.user);
  const myOrgRole = members.find((m) => m.user_id === currentUser?.id)?.role;
  const agreementHidden = useMemo(
    () => agreementHiddenCount(samples, currentUser?.id),
    [samples, currentUser?.id],
  );
  const seesTeamTime =
    !!currentUser?.is_superuser ||
    isManagerRole(myOrgRole) ||
    allTimeLogs.some((t) => t.user_id !== currentUser?.id);
  const viewerId = currentUser?.id;
  const viewer = useMemo(
    () => (viewerId ? { id: viewerId, seesTeam: seesTeamTime } : undefined),
    [viewerId, seesTeamTime],
  );

  // A sample's time. For someone who sees the team's time, it is the sum of
  // the same logged rows the members' table adds up. (The sample's own figure
  // can be lower: a sample a manager annotates blind comes back with only
  // their own time, so totals built from it would be less than the members'
  // sum.) For anyone else, it is the sample's own figure.
  const timeBySample = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of allTimeLogs) m.set(t.sample_id, (m.get(t.sample_id) ?? 0) + t.seconds);
    return m;
  }, [allTimeLogs]);
  const sampleTime = useCallback(
    (s: Sample) => (seesTeamTime ? (timeBySample.get(s.id) ?? 0) : (s.time_spent_seconds ?? 0)),
    [seesTeamTime, timeBySample],
  );
  const totalTime = samples.reduce((a, s) => a + sampleTime(s), 0);
  const canExport = !!currentUser?.is_superuser || isManagerRole(org.my_role);

  // Per-workspace → dataset breakdown
  const workspaceStats = useMemo<WsStats[]>(() => {
    const results: WsStats[] = [];
    for (const ws of workspaces) {
      const wsDsets = datasets.filter((d) => d.workspace_id === ws.id);
      const dsStats: DsStats[] = [];
      let wsSamples = 0;
      let wsApproved = 0;
      let wsTime = 0;
      for (const ds of wsDsets) {
        const dsSamples = samples.filter((s) => s.dataset_id === ds.id);
        if (dsSamples.length === 0) continue;
        const approved = dsSamples.filter((s) => s.status === 'approved').length;
        const pending = dsSamples.filter((s) => s.status === 'pending').length;
        const in_progress = dsSamples.filter((s) => s.status === 'in_progress').length;
        const completed = dsSamples.filter((s) => s.status === 'completed').length;
        const review = dsSamples.filter((s) => s.status === 'review').length;
        const time = dsSamples.reduce((a, s) => a + sampleTime(s), 0);
        dsStats.push({
          dataset: ds,
          samples: dsSamples,
          approved,
          pending,
          in_progress,
          completed,
          review,
          pct: Math.round((approved / dsSamples.length) * 100),
          time,
        });
        wsSamples += dsSamples.length;
        wsApproved += approved;
        wsTime += time;
      }
      if (dsStats.length === 0) continue;
      results.push({
        workspace: ws,
        datasets: dsStats.sort((a, b) => b.samples.length - a.samples.length),
        totalSamples: wsSamples,
        approvedSamples: wsApproved,
        totalTime: wsTime,
      });
    }
    return results.sort((a, b) => b.totalSamples - a.totalSamples);
  }, [workspaces, datasets, samples, sampleTime]);

  // Exhaustive statistics export: a server-built ZIP of CSV tables (samples,
  // per-user-per-sample time, members, per-frame agreement, status history).
  const handleExport = async () => {
    setExporting(true);
    try {
      const blob = await downloadStatisticsExport(org.id, workspaceId);
      const named = workspaceId ? (workspaces[0]?.name ?? 'workspace') : org.name;
      saveBlob(blob, `${named}_statistics_${localDateStamp()}.zip`);
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Export failed'), { cause: err });
    } finally {
      setExporting(false);
    }
  };

  const toggleUser = (id: string) =>
    setExpandedUsers((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleWorkspace = (id: string) =>
    setExpandedWorkspaces((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleDataset = (id: string) =>
    setExpandedDatasets((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  // ── Chart data ──

  // Status pie chart data
  const statusPieData = useMemo(
    () =>
      (Object.keys(STATUS_COLORS) as Sample['status'][])
        .map((s) => ({
          name: STATUS_LABELS[s],
          value: statusCounts[s] ?? 0,
          color: STATUS_COLORS[s],
        }))
        .filter((d) => d.value > 0),
    [statusCounts],
  );

  // Annotation bar chart data. Tags are events on videos and slice marks on CT scans: named
  // after the datasets the counted samples are in (an annotator's samples may all be videos
  // in an organization that also has scans).
  const typeLabels = useMemo(
    () =>
      annotationLabels(
        new Set(samples.map((s) => datasetMap.get(s.dataset_id)?.media_kind ?? 'video')),
      ),
    [samples, datasetMap],
  );
  const annotationBarData = useMemo(
    () =>
      ANNOTATION_TYPES.filter((t) => (totalAnnotationCounts[t] ?? 0) > 0).map((t) => ({
        name: typeLabels[t] ?? t,
        count: totalAnnotationCounts[t] ?? 0,
      })),
    [totalAnnotationCounts, typeLabels],
  );

  // Time per dataset bar chart
  const timePerDatasetData = useMemo(() => {
    const arr: { name: string; minutes: number }[] = [];
    for (const ds of datasets) {
      const dsSamples = samples.filter((s) => s.dataset_id === ds.id);
      const t = dsSamples.reduce((a, s) => a + sampleTime(s), 0);
      if (t > 0)
        arr.push({
          name: ds.name.length > 20 ? ds.name.slice(0, 18) + '…' : ds.name,
          minutes: Math.round(t / 60),
        });
    }
    return arr.sort((a, b) => b.minutes - a.minutes).slice(0, 15);
  }, [datasets, samples, sampleTime]);

  // Pipeline progress per dataset (all statuses as percentages)
  const progressPerDatasetData = useMemo(() => {
    const arr: {
      name: string;
      pending: number;
      in_progress: number;
      completed: number;
      review: number;
      approved: number;
      total: number;
      approvedPct: number;
    }[] = [];
    for (const ds of datasets) {
      const dsSamples = samples.filter((s) => s.dataset_id === ds.id);
      if (dsSamples.length === 0) continue;
      const row = {
        name: ds.name.length > 20 ? ds.name.slice(0, 18) + '…' : ds.name,
        pending: 0,
        in_progress: 0,
        completed: 0,
        review: 0,
        approved: 0,
        total: dsSamples.length,
        approvedPct: 0,
      };
      for (const s of dsSamples) row[s.status]++;
      row.approvedPct = Math.round((row.approved / row.total) * 100);
      arr.push(row);
    }
    return arr.sort((a, b) => b.approvedPct - a.approvedPct).slice(0, 15);
  }, [datasets, samples]);

  // Presentational rows for the avg-time-in-state chart (server-aggregated).
  const stateDurationData = useMemo(
    () => stateDurationRows(datasets, durationsByDataset),
    [datasets, durationsByDataset],
  );

  const showViews = !isLoading && totalSamples > 0;
  return (
    <div className="space-y-5">
      {title && <div className="min-w-0">{title}</div>}

      {/* The two views, with the export on the same line. */}
      {(showViews || canExport) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {showViews ? (
            <Tabs
              label="Statistics"
              variant="pills"
              value={shown}
              onChange={setShown}
              tabs={[
                { key: 'now', label: 'Current state', icon: Hourglass },
                { key: 'overview', label: 'Overview', icon: BarChart3 },
              ]}
            />
          ) : (
            <span />
          )}
          {/* The server gives the ZIP to managers only, since it has everyone's time. */}
          {canExport && (
            <button
              onClick={() => void handleExport()}
              // Enabled when the figures could not be shown, too many samples for example: the
              // export has them all.
              disabled={exporting || (!!stats && samples.length === 0)}
              className="btn-secondary gap-1.5 text-xs disabled:opacity-50"
              title="Download all statistics as a ZIP of CSV tables (samples, per-user time, members, agreement, status history)"
            >
              {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
              Export all (ZIP)
            </button>
          )}
        </div>
      )}

      {loadError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
        >
          <span className="min-w-0 flex-1">
            {isUnreachableError(loadError)
              ? 'The server could not be reached, so the statistics cannot be shown. Check your connection, then try again.'
              : `The statistics could not be loaded: ${extractErrorMessage(loadError)}`}
          </span>
          <button
            className="btn-secondary text-xs"
            onClick={() => {
              if (workspacesFailed) void refetchWorkspaces();
              if (statsFailed) void refetchStats();
            }}
          >
            Try again
          </button>
        </div>
      ) : (
        isLoading && (
          <div className="flex items-center justify-center py-16">
            <Loader2 size={20} className="animate-spin text-slate-400" />
          </div>
        )
      )}

      {shown === 'now' && !isLoading && totalSamples > 0 && (
        <>
          <CurrentState
            samples={samples}
            datasetMap={datasetMap}
            workspaceNames={workspaceId ? undefined : workspaceNames}
            members={members}
            timeLogs={allTimeLogs}
            work={stats?.work ?? NO_WORK}
            statusSince={stats?.status_since ?? NO_DATES}
            viewer={viewer}
          />
          <WorkspaceDetail
            workspaceStats={workspaceStats}
            members={members}
            orgSlug={orgSlug}
            expandedWorkspaces={expandedWorkspaces}
            expandedDatasets={expandedDatasets}
            toggleWorkspace={toggleWorkspace}
            toggleDataset={toggleDataset}
            inWorkspace={!!workspaceId}
          />
        </>
      )}

      {(shown === 'overview' || totalSamples === 0) && (
        <>
          {/* ── Summary KPI cards ── */}
          {!isLoading && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {[
                { icon: Database, label: 'Datasets', val: formatNumber(datasets.length) },
                { icon: Film, label: 'Samples', val: formatNumber(totalSamples) },
                { icon: Clock, label: 'Total Time', val: formatDurationShort(totalTime) },
                {
                  icon: Users,
                  label: 'Annotators',
                  val: formatNumber(memberStats.filter((u) => u.annotated > 0).length),
                },
                {
                  icon: Users,
                  label: 'Reviewers',
                  val: formatNumber(memberStats.filter((u) => u.reviewed > 0).length),
                },
                { icon: CircleDashed, label: 'Not Completed', val: formatNumber(notCompleted) },
              ].map((c) => (
                <div key={c.label} className="stat-card">
                  <c.icon size={14} className="mx-auto text-slate-400 mb-1" />
                  <div className="stat-card-value text-xl">{c.val}</div>
                  <div className="stat-card-label">{c.label}</div>
                </div>
              ))}
            </div>
          )}

          {/* ROW: Status Distribution + Annotations by Type */}
          {!isLoading && totalSamples > 0 && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <StatusDistribution
                statusPieData={statusPieData}
                statusCounts={statusCounts}
                totalSamples={totalSamples}
              />
              <AnnotationsByType
                annotationBarData={annotationBarData}
                totalAnnotationCounts={totalAnnotationCounts}
                totalAnnotations={totalAnnotations}
                labels={typeLabels}
              />
            </div>
          )}

          {/* ROW: Time per Dataset + Samples state within datasets */}
          {!isLoading && totalSamples > 0 && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <TimePerDataset timePerDatasetData={timePerDatasetData} totalTime={totalTime} />
              <PipelineProgress progressPerDatasetData={progressPerDatasetData} />
            </div>
          )}

          {/* ════════════════════════════════════════════════════════════
           Team Performance: legend + detail table
         ════════════════════════════════════════════════════════════ */}
          {!isLoading && (
            <TeamPerformance
              memberStats={memberStats}
              expandedUsers={expandedUsers}
              toggleUser={toggleUser}
              orgSlug={orgSlug}
              timeOnlyFor={seesTeamTime ? undefined : currentUser?.id}
            />
          )}

          {/* Avg. Time in Each State */}
          {!isLoading && <AvgTimeInState stateDurationData={stateDurationData} />}

          {/* ════════════════════════════════════════════════════════════
           Inter-Rater Agreement
         ════════════════════════════════════════════════════════════ */}
          {/* Shown only when nothing has loaded. A later refresh that fails (a
          refusal for too many requests, a timeout) keeps the figures already
          shown. */}
          {agreementErrored && agreementLoadedAt === 0 ? (
            // A message, rather than the section silently missing.
            <p className="text-sm text-slate-500">
              Inter-rater agreement could not be loaded just now. Reload the page in a minute to try
              again.
            </p>
          ) : (
            <InterRaterAgreement
              agreementData={agreementData}
              samples={samples}
              datasetMap={datasetMap}
              hiddenCount={agreementHidden}
            />
          )}
        </>
      )}

      {/* Empty state */}
      {!isLoading && totalSamples === 0 && (
        <div className="page-section">
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="w-16 h-16 rounded-2xl bg-slate-100 flex items-center justify-center mb-4">
              <BarChart3 size={28} className="text-slate-300" />
            </div>
            <p className="text-sm font-medium text-slate-500">No annotation data yet</p>
          </div>
        </div>
      )}
    </div>
  );
}
