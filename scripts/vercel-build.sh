#!/bin/sh
# Vercel build steps for sutekka-generator.
# Kept as a script because vercel.json rejects a buildCommand longer than
# 256 characters on Git-based deployments (CLI deploys never enforced it).
set -e
python3 -m venv .venv
.venv/bin/pip install Pillow -q
.venv/bin/python scripts/build_sticker_index.py
if [ -n "$DIRECT_URL" ] && [ -n "$DATABASE_URL" ]; then
  npx prisma migrate deploy
  node prisma/seed.js
else
  echo "DB env vars not set, skipping migrate/seed"
fi
