import { useState } from 'react';
import { ChevronDown, ChevronRight, Crown, Trash2 } from 'lucide-react';
import type { OrganizationDetail, OrganizationMember } from '@/types';
import { orgRoleBadge } from '@/lib/roles';
import { formatDate } from '@/lib/time';

export default function OrgRow({
  org,
  onDelete,
  onTransfer,
}: {
  org: OrganizationDetail;
  onDelete: (org: OrganizationDetail) => void;
  onTransfer: (org: OrganizationDetail) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const ChevronIcon = expanded ? ChevronDown : ChevronRight;

  return (
    <>
      <tr className="hover:bg-slate-50/50 group">
        {/* max-w-0 with w-full: a long name is truncated instead of pushing the
            other columns and Delete off the screen. Below 1024 px wide, the
            created date is hidden and the actions show only their icons, so
            the row fits a 768 px window. The name is never narrower than
            11rem: on a narrower screen the table scrolls. */}
        <td
          className="px-5 py-3 cursor-pointer max-w-0 w-full min-w-[11rem]"
          onClick={() => setExpanded((p) => !p)}
        >
          <div className="flex items-center gap-2">
            <ChevronIcon size={13} className="text-slate-400 shrink-0" />
            <div className="min-w-0">
              <div className="font-medium text-slate-900 text-sm truncate" title={org.name}>
                {org.name}
              </div>
              <div className="text-xs text-slate-400 font-mono truncate" title={org.slug}>
                {org.slug}
              </div>
            </div>
          </div>
        </td>
        <td
          className="px-5 py-3 text-sm text-slate-600 cursor-pointer whitespace-nowrap"
          onClick={() => setExpanded((p) => !p)}
        >
          {org.members.length}
        </td>
        <td
          className="hidden lg:table-cell px-5 py-3 text-xs text-slate-400 cursor-pointer whitespace-nowrap"
          onClick={() => setExpanded((p) => !p)}
        >
          {formatDate(org.created_at)}
        </td>
        <td className="px-5 py-3 text-right whitespace-nowrap">
          <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
            <button
              onClick={(e) => {
                e.stopPropagation();
                onTransfer(org);
              }}
              className="flex items-center gap-1 text-xs btn-ghost py-1 px-2"
              title="Give this organization a new owner"
              aria-label="Transfer ownership"
            >
              <Crown size={12} />
              <span className="hidden lg:inline">Transfer ownership</span>
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onDelete(org);
              }}
              className="flex items-center gap-1 text-xs text-red-500 hover:text-red-700 hover:bg-red-50 rounded px-2 py-1 transition-colors"
              title="Delete organization"
              aria-label="Delete"
            >
              <Trash2 size={12} />
              <span className="hidden lg:inline">Delete</span>
            </button>
          </div>
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={4} className="px-5 pb-3 pt-0 bg-slate-50/50">
            <div className="border border-slate-100 rounded-lg overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="band border-b border-slate-200">
                    <th className="px-4 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                      Member
                    </th>
                    <th className="px-4 py-2 text-left text-xs font-semibold text-slate-900 uppercase tracking-wider">
                      Role
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {org.members.map((m: OrganizationMember) => {
                    const rc = orgRoleBadge(m.role);
                    const Icon = rc.icon;
                    return (
                      <tr key={m.id}>
                        <td className="px-4 py-2.5 max-w-0 w-full min-w-[9rem]">
                          <div
                            className="font-medium text-slate-900 truncate"
                            title={m.full_name ?? undefined}
                          >
                            {m.full_name ?? 'Unnamed'}
                          </div>
                          <div
                            className="text-xs text-slate-400 truncate"
                            title={m.email ?? undefined}
                          >
                            {m.email}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`${rc.badge} gap-1`}>
                            <Icon size={10} />
                            {rc.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
