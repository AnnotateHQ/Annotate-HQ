#!/usr/bin/env bash
# Annotate HQ: give the application its own, non-superuser database role.
#
# The bundled Postgres creates one account, POSTGRES_USER, and it is a
# superuser. A superuser can read any file the database server can, run
# programs on its host and rewrite any row, none of which the API needs. This
# script creates "annotatehq_app", an ordinary role, and makes it the owner of
# the application database and everything in it, so ANNOTATEHQ_DATABASE_URL
# can use it instead.
#
# Run it once on a deployment that already has data, then switch the URL:
#
#   1. add  ANNOTATEHQ_APP_DB_PASSWORD=<a long random value>  to infrastructure/docker/.env
#   2. bash infrastructure/scripts/ensure-app-db-role.sh
#   3. set  ANNOTATEHQ_DATABASE_URL=postgresql+asyncpg://annotatehq_app:<that value>@postgres:5432/annotatehq
#   4. docker compose ... up -d
#
# A brand-new deployment does not need it: with ANNOTATEHQ_APP_DB_PASSWORD set
# before the first start, the database creates the role by itself
# (infrastructure/postgres/10-app-role.sh).
#
# It also sets the password of the database administrator (POSTGRES_USER) to
# the POSTGRES_PASSWORD value in the settings file. Postgres reads that value
# only when it creates the database at first start, so an install made before
# a real password was set keeps its original password (often the example from
# this repository), whatever the file contains now. The administrator can run
# programs on the database server, so this matters even though the app no
# longer signs in with that account.
#
# It is safe to run more than once. restore-db.sh runs it before a restore,
# because the restore signs in as annotatehq_app and must be able to drop the
# tables it replaces, and again afterwards, to hand over anything the
# administrator still owns. (A deployment with no app role restores as the
# administrator.)
#
# Usage:
#   ./ensure-app-db-role.sh             # create or update the role, transfer ownership
#   ./ensure-app-db-role.sh --if-exists # only transfer ownership, and only if the role exists

set -euo pipefail

# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"

COMPOSE_DIR="$(dirname "$0")/../docker"
ONLY_IF_EXISTS=false
[ "${1:-}" = "--if-exists" ] && ONLY_IF_EXISTS=true

# ANNOTATEHQ_PG_CONTAINER names the container directly, for a database that is
# not this stack's own (a restore drill on a scratch container, for instance).
CONTAINER="${ANNOTATEHQ_PG_CONTAINER:-}"
if [ -z "$CONTAINER" ]; then
    CONTAINER=$(find_service postgres "set ANNOTATEHQ_PG_CONTAINER")
fi
if [ -z "$CONTAINER" ]; then
    echo "ERROR: PostgreSQL container not found. Is the stack running?" >&2
    exit 1
fi

# Reads a value from the .env file the way Compose does: the last assignment
# wins, and a Windows line ending, surrounding spaces and one pair of quotes
# are removed. Read as raw text, a quoted value would make the quotes part of
# the password, and the app would be locked out once its URL used the real
# password.
env_file_value() {
    local v
    v="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$COMPOSE_DIR/.env" | tail -1 | cut -d= -f2- | tr -d '\r' || true)"
    v="${v#"${v%%[![:space:]]*}"}"
    case "$v" in
        \"*) v="${v#\"}"; v="${v%%\"*}" ;;
        \'*) v="${v#\'}"; v="${v%%\'*}" ;;
        *)
            # Unquoted: " #" starts a comment, as in Compose.
            v="${v%%[[:space:]]#*}"
            v="${v%"${v##*[![:space:]]}"}"
            ;;
    esac
    printf '%s' "$v"
}

DB_USER="${POSTGRES_USER:-annotatehq}"
DB_NAME="${POSTGRES_DB:-annotatehq}"

# Every statement here looks up names in pg_catalog only. The app's role owns
# the database and could otherwise set a search path that puts its own
# functions ahead of the built-in ones this script calls as administrator.
export PGOPTIONS="-c search_path=pg_catalog"

