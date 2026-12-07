"""labels.category_id: a label's number in COCO files, kept for good

Numbering the COCO categories 1, 2, 3... in the labels' current order would
change every label's category_id from one export to the next whenever Text
mode is first opened (which adds Free text first) or a label is reordered or
deleted. So each label keeps a number of its own, unique in its workspace and
never reused (workspaces.last_category_id counts them out).

Existing labels get the number the previous numbering gave them (their place
in the order by sort_order, then id, from 1), so files already exported stay
correct.

Revision ID: b7d4e2a9c6f1
Revises: a3f9c7e1d5b8
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "b7d4e2a9c6f1"
down_revision: str | None = "a3f9c7e1d5b8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("labels", sa.Column("category_id", sa.Integer(), nullable=True))
    op.add_column(
        "workspaces",
        sa.Column("last_category_id", sa.Integer(), nullable=False, server_default="0"),
    )
    op.execute(
        """
        UPDATE labels SET category_id = numbered.n
        FROM (
            SELECT id, ROW_NUMBER() OVER (
                PARTITION BY workspace_id ORDER BY sort_order, id
            ) AS n
            FROM labels
        ) AS numbered
        WHERE labels.id = numbered.id
        """
    )
    op.execute(
        """
        UPDATE workspaces SET last_category_id = counted.n
        FROM (SELECT workspace_id, MAX(category_id) AS n FROM labels GROUP BY workspace_id)
            AS counted
        WHERE workspaces.id = counted.workspace_id
        """
    )
    op.alter_column("labels", "category_id", nullable=False)
    op.create_unique_constraint(
        "uq_labels_workspace_category_id", "labels", ["workspace_id", "category_id"]
    )


def downgrade() -> None:
    op.drop_constraint("uq_labels_workspace_category_id", "labels", type_="unique")
    op.drop_column("workspaces", "last_category_id")
    op.drop_column("labels", "category_id")
