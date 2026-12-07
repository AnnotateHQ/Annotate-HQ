"""add sample_time_logs (per-user, per-sample active time)

Revision ID: c7d9e0f1a2b3
Revises: a1c5d8e2b099
Create Date: 2026-06-16 00:00:00.000000

Tracks accumulated active time per (sample, user) so the annotation timer is
attributed to a user rather than a role, and persists across sessions.
"""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

from alembic import op

revision = "c7d9e0f1a2b3"
down_revision = "a1c5d8e2b099"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "sample_time_logs",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "sample_id",
            UUID(as_uuid=True),
            sa.ForeignKey("samples.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "user_id",
            UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("seconds", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_frame", sa.Integer(), nullable=False, server_default="0"),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("sample_id", "user_id", name="uq_sample_user_time"),
    )
    op.create_index("ix_sample_time_logs_sample_id", "sample_time_logs", ["sample_id"])
    op.create_index("ix_sample_time_logs_user_id", "sample_time_logs", ["user_id"])


def downgrade() -> None:
    op.drop_index("ix_sample_time_logs_user_id", table_name="sample_time_logs")
    op.drop_index("ix_sample_time_logs_sample_id", table_name="sample_time_logs")
    op.drop_table("sample_time_logs")
