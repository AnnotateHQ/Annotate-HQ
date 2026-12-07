#!/usr/bin/env bash
# Annotate HQ: PostgreSQL restore script.
# Restores from a backup created by backup-db.sh.
#
# Usage:
#   ./restore-db.sh backups/annotatehq_backup_20250101_120000.sql.gz
#
# WARNING: This will DROP and recreate all tables. Existing data will be lost.
# Requires: docker compose running (postgres container must be healthy)

set -euo pipefail

# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"

COMPOSE_DIR="$(dirname "$0")/../docker"

if [ -z "${1:-}" ]; then
    echo "Usage: $0 <backup_file.sql.gz>"
    echo ""
    echo "Available backups:"
    BACKUP_DIR="$(dirname "$0")/../../backups"
    if [ -d "$BACKUP_DIR" ]; then
        ls -lhtr "$BACKUP_DIR"/annotatehq_backup_*.sql.gz 2>/dev/null || echo "  (none found in $BACKUP_DIR)"
    fi
    exit 1
fi

BACKUP_FILE="$1"

if [ ! -f "$BACKUP_FILE" ]; then
    echo "ERROR: Backup file not found: $BACKUP_FILE"
    exit 1
fi

# The database this script overwrites: this stack's own, or the only one
# running on the machine.
CONTAINER=$(find_service postgres)
if [ -z "$CONTAINER" ]; then
    echo "ERROR: PostgreSQL container not found. Is the stack running?" >&2
    exit 1
fi

# Detect a damaged file now, before anything is stopped or replaced: one that
# is not a complete gzip file, or one whose dump stopped early (pg_dump writes
# the "complete" line near the end, and a gzip file can be valid even when the
# dump inside it never finished).
if ! gunzip -t "$BACKUP_FILE" 2>/dev/null; then
    echo "ERROR: $BACKUP_FILE is damaged or not a gzip file; nothing was changed." >&2
    exit 1
fi
if ! gunzip -c "$BACKUP_FILE" | tail -n 20 | grep -F "PostgreSQL database dump complete" > /dev/null; then
    echo "ERROR: $BACKUP_FILE is a dump that stopped before the end; nothing was changed." >&2
    exit 1
fi

DB_USER="${POSTGRES_USER:-annotatehq}"
DB_NAME="${POSTGRES_DB:-annotatehq}"
# Every SQL statement this script runs itself looks up names in pg_catalog
# only. The app's role owns the database and could otherwise set a search
# path that puts its own functions ahead of the built-in ones, which would
# then run here with the administrator's rights.
PSQL_ENV=(-e "PGOPTIONS=-c search_path=pg_catalog")

TARGET_NAME=$(docker inspect --format '{{.Name}}' "$CONTAINER" | sed 's|^/||')
echo "==================================================="
echo "  WARNING: This will REPLACE the current database!"
echo "  File:   $BACKUP_FILE"
echo "  Target: $TARGET_NAME"
echo "==================================================="
read -rp "Type 'yes' to confirm: " CONFIRM
if [ "$CONFIRM" != "yes" ]; then
    echo "Aborted."
    exit 0
fi

echo "[$(date)] Restoring from: $BACKUP_FILE"

# The app must not use the database while its tables are dropped: the
# restore's DROPs wait for open transactions (and every app query then waits
# for the DROPs), and any write that gets through mixes with the restored
# data. Stop the services that write, then end any remaining sessions.
echo "[$(date)] Stopping backend, celery and tracker for the restore..."
# Stops the app of the same Compose project as the database being replaced.
# For a stack started under another project name, `stop` on this directory's
# default project would match nothing and still succeed, leaving the API
# writing during the restore.
PROJECT=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$CONTAINER")
if [ -z "$PROJECT" ]; then
    echo "ERROR: $TARGET_NAME is not part of a compose project; stop the app yourself, then re-run." >&2
    exit 1
