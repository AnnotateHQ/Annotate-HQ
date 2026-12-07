"""add samples at a reduced frame rate

A sample of every Nth frame of its video and nothing in between (for example
one frame per second). Its frames are stored in `keyframes`, as a sampled
sample's are.

Revision ID: f8d3a5b1c9e2
Revises: e6b1c3d8f2a7
"""

from collections.abc import Sequence

from alembic import op

revision: str = "f8d3a5b1c9e2"
down_revision: str | None = "e6b1c3d8f2a7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TYPE sample_type ADD VALUE IF NOT EXISTS 'reduced_fps'")


def downgrade() -> None:
    # Postgres cannot take a value out of an enum: left unused, it is harmless.
    # These samples become keyframe samples of the whole video, with the same
    # frames.
    op.execute("UPDATE samples SET sample_type = 'keyframes' WHERE sample_type = 'reduced_fps'")
