"""tracking_runs.label_ids: a run may track one label instead of all

Revision ID: c3f8a1e6d2b4
Revises: b2e7c4f9a1d3
Create Date: 2026-11-05
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "c3f8a1e6d2b4"
down_revision: str | None = "b2e7c4f9a1d3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "tracking_runs",
        sa.Column("label_ids", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("tracking_runs", "label_ids")
