import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { fileNamePart } from '@/lib/fileName';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Upload, Loader2 } from 'lucide-react';
import {
  useAnnotationStore,
  usePlaybackStore,
  useViewportStore,
  type EditorAnnotation,
} from '../../stores/editor';
import { effectiveEnd } from '../../stores/editor/playbackStore';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { refusedAsAnyShapesLocked, refusedAsReadOnly } from '../../hooks/editor/readOnlyNotice';
import { downloadSampleMask, fetchSampleCoco, type ExportContent } from '../../api/exports';
import { fetchFreeTextLabel, fetchLabels } from '../../api/labels';
import { fetchFinalSet } from '../../api/finalSet';
import { fetchDataset } from '../../api/datasets';
import type { Dataset, Sample } from '@/types';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { useDialogFocus } from '../ui/useDialogFocus';
import {
  saveLimitProblem,
  checkImport,
  cocoToAnnotations,
  emptySkips,
  holdsFreeText,
  jsonToAnnotations,
  leftOutReasons,
  fileDatasetId,
  otherSource,
  scaleAnnotations,
  sizeText,
  otherFrames,
  framesPastTheEnd,
  pastTheEndReason,
  type ImportSkips,
  notAlreadyHeld,
  withFreshIdentities,
  type FrameWindow,
} from '@/lib/cocoImport';
import { frameNaming } from '../../lib/frameNaming';
import { saveBlob } from '../../lib/saveBlob';
import { ownSizeChoice } from '../../lib/hls';

const MB = 1024 * 1024;
/** The largest annotation file the page reads. */
const MAX_UPLOAD_BYTES = 200 * MB;

interface Props {
  dataset: Dataset;
  sample: Sample;
  /** The download contains every annotator's layer and the review decisions, so
   *  it is offered only to people who already see all layers in the editor: this
   *  sample's reviewers, and managers who do not annotate it. Annotators work
   *  blind and get no download (the API refuses them too). */
  canManage: boolean;
}

/** The final-set information in an exported COCO file (written by the server's export_service). */
interface FinalSetInfo {
  built: boolean;
}

/** A file that has been read and checked, waiting for the user to choose what to
 *  do with their own annotations already on the sample. */
interface PendingImport {
  /** The annotations the file adds, checked against the limits for one person on a sample. */
  ok: EditorAnnotation[];
  /** Why the rest of the file is left out, one sentence each. */
  notes: string[];
  /** Parts of the file that are left out as expected (for example the file's
   *  final set, which is a copy of the annotators' work). They are mentioned to
   *  the user, but not as a warning. */
  asides: string[];
  /** Set when the file was made for another dataset whose pictures have the same
   *  size. The user is told, because the shapes may not belong to this sample. */
  caution: string | null;
  /** The user's own annotations currently on the sample. */
  own: EditorAnnotation[];
  /** True when the user is editing the final set, whose annotations then count as their own. */
  finalLayer: boolean;
}

const fmt = (n: number) => n.toLocaleString('en-US');

/** Lists up to three distinct items, then how many more there are. */
const someOf = (items: string[]) => {
  const unique = [...new Set(items)];
  const shown = unique.slice(0, 3).join(', ');
  return unique.length > 3 ? `${shown} and ${unique.length - 3} more` : shown;
};

/** Builds one sentence per reason the file reader gave for leaving annotations out. */
function skipReasons(skips: ImportSkips): string[] {
  const notes: string[] = [];
  if (skips.notPlaced > 0) {
    notes.push(
      `${fmt(skips.notPlaced)} not placed: on an image the file does not list, so with no ` +
        `${frameNaming().word} to go on.`,
    );
  }
  if (skips.kindConflicts.length > 0) {
    notes.push(
      `${fmt(skips.kindConflicts.length)} of a kind their label does not take ` +
        `(${someOf(skips.kindConflicts)}).`,
    );
  }
  if (skips.unknownCategories.length > 0) {
    // JSON.stringify puts each name in quotes, which makes a leading or trailing
    // space visible. Such spaces are a common cause of a mismatch.
    notes.push(
      `${fmt(skips.unknownCategories.length)} in categories no label of this workspace is named ` +
        `(${someOf(skips.unknownCategories.map((n) => JSON.stringify(n)))}): a category must ` +
        'match a label name exactly, capitals and spaces included.',
    );
  }
  if (skips.unknownLabels.length > 0) {
    notes.push(
      `${fmt(skips.unknownLabels.length)} with a label this workspace does not have ` +
        `(${someOf(skips.unknownLabels.map((n) => `"${n}"`))}).`,
    );
  }
  return notes;
}

