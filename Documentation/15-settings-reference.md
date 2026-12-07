# Settings reference

This page lists every setting Annotate HQ reads from its environment, with its default and what it
does. Most installations set only the values under REQUIRED in
[`.env.production.example`](../infrastructure/envs/.env.production.example) and leave the rest at
their defaults.

## How a setting reaches a service

1. You write the setting in `infrastructure/docker/.env`, the settings file next to the compose
   files. The template is `infrastructure/envs/.env.production.example`. Docker Compose reads
   `.env` from the folder of the first compose file, whichever folder you run it from.
2. Compose puts the values into the compose files. `${NAME:-default}` uses the default when `NAME`
   is not set.
3. A container sees only the variables listed under its service's `environment:` in a compose
   file. A line in `.env` that no compose file names reaches no container.

The tables below show, for each service setting, whether the bundled compose files pass it. To set
one that they do not pass:

1. Add it in a compose file of your own, for example:

   ```yaml
   # infrastructure/docker/docker-compose.local.yml
   services:
     backend:
       environment:
         ANNOTATEHQ_ACCESS_TOKEN_EXPIRE_MINUTES: "30"
         ANNOTATEHQ_TRACKING_CHUNK_FRAMES: "300"
     sam2:
       environment:
         - SAM2_IMAGE_SESSION_TTL=900
   ```

