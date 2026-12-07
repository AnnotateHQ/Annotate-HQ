"""workspaces.kind: a workspace is for surgical video or for CT scans

Each workspace contains one kind of media, and shows the tools, wording and
models of that kind. An existing workspace gets "ct" when it has datasets and
every one of them is a CT scan, and "video" otherwise (a workspace with both
stays a video one; its scans still open).

Revision ID: d7e2b9c4a1f6
Revises: c3a8d5f1e7b2
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "d7e2b9c4a1f6"
down_revision: str | None = "c3a8d5f1e7b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "workspaces",
        sa.Column("kind", sa.String(16), server_default="video", nullable=False),
    )
    # A dataset that never received a file is "video" by default, so only
    # datasets with a file (or a scan waiting for its series) decide what the
    # workspace contains.
    op.execute(
        """
        UPDATE workspaces w SET kind = 'ct'
        WHERE EXISTS (
            SELECT 1 FROM datasets d WHERE d.workspace_id = w.id AND d.media_kind = 'ct'
          )
          AND NOT EXISTS (
            SELECT 1 FROM datasets d
            WHERE d.workspace_id = w.id AND d.media_kind <> 'ct'
              AND d.video_filename IS NOT NULL
          )
        """
    )


def downgrade() -> None:
    op.drop_column("workspaces", "kind")
