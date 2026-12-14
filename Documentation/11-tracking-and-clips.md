# 11. Tracking and clips

This page covers three ways to work on long videos:

- **Propagate** follows one object from the editor.
- **Track** follows every object on the server.
- **Reduced samples and clips** make a sample of one frame every few, or of chosen stretches of
  the video.

Technical notes for developers are in [How it works](#how-it-works).

On a CT scan the same tools work on slices instead of frames. See [14-ct-scans.md](14-ct-scans.md).

## Propagate one object, forward and back

Propagate uses SAM2 to follow one object you drew across the frames around it. It runs from the
editor and suits a stretch of a few hundred frames. For a whole video, use Track (next section).

### Start a propagation

1. Select one of your own polygons or boxes with the select tool.
2. Press **Propagate this object →** under the video, or right-click the shape and choose
   **Propagate**.

The whole object is propagated: every piece of its group on that frame. The Propagation panel
opens in the sidebar. It has these settings:

- **Propagate forward**: the number of frames after the shape's frame. It starts at 100. A blue
  band on the timeline shows the run. A click on the timeline sets where it ends. The band starts
  at the frame on screen, marked with a thick line with a grip at its top; dragging that line, or
  Q and E, moves the frame on screen, and the end stays. The run then starts from the object's
  shape on that frame. When the object has no shape there, the start button is off and the
  panel says "This object has no shape on this frame." Escape closes the setup (a first Escape
  cancels a shape being drawn). When you propagate an object again (a tracked object, or one propagated before), the number starts at the last frame
  its masks reached. An amber note then says "This replaces the object's existing masks from
  frame N through M."
- **also back ... frames (optional)**: the number of frames before the shape's frame. The editor
  allows as many as fit in one run together with the forward frames. See the limit below.
- The model line: "Fine-tuned model: *name*" when the label is paired with a fine-tuned model
  (see [16-fine-tuning.md](16-fine-tuning.md)), otherwise "SAM2 Large (no fine-tuned model
  paired with this label)", with the label's built-in model (SAM2 Large, SAM2 Small or
  SurgiSAM2).
- The start button describes the run, for example **Propagate 121 frames (45–165)**.

### While it runs

First the editor captures the frames from the video on screen. The video stays still during the
capture, and you can annotate the frame on screen meanwhile. After the capture you can work
anywhere: on other frames, in Events mode or in Text mode.

The panel shows the progress:

- "Capturing frames… (12/121)" during the capture.
- "Propagating… 45%, about 2 minutes left" while SAM2 works.
- "Waiting: 1 Track or Propagate job ahead of you" while the AI service finishes another job.

The bar at the top of the editor also shows **Your propagation 45%**.

Leaving the page stops the run. A confirmation appears first: "Propagate is still running.
Leaving stops it. Leave anyway?" Closing the panel with its X also stops the run, in either
direction.

### Forward and back

The AI service first goes forward from the shape's frame to the last frame. Then it goes back from
the shape's frame to the first frame. Each frame is sent and tracked once. The frames after the
shape get the same masks as in a forward-only run.

### Your shapes on the way

The run also takes your own outlines and boxes of the object's label on its other frames, as a
Track run does. When it reaches such a frame, it compares the object's mask on the frame before
with your shapes there. A shape that overlaps the mask by at least 15% of the smaller of the two
is the object: SAM2 is given that shape there and goes on from it, so the object follows your
shape instead of drifting. An outline is given as the object's mask, a box as a box prompt, in
which SAM2 finds the object. Where the object is out of sight (an empty mask), a shape is taken
only when it is the only one on the frame.

The shapes sent are those in the run's layer, boxes found by the detector included, except shapes
made by Propagate or a Track run. Shapes of another tracked object are left out. An object's
outlines on a frame are one shape, its boxes another. At most 2,000 are sent, those nearest the
shape's frame (`pickUpCandidates` in
[`propagationResults.ts`](../frontend/src/hooks/propagationResults.ts)). A shape taken joins the
object when the masks are added, and the run adds nothing on its frame. An outline taken stays as
you drew it. A box taken becomes SAM2's outline of the object on its frame, as in a Track run
(`pickedBoxOutlines`). The AI service's side is `propagated_frames` and `pick_from` in
[`propagation.py`](../infrastructure/sam2-service/propagation.py).

### When it ends

The masks are added to your annotations at once. Each frame gets one polygon, in the object's
group, with `source` `propagated`. A message says "Propagated across 121 frames."
The forward frames are hatched on the timeline until you have
stepped through them.

If the object drifts, fix it on that frame and propagate again from there. The object's
propagated masks after that frame are replaced. The shapes you drew or changed are kept: a
changed mask becomes `manual`, and a later run adds nothing on its frame (`commitPropagation`).

If you started from a box, the box becomes SAM2's outline of the object on its frame.

Masks started from a final-set shape go into the final set when you are working on the final set.
Otherwise they stay in your own layer.

### Up to 600 frames forward in the editor

