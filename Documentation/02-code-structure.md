# 2. Code Structure

## Repository layout

```
Annotate-HQ/
├── backend/                     # FastAPI service, video worker and tracking worker (one image)
│   ├── src/
│   │   ├── main.py              # app, middleware stack, router registration, health probes
│   │   ├── config.py            # Settings (ANNOTATEHQ_* env vars), production startup checks
│   │   ├── dependencies.py      # get_current_user, authorize_*, the guards shared by routes
│   │   ├── error_codes.py       # the codes a refusal gives next to its message
│   │   ├── middleware.py        # request id, access log, rate limit, early auth, body limits, errors
│   │   ├── logging_config.py    # log format for the API and the tracking worker, request id filter
│   │   ├── audit.py             # security events (sign-ins, access changes, deletions) to the log
│   │   ├── redis_client.py      # the single Redis client of the process
│   │   ├── content_disposition.py  # the download header, for file names in any script
│   │   ├── cli.py               # create-superuser, grant-worker, worker-check, email-tag
│   │   ├── db/                  # engine and pool, get_db, the video worker's database account
│   │   ├── models/              # SQLAlchemy ORM tables (the schema)
│   │   ├── schemas/             # Pydantic request and response models (the API contract)
│   │   ├── routes/              # FastAPI path operations (HTTP and authorization)
│   │   ├── services/            # business logic; does most of the database access
│   │   └── workers/             # Celery video worker; tracking, detection and segment workers
│   ├── alembic/                 # database migrations
│   ├── tests/                   # pytest suite (unit and integration), see Tests below
│   ├── pyproject.toml           # dependencies, ruff, mypy and pytest settings
│   ├── constraints.txt          # exact versions for the image
│   └── constraints-dev.txt      # exact versions of the test and lint tools
├── frontend/
│   ├── src/
│   │   ├── api/                 # one module per backend resource; the AI client in several modules
│   │   ├── stores/              # Zustand state: auth, toasts, uploads, and editor/ sub-stores
│   │   ├── pages/               # route screens: auth/, dashboard/, editor/ (page, hooks, components)
│   │   ├── components/          # editor/, dashboard/, stats/, finetune/, admin/, layout/, ui/
│   │   ├── hooks/               # shared hooks; hooks/editor/ for the editor's canvas, keys, timer
│   │   ├── lib/                 # helpers, most of them pure, with *.test.ts beside them
│   │   ├── test/                # Vitest setup and render helpers
│   │   ├── types/               # shared TypeScript types for API responses
│   │   └── sessionEffects.ts    # what happens on sign-in and sign-out (cache, toasts, other tabs)
│   ├── e2e/                     # Playwright specs
│   ├── nginx.conf, nginx/       # the container's nginx: static files, /api proxy, body limits
│   └── tsconfig*.json           # app, unit tests, e2e and config files are type-checked separately
├── infrastructure/
│   ├── docker/                  # compose file and overlays (prod, cpu, tls, aws), smoke test
│   ├── envs/                    # .env.production.example
│   ├── postgres/                # first-start script that creates the app's database roles
│   ├── scripts/                 # backup and restore, database role setup (helpers in lib.sh), COCO overlay tool
│   ├── sam2-service/            # SAM2 and YOLOX AI service (Flask)
│   └── totalseg-service/        # TotalSegmentator service for CT scans (Flask)
├── .github/                     # CI workflows
└── Documentation/               # these pages
```

### Small modules

Route screens and components are kept small. Logic is in hooks, pure functions are in `lib/`,
and a large screen is split into one component per task. Logic that is not plain JSX has unit
tests.

Examples:

- The annotation editor page keeps its state and effects in seventeen hooks under
  `pages/editor/hooks/`, and its working area in `pages/editor/components/`.
- The dataset page is split into `CreateSampleDialog`, `DatasetHeader` and `useSampleMutations`.
- The organization settings have one component per tab.
- The statistics page has one component per chart.
- The admin page's modals and `OrgRow` are in `components/admin/`.
- In the backend, the media route hands the upload and the processing to services, and the
  tracking worker is split into five modules.

## Backend layering and the dependency rule

The backend has layers, and **calls only go downward**. A route may call a service, but a service
never calls a route. Keep to this rule in new code.

```mermaid
flowchart TD
    R["routes/*<br/>HTTP shape, status codes, authorization calls"]
    D["dependencies.py<br/>auth, resource authorization, shared guards"]
    SC["schemas/*<br/>Pydantic validation & serialization"]
    SV["services/*<br/>business logic, most db access"]
    M["models/*<br/>SQLAlchemy ORM tables"]
    DB[("Postgres")]

    R --> D
    R --> SC
    R --> SV
    D --> SV
    SV --> M
    M --> DB
```

### The routes layer

A route does four things:

1. It parses and validates the input with `schemas/`.
2. It calls an `authorize_*` helper from `dependencies.py`, and the guards it needs.
3. It calls a `services/` function.
4. It shapes the HTTP response.

