# 14. CT scans

Annotate HQ works with CT scans as well as video. A CT scans workspace takes DICOM and
NIfTI scans. The editor shows each scan slice by slice, with side views, windowing and
measurements. These features all work on a scan's slices:

- the shape tools,
- slice marks (events on slices),
- text,
- review, agreement and the final set,
- the AI tools.

The first part of this guide is for people who use the app. The last part, How it works, is for
people who read the code.

## Before you start

- **Browser.** Use Edge, Chrome or Safari. Firefox is not supported. In Firefox, a notice shows at
  the top of every page: "Firefox is not supported. Please use Edge, Chrome, or Safari."
- **A CT scans workspace.** A manager (an owner, admin or manager of the organisation) chooses
  what a workspace is for when they create it: **Video** or **CT scans** ("DICOM or NIfTI
  scans"). This cannot be changed once the workspace has a dataset.
- **TotalSegmentator** is optional. It is a separate service, `totalseg` in the compose file.
  Everything else works without it.

## Uploading a scan

A CT dataset contains one scan ("One CT scan per dataset").

1. Create the dataset. Only a manager can do this.
2. On the dataset's page, drop the scan file, or click to choose it.

| File | Read as |
|---|---|
| `.zip` | A zip of DICOM files. The files can have any names and folders. They are grouped by DICOM series. If the zip has no DICOM series, its largest NIfTI file is read. |
| `.dcm` | One DICOM file |
| `.nii`, `.nii.gz` | A NIfTI file. Of a 4D file, the first volume is read. |

Rules for the upload:

- Zip a folder of DICOM files before you upload it.
- The first bytes of the file are checked as it arrives. Any other kind of file is refused with
  "The file does not look like a DICOM zip, a .dcm file or a NIfTI file."
- Upload one file at a time. If you drop several, nothing is uploaded.
- The upload limit is set on the server: 20 GB by default (`ANNOTATEHQ_MAX_UPLOAD_GB`).

A scan is read only if it is within the limits below. Each limit has its own error message. The
size is checked from the file's header, before its voxels are read.

| Limit | Value |
|---|---|
| Files in a zip | 20,000 |
| Size of a zip once unzipped | 12 GB, and at most 100 times the zip's size (16 MB at least) |
| Series in a zip | 200 |
| Pixels per side | 2,048 |
| Slices | 4,000 |
| Voxels | 600,000,000 (half as many for a file of 8-byte values) |

### Several series in one zip

If a zip has more than one DICOM series, nothing is read yet. The dataset page says "This zip has N
series" and lists them. Each series shows its plane, number of images, slice thickness, size and
modality. The suggested series is the axial series with the most images, marked **Main axial**.

A manager chooses one of two buttons:

- **Use this series** reads the chosen series into this dataset.
- **One dataset per series (N)** reads the main series into this dataset. Each other series of
  more than one image gets a new dataset in the workspace, named after the series and read from
  the same upload. Series of one image, such as a scout, are left out. One zip makes at most 50
  datasets.

Reprocess later reads the same series again.

### What happens when a scan is read

The media worker (Celery) reads the scan with SimpleITK. It reorients the scan so that slice 1 is
the highest and each next slice is towards the feet, then stores it. While reading, it may:

- place unevenly spaced slices at their true positions and resample them to even slices,
- leave out slices at the same position as another slice,
- resample pixels that are not square,
- reformat a scan taken in sagittal or coronal slices into axial slices,
- set voxels with no value (NaN) to the lowest value. On a CT, that is air: -1024 HU, or the
  lowest value in the scan if it is lower,
- store a scan that is not in Hounsfield units shifted or scaled to fit, and keep its real values
  (see [Windowing and display](#windowing-and-display)).

Each of these changes is listed in an information note on the dataset page.

When reading fails:

- A file that can never be read has no Reprocess. Examples: not a
  scan, damaged, a colour picture, a skewed grid, over a limit.
- If reading stops because the worker was restarted, the page offers **Reset**, then
  **Reprocess**. You do not need to upload again.

Once a scan has annotations, another upload cannot replace it. Reprocess reads the same scan
again. A new scan goes in a new dataset.

After reading, the dataset page shows the number of slices, the size, the voxel size ("across,
front to back, between slices"), the modality and the description.

## Samples of a scan

A sample of a scan is one of:

- the **Whole scan**,
- a **Slice range**, with slices numbered from 1,
- **Sampled** slices, chosen at random or evenly spaced, as a percent of the slices.

Sampling at a target rate is not offered for a scan.

**Sample from slice marks** makes a sample from the stretches marked with one slice mark (see
Create clips in [11-tracking-and-clips.md](11-tracking-and-clips.md)).

## The slice viewer

Slices are numbered from 1, the highest first. The axial view shows:

- the slice number, for example "Slice 12 / 40",
- its position in mm,
- the spacing, or the thickness of a slab,
- the window, for example "W 400 · L 40",
- the orientation letters.

You can type a slice number in the player bar.

| Key or mouse | What it does |
|---|---|
| Q, ← / E, → | Previous / next slice |
| ↑ / ↓ | Previous slice (towards the head) / next slice (towards the feet) |
| Page Up / Page Down, C / V | Back / forward 10 slices |
| Home / End | First / last slice |
| A / D | On a sample of chosen slices, the previous / next of them. Otherwise, the previous / next annotation |
| Space | Play through the slices, 10 a second at normal speed |
| Wheel over the axial view | One slice per notch, down towards the feet. Ctrl+wheel zooms |
| F1 or ? | The list of keys. On a scan it has a **Views** section with these mouse actions |

### Side views

The coronal and sagittal views show two lines:

- a yellow line where the axial slice is,
- a blue line where the other side view is.

They also show shapes where the plane cuts them.

- With most tools, a click on a side view moves to that point and shows that axial slice.
- The wheel over a side view moves that view's own plane.
- A right-drag on a side view changes the window.

### Layouts

Choose a layout in the scan controls:

| Layout | What it shows |
|---|---|
| **Axial large** (the default) | The axial view, with the side views in the panel |
| **Three views** | The three views side by side, stacked when the window is narrow |
| **2 × 2** | Four squares. The fourth square has the controls |

You can fold the panel and make it wider or narrower. The browser remembers the layout, the
panel's width and folding, and the window of each scan.

## Windowing and display

On a CT, these window presets are offered:

| Preset | Level (HU) | Width (HU) |
|---|---|---|
| **Soft tissue** (the default) | 40 | 400 |
| **Liver** | 60 | 160 |
| **Mediastinum** | 50 | 350 |
| **Lung** | -600 | 1500 |
| **Bone** | 400 | 1800 |
| **Brain** | 40 | 80 |

You can also type **Centre** and **Width**, or right-drag with the Select tool. Dragging right
widens the window. Dragging down raises the centre.

A scan that is not in Hounsfield units has no presets and shows no HU. Its initial window spans
the 1st to the 99.9th percentile of its values. **Reset window** goes back to that window. A scan
stored scaled shows and accepts its real values.

**Invert** swaps dark and light.

**Thickness** shows a slab instead of one slice, as **MIP**, **MinIP** or **Average**. The target
thicknesses are 3, 5, 10 and 20 mm. Each is rounded to a whole, odd number of slices and labelled
with the resulting thickness. Duplicates are left out. On a scan of 3 mm slices, for example, the
list reads One slice, 9 mm, 21 mm.

**Opacity**, **Brightness** and **Contrast**, under Appearance in the right sidebar, change the
three views.

## Measuring

You can measure on any of the three views. On a side view, lengths, angles and areas use
the spacing across that view and the spacing between slices. Measurements are not annotations.
Each person's measurements are saved with their work (Save and autosave) and come back when the
sample is opened again. On a sample under review, an annotator's measurements are not saved.

| Tool | How to use it | Result |
|---|---|---|
| **Length** | Drag across a view, or Shift+drag with the Select tool | Length in mm |
| **Angle** | Click one end, then the corner, then the other end | Angle in degrees |
| **Ellipse** | Drag a box | Mean and spread of the values inside, lowest and highest value, and area (cm², or mm² under 100 mm²) |

Press Escape to turn the measuring tool off, as with the other tools. A measurement in progress
is dropped; the others stay.

The list under the controls names the slice of each measurement, or for one made on a side view
its plane ("Coronal row 120", "Sagittal column 256"). Click an entry to go to that slice or
plane. The × next to an entry removes it, and **Clear all** removes them all.

Reviewers, and managers who do not annotate the sample, also see everyone else's measurements, with
the author's name in the list. Hiding a layer in the Objects list hides its measurements. Only your
own can be removed.

The value of the voxel under the mouse (in HU on a CT) is shown at the bottom left of the view,
with its position.

**Volumes** gives each label's volume in mL and its number of slices. It counts the voxels whose
centre is inside the label's shapes. It counts only the layer you work on: your own shapes, or
the final set once you have built or taken it over, and on an approved sample. A reviewer sees no
volumes before that. A voxel
inside shapes of two labels (a tumour inside a liver outline, for example) counts for each label.
The 3D mask gives such a voxel to the shape drawn last. The Volumes list can therefore add up to
more than the mask. The 3D mask's `labels.json` gives the final set's volumes, counted the same
way.

## Drawing on a scan

Draw shapes on the axial slices with the usual tools. On a scan, two tools replace Rectangle and
Point, with the same keys.

**Paint (any view)**, key 2, and **Erase (any view)**, key 4:

1. Press the key, then the label number.
2. Set the **Brush** in the bar above the scan: 2, 5, 10 or 20 mm across, 5 to begin with. The bar
   says "Drag on any of the three views. Ctrl+Z: undo."
3. Drag on any view. A circle around the mouse shows the brush at its size. On a side view, one
   stroke can cross many axial slices.

- Paint adds to the selected object of that label, or starts a new object.
- Erase removes only from your own objects of that label.
- Each slice the stroke touches is outlined again. The whole stroke is one undo step.
- W turns Paint or Erase off, and on again with the same label.

**Polygon** also works on the side views:

1. Click the points. With Shift pressed, you draw freehand.
2. Close the outline on the first point, with a double-click, W or Enter.

The area becomes a new object on every axial slice it crosses, in one undo step.

**Changing an outline.** With the Select tool, click one of your outlines. A bar opens above the
scan:

- **Points**: a slider. At its right end, every point is kept; to the left, fewer. The outline
  with fewer points is shown over the original, which is drawn dashed. The bar gives the number
  of points left and how far, at most, the new outline is from the original. **Apply** keeps it,
  **Cancel** goes back. The bar can change this shape, the label's outlines on this slice, or the
  label's outlines on every slice, in one undo step.
- **Redraw part**: click a dot of the outline, click the new points, then click another dot of the
  outline. Shift+click on a dot does the same. Right-click removes the last point.
- **Cut in two**: picks the cut tool (Alt+J). Click two points across the shape.
- **Delete** (T or Delete).

An outline changed this way counts as drawn by hand: a later TotalSegmentator run does not replace
it. On a dense outline, fewer dots are drawn, so each can be grabbed. Zoom in to see them all. The
bar works the same on videos.

Other rules:

- A shape cannot have a hole. Erasing inside a shape, away from its edge, erases nothing, and the
  editor says "A shape cannot have a hole: erase from its edge."
- A person may have up to 200,000 annotations on a sample.
- The cut tool is named **Cut shape** on a scan.
- While your Track run is going, the shapes of the labels it tracks cannot be used. The label
  lists show a lock next to them, and the editor says "Your Track run is going: tracked labels are
  locked until it ends." Other labels, slice marks and text can be used, and TotalSegmentator for
  the other labels.

## Slice marks and text

On a scan, events are called **slice marks**, and they are made in the **Slice marks** mode.

- Press 1 to 9 (or 0 for the tenth label) to mark the slice with a label.
- Press `[` and `]` to mark a slice range, then choose its label.

**Delete across slices** removes the annotations of a label, or one object, over a slice range.
From is the slice on screen. The range shows as a red band on the timeline: a click sets To, and
dragging the thick line at From moves the slice on screen. Escape closes the panel. Propagate and
Track set their range the same way.

Text mode writes text on slices (see [12-text-on-frames.md](12-text-on-frames.md)).

## TotalSegmentator

TotalSegmentator finds organs, bones and vessels on every slice of a sample, and adds them to your
shapes.

1. Once the scan is ready, press **TotalSegmentator** in the left toolbar, after Detect.
2. Check the structures matched to each label. Each shape label of the workspace is matched by
   name to the structures TotalSegmentator knows. A paired organ matches both sides, "Lung"
   matches its five lobes, and common synonyms also match. For each label you can choose
   **Nothing**, the match, or any one structure. A structure can be chosen for one label only.
3. Optionally tick **Finer outlines (1.5 mm)**. It is much slower without a GPU. The default is
   the 3 mm model.
4. Press **Find N structures**. Your unsaved changes are saved first.

**Who can run it.** Anyone with a role on the sample: annotator, reviewer or manager. An annotator
cannot run it once the sample is in review or approved. Nobody can run it on an approved sample.
You can stop your own run. Reviewers and managers of the sample can stop anyone's run on it.

**Where it works.** On a CT in Hounsfield units, on a sample of consecutive slices (not Sampled).
Each person can have one run per sample.

**While it runs.** The run strip says, for example, "Your TotalSegmentator 45%, about 3 minutes
left". The time left appears once the run is 5% done and has run for 10 seconds. You can close the
page. TotalSegmentator processes one scan at a time. A second run waits its turn ("Waiting for
TotalSegmentator to finish another scan…").

**The result.** The outlines are written all at once at the end, for example "Added 412 outlines
in 95 s." They are your outlines, with `source` `segmented`, the structure's name in their
attributes, and one group per structure. Right-click an outline to delete its structure on this
slice, from this slice to the end, or on every slice. A run that is stopped or fails changes
nothing. If you run it again, the shapes it added previously for the same labels and that were
not modified are replaced.

Only TotalSegmentator's open "total" task is used (Apache-2.0, 117 structures). It runs on this
server and sends nothing elsewhere. Its usage reporting is turned off.

## AI tools on a scan

- **AI Segment** works on the axial view, on the slice as shown (window, invert and slab). A click
  on a side view says "AI Segment works on the axial view. It now shows the slice you clicked."
- **Propagate** and **Track** follow an object from slice to slice. Their messages refer to
  slices, for example "Track from slice 11 to 40". Track needs consecutive slices, so it is refused
  on a sample of chosen slices.
- **Detect** runs a YOLOX detector over the slices
  ([13-object-detection.md](13-object-detection.md)).
- **Fine-tuning** draws its training pictures from the scan, with the window last used on it
  ([16-fine-tuning.md](16-fine-tuning.md)).
- **MedSAM2** is a SAM2 retrained on medical images. It is offered only in a CT scans workspace,
  and only when the AI service is started with `SAM2_RESEARCH_MODELS` on. Its licence allows
  research and education only.

The runs on the server (Track, Detect) see the slices drawn with the window, without invert or
slab.

## Review, final set and exports

Review, issues, agreement and the final set work as for any sample. Statistics count slices. My
Assignments says "Whole scan" or "Slice range".

### The 3D mask

**Download the final set as a 3D mask (NIfTI)** is in the menu at the top right. It gives a ZIP
with:

- the final set as one NIfTI file on the scan's own grid. Each label has its own value, which is
  its COCO category id. 0 means no label,
- `labels.json`, with the values, each label's volume in mL (`volume_ml`) and number of slices,
  the grid and a note,
- `measurements.json`, with every measurement on the sample (see below).

Where shapes overlap, the voxel goes to the shape drawn last. Slice marks, points and texts are not
in the mask. If the slices were moved to even positions when the scan was read, the mask is on
that even grid.

Each entry of `measurements.json` has:

- `kind` (`length`, `angle` or `ellipse`) and `view` (`axial`, `coronal` or `sagittal`),
- `slice` for the axial view, `row` for a coronal view or `column` for a sagittal view, from 1,
- `points`, in voxels of that view, and `by`, the name of the person who made it,
- its figures: `length_mm`; `angle_deg`; or for an ellipse `area_mm2`, `mean`, `sd`, `min`, `max`
  (real values, `unit` HU on a CT) and `voxels`.

The points are on the grid the editor shows, given as `grid` in the file, which can differ from
the mask's grid.

The download is offered to the sample's reviewers, and to managers who do not annotate the sample.
The server builds one mask at a time. A second download waits its turn.

### COCO

**Download the final set only (COCO)** and **Download all layers + final set (COCO)** are offered
to the same people.

When the scan file's own slices are the axial slices, shapes are given on the file's grid:

- `frame_number` is the slice of the file (its third axis), counted from 0,
- x and y are voxels of that slice,
- `editor_slice` is the slice as the editor numbers it, from 1.

The pictures are named `<sample>_slice_011.jpg`. Slice marks are under `slice_marks`.

A scan taken in sagittal or coronal slices, or one whose grid is not known, is given on the slices
as the editor shows them instead. The file's `info.scan.coordinates` says which grid is used.

**Upload annotations (COCO)** reads either kind back onto the editor's slices. A file made for a
scan of another size or another number of slices is refused.

## What is not offered on a scan

- Rectangle and Point (Paint and Erase take their places)
- Streaming quality
- Sampling at a rate
- AI Segment on the side views
- Track and TotalSegmentator on a sample of chosen slices
- TotalSegmentator on a scan not in Hounsfield units
- Shapes with holes

## How it works

**Data model.** A workspace has a `kind`, `video` or `ct`. A dataset has a
`media_kind`, set from its file. Each axial slice is stored with `frame_number` k (from 0) and
shown as slice k+1. Annotations, samples, review, tracking and exports therefore need no code of
their own for scans. Shapes are in the same 720-pixel-high annotation space as everywhere else.

UI text is worded for the dataset's kind:

- on the server, `services/media_words.py` (`SCAN = Words("slice", "slices", ...)`),
- in the browser, `lib/frameNaming.ts`, `lib/eventWords.ts`, `lib/sampleTypes.ts` and
  `pages/editor/editorWords.ts`.

The end-to-end test `frontend/e2e/ct-scans.spec.ts` fails any CT page that uses the wrong words.

| Part | Where |
|---|---|
| Reading a scan | [`services/scan_service.py`](../backend/src/services/scan_service.py) (file kinds, limits, series, resampling, values, `write_volume`), `_process_scan` in [`services/video_pipeline.py`](../backend/src/services/video_pipeline.py) |
| Upload and series choice | [`routes/media.py`](../backend/src/routes/media.py) (`POST /api/media/{id}/scan/series`, `GET /api/media/{id}/scan/volume`), `SeriesChoice` in [`schemas/media.py`](../backend/src/schemas/media.py), [`SeriesChooser.tsx`](../frontend/src/components/dashboard/SeriesChooser.tsx) |
| The viewer | [`ScanViewer.tsx`](../frontend/src/components/editor/ScanViewer.tsx), [`ScanSidePanel.tsx`](../frontend/src/components/editor/ScanSidePanel.tsx) and its parts (`ScanControls`, `ScanWindowFields`, `ScanMeasureList`, `ScanVolumeList`, `ScanViewsGrid`, `ScanPlaneView`), [`stores/editor/scanStore.ts`](../frontend/src/stores/editor/scanStore.ts), [`lib/scanVolume.ts`](../frontend/src/lib/scanVolume.ts) (download, presets, slabs), [`lib/scanSeries.ts`](../frontend/src/lib/scanSeries.ts) (scaled values), [`lib/scanMeasure.ts`](../frontend/src/lib/scanMeasure.ts), [`lib/wheelStep.ts`](../frontend/src/lib/wheelStep.ts) |
| Paint, Erase, side-view polygons | [`BrushBar.tsx`](../frontend/src/components/editor/BrushBar.tsx), [`lib/scanCorrect.ts`](../frontend/src/lib/scanCorrect.ts), [`hooks/editor/scanCorrectAction.ts`](../frontend/src/hooks/editor/scanCorrectAction.ts) |
| AI on the slice | [`lib/scanPicture.ts`](../frontend/src/lib/scanPicture.ts) (the slice as a picture for AI Segment and Propagate); `window_to_8bit` in [`services/scan_service.py`](../backend/src/services/scan_service.py), used by [`services/stream_frames.py`](../backend/src/services/stream_frames.py) for the runs on the server |
| TotalSegmentator | [`SegmentPanel.tsx`](../frontend/src/components/editor/SegmentPanel.tsx), [`lib/segmentMatch.ts`](../frontend/src/lib/segmentMatch.ts), [`routes/segment.py`](../backend/src/routes/segment.py), [`services/segment_service.py`](../backend/src/services/segment_service.py), [`models/segment.py`](../backend/src/models/segment.py), [`workers/segmenter.py`](../backend/src/workers/segmenter.py) (in the tracker's process), the service in [`infrastructure/totalseg-service/`](../infrastructure/totalseg-service/) |
| Measurements | [`lib/scanMeasure.ts`](../frontend/src/lib/scanMeasure.ts) (the figures), [`lib/scanMeasureSync.ts`](../frontend/src/lib/scanMeasureSync.ts) and [`pages/editor/hooks/useScanMeasures.ts`](../frontend/src/pages/editor/hooks/useScanMeasures.ts) (loading, and saving with the work in `useAnnotationSave`), [`routes/scan_measures.py`](../backend/src/routes/scan_measures.py) (`GET /api/scan-measures`, `PUT /api/scan-measures/{sample_id}`), [`models/scan_measure.py`](../backend/src/models/scan_measure.py) |
| Exports | [`services/scan_export.py`](../backend/src/services/scan_export.py) (the 3D mask, the file's grid, volumes, measurements), [`services/export_service.py`](../backend/src/services/export_service.py) (COCO), `GET /api/exports/sample/{id}/nifti` in [`routes/exports.py`](../backend/src/routes/exports.py), [`lib/cocoImport.ts`](../frontend/src/lib/cocoImport.ts) |

**What is stored.** Each scan is written under the streams folder, in the dataset's own folder:

| File | Contents |
|---|---|
| `volume.i16.gz` | The voxels as 16-bit integers, for the browser |
| `volume.npy` | The voxels, for the workers |
| `scan.json` | The scan's description |
| `thumbnail.jpg` | The thumbnail |

The scan's description is also stored as `scan_meta` on the dataset. It has the size, spacing,
origin and direction, whether the scan is in Hounsfield units, the modality, the window and
presets, the grid of the uploaded file, the notes, and the scale of values stored scaled. The
browser downloads the volume once and draws every view from it.

**TotalSegmentator's service.**

- It reads the scans' voxels from the streams folder, read-only.
- It runs one scan at a time. A second request is told the service is busy.
- It keeps a finished result for an hour.
- Its image installs PyTorch for the CPU. To build it for a GPU server, use
  `--build-arg TORCH_INDEX=https://download.pytorch.org/whl/cu121`. The compose files give a GPU
  only to the SAM2 service. A GPU for TotalSegmentator has to be set up separately.
- Its models are downloaded once, on first use, into the `totalseg-models` volume.

| Setting | Default | What it does |
|---|---|---|
| `ANNOTATEHQ_TOTALSEG_SERVICE_URL` (backend) | `http://localhost:5002`. The compose file sets `http://totalseg:5000` | Where the backend finds the service |
| `TOTALSEG_DEVICE` | `auto` | `auto` uses a GPU when PyTorch sees one, else the CPU. `gpu` or `cpu` forces one |
| `TOTALSEG_THREADS` | 4 | Number of processes nnU-Net uses (passed as `nnUNet_def_n_proc`) |
| `TOTALSEG_SCANS_DIR` | `/app/hls` | Where the scans are read |
| `TOTALSEG_JOBS_DIR` | `totalseg-jobs` in the temporary folder | Where each run's files go |
| `TOTALSEG_HOME_DIR` | `/app/totalseg` (set in the image) | Where its models are kept |
| `ANNOTATEHQ_TOTALSEG_MEM_LIMIT` | `16g` | Memory limit of the container (production file) |
