# PW: Quill (Connector) contributor guide

Read [README.md](README.md) for installation, pairing and operations. This repository contains **PW: Quill (Connector)** for Foundry VTT 14 and **PW: Quill (Relay)**. Preserve the installation URLs, image path, protocol header, module ID and credential storage names on display name changes. It can be cloned independently or checked out as `FoundryVTT/` inside Power Word Quill. Keep commits scoped to the correct repository and make them only when requested. Treat signing a release, pushing tags and publishing images as separate from a local commit.

For every commit Codex helps author, include `Co-authored-by: Codex <noreply@openai.com>` exactly once in the final Git trailer block, separated from the message by a blank line. Preserve the human author, signing settings and other trailers. Retain the credit when amending or squashing assisted changes. Leave independently authored commits alone.

## Browser module

- Keep the module ID and storage namespace `power-word-quill-connector`. In `module/main.mjs`, scope hidden client settings to browser profile, world, user and role. Confirm a successful write before removing the legacy local storage entry. Never render stored secrets in a form or send them to a changed URL. Leave an existing key intact when the field is blank.
- The public relay address is a world setting. Store only the scoped player verifier on the User document. Keep the GM secret in the relay config and GM browser. Revocation and token rotation must invalidate old registrations. Keep authentication data out of URLs, logs, chat and release assets.
- On world login, only the active GM sends the roster. Send a fresh snapshot per connection, skip unrelated changes and duplicate snapshots, and propagate disconnects and revocations immediately. Let a player arrive first. Keep waiting for the GM separate from bounded retries while the roster syncs.
- Publish eligible public events from the subscribed player's browser or an explicitly enrolled active full GM browser to its own desktop. Separate GM recorder consent from library access and require a dedicated desktop token distinct from the GM relay key. Check message and content visibility, roll modes and speaker eligibility. Forward a natural d20 only for one explicit, kept result with a total and negotiated support. Never infer the face from the total. Negotiate die colours separately per recorder. Allow only 24-bit RGB on public kept d20s. Test with and without Dice So Nice, including legacy subscriptions. Never relay assets, settings or theme identifiers. Keep the visibility checks and public field allowlist in `module/events.mjs`. Exclude private chat, blind results, GM-only rolls, hidden combatants, creature statistics, raw HTML, formulas and targets. Use explicit PF2E flags for Hero Point rerolls.
- Keep the 12 filter categories aligned with the relay and both desktop apps. Skip disabled categories early. Establish a fresh encounter baseline on subscription or re-enabling markers. Never replay missed turns or expose initiative order. Keep markers separate from chapters.

## Relay and desktop boundary

- Keep protocol 1 compatible across `module/main.mjs`, `relay/server.py` and the Power Word Quill Rust backend. Authenticate browser ticket requests over HTTPS, check the configured origin and consume single-use tickets in the first WebSocket frame. The desktop uses a bearer header and requires the echoed protocol header. Preserve retry delays and trusted proxy limits.
- Isolate worlds, rosters, tickets, publishers and subscriptions. Reject ambiguous player credentials. A GM disconnect clears that world's roster. Losing a publisher closes its desktop stream. Keep the relay free of chat history.
- Power Word Quill starts its protocol 1 event subscription only on **Connect Foundry** during capture. Coordinate protocol, event schema and filter changes with `crates/quill_core/src/foundry.rs` and `crates/quill/src/ui/foundry.rs` in the desktop repository.
- Keep the protocol 2 library at `/v2/library` independent of capture. Require explicit browser enrollment and the desktop bearer. Restrict the GM desktop verifier to client storage and the authenticated GM socket. Never give the roster secret to a desktop. Revoke readers on registration changes, GM loss or browser disconnect and discard stale responses across sessions.
- Negotiate `sync1` explicitly. Test legacy clients, sequence gaps, changed and removed rows, dependent visibility and stale replies. Keep pack access in `module/packs.mjs`, use metadata on demand and verify permissions again before returning any content.
- Keep relay snapshots disabled by default. Require explicit saves or an opted-in sync plan and a separate offline connection. Verify each automatic copy against the live directory or selected pack index and a fresh browser read. Scope and expire grants, enforce quotas, block reads during changes, discard interrupted checks and exclude secrets, link targets, scenes and write controls. Never mount live Foundry data. Keep [SNAPSHOTS.md](SNAPSHOTS.md), the package allowlist and both relay deployment paths in sync.
- Keep Foundry permission checks in `module/library.mjs`. Recheck user, parent, document and page access on each read. Avoid raw system data, HTML, player secrets or hidden notes. Only the active full GM can publish, with explicit review in Foundry, a validated audience, escaped text and a fresh revision for updates to managed pages. Keep the previous and proposed text inert in the comparison. Recheck both audiences and the page revision before writing. Test role changes, disconnects, native edits, permission loss, removed recipients and concurrent public events. Keep the package script's module list current.

- Detect Monk’s Enhanced Journal at runtime. Keep its narrative pages read-only alongside native entries. Test stored text, runtime and parent types, disabled modules, player restrictions, hidden descriptions, special sheets and converted handouts. Include only allowlisted `subtype` values on enhanced journals. Never send enhanced secrets or plugin-specific fields.
- Restrict `layout: 1` to explicitly negotiated live reads. Actor statistics require ownership or the active GM. Scene thumbnails require the active GM and never go to players or offline storage. Check pack page boundaries against authorised headings. Isolate unsupported pack entries without forwarding invalid content or interrupting the event socket.
- Send bounded formatting blocks and public identified item details only on a protocol 2 read with the relay’s `rich: 1` capability. Keep a plain-text fallback. Do not enrich, render or transmit raw HTML, evaluate expressions or resolve unopened packs. Check the full permission chain for every world link. Scope library listeners to active readers, batch pin checks and never cache authorisation decisions.

## Checks and releases

Use `vechs/power-word-quill-connector` for GitHub links and image source labels. From v0.2.4 the Foundry module ID is `power-word-quill-connector`. Earlier installations need a one-time reinstall and pairing. The image stays at `ghcr.io/vechs/call-notes-relay`. Before tagging, confirm the manifest URL matches the current repository’s `releases/latest/download/module.json` exactly.

From this checkout, use Node 22+, Python with the relay dependencies, OpenSSL and temporary loopback sockets. Use synthetic credentials and fixtures.

```sh
node --test tests/*.test.mjs
.venv/bin/python -m unittest discover -s tests -p 'test_*.py'
.venv/bin/python relay/test_server.py
```

When nested, run `FoundryVTT/.venv/bin/python tests/foundry/relay.py` from the Power Word Quill root for the Rust desktop round trip. Report live browser verification separately. For image or proxy changes, follow the [container checks](README.md#checks) and verify both Compose runtimes with temporary configuration.

Use `python3 package.py` for manual ZIPs. Keep the manual enclosing folder separate from the URL installer's root-level manifest. Publish only the matching manifest and versioned installer per the [release procedure](README.md#publish-a-new-version). Never package private configuration, credentials, certificates or virtual environments.

Keep both publishers behind the same connector, relay, package, cross-language and native Linux AMD64 and ARM64 checks in `relay-image.yml`. A tag must match the tested module version. Call `module-release.yml` only after the versioned relay index passes verification. Keep `latest` on the main-branch image workflow. Let the main publish finish before tagging. Serialize publishing per commit, promote an existing two-platform index on tag pushes and bound retries for registry failures. After an authorized release, verify the stable manifest, downloadable ZIP contents and both image architectures against the tagged commit.
