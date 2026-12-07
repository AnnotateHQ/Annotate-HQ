"""partial indexes for soft-delete listing queries

Revision ID: a1c5d8e2b099
Revises: f8a2c1e9b743
Create Date: 2026-04-29 00:00:00.000000

Adds partial indexes that match the common ``WHERE deleted_at IS NULL``
filter on dataset and sample listings. These are the hottest read paths
in the platform (dashboard, dataset page, "my samples").
"""

from alembic import op

revision = "a1c5d8e2b099"
down_revision = "f8a2c1e9b743"
branch_labels = None
depends_on = None


def upgrade() -> None:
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


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS ix_samples_reviewer_active")
    op.execute("DROP INDEX IF EXISTS ix_samples_assigned_active")
    op.execute("DROP INDEX IF EXISTS ix_datasets_workspace_active")
    op.execute("DROP INDEX IF EXISTS ix_samples_dataset_active")
