# 16. Fine-tuning SAM2

SAM2 is the model behind AI Segment, Propagate and Track. The base model outlines most objects
well. Fine-tuning on the shapes drawn in a workspace can improve it on that workspace's objects.

A fine-tuned model is a light copy of SAM2, trained on the outlines of one label. Once you pair it
with its label, AI Segment, Propagate and Track use it for that label instead of the base model.

The same pages also train YOLOX detectors, which find objects as boxes. See
[13-object-detection.md](13-object-detection.md). On a CT scan, the pages refer to slices, and the
pictures are drawn from the scan with its window. See [14-ct-scans.md](14-ct-scans.md).

## Permissions

In this guide, managers are the organisation's owners, admins and managers. A superuser passes
every check.

| Action | Who |
|---|---|
| Train, stop a training, see what it would learn from | Managers |
| List the workspace's models | Every member. People other than managers see fewer details |
| Use a paired model (AI Segment, Propagate, Track) | Every member of the workspace |
| Pair a model with its label, or unpair it | Managers |
| Edit a model's description | Managers |
| Download a model | Managers |
| Delete a model | Managers, after entering their own password |
| Upload a model | Managers |
| Change the workspace's base model | Managers |
| See who is training and stop it (**Training now**) | Managers of that training's workspace. Anyone else sees only that a training is going |

## Training on the Models page

Training is on the workspace's Models page, across samples. The editor has no training view.

### Train a model

1. Open the workspace's **Models** page from the sidebar. Every member sees its **In use** and
   **Models** windows.
