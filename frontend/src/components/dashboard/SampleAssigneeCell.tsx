import { X } from 'lucide-react';
import { ROLE_CHIP, type AssignmentRole } from '@/lib/roles';

interface Member {
  user_id: string;
  full_name?: string | null;
  email?: string | null;
}

interface Props {
  members: Member[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  accent?: AssignmentRole;
  /** User ids that cannot be added here (e.g. the reviewers when picking annotators). */
  excludeIds?: string[];
  placeholder?: string;
  /** Why no one can be added or removed at the moment (for example, the sample is under
   *  review). The chips stay, and this text is shown in place of the picker. */
  lockedReason?: string;
}

/**
 * Compact multi-select for a table cell: selected members render as removable
 * chips, and a native <select> adds more. Native controls avoid popover
 * clipping inside the horizontally-scrolling samples table.
 */
export default function SampleAssigneeCell({
  members,
  selectedIds,
  onChange,
  disabled,
  accent = 'annotator',
  excludeIds = [],
  placeholder = '+ add…',
  lockedReason,
}: Props) {
  const nameOf = (id: string) => {
    const m = members.find((x) => x.user_id === id);
    // Someone who left the organization stays on a sample that is under review or approved,
    // because the review still counts their work.
    return m ? m.full_name || m.email || id.slice(0, 8) : 'Former member';
  };

  const selectedSet = new Set(selectedIds);
  const excludeSet = new Set(excludeIds);
  const available = members.filter(
    (m) => !selectedSet.has(m.user_id) && !excludeSet.has(m.user_id),
  );

  const chipCls = ROLE_CHIP[accent];

  return (
    <div className="flex flex-col gap-1">
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selectedIds.map((id) => (
            <span
              key={id}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[0.6875rem] ${chipCls}`}
            >
              <span className="max-w-[8rem] truncate">{nameOf(id)}</span>
              {!disabled && !lockedReason && (
                <button
                  type="button"
                  onClick={() => onChange(selectedIds.filter((x) => x !== id))}
                  className="opacity-60 hover:opacity-100"
                  title="Remove"
                  aria-label={`Remove ${nameOf(id)}`}
                >
                  <X size={11} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {/* Shown as text, not only as the title of a disabled picker, which
          some browsers never show. */}
      {!disabled && lockedReason && (
        <p className="text-[0.625rem] leading-snug text-slate-400">{lockedReason}</p>
      )}
      {!disabled && !lockedReason && available.length > 0 && (
        <select
          aria-label={`Add ${accent}`}
          value=""
          onChange={(e) => {
            if (e.target.value) onChange([...selectedIds, e.target.value]);
          }}
          className="input py-1 text-xs w-full truncate"
        >
          <option value="">{placeholder}</option>
          {available.map((m) => (
            <option key={m.user_id} value={m.user_id}>
              {m.full_name || m.email}
            </option>
          ))}
        </select>
      )}
      {selectedIds.length === 0 && (disabled || available.length === 0) && (
        <span className="text-[0.6875rem] text-slate-400">(none)</span>
      )}
    </div>
  );
}
