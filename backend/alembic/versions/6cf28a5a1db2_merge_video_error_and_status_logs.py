"""merge_video_error_and_status_logs

Revision ID: 6cf28a5a1db2
Revises: b2e4f8a1c093, c16c3b4109b3
Create Date: 2026-04-07 18:51:31.674048
"""

from collections.abc import Sequence

revision: str = "6cf28a5a1db2"
down_revision: str | None = ("b2e4f8a1c093", "c16c3b4109b3")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
