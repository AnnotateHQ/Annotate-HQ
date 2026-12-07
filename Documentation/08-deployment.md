# 8. Backups, logs and graphics cards

This guide covers the backups and logs of a server, and running Annotate HQ with or without a
graphics card.

## Backups and logs

Set up backups and logs before people start real annotation work on the server.

### Backups

The backup scripts are in [`infrastructure/scripts/`](../infrastructure/scripts/):

| Script | What it saves | How often |
|---|---|---|
| `backup-db.sh` | The database. | Nightly. The dump is small and quick. |
| `backup-media.sh` | The uploaded videos and scans, their streams, and the AI models trained or uploaded in Annotate HQ. | Weekly at least. The archive is large. |

The database is backed up more often because lost annotations cannot be recovered, while a lost
video can be uploaded again.

How the scripts behave:

- `backup-db.sh` writes the dump to a temporary file and gives it its real name only after
  checking that the dump is complete. A dump that fails halfway never looks like the newest good
  backup.
- Both scripts write to the `backups` folder at the top of the repository, or to the folder you
  give them as an argument.
- Both delete their own archives in that folder that are older than `BACKUP_RETAIN_DAYS` (14 by
  default). They always keep the newest three (`BACKUP_KEEP_NEWEST`), so a run after a long pause
  does not delete every older copy. Give the backups a folder of their own.

Schedule the backups with cron.
[`backup-crontab.example`](../infrastructure/scripts/backup-crontab.example) is ready to copy once
you have run the two commands at its top. They create `/var/backups/annotatehq` for the account
whose crontab runs the backups. The file includes a commented-out line that copies the backups to
S3. A backup on the same disk as the database protects against mistakes, not against losing the
machine.

#### The AI models in the media backup

`backup-media.sh` also saves the AI models trained or uploaded in Annotate HQ (fine-tuned SAM2
models and object detectors) into a separate file, `annotatehq_models_<time>.tar.gz`. The models
are on their own Docker volume, `sam2-finetuned`. They are the only data that cannot be rebuilt
from the uploads.

The script reads that volume through the AI service's container. If that container is not
running, or the copy fails, the script still makes the media archive but exits with an error, so
that cron or your monitoring can see the failure. Model archives follow the same retention rules
as the other archives, and old ones are deleted only once a new one has been made.

To restore the models, stop the AI service and unpack the archive into its volume through a
throwaway container. The paths in the archive start with `finetuned/`, so it unpacks into `/app`.
Run these commands from `infrastructure/docker/`. `/path/to/backups` is the folder that
`backup-media.sh` wrote to (by default, the `backups` folder at the top of the repository).

```bash
docker compose stop sam2
docker run --rm -i --user 999:999 -v docker_sam2-finetuned:/app/finetuned \
  alpine tar xzf - -C /app < /path/to/backups/annotatehq_models_<time>.tar.gz
docker compose start sam2
```

- `--user 999:999` is the AI service's own account, so the service can still change and delete
  the restored models. If your numbers differ, `docker compose exec sam2 id` shows them.
- The archive goes in on standard input (`-i`, `xzf -` and `<`). The backups are readable by their
  owner only, and the throwaway container's account is not their owner.
- The volume's name starts with the compose project's name (`docker_` above). `docker volume ls`
  shows yours.

#### Test that the backups restore

Test a restore once after deploying, and every three months after that. Start a scratch database
container, load a dump into it, and compare row counts with production. `/path/to/backups` is the
folder that `backup-db.sh` wrote to.

```bash
docker run -d --name restore-drill -e POSTGRES_PASSWORD=x postgres:16.14-alpine
until docker exec restore-drill pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do sleep 1; done
docker exec restore-drill psql -U postgres -c "CREATE ROLE annotatehq_app LOGIN" -c "CREATE DATABASE annotatehq OWNER annotatehq_app"
{ echo 'BEGIN;'; gunzip -c /path/to/backups/annotatehq_backup_<stamp>.sql.gz && echo 'COMMIT;'; } | docker exec -i restore-drill psql -U annotatehq_app -d annotatehq --set ON_ERROR_STOP=on -f -
docker exec restore-drill psql -U annotatehq_app -d annotatehq -c "SELECT count(*) FROM annotations"
docker rm -f restore-drill
```

About these commands:

- The `until` line waits for the container to finish setting up. Before that, loading the dump
  fails with "the database system is starting up". Only `-h 127.0.0.1` waits for the real server.
  During setup the image answers on its local socket earlier, and then restarts.
- The dump is restored as an ordinary role, the way the app's database runs, never as the
  administrator. Whatever is in the file then runs with no more rights than the app has. A file
  that needs more rights fails here rather than in a real restore.
- The whole file runs as one transaction, committed only once all of it has been read. Otherwise
  a file that failed or was cut short halfway would leave a half-restored copy that looks like a
  result.

If the counts match production, the backup works. Counts can match while the content does not,
so for a stronger check, compare a hash of the rows that matter:

