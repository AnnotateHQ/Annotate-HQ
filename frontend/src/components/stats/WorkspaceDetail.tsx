import { Link } from 'react-router';
import { Layers, Database, ChevronDown, ChevronRight, ArrowUpRight, Check } from 'lucide-react';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { doneAnnotatorIds, waitingFor } from '@/lib/waitingFor';
import { PipelineBar } from '@/components/stats/primitives';
import {
  STATUS_CLS,
  STATUS_LABELS,
  ANNOTATION_TYPES,
  annotationLabels,
  type WsStats,
} from '@/components/stats/meta';
import { formatDurationDetailed } from '@/lib/time';
import { namingFor } from '@/lib/frameNaming';
import { kindOf } from '@/lib/workspaceKind';
import type { OrganizationMember } from '@/types';
import { formatNumber } from '@/lib/formatNumber';
import { coversWhole, keptText, wholeName } from '@/lib/sampleRange';

interface Props {
  workspaceStats: WsStats[];
  members: OrganizationMember[];
  orgSlug: string | undefined;
  expandedWorkspaces: Set<string>;
  expandedDatasets: Set<string>;
  toggleWorkspace: (id: string) => void;
  toggleDataset: (id: string) => void;
  /** Inside one workspace the breakdown starts at its datasets, and is titled so. */
  inWorkspace?: boolean;
}

/** Expandable workspace -> dataset -> sample breakdown. Each sample shows which
 *  annotators marked their part complete, and who it waits for. */
