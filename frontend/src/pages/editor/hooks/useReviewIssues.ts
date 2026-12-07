import { useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Sample } from '@/types';
import { listReviews } from '@/api/reviews';
import { useEditorUIStore } from '@/stores/editor';

interface ReviewIssuesOptions {
  sampleId: string | undefined;
  sample: Sample | undefined;
  currentUserId: string | undefined;
  isReviewer: boolean;
  canReviewFinal: boolean;
}

/** Expands the sidebar and switches it to the given tab. */
function showTab(tab: 'issues' | 'final') {
  const ui = useEditorUIStore.getState();
  ui.setSidebarTab(tab);
  ui.setSidebarCollapsed(false);
}

/**
 * The review issues on the sample: their count, their regions and frames for
 * the canvas and the timeline, and the sidebar tab the sample opens on.
 */
export function useReviewIssues({
  sampleId,
  sample,
  currentUserId,
  isReviewer,
  canReviewFinal,
}: ReviewIssuesOptions) {
  const { data: reviews = [] } = useQuery({
    queryKey: ['reviews', sampleId],
    queryFn: () => listReviews(sampleId!),
    enabled: !!sampleId,
  });
  const openIssueCount = useMemo(() => reviews.filter((r) => !r.resolved).length, [reviews]);

  // The sample opens on the Issues tab when someone else left unresolved
  // issues on it: a reviewer's comment is usually why the sample was sent back,
  // and a badge on the third tab is easy to miss. This happens once per sample;
  // after that the user chooses the tab.
  const issuesShownFor = useRef<string | null>(null);
  useEffect(() => {
    // Wait until the signed-in user is known. Otherwise every issue, including
    // the user's own, would count as someone else's.
    if (!sampleId || !currentUserId || issuesShownFor.current === sampleId) return;
    const fromOthers = reviews.some((r) => !r.resolved && r.created_by_id !== currentUserId);
    if (!fromOthers) return;
    issuesShownFor.current = sampleId;
    showTab('issues');
  }, [sampleId, reviews, currentUserId]);

  // For the sample's reviewer, or anyone who can review the final set and opens
  // a sample in review, the sample opens on the Final tab once, unless the
  // Issues tab was opened first. Otherwise a manager keeps the tab they had.
  const finalShownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!sampleId || !canReviewFinal || !sample) return;
    if (!isReviewer && sample.status !== 'review') return;
    if (finalShownFor.current === sampleId) return;
    finalShownFor.current = sampleId;
    if (issuesShownFor.current === sampleId) return;
    showTab('final');
  }, [sampleId, canReviewFinal, sample, isReviewer]);

  // The regions marked by issues, for the canvas, and the frames of the
  // unresolved ones, so the timeline shows where a reviewer was looking.
  useEffect(() => {
    const regions = reviews
      .filter(
        (
          r,
        ): r is typeof r & {
          frame_number: number;
          region: { x: number; y: number; width: number; height: number };
        } =>
          r.frame_number != null &&
          r.region != null &&
          typeof r.region === 'object' &&
          'x' in r.region,
      )
      .map((r) => ({
        id: r.id,
        frameNumber: r.frame_number,
        x: Number(r.region.x),
        y: Number(r.region.y),
        width: Number(r.region.width),
        height: Number(r.region.height),
        resolved: r.resolved,
        text: r.comments?.[0]?.text ?? '',
      }));
    const ui = useEditorUIStore.getState();
    ui.setIssueRegions(regions);
    ui.setOpenIssueFrames(
      reviews
        .filter((r) => !r.resolved && r.frame_number != null)
        .map((r) => r.frame_number as number),
    );
  }, [reviews]);

  // The store outlives the page, so the issue marks are cleared on leaving.
  // Otherwise the next sample opened would show them.
  useEffect(
    () => () => {
      const ui = useEditorUIStore.getState();
      ui.setIssueRegions([]);
      ui.setOpenIssueFrames([]);
    },
    [],
  );

  return { openIssueCount, showIssues: () => showTab('issues') };
}
