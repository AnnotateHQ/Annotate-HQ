"""tracking runs go forward only

A Track run has two phases, forward and tidying. A run whose phase is still
"backward" continues forward from where it got to: its checkpoint is emptied,
so its next chunk reads the objects' shapes at its frontier, as a run started
from there does.

Revision ID: c4e8a2f6b1d3
Revises: f3b7d1a9c5e2
"""

from collections.abc import Sequence

from alembic import op

revision: str = "c4e8a2f6b1d3"
down_revision: str | None = "f3b7d1a9c5e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        "UPDATE tracking_runs SET phase = 'forward', checkpoint = '{}'::jsonb "
        "WHERE phase = 'backward'"
    )


def downgrade() -> None:
    # Nothing to put back: a forward run is valid in the older schema too.
    pass
