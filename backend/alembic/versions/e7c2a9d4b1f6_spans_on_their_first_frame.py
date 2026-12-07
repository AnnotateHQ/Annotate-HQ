"""events and texts with a span sit on its first frame

An event or a text covering several frames is one row on the span's first
frame. A start moved in the editor's Objects tab was saved without the row's
frame number, so the exports placed the row on the picture of its old frame
and the previous and next event keys went there. Saves now keep the two
together; this puts the rows saved before back on their first frame.

Revision ID: e7c2a9d4b1f6
Revises: c4e8a2f6b1d3
"""

from collections.abc import Sequence

from alembic import op

revision: str = "e7c2a9d4b1f6"
down_revision: str | None = "c4e8a2f6b1d3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        UPDATE annotations
        SET frame_number = LEAST(
            (geometry->>'frame_start')::int,
            COALESCE((geometry->>'frame_end')::int, (geometry->>'frame_start')::int)
        )
        WHERE geometry ? 'frame_start'
          AND frame_number <> LEAST(
            (geometry->>'frame_start')::int,
            COALESCE((geometry->>'frame_end')::int, (geometry->>'frame_start')::int)
          )
        """
    )


def downgrade() -> None:
    # The old frame numbers are not kept: they were not where the rows begin.
    pass
