"""add tracking runs, tracked objects and tracked shapes

What a tracking run finds, kept apart from the annotations table: a long video
can have hundreds of thousands of shapes, read by the editor one window of
frames at a time (src/models/tracking.py).

Revision ID: d2a6f4c8e1b7
Revises: b8e3f1a6c2d9
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "d2a6f4c8e1b7"
down_revision: str | None = "b8e3f1a6c2d9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "tracking_runs",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "sample_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("samples.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "created_by_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
        ),
        sa.Column(
            "status",
            sa.Enum("queued", "running", "stopped", "done", "failed", name="tracking_status"),
            nullable=False,
        ),
        sa.Column("start_frame", sa.Integer(), nullable=False),
        sa.Column("end_frame", sa.Integer(), nullable=False),
        sa.Column("step", sa.Integer(), nullable=False),
        sa.Column("phase", sa.String(10), server_default="forward", nullable=False),
        sa.Column("frontier", sa.Integer(), nullable=False),
        sa.Column("checkpoint", postgresql.JSONB(), nullable=False),
        sa.Column("chunk_frames", sa.Integer(), nullable=False),
        sa.Column("frames_total", sa.Integer(), nullable=False),
        sa.Column("frames_done", sa.Integer(), nullable=False),
        sa.Column("seconds_tracking", sa.Float(), nullable=False),
        sa.Column("stop_requested", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("error", sa.String(500)),
        sa.Column("waiting_for", sa.String(200)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("last_chunk_at", sa.DateTime(timezone=True)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("quality", postgresql.JSONB()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_tracking_runs_sample_id", "tracking_runs", ["sample_id"])
    op.create_index("ix_tracking_runs_created_by_id", "tracking_runs", ["created_by_id"])
    op.create_index("ix_tracking_runs_status", "tracking_runs", ["status"])
    # One run under way per person per sample: two would write over each other.
    op.create_index(
        "uq_tracking_runs_active",
        "tracking_runs",
        ["sample_id", "created_by_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'running')"),
    )

    op.create_table(
        "tracked_objects",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "sample_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("samples.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "owner_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
        ),
        sa.Column(
            "label_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("labels.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("start_frame", sa.Integer(), nullable=False),
        sa.Column("end_frame", sa.Integer()),
        sa.Column("step", sa.Integer(), server_default="1", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_tracked_objects_sample_id", "tracked_objects", ["sample_id"])
    op.create_index("ix_tracked_objects_owner_id", "tracked_objects", ["owner_id"])
    op.create_index("ix_tracked_objects_label_id", "tracked_objects", ["label_id"])

    op.create_table(
        "tracked_shapes",
        sa.Column(
            "object_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("tracked_objects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("frame_number", sa.Integer(), primary_key=True),
        sa.Column("geometry", postgresql.JSONB(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("tracked_shapes")
    op.drop_index("ix_tracked_objects_label_id", table_name="tracked_objects")
    op.drop_index("ix_tracked_objects_owner_id", table_name="tracked_objects")
    op.drop_index("ix_tracked_objects_sample_id", table_name="tracked_objects")
    op.drop_table("tracked_objects")
    op.drop_index("uq_tracking_runs_active", table_name="tracking_runs")
    op.drop_index("ix_tracking_runs_status", table_name="tracking_runs")
    op.drop_index("ix_tracking_runs_created_by_id", table_name="tracking_runs")
    op.drop_index("ix_tracking_runs_sample_id", table_name="tracking_runs")
    op.drop_table("tracking_runs")
    op.execute("DROP TYPE tracking_status")
