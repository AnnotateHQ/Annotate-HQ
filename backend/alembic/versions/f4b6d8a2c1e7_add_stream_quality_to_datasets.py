"""add stream_quality to datasets

Revision ID: f4b6d8a2c1e7
Revises: e5f7a9c1d3b6
Create Date: 2026-07-19

"""

import sqlalchemy as sa

from alembic import op

revision = "f4b6d8a2c1e7"
down_revision = "e5f7a9c1d3b6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Maximum streaming quality chosen at upload ("720p" default, "1080p",
    # "2160p"). server_default backfills existing rows so nullable=False is safe.
    op.add_column(
        "datasets",
        sa.Column(
            "stream_quality",
            sa.String(length=10),
            nullable=False,
            server_default="720p",
        ),
    )


def downgrade() -> None:
    op.drop_column("datasets", "stream_quality")
