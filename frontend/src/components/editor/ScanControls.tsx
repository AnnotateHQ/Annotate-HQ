import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ChevronRight,
  Circle,
  Columns3,
  LayoutGrid,
  PanelRight,
  Ruler,
  Triangle,
} from 'lucide-react';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore, type MeasureTool, type ScanLayout } from '../../stores/editor/scanStore';
import { CT_PRESETS, slabChoices, slabSlices, type SlabMode } from '../../lib/scanVolume';
import { realWindow, storedWindow } from '../../lib/scanSeries';
import type { ScanMeta } from '../../types';
import { buttonKeysBack, useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';
import ScanMeasureList from './ScanMeasureList';
import ScanVolumeList from './ScanVolumeList';
import ScanWindowFields from './ScanWindowFields';

const LAYOUTS: { value: ScanLayout; name: string; icon: typeof PanelRight }[] = [
  { value: 'side', name: 'Axial large', icon: PanelRight },
  { value: 'row', name: 'Three views', icon: Columns3 },
  { value: 'grid', name: '2 × 2', icon: LayoutGrid },
];

const MEASURE_TOOLS: { value: MeasureTool; name: string; icon: typeof Ruler; hint: string }[] = [
  { value: 'length', name: 'Length', icon: Ruler, hint: 'Drag across a view' },
  {
    value: 'angle',
    name: 'Angle',
    icon: Triangle,
    hint: 'Click one end, the corner, then the other end',
  },
  { value: 'ellipse', name: 'Ellipse', icon: Circle, hint: 'Drag a box: mean, spread and area' },
];

const SLABS = [0, 3, 5, 10, 20];
const SLAB_MODES: { value: SlabMode; name: string }[] = [
  { value: 'mip', name: 'MIP' },
  { value: 'minip', name: 'MinIP' },
  { value: 'avg', name: 'Average' },
];

/** The least height of the two side views of "Axial large" together, in px.
 *  In a shorter panel they keep it and the panel scrolls. */
const PLANES_MIN = 288;

/**
 * The height the two side views of "Axial large" get: what the panel has left
 * under the controls above them, so that both views show whole without
 * scrolling. The measuring tools and the rest follow below them. Measured
 * again whenever the panel or those controls change size. `aboveRef` is the
 * element of the controls above them.
 */
function usePlanesHeight(aboveRef: RefObject<HTMLDivElement | null>, on: boolean) {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const above = aboveRef.current;
    const panel = above?.parentElement;
    if (!on || !above || !panel) return;
    const measure = () => {
      const style = getComputedStyle(panel);
      const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const gap = parseFloat(style.rowGap) || 0;
      const left = panel.clientHeight - padding - above.offsetHeight - gap;
      setHeight(left > 0 ? Math.max(PLANES_MIN, left) : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    observer.observe(above);
    return () => observer.disconnect();
  }, [aboveRef, on]);
  return height;
}

const chip = (on: boolean) =>
  `px-2 py-0.5 rounded border ${
    on ? 'border-blue-400 bg-blue-500/20 text-white' : 'border-[#334155] hover:bg-[#1f2937]'
  }`;

/**
 * Controls for a CT scan: the layout of the views, the window (presets and its
 * centre and width), how the slices are shown (inverted, or as a thicker slab
 * with MIP, MinIP or average), the measuring tools and the measurements, and
 * each label's volume. ``planes`` (the coronal and sagittal views, in the
 * "Axial large" layout) is placed between the view settings and the measuring
 * tools, sized so that both show whole in the panel.
 */
export default function ScanControls({
  meta,
  onFold,
  planes,
}: {
  meta: ScanMeta;
  onFold?: () => void;
  planes?: React.ReactNode;
}) {
  const win = useScanStore((s) => s.window);
  const setWindow = useScanStore((s) => s.setWindow);
  const layout = useScanStore((s) => s.layout);
  const setLayout = useScanStore((s) => s.setLayout);
  const invert = useScanStore((s) => s.invert);
  const setInvert = useScanStore((s) => s.setInvert);
  const slab = useScanStore((s) => s.slab);
  const setSlab = useScanStore((s) => s.setSlab);
  // Offer only the slab thicknesses this scan can show, each named by the
  // thickness it actually gives. The selected entry is the choice that gives the
  // same number of slices as the current slab.
  const slabs = slabChoices(SLABS, meta.spacing);
  const slabNow =
    slabs.find((c) => c.slices === slabSlices(slab.mm, 'axial', meta.spacing)) ?? slabs[0]!;
  const keysBack = useKeysBackAfterPick();
  const measureTool = useScanStore((s) => s.measureTool);
  const setMeasureTool = useScanStore((s) => s.setMeasureTool);
  const toolHint = MEASURE_TOOLS.find((t) => t.value === measureTool)?.hint;
  const planesAboveRef = useRef<HTMLDivElement>(null);
  const planesHeight = usePlanesHeight(planesAboveRef, !!planes);

  const above = (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="Layout">
          {LAYOUTS.map((l) => {
            const Icon = l.icon;
            return (
              <button
                key={l.value}
                type="button"
                aria-pressed={layout === l.value}
                title={l.name}
                aria-label={l.name}
                onClick={() => setLayout(l.value)}
                className={`p-1.5 rounded border ${
                  layout === l.value
                    ? 'border-blue-400 bg-blue-500/20 text-white'
                    : 'border-transparent text-gray-400 hover:bg-[#1f2937]'
                }`}
              >
                <Icon size={20} />
              </button>
            );
          })}
        </div>
        {onFold && (
          <button
            type="button"
            onClick={onFold}
            aria-label="Hide the scan controls"
            title="Hide the scan controls"
            className="p-1 rounded text-gray-400 hover:bg-[#1f2937]"
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-200 mb-1">Window</div>
        <div className="flex flex-wrap gap-1">
          {(meta.hounsfield ? CT_PRESETS : meta.presets).map((p) => {
            const on = p.center === win.center && p.width === win.width;
            return (
              <button
                key={p.name}
                type="button"
                onClick={() => setWindow({ center: p.center, width: p.width })}
                className={chip(on)}
              >
                {p.name}
              </button>
            );
          })}
          {!meta.hounsfield && meta.presets.length === 0 && (
            <button type="button" onClick={() => setWindow(meta.window)} className={chip(false)}>
              Reset window
            </button>
          )}
        </div>
        {/* The fields show the scan's real values; typed values are converted
            back to stored units. */}
        <ScanWindowFields
          win={realWindow(meta, win)}
          widthMin={Math.abs(meta.scale?.slope ?? 1)}
          onChange={(w) => setWindow(storedWindow(meta, w))}
        />
      </div>

      <div>
        <div className="font-medium text-gray-200 mb-1">View</div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={invert}
            onClick={() => setInvert(!invert)}
            className={chip(invert)}
          >
            Invert
          </button>
          <label className="flex items-center gap-1 ml-1">
            <span className="text-gray-400">Thickness</span>
            <select
              data-own-keys
              value={slabNow.mm}
              {...keysBack.props}
              onChange={(e) => {
                setSlab({ ...slab, mm: Number(e.target.value) });
                keysBack.picked(e.currentTarget);
              }}
              className="select-dark"
            >
              {slabs.map((c) => (
                <option key={c.mm} value={c.mm}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {slabNow.slices > 1 &&
            SLAB_MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                aria-pressed={slab.mode === m.value}
                onClick={() => setSlab({ ...slab, mode: m.value })}
                className={chip(slab.mode === m.value)}
              >
                {m.name}
              </button>
            ))}
        </div>
      </div>
    </>
  );

  return (
    <>
      {planes ? (
        <>
          <div ref={planesAboveRef} className="flex flex-col gap-2">
            {above}
          </div>
          <div
            className="flex-none flex flex-col gap-2"
            style={{ height: planesHeight ?? PLANES_MIN }}
            data-testid="scan-side-views"
          >
            {planes}
          </div>
        </>
      ) : (
        above
      )}

      <div>
        <div className="font-medium text-gray-200 mb-1">Measure</div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Measuring tools">
          {MEASURE_TOOLS.map((t) => {
            const Icon = t.icon;
            const on = measureTool === t.value;
            return (
              <button
                key={t.value}
                type="button"
                aria-pressed={on}
                title={t.hint}
                {...buttonKeysBack}
                onClick={() => {
                  setMeasureTool(on ? null : t.value);
                  // A measuring tool replaces the drawing tool, so switch to Select.
                  if (!on) useEditorUIStore.getState().setActiveTool('select');
                }}
                className={`flex items-center gap-1 ${chip(on)}`}
              >
                <Icon size={12} />
                {t.name}
              </button>
            );
          })}
        </div>
        {toolHint && <div className="mt-1 text-gray-400">{toolHint}</div>}
        <ScanMeasureList meta={meta} />
      </div>

      <ScanVolumeList meta={meta} />
    </>
  );
}
