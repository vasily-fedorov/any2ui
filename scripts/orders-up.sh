#!/usr/bin/env bash
#
# Start (or stop) the orders/refunds mock the orders acceptance scenarios run against.
#
# The mock is built from this repo (`packages/mock-orders`, `Bun.serve` on `PORT`,
# default 8090), so there is no Docker image to pin; `--build` is accepted as an
# alias of the default start for compatibility with the plan wording.
set -euo pipefail

ORDERS_PORT="${ORDERS_PORT:-8090}"
PIDFILE="${ORDERS_PIDFILE:-/tmp/orders-up.pid}"
LOG_FILE="${ORDERS_LOG:-/tmp/orders-up.log}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
usage: orders-up.sh [--down] [--build]

  (no flags)  start the orders mock and wait until /health answers
  --build     alias of the default start (no Docker path exists)
  --down      stop the running mock via its pidfile

Environment:
  ORDERS_PORT    host port to bind (default 8090, bound to 127.0.0.1)
  ORDERS_PIDFILE pidfile (default /tmp/orders-up.pid)
  ORDERS_LOG     log file (default /tmp/orders-up.log)
EOF
}

wait_ready() {
  local url="http://127.0.0.1:${ORDERS_PORT}/health"
  local deadline=$((SECONDS + 60))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS --max-time 3 "$url"; then
      printf '\n'
      return 0
    fi
    sleep 0.5
  done
  return 1
}

is_running() {
  [ -f "$PIDFILE" ] || return 1
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

main() {
  case "${1:-}" in
    "" | --build)
      ;;
    --down)
      if is_running; then
        local pid
        pid="$(cat "$PIDFILE")"
        kill "$pid" 2>/dev/null || true
        for _ in $(seq 1 40); do
          kill -0 "$pid" 2>/dev/null || break
          sleep 0.25
        done
        kill -9 "$pid" 2>/dev/null || true
        echo "orders-up: stopped pid ${pid}"
      else
        echo "orders-up: nothing running"
      fi
      rm -f "$PIDFILE"
      exit 0
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "orders-up: unknown argument $1" >&2
      usage >&2
      exit 2
      ;;
  esac

  if is_running; then
    echo "orders-up: already running (pid $(cat "$PIDFILE"))"
    if wait_ready; then
      echo "orders-up: ready on http://127.0.0.1:${ORDERS_PORT}"
      exit 0
    fi
    echo "orders-up: process $(cat "$PIDFILE") exists but /health does not answer" >&2
    exit 1
  fi

  PORT="$ORDERS_PORT" nohup bun run --cwd "$REPO_ROOT/packages/mock-orders" dev >"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PIDFILE"

  if ! wait_ready; then
    echo "orders-up: pid ${pid} did not answer on http://127.0.0.1:${ORDERS_PORT}/health within 60s" >&2
    tail -20 "$LOG_FILE" >&2 || true
    kill "$pid" 2>/dev/null || true
    rm -f "$PIDFILE"
    exit 1
  fi

  echo "orders-up: ready on http://127.0.0.1:${ORDERS_PORT} (pid ${pid}, log ${LOG_FILE})"
}

main "$@"
