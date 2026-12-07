#!/usr/bin/env bash
# Annotate HQ: PostgreSQL backup script.
# Creates a timestamped SQL dump of the Annotate HQ database.
#
# Usage:
#   ./backup-db.sh                        # Dump to backups/ at the repository root
#   ./backup-db.sh /mnt/backups           # Dump to another directory
#   BACKUP_RETAIN_DAYS=30 ./backup-db.sh  # Delete dumps older than 30 days (default 14)
#
# Pruning always keeps the newest BACKUP_KEEP_NEWEST dumps (3 by default),
# whatever their age, and deletes older dumps in the target directory, so give
# the backups a directory of their own.
#
# Requires: docker compose running (postgres container must be healthy)

set -euo pipefail

# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"

# Everything written below is private to the account running the backup. A
# database dump contains every password hash and every email address; with
# the usual default umask it would be readable by every account on the
# machine.
umask 077

BACKUP_DIR="${1:-$(dirname "$0")/../../backups}"
COMPOSE_DIR="$(dirname "$0")/../docker"
RETAIN_DAYS="${BACKUP_RETAIN_DAYS:-14}"
KEEP_NEWEST="${BACKUP_KEEP_NEWEST:-3}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
BACKUP_FILE="annotatehq_backup_${TIMESTAMP}.sql.gz"

mkdir -p "$BACKUP_DIR"
# umask applies only to new files. An existing directory, or dumps made
# before this script set the umask, stay readable by everyone until they are
# made private here.
chmod 700 "$BACKUP_DIR"
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'annotatehq_*' -exec chmod 600 {} +

echo "[$(date)] Starting Annotate HQ database backup..."

CONTAINER=$(find_service postgres)
if [ -z "$CONTAINER" ]; then
    echo "ERROR: PostgreSQL container not found. Is the stack running?" >&2
    exit 1
fi

# Run pg_dump inside the container, compress, write to the host.
# The dump is written to a .tmp file first and renamed only after both the
# pipeline and an integrity check succeed. A dump that fails halfway must not
# leave a truncated file under the real backup name, where it would look like
# the newest good backup until someone needs it.
TMP_FILE="$BACKUP_DIR/$BACKUP_FILE.tmp"
trap 'rm -f "$TMP_FILE"' EXIT
docker exec "$CONTAINER" pg_dump \
    -U "${POSTGRES_USER:-annotatehq}" \
    -d "${POSTGRES_DB:-annotatehq}" \
    --no-owner \
    --no-privileges \
    --clean \
    --if-exists \
    | gzip > "$TMP_FILE"
gunzip -t "$TMP_FILE"
# pg_dump writes this line near the end of the dump (a few lines follow it).
# A gzip file can be valid even when the dump inside it stopped early, so this
# line is what shows that the dump itself finished. grep reads all of its
# input instead of stopping at the first match (as -q would), because with
# pipefail an early exit could fail the check through a closed pipe.
if ! gunzip -c "$TMP_FILE" | tail -n 20 | grep -F "PostgreSQL database dump complete" > /dev/null; then
    echo "ERROR: the dump stopped before the end; the previous backups are untouched." >&2
    exit 1
fi
mv "$TMP_FILE" "$BACKUP_DIR/$BACKUP_FILE"
trap - EXIT

FILESIZE=$(du -h "$BACKUP_DIR/$BACKUP_FILE" | cut -f1)
echo "[$(date)] Backup complete: $BACKUP_DIR/$BACKUP_FILE ($FILESIZE)"

# Old dumps go only after a new one exists, and never the newest few
# (BACKUP_KEEP_NEWEST, 3 by default), whatever their age.
prune "annotatehq_backup_*.sql.gz"

echo "[$(date)] Done."
