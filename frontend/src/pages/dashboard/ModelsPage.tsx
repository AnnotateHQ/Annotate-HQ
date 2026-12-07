import type { ReactNode } from 'react';
import { useParams, Link, Navigate, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Flag,
  FolderDown,
  Hourglass,
  Shapes,
  SlidersHorizontal,
  Type,
} from 'lucide-react';
import { fetchLabels } from '../../api/labels';
import { listDetectors, listFinetuneModels } from '../../api/ai';
import { fetchOrganizations } from '@/api/organizations';
import { isManagerRole } from '@/lib/roles';
import { useAuthStore } from '@/stores/authStore';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import Tabs from '@/components/ui/Tabs';
import { useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import ShapeModels, { type ShapeView } from '@/components/dashboard/ShapeModels';
import TrainingExportPanel from '@/components/dashboard/TrainingExportPanel';
import { eventWords } from '@/lib/eventWords';
import { yoloModelsKey } from '@/lib/yoloTraining';

type Section = 'shapes' | 'events' | 'text' | 'export';
const SECTIONS: Section[] = ['shapes', 'events', 'text', 'export'];
const VIEWS: ShapeView[] = ['in-use', 'models', 'train', 'upload'];

/**
 * The workspace's models, by what they annotate: shapes (SAM2 and YOLOX), events and text (to
 * come), and the export of its annotations for training elsewhere.
 */
export default function ModelsPage() {
  const { orgSlug, workspaceId, section, view } = useParams<{
    orgSlug: string;
    workspaceId: string;
    section?: string;
    view?: string;
  }>();
  const navigate = useNavigate();
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  const base = `/org/${orgSlug}/ws/${workspaceId}/models`;
  const words = eventWords(route.workspace?.kind === 'ct');

  const {
    data: labels,
    isError: labelsFailed,
    refetch: refetchLabels,
  } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId!),
    enabled: !!workspaceId,
  });
  // The same query keys as ShapeModels, so the cache is shared. Here they only feed the counts.
  const { data: sam2Models = [] } = useQuery({
    queryKey: ['finetune-models', workspaceId],
    queryFn: () => listFinetuneModels(workspaceId!),
    enabled: !!workspaceId,
  });
  const { data: detectors = [] } = useQuery({
    queryKey: yoloModelsKey(workspaceId ?? ''),
    queryFn: () => listDetectors(workspaceId!),
    enabled: !!workspaceId,
  });

  // Owners, admins and managers (and superusers) train, choose and delete models.
  const isSuperuser = useAuthStore((s) => !!s.user?.is_superuser);
  const { data: orgs = [] } = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
  });
  const canManage = isSuperuser || isManagerRole(orgs.find((o) => o.slug === orgSlug)?.my_role);

  const current: Section = SECTIONS.includes(section as Section) ? (section as Section) : 'shapes';
  const shapeView: ShapeView = VIEWS.includes(view as ShapeView) ? (view as ShapeView) : 'in-use';
  const go = (path: string) => void navigate(path, { replace: true });

  if (route.redirectTo) return <Navigate to={route.redirectTo} replace />;
  if (route.problem)
    return (
      <ResourceProblem
        kind={route.problem.kind}
        error={route.problem.error}
        onRetry={route.problem.retry}
        back={
          route.problem.kind === 'workspace' && route.org
            ? { to: `/org/${orgSlug}`, label: `Back to ${route.org.name}` }
            : undefined
        }
      />
    );
  if (!route.ready) return <PageLoader />;
  // Managers make training exports, as they train models.
  if (current === 'export' && !canManage && orgs.length > 0)
    return <Navigate to={`${base}/shapes`} replace />;

  const count = sam2Models.length + detectors.length;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <Link
        to={`/org/${orgSlug}/ws/${workspaceId}`}
        className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-slate-600 transition-colors"
      >
        <ArrowLeft size={12} /> Datasets
      </Link>

      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-50">
          <SlidersHorizontal size={16} className="text-brand-600" />
        </div>
        <h2 className="section-heading text-base">Models</h2>
      </div>

      <Tabs
        label="Kinds of models"
        value={current}
        onChange={(s) => go(`${base}/${s}`)}
        tabs={[
          { key: 'shapes', label: 'Shape', icon: Shapes, count: count || undefined },
          { key: 'events', label: words.label, icon: Flag, tag: 'To come' },
          { key: 'text', label: 'Text', icon: Type, tag: 'To come' },
          ...(canManage
            ? [{ key: 'export' as const, label: 'Export for training', icon: FolderDown }]
            : []),
        ]}
      />

      {!labels ? (
        current !== 'shapes' && current !== 'export' ? null : labelsFailed ? (
          <div role="alert" className="page-section px-5 py-6 text-center text-xs text-red-700">
            The labels could not be loaded.{' '}
            <button type="button" className="underline" onClick={() => void refetchLabels()}>
              Try again
            </button>
          </div>
        ) : (
          <PageLoader />
        )
      ) : (
        workspaceId && (
          // Stays mounted on the other tabs, so a training or an upload under way keeps going.
          <div hidden={current !== 'shapes'}>
            <ShapeModels
              workspaceId={workspaceId}
              labels={labels}
              canManage={canManage}
              view={shapeView}
              onView={(v) => go(`${base}/shapes/${v}`)}
            />
          </div>
        )
      )}

      {current === 'events' && (
        <ToCome>
          Models that mark {words.many} along a {route.workspace?.kind === 'ct' ? 'scan' : 'video'}.
        </ToCome>
      )}

      {current === 'text' && (
        <ToCome>Models for text labels, such as vision-language models.</ToCome>
      )}

      {current === 'export' && canManage && workspaceId && labels && (
        <TrainingExportPanel workspaceId={workspaceId} labels={labels} />
      )}
    </div>
  );
}

function ToCome({ children }: { children: ReactNode }) {
  return (
    <div className="page-section px-6 py-12 text-center">
      <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50">
        <Hourglass size={20} className="text-amber-600" />
      </div>
      <p className="text-sm font-medium text-slate-800">To come</p>
      <p className="mt-1 text-xs text-slate-500">{children}</p>
    </div>
  );
}
