import { ClipboardList, Pencil, Shield, ShieldAlert, ShieldCheck, User } from 'lucide-react';
import type { OrgRole } from '@/types';

export type AssignmentRole = 'annotator' | 'reviewer';

/** Org roles that can manage a workspace (edit labels/samples, fine-tune, …). */
const MANAGER_ROLES: ReadonlySet<OrgRole> = new Set(['owner', 'admin', 'manager']);

/** True if an org membership role can manage the workspace. */
export function isManagerRole(role: OrgRole | null | undefined): boolean {
  return !!role && MANAGER_ROLES.has(role);
}

/** True for the roles that run the organization itself: they can change
 *  members' roles and the organization's name, and delete workspaces. */
export function isAdminRole(role: OrgRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/** Human-readable label for a sample role. */
export const ROLE_LABEL: Record<AssignmentRole, string> = {
  annotator: 'Annotator',
  reviewer: 'Reviewer',
};

/** Single-letter marker for compact displays. */
export const ROLE_SHORT: Record<AssignmentRole, string> = {
  annotator: 'A',
  reviewer: 'R',
};

/** Tailwind chip classes, color-coded by role (brand = annotator, purple = reviewer). */
export const ROLE_CHIP: Record<AssignmentRole, string> = {
  annotator: 'bg-brand-50 text-brand-700 border-brand-200',
  reviewer: 'bg-purple-50 text-purple-700 border-purple-200',
};

/* ── Organization roles ─────────────────────────────────────────────────────
 * Display config shared by every surface that renders an org role, in two
 * shapes for two contexts: compact badges (member tables) and detailed cards
 * (role pickers, page headers). One source of truth so a label or colour
 * change cannot drift between pages. */

export type { OrgRole };

export const ORG_ROLE_RANK: Record<OrgRole, number> = {
  owner: 4,
  admin: 3,
  manager: 2,
  annotator: 1,
};

/**
 * Whether giving someone `newRole` gives them more management of the
 * organization than `oldRole` (their current role, if any): a managing role
 * above the one they have. The server asks for the granter's password for
 * exactly these changes (the same rule as organization_service.grants_management).
 */
export function grantsManagement(newRole: OrgRole, oldRole?: OrgRole): boolean {
  const next = ORG_ROLE_RANK[newRole];
  if (next < ORG_ROLE_RANK.manager) return false;
  return oldRole === undefined || next > ORG_ROLE_RANK[oldRole];
}

/** Compact badge style used in member tables (via orgRoleBadge below). */
const ORG_ROLE_BADGES: Record<OrgRole, { label: string; badge: string; icon: typeof Shield }> = {
  owner: { label: 'Owner', badge: 'badge-amber', icon: ShieldAlert },
  admin: { label: 'Admin', badge: 'badge-brand', icon: ShieldCheck },
  manager: { label: 'Manager', badge: 'badge-sky', icon: Shield },
  annotator: { label: 'Annotator', badge: 'badge-slate', icon: User },
};

/** Badge config for a role. */
export function orgRoleBadge(role: OrgRole) {
  return ORG_ROLE_BADGES[role];
}

/** A member in a list to choose from (Transfer ownership's "New owner"):
 *  the name and the email, so two members of the same name can be told
 *  apart, then the role. */
export function memberChoice(m: {
  full_name: string | null;
  email: string | null;
  role: OrgRole;
}): string {
  const name = m.full_name?.trim();
  const who = name && m.email ? `${name}, ${m.email}` : name || m.email || 'Unnamed';
  return `${who} (${orgRoleBadge(m.role).label})`;
}

/** Detailed card style used by role pickers and org/workspace headers. */
export const ORG_ROLE_CARDS: Record<
  OrgRole,
  { label: string; icon: typeof Shield; classes: string; desc: string }
> = {
  owner: {
    label: 'Owner',
    icon: ShieldCheck,
    classes: 'bg-amber-50 text-amber-700 border-amber-200',
    desc: 'Full control, including transferring and deleting the organization.',
  },
  admin: {
    label: 'Admin',
    icon: Shield,
    classes: 'bg-blue-50 text-blue-700 border-blue-200',
    desc: "A manager's work, plus members' roles, the organization's name and deleting workspaces.",
  },
  manager: {
    label: 'Manager',
    icon: ClipboardList,
    classes: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    desc: 'Run workspaces, datasets, labels and samples; assign work; review annotations.',
  },
  annotator: {
    label: 'Annotator',
    icon: Pencil,
    classes: 'bg-slate-50 text-slate-600 border-slate-200',
    desc: 'Annotate or review the samples assigned to them.',
  },
};
