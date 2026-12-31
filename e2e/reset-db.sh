#!/bin/zsh
# Durable e2e database reset (Steve approved 12/31/26 — "just do it").
#
# Recreates the minimal e2e test database from scratch:
#   dropdb/createdb ripfit_test  →  run all migrations  →  apply e2e seed.
#
# Usage (from the repo root):
#   ./e2e/reset-db.sh
#
# Notes:
# - Uses the Homebrew postgresql@14 binaries (port 5433, user ripfit, trust auth).
# - Kills any local backend holding a connection (dropdb fails with
#   "being accessed by other users" otherwise). The backend is NOT restarted —
#   start it afterwards with the command in the handoff doc.
# - This is the minimal e2e DB. Rich content (owner-style verification) is a
#   separate step: node backend/scripts/one-off/seed-content-2-2.js

set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN=/opt/homebrew/opt/postgresql@14/bin
DB_HOST=localhost
DB_PORT=5433
DB_USER=ripfit
DB_NAME=ripfit_test

echo "==> Stopping any local backend holding connections..."
pkill -f "node src/app.js" 2>/dev/null || true
sleep 1

echo "==> Recreating $DB_NAME..."
"$PGBIN/dropdb" -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" --if-exists "$DB_NAME"
"$PGBIN/createdb" -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" "$DB_NAME"

echo "==> Running migrations..."
cd "$REPO/backend"
DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER="$DB_USER" DB_PASSWORD= DB_NAME="$DB_NAME" npm run migrate --silent

echo "==> Applying e2e seed..."
PGPASSWORD= "$PGBIN/psql" -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -q -f "$REPO/e2e/seed/seed.sql"

echo "==> Done. $DB_NAME is fresh and seeded."
echo "    Start the backend with the handoff-doc command, then run:"
echo "    cd e2e && E2E_BASE_URL=http://localhost:8080/ripfit-app/ npx playwright test"
