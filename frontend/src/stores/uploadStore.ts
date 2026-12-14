import { create } from 'zustand';
import { uploadVideo, type StreamQuality } from '@/api/media';
import { extractErrorMessage, httpStatus } from '@/lib/apiErrors';

/** A video this browser tab is still sending to the server. */
export interface UploadInFlight {
  fileName: string;
  /** Share of the file sent so far, 0..100. */
  progress: number;
  /** Refused for now because of too many uploads in the last minute: sent
   *  again once the wait the server gave is over. */
  waiting?: boolean;
}

/** An upload that ended: the server has the whole file. */
interface UploadEnded extends UploadInFlight {
  /** When it ended (Date.now()). */
  endedAt: number;
}

interface UploadState {
  /** Uploads still sending, by dataset id. */
  sending: Record<string, UploadInFlight>;
  /** The last upload that ended, by dataset id. A dataset status fetched
   *  before the upload ended still reads "pending" (see shownUpload). */
  ended: Record<string, UploadEnded>;
  /** Why the last upload to a dataset failed, until the next attempt there. */
  failed: Record<string, string>;
  /** Uploads interrupted because the session ended while this page was kept
   *  for the same user (file name, by dataset id). The user is told after
   *  signing in again, and the dataset's panel shows the interruption until the
   *  next upload attempt there. */
  interrupted: Record<string, string>;
  /** Files waiting for their turn to upload, by dataset id (see lib/uploadBatch):
   *  several files picked at once upload one after the other. */
  queued: Record<string, { fileName: string }>;
  enqueue: (datasetId: string, fileName: string) => void;
  /** Takes a dataset off the waiting list, when its turn comes or when its
   *  upload is cancelled before it starts. */
  unqueue: (datasetId: string) => void;
  /** Sends a video to a dataset. Resolves once the server has the whole file
   *  and has started processing it; otherwise records the reason and throws. */
  send: (
    datasetId: string,
    file: File,
    quality: StreamQuality,
    fps: number | null,
    /** Keep the video's sound; true when left out. */
    keepSound?: boolean,
  ) => Promise<void>;
  clearFailure: (datasetId: string) => void;
  clearInterrupted: (datasetId: string) => void;
  clearEnded: (datasetId: string) => void;
  /** Stops the upload to one dataset at the user's request. Nothing of the
   *  file is kept: the server discards what it had received, and the dataset
   *  stays pending. `send` then throws UploadStopped. A file still waiting for
   *  its turn is taken off the waiting list. */
  cancel: (datasetId: string) => void;
  /** Stops every upload this tab is sending, and empties the waiting list
   *  (sessionEffects.ts calls it when the session ends). */
  stopAll: () => void;
}

/** What `send` throws for an upload that was deliberately stopped (cancelled,
 *  or the session ended). It is not a failure to report: nothing was wrong
 *  with the file. */
export class UploadStopped extends Error {
  constructor() {
    super('Upload stopped');
    this.name = 'UploadStopped';
  }
}

// Kept outside the store state, because nothing renders from them.
const controllers = new Map<string, AbortController>();

/** How many times a refused upload is sent again before it fails. */
const UPLOAD_TRIES = 10;

/** How long to wait before sending an upload the server refused for too
 *  many in the last minute (429): its Retry-After, else a minute. Null for
 *  any other failure. */
function refusedFor(err: unknown): number | null {
  if (httpStatus(err) !== 429) return null;
  const header = (err as { response?: { headers?: Record<string, unknown> } }).response?.headers?.[
    'retry-after'
  ];
  const seconds = Number(header);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
}

/** Waits `ms`, or less when `signal` stops the upload. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * Uploads live in this store rather than in the upload panel, because the
 * request continues when the user moves to another page in the app, and the
 * dataset leaves "pending" only once the server has the whole file. If the
 * progress lived in the panel, it would be lost with the page: coming back
 * would show an empty upload zone while the file was still sending, inviting a
 * second upload of the same video, or a closed tab that cuts off the first
 * upload without the user knowing.
 */
