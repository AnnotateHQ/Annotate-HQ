import secrets
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    app_name: str = "Annotate HQ"
    debug: bool = False
    # Every SQL statement in the log, with its values (ANNOTATEHQ_SQL_ECHO),
    # for chasing a database problem. Off by default, debug included: the
    # values are emails, password hashes and annotations, and on a busy
    # server the statements push everything else out of the log in minutes.
    sql_echo: bool = False
    # True on the video worker (ANNOTATEHQ_VIDEO_WORKER). It never signs or checks
    # a sign-in, and it is the process that opens uploaded files with ffmpeg,
    # so it is not given the signing secret (see below).
    video_worker: bool = False

    # Database. 127.0.0.1 rather than localhost: the dev containers publish on
    # the IPv4 loopback only, and "localhost" can resolve to ::1 first, which
    # times out (Redis in particular fails open in debug). Containers override
    # both URLs via env anyway.
    database_url: str = "postgresql+asyncpg://annotatehq:annotatehq_dev@127.0.0.1:5432/annotatehq"

    # Redis
    redis_url: str = "redis://127.0.0.1:6379/0"
    # The video job queue: a Redis of its own (the `broker` service), shared
    # by the API and the video worker and nothing else. The worker opens
    # uploaded files with ffmpeg; on the main Redis it could read the sign-in
    # revocation list, reset the rate limiter or take over AI sessions. Empty
    # means the main Redis is used (in tests, and when the setting is left out).
    broker_url: str = ""
    # When the job queue cannot be reached, convert the video inside the API
    # instead. Off on a server (unset follows the mode: on in development
    # only), because ffmpeg would then open the uploaded file in the process
    # that has the token signing key and the main database account, which is
    # exactly what the separate worker exists to avoid; and a worker taken
    # over by a malicious file could make the queue unreachable deliberately.
    # When off, the upload is kept and marked as not processed, and Reprocess
    # starts it once the queue is back.
    inprocess_fallback: bool | None = None

    @property
    def processes_without_queue(self) -> bool:
        return self.debug if self.inprocess_fallback is None else self.inprocess_fallback

    # JWT
    jwt_secret_key: str = "CHANGE-ME-IN-PRODUCTION"
    # Tokens are signed with the shared secret above, so only the HMAC
    # algorithms apply.
    jwt_algorithm: Literal["HS256", "HS384", "HS512"] = "HS256"
    access_token_expire_minutes: int = 15
    refresh_token_expire_days: int = 3

    # CORS
    cors_origins: list[str] = [
        "http://localhost:5173",
        "http://localhost:5174",
        "http://localhost:5175",
    ]

    # Media storage
    upload_dir: str = "uploads"
    hls_dir: str = "hls"

    # Largest video a deployment accepts, in whole gigabytes. Whole numbers
    # because the nginx gate in front of the API is generated from this same
    # value (client_max_body_size 20G), and nginx refuses an oversized body
    # before it ever reaches this process. The two therefore have to agree, so
    # both read ANNOTATEHQ_MAX_UPLOAD_GB and one .env entry moves them together.
    max_upload_gb: Annotated[int, Field(ge=1, le=1024)] = 20
    # The disk space, in gigabytes, an upload must leave free once it and its
    # streams are stored (services/disk_space.py).
    min_free_disk_gb: Annotated[int, Field(ge=0, le=10_000)] = 20

    # The minimum time ONE quality's ffmpeg encode may run before it is killed.
    # A long video gets more, in proportion to its length (6 s per second of
    # video, up to 24 h; see rung_timeout_seconds), and the 2160p rung gets
    # double, being far slower per second of video. Raise this only for a
    # machine so slow that even that is not enough.
    transcode_timeout_seconds: Annotated[int, Field(ge=60)] = 3600

    # SAM2 microservice
    sam2_service_url: str = "http://localhost:5001"

    # TotalSegmentator (infrastructure/totalseg-service), for CT scans
    # workspaces: organs found on a whole scan.
    totalseg_service_url: str = "http://localhost:5002"

    # Tracking runs (workers/tracker.py). The maximum number of frames in one
    # chunk. Each chunk is also limited by what the AI service reports it has
    # room for at that moment, and halved if it still runs out of memory, down
    # to the minimum below. Stops, restarts and runs taking turns all happen at
    # chunk boundaries, so long chunks make them slower.
    tracking_chunk_frames: Annotated[int, Field(ge=16, le=1000)] = 500
    tracking_min_chunk_frames: Annotated[int, Field(ge=4, le=500)] = 16

    # Limits on comparing and combining shapes: agreement, final sets,
    # Insights and the intersections training uses. The work is counted in
    # steps (agreement_math.WorkBudget), one step being about one band
    # crossing of an outline. The defaults are far above any real data: the
    # liver of a CT scan outlined by 5 annotators needed 34 million steps, and
    # the whole sample (8 labels) took 15 seconds. Lower them only to stop
    # people with access from keeping the server busy with deliberately
    # complex shapes.
    #
    # One sample's agreement (each sample of a request for many gets half).
    agreement_work_limit: Annotated[int, Field(ge=1)] = 10**15
    # A final set build, Insights, and training on one sample from its editor.
    final_set_work_limit: Annotated[int, Field(ge=1)] = 10**15
    # The most pairs two annotators' shapes of one label on one frame are
    # compared in (the pairs are kept in memory while they are sorted).
    shape_pairs_limit: Annotated[int, Field(ge=1)] = 10**12
    # The seconds a training list (Labels & Models, Export for training) may
    # spend combining the samples' intersections; the samples not reached get
    # a note. Below 600: the proxy ends a request after 600 seconds, and the
    # browser would then get an error instead of the list.
    training_combine_seconds: Annotated[float, Field(gt=0)] = 540.0
    # Within those, the seconds spent checking whether each final set is up to
    # date before the combining starts. Must be below the combining seconds.
    training_final_check_seconds: Annotated[float, Field(gt=0)] = 300.0
    # The seconds Insights may spend combining several annotators' work; the
    # samples not reached are left out with a note. Below 600, as above.
    insights_combine_seconds: Annotated[float, Field(gt=0)] = 540.0

    # Registration. None means "not configured": open in dev so the first run
    # works out of the box, CLOSED in production so a public server never
    # accepts sign-ups nobody asked for. Set ANNOTATEHQ_ALLOW_REGISTRATION
    # explicitly to open or close it regardless of mode.
    allow_registration: bool | None = None

    # Rate limiting (disable for tests / trusted internal deployments)
    rate_limit_enabled: bool = True

    # Database pool, PER PROCESS. The production overlay runs four API workers
    # and the video worker runs its own, against Postgres's default limit of
    # 100 connections. At 8 + 7 per process they stay under that limit, so a
    # busy moment means a short wait for a connection rather than "too many
    # clients" errors.
    db_pool_size: int = 8
    db_max_overflow: int = 7

    # Trusted reverse-proxy IP allow-list: CIDR ranges or single addresses,
    # given in the environment as a JSON list, for example
    # ["172.28.0.0/24","127.0.0.1/32"]. When the request's `client.host` is in
    # this list, the rate limiter takes the right-most hop in `X-Forwarded-For`
    # that is not itself a trusted proxy (the client as the outermost trusted
    # proxy saw it) instead of the proxy address. Behind ALB/CloudFront this is
    # mandatory in production.
    trusted_proxies: list[str] = []

    model_config = {"env_prefix": "ANNOTATEHQ_", "env_file": ".env"}

    @field_validator("allow_registration", mode="before")
    @classmethod
    def _empty_means_unset(cls, v: object) -> object:
        # docker-compose passes "" when the .env leaves the variable out; treat
        # that the same as not setting it at all.
        if isinstance(v, str) and v.strip() == "":
            return None
        return v

    @model_validator(mode="after")
    def _default_registration_by_mode(self) -> "Settings":
        if self.allow_registration is None:
            self.allow_registration = self.debug
        return self

    @model_validator(mode="after")
    def _chunk_sizes_in_order(self) -> "Settings":
        if self.tracking_min_chunk_frames > self.tracking_chunk_frames:
            raise ValueError(
                "ANNOTATEHQ_TRACKING_MIN_CHUNK_FRAMES must not be larger than "
                "ANNOTATEHQ_TRACKING_CHUNK_FRAMES"
            )
        return self

    @model_validator(mode="after")
    def _training_seconds_in_order(self) -> "Settings":
        if self.training_final_check_seconds >= self.training_combine_seconds:
            raise ValueError(
                "ANNOTATEHQ_TRAINING_FINAL_CHECK_SECONDS must be below "
                "ANNOTATEHQ_TRAINING_COMBINE_SECONDS"
            )
        return self


