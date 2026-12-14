"""datasets.keep_sound and datasets.has_sound: the sound of a video, kept
beside its streams

Revision ID: a7c3e9f1b2d4
Revises: e4b8d2f6a1c3
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "a7c3e9f1b2d4"
down_revision: str | None = "e4b8d2f6a1c3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Videos uploaded before keep no sound: their streams were built without it.
    op.add_column(
        "datasets",
        sa.Column("keep_sound", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column(
        "datasets",
        sa.Column("has_sound", sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("datasets", "has_sound")
    op.drop_column("datasets", "keep_sound")