role_exists() {
    local out
    # A failed query is an error, not "no role". Otherwise a database that
    # cannot be reached would count as "nothing to do", and a restore would
    # finish with the app locked out of its own tables.
    if ! out=$(docker exec -e PGOPTIONS "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tA \
        -c "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'annotatehq_app'"); then
        echo "ERROR: could not query the database in $CONTAINER." >&2
        exit 1
    fi
    [ "$out" = "1" ]
}

if $ONLY_IF_EXISTS; then
    if ! role_exists; then
        echo "ensure-app-db-role: no annotatehq_app role here, nothing to do"
        exit 0
    fi
    # Resets the role's attributes to those of an ordinary role, whatever
    # changed them, and does the same for the worker's role if it exists.
    docker exec -i -e PGOPTIONS "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" \
        > /dev/null <<'SQL'
ALTER ROLE annotatehq_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT 'ALTER ROLE annotatehq_worker NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'annotatehq_worker') \gexec
SQL
else
    # Checks the administrator's password before anything is changed.
    ADMIN_PW="${POSTGRES_PASSWORD:-}"
    if [ -z "$ADMIN_PW" ] && [ -f "$COMPOSE_DIR/.env" ]; then
        ADMIN_PW="$(env_file_value POSTGRES_PASSWORD)"
    fi
    case "$ADMIN_PW" in
        ""|annotatehq_dev|CHANGE_ME*)
            echo "ERROR: set POSTGRES_PASSWORD (in the environment or in $COMPOSE_DIR/.env) to a long random value first. The database administrator keeps the password it was created with, which on an older install is the published example." >&2
            exit 1
            ;;
    esac
    # The app role's password, from the environment or from the deployment's
    # .env file.
    APP_PW="${ANNOTATEHQ_APP_DB_PASSWORD:-}"
    if [ -z "$APP_PW" ] && [ -f "$COMPOSE_DIR/.env" ]; then
        APP_PW="$(env_file_value ANNOTATEHQ_APP_DB_PASSWORD)"
    fi
    if [ -z "$APP_PW" ]; then
        echo "ERROR: set ANNOTATEHQ_APP_DB_PASSWORD (in the environment or in $COMPOSE_DIR/.env) first." >&2
        exit 1
    fi
    WORKER_PW="${ANNOTATEHQ_WORKER_DB_PASSWORD:-}"
    if [ -z "$WORKER_PW" ] && [ -f "$COMPOSE_DIR/.env" ]; then
        WORKER_PW="$(env_file_value ANNOTATEHQ_WORKER_DB_PASSWORD)"
    fi
    # Also required: on a server the video worker refuses to start without
    # a role of its own, so a missing password is reported now.
    if [ -z "$WORKER_PW" ]; then
        echo "ERROR: set ANNOTATEHQ_WORKER_DB_PASSWORD (in the environment or in $COMPOSE_DIR/.env) first." >&2
        exit 1
    fi
    # Example values are refused, as they are at the database's first start
    # (10-app-role.sh): a login whose password is published in this
    # repository can be used from every container on the network.
    for pair in "ANNOTATEHQ_APP_DB_PASSWORD:$APP_PW" "ANNOTATEHQ_WORKER_DB_PASSWORD:$WORKER_PW"; do
        case "${pair#*:}" in
            annotatehq_dev*|CHANGE_ME*)
                echo "ERROR: ${pair%%:*} is an example value; set a long random one." >&2
                exit 1
                ;;
        esac
    done
    # Create the role if it is missing, and set its password. The password is
    # passed to the container as an environment variable and read inside
    # psql, so it never appears on a command line: `-e APP_PW` names the
    # variable only, and docker copies its value from this script's own
    # environment (`-e APP_PW=value` would put the value in the host's
    # process list for anyone on the machine to read).
    export APP_PW
    docker exec -i -e APP_PW -e PGOPTIONS "$CONTAINER" \
        psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" > /dev/null <<'SQL'