settings = Settings()

if settings.video_worker:
    # The video worker is not given the real signing key and uses a random one
    # instead: a malicious upload exploiting a flaw in a video decoder then
    # finds no key to forge sign-ins with, and anything signed here by mistake
    # is valid nowhere else.
    settings.jwt_secret_key = secrets.token_urlsafe(64)

# Signing secrets that appear in this repository. Anyone can read them, so a
# server signing tokens with one of them would let anyone forge a superuser
# session. The length rule alone does not catch them all: the CI secret is long.
_PUBLISHED_SECRETS = frozenset(
    {
        "CHANGE-ME-IN-PRODUCTION",
        "dev-only-change-in-production",
        "ci-only-secret-not-used-anywhere-else-0123456789",
    }
)


def assert_production_ready(s: Settings) -> None:
    """Refuse to run a production server on the values this repository ships.

    A function rather than bare module code so the rules can be tested without
    importing the module under a fake environment.
    """
    if s.jwt_secret_key in _PUBLISHED_SECRETS:
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_JWT_SECRET_KEY must be set in production. "
            'Generate one with: python -c "import secrets; print(secrets.token_urlsafe(64))"'
        )
    if len(s.jwt_secret_key) < 32:
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_JWT_SECRET_KEY is too short (minimum 32 characters). "
            'Generate one with: python -c "import secrets; print(secrets.token_urlsafe(64))"'
        )
    # CHANGE_ME is the database password the production template ships with.
    if any(
        marker in s.database_url
        for marker in ("localhost", "127.0.0.1", "annotatehq_dev", "CHANGE_ME")
    ):
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_DATABASE_URL still contains dev defaults. "
            "Set a proper production database URL."
        )
    # The bundled Redis ships with a password that is public (annotatehq_dev_redis
    # in docker-compose.yml). Redis stores the revocation list, the job queue
    # and the rate limiter, so it needs a real one in production too. An
    # external Redis reached without a password is the operator's call and
    # passes; the published default never does.
    if "annotatehq_dev" in s.redis_url:
        # The video worker's ANNOTATEHQ_REDIS_URL points at the job queue, under
        # its own account, so the value missing there is BROKER_WORKER_PASSWORD;
        # the message names it rather than REDIS_PASSWORD, which is already set.
        raise RuntimeError(
            "FATAL: the video worker's job-queue URL still contains the dev password. "
            "Set BROKER_WORKER_PASSWORD (a long random URL-safe value) in production."
            if s.video_worker
            else "FATAL: ANNOTATEHQ_REDIS_URL still contains the dev Redis password. "
            "Set REDIS_PASSWORD (a long random URL-safe value) in production."
        )
    # The bundled Redis named without a password (for example
    # "redis://redis:6379/0"). The bundled Redis requires one, so
    # the server would start and then refuse every sign-in (the revocation
    # check fails closed) with nothing explaining why.
    redis = urlsplit(s.redis_url)
    if redis.hostname == "redis" and not redis.password:
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_REDIS_URL names the bundled Redis without its password. "
            "Delete the line from your settings file (the default contains "
            "REDIS_PASSWORD), or write it as redis://:<REDIS_PASSWORD>@redis:6379/0."
        )
    # The job queue's Redis is checked the same way: its compose default is
    # public too. It must also be a separate server: left unset, or pointing at
    # the main Redis, the video worker would have the password of the store
    # that keeps the sign-in revocation list and the rate limiter.
    broker = urlsplit(s.broker_url)
    if (
        not s.broker_url
        or "annotatehq_dev" in s.broker_url
        or (broker.hostname == "broker" and not broker.password)
    ):
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_BROKER_URL is unset, or contains the dev job-queue password, or "
            "none. Set BROKER_PASSWORD and BROKER_WORKER_PASSWORD (long random URL-safe "
            "values) in production."
        )
    if not s.video_worker and (broker.hostname, broker.port or 6379) == (
        redis.hostname,
        redis.port or 6379,
    ):
        raise RuntimeError(
            "FATAL: ANNOTATEHQ_BROKER_URL names the same server as ANNOTATEHQ_REDIS_URL. The job "
            "queue needs a Redis of its own (the bundled `broker` service)."
        )


# ── Startup safety checks ──
if not settings.debug:
    assert_production_ready(settings)
