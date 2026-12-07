import type { ReactNode } from 'react';
import { Brush, Eraser } from 'lucide-react';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';

const BRUSHES = [2, 5, 10, 20];

/**
 * The strip shown over a CT scan's views while Paint or Erase is the active
 * tool, like the Polygon tool's strip. It shows the tool, the brush size and
 * how to use the tool. The label is chosen as for every other tool (the
 * tool's key, then the label) and is shown under the strip, as for the other
 * tools ("Drawing: Kidney"). The status of a run in progress on the server
 * (Track, Detect, TotalSegmentator) is shown at the end of the strip, as on
 * the Polygon strip. A drag on any of the three views paints or erases there
 * (see ScanViewer and ScanSidePanel; scanCorrectAction decides what the
 * stroke changes).
 */
export default function BrushBar({ status = null }: { status?: ReactNode }) {
  const tool = useEditorUIStore((s) => s.activeTool);
  const brushMm = useScanStore((s) => s.brushMm);
  const setBrushMm = useScanStore((s) => s.setBrushMm);
  const keysBack = useKeysBackAfterPick();
  const erase = tool === 'erase';
  const Icon = erase ? Eraser : Brush;
  return (
    <div
      className="absolute top-0 left-0 right-0 z-40 flex flex-wrap items-center gap-x-3 gap-y-1 bg-[#1e293b] border-b border-[#334155] px-3 py-1 text-xs text-white"
      data-testid="brush-bar"
    >
      <span className="flex items-center gap-1 font-medium">
        <Icon size={12} className="text-purple-300" />
        {erase ? 'Erase' : 'Paint'}
      </span>
      <label className="flex items-center gap-1">
        <span className="text-gray-300">Brush</span>
        <select
          data-own-keys
          aria-label="Brush size"
          value={brushMm}
          {...keysBack.props}
          onChange={(e) => {
            setBrushMm(Number(e.target.value));
            keysBack.picked(e.currentTarget);
          }}
          className="select-dark"
        >
          {BRUSHES.map((mm) => (
            <option key={mm} value={mm}>
              {mm} mm
            </option>
          ))}
        </select>
      </label>
      <span className="text-gray-300">Drag on any of the three views. Ctrl+Z: undo.</span>
      {status && <div className="border-l border-[#334155] pl-3">{status}</div>}
    </div>
  );
}
