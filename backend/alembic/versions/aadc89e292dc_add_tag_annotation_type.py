"""add_tag_annotation_type

Revision ID: aadc89e292dc
Revises: 510fb0532a65
Create Date: 2026-04-02 20:54:26.626952
"""

from collections.abc import Sequence

from alembic import op

revision: str = "aadc89e292dc"
down_revision: str | None = "510fb0532a65"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TYPE annotation_type ADD VALUE IF NOT EXISTS 'tag'")


def downgrade() -> None:
    pass
