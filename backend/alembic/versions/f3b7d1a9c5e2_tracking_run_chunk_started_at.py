"""tracking_runs.chunk_started_at: when the chunk under way began

With the time the chunk under way began, the estimate of a run's time left
also counts that chunk's frames done so far. Worked out from the stored
chunks alone, it would stand still for the whole of a chunk (15 to 36 minutes
on a CPU) and give nothing during the first one.

Revision ID: f3b7d1a9c5e2
Revises: e9c3b5d7f2a4
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "f3b7d1a9c5e2"
down_revision: str | None = "e9c3b5d7f2a4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("chunk_started_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "chunk_started_at")
