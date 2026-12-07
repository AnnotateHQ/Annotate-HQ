"""drop annotations.is_keyframe

The column was never read or written: no service, route, schema, export or
frontend field referenced it, and it defaulted to true on every annotation.

Revision ID: d1f4a7c2e8b5
Revises: c9d3f5b1a742
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "d1f4a7c2e8b5"
down_revision: str | None = "c9d3f5b1a742"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_column("annotations", "is_keyframe")


def downgrade() -> None:
    # Restored with the original default so a downgrade lands on the old shape.
    op.add_column(
        "annotations",
        sa.Column("is_keyframe", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.alter_column("annotations", "is_keyframe", server_default=None)