A route normally has no business rules beyond permission checks, and little SQL. Some routes
also read rows themselves: mainly `admin`, `media` and `training_exports`, and a few queries in
`agreement`, `annotations`, `exports`, `organizations`, `tracking`, `detection`, `ai` and the
statistics route in `samples`. `training_exports` also declares its request models in the route
file instead of `schemas/`.

### The dependencies module

`dependencies.py` finds the current user from the JWT. It authorizes access to an organization,
workspace, dataset or sample. Every protected route goes through it. See
[04-auth-and-authorization.md](04-auth-and-authorization.md).

It also has the guards that several routes share:

| Guard | What it checks or does |
|-------|------------------------|
| `authorize_all_layers` | the caller sees every annotator's layer |
| `assert_writable` | the sample is not locked for review |
| `assert_video_settled` | the video is not being replaced or re-timed |
| `assert_may_track` | the caller may start an AI run |
| `run_to_stop` | the caller may stop this run |
| `release_transaction` | gives the database connection back before a long wait |
| `confirm_deletion`, `confirm_model_deletion` | the caller's password |
| `upload_length` | the declared size of a model upload |

### The services layer

Most of the logic is in `services/`, and so is most of the database access.

- A service receives an `AsyncSession` and data that is already validated. It returns ORM
  objects or plain dicts.
- A service called by a route does not commit its writes. `get_db` commits when the route
  returns. A service that needs one part to succeed or fail on its own uses a savepoint
  (`begin_nested`). Streamed replies and sign-in end a read early with a commit. Background jobs
  (video processing, training exports) open their own sessions and commit.

A service refuses a request in one of two ways:

- **`ValueError` or `PermissionError`.** Most services raise `ValueError` (bad input, or a state
  that does not allow the change) or `PermissionError`. Each route maps them to its own status
  codes. For example, in [`routes/samples.py`](../backend/src/routes/samples.py),
  `PermissionError` becomes `403` and `ValueError` becomes `400`.
- **`ServiceRefused`** ([`services/errors.py`](../backend/src/services/errors.py)). The
  sample, segment, tracking and detection services raise it, and so does the annotation service
  for refused labels. It has the message, the HTTP status and, for a refusal a client acts on, a
  code. One handler in `main.py` turns it into the reply.

A few services raise `HTTPException` directly: `sam2_gateway`, `reauth`, `upload_stream` and
`_locks`.

