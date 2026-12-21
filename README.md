# Call Notes for Foundry VTT 14

One relay serves multiple worlds on one Foundry instance. The GM connects the module for their world and players register themselves. Each player's Foundry browser sends events from **that player's view** while their desktop recorder is subscribed. The relay keeps no chat history.

## Configure the relay

From this repository or the extracted relay archive, create a private configuration file on first setup.

```sh
umask 077
cp relay/config.example.yaml relay/config.yaml
openssl rand -hex 32
```

Run the last command once per world. Edit `relay/config.yaml`, replacing each placeholder with its own quoted 64-character lowercase hex key. Give each key only to that world's GM. Keep the file outside your Foundry data directory.

```yaml
foundry_origin: https://foundry.example.org
foundry_url: http://foundry:30000
listen: 127.0.0.1
port: 8080
worlds:
  - world: highwater
    gm_secret: "replace-with-first-generated-key"
  - world: second-campaign
    gm_secret: "replace-with-second-generated-key"
```

- `foundry_origin` is the exact browser origin of the Foundry site. Include any nonstandard port and omit the path and trailing slash.
- `foundry_url` must be reachable **from the relay**. Use the Foundry service name on a shared container network, a reachable host address such as `host.containers.internal` on Podman, or `http://localhost:30000` when sharing Foundry's network namespace. Inside a standalone container, localhost refers to the container itself. The relay checks reachability once when a GM authenticates. It sends no credentials or cookies, follows no redirects and never polls for events.
- Each `world` is a Foundry world ID (`game.world.id`). World IDs and GM keys must be unique. Keep only the entries you need. The old top-level `world` and `gm_secret` pair still works in place of `worlds`. Restart the relay after editing the configuration.

## Run with Podman or Docker

The example assumes a host reverse proxy and Foundry reachable at the configured URL. Build from the `relay/` context. The image runs as UID and GID 65532. Mount the config at runtime.

```sh
podman build -t localhost/call-notes-relay:latest -f relay/Containerfile relay
podman run -d --name call-notes-relay \
  --read-only --cap-drop=all --security-opt=no-new-privileges \
  --userns=keep-id:uid=65532,gid=65532 \
  -v "$PWD/relay/config.yaml:/config/config.yaml:ro,Z" \
  -p 127.0.0.1:8080:8080 localhost/call-notes-relay:latest
```

