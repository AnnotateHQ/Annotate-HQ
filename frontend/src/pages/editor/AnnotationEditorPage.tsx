import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { Loader2 } from 'lucide-react';
import { EMPTY_FINAL_SET_QUESTION } from '@/api/finalSet';
import { useAnnotationStore, useEditorUIStore, type ToolId } from '@/stores/editor';
import { useScanStore } from '@/stores/editor/scanStore';
import { useEditorShortcuts } from '@/hooks/editor/useEditorShortcuts';
import { useSampleTimer } from '@/hooks/editor/useSampleTimer';
import { useTracking } from '@/hooks/useTracking';
import { loadProblemOf } from '@/lib/apiErrors';
import { sentBackNotice } from '@/lib/sentBack';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ErrorBoundary from '@/components/ErrorBoundary';
import EditorHeaderBar from '@/components/editor/EditorHeaderBar';
import EditorPlayerBar from '@/components/editor/EditorPlayerBar';
import EditorToolbar from '@/components/editor/EditorToolbar';
import EditorSidebar from '@/components/editor/EditorSidebar';
import ScanSidePanel from '@/components/editor/ScanSidePanel';
import TrackingPanel from '@/components/editor/TrackingPanel';
import DetectionPanel from '@/components/editor/DetectionPanel';
import SegmentPanel from '@/components/editor/SegmentPanel';
import KeybindModal from '@/components/editor/KeybindModal';
import OntologyModal from '@/components/editor/OntologyModal';
import SampleModal from '@/components/editor/SampleModal';
import CreateClipsDialog from '@/components/editor/CreateClipsDialog';
import { EditorLoadProblem } from '@/components/editor/EditorNotices';
import { useSampleData } from './hooks/useSampleData';
import { useEditorAccess } from './hooks/useEditorAccess';
import { useVideoState } from './hooks/useVideoState';
import { useWorkspaceSync } from './hooks/useWorkspaceSync';
import { useSaveStatus } from './hooks/useSaveStatus';
import { useAnnotationLoad } from './hooks/useAnnotationLoad';
import { useFinalSetState } from './hooks/useFinalSetState';
import { useReviewIssues } from './hooks/useReviewIssues';
import { useVideoChangeWatch } from './hooks/useVideoChangeWatch';
import { useDeletedLabels } from './hooks/useDeletedLabels';
import { useLabelLooks } from './hooks/useLabelLooks';
import { useAnnotationSave } from './hooks/useAnnotationSave';
import { useScanMeasures } from './hooks/useScanMeasures';
import { useAutosave } from './hooks/useAutosave';
import { useReadOnlyState } from './hooks/useReadOnlyState';
import { useServerRunReloads } from './hooks/useServerRunReloads';
import { usePlaybackSetup } from './hooks/usePlaybackSetup';
import { useModeFromLink } from './hooks/useModeFromLink';
import { useLeaveGuard } from './hooks/useLeaveGuard';
import { useStatusPrompt } from './hooks/useStatusPrompt';
import { unseenFinalTrackedMessage, unseenTrackedMessage } from '@/lib/trackingRun';
import EditorBanners from './components/EditorBanners';
import EditorCanvasArea from './components/EditorCanvasArea';
import SidePanelShell from './components/SidePanelShell';
import AcceptTrackedShapes from './components/AcceptTrackedShapes';
import EditorStopped from './components/EditorStopped';
import { useIsScan } from '../../stores/editor/scanStore';

/**
 * The annotation editor for one sample. The hooks are called in the order
 * their effects must run: the reset for a new sample (in useAnnotationLoad)
 * runs before the load, and before the player is set up for the sample
 * (usePlaybackSetup).
 */
