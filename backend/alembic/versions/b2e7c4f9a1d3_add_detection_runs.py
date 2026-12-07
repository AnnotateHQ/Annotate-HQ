"""add detection runs, and detected as an annotation source

A detection run applies a fine-tuned object detector to a sample's frames on
the server, and its boxes are written as the person's annotations with source
"detected" (src/models/detection.py).

Revision ID: b2e7c4f9a1d3
Revises: a9d3f5b7c2e1
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "b2e7c4f9a1d3"
down_revision: str | None = "a9d3f5b7c2e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Nothing in this migration uses the new value, which Postgres would refuse
    # before the transaction commits.
    op.execute("ALTER TYPE annotation_source ADD VALUE IF NOT EXISTS 'detected'")
    op.create_table(
        "detection_runs",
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
            postgresql.ENUM(name="tracking_status", create_type=False),
            nullable=False,
        ),
        sa.Column("model_id", sa.String(64), nullable=False),
        sa.Column("model_name", sa.String(100), nullable=False),
        sa.Column("classes", postgresql.JSONB(), nullable=False),
        sa.Column("start_frame", sa.Integer(), nullable=False),
        sa.Column("end_frame", sa.Integer(), nullable=False),
        sa.Column("step", sa.Integer(), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("frontier", sa.Integer(), nullable=False),
        sa.Column("frames_total", sa.Integer(), nullable=False),
        sa.Column("frames_done", sa.Integer(), nullable=False),
        sa.Column("boxes", sa.Integer(), server_default="0", nullable=False),
        sa.Column("seconds_detecting", sa.Float(), nullable=False),
        sa.Column("stop_requested", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("error", sa.String(500)),
        sa.Column("waiting_for", sa.String(200)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("last_chunk_at", sa.DateTime(timezone=True)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_detection_runs_sample_id", "detection_runs", ["sample_id"])
    op.create_index("ix_detection_runs_created_by_id", "detection_runs", ["created_by_id"])
    op.create_index("ix_detection_runs_status", "detection_runs", ["status"])
    op.create_index(
        "uq_detection_runs_active",
        "detection_runs",
        ["sample_id", "created_by_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'running')"),
    )


def downgrade() -> None:
    op.drop_table("detection_runs")
    # Postgres cannot take a value out of an enum: detected boxes become drawn ones.
    op.execute("UPDATE annotations SET source = 'manual' WHERE source = 'detected'")
