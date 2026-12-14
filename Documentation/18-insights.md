# 18. Insights

**Insights** shows what a workspace's annotations say about its videos, in four tabs:

- **Workspace statistics**: the figures of **Organization statistics** for this workspace only,
  with its own statistics export, in the same two windows: **Current state** (where each sample
  is, what needs attention, each person's open work) and **Overview**.
- **Shape**: how many objects of each label were drawn and how large they are, when each object
  is drawn in each video, where on the image, and which objects are drawn together.
- **Event**: when each event happens in every video, event durations, transitions between
  events, and which objects appear during each event. With surgical phases as events and
  instruments as shapes, it gives the phase durations, the phase order and the instruments used
  in each phase.
- **Text**: how many texts each label has and how much of the time they cover, a search through
  every text, the most common texts, and where the texts are in each video.

The page opens on **Workspace statistics**. Each tab has its own address
(`/insights/shape`, `/insights/event`, `/insights/text`).

Open it from the sidebar: **Insights**, under the open workspace, below Labels and Models. Owners,
admins and managers see every tab. Other members see **Workspace statistics** only, with the
samples they annotate or review and their own time, as on Organization statistics. The other tabs
read final sets and every annotator's layer.

## Annotations used

Each sample is read from one layer:

- its final set, when it has one;
- else the work of its one annotator. A sample that one person drew on (a manager annotating alone,
  for example) counts as annotated by that person;
- else what its annotators agree on: their work combined by the sample's rule (the workspace's,
  unless the sample has its own), as its final set would be built, without storing anything.
  Counting each annotator's events would count every event several times.

The annotators are the people assigned to annotate the sample who have drawn on it, as for its
final set. When nobody is assigned, whoever drew on it is counted. **Create clips** reads the
same layer by default.

A sample too large to combine, or one left when the time for combining has run out, is left out.
**Samples not counted** at the bottom of the page lists these samples with the reason.

A sample of clips, and a video joined from clips, start with a copy of the annotations in their
clips. Each sample is read on its own, so an event that is in a sample, in a sample of its clips
and in a joined video is counted in each of the three. The dataset filter at the top limits the
page to one video.

## Event

| Part | What it shows |
|---|---|
| Tiles | The annotated samples (the samples read), their total time, their events, the objects drawn and the texts |
| Timelines | One row per sample, with its events as coloured stretches. **Time** draws every video on one time scale; **Normalized** stretches each to the full width. Hover over a stretch for its event, its duration and where it is; click it to open the editor on its first frame |
| Event durations | One row per event label: a dot for each occurrence, the median as a dark line, and the median, shortest, longest and count beside it. Click a dot to open that event in the editor |
| Transitions | How many times each event (row) was followed by another (column), counting each change once. Darker cells mean higher counts |
| Objects per event | For each event, the share of its frames with shapes on which each object was drawn |

Two buttons download the numbers as CSV: **Events (CSV)**, one row per event occurrence (video,
sample, event, first and last frame, seconds, layer), and **Objects by event (CSV)**.

- **Durations** are the event's frames, first and last included, at the video's frame rate.
  Under 10 seconds they are given to a tenth of a second (a hundredth under 0.1 s).
- On a sample of **kept frames** (a reduced frame rate, or random or evenly spaced frames of a
  video), Events mode tags each kept frame on its own. Each kept frame stands for the video up to
  the next kept frame, and the tags of one label on kept frames one after the other are one
  event. At 1 fps, 200 tagged frames in a row are one event of 200 seconds; on every 10th frame
  of a 25 fps video, frames 30, 40 and 50 tagged are one event from 30 to 59, 1.2 seconds.
- The tags of one label that touch or overlap are one event (on a CT scan, one slice mark). A
  frame, or a slice, without the tag between two tags ends the event: tags on frames 60 to 79 and
  300 to 319 are two events.
- **Objects per event** are counted among the frames inside the event that have at least one
  shape, so a video annotated at one frame per second is measured on those annotated frames only.
  An event with no frames with shapes is not in this table.
- **Overlapping events** of one label count a frame once.

## Shape

| Part | What it shows |
|---|---|
| Objects per label | For each shape label: its objects, the frames and samples it is on, the most objects of it on one frame, its median size (as a share of the image, with the 10th and 90th percentiles), and how many objects are under 32 x 32 pixels |
| Object timelines | One sample at a time (the arrows and the list change it): a row per object label, with the stretches of frames it is drawn on, under a row of the sample's events. Click a stretch to open the editor on it |
| Object positions | For each label, a heatmap of the image: how often each part is covered by the box around its objects, as a share of its objects. Darker means more often |
| Co-occurrence | When the row's object is drawn, the share of those frames on which the column's object is drawn too |

Two buttons download **Objects (CSV)**, one row per label, and **Object stretches (CSV)**, one row
per stretch (video, sample, object, first and last frame, seconds, layer).

- **A stretch** joins the frames with shapes on which the label is drawn one after the other. It
  ends on a frame with shapes that does not have the label, or at a gap of more than twice the
  usual spacing between frames with shapes, since nothing is known about the frames in the gap.
  In a sample of clips, and in a video joined from clips, it ends with its clip, as an event does.
- **Sizes** are outline areas for polygons and masks, box areas for boxes. Points and lines have
  none. Objects under 32 x 32 pixels are the "small" objects of COCO.
- **Object positions** are counted on a grid of 32 columns. The number of rows follows the aspect
  ratio of the workspace's most common image size.

## Text

| Part | What it shows |
|---|---|
| Texts per label | For each text label (Free text included): its texts, the samples they are in, the time they cover (a frame inside several texts counted once) and its share of the samples' time |
| Search | Every text that contains all the words typed (case-insensitive), with the words highlighted. Click one to open the editor on it. A label noted without words is counted above but not listed here |
| Most common texts | The texts written most often, ignoring case. Click one to search for it |
| Text timelines | One row per sample, with its texts as coloured stretches, as for events |

**Texts (CSV)** downloads one row per text (video, sample, label, first and last frame, the text,
layer). The page is sent at most 10,000 texts.

On a **CT scan**, the page speaks of scans, slice marks and slices, and lengths are numbers of
slices.

## Opening the editor at a frame

The editor opens on the frame given by `?frame=` in its address (`/editor/<sample>?frame=558`)
when that frame is in the sample, and in the mode given by `?mode=` (`shapes`, `events` or
`text`): Insights opens an event in Events mode, an object in Shapes mode and a text in Text mode.
Otherwise it opens where the person last was.

## How it works

| Part | Where |
|---|---|
| The page | [`InsightsPage.tsx`](../frontend/src/pages/dashboard/InsightsPage.tsx), the numbers in [`lib/insights.ts`](../frontend/src/lib/insights.ts); **Workspace statistics** is [`StatisticsView`](../frontend/src/components/stats/StatisticsView.tsx) |
| The route | `GET /api/insights?workspace_id=` in [`routes/insights.py`](../backend/src/routes/insights.py) |
| The data | [`services/insights_service.py`](../backend/src/services/insights_service.py) |

The server reads each sample's events, shapes and texts in one query, chooses the layer, and
sends each sample's events, object stretches and texts, with the counts of objects during each
event label and, per shape label, its counts, sizes, heatmap and the labels drawn with it. The page
works out the durations, medians, transitions and searches itself. Nothing is stored: the page is
always up to date.
