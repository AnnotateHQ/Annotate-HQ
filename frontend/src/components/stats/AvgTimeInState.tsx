import { useRef } from 'react';
import { Clock } from 'lucide-react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import { STATUS, STATUS_ORDER } from '@/lib/status';
import { SectionHeader, ChartTooltip, CanonicalStatusLegend } from '@/components/stats/primitives';
import { STATUS_COLORS } from '@/components/stats/meta';
import type { StateDuration } from '@/lib/stats';

interface Props {
  stateDurationData: StateDuration[];
}

/** Average hours-in-each-status per dataset, horizontal stacked bars. */
export default function AvgTimeInState({ stateDurationData }: Props) {
  const stateDurationChartRef = useRef<HTMLDivElement>(null);
  if (stateDurationData.length === 0) return null;
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Avg. Time in Each State"
        icon={Clock}
        badge={`${stateDurationData.length} dataset${stateDurationData.length > 1 ? 's' : ''}`}
        chartRef={stateDurationChartRef}
        pngName="state_duration.png"
      />
      <div className="px-4 pb-4 pt-1">
        <p className="text-[0.6875rem] text-slate-500 mb-2 leading-snug">
          Calendar hours a sample spends in each workflow state (avg per sample): how long it waits,
          not active work time. Includes idle time, so it differs from “Time per Dataset”.
        </p>
        <div ref={stateDurationChartRef}>
          {/* Height must cover the chart's fixed chrome BEFORE the plot area gets
              its share, or the rows are squeezed into whatever is left and the
              bars collide: legend 28 + x-axis 44 + top/bottom margins 30 = 102,
              so budget 104 and give every dataset 32px of its own. */}
          <ResponsiveContainer
            width="100%"
            height={Math.max(190, stateDurationData.length * 32 + 104)}
          >
            <BarChart
              data={stateDurationData}
              layout="vertical"
              margin={{ left: 10, right: 30, top: 4, bottom: 26 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis
                type="number"
                tick={{ fontSize: 11, fill: '#64748b' }}
                height={44}
                label={{
                  value: 'Hours (avg per sample)',
                  position: 'insideBottom',
                  offset: -8,
                  fontSize: 11,
                  fill: '#94a3b8',
                }}
              />
              <YAxis
                dataKey="name"
                type="category"
                width={130}
                tick={{ fontSize: 11, fill: '#334155' }}
              />
              <Tooltip content={<ChartTooltip />} />
              {/* Legend on top so it never collides with the x-axis label.
                      Order follows the Bars below (canonical STATUS_ORDER). */}
              <Legend
                verticalAlign="top"
                height={28}
                wrapperStyle={{ fontSize: 11 }}
                content={<CanonicalStatusLegend />}
              />
              {STATUS_ORDER.map((k, i) => (
                <Bar
                  key={k}
                  dataKey={k}
                  name={STATUS[k].label}
                  stackId="a"
                  fill={STATUS_COLORS[k]}
                  maxBarSize={18}
                  radius={i === STATUS_ORDER.length - 1 ? [0, 3, 3, 0] : undefined}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
