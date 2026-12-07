"""datasets.video_error_retryable: whether reading the file again can help

A scan that can never be read (more slices than can be read, a skewed grid,
not a scan at all) should not be offered Reprocess, which would fail the same
way every time. False when reading the file again cannot help; true
otherwise, and for every existing dataset.

Revision ID: c4e8a2f6b9d1
Revises: b7d4e2a9c6f1
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "c4e8a2f6b9d1"
down_revision: str | None = "b7d4e2a9c6f1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "datasets",
        sa.Column("video_error_retryable", sa.Boolean(), nullable=False, server_default=sa.true()),
    )


def downgrade() -> None:
    op.drop_column("datasets", "video_error_retryable")
