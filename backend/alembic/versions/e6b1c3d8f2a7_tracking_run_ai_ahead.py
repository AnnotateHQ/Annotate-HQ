"""tracking_runs.ai_ahead: propagations ahead of the run's in the AI service

A propagation in the editor shows "Waiting: 1 ahead of you" while the AI
service works through others first. The worker records the service's queue
position for a Track run, so its progress bar can show the same instead of
0%.

Revision ID: e6b1c3d8f2a7
Revises: d4a9b2c7e1f5
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e6b1c3d8f2a7"
down_revision: str | None = "d4a9b2c7e1f5"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("ai_ahead", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "ai_ahead")
