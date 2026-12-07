from celery import Celery

from src.config import settings

# The job queue's dedicated Redis when one is configured (config.py
# broker_url), otherwise the main Redis.
_queue_url = settings.broker_url or settings.redis_url

# No result backend: nothing reads a job's result, since the worker writes
# its outcome to the database. With a result backend, every publish would also
# subscribe to a reply channel that nobody reads.
celery_app = Celery("annotatehq", broker=_queue_url)

celery_app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    enable_utc=True,
    task_ignore_result=True,
    # Fail fast when publishing if the broker is unreachable, so the API can fall
    # back to in-process processing instead of hanging on a dead broker.
    broker_connection_timeout=4,
    broker_transport_options={
        "socket_connect_timeout": 4,
        "socket_timeout": 4,
        # Redis gives a message that was taken but not acknowledged to another
        # worker after this many seconds. The default, one hour, is shorter
        # than a long transcode, so a job queued behind one would be delivered
        # twice. A job also refuses to start twice (video_pipeline._claim_run);
        # this setting prevents the second delivery in the first place.
        "visibility_timeout": 24 * 3600,
    },
    # Each worker process reserves one job at a time instead of Celery's
    # default of four, so no job waits reserved behind an hour-long encode.
    worker_prefetch_multiplier=1,
)
