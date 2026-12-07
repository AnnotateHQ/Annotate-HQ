"""tracking_runs.is_final and tracked_objects.is_final: Track in the final set

The owner of a sample's final set can track objects in it, as an annotator
does in their own annotations. A run in the final set starts from the final
set's shapes and its objects belong to the final set, never to a person's own
annotations.

A downgrade deletes the final set's runs and objects first: kept, they would
become their owner's own objects. Shapes already added to the final set stay.

Revision ID: f2b8d4a6c1e9
Revises: e7c2a9d4b1f6
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "f2b8d4a6c1e9"
down_revision: str | None = "e7c2a9d4b1f6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    for table in ("tracking_runs", "tracked_objects"):
        op.add_column(
            table,
            sa.Column("is_final", sa.Boolean(), server_default=sa.false(), nullable=False),
        )


def downgrade() -> None:
    op.execute("DELETE FROM tracked_objects WHERE is_final")
    op.execute("DELETE FROM tracking_runs WHERE is_final")
    for table in ("tracked_objects", "tracking_runs"):
        op.drop_column(table, "is_final")
