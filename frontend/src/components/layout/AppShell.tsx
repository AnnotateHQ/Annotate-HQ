import { Suspense, useEffect, useMemo, useState } from 'react';
import { Link, Outlet, useNavigate, useLocation, useMatches } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import PageLoader from '@/components/ui/PageLoader';
import {
  LogOut,
  Menu,
  Building2,
  ChevronRight,
  Tag,
  Home,
  ClipboardList,
  Settings,
  BarChart3,
  ShieldAlert,
  ChartNoAxesCombined,
  SlidersHorizontal,
} from 'lucide-react';
import AnnotateHQLogo from '@/components/AnnotateHQLogo';
import AnnotateHQWordmark from '@/components/AnnotateHQWordmark';
import { useAuthStore } from '@/stores/authStore';
import { isNarrowScreen, useUiStore } from '@/stores/uiStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useShallow } from 'zustand/react/shallow';
import { KIND_ICONS, KIND_NAMES, kindOf } from '@/lib/workspaceKind';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { fetchOrganizations, fetchOrganization } from '@/api/organizations';
import { fetchWorkspaces } from '@/api/workspaces';
import { fetchDatasets } from '@/api/datasets';
import { fetchMyEnrichedSamples } from '@/api/samples';
import { ROLE_LABEL, type AssignmentRole } from '@/lib/roles';
import { isBlankName } from '@/lib/names';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { useWorkspaceKindStore } from '@/stores/workspaceKindStore';
import { useToastStore } from '@/stores/toastStore';
import { forgetOrganization } from '@/lib/orgCache';
import { httpStatus, isGoneCode } from '@/lib/apiErrors';
import { initials } from '@/lib/initials';

/** The handle a page's route (App.tsx) passes to the shell: the page's breadcrumb name, for
 *  a page that is not itself an organization, workspace or dataset. */
export interface PageHandle {
  crumb?: string;
}

/** Returns the open page's route params (its organization, workspace and dataset), its
 *  breadcrumb name and its path. */
function usePage() {
  const matches = useMatches();
  const leaf = matches[matches.length - 1];
  return {
    params: leaf?.params ?? {},
    crumb: (leaf?.handle as PageHandle | undefined)?.crumb,
    pathname: leaf?.pathname ?? '/',
  };
}

