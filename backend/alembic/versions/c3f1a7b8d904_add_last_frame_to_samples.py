"""add last_frame to samples

Revision ID: c3f1a7b8d904
Revises: aadc89e292dc
Create Date: 2026-04-04

"""

import sqlalchemy as sa

from alembic import op

revision = "c3f1a7b8d904"
down_revision = "aadc89e292dc"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "samples", sa.Column("last_frame", sa.Integer(), nullable=False, server_default="0")
    )


def downgrade() -> None:
    op.drop_column("samples", "last_frame")
