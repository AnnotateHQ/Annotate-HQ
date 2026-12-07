"""add video_warning to datasets

Revision ID: d4e5f6a7b8c9
Revises: c7d9e0f1a2b3
Create Date: 2026-06-27

"""

import sqlalchemy as sa

from alembic import op

revision = "d4e5f6a7b8c9"
down_revision = "c7d9e0f1a2b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("video_warning", sa.String(length=2000), nullable=True))


def downgrade() -> None:
    op.drop_column("datasets", "video_warning")
