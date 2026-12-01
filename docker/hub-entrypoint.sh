#!/bin/sh
# Hub container entrypoint: apply DB migrations, then start the service.
# Fails fast on migration errors — Hub must not start against a stale schema.
set -e

echo "[entrypoint] Applying Prisma migrations..."
cd /app/packages/core
./node_modules/.bin/prisma migrate deploy
cd /app

echo "[entrypoint] Starting Xenon Hub..."
exec node packages/hub/dist/index.js