2. Add that file to every command with one more `-f`:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.local.yml up -d
   ```

Values made only of letters, digits, `-` and `_` are safe everywhere. The passwords below must use
only those characters, because they are written into URLs, where `@`, `/` and `:` have a special
meaning.

## The stack (read by Docker Compose)

The compose files read these variables and turn them into the containers' settings.

| Variable | Default | What it does |
|---|---|---|
| `ANNOTATEHQ_DEBUG` | `true` in `docker-compose.yml`, `false` with `docker-compose.prod.yml` | Development mode (`true`) or server mode (`false`). Passed to the API, the video worker and the tracker. See `ANNOTATEHQ_DEBUG` under "Backend" for everything it changes. |
| `ANNOTATEHQ_JWT_SECRET_KEY` | `dev-only-change-in-production` | The key that signs every sign-in token. Server mode refuses this default, any other value published in the repository, and any value shorter than 32 characters. Generate one with `python3 -c "import secrets; print(secrets.token_urlsafe(64))"`. |
| `POSTGRES_PASSWORD` | `annotatehq_dev`. Required with `docker-compose.prod.yml` | Password of the database administrator account, `annotatehq`. Used for backups and administration, never by the app. Postgres reads it only when it creates the database. |
| `ANNOTATEHQ_APP_DB_PASSWORD` | empty | Password of `annotatehq_app`, the ordinary account the API signs in with. If it is set before the database first starts, the database creates the account (`infrastructure/postgres/10-app-role.sh`). On a database that already has data, `infrastructure/scripts/ensure-app-db-role.sh` creates it. When empty, the app signs in as the administrator. |
| `ANNOTATEHQ_DATABASE_URL` | `postgresql+asyncpg://annotatehq:annotatehq_dev@postgres:5432/annotatehq` | The database of the API and the tracker. On a server, use `annotatehq_app` and its password. |
| `ANNOTATEHQ_WORKER_DB_PASSWORD` | empty | Password of `annotatehq_worker`, the video worker's account. This account may read datasets and write their processing state, and nothing else. It is created the same way as `annotatehq_app`. |
| `ANNOTATEHQ_WORKER_DATABASE_URL` | `ANNOTATEHQ_DATABASE_URL` | The video worker's database URL, with `annotatehq_worker`. In server mode the worker refuses to start with an account that can read the user accounts, so a server must set it. |
| `REDIS_PASSWORD` | `annotatehq_dev_redis` | Password of the main Redis, which stores revoked sign-in tokens, rate limiter counts, wrong-password counts and AI session owners. Server mode refuses the default. |
| `ANNOTATEHQ_REDIS_URL` | `redis://:${REDIS_PASSWORD}@redis:6379/0` | The API's Redis. Set it only for a Redis outside the stack. |
| `BROKER_PASSWORD` | `annotatehq_dev_broker` | Password of the video job queue (the `broker` service, a second Redis), used by the API. Server mode refuses the default. |
| `BROKER_WORKER_PASSWORD` | `annotatehq_dev_broker_worker` | Password of the queue's `worker` account, used by the video worker. This account may queue and take jobs, and nothing else. Server mode refuses the default. |
| `ANNOTATEHQ_BROKER_URL` | `redis://:${BROKER_PASSWORD}@broker:6379/0` | The API's job queue URL. Leave it unset unless the queue has another name. |
| `ANNOTATEHQ_WORKER_BROKER_URL` | `redis://worker:${BROKER_WORKER_PASSWORD}@broker:6379/0` | The video worker's job queue URL. The video worker and the tracker also get it as their Redis URL: the video worker to pass the startup checks, the tracker to read who is using AI from the editor. |
| `ANNOTATEHQ_CORS_ORIGINS` | `["http://localhost:5173","http://localhost:3000","http://localhost"]` | The web addresses the site is served from, as a JSON list, for example `["https://annotate.example.com"]`. List only addresses you control. |
| `ANNOTATEHQ_ALLOW_REGISTRATION` | empty: open in development mode, closed in server mode | `true` opens the Register page and `false` closes it, in either mode. |
| `ANNOTATEHQ_RATE_LIMIT_ENABLED` | `true` | The per-address limits on sign-in and on other requests. Turn it off only for automated tests that send every request from one address. |
| `ANNOTATEHQ_TRUSTED_PROXIES` | `["${ANNOTATEHQ_DOCKER_SUBNET}","127.0.0.1/32"]` | Addresses allowed to give the real client address in `X-Forwarded-For`, as a JSON list of addresses or ranges. Behind a load balancer, add its network range and keep the first two entries. Never add a public range. |
| `ANNOTATEHQ_DOCKER_SUBNET` | `172.28.0.0/24` | Address range of the stack's `default` network, which has the proxy, nginx and the API. Change it only if it overlaps a network already on the machine. The change applies only before the stack's networks are created, or after a `docker compose down`. |
| `ANNOTATEHQ_FRONTEND_BIND` | `127.0.0.1` | The interface that port 3000 listens on. Keep the default for a proxy on the same machine. Behind a load balancer on another machine, set this server's private address. |
| `ANNOTATEHQ_MAX_UPLOAD_GB` | `20` | Largest upload, in whole gigabytes (1 to 1024). Read by the API and by the frontend container. The frontend container writes it into nginx's `client_max_body_size`, so the two limits always match. |
| `ANNOTATEHQ_TRANSCODE_TIMEOUT_SECONDS` | `3600` | The minimum time one quality's ffmpeg encode may run (at least 60). A long video gets more time automatically: 6 seconds per second of video, up to 24 hours. The 2160p quality gets double. |
| `ANNOTATEHQ_BACKEND_MEM_LIMIT` | `6g` | Memory limit of the API container (`docker-compose.prod.yml` only). |
| `ANNOTATEHQ_WORKER_MEM_LIMIT` | `10g` | Memory limit of the video worker (`docker-compose.prod.yml` only). Sized for 4K uploads. `4g` suits a 16 GB machine where nobody uploads 4K. |
| `ANNOTATEHQ_TRACKER_MEM_LIMIT` | `6g` | Memory limit of the tracker (`docker-compose.prod.yml` only). |
| `ANNOTATEHQ_TOTALSEG_MEM_LIMIT` | `16g` | Memory limit of TotalSegmentator (`docker-compose.prod.yml` only). One run on a whole scan takes several GB. |
| `ANNOTATEHQ_SAM2_MEM_LIMIT` | `24g` | Memory limit of the AI service (`docker-compose.prod.yml` only). The service's memory check (`SAM2_MIN_FREE_RAM_MB`) counts free memory under this limit, so close to the limit, new sessions get "busy, retry". Raise it on a machine without a graphics card that trains large models. |
| `ANNOTATEHQ_DOMAIN` | none. Required with `docker-compose.tls.yml` | The domain name that the bundled https proxy (Caddy) answers to and gets a certificate for. |
| `AWS_REGION` | none. Required with `docker-compose.aws.yml` | The region that CloudWatch Logs are written to. |
| `CLOUDWATCH_LOG_GROUP` | `/annotatehq/app` | The CloudWatch log group (`docker-compose.aws.yml`). |
| `TOTALSEG_DEVICE` | `auto` | Passed to TotalSegmentator. See "TotalSegmentator" below. |
| `TOTALSEG_THREADS` | `4` | How many processes TotalSegmentator uses to prepare a scan and write its result. Passed to it as `nnUNet_def_n_proc`. Fewer processes use less memory and take more time. |
| `SAM2_MIN_FREE_VRAM_MB`, `SAM2_MIN_FREE_RAM_MB`, `SAM2_MAX_VIDEO_FRAMES`, `SAM2_RESEARCH_MODELS` | unset | Passed to the AI service. See "AI service (SAM2)" below. |
| `COMPOSE_PROJECT_NAME` | the folder name, `docker` | Compose's project name. It is the prefix of the containers, the volumes (`docker_pgdata`) and the backend image (`docker-backend`). Two copies of the stack on one machine need different names. |

