"""The video worker's own database account, and what it may touch.

The worker opens uploaded files with ffmpeg, so it is the process an exploited
decoder flaw would reach. Signed in as the app's account, which owns every
table, it could make any account a superuser or rewrite anyone's annotations.
Signed in as ``annotatehq_worker`` it can read datasets, write the columns a
processing run sets, and change the frame range of the samples of the dataset
it is processing so they fit inside the new video, and nothing else.

The account is created by the database setup (``infrastructure/postgres/
10-app-role.sh`` on a new install, ``infrastructure/scripts/
ensure-app-db-role.sh`` on an existing one) when ``ANNOTATEHQ_WORKER_DB_PASSWORD``
is set. Its rights on the tables are granted here, by the app's own account
(which owns them), at every API start after the migrations: so a migration or
a restore that recreates the table never leaves the worker without them, and
a column added to the list below takes effect at the next start.
"""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

WORKER_ROLE = "annotatehq_worker"

#: The dataset columns a processing run writes (services/video_pipeline.py,
#: workers/video_tasks.py). updated_at is set by the ORM on every update.
WORKER_UPDATE_COLUMNS = (
    "video_status",
    "video_error",
    "video_error_retryable",
    "video_warning",
    "hls_path",
    "processing_progress",
    "processing_run",
    "duration_seconds",
    "width",
    "height",
    "source_fps",
    "target_fps",
    "fps",
    "frame_count",
    "stream_quality",
    # Whether the streams have a sound file beside them.
    "has_sound",
    # A CT scan's run (video_pipeline._process_scan): its shape, spacing and
    # window, or the series to choose from.
    "scan_meta",
    "updated_at",
)

#: The sample columns a processing run writes. A new video, or a rebuilt
#: stream with a different number of frames, can leave samples cut from the
#: old one reaching past its end, and the run fits them back inside the
#: video (video_pipeline._fit_samples_to_video). Without these rights the
#: worker could not do that where it signs in as this account, and samples
#: would keep frames the video no longer has.
WORKER_SAMPLE_UPDATE_COLUMNS = ("start_frame", "end_frame", "keyframes", "updated_at")


async def inspect_worker_account(engine: AsyncEngine) -> tuple[str, list[str], list[str]]:
    """Return the account the worker signs in as, the rights it lacks for its
    job, and what it can do beyond that job (each a reason it is not the
    narrow account it should be)."""
    async with engine.connect() as conn:
        user = (await conn.execute(text("SELECT current_user"))).scalar_one()
        missing = []
        can_read = await conn.execute(text("SELECT has_table_privilege('datasets', 'SELECT')"))
        if not can_read.scalar_one():
            missing.append("SELECT on datasets")
        for column in WORKER_UPDATE_COLUMNS:
            can_write = await conn.execute(
                text("SELECT has_column_privilege('datasets', :c, 'UPDATE')"), {"c": column}
            )
            if not can_write.scalar_one():
                missing.append(f"UPDATE of datasets.{column}")
        can_read = await conn.execute(text("SELECT has_table_privilege('samples', 'SELECT')"))
        if not can_read.scalar_one():
            missing.append("SELECT on samples")
        for column in WORKER_SAMPLE_UPDATE_COLUMNS:
            can_write = await conn.execute(
                text("SELECT has_column_privilege('samples', :c, 'UPDATE')"), {"c": column}
            )
            if not can_write.scalar_one():
                missing.append(f"UPDATE of samples.{column}")
        overreach: list[str] = []
        role = (
            await conn.execute(
                text(
                    "SELECT r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls,"
                    " r.rolreplication, session_user = current_user,"
                    " EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m"
                    "         WHERE m.member = r.oid)"
                    " FROM pg_catalog.pg_roles r WHERE r.rolname = current_user"
                )
            )
        ).one()
        for flag, name in zip(
            role[:5],
            ("superuser", "creates roles", "creates databases", "bypasses RLS", "replication"),
            strict=True,
        ):
            if flag:
                overreach.append(name)
        if not role[5]:
            overreach.append("signed in as another account")
        if role[6]:
            overreach.append("member of another account")
        # Any right on anything else: a table, a column of one (the user
        # accounts' password hashes), a view or a sequence, in any schema but
        # the system's own; and on datasets, more than its own columns. By oid,
        # so no name is looked up.
        others = (
            (
                await conn.execute(
                    text(
                        "SELECT CASE WHEN n.nspname = 'public' THEN c.relname"
                        "            ELSE n.nspname || '.' || c.relname END"
                        " FROM pg_catalog.pg_class c"
                        " JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace"
                        " WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')"
                        " AND n.nspname NOT LIKE 'pg_toast%'"
                        " AND CASE"
                        "  WHEN n.nspname = 'public' AND c.relname IN ('datasets', 'samples')"
                        "  THEN has_table_privilege(c.oid,"
                        "     'UPDATE,INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')"
                        "  WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN"
                        "   has_table_privilege(c.oid,"
                        "     'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')"
                        "   OR has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')"
                        "  WHEN c.relkind = 'S' THEN"
                        "   has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')"
                        "  ELSE false END"
                        " ORDER BY 1"
                    )
                )
            )
            .scalars()
            .all()
        )
        if others:
            overreach.append("rights on " + ", ".join(others))
    return user, missing, overreach