```bash
HASH="SELECT md5(string_agg(t::text, '|' ORDER BY t.id)) FROM (SELECT id, sample_id, label_id, frame_number, annotation_type, geometry, created_by_id, adjudicates_id FROM annotations) t;"
docker exec <live-postgres> psql -U annotatehq_app -d annotatehq -t -A -c "$HASH"
docker exec restore-drill  psql -U annotatehq_app -d annotatehq -t -A -c "$HASH"
```

Run the query as the app's role on the live database too, not as the administrator. The query
runs functions that the app's role could have replaced. A deployment without the app role uses
`-U annotatehq` on the live side.

Identical hashes mean that the mask coordinates and the correction links came back, not only the
right number of rows. The restored copy also contains its `alembic_version` table, so the app
starts against it with no migration step.

#### Restoring into the live stack

After a real disaster, restore into the live stack with
[`restore-db.sh`](../infrastructure/scripts/restore-db.sh). The script works in this order:

1. It checks that the backup file is intact and that the dump inside it is complete. If not, it
   stops before changing anything.
2. It asks for confirmation and names the container it is about to overwrite.
3. It stops the API, the video worker and the tracker of that same stack, checks that they really
   stopped, and ends their database sessions.
4. It saves a copy of the current database next to the backup file
   (`annotatehq_prerestore_<time>.sql.gz`).
5. It restores in one transaction. A file that fails halfway leaves the database exactly as it
   was.

However the script ends, it starts the app again. Where the app has its own database account, the
restore signs in as that account. Everything restored then belongs to that account rather than to
the administrator, and nothing in the file can do more than the app could.

When you open a database session as the administrator by hand, add
`-e PGOPTIONS='-c search_path=pg_catalog'` after `exec`, as the scripts do:

```bash
docker compose exec -e PGOPTIONS='-c search_path=pg_catalog' postgres psql -U annotatehq
```

The app's account owns the database. A compromised app could therefore leave functions named like
built-in ones, for an administrator's session to run with the administrator's rights. The scripts
also clear any database-wide settings the app's account could have planted.

The backup and restore scripts act on the stack whose compose file is next to them, under that
folder's project name or `COMPOSE_PROJECT_NAME`. Only when that finds nothing do they look across
the machine, and they refuse if several stacks match. For a stack started with `-p NAME`, run them
with `COMPOSE_PROJECT_NAME=NAME`.

### Logs

- The compose file caps each service's local log files at 5 files of 20 MB, so a long-running
  machine cannot fill its disk. Read them with `docker compose ... logs backend`.
- In server mode, the API and the tracker write one JSON object per line, with the id of the
  request each line belongs to.
- On AWS, send the logs somewhere that outlives the machine. Set `AWS_REGION` in the settings file,
  give the instance role permission to write to CloudWatch Logs, and add
  `-f docker-compose.aws.yml` to your compose command. Every service except the https proxy
  (`caddy`) then writes to one CloudWatch log group, which you can search after the machine is
  gone. The comments in that file show how to add Caddy.

Security events have a log line of their own, with who did it and from which address. These
events are sign-ins and failed sign-ins, password changes, changes of who may do what, and
deletions. To see them, run `docker compose ... logs backend | grep audit=`.

A failed sign-in names the account by a short fingerprint instead of the email. The fingerprint
is keyed with the server's signing secret, so nobody can match a list of addresses against the log
without that secret. To check whether failed sign-ins targeted a given address, print its
fingerprint and search the log for it:

```bash
docker compose exec backend python -m src.cli email-tag person@example.com
```

Requests refused by the rate limiter also have a line of their own (`429 rate limit`). Keep these
logs for as long as you might need to answer "who deleted this, and when".

## No graphics card

Annotate HQ runs without a GPU. The AI then uses the regular processor and is much slower:
seconds per frame instead of fractions of a second. Add the CPU file to any command:

```bash
docker compose -f docker-compose.yml -f docker-compose.cpu.yml up --build
```

On a machine without a GPU, new workspaces start on SAM2's Small model. It gives much the same
outlines as Large in about a quarter of the time. A manager can change it on the workspace's
Models page.

TotalSegmentator runs on the processor in either case, because its image has the CPU build of
PyTorch (see `TOTALSEG_DEVICE` in [15-settings-reference.md](15-settings-reference.md)).

## Supported graphics cards

Any modern NVIDIA card works, from the RTX 20-series up to the latest RTX 50-series. The machine
needs an NVIDIA driver that supports CUDA 13 (`nvidia-smi` shows "CUDA Version: 13.0" or higher)
and the nvidia-container-toolkit.

The AI service's PyTorch is built for CUDA 13. On an older driver it falls back to the processor,
and only its `/health` answer shows this (`"device": "cpu"`).

AMD and Intel graphics are not supported, because the AI library works only with NVIDIA. On AWS,
the g4dn, g5 and g6 instance types all have a suitable NVIDIA card.
