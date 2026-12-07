#!/usr/bin/env bash
#
# End-to-end smoke test for the Dockerized stack: registers a user, creates an
# org/workspace/dataset, uploads a tiny generated video, and asserts the Celery
# worker processed it to `ready`. This covers the upload path, the storage
# permissions and the Celery wiring, so a break in any of them fails CI
# instead of showing up only in manual testing.
#
# Assumes the stack is already up (frontend on :3000, celery running). It goes
# through nginx, as a browser does: the production overlay does not publish
# the API's own port. CI runs it once with named volumes
# (docker-compose.prod.yml) and once with the base file's bind-mounted
# folders, so both storage layouts are checked for write access by the app's
# non-root account.
#
# COMPOSE_FILE selects which compose file(s) `docker compose` uses.
set -euo pipefail

export COMPOSE_FILE="${COMPOSE_FILE:-infrastructure/docker/docker-compose.yml}"
BASE="${BASE:-http://localhost:3000/api}"
STAMP="$(date +%s)"
EMAIL="smoke_${STAMP}@example.com"
PW="Smoke!passw0rd123"
TMP="smoke_${STAMP}.mp4"

PYBIN=""
for cand in python3 python; do
  if "$cand" -c "import sys" >/dev/null 2>&1; then PYBIN="$cand"; break; fi
done
[ -n "$PYBIN" ] || { echo "FAIL: no working python interpreter found"; exit 1; }
py() { "$PYBIN" -c "import sys,json;print(json.load(sys.stdin)$1)"; }
cleanup() { rm -f "$TMP"; }
trap cleanup EXIT

echo "1/6 wait for backend health"
for i in $(seq 1 60); do
  if curl -sf "$BASE/health" >/dev/null 2>&1; then break; fi
  [ "$i" = 60 ] && { echo "FAIL: backend never became healthy"; exit 1; }
  sleep 2
done

echo "2/6 generate a tiny test video in the backend container (has ffmpeg)"
docker compose exec -T backend sh -c \
  "ffmpeg -y -f lavfi -i testsrc=duration=1:size=320x240:rate=10 -pix_fmt yuv420p /tmp/$TMP >/dev/null 2>&1"
docker compose cp "backend:/tmp/$TMP" "./$TMP" >/dev/null

echo "3/6 register + login"
curl -sf -X POST "$BASE/auth/register" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\",\"full_name\":\"Smoke Test\"}" >/dev/null
TOKEN="$(curl -sf -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" | py "['access_token']")"
[ -n "$TOKEN" ] || { echo "FAIL: no access token"; exit 1; }

echo "4/6 create org / workspace / dataset"
auth=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
ORG="$(curl -sf -X POST "$BASE/organizations" "${auth[@]}" \
  -d "{\"name\":\"Smoke $STAMP\",\"slug\":\"smoke-$STAMP\"}" | py "['id']")"
WS="$(curl -sf -X POST "$BASE/workspaces?organization_id=$ORG" "${auth[@]}" \
  -d "{\"name\":\"WS\",\"slug\":\"smoke-ws-$STAMP\"}" | py "['id']")"
DS="$(curl -sf -X POST "$BASE/datasets?workspace_id=$WS" "${auth[@]}" \
  -d "{\"name\":\"DS\"}" | py "['id']")"

echo "5/6 upload the video (stored by the app's non-root account)"
curl -sf -X POST "$BASE/media/$DS/upload" -H "Authorization: Bearer $TOKEN" \
  -F "file=@$TMP" >/dev/null

echo "6/6 poll dataset until the Celery worker finishes processing"
STATUS=""
for i in $(seq 1 60); do
  STATUS="$(curl -sf "$BASE/datasets/$DS" -H "Authorization: Bearer $TOKEN" | py "['video_status']")"
  echo "   poll $i: $STATUS"
  case "$STATUS" in ready|error) break;; esac
  sleep 2
done

# The worker must have actually run the task (not just the in-process fallback).
if ! docker compose logs celery 2>&1 | grep -q "annotatehq.process_video.*succeeded"; then
  echo "FAIL: no 'annotatehq.process_video succeeded' in the Celery log"
  exit 1
fi
[ "$STATUS" = "ready" ] || { echo "FAIL: video_status=$STATUS (expected ready)"; exit 1; }

echo "SMOKE PASS: upload -> Celery -> ready (non-root)"
