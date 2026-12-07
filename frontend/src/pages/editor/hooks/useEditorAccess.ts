import { useQuery } from '@tanstack/react-query';
import type { Dataset, Sample } from '@/types';
import { listAssignments } from '@/api/agreement';
import { fetchWorkspace } from '@/api/workspaces';
import { fetchOrganizations } from '@/api/organizations';
import { useAuthStore } from '@/stores/authStore';
import { isManagerRole } from '@/lib/roles';

/**
 * The user's relation to the sample open in the editor: whether they annotate
 * or review it and whether they manage its organization. These decide what the
 * page offers them.
 */
export function useEditorAccess(
  sampleId: string | undefined,
  sample: Sample | undefined,
  dataset: Dataset | undefined,
) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const isSuperuser = useAuthStore((s) => !!s.user?.is_superuser);

  // For an annotator, the server returns only their own assignment rows. They
  // are fetched again every time the editor opens and on window focus, because
  // assignments can change in the meantime.
  const {
    data: myAssignments = [],
    isFetched: assignmentsFetched,
    isSuccess: assignmentsLoaded,
    refetch: refetchAssignments,
  } = useQuery({
    queryKey: ['sample-assignments', sampleId],
    queryFn: () => listAssignments(sampleId!),
    enabled: !!sampleId,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const isAnnotator =
    !!sample &&
    !!currentUserId &&
    (sample.assigned_to_id === currentUserId ||
      myAssignments.some((a) => a.user_id === currentUserId && a.role === 'annotator'));
  const isReviewer =
    !!sample &&
    !!currentUserId &&
    (sample.reviewer_id === currentUserId ||
      myAssignments.some((a) => a.user_id === currentUserId && a.role === 'reviewer'));
  // With no annotator assigned, the final set is built from whoever annotated
  // the sample, so a save of anyone's work changes what it is built from.
  const noAnnotator =
    !!sample && !sample.assigned_to_id && !myAssignments.some((a) => a.role === 'annotator');

  const workspaceId = dataset?.workspace_id;
  const { data: editorWorkspace } = useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => fetchWorkspace(workspaceId!),
    enabled: !!workspaceId,
  });
  const { data: myOrgs = [] } = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
  });
  const myOrg = myOrgs.find((o) => o.id === editorWorkspace?.organization_id);
  // Owners, admins and managers of the dataset's organization, and superusers,
  // can use manager-only actions such as fine-tuning a model.
  const canManage = isSuperuser || isManagerRole(myOrg?.my_role);

  // Agreement is shown to whoever reviews the sample, never to someone who
  // annotates it, whatever their role in the workspace: seeing how far they
  // agree with the others while they work would influence their work. It stays
  // hidden until the assignments have loaded (and if they failed to load), so
  // it never appears briefly to an annotator.
  const canSeeAgreement = assignmentsLoaded && !isAnnotator && (isReviewer || canManage);
  // Whoever sees every layer, as the server decides
  // (access.roles_can_see_all_layers): the sample's reviewer, or a manager who
  // is not annotating it. Approving asks them about an empty final set.
  const seesAllLayers = assignmentsLoaded && (isReviewer || (canManage && !isAnnotator));
  // The final set (the Final tab) is for the sample's reviewer only. A manager
  // or admin who does not review the sample does not get it.
  const canReviewFinal = assignmentsLoaded && isReviewer;

  // The back arrow leads to this sample's dataset rather than back through the
  // browser's history, which may lead to an unrelated or deleted page. Undefined
  // until the workspace and organization are known; until then the header's
  // back arrow goes back in the browser's history.
  const datasetHref =
    myOrg?.slug && editorWorkspace && dataset
      ? `/org/${myOrg.slug}/ws/${editorWorkspace.id}/ds/${dataset.id}`
      : undefined;

  return {
    currentUserId,
    isSuperuser,
    myAssignments,
    assignmentsFetched,
    assignmentsLoaded,
    refetchAssignments,
    isAnnotator,
    isReviewer,
    noAnnotator,
    editorWorkspace,
    canManage,
    canSeeAgreement,
    seesAllLayers,
    canReviewFinal,
    datasetHref,
  };
}
