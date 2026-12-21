#!/bin/sh
# Run from the repository root. All traffic stays in the test containers.
set -eu
image=${1:-localhost/call-notes-relay:latest}
scratch=$(mktemp -d "$PWD/.relay-check.XXXXXX")
relay=
caddy=
cleanup() {
    if [ -n "$caddy" ]; then podman stop -t 2 "$caddy" >/dev/null || true; fi
    if [ -n "$relay" ]; then podman stop -t 2 "$relay" >/dev/null || true; fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT
mkdir "$scratch/proxy"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$scratch/proxy/key.pem" \
    -out "$scratch/proxy/cert.pem" -days 1 -subj /CN=localhost \
    -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE 2>/dev/null
cat > "$scratch/proxy/Caddyfile" <<'CADDY'
{
    auto_https off
    admin off
}

# Simulate the local Foundry readiness probe.
http://:30000 {
    respond 200
}

https://:9443 {
    tls /etc/caddy/cert.pem /etc/caddy/key.pem
    reverse_proxy 127.0.0.1:8080
}
CADDY
umask 077
cat > "$scratch/config.yaml" <<'YAML'
foundry_origin: https://table.example.org
port: 8080
worlds:
  - world: table
    gm_secret: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  - world: other
    gm_secret: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
YAML
relay=$(podman run --rm -d --read-only --cap-drop=all --security-opt=no-new-privileges \
    --userns=keep-id:uid=65532,gid=65532 \
    -v "$scratch/proxy/cert.pem:/config/test-ca.pem:ro,z" \
    -v "$scratch/config.yaml:/config/config.yaml:ro,Z" "$image")
caddy=$(podman run --rm -d --network="container:$relay" \
    -v "$scratch/proxy:/etc/caddy:ro,z" docker.io/library/caddy:2-alpine)
podman exec -i "$relay" python - <<'PY'
import asyncio
import hashlib
import os
import ssl
import aiohttp

async def check():
    assert os.getuid() == 65532
    assert set(os.listdir("/app")) == {"server.py", "requirements.txt"}
    assert not os.path.exists("/config/key.pem")
    ctx = ssl.create_default_context(cafile="/config/test-ca.pem")
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=ctx),
                                     timeout=aiohttp.ClientTimeout(total=5)) as client:
        origin = "https://table.example.org"
        endpoint = "127.0.0.1:9443/v1/"
        ticket = "https://" + endpoint + "ticket"
        socket = "wss://" + endpoint
        for attempt in range(30):
            try:
                async with client.options(ticket, headers={"Origin": origin}) as response:
                    if response.status == 204:
                        break
            except aiohttp.ClientConnectorError:
                pass
            await asyncio.sleep(0.2)
        else:
            raise RuntimeError("Caddy or relay did not start")

        def auth(token):
            return {"Authorization": "Bearer " + token}

        async def connect(role, token):
            async with client.post(ticket, headers={"Origin": origin, **auth(token)},
                                   json={"role": role, "id": role, "world": "table"}) as response:
                response.raise_for_status()
                value = await response.json()
            ws = await client.ws_connect(socket + "module", origin=origin)
            await ws.send_str(value["ticket"])
            assert (await ws.receive_json(timeout=3))["ready"]
            return ws

        player = "b" * 64
        gm = await connect("gm", "a" * 64)
        verifier = hashlib.sha256(("cn-v1:table:player:" + player).encode()).hexdigest()
        await gm.send_json({"players": [{"id": "player", "name": "Player", "token": "", "verifier": verifier}]})
        publisher = await connect("player", player)
        async with client.ws_connect(socket + "events", headers=auth(player)) as reader:
            assert (await publisher.receive_json(timeout=3))["listening"]
            event = {"id": "message", "kind": "roll", "user": "Player", "text": "Roll · 13", "total": 13}
            await publisher.send_json(event)
            assert await reader.receive_json(timeout=3) == event
        await publisher.close()
        await gm.close()
        print("PASS: Podman, proxy TLS, authenticated WebSocket upgrade and event delivery")

asyncio.run(check())
PY
