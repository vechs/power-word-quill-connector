#!/bin/sh
# Exercise the production image without giving tests access to the network.
set -eu
engine=${CONTAINER_ENGINE:-docker}
case "${1:-$(uname -m)}" in
    amd64|x86_64) platform=linux/amd64 ;;
    arm64|aarch64) platform=linux/arm64 ;;
    *) echo "Expected amd64 or arm64." >&2; exit 2 ;;
esac
"$engine" build --platform "$platform" -t call-notes-relay:test \
    --label "org.opencontainers.image.source=${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-vechs/power-word-quill-connector}" \
    --label "org.opencontainers.image.revision=${GITHUB_SHA:-$(git rev-parse HEAD)}" \
    --build-arg "PWQ_RELAY_VERSION=git-${GITHUB_SHA:-$(git rev-parse HEAD)}" \
    -f relay/Containerfile relay
"$engine" run --rm --platform "$platform" --network none --read-only --tmpfs /tmp --cap-drop=ALL \
    --mount "type=bind,src=$PWD/relay/test_server.py,dst=/app/test_server.py,readonly" \
    --mount "type=bind,src=$PWD/tests/pf2e-mechanics.json,dst=/tests/pf2e-mechanics.json,readonly" \
    --mount "type=bind,src=$PWD/tests/pf2e-rule-profiles.json,dst=/tests/pf2e-rule-profiles.json,readonly" \
    --entrypoint python call-notes-relay:test -B /app/test_server.py
