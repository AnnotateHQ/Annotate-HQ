import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Point } from '@/lib/geometry';
import type { Sample } from '@/types';
import type { Label } from '@/api/labels';
import { listAnnotations, type AnnotationResponse } from '@/api/annotations';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
  type EditorAnnotation,
} from '@/stores/editor';
import { emptyLedger, ledgerFromLoad, type SaveLedger } from '@/lib/saveLedger';
import { httpStatus } from '@/lib/apiErrors';
import type { SaveStatus } from './useSaveStatus';

/** Clears what the editor's stores keep from the previously open sample. The
 *  annotation store is reset first, so that the UI store's switch back to the
 *  Select tool finds no drawing in progress to restore. */
function resetStoresForSample() {
  useAnnotationStore.getState().resetForSample();
  useEditorUIStore.getState().resetForSample();
  useViewportStore.getState().resetForSample();
  usePlaybackStore.getState().resetForSample();
}

/** Converts a saved annotation into the editor's form, with its label's name and color. */
function toEditorAnnotation(a: AnnotationResponse, label: Label | undefined): EditorAnnotation {
  const geo = a.geometry as {
    points?: number[][];
    frame_start?: number;
    frame_end?: number;
    text?: string;
  };
  return {
    id: a.id,
    labelId: a.label_id,
    labelName: label?.name ?? 'Unknown',
    labelColor: label?.color ?? '#888888',
    frameNumber: a.frame_number,
    type: a.annotation_type,
    // The server's geometry is [x, y] pairs; malformed points are dropped
    // here so the editor works with checked tuples throughout.
    geometry: (geo.points ?? []).filter((pt): pt is Point => pt.length === 2),
    groupId: a.group_id ?? null,
    instanceId: a.instance_id ?? null,
    ...(geo.text != null ? { text: geo.text } : {}),
    frameStart: geo.frame_start ?? null,
    frameEnd: geo.frame_end ?? null,
    trackId: a.track_id ?? null,
    confidence: a.confidence ?? null,
    source: (a.source as EditorAnnotation['source']) ?? 'manual',
    createdById: a.created_by_id ?? null,
    adjudicatesId: a.adjudicates_id ?? null,
    isFinal: a.is_final ?? false,
    ...(a.is_final && a.attributes?.final != null ? { built: true } : {}),
    serverUpdatedAt: a.updated_at ?? null,
    visible: true,
  };
}

/** True for a 403 response, which means the user was unassigned, removed or demoted. */
function refusedAccess(error: unknown): boolean {
  return httpStatus(error) === 403;
}

interface LoadOptions {
  sampleId: string | undefined;
  sample: Sample | undefined;
  sampleError: unknown;
  labels: Label[];
  currentUserId: string | undefined;
  status: Pick<SaveStatus, 'setSaveError' | 'saveRefusedRef' | 'clearDoubts' | 'resetForSample'>;
}

/**
 * Loads the sample's saved annotations into the editor's store. Nothing can be
 * drawn until they are loaded, because the load replaces the whole store and
 * anything drawn earlier would be lost.
 *
 * Moving to another sample first clears the stores and increments a visit
 * counter, so that work still running for the previous sample (a save, a
 * reload) can detect that the page has moved on.
 */
