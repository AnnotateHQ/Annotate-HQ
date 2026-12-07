"""add default_base_model to workspaces

Revision ID: e5f7a9c1d3b6
Revises: a7c3e1f9d2b4
Create Date: 2026-06-30

"""

import sqlalchemy as sa

from alembic import op

revision = "e5f7a9c1d3b6"
down_revision = "a7c3e1f9d2b4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "workspaces",
        sa.Column(
            "default_base_model",
            sa.String(length=10),
            nullable=False,
            server_default="large",
        ),
    )


def downgrade() -> None:
    op.drop_column("workspaces", "default_base_model")
