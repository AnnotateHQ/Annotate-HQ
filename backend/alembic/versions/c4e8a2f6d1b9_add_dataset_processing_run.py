"""add datasets.processing_run

The id of the processing run that owns a dataset. Every upload and reprocess
writes a new one on the row and gives it to its job, and every write the job
makes is conditional on it, so a job that was superseded (the dataset reset,
uploaded again or reprocessed while it still ran) can no longer write its
result over its successor's. NULL on every existing row: a job queued before
this migration has no id and may take only a row that no run owns.

Revision ID: c4e8a2f6d1b9
Revises: e7b2c4d9f108
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "c4e8a2f6d1b9"
down_revision: str | None = "e7b2c4d9f108"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "datasets",
        sa.Column("processing_run", postgresql.UUID(as_uuid=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("datasets", "processing_run")
