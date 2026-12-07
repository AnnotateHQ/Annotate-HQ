# 13. Object detection

A detector is a YOLOX model that finds objects and draws a box around each one. You train it on the
boxes and outlines already drawn in a workspace. Then you run it over a sample's frames to find
those objects again, on a stretch of frames or on all of them. The boxes it finds become your own
annotations. You can correct, delete, review or track from them like any other shape.

Training a detector uses the same form, job and progress view as SAM2 fine-tuning, described in
[16-fine-tuning.md](16-fine-tuning.md). On a CT scan, everything below works on slices instead of
frames. See [14-ct-scans.md](14-ct-scans.md).

## Training a detector

Only managers can train a detector. In this guide a manager is an owner, admin or manager of the
organisation.

1. Open **Train** on the workspace's Models page.
2. In **What to train**, choose **YOLOX (finds objects as boxes)**.
3. Fill in the fields below.
4. Start the training.

| Field | What to choose |
|---|---|
| **Labels to find** | One or more shape labels. Each label becomes its own class. The label the SAM2 form would train is ticked to begin with. In the editor, that is the active label. |
| **Train on** | Which layer of annotations the detector learns from: the final set (else one computed by the workspace's rule, else yours), the final set only, every annotator's shapes, yours, or one person's. The choices are the same as for SAM2. See [16-fine-tuning.md](16-fine-tuning.md). |
| **Detector size** | **Tiny (fastest)**, **Small (default)**, **Medium (needs a GPU)**, **Large (needs a GPU)** or **Extra large (needs a GPU)**. Without a GPU, the larger three are not offered. |
| **Detector name** | A name is suggested: the labels, where they come from (dataset and sample, or how many samples), who trains it and when. For example: "Grasper, Hook · Cholec80 · Case 4 · *your name* · *date and time*". Press Tab to put the suggestion in the field and edit it. If you leave the field empty, the suggestion is used. |
| **Frames** | **Every frame with shapes** (the default), **One in N** or **N at random**, as for SAM2 (see [16-fine-tuning.md](16-fine-tuning.md)). The limit of 600 frames applies after it. |

**Several labels.** On each frame, the objects of every chosen label are shown to the detector
together. If a label is not drawn on a frame where its objects are visible, the detector learns
that area as background.

**A label with no shapes.** A ticked label may have no shapes in the layer the detector learns
from. The form then names it under the fields, for example: "Other has no shapes here, so the
detector cannot learn to find it. Untick it, or draw some first." You can still train, but the
detector will never find that label.

### What the detector learns from

- It learns from the boxes drawn for the chosen labels, and from their outlines. An outline
  becomes the box around all its parts.
- The browser captures the frames from the video, as for SAM2: the frames **Frames** takes, and at
  most 600 of them, an even share of each video's.
- Pictures are 640 pixels.
- Each frame is also used four more times with random augmentations: rotation of up to
  15 degrees, flip, brightness and contrast, noise, blur and gamma (`augment` in
  [`detector_math.py`](../infrastructure/sam2-service/detector_math.py)).

### How long it trains and how it is scored

When at least 5 frames have objects, 15% of the frames (about one in seven) form a validation set.
The detector is not trained on them and is scored on them after each epoch:

- **mAP50** measures how well it finds the objects, from 0 to 1.
- **mAP50-95** measures how closely its boxes fit them.

Training runs up to 100 epochs and stops after 50 epochs without improvement. The best epoch
is kept.

With fewer than 5 frames that have objects, there is no validation set. The detector trains for
30 epochs and the last epoch is kept.

On one short test video, 30 drawn boxes trained a Small detector in four minutes, from the editor.

### One training at a time

The AI service trains one model at a time, SAM2 or YOLOX. A training waits to start, and pauses
between batches, while someone uses AI in the editor, as a SAM2 training does
([16](16-fine-tuning.md)).

While a training runs, **Training now** shows above the training form, in the editor and on
the Models page, whoever started it (`GET /api/ai/training/current`). Managers of its workspace,
and superusers, see what it is, who started it, its progress, the time left, and the two Stop
buttons. Anyone else sees only that a training is running, and since when. The page polls the
progress every 5 seconds.

### Stopping a training

There are two buttons:

- **Stop and keep the best so far** ends the training and saves the epoch that scored best on the
  validation set. The model is scored and recorded as if training had ended normally. The
  progress line says which epoch that is.
- **Stop without saving** asks first, then keeps nothing.

**Stop and keep the best so far** works only while the model is training and after the first
epoch has ended. Before that, or while the training is getting ready or scoring, the page says
why: "Wait until the first epoch ends, or use Stop." or "This works only while the model is
training." The buttons stay enabled. The AI service reads the stop request at the next batch.

### Reading the result

When training ends, the view describes the score on the validation set, for example:

> Tested on 12 frames kept aside. At confidence 0.5 it found 95% of the objects, and 98% of its
> boxes were right. mAP50 0.97, mAP50-95 0.81 (1.00 is perfect).

The share of objects found (recall) is measured at confidence 0.5, the mAP over every confidence
threshold. A detector may place all its boxes correctly but score them under 0.5. The view then
says it found none of the objects at 0.5, and suggests a lower confidence in Detect.

### Training curves

While the detector trains, and after it ends, the view draws curves epoch by epoch
([`TrainingCurves`](../frontend/src/components/finetune/TrainingCurves.tsx), from
[`lib/trainingCurves.ts`](../frontend/src/lib/trainingCurves.ts)):

- in blue, the training loss,
- in orange, the validation mAP50-95, the score that mostly decides which epoch is kept.

A line marks the epoch kept, or the best so far. A sentence says how the training stops.

The AI service adds each epoch to the job (`history`, with `patience`, `epochs` and
`best_epoch`). The curves update with each progress poll.

### Saved detectors

Detectors are listed in the **Models** window of the Models page, under each label they find.
Each one shows its labels, size and
scores, and its description if it has one.

A manager can:

- edit a detector's description,
- download a detector, as a ZIP with its weights and a training report,
- delete a detector, after entering their password,
- upload a YOLOX detector trained elsewhere: open **Upload**, then match its classes to labels.
  See [16-fine-tuning.md](16-fine-tuning.md),
- choose the detector Detect uses for each shape label, under **In use** (**Detect (YOLOX)**),
  from the detectors that find the label. A label starts with none.

## Detecting

1. In Shapes mode, press **Detect** in the left toolbar, below Track.
2. Fill in the panel beside the video (fields below).
3. Press the button. It says how many frames the run will look at, for example **Detect on 1,200
   frames**.

Your unsaved work is saved first.

| Field | What to choose |
|---|---|
| **Detectors** | When labels have a detector chosen under **In use**, the panel lists them under **Detector for each label**, and each of these labels is found only by its own detector. **Choose detectors** shows the list of detectors instead. Tick one or more. The first is ticked when the panel opens. **All detectors** ticks every one. One run uses all the ticked detectors on the same frames. |
| **Label** | **All labels** that the ticked detectors find, or one of them. With a detector for each label, the labels that have one. With one label chosen, only the detectors that find it run. When two ticked detectors find the same label, each adds its own boxes. Nothing a detector finds is filtered out. |
| **Frames**, **From** and **To** | The stretch to look at. Leave both empty (**All frames**) for the whole sample. In a sample of clips, only the clips' frames are looked at. In a sample of chosen frames (Sampled or Reduce fps), only its own frames are looked at. |
| **How often** | Every frame, or every 2nd, 3rd, 5th or 10th frame. This field is not shown on a sample of chosen frames, where every one of its frames is looked at. |
| **Confidence** | Boxes that score less are left out. From 0.05 to 1, 0.7 to begin with ("Higher means fewer, surer boxes."). |

### During the run

The run takes place on the server. You can close the page ("Detection started. You can close this
page.").

The bar at the top of the editor shows **Detection (YOLOX)** beside the GPU figures, as for Track
and Propagate. It then says "Waiting: starting shortly" or, for example, "Your detection 45%,
about 3 minutes left". Superusers also see the machine's memory.

### The boxes found

The boxes are yours. Each keeps the detector's score as its confidence. If the editor is open when
the run ends, the boxes appear at once. If you have unsaved work, they appear once it is saved.

**Running again.** A new run on the same frames replaces the boxes that earlier runs found there,
for the same labels. The rules:

- Boxes are replaced frame by frame as the run reaches them.
- Only the frames the new run looks at are changed. A run on every fifth frame leaves the earlier
  boxes on the four frames in between.
- A run stopped early leaves the earlier boxes on the frames it did not reach.
- The boxes you drew stay.
- A found box that you moved, reshaped or relabelled stays. It is yours from then on. Its source
  becomes `manual` and it loses the detector's score.

Every box the detector finds is added, even where you already have a box on that object. Nothing
it finds is filtered out. Delete the extra box yourself if you do not want two.

**Detect and Track.** A detected box counts as drawn for tracking, so a detector run on a few
frames (the first frame of each clip, or every second frame) can give Track its keyframes. After
Track, each such box is replaced by SAM2's outline of the object when the run stores its frame,
and every frame has an outline. See [11](11-tracking-and-clips.md).

### When a run stops by itself

A run continues only while the person who started it may still edit the sample. It stops, and
keeps the boxes found so far, when:

- their account is deactivated,
- they leave the organisation or the sample,
- the sample goes to review or is approved (for its annotators),
- all the labels it finds are deleted. If only some are deleted, their boxes are dropped and the
  run goes on,
- one of its detectors is deleted.

The sample's reviewers and managers can stop anyone's run on the sample.

### Annotation limit

A person may have up to 200,000 annotations on a sample. A run that would go past this limit stops
after the last frame whose boxes all fit, and keeps what it found. To find fewer
boxes, raise the confidence or detect on fewer frames.

The editor saves only what changed, so a large layer does not slow down a save. With 100,000
boxes, the editor opens in about six seconds and steps one frame in about 65 ms.

### Measured examples

- On a short test video with two objects, a run looked at 52 frames a second. On frames the
  detector had never seen, it found one object on 99% of the frames and the other on all of
  them. Its boxes matched the true boxes at 0.97 IoU.
- A detector trained from the editor on 30 drawn boxes found the first object on all of 300
  frames it had not seen, at 0.96 IoU.
- In a browser check, a Small detector trained in the editor on 16 frames of a moving square
  found it on all 90 frames, one box each, at 0.96 IoU. On a Sampled, a Reduce fps and a clips
  sample, the run looked only at each sample's own frames.

## YOLOX and its licence

The most used YOLO, Ultralytics, is under the AGPL licence, which obliges anyone who offers the
platform to others over a network to publish its source. Annotate HQ uses YOLOX by Megvii instead,
under Apache 2.0. YOLOX is a YOLO of the same family and sizes. Detectors trained with Ultralytics
cannot be loaded here.

## How it works

### Training (AI service)

[`detector.py`](../infrastructure/sam2-service/detector.py) trains in a thread of the AI service.
It takes the service's one training slot (`TRAINING_SLOT` in
[`jobs.py`](../infrastructure/sam2-service/jobs.py)), which SAM2 fine-tuning shares, so only one
training runs at a time.

- **Network.** The network is copied from YOLOX 0.3.0 into
  [`yolox_vendor/`](../infrastructure/sam2-service/yolox_vendor/), with its licence and a notice
  of the one file changed. It is copied because the published package needs a compiler to install.
- **Starting weights.** Training starts from Megvii's COCO weights, all but the class scores. The
  weights are downloaded once and checked against their SHA-256
  ([`checkpoints.py`](../infrastructure/sam2-service/checkpoints.py)).
- **Optimiser.** AdamW, learning rate 0.001, three warm-up epochs, batch size 8. Mixed precision
  on a GPU.
- **Boxes, augmentations and scoring** are in
  [`detector_math.py`](../infrastructure/sam2-service/detector_math.py). When a picture is
  rotated, the outline's points are rotated with it, so the box fits the rotated object.
- **Best epoch.** The epoch kept is chosen by Ultralytics' fitness, 0.1 x mAP50 + 0.9 x mAP50-95.
  With mAP50 alone, the first epoch was kept on a clear video, because it already scored 1.
- **Storage.** Models are stored beside the SAM2 ones, in `detectors/` under the fine-tuned
  volume, as `<id>.pth` and `<id>.json`.

Both kinds of training are jobs in one registry
([`jobs.py`](../infrastructure/sam2-service/jobs.py)):

- `cancel` (Stop without saving) and `finish` (Stop and keep the best so far) set a flag. The
  training loop reads it at the next batch.
- `why_not_finish` gives the reason when keeping the best epoch is not possible yet.

The routes are in [`routes_detector.py`](../infrastructure/sam2-service/routes_detector.py).

`POST /detector/detect` takes up to 64 pictures and returns each picture's boxes as (x1, y1, x2,
y2, score, class). It keeps boxes that overlap less than 0.7, and at most 300 per picture.

