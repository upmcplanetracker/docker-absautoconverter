#!/usr/bin/env bash
# Runs the image the way docker-compose.yml does (read-only, no capabilities)
# and checks startup, health check and shutdown. Needs no Audiobookshelf.
# Usage: smoke-test.sh <image>
set -euo pipefail

image=$1
name=abs-autoconverter-smoke
trap 'docker rm -f "$name" > /dev/null 2>&1 || true' EXIT

fail() {
  echo "FAIL: $1" >&2
  docker logs "$name" >&2 2>&1 || true
  exit 1
}

echo "1. Missing settings stop startup with exit code 1"
code=0
output=$(docker run --rm "$image" 2>&1) || code=$?
[ "$code" -eq 1 ] || fail "exit code $code, expected 1: $output"
grep -q 'DOMAIN is required' <<< "$output" || fail "no config error: $output"

echo "2. Starts hardened, with state in /data, while Audiobookshelf is down"
docker run -d --name "$name" --read-only --tmpfs /tmp --tmpfs /data:uid=1000,gid=1000 \
  --cap-drop ALL --security-opt no-new-privileges:true --pids-limit 64 --memory 256m \
  -e DOMAIN=http://127.0.0.1:9 -e LIBRARY_ID=lib -e TOKEN=token -e RUN_ON_START=true \
  -e FAILURE_PERSIST_PATH=/data/failures.json -e SCAN_CACHE_PATH=/data/scan-cache.json \
  "$image" > /dev/null
for _ in $(seq 30); do
  grep -q 'skipping this cycle' <<< "$(docker logs "$name" 2>&1)" && break
  sleep 1
done
grep -q 'skipping this cycle' <<< "$(docker logs "$name" 2>&1)" || fail "the first cycle did not run"
docker exec "$name" node /app/healthcheck.js || fail "health check"

echo "3. SIGTERM ends it cleanly"
docker stop --time 30 "$name" > /dev/null
code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
[ "$code" -eq 0 ] || fail "exit code $code after SIGTERM, expected 0"

echo "Smoke test passed"
