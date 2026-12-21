# Call Notes for Foundry VTT 14

This repository contains a Foundry module in `module/` and a separate HTTPS and WebSocket service in `relay/`. Run one relay per world. The GM connects the module once and players register themselves. Each player’s Foundry browser sends events from **that player’s view** while their desktop recorder is subscribed. The GM does not need to approve individual players. The relay does not keep chat history.

## Host setup

1. On the Foundry host, use a supported Python 3.11+ environment. From this repository or the extracted relay archive, install the service.

   ```sh
   python3 -m venv .venv
   .venv/bin/python -m pip install -r relay/requirements.txt
   umask 077
   cp relay/config.example.yaml relay/config.yaml
   openssl rand -hex 32
   ```

2. Edit `relay/config.yaml`. Put the generated 64-character hex key in quotes in `gm_secret`. Share this key only with the authorized GM. Set `world` to the Foundry world ID, typically its directory name. Set `foundry_origin` to the exact HTTPS browser origin of the Foundry site, including its port when nonstandard and without a path or trailing slash.
3. Set `foundry_url` to the trusted local Foundry URL. On GM authentication the relay checks availability there, by default at `http://localhost:30000`. This GET never carries player credentials, the GM secret or proxy cookies. It does not follow redirects or poll Foundry. Authorized Foundry browser hooks supply game data. The relay never attempts a Foundry login.
4. Install a certificate chain and private key trusted by the players' browsers and desktops. Set `tls_certificate` and `tls_key` relative to the configuration file or use absolute paths. Use a dedicated service account with private configuration and key files. Keep them outside your Foundry data directory.
5. Start the service.

   ```sh
   .venv/bin/python relay/server.py relay/config.yaml
   ```

6. Make its HTTPS endpoint reachable. The default listener is loopback on port 8443. Either bind a reachable host address and restrict the exposed port or proxy a dedicated HTTPS origin to the TLS listener with upstream certificate verification. Preserve WebSocket Upgrade, Authorization and browser Origin headers. Strip any configured base path before forwarding `/v1/*`. Do not log headers, bodies or WebSocket data. Keep this authenticated API separate from any interactive browser login at your Foundry site. Set appropriate request and connection limits at the proxy. The module requires HTTPS, secure WebSockets and a trusted Foundry origin.

## Connect the table

1. Copy `module/` as `Data/modules/call-notes/` in the Foundry user data directory, or extract `call-notes-module.zip` into `Data/modules/`. Ensure `call-notes/module.json` is present, restart Foundry and enable **Call Notes** in the world.
2. The active GM opens **Configure Settings → Call Notes → Configure relay**, enters the public HTTPS relay URL and GM key and selects **Connect**. Leave that Foundry session open. The module automatically updates the relay as players register, leave, join or rotate tokens.
3. Each non-GM player opens **Campaign Settings → Register FoundryVTT** in Call Notes, enters the same public relay URL and copies their generated token. In their Foundry account they use **Configure Settings → Call Notes → Configure relay** to verify the prefilled relay URL and enter the token, then **Connect**. No GM approval or separate relay allowlist is needed.
4. Start a Call Notes transcript and select **Connect Foundry**. Keep the player's Foundry tab open. New eligible events appear while subscribed. There is no historical replay. One player publisher and one desktop subscription are allowed per registered account.
5. To revoke registration use **Disconnect and forget** from the player’s module settings. To rotate a player key, generate a replacement in Call Notes and register it in Foundry. The relay closes old subscriptions. GM logout or loss of the GM socket clears all registrations from relay memory until the GM reconnects.

The module retains the relay URL and key locally per world, Foundry user and role across restarts. Use **trusted, separate browser profiles**. Browser storage is readable by other scripts on that Foundry origin, including third-party modules and anyone with local access to the browser profile. Never use an untrusted module or shared GM browser profile. Changing a world secret requires changing the config, restarting the relay and replacing the GM browser key.

## Visibility and PF2E

The [Foundry v14 create hook](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html) runs on connected clients. Only non-GM clients publish messages. The module checks both [message visibility and content visibility](https://foundryvtt.com/api/v14/classes/foundry.documents.ChatMessage.html) and drops whispers, blind rolls, private roll modes, secret checks, hidden speakers, NPC and non-player actors, and GM rolls. No placeholders are emitted for these. Unresolved speaker documents fail closed. Rich HTML, inline roll expressions, aliases, formulas, roll options, source flags, target data and embedded creature statistics never enter the payload. Public chat is limited to plain text and unadorned paragraphs. A public player roll contributes its integer total or totals.

PF2E cards use a short category label, including attacks, damage, saves, initiative, spells, actions and checks. A [paid PF2E reroll](https://github.com/foundryvtt/pf2e/blob/master/src/module/system/check/check.ts#L483-L490) needs both the reroll flag and the `check:hero-point` option. Its event kind is `hero_point` and its text resembles “Reroll with Hero Point · 17”. Unknown cards may be omitted. A player can still deliberately type spoilers in ordinary public chat. Treat events as untrusted input, especially when summarizing or exporting.

## Protocol

- GM and player browsers use `POST /v1/ticket` with a bearer header and the configured Foundry Origin. The body identifies the world, role and user. An opaque one-use ticket expires after 15 seconds. The first frame on `/v1/module` consumes it, keeping credentials out of URLs.
- The GM’s authenticated socket sends the active roster, with each player's Foundry name, default character token and a user-specific SHA-256 verifier of `cn-v1:<world>:<userId>:<playerKey>`. Only the verifier is stored on the user's Foundry flag. The public relay URL is a world setting. A copied verifier cannot serve as a bearer token. The authenticated GM connection mirrors server-side registrations automatically.
- The desktop opens `wss://<relay>/v1/events` with `Authorization: Bearer <playerKey>` during the upgrade. Unknown registrations receive HTTP 403 and duplicate subscriptions receive 409. A registered player whose browser module is disconnected receives 503. The relay routes only the corresponding player's stream. Player publishers cannot broadcast to the table. The relay validates the narrow schema and never forwards a raw ChatMessage. A compromised publisher could fabricate messages in its own feed.
- The desktop receives text frames like the following.

  ```json
  {"id":"6VbcMqp1WdMr4kQ1","kind":"hero_point","user":"Archie","token":"Kelemvor","text":"Reroll with Hero Point · 17","total":17}
  ```

## Checks

Run `node --test tests/*.test.mjs` using Node 22+ and `.venv/bin/python relay/test_server.py` with OpenSSL available. Tests use simulated Foundry documents, temporary local TLS credentials and loopback sockets. Run `python3 package.py` to create both archives. Packaging uses explicit source lists and excludes local secrets.

Before deployment exercise a real v14 table with separate browser profiles. Confirm public chat, a normal roll and a Hero Point reroll arrive once. Check that a whisper, a blind result and a hidden NPC roll never arrive. Disconnect the GM, rotate a player's token and check that the previous credential is refused.
