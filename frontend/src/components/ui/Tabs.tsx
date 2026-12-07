import { useRef, type KeyboardEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import { formatNumber } from '@/lib/formatNumber';

interface TabItem<K extends string> {
  key: K;
  label: string;
  icon: LucideIcon;
  /** Shown beside the label when given. */
  count?: number;
  /** A short word beside the label, such as "To come". */
  tag?: string;
}

interface Props<K extends string> {
  tabs: TabItem<K>[];
  value: K;
  onChange: (key: K) => void;
  /** What the tabs switch between, read out by screen readers. */
  label: string;
  /** 'line': the page's sections, underlined. 'pills': the views inside a section. */
  variant?: 'line' | 'pills';
}

/**
 * A row of page tabs that says which one is selected to screen readers as well as by colour.
 * The arrow keys, Home and End move between the tabs, as in the ARIA tabs pattern.
 */
export default function Tabs<K extends string>({
  tabs,
  value,
  onChange,
  label,
  variant = 'line',
}: Props<K>) {
  const listRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    let next: number;
    if (e.key === 'ArrowRight') next = index === last ? 0 : index + 1;
    else if (e.key === 'ArrowLeft') next = index === 0 ? last : index - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else return;
    e.preventDefault();
    const tab = tabs[next];
    if (!tab) return;
    onChange(tab.key);
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const pills = variant === 'pills';
  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      className={
        pills
          ? 'inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-slate-100 p-1'
          : 'flex flex-wrap gap-x-1 border-b border-slate-200'
      }
    >
      {tabs.map((t, i) => {
        const selected = t.key === value;
        const look = pills
          ? `rounded-md px-3.5 py-1.5 text-[0.9375rem] ${
              selected
                ? 'bg-white text-brand-700 shadow-sm ring-1 ring-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`
          : `border-b-2 -mb-px px-2.5 py-2.5 text-[0.9375rem] ${
              selected
                ? 'border-brand-600 text-brand-700'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={`flex items-center gap-1.5 font-medium transition-colors ${look}`}
          >
            <t.icon size={15} aria-hidden="true" /> {t.label}
            {t.count !== undefined && (
              <span className="ml-1 badge-slate text-[0.6875rem] py-0 px-1.5">
                {formatNumber(t.count)}
              </span>
            )}
            {t.tag && (
              <span className="ml-1 rounded bg-amber-50 px-1.5 text-[0.6875rem] font-semibold text-amber-700 ring-1 ring-amber-200">
                {t.tag}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
