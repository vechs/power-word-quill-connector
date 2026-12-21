#!/bin/sh
# Exercise the production image without giving tests access to the network.
set -eu
engine=${CONTAINER_ENGINE:-docker}
"$engine" build --platform linux/amd64 -t call-notes-relay:test \
    --label "org.opencontainers.image.source=${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-vechs/call-notes-connector}" \
    --label "org.opencontainers.image.revision=${GITHUB_SHA:-$(git rev-parse HEAD)}" \
    -f relay/Containerfile relay
"$engine" run --rm --platform linux/amd64 --network none --read-only --tmpfs /tmp --cap-drop=ALL \
    --mount "type=bind,src=$PWD/relay/test_server.py,dst=/app/test_server.py,readonly" \
    --entrypoint python call-notes-relay:test -B /app/test_server.py