## Backend (API, video worker, tracker)

`backend/src/config.py` reads these settings, each with the prefix `ANNOTATEHQ_`. The API, the
video worker (`celery`) and the tracker run the same image and read the same settings. Outside
Docker, for example in CI, the backend also reads a `.env` file in its working folder.

The "Passed" column shows whether the bundled compose files give the setting from `.env` to the
containers.

| Variable | Default in the code | Passed | What it does |
|---|---|---|---|
| `ANNOTATEHQ_DEBUG` | `false` | yes | Server mode (`false`) changes these things: the startup checks refuse published secrets and passwords (the signing key; a database URL containing `localhost`, `127.0.0.1`, `annotatehq_dev` or `CHANGE_ME`; the Redis and queue passwords); sign-up is closed unless opened; the sign-in cookie is `__Host-annotatehq_refresh`, sent over https only; the API sends `Strict-Transport-Security`; when Redis fails, sign-in checks are refused instead of passed; logs are JSON lines; the API documentation pages are off. Development mode (`true`) does the opposite, and serves the API documentation at `/api/docs`. |
| `ANNOTATEHQ_DATABASE_URL` | `postgresql+asyncpg://annotatehq:annotatehq_dev@127.0.0.1:5432/annotatehq` | yes | The database. |
| `ANNOTATEHQ_REDIS_URL` | `redis://127.0.0.1:6379/0` | yes | The main Redis. |
| `ANNOTATEHQ_BROKER_URL` | empty, which means the main Redis | yes | The video job queue. Server mode requires it, with a password, on a different server from the main Redis. |
| `ANNOTATEHQ_INPROCESS_FALLBACK` | unset: on in development mode, off in server mode | no | When the job queue cannot be reached, convert an upload inside the API instead. When off, the upload is kept and marked as not processed, and Reprocess starts it once the queue is back. |
| `ANNOTATEHQ_JWT_SECRET_KEY` | `CHANGE-ME-IN-PRODUCTION` | yes | The signing key. See the stack table. The video worker and the tracker replace it with a random key of their own when they start. |
| `ANNOTATEHQ_JWT_ALGORITHM` | `HS256` | no | `HS256`, `HS384` or `HS512`. |
| `ANNOTATEHQ_ACCESS_TOKEN_EXPIRE_MINUTES` | `15` | no | Lifetime of an access token. The browser renews it with the sign-in cookie. |
| `ANNOTATEHQ_REFRESH_TOKEN_EXPIRE_DAYS` | `3` | no | Lifetime of the sign-in cookie, that is, how long someone stays signed in without using the app. |
| `ANNOTATEHQ_CORS_ORIGINS` | `["http://localhost:5173","http://localhost:5174","http://localhost:5175"]` | yes | Allowed web addresses, as a JSON list. |
| `ANNOTATEHQ_ALLOW_REGISTRATION` | unset: follows `ANNOTATEHQ_DEBUG` | yes | Opens or closes sign-up. |
| `ANNOTATEHQ_RATE_LIMIT_ENABLED` | `true` | yes | The rate limiter. |
| `ANNOTATEHQ_TRUSTED_PROXIES` | `[]` | yes | Trusted proxies, as a JSON list. |
| `ANNOTATEHQ_UPLOAD_DIR` | `uploads` | no | Folder of the uploaded files, relative to the working folder (`/app/uploads` in the image). |
| `ANNOTATEHQ_HLS_DIR` | `hls` | no | Folder of the streams, thumbnails and scan volumes (`/app/hls` in the image). |
| `ANNOTATEHQ_MAX_UPLOAD_GB` | `20` | yes | Largest upload, in GB (1 to 1024). |
| `ANNOTATEHQ_MIN_FREE_DISK_GB` | `20` | yes (API and tracker) | Disk space, in GB, an upload must leave free once it and its streams are stored. An upload that does not fit is refused (507). |
| `ANNOTATEHQ_TRANSCODE_TIMEOUT_SECONDS` | `3600` | yes (API and video worker) | Minimum time for one quality's encode, in seconds (at least 60). |
| `ANNOTATEHQ_SAM2_SERVICE_URL` | `http://localhost:5001` | fixed to `http://sam2:5000` | The AI service. |
| `ANNOTATEHQ_TOTALSEG_SERVICE_URL` | `http://localhost:5002` | fixed to `http://totalseg:5000` | TotalSegmentator. |
| `ANNOTATEHQ_TRACKING_CHUNK_FRAMES` | `500` | no | Maximum frames in one chunk of a Track run (16 to 1000). Each chunk is also limited by the memory the AI service reports free. Stops, restarts and runs taking turns happen between chunks, so long chunks make them slower. Read by the API when a run starts. |
| `ANNOTATEHQ_TRACKING_MIN_CHUNK_FRAMES` | `16` | no | The smallest chunk the tracker halves down to when the AI service runs out of memory (4 to 500, and not more than `ANNOTATEHQ_TRACKING_CHUNK_FRAMES`). Read by the tracker. |
| `ANNOTATEHQ_AGREEMENT_WORK_LIMIT` | `1000000000000000` (10^15) | no | The steps one sample's agreement may spend comparing shapes (`agreement_math.WorkBudget`). A step is about one band crossing of an outline. Past it, the shapes are compared by their boxes, then reported as not computed. Each sample of the statistics page's bulk call and of the statistics export gets half. The liver of a CT scan outlined by 5 annotators needed 34 million steps. Lower it only to stop deliberately complex shapes from keeping the server busy. |
| `ANNOTATEHQ_FINAL_SET_WORK_LIMIT` | `1000000000000000` (10^15) | no | The same for building a final set, for Insights, and for training on one sample from its editor. Past it, the build is refused with a reason. |
| `ANNOTATEHQ_SHAPE_PAIRS_LIMIT` | `1000000000000` (10^12) | no | The most pairs two annotators' shapes of one label on one frame are compared in. The pairs are kept in memory while they are sorted. |
| `ANNOTATEHQ_TRAINING_COMBINE_SECONDS` | `540` | no | The seconds a training list (fine-tuning, Export for training) may spend combining the annotators' shapes of samples with no final set. The samples not reached get a note. Keep it below 600: the proxy ends a request after 600 seconds, and the browser would get an error instead of the list. |
| `ANNOTATEHQ_TRAINING_FINAL_CHECK_SECONDS` | `300` | no | Within those, the seconds spent checking whether each final set is up to date. Past them, a sample says it was not checked. Must be below `ANNOTATEHQ_TRAINING_COMBINE_SECONDS`. |
| `ANNOTATEHQ_INSIGHTS_COMBINE_SECONDS` | `540` | no | The seconds Insights may spend combining several annotators' work. The samples not reached are left out with a note. Keep it below 600, for the same reason. |
| `ANNOTATEHQ_DB_POOL_SIZE` | `8` | no | Database connections each process keeps open. |
| `ANNOTATEHQ_DB_MAX_OVERFLOW` | `7` | no | Extra connections each process may open when busy. With four API workers at 8 + 7 each, the total stays under Postgres's default limit of 100. |
| `ANNOTATEHQ_SQL_ECHO` | `false` | no | Writes every SQL statement, with its values, to the log. The values include emails and password hashes, so use it only to investigate a database problem. |
| `ANNOTATEHQ_VIDEO_WORKER` | `false` | fixed to `true` on `celery` and `tracker` | Marks a worker process. A worker process gets no signing key. |
| `ANNOTATEHQ_APP_NAME` | `Annotate HQ` | no | The API's title in its documentation pages. |

