#!/usr/bin/env bash
# Local setup for Daloy, without Docker. Idempotent: safe to run again.
#   - Postgres: the existing Postgres.app 17 server on port 5435 (Kita's; data on the SSD)
#   - RabbitMQ: Homebrew
# Creates roles daloy_owner / daloy_app and databases daloy / daloy_test,
# and writes api/.env (passwords generated here, stored only in that file).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/api/.env"
PG_PORT="${PG_PORT:-5435}"
PSQL_BIN="${PSQL_BIN:-/Applications/Postgres.app/Contents/Versions/latest/bin/psql}"
command -v "$PSQL_BIN" >/dev/null 2>&1 || PSQL_BIN=psql

if ! "$PSQL_BIN" -h localhost -p "$PG_PORT" -d postgres -Atc 'select 1' >/dev/null 2>&1; then
  echo "Postgres is not answering on port $PG_PORT."
  echo "Start it with: ../kita/scripts/pg.sh up   (mounts the SSD data volume and starts Postgres.app)"
  exit 1
fi

# Reuse passwords from an existing api/.env so re-running doesn't break it.
existing() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | head -1 | sed -E 's#.*://[^:]+:([^@]+)@.*#\1#' || true; }
OWNER_PW="$(existing MIGRATION_DATABASE_URL)"; OWNER_PW="${OWNER_PW:-$(openssl rand -hex 16)}"
APP_PW="$(existing DATABASE_URL)"; APP_PW="${APP_PW:-$(openssl rand -hex 16)}"

psql_admin() { "$PSQL_BIN" -h localhost -p "$PG_PORT" -d postgres -v ON_ERROR_STOP=1 -Atc "$1"; }

psql_admin "do \$\$ begin
  if not exists (select from pg_roles where rolname = 'daloy_owner') then
    create role daloy_owner login password '$OWNER_PW';
  end if;
  if not exists (select from pg_roles where rolname = 'daloy_app') then
    create role daloy_app login nobypassrls password '$APP_PW';
  end if;
end \$\$;"
psql_admin "alter role daloy_owner password '$OWNER_PW'; alter role daloy_app password '$APP_PW';"

for db in daloy daloy_test; do
  if [ "$(psql_admin "select 1 from pg_database where datname = '$db'")" != "1" ]; then
    psql_admin "create database $db owner daloy_owner"
  fi
  psql_admin "grant connect on database $db to daloy_app"
done

if ! command -v rabbitmq-server >/dev/null 2>&1 && ! brew list rabbitmq >/dev/null 2>&1; then
  echo "RabbitMQ is not installed. Install and start it with:"
  echo "  brew install rabbitmq && brew services start rabbitmq"
elif ! brew services list | grep -E '^rabbitmq\s+started' >/dev/null; then
  echo "RabbitMQ is installed but not running. Start it with: brew services start rabbitmq"
fi

if [ ! -f "$ENV_FILE" ]; then
  SECRET="$(openssl rand -hex 32)"
  SEED_PW="$(openssl rand -hex 8)"
  sed -e "s#daloy_app:CHANGE_ME@#daloy_app:$APP_PW@#g" \
      -e "s#daloy_owner:CHANGE_ME@#daloy_owner:$OWNER_PW@#g" \
      -e "s#^SESSION_SECRET=.*#SESSION_SECRET=$SECRET#" \
      -e "s#^SEED_PASSWORD=.*#SEED_PASSWORD=$SEED_PW#" \
      -e "s#@localhost:5435/#@localhost:$PG_PORT/#g" \
      "$ROOT/api/.env.example" > "$ENV_FILE"
  echo "Wrote api/.env (demo user password is SEED_PASSWORD in that file)."
fi

echo "Done. Next: cd api && npm install && npm run migrate && npm run seed && npm run dev"
