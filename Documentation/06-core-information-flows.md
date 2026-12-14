# 6. Core Information Flows

Each flow below follows a request from the frontend to the API, the service layer and the
database, and back, and names the functions involved.

- [A. Video upload → playable HLS](#a-video-upload--playable-hls)
- [B. Assigning annotators & reviewers](#b-assigning-annotators--reviewers)
- [C. Annotating a sample](#c-annotating-a-sample)
- [D. Reviewing & the status workflow](#d-reviewing--the-status-workflow)
- [E. Inter-rater agreement](#e-inter-rater-agreement)
- [F. Statistics aggregation](#f-statistics-aggregation)
- [G. Exporting annotations (COCO)](#g-exporting-annotations-coco)

The AI flows have their own pages: Track and clips in [11](11-tracking-and-clips.md), object
detection in [13](13-object-detection.md), CT scans and TotalSegmentator in
[14](14-ct-scans.md), fine-tuning in [16](16-fine-tuning.md) and Export for training in
[17](17-training-export.md).

---

## A. Video upload → playable HLS

```mermaid
sequenceDiagram
    participant FE as Dataset page
    participant API as routes/media.py: upload_video
    participant W as Celery worker
    participant FF as ffmpeg (subprocess)
    participant DISK as uploads/ + hls/
    participant DB as datasets row

    FE->>API: POST /api/media/{dataset_id}/upload (multipart, manager-only)
    API->>API: authorize_dataset(require_manage)
    API->>API: refuse while processing, or with annotations or pinned issues (409)
    API->>DISK: receive_body: write the file as it arrives (.incoming-…), checking extension, first bytes and size
    API->>DB: lock the row, compare-and-swap video_status→uploading, new processing_run, hls_path cleared
    API->>DISK: rename into place as uploads/{dataset_id}_{random}_{name}
    API->>W: queue process_video_task through the job queue (_dispatch_processing)
    API-->>FE: 200 {"detail":"Upload complete, processing started"}
    W->>DB: claim the run: video_status→processing (only while processing_run is its own)
    W->>FF: ffprobe header, then every video packet's time (no decoding)
    W->>DB: write metadata
    W->>FF: check the source, transcode → HLS ladder into hls/{dataset_id}/, verify it
    W->>DB: hls_path set, video_status→ready  (or →error on failure)
    Note over FE,API: later, in the editor:
    FE->>API: GET /api/media/{dataset_id}/hls/master.m3u8 (+ segments)
    API-->>FE: playlists/segments (path-traversal-guarded FileResponse)
```

The route is `upload_video` in [`routes/media.py`](../backend/src/routes/media.py). The
processing is `process_video` in
[`services/video_pipeline.py`](../backend/src/services/video_pipeline.py). The ffmpeg and ffprobe
work is in [`services/media_service.py`](../backend/src/services/media_service.py).

### Who may upload

- Only managers may upload. The route checks this with
  `authorize_dataset(..., require_manage=True)` before it reads the file.
- The route reads the request body itself, after that check, so nothing from a caller without
  the right is written to the server's disk.
- The body must be a multipart form. Any other body gets `415`.
- `UploadFields` in [`schemas/media.py`](../backend/src/schemas/media.py) checks the form
  fields: `stream_quality`, `target_fps` from 1 to 240, and `keep_sound` (true by default). A
  wrong value gets a `422` that names the field, as on `/reprocess`.

### Receiving the file

`receive_body` in [`services/upload_stream.py`](../backend/src/services/upload_stream.py) writes
the file to the uploads folder as it arrives, under a temporary name that starts with
`.incoming-`. It refuses the file as soon as it turns out to be too large, or not a video or scan
of the workspace's kind.

An accepted file is renamed to a name built by `new_upload_path`
([`services/stored_upload.py`](../backend/src/services/stored_upload.py)): the dataset id, a short
random part, then the cleaned original file name. No other code that reads the uploads folder
looks at the temporary names, so a half-written file is never mistaken for a video.

### Processing in the background

Once the file is stored, the route queues the job with `_dispatch_processing`, then answers
`200`. The job (`process_video_task` in
[`workers/video_tasks.py`](../backend/src/workers/video_tasks.py)) runs on the **Celery worker**,
the separate video process described in [01](01-system-architecture.md), and calls
`process_video`. Its arguments are the dataset id, the file path, the run id, and the
`reuse_rungs` and `reprocess` flags. The worker reads the database URL from its own settings, so
the database password is never put in the queue.

- On a server, when the queue cannot be reached, the API does not run the job itself. It keeps
  the upload, records the problem on the dataset and answers `503`. A reprocess that cannot be
  queued leaves the previous streams playing.
- In development, the API runs the job in its own process instead, as a FastAPI background task,
  one encode at a time per API process.
- `ANNOTATEHQ_INPROCESS_FALLBACK` chooses between the two. By default it follows dev mode.

In both cases the job moves the dataset's `video_status` through
`uploading → processing → ready|error`.

### CT scans

A CT scan uses the same route and the same job. A scan can be a DICOM zip, a `.dcm` file or a
NIfTI file.

1. `process_video` passes the scan to `_process_scan`.
2. `_process_scan` reads it with
   [`services/scan_service.py`](../backend/src/services/scan_service.py).
3. It writes the scan's volume, its description (`scan_meta`) and a thumbnail next to the live
   files, then swaps them in.

In the database, `frame_number` and `frame_count` count the scan's axial slices. A zip that
contains several series, with none chosen yet, goes back to `pending` with the series listed.
The person then chooses one with `POST /api/media/{id}/scan/series`.

### Reading the video's timing

The pipeline works out what the video is from its packets, not only from its header
(`extract_video_metadata`, `_scan_video_packets` and `_stream_timing` in
[`services/media_service.py`](../backend/src/services/media_service.py)). ffprobe reads the time
of every video packet without decoding any picture. This tells apart:

- a browser recording with no stated length,
- a Matroska screen recording whose header gives its base rate as its average rate,
- a camera that dropped frames,
- a truncated upload.

The results:

- The frame count is the number of pictures in the file.
- The frame rate is the header's rate when the pictures really come at that rate. Otherwise it
  is their real average rate, and the dataset shows a warning that playback speed is evened out.
- A truncated file keeps the part that is there, with one warning.
- A clock jump, such as the same video stamped an hour later, is left out, with a warning.
- When ffprobe cannot open a file, the person sees a plain message, such as one that starts
  "This file is not a video Annotate HQ can read" or "This MP4 file is incomplete". ffprobe's
  own error goes to the log.

### Picture size

The stored size is the picture as it is displayed. A phone video stored with a rotation is
turned upright. A video with non-square pixels is widened: 720x480 at a 32:27 pixel aspect ratio
is stored as 854x480. Every stream is encoded with square pixels at that shape, so the
annotation space, the exports and every quality agree.

### Frames in the streams

Every stream contains each picture of the file exactly once, in order. Frame k of the stream
is frame k of the file, and annotations and exports use these frame numbers.

- The pictures are placed one after another at one constant rate, whatever their own timestamps
  say (`rung_build`: `setpts=N/(rate*TB)`, then `fps`).
- The streams have **no sound**. An AAC audio track starts about 21 ms before the pictures, so
  inside the streams the sound would show each picture one frame late. The sound is a file of its
  own instead, described below.
- When a lower frame rate is chosen at upload, each output frame takes the last picture shown at
  its time. The editor plays such a video as any other, in real time: a 1 fps video shows one
  picture a second, with its sound.

### Sound

The upload form has a **Keep the sound** box, ticked by default (`keep_sound`, stored on the
dataset). When it is ticked and the file has sound, the worker writes the first sound track to
`hls/<dataset>/sound.m4a` (`extract_sound` in `media_service.py`, called by `make_sound` in
`video_pipeline.py`):

- The sound is cut so that its time 0 is the first picture kept in the streams, and it lasts as
  long as the video. A file whose sound starts after its pictures keeps that delay.
- The pictures in the streams are placed at one constant rate. Where a picture of the file is
  away from its place at that rate (a variable rate, a picture left out or shown late), the sound
  is moved with it: `sound_steps` lists the times where the sound must shift, by more than
  `SOUND_STEP` (22.5 ms), to stay with the pictures, and `extract_sound` shifts it there
  (`asetpts` and `aresample`). So the sound stays within 45 ms of its picture
  (`SOUND_DRIFT_LIMIT`, the broadcast limit for sound ahead of pictures). A file whose timing
  changes more than `MAX_SOUND_STEPS` (5,000) times keeps no sound, and the dataset's warning says
  why.
- A video brought down to a lower frame rate keeps its sound too, on the video's own times. There
  is no sound for a CT scan, or when the box was unticked. The uploaded file itself is kept as it
  was, sound included.
- `has_sound` on the dataset says whether `sound.m4a` exists. Every processing run sets it again,
  and a new upload removes the old sound with the old streams.
- A dataset of joined clips has the sound of each clip, and silence for a clip whose video has
  none (`joined_sound` in `clip_join.py`).

The editor fetches the sound once from `GET /api/media/{dataset_id}/sound` (members only, like
the streams) and plays it in a hidden audio element that follows the video: it plays, pauses,
moves and changes speed with the pictures (`VideoPlayer.tsx`). While playing, a sound more than
20 ms away from the pictures plays up to 10% faster or slower until it is back, with its pitch
kept; more than 0.25 s away it jumps to them. A browser starts a sound about 70 ms late, which
this removes within half a second. Safari lets a sound start only from a click or a key, so the
first click or key in the page starts the sound and stops it at once. On a sample at a reduced
frame rate the video element stays paused between kept frames, so the sound follows the playback's
own clock instead, checked every 250 ms with the same rules. The player bar has a mute button and a
volume slider; the browser remembers both.

### The HLS ladder

The HLS ladder is the set of qualities the video is encoded in.

- Every video gets a 360p and a 720p stream. These two have that height whatever the picture's
  shape.
- The 720p stream is 720 pixels tall and exactly as wide as ffmpeg makes it
  (`even_scaled_width` in
  [`services/annotation_space.py`](../backend/src/services/annotation_space.py)). It is also the
  coordinate space that every annotation is stored in.
- A dataset can add one taller, view-only stream, 1080p or 2160p, never larger than the source.
  These view-only qualities are named by the picture's short side. So the 1080p stream of a
  portrait 1080x1920 video is 1080 wide (`rung_size`).
- After processing, the dataset stores the quality that was actually built in `stream_quality`
  (worked out by `streamed_quality`).

### Reprocessing

- Each finished stream records how it was built, in a `build.json` file next to its playlist. A
  reprocess reuses a finished stream only when the current build would make the same stream
  (`_rung_reusable`), so streams from an older build are never mixed with new ones.
- The reprocess route answers `409` for a dataset with annotations or pinned issues whose
  streams come from an older build that showed pictures differently: with sound, squeezed,
  re-timed, or with gaps filled by copies. A rebuild would put its annotations on other pictures
  (`older_streams_differ` in `video_pipeline.py`).
- A reprocess builds beside the playing streams. If it fails while those streams are still
  complete on disk, the dataset stays playable at its previous quality, with a warning that the
  reprocess failed, instead of being marked broken. This is the `except` block of
  `process_video`. Any other failure, including a first upload, marks the dataset `error`.

### Concurrent uploads and run ids

An **atomic compare-and-swap** on `video_status`, under a lock on the dataset row, stops two
concurrent uploads from overwriting each other.

Each upload and reprocess also writes a new **run id** on the row (`processing_run`) and passes
the same id to its job. Every write the job makes to the row, progress included, checks that id
(`fenced_update`).

The check is needed because nothing stops a running transcode when the dataset is reset,
uploaded again or reprocessed. Without it, an old job could finish later and write "ready" or
"error" over the newer job's status. If the old job failed, it could delete the stream directory
the newer job was writing. With the check, the old job sees at its next write that the id has
changed. It stops with `Superseded`, kills its ffmpeg and leaves the row and the files alone.

- A reset clears the run id, so no job can write to the dataset after it.
- A rebuild next to the playing streams writes to a directory named after its run. It swaps that
  directory in only while the dataset still has its run id.
- A job without a run id may claim only a dataset that has no run id and is waiting in
  `uploading` (`_claim_run`).

### Uploads and saves after annotation starts

- Once a dataset has annotations, or issues pinned to its frames, `upload` answers `409`.
  Annotations are keyed by frame number, so a different video under them would shift or orphan
  every one without any warning.
- `reprocess` keeps the stored source and stays available, for a quality switch or a rebuild
  after a failure. A frame-rate change is refused by the same rule as an upload.
- An annotation save is refused with `409` while a new video is arriving or the frames are
  being re-timed (`assert_video_settled`).
- Saves and uploads take the dataset row in turn. A save locks it in shared mode. An upload or
  reprocess locks it before it switches the video. So neither can start in the middle of the
  other.

### Playback

The editor plays the video over HLS with `GET /api/media/{id}/hls/*`. The `quality` and
`segment` parameters are validated against path traversal. The frontend `VideoPlayer` passes
`authorizeHlsRequest` ([`lib/hls.ts`](../frontend/src/lib/hls.ts)) to hls.js as its `xhrSetup`.
This adds the bearer token to every playlist and segment request, and renews the token first when
it is about to expire.

---

## B. Assigning annotators & reviewers

The dashboard sends one role per call (the annotators or the reviewers), with `based_on`. The
API also accepts both lists at once. The backend treats
`sample_assignments` as the source of truth and copies the first annotator and the first reviewer
into the legacy fields.

```mermaid
sequenceDiagram
    participant FE as DatasetDetailPage / SampleAssigneeCell
    participant API as routes/samples.py: set_assignments
    participant ACC as services/access.py
    participant SVC as services/sample_service.py
    participant DB as Postgres

    FE->>API: PUT /api/samples/{id}/assignments {annotator_ids[]?, reviewer_ids[]?, based_on?}
    API->>API: neither list, or the same user as both → 422 (SampleAssignmentsRequest)
    API->>API: authorize_sample(require_manage=True)
    API->>ACC: resolve_org_id(sample)
    API->>SVC: set_sample_assignments(sample, annotator_ids, reviewer_ids, org_id, based_on)
    SVC->>DB: shared lock on the org row, sample advisory lock, read the roster (legacy + rows)
    SVC->>SVC: based_on differs from the stored roster → 409
    SVC->>SVC: annotators changed in review/approved → 409
    SVC->>ACC: validate_users_in_org(org_id, people being added) → 400 if any is missing, deactivated or not a member
    SVC->>DB: delete all sample_assignments, insert new rows (keeping each annotator's completed_at)
    SVC->>DB: assigned_to_id = annotators[0], reviewer_id = reviewers[0]
    SVC->>DB: settle_status_to_roster (completed <-> in_progress, status log)
    SVC->>DB: re-query with populate_existing=True (fresh assignments)
    SVC-->>API: Sample (with correct assignments)
    API-->>FE: SampleResponse
```

Notes:

- [`components/dashboard/SamplesTable.tsx`](../frontend/src/components/dashboard/SamplesTable.tsx)
  works out the current ids with [`lib/assignments.ts`](../frontend/src/lib/assignments.ts),
  which merges the legacy fields and the multi-rater rows, and passes them to
  [`SampleAssigneeCell.tsx`](../frontend/src/components/dashboard/SampleAssigneeCell.tsx).
  [`hooks/useSampleMutations.ts`](../frontend/src/hooks/useSampleMutations.ts) sends the wanted
  set with `based_on` (the roster the page started from) and patches the cache. A list left out
  keeps the people in that role.
- The service merges the stored roster the same way and compares it with `based_on` as sets. If
  they differ, nothing changes and the answer is `409` ("Someone changed this sample's
  assignments since your page loaded them..."). Without this check, a page loaded before a
  colleague added an annotator would remove that annotator again, and the sample could be
  completed without their work. A request without `based_on`, such as one from a script,
  replaces the stored roster with the one sent.
- People already on the sample are not checked again. So a sample keeps an annotator whose
  account was deactivated, with their work, and its reviewers can still be changed.
- While the sample is in review or approved, a change to its annotators is refused with `409`.
  Reviewers can still change (see 04, "Fixed under review").
- The frontend updates the React Query cache optimistically. It patches the cache in
  `onMutate`, rolls back on error and reconciles when the request settles (see
  [07](07-frontend-architecture.md)).
- The service re-reads the sample with `populate_existing=True`. Without it, SQLAlchemy's
  identity map would return the sample's old assignments collection from before the write.

---

## C. Annotating a sample

This is the main loop of the product, and the place where blind annotation is enforced. Blind
annotation means that an annotator sees only their own layer. A layer is the set of annotations
one person made on a sample.

### Load
```mermaid
sequenceDiagram
    participant ED as AnnotationEditorPage (useAnnotationLoad)
    participant API as routes/annotations.py: list_annotations
    participant ACC as services/access.py
    participant SVC as services/annotation_service.py
    participant DB as Postgres

    ED->>API: GET /api/annotations?sample_id=…
    API->>API: authorize_sample(require_assigned=True)
    API->>ACC: sees_all_layers(sample_id, user)
    ACC-->>API: include_all = (reviewer/manager/unassigned-superuser)
    API->>SVC: list_annotations_json(sample_id, user_id, include_all)
    alt include_all = false (assigned annotator)
        SVC->>DB: WHERE created_by_id = user_id (+ unowned), never is_final
    else include_all = true (reviewer/manager)
        SVC->>DB: all annotations for the sample
    end
    SVC-->>ED: annotations[] → loaded into annotationStore
```

The database builds the JSON of each row itself (`list_annotations_json`). A layer may have
200,000 annotations, and building each one in Python would keep the server busy for seconds.

The editor is read-only until this load finishes. The load replaces the whole store, so anything
drawn before it arrived would be lost. A status strip says that the saved annotations are
loading. If the load fails, the strip offers **Retry**
([`pages/editor/hooks/useAnnotationLoad.ts`](../frontend/src/pages/editor/hooks/useAnnotationLoad.ts),
with the strip in
[`pages/editor/components/EditorBanners.tsx`](../frontend/src/pages/editor/components/EditorBanners.tsx)).

The editor is also read-only in these cases, matching the server's review lock described in
[04](04-auth-and-authorization.md#3a-status-transition-permissions):

- for the sample's annotators, while it is in review or approved;
- for everyone, the reviewer included, once it is approved. Re-open Review makes it editable for
  the review again.

### Edit & save

- All drawing happens in the browser, in `annotationStore`
  ([`stores/editor/annotationStore.ts`](../frontend/src/stores/editor/annotationStore.ts)).
  Shapes are not saved stroke by stroke.
- Press `Ctrl+S` or the save button to save
  ([`pages/editor/hooks/useAnnotationSave.ts`](../frontend/src/pages/editor/hooks/useAnnotationSave.ts)).
  Unsaved edits are also saved two minutes after the first of them, with the same save
  ([`pages/editor/hooks/useAutosave.ts`](../frontend/src/pages/editor/hooks/useAutosave.ts)): it
  waits while a shape is being drawn or dragged and until two seconds pass with no edit, and a
  save that fails is tried again two minutes later. The editor saves unsaved edits first before a
  status change (described in [D](#d-reviewing--the-status-workflow)), a final set build, a
  training run and a server run (Track, Detect, Segment, a long Propagate).

#### What a save sends

A save sends **only what changed** since the server last received the person's layer:
the rows added or changed, and the ids of the rows deleted.
[`lib/saveChanges.ts`](../frontend/src/lib/saveChanges.ts) works this out against the record
kept in [`lib/saveLedger.ts`](../frontend/src/lib/saveLedger.ts). The request goes to
`PUT /api/annotations/save/{sample_id}` with `changes_only`, and the server runs
`annotation_service.save_all_annotations`.

Under the sample's advisory lock, the server:

1. updates in place each row whose id is sent and belongs to the caller;
2. inserts the other entries;
3. deletes the rows listed in `known_ids` that were not sent.

Every other row is left as it is, and is not read, so a second tab cannot delete what the first
tab saved in the meantime. The body is always that object. A bare list is refused with
`422`, and a request without `known_ids` deletes nothing.

#### Limits

- One request contains at most 5,000 shapes (about 40 MB of outlines) and 10,000 entries in
  total. The editor splits larger saves into several requests.
- A person may have up to 200,000 annotations on one sample. This limit protects against a
  runaway script. A save of one change sends a few hundred bytes, however many annotations the
  sample has.
- A save with nothing to send makes no request, unless the last save failed. In that case the
  empty save is sent to check whether the person's access has come back. Without this rule,
  pressing Save over and over would use up the per-person request budget.
- A shape has at most 6,000 points (`MAX_GEOMETRY_POINTS`), to prevent memory abuse. A save's
  body is capped at 48 MB (see
  [04](04-auth-and-authorization.md#security-posture-auth--upload-surface)).

#### Conflicts between tabs and people

- A tab cannot save an older copy over another tab's edits. Each entry includes the version the
  editor last saw. A save from an outdated copy is refused with `409` until the person chooses to
  load the newer version or to save theirs over it (see
  [05](05-data-model.md#adjudication-how-a-review-is-recorded)).
- A save waits at most five seconds for the sample's lock. It then answers `503` ("This sample is
  busy with another change. Try again in a moment.").
- Because row ids stay the same across saves, a reviewer's verdicts and corrections stay
  attached to the rows they refer to.
- Other annotators' layers are never touched. This enforces blind annotation on the server.

### Reviewer view of layers

When `include_all` is true, the editor also fetches the annotator roster with
`GET /api/agreement/{id}/annotators`. The roster lists everyone with a layer of their own and
leaves out the rows of the final set. The final set is the set of annotations a review settles
on (see [05](05-data-model.md#the-final-set-what-a-review-settles-on)).

The editor shows a **layer toggle** for each annotator. The toggle state is kept in
`editorUIStore.hiddenAnnotatorIds` and filters what the canvas and the timeline draw. This
happens in the browser only and makes no extra requests.

---

## D. Reviewing & the status workflow

```mermaid
sequenceDiagram
    participant FE as Editor / DatasetDetailPage
    participant API as routes/samples.py + routes/reviews.py
    participant ACC as services/access.py
    participant DB as Postgres

    Note over FE: Annotator finishes
    FE->>API: PUT /api/samples/{id}/status {completed}
    API->>ACC: allowed_status_transitions(annotator) ✓
    API->>DB: their completed_at set, status→completed once all are (+ status log)

    Note over FE: Reviewer raises an issue
    FE->>API: POST /api/reviews {sample_id, text, frame_number, region?}
    API->>DB: review + first comment (the body)
    FE->>API: PUT /api/samples/{id}/status {review} then {approved}
    API->>ACC: allowed_status_transitions(reviewer) ✓
    API->>DB: status→review→approved (+ logs)
```

### Issues

An issue is a row in `reviews` with a thread of `review_comments`. The issue's text is stored as
its first comment.

- Resolving an issue requires its author, or someone who sees every layer of the sample
  (`access.sees_all_layers`). Deleting an issue requires its author.
- Issues are blind like annotations. Someone annotating the sample sees their own issues and
  those of its reviewers and managers. They do not see another annotator's issues, which answer
  `404`. They do not see another annotator's comments in a thread either
  (`sample_metrics.hidden_authors`). The open-issue count they see covers only the issues visible
  to them.
- The same role rules from [04](04-auth-and-authorization.md#3a-status-transition-permissions)
  decide which workflow buttons the frontend shows.

### The Final tab

The **Final** tab is for the sample's reviewers only. Owners, admins and managers who do not
review the sample do not get it, and neither do its annotators. It is first in the sidebar and
open from the start. When a manager who does not review the sample approves it in the editor,
they are still asked about an empty final set.

The tab shows the rule the final set is built by
([05](05-data-model.md#the-final-set-what-a-review-settles-on)) and where that rule comes from:
the sample's own setting or the workspace's. The tab also builds the set.

- The tab names each label the rule leaves out of the set because too few annotators drew it,
  and who drew none of it (`short_labels` in the summary, in the order of the Labels list). By
  the intersection that is any label one annotator did not draw; by the majority, a label drawn
  by half of the annotators or fewer. An annotator who drew nothing at all is named once, in the
  line about them.
- Once the set is built, the canvas shows the final set alone. A toggle shows the annotators'
  work next to it.
- Building first saves the page's work, then loads the annotations again.
- The owner of the final set can track objects in it with the Track panel, as an annotator does
  in their own annotations ([11](11-tracking-and-clips.md#track-in-the-final-set)).
- For the reviewer who owns the final set, what they draw, tag or propagate goes into the final
  set. The annotators' shapes are read-only for them.
- Once a final set is built, Approve is refused with `409` until the set is built again from the
  annotators' current work. A sample with no final set can be approved.
- A set keeps the rule it was built by, and the Final tab shows which rule. A change of rule, on
  the sample or the workspace, applies to the next build. It does not make an existing set out
  of date, whether it is approved or not.

### Layer used for fine-tuning

Fine-tuning trains on one layer per sample. The code is in
[`training_service.py`](../backend/src/services/training_service.py), served by
`GET /api/ai/finetune/examples`, for managers only.

By default, the layer is the first of these that exists:

1. the sample's final set;
2. the final set its rule would build: the sample's `overlap_rule`, else the workspace's
   (majority by default). The annotators are the sample's annotators as its final set counts
   them, who have drawn on it. Their polygons, boxes and masks are combined exactly as a final
   set built by that rule would combine them (`consensus.plan_shapes`). Only what comes out as
   outlines is kept, and nothing is stored;
3. the trainer's own shapes.

The "Train on" setting on the Models page can also select:

- the final set only;
- every annotator's layer, where a correction replaces what it corrects and a rejected shape is
  left out;
- the trainer's own shapes;
- one person's shapes.

Who may train on what depends on where training starts:

- In the editor (one sample): when the trainer is assigned to annotate the sample and not to
  review it, only their own shapes are used. This applies to managers and admins too, and
  follows the same rule as agreement and the annotations themselves. Only the default, every
  layer, their own shapes, or one person set to themselves return shapes. The other choices leave
  that sample out, and the list of people names nobody else from it.
- On the Models page (the whole workspace, or chosen samples): a manager trains on
  whatever layer they choose.

How the list of samples is built:

- Shapes on frames past the end of the video are left out, and the sample shows how many of its
  layer's shapes were left out.
- The server picks each sample's layer in one request for the whole workspace, or for the
  editor's one sample. The list of samples shows which layer each sample gives. The trained
  model records it next to each sample's name, for example "S1 (final set)".
- The list is requested without outlines (`outlines=false`). Objects combined by a rule come back
  matched but not combined. Their outlines are computed when training starts, for the samples
  kept, 100 at a time (`lib/finetuneCapture.ts`). A sample that then gives nothing is named in a
  warning.
- After `ANNOTATEHQ_TRAINING_COMBINE_SECONDS` (540 by default), samples whose shapes still
  have to be combined say so, instead of delaying the request. One annotator's layer, the
  trainer's own shapes and outlines already combined are still returned.
- Whether each final set is still up to date is checked during the first
  `ANNOTATEHQ_TRAINING_FINAL_CHECK_SECONDS` (300 by default) only. After that, a sample says it
  was not checked.
- Each server process caches combined outlines in memory, up to 2 million points, until any of
  their sources changes.

How shapes are used:

- An object keeps one key across frames, so the validation clip can follow it.
  The key is the object's track, else its group. For shapes combined by a rule or a final set,
  the key is the annotators' group the object was built from when they all grouped it, else the
  combined object's track.
- The editor saves its changes before training, because training reads what is saved.
- Training uses outlines, one mask per object: polygons, and masks (stored as their outline).
  Boxes are not used, except to train an object detector, which learns boxes.

### Completing, sending back and status changes

- Each assigned annotator's **Mark Complete** marks only their own part. The sample becomes
  completed, and can go to review, once every annotator has marked theirs (see 04, "Completion
  with several annotators").
- The editor tells an annotator how many colleagues still have to finish, and lets them take it
  back with "Not finished". In the dataset's sample list, an annotator who has marked their part
  sees "Marked complete" in place of In Progress. Below the status, the list says how many
  annotators it waits for, such as "Waiting for 1 annotator", and offers Mark Complete to others
  only once all are done.
- When a sample is sent back, re-opened for editing or put back to pending, everyone has to
  finish again.
- A sample that is in progress after being sent back includes `sent_back` (`at`, `by_name`) in
  every sample response, My Assignments included, so its annotators are told. It is set when the
  latest status change was from review to in_progress. One query covers a whole list
  (`sample_metrics.attach_sent_back`).
- In the editor, a status change such as "Mark Complete" first saves any unsaved edits. If that
  save fails, the status change is cancelled and the person is told why. Without this, an
  annotator could mark a sample complete with edits still in the browser. A reviewer could then
  take it into review, and the review lock would refuse those edits from then on.

---

## E. Inter-rater agreement

Agreement compares annotators with each other. Only reviewers and managers can see it.

- Reviewers are left out of the comparison.
- Every correction is left out too. A correction is an annotation marked as the fix of another,
  whoever drew it. It judges someone's work and is not a second reading of the video.
- The raters are the same people the final set counts: the sample's assigned annotators, or
  whoever drew on it when nobody is assigned (`raters.rater_ids` and
  `agreement_service.get_annotations_by_user`). A manager trying a tool on an
  assigned sample does not count as one more annotator. Neither does a reviewer who has since
  been unassigned.
- An assigned annotator who has drawn nothing still counts, as an annotator who saw nothing
  there. They are absent from every tag. On shapes, a frame they left empty counts as a frame
  some annotators left empty. They are listed last with `annotation_count` 0, so the number of
  annotators matches the raters of the final set.
- The bulk figures on the Organization statistics page follow the blind rule sample by sample, as the
  single-sample routes do.

Agreement is reported as one figure per kind. Shapes and events are shown separately, in the
editor's panel and on the Organization statistics page. Each figure is coloured with the same thresholds:

| Score | Legend in the panel |
|-------|---------------------|
| 75% and above | "75% and above: strong agreement" |
| 50% to 75% | "50% to 75%: moderate, worth a look at the differences" |
| below 50% | "Below 50%: the annotators disagree" |

A single combined number would let one differing slice mark make a scan read as "the annotators
disagree", even when its organs match well. `overall_agreement`, which combines both kinds, is
still returned by the API and included in the statistics export, but is not shown on screen.

```mermaid
sequenceDiagram
    participant FE as StatisticsPage / AgreementPanel
    participant API as routes/agreement.py
    participant ACC as services/access.py
    participant BULK as services/agreement_bulk.py
    participant SVC as services/agreement_service.py
    participant DB as Postgres

    FE->>API: POST /api/agreement/bulk [sample_id, … up to 100]   (or GET /api/agreement/{id})
    API->>ACC: samples_seen_whole: keep the samples whose every layer the caller sees
    API->>BULK: bulk_agreement(seen)
    BULK->>DB: multi_rated: which samples ≥2 people drew on, or ≥2 are assigned to annotate
    loop each multi-annotator sample
        BULK->>SVC: compute_agreement(sample_id, budget=bulk_sample_budget())
        SVC->>DB: annotations grouped by user (reviewers excluded)
        SVC->>SVC: same events + Cohen's/Fleiss' κ + Gwet's AC1 (tags) + IoU (spatial)
        SVC-->>BULK: {annotator_count, tag_agreement, spatial_agreement, overall_agreement}
    end
    API-->>FE: { sample_id: metrics }
```

### Events (tags)

- The figure shown is `tag_agreement.same_events_shared`: the share of the frames that two or more
  annotators tagged (`shared_tagged_frames`) on which those who tagged chose the same events
  (`same_events_shared_frames`). A frame one annotator tagged alone is left out, as the shape
  figure leaves out a frame drawn by one annotator only.
- `same_events` is the share of all tagged frames on which every annotator chose the same events,
  choosing no event counting as a choice (`tagged_frames`, `same_events_frames`). One annotator
  with no events at all brings it to 0, so the screens do not show it; the statistics export
  keeps it.
- Detailed scores come below it. Each (frame, label) pair is one item, over the tagged frames and
  the labels anyone used. Each annotator says present or absent for each item.
- On these items `agreement_service` computes Cohen's kappa (exactly 2 raters), Fleiss' kappa and
  Gwet's AC1. AC1 is a chance-corrected coefficient that is less affected by skewed label
  prevalence. Kappa can read near zero in that case, despite high observed agreement.
- A tag that only one person made counts as a disagreement. A tag stored as one row over several
  frames counts on each frame it covers.
- Each row counts raters, not tags. Frames that only one rater tagged are included, so partial
  work does not look perfect.
- On a CT scan the panel says slice marks and slices.

### Shapes (IoU, intersection over union)

IoU is the area two shapes share divided by the area they cover together.

- On each frame, the shapes are compared for each pair of annotators **who both drew on that
  frame**, and for each label either of them used. The shapes are paired one to one, best
  overlaps first. An unpaired shape on either side scores 0 (`agreement_math.matched_iou`).
- The overlap is measured on the outlines themselves, in thin horizontal bands
  (`agreement_math.outline_iou_table`), not on their bounding boxes. Two boxes are compared
  exactly.
- `mean_iou` is the mean over the frames compared (`frames_compared`).
- A frame drawn by one annotator only gets no score, rather than 0. It is counted in
  `frames_one_annotator` and listed as frame ranges in `one_annotator_ranges`.
- A second figure, `mean_iou_all`, counts those frames as 0: it is the mean over
  `frames_compared` plus `frames_one_annotator` frames. It is null when the shapes were not
  compared.
- With three or more annotators, a frame that some of them left empty is compared between those
  who drew. It is counted in `frames_some_empty` (`some_empty_ranges`).
- The bulk figures keep the counts and leave out the ranges.

### Overall

On each frame, `overall_agreement` averages the shape score and the tag overlap when the frame
has both. The tag overlap is the shared labels divided by the labels either annotator used. It
then takes the mean over the frames. Because it mixes both kinds, it is kept for the API and the
statistics export only.

### Computation limits

- Tags are handled as runs of frames, so one tag over a whole video costs no more than a short
  one.
- The shape comparison has a work budget (`WorkBudget`, `ANNOTATEHQ_AGREEMENT_WORK_LIMIT`). It
  is charged for what each step costs: every pair of shapes compared, every corner and band crossing of
  an outline measured, every interval walked. When the outlines cost more than the budget, the
  shapes are compared again by their bounding boxes, with a fresh budget, and
  `spatial_agreement.method` is `box`. Only if that also runs out is the spatial part
  `not_computed`. The tag part is still returned.
- The default is far above real data: the liver of a CT scan outlined by 5 annotators needed 34
  million steps, and the whole sample (8 labels) took 15 seconds. A server can lower it to stop deliberately complex shapes from
  keeping it busy. Final set builds, Insights and training on one sample have their own,
  `ANNOTATEHQ_FINAL_SET_WORK_LIMIT`.
- Two raters' shapes of one label on one frame are never paired beyond
  `ANNOTATEHQ_SHAPE_PAIRS_LIMIT` combinations. Outlines with very many points are thinned first.
- Tags are charged to the same budget (runs times labels times raters). Past it, the tag scores
  also say `not_computed`.
- A request that computes many samples gives each sample its own budget, half the
  single-sample one (`bulk_sample_budget`). This covers the statistics page's bulk call and the
  statistics export. A single shared budget would leave every sample after it ran out with no
  score, in a result that looks complete.
- The computation runs on plain data in a worker thread (`asyncio.to_thread`), after the
  request's database connection has been returned. So a large sample does not delay other
  requests.
- Neither agreement route returns `per_frame_agreement`. Only the statistics export reads it,
  and it is left out past 100,000 annotated frames. The bulk call also drops the per-frame shape
  scores.
- In a bulk call, a sample whose computation fails gets `{"error": "computation_failed"}`, and
  the other samples are still computed.

### The bulk endpoint

The bulk endpoint works out who sees what for all its samples at once
(`access.samples_seen_whole`). It uses one query for the samples and their organizations, one
for the caller's assignments, and looks up each organization role once.

It computes only where agreement can exist: samples where at least 2 people drew, or at least 2
are assigned to annotate (`agreement_bulk.multi_rated`). The statistics export applies the same
rule with its own query. This keeps the Organization statistics page cheap. The page sends its sample ids 100
at a time.

### Where agreement is shown

- In the editor, the agreement panel is shown to the sample's reviewer and to managers. It is
  never shown to someone annotating that sample, whatever their role, because seeing it while
  working would influence the work.
- The panel shows the annotators' names, one figure for shapes (the mean IoU) and one for events
  (the share of the frames tagged by two annotators or more with the same events), each coloured
  green from 75%, amber from 50% and red below. What a figure is made of (the frames compared, the
  frames drawn or tagged by one annotator only, AC1 and kappa) is in its hover text.
- The panel's strip covers the stretch with shapes: from the first frame on which anyone drew a
  shape to the last, not the whole video. Its two ends show frame numbers, or slice numbers on a
  CT scan.
- Each bar of the strip covers a stretch of frames and shows its lowest score. Grey bars mark
  frames drawn by one annotator only. Under the strip, the score of the frame the playhead is on.
- The playhead is drawn on the strip while it is inside that stretch. A click on the strip goes
  to that frame.
- For a sample made of clips, the clips are laid side by side over the same stretch.
- The Organization statistics page shows agreement to managers and reviewers at any time: the
  average figures, and each sample's figures. Shapes have two: the mean IoU where 2+ annotators
  drew (`mean_iou`) and on all frames with shapes (`mean_iou_all`, a frame drawn by one annotator
  only counting 0). Events have two: the share with the same events where 2+ annotators tagged
  (`same_events_shared`) and AC1, which counts every annotator. Each caption says who is counted,
  and each figure's hover text says how. A missing share is a dash, with why in its hover text.
  The averages are taken over the samples with frames that more than one annotator did: a sample
  only one annotator has started would otherwise count 0.

### Agreement by pair

The statistics export also asks for a breakdown by pair (`compute_agreement(pairs=True)`),
computed in the same pass:

- per frame, pair of annotators and label: each side's shape count and their overlap. The
  overlap is blank where one of the two drew nothing on the frame;
- per stretch of frames, pair and event label: whether both tagged it or only one.

This becomes `agreement_pairs.csv`. The pair that agrees least on each frame is added to
`agreement_per_frame.csv`. That file also gives how many annotators drew on each frame
(`shapes_drawn_by`), with a blank IoU on a frame drawn by one annotator only. The last columns of
`samples.csv` give the events figure (`same_events`), the shape frame counts, and the figures on
all frames and on shared frames (`mean_iou_all`, `same_events_shared`). The export's README
describes every column.

---

## F. Statistics aggregation

```mermaid
flowchart TD
    SP["StatisticsPage"] -->|fetch| ORG[org + members]
    SP -->|fetch| WS[workspaces]
    SP -->|"one request: GET /api/samples/statistics"| ST["datasets, samples incl. annotation_counts + assignments,<br/>avg time in each state (computed on the server),<br/>time logs per user"]
    SP -->|"POST /api/agreement/bulk, 100 ids at a time"| Agr[bulk agreement]
    ST --> Member["per-member stats: annotator vs reviewer split"]
    ST --> Pipe["pipeline distribution"]
```

The Organization statistics page
([`pages/dashboard/StatisticsPage.tsx`](../frontend/src/pages/dashboard/StatisticsPage.tsx)) is
read-only. It builds its figures in the browser from a few requests. **Workspace statistics** in
Insights is the same view for one workspace.

It has two windows, and opens on the first:

- **Current state**: where each sample is now (`components/stats/CurrentState.tsx`,
  `lib/currentState.ts`).
  - **Samples' Status**: one bar of the samples by status, and a count per status. A click on
    a count lists only those samples. Below them, in the same section, **Needs attention**,
    one line per kind with the samples named: no annotator or no reviewer assigned, sent back
    for changes, waiting 3 days or more for review (`REVIEW_DAYS`), no work by an annotator for
    7 days (`IDLE_DAYS`).
  - **People**: one row per person with a part in the samples: the samples waiting for their
    annotation and their review (`lib/waitingFor.ts`), their parts marked complete, their time
    and their last work.
  - **Samples**: every sample with its status, its annotators (a check mark for each one who
    marked their part complete, their time and annotations), reviewers, who it waits for, when it
    got its status and the last work on it. It can be filtered by name, status, dataset and
    person.
  - Below it, **Workspace / Dataset Detail** (**Dataset Detail** in Workspace statistics).
- **Overview**: the figures, from the status counts to inter-rater agreement.

"Last work" is the later of the person's last counted time on the sample and their last
annotation change on it.

- One request, `GET /api/samples/statistics?organization_id=…`
  ([`routes/samples.py`](../backend/src/routes/samples.py)), returns everything per dataset: the
  organization's datasets, their samples, the average time in each status, the time logs (with
  each person's last frame and last counted time), when each sample got its status
  (`status_since`), and each person's annotations per sample with their last change (`work`).
  Asking dataset by dataset would push an organization with forty datasets over the per-person
  request limit. With `workspace_id`, it returns that workspace's datasets only, and
  `GET /api/exports/statistics` takes the same parameter.
- That request follows the same rules as the per-dataset routes. Any member may ask. Managers get
  every sample and everyone's time. Anyone else gets the samples they annotate or review, and
  their own time. On samples the caller annotates blind, the figures are their own, and so are the
  `work` rows.
- Past 20,000 samples (`STATISTICS_MAX_SAMPLES`) the answer is `422`, and the page suggests the
  statistics export instead.
- Per-member productivity splits **annotator** and **reviewer** work using the merged roster
  (legacy fields + `sample_assignments`), with each person's own logged time
  (`computeMemberStats` in `lib/stats.ts`).
- The average time in each status is computed on the server, from the intervals in
  `sample_status_logs` (`state_durations_for_datasets` in
  [`services/sample_service.py`](../backend/src/services/sample_service.py)).
  `GET /api/samples/status-durations` returns the figures for one dataset. The page receives a
  few averages per dataset instead of the whole log, which grows without limit.
  `stateDurationRows` in `lib/stats.ts` only turns them into chart rows.
- Status colours and labels come from one place, [`lib/status.ts`](../frontend/src/lib/status.ts),
  so the pie chart, the bars and the tables always match.

## G. Exporting annotations (COCO)

One function builds each sample's COCO for every caller: `export_service.build_sample_coco`. The
per-sample and NIfTI downloads call it through `build_sample_coco_dict`, and the dataset ZIP calls
it directly. So the editor's per-sample download (`GET /api/exports/sample/{id}/coco`) and the dataset ZIP
(`GET /api/exports/{dataset_id}/download`, one COCO file per sample) cannot drift apart. On a CT
scan, the 3D mask download (`GET /api/exports/sample/{id}/nifti`) is built from the same
annotations ([`services/scan_export.py`](../backend/src/services/scan_export.py)).

### What an export contains

The `content` parameter chooses what an export contains:

- `final` gives each sample's final set alone (its rows marked `is_final`).
- `all` gives every layer, the final set included. Each annotation says `final: true` or
  `final: false`.

The dataset page asks for the final set by default.

- Every file's `info.final_set` says whether the set was built, when, and by which rule.
- A dataset ZIP of final sets adds `final_set_status.csv`, with one row per sample (`sample`,
  `sample_id`, `status`, `final_set_built`, `built_at`, `rule`, `up_to_date`), and a `README.txt`
  that explains it.
- A final set that was built and is empty exports as empty files. This happens, for example, when
  a majority of annotators drew nothing. The dataset export of final sets is refused only when no
  sample's set was ever built.

### How a dataset ZIP is streamed

`stream_export_dataset_coco` in
[`services/export_service.py`](../backend/src/services/export_service.py) streams the dataset ZIP.
Each sample's file is sent as soon as it is written, followed by a data descriptor instead of a
size in its header, so only one sample's file is in memory at a time.

### Which samples a dataset ZIP contains

A dataset ZIP contains the samples that existed when it started.

- The list of sample ids is taken once. The samples are then read by id, 200 at a time
  (`_iter_sample_batches`). Paging with OFFSET while others work would skip an untouched sample
  whenever one was deleted during the export, and write some samples twice when one was created.
- A sample deleted before its turn is left out and named in `EXPORT_ERRORS.txt`. That file also
  names any sample whose file could not be built.
- A sample created during the export is not included.

Every CSV file of an export (`final_set_status.csv`, the statistics ZIP's tables) is UTF-8 with a
byte-order mark, which Excel on Windows needs to show accented names. Read it as `utf-8-sig` in
Python.

### What the export does not filter

An export removes nothing because of a review. In `all`:

- every rater's layer is present and attributed by `created_by`;
- a correction is exported next to the original it corrects, not in place of it;
- a rejected annotation is still exported, with its verdict.

What to do with a rejection is up to whoever uses the file.

### Fields added to each annotation

Each annotation has these fields in addition to standard COCO:

| Field | Meaning |
|-------|---------|
| `annotation_type` | `polygon`, `bounding_box`, `point`, `polyline`, `mask`, `tag` or `text`. Always present. Plain COCO infers the kind from which geometry key appears. An event `tag` has no geometry, so it would look like a malformed shape, and a re-import would lose every tag. |
| `created_by` | the rater's name, so overlapping layers stay separate |
| `group_id` / `instance_id` | which object this belongs to across frames |
| `source` | `manual`, `sam2`, `propagated`, `detected` or `segmented` |
| `track_id`, `score` | tracking identity and model confidence, when set |
| `frame_start` / `frame_end` | on an event `tag` (or a `text`) that covers several frames: the first and last frame, inclusive. The tag is listed on its own frame's image. Without these fields, a tag over thousands of frames would read as a tag on one frame. The editor's import reads them back. |
| `text` | the words written on a text annotation, or on a shape |
| `final` | whether the annotation is in the sample's final set |
| `adjudication` | `corrects` (the COCO id of the original), `corrected_by` (ids of corrections), and `verdicts` (reviewer + verdict + note) |

### Geometry and coordinates

The geometry follows COCO's own rules
([`services/export_formats.py`](../backend/src/services/export_formats.py)).

- A polygon's or mask's `area` is the area of the shape itself, not of its bounding box. It is
  computed with the shoelace formula, the standard way to get a polygon's area from its corners.
- A polyline encloses nothing, so its `area` is 0.
- A mask is stored as its outline and exported as one, like a polygon.

Coordinates are pixels in the **annotation rendition**, which is the 720p stream, not in the
native video. When the video's resolution is not the stored one, the download menus have a box,
**Original video resolution**, for coordinates in the native video's pixels instead.

- `info.coordinate_space` gives that size and `info.video` gives the native size. Multiply by
  `native_width / width` to map onto the source.
- The native size is the picture as displayed, with square pixels. For a camera that stores
  non-square pixels (720x480 at 32:27, native 854x480), frames cut from its file without
  correcting the pixel shape need a further factor of `720 / 854` on x.
- Frame numbers are the file's own frames, counted in display order, each picture once (see
  section A).
- The declared width is computed with ffmpeg's own rounding, so it matches exactly the stream the
  annotations were drawn on (`coordinate_space` in
  [`services/annotation_space.py`](../backend/src/services/annotation_space.py)).

Using the wrong coordinate space is the most common mistake when reading these files, so
`info.coordinate_space.note` explains it in every export.

A CT sample's shapes are exported on the scan file's own grid when its slices are axial. Then
`frame_number` is the file's slice, and x and y are its voxels, as in the 3D mask. Otherwise the
shapes are exported on the slices as the editor shows them. The file's notes say which.

A video joined from clips of other videos has `info.clips_from`: each part of the video, as
`frame_start` to `frame_end`, with the video it comes from and that video's frames
(`video_frame_start` to `video_frame_end`).

### Reading an export back

`lib/cocoImport.ts` reads the format back in, including files without `annotation_type`. For
those files, an event's kind is read from its category's `supercategory`.

On a sample of sampled frames, such as one at 1 fps, an event is one tag on each frame it is seen
on, and each stands for the video up to the next sampled frame (the file says so, and lists the
frames in `info.sample.frames`). Loaded into a sample with other frames, those tags become the
stretches they stand for: one tag over each stretch in a sample of every frame, so a five-minute
event tagged at 1 fps is one event and not 300 tags of one frame. The editor says how many tags
became how many.

The editor refuses a file, and loads nothing, when its frames or coordinates are not those of the
open video or scan: its pictures are another size, its `info.video` gives another frame rate or
frame count (`info.scan`, another slice count), or one of its annotations is past the end.
Annotations outside the sample's frames, clips or kept frames are left out with a note, and the
rest are loaded.

To see an export rather than read it, run `infrastructure/scripts/overlay-coco-on-video.py`. It
draws the export onto the source video, with one colour per rater, events as captions and
corrections labelled.
