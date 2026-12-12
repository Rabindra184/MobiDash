#!/usr/bin/env bash
# End-to-end smoke test for the multi-node stack (Hub, Postgres, one Rust Node).
# Requires: docker with the compose plugin, curl, python3. Publishes the Hub on host port
# HUB_PORT (default 4723).
#
# Usage:
#   ./docker/smoke-test.sh
#   HUB_PORT=14723 ./docker/smoke-test.sh   # when 4723 is taken
#
# Validates:
#   1. The Hub and Node images build.
#   2. The multi-node stack comes up.
#   3. Hub /xenon/health returns 200 within 60 seconds.
#   4. GET /xenon/api/v1/nodes refuses a request without a credential (401) and answers one with
#      the bootstrap key (200).
#   5. The Node enrolls with the shared token and is listed online in GET /xenon/api/v1/nodes.
#   6. The stack tears down, with its volumes.

set -euo pipefail

cd "$(dirname "$0")/.."

export DB_PASSWORD=testpass
export NODE_TOKEN=testtoken
export API_KEY=testkey
export HUB_PORT=${HUB_PORT:-4723}
# Build this checkout under local names, never over a pulled published image.
export XENON_HUB_IMAGE=xenon-smoke/hub:local
export XENON_NODE_IMAGE=xenon-smoke/node:local

# A project name of its own, so `down -v` never touches the volumes of another stack started
# from this directory (compose would otherwise name the project after it, "docker").
COMPOSE=(docker compose -p xenon-smoke -f docker/docker-compose.multi.yml)
HUB=http://localhost:$HUB_PORT

cleanup() {
  echo "--- Tearing down stack ---"
  "${COMPOSE[@]}" down -v || true
}
trap cleanup EXIT

echo "--- Step 1: Build images ---"
"${COMPOSE[@]}" build

echo "--- Step 2: Start stack ---"
"${COMPOSE[@]}" up -d

echo "--- Step 3: Wait for Hub health ---"
HEALTHY=false
for i in $(seq 1 20); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$HUB/xenon/health" || true)
  if [ "$STATUS" = "200" ]; then
    echo "Hub healthy"
    HEALTHY=true
    break
  fi
  echo "Waiting... ($i) status=$STATUS"
  sleep 3
done
if [ "$HEALTHY" != "true" ]; then
  echo "FAIL: Hub did not become healthy within 60s"
  "${COMPOSE[@]}" logs hub
  exit 1
fi

echo "--- Step 4: Authentication ---"
NO_KEY_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$HUB/xenon/api/v1/nodes")
if [ "$NO_KEY_STATUS" != "401" ]; then
  echo "FAIL: Expected 401 without a credential, got $NO_KEY_STATUS"
  exit 1
fi
echo "Unauthenticated request correctly rejected (401)"

KEY_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "X-Xenon-API-Key: $API_KEY" "$HUB/xenon/api/v1/nodes")
if [ "$KEY_STATUS" != "200" ]; then
  echo "FAIL: Expected 200 with the bootstrap key, got $KEY_STATUS"
  exit 1
fi
echo "Authenticated request succeeded (200)"

echo "--- Step 5: Node enrollment ---"
ONLINE=0
for i in $(seq 1 30); do
  NODE_LIST=$(curl -s -H "X-Xenon-API-Key: $API_KEY" "$HUB/xenon/api/v1/nodes")
  ONLINE=$(echo "$NODE_LIST" | python3 -c \
    "import sys, json; print(sum(1 for n in json.load(sys.stdin) if n.get('name') == 'node-1' and n.get('online')))")
  if [ "$ONLINE" -ge 1 ]; then
    break
  fi
  echo "Waiting for node-1... ($i)"
  sleep 2
done
if [ "$ONLINE" -lt 1 ]; then
  echo "FAIL: node-1 is not listed online in /xenon/api/v1/nodes: $NODE_LIST"
  "${COMPOSE[@]}" logs node-1
  exit 1
fi
echo "Nodes: $NODE_LIST"
echo "node-1 enrolled and online"

echo ""
echo "=========================================="
echo "Smoke test PASSED"
echo "=========================================="