async def grant_worker_role(engine: AsyncEngine) -> bool:
    """Give the worker's account exactly its rights, if the account exists.
    Returns whether it did."""
    async with engine.begin() as conn:
        exists = (
            await conn.execute(
                text("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :r"), {"r": WORKER_ROLE}
            )
        ).first()
        if exists is None:
            return False
        # This runs at every start of the API, and the statements below need
        # an exclusive lock on the datasets table. A backup (pg_dump) keeps a
        # lock on it for its whole run, and a start waiting for the exclusive
        # lock would make every query on datasets queue behind it. So the wait
        # is given up quickly: the entrypoint continues (with a warning), and
        # the rights stay as set at the previous start.
        await conn.execute(text("SET LOCAL lock_timeout = '3s'"))
        columns = ", ".join(WORKER_UPDATE_COLUMNS)
        sample_columns = ", ".join(WORKER_SAMPLE_UPDATE_COLUMNS)
        await conn.execute(text(f"REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {WORKER_ROLE}"))
        await conn.execute(text(f"GRANT SELECT ON datasets TO {WORKER_ROLE}"))
        await conn.execute(text(f"GRANT UPDATE ({columns}) ON datasets TO {WORKER_ROLE}"))
        await conn.execute(text(f"GRANT SELECT ON samples TO {WORKER_ROLE}"))
        await conn.execute(text(f"GRANT UPDATE ({sample_columns}) ON samples TO {WORKER_ROLE}"))
        # And which rows it may write: a dataset being uploaded or processed,
        # the only ones a run works on. Without this it could rewrite the
        # frame rate, size or state of every dataset in every organization,
        # moving everyone's annotations onto other frames. The table's owner
        # (the app's account) is not bound by these policies. They name no
        # account, so a backup restores where annotatehq_worker does not exist.
        await conn.execute(text("ALTER TABLE datasets ENABLE ROW LEVEL SECURITY"))
        await conn.execute(text("DROP POLICY IF EXISTS worker_reads ON datasets"))
        await conn.execute(text("CREATE POLICY worker_reads ON datasets FOR SELECT USING (true)"))
        await conn.execute(text("DROP POLICY IF EXISTS worker_writes ON datasets"))
        await conn.execute(
            text(
                "CREATE POLICY worker_writes ON datasets FOR UPDATE"
                " USING (video_status IN ('uploading', 'processing')) WITH CHECK (true)"
            )
        )
        # Samples the same way, and for reading too: only those of a dataset
        # being uploaded or processed, so the account sees no other sample's
        # name or frames and can move none of them.
        await conn.execute(text("ALTER TABLE samples ENABLE ROW LEVEL SECURITY"))
        processing = (
            "EXISTS (SELECT 1 FROM datasets d WHERE d.id = samples.dataset_id"
            " AND d.video_status IN ('uploading', 'processing'))"
        )
        await conn.execute(text("DROP POLICY IF EXISTS worker_reads ON samples"))
        await conn.execute(
            text(f"CREATE POLICY worker_reads ON samples FOR SELECT USING ({processing})")
        )
        await conn.execute(text("DROP POLICY IF EXISTS worker_writes ON samples"))
        await conn.execute(
            text(
                f"CREATE POLICY worker_writes ON samples FOR UPDATE USING ({processing})"
                f" WITH CHECK ({processing})"
            )
        )
    return True
