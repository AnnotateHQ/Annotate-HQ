"""drop unused organizations.settings

Revision ID: a1c9e4f7b208
Revises: f4b6d8a2c1e7
Create Date: 2026-07-20

"""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "a1c9e4f7b208"
down_revision = "f4b6d8a2c1e7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A write-only catch-all: nothing in the platform ever read it, and an
    # arbitrary unvalidated JSON sink is a liability, not a feature.
    op.drop_column("organizations", "settings")


def downgrade() -> None:
    op.add_column("organizations", sa.Column("settings", JSONB, nullable=True))
