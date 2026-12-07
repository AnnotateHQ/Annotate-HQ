"""tracking_runs.chunk_done: frames of the chunk under way already tracked

The worker records how far the chunk under way has got, as a propagation in
the editor shows, so a sample tracked in one chunk does not show 0% until it
is done.

Revision ID: d4a9b2c7e1f5
Revises: c3f8a1e6d2b4
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "d4a9b2c7e1f5"
down_revision: str | None = "c3f8a1e6d2b4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("chunk_done", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "chunk_done")
