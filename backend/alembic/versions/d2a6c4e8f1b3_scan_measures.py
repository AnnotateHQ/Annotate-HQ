"""scan_measures: lengths, angles and ellipses measured on CT scans

Revision ID: d2a6c4e8f1b3
Revises: c5e7a9d1f3b2
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "d2a6c4e8f1b3"
down_revision: str | None = "c5e7a9d1f3b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "scan_measures",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("sample_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("created_by_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("plane", sa.String(length=16), nullable=True),
        sa.Column("z", sa.Integer(), nullable=False),
        sa.Column("points", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(["sample_id"], ["samples.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["created_by_id"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_scan_measures_sample_id"), "scan_measures", ["sample_id"])
    op.create_index(op.f("ix_scan_measures_created_by_id"), "scan_measures", ["created_by_id"])


def downgrade() -> None:
    op.drop_index(op.f("ix_scan_measures_created_by_id"), table_name="scan_measures")
    op.drop_index(op.f("ix_scan_measures_sample_id"), table_name="scan_measures")
    op.drop_table("scan_measures")
