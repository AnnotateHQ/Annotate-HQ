# 1. System Architecture

## Processes and how they communicate

Each part below is a separate process. In the Docker stack, nginx is the only way in from outside.
It serves the built frontend and proxies `/api` to the backend.

### Browser SPA

The frontend is a React 19 single-page app built with Vite and TypeScript.

- **Development:** it can run on `:5173` (Vite), which proxies `/api` to the backend on `:8000`
  ([`frontend/vite.config.ts`](../frontend/vite.config.ts)).
- **Docker stack:** nginx serves it as a static build on `:3000` and reverse-proxies `/api` to the
  backend container ([`frontend/nginx.conf`](../frontend/nginx.conf)).

Some requests have a large body: a frame, a clip or a training set for the AI service, or a save.
Before nginx reads such a body, it asks the API whether the access token is valid
(`/api/internal/token-check`, [`routes/internal.py`](../backend/src/routes/internal.py)). A body
from someone who is not signed in is refused without being read. A video upload is passed on as
it arrives, and the API checks the token before it reads the body.

The browser renders everything from API responses. The only secret it keeps is the access token,
in memory. The refresh token is an HttpOnly cookie that the browser manages.

Browser storage has only conveniences, all under keys that start with `annotatehq.`
([`lib/safeStorage.ts`](../frontend/src/lib/safeStorage.ts)):

- the session hint `annotatehq.session`. It only means "this browser had a session, so try a
  refresh on the next page load" ([`stores/authStore.ts`](../frontend/src/stores/authStore.ts)),
- the time of the last sign-in, so other tabs notice it,
- the start time of a video being processed, for its progress estimate,
- layout choices such as the sidebar and the CT views.

See [04](04-auth-and-authorization.md#browser-storage) for the full list.

Video is played with **HLS.js**. It fetches `.m3u8` playlists and `.ts` segments from the
backend's media routes, and every request sends the access token (`authorizeHlsRequest` in
[`lib/hls.ts`](../frontend/src/lib/hls.ts)).

Firefox is not supported. After a seek, it does not show the picture of a video's keyframes. In
Firefox the app shows a notice at the top of every page
([`components/layout/BrowserNotice.tsx`](../frontend/src/components/layout/BrowserNotice.tsx)).
Use Edge, Chrome or Safari. See [07-frontend-architecture.md](07-frontend-architecture.md).

### FastAPI backend

The backend is a single async ASGI app defined in
[`backend/src/main.py`](../backend/src/main.py). It:

