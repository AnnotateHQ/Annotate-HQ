import { useState } from 'react';
import type { ScanWindow } from '../../types';
import { numberBoxKeys } from '../../hooks/editor/keysBackAfterPick';

export default function ScanWindowFields({
  win,
  widthMin,
  onChange,
}: {
  win: ScanWindow;
  widthMin: number;
  onChange: (w: ScanWindow) => void;
}) {
  return (
    <div className="flex gap-3 mt-1.5">
      <WindowField
        label="Centre"
        value={win.center}
        onValue={(center) => onChange({ ...win, center })}
      />
      <WindowField
        label="Width"
        value={win.width}
        min={widthMin}
        onValue={(width) => onChange({ ...win, width })}
      />
    </div>
  );
}

/**
 * A box for one of the window's values (Centre or Width). The window changes as
 * soon as the typed text is a valid value. While it is not valid yet (an empty
 * box, a lone "-", a width below its minimum), the box keeps the typed text and
 * the window stays as it is, so a negative Centre or a new Width can be typed
 * in full. When the box loses focus, it shows the window's value again.
 */
function WindowField({
  label,
  value,
  min,
  onValue,
}: {
  label: string;
  value: number;
  min?: number;
  onValue: (v: number) => void;
}) {
  // The text being typed, or null when the box shows the window's value.
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <label className="flex items-center gap-1">
      <span className="text-gray-400">{label}</span>
      <input
        type="number"
        value={typed ?? value}
        min={min}
        onKeyDown={numberBoxKeys}
        onChange={(e) => {
          const text = e.target.value;
          setTyped(text);
          const v = Number(text);
          if (text.trim() !== '' && Number.isFinite(v) && (min === undefined || v >= min)) {
            onValue(v);
          }
        }}
        onBlur={() => setTyped(null)}
        className="w-16 bg-[#0f172a] border border-[#334155] rounded px-1 py-0.5 text-white"
      />
    </label>
  );
}
