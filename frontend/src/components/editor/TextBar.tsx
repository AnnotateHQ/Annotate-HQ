import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchFreeTextLabel, type Label } from '../../api/labels';
import { editorTakesKey, typedWithAltGr } from '../../hooks/editor/keyGuard';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { keptToClipOf } from '@/lib/sampleClips';
import { MAX_TEXT_LENGTH } from '@/lib/saveLimits';
import { textLabelsInKeyOrder } from '@/lib/textLabels';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { tagSpan } from '../../stores/editor/annotationStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { refusedAsReadOnly } from '../../hooks/editor/readOnlyNotice';
import { frameName, frameNaming, stretchName, useFrameNaming } from '@/lib/frameNaming';
import { newId } from '@/lib/newId';

/** Matches text that is empty once invisible characters are left out. The
 *  server strips such characters and rejects an empty text, which would make
 *  the whole save fail, so blank text is never stored. */
const BLANK = /^[\s\u200b-\u200f\u2060\ufeff\u061c\u202a-\u202e\u2066-\u2069]*$/;

/** Text mode's input area, under the video. Free text, always the first label,
 *  is for writing anything on a frame. Every other text label has a meaning of
 *  its own: its number or a click notes it on the frame, and the box is then
 *  ready for its text, which is optional. The frame does not change: Tab goes
 *  to the next frame. A stretch of frames is marked with [ on its first frame
 *  and ] on its last; the bar then asks for the label (its number or a click,
 *  Free text included) and the box is ready for the stretch's text. After [,
 *  a label's number also ends the stretch on the frame on screen, as in Events
 *  mode. Everything works from the keyboard: the box is focused on arrival and
 *  after Enter or Escape in the frame number field, Tab moves to the next frame
 *  and keeps the focus in the box, Enter leaves the box (and, pressed outside
 *  it, focuses it again), and Escape undoes the typing, drops the marked
 *  stretch and returns to Free text.
 *
 *  Text becomes an annotation with the first key typed, as a shape does once
 *  drawn: Save sends it, and leaving the page warns about it. The box shows
 *  only what the store has for the current frame and label, so it can never
 *  fall out of step with them. */
