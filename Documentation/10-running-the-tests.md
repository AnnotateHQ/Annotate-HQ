# Running the tests

Annotate HQ runs in Docker only. There is no separate local install.

Start the stack as the [README](../README.md) explains. In this development stack, the backend's
source folder is mounted into the API container, and the API reloads on every change. The
frontend is not mounted. After a frontend change, rebuild its image from `infrastructure/docker/`:

```bash
docker compose up -d --build frontend
```

## Throwaway test containers

The running containers cannot run the tests:

- The backend image has no test tools (pytest, Ruff, mypy).
- The backend image does not contain `backend/tests/`, because `backend/.dockerignore` leaves it
  out.
- The AI service images have no pytest.

Each command below therefore starts a throwaway container from the stack's own image. The
container mounts what it needs from your checkout, installs the tools as root, and is deleted
when it finishes.

## On Windows

- Run the `docker` commands from PowerShell.
- Write each command on one line. The `\` at the end of a line continues a command only in a Linux
  or Mac shell.
- Use Windows paths in `-v`, for example `C:\Users\you\Annotate-HQ\backend\tests:/app/tests`.
- Do not use Git Bash. It rewrites paths that start with `/`, and the mounts then point at the
  wrong folder.

## Backend

This runs the lint, the format check, the type check and the tests.

1. Make sure the stack is up. The tests use its Postgres and Redis.
2. Go to `infrastructure/docker/`.
3. Run the command below. Replace the path with the absolute path of `backend/tests` on your
   machine.

```bash
docker compose run --rm --no-deps -u root --entrypoint "" \
  -v /absolute/path/to/Annotate-HQ/backend/tests:/app/tests \
  backend sh -c "pip install -q '.[dev]' -c constraints.txt -c constraints-dev.txt && rm -rf build && python -m ruff check . && python -m ruff format --check . && python -m mypy src && python -m pytest -q"
```

What the parts of the command do:

- `--entrypoint ""` skips the image's start script. That script applies your checkout's
  migrations to the stack's own database before anything else. On a branch with a new migration,
  it would change your data.
- `.[dev]` adds the development tools listed in `backend/pyproject.toml`.
- `constraints.txt` pins every package to the version the image runs. `constraints-dev.txt` pins
  the tools to the versions CI uses, so a new release of a linter cannot change the result.
- `rm -rf build` removes the copy of the sources that the install leaves behind. Ruff would
  otherwise check that copy too.

The install also writes `backend/src/annotatehq_backend.egg-info` into your checkout. Git ignores
it. On Linux it belongs to root.

The test database:

- The tests never touch the app's database. They drop and recreate a database of their own,
  `annotatehq_test`, on the same Postgres server.
- The migration tests create throwaway databases named after it.
- Two runs at the same time on one server need different names. Add
  `-e ANNOTATEHQ_TEST_DB_NAME=annotatehq_test_2` after `-u root`.
- The account in `ANNOTATEHQ_DATABASE_URL` must be allowed to create databases. The development
  stack's default account, `annotatehq`, is allowed.

To run only some tests, end the command with their files instead, for example
`python -m pytest -q tests/test_auth.py tests/test_reviews.py`. You can also use `-k` with part of
the test names.

## AI services

Both AI services have their own tests. They need no model, no graphics card and no model download.
Run them from any folder, with your own absolute paths.

The SAM2 service:

```bash
docker run --rm -u root \
  -v /absolute/path/to/Annotate-HQ/infrastructure/sam2-service:/work:ro -w /work \
  -e PYTHONDONTWRITEBYTECODE=1 \
  docker-sam2 sh -c "pip install -q pytest && python -m pytest -q -p no:cacheprovider"
```

The TotalSegmentator service:

```bash
docker run --rm -u root \
  -v /absolute/path/to/Annotate-HQ/infrastructure/totalseg-service:/work:ro -w /work \
  -e PYTHONDONTWRITEBYTECODE=1 \
  docker-totalseg sh -c "pip install -q pytest && python -m pytest -q -p no:cacheprovider"
