import type { ReactNode } from 'react';
import type { Sample } from '@/types';
import type { VideoChange } from '@/lib/videoIdentity';
import type { SentBack } from '@/lib/sentBack';
import {
  AccessLostBanner,
  SampleGoneBanner,
  SentBackBanner,
  VideoReplacedBanner,
} from '@/components/editor/EditorNotices';
import { APPROVED_REOPEN_WORDS, processingWords, RETIMING_WORDS } from '../editorWords';
import type { VideoState } from '../hooks/useVideoState';

const TONES = {
  slate:
    'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-gray-800 text-slate-700 dark:text-slate-200',
  amber:
    'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 text-amber-900 dark:text-amber-100',
  red: 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950 text-red-900 dark:text-red-100',
} as const;

const BUTTON_TONES = {
  slate: 'border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-gray-700',
  amber: 'border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-amber-900',
  red: 'border-red-300 dark:border-red-700 hover:bg-red-100 dark:hover:bg-red-950',
} as const;

/** One notice strip under the header. */
function Strip({
  tone,
  alert = false,
  children,
}: {
  tone: keyof typeof TONES;
  /** The strip reports an error (role "alert") rather than a state (role "status"). */
  alert?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      role={alert ? 'alert' : 'status'}
      className={`flex flex-wrap items-center gap-3 border-b px-4 py-1.5 text-xs ${TONES[tone]}`}
    >
      {children}
    </div>
  );
}

function StripButton({
  tone,
  disabled,
  onClick,
  children,
}: {
  tone: keyof typeof BUTTON_TONES;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded border bg-white dark:bg-gray-800 px-2 py-0.5 font-medium ${BUTTON_TONES[tone]}`}
    >
      {children}
    </button>
  );
}

/**
 * The strips under the editor's header: why the last save failed, what is
 * wrong with the sample, its video or the person's access, why the page is
 * read-only, and what the last save left to decide.
 */
export default function EditorBanners({
  sample,
  video,
  videoChange,
  unsavedWork,
  onReloadForNewVideo,
  sampleGone,
  accessLost,
  sentBack,
  openIssueCount,
  onShowIssues,
  reviewLocked,
  mayReopenReview,
  saveError,
  staleSave,
  loading,
}: {
  sample: Sample;
  video: VideoState;
  videoChange: VideoChange | null;
  unsavedWork: boolean;
  onReloadForNewVideo: () => void;
  sampleGone: boolean;
  accessLost: boolean;
  sentBack: SentBack | null;
  openIssueCount: number;
  onShowIssues: () => void;
  /** The sample is read-only for this user because it is in review or approved. */
  reviewLocked: boolean;
  /** The user can re-open the review of an approved sample. */
  mayReopenReview: boolean;
  /** Why the last save was refused or failed, or null. */
  saveError: string | null;
  /** The last save was refused as stale: the two ways on. */
  staleSave: {
    storedBeforeStale: [number, number] | null;
    lastSaveUncertain: boolean;
    disabled: boolean;
    onLoadNewer: () => void;
    onSaveMine: () => void;
  } | null;
  /** The saved annotations are still loading, or failed to. */
  loading: { failed: boolean; onRetry: () => void } | null;
}) {
  return (
    <>
      {/* In full, whatever the width of the window: the header only says
          "Not saved". A stale save has its own strip, which says it all. */}
      {saveError && !staleSave && (
        <Strip tone="red" alert>
          {saveError}
        </Strip>
      )}
      {videoChange && (
        <VideoReplacedBanner
          change={videoChange}
          unsaved={unsavedWork}
          workable={!video.failedLock}
          onReload={onReloadForNewVideo}
        />
      )}
      {sampleGone && <SampleGoneBanner />}
      {video.processing && <Strip tone="slate">{processingWords(video.isScan)}</Strip>}
      {video.retiming && <Strip tone="amber">{RETIMING_WORDS}</Strip>}
      {video.failed && (
        <Strip tone="red" alert>
          {video.failedText}
        </Strip>
      )}
      {accessLost && <AccessLostBanner />}
      {sentBack && (
        <SentBackBanner notice={sentBack} openIssues={openIssueCount} onShowIssues={onShowIssues} />
      )}
      {reviewLocked && (
        <Strip tone="amber">
          {mayReopenReview && sample.status === 'approved'
            ? APPROVED_REOPEN_WORDS
            : `This sample is ${sample.status === 'approved' ? 'approved' : 'under review'}, so it is ` +
              'read-only for you. A reviewer can send it back if changes are needed.'}
        </Strip>
      )}
      {staleSave && (
        <Strip tone="amber" alert>
          <span>
            These annotations were changed in another tab, on another device or by a detection run
            since this page loaded them, so{' '}
            {staleSave.storedBeforeStale
              ? `the rest of this save was refused (${staleSave.storedBeforeStale[0].toLocaleString()} of ${staleSave.storedBeforeStale[1].toLocaleString()} changes were stored first).`
              : 'this save was refused.'}{' '}
            {staleSave.lastSaveUncertain &&
              'Your previous save got no answer and may have been stored, in which case the ' +
                'newer version is your own. '}
            Load the newer version (your unsaved changes here are lost), or save yours over it.
          </span>
          <StripButton tone="amber" disabled={staleSave.disabled} onClick={staleSave.onLoadNewer}>
            Load the newer version
          </StripButton>
          <StripButton tone="amber" disabled={staleSave.disabled} onClick={staleSave.onSaveMine}>
            Save mine over it
          </StripButton>
        </Strip>
      )}
      {loading && (
        <Strip tone="slate">
          {/* The annotations need the labels for their names, so a failure to load
              the labels also stops the load and shows this same message. */}
          {loading.failed ? (
            <>
              <span>
                The saved annotations could not be loaded, so editing is paused to keep them safe.
              </span>
              <StripButton tone="slate" onClick={loading.onRetry}>
                Retry
              </StripButton>
            </>
          ) : (
            <span>Loading saved annotations. Editing starts once they are in.</span>
          )}
        </Strip>
      )}
    </>
  );
}