fi
restart_app() {
    docker compose -p "$PROJECT" -f "$COMPOSE_DIR/docker-compose.yml" start backend celery tracker 2>/dev/null \
        || echo "  (start them yourself: docker compose -p $PROJECT start backend celery tracker)"
}
# From the moment anything may have been stopped, the app is started again
# however the script ends (an error, a refusal, Ctrl-C).
trap restart_app EXIT
if ! docker compose -p "$PROJECT" -f "$COMPOSE_DIR/docker-compose.yml" stop backend celery tracker 2>/dev/null; then
    # Refuse rather than warn: with the API still running, its workers
    # reconnect as soon as their sessions are ended and write into the middle
    # of the restore.
    echo "ERROR: could not stop backend, celery and tracker via compose. Stop them yourself, then re-run." >&2
    exit 1
fi
# Check that they really stopped: every service stopped above writes to the
# database.
for service in backend celery tracker; do
    if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$service")" ]; then
        echo "ERROR: $service is still running in project $PROJECT; stop it, then re-run." >&2
        exit 1
    fi
done

docker exec "${PSQL_ENV[@]}" "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -c \
    "SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
     WHERE datname = pg_catalog.current_database() AND pid <> pg_catalog.pg_backend_pid();" > /dev/null

# A copy of what is about to be replaced, so a restore of the wrong file can
# itself be undone.
umask 077
SAFETY="$(dirname "$BACKUP_FILE")/annotatehq_prerestore_$(date +%Y%m%d_%H%M%S).sql.gz"
echo "[$(date)] Saving the current database to $SAFETY first..."
if ! docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" \
        --no-owner --no-privileges --clean --if-exists | gzip > "$SAFETY" \
    || ! gunzip -t "$SAFETY" 2>/dev/null; then
    rm -f "$SAFETY"
    echo "ERROR: could not save the current database; nothing was changed." >&2
    exit 1
fi

# Restore as the app's own role where there is one, signed in as that role,
# so everything the dump creates belongs to it and nothing in the file runs
# with more rights than the app has. Restored as the administrator, any
# function in the dump would be owned by the administrator, and one planted
# by a compromised app account would then run with the administrator's
# rights. (Switching role inside the administrator's session is not enough:
# a line in the file can switch it back.) The app role must own the current
# tables to drop them; ensure-app-db-role.sh makes sure of that. Inside the
# container, the database lets a local account in without a password.
RESTORE_USER="$DB_USER"
# A failed query is an error, not "no app role". Otherwise the restore would
# run as the administrator after all.
if ! HAS_APP_ROLE=$(docker exec "${PSQL_ENV[@]}" "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tA \
        -c "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'annotatehq_app'"); then
    echo "ERROR: could not query the database; nothing was changed." >&2
    exit 1
fi
if [ "$HAS_APP_ROLE" = "1" ]; then
    ANNOTATEHQ_PG_CONTAINER="$CONTAINER" bash "$(dirname "$0")/ensure-app-db-role.sh" --if-exists
    RESTORE_USER=annotatehq_app
fi

# One transaction for the whole file: the dump drops every table first, and a
# file that fails halfway (damaged, or older than the schema) must not leave
# the database half-dropped. The BEGIN and the COMMIT are sent in the stream
# itself, the COMMIT only once the whole file has been read. psql's own
# --single-transaction commits at the end of its input, and a stream cut short
# (a dropped SSH session, Ctrl-C, a read error) looks exactly like the end.
# Without the COMMIT, psql closes the session and the server rolls back.
echo "[$(date)] Restoring..."
if ! { printf 'BEGIN;\n'; gunzip -c "$BACKUP_FILE" && printf 'COMMIT;\n'; } \
    | docker exec -i "$CONTAINER" psql \
    -U "$RESTORE_USER" \
    -d "$DB_NAME" \
    --set ON_ERROR_STOP=on \
    -f - > /dev/null; then
    echo "ERROR: the restore failed and was rolled back; the database is as it was." >&2
    exit 1
fi

# Gives anything the administrator still owns back to the app's role. Does
# nothing on a deployment without that role.
ANNOTATEHQ_PG_CONTAINER="$CONTAINER" bash "$(dirname "$0")/ensure-app-db-role.sh" --if-exists

echo "[$(date)] Restore complete (the previous database is in $SAFETY). Starting the app again..."
# (restart_app runs on exit, set by the trap above.)
