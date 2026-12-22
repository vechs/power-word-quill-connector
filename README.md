# PW: Quill (Connector) for Foundry VTT 14

**PW: Quill (Relay)** serves multiple worlds on one Foundry instance. The GM pairs each world once and players register themselves. Starting with module v0.2.3, returning users reconnect automatically in the same browser profile. Each player's Foundry browser sends events from **that player's view** while their desktop recorder is subscribed. The relay keeps no chat history.

**Foundry VTT 14 manifest URL** — paste this into **Add-on Modules → Install Module**.

```text
https://github.com/vechs/power-word-quill-connector/releases/latest/download/module.json
```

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

## Get the relay from GitHub Container Registry

The [Relay container workflow](https://github.com/vechs/power-word-quill-connector/actions/workflows/relay-image.yml) tests the runtime image and publishes `ghcr.io/vechs/call-notes-relay` for Linux AMD64 and ARM64. Native runners test each architecture before the workflow publishes the shared image tags. Docker and Podman select the matching platform automatically, including on Oracle Ampere instances. The image contains the relay and its dependencies. Supply the private configuration at runtime.

- Pushes to `main` that change `relay/`, its image test or the workflow publish `latest`. To rebuild manually, run **Actions → Relay container → Run workflow** on `main`.
- A Git tag such as `v0.2.4` publishes the corresponding image tag and leaves `latest` unchanged. The tag job reuses the two-platform `sha-<full Git commit ID>` image when available. Uploads retry twice on failure. For a fixed deployment use the multi-platform image digest. The older `v0.2.1` tag is AMD64-only.
- Pull requests run the tests without publishing. Only the publishing job has `packages: write`. It uses the repository's automatic `GITHUB_TOKEN`.

[GitHub defaults new packages to private](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). To allow anonymous pulls, the owner can change the **package** visibility to public. For private pulls use `podman login ghcr.io` or `docker login ghcr.io` with a GitHub username and a classic personal access token with `read:packages` and access to the package. Keep registry credentials out of the relay config and Compose files.

## Run with Compose and existing Caddy

The [Compose file](relay/compose.yaml) defaults to the published relay. It mounts `relay/config.yaml` read-only, restarts the relay unless stopped and checks that the listener accepts connections. The health check works with no GM online. Keep `port: 8080` in the config and omit both TLS paths. Leave certificates and the public HTTPS endpoint with Caddy.

Create and edit the config above **before** starting Compose. Set `foundry_url` to a reachable address from the container. For Foundry on the host, try `http://host.containers.internal:30000` with Podman or `http://host.docker.internal:30000` with Docker. On Linux Docker you may need [an extra host mapping](https://docs.docker.com/compose/how-tos/networking/#custom-dns-with-extra_hosts) under `call-notes-relay`. Foundry must accept connections on that private interface.

From `relay/`, use the commands for your runtime. Both examples assume the current non-root user owns the private config file. Save the corresponding variable in `relay/.env` for subsequent deployments if desired.

**Rootless Podman Compose**

```sh
export RELAY_USERNS=keep-id:uid=65532,gid=65532
podman compose pull
podman compose up -d --no-build
```

**Docker Compose on Linux**

```sh
export RELAY_USER="$(id -u):$(id -g)"
docker compose pull
docker compose up -d --no-build
```

Set only the variable for your runtime. In `.env` use literal values such as `RELAY_USER=1000:1000`. The image defaults to UID and GID 65532. The configuration and `.env` are excluded from the build context and distribution ZIP.

To pin a release, set `RELAY_IMAGE=ghcr.io/vechs/call-notes-relay@sha256:<digest>` in `relay/.env`. For a local build, set `RELAY_IMAGE=localhost/call-notes-relay:local` and run `podman compose up -d --build` or `docker compose up -d --build` from the source tree or extracted ZIP. Skip the pull for local builds.

- **Host Caddy** — use the [Caddyfile below](#https-and-websockets). Only `127.0.0.1:8080` is published. To use another host port, set `RELAY_PORT` before starting Compose and update the Caddy upstream to match.
- **Containerized Caddy** — remove the `ports` block and add the following top-level block to `compose.yaml`, replacing `caddy_private` with the [existing private network](https://docs.docker.com/compose/how-tos/networking/) shared with Caddy. Use `reverse_proxy call-notes-relay:8080` in Caddy. If Foundry also shares that network, use its service name for `foundry_url`.

```yaml
networks:
  default:
    external: true
    name: caddy_private
```

Check status with `podman compose ps` or `docker compose ps`. After replacing the mounted config, run `podman compose up -d --force-recreate` or `docker compose up -d --force-recreate` so the mount points to the new file. This disconnects active sessions, so schedule changes between games.

## Run with Podman or Docker without Compose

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

Use a trusted public **HTTPS** URL for both Foundry module settings and Power Word Quill. With both TLS paths omitted, the relay accepts HTTP and WS on its private listener. Keep that listener accessible only to the proxy. A [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) on the host can use this Caddyfile.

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

## Install PW: Quill (Connector) by URL

In [Foundry Setup](https://foundryvtt.com/article/modules/) open **Add-on Modules → Install Module** and paste the [stable GitHub manifest](https://github.com/vechs/power-word-quill-connector/releases/latest/download/module.json) into **Manifest URL**. Foundry downloads the ZIP for that exact version. For subsequent updates, use Foundry’s update button. The installed manifest keeps the same update address across releases.

If you installed the old `0.1` release manually, install once using the GitHub URL above to enable update checks. Use your own HTTPS relay address when pairing players. GitHub hosts the installer only.

**Upgrading from v0.2.3 or earlier.** Version 0.2.4 changes the module ID, installation directory and settings namespace to `power-word-quill-connector`. Disable the previous module in each world, install the new ID using the manifest above and enable it. The GM needs to set the relay URL and key again. Players should re-enter their existing campaign tokens and check their event filters. Each browser profile needs pairing once. Existing desktop campaign registrations and relay protocol 1 remain compatible.

### Publish a new version

1. Increase `version` in `module/module.json` and push the tested commit to `main`. The [module workflow](https://github.com/vechs/power-word-quill-connector/actions/workflows/module-release.yml) checks changes on pull requests and on `main`.
2. Wait for both the module tests and the relay image publication on `main` to pass. Tag that commit with the matching `vX.Y.Z` and push the tag. For example, for version `0.2.4` run `git tag v0.2.4` and `git push origin v0.2.4`. The tag also publishes the corresponding relay image.
3. The workflow tests and packages the connector, checks the version and publishes the GitHub Release with both `module.json` and `power-word-quill-connector-X.Y.Z.zip`. The stable URL follows GitHub’s Latest release, so keep unrelated releases out of Latest. No personal token is needed.

To inspect the installer locally, derive the tag from the checked-out source.

```sh
version=$(python3 -c 'import json; print(json.load(open("module/module.json"))["version"])')
python3 package.py --github-tag "v$version"
```

Only `module-release/module.json` and the matching `power-word-quill-connector-X.Y.Z.zip` are release assets. Older versioned ZIPs can remain in the output directory. The stable manifest changes when a GitHub Release becomes Latest. The GitHub-generated source archives are unsuitable for Foundry installation.

### Optional self-hosting

On the host, from the companion checkout or the extracted relay ZIP, generate release files for a directory on your HTTPS server. Replace the example hostname with your own.

```sh
python3 package.py --module-base-url https://relay.example.org/connector
```

Publish only the contents of `module-release/` to a dedicated directory such as `/srv/power-word-quill-connector/` readable by Caddy. For containerized Caddy, mount that public directory read-only in Caddy. Keep the configuration, private keys and relay sources outside this directory. Packaging creates files locally and performs no uploads. To use the same host for the relay and installer, use this Caddyfile in place of the proxy-only example.

```caddyfile
relay.example.org {
    handle_path /connector/* {
        root * /srv/power-word-quill-connector
        file_server
    }
    handle {
        reverse_proxy 127.0.0.1:8080
    }
}
```

In [Foundry Setup](https://foundryvtt.com/article/modules/) open **Add-on Modules → Install Module**. Paste `https://relay.example.org/connector/module.json` into **Manifest URL** and install. Use the relay base URL without `/connector` when pairing. For subsequent releases, increment the version in `module/module.json`, regenerate and publish the versioned ZIP before replacing the stable [manifest](https://foundryvtt.com/article/module-development/). The installer ZIP has the manifest at its root and embeds the same update URLs.

For manual installation, run `python3 package.py` and extract `power-word-quill-connector.zip` into `Data/modules/`. This archive includes the enclosing module directory. Check that `Data/modules/power-word-quill-connector/module.json` exists, then restart Foundry.

## Connect the table

1. Enable **PW: Quill (Connector)** in the world.
2. The active GM opens **Configure Settings → PW: Quill (Connector) → Configure relay**, enters the public HTTPS relay URL and GM key and selects **Save and connect**. Leave that Foundry session open. The module automatically updates the relay as players register, leave, join or rotate tokens.
3. Each non-GM player opens **Campaign Settings → Register FoundryVTT** in Power Word Quill, enters the same public relay URL and copies their generated token. In their Foundry account they use **Configure Settings → PW: Quill (Connector) → Configure relay** to verify the prefilled relay URL and enter the token, then **Save and connect**. No GM approval or separate relay allowlist is needed.
4. Start a Power Word Quill transcript and select **Connect Foundry**. Keep the player's Foundry tab open. New eligible events appear while subscribed. There is no historical replay. One player publisher and one desktop subscription are allowed per registered account.
5. To revoke registration use **Disconnect and forget** from the player’s module settings. To rotate a player key, generate a replacement in Power Word Quill and register it in Foundry. The relay closes old subscriptions. GM logout or loss of the GM socket clears only that world's registrations from relay memory until its GM reconnects.

**Returning to a world.** The active GM reconnects and syncs the roster automatically. Registered players can sign in first and wait for the GM. Once connected, a player sees **Connected · waiting for the recorder** until they select **Connect Foundry** in Power Word Quill. Audio recording alone never starts the event feed.

The module saves connections in hidden Foundry client settings per world, user and role. **Saved in this browser** means the key field can stay blank. A saved key only goes to the previously confirmed HTTPS address. To change addresses, supply a new key. Changing profiles, clearing site data or leaving private browsing may require pairing again.

Use **trusted, separate browser profiles**. Browser storage is readable by scripts on that Foundry origin, including third-party modules and anyone with local access to the browser profile. Never use an untrusted module or shared GM browser profile. Changing a world secret requires changing the config, restarting the relay and replacing the GM browser key.

### Check the connection

Open **Configure relay** in the corresponding Foundry profile. These messages describe different stages of sign-in.

| Status | Next step |
| --- | --- |
| Waiting for the active GM | The active GM must enter this world with their saved connection. A second GM stays idle while another GM is active. |
| Connected · syncing player registrations | Keep this GM tab open. Players can pair themselves without approval. |
| Connected · waiting for the recorder | Start the transcript and choose **Connect Foundry** in the desktop app. |
| Connected · recorder subscribed | Send a public message with the chat filter enabled in both places to check delivery. |
| Registration has changed | Check the campaign and re-enter its current player token. Automatic login stops when the stored token no longer matches the player verifier. |

If this browser still asks for a key, check that the site address, profile, world, account and role match the original pairing. **Disconnect and forget** clears that local connection. On a player account it also removes the server-side verifier. To stop receiving events for a single recording, use **Disconnect Foundry** in Power Word Quill instead.

## Browser workload

The GM sends the player roster on connection and when membership, registration or public identity changes. Hit point updates and unrelated user flags skip the roster scan. Each player processes chat only while a recorder is subscribed. Disabling encounter markers stops combat tracking until re-enabled, with no replay of skipped turns.

## Connection status and authentication limits

Open **Configure relay** for live module status. Players can see when the module is waiting for a recorder. Power Word Quill displays connection errors and retry delays separately from audio warnings. Only **Connect Foundry** starts a subscription. Temporary network or login interruptions trigger automatic retries with exponential backoff up to 30 seconds, extended for rate limiting. **Cancel Foundry retry**, disconnecting or ending the recording stops retries. Missed events are never replayed. When changing a campaign token or desktop filters, reconnect to load the new values.

| Response | What to check |
| --- | --- |
| 401 | Check the bearer token format and proxy forwarding of Authorization. |
| 403 | Check world, browser origin, GM key or matching active player registration. Reusing one token in two active worlds makes the match ambiguous. |
| 409 | Disconnect the other recorder or close the duplicate Foundry tab. |
| 426 | Install compatible versions of the desktop, relay and module. |
| 429 | Wait for the indicated retry time. Check proxy settings if many players are affected. |
| 502 from relay | The registered player's Foundry browser is offline. |
| 503 from relay | Check the GM connection. On GM sign-in, check that the relay can reach `foundry_url`. |

The desktop presents only a player token. If another world still has a GM online, a missing registration can mean that the intended GM is offline. A proxy-generated 502 or 503 can also mean the relay itself is unavailable.

The relay counts ticket requests and WebSocket upgrades together in a rolling 60-second window. Defaults are `auth_attempts_per_minute: 120` per source and `auth_global_per_minute: 600` across all worlds. Browser preflight requests and established traffic do not consume these allowances. A 429 response supplies `Retry-After` in seconds. Up to 64 module sockets can wait for a ticket simultaneously.

With `trusted_proxies: []` the relay counts the TCP peer. Players behind one Caddy instance may therefore share the source allowance. To count them separately, list only actual proxy peer IPs as seen by the relay, and ensure the proxy [sets X-Forwarded-For](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults). The relay uses the last address from a single header only for those peers. Do not trust a shared network gateway that also carries direct requests.

## Visibility and PF2E

The [Foundry v14 create hook](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html) runs on connected clients. Only non-GM clients publish messages. The module checks both [message visibility and content visibility](https://foundryvtt.com/api/v14/classes/foundry.documents.ChatMessage.html) and drops whispers, blind rolls, private roll modes, secret checks, hidden speakers, NPC and non-player actors, and GM rolls. No placeholders are emitted for these. Unresolved speaker documents fail closed. Rich HTML, inline roll expressions, aliases, formulas, roll options, source flags, target data and embedded creature statistics never enter the payload. Public chat is limited to plain text and unadorned paragraphs. A public player roll contributes its integer total or totals.

PF2E cards use a short category label, including attacks, damage, saves, initiative, spells, actions and checks. A [paid PF2E reroll](https://github.com/foundryvtt/pf2e/blob/master/src/module/system/check/check.ts#L483-L490) needs both the reroll flag and the `check:hero-point` option. Its event kind is `hero_point` and its text resembles “Reroll with Hero Point · 17”. Unknown cards may be omitted. A player can still deliberately type spoilers in ordinary public chat. Treat events as untrusted input, especially when summarizing or exporting.

**Event filters.** A player can use **Configure relay → Save filters** in Foundry without entering the token again. Disabled categories never leave that browser. In Power Word Quill, **Campaign Settings → Edit FoundryVTT → Events to record** further limits what this campaign records. Both lists default to all eligible categories. Disabling an event on either side excludes it. These filters affect future events only. The categories are public chat, generic rolls, attacks, damage, healing, spells, checks, saves, actions, initiative, Hero Point rerolls and encounters.

**PF2E encounter markers.** The module observes [combat turn changes](https://foundryvtt.com/api/v14/functions/hookEvents.combatTurnChange.html) and committed combat updates in the player's current encounter. Start, end, round changes and visible player turns become read-only timeline flags. They use the ordinary Foundry playback and JSONL stream and create no chapters or scenes. A visible player-owned character is required. Only an unambiguous player assignment produces a turn marker. NPC turns, hidden combatants, initiative positions and internal encounter IDs are excluded. Connecting mid-encounter tracks subsequent changes without replaying earlier markers.

## Protocol

- GM and player browsers use `POST /v1/ticket` with a bearer header and the configured Foundry Origin. The body includes integer `protocol: 1` with the world, role and user. The client verifies the returned protocol before opening its socket. An opaque one-use ticket expires after 15 seconds. The first frame on `/v1/module` consumes it, keeping credentials out of URLs.
- The GM’s authenticated socket sends the active roster, with each player's Foundry name, default character token and a user-specific SHA-256 verifier of `cn-v1:<world>:<userId>:<playerKey>`. Only the verifier is stored on the user's Foundry flag. The public relay URL is a world setting. A copied verifier cannot serve as a bearer token. The authenticated GM connection mirrors server-side registrations automatically.
- The desktop opens `wss://<relay>/v1/events` with `Authorization: Bearer <playerKey>` and `X-Call-Notes-Protocol: 1` during the upgrade. Preserve the custom header in both directions. The client checks the echoed version before accepting data. Use a separate player token for every campaign. The relay matches the token against active world and user registrations. Unknown or ambiguous matches receive HTTP 403 and duplicate subscriptions receive 409. A registered player whose browser module is disconnected receives 502. If no GM is online the relay returns 503. The relay routes only the corresponding player's stream. Player publishers cannot broadcast to the table. The relay validates the narrow schema and never forwards a raw ChatMessage. A compromised publisher could fabricate messages in its own feed.
- The desktop receives text frames like the following.

  ```json
  {"id":"6VbcMqp1WdMr4kQ1","kind":"hero_point","user":"Archie","token":"Kelemvor","text":"Reroll with Hero Point · 17","total":17}
  ```

## Checks

From the source checkout run `python3 tests/test_package.py` for the install layouts, `node --test tests/*.test.mjs` using Node 22+ and `.venv/bin/python relay/test_server.py` with OpenSSL available. Tests use simulated Foundry documents, temporary local TLS credentials and loopback sockets. Run `sh tests/relay-image.sh` from the source checkout for the same Docker image tests used in CI. For Podman set `CONTAINER_ENGINE=podman`. The test defaults to the host architecture. Passing `amd64` or `arm64` explicitly requires a matching host or emulation. After building the image above, run `sh tests/container.sh` to exercise Caddy TLS termination and authenticated WebSocket delivery using Podman and a simulated Foundry endpoint. From the source repository run `python3 package.py` to create both archives. Packaging uses explicit source lists and excludes local secrets.

Before deployment exercise a real v14 table with separate browser profiles. Reload both accounts in each login order. Check that the GM sends the roster automatically, the player waits for the recorder and the desktop receives nothing before **Connect Foundry**. Confirm public chat, a normal roll and a Hero Point reroll arrive once. Check that a whisper, a blind result and a hidden NPC roll never arrive. Disconnect the GM, rotate a player's token and check that the previous credential is refused.
