#!/usr/bin/env bash
# End-to-end smoke test for the xenon-orchestrator multi-node stack.
# Requires: docker, docker-compose.
#
# Usage:
#   ./docker/smoke-test.sh
#
# Validates:
#   1. Hub and Node Docker images build successfully.
#   2. docker-compose multi-node stack comes up cleanly.
#   3. Hub /xenon/health returns 200 within 30 seconds.
#   4. API key middleware rejects unauthenticated REST requests (401).
#   5. API key middleware accepts requests with the correct X-Xenon-Api-Key header.
#   6. Node registers with Hub and appears in GET /xenon/api/nodes.
#   7. Stack tears down cleanly.

set -euo pipefail

cd "$(dirname "$0")/.."

export DB_PASSWORD=testpass
export NODE_TOKEN=testtoken
export API_KEY=testkey

cleanup() {
  echo "--- Tearing down stack ---"
  docker-compose -f docker/docker-compose.multi.yml down -v || true
}
trap cleanup EXIT

echo "--- Step 1: Build images ---"
docker build -f docker/hub.Dockerfile  -t xenon/hub:local  .
docker build -f docker/node.Dockerfile -t xenon/node:local .

echo "--- Step 2: Start stack ---"
docker-compose -f docker/docker-compose.multi.yml up -d

echo "--- Step 3: Wait for Hub health ---"
HEALTHY=false
for i in $(seq 1 10); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4723/xenon/health || echo "000")
  if [ "$STATUS" = "200" ]; then
    echo "Hub healthy"
    HEALTHY=true
    break
  fi
  echo "Waiting... ($i) status=$STATUS"
  sleep 3
done
if [ "$HEALTHY" != "true" ]; then
  echo "FAIL: Hub did not become healthy within 30s"
  exit 1
fi

echo "--- Step 4: API key enforcement ---"
NO_KEY_STATUS=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4723/xenon/api/nodes)
if [ "$NO_KEY_STATUS" != "401" ]; then
  echo "FAIL: Expected 401 without API key, got $NO_KEY_STATUS"
  exit 1
fi
echo "Unauthenticated request correctly rejected (401)"

KEY_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "X-Xenon-Api-Key: $API_KEY" http://localhost:4723/xenon/api/nodes)
if [ "$KEY_STATUS" != "200" ]; then
  echo "FAIL: Expected 200 with API key, got $KEY_STATUS"
  exit 1
fi
echo "Authenticated request succeeded (200)"

echo "--- Step 5: Node registration ---"
sleep 10
NODE_LIST=$(curl -s -H "X-Xenon-Api-Key: $API_KEY" http://localhost:4723/xenon/api/nodes)
echo "Nodes registered: $NODE_LIST"
NODE_COUNT=$(echo "$NODE_LIST" | python3 -c "import sys, json; print(len(json.load(sys.stdin)))")
if [ "$NODE_COUNT" -lt 1 ]; then
  echo "FAIL: No nodes registered with Hub"
  exit 1
fi
echo "Node registered successfully ($NODE_COUNT node(s))"

echo ""
echo "=========================================="
echo "Smoke test PASSED"
echo "=========================================="
