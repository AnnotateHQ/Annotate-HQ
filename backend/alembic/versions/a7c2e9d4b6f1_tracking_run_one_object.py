"""tracking_runs.seed_ids and object_ids: a run of one object

A Propagate longer than 600 frames runs on the server, as a Track run of that
one object: the shapes it starts from are its only keyframes, and it follows,
replaces and checks only its own object, never the person's other shapes and
objects of the label.

Revision ID: a7c2e9d4b6f1
Revises: f8d3a5b1c9e2
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "a7c2e9d4b6f1"
down_revision: str | None = "f8d3a5b1c9e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("tracking_runs", sa.Column("seed_ids", postgresql.JSONB(), nullable=True))
    op.add_column("tracking_runs", sa.Column("object_ids", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("tracking_runs", "object_ids")
    op.drop_column("tracking_runs", "seed_ids")
