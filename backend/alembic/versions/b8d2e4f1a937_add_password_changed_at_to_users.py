"""add_password_changed_at_to_users

Revision ID: b8d2e4f1a937
Revises: a7f3b2c9d814
Create Date: 2026-04-13 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "b8d2e4f1a937"
down_revision: str | None = "a7f3b2c9d814"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users", sa.Column("password_changed_at", sa.DateTime(timezone=True), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("users", "password_changed_at")
