"""datasets.video_warning: the low frame rate warning is no longer given, and
is taken out of the warnings already stored

Revision ID: b5d1f7a3c9e6
Revises: a7c3e9f1b2d4
"""

from collections.abc import Sequence

from alembic import op

revision: str = "b5d1f7a3c9e6"
down_revision: str | None = "a7c3e9f1b2d4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # The other warnings of the same video stay; a video with no other warning has none.
    op.execute(
        r"""
        UPDATE datasets
        SET video_warning = NULLIF(
            btrim(
                regexp_replace(
                    video_warning,
                    '\s*Low frame rate \([^)]*\): playback and scrubbing will be coarse\.',
                    '',
                    'g'
                )
            ),
            ''
        )
        WHERE video_warning LIKE '%Low frame rate (%'
        """
    )


def downgrade() -> None:
    # The warnings taken out are not put back.
    pass
