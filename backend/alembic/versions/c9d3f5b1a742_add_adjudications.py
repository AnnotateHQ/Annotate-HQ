"""add adjudications and annotation.adjudicates_id

Reviewer decisions about annotators' work, recorded instead of applied. The
annotator's annotation is never modified, so agreement keeps comparing what the
annotators drew and the audit trail keeps naming who drew it.

Revision ID: c9d3f5b1a742
Revises: b7e2c9a4d160
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "c9d3f5b1a742"
down_revision: str | None = "b7e2c9a4d160"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    verdict = postgresql.ENUM(
        "accepted", "corrected", "rejected", name="adjudication_verdict", create_type=False
    )
    verdict.create(op.get_bind(), checkfirst=True)

    op.create_table(
        "adjudications",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "annotation_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("annotations.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "reviewer_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("verdict", verdict, nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint(
            "annotation_id", "reviewer_id", name="uq_adjudication_annotation_reviewer"
        ),
    )
    op.create_index("ix_adjudications_annotation_id", "adjudications", ["annotation_id"])
    op.create_index("ix_adjudications_reviewer_id", "adjudications", ["reviewer_id"])

    op.add_column(
        "annotations",
        sa.Column("adjudicates_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_annotations_adjudicates_id",
        "annotations",
        "annotations",
        ["adjudicates_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_annotations_adjudicates_id", "annotations", ["adjudicates_id"])


def downgrade() -> None:
    op.drop_index("ix_annotations_adjudicates_id", table_name="annotations")
    op.drop_constraint("fk_annotations_adjudicates_id", "annotations", type_="foreignkey")
    op.drop_column("annotations", "adjudicates_id")
    op.drop_index("ix_adjudications_reviewer_id", table_name="adjudications")
    op.drop_index("ix_adjudications_annotation_id", table_name="adjudications")
    op.drop_table("adjudications")
    postgresql.ENUM(name="adjudication_verdict").drop(op.get_bind(), checkfirst=True)
