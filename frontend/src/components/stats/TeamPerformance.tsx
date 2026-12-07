import { Fragment } from 'react';
import { Link } from 'react-router';
import { Users, ChevronUp, ChevronDown } from 'lucide-react';
import { STATUS, STATUS_ORDER } from '@/lib/status';
import { SectionHeader, PipelineBar, CanonicalStatusLegend } from '@/components/stats/primitives';
import { STATUS_COLORS, STATUS_CLS } from '@/components/stats/meta';
import { formatDurationShort, formatDurationDetailed } from '@/lib/time';
import type { MemberStat } from '@/lib/stats';
import { initials } from '@/lib/initials';

interface Props {
  memberStats: MemberStat[];
  expandedUsers: Set<string>;
  toggleUser: (id: string) => void;
  orgSlug: string | undefined;
  /** Set when the viewer may see only their own time: other members' time
   *  is then unknown here, not zero. */
  timeOnlyFor?: string;
}

/** Per-member table, each row with its own status bar, and the colours'
 *  legend above it (no chart: the rows' bars already show it). */
export default function TeamPerformance({
  memberStats,
  expandedUsers,
  toggleUser,
  orgSlug,
  timeOnlyFor,
}: Props) {
  if (memberStats.length === 0) return null;
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Team Performance"
        icon={Users}
        badge={`${memberStats.length} member${memberStats.length !== 1 ? 's' : ''}`}
      />
      <div className="page-section-body">
        {/* What the colours of each member's status bar stand for */}
        <CanonicalStatusLegend
          payload={STATUS_ORDER.map((k) => ({ value: STATUS[k].label, color: STATUS_COLORS[k] }))}
        />

        {/* Detail table */}
        <div className="overflow-x-auto mt-3 border-t border-slate-100">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-900 uppercase tracking-wider border-b border-slate-200">
                <th className="text-left py-2.5 px-3 font-semibold">Member</th>
                <th className="text-right py-2.5 px-3 font-semibold">As Annotator</th>
                <th className="text-right py-2.5 px-3 font-semibold">As Reviewer</th>
                <th className="text-left py-2.5 px-3 font-semibold w-44">Progress</th>
                <th className="text-right py-2.5 px-3 font-semibold">Time</th>
                <th className="text-right py-2.5 px-3 font-semibold">Avg / Sample</th>
                <th className="py-2.5 px-3 w-20"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {memberStats.map((u) => {
                const isOpen = expandedUsers.has(u.userId);
                // Average time per sample they annotate.
                const avgTime = u.annotated > 0 ? u.annotatedTime / u.annotated : 0;
                return (
                  <Fragment key={u.userId}>
                    <tr className="hover:bg-slate-50/50">
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-brand-50 flex items-center justify-center flex-shrink-0">
                            <span className="text-[0.625rem] font-bold text-brand-700">
                              {initials(u.name)}
                            </span>
                          </div>
                          <div className="min-w-0">
                            <p className="font-medium text-slate-900 truncate">{u.name}</p>
                            {u.email && u.email !== u.name && (
                              <p className="text-[0.625rem] text-slate-400 truncate">{u.email}</p>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700 font-medium">
                        {u.annotated || '–'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-purple-600">
                        {u.reviewed || '–'}
                      </td>
                      <td className="py-2.5 px-3">
                        <PipelineBar
                          counts={{
                            pending: u.pending,
                            in_progress: u.in_progress,
                            completed: u.completed,
                            review: u.review,
                            approved: u.approved,
                          }}
                          total={u.total}
                          height={7}
                        />
                      </td>
                      <td
                        className="py-2.5 px-3 text-right font-mono text-slate-700"
                        title={
                          timeOnlyFor && u.userId !== timeOnlyFor
                            ? "Only managers see other members' time"
                            : "This member's own logged time"
                        }
                      >
                        {timeOnlyFor && u.userId !== timeOnlyFor
                          ? '–'
                          : formatDurationShort(u.time)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-500">
                        {timeOnlyFor && u.userId !== timeOnlyFor
                          ? '–'
                          : formatDurationShort(avgTime)}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          onClick={() => toggleUser(u.userId)}
                          className="text-[0.625rem] text-brand-600 hover:text-brand-800 font-medium inline-flex items-center gap-0.5"
                        >
                          {isOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                          {isOpen ? 'Hide' : 'Details'}
                        </button>
                      </td>
                    </tr>
                    {isOpen &&
                      u.samples.map((s) => (
                        <tr key={`${u.userId}-${s.id}-${s.role}`} className="bg-slate-50/50">
                          <td className="py-1.5 px-3 pl-12">
                            <Link
                              to={`/editor/${s.id}`}
                              className="text-slate-700 hover:text-brand-700 transition-colors"
                            >
                              {s.name}
                            </Link>
                            <span className="text-slate-400 text-[0.625rem] ml-1.5">{s.role}</span>
                          </td>
                          <td className="py-1.5 px-3 text-right text-slate-400 font-mono">
                            <Link
                              to={`/org/${orgSlug}/ws/${s.workspaceId}/ds/${s.datasetId}`}
                              className="hover:text-brand-700 transition-colors"
                            >
                              {s.datasetName}
                            </Link>
                          </td>
                          <td className="py-1.5 px-3">
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded text-[0.625rem] font-medium border ${STATUS_CLS[s.status] ?? ''}`}
                            >
                              {STATUS[s.status].label}
                            </span>
                          </td>
                          <td />
                          <td className="py-1.5 px-3 text-right font-mono text-slate-500">
                            {formatDurationDetailed(s.userTimeSeconds)}
                          </td>
                          <td />
                          <td />
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
