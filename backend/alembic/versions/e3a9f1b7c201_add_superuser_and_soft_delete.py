"""add_superuser_and_soft_delete

Revision ID: e3a9f1b7c201
Revises: 6cf28a5a1db2
Create Date: 2026-04-08 10:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e3a9f1b7c201"
down_revision: str | None = "6cf28a5a1db2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Superuser flag on users
    op.add_column(
        "users", sa.Column("is_superuser", sa.Boolean(), nullable=False, server_default="false")
    )

    # Soft-delete columns
    op.add_column("datasets", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("samples", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "is_superuser")
    op.drop_column("datasets", "deleted_at")
    op.drop_column("samples", "deleted_at")
