/**
 * Reusable chart building blocks for the statistics views. Only components are
 * exported here (fast-refresh requirement); shared constants, formatters, and
 * aggregate types live in ./meta.
 */
import type { ElementType, RefObject } from 'react';
import { Image } from 'lucide-react';
import { STATUS, STATUS_ORDER } from '@/lib/status';
import { saveBlob } from '@/lib/saveBlob';
import { useToastStore } from '@/stores/toastStore';
import { STATUS_COLORS, STATUS_LABELS, type PipelineCounts } from './meta';
import { formatNumber } from '@/lib/formatNumber';

const toast = (type: 'error', message: string) => useToastStore.getState().add(type, message);
const CHART_NOT_SAVED = 'The chart could not be saved as a picture.';

// Canonical rank of each status label, used to force the legend and tooltip order, because
// recharts v3 sorts the legend alphabetically and reverses stacked tooltips.
const STATUS_LABEL_RANK = new Map(STATUS_ORDER.map((k, i) => [STATUS[k].label, i]));
function rankByStatusLabel(name: string): number {
  return STATUS_LABEL_RANK.get(name) ?? 999;
}

/** Custom legend rendered in canonical pipeline order. Pass it as `<Legend
 *  content={<CanonicalStatusLegend />} />`; otherwise recharts v3 sorts legend
 *  items alphabetically (Approved, Completed, In Progress, …). */
export function CanonicalStatusLegend(props: { payload?: { value: string; color: string }[] }) {
  const items = [...(props.payload ?? [])].sort(
    (a, b) => rankByStatusLabel(a.value) - rankByStatusLabel(b.value),
  );
  return (
    <ul className="m-0 flex list-none flex-wrap items-center justify-center gap-x-4 gap-y-1 p-0">
      {items.map((it) => (
        <li key={it.value} className="inline-flex items-center gap-1.5 text-xs text-slate-600">
          <span
            className="inline-block h-2 w-2 rounded-full"
            style={{ backgroundColor: it.color }}
          />
          {it.value}
        </li>
      ))}
    </ul>
  );
}

/** Horizontal stacked status bar (one segment per pipeline status). */
export function PipelineBar({
  counts,
  total,
  height = 8,
}: {
  counts: PipelineCounts;
  total: number;
  height?: number;
}) {
  if (total === 0) return <div className="rounded-sm bg-slate-100" style={{ height }} />;
  return (
    <div className="flex w-full overflow-hidden rounded-sm" style={{ height }}>
      {STATUS_ORDER.map((key) => {
        const count = counts[key];
        if (count === 0) return null;
        return (
          <div
            key={key}
            title={`${STATUS_LABELS[key]}: ${count}`}
            style={{ width: `${(count / total) * 100}%`, backgroundColor: STATUS_COLORS[key] }}
          />
        );
      })}
    </div>
  );
}

/** Recharts custom tooltip card. */
export function ChartTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: { name: string; value: number; color: string }[];
  label?: string;
}) {
  if (!active || !payload?.length) return null;
  // Force canonical status order (non-status items keep their order: rank 999).
  const items = [...payload].sort((a, b) => rankByStatusLabel(a.name) - rankByStatusLabel(b.name));
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 shadow-md text-xs">
      {label && <p className="font-medium text-slate-700 mb-1">{label}</p>}
      {items.map((p, i) => (
        <div key={i} className="flex items-center gap-2 text-slate-600">
          <span className="w-2 h-2 rounded-full" style={{ backgroundColor: p.color }} />
          <span>
            {p.name}: <strong className="text-slate-900">{formatNumber(p.value)}</strong>
          </span>
        </div>
      ))}
    </div>
  );
}

/** Serialize a chart's <svg> to a 2x PNG and save it. */
function exportPNG(ref: RefObject<HTMLDivElement | null>, filename: string) {
  const el = ref.current;
  if (!el) return;
  const svg = el.querySelector('svg');
  if (!svg) return;
  const svgData = new XMLSerializer().serializeToString(svg);
  const canvas = document.createElement('canvas');
  const rect = svg.getBoundingClientRect();
  const scale = 2;
  canvas.width = rect.width * scale;
  canvas.height = rect.height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  const img = new window.Image();
  img.onload = () => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, rect.width, rect.height);
    canvas.toBlob((png) => {
      if (png) saveBlob(png, filename);
      else toast('error', CHART_NOT_SAVED);
    }, 'image/png');
  };
  img.onerror = () => toast('error', CHART_NOT_SAVED);
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgData);
}

/** Section header with title, optional badge, and optional PNG-export button. */
export function SectionHeader({
  title,
  icon: Icon,
  badge,
  chartRef,
  pngName,
}: {
  title: string;
  icon: ElementType;
  badge?: string;
  chartRef?: RefObject<HTMLDivElement | null>;
  pngName?: string;
}) {
  return (
    <div className="page-section-header band">
      <h3 className="section-heading flex items-center gap-2">
        <Icon size={14} /> {title}
      </h3>
      <div className="flex items-center gap-2">
        {badge && <span className="badge-slate">{badge}</span>}
        {chartRef && pngName && (
          <button
            onClick={() => exportPNG(chartRef, pngName)}
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
            title="Download chart as PNG"
            aria-label="Download chart as PNG"
          >
            <Image size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