/** Notes on where the reader placed annotations whose image has no frame number.
 *  These annotations are loaded, but the user should check them. */
/** Tags of a file made on sampled frames (such as 1 fps), loaded over the
 *  frames each stands for. */
function sampledTagsNote(skips: ImportSkips): string | null {
  const t = skips.sampledTags;
  if (!t || t.before === t.after) return null;
  const f = frameNaming();
  const tags = f.word === 'slice' ? 'slice marks' : 'tags';
  return (
    `The file's ${tags} are on sampled ${f.word}s: each is loaded over the ${f.word}s it ` +
    `stands for (${fmt(t.before)} as ${fmt(t.after)}).`
  );
}

function frameSourceNotes(skips: ImportSkips): string[] {
  const f = frameNaming();
  const notes: string[] = [];
  const { count, example } = skips.framesFromNames;
  if (count > 0 && example) {
    notes.push(
      count === 1
        ? `1 image has no ${f.word} number: its ${f.word} was read from its file name ` +
            `(${example.name} as ${f.word} ${f.show(example.frame)}).`
        : `${fmt(count)} images have no ${f.word} number: each one's ${f.word} was read from ` +
            `its file name (${example.name} as ${f.word} ${f.show(example.frame)}).`,
    );
  }
  if (skips.noFrame > 0) {
    notes.push(
      skips.noFrame === 1
        ? `1 image has no ${f.word} number, in the file or in its name: its annotations ` +
            `were put on ${f.word} ${f.show(0)}.`
        : `${fmt(skips.noFrame)} images have no ${f.word} number, in the file or in their ` +
            `names: their annotations were put on ${f.word} ${f.show(0)}.`,
    );
  }
  return notes;
}

/** Notes on shapes the file gives in a form the editor does not keep as it is.
 *  These shapes are loaded, but not exactly as the file gives them. */
function changedShapeNotes(skips: ImportSkips): string[] {
  const notes: string[] = [];
  if (skips.firstPartOnly > 0) {
    notes.push(
      skips.firstPartOnly === 1
        ? '1 outline is in several parts in the file: only its first part was loaded.'
        : `${fmt(skips.firstPartOnly)} outlines are in several parts in the file: only the ` +
            'first part of each was loaded.',
    );
  }
  if (skips.boxesForMasks > 0) {
    notes.push(
      skips.boxesForMasks === 1
        ? '1 mask is stored as RLE in the file: it was loaded as its bounding box.'
        : `${fmt(skips.boxesForMasks)} masks are stored as RLE in the file: each was loaded ` +
            'as its bounding box.',
    );
  }
  return notes;
}

/** The frames of the sample that the editor can reach, or null when the video's
 *  length is not known yet. */
function sampleFrames(): FrameWindow | null {
  const pb = usePlaybackStore.getState();
  const last = effectiveEnd(pb);
  if (!Number.isFinite(last)) return null;
  return {
    first: pb.rangeStart,
    last,
    wholeVideo: pb.rangeStart === 0 && (pb.rangeEnd == null || pb.rangeEnd >= pb.totalFrames - 1),
    clips: pb.clips,
    kept: pb.keptOnly && pb.keyframes?.length ? new Set(pb.keyframes) : null,
  };
}

/**
 * Editor download/upload of annotations as COCO (one sample). Download fetches the
 * exact same COCO the dataset export produces (one server function, identical
 * format). Upload accepts that COCO and re-loads it into the editor; it also still
 * reads the older custom-JSON exports for back-compat.
 */
