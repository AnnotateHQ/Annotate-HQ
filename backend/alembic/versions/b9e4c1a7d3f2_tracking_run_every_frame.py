"""tracking_runs.every_frame: on a sample at a reduced frame rate, SAM2 looks at
every frame of the video

A Track run on such a sample goes through the sample's frames only (1 fps out
of 30, say). With every_frame it goes through every frame between them, which
SAM2 follows best, and keeps shapes on the sample's frames only. Either mode
can be chosen per run, so the two can be compared.

Revision ID: b9e4c1a7d3f2
Revises: a7c2e9d4b6f1
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "b9e4c1a7d3f2"
down_revision: str | None = "a7c2e9d4b6f1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("every_frame", sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "every_frame")