2. Open **Train**. Only managers see it and **Upload**.
3. Fill in the form (see [The form](#the-form)).
4. In **Samples to train on**, choose the samples. The list has every sample with examples of the
   label in the chosen layer, all ticked to begin with. Use **All** and **None** to tick or untick
   them all.
5. Start the training.

Each row in **Samples to train on** shows "dataset / sample", where its shapes come from, and how
many examples it has. An amber note shows when some are left out, for example: "Its final set was
built before later changes to the annotators' work."

**The test video.** When the chosen samples come from two or more videos, one video is kept aside
for testing. It is the smallest video whose most frequent object appears on at least 3 frames. It
is kept aside only if the other videos still have at least 2 examples. Its most frequent object,
on up to its first 24 frames, is the test clip. The finished model is compared with base SAM2 on
this clip. Example of the text:

> Trains one hiera_large model on Grasper annotations from the 6 selected samples: 410 examples to
> train on, while Case 9 (31 examples) is kept aside to test the finished model against base
> SAM2. Each video loads in the browser to capture frames, so keep this tab open.

With one video, nothing is kept aside.

### How the frames are captured

The frames are captured in the browser, from the 720p stream. That stream is the annotation
space. The frames are captured as JPEG pictures, at most 1,024 pixels on their longest side.

- The Models page loads each video in a hidden player and says, for example, "Capturing
  "Cholec80" (video 2 of 3 to train on; "Case 9" is kept aside for the test)…". Each video plays
  for a moment, muted, once it has loaded: Chrome loads a video in a page that is out of sight
  (another tab in front, the window minimized or covered) only once the page has played one. So
  the capture goes on in another tab or window. A video has 30 seconds to start loading, counted
  only while the page is on screen.
- On a CT scan, the slices are drawn from the scan's voxels instead, with the window last used on
  that scan.

## The form

| Field | Choices |
|---|---|
| **What to train** | **SAM2 (outlines, for AI Segment)** or **YOLOX (finds objects as boxes)**. Shown while nothing is training |
| **Label** | One shape label per SAM2 model |
| **Train on** | Which layer of annotations the model learns from (see below) |
| **Whose annotations** | Shown with **One person’s annotations**. Choose the person. Each person is listed with their number of shapes. The person with the most shapes is chosen to begin with |
| **Model size** | **Large (the heavy model, needs a GPU)**, **Small (faster to train)**, and **MedSAM2 (medical images, research only)** where it is offered (see below) |
| **Frames** | **Every frame with shapes** (the default), **One in N** (one in N of each video's frames with shapes, from the first) or **N at random** (N of all the frames with shapes, the same ones each time for the same samples). N is typed in the box next to it. The line under it says how many frames that takes, for example "41 of the 410 frames with shapes." On the Models page, the test video is chosen first and keeps all its frames; the choice applies to the videos left to train on. The limit of 500 examples applies after it. The same field is in the detector form ([13](13-object-detection.md)), where the limit of 600 frames applies after it, and in Export for training ([17](17-training-export.md)) |
| **Model name** | A name is suggested: label, dataset, sample, who trains it and when. For example: "Suction tool · Cholec80 · Case 4 · *your name* · *date and time*". Press Tab (or the right arrow) to put the suggestion in the field and edit it. If you leave the field empty, the suggestion is used. At most 100 characters |

### Train on

The first choice is the default.

| Choice | What it takes from each sample |
|---|---|
| **Final set, else one computed by the workspace’s rule, else yours** | Its final set if it has one. If not, the final set its rule would build from its annotators' shapes: the workspace's rule (majority, intersection or union), unless the sample has its own. With one annotator, that annotator's shapes as drawn. If nobody annotated it, your own shapes |
| **Final set only** | Only samples that have a final set |
| **Every annotator’s shapes** | Each annotator's shapes. A reviewer's correction replaces what it corrects, and rejected shapes are left out |
| **Your own annotations** | Only the shapes you drew |
| **One person’s annotations** | Only the shapes one person drew |

The Models page can train on any layer.

### Model size

| Size | Training | Saved model |
|---|---|---|
| **Large** | The same model AI Segment uses by default. Trains several times slower than Small | About 900 MB |
| **Small** | "Trains in minutes on a GPU, an hour or more without one." | About 180 MB |
| **MedSAM2** | A small SAM2 retrained on CT, MRI and ultrasound | About 160 MB |

Without a GPU, Large is not offered. Small is, and so is MedSAM2 where it is turned on.

MedSAM2's licence allows research and education only, not customer work. It is offered only in a
CT scans workspace, and only when the AI service is started with `SAM2_RESEARCH_MODELS` on. It is
off by default.

### Base model

The workspace's **Base model**, SAM2 Large, SAM2 Small or SurgiSAM2, is the built-in model for all
labels on the Models page. It is used for AI Segment and propagation when a label has no model of
its own. "(default)" marks what a new workspace gets on this
machine. A trained model is compared with this base model.

## Training

### How the AI service trains

- It trains the mask decoder and the prompt encoder.
- It prompts each example with one random point inside its mask.
- It uses AdamW, learning rate 1e-5, and batches of 4.
- With at least 5 examples, 15% of them (at least one) form a validation set, scored after each
  epoch. Training stops after 5 epochs without improvement on it, or at epoch 40. The epoch with
  the best validation IoU is kept.
- With fewer than 5 examples, there is no validation set. It trains 15 epochs and keeps the epoch
  that scored best on the training examples.

### Following the progress

The view shows the stages, for example:

1. "Capturing frames… (12/240)"
2. "Uploading & starting training…"
3. "Training on 410 examples, 61 kept aside to check it, up to 40 epochs (stops when the score on
   them stops improving)…"
4. "Comparing against base SAM2…"

Below the stage are a progress bar and a line such as "about 12 minutes left, less if it stops
early · step 300/4000 · loss 0.183 · IoU 0.842 · best 0.861". The browser estimates the time
left from the rate of progress (see Time left in [11](11-tracking-and-clips.md)).

The curves show the loss and the IoU, epoch by epoch: in blue for the training set, and in orange
for the validation set. A line marks the epoch kept, with a sentence such as "Best so far:
epoch 7. It stops after 5 epochs without gain on the frames kept aside, or at epoch 40."

### One training at a time

The AI service trains one model at a time, SAM2 or YOLOX. A second start is refused, for example:
"The AI service is already training a model, and it trains one at a time (SAM2 or YOLOX). It
started 12 minutes ago. Try again when it has finished."

While a training runs, **Training now** shows above the form on the Models page, whoever started
it.

- A manager of its workspace sees "Training now: *name* (a SAM2 model), started by *person* 12
  minutes ago", its percent, epoch and best epoch so far, and the two Stop buttons.
- Anyone else reads "The AI service is training a model for someone else (started 12 minutes
  ago). It trains one at a time: start yours when it ends."

### People using AI go first

A training uses the same GPU as AI Segment, Propagate, Track and Detect. The people using those
tools go first:

- **Start** while one of them has been used in the last 3 minutes: the training waits. Training
  now says "Waiting: AI is in use in the editor. Training starts after 3 minutes without AI use."
- One of them is used during a training: the training pauses after the batch under way. Training
  now says "Paused: AI is in use in the editor. Training goes on after 3 minutes without AI use."

A training therefore takes longer on a busy day. The time left is not shown during a pause, and
is measured afresh once the training goes on. Stop and Stop without saving work during a wait.

How it works: the AI service notes the time of every request of AI Segment, Propagate, Track and
Detect (`editor_use.py`; Track and Detect runs come from the backend's workers through the same
routes). A training checks it before it starts and before every batch (`jobs.wait_for_people`). A
waiting or paused training keeps the training slot, so a second start is still refused. The job
has `waiting` ("start" or "pause") and `pauses`, which the backend's `/api/ai/training/current`
passes on. `SAM2_TRAINING_IDLE_SECONDS` (default 180) sets the 3 minutes.

### Stopping

- **Stop and keep the best so far** ends the training and saves the best epoch so far. The model
  is compared and recorded as if training had ended normally. This works only while the model
  trains and after the first epoch has ended.
- **Stop without saving** asks first ("Nothing is saved from this training. To keep what it has
  learned so far, use Stop and keep the best so far."), then keeps nothing.

Jobs are kept in the AI service's memory. A finished job can be read for an hour. After a restart
of the service, a training in progress is lost.

## The result

When training ends, the model is compared with the workspace's base SAM2 on the same frames, with
the same prompt: a point at the middle of each mask.

- When a test clip is kept aside, Propagate is tested on it. It is started on the clip's first
  frame and scored on the rest.
- With one video, no clip is kept aside. The validation examples are used, prompted one by one.

A model **beats base** when it gains at least 0.01 IoU on average and does better on at least half
the frames. The result is given in words, for example "Fine-tuned model beats base SAM2 on
propagation: 0.812 vs 0.700 IoU (+11.2 pts, wins 9/12 frames).". Other results start with "Mixed
result…", "Base SAM2 is better…" or "Too close to call…".

Each model then gets a badge:

| Badge | Meaning |
|---|---|
| **Beats base +11.2%** | It beats base SAM2. The figure is the gain in mean IoU |
| **Base is better** | Its mean IoU is at least 0.01 lower than base SAM2's |
| **Mixed vs base** | Its mean IoU is at least 0.01 higher, but it does better on fewer than half the frames |
| **No gain vs base** | The mean IoU is within 0.01 of base SAM2's |
| **Too few to tell** | It was tested on fewer than 5 frames |

With one video, 5 validation examples need about 34 examples in all, so a small training often
reads **Too few to tell**. With no validation set, there is no comparison.

## Using a model

A workspace has one SAM2 model for all its labels, plain SAM2 to begin with, and each shape label
can have a model of its own. A manager chooses them under **In use** on the Models page
(**AI Segment (SAM2)**): **Change** lists the models in groups: **Generalist** (the built-in
models **SAM2 Large**, **SAM2 Small** and **SurgiSAM2**, then the models with no label), then
**Trained on** each label, the label's own first. For a label, **Same as all labels** goes back to
the model for all labels.

Each label on a built-in model can have its own, for example SAM2 Small for a tool and SurgiSAM2
for the liver. The built-in model for all labels is the workspace's base model.

SurgiSAM2 (Kamtam et al., Scientific Reports 2025) is SAM2.1 Base+ trained on frames of five
public surgical datasets for anatomy: organs and tissues. It is weaker than plain SAM2 on
instruments. The AI service downloads its checkpoint (911 MB, from the authors' Figshare page) in
the background once the large model is ready, and checks it against its SHA-256. Until then,
AI Segment, Propagate and Track with SurgiSAM2 answer that the file is still being fetched. The
checkpoint carries no licence of its own, and some of the datasets it was trained on allow
non-commercial use only.

A model can also be paired with the label it was trained on, which makes it that label's own
model. Pairing another model unpairs the first.

In the **Models** window, the buttons are **Pair** and **Paired**.

Choosing or pairing a model that did not beat base, that was tested on too little, or that was not tested (one video with fewer than 5 examples: nothing is kept aside) asks first. Models whose
label was deleted are listed separately and cannot be paired.

Once a model is chosen, for everyone working in the workspace:

- **AI Segment** uses it for that label. The label shows a "tuned" badge.
- **Propagate** uses it. Before it starts, the panel says "Fine-tuned model: *name*". While it
  runs, it says "Using fine-tuned model *name*". If the model cannot be built, the AI service uses
  base SAM2 and the panel says "Using base SAM2, Large" (the label's size).
- **Track** uses it for that label, as the run's model line says. A run keeps the models and
  sizes it started with until it ends, Resume included. If a model is deleted during a run, its label goes
  back to the base model.

## Managing models

In the **Models** window, each model shows:

- its description, if it has one,
- its size,
- its IoU,
- the number of examples it trained on ("40 training examples"),
- who trained it and when, or "uploaded from *file*",
- which samples it learnt from.

**Edit description** (the pencil) changes the model's description, up to 500 characters. An
empty description is removed. The description is also shown in the lists to choose a model from
and in the editor.

**Download** gives a ZIP named after the model, with:

- `checkpoint.torch`, the weights,
- `training_report.json`, everything recorded about the training, epoch by epoch.

**Delete** asks for your password ("Delete "*name*"? This removes the trained checkpoint
permanently and cannot be undone."). Deleting a workspace deletes its models too.

**Upload a model** (the **Upload** window):

1. Choose **SAM2 (outlines, for AI Segment)** or **YOLOX (boxes, for Detect)**.
2. Choose the file: a checkpoint (.pt, .pth, .torch, .ckpt, .bin) or a model downloaded from
   Annotate HQ (.zip), up to 2 GB. Only its weights are read.
3. For SAM2:
   - Choose **Which SAM2** it is: SAM2.1 Large, Base+, Small or Tiny, or MedSAM2 where it is
     offered. **Found from the file**, the default, reads it from the weights. MedSAM2 has the
     weights of Tiny, so a file whose name contains "MedSAM" is taken as MedSAM2 where it is
     offered.
   - Choose its **Category**: **Generalist (any label)**, or the label it was trained on.
   - Choose whether to use it at once. For a label, **Use it for *label* in AI Segment** is ticked
     to begin with. For a generalist, **Use it for all labels in AI Segment** is not.
4. For YOLOX, match the classes found in the file to labels before the model is kept.
5. Add a **Description (optional)** if you want. A model downloaded from Annotate HQ keeps its
   own description unless you type another.

The upload is refused in these cases:

- The weights do not fit the chosen SAM2 model exactly. The message says which model they look
  like.
- The file contains more than weights. Loading it could run code.

An uploaded model has no IoU and no verdict.

## How it works

| Part | Where |
|---|---|
| The Models page | [`ModelsPage.tsx`](../frontend/src/pages/dashboard/ModelsPage.tsx), [`ShapeModels.tsx`](../frontend/src/components/dashboard/ShapeModels.tsx), [`ModelsInUse.tsx`](../frontend/src/components/finetune/ModelsInUse.tsx), [`TrainModelPanel.tsx`](../frontend/src/components/finetune/TrainModelPanel.tsx), [`WorkspaceSam2Fields.tsx`](../frontend/src/components/dashboard/WorkspaceSam2Fields.tsx), [`useWorkspaceSam2Form.ts`](../frontend/src/hooks/useWorkspaceSam2Form.ts), [`useWorkspaceFinetune.ts`](../frontend/src/hooks/useWorkspaceFinetune.ts) |
| Shared parts | [`components/finetune/`](../frontend/src/components/finetune/) (Training now, Stop buttons, curves, name field, upload window), [`useTrainingRun.ts`](../frontend/src/hooks/useTrainingRun.ts) (one hook for SAM2 and YOLOX runs), [`lib/finetuneCapture.ts`](../frontend/src/lib/finetuneCapture.ts) and [`lib/playerCapture.ts`](../frontend/src/lib/playerCapture.ts) (capture), [`lib/finetuneVerdict.ts`](../frontend/src/lib/finetuneVerdict.ts) (badges), [`lib/trainingSource.ts`](../frontend/src/lib/trainingSource.ts) (Train on) |
| API calls | [`api/aiFinetune.ts`](../frontend/src/api/aiFinetune.ts), [`api/aiTraining.ts`](../frontend/src/api/aiTraining.ts), [`api/modelUpload.ts`](../frontend/src/api/modelUpload.ts) |
| Backend | [`routes/ai.py`](../backend/src/routes/ai.py) (`/api/ai/finetune/*`, `/api/ai/training/current`), [`services/training_service.py`](../backend/src/services/training_service.py) (what each sample gives for each Train on choice, `GET /api/ai/finetune/examples`), [`services/sam2_gateway.py`](../backend/src/services/sam2_gateway.py) (the calls to the AI service) |
| AI service | [`finetune.py`](../infrastructure/sam2-service/finetune.py) (training, uploads, fine-tuned predictors), [`finetune_eval.py`](../infrastructure/sam2-service/finetune_eval.py) (the comparison and its verdict), [`routes_finetune.py`](../infrastructure/sam2-service/routes_finetune.py), [`jobs.py`](../infrastructure/sam2-service/jobs.py) (the job registry and the one training slot), [`model_store.py`](../infrastructure/sam2-service/model_store.py), [`model_files.py`](../infrastructure/sam2-service/model_files.py) (reading uploaded weights) |

**Storage.** Models are stored on the `sam2-finetuned` volume, in `SAM2_FINETUNE_DIR`
(`/app/finetuned`). A SAM2 model is stored as `<id>.torch` and `<id>.json`, and a detector in
`detectors/`. Models are the one thing that cannot be rebuilt from the uploads, so
`backup-media.sh` saves them (see [08-deployment.md](08-deployment.md)).

**Limits.**

| Limit | Value |
|---|---|
| Examples sent from the browser | 500 (the backend accepts up to 600) |
| Size of the training request | 256 MB, sent in one request |
| Model name | 100 characters (200 for an upload) |
| Upload size | 2 GB, checked by nginx, the backend and the AI service |
| Fine-tuned predictors kept loaded | 3 for images and 3 for video |

**AI service settings:**

| Setting | Default | What it does |
|---|---|---|
| `SAM2_FINETUNE_DIR` | `/app/finetuned` | Where models are stored |
| `SAM2_CHECKPOINT_DIR` | `/app/checkpoints` | Where the base checkpoints are |
| `SAM2_RESEARCH_MODELS` | off | Offer MedSAM2. Keep it off for customer work |
