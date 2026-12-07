"""free text label flag

The workspace's Free text label is identified by a flag, not by its name, so
after a rename it is still the label for writing free text on a frame, and a
second one is never created beside it. One per workspace. An existing one,
found by its name, gets the flag.

Revision ID: a9d3f5b7c2e1
Revises: e8b4d2a6c1f7
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "a9d3f5b7c2e1"
down_revision: str | None = "e8b4d2a6c1f7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "labels",
        sa.Column("free_text", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    # As text: on a new database, 'text' joined the enum in this same
    # transaction, and Postgres refuses a new value used before it commits.
    op.execute(
        """
        UPDATE labels SET free_text = true
        WHERE id IN (
            SELECT DISTINCT ON (workspace_id) id FROM labels
            WHERE label_type::text = 'text' AND lower(name) ~ '^free text( [0-9]+)?$'
            ORDER BY workspace_id, sort_order, created_at
        )
        """
    )
    op.create_index(
        "uq_labels_free_text_per_workspace",
        "labels",
        ["workspace_id"],
        unique=True,
        postgresql_where=sa.text("free_text"),
    )


def downgrade() -> None:
    op.drop_index("uq_labels_free_text_per_workspace", table_name="labels")
    op.drop_column("labels", "free_text")
