#!/usr/bin/env bash
# Backup uploads and HLS media volumes alongside the database.
#
# Exits with a non-zero status when anything was not backed up (including the
# fine-tuned models), so that cron or monitoring notices. A warning written
# only to a log is easy to miss, and backups could then stop without anyone
# knowing.
set -euo pipefail

# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"

# Everything written below is private to the account running the backup. A
# media archive contains every uploaded video; with the usual default umask it
# would be readable by every account on the machine.
umask 077

BACKUP_DIR="${1:-$(dirname "$0")/../../backups}"
COMPOSE_DIR="$(dirname "$0")/../docker"
RETAIN_DAYS="${BACKUP_RETAIN_DAYS:-14}"
# The newest this many archives of each kind are always kept, whatever their
# age: pruning by age alone would delete the last good copy after a few failed
# runs.
KEEP_NEWEST="${BACKUP_KEEP_NEWEST:-3}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
BACKUP_FILE="annotatehq_media_${TIMESTAMP}.tar.gz"

mkdir -p "$BACKUP_DIR"
# umask applies only to new files. An existing directory, or archives made
# before this script set the umask, stay readable by everyone until they are
# made private here.
chmod 700 "$BACKUP_DIR"
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'annotatehq_*' -exec chmod 600 {} +
echo "[$(date)] Starting Annotate HQ media backup..."

STATUS=0
MEDIA_TMP=""
MODELS_TMP=""
trap 'rm -f ${MEDIA_TMP:+"$MEDIA_TMP"} ${MODELS_TMP:+"$MODELS_TMP"}' EXIT

# Copies a directory tree out of a container into an archive. It writes a .tmp
# file first and renames it only once the archive is complete and readable,
# so a copy that fails halfway never has a real backup's name. GNU tar's exit
# status 1 means a file changed while it was read (a transcode or a training
# run writing during the backup); the rest of the archive is intact, so it is
# kept with a warning. Anything worse (2) is a failure. Returns non-zero on
# failure.
archive() {
    local container="$1" tmp="$2" final="$3" what="$4" rc=0
    shift 4
    docker exec "$container" tar czf - "$@" > "$tmp" || rc=$?
    if [ "$rc" -le 1 ] && gzip -t "$tmp" 2>/dev/null; then
        mv "$tmp" "$final"
        if [ "$rc" -eq 1 ]; then
            echo "[$(date)] WARNING: some $what changed while being copied; what was being written then may be incomplete in this archive, the rest is not."
        fi
        echo "[$(date)] Backup of the $what complete: $final ($(du -h "$final" | cut -f1))"
        return 0
    fi
    rm -f "$tmp"
    echo "[$(date)] ERROR: copying the $what failed; they are NOT backed up." >&2
    return 1
}

# The fine-tuned AI models are backed up first. They are in the AI service's
# own volume and are the only data here that cannot be rebuilt from the
# uploads (each is the result of a training run that someone chose to keep).
# tar only reads the volume. Partly written files (.partial) are left out.
MODELS_FILE="annotatehq_models_${TIMESTAMP}.tar.gz"
SAM2=$(find_service sam2 || true)
if [ -n "$SAM2" ]; then
    MODELS_TMP="$BACKUP_DIR/$MODELS_FILE.tmp"
    if archive "$SAM2" "$MODELS_TMP" "$BACKUP_DIR/$MODELS_FILE" "fine-tuned models" \
        --exclude='*.partial' -C /app finetuned; then
        # Old model archives go only after a new one exists.
        prune "annotatehq_models_*.tar.gz"
    else
        STATUS=1
    fi
else
    echo "[$(date)] ERROR: AI service container not found; fine-tuned models NOT backed up." >&2
    STATUS=1
fi

# The uploaded videos (/app/uploads) and their streams (/app/hls), through
# the backend container, which mounts both.
CONTAINER=$(find_service backend || true)
if [ -n "$CONTAINER" ]; then
    MEDIA_TMP="$BACKUP_DIR/$BACKUP_FILE.tmp"
    if archive "$CONTAINER" "$MEDIA_TMP" "$BACKUP_DIR/$BACKUP_FILE" "videos" -C /app uploads hls; then
        prune "annotatehq_media_*.tar.gz"
    else
        STATUS=1
    fi
else
    echo "[$(date)] ERROR: Backend container not found; videos NOT backed up." >&2
    STATUS=1
fi

echo "[$(date)] Done."
exit "$STATUS"
