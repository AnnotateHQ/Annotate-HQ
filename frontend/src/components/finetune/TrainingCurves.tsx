import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { epochTicks, type CurveChart } from '../../lib/trainingCurves';
import { useIsScan } from '../../stores/editor/scanStore';

interface Props {
  /** One row per epoch: `epoch` and a value for each series key. */
  rows: Record<string, number | null | undefined>[];
  charts: CurveChart[];
  /** The epoch kept, or best so far, marked on every chart. */
  keptEpoch?: number | null;
  keptLabel?: string;
  /** A sentence saying how training stops and which epoch was kept. */
  note?: string;
  /** One chart under the other, in a narrow place (a dialog). */
  stacked?: boolean;
}

function CurveTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: { name?: string; value?: number; color?: string }[];
  label?: number;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs shadow-sm">
      <div className="font-medium text-slate-700 dark:text-slate-200">Epoch {label}</div>
      {payload.map((p) => (
        <div key={p.name} className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
          <span className="inline-block h-0.5 w-3" style={{ backgroundColor: p.color }} />
          {p.name}: {typeof p.value === 'number' ? p.value.toFixed(3) : '–'}
        </div>
      ))}
    </div>
  );
}

/**
 * A training's curves, epoch by epoch: loss and accuracy on the training frames and on the
 * validation frames set aside, with the kept epoch marked. Training stops by itself once the
 * validation frames stop improving, and the curves show the person when and why.
 */
export default function TrainingCurves({
  rows,
  charts,
  keptEpoch,
  keptLabel = 'Kept',
  note,
  stacked = false,
}: Props) {
  // In the editor on a CT scan the page is dark, and the chart's lines with it.
  const dark = useIsScan();
  if (rows.length === 0) return null;
  // One legend for every chart: the same set is the same colour everywhere.
  const legend = [...new Map(charts.flatMap((c) => c.series).map((s) => [s.name, s.color]))];
  const ticks = epochTicks(Math.max(...rows.map((r) => r.epoch ?? 0)));
  return (
    <figure className="space-y-2" aria-label="Training curves">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
        {legend.map(([name, color]) => (
          <span key={name} className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4 rounded" style={{ backgroundColor: color }} />
            {name}
          </span>
        ))}
        {keptEpoch != null && (
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-3 w-px bg-slate-400 dark:bg-slate-500" />
            {keptLabel}: epoch {keptEpoch}
          </span>
        )}
      </div>
      <div className={stacked ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2'}>
        {charts.map((chart) => (
          <div key={chart.title}>
            <div className="mb-1 text-xs font-medium text-slate-500 dark:text-slate-400">
              {chart.title}
            </div>
            <ResponsiveContainer width="100%" height={140}>
              <LineChart data={rows} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                <CartesianGrid stroke={dark ? '#374151' : '#f1f5f9'} vertical={false} />
                <XAxis
                  dataKey="epoch"
                  type="number"
                  domain={['dataMin', 'dataMax']}
                  ticks={ticks}
                  allowDecimals={false}
                  tick={{ fontSize: 10, fill: '#94a3b8' }}
                  tickLine={false}
                  axisLine={{ stroke: dark ? '#4b5563' : '#e2e8f0' }}
                />
                <YAxis
                  tick={{ fontSize: 10, fill: '#94a3b8' }}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(v: number) => (Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(2))}
                />
                <Tooltip content={<CurveTooltip />} />
                {keptEpoch != null && (
                  <ReferenceLine x={keptEpoch} stroke="#94a3b8" strokeWidth={1} />
                )}
                {chart.series.map((s) => (
                  <Line
                    key={s.key}
                    dataKey={s.key}
                    name={s.name}
                    stroke={s.color}
                    strokeWidth={2}
                    dot={rows.length === 1 ? { r: 4 } : false}
                    activeDot={{ r: 4 }}
                    isAnimationActive={false}
                    connectNulls
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        ))}
      </div>
      {note && (
        <figcaption className="text-xs text-slate-500 dark:text-slate-400">{note}</figcaption>
      )}
    </figure>
  );
}