New code uses `ServiceRefused`, so the status is chosen where the reason is known. A route that
refuses a request itself raises `HTTPException`. When the refusal has a code, it raises
`Refusal`, from the same module (see [03](03-request-lifecycle.md#refusals-and-their-codes)).

Logic that needs no database is in modules of its own. It can be unit-tested without Postgres
and reused. The main ones:

- [`services/agreement_math.py`](../backend/src/services/agreement_math.py): Cohen's and
  Fleiss' kappa, Gwet's AC1, IoU;
- [`services/consensus.py`](../backend/src/services/consensus.py): the overlap rule of the final
  set;
- [`services/export_formats.py`](../backend/src/services/export_formats.py): annotation to COCO;
- [`services/media_validation.py`](../backend/src/services/media_validation.py): file signatures
  and safe file names;
- the tracking rules: `tracking_plan`, `tracking_quality`, `tracking_join`.

### The schemas layer

The schemas define the API contract. Request bodies are validated when they arrive. Responses
are serialized with `model_config = {"from_attributes": True}`, which reads straight from ORM
objects. Example: [`schemas/sample.py`](../backend/src/schemas/sample.py).

### The models layer

The models are the tables. They define columns, relationships, cascades, and a few
**read-only computed properties** (`Sample.annotation_counts`, `Sample.assignment_list`) that
never trigger a lazy load.

### Authorization and shared rules

Routes and `dependencies.py` decide who may do something. Services decide what it does to the
data, and do most of the database access.

Domain rules that several routes share are written in one place. The main example is
[`services/access.py`](../backend/src/services/access.py). It decides a user's roles on a sample,
which status changes each role may make, and whether a user annotates blind or sees every layer.

`access.py` also keeps a memo on the request's database session. The organization roles, the
organization of a dataset and the sample roles it has looked up are read from the database once
per request. Any write, commit or rollback clears the memo.

## Backend module map

### `db/`

| Module | Responsibility |
|--------|----------------|
| [`engine.py`](../backend/src/db/engine.py) | the async engine (connection pool) and the session factory |
| [`session.py`](../backend/src/db/session.py) | `get_db`: one session per request, committed before the reply is sent (see [03](03-request-lifecycle.md#7-transaction-boundary-dbsessionpy)) |
| [`worker_role.py`](../backend/src/db/worker_role.py) | the video worker's own database account and the rights it is granted |

### `routes/`

`main.py` mounts every router under `/api`.

| Module | Paths | What it serves |
|--------|-------|----------------|
| `auth.py` | `/auth/*` | register, login, refresh, logout, the user's own account and password |
| `organizations.py` | `/organizations/*` | organizations, members and roles, ownership transfer |
| `workspaces.py`, `datasets.py` | `/workspaces/*`, `/datasets/*` | workspaces and datasets |
| `samples.py` | `/samples/*` | samples, assignments, status, time, statistics reads |
| `media.py` | `/media/*` | upload, reprocess, status reset, HLS playlists and segments, sound, CT volume and series choice, thumbnails |
| `annotations.py` | `/annotations/*` | reading annotations, and the save (`PUT /annotations/save/{sample_id}`) |
| `labels.py` | `/labels/*` | the workspace's labels, their order and usage |
| `reviews.py` | `/reviews/*` | review issues and their comments |
| `adjudications.py` | `/adjudications/*` | a reviewer's verdicts on annotations |
| `final_set.py` | `/samples/{id}/final*` | the final set: read, build, take over |
| `agreement.py` | `/agreement/*` | inter-rater agreement for one sample or many |
| `exports.py` | `/exports/*` | COCO per sample or as a dataset ZIP, the 3D mask (NIfTI), the statistics ZIP |
| `ai.py` | `/ai/*` | the proxy to the SAM2 service: AI Segment, Propagate, fine-tuning, models |
| `tracking.py` | `/tracking/*` | Track runs, their shapes and objects |
| `detection.py` | `/ai/detector/*`, `/detection/*` | YOLOX training and models, Detect runs |
| `segment.py` | `/segment/*` | TotalSegmentator runs on CT samples |
| `scan_measures.py` | `/scan-measures/*` | a person's measurements on a CT sample: read, and replace their own |
| `training_exports.py` | `/training-exports/*` | Export for training: create, list, download, stop, delete |
| `insights.py` | `/insights` | a workspace's events, objects and texts for the Insights page, managers only |
| `admin.py` | `/admin/*` | account and organization management, for superusers only |
| `config.py` | `/config` | deployment limits the browser needs before it acts (the largest upload accepted) |
| `internal.py` | `/internal/token-check` | the token check nginx makes before it reads a large body; refused from outside |

### `services/`

**Accounts and access**

| Module | Responsibility |
|--------|----------------|
| `auth_service.py` | password hashing (bcrypt), access and refresh tokens |
| `token_revocation.py` | the list of revoked refresh tokens and sessions, in Redis |
| `reauth.py` | asking for the password again, with a cap on wrong guesses |
| `access.py` | sample roles, allowed status transitions, who sees every layer, the request memo |
| `user_service.py` | deleting an account, and what that affects (admin panel) |
| `organization_service.py` | organizations and membership |
| `workspace_service.py`, `dataset_service.py`, `label_service.py` | workspaces, datasets (including deleting their files), labels |

**Samples**

| Module | Responsibility |
|--------|----------------|
| `sample_service.py` | listing, creating and editing samples, assignments, status transitions, status and time reads for statistics |
| `sample_metrics.py` | annotation and open-issue counts, "sent back" flags, figures limited to the caller's own on a blind sample |
| `sample_time.py` | each user's time on a sample |
| `sample_clips.py` | samples made of clips of their video |
| `raters.py` | a sample's annotators and reviewers |
| `_locks.py` | the per-sample advisory lock (5 s wait, then `503`) |
| `errors.py` | `ServiceRefused`, the base of every refusal a service raises, and `Refusal`, a route's refusal with a code |

**Annotations, review and agreement**

| Module | Responsibility |
|--------|----------------|
| `annotation_service.py` | saving the caller's own layer (from the editor, only what changed), reading and deleting annotations |
| `adjudication_service.py` | reviewer verdicts; only its author ever changes an annotation |
| `review_service.py` | review issues and comments |
| `final_set_service.py`, `consensus.py` | building the final set and who owns it; the pure overlap rule |
| `agreement_service.py`, `agreement_math.py`, `agreement_bulk.py` | agreement for one sample, the pure statistics, many samples at once |
| `training_service.py` | which layer of annotations a fine-tune learns from |

**Media and CT scans**

| Module | Responsibility |
|--------|----------------|
| `upload_stream.py` | reads an upload as it arrives; refuses it early when it is not a video or scan, or is too large |
| `stored_upload.py` | the uploads folder: names, the newest upload of a dataset, deletion |
| `media_validation.py` | pure checks: file signatures and safe file names |
| `video_pipeline.py` | one processing run: read the source, build the HLS streams or the scan volume, check them, mark the dataset ready |
| `media_service.py` | ffprobe and ffmpeg calls, the quality ladder, encode time limits |
| `stream_frames.py` | reads pictures from a stored stream, for the workers |
| `annotation_space.py` | the 720-pixel-high space that every shape's coordinates are stored in |
| `media_words.py` | frames or slices: the words that messages use for each kind of dataset |
| `scan_service.py` | reading DICOM series and NIfTI files into one volume, drawing slices |
| `scan_export.py` | a CT sample's shapes as a 3D mask on the grid of the scan file |

**Exports and statistics**

| Module | Responsibility |
|--------|----------------|
| `export_service.py` | the per-sample COCO document and the dataset ZIP (streamed one sample at a time) |
| `export_formats.py` | pure conversion from annotations to COCO |
| `statistics_export_service.py` | the organization's statistics ZIP: one step that gathers the data, one function per CSV |

**AI and runs**

| Module | Responsibility |
|--------|----------------|
| `sam2_gateway.py` | HTTP forwarding to the SAM2 service, and which user owns each AI session (in Redis) |
| `runs.py` | what Track, Detect and TotalSegmentator runs share: stopping, the latest run, a person's runs |
| `tracking_service.py` | Track runs as the API sees them: start, stop, resume, read results, accept tracked shapes as the person's own |
| `tracking_ai.py` | the tracking and detection workers' calls to the SAM2 service |
| `tracking_plan.py` | pure: planning the next chunk, which object a drawn shape belongs to |
| `tracking_masks.py` | shapes as masks, the overlap of two shapes |
| `tracking_join.py` | pure: joining same-label shapes where one lies inside the other |
| `tracking_quality.py` | pure: outline settings and the overlap of two shapes |
| `tracking_eta.py` | time left for each run, by simulating the turns runs take |
| `detection_service.py` | Detect runs: start, results |
| `segment_service.py` | TotalSegmentator runs: start, the structure list |
| `training_export_service.py` | Export for training: the frames with text and COCO labels, in a ZIP. See [17](17-training-export.md) |
| `insights_service.py` | Insights: each sample's events, object stretches, sizes and texts. See [18](18-insights.md) |

### `workers/`

| Module | Responsibility |
|--------|----------------|
| `celery_app.py` | the Celery app on the job queue |
| `video_tasks.py` | the Celery tasks: process an upload (`video_pipeline.process_video`), make a thumbnail |
| `tracker.py` | the tracking worker's process: the loop, claiming the run that has waited longest, error handling; it also starts the detection, segment and export loops |
| `tracker_common.py` | code shared by the tracker's modules and the other loops: lease and retry timings, the exceptions that end a pass, reading a run's frames |
| `tracker_read.py` | a run's inputs: the keyframes after the run's frontier in its layer (the person's own annotations, or the final set), that layer's tracked objects, and the state a resumed run continues from |
| `tracker_chunk.py` | one chunk: plan it, read its frames, have the SAM2 service track each model's objects |
| `tracker_commit.py` | writes a chunk's results and the run's new position in one transaction; the end of the frame range |
| `detector.py` | the detection loop (Detect runs with YOLOX) |
| `segmenter.py` | the segment loop (TotalSegmentator on CT scans) |
| `exporter.py` | the export loop (Export for training, see [17](17-training-export.md)) |

### `models/` and `schemas/`

`models/` has one module per group of tables: `user`, `organization`, `workspace`, `dataset`,
`sample`, `sample_assignment`, `sample_time_log`, `status_log`, `annotation`, `label`, `review`,
`adjudication`, `tracking`, `detection`, `segment`, `scan_measure` and `training_export`. See
[05-data-model.md](05-data-model.md).

`schemas/` follows the routes, mostly one module per resource. The other modules:

- `common.py`: text cleaning, `RejectNulls`, shared patterns;
- `media.py`: upload and reprocess fields, series choice;
- `ai.py`: AI request bodies and their limits;
- `admin.py`, `config.py` and `user.py`.

## Example resource: sample

The files for one resource, layer by layer:

| Layer | File | Responsibility |
|-------|------|----------------|
| Route | [`routes/samples.py`](../backend/src/routes/samples.py) | `GET/POST/PATCH/DELETE /api/samples`, assignment, status and time endpoints; calls `authorize_sample`, then `sample_service` |
| Guard | [`dependencies.py`](../backend/src/dependencies.py) | `authorize_sample`: one query for the sample and its organization, with its assignments loaded alongside |
| Schema | [`schemas/sample.py`](../backend/src/schemas/sample.py) | `SampleResponse`, `SampleAssignmentsRequest`, `SampleStatusRequest`, `EnrichedSampleResponse`, … |
| Service | [`services/sample_service.py`](../backend/src/services/sample_service.py) | `list_samples`, `create_sample`, `update_sample`, `set_sample_assignments`, `update_sample_status` |
| Service (metrics) | [`services/sample_metrics.py`](../backend/src/services/sample_metrics.py) | `attach_annotation_counts`, `attach_issue_counts`, `attach_sent_back`, `apply_blind_view` |
| Service (time) | [`services/sample_time.py`](../backend/src/services/sample_time.py) | time logging per user, written into `sample_time_logs` (insert or update) |
| Model | [`models/sample.py`](../backend/src/models/sample.py) and [`models/sample_assignment.py`](../backend/src/models/sample_assignment.py) | the `samples` and `sample_assignments` tables |
| Access | [`services/access.py`](../backend/src/services/access.py) | `get_sample_roles`, `allowed_status_transitions`, `roles_can_see_all_layers`, `sees_all_layers` |

## Frontend structure

```mermaid
flowchart TD
    P["pages/*<br/>route screens"]
    C["components/*<br/>UI building blocks"]
    H["hooks/* + stores/*<br/>state: React Query cache + Zustand"]
    A["api/*<br/>typed calls (axios, or fetch for the AI routes)"]
    L["lib/* + types/*<br/>pure helpers + shared types"]
    BE["Backend /api"]

    P --> C
    P --> H
    P --> A
    C --> H
    C --> A
    A --> BE
    P --> L
    C --> L
    A --> L
```

### `api/`

There is one file per backend resource (`samples.ts`, `annotations.ts`, `finalSet.ts`,
`agreement.ts`, `tracking.ts`, `detection.ts`, `segment.ts`, …). Each function is a small typed
wrapper around the shared axios instance in [`api/client.ts`](../frontend/src/api/client.ts).
That instance adds the bearer token and renews it once on a `401`. `base.ts` has the API's base
URL for requests that do not go through axios.

The session code is in the same folder:

| Module | Responsibility |
|--------|----------------|
| `client.ts` | the axios instance and its two interceptors |
| `refreshAuth.ts` | the token refresh, shared by every caller in a tab and serialized across tabs with a Web Lock; `currentAccessToken` |
| `sessionFetch.ts` | `sendWithSession` and `renewAfterRefusal`: the same token handling for requests made with `fetch` |
| `session.ts` | resuming the session on page load, setting it up after a sign-in |
| `signIn.ts` | the sign-in used by both the login page and the "sign in again" panel |
| `keepalive.ts` | a request that continues after the page closes (the time sent when the editor closes) |

The AI client is split into several modules, and `api/ai.ts` re-exports all of them:

- `aiClient.ts`: transport over `fetch`, `AIServiceError`;
- `aiSession.ts`: the workspace's base model, readiness, leaving the page;
- `aiWarmup.ts`, `aiSegment.ts`, `aiPropagation.ts`;
- `aiTraining.ts`: the training job shared by both kinds of model;
- `aiFinetune.ts` (SAM2) and `aiDetector.ts` (YOLOX).

`modelUpload.ts` uploads a model trained elsewhere.

### `stores/`

Client state is in Zustand stores:

- `authStore`: session status, the access token (in memory only), the current user;
- `toastStore`;
- `uploadStore`: uploads this tab is still sending;
- `uiStore`: the sidebar;
- `workspaceKindStore`;
- `trainingStopStore`: the trainings someone on the page asked to stop;
- the editor sub-stores under `stores/editor/`: `annotationStore`, `playbackStore`,
  `viewportStore`, `editorUIStore`, `scanStore`, `trackingStore`.

**React Query** caches server data separately
([`queryClient.ts`](../frontend/src/queryClient.ts)). See
[07](07-frontend-architecture.md#zustand-client-state).

### `pages/`

`pages/auth/` has the login and register pages. `pages/dashboard/` has one file per dashboard
screen. `pages/editor/` has the editor:

| Path | Contents |
|------|----------|
| `AnnotationEditorPage.tsx` | the editor page: calls the hooks below in order and lays out the header, toolbar, side panels, working area and sidebar |
| `hooks/` | `useSampleData`, `useEditorAccess`, `useVideoState`, `useWorkspaceSync`, `useSaveStatus`, `useAnnotationLoad`, `useFinalSetState`, `useReviewIssues`, `useVideoChangeWatch`, `useDeletedLabels`, `useAnnotationSave`, `useReadOnlyState`, `useServerRunReloads`, `usePlaybackSetup`, `useLeaveGuard`, `useStatusPrompt`, `useModeFromLink` |
| `components/` | `EditorCanvasArea` (the working area), `EditorBanners` (the strips under the header), `ToolHintStrip`, `FrameTagsOverlay`, `SidePanelShell` (the frame of the Track, Detect and TotalSegmentator panels), `AcceptTrackedShapes`, `EditorStopped` (shown in place of the panels when one of them stopped on an error, with a way to save the unsaved work) |
| `editorWords.ts` | messages the page shows in more than one place |

What each hook does is in [07](07-frontend-architecture.md#the-annotation-editor-composition).

### `components/`

| Folder | Contents |
|--------|----------|
| `editor/` | the editor's parts: header, player bar and timeline, toolbar, sidebar and its panels, the Konva canvas (`AnnotationCanvas`, `annotationShapes`), the video player, the CT viewer and its side panel (one file per part: `ScanControls`, `ScanMeasureList`, `ScanVolumeList`, `ScanWindowFields`, `ScanViewsGrid`, `ScanPlaneView`), the AI panels (AI Segment, Propagate, Track, Detect, TotalSegmentator, fine-tuning, YOLOX training), and `FrameRangeFields` (the From and To boxes that Track, Detect and Delete across frames share) |
| `dashboard/` | the dataset page (`DatasetHeader`, `ExportCocoMenu`, `CreateSampleDialog`, `SamplesTable`, `SampleAssigneeCell`, `VideoUploadPanel`, `SeriesChooser`, `StreamQualityDialog`), the organization settings tabs (`OrgGeneralTab`, `OrgMembersTab`, `RolesPanel`), the Labels and Models pages (`ShapeModels`, `WorkspaceSam2Fields`, `WorkspaceYoloFields`, `WorkspaceReviewSetting`, `TrainingExportPanel`), `WorkspaceKindBadge` |
| `finetune/` | parts shared by both kinds of training: curves, progress, stop buttons, model name; the Models page's windows (`ModelsInUse`, `TrainModelPanel`, `UploadModelPanel`) |
| `stats/` | one component per statistics chart; shared chart pieces in `primitives.tsx` |
| `admin/` | the admin page's modals and `OrgRow` |
| `layout/` | `AppShell`, `RequireSession` and `AuthGuard`, `AdminGuard`, `BrowserNotice` |
| `ui/` | generic widgets: `Modal`, `ConfirmDialog`, `Tabs`, `FloatingMenu`, toasts, loaders, error pages |

`ErrorBoundary` and the logo components sit directly in `components/`.

### `hooks/`

These hooks are shared by several screens:

| Area | Hooks |
|------|-------|
| Training | `useTrainingRun` (the polling loop behind `useWorkspaceFinetune` and `useYoloTraining`); the Models page's forms `useWorkspaceSam2Form` and `useWorkspaceYoloForm`; `useTrainingForm` (`useTrainingPerson`, the person whose layer a training uses, and other helpers of the training dialogs) |
| Server runs | `useTracking`; `useServerRun`, with `useDetection` and `useSegment` for Detect and TotalSegmentator; `useStartServerRun` (saves the person's work, then starts a run) |
| Propagate | `useVideoPropagation`, with the pure `propagationResults`, which turns its answer into shapes |
| Fine-tuned models | `useFinetuneSize` (the base model a new workspace gets); `useFinetuneSync` (the editor's pairs of label and model) |
| Labels | `useReorderLabels` |
| Dataset page | `useSampleMutations` (optimistic changes) |
| Other | `useMutateOnce` (guards against double clicks), `useSystemStats` (the AI service's stats, read every few seconds), `useTimeLeft`, `useThumbnail`, `useDebouncedValue`, `useEscapeKey`, `useDocumentTitle`, `useWorkspaceRoute`, `useWorkspaceKind` |

`hooks/editor/` has the editor's own hooks:

- `useCanvasInteractions`: all the pointer logic of the canvas;
- `useEditorShortcuts`: the keyboard map, as a table of key entries;
- `useSampleTimer`: active time;
- `useShapeBarShape`: the selected outline the shape bar works on, if any;
- `useFrameLoading`, `useAcceptTracked`, `useAdjudications`, `useTrackRunEnds`.

It also has plain helpers:

- `readOnlyNotice`: `refusedAsReadOnly`, `refusedAsOthers`, `refusedAsShapesLocked`;
- `undoWithNotice`;
- `keyGuard`: `editorTakesKey`;
- `keysBackAfterPick`: a control gives the keys back after Enter or Escape;
- `frameBounds`: drawn points stay inside the frame;
- `trackedFix`: a tracked shape is copied into the person's own layer so they can edit it;
- `trackedObjectDelete`: deletes an object on one frame, from a frame onward, or everywhere;
- `scanCorrectAction`.

### `lib/`

`lib/` has logic shared across pages. Most of it is pure, with no React, stores or network calls.
Nearly every module has a `*.test.ts` beside it. The main groups:

| Group | Modules |
|-------|---------|
| Statuses, roles, people | `status.ts`, `roles.ts`, `assignments.ts`, `annotationOwnership.ts`, `trackLayer.ts` (the layer Track works in: the person's own annotations, or the final set), `annotatorProgress.ts`, `sentBack.ts` |
| Statistics and time | `stats.ts` (`computeMemberStats`, `stateDurationRows`), `insights.ts` (the Insights page's figures), `time.ts`, `pace.ts` (time left from the progress so far), `processingClock.ts` |
| Canvas and geometry | `geometry.ts`, `canvasGeometry.ts` (view transform, zoom about a point, pan, hit-testing), `simplifyOutline.ts` (fewer points on an outline, and which dots are drawn), `wheelStep.ts`, `timelineMath.ts`, `timelineNav.ts`, `timelineRanges.ts` |
| Editor rules | `editorMode.ts`, `tools.ts` (the tool sets), `aiPromptBridge.ts`, `annotationIndex.ts`, `annotationObjects.ts` (which object a shape belongs to), `objectColor.ts`, `undoNotice.ts`, `shapeText.ts`, `textLabels.ts` |
| Saving and import | `saveLedger.ts` (what the server has of the person's layer), `saveChanges.ts`, `saveLimits.ts`, `cocoImport.ts`, `newId.ts` (new ids that work over plain http too) |
| Video | `hls.ts`, `videoSeek.ts`, `frameConfirm.ts`, `bufferHeal.ts`, `videoIdentity.ts`, `videoMeta.ts`, `videoFrameRate.ts`, `videoFormats.ts`, `streamQuality.ts`, `sampleClips.ts`, `propagationRange.ts`, `datasetPolling.ts` |
| Capture for the AI service | `frameCapture.ts`, `playerCapture.ts` (the player's capture lock), `finetuneCapture.ts`, `yoloCapture.ts` |
| Training | `trainingSource.ts`, `trainingCurves.ts`, `finetuneSize.ts`, `finetuneVerdict.ts`, `yoloTraining.ts`, `modelName.ts`, `trackingRun.ts` |
| CT scans | `scanVolume.ts`, `scanSeries.ts`, `scanPicture.ts`, `scanMeasure.ts`, `scanMask.ts`, `scanShapes.ts`, `scanCorrect.ts`, `segmentMatch.ts` |
| Words | `frameNaming.ts` (frames or slices), `eventWords.ts`, `sampleTypes.ts`, `runFrames.ts`, `workspaceKind.ts`, `ordinal.ts`, `formatNumber.ts` |
| Requests and the browser | `apiErrors.ts` (one reader for failed requests: `httpStatus`, `errorCode`, `extractErrorMessage`, …), `errorCodes.ts` (the codes the app acts on), `json.ts` (checked reading of untyped JSON), `jwt.ts`, `safeStorage.ts`, `sessionHint.ts`, `saveBlob.ts`, `lazyRetry.ts`, `loginRedirect.ts`, `browserSupport.ts`, `orgCache.ts`, `fingerprint.ts` |
| Forms | `fieldChecks.ts`, `names.ts`, `typedName.ts`, `wholeNumber.ts`, `fileName.ts`, `fileReadable.ts`, `fileSize.ts`, `labelColor.ts`, `labelPalette.ts`, `annotatorColor.ts`, `agreementStrip.ts` |

`stateDurationRows` only turns numbers into chart rows. The server computes the average time a
sample spends in each status (see [06](06-core-information-flows.md#f-statistics-aggregation)).

## AI services

### `infrastructure/sam2-service/`

A Flask app served by gunicorn with one worker and four threads, on port 5000.

- `gunicorn.conf.py` starts the checkpoint download and check as soon as the worker starts
  (`post_worker_init`).
- `app.py` creates the app, registers four blueprints and returns every error as JSON. It also
  serves the routes for the whole service: `/health`, `/status`, `/stats` and `/load`. `/load`
  loads a base model before its first use.

| Module | Responsibility |
|--------|----------------|
| `routes_segment.py` | blueprint: AI Segment from points or a box (`/segment/*`), keyframe seeds for Track, `/masks/union`, `/session/release` |
| `routes_video.py` | blueprint: Propagate sessions (`/video/init`, `/video/add_prompt`, `/video/propagate` and its status and cancel routes, `/video/get_mask`, `/video/close`, `/video/limit`, `/video/status`) |
| `routes_finetune.py` | blueprint: SAM2 fine-tuning, the model list, uploads, downloads, activation, deletion, `/training/current` |
| `routes_detector.py` | blueprint: YOLOX training, its models, and detection |
| `http_helpers.py` | reading request input, responses that several routes share, and the status, cancel and finish routes of each kind of training |
| `error_codes.py` | the codes an error reply gives next to its message, which the backend reads |
| `model_loading.py` | the base SAM2 models (large and small, image and video), loaded on demand; whether the checkpoints are ready |
| `gpu_watch.py` | after an error, checks that the GPU still works; when it does not, the worker exits and gunicorn starts a new one |
| `checkpoints.py` | downloads checkpoints and checks their SHA-256 before any load |
| `memory.py` | free VRAM and RAM, and the minimum kept free before a new session starts |
| `predictor_pool.py` | the pool of image predictors that AI Segment sessions lease |
| `video_sessions.py` | Propagate sessions, and how many frames a new one may have |
| `propagation.py` | propagation jobs in a background thread, one at a time on the GPU |
| `jobs.py` | one job registry for SAM2 fine-tunes and YOLOX trainings, and the single training slot |
| `model_store.py` | trained and uploaded models on the `SAM2_FINETUNE_DIR` volume |
| `model_files.py` | reads an uploaded checkpoint safely (`weights_only=True`) |
| `finetune.py`, `finetune_eval.py` | SAM2 fine-tuning; the pure scoring of the fine-tuned model against the base model |
| `detector.py`, `detector_math.py` | YOLOX training and detection; the pure box arithmetic |
| `image_utils.py` | pure image, mask and polygon conversions |
| `yolox_vendor/` | a copy of the YOLOX network (Apache 2.0) |

### `infrastructure/totalseg-service/`

| Module | Responsibility |
|--------|----------------|
| `app.py` | the Flask routes: `/health`, `/structures`, `/jobs` |
| `run_job.py` | one run, in its own process |
| `outlines.py` | turns masks into one outline per piece per slice |
| `progress.py` | a run's progress as a fraction |

## Tests

### Backend

[`backend/tests/`](../backend/tests/) is a pytest suite. The backend image does not contain the
tests or the test tools, so they run in a throwaway container. The command is in
[`10-running-the-tests.md`](10-running-the-tests.md).

How the suite is set up:

- It runs the real app in the same process, against a dedicated Postgres database:
  `annotatehq_test`, or the name in `ANNOTATEHQ_TEST_DB_NAME`.
- The database is created once per test session and truncated between tests.
- [`tests/database.py`](../backend/tests/database.py) is imported first by
  [`tests/conftest.py`](../backend/tests/conftest.py). It points the app at the test database
  before anything else is loaded, so no test can reach the configured database.
- Shared helpers (accounts, projects, saving annotations, uploads) are in
  [`tests/helpers.py`](../backend/tests/helpers.py).

Kinds of test file:

- **Unit files with no database** test the pure building blocks. Among them are
  `test_unit_logic.py` (kappa, IoU, transition tables), `test_export_formats.py` (COCO
  converters), `test_media_validation.py` (upload sniffing and file names),
  `test_tracking_plan.py`, `test_tracking_quality.py` and `test_tracking_join.py`.
- **HTTP integration tests** make up the other files, one file per feature: auth, access, blind
  annotation, assignments, reviews, agreement, the final set, media, CT scans, exports,
  tracking, detection, the sample lifecycle.
- `test_sam2_gateway.py` tests how the SAM2 forwarder maps errors, through an httpx
  `MockTransport`, with no live AI service.
- `test_ai_routes.py` tests the AI route handlers with the gateway mocked.

### AI service tests

Each service has its own pytest files beside its modules (`test_*.py` in
`infrastructure/sam2-service/` and `infrastructure/totalseg-service/`). They need no model and
no GPU.

### Frontend

The unit tests use [Vitest](https://vitest.dev) and React Testing Library:

- Run them with `npm test`. The config is in [`vite.config.ts`](../frontend/vite.config.ts).
- The jsdom setup is in [`src/test/setup.ts`](../frontend/src/test/setup.ts).
- `renderWithProviders` and `flushPending` are in
  [`src/test/render.tsx`](../frontend/src/test/render.tsx).

Each test file sits next to the code it tests (`*.test.ts` or `*.test.tsx`). Tests cover the
editor stores, the pure `lib/` helpers, the hooks, the editor page and its parts, and the
dashboard pages.

`npm run typecheck` type-checks the app, the unit tests, the e2e specs and the config files,
each with its own `tsconfig.*.json`. `npm run build` checks the app only.

### End-to-end

A [Playwright](https://playwright.dev) suite in [`frontend/e2e/`](../frontend/e2e/)
(`npm run test:e2e`) drives a real Chromium against the running Docker stack: nginx on `:3000`,
then `/api`, FastAPI and Postgres. There is one spec file per area:

| Spec | What it checks |
|------|----------------|
| `smoke.spec.ts` | register, reach the dashboard and create an organization; the session is in a cookie scripts cannot read, and nothing in localStorage grants access |
| `editor.spec.ts` | draws a point, a rectangle and a polygon and moves one, and checks that each annotation is saved through the API; saving while a polygon is being extended keeps it; a save from an out-of-date page is refused and the person chooses; leaving while Mark Complete waits on a save keeps the work |
| `editor-ux.spec.ts` | Escape closes the editor's dialogs; the back arrow returns to the sample's dataset; double-click resets zoom; unsaved work blocks navigation until confirmed |
| `keyframes.spec.ts` | fps sampling picks the right frames on a real transcoded video, and the A and D keys move between them |
| `create-clips.spec.ts` | Create clips makes a sample of the places an event was tagged |
| `text-mode.spec.ts` | Text mode writes on a frame, and the text stays |
| `tracking.spec.ts` | Track starts a run from what was drawn, and the run can be stopped (no AI service needed) |
| `finetune-layers.spec.ts` | which layer of annotations each sample contributes to a fine-tune |
| `ct-scans.spec.ts` | a CT scans workspace takes only scans, and every page and panel speaks of slices, numbered from 1; Polygon, Paint and Erase on the three views; slice marks; Text mode; measurements; TotalSegmentator's progress in the run strip; AI Segment and Track on slices; review, final set, statistics and exports of a CT sample; a COCO file from one CT sample loaded into another |
| `review.spec.ts` | a reviewer sees the annotator by name and builds the final set; an annotator sees no colleague and no review controls; a sample under review is read-only for its annotator |
| `reauth.spec.ts` | deleting an organization, deleting a workspace and changing the account email ask for the password |
| `dashboard.spec.ts` | a very long sample name cannot overflow the samples table, and a label in use cannot be deleted |

### Continuous integration

[`.github/workflows/`](../.github/workflows/) runs on every pull request and every push to
`master`. The actions are pinned by commit.

`ci.yml` has six jobs:

| Job | Steps |
|-----|-------|
| Frontend | ESLint → Prettier check → type check of every project → build → unit tests → **Knip** (dead code and unused exports) |
| Backend | Ruff lint → Ruff format check → Ruff on the helper scripts → ShellCheck on every shell script → mypy → migrations apply (`alembic upgrade head`) → schema matches the models (`alembic check`) → pytest against Postgres and Redis service containers |
| SAM2 service | Ruff lint and format check, then its tests (no model, no GPU) |
| TotalSegmentator service | Ruff lint and format check, then its tests (no model, no GPU) |
| Docker smoke test, production overlay | builds the stack and takes a video from upload to playable |
| Docker smoke test, local setup | the same, with the base compose file only, as the README describes |

`e2e.yml` runs the Playwright suite against the Docker stack in production mode.

Linting and formatting are enforced: Ruff for Python, ESLint and Prettier for the frontend. Knip
fails the build on unused files, exports or dependencies.
