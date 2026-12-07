import { useRef } from 'react';
import { PenTool } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer } from 'recharts';
import { SectionHeader, ChartTooltip } from '@/components/stats/primitives';
import { ANNOTATION_TYPES, ANNOTATION_LABELS } from '@/components/stats/meta';
import { shareText } from '@/lib/stats';
import { formatNumber } from '@/lib/formatNumber';

interface Props {
  annotationBarData: { name: string; count: number }[];
  totalAnnotationCounts: Record<string, number>;
  totalAnnotations: number;
  /** The type names (annotationLabels): tags are events or slice marks. */
  labels?: Record<string, string>;
}

/** Annotations-by-type bar chart + table, or an empty state. */
export default function AnnotationsByType({
  annotationBarData,
  totalAnnotationCounts,
  totalAnnotations,
  labels = ANNOTATION_LABELS,
}: Props) {
  const annotationChartRef = useRef<HTMLDivElement>(null);
  return totalAnnotations > 0 ? (
    <div className="page-section overflow-hidden">
      <SectionHeader
        title="Annotations by Type"
        icon={PenTool}
        badge={`${formatNumber(totalAnnotations)} total`}
        chartRef={annotationChartRef}
        pngName="annotations_by_type.png"
      />
      <div className="page-section-body">
        <div ref={annotationChartRef}>
          {/* As tall as its bars need, not a fixed block of white space. */}
          <ResponsiveContainer
            width="100%"
            height={Math.max(80, annotationBarData.length * 28 + 16)}
          >
            <BarChart
              data={annotationBarData}
              layout="vertical"
              margin={{ left: 10, right: 20, top: 0, bottom: 0 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis
                type="number"
                // Counts are whole numbers, so no ticks such as 0.5.
                allowDecimals={false}
                tick={{ fontSize: 11, fill: '#94a3b8' }}
                tickLine={false}
                axisLine={false}
              />
              <YAxis
                type="category"
                dataKey="name"
                tick={{ fontSize: 11, fill: '#64748b' }}
                width={100}
                tickLine={false}
                axisLine={false}
              />
              <Tooltip content={<ChartTooltip />} />
              <Bar dataKey="count" name="Count" fill="#36424e" radius={[0, 4, 4, 0]} barSize={14} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        {/* Annotation detail table */}
        <table className="w-full text-xs mt-3 border-t border-slate-100">
          <thead>
            <tr className="text-slate-900 uppercase tracking-wider">
              <th className="text-left py-2 px-2 font-semibold">Type</th>
              <th className="text-right py-2 px-2 font-semibold">Count</th>
              <th className="text-right py-2 px-2 font-semibold">% of Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {ANNOTATION_TYPES.filter((t) => (totalAnnotationCounts[t] ?? 0) > 0).map((t) => {
              const c = totalAnnotationCounts[t] ?? 0;
              return (
                <tr key={t}>
                  <td className="py-1.5 px-2 font-medium text-slate-700">{labels[t] ?? t}</td>
                  <td className="py-1.5 px-2 text-right font-mono text-slate-600">
                    {formatNumber(c)}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono text-slate-500">
                    {shareText(c, totalAnnotations, 1)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  ) : (
    <div className="page-section overflow-hidden">
      <SectionHeader title="Annotations by Type" icon={PenTool} />
      <div className="page-section-body flex flex-col items-center justify-center py-12 text-center">
        <PenTool size={24} className="text-slate-300 mb-2" />
        <p className="text-sm text-slate-500">No annotations created yet</p>
      </div>
    </div>
  );
}
