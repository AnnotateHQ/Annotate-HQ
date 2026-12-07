import { KIND_ICONS, KIND_NAMES } from '@/lib/workspaceKind';
import type { WorkspaceKind } from '@/types';

/** A badge naming the kind of workspace ("Video" or "CT scans"), with its icon. */
export default function WorkspaceKindBadge({
  kind,
  className = '',
}: {
  kind: WorkspaceKind;
  className?: string;
}) {
  const Icon = KIND_ICONS[kind];
  const tone =
    kind === 'ct'
      ? 'border-violet-200 bg-violet-50 text-violet-800'
      : 'border-sky-200 bg-sky-50 text-sky-800';
  return (
    <span
      className={`inline-flex flex-shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium ${tone} ${className}`}
      data-testid="workspace-kind"
    >
      <Icon size={11} />
      {KIND_NAMES[kind]}
    </span>
  );
}