export default function AnnotationEditorPage() {
  const { sampleId } = useParams<{ sampleId: string }>();
  const [showKeybinds, setShowKeybinds] = useState(false);
  const [showOntologyModal, setShowOntologyModal] = useState(false);
  const [showSampleModal, setShowSampleModal] = useState(false);
  // The Create clips dialog closes on every sample switch, including when the
  // user opens a clip it created. The page stays mounted across samples, so
  // without this the dialog would open again when the user comes back.
  const [creatingClips, setCreatingClips] = useState(false);
  const [clipsSample, setClipsSample] = useState(sampleId);
  if (clipsSample !== sampleId) {
    setClipsSample(sampleId);
    setCreatingClips(false);
  }
  // The tool that the label prompt of a two-key shortcut is open for, or null.
  const [showLabelPopover, setShowLabelPopover] = useState<ToolId | null>(null);
  // The sample on which Try again was pressed after an error: if the editor
  // stops again there, the notice says to reload the page.
  const [retried, setRetried] = useState<string | null>(null);

  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const trackingOpen = useEditorUIStore((s) => s.trackingOpen);
  const detectionOpen = useEditorUIStore((s) => s.detectionOpen);
  const segmentOpen = useEditorUIStore((s) => s.segmentOpen);
  // A CT in the 2 x 2 layout shows its other views in the working area.
  const scanLayout = useScanStore((s) => s.layout);
  const unsavedWork = useAnnotationStore((s) => s.isDirty);
  const isSaving = useAnnotationStore((s) => s.isSaving);

  const data = useSampleData(sampleId);
  const { sample, dataset, labels } = data;
  const access = useEditorAccess(sampleId, sample, dataset);
  const { currentUserId, isAnnotator, isReviewer, canManage, canReviewFinal } = access;
  const video = useVideoState(dataset);
  const isScan = useIsScan();
  useWorkspaceSync(dataset?.workspace_id, access.editorWorkspace);
  useTracking(sampleId, labels);
  useScanMeasures(sampleId, dataset?.media_kind === 'ct', currentUserId);

  // The editor uses a smaller font scale than the rest of the app (editor-scale
  // in index.css), because larger controls would only take room from the
  // picture. Both scales still grow with the window on large screens (--ui-scale).
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('editor-scale');
    return () => root.classList.remove('editor-scale');
  }, []);

  // A CT scan is shown dark, as in radiology viewers: editor-dark on the page
  // turns on the dark: styles (tailwind.config.ts) of everything the editor
  // shows, its dialogs, menus and messages included.
  useEffect(() => {
    if (!isScan) return;
    const root = document.documentElement;
    root.classList.add('editor-dark');
    return () => root.classList.remove('editor-dark');
  }, [isScan]);

  const status = useSaveStatus();
  const load = useAnnotationLoad({
    sampleId,
    sample,
    sampleError: data.sampleError,
    labels,
    currentUserId,
    status,
  });
  const { hasFinalSet, approveBlocked } = useFinalSetState({
    sampleId,
    sample,
    currentUserId,
    canReviewFinal,
    hydratedSample: load.hydratedSample,
  });
  const issues = useReviewIssues({ sampleId, sample, currentUserId, isReviewer, canReviewFinal });
  // The user's active time on the sample, summed across visits. It is counted
  // only while the sample is open in the editor: not while it loads, on an
  // error page, or after the user has lost access to it.
  const { priorSeconds } = useSampleTimer(
    sampleId,
    !!sample && !!dataset && !load.accessLost && !data.sampleGone,
    data.checkAccess,
  );
  const videoWatch = useVideoChangeWatch(sampleId, dataset, load.hydratedSample);
  useLabelLooks(labels, data.labelsLoaded);
  useDeletedLabels({
    sampleId,
    hydratedSample: load.hydratedSample,
    labels,
    labelsLoaded: data.labelsLoaded,
    currentUserId,
    hasFinalSet,
  });

  // Once a sample is in review or approved, it is read-only for its annotators:
  // the server refuses their writes until a reviewer sends it back. Reviewers,
  // and managers who do not annotate the sample, can still edit, since building
  // the final set is the purpose of review. A manager who annotates the sample
  // counts as one of its annotators here.
  const reviewLocked =
    !!sample &&
    isAnnotator &&
    !isReviewer &&
    (sample.status === 'review' || sample.status === 'approved');
  // An approved sample is read-only for everyone, its reviewers and managers
  // included: the server accepts no save on it until its review is re-opened.
  const approvedLocked = sample?.status === 'approved';
  // Who can move the sample back to review, as on the dataset page: one of its
  // reviewers, or a manager who is not annotating it.
  const mayReopenReview = isReviewer || (canManage && !isAnnotator);

  const saving = useAnnotationSave({
    sampleId,
    datasetId: data.datasetId,
    currentUserId,
    labels,
    load,
    status,
    video: videoWatch,
    context: {
      hasFinalSet,
      noAnnotator: access.noAnnotator,
      reviewLocked: reviewLocked || approvedLocked,
      sampleGone: data.sampleGone,
      accessLost: load.accessLost,
    },
  });
  const pendingFrame = useReadOnlyState({
    sampleGone: data.sampleGone,
    video,
    mediaKind: dataset?.media_kind,
    videoChange: videoWatch.videoChange,
    reviewLocked,
    approvedLocked,
    mayReopenReview,
    sampleStatus: sample?.status,
    loadingAnnotations: load.loadingAnnotations,
    serverChanging: saving.serverChanging,
    busyWords: saving.busyWords,
  });
  const runs = useServerRunReloads({
    sampleId,
    currentUserId,
    unsavedWork,
    isSaving,
    reloadFromServer: saving.reloadFromServer,
  });
  usePlaybackSetup({
    sample,
    dataset,
    sampleFresh: data.sampleFresh,
    sampleFetching: data.sampleFetching,
  });
  // After the reset for a new sample and the workspace's own reset of the mode.
  useModeFromLink(sampleId, dataset?.workspace_id);
  useLeaveGuard();
  const statusPrompt = useStatusPrompt({
    sampleId,
    sample,
    currentUserId,
    isAnnotator,
    isReviewer,
    seesAllLayers: access.seesAllLayers,
    assignmentsFetched: access.assignmentsFetched,
    refetchSample: data.refetchSample,
    refetchAssignments: access.refetchAssignments,
    handleSave: saving.handleSave,
    saveDone: saving.saveDone,
    visitRef: load.visitRef,
    onAsk: () => setShowSampleModal(false),
  });
  useEditorShortcuts({
    labels,
    showLabelPopover,
    setShowLabelPopover,
    setShowKeybinds,
    handleSave: saving.handleSave,
    currentUserId,
  });
  useAutosave({
    sampleId,
    handleSave: saving.handleSave,
    paused:
      reviewLocked ||
      approvedLocked ||
      data.sampleGone ||
      status.staleSave ||
      !!videoWatch.videoChange ||
      saving.serverChanging ||
      saving.reloading ||
      load.loadingAnnotations,
  });

  if (data.sampleLoading || data.datasetLoading) {
    return (
      <div className="h-screen bg-[#f0f0f0] dark:bg-gray-950 flex items-center justify-center">
        <Loader2 className="animate-spin text-gray-500 dark:text-gray-400" size={32} />
      </div>
    );
  }

  if (!sample || !dataset) {
    const err = data.sampleError ?? data.datasetError;
    return (
      <EditorLoadProblem
        problem={err ? loadProblemOf(err) : 'failed'}
        retrying={data.sampleFetching}
        onRetry={() => {
          void data.refetchSample();
          if (data.datasetId) void data.refetchDataset();
        }}
        datasetHref={access.datasetHref}
      />
    );
  }

  const sidePanels = workspaceMode === 'standard';
  const prompt = statusPrompt.prompt;

  return (
    // A panel or the picture that stops because of an error leaves the page's
    // hooks and the editor's stores as they are, so unsaved work can still be
    // saved before trying again.
    <ErrorBoundary
      resetKey={sample.id}
      fallback={(reset) => (
        <EditorStopped
          onSave={saving.handleSave}
          onRetry={() => {
            setRetried(sample.id);
            reset();
          }}
          saveError={status.saveError}
          tried={retried === sample.id}
        />
      )}
    >
      <div className="h-screen flex flex-col bg-[#f0f0f0] dark:bg-gray-950 text-gray-800 dark:text-gray-100 overflow-hidden select-none">
        <EditorHeaderBar
          dataset={dataset}
          datasetHref={access.datasetHref}
          sample={sample}
          handleSave={saving.handleSave}
          lastSaveTime={status.lastSaveTime}
          saveError={status.saveError}
          priorSeconds={priorSeconds}
          canManage={canManage}
          setShowLabelPopover={setShowLabelPopover}
          setShowSampleModal={setShowSampleModal}
          setShowOntologyModal={setShowOntologyModal}
          setShowKeybinds={setShowKeybinds}
        />

        <EditorBanners
          sample={sample}
          video={video}
          videoChange={videoWatch.videoChange}
          unsavedWork={unsavedWork}
          onReloadForNewVideo={videoWatch.reloadForNewVideo}
          sampleGone={data.sampleGone}
          accessLost={load.accessLost}
          // A sample sent back by a reviewer shows a notice to its annotators
          // until they mark their part complete again.
          sentBack={sentBackNotice(sample, currentUserId, isAnnotator)}
          openIssueCount={issues.openIssueCount}
          onShowIssues={issues.showIssues}
          reviewLocked={reviewLocked || approvedLocked}
          mayReopenReview={mayReopenReview}
          saveError={status.saveError}
          staleSave={
            status.staleSave
              ? {
                  storedBeforeStale: status.storedBeforeStale,
                  lastSaveUncertain: status.lastSaveUncertain,
                  disabled: isSaving || saving.reloading,
                  onLoadNewer: () => void saving.reloadFromServer(),
                  onSaveMine: () => void saving.handleSave({ force: true }),
                }
              : null
          }
          loading={
            !reviewLocked && load.loadingAnnotations
              ? {
                  failed: load.annotationsFailed || data.labelsFailed,
                  onRetry: () => {
                    void load.refetchAnnotations();
                    if (data.labelsFailed) void data.refetchLabels();
                  },
                }
              : null
          }
        />

        <EditorPlayerBar labels={labels} />

        <div className="flex flex-1 overflow-hidden">
          <EditorToolbar
            workspaceId={dataset.workspace_id}
            showLabelPopover={showLabelPopover}
            setShowLabelPopover={setShowLabelPopover}
            onCreateClips={
              canManage && sample.sample_type !== 'keyframes'
                ? () => setCreatingClips(true)
                : undefined
            }
            detecting={runs.detectingNow}
          />
          {sidePanels && trackingOpen && (
            <SidePanelShell
              title="Track"
              onClose={() => useEditorUIStore.getState().setTrackingOpen(false)}
            >
              <TrackingPanel
                key={sample.id}
                sample={sample}
                save={saving.save}
                accepting={saving.runAccept}
              />
            </SidePanelShell>
          )}
          {sidePanels && segmentOpen && video.scanMeta && (
            <SidePanelShell
              title="TotalSegmentator"
              onClose={() => useEditorUIStore.getState().setSegmentOpen(false)}
            >
              <SegmentPanel
                key={sample.id}
                sample={sample}
                labels={labels}
                run={runs.segment}
                save={saving.save}
                unseenShapes={runs.unseenShapes}
                onShowShapes={saving.save}
              />
            </SidePanelShell>
          )}
          {sidePanels && detectionOpen && (
            <SidePanelShell
              title="Detect"
              onClose={() => useEditorUIStore.getState().setDetectionOpen(false)}
            >
              {/* Saving is enough to show the detected boxes: useServerRunReloads
                loads them once there is no unsaved work. */}
              <DetectionPanel
                key={sample.id}
                sample={sample}
                workspaceId={dataset.workspace_id}
                labels={labels}
                run={runs.detection}
                save={saving.save}
                unseenBoxes={runs.unseenBoxes}
                onShowBoxes={saving.save}
              />
            </SidePanelShell>
          )}

          <EditorCanvasArea
            sample={sample}
            dataset={dataset}
            video={video}
            showLabelPopover={showLabelPopover}
            isSuperuser={access.isSuperuser}
            runs={runs}
            pendingFrame={pendingFrame}
            labels={labels}
            save={saving.save}
            currentUserId={currentUserId}
          />

          {/* For a CT scan: the window settings and the coronal and sagittal views. */}
          {video.scanMeta && scanLayout !== 'grid' && (
            <aside aria-label="Scan views" className="flex-shrink-0 min-h-0">
              <ScanSidePanel meta={video.scanMeta} />
            </aside>
          )}

          <EditorSidebar
            dataset={dataset}
            sample={sample}
            openIssueCount={issues.openIssueCount}
            canSeeAgreement={access.canSeeAgreement}
            finalSet={
              canReviewFinal
                ? { canManage, onAction: saving.runFinalAction }
                : access.assignmentsLoaded
                  ? null
                  : undefined
            }
            save={saving.save}
          />
        </div>

        <AcceptTrackedShapes
          paused={saving.serverChanging || runs.reloadAfterTrack}
          sampleId={sampleId}
        />

        {creatingClips && (
          <CreateClipsDialog
            sample={sample}
            onClose={() => setCreatingClips(false)}
            save={saving.save}
            workspaceId={canManage && access.seesAllLayers ? dataset.workspace_id : null}
          />
        )}

        <ConfirmDialog
          open={statusPrompt.emptyApprove.open}
          onClose={statusPrompt.emptyApprove.close}
          onConfirm={statusPrompt.emptyApprove.approve}
          title="Approve with an empty final set?"
          message={EMPTY_FINAL_SET_QUESTION}
          confirmLabel="Approve anyway"
        />

        <ConfirmDialog
          open={statusPrompt.unseenTracked.count > 0}
          onClose={statusPrompt.unseenTracked.close}
          onConfirm={statusPrompt.unseenTracked.complete}
          title="Tracked shapes not added yet"
          message={unseenTrackedMessage(statusPrompt.unseenTracked.count)}
          confirmLabel="Mark complete anyway"
        />

        <ConfirmDialog
          open={statusPrompt.unseenFinal.count > 0}
          onClose={statusPrompt.unseenFinal.close}
          onConfirm={statusPrompt.unseenFinal.approve}
          title="Tracked shapes not added yet"
          message={unseenFinalTrackedMessage(statusPrompt.unseenFinal.count)}
          confirmLabel="Approve anyway"
        />

        {showKeybinds && <KeybindModal onClose={() => setShowKeybinds(false)} />}

        {showOntologyModal && (
          <OntologyModal
            labels={labels}
            datasetName={dataset.name}
            onClose={() => setShowOntologyModal(false)}
          />
        )}

        {showSampleModal && (
          <SampleModal
            sample={sample}
            dataset={dataset}
            isAnnotator={isAnnotator}
            isReviewer={isReviewer}
            statusPending={statusPrompt.statusPending}
            onTransition={(s) => void statusPrompt.transition(s)}
            approveBlocked={approveBlocked}
            mayReopenReview={mayReopenReview}
            onClose={() => setShowSampleModal(false)}
          />
        )}

        {prompt && (
          <ConfirmDialog
            open
            onClose={prompt.close}
            onConfirm={prompt.start}
            title="Change Sample Status"
            message={prompt.question}
            confirmLabel={prompt.label}
            cancelLabel="Keep Current"
            loading={statusPrompt.statusPending}
          />
        )}
      </div>
    </ErrorBoundary>
  );
}