export default function ImportExportMenu({ dataset, sample, canManage }: Props) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  // The confirmation dialog is rendered in a portal, outside the part of the page
  // that the "Your session has ended" panel makes inert. While that panel is
  // shown, the pending import is kept but the dialog is hidden, so Tab from the
  // panel cannot reach the dialog's buttons.
  const signedIn = useAuthStore((s) => s.status === 'authenticated');
  const toast = useToastStore((s) => s.add);
  const [downloading, setDownloading] = useState(false);
  // The menu opens on a click or a key press as well as on hover, so keyboard and
  // touch-screen users can reach it.
  const [open, setOpen] = useState(false);
  // After Escape or a choice closes the menu, it stays closed while the mouse is
  // still over it. Without this, the hover rule would keep it open.
  const [hoverOff, setHoverOff] = useState(false);
  const [pending, setPending] = useState<PendingImport | null>(null);
  // A file that has been read, and the question about it, belong to the sample
  // they were read for. Moving to another sample (Back or Forward keeps the editor
  // mounted) drops them, so "Replace my N" cannot replace the other sample's shapes.
  const [pendingSample, setPendingSample] = useState(sample.id);
  if (pendingSample !== sample.id) {
    setPendingSample(sample.id);
    setPending(null);
  }
  // Read after a file has been read, to drop it if another sample is open by then.
  const sampleIdRef = useRef(sample.id);
  useLayoutEffect(() => {
    sampleIdRef.current = sample.id;
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const dialogTitleId = useId();
  // The question about the loaded file is modal, like the app's other dialogs:
  // Tab stays in it and focus goes back where it was when it closes.
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, pending !== null && signedIn);
  // The same rule as the server's sees_all_layers: this sample's reviewers, and
  // managers who are not annotating it. A manager who annotates the sample works
  // blind like any annotator.
  const isReviewer = !!currentUserId && reviewerIdsOf(sample).includes(currentUserId);
  const isAnnotator = !!currentUserId && annotatorIdsOf(sample).includes(currentUserId);
  const canDownload = isReviewer || (canManage && !isAnnotator);
  // A video whose own size is not the stored one (a 1080p video's shapes are
  // stored at 1280×720) can be downloaded at its own size.
  const sizeChoice = ownSizeChoice(dataset);
  const [atOwnSize, setAtOwnSize] = useState(false);
  const ownSize = sizeChoice && atOwnSize ? sizeChoice.own : null;

  const { data: labels = [], isSuccess: labelsLoaded } = useQuery({
    queryKey: ['labels', dataset.workspace_id],
    queryFn: () => fetchLabels(dataset.workspace_id),
    enabled: !!dataset.workspace_id,
  });
  const queryClient = useQueryClient();

  // A click anywhere else closes the menu.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const handleDownload = async (content: ExportContent) => {
    setDownloading(true);
    try {
      const coco = await fetchSampleCoco(sample.id, content, ownSize ? 'native' : 'stored');
      const blob = new Blob([JSON.stringify(coco, null, 2)], { type: 'application/json' });
      saveBlob(
        blob,
        `${fileNamePart(dataset.name)}_${fileNamePart(sample.name)}_${content === 'final' ? 'final' : 'all'}_coco` +
          `${ownSize ? `_${ownSize.width}x${ownSize.height}` : ''}.json`,
      );
      // Warn when the final set has not been built yet, because an empty file on
      // its own would look as if the review had found nothing.
      const state = (coco as { info?: { final_set?: FinalSetInfo } }).info?.final_set;
      if (content === 'final' && state && !state.built) {
        toast('warning', "This sample's final set has not been built yet: the file is empty.");
      }
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Download failed'), { cause: err });
    } finally {
      setDownloading(false);
    }
  };

  /** A CT sample's final set as a 3D mask (a zip of a NIfTI file,
   *  labels.json and measurements.json), on the grid of the uploaded scan. */
  const handleMaskDownload = async () => {
    setDownloading(true);
    try {
      // Ask whether the final set is built alongside the mask download, because
      // the zip does not say, and a mask of zeros on its own would look as if the
      // review had found nothing. If that request fails, the mask is still saved.
      const [blob, state] = await Promise.all([
        downloadSampleMask(sample.id, 'final'),
        queryClient
          .fetchQuery({
            queryKey: ['final-set', sample.id],
            queryFn: () => fetchFinalSet(sample.id),
            staleTime: 0,
          })
          .catch(() => null),
      ]);
      saveBlob(blob, `${fileNamePart(dataset.name)}_${fileNamePart(sample.name)}_final_mask.zip`);
      if (state && !state.built) {
        toast('warning', "This sample's final set has not been built yet: the mask is empty.");
      }
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Download failed'), { cause: err });
    } finally {
      setDownloading(false);
    }
  };

  /** Loads the checked file into the editor, either in place of the user's own
   *  annotations or beside them. */
  const applyImport = (plan: PendingImport, mode: 'replace' | 'add') => {
    setPending(null);
    if (refusedAsReadOnly()) return;
    // Loading a file adds shapes of any label, and a Track run of the user locks
    // the shapes of the labels it tracks.
    if (refusedAsAnyShapesLocked()) return;
    const store = useAnnotationStore.getState();
    // A drawing in progress belongs to the set being replaced, so it is cleared
    // first (a polygon being extended is put back as it was) and is then replaced
    // or kept with the rest.
    store.clearDrawingPoints();
    const current = useAnnotationStore.getState().annotations;
    const others = current.filter((a) => isOthersAnnotation(a, currentUserId));
    const own = current.length - others.length;
    const ownNow = current.filter((a) => !isOthersAnnotation(a, currentUserId));
    // When adding beside the user's own annotations, an event tag or a text the
    // user already has would be stored only once by the server. Such annotations
    // are left out here, so the toast counts only what is really added.
    const fresh = mode === 'add' ? notAlreadyHeld(plan.ok, ownNow) : plan.ok;
    const alreadyHeld = plan.ok.length - fresh.length;
    const leftOut = [...plan.notes, ...plan.asides];
    const leftOutText = leftOut.length > 0 ? ` Left out: ${leftOut.join(' ')}` : '';
    if (fresh.length === 0 && alreadyHeld > 0) {
      toast(
        plan.notes.length > 0 ? 'warning' : 'success',
        `Nothing was loaded: you already have ${
          alreadyHeld === 1 ? 'the annotation' : `the ${fmt(alreadyHeld)} annotations`
        } in the file.${leftOutText}`,
      );
      return;
    }
    const loaded = mode === 'add' ? withFreshIdentities(fresh, current) : plan.ok;
    const tooMany = mode === 'add' && saveLimitProblem([...ownNow, ...loaded]);
    if (tooMany) {
      toast('error', `Nothing was loaded: that would make ${tooMany}.`);
      return;
    }
    const next = mode === 'add' ? [...current, ...loaded] : [...others, ...loaded];
    store.pushUndo();
    store.setAnnotations(next);
    store.seedIdentityCounters(next);
    store.setIsDirty(true);
    const what =
      mode === 'add' ? ` beside your ${fmt(own)}` : own > 0 ? ` in place of your ${fmt(own)}` : '';
    const already = alreadyHeld > 0 ? `, and left out ${fmt(alreadyHeld)} you already have` : '';
    toast(
      plan.notes.length > 0 || plan.caution ? 'warning' : 'success',
      `Loaded ${fmt(loaded.length)} annotation${loaded.length === 1 ? '' : 's'}${what}${already}.` +
        (plan.caution ? ` ${plan.caution}` : '') +
        leftOutText,
    );
  };

  const loadFile = async (file: File) => {
    const forSample = sample.id;
    // A file read whole and parsed on the page; a much larger one chosen by
    // mistake would freeze or crash the tab, with unsaved work in it.
    if (file.size > MAX_UPLOAD_BYTES) {
      toast(
        'error',
        `This file is too large to load here (${Math.ceil(file.size / MB).toLocaleString('en-US')} MB). ` +
          `The most is ${MAX_UPLOAD_BYTES / MB} MB.`,
      );
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(await file.text());
    } catch {
      toast('error', 'Invalid JSON file');
      return;
    }
    // Stop if another sample was opened while the file was being read: the file
    // was meant for this one.
    if (sampleIdRef.current !== forSample) return;
    // Valid JSON that is not an object ("null", a number, a list) has no
    // annotation fields to read, so it is refused with a message.
    if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
      toast('error', 'This file has no annotations: it is not an annotation export.');
      return;
    }
    const data = parsedJson as Record<string, unknown>;
    // COCO has images + categories; the older custom export does not. Both
    // are matched against the workspace's labels.
    const isCoco = Array.isArray(data.images) && Array.isArray(data.categories);
    if (!labelsLoaded) {
      toast('error', 'Labels are still loading. Try the upload again in a moment.');
      return;
    }
    // A file made for another video or scan is refused when its pictures have a
    // different size, because its shapes would land in the wrong place. When it
    // only comes from another dataset, the user is warned instead. A video's
    // file at another size with the same proportions is scaled to fit.
    const size = useViewportStore.getState().videoSize;
    const native =
      dataset.width && dataset.height ? { width: dataset.width, height: dataset.height } : null;
    const other = isCoco
      ? otherSource(data, {
          datasetId: dataset.id,
          width: size.width,
          height: size.height,
          native,
          mayScale: dataset.media_kind !== 'ct',
        })
      : null;
    const fileDataset = other?.name ? ` ("${other.name}")` : '';
    if (other?.kind === 'size') {
      toast(
        'error',
        `This file is for another ${frameNaming().thing}${fileDataset}, whose pictures are another ` +
          'size: its shapes would be in the wrong place. Nothing was loaded.',
      );
      return;
    }
    // A file whose frames are not this video's (another frame rate, another
    // length) is refused too: its frame N would be another picture here.
    const playback = usePlaybackStore.getState();
    const frameCount =
      playback.totalFrames > 0 ? playback.totalFrames : (dataset.frame_count ?? null);
    const framesOff = isCoco ? otherFrames(data, { fps: dataset.fps ?? null, frameCount }) : null;
    if (framesOff) {
      toast('error', `${framesOff} Nothing was loaded.`);
      return;
    }
    const otherDataset =
      other?.kind === 'dataset' || (other?.kind === 'scaled' && other.otherDataset)
        ? `The file was made for another dataset${fileDataset}: check that the shapes are in the right place.`
        : null;
    // A file at the video's own size is converted without a note: it is the
    // same picture.
    const scaledNote =
      other?.kind === 'scaled' && !other.own
        ? `The annotations in the file are in ${sizeText(other.from)}, but the ` +
          `${frameNaming().thing} is ${sizeText(native ?? size)}: they were scaled to fit.`
        : null;
    // The file has free texts, but the workspace has no free-text label yet (it is
    // created the first time someone opens Text mode). Create it now, as Text mode
    // would, otherwise every free text would count as an unknown label.
    let known = labels;
    if (isCoco && holdsFreeText(data) && !labels.some((l) => l.free_text)) {
      try {
        const free = await fetchFreeTextLabel(dataset.workspace_id);
        known = [...labels.filter((l) => l.id !== free.id), free];
        void queryClient.invalidateQueries({ queryKey: ['labels', dataset.workspace_id] });
      } catch {
        // Continue without it: the texts are then listed among those left out.
      }
      if (sampleIdRef.current !== forSample) return;
    }
    // In a file from this workspace (this dataset or another of its datasets), the
    // category ids are the labels' own ids, which stay the same when a label is
    // renamed. Annotations are then matched by id, because matching by name would
    // lose those of a label renamed since the export.
    const fromDataset = isCoco ? fileDatasetId(data) : null;
    const sameWorkspace =
      fromDataset === dataset.id ||
      (fromDataset !== null &&
        (await fetchDataset(fromDataset)
          .then((d) => d.workspace_id === dataset.workspace_id)
          // A dataset the user cannot see, or one that was deleted: match by name.
          .catch(() => false)));
    if (sampleIdRef.current !== forSample) return;
    const total = Array.isArray(data.annotations) ? data.annotations.length : 0;
    const skips = emptySkips();
    const read = isCoco
      ? cocoToAnnotations(data, known, skips, sameWorkspace, sampleFrames())
      : jsonToAnnotations(data, known, skips);
    const parsed = other?.kind === 'scaled' ? scaleAnnotations(read, other.from, size) : read;
    const caution =
      [
        scaledNote,
        otherDataset,
        sampledTagsNote(skips),
        ...frameSourceNotes(skips),
        ...changedShapeNotes(skips),
      ]
        .filter((n) => n !== null)
        .join(' ') || null;
    const named =
      skips.notPlaced +
      skips.kindConflicts.length +
      skips.unknownLabels.length +
      skips.unknownCategories.length;
    // Annotations left out for no reason the reader names are reported as
    // unreadable, without guessing a cause.
    // Tags made on sampled frames were joined into fewer (or spread over more).
    const joined = skips.sampledTags ? skips.sampledTags.before - skips.sampledTags.after : 0;
    const unreadable = total - parsed.length - named - joined;
    const skipNotes = [
      ...skipReasons(skips),
      ...(unreadable > 0
        ? [`${fmt(unreadable)} unreadable (no shape or ${frameNaming().word} this editor can use).`]
        : []),
    ];
    if (parsed.length === 0) {
      toast(
        'error',
        total === 0
          ? 'This file has no annotations.'
          : ['No annotation in the file could be loaded.', ...skipNotes].join(' '),
      );
      return;
    }
    // An annotation past the end means the file's frame numbers are not this
    // video's (a file from another video or another tool, or made at another
    // frame rate), so none of its annotations can be taken as on the right frame.
    if (frameCount !== null) {
      const past = framesPastTheEnd(parsed, frameCount);
      if (past.length > 0) {
        toast('error', `${pastTheEndReason(past, frameCount)} Nothing was loaded.`);
        return;
      }
    }
    // This writes to the store directly, bypassing the read-only check that the
    // editing tools apply, so it checks read-only itself.
    if (refusedAsReadOnly()) return;
    const store = useAnnotationStore.getState();
    // A file with every layer marks the final set's annotations. When the user is
    // editing the final set, their own set is the final set, so only the marked
    // annotations are loaded, not every annotator's work beside them. Otherwise
    // the marked annotations are a copy of the annotators' work, and only the
    // rest is loaded. A file that does not mix the two is loaded in full.
    const marked = parsed.filter((a) => a.isFinal);
    const mixed = marked.length > 0 && marked.length < parsed.length;
    const chosen = store.finalLayer
      ? (marked.length > 0 ? marked : parsed).map((a) => ({ ...a, isFinal: true }))
      : (mixed ? parsed.filter((a) => !a.isFinal) : parsed).map((a) => ({
          ...a,
          isFinal: false,
        }));
    // Annotations that a save would refuse are left out here, with a note, rather
    // than loaded and then refused at every later save.
    const frames = sampleFrames();
    const check = checkImport(chosen, frames);
    const notes = [...skipNotes, ...leftOutReasons(check, frames)];
    const leftOut = parsed.length - chosen.length;
    const asides: string[] = [];
    if (leftOut > 0) {
      asides.push(
        store.finalLayer
          ? `${fmt(leftOut)} not in the file's final set.`
          : `${fmt(leftOut)} in the file's final set (a copy of the annotators' work).`,
      );
    }
    if (check.ok.length === 0) {
      toast('error', `Nothing was loaded. ${[...notes, ...asides].join(' ')}`);
      return;
    }
    const fileTooBig = saveLimitProblem(check.ok);
    if (fileTooBig) {
      toast(
        'error',
        `Nothing was loaded: the file has ${fileTooBig}. ` +
          'Split the file and load each part into its own sample.',
      );
      return;
    }
    const own = store.annotations.filter((a) => !isOthersAnnotation(a, currentUserId));
    const plan: PendingImport = {
      ok: check.ok,
      notes,
      asides,
      caution,
      own,
      finalLayer: store.finalLayer,
    };
    // A user with no annotations of their own on the sample has nothing to lose,
    // so the file is loaded at once. Otherwise the user chooses between replacing
    // their annotations and adding to them.
    if (own.length === 0) applyImport(plan, 'replace');
    else setPending(plan);
  };

  const addTooMany = pending ? saveLimitProblem([...pending.own, ...pending.ok]) : null;

  return (
    <div
      ref={rootRef}
      className="relative group"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
          setHoverOff(true);
          toggleRef.current?.focus();
        }
        // Enter and Space press the focused button here. They are kept from the
        // editor's shortcuts, which would treat them as "finish the polygon" and
        // "play" and call preventDefault, so the button would not be pressed.
        if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof HTMLButtonElement) {
          e.stopPropagation();
        }
      }}
      onBlur={(e) => {
        // Tabbing out of the menu closes it.
        if (!rootRef.current?.contains(e.relatedTarget)) setOpen(false);
      }}
      onMouseLeave={() => setHoverOff(false)}
    >
      <button
        ref={toggleRef}
        onClick={() => {
          setOpen((o) => !o);
          setHoverOff(open);
        }}
        className="flex items-center gap-1 px-2 py-1.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-slate-600 rounded text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
        title="Download or upload annotations (COCO)"
        aria-label="Download or upload annotations (COCO)"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={menuId}
      >
        <Download size={14} />
        <Upload size={14} className="-ml-1" />
      </button>
      <div
        id={menuId}
        className={`${open ? 'block' : hoverOff ? 'hidden' : 'hidden group-hover:block'} absolute right-0 top-full pt-1 z-50`}
      >
        <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-slate-700 rounded-lg shadow-lg py-1 min-w-[210px]">
          {canDownload &&
            (
              [
                [
                  'final',
                  'Download the final set only (COCO)',
                  "The annotators' work, combined by the rule",
                ],
                [
                  'all',
                  'Download all layers + final set (COCO)',
                  "Every annotator's work and the final set; each annotation says whether it is in the final set",
                ],
              ] as const
            ).map(([content, text, title]) => (
              <button
                key={content}
                className="w-full px-3 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 disabled:opacity-60"
                onClick={() => {
                  setOpen(false);
                  setHoverOff(true);
                  void handleDownload(content);
                }}
                disabled={downloading}
                title={title}
              >
                {downloading ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Download size={14} />
                )}
                {text}
              </button>
            ))}
          {canDownload && sizeChoice && (
            <label
              className="flex items-center gap-2 px-3 py-1.5 text-xs text-gray-600 dark:text-gray-300 cursor-pointer"
              title={`Otherwise at ${sizeText(sizeChoice.stored)}, the resolution the shapes are stored at`}
            >
              <input
                type="checkbox"
                checked={atOwnSize}
                onChange={(e) => setAtOwnSize(e.target.checked)}
              />
              Original video resolution, {sizeText(sizeChoice.own)}
            </label>
          )}
          {canDownload && dataset.media_kind === 'ct' && (
            <button
              className="w-full px-3 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 disabled:opacity-60"
              onClick={() => {
                setOpen(false);
                setHoverOff(true);
                void handleMaskDownload();
              }}
              disabled={downloading}
              title="The final set as a 3D mask on the scan's own grid, one value per label. labels.json gives each label's volume; measurements.json gives every measurement"
            >
              {downloading ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Download size={14} />
              )}
              Download the final set as a 3D mask (NIfTI)
            </button>
          )}
          <button
            className="w-full px-3 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2"
            onClick={() => {
              setOpen(false);
              setHoverOff(true);
              fileRef.current?.click();
            }}
            title="Load a COCO file (or an older Annotate HQ JSON export) into the editor"
          >
            <Upload size={14} />
            Upload annotations (COCO)
          </button>
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".json"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        data-testid="coco-upload-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Emptied, so choosing the same file again reads it again.
          e.target.value = '';
          if (file) void loadFile(file);
        }}
      />

      {/* Rendered in a portal, outside the menu's hover group, so hovering the
          dialog does not open the menu behind it. */}
      {pending &&
        signedIn &&
        createPortal(
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30">
            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={dialogTitleId}
              tabIndex={-1}
              className="outline-none bg-white dark:bg-gray-800 rounded-lg shadow-xl border border-gray-200 dark:border-slate-700 p-5 max-w-md w-full mx-4 text-sm text-gray-700 dark:text-gray-200"
              onKeyDown={(e) => {
                // Tab goes on to the focus handling, which keeps it in the dialog.
                if (e.key !== 'Tab') e.stopPropagation();
                if (e.key === 'Escape') setPending(null);
              }}
            >
              <h3
                id={dialogTitleId}
                className="font-semibold text-gray-800 dark:text-gray-100 mb-2"
              >
                Load annotations from the file
              </h3>
              <p>
                The file has {fmt(pending.ok.length)} annotation
                {pending.ok.length === 1 ? '' : 's'} to load. You have {fmt(pending.own.length)} on
                this sample{pending.finalLayer ? ', the final set you are editing included' : ''}.
              </p>
              {pending.caution && (
                <div className="mt-2 text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded px-2 py-1.5">
                  {pending.caution}
                </div>
              )}
              {pending.notes.length > 0 && (
                <div className="mt-2 text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded px-2 py-1.5">
                  Left out of the file: {[...pending.notes, ...pending.asides].join(' ')}
                </div>
              )}
              {pending.notes.length === 0 && pending.asides.length > 0 && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Left out of the file: {pending.asides.join(' ')}
                </p>
              )}
              {addTooMany && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Adding would make {addTooMany}.
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-2 mt-4">
                <button
                  autoFocus
                  onClick={() => setPending(null)}
                  className="px-3 py-1.5 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                >
                  Cancel
                </button>
                <button
                  onClick={() => applyImport(pending, 'add')}
                  disabled={!!addTooMany}
                  className="px-3 py-1.5 text-xs border border-gray-300 dark:border-slate-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Add to mine
                </button>
                <button
                  onClick={() => applyImport(pending, 'replace')}
                  className="px-3 py-1.5 text-xs bg-[#36424e] dark:bg-brand-500 text-white rounded hover:bg-[#2c3640] dark:hover:bg-brand-400"
                >
                  Replace my {fmt(pending.own.length)}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
