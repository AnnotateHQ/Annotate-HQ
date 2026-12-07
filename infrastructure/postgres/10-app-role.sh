#!/bin/sh
# Create the application's own database role on a FRESH database.
#
# Postgres runs the scripts in /docker-entrypoint-initdb.d once, the first time
# it starts on an empty data directory. POSTGRES_USER, the account that step
# creates, is a superuser: it can read any file the database server can, run
# programs on its host, and rewrite any row. The API needs none of that, so it
# should not connect with it. With ANNOTATEHQ_APP_DB_PASSWORD set, this script
# creates "annotatehq_app", an ordinary role that owns the application
# database and nothing else, for ANNOTATEHQ_DATABASE_URL to use.
#
# When it is unset (a developer's machine, or the test suite, which has to
# create and drop databases), nothing happens and the app keeps connecting as
# POSTGRES_USER.
#
# A database that already has data never runs this file. For one of those, use
# infrastructure/scripts/ensure-app-db-role.sh instead.
#
# Written to be sourced as well as run. The Postgres image runs an init script
# only when it is executable and otherwise sources it into its own shell, and a
# checkout on Linux may not have the executable bit set. When the script is
# sourced, an `exit` here would end the image's whole first start halfway, so
# the normal path has no exit, only one if. (The refusal below exits
# deliberately: it is meant to stop the setup, sourced or not.)
set -e

if [ -z "${ANNOTATEHQ_APP_DB_PASSWORD:-}" ]; then
  echo "10-app-role: ANNOTATEHQ_APP_DB_PASSWORD not set, the app will connect as ${POSTGRES_USER}"
else
  # A production install (one with an app role) whose superuser still has a
  # password published in this repository. The app never uses that account,
  # so none of the app's startup checks would notice, yet the account can run
  # programs on this server. Refuse to finish setting up. The same applies to
  # an app or worker password copied from the example file.
  refuse=""
  case "${POSTGRES_PASSWORD:-}" in
    ""|annotatehq_dev|CHANGE_ME*) refuse="POSTGRES_PASSWORD" ;;
  esac
  case "${ANNOTATEHQ_APP_DB_PASSWORD}" in
    annotatehq_dev*|CHANGE_ME*) refuse="${refuse:+$refuse and }ANNOTATEHQ_APP_DB_PASSWORD" ;;
  esac
  case "${ANNOTATEHQ_WORKER_DB_PASSWORD:-}" in
    annotatehq_dev*|CHANGE_ME*) refuse="${refuse:+$refuse and }ANNOTATEHQ_WORKER_DB_PASSWORD" ;;
  esac
  if [ -n "$refuse" ]; then
    echo "10-app-role: $refuse is empty or an example value; set a real one" >&2
    # By now the new, still empty database has already been written, with the
    # example password. If it were left in place, the next start would skip
    # this script (it only runs on an empty data directory) and run Postgres
    # with that password and no app role, so the message explains how to
    # remove it.
    #
    # That message is shown only during a first start, which is checked
    # rather than assumed: the script is mounted inside the running
    # container, and someone may run it there by hand against a live
    # database, which must never be removed. During a first start, the
    # temporary server listens on no network address and the new database
    # has no tables yet.
    first_start=$(psql -XtA --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c \
      "SELECT current_setting('listen_addresses') = '' AND NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public')" \
      2>/dev/null || true)
    if [ "$first_start" = "t" ]; then
      echo "10-app-role: the new database has no data yet. Set real values in infrastructure/docker/.env," >&2
      echo "10-app-role: then remove the new database and start again, from infrastructure/docker:" >&2
      echo "10-app-role:   docker compose -f docker-compose.yml -f docker-compose.prod.yml down" >&2
      echo "10-app-role:   docker volume rm docker_pgdata   (docker volume ls shows the name: <project>_pgdata)" >&2
    else
      echo "10-app-role: not a first start, nothing was changed" >&2
    fi
    exit 1
  fi
  # The password is read from the environment inside psql and reaches SQL
  # through psql's own variable quoting (:'pw'), so it is never on a command
  # line.
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\set pw `printenv ANNOTATEHQ_APP_DB_PASSWORD`
CREATE ROLE annotatehq_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
SELECT format('ALTER DATABASE %I OWNER TO annotatehq_app', current_database()) \gexec
SQL
  echo "10-app-role: created role annotatehq_app as owner of ${POSTGRES_DB}"
  # The video worker's own role, when it has a password. For now it may only
  # connect; the API grants its rights on the tables at every start, once the
  # migrations have created them (backend/src/db/worker_role.py).
  if [ -n "${ANNOTATEHQ_WORKER_DB_PASSWORD:-}" ]; then
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\set wpw `printenv ANNOTATEHQ_WORKER_DB_PASSWORD`
CREATE ROLE annotatehq_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'wpw';
SELECT format('GRANT CONNECT ON DATABASE %I TO annotatehq_worker', current_database()) \gexec
SQL
    echo "10-app-role: created role annotatehq_worker"
  fi
fi
