import { Suspense } from 'react';
import {
  createBrowserRouter,
  createRoutesFromElements,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
  useLocation,
  useNavigate,
} from 'react-router';
import ErrorBoundary, { StoppedNotice } from '@/components/ErrorBoundary';
import RequireSession from '@/components/layout/RequireSession';
import AdminGuard from '@/components/layout/AdminGuard';
import AppShell from '@/components/layout/AppShell';
import BrowserNotice from '@/components/layout/BrowserNotice';
import ToastContainer from '@/components/ui/ToastContainer';
import PageLoader from '@/components/ui/PageLoader';
import { lazyWithRetry } from '@/lib/lazyRetry';
import type { PageHandle } from '@/components/layout/AppShell';

/** A page's name in the breadcrumbs (see AppShell). */
const crumb = (name: string): PageHandle => ({ crumb: name });

// Route pages are code-split: each is fetched as its own chunk on demand, so the
// initial bundle stays small and heavy page-only deps (Konva in the editor,
// Recharts in statistics) are only downloaded when that page is actually opened.
const LoginPage = lazyWithRetry(() => import('@/pages/auth/LoginPage'));
const RegisterPage = lazyWithRetry(() => import('@/pages/auth/RegisterPage'));
const OrganizationsPage = lazyWithRetry(() => import('@/pages/dashboard/OrganizationsPage'));
const WorkspacesPage = lazyWithRetry(() => import('@/pages/dashboard/WorkspacesPage'));
const DatasetsPage = lazyWithRetry(() => import('@/pages/dashboard/DatasetsPage'));
const DatasetDetailPage = lazyWithRetry(() => import('@/pages/dashboard/DatasetDetailPage'));
const LabelsPage = lazyWithRetry(() => import('@/pages/dashboard/LabelsPage'));
const ModelsPage = lazyWithRetry(() => import('@/pages/dashboard/ModelsPage'));
const InsightsPage = lazyWithRetry(() => import('@/pages/dashboard/InsightsPage'));
const OrgSettingsPage = lazyWithRetry(() => import('@/pages/dashboard/OrgSettingsPage'));
const AssignmentsPage = lazyWithRetry(() => import('@/pages/dashboard/AssignmentsPage'));
const StatisticsPage = lazyWithRetry(() => import('@/pages/dashboard/StatisticsPage'));
const AccountPage = lazyWithRetry(() => import('@/pages/dashboard/AccountPage'));
const AdminPage = lazyWithRetry(() => import('@/pages/dashboard/AdminPage'));
const AnnotationEditorPage = lazyWithRetry(() => import('@/pages/editor/AnnotationEditorPage'));

function RootLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    // A page that stopped is left like any page: the boundary starts again on
    // the next path, with no full reload of the app.
    <ErrorBoundary
      resetKey={pathname}
      fallback={(reset, error) => (
        <StoppedNotice
          error={error}
          onHome={() => {
            reset();
            void navigate('/');
          }}
        />
      )}
    >
      <BrowserNotice />
      <ToastContainer />
      <Suspense fallback={<PageLoader />}>
        <Outlet />
      </Suspense>
    </ErrorBoundary>
  );
}

// A data router (createBrowserRouter) rather than <BrowserRouter>: the editor
// uses useBlocker to stop in-app navigation from discarding unsaved
// annotations, and blocking only exists on data routers.
const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<RootLayout />}>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route
        path="/editor/:sampleId"
        element={
          <RequireSession>
            <AnnotationEditorPage />
          </RequireSession>
        }
      />
      <Route
        element={
          <RequireSession>
            <AppShell />
          </RequireSession>
        }
      >
        <Route index element={<OrganizationsPage />} />
        <Route path="assignments" element={<AssignmentsPage />} handle={crumb('My Assignments')} />
        <Route path="org/:orgSlug" element={<WorkspacesPage />} />
        <Route
          path="org/:orgSlug/settings"
          element={<OrgSettingsPage />}
          handle={crumb('Settings')}
        />
        <Route
          path="org/:orgSlug/stats"
          element={<StatisticsPage />}
          handle={crumb('Organization statistics')}
        />
        <Route path="org/:orgSlug/ws/:workspaceId" element={<DatasetsPage />} />
        <Route path="org/:orgSlug/ws/:workspaceId/ds/:datasetId" element={<DatasetDetailPage />} />
        <Route
          path="org/:orgSlug/ws/:workspaceId/labels/:section?"
          element={<LabelsPage />}
          handle={crumb('Labels')}
        />
        <Route
          path="org/:orgSlug/ws/:workspaceId/models/:section?/:view?"
          element={<ModelsPage />}
          handle={crumb('Models')}
        />
        <Route
          path="org/:orgSlug/ws/:workspaceId/insights/:view?"
          element={<InsightsPage />}
          handle={crumb('Insights')}
        />
        <Route path="account" element={<AccountPage />} handle={crumb('Account')} />
        <Route
          path="admin"
          handle={crumb('Admin')}
          element={
            <AdminGuard>
              <AdminPage />
            </AdminGuard>
          }
        />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>,
  ),
);

export default function App() {
  return <RouterProvider router={router} />;
}
