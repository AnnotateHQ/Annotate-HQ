import { useRef } from 'react';
import { BarChart3 } from 'lucide-react';
import { PieChart, Pie, Cell, Tooltip } from 'recharts';
import { type SampleStatus } from '@/lib/status';
import { SectionHeader, ChartTooltip } from '@/components/stats/primitives';
import { STATUS_COLORS, STATUS_LABELS } from '@/components/stats/meta';
import { shareText } from '@/lib/stats';
import { formatNumber } from '@/lib/formatNumber';

interface Props {
  statusPieData: { name: string; value: number; color: string }[];
  statusCounts: Record<string, number>;
  totalSamples: number;
}

/** Status distribution: a small donut beside the per-status table (whose
 *  coloured dots are the donut's legend). */
export default function StatusDistribution({ statusPieData, statusCounts, totalSamples }: Props) {
  const statusChartRef = useRef<HTMLDivElement>(null);
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Status Distribution"
        icon={BarChart3}
        badge={`${formatNumber(totalSamples)} sample${totalSamples !== 1 ? 's' : ''}`}
        chartRef={statusChartRef}
        pngName="status_distribution.png"
      />
      {/* The table goes under the donut when the card is narrow (two cards
          side by side next to the sidebar, at 1024 to 1100 px), and scrolls
          inside the card below its own minimum width, so its Count and %
          columns are never cut off by the card's edge. */}
      <div className="page-section-body flex flex-wrap items-center justify-center gap-4">
        <div ref={statusChartRef} className="flex-shrink-0">
          <PieChart width={150} height={150}>
            <Pie
              data={statusPieData}
              cx="50%"
              cy="50%"
              innerRadius={42}
              outerRadius={70}
              paddingAngle={2}
              dataKey="value"
              stroke="none"
            >
              {statusPieData.map((d, i) => (
                <Cell key={i} fill={d.color} />
              ))}
            </Pie>
            <Tooltip content={<ChartTooltip />} />
          </PieChart>
        </div>
        {/* Status table */}
        <div className="min-w-0 flex-1 basis-64 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-900 uppercase tracking-wider">
                <th className="text-left py-2 px-2 font-semibold">Status</th>
                <th className="text-right py-2 px-2 font-semibold">Count</th>
                <th className="text-right py-2 px-2 font-semibold">%</th>
                <th className="py-2 px-2 w-24 min-w-[3rem]"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {(Object.keys(STATUS_COLORS) as SampleStatus[]).map((status) => {
                const count = statusCounts[status] ?? 0;
                const pct = totalSamples > 0 ? (count / totalSamples) * 100 : 0;
                return (
                  <tr key={status}>
                    <td className="py-1.5 px-2">
                      <span className="flex items-center gap-2 font-medium text-slate-700">
                        <span
                          className="w-2 h-2 rounded-full flex-shrink-0"
                          style={{ backgroundColor: STATUS_COLORS[status] }}
                        />
                        {STATUS_LABELS[status]}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 text-right font-mono text-slate-600">
                      {formatNumber(count)}
                    </td>
                    <td className="py-1.5 px-2 text-right font-mono text-slate-500">
                      {shareText(count, totalSamples)}
                    </td>
                    <td className="py-1.5 px-2">
                      <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all"
                          style={{ width: `${pct}%`, backgroundColor: STATUS_COLORS[status] }}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
