# Annotate HQ documentation

These documents explain how Annotate HQ is built and how to run it. They cover the services, how a
request passes through them, the data model, the frontend, deployment and the tests. There are
also user guides for the larger features. The technical documents link to the source files.

Annotate HQ is an annotation platform for videos and CT scans:

- Managers turn videos and scans into datasets, and assign annotators and reviewers to samples.
- Annotators draw labels frame by frame on a video, or slice by slice on a scan. They do not see
  each other's work.
- Reviewers check every layer and raise issues.
- The system measures how closely the annotators agree.
- AI tools draw shapes for people to check: SAM2 segmentation, Propagate, Track, object detection,
  and TotalSegmentator on CT scans.

## The documents

| # | Document | What it covers |
|---|----------|----------------|
| 1 | [01-system-architecture.md](01-system-architecture.md) | The running services and how they talk to each other |
| 2 | [02-code-structure.md](02-code-structure.md) | Where each kind of code lives, and which layer may call which |
| 3 | [03-request-lifecycle.md](03-request-lifecycle.md) | What happens, step by step, when an HTTP request arrives |
| 4 | [04-auth-and-authorization.md](04-auth-and-authorization.md) | Identity, organization roles, sample roles and blind annotation |
| 5 | [05-data-model.md](05-data-model.md) | The entities, their relationships, cascades and the status state machine |
| 6 | [06-core-information-flows.md](06-core-information-flows.md) | End-to-end traces: annotating, assigning, reviewing, agreement, video |
| 7 | [07-frontend-architecture.md](07-frontend-architecture.md) | How the React app fetches data, caches it and keeps state |
| 8 | [08-deployment.md](08-deployment.md) | Backups and logs on a server, and graphics cards |
| 9 | [09-aws-step-by-step.md](09-aws-step-by-step.md) | Putting Annotate HQ on AWS EC2 step by step, and updating it |
| 10 | [10-running-the-tests.md](10-running-the-tests.md) | Running the backend, AI service and frontend tests, and what CI runs |
| 11 | [11-tracking-and-clips.md](11-tracking-and-clips.md) | Tracking objects through a whole video, and samples made of clips |
| 12 | [12-text-on-frames.md](12-text-on-frames.md) | Writing text on frames in Text mode |
| 13 | [13-object-detection.md](13-object-detection.md) | Training a YOLOX detector and running it over a sample's frames |
| 14 | [14-ct-scans.md](14-ct-scans.md) | Annotating CT scans: upload, the slice viewer, measurements, TotalSegmentator, exports |
| 15 | [15-settings-reference.md](15-settings-reference.md) | Every setting that the stack, the backend and the AI services read, with defaults |
| 16 | [16-fine-tuning.md](16-fine-tuning.md) | Fine-tuning SAM2 on the Models page, pairing and managing models |
| 17 | [17-training-export.md](17-training-export.md) | Export for training: the frames with text and COCO labels, split by video |
| 18 | [18-insights.md](18-insights.md) | Insights: what the events, objects and texts say about the videos |

Where to begin:

- New to the code: read 1, 2 and 3, then 10 before your first change.
- Setting up a server: read 8, or 9 on AWS, and 15 for the settings.

## Architecture overview

The frontend is a React single-page app. It talks to a FastAPI backend over a JSON API under
`/api`. Requests go through the nginx container that serves the app.

The backend has four layers: **routes → dependencies → services → models**.

- Routes handle HTTP.
- The guards in `dependencies.py` and `services/access.py` decide who may do what.
- Services contain the business logic and do most of the database access.
- Models are the Postgres tables.

The API works with these services:

| Service | What it does |
|---|---|
| Postgres | Stores the data |
| Redis | Rate limiting, the list of revoked sign-in tokens, the count of wrong passwords per sign-in session when the app asks for the password again, and the owner of each AI session |
| Job queue | A second Redis, shared only with the video worker |
| Video worker | Celery and ffmpeg. Turns uploaded videos into HLS streams, and uploaded CT scans into volumes that the slice viewer reads |
| Tracker | Runs Track, Detect and TotalSegmentator runs on the server, one chunk at a time |
| SAM2 AI service | Segmentation, Propagate, fine-tuning and object detectors |
| TotalSegmentator service | Finds organs on CT scans |

The main access rule, that annotators work blind and reviewers see everything, is defined in
[`services/access.py`](../backend/src/services/access.py).

## Conventions

- `path/to/file.py:line` is a link into the repository.
- Mermaid diagrams render on GitHub.
- "Route" means a path operation in `backend/src/routes/`. "Service" means a function in
  `backend/src/services/`.