\set pw `printenv APP_PW`
SELECT 'CREATE ROLE annotatehq_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'annotatehq_app') \gexec
ALTER ROLE annotatehq_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'pw';
SQL
    # The video worker's own role (see backend/src/db/worker_role.py; the API
    # grants it its table rights at every start).
    export WORKER_PW
    docker exec -i -e WORKER_PW -e PGOPTIONS "$CONTAINER" \
        psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" > /dev/null <<'SQL'
\set wpw `printenv WORKER_PW`
SELECT 'CREATE ROLE annotatehq_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'annotatehq_worker') \gexec
ALTER ROLE annotatehq_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'wpw';
SELECT format('GRANT CONNECT ON DATABASE %I TO annotatehq_worker', current_database()) \gexec
SQL
    echo "ensure-app-db-role: annotatehq_worker exists"
    # Sets the administrator's password the same way (never on a command
    # line).
    export ADMIN_PW
    docker exec -i -e ADMIN_PW -e PGOPTIONS "$CONTAINER" \
        psql -v ON_ERROR_STOP=1 -v admin="$DB_USER" -U "$DB_USER" -d "$DB_NAME" > /dev/null <<'SQL'
\set apw `printenv ADMIN_PW`
ALTER ROLE :"admin" PASSWORD :'apw';
SQL
    echo "ensure-app-db-role: the administrator account '$DB_USER' now has the password set in POSTGRES_PASSWORD"
fi

# Makes annotatehq_app the owner of the database and of every table, sequence
# and enum type in it. This is done object by object because Postgres refuses
# a blanket REASSIGN OWNED from the role the cluster was created with.
docker exec -i -e PGOPTIONS "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" > /dev/null <<'SQL'
SELECT format('ALTER DATABASE %I OWNER TO annotatehq_app', current_database()) \gexec
-- The app's role owns the database, so it can set defaults for every
-- session on it, for example a search_path that puts look-alikes of built-in
-- functions ahead of the real ones, which an administrator's psql session
-- would then run with the administrator's rights. These defaults are cleared
-- each time this script runs (and so after every restore).
SELECT format('ALTER DATABASE %I RESET ALL', current_database()) \gexec
DO $$
DECLARE obj record;
BEGIN
    FOR obj IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER TABLE public.%I OWNER TO annotatehq_app', obj.tablename);
    END LOOP;
    FOR obj IN SELECT sequence_name FROM information_schema.sequences
               WHERE sequence_schema = 'public' LOOP
        EXECUTE format('ALTER SEQUENCE public.%I OWNER TO annotatehq_app', obj.sequence_name);
    END LOOP;
    FOR obj IN SELECT t.typname FROM pg_type t
               JOIN pg_namespace n ON n.oid = t.typnamespace
               WHERE n.nspname = 'public' AND t.typtype = 'e' LOOP
        EXECUTE format('ALTER TYPE public.%I OWNER TO annotatehq_app', obj.typname);
    END LOOP;
END $$;
SQL

echo "ensure-app-db-role: annotatehq_app owns database '$DB_NAME' and everything in it"

# Grants the worker's table rights now, from the API's own list
# (backend/src/db/worker_role.py), if the API is running here. Otherwise the
# API grants them when it next starts, and the worker waits for that. Skipped
# for a database chosen with ANNOTATEHQ_PG_CONTAINER, which is not this
# stack's own.
if [ -z "${ANNOTATEHQ_PG_CONTAINER:-}" ]; then
    BACKEND=$(docker compose -f "$COMPOSE_DIR/docker-compose.yml" ps -q backend 2>/dev/null || true)
    if [ -n "$BACKEND" ]; then
        docker exec "$BACKEND" python -m src.cli grant-worker \
            || echo "WARNING: could not give annotatehq_worker its rights now; the backend gives them when it next starts." >&2
    fi
fi