export const useUploadStore = create<UploadState>()((set) => ({
  sending: {},
  ended: {},
  failed: {},
  interrupted: {},
  queued: {},
  enqueue: (datasetId, fileName) =>
    set((s) => ({ queued: { ...s.queued, [datasetId]: { fileName } } })),
  unqueue: (datasetId) => set((s) => ({ queued: without(s.queued, datasetId) })),
  send: async (datasetId, file, quality, fps, keepSound = true) => {
    const controller = new AbortController();
    controllers.set(datasetId, controller);
    set((s) => ({
      sending: { ...s.sending, [datasetId]: { fileName: file.name, progress: 0 } },
      ended: without(s.ended, datasetId),
      failed: without(s.failed, datasetId),
      interrupted: without(s.interrupted, datasetId),
    }));
    const sendOnce = () =>
      uploadVideo(
        datasetId,
        file,
        quality,
        // An unchanged percent leaves the state as it is, so nothing that reads it renders
        // again on every progress event.
        (pct) =>
          set((s) =>
            s.sending[datasetId] && s.sending[datasetId].progress !== pct
              ? {
                  sending: {
                    ...s.sending,
                    [datasetId]: { ...s.sending[datasetId], progress: pct },
                  },
                }
              : {},
          ),
        fps,
        controller.signal,
        keepSound,
      );
    const waiting = (on: boolean) =>
      set((s) =>
        s.sending[datasetId]
          ? {
              sending: {
                ...s.sending,
                [datasetId]: { ...s.sending[datasetId], progress: 0, waiting: on },
              },
            }
          : {},
      );
    try {
      // Refused for too many uploads in the last minute: wait as long as the
      // server says, then send the file again. A folder of files on a fast
      // network can meet the limit; nothing is wrong with the file.
      for (let tries = 1; ; tries++) {
        try {
          await sendOnce();
          break;
        } catch (err) {
          const wait = refusedFor(err);
          if (wait == null || tries >= UPLOAD_TRIES || controller.signal.aborted) throw err;
          waiting(true);
          await pause(wait, controller.signal);
          if (controller.signal.aborted) throw err;
          waiting(false);
        }
      }
      set((s) => ({
        sending: without(s.sending, datasetId),
        ended: {
          ...s.ended,
          [datasetId]: { fileName: file.name, progress: 100, endedAt: Date.now() },
        },
      }));
    } catch (err) {
      if (controller.signal.aborted) {
        set((s) => ({ sending: without(s.sending, datasetId) }));
        throw new UploadStopped();
      }
      const reason = extractErrorMessage(err, 'Upload failed. Please try again.');
      set((s) => ({
        sending: without(s.sending, datasetId),
        failed: { ...s.failed, [datasetId]: reason },
      }));
      throw err;
    } finally {
      if (controllers.get(datasetId) === controller) controllers.delete(datasetId);
    }
  },
  clearFailure: (datasetId) => set((s) => ({ failed: without(s.failed, datasetId) })),
  clearInterrupted: (datasetId) => set((s) => ({ interrupted: without(s.interrupted, datasetId) })),
  clearEnded: (datasetId) => set((s) => ({ ended: without(s.ended, datasetId) })),
  cancel: (datasetId) => {
    set((s) => (s.queued[datasetId] ? { queued: without(s.queued, datasetId) } : {}));
    controllers.get(datasetId)?.abort();
  },
  stopAll: () => {
    for (const c of controllers.values()) c.abort();
    set({ failed: {}, queued: {} });
  },
}));

/**
 * The upload a dataset's page shows: the one this tab is sending, or one that
 * ended after the dataset's status was last fetched (`statusReadAt`, a
 * Date.now() value). That status still reads "pending", and showing it would
 * put the empty upload zone on screen until the dataset is fetched again.
 */
export function shownUpload(
  s: Pick<UploadState, 'sending' | 'ended'>,
  datasetId: string,
  statusReadAt: number,
): UploadInFlight | UploadEnded | undefined {
  const ended = s.ended[datasetId];
  return s.sending[datasetId] ?? (ended && ended.endedAt > statusReadAt ? ended : undefined);
}

// Closing or reloading the tab ends every upload it is sending, and nothing of
// a partly sent file is kept, so the browser asks for confirmation while an
// upload is under way. Moving between pages inside the app does not stop
// uploads, so it asks nothing. The listener is registered only while needed,
// because a permanent beforeunload listener stops some browsers from keeping
// the page in the back/forward cache.
function askBeforeLeaving(e: BeforeUnloadEvent) {
  e.preventDefault();
}
let guarding = false;
useUploadStore.subscribe((s) => {
  const busy = Object.keys(s.sending).length > 0 || Object.keys(s.queued).length > 0;
  if (busy && !guarding) window.addEventListener('beforeunload', askBeforeLeaving);
  if (!busy && guarding) window.removeEventListener('beforeunload', askBeforeLeaving);
  guarding = busy;
});
