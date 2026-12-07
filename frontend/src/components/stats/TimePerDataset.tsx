import { useRef } from 'react';
import { Clock } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer } from 'recharts';
import { SectionHeader, ChartTooltip } from '@/components/stats/primitives';
import { formatDurationShort } from '@/lib/time';

interface Props {
  timePerDatasetData: { name: string; minutes: number }[];
  totalTime: number;
}

/** Minutes-logged-per-dataset horizontal bar chart. */
export default function TimePerDataset({ timePerDatasetData, totalTime }: Props) {
  const timeChartRef = useRef<HTMLDivElement>(null);
  if (timePerDatasetData.length === 0) return null;
  return (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Time per Dataset"
        icon={Clock}
        badge={formatDurationShort(totalTime)}
        chartRef={timeChartRef}
        pngName="time_per_dataset.png"
      />
      <div className="page-section-body">
        <div ref={timeChartRef}>
          <ResponsiveContainer width="100%" height={Math.max(180, timePerDatasetData.length * 32)}>
            <BarChart
              data={timePerDatasetData}
              layout="vertical"
              margin={{ left: 10, right: 20, top: 5, bottom: 5 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis
                type="number"
                tick={{ fontSize: 11, fill: '#94a3b8' }}
                tickLine={false}
                axisLine={false}
                unit=" min"
              />
              <YAxis
                type="category"
                dataKey="name"
                tick={{ fontSize: 11, fill: '#64748b' }}
                width={120}
                tickLine={false}
                axisLine={false}
              />
              <Tooltip content={<ChartTooltip />} />
              <Bar
                dataKey="minutes"
                name="Minutes"
                fill="#c19c82"
                radius={[0, 4, 4, 0]}
                barSize={16}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