Propagate keeps every frame of its range in the AI service's memory at once. So a run from the
editor takes at most 601 frames: the shape's frame and 600 more. The limits are
`EDITOR_PROPAGATE_MAX` in
[`VideoPropagationPanel.tsx`](../frontend/src/components/editor/VideoPropagationPanel.tsx) and
`MAX_CLIP_FRAMES` in [`schemas/ai.py`](../backend/src/schemas/ai.py). The limit is lower when the
AI service reports less free memory. The panel asks `/video/limit` every 15 seconds while it is
open.

Above that limit:

- The panel shows one short warning: "Risk of drift. Better: annotate a few frames, then use the
  Track button on the left."
- The back frames are greyed out.
- The button starts a Track run of that one object on the server instead. It goes forward only,
  from that shape only. A message says "Tracking started. Progress shows at the top."

This run shows in the Track panel and the top bar like any Track run. Its shapes are added as you
see their frames. Your other objects and shapes of that label are not changed. A run of one object
(`seed_ids` and `object_ids` on `tracking_runs`) reads only the shapes it started from. It
follows, replaces and checks only its own object. It can start from any shape, including one that
a Track run made, and it keeps that shape. When you start it from a fix of a tracked object, or
from one of the object's shapes, it continues as that object.

### Where Propagate is in the code

- The panel is
  [`VideoPropagationPanel.tsx`](../frontend/src/components/editor/VideoPropagationPanel.tsx).
- The capture, the AI session and the result are in
  [`useVideoPropagation.ts`](../frontend/src/hooks/useVideoPropagation.ts) and
  [`propagationResults.ts`](../frontend/src/hooks/propagationResults.ts).
- The frames a run goes through are in
  [`propagationRange.ts`](../frontend/src/lib/propagationRange.ts).
- The AI service keeps one video session per run (`/video/init`, `/video/add_prompt` and
  `/video/propagate` in [`routes_video.py`](../infrastructure/sam2-service/routes_video.py)). The
  passes in each direction are `propagation_passes` in
  [`propagation.py`](../infrastructure/sam2-service/propagation.py).
- Pictures are sent at most 1,024 pixels on their longest side.

## Track objects through a video

Track follows every object you drew, on the server, to the end of the range. It keeps running when
you close the page. A frame where you drew an object yourself is a **keyframe**. A run works
through the video in **chunks**, blocks of up to 500 frames.

### Run Track in the editor

1. Draw each object on the frame where tracking should start, with a polygon, a box or points.
   You can draw on more frames: each one is used as a reference. Points on other objects on the
   same frame count as "not this object". Shapes made by Propagate on the frame where the run
   starts count as drawn: when the run starts they become your own shapes, no longer part of
   that propagation.
2. In Shapes mode, press **Track** in the left toolbar.
3. Set up the run in the panel:
   - **Label**: **All labels**, or one of the labels you drew or tracked before.
   - The model line says which SAM2 model tracks each label. A label paired with a fine-tuned
     model uses that model, as AI Segment and Propagate do. Other labels use plain SAM2,
     named with its size. A label with a size of its own is named with it. Example: "Model:
     Grasper with the fine-tuned “Grasper v2”, Blood with base SAM2, Small. Other labels with base
     SAM2, Large."
   - **From frame** is the frame on screen; it changes as you move through the video.
   - **To frame**: leave it empty to track to the end of the sample. The pin button ("Use the
     current frame") fills in the frame on screen. While the panel is open and no run of yours
     is going, a blue band on the timeline shows the frames from From to To. A click on the
     timeline sets To. Dragging the thick line at From moves the frame on screen, and so From.
     Escape closes the panel.
   - Every frame is tracked. On a sample with a reduced frame rate, **SAM2 looks at** chooses
     between the sample's frames and every frame of the video (see below).
4. Press the start button. It describes the run, for example **Track from frame 4 to 1,999**.
   Your unsaved changes are saved first.

Tracking goes forward from From. An object drawn on frame 4 is tracked from frame 4 on, and
objects drawn before From are left out, except objects tracked before, which continue from From.
The check mark next to a tracked object adds its shapes up to To, when To is set.

### Follow a run

While it runs, the Track panel shows the frames done out of the total, a progress bar and the
time left. The bar at the top of the video says **Your tracking 45%, about 30 minutes left**,
next to the GPU figures, as for Propagate.

You can close the page: tracking runs on the server. A page in a background tab is not updated
until you return to it.

When the run is done, a message says **Tracking done.** and the Track panel closes. Open it again
from the Track button to see the objects left to review. A run that is stopped or fails leaves the
panel open.

### Stop and resume a run

**Stop** is in the Track panel. The sample's reviewers and managers can also stop anyone's run. A
stopped run keeps what it tracked, and **Resume** continues from there.

A run's labels can use two models: one label with a fine-tuned model, the others with the base
model. Each part of the video is then tracked by the first model, then by the second. A part that
the last model has not started yet cannot be kept. So Stop asks first, in a dialog titled **Stop
now?** with the buttons **Stop** and **Keep going**. The dialog says, for example:

- "Frames 501 to 1,000 are not finished for every label yet, so they will not be kept."
- Before the first part is stored: "The part under way is not finished for every label yet, so it
  will not be kept."

Once the last model is working on a part, Stop keeps the frames it has reached, for every label.

### When a run stops by itself

A run stops by itself, and keeps what it tracked, when one of these happens:

- the account of the person who started it is deactivated,
- that person is taken off the sample or out of the organisation,
- the sample goes to review or is approved.

These checks run at each chunk, as for detection. Resume runs the same checks as Start.

A run in the final set (see below) continues during review. It stops once the person who started
it no longer has the final set or no longer reviews the sample.

If a fine-tuned model is deleted during a run, its label continues with the base model.

### The tracked labels are locked during your run

While your run is in progress, **the shapes of the labels it tracks cannot be used**, because the
run reads and writes them. The label lists (the Labels tab and the label list of each shape tool)
show a lock next to each of those labels. The strip above the video says "Tracked labels are locked
until it ends", and its hover names them. A change to one of them is refused with "Your Track run
is going: tracked labels are locked until it ends." Detect and TotalSegmentator wait when they
would write one of those labels, and Propagate waits for a shape of one of them. Imports wait for
the run to end.

You can still use **every other label**, events and texts, and you can still save: a save sends only what changed, so it never touches the shapes the run writes.

A run of every label locks every shape. The tools that make shapes are then greyed out, and the
refusal reads "Your Track run is going: shapes cannot be used until it ends. Events and Text can be
used."

Someone else's run does not lock your shapes, because a run reads and writes only the layer of the
person who started it. To the people who see every annotator's work on the sample (its reviewers,
and managers who are not annotating it), the panel says when others are tracking it: "Someone else
is tracking this sample." An annotator is not told of other annotators' runs, as they do not see
their work.

