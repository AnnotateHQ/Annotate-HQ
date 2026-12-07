"""datasets.media_kind and datasets.scan_meta: a dataset contains a video or a
CT scan

A CT scan's axial slices are its frames, so the editor, SAM2 and YOLO work on
it slice by slice. media_kind records which one a dataset contains ("video"
for existing datasets); scan_meta describes a scan (size, voxel spacing,
whether its values are Hounsfield units, its default window and presets, the
file's own grid). tracking_runs.scan_window and detection_runs.scan_window:
the window SAM2 or the detector sees a CT's slices through.

Revision ID: c3a8d5f1e7b2
Revises: b9e4c1a7d3f2
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision: str = "c3a8d5f1e7b2"
down_revision: str | None = "b9e4c1a7d3f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "datasets",
        sa.Column("media_kind", sa.String(16), server_default="video", nullable=False),
    )
    op.add_column("datasets", sa.Column("scan_meta", JSONB(), nullable=True))
    op.add_column("tracking_runs", sa.Column("scan_window", JSONB(), nullable=True))
    op.add_column("detection_runs", sa.Column("scan_window", JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("detection_runs", "scan_window")
    op.drop_column("tracking_runs", "scan_window")
    op.drop_column("datasets", "scan_meta")
    op.drop_column("datasets", "media_kind")
