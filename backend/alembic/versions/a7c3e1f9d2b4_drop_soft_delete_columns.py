"""drop soft-delete columns (deletes are now hard everywhere)

Revision ID: a7c3e1f9d2b4
Revises: d4e5f6a7b8c9
Create Date: 2026-06-28 12:00:00.000000

Datasets, workspaces and samples are now hard-deleted (the row is removed and
the DB cascades; video files are purged from disk). The ``deleted_at`` columns
and the partial indexes that matched ``WHERE deleted_at IS NULL`` are no longer
used. The plain btree indexes on dataset_id / workspace_id / assigned_to_id /
reviewer_id (from the models' ``index=True``) remain and cover the read paths.
"""

import sqlalchemy as sa

from alembic import op

revision = "a7c3e1f9d2b4"
down_revision = "d4e5f6a7b8c9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Partial indexes reference deleted_at, so drop them before the columns.
    op.execute("DROP INDEX IF EXISTS ix_samples_reviewer_active")
    op.execute("DROP INDEX IF EXISTS ix_samples_assigned_active")
    op.execute("DROP INDEX IF EXISTS ix_datasets_workspace_active")
    op.execute("DROP INDEX IF EXISTS ix_samples_dataset_active")
    op.drop_column("samples", "deleted_at")
    op.drop_column("datasets", "deleted_at")
    op.drop_column("workspaces", "deleted_at")


def downgrade() -> None:
    op.add_column("workspaces", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("datasets", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("samples", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_samples_dataset_active "
        "ON samples (dataset_id) WHERE deleted_at IS NULL"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_datasets_workspace_active "
        "ON datasets (workspace_id) WHERE deleted_at IS NULL"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_samples_assigned_active "
        "ON samples (assigned_to_id) WHERE deleted_at IS NULL AND assigned_to_id IS NOT NULL"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_samples_reviewer_active "
        "ON samples (reviewer_id) WHERE deleted_at IS NULL AND reviewer_id IS NOT NULL"
    )