The [Podman user mapping](https://docs.podman.io/en/latest/markdown/podman-run.1.html) lets rootless Podman read the owner's private file. For Docker on Linux, use `docker` in both commands and replace the `--userns` option with `--user "$(id -u):$(id -g)"` as the non-root file owner.

The image overrides `listen` to bind all interfaces **inside** the container. The example publishes only on host loopback. If your proxy runs on the same private container network, omit `-p`, add `--network <network-name>` and proxy to `call-notes-relay:8080`. Attach the relay to Foundry's network too if using its service name.

## Run directly with Python

Use Python 3.11+ under a dedicated service account. The native listener defaults to loopback and uses port 8443 if `port` is omitted. The example explicitly selects 8080.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r relay/requirements.txt
.venv/bin/python relay/server.py relay/config.yaml
```

## HTTPS and WebSockets

Use a trusted public **HTTPS** URL for both Foundry module settings and Call Notes. With both TLS paths omitted, the relay accepts HTTP and WS on its private listener. Keep that listener accessible only to the proxy. A [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) on the host can use this Caddyfile.

```caddyfile
relay.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

Any proxy supporting WebSocket upgrades can serve this endpoint. Preserve `Authorization` and `Origin`, forward `/v1/*` after stripping any external path prefix and keep this API separate from interactive browser login. Avoid logging headers, request bodies and WebSocket data. Set appropriate request and connection limits.

For **direct TLS**, configure a trusted chain and key together. Paths are absolute or relative to `config.yaml`. Mount both files read-only when using a container, readable by the service user. Bind or publish the chosen port on the intended interface. Incomplete or unreadable certificate settings prevent startup.

```yaml
tls_certificate: fullchain.pem
tls_key: privkey.pem
```

## Connect the table

1. Copy `module/` as `Data/modules/call-notes/` in the Foundry user data directory, or extract `call-notes-module.zip` into `Data/modules/`. Ensure `call-notes/module.json` is present, restart Foundry and enable **Call Notes** in the world.
2. The active GM opens **Configure Settings → Call Notes → Configure relay**, enters the public HTTPS relay URL and GM key and selects **Connect**. Leave that Foundry session open. The module automatically updates the relay as players register, leave, join or rotate tokens.
3. Each non-GM player opens **Campaign Settings → Register FoundryVTT** in Call Notes, enters the same public relay URL and copies their generated token. In their Foundry account they use **Configure Settings → Call Notes → Configure relay** to verify the prefilled relay URL and enter the token, then **Connect**. No GM approval or separate relay allowlist is needed.
4. Start a Call Notes transcript and select **Connect Foundry**. Keep the player's Foundry tab open. New eligible events appear while subscribed. There is no historical replay. One player publisher and one desktop subscription are allowed per registered account.
5. To revoke registration use **Disconnect and forget** from the player’s module settings. To rotate a player key, generate a replacement in Call Notes and register it in Foundry. The relay closes old subscriptions. GM logout or loss of the GM socket clears only that world's registrations from relay memory until its GM reconnects.

The module retains the relay URL and key locally per world, Foundry user and role across restarts. Use **trusted, separate browser profiles**. Browser storage is readable by other scripts on that Foundry origin, including third-party modules and anyone with local access to the browser profile. Never use an untrusted module or shared GM browser profile. Changing a world secret requires changing the config, restarting the relay and replacing the GM browser key.

## Visibility and PF2E

The [Foundry v14 create hook](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html) runs on connected clients. Only non-GM clients publish messages. The module checks both [message visibility and content visibility](https://foundryvtt.com/api/v14/classes/foundry.documents.ChatMessage.html) and drops whispers, blind rolls, private roll modes, secret checks, hidden speakers, NPC and non-player actors, and GM rolls. No placeholders are emitted for these. Unresolved speaker documents fail closed. Rich HTML, inline roll expressions, aliases, formulas, roll options, source flags, target data and embedded creature statistics never enter the payload. Public chat is limited to plain text and unadorned paragraphs. A public player roll contributes its integer total or totals.

PF2E cards use a short category label, including attacks, damage, saves, initiative, spells, actions and checks. A [paid PF2E reroll](https://github.com/foundryvtt/pf2e/blob/master/src/module/system/check/check.ts#L483-L490) needs both the reroll flag and the `check:hero-point` option. Its event kind is `hero_point` and its text resembles “Reroll with Hero Point · 17”. Unknown cards may be omitted. A player can still deliberately type spoilers in ordinary public chat. Treat events as untrusted input, especially when summarizing or exporting.

## Protocol

- GM and player browsers use `POST /v1/ticket` with a bearer header and the configured Foundry Origin. The body identifies the world, role and user. An opaque one-use ticket expires after 15 seconds. The first frame on `/v1/module` consumes it, keeping credentials out of URLs.
- The GM’s authenticated socket sends the active roster, with each player's Foundry name, default character token and a user-specific SHA-256 verifier of `cn-v1:<world>:<userId>:<playerKey>`. Only the verifier is stored on the user's Foundry flag. The public relay URL is a world setting. A copied verifier cannot serve as a bearer token. The authenticated GM connection mirrors server-side registrations automatically.
- The desktop opens `wss://<relay>/v1/events` with `Authorization: Bearer <playerKey>` during the upgrade. Use a separate player token for every campaign. The relay matches the token against active world and user registrations. Unknown or ambiguous matches receive HTTP 403 and duplicate subscriptions receive 409. A registered player whose browser module is disconnected receives 503. The relay routes only the corresponding player's stream. Player publishers cannot broadcast to the table. The relay validates the narrow schema and never forwards a raw ChatMessage. A compromised publisher could fabricate messages in its own feed.
- The desktop receives text frames like the following.

  ```json
  {"id":"6VbcMqp1WdMr4kQ1","kind":"hero_point","user":"Archie","token":"Kelemvor","text":"Reroll with Hero Point · 17","total":17}
  ```

## Checks

Run `node --test tests/*.test.mjs` using Node 22+ and `.venv/bin/python relay/test_server.py` with OpenSSL available. Tests use simulated Foundry documents, temporary local TLS credentials and loopback sockets. After building the image above, run `sh tests/container.sh` to exercise Caddy TLS termination and authenticated WebSocket delivery using Podman and a simulated Foundry endpoint. From the source repository run `python3 package.py` to create both archives. Packaging uses explicit source lists and excludes local secrets.

Before deployment exercise a real v14 table with separate browser profiles. Confirm public chat, a normal roll and a Hero Point reroll arrive once. Check that a whisper, a blind result and a hidden NPC roll never arrive. Disconnect the GM, rotate a player's token and check that the previous credential is refused.
