# 12. Text on frames

Text mode lets you write words on a frame or on a stretch of frames. Use it for anything a shape
or an event cannot express, for example:

- captions to train a vision language model
- how much blood there is
- the quality of a dissection

On a CT scan, Text mode works the same way on slices. Tab goes to the next slice, and the events
mentioned below are slice marks. See [14-ct-scans.md](14-ct-scans.md).

## Setting it up

No setup is needed. Every workspace has a label called **Free text**, always number 1, for writing
anything on a frame. Anyone who can open the workspace can use it. Free text can be renamed and
stays number 1. It cannot be deleted or given another type.

For things people write again and again, add labels of type **Text** on the workspace's Labels
page, for example Moderate bleeding, Good dissection or Poor view. Pressing such a label's number
notes it on the frame, and the box is then ready for a text about it.

## Writing

1. Choose **Text** in the mode switch at the top of the editor.
2. Type in the box under the video. It writes a Free text on the current frame.

Text mode can be used entirely from the keyboard.

| Key | What it does |
|---|---|
| Enter | Go back to the box. This pauses the video if it is playing |
| 1 | Go back to Free text |
| 2 to 9 | Note the label on the frame. The box is then ready for its text: write it, or press Tab to go to the next frame without one. The frame does not change by itself. Press the number again to remove the label. A label with details is chosen in the box instead, and a label over a stretch stays (see below) |
| Tab | Go to the next frame. This also works from the box, and the box stays open. Shift+Tab goes back |
| Enter, in the box | Leave the box and go back to Free text. The keys then move around the video again. A stretch started on this frame stays started |
| Shift+Enter, in the box | Start a new line |
| Esc, in the box | Undo what you last typed or noted, clear a started stretch, leave the box, and go back to Free text |
| Q and E | Go to the previous or next frame, as in the other modes |
| A and D | Go to the previous or next frame that has text |
| `[` then `]` | Mark a stretch of frames, like the flags in Events mode. The bar then asks for its label (see below) |
| `[` then a number | Note the label over a stretch of frames in one step, as in Events mode (see below) |
| Ctrl+S | Save, as in the other modes. This also works from the box |

Clicking a label, in the bar or in the Labels tab, does the same as its number. To add details to
a label noted on one frame, click it in the list over the box.

In an empty box, the numbers 2 to 9 note labels instead of typing digits. To start a Free text
with one of these digits, type another character first.

### The Labels tab

In Text mode the right panel opens on the Labels tab, as in Events mode. It shows:

- each label's number key
- a check mark on the labels you have on the current frame

Drag a label to change its number. Free text stays first.

### How texts are kept

- A text is part of your annotations from the first key you type, like a shape once drawn. Save
  sends it to the server, and leaving the page warns you about unsaved text.
- Each person has at most one text per label on a frame.
- The box shows the text already on the frame. To change a text, go to its frame and edit it.
- To remove a Free text, empty the box. Emptying the box for another label keeps the label on the
  frame, without details. To remove that label, press its number again.
- Moving to another frame goes back to Free text.

### The same text over a stretch of frames

1. Go to the first frame of the stretch and press `[` or the start flag.
2. Go to the last frame and press `]` or the end flag. A strip above the labels asks for a
   label's number, and the labels are outlined.
3. Press the label's number, or click it. 1 is Free text.
4. Write the text for the stretch, or press Enter to leave it out. Free text needs words: without
   any, nothing is kept.

The label then covers the stretch, and a message confirms it. If the label already has a text at
either end, that text now covers the whole stretch. Esc drops the marked stretch, and moving to
another frame before choosing the label asks again at the next `]`.

Text typed while a stretch is marked goes on the current frame only, until `]`.

As a shortcut, as in Events mode, pressing a label's number after `[` ends the stretch on the
current frame with that label. Pressing it on the first frame itself notes the label on that frame
only.

`[` and `]` act as the flags only while the box is empty. Once the box has text, they are typed as
characters. The flags in the left toolbar always work.

Rules for stretches:

- A stretch never covers another text of the same label. Change or remove that text first.
  Otherwise the new text is written on the current frame only.
- Pressing a label's number inside a stretch does not remove the whole stretch. To take frames out
  of it, use Delete across frames, as in Events mode.
- On a sample of clips, a stretch stays inside the clip being written on.
- On a sample at a reduced frame rate, a stretch covers the video between its first and last frame.
- On a sample of separate frames, a text is on its one frame only, and `]` says so.

### What the bar shows

- A label with text on the current frame has a dot.
- Above the box is a list of the other labels' texts on this frame, and of what other people wrote
  where you can see their work. Click one of your own texts to change it.

## Review, final set and exports