### Gateway and runs (backend)

[`routes/detection.py`](../backend/src/routes/detection.py) has two groups of routes:

| Routes | What they do |
|---|---|
| `/api/ai/detector/*` (start, status, cancel, finish, models, upload, description, delete, download, choice) | Pass training and model management through to the AI service, for managers. Anyone in the workspace can list the detectors, without who trained them, and read the detector chosen for each label. |
| `/api/detection/runs` | Start a run. |
| `/api/detection/runs/{id}/stop` | Stop a run. |
| `/api/detection/samples/{id}` | The caller's latest run on a sample. |

Starting a run needs a role on the sample. An annotator cannot start one on a sample under review,
and nobody can start one on an approved sample (`assert_may_track` in
[`dependencies.py`](../backend/src/dependencies.py)).

A run is a row of `detection_runs` ([`models/detection.py`](../backend/src/models/detection.py)).
Its rules are in [`detection_service.py`](../backend/src/services/detection_service.py)
(`why_it_cannot_go_on`, `found_by`). What the three kinds of run share (stopping, the latest run on
a sample, the caller's runs) is in [`services/runs.py`](../backend/src/services/runs.py).

[`workers/detector.py`](../backend/src/workers/detector.py) runs in the tracker's process, beside
the tracking loop. Each pass:

1. Takes the run that has waited longest, person by person, as for Track.
2. Reads its next 32 frames from the video stream. Frames up to 30 apart are read as one stretch
   of the video. Frames farther apart are read with a seek each.
3. Asks the AI service for their boxes, once per detector of the run. The frames are read only
   once.
4. Checks that the person who started the run may still write on the sample.
5. Writes the boxes, and how far the run has got, in one transaction under the sample's lock.

After a restart, the run resumes from there. If a detector is deleted, the run ends. If the AI
service is down, the run waits. When a workspace is deleted, its detectors are deleted with its
SAM2 models.

### Incremental saves

The editor keeps each row as the server last had it (`saved` in the save ledger,
[`lib/saveLedger.ts`](../frontend/src/lib/saveLedger.ts)). The editor page's save hook,
[`useAnnotationSave.ts`](../frontend/src/pages/editor/hooks/useAnnotationSave.ts), keeps that copy
up to date.

A save sends only the rows that differ from it
([`lib/saveChanges.ts`](../frontend/src/lib/saveChanges.ts)). It names the rows gone from the layer
in `known_ids`, with `changes_only`. The server then reads only those rows. See
[06](06-core-information-flows.md#edit--save).
