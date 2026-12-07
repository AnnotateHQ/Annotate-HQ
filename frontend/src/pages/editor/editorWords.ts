import type { VideoChange } from '@/lib/videoIdentity';
import { isScanOpen } from '@/stores/editor/scanStore';

/**
 * Messages the editor page shows in more than one place: in a strip under the
 * header, and as the reason given when an action or a save is refused.
 */

/** The wording for a video (or scan) that changed after the page loaded: the
 *  read-only message, the refused-save message, and the phrase that describes
 *  shapes drawn before the change. */
interface ChangeWords {
  lock: string;
  refusal: string;
  drawn: string;
}

const VIDEO_CHANGE_WORDS: Record<VideoChange, ChangeWords> = {
  arrived: {
    lock: 'A video was uploaded after this page opened. Reload the page to work on it.',
    refusal: 'Not saved: a video was uploaded meanwhile. Reload the page.',
    drawn: 'with no picture under them',
  },
  replaced: {
    lock: "This sample's video was replaced. Reload the page to work on the new one.",
    refusal: 'Not saved: the video was replaced. Reload the page.',
    drawn: 'on the old video',
  },
  retimed: {
    lock: "This dataset's video was re-timed to another frame rate. Reload the page to work on it.",
    refusal: 'Not saved: the video was re-timed to another frame rate. Reload the page.',
    drawn: 'on the old frames',
  },
};

const SCAN_CHANGE_WORDS: Record<VideoChange, ChangeWords> = {
  arrived: {
    lock: 'A scan was uploaded after this page opened. Reload the page to work on it.',
    refusal: 'Not saved: a scan was uploaded meanwhile. Reload the page.',
    drawn: 'with no picture under them',
  },
  replaced: {
    lock: "This sample's scan was replaced. Reload the page to work on the new one.",
    refusal: 'Not saved: the scan was replaced. Reload the page.',
    drawn: 'on the old scan',
  },
  // Scans are never re-timed; these messages exist in case that changes.
  retimed: {
    lock: "This dataset's scan was changed. Reload the page to work on it.",
    refusal: 'Not saved: the scan was changed. Reload the page.',
    drawn: 'on the old slices',
  },
};

export function changeWords(change: VideoChange): ChangeWords {
  return (isScanOpen() ? SCAN_CHANGE_WORDS : VIDEO_CHANGE_WORDS)[change];
}

/** Shown while the video or scan is being processed and there is no picture yet. */
export function processingWords(isScan: boolean): string {
  return isScan
    ? 'This scan is still being read: the picture appears here when it is ready.'
    : 'This video is still being processed: the picture appears here when it is ready.';
}

/** Shown while a background job converts the dataset's video to another frame rate. */
export const RETIMING_WORDS =
  "This dataset's video is being re-timed to another frame rate. Annotations, and issues pinned to a frame, can be saved once it is ready.";

/** Message for a failed processing step, with the server's reason when it gave one. */
export function failedWords(isScan: boolean, error: string | null | undefined): string {
  return (
    (isScan ? 'This scan could not be read' : 'This video could not be processed') +
    (error ? `: ${error.replace(/[.\s]+$/, '')}` : '') +
    '. A manager can upload it again.'
  );
}

/** The tools the label prompt can be for, named as the toolbar names them
 *  rather than by their internal ids. */
export const PROMPT_TOOL_NAME: Readonly<Record<string, string>> = {
  polygon: 'Polygon',
  rectangle: 'Rectangle',
  ai_tools: 'AI Segment',
  point: 'Point',
  paint: 'Paint',
  erase: 'Erase',
  tag: 'Tag',
};

/** Why an approved sample cannot be changed, for someone who can re-open its review. */
export const APPROVED_REOPEN_WORDS =
  'This sample is approved, so it is read-only. To change it, use Re-open Review in the Sample panel.';
