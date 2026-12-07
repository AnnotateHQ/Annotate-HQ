# 17. Export for training

**Export for training** turns a workspace's shapes into a ZIP file you can train a model on: the
frames with shapes, as JPEG pictures, with their labels as text files and in the COCO format.

Terms used on this page:

- **Text labels**: one small text file per picture, a line per object (its class number, then
  its box or outline as fractions of the picture's size).
- **COCO format**: one JSON file for all the pictures, with each object's box and outline in
  pixels. Read by most detection libraries (Detectron2, MMDetection, torchvision).
- **Training set**: the pictures the model learns from.
- **Validation set**: pictures kept out of training, to test the model on what it has not seen.
  Here the split is by whole video, because frames of one video look alike and testing on frames
  of a training video would overstate the model's accuracy.

It is on the workspace's **Models** page, in the **Export for training** tab. Owners, admins and
managers see the tab, as they do the **Train** and **Upload** windows.

## Making an export

1. Tick the labels to export. Only shape labels are listed, all ticked at first.
2. Choose **Annotations**: which layer each sample's shapes come from. The choices are the
   fine-tuning ones ([16](16-fine-tuning.md)): by default its final set if it has one, else the
   final set its rule would build, else your own shapes.
3. Choose the **Samples**. The list is the one the training forms show: each sample with shapes
   of the ticked labels in that layer, as "video / sample", with its number of frames with
   shapes. All are ticked at first; **All** and **None** tick or untick them all.
4. Choose **Frames**: every frame with shapes, **One in N** (one in N of each video's frames with
   shapes, from the first), or **N at random** (N of all the frames with shapes, the same ones each
   time for the same samples). The line under it says how many frames that takes.
5. Choose **Validation set**: none, or 10, 20 or 30% of the videos.
6. Choose **Text labels**: boxes, for detection, or outlines, for segmentation. The COCO files have
   both.
7. Click **Export**.

The tracking worker makes the export in the background. The list under the form shows its
progress ("Reading frames: 340 of 1,200"), then what is in it and its size, with **Download**.
**Stop** ends an export being made. The bin deletes an export and its file.

One export of a workspace is made at a time. An export takes at most 20,000 frames: the form says
when the frames chosen are more, and **Export** stays off. Samples left out, and why, are listed
under the export ("2 notes") and in its README.

On a CT scan, the pictures are its axial slices, drawn through the scan's own window, and the page,
the notes and the README speak of scans and slices.

## What is in the ZIP

```text
training-data-<date>/
  README.txt                         what is in it, the classes, how the files are written
  data.yaml                          the folders of the text labels and the class names
  images/train/<video>_<frame>.jpg
  images/val/...
  labels/train/<video>_<frame>.txt   text labels, one file per picture
  labels/val/...
  annotations/instances_train.json   COCO
  annotations/instances_val.json
```

- **Pictures.** Each picture is named after its video and its frame number, counted from 0. It is
  at the size the shapes were drawn on (720 pixels high for a video), so the coordinates need no
  conversion.
- **Text labels.** One line per object: `class x_centre y_centre width height` for boxes, or
  `class x1 y1 x2 y2 ...` for outlines, as fractions of the picture's width and height (0 to 1).
  An object drawn in several pieces has one line per piece.
- **COCO.** Each object has its box (`[x, y, width, height]`), its outlines (one list per piece)
  and its area, in pixels. `file_name` is the picture's path from the export's folder. The file has
  `info`, `licenses` (empty), `images`, `annotations` and `categories`, and only finite numbers.
- **Edges.** A shape drawn partly outside the picture is cut at the picture's edges: its outlines,
  box and area are what is inside, the same in both formats. A piece left with no area is dropped.
- **Classes.** In the order of the labels on the page: COCO category ids count from 1, the text
  labels' classes from 0. The README lists both with each label's name.
- **Area.** Where two pieces of one object overlap, the overlap is counted once.
- **Validation set.** The choice of validation videos depends only on the videos, so the same
  export made again has the same validation set. With one video, or with no validation set,
  `data.yaml` gives the training pictures as the validation set too.

Detectron2, MMDetection and torchvision read the COCO files. The text labels and `data.yaml` are
for libraries that read one text file per picture.

## How it works

| Part | Where |
|---|---|
| The page | [`TrainingExportPanel.tsx`](../frontend/src/components/dashboard/TrainingExportPanel.tsx), [`api/trainingExports.ts`](../frontend/src/api/trainingExports.ts) |
| The routes | [`routes/training_exports.py`](../backend/src/routes/training_exports.py): `POST /api/training-exports`, `GET /api/training-exports?workspace_id=`, `POST .../{id}/stop`, `POST .../{id}/link`, `GET .../{id}/file`, `GET .../{id}/download`, `DELETE .../{id}` |
| Making the file | [`services/training_export_service.py`](../backend/src/services/training_export_service.py), run by the tracking worker ([`workers/exporter.py`](../backend/src/workers/exporter.py)) |
| Reading the frames | `read_frames_at` in [`services/stream_frames.py`](../backend/src/services/stream_frames.py) |
| The table | `training_exports` ([`models/training_export.py`](../backend/src/models/training_export.py), migrations `a7c9e1b3d5f2` and `b4d8f2a6c3e1`) |
| The frame choice | [`lib/framePick.ts`](../frontend/src/lib/framePick.ts), [`FramePickField.tsx`](../frontend/src/components/finetune/FramePickField.tsx), shared with the training forms |

- **Which shapes.** For each label, the export asks `training_service.examples` for each sample's
  shapes from the chosen layer, as a fine-tune on the Models page does (any layer, the
  blind rule not applied, boxes included), keeping only the samples chosen. Where two samples of
  one video have shapes on the same frame, the picture is written once, with the first sample's
  shapes.
- **Frame choice.** One in N is counted among each video's frames with shapes, sorted. At random,
  the frames are drawn with a seed made from the list of frames with shapes, so the same samples
  give the same frames. The videos that are not ready are left out first.
- **Frames.** The frames are read from the stored stream with the same frame counting as
  tracking and detection: counted from the start of the segment that contains the first frame
  wanted, never by time. One ffmpeg call reads up to 60 frames within 1,500 frames of each other.
- **Progress.** The worker writes its progress after each group of frames, in a short
  transaction of its own, and stops there when the export was stopped or deleted. An export that
  has written nothing for 15 minutes (its worker restarted) is shown as failed.
- **Files.** The ZIP is written to `<uploads>/training-exports/<id>.zip.partial` and renamed when
  complete. Deleting the export deletes the file.
- **Download.** **Download** asks for a link (`POST .../link`) and opens it, so the browser saves
  the file itself, with its own progress, instead of keeping it in memory. The link names the
  person, works for two minutes, and is signed with the server's secret; the person must still be
  allowed to download when it is used. Clients that sign in with the header can use
  `GET .../download` instead.
