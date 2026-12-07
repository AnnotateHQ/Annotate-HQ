"""add the final set: final annotations and the rule they are built by

A sample's final set is the set of annotations review agrees on, built from
the annotators' work: annotations flagged is_final, owned by one reviewer,
never shown to annotators and never counted in agreement. Shapes and events
are combined by a rule (majority, intersection or union), a workspace setting
that a sample can override. A sample records when its final set was built,
which reviewer owns it, and what the annotators' work was at that time.

Revision ID: a7d4c2e9f135
Revises: f3c9a1d2b7e4
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "a7d4c2e9f135"
down_revision: str | None = "f3c9a1d2b7e4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "annotations",
        sa.Column("is_final", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column(
        "workspaces",
        sa.Column("overlap_rule", sa.String(20), server_default="majority", nullable=False),
    )
    op.add_column("samples", sa.Column("overlap_rule", sa.String(20), nullable=True))
    op.add_column("samples", sa.Column("final_built_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "samples",
        sa.Column(
            "final_holder_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.add_column("samples", sa.Column("final_source", sa.String(100), nullable=True))


def downgrade() -> None:
    op.drop_column("samples", "final_source")
    op.drop_column("samples", "final_holder_id")
    op.drop_column("samples", "final_built_at")
    op.drop_column("samples", "overlap_rule")
    op.drop_column("workspaces", "overlap_rule")
    op.drop_column("annotations", "is_final")
