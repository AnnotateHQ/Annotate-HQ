#!/bin/sh
set -e

echo "Running database migrations..."
alembic upgrade head

# The video worker's own database account gets its rights on the tables the
# migrations just made (src/db/worker_role.py). Nothing to do without one.
python -m src.cli grant-worker || echo "WARNING: could not grant the video worker's rights"

# Auto-create superuser on first launch if env vars are set. Create only:
# this runs at every start, and promoting an existing account here would make
# whoever controls that address a superuser. The password is read from the
# environment inside Python, never put on a command line.
if [ -n "$ANNOTATEHQ_SUPERUSER_EMAIL" ] && [ -n "$ANNOTATEHQ_SUPERUSER_PASSWORD" ]; then
    echo "Ensuring superuser account exists..."
    python -m src.cli create-superuser \
        --email "$ANNOTATEHQ_SUPERUSER_EMAIL" \
        --name "${ANNOTATEHQ_SUPERUSER_NAME:-Admin}" \
        --create-only \
        --password-from-env ANNOTATEHQ_SUPERUSER_PASSWORD || true
fi

echo "Starting Annotate HQ API server..."
exec "$@"
