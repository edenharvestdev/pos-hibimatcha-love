#!/usr/bin/env bash
# Disposable MySQL for Playwright E2E.
#   bash scripts/e2e-db.sh up       # (re)create a tmpfs container on 127.0.0.1, then prepare it
#   bash scripts/e2e-db.sh prepare  # migrate, seed and set up test users on an existing DB
#   bash scripts/e2e-db.sh down     # remove the container and its data
# E2E_DATABASE_URL selects an existing database (CI service container); it must
# be local and its name must contain "e2e". E2E_CONTAINER_ENGINE overrides the
# container command (default: podman, else docker).
set -euo pipefail

NAME="${E2E_DB_CONTAINER:-pos-e2e-mysql}"
PORT="${E2E_DB_PORT:-3307}"
IMAGE="${E2E_DB_IMAGE:-docker.io/library/mysql:8.4}"
PASSWORD="e2e-local-only"
DATABASE="pos_e2e"
URL="${E2E_DATABASE_URL:-mysql://root:${PASSWORD}@127.0.0.1:${PORT}/${DATABASE}}"
LOCAL_URL='^mysql://[^@/]+@(127\.0\.0\.1|localhost)(:[0-9]+)?/[A-Za-z0-9_]*e2e[A-Za-z0-9_]*$'

engine() {
  ENGINE="${E2E_CONTAINER_ENGINE:-$(command -v podman || command -v docker || true)}"
  [ -n "$ENGINE" ] || { echo "e2e-db: need podman or docker" >&2; exit 1; }
}

app() {
  # No .env, no Cloud SQL socket: only the disposable database URL reaches the scripts.
  env -u INSTANCE_CONNECTION_NAME DOTENV_CONFIG_PATH=/nonexistent DATABASE_URL="$URL" "$@"
}

prepare() {
  [[ "$URL" =~ $LOCAL_URL ]] || { echo "e2e-db: refusing database URL that is not local or not an e2e database" >&2; exit 1; }
  app pnpm db:migrate
  app pnpm seed
  app pnpm exec tsx e2e/support/prepare-db.ts
}

down() {
  engine
  $ENGINE rm -f "$NAME" >/dev/null 2>&1 || true
}

up() {
  [ -z "${E2E_DATABASE_URL:-}" ] || { echo "e2e-db: E2E_DATABASE_URL is set; use 'prepare' for an existing database" >&2; exit 1; }
  down
  $ENGINE run -d --rm --name "$NAME" -p "127.0.0.1:${PORT}:3306" --tmpfs /var/lib/mysql \
    -e MYSQL_ROOT_PASSWORD="$PASSWORD" -e MYSQL_DATABASE="$DATABASE" "$IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    if $ENGINE exec "$NAME" mysql -h127.0.0.1 -uroot -p"$PASSWORD" -e "SELECT 1" "$DATABASE" >/dev/null 2>&1; then
      prepare
      return
    fi
    sleep 2
  done
  echo "e2e-db: MySQL did not become ready" >&2
  exit 1
}

case "${1:-}" in
  up) up ;;
  prepare) prepare ;;
  down) down ;;
  *) echo "usage: $0 up|prepare|down" >&2; exit 2 ;;
esac
