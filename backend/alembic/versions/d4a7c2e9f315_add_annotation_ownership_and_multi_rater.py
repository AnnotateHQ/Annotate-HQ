"""add annotation ownership and multi-rater support

Revision ID: d4a7c2e9f315
Revises: c3f1a7b8d904
Create Date: 2026-04-16

"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "d4a7c2e9f315"
down_revision = "c3f1a7b8d904"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 1. Add created_by_id to annotations (nullable for existing rows)
    op.add_column(
        "annotations",
        sa.Column("created_by_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_annotations_created_by",
        "annotations",
        "users",
        ["created_by_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_annotations_created_by_id", "annotations", ["created_by_id"])

    # 2. Create sample_assignments table for multi-rater support
    op.create_table(
        "sample_assignments",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "sample_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("samples.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "user_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "role",
            sa.String(20),
            nullable=False,
            server_default="annotator",
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("sample_id", "user_id", "role", name="uq_sample_user_role"),
    )
    op.create_index("ix_sample_assignments_sample_id", "sample_assignments", ["sample_id"])
    op.create_index("ix_sample_assignments_user_id", "sample_assignments", ["user_id"])


def downgrade() -> None:
    op.drop_table("sample_assignments")
    op.drop_index("ix_annotations_created_by_id", table_name="annotations")
    op.drop_constraint("fk_annotations_created_by", "annotations", type_="foreignkey")
    op.drop_column("annotations", "created_by_id")
