import { useState } from 'react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Users, Building2, ShieldCheck } from 'lucide-react';
import { fetchOrganization } from '@/api/organizations';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import ResourceProblem from '@/components/ui/ResourceProblem';
import Tabs from '@/components/ui/Tabs';
import OrgGeneralTab from '@/components/dashboard/OrgGeneralTab';
import OrgMembersTab from '@/components/dashboard/OrgMembersTab';
import RolesPanel from '@/components/dashboard/RolesPanel';
import { errorCode, isNotFoundError, httpStatus } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';

type Tab = 'members' | 'roles' | 'general';

/** The refusals that mean the user's role, or membership, has changed since
 *  the page loaded it. */
const ROLE_REFUSALS: ReadonlySet<string> = new Set([
  ErrorCode.INSUFFICIENT_ROLE,
  ErrorCode.NOT_MEMBER,
  ErrorCode.OWNER_ONLY,
]);

export default function OrgSettingsPage() {
  const { orgSlug } = useParams<{ orgSlug: string }>();
  const currentUser = useAuthStore((s) => s.user);
  const toast = useToastStore((s) => s.add);

  const [tab, setTab] = useState<Tab>('members');
  const {
    data: org,
    isLoading,
    error: orgError,
    refetch: refetchOrg,
  } = useQuery({
    queryKey: ['organization', orgSlug],
    queryFn: () => fetchOrganization(orgSlug!),
    enabled: !!orgSlug,
  });

  const members = org?.members ?? [];
  const currentMember = members.find((m) => m.user_id === currentUser?.id);

  // Handles a refusal caused by the person's role having changed (or their
  // membership having been removed) since the page loaded. The organization is
  // fetched again so the page shows the controls that now apply, and a plain
  // message replaces "Insufficient permissions". When this returns true, the
  // caller closes its dialog.
  const roleChanged = (err: unknown): boolean => {
    if (httpStatus(err) !== 403) return false;
    // A wrong password is also a 403, and keeps its own message.
    const code = errorCode(err);
    if (!code || !ROLE_REFUSALS.has(code)) return false;
    void refetchOrg();
    toast(
      'error',
      'Your role in this organization has changed, so you can no longer do this. The page now ' +
        'shows what you can do.',
    );
    return true;
  };

  if (isLoading) return <p className="text-sm text-slate-400">Loading…</p>;
  // A missing, inaccessible or malformed organization shows a problem page,
  // not an empty settings page with 0 members. A failed background refresh
  // keeps the page, unless it reports that the organization is gone.
  if (!org || isNotFoundError(orgError))
    return (
      <ResourceProblem kind="organization" error={orgError} onRetry={() => void refetchOrg()} />
    );

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="section-heading text-base truncate" title={org.name}>
            {org.name}: Settings
          </h2>
        </div>
        <span className="badge-slate">
          <Users size={11} /> {members.length} member{members.length !== 1 ? 's' : ''}
        </span>
      </div>

      <Tabs
        label="Organization settings"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'members', label: 'Members', icon: Users },
          { key: 'roles', label: 'Roles', icon: ShieldCheck },
          { key: 'general', label: 'General', icon: Building2 },
        ]}
      />

      {/* ═══ MEMBERS TAB ═══ */}
      {tab === 'members' && (
        <>
          <OrgMembersTab
            org={org}
            currentUserId={currentUser?.id}
            currentMember={currentMember}
            roleChanged={roleChanged}
          />
        </>
      )}

      {/* ═══ ROLES TAB ═══ */}
      {tab === 'roles' && <RolesPanel myRole={currentMember?.role} />}

      {/* ═══ GENERAL TAB ═══ */}
      {tab === 'general' && (
        <>
          <OrgGeneralTab
            org={org}
            currentUserId={currentUser?.id}
            currentMember={currentMember}
            roleChanged={roleChanged}
          />
        </>
      )}
    </div>
  );
}
