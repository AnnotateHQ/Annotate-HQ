"""add video_error to datasets

Revision ID: b2e4f8a1c093
Revises: c3f1a7b8d904
Create Date: 2026-04-07

"""

import sqlalchemy as sa

from alembic import op

revision = "b2e4f8a1c093"
down_revision = "c3f1a7b8d904"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("video_error", sa.String(2000), nullable=True))


def downgrade() -> None:
    op.drop_column("datasets", "video_error")