export default function AppShell() {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const closeSidebar = useUiStore((s) => s.closeSidebar);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  // On a phone the sidebar covers the page, so choosing a page in it closes the sidebar.
  useEffect(() => {
    if (isNarrowScreen()) closeSidebar();
  }, [location.pathname, closeSidebar]);

  const page = usePage();
  const { orgSlug, workspaceId, datasetId } = page.params;

  const { data: orgs = [] } = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
  });

  const {
    data: org,
    isError: orgUnavailable,
    error: orgError,
  } = useQuery({
    queryKey: ['organization', orgSlug],
    queryFn: () => fetchOrganization(orgSlug!),
    enabled: !!orgSlug,
  });

  // An organization that was open and now returns 404 has been deleted elsewhere (by its
  // owner or the platform administrator). Its pages still show what they had loaded, and
  // every action would fail with "Workspace not found", so the person is told and taken back
  // to the organization list.
  const orgGone = !!org && orgUnavailable && httpStatus(orgError) === 404;
  useEffect(() => {
    if (!orgGone || !org) return;
    void navigate('/', { replace: true });
    forgetOrganization(queryClient, org);
    // The action that revealed the deletion (for example New dataset's Create) has just shown
    // a misleading "Workspace not found" error, so that toast is removed.
    const { toasts, remove, add } = useToastStore.getState();
    for (const t of toasts) {
      if (isGoneCode(t.code)) remove(t.id);
    }
    add('warning', `The organization ${org.name} has been deleted.`);
  }, [orgGone, org, navigate, queryClient]);

  const { data: workspaces = [] } = useQuery({
    queryKey: ['workspaces', org?.id],
    queryFn: () => fetchWorkspaces(org!.id),
    enabled: !!org?.id,
  });

  const { data: datasets = [] } = useQuery({
    queryKey: ['datasets', workspaceId],
    queryFn: () => fetchDatasets(workspaceId!),
    enabled: !!workspaceId,
  });

  // The person's samples, to say beside each dataset of the open workspace
  // whether they annotate or review samples in it (the same list as My
  // Assignments, so it is fetched once for both).
  const { data: mySamples } = useQuery({
    queryKey: ['my-samples-enriched'],
    queryFn: fetchMyEnrichedSamples,
    enabled: !!workspaceId,
  });
  const myRolesByDataset = useMemo(() => {
    const byDataset = new Map<string, Set<AssignmentRole>>();
    for (const s of mySamples ?? []) {
      if (s.workspace_id !== workspaceId) continue;
      let roles = byDataset.get(s.dataset_id);
      if (!roles) byDataset.set(s.dataset_id, (roles = new Set()));
      for (const r of s.my_roles) roles.add(r);
    }
    return byDataset;
  }, [mySamples, workspaceId]);

  const currentWs = workspaces.find((w) => w.id === workspaceId);
  // The workspace kind decides the words its pages use (lib/frameNaming), such as slices
  // instead of frames.
  const currentKind = currentWs ? kindOf(currentWs) : null;
  useEffect(() => {
    useWorkspaceKindStore.getState().setKind(currentKind);
  }, [currentKind]);

  // Uploads this tab is still sending. Signing out stops them (uploadStore), so the sign-out
  // button asks for confirmation first instead of discarding a long upload.
  // Only the names, so the shell does not render again at each progress step.
  const sendingNames = useUploadStore(
    useShallow((s) => Object.values(s.sending).map((u) => u.fileName)),
  );
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  function signOut() {
    // The server may have been unable to end the session; its reply says what to do then.
    void logout().then((warning) => {
      if (warning) useToastStore.getState().add('warning', warning);
    });
    void navigate('/login');
  }

  function handleLogout() {
    if (sendingNames.length > 0) setConfirmSignOut(true);
    else signOut();
  }

  function isActive(path: string) {
    return location.pathname === path;
  }
  // A page with tabs in its address (Labels, Models) is shown on any of its tabs.
  function isWithin(path: string) {
    return location.pathname === path || location.pathname.startsWith(`${path}/`);
  }

  // The sidebar's beige is darker than white, so its text is a shade darker
  // than elsewhere to stay easy to read (slate-800 is about 11:1 on it).
  const linkCls = (active: boolean) =>
    `flex items-center gap-2 rounded-r px-2.5 py-1.5 text-[0.8125rem] transition-all truncate ${
      active
        ? 'border-l-2 border-brand-600 bg-white text-brand-800 font-semibold shadow-sm -ml-px'
        : 'text-slate-800 hover:bg-white/70 hover:text-slate-950'
    }`;
  // A sidebar link's style and, for the page shown, the mark screen readers announce.
  const navProps = (active: boolean) => ({
    className: linkCls(active),
    'aria-current': active ? ('page' as const) : undefined,
  });

  // ── Breadcrumbs ──
  const crumbs: { label: string; to: string }[] = [{ label: 'Home', to: '/' }];
  if (orgSlug) {
    crumbs.push({ label: org?.name ?? orgSlug, to: `/org/${orgSlug}` });
  }
  if (orgSlug && workspaceId) {
    crumbs.push({
      label: currentWs?.name ?? 'Workspace',
      to: `/org/${orgSlug}/ws/${workspaceId}`,
    });
  }
  if (orgSlug && workspaceId && datasetId) {
    const ds = datasets.find((d) => d.id === datasetId);
    crumbs.push({
      label: ds?.name ?? 'Dataset',
      to: `/org/${orgSlug}/ws/${workspaceId}/ds/${datasetId}`,
    });
  }
  if (page.crumb) crumbs.push({ label: page.crumb, to: page.pathname });

  // The tab's title: the page, then what it belongs to ("Settings - Lab").
  useDocumentTitle(
    crumbs.length > 1
      ? crumbs
          .slice(1)
          .reverse()
          .slice(0, 2)
          .map((c) => c.label)
          .join(' - ')
      : 'Organizations',
  );

  // A name made only of spaces or invisible characters counts as no name, so the avatar and
  // the footer fall back to the email and "User".
  const hasName = !isBlankName(user?.full_name);

  return (
    <div className="flex h-screen overflow-hidden">
      {/* ─── Sidebar ─── */}
      {sidebarOpen && (
        // Below md it lies over the page, with a backdrop that closes it.
        <button
          type="button"
          aria-label="Close sidebar"
          tabIndex={-1}
          className="fixed inset-0 z-30 bg-slate-900/30 md:hidden"
          onClick={closeSidebar}
        />
      )}
      {sidebarOpen && (
        <aside
          className="fixed inset-y-0 left-0 z-40 flex w-60 max-w-[85vw] flex-col border-r border-slate-200/80 md:static md:z-auto md:max-w-none"
          style={{ background: '#ece8de' }}
        >
          {/* Logo */}
          <div className="flex h-14 items-center gap-2.5 px-4">
            <AnnotateHQLogo size={26} className="flex-shrink-0" />
            <div className="flex flex-col">
              <Link to="/" className="text-lg font-bold tracking-tight text-slate-900">
                <AnnotateHQWordmark />
              </Link>
              <span className="text-[0.6875rem] font-medium text-slate-600">
                V{__APP_VERSION__} - Research
              </span>
            </div>
          </div>

          {/* Navigation */}
          <nav className="flex-1 overflow-y-auto px-2 py-1 space-y-0.5">
            <div className="nav-section-label">Navigation</div>

            {/* Clicking these links refetches their list, so someone just added to
                an organization or given work sees it without reloading. */}
            <Link
              to="/"
              {...navProps(isActive('/'))}
              onClick={() => void queryClient.invalidateQueries({ queryKey: ['organizations'] })}
            >
              <Home size={14} className="flex-shrink-0 opacity-80" />
              Organizations
            </Link>
            <Link
              to="/assignments"
              {...navProps(isActive('/assignments'))}
              onClick={() =>
                void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] })
              }
            >
              <ClipboardList size={14} className="flex-shrink-0 opacity-80" />
              My Assignments
            </Link>

            {/* ── Root: org list ── */}
            {!orgSlug && orgs.length > 0 && (
              <>
                <div className="nav-section-label">Your Organizations</div>
                {orgs.map((o) => (
                  <Link key={o.id} to={`/org/${o.slug}`} className={linkCls(false)}>
                    <Building2 size={13} className="flex-shrink-0 opacity-75" />
                    <span className="truncate">{o.name}</span>
                    <ChevronRight size={11} className="ml-auto text-slate-500 flex-shrink-0" />
                  </Link>
                ))}
              </>
            )}

            {/* ── Inside an org ── (hidden for an organization that cannot be
                opened: its page explains why, and links to its settings would
                only show the same error) */}
            {orgSlug && !(orgUnavailable && !org) && (
              <>
                <div className="nav-section-label">Organization</div>
                <Link to={`/org/${orgSlug}`} {...navProps(isActive(`/org/${orgSlug}`))}>
                  <Building2 size={14} className="flex-shrink-0 opacity-80" />
                  <span className="truncate">{org?.name ?? orgSlug}</span>
                </Link>
                <Link to={`/org/${orgSlug}/stats`} {...navProps(isActive(`/org/${orgSlug}/stats`))}>
                  <BarChart3 size={13} className="flex-shrink-0 opacity-75" />
                  Organization statistics
                </Link>
                <Link
                  to={`/org/${orgSlug}/settings`}
                  {...navProps(isActive(`/org/${orgSlug}/settings`))}
                >
                  <Settings size={13} className="flex-shrink-0 opacity-75" />
                  Settings
                </Link>

                {/* Indented, with its left rule, to show that the workspaces
                    belong to the organization above. */}
                {workspaces.length > 0 && (
                  <div className="nav-subsection">
                    <div className="nav-section-label">Workspaces</div>
                    {workspaces.map((ws) => {
                      const wsPath = `/org/${orgSlug}/ws/${ws.id}`;
                      const wsActive = location.pathname.startsWith(wsPath);
                      return (
                        <div key={ws.id}>
                          {/* What each workspace is for, at a glance: its
                              icon (a film, or a scan) in its colour. */}
                          <Link
                            to={wsPath}
                            {...navProps(isActive(wsPath))}
                            title={`${ws.name}: ${KIND_NAMES[kindOf(ws)]}`}
                          >
                            {(() => {
                              const KindIcon = KIND_ICONS[kindOf(ws)];
                              return (
                                <span
                                  className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-sm ring-1 ring-black/10"
                                  style={{ backgroundColor: ws.color ?? '#059669' }}
                                >
                                  <KindIcon size={10} className="text-white" />
                                </span>
                              );
                            })()}
                            <span className="truncate">{ws.name}</span>
                          </Link>

                          {wsActive && ws.id === workspaceId && (
                            <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-400/60 pl-2">
                              {/* The workspace's own pages, then a thin line, then its datasets. */}
                              <div
                                className="space-y-0.5 border-b border-slate-300 pb-1"
                                data-testid="workspace-pages"
                              >
                                <Link
                                  to={`${wsPath}/labels`}
                                  {...navProps(isWithin(`${wsPath}/labels`))}
                                >
                                  <Tag size={12} className="flex-shrink-0 opacity-75" />
                                  Labels
                                </Link>
                                <Link
                                  to={`${wsPath}/models`}
                                  {...navProps(isWithin(`${wsPath}/models`))}
                                >
                                  <SlidersHorizontal
                                    size={12}
                                    className="flex-shrink-0 opacity-75"
                                  />
                                  AI Models
                                </Link>
                                {/* Every member: an annotator sees the Workspace statistics
                                    tab only. */}
                                <Link
                                  to={`${wsPath}/insights`}
                                  {...navProps(isWithin(`${wsPath}/insights`))}
                                >
                                  <ChartNoAxesCombined
                                    size={12}
                                    className="flex-shrink-0 opacity-75"
                                  />
                                  Insights
                                </Link>
                              </div>
                              <div className="space-y-0.5 pt-0.5">
                                {datasets.map((ds) => {
                                  const dsPath = `${wsPath}/ds/${ds.id}`;
                                  const roles = (['annotator', 'reviewer'] as const).filter((r) =>
                                    myRolesByDataset.get(ds.id)?.has(r),
                                  );
                                  return (
                                    <Link
                                      key={ds.id}
                                      to={dsPath}
                                      {...navProps(isActive(dsPath))}
                                      // Truncated to the sidebar's width, with the
                                      // full name on hover (names made by "One
                                      // dataset per series" differ only at the end).
                                      title={ds.name}
                                    >
                                      <span className="truncate">{ds.name}</span>
                                      {/* Whether the person annotates or reviews samples
                                        here, in the roles' colours. */}
                                      {roles.length > 0 && (
                                        <span
                                          className="ml-auto flex-shrink-0 text-[0.625rem] font-medium"
                                          data-testid="dataset-my-roles"
                                        >
                                          {roles.map((r, i) => (
                                            <span key={r}>
                                              {i > 0 && <span className="text-slate-500"> + </span>}
                                              <span
                                                className={
                                                  r === 'reviewer'
                                                    ? 'text-purple-700'
                                                    : 'text-brand-600'
                                                }
                                              >
                                                {ROLE_LABEL[r]}
                                              </span>
                                            </span>
                                          ))}
                                        </span>
                                      )}
                                    </Link>
                                  );
                                })}
                                {datasets.length === 0 && (
                                  <span className="block px-2.5 py-1 text-[0.6875rem] text-slate-600 italic">
                                    No datasets
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </nav>

          {/* ── User footer ── */}
          <div className="border-t border-slate-200/60 px-3 py-2.5 space-y-1.5">
            {user?.is_superuser && (
              <Link
                to="/admin"
                className="flex items-center gap-2 rounded px-2 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50 hover:text-amber-900 transition-colors"
              >
                <ShieldAlert size={12} className="flex-shrink-0" />
                Admin Panel
              </Link>
            )}
            <Link
              to="/account"
              className="flex items-center gap-2 rounded px-1 py-1.5 hover:bg-white/70 transition-colors group"
            >
              <div className="w-7 h-7 rounded-full bg-brand-100 flex items-center justify-center flex-shrink-0">
                <span className="text-[0.625rem] font-bold text-brand-700">
                  {initials(hasName ? user!.full_name : (user?.email ?? '?'))}
                </span>
              </div>
              <div className="flex-1 min-w-0">
                <div className="truncate text-xs font-medium text-slate-900">
                  {hasName ? user!.full_name : 'User'}
                </div>
                <div className="truncate text-[0.625rem] text-slate-900">{user?.email}</div>
              </div>
              <Settings
                size={13}
                className="text-slate-500 group-hover:text-slate-800 transition-colors flex-shrink-0"
              />
            </Link>
            <button
              onClick={handleLogout}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs font-medium text-slate-700 hover:bg-white/70 hover:text-slate-950 transition-colors"
            >
              <LogOut size={12} />
              Sign out
            </button>
          </div>
        </aside>
      )}

      {/* ─── Main content ─── */}
      <div className="flex flex-1 flex-col overflow-hidden">
        <header className="flex h-14 items-center gap-3 border-b border-slate-200 bg-white px-4">
          <button
            onClick={toggleSidebar}
            aria-label="Toggle sidebar"
            aria-expanded={sidebarOpen}
            className="text-slate-400 hover:text-slate-700 transition-colors flex-shrink-0"
          >
            <Menu size={18} />
          </button>
          <nav className="flex items-center gap-1 flex-1 min-w-0 text-sm">
            {crumbs.map((c, i) => (
              <span key={c.to} className="flex items-center gap-1 min-w-0">
                {i > 0 && <ChevronRight size={12} className="text-slate-300 flex-shrink-0" />}
                {i === crumbs.length - 1 ? (
                  <span className="font-medium text-slate-900 truncate">{c.label}</span>
                ) : (
                  <Link
                    to={c.to}
                    className="text-slate-500 hover:text-slate-700 truncate transition-colors"
                  >
                    {c.label}
                  </Link>
                )}
              </span>
            ))}
          </nav>
        </header>

        <main className="flex-1 overflow-y-auto p-4 sm:p-6">
          <Suspense fallback={<PageLoader />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      <ConfirmDialog
        open={confirmSignOut}
        onClose={() => setConfirmSignOut(false)}
        onConfirm={() => {
          setConfirmSignOut(false);
          signOut();
        }}
        title={
          sendingNames.length === 1 ? 'A file is still uploading' : 'Files are still uploading'
        }
        message={`Signing out stops ${
          sendingNames.length === 1 ? 'the upload of' : 'the uploads of'
        } ${sendingNames.join(', ')}. Nothing of a file that has not finished is kept, so it would need uploading again. Sign out anyway?`}
        confirmLabel="Sign out and stop"
        danger
      />
    </div>
  );
}
