"""add_missing_fk_indexes

Revision ID: a7f3b2c9d814
Revises: 5e38530b2a36
Create Date: 2026-04-13 10:00:00.000000
"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a7f3b2c9d814"
down_revision: str | None = "5e38530b2a36"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_organization_members_organization_id", "organization_members", ["organization_id"]
    )
    op.create_index("ix_annotations_label_id", "annotations", ["label_id"])
    op.create_index("ix_samples_assigned_to_id", "samples", ["assigned_to_id"])
    op.create_index("ix_samples_reviewer_id", "samples", ["reviewer_id"])
    op.create_index("ix_review_comments_user_id", "review_comments", ["user_id"])


def downgrade() -> None:
    op.drop_index("ix_review_comments_user_id", table_name="review_comments")
    op.drop_index("ix_samples_reviewer_id", table_name="samples")
    op.drop_index("ix_samples_assigned_to_id", table_name="samples")
    op.drop_index("ix_annotations_label_id", table_name="annotations")
    op.drop_index("ix_organization_members_organization_id", table_name="organization_members")
