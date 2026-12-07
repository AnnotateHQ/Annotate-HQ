import { Loader2 } from 'lucide-react';
import { Link } from 'react-router';
import { sentBackText, type SentBack } from '@/lib/sentBack';
import type { LoadProblem } from '@/lib/apiErrors';
import type { VideoChange } from '@/lib/videoIdentity';
import { useIsScan } from '@/stores/editor/scanStore';
import { useFrameNaming } from '@/lib/frameNaming';

/**
 * The strips the editor shows under its header, and the page it shows when
 * the sample cannot be opened at all. Kept apart from the page so each can be
 * tested on its own.
 */

/** Shown to the annotator when a reviewer has sent the sample back, with a
 *  button that opens the open issues. */
export function SentBackBanner({
  notice,
  openIssues,
  onShowIssues,
}: {
  notice: SentBack;
  openIssues: number;
  onShowIssues: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-4 py-1.5 text-xs text-amber-900 dark:text-amber-100"
    >
      <span>
        {sentBackText(notice)}.{' '}
        {openIssues > 0
          ? `Open issues: ${openIssues}.`
          : 'No open issues were left on it: ask the reviewer what to change if it is not clear.'}
      </span>
      {openIssues > 0 && (
        <button
          type="button"
          onClick={onShowIssues}
          className="rounded border border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-800 px-2 py-0.5 font-medium hover:bg-amber-100 dark:hover:bg-amber-900"
        >
          Show the issues
        </button>
      )}
    </div>
  );
}

/** A background refresh was refused (403): the user was unassigned or their
 *  role changed while the page was open. The page and its unsaved work stay. */
export function AccessLostBanner() {
  return (
    <div
      role="alert"
      className="border-b border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950 px-4 py-1.5 text-xs text-red-900 dark:text-red-100"
    >
      You no longer have access to this sample (you were unassigned or your role changed). Your
      unsaved changes stay on this page; ask a manager to restore your access, then save.
    </div>
  );
}

/** The sample (or its dataset or organization) was deleted while the page was
 *  open. The page keeps showing its content, but nothing more can be saved. */
export function SampleGoneBanner() {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 border-b border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950 px-4 py-1.5 text-xs text-red-900 dark:text-red-100"
    >
      <span>
        This sample no longer exists (it, its dataset or its organization was deleted). Your unsaved
        changes cannot be saved.
      </span>
      <Link
        to="/assignments"
        className="rounded border border-red-300 dark:border-red-700 bg-white dark:bg-gray-800 px-2 py-0.5 font-medium hover:bg-red-100 dark:hover:bg-red-950"
      >
        Go to My Assignments
      </Link>
    </div>
  );
}

const VIDEO_CHANGE_TEXT: Record<VideoChange, { what: string; shapes: string; reload: string }> = {
  arrived: {
    what: 'A video was uploaded to this dataset after this page opened.',
    shapes:
      'Your unsaved shapes were drawn with no picture under them and cannot be saved onto it.',
    reload: 'Reload to work on the video.',
  },
  replaced: {
    what: "This sample's video was replaced since this page loaded it.",
    shapes: 'Your unsaved shapes were drawn on the old video and cannot be saved onto the new one.',
    reload: 'Reload to work on the new video.',
  },
  retimed: {
    what: "This dataset's video was re-timed to another frame rate since this page loaded it.",
    shapes:
      'Your unsaved shapes were drawn on the old frames and cannot be saved onto the new ones.',
    reload: 'Reload to work on the new frames.',
  },
};
const SCAN_CHANGE_TEXT: Record<VideoChange, { what: string; shapes: string; reload: string }> = {
  arrived: {
    what: 'A scan was uploaded to this dataset after this page opened.',
    shapes:
      'Your unsaved shapes were drawn with no picture under them and cannot be saved onto it.',
    reload: 'Reload to work on the scan.',
  },
  replaced: {
    what: "This sample's scan was replaced since this page loaded it.",
    shapes: 'Your unsaved shapes were drawn on the old scan and cannot be saved onto the new one.',
    reload: 'Reload to work on the new scan.',
  },
  retimed: {
    what: "This dataset's scan was changed since this page loaded it.",
    shapes:
      'Your unsaved shapes were drawn on the old slices and cannot be saved onto the new ones.',
    reload: 'Reload to work on the new slices.',
  },
};

/** The sample's video has changed since the page loaded it. Shapes drawn here
 *  belong to the old frames, so nothing more is saved. */
