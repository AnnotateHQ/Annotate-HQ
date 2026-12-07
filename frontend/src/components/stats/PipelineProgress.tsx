import { Database } from 'lucide-react';
import { SectionHeader, PipelineBar } from '@/components/stats/primitives';
import { STATUS_ORDER } from '@/lib/status';
import { STATUS_COLORS, STATUS_LABELS } from '@/components/stats/meta';
import { formatNumber } from '@/lib/formatNumber';

interface Props {
  progressPerDatasetData: {
    name: string;
    pending: number;
    in_progress: number;
    completed: number;
    review: number;
    approved: number;
    total: number;
    approvedPct: number;
  }[];
}

/** "Samples state within datasets": per dataset, how many samples are in each status, with a legend. */
export default function PipelineProgress({ progressPerDatasetData }: Props) {
  if (progressPerDatasetData.length === 0) return null;
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader title="Samples state within datasets" icon={Database} />
      <div className="page-section-body">
        <div className="space-y-3">
          {progressPerDatasetData.map((d) => (
            <div key={d.name}>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-medium text-slate-700 truncate max-w-[65%]">
                  {d.name}
                </span>
                <span className="text-[0.625rem] text-slate-400 font-mono ml-2 flex-shrink-0">
                  {formatNumber(d.total)} sample{d.total !== 1 ? 's' : ''}
                </span>
              </div>
              <PipelineBar counts={d} total={d.total} height={10} />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 mt-4 pt-3 border-t border-slate-100">
          {STATUS_ORDER.map((s) => (
            <div key={s} className="flex items-center gap-1.5 text-[0.6875rem] text-slate-500">
              <div
                className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
                style={{ backgroundColor: STATUS_COLORS[s] }}
              />
              {STATUS_LABELS[s]}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
