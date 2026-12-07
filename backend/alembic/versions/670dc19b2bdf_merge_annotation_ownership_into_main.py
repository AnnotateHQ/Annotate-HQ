"""merge_annotation_ownership_into_main

Revision ID: 670dc19b2bdf
Revises: b8d2e4f1a937, d4a7c2e9f315
Create Date: 2026-04-16 21:16:47.203223
"""

from collections.abc import Sequence

revision: str = "670dc19b2bdf"
down_revision: str | None = ("b8d2e4f1a937", "d4a7c2e9f315")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
