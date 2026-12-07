# 7. Frontend Architecture

The frontend is a single-page app (SPA) written in React 19 and TypeScript and built with Vite. It
runs in Edge, Chrome and Safari. Firefox is not supported: every page shows a notice at the top
(`BrowserNotice`, see [01](01-system-architecture.md#browser-spa)).

The app keeps two kinds of state apart:

- **Server state** is cached by **React Query** (TanStack Query). Anything that lives in the
  database is fetched, cached and invalidated there.
- **Client and UI state** is kept in **Zustand** stores. The session and the annotation editor's
  short-lived state live there. The editor loads the saved annotations with React Query, then
  copies them into `annotationStore`, where they are edited until a save sends them.

A component reads server data with `useQuery`, changes it with `useMutation`, and reads and writes
short-lived UI state in a Zustand store.

## Routing

[`App.tsx`](../frontend/src/App.tsx) defines the routes with a data router
(`createBrowserRouter`). The editor needs a data router because it uses `useBlocker` to stop
in-app navigation from discarding unsaved annotations, and blocking only exists on data routers.

Every route renders inside a root layout with the `ErrorBoundary`, the `BrowserNotice` strip and
the toasts. Each page is code-split and loaded on demand (`lazyWithRetry` in
[`lib/lazyRetry.ts`](../frontend/src/lib/lazyRetry.ts)). Konva and Recharts are downloaded only
with the pages that use them: Konva with the editor, Recharts with the statistics and Models
pages. If a chunk is missing after a deploy, `lazyWithRetry`
reloads the page once.

There are two shells:

- The **editor** (`/editor/:sampleId`) is full-screen, wrapped only in `RequireSession`.
- Every other page renders inside `AppShell` (sidebar, breadcrumbs), also behind
  `RequireSession`. `admin` also requires `AdminGuard`. A route can
  set its breadcrumb name in its `handle`.

`RequireSession` sends a signed-out visitor to `/login?next=...`, so signing in returns to the page
they asked for. The other session states go to `AuthGuard`, which shows one of these:

- the loader while the session starts,
- the offer to try again when the server cannot be reached,
- the "sign in again" panel when a session ends while a page is open. The page and its unsaved
  work stay behind the panel.

```
/login, /register                              public
/editor/:sampleId                              RequireSession → AnnotationEditorPage
/  (index)                                     OrganizationsPage
/assignments                                   AssignmentsPage
/org/:orgSlug                                  WorkspacesPage
/org/:orgSlug/settings | /stats                OrgSettingsPage | StatisticsPage
/org/:orgSlug/ws/:workspaceId                  DatasetsPage
/org/:orgSlug/ws/:workspaceId/ds/:datasetId    DatasetDetailPage
/org/:orgSlug/ws/:workspaceId/labels/:section? LabelsPage
/org/:orgSlug/ws/:workspaceId/models/:section?/:view? ModelsPage
/org/:orgSlug/ws/:workspaceId/insights/:view?  InsightsPage
/account, /admin                               AccountPage, AdminPage (AdminGuard)
*                                              redirect to /
```

## The API layer & token lifecycle

Most network calls go through the shared axios instance
[`api/client.ts`](../frontend/src/api/client.ts):

```mermaid
sequenceDiagram
    participant C as component (useQuery/useMutation)
    participant API as api/*.ts
    participant AX as axios (client.ts)
    participant RF as refreshAuth.ts
    participant BE as backend

    C->>API: fetchSamples(datasetId)
    API->>AX: GET /samples?dataset_id=…
    AX->>RF: currentAccessToken() (renewed first if it expires within 10 s)
    RF-->>AX: token
    AX->>BE: request + Bearer token
    alt 200
        BE-->>AX: data
    else 401 (expired or revoked access token)
        BE-->>AX: 401
        AX->>RF: renewAfterRefusal() → refreshAccessToken()
        RF->>BE: POST /auth/refresh (no body: the browser attaches the refresh cookie)
        BE-->>RF: new access token + rotated cookie
        RF->>RF: authStore.setAccessToken(...)
        AX->>BE: send the original request once more
        BE-->>AX: data
    end
    AX-->>C: typed result
```

### Request and response interceptors

- The request interceptor adds the `Authorization` header with the token from
  `currentAccessToken()` ([`api/refreshAuth.ts`](../frontend/src/api/refreshAuth.ts)). It skips
  this when the caller set its own header.
- The response interceptor handles a `401` on a request sent with the session's token. It calls
  `renewAfterRefusal()` ([`api/sessionFetch.ts`](../frontend/src/api/sessionFetch.ts)) and sends
  the request once more.

One refresh serves many callers:

- Concurrent callers in a tab share one in-flight promise.
- Tabs take turns through one Web Lock.
- A rejected refresh (`401`, `403`) ends the session. For the next ten seconds, further refreshes
  are refused from memory without a request.
- A refresh that the server could not answer keeps the session and shows a toast.
- A refresh that returns another user's token ends this tab's session instead of switching user.
  This happens when someone else signed in on the same browser.

The refresh token is an HttpOnly cookie that the browser sends by itself. The refresh request has
no body, and the frontend never sees the refresh token. This is the client side of the auth model
in [04](04-auth-and-authorization.md).

### Requests outside axios

Some requests cannot use axios. They get the same token handling another way:

- The AI routes and the CT volume download use `fetch` through `sendWithSession`
  (`api/sessionFetch.ts`).
- The video player's playlist and segment requests go through `authorizeHlsRequest`
  ([`lib/hls.ts`](../frontend/src/lib/hls.ts)).
- The editor's last time report when the page closes uses `sendKeepalive`
  ([`api/keepalive.ts`](../frontend/src/api/keepalive.ts)). It cannot wait for a refresh.

### Error handling

Failed requests of every kind are read by one module,
[`lib/apiErrors.ts`](../frontend/src/lib/apiErrors.ts) (`httpStatus`, `errorCode`,
`extractErrorMessage`, `isNotFoundError`, …). The app reacts to a refusal by its code (`errorCode`,
with the codes in [`lib/errorCodes.ts`](../frontend/src/lib/errorCodes.ts)), not by its message
text. A toast that reports a failed request keeps the request's code, so the app can find
the toast by that code (see [03](03-request-lifecycle.md#refusals-and-their-codes)).

### Resuming a session on page load

On a page load there is no access token yet, because it is kept in memory only.
[`api/session.ts`](../frontend/src/api/session.ts) resumes the session with one refresh call
before any guarded page renders. It does this only if the session hint says this browser had a
session. `AuthGuard` shows a loader until the call returns. If the server does not answer, the
call is retried twice. After that, the guard offers to try again instead of asking for the
password.

### Session effects

[`sessionEffects.ts`](../frontend/src/sessionEffects.ts) is installed once in `main.tsx`. It
handles session changes in one place:

- It clears the query cache on sign-out.
- It stops the uploads the session started.
- It removes the toasts raised while the session was down.
- It follows the other tabs. A sign-out in another tab ends this tab's session. A sign-in in
  another tab lets a tab showing "sign in again" for the same user resume without the password.

## React Query: server state

The client is configured in [`queryClient.ts`](../frontend/src/queryClient.ts):

- `staleTime` is 30 s.
- Client errors (4xx) are never retried. Other errors are retried at most twice, and not at all
  while the browser is offline.
- Queries and mutations are always sent (`networkMode: 'always'`). So an action taken offline
  fails at once with "the server could not be reached" instead of being replayed later.
- A `403` "not a member of this organization", or a `404` for a deleted organization, workspace or
  dataset, makes the client refetch the organization list and the organization, workspace and
  dataset queries. This happens at most once every ten seconds. Every open page then learns that
  access is gone.

Conventions:

- **Query keys** are arrays that scope the resource, for example `['samples', datasetId]`,
  `['sample', sampleId]`, `['annotations', sampleId]`, `['organization', orgSlug]`,
  `['final-set', sampleId]`, `['bulk-agreement', …]`.
- **Mutations** invalidate the affected keys so dependent screens refetch. `useMutateOnce`
  ([`hooks/useMutateOnce.ts`](../frontend/src/hooks/useMutateOnce.ts)) wraps a mutation so that a
  double click sends one request.
- **Optimistic updates** are used where a delay would be noticed:
  - the dataset page's roster and status changes
    ([`hooks/useSampleMutations.ts`](../frontend/src/hooks/useSampleMutations.ts)),
  - the editor's status changes (`useStatusPrompt`),
  - the label order (`useReorderLabels`),
  - the workspace's review setting.

The optimistic pattern:

```mermaid
flowchart TD
    M[mutate] --> OM["onMutate: cancelQueries + snapshot + patch cache"]
    OM --> SRV[server call]
    SRV -->|error| OE["onError: roll back to snapshot"]
    SRV -->|done| OS["onSettled: invalidate → reconcile with server truth"]
```

The cache is patched synchronously and then reconciled with the server, so a role or status change
shows at once.

## Zustand: client state

### The auth store

[`stores/authStore.ts`](../frontend/src/stores/authStore.ts) keeps the access token and the
current user. The access token is kept in memory only. The refresh token is an HttpOnly cookie
that the browser manages.

The store also has a session `status` that the route guards read. It is `booting` until
[`api/session.ts`](../frontend/src/api/session.ts) has asked the server to resume the session,
then `authenticated` or `anonymous`. Other fields:

| Field | Meaning |
|---|---|
| `unreachable` | the start ended anonymous because the server could not be reached, not because it refused |
| `rateLimited` | set with `unreachable` when the server answered with a rate limit |
| `lostUser` | the user whose session ended while a page was open, for the "sign in again" panel |
| `signedOut` | the session ended by signing out in this tab, so the login page does not lead back to the previous page |

The axios interceptor, the HLS player and the AI client all read their token from this store. None
of the store's state is persisted.

The file writes two values to the browser's storage. Neither is a token:

- `annotatehq.session` is the session hint. It tells the next page load that this browser had a
  session, so a refresh is worth trying. The older key `annotatehq-session` is also read. Both are
  removed on sign-out or when the server refuses the session.
- `annotatehq.signedIn` is the time of the last sign-in. Other tabs notice when it changes.

Every key the app stores goes through [`lib/safeStorage.ts`](../frontend/src/lib/safeStorage.ts).
It adds the `annotatehq.` prefix and never throws when the browser refuses storage.

### Other app-wide stores

- `toastStore`: the toasts.
- `uploadStore`: the videos this tab is still sending.
- `uiStore`: whether the sidebar is open.
- `workspaceKindStore`: video or CT scans, set by `AppShell` from the address.
- `trainingStopStore`: the trainings someone on this page asked to stop. No time left is shown for
  them until the AI service reports the stop.

### Editor stores

The annotation editor splits its short-lived state into focused stores under
[`stores/editor/`](../frontend/src/stores/editor/), so unrelated updates do not re-render the
whole editor. The first four stores in the table have a `resetForSample()`, which the editor calls
when it moves to another sample. The scan store is reset by the CT viewer, and the tracking store
by `useTracking`.

| Store | Owns |
|-------|------|
| `annotationStore` | the annotations being edited, selection, the shape being drawn, undo/redo, dirty and saving flags, per-annotation visibility, the read-only state and its message (`readOnly`, `readOnlyMessage`), the shapes lock during a Track run (`shapesLocked`), the final set's owner on the page (`assignFinal`), the outlines the shape bar shows before Apply (`outlinePreview`) and `reshapeMany`, which changes many outlines in one undo step |
| `playbackStore` | current frame, total frames, fps, the reachable frame range, sampled frames and clips, play/seek state, the video element and its HLS instance, whether the picture is shown yet (the frame index is clamped to the reachable range) |
| `viewportStore` | zoom, pan, brightness/contrast, label opacity and names, color-by mode |
| `editorUIStore` | active tool and label, mode (Shapes, Events, Text), main view (annotate or fine-tune), sidebar tab and side panels, event-range state, issue regions, timeline filter, Propagate preview and progress, Delete across frames, Track's timeline band, `hiddenAnnotatorIds` (a reviewer's per-annotator layer toggles), Redraw part (`redrawArmed`, `redrawing`), session seconds |
| `scanStore` | a CT scan: its voxels once downloaded, the window, the crosshair where the three views meet, measurements, the view layout, slab and brush settings |
| `trackingStore` | Track runs on the sample, their objects and the tracked shapes, fetched in blocks of frames around the current one |

State that two sibling components share goes into a store instead of being passed down through
props. For example, the header's mode selector (Shapes, Events, Text) sets the timeline filter, and
the player bar's filter dropdown reads it, so the filter lives in `editorUIStore`.

## The annotation editor composition

[`pages/editor/AnnotationEditorPage.tsx`](../frontend/src/pages/editor/AnnotationEditorPage.tsx)
is the most complex screen and is kept thin. In about 500 lines it calls hooks in a fixed order and
lays out the components. The reset for a new sample (in `useAnnotationLoad`) must run before the
load and before the player is set up (`usePlaybackSetup`).

### Page hooks

The page's hooks are in [`pages/editor/hooks/`](../frontend/src/pages/editor/hooks/):

| Hook | What it does |
|------|--------------|
| `useSampleData` | fetches the sample, its dataset and the workspace's labels, again on window focus and at least every minute, so a change made elsewhere (a role removed, a video replaced, a label deleted) shows up |
| `useEditorAccess` | the user's relation to the sample (annotator, reviewer, manager of its organization); fetches the sample's assignment roster (`['sample-assignments', sampleId]`) |
| `useVideoState` | whether there is a picture to draw on, whether one is loading, whether a server job is changing it; the CT scan's description |
| `useWorkspaceSync` | keeps the editor's per-workspace state in line with the open sample's workspace: the labels' fine-tuned models, the AI client's base model, and a fresh active label, tool and mode on entering another workspace |
| `useSaveStatus` | the last save error, the time of the last save, a save refused as stale |
| `useAnnotationLoad` | resets the stores for a new sample, then loads its saved annotations; nothing can be drawn until they are loaded, because the load replaces the whole store |
| `useFinalSetState` | the final set, for reviewers: who has it, whether what the user draws goes into it, who owns its rows on the page |
| `useReviewIssues` | the review issues: count, regions and frames for the canvas and timeline, the sidebar tab the sample opens on |
| `useVideoChangeWatch` | detects a video replaced, re-timed or newly uploaded since the annotations were loaded; after that, nothing more can be drawn or saved on the earlier pictures |
| `useDeletedLabels` | handles a label deleted from the workspace while the page is open: it leaves the lists, and the user is warned once about their shapes that use it |
| `useAnnotationSave` | saves the user's layer: only what changed since the server last had it (the ledger in [`lib/saveLedger.ts`](../frontend/src/lib/saveLedger.ts)), in several requests when there is a lot; runs the server-side changes after which the page reloads (final set actions, tracked shapes accepted); reloads after a stale save |
| `useReadOnlyState` | sets on the annotation store whether anything can be changed now, and the message shown when an action is refused; returns the frame that drawing waits for |
| `useServerRunReloads` | follows the user's Track, Detect and TotalSegmentator runs; when one ends, reloads the annotations at once if there is no unsaved work, otherwise after the next save; locks the user's shapes while their Track run is in progress |
| `usePlaybackSetup` | the player's frame count, frame rate, reachable frames and the frame the sample opens on |
| `useLeaveGuard` | asks before leaving with unsaved work or a Propagate running (the browser's `beforeunload` and the router's blocker) |
| `useModeFromLink` | opens the editor in the mode a link asks for (`?mode=shapes`, `events` or `text`), used by the Insights page's links |
| `useStatusPrompt` | status changes from the editor: the prompt when the sample opens ("Start Working", "Start Review"), the Sample panel's workflow buttons, and the question before approving an empty final set; it saves pending edits first and cancels the change if that save fails |

The page also calls three shared hooks: `useTracking` (the sample's Track runs,
[`hooks/useTracking.ts`](../frontend/src/hooks/useTracking.ts)), `useSampleTimer` and
`useEditorShortcuts` (see [Shared editor hooks](#shared-editor-hooks)).

### Read-only state

`useReadOnlyState` combines the reasons why nothing can be changed. They are checked in this order,
most important first:

1. The sample was deleted.
2. Its video is being processed, re-timed, has failed, or was replaced since the page loaded.
3. The sample is under review (read-only for its annotators) or approved (read-only for
   everyone).
4. A change on the server will reload the page (a final set action, tracked shapes accepted).
5. The saved annotations are still loading. A strip offers **Retry** if the load, or
   the labels it needs, fails.

A frame whose picture is not on screen yet only pauses drawing, and saving still works. The store
keeps the reason (`readOnlyMessage`). An import, a bulk delete, an undo or a propagation shows
that reason when it is refused.

A save can be refused because the annotations changed elsewhere since this page loaded them, in
another tab or on another device. A strip then offers to load the newer version or to save this
page's version over it.

### Page components

The page's own components are in
[`pages/editor/components/`](../frontend/src/pages/editor/components/):

| Component | Responsibility |
|-----------|----------------|
| `EditorCanvasArea` | the working area: the video player or the CT viewer with the canvas over it, the strips and badges placed on it, the other CT views, the Text mode bar below it |
| `EditorBanners` | the strips under the header: why the last save failed, what is wrong with the sample, its video or the person's access, why the page is read-only, what a stale save left to decide |
| `ToolHintStrip` | the thin strip along the top of the picture: how to use the active tool, or which of the user's runs is in progress; with one of the user's outlines selected, the `ShapeBar` (a points slider, Redraw part, Cut in two, Delete), and the steps of a redraw or a cut while one is going |
| `FrameTagsOverlay` | the tags on the current frame, as badges (Events mode): a click selects the tag, its X removes it; it subscribes to the frame itself, so playback re-renders only the badges |
| `SidePanelShell` | the frame of the Track, Object detection and TotalSegmentator panels |
| `AcceptTrackedShapes` | runs `useAcceptTracked`, which turns tracked shapes into the user's annotations as their frames are shown; it is a separate component so the frame subscription does not re-render the page |
| `EditorStopped` | shown in place of the editor's panels and picture when one of them stopped on an error; the annotations are still in the stores, so the person can save, then try again |

### Editor chrome

The chrome around the canvas is in [`components/editor/`](../frontend/src/components/editor/):

| Component | Responsibility |
|-----------|----------------|
| `EditorHeaderBar` | top row: back, save, undo/redo, mode selector, timer, dialogs, `ImportExportMenu` |
| `EditorPlayerBar` | frame jump, timeline filter, speed, and the `FrameTimeline`. A click on the timeline goes to that frame. While a range is being set up (Propagate, Delete across frames, Track), From is the frame on screen: a click or drag on the timeline sets the range's end (`propagationDragEnd`, `deleteRangeDragEnd`, `trackRangeDragEnd` in `editorUIStore`), and a drag that starts on the From line, which has a grip, moves the frame on screen |
| `EditorToolbar` | left tool rail and label popover; the Track, Detect and TotalSegmentator buttons open their side panels |
| `EditorSidebar` | right sidebar tabs (final, objects, labels, issues) and appearance controls, with the Propagate and Delete across frames panels. The objects tab (`ObjectSidebar`) lists a frame's shapes in the labels' order, as on the timeline, then by object (`inLabelOrder`), so that a Track run or a reload does not move them. When collapsed, it is hidden but stays mounted. Its propagation panel owns a running propagation, and unmounting the panel would end it |
| `SampleModal` | the sample's details and `WorkflowActions`, the status buttons, which depend on role and status (with unit tests for which buttons show) |
| `ImportExportMenu` | COCO download and upload for the sample |
| `IssueDialog` | the overlay for creating an issue, shown after a reviewer draws a region |
| `ScanSidePanel` | beside a CT scan's axial view: `ScanControls` (layout, window with `ScanWindowFields`, slab, measurements with `ScanMeasureList`, label volumes with `ScanVolumeList`) and, in the "Axial large" layout, the coronal and sagittal views (`ScanPlaneView`); in the other layouts `ScanViewsGrid` places those views in the working area |

### Shared editor hooks

Hooks shared by the editor's components are in [`hooks/editor/`](../frontend/src/hooks/editor/):

- [`useCanvasInteractions`](../frontend/src/hooks/editor/useCanvasInteractions.ts) has all of the
  canvas's interaction state and logic: refs, draw and edit state, the view transform,
  hit-testing, the pointer handlers (a press goes to one handler per tool), and the shape render
  context.
- [`useEditorShortcuts`](../frontend/src/hooks/editor/useEditorShortcuts.ts) is the global
  keyboard map. It is written as a table of key entries and reads the stores. `editorTakesKey`
  (`keyGuard.ts`) decides whether a key press goes to the editor. It does not while a modal dialog
  is open, inside a dialog, or while the session is down. Enter on a focused button presses the
  button.
- [`useSampleTimer`](../frontend/src/hooks/editor/useSampleTimer.ts) tracks each user's active
  time, for annotators, reviewers and managers alike. It loads the earlier seconds and ticks a
  session counter. The counter pauses on blur or after 7 s without activity. The hook sends the
  new seconds every 60 s, when the tab closes, when the editor moves to another sample, and on
  unmount (`PUT /api/samples/{id}/time`,
  [`services/sample_time.py`](../backend/src/services/sample_time.py)). It reads the counter only
  when it sends, so the clock's tick does not re-render the page.
- `readOnlyNotice` (`refusedAsReadOnly`, `refusedAsOthers`, `refusedAsShapesLocked`) shows the
  toast for a refused edit, at most once every three seconds.

```mermaid
flowchart LR
    subgraph "Editor page"
      VP[VideoPlayer<br/>HLS.js / ScanViewer]
      CV[AnnotationCanvas<br/>Konva]
      TL[FrameTimeline]
      OB[ObjectSidebar]
      RP[ReviewPanel]
    end
    AS[(annotationStore)]
    PS[(playbackStore)]
    UI[(editorUIStore)]
    VP --> PS
    PS --> CV
    AS --> CV
    AS --> OB
    AS --> TL
    UI --> CV
    UI --> TL
```

### The canvas

[`AnnotationCanvas`](../frontend/src/components/editor/AnnotationCanvas.tsx) is a thin view. It
calls `useCanvasInteractions` and renders. Drawing each annotation is delegated to
[`annotationShapes.tsx`](../frontend/src/components/editor/annotationShapes.tsx)
(`renderAnnotation` and a small `ShapeRenderCtx`). The math that does not need Konva (view
transform, zoom about a point, pan drag, hit-testing) is in
[`lib/canvasGeometry.ts`](../frontend/src/lib/canvasGeometry.ts). The right-click menus open in
[`FloatingMenu`](../frontend/src/components/ui/FloatingMenu.tsx), on the page body above
everything else, so that the next view in the CT grid does not cover them.

On a dense outline (TotalSegmentator, SAM2), a dot is drawn only where it is at least 14 screen
pixels from the last one drawn along the outline (`shownVertices`), and only drawn dots can be
grabbed. Zooming in shows them all. The shape bar's slider removes points with the
Ramer-Douglas-Peucker method (`simplifyOutline`): `keepDistances` gives, once per outline, the
largest tolerance at which each point is kept, so every slider step is a threshold and needs no new
computation. Both are in [`lib/simplifyOutline.ts`](../frontend/src/lib/simplifyOutline.ts).

## Shared pure helpers (`lib/`)

`lib/` has the logic that several screens must agree on, written once. The full list is in
[02](02-code-structure.md#lib). The main ones:

- [`lib/status.ts`](../frontend/src/lib/status.ts): the canonical `STATUS` map (label, hex,
  text/badge/chip/bar classes) and `STATUS_ORDER`. The statistics pie, the pipeline bars, the
  assignment tables and the status filters all read from it.
- [`lib/roles.ts`](../frontend/src/lib/roles.ts): the annotator and reviewer label, short code and
  chip classes, and the organization roles (`isManagerRole`, `isAdminRole`, the role cards).
- [`lib/assignments.ts`](../frontend/src/lib/assignments.ts): `annotatorIdsOf` and
  `reviewerIdsOf`. They merge the single-person fields (`assigned_to_id`, `reviewer_id`) with the
  `assignments` list. This is the frontend copy of `access.get_sample_roles`.
- [`lib/stats.ts`](../frontend/src/lib/stats.ts): `computeMemberStats` (per-member counts and time,
  for any role) and `stateDurationRows`, which turns the server's average time per status into
  chart rows. The averages come with the rest of the page's data from
  `GET /api/samples/statistics` (see [06](06-core-information-flows.md#f-statistics-aggregation)).
- [`lib/geometry.ts`](../frontend/src/lib/geometry.ts) and
  [`lib/canvasGeometry.ts`](../frontend/src/lib/canvasGeometry.ts): polygon splitting,
  point-in-polygon, the view transform and canvas pointer hit-testing. They are kept out of
  `AnnotationCanvas` so the math can be tested without a Konva stage.
- [`lib/annotationOwnership.ts`](../frontend/src/lib/annotationOwnership.ts): `isOwnAnnotation` and
  `isOthersAnnotation`, the one definition of "mine". It decides which shapes the canvas lets you
  reshape and what a save sends.
  - Someone else's shape is never reshaped. The refused gesture shows why, through
    `refusedAsOthers`.
  - The final set's rows belong to whoever has the final set (`annotationStore.assignFinal`). They
    are read-only for anyone else and left out of their saves.
  - `raterLanes` gives each contributor their own lane on the timeline, so two people's work on
    the same label is not drawn on top of each other.
- [`lib/editorMode.ts`](../frontend/src/lib/editorMode.ts): `belongsToMode`, `toolBelongsToMode`
  and `hiddenChangeSummary`. They decide whether an annotation, or a tool's output, belongs to
  Shapes, Events or Text. The canvas, the object list, the label list and the keys must agree on
  this, because something listed but not drawn (or drawn but not listed) looks like lost data.
  [`lib/tools.ts`](../frontend/src/lib/tools.ts) defines the tool sets once (the tools that draw a
  labelled shape, and those that change shapes).
- [`lib/saveLedger.ts`](../frontend/src/lib/saveLedger.ts) and
  [`lib/saveChanges.ts`](../frontend/src/lib/saveChanges.ts): what the server has of the person's
  layer, and the changes a save sends.
- [`lib/cocoImport.ts`](../frontend/src/lib/cocoImport.ts): reads annotation files back in: COCO
  as this platform writes it, and the older custom JSON export. The reader must accept
  everything the export writes. For example, an event tag has no geometry.
- [`lib/frameNaming.ts`](../frontend/src/lib/frameNaming.ts) and
  [`lib/eventWords.ts`](../frontend/src/lib/eventWords.ts): the words for a dataset's kind. A video
  has frames, numbered from 0, and events. A CT scan has slices, numbered from 1, and slice marks.

These helpers are pure functions and are tested directly. Nearly every one has a `*.test.ts`
beside it.

## The statistics page composition

[`pages/dashboard/StatisticsPage.tsx`](../frontend/src/pages/dashboard/StatisticsPage.tsx)
(**Organization statistics**) renders
[`components/stats/StatisticsView.tsx`](../frontend/src/components/stats/StatisticsView.tsx). The
Insights page renders the same view with a `workspaceId` for **Workspace statistics**. The view
follows the same thin-shell pattern:

1. It fetches the datasets, samples, status averages and time logs in one request
   (`fetchOrganizationStatistics`), and the agreement figures with `getBulkAgreement`.
2. It computes the figures with `useMemo`, using `lib/stats.ts`.
3. It renders one component per chart from
   [`components/stats/`](../frontend/src/components/stats/): `StatusDistribution`,
   `AnnotationsByType`, `TimePerDataset`, `PipelineProgress`, `AvgTimeInState`, `TeamPerformance`
   and `InterRaterAgreement` in the **Overview** window, `CurrentState` and `WorkspaceDetail` in
   the **Current state** window, which comes first.

Shared chart pieces are in
[`components/stats/primitives.tsx`](../frontend/src/components/stats/primitives.tsx): `PipelineBar`,
`ChartTooltip`, `SectionHeader` with its PNG export, and the status legend. The status and
annotation color maps are in `components/stats/meta.ts`.

## The dataset, settings and admin pages composition

The other large dashboard screens are built the same way:

- [`DatasetDetailPage`](../frontend/src/pages/dashboard/DatasetDetailPage.tsx) owns the React
  Query data. It renders:
  - [`DatasetHeader`](../frontend/src/components/dashboard/DatasetHeader.tsx): thumbnail, name,
    status, the manager's actions,
  - [`VideoUploadPanel`](../frontend/src/components/dashboard/VideoUploadPanel.tsx): upload drop
    zone, processing and error states,
  - [`SamplesTable`](../frontend/src/components/dashboard/SamplesTable.tsx): the per-sample table
    with inline assignee cells and workflow actions,
  - [`CreateSampleDialog`](../frontend/src/components/dashboard/CreateSampleDialog.tsx),
  - `SeriesChooser` (the series of a DICOM zip) and `StreamQualityDialog`.

  The sample changes and their optimistic updates are in
  [`useSampleMutations`](../frontend/src/hooks/useSampleMutations.ts). The table owns only its own
  filter, search, sort and page state. Every data change is passed in as a prop, so the page stays
  the single source of truth for server writes.
- [`OrgSettingsPage`](../frontend/src/pages/dashboard/OrgSettingsPage.tsx) is a tab shell over
  `OrgGeneralTab`, `OrgMembersTab` and `RolesPanel`.
- [`LabelsPage`](../frontend/src/pages/dashboard/LabelsPage.tsx) has a tab for each type of
  label and an **Ontology** tab, with `WorkspaceReviewSetting`.
- [`ModelsPage`](../frontend/src/pages/dashboard/ModelsPage.tsx) has a tab for each kind of model
  and **Export for training** (`TrainingExportPanel`). Its **Shape** tab is `ShapeModels`, with
  four windows: **In use** (`ModelsInUse`), **Models**, **Train** (`TrainModelPanel`) and
  **Upload** (`UploadModelPanel`). The training forms keep their state in
  `useWorkspaceSam2Form` and `useWorkspaceYoloForm`.
- [`AdminPage`](../frontend/src/pages/dashboard/AdminPage.tsx) is a tab shell over modals and rows
  in [`components/admin/`](../frontend/src/components/admin/), one component per file
  (`CreateUserModal`, `EditUserModal`, `ManageMembershipsModal`, `TransferOwnershipModal`,
  `DeleteOrgModal`, `OrgRow`).

## Testing

There are three layers. CI runs all of them on every pull request and every push to `master`
([`.github/workflows/`](../.github/workflows/)).

- **Unit and component tests**: **Vitest** with **React Testing Library** (`npm test`). The jsdom
  setup is in [`src/test/setup.ts`](../frontend/src/test/setup.ts), and `renderWithProviders` and
  `flushPending` are in [`src/test/render.tsx`](../frontend/src/test/render.tsx). Tests sit next to
  the code. They cover the editor stores, the pure `lib/` helpers, the hooks, the editor page and
  its parts, and the dashboard pages.
- **End-to-end tests**: a **Playwright** suite ([`frontend/e2e/`](../frontend/e2e/),
  `npm run test:e2e`). It drives real Chromium against the live Docker stack on `:3000`, with one
  spec per area (editor, review, tracking, CT scans, text mode, clips, fine-tuning layers, …). See
  [02](02-code-structure.md#tests) for one line on each.
- **Lint, format and types**: ESLint (with type information), Prettier and TypeScript.
  `npm run build` checks the app. `npm run typecheck` also checks the tests, the e2e specs and the
  config files. CI enforces all of them, and Knip fails the build on unused files, exports or
  dependencies.

## API types

[`types/index.ts`](../frontend/src/types/index.ts) has the shared TypeScript types that mirror
the backend's Pydantic response models (`Sample`, `EnrichedSample`, `Organization`, `Review`, …).
[`types/ai.ts`](../frontend/src/types/ai.ts) has those of the AI routes. A type used by one
resource is declared in its `api/` module (for example `api/tracking.ts`). Fields the server
always sends are required. The types are written by hand and nothing checks them against the
backend: when a schema in `backend/src/schemas/` changes, update the matching type.