export default function WorkspaceDetail({
  workspaceStats,
  members,
  orgSlug,
  expandedWorkspaces,
  expandedDatasets,
  toggleWorkspace,
  toggleDataset,
  inWorkspace = false,
}: Props) {
  if (workspaceStats.length === 0) return null;
  return (
    <div className="page-section overflow-hidden">
      <div className="page-section-header band">
        <h3 className="section-heading flex items-center gap-2">
          <Layers size={14} /> {inWorkspace ? 'Dataset Detail' : 'Workspace / Dataset Detail'}
        </h3>
      </div>
      <div className="divide-y divide-slate-100">
        {workspaceStats.map((ws) => {
          const wsOpen = expandedWorkspaces.has(ws.workspace.id);
          // A CT scans workspace's samples run over slices, numbered from 1.
          const naming = namingFor(kindOf(ws.workspace));
          // A scan's events are slice marks.
          const typeNames = annotationLabels(new Set([kindOf(ws.workspace)]));
          const wsCounts = ws.datasets.reduce(
            (acc, ds) => ({
              pending: acc.pending + ds.pending,
              in_progress: acc.in_progress + ds.in_progress,
              completed: acc.completed + ds.completed,
              review: acc.review + ds.review,
              approved: acc.approved + ds.approved,
            }),
            { pending: 0, in_progress: 0, completed: 0, review: 0, approved: 0 },
          );
          return (
            <div key={ws.workspace.id}>
              <div
                onClick={() => toggleWorkspace(ws.workspace.id)}
                className="w-full px-5 py-3 flex items-center gap-3 hover:bg-slate-50 transition-colors text-left cursor-pointer"
              >
                {wsOpen ? (
                  <ChevronDown size={15} className="text-slate-400 flex-shrink-0" />
                ) : (
                  <ChevronRight size={15} className="text-slate-400 flex-shrink-0" />
                )}
                <Layers size={15} className="text-brand-600 flex-shrink-0" />
                <span className="min-w-0 truncate font-semibold text-slate-900">
                  {ws.workspace.name}
                </span>
                <span className="text-[0.625rem] text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full flex-shrink-0">
                  {ws.datasets.length} dataset{ws.datasets.length !== 1 ? 's' : ''} ·{' '}
                  {formatNumber(ws.totalSamples)} sample{ws.totalSamples !== 1 ? 's' : ''}
                </span>
                {/* The bars show from 1024 px: narrower, they would push the
                    Open link out of the card. */}
                <div className="flex items-center gap-3 ml-auto flex-shrink-0">
                  <div className="w-28 hidden lg:block">
                    <PipelineBar counts={wsCounts} total={ws.totalSamples} height={6} />
                  </div>
                  <Link
                    to={`/org/${orgSlug}/ws/${ws.workspace.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 hover:bg-brand-50 rounded px-2 py-1 transition-colors"
                    title="Open workspace"
                  >
                    <ArrowUpRight size={13} /> Open
                  </Link>
                </div>
              </div>

              {wsOpen && (
                <div className="divide-y divide-slate-50 border-t border-slate-100">
                  {ws.datasets.map((ds) => {
                    const dsOpen = expandedDatasets.has(ds.dataset.id);
                    return (
                      <div key={ds.dataset.id}>
                        <div
                          onClick={() => toggleDataset(ds.dataset.id)}
                          className="w-full pl-12 pr-5 py-2.5 flex items-center justify-between hover:bg-slate-50 transition-colors text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            {dsOpen ? (
                              <ChevronDown size={13} className="text-slate-400 flex-shrink-0" />
                            ) : (
                              <ChevronRight size={13} className="text-slate-400 flex-shrink-0" />
                            )}
                            <Database size={13} className="text-slate-400 flex-shrink-0" />
                            <span className="font-medium text-slate-700 truncate">
                              {ds.dataset.name}
                            </span>
                            <span className="text-[0.625rem] text-slate-400 bg-slate-50 px-1.5 py-0.5 rounded-full flex-shrink-0">
                              {formatNumber(ds.samples.length)} sample
                              {ds.samples.length !== 1 ? 's' : ''}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 flex-shrink-0">
                            <div className="w-24 hidden lg:block">
                              <PipelineBar counts={ds} total={ds.samples.length} height={6} />
                            </div>
                            <Link
                              to={`/org/${orgSlug}/ws/${ws.workspace.id}/ds/${ds.dataset.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 hover:bg-brand-50 rounded px-2 py-1 transition-colors"
                              title="Open dataset"
                            >
                              <ArrowUpRight size={12} /> Open
                            </Link>
                          </div>
                        </div>

                        {dsOpen && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead className="band border-y border-slate-200">
                                <tr>
                                  <th className="px-5 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Sample
                                  </th>
                                  <th className="px-5 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Annotators
                                  </th>
                                  <th className="px-5 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Reviewers
                                  </th>
                                  <th className="px-5 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Status
                                  </th>
                                  <th className="px-5 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Waiting for
                                  </th>
                                  <th className="px-5 py-2 text-right text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Time
                                  </th>
                                  <th className="px-5 py-2 text-right text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Annotations
                                  </th>
                                  <th className="px-5 py-2 text-right text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    Issues
                                  </th>
                                  <th className="px-5 py-2 text-right text-xs font-semibold text-slate-900 uppercase tracking-wider">
                                    {naming.Words}
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200">
                                {ds.samples.map((s) => {
                                  const nameOf = (uid: string) => {
                                    const m = members.find((x) => x.user_id === uid);
                                    return m?.full_name ?? m?.email ?? uid.slice(0, 8);
                                  };
                                  const done = doneAnnotatorIds(s);
                                  const annotators = annotatorIdsOf(s);
                                  const reviewers = reviewerIdsOf(s).map(nameOf);
                                  const waiting = waitingFor(s);
                                  return (
                                    <tr key={s.id} className="hover:bg-slate-50/50">
                                      <td className="px-5 py-2 font-medium text-slate-900">
                                        <Link
                                          to={`/editor/${s.id}`}
                                          className="hover:text-brand-700 transition-colors"
                                        >
                                          {s.name}
                                        </Link>
                                      </td>
                                      <td className="px-5 py-2 text-slate-500">
                                        {annotators.length
                                          ? annotators.map((id, i) => (
                                              <span key={id} className="whitespace-nowrap">
                                                {i > 0 && ', '}
                                                {nameOf(id)}
                                                {done.has(id) && (
                                                  <span
                                                    title="Marked their part complete"
                                                    aria-label="marked their part complete"
                                                    role="img"
                                                  >
                                                    <Check
                                                      size={12}
                                                      className="ml-0.5 inline text-emerald-600"
                                                      aria-hidden="true"
                                                    />
                                                  </span>
                                                )}
                                              </span>
                                            ))
                                          : '–'}
                                      </td>
                                      <td className="px-5 py-2 text-slate-500">
                                        {reviewers.length ? reviewers.join(', ') : '–'}
                                      </td>
                                      <td className="px-5 py-2">
                                        <span
                                          className={`inline-block px-2 py-0.5 rounded text-xs font-medium border ${STATUS_CLS[s.status] ?? 'bg-slate-50 text-slate-600 border-slate-200'}`}
                                        >
                                          {STATUS_LABELS[s.status]}
                                        </span>
                                      </td>
                                      <td className="px-5 py-2 text-slate-700">
                                        {!waiting ? (
                                          <span className="text-xs text-slate-300">–</span>
                                        ) : waiting.ids.length ? (
                                          waiting.ids.map(nameOf).join(', ')
                                        ) : (
                                          <span className="italic text-slate-400">
                                            {waiting.role === 'annotator'
                                              ? 'No annotator'
                                              : 'No reviewer'}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-5 py-2 text-right font-mono text-xs text-slate-600">
                                        {formatDurationDetailed(s.time_spent_seconds)}
                                      </td>
                                      <td className="px-5 py-2 text-right text-xs text-slate-500">
                                        {(() => {
                                          const ac = s.annotation_counts ?? {};
                                          const total = Object.values(ac).reduce(
                                            (a, b) => a + b,
                                            0,
                                          );
                                          if (total === 0) return '–';
                                          const parts = ANNOTATION_TYPES.filter((t) => ac[t]).map(
                                            (t) => `${ac[t]} ${typeNames[t] ?? t}`,
                                          );
                                          return (
                                            <div className="flex flex-col items-end leading-tight">
                                              <span className="font-mono text-slate-700">
                                                {total}
                                              </span>
                                              <span className="text-[0.625rem] text-slate-400">
                                                {parts.join(' · ')}
                                              </span>
                                            </div>
                                          );
                                        })()}
                                      </td>
                                      <td className="px-5 py-2 text-right">
                                        {s.issue_count > 0 ? (
                                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[0.6875rem] font-medium text-amber-700">
                                            {s.issue_count}
                                          </span>
                                        ) : (
                                          <span className="text-xs text-slate-300">–</span>
                                        )}
                                      </td>
                                      <td className="px-5 py-2 text-right font-mono text-xs text-slate-500">
                                        {coversWhole(s) ? (
                                          wholeName(naming.thing === 'scan')
                                        ) : (
                                          <>
                                            {naming.show(s.start_frame)}–
                                            {s.end_frame != null ? naming.show(s.end_frame) : 'end'}
                                          </>
                                        )}
                                        {keptText(s, naming.thing === 'scan') &&
                                          ` · ${keptText(s, naming.thing === 'scan')}`}
                                      </td>
                                    </tr>
                                  );
                                })}
                                <tr className="band font-medium">
                                  <td className="px-5 py-2 text-slate-700" colSpan={5}>
                                    Dataset Total
                                  </td>
                                  <td className="px-5 py-2 text-right font-mono text-xs text-slate-900">
                                    {formatDurationDetailed(ds.time)}
                                  </td>
                                  <td className="px-5 py-2 text-right font-mono text-xs text-slate-900">
                                    {ds.samples.reduce(
                                      (a, s) =>
                                        a +
                                        Object.values(s.annotation_counts ?? {}).reduce(
                                          (x, y) => x + y,
                                          0,
                                        ),
                                      0,
                                    ) || '–'}
                                  </td>
                                  <td className="px-5 py-2 text-right font-mono text-xs text-slate-900">
                                    {ds.samples.reduce((a, s) => a + (s.issue_count ?? 0), 0) ||
                                      '–'}
                                  </td>
                                  <td className="px-5 py-2" />
                                </tr>
                              </tbody>
                            </table>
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
    </div>
  );
}
