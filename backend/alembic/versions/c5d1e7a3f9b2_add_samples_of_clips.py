"""add samples made of clips

A sample of clips consists of stretches of its dataset's video, stored in `keyframes`.

Revision ID: c5d1e7a3f9b2
Revises: d2a6f4c8e1b7
"""

from collections.abc import Sequence

from alembic import op

revision: str = "c5d1e7a3f9b2"
down_revision: str | None = "d2a6f4c8e1b7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TYPE sample_type ADD VALUE IF NOT EXISTS 'clips'")


def downgrade() -> None:
    # Postgres cannot take a value out of an enum: left unused, it is harmless.
    # These samples become frame ranges from their first clip to their last,
    # and keep their annotations.
    op.execute("UPDATE samples SET sample_type = 'frame_range' WHERE sample_type = 'clips'")
