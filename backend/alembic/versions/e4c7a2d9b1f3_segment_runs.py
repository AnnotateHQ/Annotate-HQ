"""segment_runs, and annotation source "segmented": TotalSegmentator on CT scans

A segment run applies TotalSegmentator to a CT sample's scan for one person;
its outlines go into that person's annotations with source "segmented".

Revision ID: e4c7a2d9b1f3
Revises: d7e2b9c4a1f6
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "e4c7a2d9b1f3"
down_revision: str | None = "d7e2b9c4a1f6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Nothing in this migration uses the new value, which Postgres would refuse
    # before the transaction commits.
    op.execute("ALTER TYPE annotation_source ADD VALUE IF NOT EXISTS 'segmented'")
    status = postgresql.ENUM(name="tracking_status", create_type=False)
    op.create_table(
        "segment_runs",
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
            nullable=True,
        ),
        sa.Column("status", status, nullable=False),
        sa.Column("structures", postgresql.JSONB(), nullable=False),
        sa.Column("fast", sa.Boolean(), nullable=False),
        sa.Column("start_frame", sa.Integer(), nullable=False),
        sa.Column("end_frame", sa.Integer(), nullable=False),
        sa.Column("job_id", sa.String(64), nullable=True),
        sa.Column("stage", sa.String(200), nullable=True),
        sa.Column("shapes", sa.Integer(), server_default="0", nullable=False),
        sa.Column("seconds", sa.Float(), nullable=False),
        sa.Column("stop_requested", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("error", sa.String(500), nullable=True),
        sa.Column("waiting_for", sa.String(200), nullable=True),
        sa.Column("lease_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_segment_runs_sample_id", "segment_runs", ["sample_id"])
    op.create_index("ix_segment_runs_created_by_id", "segment_runs", ["created_by_id"])
    op.create_index("ix_segment_runs_status", "segment_runs", ["status"])
    op.create_index(
        "uq_segment_runs_active",
        "segment_runs",
        ["sample_id", "created_by_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'running')"),
    )


def downgrade() -> None:
    op.drop_table("segment_runs")
    # Postgres cannot take a value out of an enum: the outlines stay, as
    # drawn ones (as detected boxes do on the way down).
    op.execute("UPDATE annotations SET source = 'manual' WHERE source = 'segmented'")