### Review the tracked shapes

Each tracked shape is added to your annotations when you see its frame.

- Frames you play or step through count. A move forward of up to 30 frames (300 while playing)
  counts the frames in between.
- A longer jump counts only the frame it lands on. The frames jumped over count once you look at
  them.
- Save as usual.
- Mark Complete asks first while some of your tracked shapes are on frames you have not seen
  (**Tracked shapes not added yet**, with **Mark complete anyway**). Those shapes are not your
  annotations yet, so the review, the agreement and the exports leave them out.
- The check mark next to an object in the Track panel (**Add to my annotations**) adds all its
  shapes at once. The tracked object remains. Tracking again from the same shape continues it and
  replaces the shapes added, the same as for shapes added by viewing their frames.

Under **Tracked objects**, each object shows how many frames are left to see. Click an object to
go to its first frame left. An object you have seen in full is accepted and leaves the list. When
nothing is left, the list disappears. On the timeline, a pale band shows what is left to see.

A run makes no report when it ends.

### Boxes become outlines

An object can start from a **box**, drawn or found by a detector, or continue from one. On that
frame, the box becomes SAM2's outline of the object when the run stores the frame. It is the same
annotation, now with SAM2's outline, and a later run still starts the object from it.

This applies only to a box that a run used. The run records which box it used (`box_id` in the
shape stored on that frame). A box drawn or found later stays a box, as does every box that no run
used. Propagate from a box does the same on its frame. An outline you drew stays as drawn.

From then on, the outline is part of its object, in the same group as the object's other frames.

### Delete tracked shapes

**Delete** a shape you do not want, on one frame or across frames. It is gone at once and does not
come back. This includes the shape you drew on a keyframe. The bin next to an object in the Track
panel deletes the object from every frame.

### Fix a run

- **Change the shape** on the frame where it goes wrong, or draw over it. Then set **From frame**
  to that frame and press Track. Everything after it is tracked again from your fix, and the
  shapes you had accepted after it are replaced by the new ones. What came before is kept, and so
  is every shape you changed.
- **Draw a shape on another frame** to add an object from that frame on, for example blood that
  appears partway. If an object of that label was lost, the new shape is taken as that object.
- **End here**, in the Track panel's list of objects, ends an object on the frame on screen. Its
  shapes after that frame are deleted, including those you had accepted. Later runs keep it
  ended.
- **Right-click any shape of the object** for actions on the whole object, every part of it. This
  works once the shape is accepted, which makes it one of your annotations. The menu has:
  - **Delete on this frame**.
  - **Delete from this frame to the end**. The object then ends on the frame before, so no run
    brings it back.
  - **Delete on every frame**. The object is deleted.

  For example, it removes a second object that a stray detector box started and SAM2 followed to
  the end of the video. The same menu works on the objects of a Propagate run, and on any
  object whose parts share a group on several frames, such as a structure TotalSegmentator
  found. One undo step brings your shapes back. Ending or deleting the tracked object cannot be
  undone.

### Objects that leave the picture

An object that leaves the picture has no shape while it is out of view. SAM2 finds it again by
itself when it comes back. SAM2 can pick up the wrong thing there.

### No shape is filtered out

Every shape SAM2 finds is kept, however small. The only thing left out is a speck under 100 pixels
next to the main part of a mask, when the mask is turned into an outline.

### Shapes of one label, one inside the other, are merged

SAM2 sometimes follows one thing as two objects. Two pieces of blood drawn apart can end up on the
same patch, or a piece of one object can sit inside another object's outline.

On a frame where at least half of a shape is inside a shape of another object with the same label,
the two become one outline covering both. The object with the lower number gets the merged
outline. The other object has no shape on that frame. Nothing the model covered is lost.

