#!/usr/bin/env bash
# Disposable MySQL for Playwright E2E: tmpfs storage, bound to 127.0.0.1 only.
#   bash scripts/e2e-db.sh up     # (re)create, migrate, seed, prepare test users
#   bash scripts/e2e-db.sh down   # remove the container and its data
# E2E_CONTAINER_ENGINE overrides the engine command (default: podman, else docker).
set -euo pipefail

NAME="${E2E_DB_CONTAINER:-pos-e2e-mysql}"
PORT="${E2E_DB_PORT:-3307}"
IMAGE="${E2E_DB_IMAGE:-docker.io/library/mysql:8.4}"
PASSWORD="e2e-local-only"
DATABASE="pos_e2e"
URL="mysql://root:${PASSWORD}@127.0.0.1:${PORT}/${DATABASE}"
ENGINE="${E2E_CONTAINER_ENGINE:-$(command -v podman || command -v docker || true)}"
[ -n "$ENGINE" ] || { echo "e2e-db: need podman or docker" >&2; exit 1; }

down() { $ENGINE rm -f "$NAME" >/dev/null 2>&1 || true; }

app() {
  # No .env, no Cloud SQL socket: only the disposable database URL reaches the scripts.
  env -u INSTANCE_CONNECTION_NAME DOTENV_CONFIG_PATH=/nonexistent DATABASE_URL="$URL" "$@"
}

up() {
  down
  $ENGINE run -d --rm --name "$NAME" -p "127.0.0.1:${PORT}:3306" --tmpfs /var/lib/mysql \
    -e MYSQL_ROOT_PASSWORD="$PASSWORD" -e MYSQL_DATABASE="$DATABASE" "$IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    if $ENGINE exec "$NAME" mysql -h127.0.0.1 -uroot -p"$PASSWORD" -e "SELECT 1" "$DATABASE" >/dev/null 2>&1; then
      app pnpm db:migrate
      app pnpm seed
      app pnpm exec tsx e2e/support/prepare-db.ts
      return
    fi
    sleep 2
  done
  echo "e2e-db: MySQL did not become ready" >&2
  exit 1
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) echo "usage: $0 up|down" >&2; exit 2 ;;
esac
