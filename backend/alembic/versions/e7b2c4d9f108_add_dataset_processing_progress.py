"""add datasets.processing_progress

Lets the dataset page show how far a transcode has got, and from that an
estimate of what is left, instead of an elapsed counter that gives no idea
whether to wait or come back later.

Revision ID: e7b2c4d9f108
Revises: d1f4a7c2e8b5
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e7b2c4d9f108"
down_revision: str | None = "d1f4a7c2e8b5"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("processing_progress", sa.Float(), nullable=True))


def downgrade() -> None:
    op.drop_column("datasets", "processing_progress")