Shapes that only touch at the edge stay apart. In one test run on blood in surgical video, 107 of
139 overlapping pairs shared less than a tenth of the smaller shape, and 13 shared more than nine
tenths. A frame where the person drew that label is left as drawn.

The merge happens as each chunk is stored, before anyone sees the shapes. It applies to Track runs
only. Propagate in the editor follows one object, so there is nothing to merge it with. The AI
service draws the merged outline (`/masks/union`). If the AI service cannot be reached, the shapes
are stored as found.

### Use the results

- To download, use the menu at the top right, as for any annotations. The server can also return
  the tracked shapes alone as COCO or CVAT XML (`GET /api/tracking/samples/{id}/export`). The
  Track panel does not offer this.
- Tracked shapes count in agreement and the final set once they are your annotations. That
  happens when you have seen their frame, or when you press the check mark on an object (**Add to
  my annotations**). The check mark adds all of the object's shapes at once, or only those from
  From to To if they are set.
- A person may have up to 200,000 annotations on a sample, and the editor loads them all. Tracked
  shapes are read a few frames at a time and have no such limit.
- The frames you drew or fixed stay as they are.

### Track in the final set

The final set is the set of annotations a review settles on (see
[05](05-data-model.md#the-final-set-what-a-review-settles-on)). The reviewer or manager who has a
sample's final set (`samples.final_holder_id`) can track in it. It works the same way as an
annotator tracking in their own annotations: the same Track panel, keys, run strip and messages.
While they have the final set, the panel works in it.

What a run starts from:

- A run starts from the final set's shapes (keyframes and corrections), and its shapes go into the
  final set.
- Every final-set shape counts as drawn, except shapes made by tracking or Propagate.
- A shape as the build of the final set made it always counts as drawn, whatever its source. The
  build keeps the annotators' source, which is often `propagated` (see
  [05](05-data-model.md#the-final-set-what-a-review-settles-on)). This stays true after a run has
  tied the shape to an object.
- The reviewer's own shapes outside the final set are not used, and their own Track objects are not
  listed.

Adding and approving:

- Shapes are added to the final set when their frame or slice is seen. The check mark of an object
  (**Add to the final set**) adds them all. Deleting one declines it. They are final-set rows
  (`is_final`, created by the final set's owner) with `source` `propagated`.
- **Approve** asks first while some tracked shapes of the final set are not added yet, as Mark
  Complete asks an annotator. The dialog is titled **Tracked shapes not added yet**. It starts
  with "Tracked shapes on 3 frames you have not looked at are not in the final set yet, so the
  approval and the exports leave them out." and has the button **Approve anyway**.
- **Approve** on the dataset page asks the same, using the count the final set reports
  (`tracked_left` in `GET /api/samples/{id}/final`).
- A long Propagate from a final-set shape also runs in the final set.

Keeping the layers apart:

- A person's own objects and the final set's objects never mix. Runs and objects have `is_final`
  (`tracking_runs.is_final`, `tracked_objects.is_final`). A final-set object belongs to the final
  set's owner. Only people who see every layer see final-set objects, never annotators.
- A person has one run going per sample, in either layer. A second run is refused with "Track is
  running in your own annotations on this sample. Stop it first." or "Track is running in the
  final set of this sample. Stop it first."
- **Building the final set again** removes its objects, their shapes and its runs. It is refused
  while a run is going in the final set: "Track is running in the final set. Stop it in the Track
  panel, then build again."
- **Taking the final set over** gives its objects to the new owner and stops any run going in it.
- An approved sample's final set cannot be tracked.
- The tracked-shapes COCO file marks the final set's objects with `"final": true`, as the
  annotation export marks final rows. The CVAT file does not tell them apart.
- Agreement and the building of the final set never read tracked objects. The final set's
  accepted shapes are final rows, so they count for "Train on: final set" and not as anyone's
  work.

The layer rules are in [`tracking_service.py`](../backend/src/services/tracking_service.py)
(`layer_rows`, `objects_of`, `drawn_in`) and, in the editor,
[`trackLayer.ts`](../frontend/src/lib/trackLayer.ts).

### How long a run takes

On a laptop GPU, a whole Track run went at about 6 frames per second for two objects on surgical
video. The time grows with the number of objects, and with many keyframes in memory.
The propagation step alone measured about 8 frames per second (see [Precision](#precision)). The
rest of the time goes to reading frames, moving between chunks and storing the shapes.

At 6 frames per second, a 20-minute video at 30 fps (36,000 frames) takes about an hour and forty
minutes.

### Queue

Runs take turns, one chunk (up to 500 frames) each, so a long video does not keep a short one
waiting.

- Turns go person by person, then run by run. Someone with ten runs gets the same share as someone
  with one.
- A run whose frames are all done goes first, because what is left of it takes seconds.
- While a run is in progress, the top bar and the Track panel say "taking turns with 2 other
  runs". Before its first turn the panel says "Waiting for its turn: 2 other runs", and the top
  bar "Your tracking waits for its turn: 2 other runs".
- Each chunk then waits for the AI service, as a Propagate does ("Your tracking waits: 1 ahead
  of you"), because the AI service does one job at a time.
- Detection runs take turns the same way.

### People using AI go first

While anyone used AI Segment or Propagate in the last 20 seconds, Track and Detect runs pause
between their chunks, for at most 3 minutes at a time. Your own clicks pause your runs too. The
top bar says why, and for how many people:

- "Your tracking is paused: 2 people are using AI Segment or Propagate"
- "Your tracking is paused while you use AI Segment or Propagate"
- "Your tracking is paused: you and 1 other person are using AI Segment or Propagate"

The hover of that line, in the top bar and in the Track and Detect panels, says when the run goes on:
"It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most."

The top bar shows only your own work: its progress, and when it waits, why and for how many. It
does not count what the AI does for others. Superusers also see the memory in use. The rule is in
[`ai_use.py`](../backend/src/services/ai_use.py).

The order is `_claim` in [`tracker.py`](../backend/src/workers/tracker.py), with
`last_turn_of_owner` in [`tracker_common.py`](../backend/src/workers/tracker_common.py).

### Time left

The Track panel and the top bar show how long a run has left, for example
"Tracking, taking turns with 2 other runs, about 30 minutes left". For a waiting run they show
when it gets its turn: "Waiting for its turn: 2 other runs, starts in about 8 minutes". A run
that was stopped and resumed says "goes on in" instead of "starts in".

The server works this out by playing the turns forward in the order above
([`tracking_eta.py`](../backend/src/services/tracking_eta.py)). Each run goes at its own pace so
far: the time spent on its chunks, including the chunk under way, divided by its frames done. A
change to the order in `_claim` must also be made in `tracking_eta.py`. A run that has not yet
tracked 30 frames over 10 seconds counts at the median pace of the other runs. When no pace is
known at all, no time is shown.

The other long jobs show their time left too:

- Detect works it out from its pace since it started, after its first 10 seconds.
- TotalSegmentator works it out from its share done, after 5% and 10 seconds.
- Propagate and training work it out in the browser, from how fast their percentage moves while
  the page is open ([`pace.ts`](../frontend/src/lib/pace.ts)). They show nothing before 2% and
  5 seconds of progress. They also show nothing while the percentage has not moved for two
  minutes (or three times its usual wait between moves, if that is longer), or when more than six
  hours are left.
- A training's time left runs to its last epoch. It adds "less if it stops early" when the
  training may stop sooner: when frames are kept aside to check it, or when its epoch count is a
  maximum.

## Reduce fps

When you create a sample, **Reduce fps** keeps one frame in every few, at the rate you type, and
only those frames. It sits between Frame range and Sampled in the form. The result is a sample at
a lower frame rate. For example, a 30 fps video at 1 fps keeps every 30th frame. The form shows how
many frames that is.

A start and an end frame limit it to a stretch of the video, as they do for **Sampled**. If the
end is left empty, it is the video's last frame.

**Sampled** picks frames at random or evenly spaced, and the whole video stays available to look
at.

In the editor, only the kept frames exist:

- **Q** and **E** move from one kept frame to the next. A click on the timeline, or a typed frame
  number, lands on the nearest one. **A** and **D** move from annotation to annotation.
- **Play** runs in real time, with the video's sound: each kept frame stays on screen for as long
  as it stands for in the video, up to the next kept frame. At normal speed a 1 fps sample shows
  one picture a second, so seven minutes of video take seven minutes; at 4x they take 1 minute 45.
  A picture slow to come is waited for up to 2 seconds, while the time goes on, and the kept frame
  due then is shown next.
- The timeline shows them side by side.
- **Track** goes through them one after another, as through a video at that rate. Detection looks
  only at them.
- **Propagate** also goes through them only, and its forward and back frames count them. So 100
  forward on a 1 fps sample is 100 seconds of video
  ([`propagationRange.ts`](../frontend/src/lib/propagationRange.ts)).
- **SAM2 looks at**, in the Track panel and in Propagate, offers two choices. **This sample's
  frames (1 fps)** is the default. **Every frame (30 fps, 30× slower but more precise)** follows
  fast motion better. Either way, shapes are kept on the sample's frames only, and forward and back
  frames count the sample's frames. One choice applies to both tools until you leave the page.
- With every frame, a Propagate here takes at most 600 frames of the video (20 of a 1 fps
  sample's frames). A longer one runs as a Track run instead (`every_frame` on `tracking_runs`).
  The tracker then looks at every frame and stores shapes on the sample's frames.

The kept frames are evenly spaced: every Nth frame, where N is the video's rate divided by the
requested rate, rounded. For example, 29.97 fps to 1 fps keeps every 30th frame. A run tracks them
with a step of N (`reduced_stride` in
[`tracking_service.py`](../backend/src/services/tracking_service.py)).

## Create clips

A clips sample contains only the stretches of video where an event was tagged.

1. In Events mode, tag an event in as many places as you like.
2. As a manager of the organisation (owner, admin or manager), press **Create clips** in the left
   toolbar, below the range flags.
3. Choose the event, give the sample a name, and press **Create**.

Create clips is not offered on a sample of chosen frames (Sampled).

You get a new sample in the same dataset with only those stretches, in the order they come in the
video. It is made at once. Nothing is cut or copied, because the clips are frames of the same
video.

- The people you assign to it see those frames and nothing else.
- It plays straight through from clip to clip. The timeline shows the clips side by side with a
  dark line between them. Q, E, the timeline and a typed frame number all stay inside the clips.
  The bar above the timeline shows which clip you are on.
- Frames keep their numbers from the video, so a frame of a clip is the same frame as in the full
  video, in exports too. Exports also list the clips (`clips` under `sample`).
- Shapes, events, propagation, tracking and review work on it as on any sample. An event tagged
  across two clips becomes one tag in each. Propagation stays inside the clip it starts in.
- It starts with a copy of the original sample's annotations inside its clips: everyone's, each
  keeping its author, and the final set if it has one. Your unsaved changes are saved first. A
  copied final set is built, and nobody is in charge of it until a reviewer takes it over in the
  Final tab. The original sample keeps its own annotations. Its frames are fixed. To change them,
  tag again and create another sample.
- The stretches come from the tags as they show on the timeline, including the final set's tags.
  To leave a person's tags out, hide their layer first.
- A manager who sees every layer of the sample chooses instead whose tags make the clips, with
  **Tags from**, as on the workspace page (below), for this sample only: by default its final
  set, else what the rule would build, else their own. When the choice gives no clips, the
  dialog says why. Unsaved changes are saved when the dialog opens.

### Several videos at once

On the workspace page, **Workspace actions** > **Create clips** (**Samples from slice marks** in
a CT scans workspace) makes a clips sample in each video at once, for one event.

- **Tags from** chooses whose tags count, with the same choices as **Train on** for a fine-tune:
  by default the final set, else the final set the rule would build, else your own; or the final
  set only, every annotator's tags, your own, or one person's.
- **Samples** lists every sample with tags of that event, each with its frame rate
  (30 fps for every frame of a 30 fps video, 1 fps for a sample at 1 fps) and its clips. Nothing
  is ticked at first; **All videos** ticks one sample of each video. Each video gets one clips
  sample made from the tags of its ticked samples, with their annotations inside the clips, as
  above. A video with no sample ticked is left out.
  A sample whose tags give no clips in the chosen layer (two annotators whose tags do not
  overlap, under the intersection rule) is listed greyed, with "no clips" and why on hover.
- Several samples of one video can be ticked. The dialog then says that the annotations of each
  are copied: two samples with the same shapes give each shape twice, except an annotation
  copied from one into the other (a sample and a sample of clips made from it), which is copied
  once.
- The ticked samples of one video are at the same frame rate, since they go into one sample:
  with one ticked, the video's samples at another rate are greyed. Two videos need not match,
  each gets its own sample at the rate of its ticked samples. Joined into one new dataset, every
  ticked sample is at the same frame rate (below).
- **One new dataset of all the clips** joins the clips into one new video instead (not for
  scans). See below.

### One new dataset of all the clips

The clips are joined in video name order into the video of a new dataset, made on the server.

- Only samples at the same frame rate can be joined, so every clip is annotated at the same
  rate. The rate is the one the sample was annotated at: every frame of a
  video at 1 fps and a sample at 1 fps of a video at 30 fps are both at 1 fps.
- When the videos' files are at one frame rate, the new video has every frame of the clips, and
  its sample the rate of the samples. When they are not, the new video is at the samples' rate,
  with only the frames they have (one in 30 of a clip from a sample at 1 fps of a video at
  30 fps), and its sample has every frame of it. An event tagged on each of those frames is then
  one tag over them. Samples of a share of the frames (10% at random) are joined only from
  videos whose files are at one frame rate.
- Each clip is scaled to the size of the largest video, with black bars where the shape differs.
  The clips keep their sound.
- The new dataset has a **Full video** sample at once, with the annotations of the ticked samples
  inside the clips: everyone's, each keeping its author, and the final set. Each annotation is on
  the frame of the new video its frame became, and a shape is moved to where its clip's picture
  is. An event tagged across two clips becomes one tag in each.
- In that sample, the timeline shows a line where each clip starts, and the bar above it shows
  which video the clip on screen comes from (its frames there on hover). Each clip has its own
  objects, as in a clips sample.
- The new dataset takes only full-video samples and samples of clips: no frame range, reduced
  frame rate or sampled frames.
- Its COCO files list where each clip comes from in `info.clips_from`: the video, the samples
  of it (`video_samples`) and its frames (with `video_frame_step` when only one frame in that
  many was taken). The dataset page lists the same. Videos joined before the samples were
  recorded name the video only.
- It holds the same pictures as the videos its clips come from, so training keeps it on their
  side: in an export for training it is in the same set (training or validation) as they are, and
  a fine-tune never sets it aside to test on while training on them. The sample lists of the
  export and the training forms show **Clips from** under its name.
- If the join fails, **Reprocess** joins the clips again. Another file cannot be uploaded in its
  place, since its annotations are on its frames.

### Tracking through clips

Clips can be minutes apart, so each clip has its own objects. An object stops at the end of its
clip. A shape in the next clip is a new object with the next number (Grasper 2, then Grasper 3).

**Draw each object in each clip.** A clip with nothing drawn is not tracked. Draw on a clip's
first frame to track all of it.

### Limits of clips

The editor keeps people inside the clips, but the video itself is not restricted. The stream is the
whole video's stream, so someone who looks outside the editor can reach the rest. To keep frames
away from people completely, use a separate video.

## How it works

### The worker's modules

The tracking worker is its own process (`tracker` in the compose file, started as
`python -m src.workers.tracker`). Its code is in five modules:

| Module | What it does |
|---|---|
| [`tracker.py`](../backend/src/workers/tracker.py) | The loop: claims the next run (`_claim`), runs one chunk or the last check, renews the run's lease, and starts the detection and TotalSegmentator loops in the same process |
| [`tracker_common.py`](../backend/src/workers/tracker_common.py) | What the modules share: lease and retry timings, the exceptions that end a pass, the turn order (`last_turn_of_owner`), reading a run's frames |
| [`tracker_read.py`](../backend/src/workers/tracker_read.py) | Reads a run's inputs: the person's keyframes after the run's current position, their tracked objects, and the state that a run started partway continues from |
| [`tracker_chunk.py`](../backend/src/workers/tracker_chunk.py) | One chunk: plans it ([`tracking_plan.py`](../backend/src/services/tracking_plan.py)), reads its frames, and has the AI service track each model's objects |
| [`tracker_commit.py`](../backend/src/workers/tracker_commit.py) | Writes a chunk's results and the run's new position in one transaction, ends the frame range, and runs the last check |

The detection worker ([`workers/detector.py`](../backend/src/workers/detector.py)) and the
TotalSegmentator worker ([`workers/segmenter.py`](../backend/src/workers/segmenter.py)) run in the
same process and import `tracker_common`.

### One chunk at a time

Each pass of the loop takes the next run in turn (see [Queue](#queue)), does one chunk of it, and writes the
results and the run's new position in one transaction. Recovery after a restart or a crash uses
the same code path as a normal turn. Stopping the worker loses at most the chunk under way.

A chunk is as many frames as the AI service can take:

- at most `tracking_chunk_frames` (500, setting `ANNOTATEHQ_TRACKING_CHUNK_FRAMES`),
- and no more than what `/video/limit` reports free at that moment, minus a margin.

If the AI service runs out of memory anyway, the run's chunks are halved, down to
`tracking_min_chunk_frames` (16), and the run continues. When the AI service is away or full, the
run waits, overnight if need be, and then continues. A read of the
video that does not finish is stopped after a time limit that grows with the number of frames it
decodes (`READ_SECONDS` in `stream_frames.py`).

When a run's labels use more than one model, each chunk is tracked once per model, each with its
own objects. `chunk_models_left` and `chunk_last_frame` on `tracking_runs` record how many models
are still to go on the chunk under way. The Stop question reads them. A stop during the last model
keeps the frames it reached, and cuts the earlier models' results to those frames. A stop before
the last model keeps nothing of the chunk.

Frames come from the stored 720p stream, which is the annotation space. They are found by counting
pictures from the start of a segment, never by seeking to a time. So a frame is the same picture
whichever chunk reads it ([`stream_frames.py`](../backend/src/services/stream_frames.py)).

### Continuing from one chunk to the next

A chunk starts on the last frame of the chunk before. It is seeded with that frame's exact mask
from the AI service.

Each object's keyframes are sent too, so SAM2 also sees the object as the person drew it. These
are the nearest keyframes, up to 16 of them
(`ANCHORS_PER_OBJECT`). They take at most a quarter of the frames a chunk can take, and the rest is
left for the frames to track. In one test on surgical video, keeping two keyframes raised the
overlap with a hand-drawn shape 1,500 frames later from 0.33 to 0.59.

An object that is out of sight at the end of a chunk has no mask to continue from. The frame where
it was last seen is sent instead, so SAM2 can find it when it comes back. A run started partway
continues from the latest known state of each object, including a fix, and also sends the frames
the person drew.

### Forward, then the last check

A run goes **forward** only, from the first frame each object is drawn on to the end of the
stretch. `phase` on `tracking_runs` is `forward`, then `tidying`.

- A run can be limited to one label (`label_ids` on `tracking_runs`). Objects of other labels are
  then left as they are.
- Shapes one inside the other are merged as each chunk is stored
  ([`tracking_join.py`](../backend/src/services/tracking_join.py)). The shape that keeps them lists
  the others in `merged`, in its geometry.
- **Tidying** only marks the run done. It changes no shape and writes no report.

### How tracked shapes become the person's annotations

The editor adds the person's own tracked shapes on the frame shown to their annotations
([`useAcceptTracked`](../frontend/src/hooks/editor/useAcceptTracked.ts), `shapesToAccept` in
[`trackingStore.ts`](../frontend/src/stores/editor/trackingStore.ts)):

- Each outline becomes a polygon with `source` `propagated` and `track_id` set to the tracked
  object.
- Each object gets one group: the group of the object's shapes the person has already. This also
  applies when they accept the whole object at once with the check mark.
- The new shapes are saved with the rest of their work.
- Nothing is added while a run of theirs is going on the sample, or while the sample is read-only
  for them.

The tracked shapes themselves remain. A tracked shape is hidden where the person already has its
object on that frame.

- A shape the person deletes is also removed from the tracked object (`declineDeleted` in
  `annotationStore.ts`, `POST /api/tracking/objects/{id}/shapes/delete`). Otherwise it would be
  accepted again at once.
- A shape the person changes becomes `manual` (`edited` in `annotationStore.ts`), so it is a
  keyframe of the next run.
- Each chunk of a run deletes, under the sample's lock, the person's `propagated` shapes of its
  objects on the frames it covers (`_replace_accepted` in `tracker_commit.py`). It replaces its
  tracked shapes there at the same time. The editor loads the work again when the run ends.
- In the final set the same rules apply to the final set's shapes, with one exception. A shape as
  the build made it (it has `attributes.final`, `built` in the editor) is never replaced. It counts
  as drawn whatever its source (`drawn_in` in `tracking_service.py`, `drawnInLayer` in
  `trackLayer.ts`).

On a keyframe, the run's shape is the person's own shape there, so it is not added. An object drawn
in several pieces (one group) is compared as all its pieces together, the same way the run takes
it. Compared one piece at a time, pieces far apart would each be too unlike the whole, and the
object would show twice (`drawnAs` in `trackingStore.ts`, and `_drawn_outlines` in
`tracking_service.py` for accepting all at once).

### Points

A keyframe of points first becomes a mask on the image model (`/segment/keyframe` in the AI
service). It then seeds the object like a drawn shape. The model is asked twice. The first time it
gets the object's own points. The second time it gets those points plus the points of everything
else on the frame as negatives, starting from the best mask of the first answer. This gives far
better masks from a few points. Islands under 500 pixels are removed.

### Which object a shape belongs to

The matching is in [`tracking_plan.py`](../backend/src/services/tracking_plan.py):

- A shape that overlaps a tracked object (15% of the smaller shape, within one label) corrects
  that object.
- A shape on no object goes to an object of its label that is out of sight, because an object
  keeps its identity from keyframe to keyframe.
- Any other shape starts a new object.
- A fix made from a tracked shape names the object's id, so no matching is needed.

An outline you drew that a run starts or corrects an object from becomes part of the object, as a
box it starts from does. It gets the object's id, group and number (`_tie_drawn` in
[`tracker_commit.py`](../backend/src/workers/tracker_commit.py)). This has these effects:

- The next run matches it to the object directly.
- The shapes accepted from the run join its group.
- Words written on any shape of the object apply to all of it.
- The right-click deletes of every part, and **End here**, delete it too when it is on the frames
  they delete. Undo brings it back.
- A Propagate from it continues as that object.

This does not apply to points, which are hints and not the object, or to a shape of a Propagate
run's track. The editor reloads your shapes when your run ends, because the server changed them.

The AI service cannot add a new object once a chunk is under way, and an object must not exist
before it is drawn. So a chunk ends right before a shape that the masks at hand cannot place.
Shapes close together place each other, so a stretch drawn frame by frame does not make one chunk
per frame. This has one cost compared with a single pass over a whole video. A keyframe more than
30 frames ahead is not in memory yet while the frames before it are tracked, because which object
it is cannot be told until the tracking reaches it. The frames after it do use it.

### Where the results live

Results are in `tracked_objects` and `tracked_shapes`, not in `annotations`. Three objects on a
20-minute video make 108,000 shapes, and the editor loads and saves a person's annotations whole.
The editor reads tracked shapes in blocks of 300 frames around the frame on screen
(`SHAPE_BLOCK_FRAMES` in `trackingStore.ts`,
[`useTracking.ts`](../frontend/src/hooks/useTracking.ts)). They follow the same visibility rules
as annotations: a person sees their own, and people who see every layer see everyone's.

### Precision

On a GPU, propagation (Propagate and Track) runs in bfloat16 under `torch.autocast`, the precision
SAM2 is designed for (`tracking_precision` in
[`propagation.py`](../infrastructure/sam2-service/propagation.py)). On a CPU it runs in full
precision. The rest of the AI service uses plain float32 without TF32 (set in
[`model_loading.py`](../infrastructure/sam2-service/model_loading.py)).

SAM2 stores its memory features in bfloat16. A hook on its memory attention casts them to the
working precision wherever autocast is off (`keep_memory_in_working_precision`). In one test on
surgical video, bfloat16 gave 8.4 frames per second against 2.3 for two objects, with masks 99% the
same.

### Samples of clips

A sample of clips is a sample with `sample_type` `clips`. Its stretches are in `keyframes`, and its
`start_frame` and `end_frame` are the first and last frames of them, so any code that uses those
two fields stays correct ([`sample_clips.py`](../backend/src/services/sample_clips.py)).

- The server refuses an annotation or an issue on a frame between two clips, and a tag across two
  clips.
- The editor keeps to the clips in `playbackStore` (`clips`; every frame change goes through it).
- The timeline draws them side by side ([`sampleClips.ts`](../frontend/src/lib/sampleClips.ts)).
- The player moves to the next clip while the next picture would still be in the current one, so
  nothing between clips is shown.
- A tracking run skips the frames between clips (`planned_after`, `within` in `tracking_plan.py`),
  and no chunk spans two clips (`apart`).
- At a jump between clips, the objects of the clip before are dropped (`ChunkPlan.left`), so the
  next clip starts from its own keyframes as new objects.
