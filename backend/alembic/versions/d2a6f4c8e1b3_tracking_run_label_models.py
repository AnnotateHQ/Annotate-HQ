"""tracking_runs.label_models: the fine-tuned model of each label, for the run

The models are recorded when the run starts and used until it ends. Reading
the label pairings at every chunk instead would let a run resumed after its
labels were paired again continue with other models (fine-tuned, base,
fine-tuned again in one run). NULL for existing runs.

Revision ID: d2a6f4c8e1b3
Revises: c4e8a2f6b9d1
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "d2a6f4c8e1b3"
down_revision: str | None = "c4e8a2f6b9d1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("label_models", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "label_models")