```

The checkout is mounted read-only. `PYTHONDONTWRITEBYTECODE=1` and `-p no:cacheprovider` stop
Python and pytest from writing into it. The SAM2 service's `conftest.py` points its model folders
at temporary folders, so the tests never read the stack's models.

`docker-sam2` and `docker-totalseg` are the image names that Docker Compose gave the images. Each
name is the compose project name followed by the service name. The project name is the name of the
folder that contains the compose file, `docker`, unless you set another one with `-p` or
`COMPOSE_PROJECT_NAME`. Run `docker images` to see the names on your machine.

CI also lints both services with `ruff check` and `ruff format --check` in each service folder.
Run the same two commands there before a pull request that changes a service.

## Helper and shell scripts

CI checks the Python helper scripts in `infrastructure/scripts` and `frontend/e2e/fixtures` with
Ruff and the backend's settings. It checks every shell script with ShellCheck.

Run these commands from the top folder of the repository, in a Linux or Mac shell. The list of
shell scripts comes from git.

```bash
ruff check --config backend/pyproject.toml infrastructure/scripts frontend/e2e/fixtures
ruff format --check --config backend/pyproject.toml infrastructure/scripts frontend/e2e/fixtures
docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:v0.10.0 -x $(git ls-files '*.sh')
```

## Frontend

The frontend's tests and checks run outside Docker, with Node 24, the version that CI and the
frontend's Dockerfile use. In `frontend/`, run `npm ci` once, then:

```bash
npm test              # stores, hooks, components (Vitest)
npm run lint          # ESLint, with type information; no warning allowed
npm run format:check  # Prettier
npm run build         # type check of the app (tsc), then the production build
npm run typecheck     # type check of every project: app, unit tests, e2e specs, config files
npm run knip          # unused files, exports and dependencies
npm run test:e2e      # Playwright, against the running Docker stack on :3000
```

### Browser tests (Playwright)

`npm run test:e2e` drives Chromium through the real app: nginx, the API and the database.

1. Install the browser once:

   ```bash
   npx playwright install chromium
   ```

2. Start the stack with the rate limiter off, from `infrastructure/docker/`. The suite sends
   every request from one address and would exceed the rate limits.

   ```bash
   ANNOTATEHQ_RATE_LIMIT_ENABLED=false docker compose up -d
   ```

   In PowerShell:

   ```powershell
   $env:ANNOTATEHQ_RATE_LIMIT_ENABLED="false"; docker compose up -d
   ```

3. If you changed frontend code, rebuild the image:

   ```bash
   docker compose up -d --build frontend
   ```

4. Run `npm run test:e2e` in `frontend/`.

5. When you are done, start the stack again without the variable to turn the rate limiter back on.

The suite runs against `http://localhost:3000`. Set `E2E_BASE_URL` to run it against another
stack.

The suite registers accounts and creates organizations in the stack it runs against. When it ends,
it deletes the organizations it created, but the accounts stay. Run it against a copy whose data
you can lose.

The CT tests that need TotalSegmentator or SAM2 are skipped when that service is not running.

### Running the browser tests in production mode

CI runs the suite against the stack in production mode. The tests then also go through the
startup checks, the `__Host-` sign-in cookie, and Redis failing closed (refusing sign-in checks
when Redis is down).

To run the suite this way yourself:

1. Set the variables that `.github/workflows/e2e.yml` sets: server mode, sign-up open, the rate
   limiter off, the database accounts, and random values for the signing key and the Redis and
   queue passwords.
2. Stop any other copy of the stack. Both would answer on port 3000 and use the same network range.
3. Start `backend`, `celery` and `frontend` with
   `-f docker-compose.yml -f docker-compose.prod.yml`. Give this stack a project name of its own
   with `-p`, so that it gets its own database.

## On GitHub

CI is defined in `.github/workflows/`. It runs the same checks on every push to `master` and on
every pull request, on GitHub's machines rather than in these containers.

`ci.yml` has six jobs:

| Job | What it runs |
|---|---|
| Frontend | `npm ci`, lint, format check, type check of every project, build, unit tests, Knip |
| Backend | Ruff check and format check; the same for the helper scripts; ShellCheck on every shell script; mypy; the migrations applied to an empty database (`alembic upgrade head`) and compared with the models (`alembic check`); then pytest against throwaway Postgres and Redis, with ffmpeg installed |
| SAM2 service | `ruff check` and `ruff format --check` in its folder, then `python -m pytest -q`. Runs on Python 3.10 as in its image, with the CPU build of PyTorch and no model |
| TotalSegmentator service | `ruff check` and `ruff format --check` in its folder, then `python -m pytest -q`, with no model and no PyTorch |
| Docker stack smoke | Builds the backend and frontend images (not the AI services' images) and takes a video from upload through the video worker to ready. Uses the production file and its named volumes (`infrastructure/docker/smoke-test.sh`) |
| Local setup on Linux | The same smoke test with the base compose file only, as the README runs it, with the videos in the checkout's folders |

`e2e.yml` runs the Playwright suite against the stack in production mode. When a run fails, it
keeps the HTML report, traces and screenshots for seven days.

Versions and updates:

- The development tools are installed at the versions in `backend/constraints-dev.txt`.
- Every GitHub action is pinned to a commit.
- No CI job builds the AI services' images (about 15 GB) or runs their models.