- **Assignment and review.** Text goes through assignment, blind annotation and review like any
  other annotation, and Undo reverses it. Text does not count in agreement, because two people's
  words cannot be compared frame by frame.
- **The final set** keeps every text that was written, each one once, because words cannot be put
  to a vote. Whoever reviews the final set reads the texts there and keeps, changes or removes
  them.
- **Exports.** In COCO, a text is an annotation with `annotation_type` `text`, listed on the image
  of its first frame. The words are in `text`, and its label is the category. A text that covers a
  stretch has `frame_start` and `frame_end`, both inclusive. A label noted without details has no
  `text`. Importing the file brings the texts back. Free text in the file goes to the workspace's
  own Free text label, whatever each one is called.

## How it works

A text is a row of `annotations` with `annotation_type` `text`, under a label whose `label_type`
is `text`. Its words are optional. It goes through saves, layers, review and exports like any
other annotation.

Its `geometry` is `{"points": [], "text": "...", "frame_start": ..., "frame_end": ...}`. The
words are at most 4,000 characters (`MAX_TEXT_LENGTH` in `schemas/annotation.py`). They are cleaned
the same way as names. Shapes may have words too (see below). Events may not.

The Free text label:

- It is created by `POST /api/labels/free-text` the first time anyone opens Text mode in a
  workspace (`label_service.free_text_label`). Anyone who can open the workspace can trigger this.
- If a Text label named "Free text" already exists, that label becomes the Free text label. If a
  label of another type has that name, the new label gets the next free name ("Free text 2", and
  so on).
- It is identified by its flag, `labels.free_text`, not by its name. Each workspace has one.

Checks on the server:

- The server refuses a text under a label that is not of type Text, and refuses anything other
  than a text under a Text label. This applies even when a page loaded before a label's type
  changed still offers the old type.
- The same text saved from two tabs is stored once.

The bar is [`TextBar.tsx`](../frontend/src/components/editor/TextBar.tsx). It stores no state of
its own. The words are an annotation in the store from the first key, and the box shows what the
store has for the current frame and label, so the two cannot get out of step. Typing on a text in
one go is one Undo step. A click on a label in the Labels tab reaches the bar through
`textNoteAsked` in the editor store.

## Text on a shape

A shape can have a few words, such as "left hand" or "right hand". To add them:

- Right-click the shape and choose **Add text**, or **Edit text** if it already has words.
- Select the shape and use the **Text** field in its **Details**, under the Objects list.

Press Enter or leave the field to save. Press Esc to cancel. The words show next to the shape on
the video, and in the Objects list.

### Shapes that get the words

The words go on every shape of the object, on every frame. This includes the shapes of its track,
made by Track or Propagate, and the pieces of its group. A shape that is not part of an object
keeps the words for itself. Emptying the field removes the words. Writing words does not change
the shape: a tracked shape stays as the model made it.

New shapes of the object get the words too:

- **Track** takes them from the shape it starts the object from, or from a later shape that has
  words. Otherwise it takes them from the person's own shapes of the object, written after a run.
- **Propagate** gives the seed shape's words to its masks.
- Shapes **accepted** from Track, frame by frame or all at once, keep the words. So does a box that
  becomes its outline.
- **The final set** gives a shape the words that most of its source shapes have.

### Changing words after a run

When you change or empty the words on the object's shapes, your change takes precedence over the
words the run had when it ran. This also applies to frames not accepted yet. The old words do not
come back when you accept, in the tracked shapes' export, or in the rest of a run still going.

Every shape of the object counts, including the shape you drew that a Track run started from,
because a run makes that shape part of its object. See "Which object a shape belongs to" in
[11-tracking-and-clips.md](11-tracking-and-clips.md).

### Exports of shape text

In COCO, the words are in `text` on the shape's annotation, as on a text. The tracked shapes' COCO
export has them too. Importing the file brings them back. The CVAT export leaves them out.

### How shape text works

- The words are `geometry.text` on the annotation, as on a text. The editor allows at most 200
  characters (`ShapeTextField.tsx`, `setObjectText` in `annotationStore.ts`, `lib/shapeText.ts`).
- The tracker reads the words from the keyframes it starts from and writes them on each tracked
  shape (`geometry.text` on `tracked_shapes`). It passes them on from one chunk to the next.
- Code that reads a tracked shape's words (accepting, the export, the next chunk) first checks
  what the owner's shapes of the object say now. This is in
  [`tracking_service.py`](../backend/src/services/tracking_service.py), and in the editor in
  `hooks/editor/useAcceptTracked.ts`, `hooks/editor/trackedFix.ts`, and
  `hooks/useVideoPropagation.ts` when a run ends.
