import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Dataset } from '@/types';
import type { Label } from '@/api/labels';
import { fetchDataset } from '@/api/datasets';
import { fetchFinalSet, type FinalSet } from '@/api/finalSet';
import { isStaleSave, saveAllAnnotations, type AnnotationResponse } from '@/api/annotations';
import { saveScanMeasures } from '@/api/scanMeasures';
import { useAnnotationStore, type EditorAnnotation } from '@/stores/editor';
import { useScanStore } from '@/stores/editor/scanStore';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { errorCode, extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';
import { batchesOf, changedSince, editedSince, planSave, toPayload } from '@/lib/saveChanges';
import { forgetId, recordStored, versionsOf, type SaveLedger } from '@/lib/saveLedger';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { frameName, frameNaming } from '@/lib/frameNaming';
import { parseWholeNumber } from '@/lib/wholeNumber';
import { pendingMeasures } from '@/lib/scanMeasureSync';
import { changeWords } from '../editorWords';
import type { AnnotationLoad } from './useAnnotationLoad';
import type { SaveStatus } from './useSaveStatus';
import type { VideoChangeWatch } from './useVideoChangeWatch';

type AnnotationSnapshot = ReturnType<typeof useAnnotationStore.getState>;

/** The lock of the save in progress. Its identity lets a save that outlives a
 *  sample switch check whether the lock is still its own, and its promise
 *  resolves when the save releases it. */
interface SaveLock {
  released: Promise<void>;
  release: () => void;
}

function newSaveLock(): SaveLock {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { released, release };
}

/** Works out what a save would send from the current store: the user's own
 *  rows, plus the final set's rows while the user has the final set, each
 *  once, compared with what the server last had (lib/saveChanges). When the
 *  user does not have the final set, its rows are neither sent nor deleted. */
function planFor(
  store: AnnotationSnapshot,
  userId: string | undefined,
  hasFinalSet: boolean,
  ledger: SaveLedger,
) {
  const mine = store.annotations.filter((a) =>
    a.isFinal ? hasFinalSet : isOwnAnnotation(a, userId),
  );
  // A polygon being extended is removed from the canvas until the extension
  // ends, but it still exists: Escape puts it back unchanged. If it were left
  // out of the save, the server would delete it, since it knows its id. A
  // final-set polygon is included only when the user has the final set, like
  // the rest of the set.
  const extending = store.extendSource;
  if (
    extending &&
    (!extending.isFinal || hasFinalSet) &&
    !store.annotations.some((a) => a.id === extending.id)
  ) {
    mine.push(extending);
  }
  // Keep one entry per id: two annotations with the same id would be saved as
  // the row plus a copy under a new id.
  const unique = [...new Map(mine.map((a) => [a.id, a])).values()];
  return planSave(
    unique,
    ledger.saved,
    ledger.known,
    hasFinalSet ? new Set<string>() : ledger.finalIds,
    ledger.maybeSaved,
  );
}

/** The reason the server would refuse the whole save, explained here instead
 *  of leaving the user with the server's bare 400 or 422: a label this
 *  workspace does not have (deleted, or from another workspace), or a group,
 *  instance or frame range that is not a whole number. Returns null when there
 *  is no such problem. */
function unsendable(changed: EditorAnnotation[], labels: Label[]): string | null {
  if (labels.length > 0) {
    const known = new Set(labels.map((l) => l.id));
    // An empty label id fails the whole save, like a label from another workspace.
    const foreign = changed.filter((a) => !a.labelId || !known.has(a.labelId));
    if (foreign.length > 0) {
      const names = [...new Set(foreign.map((a) => a.labelName || 'no label'))].join(', ');
      const one = foreign.length === 1;
      return (
        `${foreign.length} annotation${one ? ' has' : 's have'} a label this workspace does ` +
        `not have (${names}). Delete or relabel ${one ? 'it' : 'them'}, then save.`
      );
    }
  }
  const badNumbers = changed.filter((a) =>
    [a.groupId, a.instanceId, a.frameStart, a.frameEnd].some(
      (v) => v != null && parseWholeNumber(String(v)) === undefined,
    ),
  );
  if (badNumbers.length === 0) return null;
  const which = badNumbers
    .slice(0, 3)
    .map((a) => `${a.labelName || 'no label'} on ${frameName(a.frameNumber)}`)
    .join(', ');
  return (
    `${badNumbers.length} annotation${badNumbers.length === 1 ? ' has' : 's have'} a ` +
    `group, instance or ${frameNaming().word} that is not a whole number (${which}` +
    `${badNumbers.length > 3 ? ', ...' : ''}). Fix it in Details, then save.`
  );
}

type SavePlan = ReturnType<typeof planFor>;

/** The requests a save sends, all worked out before the first one goes out:
 *  leaving the page resets the page's state, but the rest of a save in
 *  progress is still sent. There are several requests when there is a lot to
 *  send (an import, a detector's boxes). Each is a save of its own, and what
 *  one stored stays stored if a later one fails. The rows to delete go with
 *  the first request, along with their versions, so the server refuses (rather
 *  than deletes) a row that was changed elsewhere since. With nothing changed,
 *  one empty request is still sent, because a save is also how the page finds
 *  out that access is back or that the sample has become read-only. */
function requestsFor(plan: SavePlan, ledger: SaveLedger) {
  const deletionVersions = versionsOf(ledger, plan.deletions);
  return batchesOf(plan.changed, plan.deletions.length).map((batch, i) => {
    const deletions = i === 0 ? plan.deletions : [];
    return {
      batch,
      deletions,
      // The changed rows the server already has. If one of them no longer
      // exists there, it was deleted elsewhere, and the server refuses the save.
      known: batch.filter((a) => ledger.known.has(a.id)).map((a) => a.id),
      knownVersions: deletions.length > 0 ? deletionVersions : {},
    };
  });
}

/** Records a request's response in the ledger: each row sent is known from now
 *  on under the id and version the server gave it. Returns the mapping from
 *  the ids sent to the server's ids, for the store's applyServerIds. */
function takeAnswer(ledger: SaveLedger, batch: EditorAnnotation[], saved: AnnotationResponse[]) {
  const assigned = new Map<
    string,
    { id: string; createdById: string | null; updatedAt: string | null }
  >();
  batch.forEach((ann, i) => {
    const row = saved[i] as AnnotationResponse;
    assigned.set(ann.id, {
      id: row.id,
      createdById: row.created_by_id ?? null,
      updatedAt: row.updated_at ?? null,
    });
    forgetId(ledger, ann.id);
    recordStored(ledger, row);
  });
  return assigned;
}

/** Records each row of a request as the server now has it: the renamed object
 *  from the store if it was not edited in the meantime (so the next save sees
 *  it as unchanged straight away), otherwise the version that was sent. */
function rememberSaved(
  ledger: SaveLedger,
  batch: EditorAnnotation[],
  assigned: Map<string, { id: string }>,
  annotations: EditorAnnotation[],
) {
  const current = new Map(annotations.map((a) => [a.id, a]));
  for (const ann of batch) {
    const to = assigned.get(ann.id);
    if (!to) continue;
    const renamed = current.get(to.id);
    ledger.saved.set(
      to.id,
      renamed && !changedSince(renamed, ann) ? renamed : { ...ann, id: to.id },
    );
  }
}

/** Fetches the dataset and the final set's owner again before a save. A video
 *  replaced since the last refresh is then detected before the save puts
 *  shapes on its pictures, and a final set taken over since then would make
 *  the server refuse the whole save. If a request fails, the page keeps its
 *  current value and the server decides. */
async function askBeforeSaving(
  queryClient: QueryClient,
  sampleId: string,
  datasetId: string | undefined,
  hasFinalSet: boolean,
  userId: string | undefined,
): Promise<{ dataset: Dataset | null; hasFinalSet: boolean }> {
  const datasetNow = datasetId
    ? queryClient
        .fetchQuery({
          queryKey: ['dataset', datasetId],
          queryFn: () => fetchDataset(datasetId),
          staleTime: 0,
        })
        .catch(() => null)
    : Promise.resolve(null);
  let stillHas = hasFinalSet;
  if (hasFinalSet) {
    try {
      const fresh = await queryClient.fetchQuery({
        queryKey: ['final-set', sampleId],
        queryFn: () => fetchFinalSet(sampleId),
        staleTime: 0,
      });
      stillHas = fresh.built && fresh.holder_id === userId;
    } catch {
      // The request failed: the page keeps its current value.
    }
  }
  return { dataset: await datasetNow, hasFinalSet: stillHas };
}

/** After a refused save, fetches again the data that may explain the refusal,
 *  so the page can show the reason. */
function askAgainAfterRefusal(
  queryClient: QueryClient,
  err: unknown,
  sampleId: string,
  datasetId: string | undefined,
) {
  // The refusal may come from the final set changing owner, so fetch who has it now.
  void queryClient.invalidateQueries({ queryKey: ['final-set', sampleId] });
  const refusal = httpStatus(err);
  // A 400 such as frames "outside this sample" may mean the video was
  // replaced. The dataset and sample are fetched again, so the strips under
  // the header show it.
  if (refusal === 400) {
    void queryClient.invalidateQueries({ queryKey: ['dataset', datasetId] });
    void queryClient.invalidateQueries({ queryKey: ['sample', sampleId] });
  }
  // The sample is also fetched again on a 403 (access may be lost), on a 404
  // (the strip then shows whether the sample is gone), and on a 409 that is not
  // a stale save (the sample went to review in the meantime: the page becomes
  // read-only and keeps the shapes visible, instead of accepting drawings it
  // cannot save).
  if (refusal === 403 || refusal === 404 || (refusal === 409 && !isStaleSave(err))) {
    void queryClient.invalidateQueries({ queryKey: ['sample', sampleId] });
  }
  // A label deleted, or its type changed, in the meantime. The labels are
  // fetched again at once, so the list stops offering it and the user is told
  // about the shapes that use it (useDeletedLabels).
  const code = errorCode(err);
  if (code === ErrorCode.LABEL_GONE || code === ErrorCode.LABEL_KIND_CHANGED) {
    void queryClient.invalidateQueries({ queryKey: ['labels'] });
  }
}

/** The page's current state, read by a save when it runs. */
interface SaveContext {
  hasFinalSet: boolean;
  noAnnotator: boolean;
  /** The sample is read-only for this user because it is in review or approved. */
  reviewLocked: boolean;
  sampleGone: boolean;
  accessLost: boolean;
}

interface SaveOptions {
  sampleId: string | undefined;
  datasetId: string | undefined;
  currentUserId: string | undefined;
  labels: Label[];
  load: AnnotationLoad;
  status: SaveStatus;
  video: Pick<VideoChangeWatch, 'videoChangeRef' | 'videoChangeIn' | 'noteVideoChange'>;
  context: SaveContext;
}

/**
 * Saves the user's work, runs the server-side changes after which the page
 * reloads (a change of the final set, tracked shapes accepted), and reloads
 * after a stale save.
 *
 * A save is a scoped replace of the user's layer: it sends what changed since
 * the server last had it, in several requests when there is a lot, and keeps
 * the ledger of what the server has (lib/saveLedger) up to date.
 */
export function useAnnotationSave({
  sampleId,
  datasetId,
  currentUserId,
  labels,
  load,
  status,
  video,
  context,
}: SaveOptions) {
  const queryClient = useQueryClient();
  const { visitRef, lastLoadedRef, hydratedRef, setHydrated, ledgerRef, loadAgain } = load;
  const { refetchAnnotations } = load;
  const {
    saveErrorRef,
    setSaveError,
    saveRefusedRef,
    setLastSaveTime,
    setStaleSave,
    setStoredBeforeStale,
    setLastSaveUncertain,
    clearDoubts,
  } = status;
  const { videoChangeRef, videoChangeIn, noteVideoChange } = video;

  const contextRef = useRef(context);
  useLayoutEffect(() => {
    contextRef.current = context;
  });

  const saveLockRef = useRef<SaveLock | null>(null);
  // A server-side change is in progress (runServerChange). The page reloads
  // after it, so nothing can be edited in the meantime.
  const [serverChanging, setServerChanging] = useState(false);
  // The message shown while the page waits, when the change is not a final-set change.
  const [busyWords, setBusyWords] = useState<string | null>(null);
  const serverChangingRef = useRef(false);
  const [reloading, setReloading] = useState(false);

  // When the user signs in again after the session ended (the page stays
  // behind the "Your session has ended" panel), the save error from that time
  // no longer applies.
  useEffect(
    () =>
      useAuthStore.subscribe((state, previous) => {
        if (previous.status !== 'authenticated' && state.status === 'authenticated') {
          setSaveError(null);
        }
      }),
    [setSaveError],
  );

  /** Resolves to whether this sample's annotations were saved. An autosave
   *  ({ auto: true }) shows no message when it cannot start, and none for
   *  edits made while it ran: the next autosave sends them. */
  const handleSave = useCallback(
    async (options?: { force?: boolean; auto?: boolean }): Promise<boolean> => {
      if (!sampleId || saveLockRef.current || serverChangingRef.current) return false;
      // Only an explicit { force: true } forces the save (a click handler may
      // pass its event object here).
      const force = options?.force === true;
      const auto = options?.auto === true;
      // Never save before this sample's saved annotations are in the store: the
      // save would replace the user's work with an incomplete set.
      if (lastLoadedRef.current !== sampleId || hydratedRef.current !== sampleId) {
        if (!auto) setSaveError('Still loading saved annotations. Try again in a moment.');
        return false;
      }
      // The video changed, so these shapes belong to the old pictures. The
      // server would accept a save whose frames exist in both videos, and the
      // shapes would end up on the new video.
      if (videoChangeRef.current) {
        if (!auto) setSaveError(changeWords(videoChangeRef.current).refusal);
        return false;
      }
      const now = contextRef.current;
      if (now.sampleGone) {
        if (!auto) setSaveError('Not saved: this sample no longer exists.');
        return false;
      }
      // The sample is read-only for this user while it is in review: the server
      // would refuse the save, so it is not sent, and the strip under the
      // header explains why. (A frame that is still loading pauses drawing,
      // but not saving.)
      if (now.reviewLocked) return false;
      const annStore = useAnnotationStore.getState();
      const ledger = ledgerRef.current;
      const before = planFor(annStore, currentUserId, now.hasFinalSet, ledger);
      // The user's measurements on a CT scan, when they changed. Taken now, as
      // the annotations are, so a save made just before leaving sends them.
      const measures = pendingMeasures(sampleId);
      // Nothing to send and the last save succeeded: no request is made, so
      // pressing Save repeatedly stays within the server's per-minute request
      // limit. After a failure the empty save is still sent, because it is how
      // the page finds out that access is back or that the sample has become
      // read-only.
      if (
        !force &&
        before.changed.length === 0 &&
        before.deletions.length === 0 &&
        !measures &&
        saveErrorRef.current === null &&
        !now.accessLost &&
        !saveRefusedRef.current &&
        ledger.maybeSaved.size === 0
      ) {
        annStore.setIsDirty(false);
        setLastSaveTime(new Date());
        return true;
      }
      const lock = newSaveLock();
      saveLockRef.current = lock;
      const letGo = () => {
        // Skip this if the page was left during the save and another save has
        // started since: that save's state must not be cleared here.
        if (saveLockRef.current !== lock) return;
        saveLockRef.current = null;
        annStore.setIsSaving(false);
        lock.release();
      };
      const visit = visitRef.current;
      annStore.setIsSaving(true);
      setSaveError(null);
      let sentIds: string[] = [];
      // A save in several requests stores each one as it goes. If a later one
      // fails, the message says how much is already on the server.
      let stored = 0;
      let toStore = 0;
      try {
        // If the user leaves the page during this wait, the save is still sent:
        // what it sends was computed beforehand, so someone who saves and
        // leaves at once loses nothing.
        const fresh = await askBeforeSaving(
          queryClient,
          sampleId,
          datasetId,
          now.hasFinalSet,
          currentUserId,
        );
        const hasFinalSet = fresh.hasFinalSet;
        // Checked here as well, because the check that runs on each dataset
        // refresh would only run after the save has been sent.
        const change = fresh.dataset ? videoChangeIn(fresh.dataset, sampleId) : null;
        if (change) {
          noteVideoChange(change);
          setSaveError(changeWords(change).refusal);
          return false;
        }
        // Recomputed if the final set's owner changed.
        const plan =
          hasFinalSet === now.hasFinalSet
            ? before
            : planFor(annStore, currentUserId, hasFinalSet, ledger);
        // Adding, changing or deleting a final-set shape changes the final set,
        // and when no annotator is assigned, any shape change affects the work
        // the final set is built from. Only in those cases is the final set
        // fetched again after the save.
        const touchesFinal =
          contextRef.current.noAnnotator ||
          plan.changed.some((a) => a.isFinal) ||
          plan.deletions.some((id) => ledger.finalIds.has(id));
        const refused = unsendable(plan.changed, labels);
        if (refused) {
          setSaveError(refused);
          return false;
        }
        toStore = plan.changed.length + plan.deletions.length;
        let sent = false;
        // The annotations as this save last left them. Any difference is an
        // edit made while saving, which is not on the server.
        let seen = annStore.annotations;
        let editedDuringSave = false;
        for (const { batch, deletions, known, knownVersions } of requestsFor(plan, ledger)) {
          const payloads = batch.map((ann) => toPayload(ann, sampleId));
          sentIds = [...batch.map((a) => a.id), ...deletions];
          const saved = await saveAllAnnotations(sampleId, payloads, [...known, ...deletions], {
            force,
            changesOnly: true,
            knownVersions,
          });
          sent = true;
          stored += batch.length + deletions.length;
          // The editor moved to another sample, or was left, during this
          // request. The rest of the save is still sent, but nothing is written
          // into the page, which now shows another sample, and that sample's
          // own saves are allowed to start.
          if (visitRef.current !== visit) {
            letGo();
            continue;
          }
          for (const id of deletions) forgetId(ledger, id);
          if (saved.length !== batch.length) {
            // The server returns one row per entry. If the count differs, the
            // state of these rows on the server is unknown.
            for (const a of batch) ledger.maybeSaved.add(a.id);
            continue;
          }
          // Rename the rows to the server's ids so later edits and deletions
          // refer to real rows. applyServerIds also renames them in the undo
          // and redo stacks and in the selection, so the first undo after a
          // save does not treat the whole saved set as changed.
          const assigned = takeAnswer(ledger, batch, saved);
          if (editedSince(seen, useAnnotationStore.getState().annotations)) editedDuringSave = true;
          annStore.applyServerIds(assigned);
          seen = useAnnotationStore.getState().annotations;
          rememberSaved(ledger, batch, assigned, seen);
        }
        if (measures) {
          await saveScanMeasures(sampleId, measures.measures);
          useScanStore.getState().markMeasuresSaved(sampleId, measures.key);
        }
        if (sent) {
          // Mark the annotations cache as stale for the next reader or visit,
          // without fetching it again now: the load would ignore the result,
          // and a large layer fetched for nothing freezes the page when it
          // arrives.
          void queryClient.invalidateQueries({
            queryKey: ['annotations', sampleId],
            refetchType: 'none',
          });
          void queryClient.invalidateQueries({ queryKey: ['agreement', sampleId] });
          if (touchesFinal) {
            void queryClient.invalidateQueries({ queryKey: ['final-set', sampleId] });
          }
          // The save succeeded although the page showed access as lost, so
          // access is back. The sample is fetched again, which removes the
          // strip and restarts the time tracker.
          if (contextRef.current.accessLost) {
            void queryClient.invalidateQueries({ queryKey: ['sample', sampleId] });
          }
        }
        if (visitRef.current !== visit) return false;
        clearDoubts();
        // The load must not run again over what was just saved.
        lastLoadedRef.current = sampleId;
        // Only what was sent counts as saved. Edits made while the request was
        // in flight are not on the server, and clearing the dirty flag would
        // turn off the leave warnings for them. Every edit replaces the
        // annotations list, but so does assigning the final set's rows to
        // whoever took it over, which is not an edit; editedSince tells the
        // two apart.
        if (
          editedDuringSave ||
          editedSince(seen, useAnnotationStore.getState().annotations) ||
          pendingMeasures(sampleId)
        ) {
          if (!auto) setSaveError('Edits made while saving are not saved yet. Save again.');
        } else {
          annStore.setIsDirty(false);
        }
        setLastSaveTime(new Date());
        return true;
      } catch (err: unknown) {
        askAgainAfterRefusal(queryClient, err, sampleId, datasetId);
        if (visitRef.current === visit) {
          const part =
            stored > 0
              ? `${stored.toLocaleString()} of ${toStore.toLocaleString()} changes are saved; the rest are not. `
              : '';
          if (isStaleSave(err)) {
            // Nothing from this request was saved. The strip offers two ways
            // forward: load the newer version or save over it.
            setStaleSave(true);
            setStoredBeforeStale(stored > 0 ? [stored, toStore] : null);
            setSaveError(
              stored > 0
                ? `${part}Some of these annotations were changed elsewhere since this page loaded them.`
                : 'Not saved: these annotations were changed elsewhere since this page loaded them.',
            );
          } else {
            // The save may have reached the server with only its response lost
            // (for example a timeout on a large save). New rows keep the ids
            // that were sent, so a later deletion of one of them must still be
            // sent to the server.
            for (const id of sentIds) {
              if (!ledger.known.has(id)) ledger.maybeSaved.add(id);
            }
            if (httpStatus(err) === undefined) setLastSaveUncertain(true);
            setSaveError(part + extractErrorMessage(err, 'Save failed'));
            saveRefusedRef.current = httpStatus(err) === 403;
          }
        }
        return false;
      } finally {
        letGo();
      }
    },
    [
      sampleId,
      datasetId,
      currentUserId,
      labels,
      queryClient,
      visitRef,
      lastLoadedRef,
      hydratedRef,
      ledgerRef,
      saveErrorRef,
      setSaveError,
      saveRefusedRef,
      setLastSaveTime,
      setStaleSave,
      setStoredBeforeStale,
      setLastSaveUncertain,
      clearDoubts,
      videoChangeRef,
      videoChangeIn,
      noteVideoChange,
    ],
  );

  /** The save with no options, for the panels' and buttons' callbacks. */
  const save = useCallback(() => handleSave(), [handleSave]);

  /** Resolves once no save is in progress: the current one, and any that took
   *  the lock right after it. */
  const saveDone = useCallback(async () => {
    while (saveLockRef.current) await saveLockRef.current.released;
  }, []);

  // After a save refused as stale, discards the page's copy and loads the
  // server's. It increments the visit counter like a sample switch, so a save
  // still in flight ends without touching the page's state, and switching to
  // another sample during the fetch cancels the reload. The page is read-only
  // while it loads; a failed fetch leaves the work as it was.
  const reloadFromServer = useCallback(async () => {
    if (!sampleId || saveLockRef.current) return;
    const visit = ++visitRef.current;
    setReloading(true);
    setHydrated(null);
    try {
      const res = await refetchAnnotations();
      if (visitRef.current !== visit) return;
      if (res.isError) {
        setHydrated(sampleId);
        setSaveError('The newer version could not be loaded. Try again in a moment.');
        return;
      }
      useAnnotationStore.getState().resetForSample();
      setSaveError(null);
      loadAgain();
    } finally {
      setReloading(false);
    }
  }, [sampleId, visitRef, setHydrated, refetchAnnotations, setSaveError, loadAgain]);

  /**
   * Runs a server-side change after which the page reloads (a change of the
   * final set, tracked shapes accepted). The page's work is saved first, since
   * anything not on the server would be lost in the reload, and the page stays
   * read-only until the change is done and the page has reloaded, since a
   * shape drawn in the meantime would be lost in the reload.
   */
  const runServerChange = useCallback(
    async <T>(
      run: () => Promise<T>,
      words: {
        /** Shown when the work could not be saved first. */
        notSaved: string;
        /** Shown when the change fails and the error has no message of its own. */
        failed: string;
        /** Shown while the change runs, instead of the default final-set message. */
        busy?: string;
      },
      after?: {
        done?: (result: T) => Promise<void>;
        failed?: () => void;
      },
    ): Promise<boolean> => {
      if (!sampleId || serverChangingRef.current) return false;
      // Continue only once everything is saved and nothing was edited during
      // the save. (A user who does not have the final set never saves its rows,
      // so their save can still succeed.)
      if (
        (useAnnotationStore.getState().isDirty && !(await handleSave())) ||
        useAnnotationStore.getState().isDirty
      ) {
        useToastStore.getState().add('error', words.notSaved);
        return false;
      }
      serverChangingRef.current = true;
      setBusyWords(words.busy ?? null);
      setServerChanging(true);
      try {
        const result = await run();
        await after?.done?.(result);
      } catch (err) {
        useToastStore
          .getState()
          .add('error', extractErrorMessage(err, words.failed), { cause: err });
        after?.failed?.();
        return false;
      } finally {
        serverChangingRef.current = false;
        setServerChanging(false);
        setBusyWords(null);
      }
      await reloadFromServer();
      return true;
    },
    [sampleId, handleSave, reloadFromServer],
  );

  /** Runs a change of the final set. The set the server returns is stored as
   *  the latest, replacing any older response a refresh may bring back. */
  const runFinalAction = useCallback(
    (run: () => Promise<FinalSet>) =>
      runServerChange(
        run,
        {
          notSaved: 'Your changes are not saved yet, so the final set was not changed.',
          failed: 'The final set could not be changed',
        },
        {
          done: async (next) => {
            await queryClient.cancelQueries({ queryKey: ['final-set', sampleId] });
            queryClient.setQueryData(['final-set', sampleId], next);
          },
          failed: () => void queryClient.invalidateQueries({ queryKey: ['final-set', sampleId] }),
        },
      ),
    [runServerChange, queryClient, sampleId],
  );

  /** Runs the server-side acceptance of tracked shapes as the user's
   *  annotations, or into the final set while the user has it. */
  const runAccept = useCallback(
    (run: () => Promise<unknown>) =>
      runServerChange(run, {
        notSaved: 'Your changes are not saved yet, so nothing was accepted.',
        failed: 'These shapes could not be accepted.',
        busy: useAnnotationStore.getState().finalLayer
          ? 'Tracked shapes are being added to the final set. Editing resumes in a moment.'
          : 'Tracked shapes are becoming your annotations. Editing resumes in a moment.',
      }),
    [runServerChange],
  );

  return {
    handleSave,
    save,
    saveDone,
    reloadFromServer,
    runFinalAction,
    runAccept,
    serverChanging,
    busyWords,
    reloading,
  };
}