- mounts every router under `/api`,
- wraps requests in a middleware stack ([`middleware.py`](../backend/src/middleware.py); the order
  is in [03](03-request-lifecycle.md#1-middleware-stack-backendsrcmainpy-backendsrcmiddlewarepy)),
- checks the database connection at startup, and closes the database pool, the Redis client and
  the AI service client at shutdown (the `lifespan` context manager),
- exposes a liveness probe, `/api/health`, and a readiness probe, `/api/health/ready`.

Liveness only says that the process runs. Readiness also checks that the database and Redis
answer. The backend's healthcheck in `docker-compose.yml` calls the readiness probe.
`/api/health/ready/detail` gives the result of each check, to superusers only.

The interactive API documentation (`/api/docs`) is served only in development mode
(`ANNOTATEHQ_DEBUG=true`).

The backend keeps no state between requests other than what it stores in Postgres, Redis and the
shared `uploads/` and `hls/` folders. It scales horizontally as long as every API process sees
the same folders. The production overlay runs four uvicorn workers.

### PostgreSQL: durable system of record

Postgres stores all domain data. The code reaches it only through SQLAlchemy's async engine
([`backend/src/db/engine.py`](../backend/src/db/engine.py)) with a connection pool. A connection
pool is a set of open connections that each process reuses. The settings are:

| Setting | Value | Set in |
|---|---|---|
| `pool_size` | 8 | `config.py` |
| `max_overflow` | 7 | `config.py` |
| `pool_pre_ping` | `True` | `db/engine.py` |
| `pool_timeout` | 30 s | `db/engine.py` |

That is at most 15 connections per process. Production runs four API processes, the tracker
and two video-worker processes, so in theory up to 105 connections, just above Postgres's
default limit of 100. A request
that waits 30 s for a free connection gets `503` "The server is busy" with a `Retry-After` header
(`server_busy` in `main.py`).

The code depends on these Postgres features:

- `JSONB`, for annotation geometry and review regions,
- native `ENUM` types, for sample status and annotation type,
- **transaction-scoped advisory locks**, to serialise concurrent writers to the same sample
  ([`backend/src/services/_locks.py`](../backend/src/services/_locks.py)).

### Redis: ephemeral coordination

Redis has five independent uses, on two Redis servers. The video job queue has a server of its
own (`broker`). Of the two, the video worker can reach only `broker`.

The API reaches the main Redis through one shared client
([`backend/src/redis_client.py`](../backend/src/redis_client.py)). The client gives up on a
command after two seconds, so a Redis that stalls counts as down.

The uses react differently when Redis is down:

- **Fails open:** the check is skipped and the request goes through.
- **Fails closed:** the request is refused.

The table describes production. In development mode (`ANNOTATEHQ_DEBUG=true`), the revocation
list, the password re-check count and the AI session check also fail open, so a developer without
Redis is not locked out.

| Use | What it does | Redis down |
|---|---|---|
| Rate limiting | A sliding-window counter per client, in `RateLimitMiddleware` ([`backend/src/middleware.py`](../backend/src/middleware.py)). Separate budgets for failed sign-ins, token refresh, uploads and reprocessing, exports, adding members, video streams, and everything else. See [04](04-auth-and-authorization.md#security-posture-auth--upload-surface). | Fails open. Nothing is limited, and the limiter tries Redis again after 30 s. |
| Refresh-token revocation | Logout and refresh rotation store revoked JWT IDs (`jti`): signed-out tokens and every token already used once ([`backend/src/services/token_revocation.py`](../backend/src/services/token_revocation.py)). | Fails closed. A token refresh gets `503` "briefly unavailable" and no new token (`_revocation_store_down` in [`backend/src/routes/auth.py`](../backend/src/routes/auth.py)). The browser treats this as a temporary failure. It keeps the session and tries again on a later request. |
| Password re-check counts | How many wrong passwords each sign-in session has given when an action asks for the password again ([`backend/src/services/reauth.py`](../backend/src/services/reauth.py); see [04](04-auth-and-authorization.md)). | Fails closed. The action gets `503`. |
| Video job queue | The API hands each transcode job to the Celery worker through the `broker` Redis (`ANNOTATEHQ_BROKER_URL`). Where that is not set, as in the tests, the main Redis is used. See below. | With the queue down, the job runs inside the API process in development. On a server, the upload is kept and marked as not processed, and the request gets `503`. |
| AI session ownership | Which user owns each SAM2 session, so no one can use another person's session ([`backend/src/services/sam2_gateway.py`](../backend/src/services/sam2_gateway.py)). | Fails closed. AI requests that use a session get `503`. |

### ffmpeg: video processing

The media services run ffmpeg as a subprocess
([`services/media_service.py`](../backend/src/services/media_service.py),
[`services/video_pipeline.py`](../backend/src/services/video_pipeline.py)). They use it to:

- probe metadata,
- check the source and the finished streams,
- transcode an uploaded video into multi-resolution **HLS**,
- generate thumbnails.

The tracking worker also uses ffmpeg. It decodes frames from the stored 720p stream, which the
platform encoded itself ([`services/stream_frames.py`](../backend/src/services/stream_frames.py)).
It never opens an uploaded file.

AI Segment in the editor does not use ffmpeg. The browser draws the frame shown on a canvas and
sends it as a JPEG image
([`AISegmentTool.tsx`](../frontend/src/components/editor/AISegmentTool.tsx)). Propagate,
fine-tuning and Detect capture frames in the browser too, with `captureFrameAsBase64` in
[`lib/frameCapture.ts`](../frontend/src/lib/frameCapture.ts).

### Celery worker: off-process video processing

On upload or reprocess, the API puts the transcode job on the job queue. A **Celery worker** takes
it ([`workers/video_tasks.py`](../backend/src/workers/video_tasks.py), which runs `process_video`
in [`services/video_pipeline.py`](../backend/src/services/video_pipeline.py)). The heavy ffmpeg
work therefore runs outside the API process. The same worker also makes missing thumbnails.

The dispatch helper is `_dispatch_processing` in
[`routes/media.py`](../backend/src/routes/media.py). When it cannot reach the queue, what it does
depends on the mode:

- **Development:** it falls back to an in-process FastAPI background task. Encodes run one at a
  time inside the API process, and later uploads wait their turn.
- **Server:** it does not fall back. Otherwise ffmpeg would open the uploaded file in the process
  that has the JWT secret and the main database account. The upload is kept, the dataset page
  says that it could not be queued, and the caller gets `503`. Reprocess starts the job once the
  queue is back.

`ANNOTATEHQ_INPROCESS_FALLBACK` overrides the mode. When the queue is up but the worker is down
(for example, because its start check refused its account), jobs wait in the queue until the
worker is back.

The worker shares the `uploads/` and `hls/` storage and writes status back to Postgres.

The worker's database account:

- On a server, it signs in as its own restricted account, `annotatehq_worker`
  ([`db/worker_role.py`](../backend/src/db/worker_role.py)). The database setup creates it
  when `ANNOTATEHQ_WORKER_DB_PASSWORD` is set: `10-app-role.sh` on a new database,
  `infrastructure/scripts/ensure-app-db-role.sh` on an existing one. The worker uses it when `ANNOTATEHQ_WORKER_DATABASE_URL`
  names it.
- In server mode, the worker refuses to start on any account that can do more.
- The development stack sets neither variable, so there the worker uses the main database
  account.
- The worker checks its account before it starts (`python -m src.cli worker-check`).

The worker is given no signing secret. `ANNOTATEHQ_VIDEO_WORKER=true` makes it generate a random
one.

### Tracking worker: AI runs on the server

The tracking worker is a process of its own (`tracker`, started with
`python -m src.workers.tracker`). A run therefore needs no open browser and survives a restart of
the API. The worker runs four loops concurrently. Each loop reads its work from its own table.

| Loop | Module | Work |
|------|--------|------|
| Tracking | [`workers/tracker.py`](../backend/src/workers/tracker.py) and its four helper modules | Track: follows every object of a sample through its video with SAM2 |
| Detection | [`workers/detector.py`](../backend/src/workers/detector.py) | Detect: runs trained YOLOX detectors over a sample's frames |
| Segmentation | [`workers/segmenter.py`](../backend/src/workers/segmenter.py) | TotalSegmentator on a CT scan |
| Export | [`workers/exporter.py`](../backend/src/workers/exporter.py) | Export for training: a workspace's frames and labels in a ZIP, written to `uploads/` ([17](17-training-export.md)) |

How a tracking run works:

1. It goes through its frames one chunk at a time. A chunk is as many frames as fit in the AI
   service's memory.
2. It reads frames from the stored 720p stream and sends them to the SAM2 service.
3. It goes forward only, from the first frame each object is drawn on to the end of the frame
   range.
4. It writes its progress after each chunk, in one transaction. A restart loses at most the chunk
   in progress.
5. As each chunk is stored, two shapes of the same label that lie one inside the other on a
   frame are joined into one outline (`tracking_join`). Frames where the person drew that label
   stay as drawn. Nothing the model found is removed.

Runs of different people take turns, chunk by chunk.
[`services/tracking_eta.py`](../backend/src/services/tracking_eta.py) uses those turns to work out
how long each run will take. See [11-tracking-and-clips.md](11-tracking-and-clips.md).

### SAM2 service: optional AI segmentation, propagation and training

The SAM2 service is a separate Flask app (`infrastructure/sam2-service/`). It runs the Segment
Anything 2 model, on a GPU when there is one. It also fine-tunes SAM2 on a workspace's shapes, and
trains and runs YOLOX object detectors.

- In its container, gunicorn (a Python web server) serves it on port 5000 with one worker and four
  threads ([`infrastructure/sam2-service/Dockerfile`](../infrastructure/sam2-service/Dockerfile)).
- The backend reaches it at `http://sam2:5000`.
- In development, the compose file also publishes it on this machine at `127.0.0.1:5001`.
  Production publishes nothing.
- The base compose file asks Docker for an NVIDIA GPU. `docker-compose.cpu.yml` removes that
  request, and the service then runs on the CPU, which is much slower.

The browser never calls the service directly. The backend's AI routes
([`routes/ai.py`](../backend/src/routes/ai.py)) check permissions and forward each request
through [`services/sam2_gateway.py`](../backend/src/services/sam2_gateway.py). The tracking and
detection workers call it through
[`services/tracking_ai.py`](../backend/src/services/tracking_ai.py). Everything else in the
platform works without it.

**Checkpoint check.** When the service starts, it downloads its model checkpoint in the background
and checks it against the published SHA-256
([`checkpoints.py`](../infrastructure/sam2-service/checkpoints.py)). A checkpoint is a PyTorch
file, and loading one runs the code it contains, so a file that does not match is never loaded.
Until the check passes, `/health` answers `503`, and model loads are refused immediately.

**GPU failure.** If the GPU stops working (after a driver reset, for example), every later GPU
call in that process fails. The service then answers `503` "restarting" and its worker exits.
gunicorn starts a new worker with a fresh GPU context
([`gpu_watch.py`](../infrastructure/sam2-service/gpu_watch.py)).

The service's modules are listed in [02](02-code-structure.md#ai-services).

### TotalSegmentator service: organs on CT scans

The TotalSegmentator service is a second Flask app (`infrastructure/totalseg-service/`), used
only in CT scans workspaces. It runs TotalSegmentator's "total" task, which is licensed for any
use, on a whole scan. It finds organs, bones, vessels and muscles, and returns them as outlines on
each slice.

- It reads the scan's voxels from the streams folder, read-only.
- It starts each run as a separate process (`run_job.py`).
- It sends nothing outside the machine.
- Only the backend reaches it, at `http://totalseg:5000`. The API asks it for the list of
  structures, and the segment worker sends it the runs.
- Its port is not published.

## Local development topology

`infrastructure/docker/docker-compose.yml` runs the whole stack in Docker:

- `postgres`
- `redis`
- `broker`, the video job queue
- `storage-init`, a one-off step described below
- `backend`
- `celery`, the video worker
- `tracker`, the AI runs
- `frontend`, nginx on `:3000`
- `sam2`
- `totalseg`

Every long-running service restarts by itself. All of them have `restart: unless-stopped`, except
`sam2`, which has `restart: always`. With its GPU reservation, `sam2` can otherwise fail to come
back when Docker starts. The production overlay sets `always` on every long-running service. After
a host sleep or reboot, Docker brings the stack back by itself. A service stopped by hand stays
stopped until `docker compose up -d`.

Notes on the compose setup:

- **Networks.** Five networks limit what each container can reach:

  | Network | Members |
  |---|---|
  | `default` | nginx and the API (and the HTTPS proxy in production) |
  | `data` | the API, the tracking worker, the database and Redis |
  | `ai` | the API, the tracking worker and the two AI services |
  | `queue` | the API and the job queue |
  | `jobs` | the video worker, the job queue and the database only |

  `queue` and `jobs` have no internet access. The video worker, which opens every uploaded file
  with ffmpeg, is the most isolated. It signs in to the queue as its own account, which may only
  queue and take jobs. On a server, it signs in to the database as an account that may read datasets
  and samples and write only their processing columns. In the development stack it uses the main database account.
- **One image.** `backend`, `celery`, `tracker` and `storage-init` share one image. The `backend`
  service builds it, and it is named after the Compose project
  (`${COMPOSE_PROJECT_NAME:-docker}-backend`). Only `backend` runs the image's entrypoint, which
  applies the database migrations before the API starts (`backend/entrypoint.sh`). The others
  clear the entrypoint, so two migration runs never start at once.
- **Source mounts.** In development, the source folders are bind-mounted and the API runs with
  `--reload`. The video worker and the tracker mount the source read-only.
- **Storage folders.** `uploads/` and `hls/` are bind-mounted from `backend/`. A fresh download
  has neither folder. On Linux, Docker creates a missing folder as owned by root, and the non-root
  container user cannot write to it. The one-off `storage-init` service fixes this. It uses the
  same image, runs as root before the backend starts, and makes the container user the owner of
  the two folders when that user cannot write them. On Docker Desktop (Windows, Mac) the folders
  are already writable, and it does nothing. The production overlay (`docker-compose.prod.yml`)
  replaces these folders with named volumes. The image creates `/app/uploads` and `/app/hls`
  owned by the `annotatehq` user.
- **Server overlays.** Two more overlays exist for servers: `docker-compose.tls.yml` (Caddy in
  front, with a Let's Encrypt certificate) and `docker-compose.aws.yml` (logs to CloudWatch). See
  [09-aws-step-by-step.md](09-aws-step-by-step.md) and "Logs" in
  [08-deployment.md](08-deployment.md#logs).

Configuration comes from the environment through
[`backend/src/config.py`](../backend/src/config.py): `ANNOTATEHQ_*` environment variables and an
`.env` file. In production mode (`ANNOTATEHQ_DEBUG=false`), startup refuses the values this
repository ships (`assert_production_ready` in `config.py`):

- a published or short JWT secret,
- a database URL with development defaults,
- Redis or job queue URLs with the development passwords,
- the bundled Redis or job queue named without its password,
- a job queue URL that is unset or names the main Redis.

## Trust boundaries

```mermaid
flowchart TB
    subgraph Public
      Browser
    end
    subgraph "Backend trust zone"
      NGINX[nginx]
      API
      PG
      REDIS
      AI[AI services]
    end
    Browser -->|"static files and /api"| NGINX
    NGINX --> API
    API --> PG
    API --> REDIS
    API --> AI
```

The browser is **untrusted**. Every state-changing path goes through authentication
(`get_current_user`) and resource authorization (`authorize_*` in
[`dependencies.py`](../backend/src/dependencies.py)) before any service runs. See
[04-auth-and-authorization.md](04-auth-and-authorization.md).

Postgres, Redis and the AI services are never exposed to the client. The AI services have no
authentication of their own, so every call to them goes through the backend.
