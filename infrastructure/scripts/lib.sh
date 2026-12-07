# shellcheck shell=bash
# Annotate HQ: helpers shared by the backup, restore and database role
# scripts. Sourced by them, not run on its own.
#
# The caller sets COMPOSE_DIR (the folder of docker-compose.yml) before
# calling find_service, and BACKUP_DIR, RETAIN_DAYS and KEEP_NEWEST before
# calling prune.

# Prints the container of a Compose service: this stack's own, or else the
# only one running on the machine. It searches by the Compose service label,
# not by name, because a name filter matches any container with the service's
# name in its own. The label matches containers from any Compose project, so
# when several run (another stack on this machine) it fails and the operator
# chooses, not the script; the second argument says how to choose.
find_service() {
    local service="$1" hint="${2:-}" found
    [ -n "$hint" ] || hint="run this from the stack's own directory"
    found=$(docker compose -f "$COMPOSE_DIR/docker-compose.yml" ps -q "$service" 2>/dev/null || true)
    if [ -z "$found" ]; then
        found=$(docker ps --filter "label=com.docker.compose.service=$service" --format '{{.Names}}')
        if [ "$(printf '%s\n' "$found" | grep -c .)" -gt 1 ]; then
            echo "ERROR: several '$service' containers are running ($(printf '%s' "$found" | tr '\n' ' ')); $hint." >&2
            return 1
        fi
    fi
    printf '%s' "$found"
}

# Deletes the files in BACKUP_DIR that match a pattern and are older than
# RETAIN_DAYS days, but never the newest KEEP_NEWEST, whatever their age:
# after a pause longer than the retention period (a server switched off, a
# broken cron line), the first new backup must not delete every older one at
# once. The names contain the time they were made, so sorting by name sorts
# by age. RETAIN_DAYS of 0 turns pruning off.
prune() {
    local pattern="$1" count=0 f
    if [ "$RETAIN_DAYS" -le 0 ]; then
        return 0
    fi
    while IFS= read -r f; do
        if [ -n "$(find "$f" -mtime +"$RETAIN_DAYS")" ]; then
            rm -f "$f"
            count=$((count + 1))
        fi
    done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "$pattern" | sort -r | tail -n +$((KEEP_NEWEST + 1)))
    if [ "$count" -gt 0 ]; then
        echo "[$(date)] Pruned $count backup(s) matching $pattern older than $RETAIN_DAYS days."
    fi
}
