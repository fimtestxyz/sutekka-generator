#!/bin/sh
# Vercel build steps for sutekka-generator.
# Kept as a script because vercel.json rejects a buildCommand longer than
# 256 characters on Git-based deployments (CLI deploys never enforced it).
set -e
python3 -m venv .venv
.venv/bin/pip install Pillow -q
.venv/bin/python scripts/build_sticker_index.py
if [ -n "$DIRECT_URL" ] && [ -n "$DATABASE_URL" ]; then
  # `migrate deploy` takes a Postgres advisory lock. If a previous build
  # died while holding it, the lock can stay held and every later build
  # fails with P1002 even when there is nothing to migrate (2026-11-30:
  # two sutekka builds failed this way on a commit with no schema
  # change). `migrate status` only reads the _prisma_migrations table —
  # it never takes the lock — so gate the deploy on it: skip the deploy
  # when the schema is already up to date, and only take the lock when
  # a migration is actually pending. A database that is truly
  # unreachable still fails loudly: `migrate status` then prints no
  # "up to date" line, so we fall through to `migrate deploy` and its
  # error is the build error.
  STATUS_OUTPUT=$(npx prisma migrate status 2>&1) || true
  echo "$STATUS_OUTPUT"
  case "$STATUS_OUTPUT" in
    *"up to date"*)
      echo "Database schema is up to date, skipping migrate deploy"
      ;;
    *)
      npx prisma migrate deploy
      ;;
  esac
  node prisma/seed.js
else
  echo "DB env vars not set, skipping migrate/seed"
fi
