"""segment_runs.progress: how far a TotalSegmentator run is, 0 to 1

Shown with a percentage in the progress bar over the editor, as for the other
AI runs. Computed from nnU-Net's own steps (totalseg-service/progress.py).

Revision ID: a3f9c7e1d5b8
Revises: e4c7a2d9b1f3
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "a3f9c7e1d5b8"
down_revision: str | None = "e4c7a2d9b1f3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("segment_runs", sa.Column("progress", sa.Float(), nullable=True))


def downgrade() -> None:
    op.drop_column("segment_runs", "progress")
