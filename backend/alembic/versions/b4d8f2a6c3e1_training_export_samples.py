"""training_exports: the chosen samples, frames at random, and text label files

An export can be limited to some samples (sample_ids) and take a number of
frames at random (random_frames). The column that says what the text label
files contain is named after the files, not after one model (text_shapes,
was yolo_shapes).

Revision ID: b4d8f2a6c3e1
Revises: a7c9e1b3d5f2
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "b4d8f2a6c3e1"
down_revision: str | None = "a7c9e1b3d5f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("training_exports", sa.Column("sample_ids", postgresql.JSONB(), nullable=True))
    op.add_column("training_exports", sa.Column("random_frames", sa.Integer(), nullable=True))
    op.alter_column("training_exports", "yolo_shapes", new_column_name="text_shapes")


def downgrade() -> None:
    op.alter_column("training_exports", "text_shapes", new_column_name="yolo_shapes")
    op.drop_column("training_exports", "random_frames")
    op.drop_column("training_exports", "sample_ids")
