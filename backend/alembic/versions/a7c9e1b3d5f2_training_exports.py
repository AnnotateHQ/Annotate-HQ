"""training_exports: a workspace's annotations as a dataset to train a model on

One row per export: what was asked, its progress, and the ZIP it made (frames
as JPEG pictures, labels as text files and in the COCO format, split by video).

Revision ID: a7c9e1b3d5f2
Revises: f2b8d4a6c1e9
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "a7c9e1b3d5f2"
down_revision: str | None = "f2b8d4a6c1e9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "training_exports",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "workspace_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "created_by_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("label_ids", postgresql.JSONB(), nullable=False),
        sa.Column("dataset_ids", postgresql.JSONB(), nullable=True),
        sa.Column("source", sa.String(16), nullable=False),
        sa.Column("yolo_shapes", sa.String(16), nullable=False),
        sa.Column("val_share", sa.Float(), nullable=False),
        sa.Column("frame_step", sa.Integer(), server_default="1", nullable=False),
        sa.Column("frames_total", sa.Integer(), nullable=False),
        sa.Column("frames_done", sa.Integer(), nullable=False),
        sa.Column("videos", sa.Integer(), nullable=False),
        sa.Column("objects", sa.Integer(), nullable=False),
        sa.Column("notes", postgresql.JSONB(), nullable=False),
        sa.Column("file_size", sa.BigInteger(), nullable=True),
        sa.Column("stop_requested", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("error", sa.String(500), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_training_exports_workspace_id", "training_exports", ["workspace_id"])
    op.create_index("ix_training_exports_created_by_id", "training_exports", ["created_by_id"])
    op.create_index(
        "uq_training_exports_active",
        "training_exports",
        ["workspace_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'running')"),
    )


def downgrade() -> None:
    op.drop_table("training_exports")
