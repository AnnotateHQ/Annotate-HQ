"""add frame-rate choice to datasets

Revision ID: b7e2c9a4d160
Revises: a1c9e4f7b208
Create Date: 2026-07-29

"""

import sqlalchemy as sa

from alembic import op

revision = "b7e2c9a4d160"
down_revision = "a1c9e4f7b208"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # target_fps: the rate the user asked for (NULL = keep the source rate).
    # source_fps: the rate the uploaded file actually has. `fps` still stores
    # the rate the stream runs at, which is what annotations are keyed to.
    # Both nullable: existing rows keep the source rate, and backfilling
    # source_fps from fps is exact for them because nothing has been resampled.
    op.add_column("datasets", sa.Column("target_fps", sa.Float(), nullable=True))
    op.add_column("datasets", sa.Column("source_fps", sa.Float(), nullable=True))
    op.execute("UPDATE datasets SET source_fps = fps WHERE fps IS NOT NULL")


def downgrade() -> None:
    op.drop_column("datasets", "source_fps")
    op.drop_column("datasets", "target_fps")