export function VideoReplacedBanner({
  change,
  unsaved,
  workable = true,
  onReload,
}: {
  change: VideoChange;
  /** Whether there are unsaved shapes. The banner mentions them only then. */
  unsaved: boolean;
  /** There is a video to work on after a reload (not one that failed). */
  workable?: boolean;
  onReload: () => void;
}) {
  const text = (useIsScan() ? SCAN_CHANGE_TEXT : VIDEO_CHANGE_TEXT)[change];
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 border-b border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950 px-4 py-1.5 text-xs text-red-900 dark:text-red-100"
    >
      <span>
        {[text.what, unsaved && text.shapes, workable && text.reload].filter(Boolean).join(' ')}
      </span>
      <button
        type="button"
        onClick={onReload}
        className="rounded border border-red-300 dark:border-red-700 bg-white dark:bg-gray-800 px-2 py-0.5 font-medium hover:bg-red-100 dark:hover:bg-red-950"
      >
        Reload
      </button>
    </div>
  );
}

const PROBLEM_TEXT: Record<LoadProblem, { title: string; hint: string }> = {
  'not-found': {
    title: 'Sample not found',
    hint: 'It may have been deleted, or the link may be wrong or incomplete.',
  },
  forbidden: {
    title: "You're not assigned to this sample",
    hint: 'Ask a manager to assign you as an annotator or reviewer to open it.',
  },
  unreachable: {
    title: 'The server could not be reached',
    hint: 'Check your connection, then try again.',
  },
  busy: {
    title: 'Too many requests at once',
    hint: 'Wait a moment, then try again.',
  },
  failed: {
    title: 'This sample could not be loaded',
    hint: 'Something went wrong on the server. Try again in a moment.',
  },
};

/**
 * The editor's page for a sample it cannot open. Each problem has its own
 * explanation and a way back (to the dataset or to My Assignments). A failure
 * that may be temporary (no answer, a server error) offers Retry instead of
 * calling the sample missing.
 */
export function EditorLoadProblem({
  problem,
  onRetry,
  retrying = false,
  datasetHref,
}: {
  problem: LoadProblem;
  onRetry: () => void;
  /** True while a retry is in progress. */
  retrying?: boolean;
  /** The sample's dataset, when the sample itself was loaded. */
  datasetHref?: string;
}) {
  const text = PROBLEM_TEXT[problem];
  const retryable = problem === 'unreachable' || problem === 'busy' || problem === 'failed';
  return (
    <div className="h-screen bg-[#f0f0f0] dark:bg-gray-950 flex items-center justify-center text-center px-6">
      <div className="text-gray-600 dark:text-gray-300 max-w-sm" role="alert">
        <p className="font-medium text-gray-800 dark:text-gray-100">{text.title}</p>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{text.hint}</p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-sm">
          {retryable && (
            <button
              type="button"
              onClick={onRetry}
              disabled={retrying}
              className="rounded bg-[#36424e] dark:bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-[#2c3640] dark:hover:bg-brand-400 disabled:opacity-50"
            >
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          )}
          {datasetHref && (
            <Link
              to={datasetHref}
              className="rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
            >
              Back to the dataset
            </Link>
          )}
          <Link
            to="/assignments"
            className={
              datasetHref
                ? 'text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700'
                : 'rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700'
            }
          >
            Go to My Assignments
          </Link>
        </div>
      </div>
    </div>
  );
}

/** Shown over the video while the picture has not yet reached the frame in the
 *  counter: a sample opens long before its video does, and a jump can take a
 *  moment. The overlay catches clicks so they do nothing; the timeline and the
 *  keys still work. */
export function FrameLoadingOverlay({
  frame,
  stuck,
  late = false,
  cannotPlay = false,
  failed = false,
}: {
  frame: number;
  stuck: boolean;
  late?: boolean;
  /** This browser cannot play the video at all (see the playback store). */
  cannotPlay?: boolean;
  /** The stream stopped with an error the player cannot recover from. */
  failed?: boolean;
}) {
  const n = useFrameNaming();
  return (
    <div
      role="status"
      className="absolute inset-0 z-40 flex items-center justify-center bg-slate-900/60 cursor-progress"
    >
      <div className="flex items-center gap-2 rounded-lg bg-slate-800/90 px-4 py-3 text-sm text-white shadow-lg">
        {!stuck && !late && !cannotPlay && !failed && (
          <Loader2 size={18} className="animate-spin" />
        )}
        {cannotPlay
          ? `This browser cannot play the ${n.thing}. Open the page in another browser, such as Edge, Chrome or Safari. What is saved is safe.`
          : failed
            ? `The ${n.thing} stopped playing. Save your work, then reload the page.`
            : late
              ? `The ${n.thing} has not loaded. Reload the page if it does not come. What is saved is safe.`
              : stuck
                ? `The ${n.thing} could not show ${n.word} ${n.show(frame)}. Step to another ${n.word} and back.`
                : `Loading ${n.word} ${n.show(frame)}…`}
      </div>
    </div>
  );
}
