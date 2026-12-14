#!/usr/bin/env bash
#
# Start (or stop) the petstore target the demo and the acceptance scenarios run against.
#
# The image is pinned by digest, not by tag: `unstable` moves, and a demo that
# silently changes its target is a demo whose recorded results stop meaning
# anything. The tag is kept in a comment so a human can tell what the digest was.
#
# The bind address is spelled out because this host already has something on
# `10.128.0.31:8080`; `-p 8080:8080` would bind the wildcard address and fail.
set -euo pipefail

PETSTORE_PORT="${PETSTORE_PORT:-8080}"
CONTAINER_NAME="${PETSTORE_CONTAINER:-petstore}"
# swaggerapi/petstore3:unstable at the time of pinning. Both the digest and the
# tag are kept: the digest is what runs, the tag is what a human recognises.
PINNED_IMAGE="swaggerapi/petstore3@sha256:7013040e865d642be5ddafd113116710acdb16addb0c4c59d29f0a6d68d2aa93"
TAG="swaggerapi/petstore3:unstable"

usage() {
  cat <<'EOF'
usage: petstore-up.sh [--down]

  (no flags)  start the petstore container and wait until it answers
  --down      stop and remove it

Environment:
  PETSTORE_PORT       host port to bind (default 8080, bound to 127.0.0.1)
  PETSTORE_CONTAINER  container name (default petstore)
EOF
}

pin_digest() {
  # The pinned digest is the contract. If the local daemon does not have it, pull
  # the tag once and refuse to continue unless it resolves to the pinned digest:
  # running a moved `unstable` would silently change the target under the recorded
  # acceptance results.
  if docker image inspect "$PINNED_IMAGE" >/dev/null 2>&1; then
    printf '%s\n' "$PINNED_IMAGE"
    return 0
  fi
  echo "petstore-up: pulling $TAG to obtain $PINNED_IMAGE" >&2
  docker pull "$TAG" >/dev/null
  if ! docker image inspect "$PINNED_IMAGE" >/dev/null 2>&1; then
    echo "petstore-up: $TAG no longer resolves to the pinned digest" >&2
    echo "petstore-up: pinned ${PINNED_IMAGE}" >&2
    echo "petstore-up: local  $(docker inspect --format='{{index .RepoDigests 0}}' "$TAG" 2>/dev/null || echo unknown)" >&2
    exit 1
  fi
  printf '%s\n' "$PINNED_IMAGE"
}

wait_ready() {
  local url="http://127.0.0.1:${PETSTORE_PORT}/api/v3/pet/findByStatus?status=available"
  local deadline=$((SECONDS + 60))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS -o /dev/null --max-time 3 "$url"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

main() {
  case "${1:-}" in
    "")
      ;;
    --down)
      docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
      echo "petstore-up: stopped $CONTAINER_NAME"
      exit 0
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "petstore-up: unknown argument $1" >&2
      usage >&2
      exit 2
      ;;
  esac

  local digest
  digest="$(pin_digest)"

  if docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    docker start "$CONTAINER_NAME" >/dev/null
  else
    docker run -d --rm \
      --name "$CONTAINER_NAME" \
      -p "127.0.0.1:${PETSTORE_PORT}:8080" \
      "$digest" >/dev/null
  fi

  if ! wait_ready; then
    echo "petstore-up: $CONTAINER_NAME did not answer within 60s" >&2
    docker logs --tail 20 "$CONTAINER_NAME" >&2 || true
    exit 1
  fi

  echo "petstore-up: ready on http://127.0.0.1:${PETSTORE_PORT} (image ${digest})"
}

main "$@"