### First administrator at start

`backend/entrypoint.sh` runs the migrations before the API starts. It also reads three variables,
which the compose files do not pass.

| Variable | Default | What it does |
|---|---|---|
| `ANNOTATEHQ_SUPERUSER_EMAIL` | none | Together with the password below, creates this administrator account at start if no account has this email. It never changes an existing account. |
| `ANNOTATEHQ_SUPERUSER_PASSWORD` | none | The account's password. |
| `ANNOTATEHQ_SUPERUSER_NAME` | `Admin` | The account's name. |

The usual way to create the first administrator is the command in the README,
`python -m src.cli create-superuser`, which asks for the password.

## AI service (SAM2)

`infrastructure/sam2-service` reads these settings.

| Variable | Default | Passed | What it does |
|---|---|---|---|
| `SAM2_MIN_FREE_RAM_MB` | 15% of the machine's memory, or of the container's memory limit when that is lower; at least 1000 and at most 4000 | yes, when set | Free memory in MB required before another segmentation or Propagate session starts. When the container has a memory limit, free memory is counted under that limit. Below this amount, the service frees idle sessions, then answers "busy, retry" (503) instead of running out of memory. `0` turns the check off. |
| `SAM2_MIN_FREE_VRAM_MB` | 15% of the graphics card's memory; at least 1000 and at most 4000 | yes, when set | The same check for the graphics card's memory (GPU machines only). `0` turns the check off. |
| `SAM2_MAX_VIDEO_FRAMES` | `1000` | yes, when set | Maximum frames one Propagate session may load. The working limit is computed for each request from the frame size and the free memory. The API accepts at most 601 frames per request (a shape's frame and the 600 after it), so only a value below 601 changes anything. |
| `SAM2_RESEARCH_MODELS` | off | yes, when set | `true` (or `1`, `yes`, `on`) offers MedSAM2 as a model to fine-tune SAM2 from. Its licence allows research and education only, so leave it off in any other installation. Its checkpoint (about 156 MB) is downloaded on its first fine-tune. |
| `SAM2_FINETUNE_DIR` | `/app/finetuned` | fixed | Where fine-tuned and uploaded models are stored (the `sam2-finetuned` volume). |
| `SAM2_CHECKPOINT_DIR` | `/app/checkpoints` | no | Where base checkpoints and the YOLOX detector weights are stored (the `sam2-models` volume). |
| `SAM2_CHECKPOINT_URL` | the SAM2.1 large checkpoint on `dl.fbaipublicfiles.com` | no | Where the large base model is downloaded from, at start. |
| `SAM2_CHECKPOINT_SHA256` | the published hash of `sam2.1_hiera_large.pt` | no | The SHA-256 the large checkpoint must have. A file without a known hash is refused, so a different file needs its hash here. |
| `SAM2_CHECKPOINT_NAME` | `sam2.1_hiera_large.pt` | no | File name of the large checkpoint. |
| `SAM2_MODEL_CONFIG` | `sam2.1_hiera_l` | no | The SAM2 configuration that matches the large checkpoint. |
| `SAM2_SMALL_CHECKPOINT_URL` | the SAM2.1 small checkpoint on `dl.fbaipublicfiles.com` | no | Where the small base model is downloaded from, on first use. |
| `SAM2_SMALL_CHECKPOINT_SHA256` | the published hash of `sam2.1_hiera_small.pt` | no | The SHA-256 the small checkpoint must have. |
| `SAM2_SURGISAM2_CHECKPOINT_URL` | the SurgiSAM2 checkpoint on Figshare | no | Where SurgiSAM2 is downloaded from, in the background after start. |
| `SAM2_SURGISAM2_CHECKPOINT_SHA256` | the hash of `SurgiSAM2_Curated400_checkpoint_26.pt` | no | The SHA-256 the SurgiSAM2 checkpoint must have. |
| `SAM2_IMAGE_SESSION_TTL` | `600` | no | Seconds an idle segmentation session keeps its own predictor and its computed image, so that clicks after a pause stay instant. |
| `SAM2_PREDICTOR_MIN_HOLD` | `SAM2_IMAGE_SESSION_TTL` | no | Seconds a predictor stays reserved for its session before another session may take it. |
| `SAM2_MAX_IMAGE_PREDICTORS` | `48` | no | Maximum image predictors kept for one base model (about 16 MB of graphics memory each). |
| `SAM2_TRAINING_IDLE_SECONDS` | `180` | no | Seconds without AI Segment, Propagate, Track or Detect before a training starts, or goes on after a pause. People using AI go first ([16](16-fine-tuning.md)). |

Each checkpoint is checked against its SHA-256 after every download and before its first use. A
file that does not match is deleted and never loaded. The published hash is tied to the file name,
so a mirror of the same file needs only the URL. Any other file needs its hash too.

## TotalSegmentator

`infrastructure/totalseg-service` reads these settings.

| Variable | Default | Passed | What it does |
|---|---|---|---|
| `TOTALSEG_DEVICE` | `auto` | yes, when set | `auto` uses the graphics card when PyTorch finds one, and the processor otherwise. `gpu` or `cpu` forces a choice. The bundled image installs the CPU build of PyTorch, and the compose files give this container no graphics card, so it runs on the processor unless you build it with `--build-arg TORCH_INDEX=https://download.pytorch.org/whl/cu121` and give the container a GPU in a compose file of your own. |
| `nnUNet_def_n_proc` | `4`, from `TOTALSEG_THREADS` | yes | Processes nnU-Net uses to prepare a scan and write its result. Set it through `TOTALSEG_THREADS`. |
| `TOTALSEG_HOME_DIR` | `/app/totalseg`, set in the image | fixed | Where TotalSegmentator's models are stored (the `totalseg-models` volume). They are downloaded on first use. |
| `TOTALSEG_SCANS_DIR` | `/app/hls` | no | The streams folder, mounted read-only, where the backend writes each scan's volume. |
| `TOTALSEG_JOBS_DIR` | `/tmp/totalseg-jobs` | no | Working folder of the runs. |

## Backup and restore scripts

The scripts in `infrastructure/scripts/` read these variables from the shell that runs them.

| Variable | Default | What it does |
|---|---|---|
| `BACKUP_RETAIN_DAYS` | `14` | `backup-db.sh` and `backup-media.sh` delete their own archives older than this many days in the folder they write to. `0` keeps everything. |
| `BACKUP_KEEP_NEWEST` | `3` | The number of newest archives of each kind that are always kept, whatever their age. |
| `COMPOSE_PROJECT_NAME` | the folder's project | Which stack the scripts work on, for a stack started with `-p NAME`. |
| `POSTGRES_USER`, `POSTGRES_DB` | `annotatehq`, `annotatehq` | The administrator account and the database that the scripts use. |
| `POSTGRES_PASSWORD`, `ANNOTATEHQ_APP_DB_PASSWORD`, `ANNOTATEHQ_WORKER_DB_PASSWORD` | the shell's value, else the value in `infrastructure/docker/.env` | `ensure-app-db-role.sh` sets these passwords on the database accounts. |
| `ANNOTATEHQ_PG_CONTAINER` | the stack's `postgres` container | `ensure-app-db-role.sh` works on this container instead, for a database that is not the stack's own. |

## Tests

| Variable | Default | What it does |
|---|---|---|
| `ANNOTATEHQ_TEST_DB_NAME` | `annotatehq_test` | The database that the backend tests drop and recreate, on the server of `ANNOTATEHQ_DATABASE_URL`. The migration tests add a suffix to it for their own databases. Two runs at the same time on one server need different names. |
| `CI` | unset | When set, backend tests that need ffmpeg fail instead of being skipped if ffmpeg is missing. Playwright then also retries a failed test once and writes its HTML report. |
| `E2E_BASE_URL` | `http://localhost:3000` | The stack that the Playwright suite runs against. |
| `E2E_PACE_MS` | `0` | A pause in milliseconds before each test of the CT spec. Use it against a stack with the rate limit on, to stay under the limit, for example `E2E_PACE_MS=25000`. |
