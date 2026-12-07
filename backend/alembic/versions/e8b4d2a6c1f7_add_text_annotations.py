"""add text annotations

Text written on a frame or a stretch of frames, under a label of type `text`
that names what it is about. The text is stored in `geometry`, with the frames.

Revision ID: e8b4d2a6c1f7
Revises: c5d1e7a3f9b2
"""

from collections.abc import Sequence

from alembic import op

revision: str = "e8b4d2a6c1f7"
down_revision: str | None = "c5d1e7a3f9b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TYPE annotation_type ADD VALUE IF NOT EXISTS 'text'")
    op.execute("ALTER TYPE label_type ADD VALUE IF NOT EXISTS 'text'")


def downgrade() -> None:
    # Postgres cannot take a value out of an enum: left unused, they are harmless.
    op.execute("DELETE FROM annotations WHERE annotation_type = 'text'")
    op.execute("DELETE FROM labels WHERE label_type = 'text'")