export function useAnnotationLoad({
  sampleId,
  sample,
  sampleError,
  labels,
  currentUserId,
  status,
}: LoadOptions) {
  const { setSaveError, saveRefusedRef, clearDoubts, resetForSample: resetSaveStatus } = status;

  // Fetched again every time the editor opens: a copy cached on an earlier
  // visit may be older than the last save, and editing would start from it.
  const {
    data: savedAnnotations,
    isFetchedAfterMount: annotationsFresh,
    isError: annotationsFailed,
    error: annotationsError,
    refetch: refetchAnnotations,
  } = useQuery({
    queryKey: ['annotations', sampleId],
    queryFn: () => listAnnotations(sampleId!),
    enabled: !!sampleId,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // The sample whose saved annotations are in the store. It is kept as state,
  // so the page re-renders when they arrive, and as a ref, for callbacks that
  // cannot wait for a render (a save).
  const [hydratedSample, setHydratedSample] = useState<string | null>(null);
  const hydratedRef = useRef<string | null>(null);
  const setHydrated = useCallback((id: string | null) => {
    hydratedRef.current = id;
    setHydratedSample(id);
  }, []);
  // The sample whose annotations the load last put in the store; null forces another load.
  const lastLoadedRef = useRef<string | null>(null);
  // Counts sample switches and reloads, so work that ends after one can tell
  // that the page has moved on.
  const visitRef = useRef(0);
  const ledgerRef = useRef<SaveLedger>(emptyLedger());
  // Bumped to run the load again after a deliberate reload.
  const [reloadNonce, setReloadNonce] = useState(0);
  const loadAgain = useCallback(() => {
    lastLoadedRef.current = null;
    setReloadNonce((n) => n + 1);
  }, []);

  // A 403 on a background refresh of the sample or of its annotations means the
  // user has lost access. This is shown at once rather than at the next save,
  // and the page keeps the unsaved work.
  const accessLost =
    (!!sample && refusedAccess(sampleError)) ||
    (hydratedSample === sampleId && refusedAccess(annotationsError));

  // When the sample loads again after a 403 (access restored, or the user
  // assigned again), the annotations are fetched again because their query
  // still has the old 403 error, and a save error caused by the 403 is cleared.
  const sampleAnswers = !!sample && !sampleError;
  const sampleAnsweredRef = useRef(sampleAnswers);
  useEffect(() => {
    const was = sampleAnsweredRef.current;
    sampleAnsweredRef.current = sampleAnswers;
    if (was || !sampleAnswers) return;
    if (refusedAccess(annotationsError)) void refetchAnnotations();
    if (saveRefusedRef.current) {
      saveRefusedRef.current = false;
      setSaveError(null);
    }
  }, [sampleAnswers, annotationsError, refetchAnnotations, saveRefusedRef, setSaveError]);

  // On a sample change, nothing counts as loaded until this sample's
  // annotations arrive. Otherwise, going back to the previous sample before then
  // would find it marked as loaded and allow drawing on an empty store that the
  // load then replaces. The state changes during render, its ref in the effect
  // below.
  const [sampleSeen, setSampleSeen] = useState(sampleId);
  if (sampleSeen !== sampleId) {
    setSampleSeen(sampleId);
    setHydratedSample(null);
  }

  // On a sample change, reset the stores. This effect is declared before the
  // load effect below so that it runs first and the load finds empty stores.
  useEffect(() => {
    visitRef.current += 1;
    resetStoresForSample();
    lastLoadedRef.current = null;
    hydratedRef.current = null;
    resetSaveStatus();
  }, [sampleId, resetSaveStatus]);

  useEffect(() => {
    // Load only data fetched on this visit, and not after a failed refetch. In
    // those cases the data is the copy cached on an earlier visit, and work
    // saved on top of it would restore what was changed or deleted since.
    if (!savedAnnotations || !annotationsFresh || annotationsFailed) return;
    // The annotations need the labels for their names and colors, so the load
    // waits for the labels. A sample with no annotations does not wait, or a
    // workspace with no labels would never finish loading.
    if (labels.length === 0 && savedAnnotations.length > 0) return;
    if (savedAnnotations.length > 0 && savedAnnotations[0]?.sample_id !== sampleId) return;
    if (lastLoadedRef.current === sampleId) return;
    lastLoadedRef.current = sampleId ?? null;
    const labelMap = new Map(labels.map((l) => [l.id, l]));
    const mapped = savedAnnotations.map((a) => toEditorAnnotation(a, labelMap.get(a.label_id)));
    const store = useAnnotationStore.getState();
    store.setAnnotations(mapped);
    store.seedIdentityCounters(mapped);
    ledgerRef.current = ledgerFromLoad(mapped, currentUserId);
    clearDoubts();
    setHydrated(sampleId ?? null);
  }, [
    savedAnnotations,
    annotationsFresh,
    annotationsFailed,
    labels,
    sampleId,
    currentUserId,
    reloadNonce,
    clearDoubts,
    setHydrated,
  ]);

  // Leaving the editor has the same effect as a sample switch on work still
  // running: a save that finishes afterwards leaves the page's state alone,
  // and a late save (one a status change was waiting for) finds nothing loaded
  // and is refused, instead of saving the emptied store over this sample's work.
  useEffect(
    () => () => {
      visitRef.current += 1;
      lastLoadedRef.current = null;
      hydratedRef.current = null;
      useAnnotationStore.getState().setAnnotations([]);
    },
    [],
  );

  return {
    annotationsFailed,
    refetchAnnotations,
    hydratedSample,
    hydratedRef,
    setHydrated,
    lastLoadedRef,
    visitRef,
    ledgerRef,
    loadAgain,
    loadingAnnotations: !!sampleId && hydratedSample !== sampleId,
    accessLost,
  };
}

export type AnnotationLoad = ReturnType<typeof useAnnotationLoad>;
