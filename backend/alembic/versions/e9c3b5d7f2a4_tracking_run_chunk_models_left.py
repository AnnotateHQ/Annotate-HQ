"""tracking_runs.chunk_models_left and chunk_last_frame: what a Stop would lose

A Track run whose labels use several models tracks a chunk with each in
turn, and a Stop during an earlier one keeps nothing of that chunk. The run
records how many models still have to track the chunk under way after the
current one, and the chunk's last frame, so the Track panel can ask for
confirmation before stopping.

Revision ID: e9c3b5d7f2a4
Revises: d2a6f4c8e1b3
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e9c3b5d7f2a4"
down_revision: str | None = "d2a6f4c8e1b3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("chunk_models_left", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column("tracking_runs", sa.Column("chunk_last_frame", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("tracking_runs", "chunk_last_frame")
    op.drop_column("tracking_runs", "chunk_models_left")
