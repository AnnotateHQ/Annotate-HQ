# 5. Data Model

The tables are defined in [`backend/src/models/`](../backend/src/models/). Alembic creates and
migrates them ([`backend/alembic/`](../backend/alembic/), see [Migrations](#migrations)).

Every table has a UUID primary key named `id` (from `IdMixin`) and the columns `created_at` and
`updated_at` (from `TimestampMixin`), with these exceptions:

- `sample_assignments` has `created_at` only.
- `sample_time_logs` has `updated_at` only.
- `tracked_shapes` has no `id` and no timestamps. Its primary key is the object and the frame.

## Entity-relationship overview

```mermaid
erDiagram
    USER ||--o{ ORGANIZATION_MEMBER : "is"
    ORGANIZATION ||--o{ ORGANIZATION_MEMBER : "has"
    ORGANIZATION ||--o{ WORKSPACE : "owns"
    WORKSPACE ||--o{ DATASET : "contains"
    WORKSPACE ||--o{ LABEL : "defines"
    DATASET ||--o{ SAMPLE : "contains"
    SAMPLE ||--o{ ANNOTATION : "has"
    SAMPLE ||--o{ SAMPLE_ASSIGNMENT : "assigns"
    SAMPLE ||--o{ REVIEW : "has"
    SAMPLE ||--o{ SAMPLE_STATUS_LOG : "audits"
    SAMPLE ||--o{ SAMPLE_TIME_LOG : "timed by"
    REVIEW ||--o{ REVIEW_COMMENT : "thread"
    LABEL ||--o{ ANNOTATION : "classifies"
    USER ||--o{ ANNOTATION : "creates"
    USER ||--o{ SAMPLE_ASSIGNMENT : "assigned"
    ANNOTATION ||--o{ ADJUDICATION : "judged by"
    SAMPLE ||--o{ TRACKING_RUN : "tracked by"
    SAMPLE ||--o{ DETECTION_RUN : "detected by"
    SAMPLE ||--o{ SEGMENT_RUN : "segmented by"
    SAMPLE ||--o{ TRACKED_OBJECT : "has"
    LABEL ||--o{ TRACKED_OBJECT : "classifies"
    TRACKED_OBJECT ||--o{ TRACKED_SHAPE : "on each frame"
    WORKSPACE ||--o{ TRAINING_EXPORT : "exported as"
```

## Entities

### Organizational hierarchy

Data is nested as **Organization → Workspace → Dataset → Sample**. Authorization always walks
up this chain to the organization (see [04](04-auth-and-authorization.md)).

| Table | Main columns | Notes |
|-------|-------------|-------|
| `users` | `email`, `hashed_password`, `full_name`, `is_active`, `is_superuser`, `password_changed_at` | one row per account |
| `organizations` | `name`, `slug` (unique), `description`, `logo_url` | top of the tree |
| `organization_members` | `organization_id`, `user_id`, `role` (`MemberRole`) | links users and organizations, many to many, with a role; unique on `(organization_id, user_id)` |
| `workspaces` | `organization_id`, `name`, `slug`, `description`, `color`, `kind`, `default_base_model`, `overlap_rule`, `last_category_id` | groups datasets and a set of labels; `slug` is unique within its organization |
| `datasets` | `workspace_id`, `name`, `description`, `media_kind`, `video_filename`, `duration_seconds`, `fps`, `frame_count`, `width`, `height`, `source_fps`, `target_fps`, `stream_quality`, `keep_sound`, `has_sound`, `video_status`, `processing_progress`, `processing_run`, `hls_path`, `video_error`, `video_error_retryable`, `video_warning`, `scan_meta` | one source video or CT scan per dataset |
| `labels` | `workspace_id`, `name`, `color`, `label_type`, `description`, `sort_order`, `free_text`, `category_id` | the label set of a workspace |
| `samples` | `dataset_id`, `name`, `sample_type`, `start_frame`, `end_frame`, `keyframes` (JSONB), `status`, `assigned_to_id`, `reviewer_id`, `time_spent_seconds`, `last_frame`, `overlap_rule`, `final_built_at`, `final_holder_id`, `final_source` | the unit of annotation work |
| `sample_assignments` | `sample_id`, `user_id`, `role`, `created_at`, `completed_at` | one row per person per role on a sample; unique on `(sample_id, user_id, role)` |
| `annotations` | `sample_id`, `label_id`, `created_by_id`, `frame_number`, `annotation_type`, `geometry` (JSONB), `track_id`, `group_id`, `instance_id`, `source`, `confidence`, `attributes` (JSONB), `adjudicates_id`, `is_final` | the shapes, tags and texts people and models make (details [below](#the-annotation-row-in-detail)) |
| `adjudications` | `annotation_id`, `reviewer_id`, `verdict`, `note` | a reviewer's decision about someone else's annotation; unique on `(annotation_id, reviewer_id)` |
| `reviews` | `sample_id`, `frame_number`, `region` (JSONB), `created_by_id`, `resolved`, `resolved_by_id` | issues raised on a sample |
| `review_comments` | `review_id`, `user_id`, `text` | the comment thread of an issue; the first comment is the issue's own text |
| `sample_status_logs` | `sample_id`, `from_status`, `to_status`, `user_id` | one row per status change, never edited |
| `sample_time_logs` | `sample_id`, `user_id`, `seconds`, `last_frame` | active time per person per sample; unique on `(sample_id, user_id)` |
| `scan_measures` | `sample_id`, `created_by_id`, `kind`, `plane`, `z`, `points` (JSONB), `position` | a person's measurements on a CT sample (length, angle, ellipse); a save replaces that person's rows |

Notes on `users`:

- `email` is unique. It is stored trimmed and in lower case.
- `hashed_password` is a bcrypt hash.
- Changing `password_changed_at` makes every token issued before it invalid.

Notes on `workspaces`:

- `kind` is `video` or `ct` (CT scans). It is set at creation and can change only while the
  workspace is empty.
- `default_base_model` is the SAM2 size used for a label that has no fine-tuned model or size of
  its own: `large` or `small`. A new workspace gets `small` when the AI service runs on the CPU.
- `overlap_rule` is how the workspace's final sets are built: `majority`, `intersection` or
  `union`.
- `last_category_id` is the last COCO category number given to one of its labels. It only
  increases.

Notes on `datasets`:

- `media_kind` says whether the dataset contains a video or a CT scan. Each upload sets it from
  the file sent.
- `fps` is the rate the stream runs at. `source_fps` is the rate of the original file.
  `target_fps` is the rate asked for at upload. Null means "keep the source rate".
- `stream_quality` is the tallest stream asked for: `720p`, `1080p` or `2160p`.
- `keep_sound` is whether the uploader asked to keep the sound. `has_sound` is whether the
  streams have a sound file next to them (see [06](06-core-information-flows.md#sound)).
- `processing_progress` goes from 0 to 1 while `video_status` is `processing`, and is null
  otherwise.
- `processing_run` is the id of the processing job that owns the dataset. The job writes to
  the row only while this column still has its id (see [06](06-core-information-flows.md)).
- `video_error_retryable` says whether Reprocess can help. It is false for a scan that can never
  be read.
- `video_warning` is a problem found during processing that does not stop the video from being
  used.
- `scan_meta` describes a CT scan: its size, voxel spacing, window presets and the file's own
  grid. It is null for a video.

Notes on `labels`:

- `free_text` marks the workspace's one Free text label. A partial unique index allows at most
  one per workspace.
- `category_id` is the label's number in COCO files. It is unique within the workspace and is
  never given to another label.

Notes on `samples`:

- `keyframes` lists the frames of a keyframes sample or a reduced-rate sample, or the stretches
  of a sample of clips.
- `overlap_rule` is the sample's own rule for its final set. Null means the workspace's rule
  applies.
- `final_built_at` is when the final set was built, `final_holder_id` is who owns it, and
  `final_source` is a fingerprint of the work it was built from.

Notes on `sample_assignments` and `sample_time_logs`:

- `role` is `annotator` or `reviewer`.
- `completed_at` is when that annotator marked their own work complete.
- Time is recorded per user, so it stays when someone's role changes.
  `samples.time_spent_seconds` stays the total for the sample.

### AI runs and tracked results

These tables record the AI runs that work on a sample on the server. Each run belongs to one
person. Each run table has a partial unique index that allows one run under way (`queued` or
`running`) per person per sample, because two runs would write over each other.

| Table | Main columns | Notes |
|-------|--------------|-------|
| `tracking_runs` | `sample_id`, `created_by_id`, `is_final`, `status`, `phase`, `start_frame`, `end_frame`, `step`, `scan_window`, `every_frame`, `label_ids`, `label_models`, `seed_ids`, `object_ids`, `frontier`, `checkpoint`, `chunk_frames`, `chunk_done`, `chunk_started_at`, `chunk_models_left`, `chunk_last_frame`, `last_chunk_at`, `quality`, `ai_ahead` | a Track run: SAM2 follows the person's keyframes through the video, one chunk at a time, in the tracking worker. See [11](11-tracking-and-clips.md) |
| `tracked_objects` | `sample_id`, `owner_id`, `is_final`, `label_id`, `number`, `start_frame`, `end_frame`, `step` | one thing followed through a video by one person's runs, or by runs in the final set |
| `tracked_shapes` | `object_id` and `frame_number` (together the primary key), `geometry` | where an object is on one frame |
| `detection_runs` | `sample_id`, `created_by_id`, `status`, `model_id`, `model_name`, `classes` (JSONB), `start_frame`, `end_frame`, `step`, `scan_window`, `confidence`, `frontier`, `boxes` | an object detector run over a sample's frames on the server. See [13](13-object-detection.md) |
| `segment_runs` | `sample_id`, `created_by_id`, `status`, `structures` (JSONB), `fast`, `start_frame`, `end_frame`, `job_id`, `stage`, `progress`, `shapes` | a TotalSegmentator run on the scan of a CT sample |

All three run tables also have `stop_requested`, `error`, `waiting_for`, `lease_until`,
`started_at` and `finished_at`.

Notes on `tracking_runs`:

- `is_final` marks a run in the sample's final set. The final set's owner starts it, and it
  works from the final set's shapes.
- `frontier` is the last frame finished. `checkpoint` is what the next chunk needs to continue
  from there.
- `label_ids` null means every label.
- `seed_ids` and `object_ids` limit a run to one object. The editor sends a long Propagate to
  the server as such a run.
- `quality` holds the report of runs made before runs stopped making one. It is no longer
  written or read.

Notes on `tracked_objects` and `tracked_shapes`:

- `is_final` marks an object of the final set. Its owner is the final set's owner.
- `end_frame` is where the person ended the object, if they did.
- A tracked shape's `geometry` is a set of outlines (`{"rings": [...]}`) in the annotation
  coordinate space. A frame where the object cannot be seen has no row.

Notes on `detection_runs` and `segment_runs`:

- A detection run writes its boxes into the person's annotations, with source `detected`.
- A segment run writes an outline into the person's annotations for each piece of each
  structure on each slice, with source `segmented`. A new run for the same labels replaces the
  outlines the previous run added.

### Training exports

`training_exports` records the training datasets made from a workspace
([`models/training_export.py`](../backend/src/models/training_export.py), see
[17](17-training-export.md)). Its columns:

- `workspace_id`, deleted with the workspace, and `created_by_id`, set to NULL when the account
  is deleted;
- `status`, a plain string: `queued`, `running`, `ready`, `failed` or `stopped`;
- what was asked: `label_ids`, `dataset_ids`, `source`, `yolo_shapes`, `val_share`,
  `frame_step`;
- the progress and the result: `frames_total`, `frames_done`, `videos`, `objects`, `notes`,
  `file_size`;
- `stop_requested`, `error`, `started_at`, `finished_at`.

A partial unique index (`uq_training_exports_active`) allows one export under way per workspace.
The ZIP file is on disk, in `<upload_dir>/training-exports/`.

### Enumerations

These are native Postgres `ENUM` types:

| Python enum | Postgres type | Values |
|-------------|---------------|--------|
| `SampleStatus` | `sample_status` | `pending`, `in_progress`, `completed`, `review`, `approved` |
| `SampleType` | `sample_type` | `full_video`, `frame_range`, `keyframes`, `clips`, `reduced_fps` |
| `AnnotationType` | `annotation_type` | `polygon`, `bounding_box`, `point`, `polyline`, `mask`, `tag`, `text` |
| `AnnotationSource` | `annotation_source` | `manual`, `sam2`, `propagated`, `detected`, `segmented` |
| `LabelType` | `label_type` | `shape`, `event`, `text` |
| `TrackingStatus` | `tracking_status` | `queued`, `running`, `stopped`, `done`, `failed` |
| `VideoStatus` | `video_status` | `pending`, `uploading`, `processing`, `ready`, `error` |
| `MemberRole` | `member_role` | `owner`, `admin`, `manager`, `annotator` |
| `AdjudicationVerdict` | `adjudication_verdict` | `accepted`, `corrected`, `rejected` |

What some of the values mean:

- `SampleType.clips` is a sample made of stretches of the dataset's video, listed in
  `keyframes` (see [11](11-tracking-and-clips.md)).
- `SampleType.reduced_fps` is every Nth frame and nothing between. Its frames are in
  `keyframes` as `{frames, mode: "stride", stride, fps}` (see [11](11-tracking-and-clips.md)).
- `AnnotationSource.detected` is a box an object detector found (see
  [13](13-object-detection.md)). `segmented` is an outline TotalSegmentator found on a CT scan.
- `LabelType.shape` is for drawn shapes. `event` is for tags, which mark a frame or a span of
  frames instead of a region. `text` is for words written on a frame (see
  [12](12-text-on-frames.md)).
- `TrackingStatus` is shared by tracking, detection and segment runs. `models/tracking.py`
  defines `ACTIVE = (queued, running)` once for all three.

Some values are stored as plain strings, with the allowed values kept in code:

- **`MediaKind`**: `video`, `ct`. Used by `datasets.media_kind` and `workspaces.kind`.
- **`TrackingPhase`**: `forward`, `tidying`. Used by `tracking_runs.phase`. A run first tracks
  forward from each object's first keyframe, then tidies, which marks it done. Runs only go
  forward.
- The overlap rule: `majority`, `intersection`, `union`.
- An assignment's `role`: `annotator`, `reviewer`.
- `default_base_model`: `large`, `small`.
- `stream_quality`: `720p`, `1080p`, `2160p`.

## The final set: what a review settles on

Several annotators annotate a sample blind. Review turns their work into one **final set**: the
annotations the sample is approved with and exported as.

### How it is stored

- Final rows are annotations with `annotations.is_final` set.
- One reviewer or manager owns the whole set. The owner is in `samples.final_holder_id` and in
  the rows' `created_by_id`, so the owner's editor treats every final shape as their own to
  reshape, delete or add to.
- Annotators never see final rows, even unowned ones. Agreement never counts them. A save never
  takes over an unowned final row. Taking the set over is a separate step,
  `final_set_service.claim`.
- `samples.final_built_at` records when the set was built.
- `samples.final_source` records the annotators' work at that time: the rule, the number of
  rows, a digest of each row's id and last change, and the list of annotators. The app compares it
  with the current work to tell whether the work has changed since.

### How it is built

`POST /api/samples/{id}/final/build` runs `consensus.plan` on the work of the sample's
**assigned annotators**.

- Reviewers' work is not used. Neither is the work of someone who drew on the sample without
  being assigned to annotate it.
- A sample with nobody assigned uses whoever annotated it.
- An assigned annotator who drew nothing still counts, as finding nothing.

Shapes and events are combined by a **rule**. The sample's own rule (`samples.overlap_rule`)
applies when it is set. Otherwise the workspace's rule applies (`workspaces.overlap_rule`,
default `majority`). Managers set the workspace's rule in the Labels page, tab "Final set at
review", and a sample's own rule in the editor's Final tab, which asks them to confirm a rule
that is not the workspace's.

| Rule | Keeps |
|------|-------|
| `majority` | what more than half the annotators covered |
| `intersection` | only what every annotator covered |
| `union` | everything any annotator covered |

Matching works frame by frame:

1. On each frame, each label's shapes are grouped across annotators. A group (one object) has
   at most one shape per annotator. The best overlaps are grouped first, and shapes must overlap
   by at least 10% (`consensus.MATCH_IOU`).
2. Areas are compared by the area they cover, points by distance, and lines by how far apart
   they run. Two lines crossing in an X are two lines.
3. Each group is combined, keeping what enough of its annotators covered. Boxes stay boxes.
   Points are averaged. A line is kept as one annotator drew it. Outlines are combined band by
   band and traced back, with holes filled.
4. An object drawn by too few annotators for the rule is left out.
5. Event tags are compared the same way, frame by frame, as stretches of frames.

An annotator's pieces of one object on a frame are compared and combined as one drawing. A
piece belongs to an object through its track or its group, as Propagate and AI Segment draw
them. An object keeps one final track across its frames: tracks that were grouped together on
any frame are one object. Two tracks one annotator drew on the same frame are never joined, so
two people crossing stay two objects. A second group that maps to an object already on that
frame gets a track of its own.

The comparison runs before the sample's lock is taken. The result is written only if the
annotators' work is still what was compared.

### The source of a final shape

A final shape gets its `source` from the annotators' shapes it is made from
(`final_set_service.source_of_shapes`):

1. If they all have the same source, that source.
2. If they differ, the most common source.
3. On a tie, `manual` if it is one of the tied sources. Otherwise the first of `sam2`,
   `propagated`, `detected` and `segmented`.

Texts keep their own source, and final events are `manual`. The export can then say which
final shapes came from SAM2, tracking or a model.

Detect and TotalSegmentator replace only the person's own rows, never final rows, whatever
their source. The owner of the final set can adjust it by hand. A final shape a model made
becomes `manual` once edited, as in anyone's layer.

### Who may change it

- Only the owner changes the final set. Another reviewer takes it over first. When nobody owns
  it, for example after the owner's account is deleted, it is taken over the same way.
- A final row is edited by its owner. It is never corrected through an adjudication.
- A first build is refused when someone built the set in the meantime.
- Building again or adding to the set is refused to anyone but its owner. When nobody owns it,
  any of the sample's reviewers or managers may build it again.
- The set and its owner's own annotations on the sample may come to at most 200,000 rows
  (`MAX_OWN_PER_SAMPLE`).
- Once a sample is approved, its final set is fixed. Building, taking over, and any save, edit
  or deletion of a final row are refused (409) until the review is reopened.

### Tracking in the final set

The owner can track objects in the final set, as an annotator does in their own annotations
([11](11-tracking-and-clips.md#track-in-the-final-set)). These runs and objects have `is_final`
set and belong to the final set's owner. When someone takes the set over, the objects move to
the new owner and any run going in the set stops.

Building again replaces the final set, including edits to it, and removes the objects and runs
tracked in it. It is refused while a run is going in the set.

### Approval and export

- Approving a sample whose final set has been built is refused (409) when the annotators' work,
  or who the annotators are, has changed since the build, for example after the sample was sent
  back and changed. `final_set_service.approval_blocker` checks this by comparing
  `samples.final_source` with the current work, using the rule the set was built by.
- A set built by a rule other than the current one can still be approved. The final set summary
  reports which rule built it.
- A sample whose final set was never built can be approved without one.
- The COCO export gives the final set alone (`content=final`) or every layer, the final set
  included. In the second case each annotation has `final: true` or `final: false`. The file
  says whether the set was built and by which rule. A dataset ZIP of final sets adds
  `final_set_status.csv`, with one row per sample.

## Adjudication: how a review is recorded

The editor records a review through the final set above. It does not create rejections or
corrections. A reviewer cannot reshape an annotator's shape. The final set is built from it and
then adjusted.

Adjudications made earlier are kept, shown and exported, and can be withdrawn
(`GET /api/adjudications` and `DELETE /api/adjudications/{adjudication_id}`). The API's
`POST /api/adjudications` still records a verdict for scripts that need it.

### What a review stores

A review never changes an annotator's row, so inter-rater agreement compares what the
annotators drew and the audit trail shows who drew it.

Only decisions that need recording are stored:

- Leaving an annotation alone accepts it.
- A correction is the reviewer's own annotation, with `annotations.adjudicates_id` pointing back
  to the original. A correction exists exactly when such an annotation exists.
- A rejection is stored in `adjudications`.

### Saving a layer

The editor saves a person's layer in one request. Verdicts and corrections are attached to
annotation ids, so the save must keep those ids. `annotation_service.save_all_annotations`
does this:

- It **updates in place** every annotation it names by id.
- It inserts the entries it does not recognize.
- It deletes only the author's annotations it is told to delete.

The request (`AnnotationSaveRequest`) is always a JSON object. A bare JSON list is refused with
`422`. Its fields:

| Field | Meaning |
|-------|---------|
| `annotations` | the entries to save |
| `known_ids` | the annotation ids the editor knows to be on the server: those it loaded, then those its last save returned |
| `known_versions` | the `updated_at` of each row the save deletes, as the editor last saw it |
| `changes_only` | when true, `annotations` contains only what was added or changed, and every row not named stays as it is, unread. This is how the editor saves |
| `force` | save over newer versions (see below) |

Only rows in `known_ids` can be deleted. An annotation saved meanwhile from another tab or
device is left alone, with its verdicts. The ids from a save that failed are added to
`known_ids` only as deletions, because they may or may not have been stored.

### Stale saves

Each entry includes `base_updated_at`: the `updated_at` of the row as the editor last saw it.
The whole save is refused with `409` (`code: "stale_save"`), and nothing is written, when:

- a row it names has changed since, or
- a row it knew about has been deleted since.

The editor then offers to load the newer version or to save its own version over it
(`force: true`). Without this check, a tab left open would put its older copy back, undoing
another tab's edits and bringing back rows it had deleted.

### Save rules

Rows are updated in place because the database's own rules would erase the review if a save
deleted rows and inserted them again under new ids: a verdict is deleted with the annotation it
judges (cascade), and a correction's link is set to NULL when its original is deleted.

Other rules of the save:

- An id the caller does not own on the sample is ignored, and the entry is stored as a new row.
- A new annotation is stored under the id the editor gave it whenever that id is not in use
  yet. A save sent again after its reply was lost (a dropped connection, a timeout) then updates
  the rows the first attempt created instead of adding copies.
- The correction link is sent with every save of the reviewer's layer. Only a reviewer or
  manager may create one, and never against their own annotation.
- A link to an annotation that has since been deleted is stored as no link, as the database
  does with a stored link, and the save is not refused.
- A save leaves `attributes` unchanged when an entry does not include them. The editor never
  includes them.

### Size limits

- One person may have at most 200,000 annotations on one sample (`MAX_OWN_PER_SAMPLE`).
- One request may contain at most 5,000 shapes (`MAX_SAVE_ENTRIES`) and at most 10,000 entries
  in all, event tags included.

The per-person limit exists because requests that delete nothing could otherwise be repeated
without end.

### Corrections and rejections in the export

A correction is exported beside the original, not in place of it. The two are cross-linked by
`adjudication.corrects` and `adjudication.corrected_by`. A rejected annotation is still
exported, marked as rejected. What to do about a rejection is left to whoever uses the export.

## The annotation row in detail

One `annotations` row is one shape on one frame
([`models/annotation.py`](../backend/src/models/annotation.py)).

**`geometry`** (JSONB) contains `{"points": [[x, y], …]}`. It can also contain:

- `frame_start` and `frame_end`, for an event tag that covers a span of frames;
- `text`, for written words: the text of a text annotation, or words on a shape such as
  "left hand".

`GeometryPayload` ([`schemas/annotation.py`](../backend/src/schemas/annotation.py)) checks the
format on the way in:

- at most 6,000 points (`MAX_GEOMETRY_POINTS`);
- coordinates must be finite numbers;
- both span fields are optional;
- a span typed end first is put back in order;
- a shape with no span and no text is stored as `{"points": [...]}` alone.

A row with a span is stored on the span's first frame: its `frame_number` is set to
`frame_start`. The table also has `frame_start` and `frame_end` columns from its first version.
The app keeps the span in `geometry` and leaves these columns empty.

**`created_by_id`** is the **owner**. Blind annotation depends on it: for annotators, the list
query filters on it (see [04](04-auth-and-authorization.md)).

**Other columns:**

- `group_id` and `instance_id` group shapes into objects and instances.
- `track_id` links a shape across frames.
- `source` records whether the shape was drawn by hand (`manual`), produced by SAM2 (`sam2`),
  propagated (`propagated`), found by an object detector (`detected`) or found by
  TotalSegmentator (`segmented`). A shape a model made (any source but `manual`) becomes
  `manual` once the person moves, reshapes or relabels it (`edited` in `annotationStore.ts`).
  A change of its text alone does not count. A later run of the model does not replace it.
- `confidence` is a model's score. It is exported as `score`.

**`label_id`** is `ON DELETE CASCADE` in the database. Deleting a workspace deletes its labels
and its datasets, so the annotations that point at those labels must go too. Deleting a single
label is refused with a 409 by `label_service.delete_label` while annotations or tracked
objects still use it, so the cascade never removes annotations when one label is deleted.

## Legacy and multi-rater assignments

A sample records who works on it in two places:

- the single columns on `samples`: `assigned_to_id` (one annotator) and `reviewer_id` (one
  reviewer). These are the older form;
- the `sample_assignments` table: any number of annotators and reviewers.

The code treats `sample_assignments` as the source of truth and keeps the single columns in step
with it.

**Writes.** `PUT /api/samples/{id}/assignments` calls `sample_service.set_sample_assignments`.

1. For each role, the people in the request become that role's people. A role left out of the
   request (`annotator_ids` or `reviewer_ids` null) keeps its current people.
2. The `sample_assignments` rows are written again from these lists. Each annotator keeps their
   `completed_at`.
3. `assigned_to_id` and `reviewer_id` are set to the first annotator and the first reviewer,
   for code that reads the single columns.

**Reads.** Anything that needs the full list of people on a sample merges both places. Examples
are `access.get_sample_roles`, `sample_service.list_my_samples_enriched` (participants), and the
frontend helpers in [`lib/assignments.ts`](../frontend/src/lib/assignments.ts).

As a result, removing a person through the assignments endpoint also clears the single column,
and older samples assigned only through the single columns still appear correctly everywhere.

## Cascades & deletion behavior

The database does the cascading. Where a relationship has `passive_deletes=True`, SQLAlchemy
leaves that work to the database. `Dataset.samples`, `Sample.annotations` and `Sample.reviews`
have no `passive_deletes`, so datasets, samples and workspaces are deleted with a Core `DELETE`
(`sql_delete`), never with `session.delete()`.

| Parent → child | DB foreign key | ORM relationship | Effect |
|----------------|----------------|------------------|--------|
| organization → organization_members, workspaces | `ON DELETE CASCADE` | `cascade="all, delete-orphan", passive_deletes=True` | the database deletes them with the organization. Without `passive_deletes`, the ORM would first set their `organization_id` to NULL, which fails |
| workspace → datasets, labels | `ON DELETE CASCADE` | `lazy="raise", passive_deletes=True` | never loaded with the workspace (see [Lazy loading](#lazy-loading)); the database deletes them with it |
| workspace → training_exports | `ON DELETE CASCADE` | - | the rows are deleted with the workspace |
| dataset → samples | `ON DELETE CASCADE` | `samples`, no `passive_deletes` | |
| sample → annotations | `ON DELETE CASCADE` | `annotations`, no `passive_deletes` | deleting a sample row removes its annotations |
| sample → sample_assignments | `ON DELETE CASCADE` | `cascade="all, delete-orphan"` | assignments live as long as their sample |
| sample → reviews, sample_status_logs, sample_time_logs, scan_measures | `ON DELETE CASCADE` | `reviews` and the `status_logs` backref, no `passive_deletes` | |
| review → review_comments | `ON DELETE CASCADE` | `cascade="all, delete-orphan", passive_deletes=True` | the database deletes the comments with the review. The ORM must **not** try to set their `review_id` to NULL |
| annotation → adjudications | `ON DELETE CASCADE` | - | a verdict is deleted with the annotation it judges |
| annotation.adjudicates_id → annotation | `ON DELETE SET NULL` | - | a correction stays as a plain annotation when its original is deleted |
| annotation → label | `ON DELETE CASCADE` | - | needed for workspace deletion; deleting one label that is in use is refused in the service (409) |
| sample → tracking_runs, tracked_objects, detection_runs, segment_runs | `ON DELETE CASCADE` | - | a sample's runs and tracked results are deleted with it |
| tracked_object → tracked_shapes | `ON DELETE CASCADE` | - | an object's shapes are deleted with it |
| tracked_object → label | `ON DELETE CASCADE` | - | as for annotations; deleting one label that tracked objects use is refused in the service (409) |
| user → organization_members, sample_assignments, sample_time_logs | `ON DELETE CASCADE` | memberships: `cascade="all, delete-orphan", passive_deletes=True` | deleting an account deletes its memberships, assignments and time rows |
| sample.assigned_to_id, reviewer_id, final_holder_id → user | `ON DELETE SET NULL` | - | deleting a user does not delete their samples |
| annotation.created_by_id, review and comment authors, review resolver, adjudication reviewer, status log user, run and export creators, tracked object owner, measurement author → user | `ON DELETE SET NULL` | - | the row stays, with no author |

### Deleting an account

The admin route refuses to delete an account that has work attributed to it
(`user_service.attributed_work`). Work means any of these:

- annotations;
- review verdicts;
- issues, issue comments, or resolved issues;
- status changes;
- logged time;
- tracked objects;
- a place as annotator on a sample that is under review or approved.

Such an account is deactivated instead (see
[04](04-auth-and-authorization.md#deleting-accounts-that-have-work)). The `SET NULL` and
user `CASCADE` rules above therefore only apply to an account with none of this work.

When an account is deleted, each sample it annotated has its status recomputed from the
remaining annotators (`user_service.delete_user`, `sample_service.settle_status_to_roster`). A
sample whose last unfinished annotator was deleted becomes completed.

### Hard deletes

Deleting an organization, workspace, dataset or sample runs a real `DELETE`. The database
cascades to the children: samples, annotations, assignments, time and status logs, reviews and
runs. There is no soft delete and no `deleted_at` column.

Deleting a dataset, workspace or organization also removes the files of each dataset from disk:
the uploaded source file, the HLS streams and the thumbnail
(`dataset_service.purge_dataset_files` and `purge_files_for_datasets`). This runs after the
delete is committed, and a failure to remove a file is logged but does not fail the request.
Deleting a workspace or an organization also removes its fine-tuned models from the SAM2 store.
The deletion records each workspace in `owed_purges` in the same transaction, and the row is
removed once the purge has finished. If the AI service does not answer or refuses a call, the row
stays, and every API process tries the owed purges again from time to time, one process at a time,
waiting longer after each try that does not finish (5 minutes, doubling, up to 6 hours;
`services/owed_purges.py`).

## Sample status state machine

Two places enforce status changes:

- `sample_service.update_sample_status` enforces which transitions exist (the state machine).
- `access.allowed_status_transitions` enforces **who** may make each one (see
  [04](04-auth-and-authorization.md#3a-status-transition-permissions)).

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> in_progress: annotator starts
    in_progress --> completed: every annotator finishes
    in_progress --> pending: manager puts back
    completed --> review: reviewer picks up
    completed --> in_progress: reopen for edits
    review --> approved: reviewer approves
    review --> in_progress: send back to annotator
    approved --> review: reopen review
```

Rules that apply to every change:

- Asking for the status a sample already has succeeds and writes nothing.
- With annotators assigned, `in_progress → completed` happens only when the last of them marks
  their own work complete.
- A move back (sent back, reopened, or put back to `pending`) clears every annotator's mark.
  An annotator who takes back their own Mark Complete clears only theirs (see
  [04](04-auth-and-authorization.md#3a-status-transition-permissions)).
- Approving a sample whose final set was built requires that set to be up to date (see
  [the final set](#the-final-set-what-a-review-settles-on)).
- The transition is checked against the status read under the sample's lock, so two changes
  sent at the same time cannot both pass.

Every transition writes a `sample_status_logs` row (`from_status`, `to_status`, `user_id`). The
statistics page uses these rows for its "time in each state" chart. The server turns the log
into averages per dataset (`state_durations_for_dataset`). `GET /api/samples/status-durations`
serves them for one dataset, and `GET /api/samples/statistics` for every dataset of an
organization at once. The page never downloads the log itself. Managers get every sample; anyone
else gets the samples they annotate or review, as in their sample list.

## Computed properties

[`models/sample.py`](../backend/src/models/sample.py) has read-only properties that
`SampleResponse` uses. None of them triggers a lazy load. Services compute the figures with one
query per list of samples and attach them to the sample objects as plain attributes
([`services/sample_metrics.py`](../backend/src/services/sample_metrics.py)).

| Property | Value |
|----------|-------|
| `annotation_counts` | `{type: count}`. See below |
| `issue_count` | the number of open issues, attached by `attach_issue_counts`; 0 when not attached |
| `viewer_time_spent_seconds`, `viewer_last_frame` | the caller's own time and last frame when they annotate the sample blind (attached by `apply_blind_view`); otherwise `time_spent_seconds` (the total) and `last_frame` (where the last person to report time was) |
| `sent_back` | `{at, by_name}` while the sample is in progress after being sent back for changes (attached by `attach_sent_back`); otherwise null |
| `assignment_list` | `[{user_id, role, completed_at}]` from the `assignments` relationship when it was loaded with the sample; otherwise `[]` |

`annotation_counts` works in this order:

1. If `attach_annotation_counts` attached `_annotation_counts` (computed in one `GROUP BY`),
   it returns that.
2. Otherwise, if the `annotations` relationship is loaded, it counts the loaded rows.
3. Otherwise it returns `{}`.

It never triggers a lazy load, which would fail under async, so listing samples does not load
every annotation row.

`annotation_counts` and `assignment_list` check SQLAlchemy's `unloaded` state before they touch
a relationship.

## Lazy loading

The backend uses SQLAlchemy's async API. With it, reading a relationship that was not loaded
does not run a query in the background: it raises an error. Relationships are therefore always
loaded explicitly:

- Most relationships use the default `lazy="select"` and are never read unloaded. The code that
  needs them loads them in its query, for example `selectinload(Sample.assignments)` in
  `authorize_sample`.
- `Workspace.labels`, `Workspace.datasets` and `User.memberships` are `lazy="raise"`. A
  workspace, like the signed-in user, is read on almost every request, and reading one of these
  lists from it is a bug that should fail at once. Code queries labels, datasets and
  memberships directly where it needs them.
- `Review.comments` is `lazy="selectin"`. Comments are loaded with their review, in one extra
  query per batch, ordered by creation time.
- Sessions are created with `expire_on_commit=False`
  ([`db/engine.py`](../backend/src/db/engine.py)). Objects read before a commit stay readable
  after it. Routes commit before they reply (see [03](03-request-lifecycle.md)).

## Migrations

Alembic migrates the schema. [`backend/alembic/versions/`](../backend/alembic/versions/) has 52
revision files with a single head, `a7c9e1b3d5f2` (training exports). Revision `c3f1a7b8d904`
has three children, and the merge revisions `6cf28a5a1db2` and `670dc19b2bdf` join them again.

- `alembic/env.py` takes the database URL from the app settings (`ANNOTATEHQ_DATABASE_URL`) and
  gives Alembic `Base.metadata`, so `alembic check` and `--autogenerate` compare the models with
  the database.
- The API container runs `alembic upgrade head` at every start (`backend/entrypoint.sh`). It
  then grants the video worker's database rights (see
  [04](04-auth-and-authorization.md#security-posture-auth--upload-surface)).

The most recent revisions, oldest first:

| Revision | What it adds or changes |
|----------|-------------------------|
| `f3c9a1d2b7e4` | moves annotations to the exact width of the 720p stream where they were not in it |
| `a7d4c2e9f135` | the final set: `annotations.is_final`, `workspaces.overlap_rule`, and the samples' `overlap_rule` and `final_*` columns |
| `b8e3f1a6c2d9` | `sample_assignments.completed_at`: each annotator's own "done" |
| `d2a6f4c8e1b7` | `tracking_runs`, `tracked_objects`, `tracked_shapes` |
| `c5d1e7a3f9b2` | samples made of clips |
| `e8b4d2a6c1f7` | text annotations and labels |
| `a9d3f5b7c2e1` | `labels.free_text` |
| `b2e7c4f9a1d3` | `detection_runs`, and the `detected` source |
| `c3f8a1e6d2b4` | `tracking_runs.label_ids` |
| `d4a9b2c7e1f5` | `tracking_runs.chunk_done` |
| `e6b1c3d8f2a7` | `tracking_runs.ai_ahead` |
| `f8d3a5b1c9e2` | samples at a reduced frame rate |
| `a7c2e9d4b6f1` | `tracking_runs.seed_ids` and `object_ids` |
| `b9e4c1a7d3f2` | `tracking_runs.every_frame` |
| `c3a8d5f1e7b2` | `datasets.media_kind`, `datasets.scan_meta`, and `scan_window` on `tracking_runs` and `detection_runs` |
| `d7e2b9c4a1f6` | `workspaces.kind` |
| `e4c7a2d9b1f3` | `segment_runs`, and the `segmented` source |
| `a3f9c7e1d5b8` | `segment_runs.progress` |
| `b7d4e2a9c6f1` | `labels.category_id` and `workspaces.last_category_id` |
| `c4e8a2f6b9d1` | `datasets.video_error_retryable` |
| `d2a6f4c8e1b3` | `tracking_runs.label_models` |
| `e9c3b5d7f2a4` | `tracking_runs.chunk_models_left` and `chunk_last_frame` |
| `f3b7d1a9c5e2` | `tracking_runs.chunk_started_at` |
| `c4e8a2f6b1d3` | tracking runs go forward only. No schema change, and its downgrade does nothing |
| `e7c2a9d4b1f6` | moves each event or text with a span to the span's first frame. No schema change, and its downgrade does nothing |
| `f2b8d4a6c1e9` | `tracking_runs.is_final` and `tracked_objects.is_final`: Track in the final set. Its downgrade deletes the final set's runs and objects |
| `a7c9e1b3d5f2` | the `training_exports` table |
| `b4d8f2a6c3e1` | `training_exports.sample_ids` and `random_frames`; `yolo_shapes` renamed `text_shapes` |
| `c5e7a9d1f3b2` | the `owed_purges` table |
| `d2a6c4e8f1b3` | the `scan_measures` table |

### Adding a migration

1. Change the model.
2. Add a new revision with `alembic revision -m "..."`. Autogenerate is optional. Its
   `down_revision` must be the current head.
3. Make the downgrade undo the upgrade completely, including any enum types it created.
   `tests/test_migration_rollback.py` walks the whole chain down and up again on a database of
   its own.
4. If the migration moves data, give it a test of its own, as `test_rescale_migration.py`,
   `test_tracking_forward_only_migration.py` and `test_spans_first_frame_migration.py` do.
5. CI runs `alembic upgrade head`, then `alembic check`, which fails when the models and the
   migrations differ.

Never edit a revision that has been applied somewhere.
