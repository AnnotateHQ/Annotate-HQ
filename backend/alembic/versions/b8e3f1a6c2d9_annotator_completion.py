"""each annotator's own "done": a sample is completed once all of them are

Each annotator's assignment records when they marked their own work complete,
and the sample is completed only once all of them have. With a single status
per sample, the first annotator to press Mark Complete would complete it for
everyone, and a reviewer could start the review (which locks the annotators'
work) while the others were still drawing.

Samples already completed, in review or approved count their annotators as
done, so nothing changes for them.

Revision ID: b8e3f1a6c2d9
Revises: a7d4c2e9f135
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "b8e3f1a6c2d9"
down_revision: str | None = "a7d4c2e9f135"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "sample_assignments",
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.execute(
        """
        UPDATE sample_assignments AS a
        SET completed_at = now()
        FROM samples AS s
        WHERE a.sample_id = s.id
          AND a.role = 'annotator'
          AND s.status IN ('completed', 'review', 'approved')
        """
    )


def downgrade() -> None:
    op.drop_column("sample_assignments", "completed_at")
