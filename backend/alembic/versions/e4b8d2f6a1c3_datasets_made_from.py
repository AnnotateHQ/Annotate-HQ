"""datasets.made_from: a video made of clips of other videos, and where each
clip comes from

Revision ID: e4b8d2f6a1c3
Revises: d2a6c4e8f1b3
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision: str = "e4b8d2f6a1c3"
down_revision: str | None = "d2a6c4e8f1b3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("made_from", JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("datasets", "made_from")