export default function TextBar({
  labels,
  workspaceId,
  save,
}: {
  labels: Label[];
  workspaceId: string;
  save: () => unknown;
}) {
  // Names frames as "frame", or as "slice" counted from 1 on a scan
  // (lib/frameNaming).
  const naming = useFrameNaming();
  const boxId = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const annotations = useAnnotationStore((s) => s.annotations);
  const readOnly = useAnnotationStore((s) => s.readOnly);
  const readOnlyMessage = useAnnotationStore((s) => s.readOnlyMessage);
  const finalLayer = useAnnotationStore((s) => s.finalLayer);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const setActiveLabel = useEditorUIStore((s) => s.setActiveLabel);
  const eventRangeStart = useEditorUIStore((s) => s.eventRangeStart);
  const uid = useAuthStore((s) => s.user?.id);

  // Fetched on each visit. The server creates the Free text label when it is
  // missing, so one deleted in the meantime comes back.
  const { data: free, error: freeError } = useQuery({
    queryKey: ['free-text-label', workspaceId],
    queryFn: () => fetchFreeTextLabel(workspaceId),
    refetchOnWindowFocus: false,
  });
  const queryClient = useQueryClient();
  const freeIsNew = !!free && !labels.some((l) => l.id === free.id);
  useEffect(() => {
    if (freeIsNew) void queryClient.invalidateQueries({ queryKey: ['labels', workspaceId] });
  }, [freeIsNew, queryClient, workspaceId]);
  // The server creates Free text on a workspace's first visit. Until it has
  // answered, Free text is not in the list, so the box and number 1 would
  // belong to another label and typed text would be saved under it. The bar
  // therefore waits for it.
  const freeKnown = !!free || labels.some((l) => l.free_text);
  const textLabels = useMemo(
    () => (freeKnown ? textLabelsInKeyOrder(labels, free) : []),
    [freeKnown, labels, free],
  );
  const chosen = textLabels.find((l) => l.id === activeLabelId) ?? textLabels[0] ?? null;
  const onFrame = useMemo(
    () =>
      annotations.filter((a) => {
        if (a.type !== 'text') return false;
        if (a.createdById && !a.isFinal && hiddenAnnotatorIds.has(a.createdById)) return false;
        const [first, last] = tagSpan(a);
        return currentFrame >= first && currentFrame <= last;
      }),
    [annotations, currentFrame, hiddenAnnotatorIds],
  );
  const canEdit = useCallback(
    (a: EditorAnnotation) => (finalLayer ? !!a.isFinal : !a.isFinal && isOwnAnnotation(a, uid)),
    [finalLayer, uid],
  );
  // A text picked from the list under the labels. A label can have more than
  // one text on a frame in the final set, which keeps two annotators' different
  // texts. A pick belongs to the frame it was made on.
  const [picked, setPicked] = useState<{ id: string; frame: number } | null>(null);
  if (picked && picked.frame !== currentFrame) setPicked(null);
  const pickedId = picked?.id ?? null;
  // A stretch ended with ] waits for its label. The question belongs to the
  // mark and the frame it was asked on: moving or a new mark drops it.
  const [asked, setAsked] = useState<{ start: number; end: number } | null>(null);
  if (asked && (asked.start !== eventRangeStart || asked.end !== currentFrame)) setAsked(null);
  const asking = asked !== null && asked.start === eventRangeStart && asked.end === currentFrame;
  // Free text chosen for a stretch: the text is made over the stretch with the
  // first key typed, since a Free text with nothing written is not kept.
  const [freeStretch, setFreeStretch] = useState<{ span: [number, number]; frame: number } | null>(
    null,
  );
  if (freeStretch && freeStretch.frame !== currentFrame) setFreeStretch(null);
  const editable = onFrame.filter(canEdit);
  const mine =
    editable.find((a) => a.id === pickedId) ?? editable.find((a) => a.labelId === chosen?.id);
  // The texts on the frame, listed over the box. The one in the box is listed
  // too, so a label noted on the frame shows there at once, but not a Free
  // text, which is all in the box.
  const listed = onFrame.filter((a) => a !== mine || a.labelId !== free?.id);
  // The id of the text being typed into, once its single undo step has been
  // pushed. Ctrl+Z or Escape then undoes everything typed, not one letter.
  const typing = useRef<string | null>(null);

  /** Goes back to Free text, the bar's default unless a label is being worked
   *  on. */
  const backToFree = useCallback(() => {
    useEditorUIStore.getState().setActiveLabel(null, 'Unlabeled', '#ef4444');
    setPicked(null);
    setFreeStretch(null);
    typing.current = null;
  }, []);
  // Every frame change goes back to Free text as well (the pick is dropped above).
  useEffect(() => {
    useEditorUIStore.getState().setActiveLabel(null, 'Unlabeled', '#ef4444');
    typing.current = null;
  }, [currentFrame]);

  /** Extends a text to cover the given frames, kept inside one clip on a
   *  sample made of clips. Returns false, with a warning, when another of the
   *  user's texts of that label is in the way. */
  const spread = (row: EditorAnnotation, frames: number[]) => {
    const { clips } = usePlaybackStore.getState();
    const [first, last] = tagSpan(row);
    const inClip = (frame: number) => (clips ? keptToClipOf(clips, first, frame) : frame);
    const ends = frames.map(inClip);
    const from = Math.min(first, ...ends);
    const to = Math.max(last, ...ends);
    const clash = ownTextIn(row.labelId, from, to, row.id);
    if (clash) {
      const [a, b] = tagSpan(clash);
      useToastStore
        .getState()
        .add(
          'warning',
          `There is another ${row.labelName} in that stretch, on ${stretchName(a, b)}: ` +
            'change or remove it first, or mark a shorter stretch.',
        );
      return false;
    }
    useAnnotationStore
      .getState()
      .updateAnnotation(row.id, { frameNumber: from, frameStart: from, frameEnd: to });
    useEditorUIStore.getState().setEventRangeStart(null);
    useToastStore
      .getState()
      .add('success', `${row.labelName} now covers ${frameNaming().span(from, to)}`);
    return true;
  };

  /** Adds a new text on this frame, or over the given stretch, and returns its
   *  id. */
  const addRow = (label: Label, words?: string, span?: [number, number]): string => {
    let [first, last] = span ?? [currentFrame, currentFrame];
    const clash = last > first ? ownTextIn(label.id, first, last) : undefined;
    if (clash) {
      // Two texts of one label on a frame cannot be told apart in the bar, so
      // the new text goes on this frame only. The mark is cleared, otherwise
      // every later text would get the same warning.
      const [a] = tagSpan(clash);
      useToastStore
        .getState()
        .add(
          'warning',
          `Written on this ${frameNaming().word} only: ${frameName(Math.max(a, first))}, in the stretch marked, ` +
            `already has a ${label.name}. Change that one, or mark a stretch without it.`,
        );
      first = last = currentFrame;
      useEditorUIStore.getState().setEventRangeStart(null);
    }
    const store = useAnnotationStore.getState();
    const id = newId();
    store.addAnnotation({
      id,
      labelId: label.id,
      labelName: label.name,
      labelColor: label.color,
      frameNumber: first,
      ...(last > first ? { frameStart: first, frameEnd: last } : {}),
      type: 'text',
      ...(words ? { text: words } : {}),
      geometry: [],
      ...store.getNextGroupAndInstance(label.id),
      source: 'manual',
      visible: true,
    });
    typing.current = id;
    // The stretch is announced, because its first frame may have been marked a
    // while ago.
    if (last > first) {
      useToastStore
        .getState()
        .add('success', `${label.name} over ${frameNaming().span(first, last)}`);
    }
    return id;
  };

  /** True on a sample of separate keyframes, whose frames are separate
   *  pictures: no stretch is made between them. A sample at a reduced frame
   *  rate is a video, so it has stretches. */
  const separateFrames = () => {
    const { keyframes, keptOnly } = usePlaybackStore.getState();
    return !!keyframes?.length && !keptOnly;
  };

  /** Finds a text of this label that the user can edit and that overlaps
   *  these frames, other than ``except``. */
  const ownTextIn = (labelId: string, first: number, last: number, except?: string) =>
    useAnnotationStore.getState().annotations.find((a) => {
      if (a.type !== 'text' || a.labelId !== labelId || a.id === except || !canEdit(a)) {
        return false;
      }
      const [from, to] = tagSpan(a);
      return from <= last && to >= first;
    });

  const write = (words: string) => {
    if (!chosen) return;
    const store = useAnnotationStore.getState();
    if (BLANK.test(words)) {
      // A Free text with no text left is removed. Any other label keeps its
      // annotation with the text cleared, since the label has a meaning of its
      // own.
      if (mine && mine.labelId === free?.id) {
        store.removeAnnotation(mine.id);
        typing.current = null;
      } else if (mine) {
        if (typing.current !== mine.id) {
          store.pushUndo();
          typing.current = mine.id;
        }
        store.updateAnnotationSilent(mine.id, { text: undefined });
      }
      return;
    }
    if (mine) {
      if (typing.current !== mine.id) {
        store.pushUndo();
        typing.current = mine.id;
      }
      store.updateAnnotationSilent(mine.id, { text: words });
      return;
    }
    // Text goes on this frame, or over the stretch Free text was chosen for.
    addRow(chosen, words, chosen.id === free?.id ? freeStretch?.span : undefined);
    setFreeStretch(null);
  };

  /** Finishes the current text: trims whitespace at both ends, and makes the
   *  next edit a new undo step. */
  const settle = () => {
    const store = useAnnotationStore.getState();
    const row = mine && store.annotations.find((a) => a.id === mine.id);
    const trimmed = row?.text?.trim();
    if (row && trimmed && trimmed !== row.text) {
      store.updateAnnotationSilent(row.id, { text: trimmed });
    }
    typing.current = null;
  };

  /** Moves to the next or previous frame. */
  const step = (backward: boolean) => usePlaybackStore.getState().stepSampled(backward ? -1 : 1);

  /** Ends a stretch (the ] key or the end flag button): the bar asks for its
   *  label, which its number or a click gives (closeStretch). */
  const endRange = () => {
    const start = useEditorUIStore.getState().eventRangeStart;
    if (start === null) {
      useToastStore
        .getState()
        .add('warning', `Mark the first ${frameNaming().word} of the stretch first, with [`);
      return;
    }
    if (separateFrames()) {
      useEditorUIStore.getState().setEventRangeStart(null);
      useToastStore
        .getState()
        .add(
          'warning',
          `This sample's ${frameNaming().words} are separate pictures, so text goes on one at a time.`,
        );
      return;
    }
    if (refusedAsReadOnly()) return;
    setAsked({ start, end: currentFrame });
    box.current?.focus();
  };
  const endRangeRef = useRef(endRange);
  useLayoutEffect(() => {
    endRangeRef.current = endRange;
  });
  // The end flag button in the toolbar cannot reach this component, so it
  // increments textRangeEndAsked in the store and this effect runs endRange.
  const endAsked = useEditorUIStore((s) => s.textRangeEndAsked);
  const endAnswered = useRef(endAsked);
  useEffect(() => {
    if (endAsked === endAnswered.current) return;
    endAnswered.current = endAsked;
    endRangeRef.current();
  }, [endAsked]);

  const pick = (label: Label, row: string | null = null) => {
    setActiveLabel(label.id, label.name, label.color);
    setPicked(row === null ? null : { id: row, frame: currentFrame });
    typing.current = null;
    box.current?.focus();
  };

  /** Ends the stretch marked with [ on the frame on screen, with this label: a
   *  text of the label at either end is extended over the stretch, otherwise a
   *  new one covers it. The box is then ready for its text, which is optional.
   *  For Free text, the text is made with the first key typed. */
  const closeStretch = (label: Label) => {
    const start = useEditorUIStore.getState().eventRangeStart;
    if (start === null) return;
    useEditorUIStore.getState().setEventRangeStart(null);
    setAsked(null);
    const atEnd =
      ownTextIn(label.id, start, start) ?? ownTextIn(label.id, currentFrame, currentFrame);
    if (atEnd) {
      if (spread(atEnd, [start, currentFrame])) pick(label, atEnd.id);
      return;
    }
    // On a sample of clips, a new stretch stays inside the clip on screen.
    const { clips } = usePlaybackStore.getState();
    const from = clips ? keptToClipOf(clips, currentFrame, start) : start;
    const span: [number, number] = [Math.min(from, currentFrame), Math.max(from, currentFrame)];
    if (label.id === free?.id) {
      pick(label);
      if (span[1] > span[0]) setFreeStretch({ span, frame: currentFrame });
      return;
    }
    const id = addRow(label, undefined, span);
    pick(label, id);
    // Escape in the box then takes the new text away, with whatever was typed,
    // in one step.
    typing.current = id;
  };

  /** Handles a label's number key. The first press adds the label to the frame
   *  (no text is needed), with the box ready for its text; the frame does not
   *  change. A second press removes it again, unless a text has been written:
   *  then it selects that text instead of losing it. After [, the number ends
   *  the stretch instead (closeStretch). */
  const note = (label: Label) => {
    if (refusedAsReadOnly()) return;
    if (useEditorUIStore.getState().eventRangeStart !== null && !separateFrames()) {
      closeStretch(label);
      return;
    }
    const there = editable.find((a) => a.labelId === label.id);
    if (there?.text) {
      pick(label, there.id);
    } else if (there) {
      const [first, last] = tagSpan(there);
      if (last > first) {
        // One key press would remove the whole stretch. As in Events mode,
        // frames are taken out of a stretch with Delete across frames instead.
        useToastStore
          .getState()
          .add(
            'warning',
            `This ${frameNaming().word} is in your ${label.name} of ${frameNaming().span(first, last)}. ` +
              `To take ${frameNaming().words} out of it, use Delete across ${frameNaming().words}.`,
          );
        return;
      }
      useAnnotationStore.getState().removeAnnotation(there.id);
      backToFree();
    } else {
      const id = addRow(label);
      pick(label, id);
      // Escape takes the label away again, with whatever was typed.
      typing.current = id;
    }
  };

  /** What a label's number or a click on it does: any other label than Free
   *  text is noted. Free text is chosen, or ends a stretch the bar asks the
   *  label of. */
  const choose = (label: Label) =>
    label.id !== free?.id ? note(label) : asking ? closeStretch(label) : pick(label);

  /** Returns the action for a number key, or null for other keys. */
  const numbered = (key: string) => {
    const label = /^[1-9]$/.test(key) ? textLabels[Number(key) - 1] : undefined;
    if (!label) return null;
    return () => choose(label);
  };

  // Text mode is for writing, so the box gets the focus on arrival, with no key
  // to press first. Not on a read-only sample, where the keys are for moving
  // around.
  const ready = chosen !== null;
  useEffect(() => {
    const { readOnly: locked, readOnlyTransient } = useAnnotationStore.getState();
    // Do not take the focus from another field being typed in (such as the
    // frame number field), because Free text can arrive a moment after the
    // user has started typing there.
    const at = document.activeElement;
    const typingElsewhere =
      at !== box.current &&
      (at instanceof HTMLInputElement ||
        at instanceof HTMLTextAreaElement ||
        at instanceof HTMLSelectElement);
    if (ready && (!locked || readOnlyTransient) && !typingElsewhere) box.current?.focus();
  }, [ready]);

  // The frame number field cannot reach this component: after Enter or Escape
  // there, it increments textBoxAsked in the store and the box takes the focus
  // back, as on arrival.
  const boxAsked = useEditorUIStore((s) => s.textBoxAsked);
  const boxAnswered = useRef(boxAsked);
  useEffect(() => {
    if (boxAsked === boxAnswered.current) return;
    boxAnswered.current = boxAsked;
    const { readOnly: locked, readOnlyTransient } = useAnnotationStore.getState();
    if (!locked || readOnlyTransient) box.current?.focus();
  }, [boxAsked]);

  const numberedRef = useRef(numbered);
  const chooseRef = useRef(choose);
  useLayoutEffect(() => {
    numberedRef.current = numbered;
    chooseRef.current = choose;
  });
  // A label clicked in the Labels tab does what its number does.
  const noteAsked = useEditorUIStore((s) => s.textNoteAsked);
  const noteAnswered = useRef(noteAsked.n);
  useEffect(() => {
    if (noteAsked.n === noteAnswered.current) return;
    noteAnswered.current = noteAsked.n;
    const label = textLabels.find((l) => l.id === noteAsked.labelId);
    if (label) chooseRef.current(label);
  }, [noteAsked, textLabels]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Enter is taken even on a focused button. In Text mode Tab moves
      // between frames, so a button has the focus only because it was clicked,
      // and Enter would press it again (for example the start flag, moving the
      // stretch) when the user means to go back to the box.
      if (!editorTakesKey(e, true)) return;
      if ((e.ctrlKey || e.metaKey || e.altKey) && !typedWithAltGr(e)) return;
      const target = e.target;
      // Keys typed in a field are left to it, as in the editor's shortcuts. A
      // select is skipped only when marked data-own-keys. Other selects, such
      // as the speed list, which keeps the focus after a pick, must not take
      // the number keys as speeds, so this handler takes them.
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLSelectElement && target.dataset.ownKeys !== undefined) ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        box.current?.focus();
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        usePlaybackStore.getState().stepSampled(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        endRangeRef.current();
        return;
      }
      const act = numberedRef.current(e.key);
      if (act) {
        e.preventDefault();
        // Key repeat is ignored: with the key pressed down, a number would add
        // and remove the label in turn.
        if (!e.repeat) act();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!chosen) {
    return (
      <section
        aria-label="Text"
        className="flex-shrink-0 border-t border-slate-300 dark:border-slate-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-slate-600 dark:text-slate-300"
      >
        {freeError ? `Text cannot be written here: ${extractErrorMessage(freeError)}` : 'Loading…'}
      </section>
    );
  }

  const n = naming;
  const marked = eventRangeStart !== null && !separateFrames();
  const from = Math.min(eventRangeStart ?? currentFrame, currentFrame);
  const to = Math.max(eventRangeStart ?? currentFrame, currentFrame);
  // After ], the bar waits for a label: said in a strip of its own, above the
  // labels, which are outlined as the choices.
  const keys = Math.min(textLabels.length, 9);
  const question = `${n.Words} ${n.show(from)} to ${n.show(to)}: press a label's number${
    keys > 1 ? `, 1 to ${keys}` : ''
  }`;
  const stretch = !marked
    ? `${n.Word} ${n.show(currentFrame)}`
    : asking
      ? ''
      : eventRangeStart === currentFrame
        ? `Stretch from ${n.word} ${n.show(currentFrame)}: go to its last ${n.word} and press ]`
        : `From ${n.word} ${n.show(from)} to ${n.show(to)}: ] ends the stretch here`;

  return (
    <section
      aria-label="Text"
      className="flex-shrink-0 space-y-1.5 border-t border-slate-300 dark:border-slate-600 bg-white dark:bg-gray-800 px-3 py-2"
    >
      {asking && (
        <div
          role="status"
          data-testid="text-asks-label"
          className="rounded border-2 border-amber-400 bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900 dark:border-amber-500 dark:bg-amber-950 dark:text-amber-100"
        >
          {question}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {textLabels.map((label, i) => {
          const written = onFrame.some((a) => a.labelId === label.id);
          return (
            <button
              key={label.id}
              aria-pressed={label.id === chosen.id}
              // As its number: Free text is chosen, any other label is noted
              // on the frame at once, with the box ready for its text.
              onClick={() => choose(label)}
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs ${
                asking ? 'ring-2 ring-amber-400 dark:ring-amber-500 ' : ''
              }${
                label.id === chosen.id
                  ? 'border-slate-500 dark:border-slate-400 bg-slate-100 dark:bg-slate-600 font-semibold text-slate-900 dark:text-white'
                  : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-gray-700'
              }`}
            >
              {i < 9 && (
                <span className="font-mono text-[0.625rem] text-slate-400 dark:text-slate-300">
                  {i + 1}
                </span>
              )}
              <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: label.color }} />
              {label.name}
              {written && (
                <span className="h-1.5 w-1.5 rounded-full bg-slate-500" title="Written" />
              )}
            </button>
          );
        })}
        {stretch && (
          <span className="ml-auto text-xs font-medium text-slate-600 dark:text-slate-300">
            {stretch}
          </span>
        )}
      </div>

      {listed.length > 0 && (
        <ul className="max-h-20 space-y-0.5 overflow-y-auto">
          {listed.map((a) => {
            const label =
              a !== mine && canEdit(a) ? textLabels.find((l) => l.id === a.labelId) : undefined;
            const words = (
              <>
                <span className="font-medium" style={{ color: a.labelColor }}>
                  {a.labelName}
                </span>{' '}
                <span className="whitespace-pre-wrap break-words">{a.text}</span>
              </>
            );
            return (
              <li
                key={a.id}
                aria-current={a === mine || undefined}
                className={`text-xs text-slate-600 dark:text-slate-300 ${
                  a === mine ? 'w-fit rounded bg-slate-100 dark:bg-slate-700 px-1 -mx-1' : ''
                }`}
              >
                {label ? (
                  <button
                    className="text-left hover:underline"
                    title="Change this text"
                    onClick={() => pick(label, a.id)}
                  >
                    {words}
                  </button>
                ) : (
                  words
                )}
              </li>
            );
          })}
        </ul>
      )}

      <label className="sr-only" htmlFor={boxId}>
        Text for {chosen.name}
      </label>
      <textarea
        id={boxId}
        ref={box}
        rows={2}
        maxLength={MAX_TEXT_LENGTH}
        // readOnly, not disabled: disabling takes the focus away, and the next
        // keys (on a frame still loading, for example) would run as shortcuts.
        readOnly={readOnly}
        value={mine?.text ?? ''}
        placeholder={
          readOnly
            ? readOnlyMessage
            : asking
              ? "Press a label's number"
              : chosen.id !== free?.id
                ? `${chosen.name}: details (optional)`
                : freeStretch
                  ? `Text for ${naming.span(...freeStretch.span)}`
                  : `Write anything about this ${naming.word}. Tab goes to the next ${naming.word}, Enter leaves the box, Shift+Enter starts a new line.`
        }
        onChange={(e) => write(e.target.value)}
        // Text is written on the frame on screen, so focusing the box pauses
        // the video.
        onFocus={() => usePlaybackStore.getState().setIsPlaying(false)}
        onBlur={settle}
        onKeyDown={(e) => {
          // Keys pressed while an input method is composing (Japanese,
          // Chinese, Korean) belong to it: Enter confirms the word.
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Tab') {
            e.preventDefault();
            settle();
            step(e.shiftKey);
          } else if (!mine?.text && e.key === '[') {
            // While the box is empty, nothing is being typed, so [ and ] act as
            // the stretch flags.
            e.preventDefault();
            useEditorUIStore.getState().setEventRangeStart(currentFrame);
          } else if (!mine?.text && e.key === ']') {
            e.preventDefault();
            endRange();
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            // The editor's shortcuts ignore keys in a text box, and the browser
            // would offer to save the page, so Ctrl+S saves from here.
            e.preventDefault();
            settle();
            void save();
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            // Enter on a chosen label with nothing written adds the label alone.
            // A marked stretch stays marked, for a later ].
            if (!mine && chosen.id !== free?.id) addRow(chosen);
            backToFree();
            box.current?.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (typing.current) useAnnotationStore.getState().undo();
            useEditorUIStore.getState().setEventRangeStart(null);
            backToFree();
            box.current?.blur();
          } else if ((asking || !mine?.text) && !e.ctrlKey && !e.metaKey && !e.altKey) {
            // With nothing written yet, or when the bar asks for a stretch's
            // label, a number key notes that label. The exception is 1 in Free
            // text: Free text is already label 1, so 1 is typed as text, unless
            // the bar asks for a label.
            const act = chosen.id === free?.id && e.key === '1' && !asking ? null : numbered(e.key);
            if (act) {
              e.preventDefault();
              if (!e.repeat) act();
            }
          }
        }}
        className="block w-full resize-none rounded border border-slate-300 dark:border-slate-600 px-2 py-1 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-slate-500 read-only:bg-slate-50"
      />
    </section>
  );
}
