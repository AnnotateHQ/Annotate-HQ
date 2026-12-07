"""review user FK CASCADE -> SET NULL

Revision ID: f8a2c1e9b743
Revises: 670dc19b2bdf
Create Date: 2026-04-29 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "f8a2c1e9b743"
down_revision: str | None = "670dc19b2bdf"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # reviews.created_by_id: NOT NULL CASCADE -> NULLABLE SET NULL
    op.alter_column(
        "reviews",
        "created_by_id",
        existing_type=sa.dialects.postgresql.UUID(as_uuid=True),
        nullable=True,
    )
    # FK names default to <table>_<col>_fkey on Postgres; drop & recreate.
    op.drop_constraint("reviews_created_by_id_fkey", "reviews", type_="foreignkey")
    op.create_foreign_key(
        "reviews_created_by_id_fkey",
        "reviews",
        "users",
        ["created_by_id"],
        ["id"],
        ondelete="SET NULL",
    )

    # review_comments.user_id: NOT NULL CASCADE -> NULLABLE SET NULL
    op.alter_column(
        "review_comments",
        "user_id",
        existing_type=sa.dialects.postgresql.UUID(as_uuid=True),
        nullable=True,
    )
    op.drop_constraint("review_comments_user_id_fkey", "review_comments", type_="foreignkey")
    op.create_foreign_key(
        "review_comments_user_id_fkey",
        "review_comments",
        "users",
        ["user_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint("review_comments_user_id_fkey", "review_comments", type_="foreignkey")
    op.create_foreign_key(
        "review_comments_user_id_fkey",
        "review_comments",
        "users",
        ["user_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.alter_column(
        "review_comments",
        "user_id",
        existing_type=sa.dialects.postgresql.UUID(as_uuid=True),
        nullable=False,
    )

    op.drop_constraint("reviews_created_by_id_fkey", "reviews", type_="foreignkey")
    op.create_foreign_key(
        "reviews_created_by_id_fkey",
        "reviews",
        "users",
        ["created_by_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.alter_column(
        "reviews",
        "created_by_id",
        existing_type=sa.dialects.postgresql.UUID(as_uuid=True),
        nullable=False,
    )
