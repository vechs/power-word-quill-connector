# PW: Quill (Connector) for Foundry VTT 14

**PW: Quill (Relay)** serves multiple worlds on one Foundry instance. The GM pairs each world once and players register themselves. Starting with module v0.2.3, returning users reconnect automatically in the same browser profile. Each player's Foundry browser sends events from **that player's view** while their desktop recorder is subscribed. You can also opt into browsing permitted journals, actors, items and maps without recording. A paired GM can review handouts in Foundry before publishing them. The relay keeps no chat history. With [temporary offline storage](SNAPSHOTS.md) enabled, each player can save individual documents or opt into automatic library sync.

**Foundry VTT 14 manifest URL** — paste this into **Add-on Modules → Install Module**.

```text
https://github.com/vechs/power-word-quill-connector/releases/latest/download/module.json
```

Using a different VTT? The separate [Owlbear Rodeo extension](owlbear/README.md) lets a GM copy a reviewed selection of character labels into PWQ. It has its own build and requires no Foundry relay.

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

The [connector and relay workflow](https://github.com/vechs/power-word-quill-connector/actions/workflows/relay-image.yml) tests the runtime image and publishes `ghcr.io/vechs/call-notes-relay` for Linux AMD64 and ARM64. Native runners test each architecture before the workflow publishes the shared image tags. Docker and Podman select the matching platform automatically, including on Oracle Ampere instances. The image contains the relay and its dependencies. Supply the private configuration at runtime.

- Changes to the module, relay, packaging, tests or workflows on `main` publish `latest` after all required checks pass. To rebuild manually, run **Actions → PW: Quill (Connector and Relay) → Run workflow** on `main`.
- A Git tag in either `X.Y.Z` or `vX.Y.Z` form publishes the exact same image tag and leaves `latest` unchanged. The tag job reuses the two-platform `sha-<full Git commit ID>` image when available. Uploads retry twice on failure. For a fixed deployment use the multi-platform image digest. The older `v0.2.1` tag is AMD64-only.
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

Any proxy supporting WebSocket upgrades can serve this endpoint. Preserve `Authorization`, `Origin`, `X-Call-Notes-Protocol` and the `X-PWQ-*` capability headers, forward `/compatibility.json`, `/v1/*`, `/v2/library`, `/v2/browser-library`, `/v2/browser-choices` and `/v2/browser-wizard` after stripping any external path prefix and keep this API separate from interactive browser login. Avoid logging headers, request bodies and WebSocket data. Set appropriate request and connection limits.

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

1. Push the tested commit to `main`. GitHub releases take their version from the Git tag. The checked-in `module/module.json` version is for manual and self-hosted packages. Wait for the [connector and relay workflow](https://github.com/vechs/power-word-quill-connector/actions/workflows/relay-image.yml) to pass and publish the branch image.
2. Tag that exact commit with a newer version using either `X.Y.Z` or `vX.Y.Z` and push just one spelling. For example, run `git tag 0.2.9 <tested-commit>` and `git push origin refs/tags/0.2.9`. The tag run rechecks the module, packaging, TLS relay, connector-to-relay integration and both native Linux images. A failed check blocks both publishers.
3. The workflow checks the tag and manifest, publishes the versioned AMD64 and ARM64 relay image and verifies the registry index. Only then can it promote the tested `module.json` and `power-word-quill-connector-X.Y.Z.zip` together on GitHub. The stable installer follows the latest release. Keep unrelated releases out of Latest.

To inspect the installer locally, supply the intended tag. Packaging writes the numeric version into both the public and embedded manifests and keeps the original tag in the download URL. The source manifest stays unchanged.

```sh
python3 package.py --github-tag 0.2.9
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

## Check a PWQ browser connection

Use **Connect Foundry** in PWQ's campaign relay settings. A managed campaign owner copies the relay address and private GM key into the active GM's connector. Share the campaign settings with members to enable players. Each player uses their own **Copy player setup**.

After **Save and connect**, reopen **Configure relay → Verify setup in PWQ → Copy setup check**. In PWQ choose **Verify connection → Check clipboard** within five minutes. A check contains the relay and Foundry origins, world ID, role, version numbers, library state and time. It excludes credentials, user IDs, player names and documents. Keep it private. It only describes the current registration at copy time. Check actual document access in the PWQ library.

## Connect the table

1. Enable **PW: Quill (Connector)** in the world.
2. The active GM opens **Configure Settings → PW: Quill (Connector) → Configure relay**, enters the public HTTPS relay URL and GM key and selects **Save and connect**. Leave that Foundry session open. The module automatically updates the relay as players register, leave, join or rotate tokens.
3. Each non-GM player opens **Campaign settings → Virtual tabletop → Register FoundryVTT** in Power Word Quill, enters the same public relay URL and copies their generated token. In their Foundry account they use **Configure Settings → PW: Quill (Connector) → Configure relay** to verify the prefilled relay URL and enter the token, then **Save and connect**. No GM approval or separate relay allowlist is needed.
4. Start a Power Word Quill transcript and select **Connect Foundry**. Keep the player's Foundry tab open. New eligible events appear while subscribed. There is no historical replay. One player publisher and one desktop subscription are allowed per registered account.
5. To revoke registration use **Disconnect and forget** from the player’s module settings. To rotate a player key, generate a replacement in Power Word Quill and register it in Foundry. The relay closes old subscriptions. GM logout or loss of the GM socket clears only that world's registrations from relay memory until its GM reconnects.

**Using a campaign preset**. As a player, copy the setup from your own PWQ account and paste it into **Player token or PWQ setup**. Confirm only your own setup. It contains your private token. The connector checks the current world and its GM-configured relay before accepting it. Treat your clipboard as sensitive. Never share the setup or paste one from another player.

**To record as GM**, use a matching module and relay with GM event support. The active full GM can open **Configure relay**, paste their own PWQ campaign token into **GM desktop key**, tick **Relay public events to my recorder** and select **Save and connect**. A previously paired GM desktop can keep its saved key. Keep the GM relay key separate. Leave **Allow desktop library** off if you only need events. Start a transcript and select **Connect Foundry** in PWQ. To stop offering the feed, untick the recorder option and save.

**Returning to a world.** The active GM reconnects and syncs the roster automatically. Registered players can sign in first and wait for the GM. Once connected, a player sees **Connected · waiting for the recorder** until they select **Connect Foundry** in Power Word Quill. Audio recording alone never starts the event feed.

The module saves connections in hidden Foundry client settings per world, user and role. **Saved in this browser** means the key field can stay blank. A saved key only goes to the previously confirmed HTTPS address. To change addresses, supply a new key. Changing profiles, clearing site data or leaving private browsing may require pairing again.

Use **trusted, separate browser profiles**. Browser storage is readable by scripts on that Foundry origin, including third-party modules and anyone with local access to the browser profile. Never use an untrusted module or shared GM browser profile. Changing a world secret requires changing the config, restarting the relay and replacing the GM browser key.

### Browse your world without recording

Already connected? [Follow a multi-page journal on desktop or phone](docs/journals.md) and check what to do if the first page is blank. For a managed campaign, check the [campaign relay preset](https://vechs.github.io/power-word-quill/foundry/pairing/#use-a-shared-campaign-relay) before deploying a second relay.


The desktop library requires the connector and relay at **v0.2.5** or later and a desktop build with the **Foundry** workspace. If you already paired v0.2.4, keep your existing connection and opt in below. Older builds continue to handle public events only.

For formatted journals, item details, incremental updates and compendium browsing, upgrade both the connector and relay to **v0.2.6** or later and use a compatible desktop build. Reload the paired Foundry tab after updating. [Offline copies](SNAPSHOTS.md) remain disabled until the relay operator enables storage.

Use **v0.2.7** of both the module and relay with **Power Word Quill 0.6.1** for GM event recording, separate d20 faces and modifiers, actor statistics, scene maps, multi-page compendium journals and automatic library synchronisation.

For **Power Word Quill 0.6.2**, update the module and relay to **v0.2.8** and reload Foundry. This adds optional Dice So Nice colours, kept and dropped dice, more actor and item statistics, journal links and GM scene levels. GMs can compare a handout and its audience before approving publication.

1. In **Configure relay**, check **Allow desktop library** and choose **Save and connect**. Each player opts in separately. The existing player campaign token also identifies their desktop library connection.
2. For GM access, **the active full GM** checks the same box and pastes the token from their own desktop campaign into **GM desktop key**. Keep the **GM relay key** separate and never enter it into Power Word Quill. Each campaign and account needs its own unique token.
3. Keep the paired Foundry tab open. Connect to the world library on the desktop. Recording and public event subscriptions are independent.
4. To revoke access, clear **Allow desktop library** and choose **Save and connect**. Closing the paired tab, losing its connection or rotating a player token also closes the corresponding reader. Previously imported local copies remain on the desktop.

The paired browser checks [Foundry permissions](https://foundryvtt.com/api/v14/classes/foundry.documents.JournalEntryPage.html#testuserpermission) on each list and read. Players need persistent Observer access or better, including on parent documents. Temporary reveals, hidden sections, map images, raw sheets, other characters’ statistics and roll expressions stay out of player responses. The active full GM can read secret sections separately. Use a trusted relay and browser profile.

Authorised native image, video and PDF pages appear as references. View the originals in Foundry. The connector never sends media paths, captions or original bytes. Ordinary native pages in Monk’s Adventure Books follow the same checks.

Native text pages remain readable when an export retains only Monk’s `appendix: false` flag on the page. This works without the module installed. An empty opening page in a world journal stays in its original position. Expand the journal to choose another page. PWQ preserves text and emphasis in pasted paragraphs using its own fonts and spacing.

Visible text pages follow v14 category and page order, with uncategorised pages last. The connector accepts explicit inherited ownership only with a permanent parent grant and live permission checks. Temporary reveals remain excluded. Category changes, page insertion and reordering refresh the directory because the incremental protocol has no insertion positions.

Update the module, relay and desktop together for formatted pages and item descriptions. The original v0.2.5 library uses plain text. When the relay advertises `rich: 1` on reads, the module can send headings, styled text, lists, quotes, tables, dividers and links as structured data. PWQ asks before opening external HTTPS links. World links require a fresh grant on the target. The connector recognises classic world IDs and [relative UUIDs](https://foundryvtt.com/api/v14/functions/foundry.utils.fromUuidSync.html) to sibling pages in the same world journal. Bare document embeds become checked links. Figure captions and definition lists remain readable without fetching any media. Links into the currently opened compendium require a readable index entry. Other pack references stay inert. Large layouts fall back to plain text.

Actor and item summaries link readable inventory and carriers. If the item changes or its holder loses visibility while loading, reopen the item to request a fresh read. Identified items can include a public description, type, level, rarity, category, traits, quantity, usage, bulk, weight and price where supported. On supported sheets, D&D 5e adds numeric weapon ranges and reach, armour class, uses left, actor proficiency, passive scores, spell save DC and movement modes. Pathfinder 2e adds numeric weapon ranges, armour bonuses, durability, action costs, class DC, focus, hero points and selected numeric skill modifiers where available. Actor statistics remain restricted to the owner or active GM. GM notes, hidden item descriptions, formulas and raw system objects stay in Foundry.

The library sends one initial directory and batches changes while connected. Ordinary edits update only affected rows. Changes to permissions, an uncertain dependency or a lost sequence trigger a fresh directory. Disconnecting stops the document listeners.

In **Compendiums**, choose a visible journal, item or actor pack. Ordinary browsing loads the index and the selected document. PWQ can reuse a local index after the browser checks current access and confirms the same revision. While that index remains current, selecting another record reuses Foundry’s indexed fields. The browser still checks access and fetches the selected document each time. Entries are read-only. When the relay supports paged reads, journals with more than 64 readable pages or more than 262,144 UTF-16 units of page titles and text use one authorised page at a time. Large native books skip reading sibling text while counting visible pages. Smaller journals combine accessible pages, actor summaries list visible inventory and unidentified items stay hidden.

For **Save offline** or **Sync offline**, the operator must explicitly [enable snapshot storage](SNAPSHOTS.md). Automatic sync covers eligible world journals, actors and items. Include packs individually with **Sync this pack offline**. Live access and offline reading are separate. A disconnected relay cannot observe permission changes until the next live check. Keep lifetimes short and revoke stored copies before withdrawing access.

The active GM can request a live world journal image preview with `X-PWQ-Documents: 1` and `X-PWQ-Journal-Preview: 1` on desktop. Only same-origin PNG files under `worlds/<current-world>/` with simple paths are eligible. The Foundry tab loads without credentials or redirects, limits input to 8 MiB and 8 megapixels, then rasterises a fresh thumbnail up to 1,024 pixels on its longest side and 512 KiB. Inaccessible, unsupported or larger media retains the reference. Player views, browser libraries, compendiums and snapshots never receive these previews.

Reopen **Configure relay** as the active full GM to check Campaign Wizard support. The message distinguishes manual D&D 5e drafts, absent relay negotiation, signed review and live catalogue support. It reports the connection at opening time. Campaign ownership is checked separately in PWQ.

For missing pages, use **Configure relay → Check journal visibility** in the signed-in Foundry browser. Expand it again to recount eligible world journals, text pages, media references and enhanced descriptions. An active GM also sees separate totals for readable pages skipped because media has no source, an enhanced description is unavailable or excluded, or the page type is unsupported. The totals reflect the current reader. Check the relay and desktop library status separately from those totals. Check permanent Observer access on the parent and page, supported page types and visible description settings. This local check skips compendiums, never lists inaccessible pages and sends no diagnostics to the relay.

Live readers can request the next directory page when the current world or compendium reaches 10,000 documents or its byte budget. Use `X-PWQ-Directory-Cursor: 1` with `sync1` on desktop. In a browser player library, keep the initial world and token unchanged. When the `ready` response contains `"directory":1`, opt in with `{"op":"list","cursor":1}`. The relay then returns bounded inert blocks on journal and item reads. Links can open only a target on the current authorised page. Native journal pages may include their current visible category title. Only a truncated response carrying `next` can continue. Repeat `list` or `pack` with that value in `cursor`, keeping the same pack and omitting any revision. The response echoes `cursor`. Replace the current page, including its read grants. A cursor is single-use, scoped to this connection and discarded on change. Restart at the first page after invalidation. Multi-page world listings use full invalidation and omit automatic snapshot plans. Unnegotiated clients retain their existing truncation behaviour.

A live desktop reader using `X-PWQ-Library: sync1`, `X-PWQ-Documents: 1` and `X-PWQ-Book-Pages: 1` receives one page at a time for compendium journals with more than 64 permitted pages or over 262,144 source characters (UTF-16 units including titles). A shorter book also switches to individual pages if combining its formatting would flatten the chapters to plain text. A normal read starts at page 1. A page result has `page`, `pageName` and `pageCount` alongside the book title. Send `{"op":"read","uuid":"Compendium.guide.books.JournalEntry.volume","page":2}` to turn the page. Only current authorised pages contribute to the count, up to 10,000. Discard the selection when the revision or grants change. The ordinal may change after edits. A single page is never an entire book for import. Older readers, small books within the formatting limits and offline snapshots retain the combined read and its size limits.

Live desktop reads can negotiate `X-PWQ-Documents: 1` for journal page navigation in formatted packs, common numeric actor values for the owner or active GM, and GM-only scene previews. The preview starts with [Foundry’s initial level background](https://foundryvtt.com/api/v14/classes/foundry.documents.Scene.html#createthumbnail) when available. With `X-PWQ-Scene-Levels: 1` the active GM can select other [available levels](https://foundryvtt.com/api/v14/classes/foundry.documents.Scene.html#availablelevels) in the desktop reader. The connector renders only the requested background, without changing the viewed canvas. A pin moving between levels while that preview is rendering invalidates the pending view. The directory includes up to 64 level choices. Players receive only visible map pins. Review it for spoilers before sharing an independent Notebook copy. Offline copies exclude these additions.

Players only see [visible map notes](https://foundryvtt.com/api/v14/classes/foundry.canvas.placeables.Note.html#isvisible) pinned to readable journal pages on the currently rendered scene. A note attached to a whole book opens its first readable text page in page order. A note targeting an inaccessible page stays hidden even when another page is readable. Game systems and third-party modules can implement additional visibility rules. Verify your system with a player account before enabling library access.

PF2e character details include prepared movement speeds, reach, shield statistics, tracked condition values and visible standard skills on a live owner or active GM read. On identified weapons, armour and shields the reader can show the base dice, defensive values, penalties and numeric rune tiers. Item rules and formulas stay in Foundry.

### Optional Monk’s Enhanced Journal

The connector detects [Monk’s Enhanced Journal](https://github.com/ironmonk108/monks-enhanced-journal) when active alongside standard journals. The read-only integration targets **14.02**. For enhanced descriptions on a player desktop, enable Monk’s `allow-player` setting as well as granting persistent Observer access to the entry and page.

| Sheet | Available in the library |
| --- | --- |
| Text and image journal, person, place, point of interest, organization, event, quest | Title and visible formatted description |
| Encounter, shop | Live active GM only. The visible description is shown as an enhanced journal when the sheet declares an enabled description tab. No stock, adversaries, loot, checks or snapshots. |
| Loot, list, picture, slideshow, unknown or conflicting types | Excluded |

Hidden description tabs stay hidden. The connector omits secret sections on enhanced pages even for the GM. It never imports per-user notes, objectives, rewards, relationships, alternate content, attributes or flags. Native handouts remain available in the same world. Converting a managed journal or one of its pages to an enhanced sheet prevents further writes to that journal.

### Find exported documents

The connector uses a separate **PWQ Exports** root [folder](https://foundryvtt.com/api/v14/classes/foundry.documents.Folder.html) in Actors, Items, Journals and Scenes. It creates missing folders in Original Gold maroon (`#281925`) after GM approval. An existing root keeps its colour. Resolve duplicate matching roots before exporting. Documents you move stay in their new locations.

### Publish a handout

Use the GM desktop to propose a plain-text handout. Choose GM only, named players or all players. **All players includes future players.** Return to the paired Foundry tab, check the world, audience and text, then choose **Publish** within 90 seconds. Closing the prompt or choosing **Reject** discards the request. The module escapes markup and rejects inline rolls and Foundry enrichers.

New handouts appear under **Journals → PWQ Exports → Power Word Quill**. Updates to an existing managed page follow its original journal even if you moved it. The journal shell is visible to players and [page ownership](https://foundryvtt.com/article/journal/) controls each handout. Foundry’s privileged GM roles retain their normal access. For updates to marked handouts the confirmation shows the current title, audience and text alongside the proposal. Check the visibility warning before approving changes that add or remove readers. It leaves unrelated journals, actors, items and scenes alone. Adding rich formatting or custom ownership can make a handout read-only from the desktop.

If the draft is stale, refresh and review the page again. A second GM or a module can change a handout during publication. The connector checks the saved page, text and readers before returning a link for future updates. A conflict or disconnect after approval can mean the write already happened. Check the Foundry journal before retrying to avoid duplicate pages.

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

Open **Configure relay** for live module status. Players can see when the module is waiting for a recorder. Power Word Quill displays connection errors and retry delays separately from audio warnings. Only **Connect Foundry** starts the public event subscription. Temporary network or login interruptions trigger automatic retries with exponential backoff up to 30 seconds, extended for rate limiting. **Cancel Foundry retry**, disconnecting or ending the recording stops retries. Missed events are never replayed. When changing a campaign token or desktop filters, reconnect to load the new values.

| Response | What to check |
| --- | --- |
| 401 | Check the bearer token format and proxy forwarding of Authorization. |
| 403 | Check world, browser origin, GM key or matching active player registration. Reusing one token in two active worlds makes the match ambiguous. |
| 409 | Disconnect the other recorder or close the duplicate Foundry tab. |
| 426 | Install compatible versions of the desktop, relay and module. |
| 429 | Wait for the indicated retry time. Check proxy settings if many players are affected. |
| 502 from relay | The paired Foundry browser is offline or library access is disabled. |
| 503 from relay | Check the GM connection. On GM sign-in, check that the relay can reach `foundry_url`. |

The desktop presents only a campaign token. If another world still has a GM online, a missing registration can mean that the intended GM is offline. A proxy-generated 502 or 503 can also mean the relay itself is unavailable.

The relay counts ticket requests and WebSocket upgrades together in a rolling 60-second window. Defaults are `auth_attempts_per_minute: 120` per source and `auth_global_per_minute: 600` across all worlds. Browser preflight requests and established traffic do not consume these allowances. A 429 response supplies `Retry-After` in seconds. Up to 64 module sockets can wait for a ticket simultaneously.

With `trusted_proxies: []` the relay counts the TCP peer. Players behind one Caddy instance may therefore share the source allowance. To count them separately, list only actual proxy peer IPs as seen by the relay, and ensure the proxy [sets X-Forwarded-For](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults). The relay uses the last address from a single header only for those peers. Do not trust a shared network gateway that also carries direct requests.

## Visibility and PF2E

The [Foundry v14 create hook](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html) runs on connected clients. Each player browser sends events only to its own subscribed recorder. An explicitly enrolled active GM can also receive public player events and their own plain public rolls without a speaker actor on their own desktop. The module checks both [message visibility and content visibility](https://foundryvtt.com/api/v14/classes/foundry.documents.ChatMessage.html) and drops whispers, blind rolls, private roll modes, secret checks, hidden speakers, NPCs and other non-player actors. Player recorders never receive GM rolls. No placeholders are emitted for these. Unresolved speaker documents fail closed. Rich HTML, inline roll expressions, aliases, formulas, roll options, source flags, target data and embedded creature statistics never enter the payload. Public chat is limited to plain text and unadorned paragraphs. A public roll contributes its integer total or totals.

For a single d20 with one kept result, PWQ shows the natural face, the net adjustment and the total, for example **19 + 24 = 43**. The die shows 19. If Foundry only reports totals, PWQ keeps them without guessing a face.

With matching builds of the desktop, connector and relay, the transcript and **Foundry → Events** can also show multiple public dice, dropped results and rerolls. A supported two-d20 keep roll shows **Keep highest** or **Keep lowest** only when Foundry explicitly supplied that rule. Foundry’s [keep and drop modifiers](https://foundryvtt.com/api/v14/classes/foundry.dice.terms.Die.html#drop) both work, including the short forms `k` and `d`. Only the kept d20 animates. The calculation excludes dropped and rerolled faces. For example, keeping 16 over 13 with a bonus of 6 gives **16 + 6 = 22**.

Detailed results require a single additive roll of up to 16 public faces on dice with 2 to 20 sides. Other expressions, success counts and multiple roll totals retain the simpler display.

When [Dice So Nice](https://riccisi.gitlab.io/foundryvtt-dice-so-nice/api/customization/) is active, the desktop can match the rolling player’s d20 surface, number and edge colours in the animation and recorded event. It uses the message author’s d20 settings, falling back to their global settings or player colour. For an assigned, visible character with persistent Observer access it also applies [actor appearance](https://riccisi.gitlab.io/foundryvtt-dice-so-nice/guide/actor-appearance/), including a visible, named unlinked token’s own overrides. Ghost dice are excluded. Fixed theme colours are available when the installed module can resolve them. An explicit roll colour can override the player’s choice. PWQ adjusts low-contrast numbers for readability.

Only RGB values travel with the event. PWQ uses its own die geometry. Textures, fonts, random palettes, special effects and actor-specific presets may look different. If the module is absent or the colours are unavailable, PWQ uses its usual die. Update PWQ, the connector and relay together to enable colour support.

PF2E cards use a short category label, including attacks, damage, saves, initiative, spells, actions and checks. A [paid PF2E reroll](https://github.com/foundryvtt/pf2e/blob/master/src/module/system/check/check.ts#L483-L490) needs both the reroll flag and the `check:hero-point` option. Its event kind is `hero_point` and its text resembles “Reroll with Hero Point · 17”. Unknown cards may be omitted. A player can still deliberately type spoilers in ordinary public chat. Treat events as untrusted input, especially when summarizing or exporting.

**Event filters.** A player can use **Configure relay → Save filters** in Foundry without entering the token again. Disabled categories never leave that browser. In Power Word Quill, **Campaign settings → Virtual tabletop → Edit FoundryVTT → Events to record** further limits what this campaign records. The desktop enables all categories by default. The browser uses the encounter defaults below. Disabling an event on either side excludes it. These filters affect future events only. The categories are public chat, generic rolls, attacks, damage, healing, spells, checks, saves, actions, initiative, Hero Point rerolls and encounters.

**Public encounter markers.** Players in PF2E have these enabled by default. In other systems and as a GM, opt in under **Configure relay → Public encounter markers → Save filters**. This requires standard Foundry combatants with a visible player-owned actor of type `character`. GM recording still requires the active full GM recorder grant. The module observes [combat turn changes](https://foundryvtt.com/api/v14/functions/hookEvents.combatTurnChange.html) and committed combat updates in the current encounter. Start, end, round changes and visible player turns become read-only timeline flags. They use the ordinary Foundry playback and JSONL stream and create no chapters or scenes. A visible player-owned character is required. Only an unambiguous player assignment produces a turn marker. NPC turns, hidden combatants, initiative positions and internal encounter IDs are excluded. Connecting mid-encounter tracks subsequent changes without replaying earlier markers.

Public PF2e counteract checks, spell casts, area fire and automatic fire use the existing check, spell and attack filters. Public D&D5e rolls with recognised attack, damage, save, healing and check message types use the matching filters. Initiative checks follow the initiative filter. This classification never includes a card, target, DC or private modifier.

### PF2e wizard import

Open the PF2e world as the active full GM and keep the connector connected. On a managed relay supporting signed proposals, send a saved creation from the campaign wizard. The only approval needed for that creation is the review in Foundry. The proposal cannot read the library or subscribe to events.

**Self-hosting.** Add your trusted PWQ HTTPS origin to `pwq_origins`. Forward `/v2/browser-wizard` upgrades with the original Origin. Generate a separate key with `openssl rand -hex 32` for each world. In the relay's `worlds` list set `wizard_secret` alongside that world's `gm_secret`. On PWQ Server add the relay origin to `PWQ_RELAY_ORIGINS` and supply `PWQ_WIZARD_BINDINGS` as a private JSON array. Each entry needs the exact `workspace` UUID, `campaign` UUID, approved HTTPS `relay_url`, `world` ID and matching `secret`. Restart both services. Never reuse a GM key or put a signing key in the browser.

**Legacy exports and browsing.** Without signing configured, use **Allow desktop library** and the separate GM desktop key on a trusted PWQ site. Close any other GM library reader first. Looking up existing components over `/v2/browser-choices` also requires this independent permission. Never enter the GM roster key into PWQ.

Review each proposal in Foundry. **Reject** is the default and the dialog expires after 90 seconds. **Create** makes a GM-only equipment item, treasure or NPC in [PWQ Exports](#find-exported-documents). For an encounter, review the [linked journal, scene and combat](#prepare-an-encounter-in-foundry) together. If confirmation is lost, check Foundry before trying again.

Update the relay and module together for extended PF2e proposals. Older basic proposals still work. The active GM reviews the sources and proposed changes before approving. The module never executes scripts from PWQ.

Write `[[Fireball]]` in a description or add a type hint such as `[[Fireball|Spell]]`. The connector uses Foundry’s world items and accessible Item indexes from the system, world and enabled modules. It checks the name and optional type, then the system slug when needed. A unique world item takes precedence over pack entries of the same type. Only the GM’s client formats a resolved link as `@UUID[...]`. Unresolved or ambiguous links remain plain text. The preview lists sources and lookup problems. Raw Foundry enrichers and inline rolls are rejected on the wire.

For a freshly selected monster template, review the original NPC name and system pack shown in Foundry. The connector looks for one readable PF2e system Actor by original name and source book when known. A missing or ambiguous source triggers a warning and falls back to the ordinary wizard export. The current installed pack supplies native details for selected components, including typed gear, scroll spells, descriptions, icons, rules and prepared slots. Renaming the monster is fine. In **Original public notes**, choose **Show on Actor sheet** (the default) or **GM notes only**. Edited monster text stays in GM notes. No existing world Actor is modified. Reselect older templates after upgrading PWQ, the relay and the module.

Unchanged template abilities can retain their formatted descriptions when adding a separate trigger or requirement. The GM review lists any original Item links restored for blank, link-only passives. This requires a fresh opted-in system catalogue read with that pack and public descriptions still shared. Clearing a previously populated description or changing its text overrides the native body.

Check **Automatic skill condition** and **Manual skill condition** in the review. The connector recovers predicates locally for unambiguous, unchanged conditional bonuses. It also shows supplemental language and perception details. Rituals use their own Actor DC. Check any conflicting ritual DCs on the NPC sheet. Spells support up to 100 uses, with at most 99 prepared slots per rank. Update the relay and module together before sending a 100-use spell.

Review **Original spell snapshots** and **Standalone spell matches** before creating an NPC. The original spell retains its own heightening even when the standalone version has changed. Check **Generic equipment** warnings for missing consumables and scroll spells.

For a matching standalone item, **Use existing** opens the original unchanged. Rename the proposal to make a new item. Multiple equally eligible standalone matches stop creation. An NPC gets its own embedded copies of matched items, effects, actions, strikes and spells. These retain native mechanics with the reviewed fields applied. A custom feature without a match uses the wizard fields. Originals stay in place.

If a spellcasting NPC stopped at a conflict before GM review on an older connector, update the module and reload the active GM’s Foundry tab. Check **Actors → PWQ Exports** for an existing copy before sending the saved monster again. In the GM review, check which spells matched and which appear as **Text only**.

- **Items** can carry traits and Rule Elements. Treasure recognises only the precious trait.
- **NPCs** accept weak, normal or elite adjustments. Enter base statistics. The connector adjusts starting HP and PF2e calculates adjusted maximum HP, level and modifiers. You can also enter immunities, weaknesses, resistances, additional speeds, senses and conditional skills. Each conditional skill uses the total modifier for that situation.
- **Attacks** are optional. The limit of ten includes the primary strike. For a ranged strike, choose either a range increment or a fixed maximum in feet (1–10,000). The GM sees the distance before approving. Omit both for melee. Attacks support PF2e damage types, traits and multiple damage components, including precision, persistent and splash damage. Conditions written in words need a GM ruling. The connector displays those components as **Manual damage** and puts them in the strike description. It rolls only unconditional components. A strike with only conditional damage has no automatic damage roll.
- **NPC features** include actions, passives, equipment and unlimited effects. Actions require a description and an explicit cost. Choose **◇ Free action**, **↩︎ Reaction** or one to three actions. Triggers and requirements appear in the description. Set a frequency to track uses per turn, round, minute, ten minutes, hour, day, week, month or year.
- **Spellcasting** creates prepared, spontaneous, innate and focus entries with their traditions, DCs, attacks and slots. The connector embeds matching spells and rituals. It assigns new local IDs and checks the links between spells, casting entries and prepared slots after creation. Repeated preparations use the same embedded spell. Review unmatched spells in private NPC notes. If you receive a partial receipt, inspect the NPC before making any further changes.
- **Lore** in the GM review creates a native rollable Lore item using the reviewed base modifier. A matching installed PF2e system NPC can supply its slug, icon, variants and conditional rules. If a skill appears as **Text only**, return to the wizard and choose **Lore** explicitly before publishing. Check the saved Actor before retrying a partial creation.
- **Text only** also marks unrecognised traits, languages, skills, defences and senses. Use the system slug or a space-separated English equivalent. Unmatched labels remain in the item description or private NPC notes. Unsupported structured records in the PWQ library stay there and cannot be sent to the connector.
- **Rules** support FlatModifier, Resistance, Weakness, RollOption and DamageDice. Up to 16 roll options can form a condition. All must match. Numeric modifiers and defences also accept the single expression `@actor.level`. An action cost, frequency, trigger or requirement alone does not restrict a rule to a particular roll. Review every selector and condition before creating the document.
- **Creature abilities** support a Frightful Presence aura (1–240 feet), Mythic Resilience (one degree better for each specified save), Void Healing and physical resistance (1–50) with a magical bludgeoning exception. These exact profiles require an updated connector and relay. Conditional variants are unsupported. Reusing a matching item keeps other native rules. Check the GM preview for inherited rules. With description sharing enabled, a visible numeric saving throw can appear as plain text such as **DC 29 Will**. PWQ does not recreate clickable checks from this text.

#### Artwork for new items and NPCs

An approved PWQ upload takes priority. Use the paired GM workflow with an updated relay and module. The signed review can fetch a temporary PNG from the approved PWQ origin. Check the artwork in the preview. Approving saves a new file in `pwq-artwork` in Foundry’s public data directory. Only the new document receives the local path. If Media Optimizer converts the PNG to WebP during upload, the connector uses the returned WebP path for the portrait and token generation. The directory and filename stem must stay the same. Existing items are never overwritten. If the operation stops after upload, check that directory as well as the document before trying again.

For new NPCs without an upload, the connector checks for a unique exact name among eligible [Foundry compendium art mappings](https://foundryvtt.com/api/v14/classes/foundry.helpers.media.CompendiumArt.html) and PF2e pack mappings. The fallback checks locally installed Paizo token gallery catalogues on active modules. Keep the original NPC name to use exact matching. Missing, ambiguous or unavailable artwork leaves Foundry’s defaults in place. Premium art stays in Foundry.

A supplied token keeps its existing framing. The connector never sends catalogue portraits through Tokenizer. For an uploaded portrait, active [Tokenizer 2](https://docs.ddb.mrprimate.co.uk/docs/tokenizer-2/api) takes precedence. It draws the configured frame into the token texture and leaves Foundry’s dynamic ring off. Verify the placed token under **Appearance**. The image path should point to the Tokenizer output and **Ring Enabled** should be off. If Tokenizer 2 is unavailable, the connector can use [Tokenizer](https://github.com/MrPrimate/tokenizer#calling-tokenizer) with its automatic frame. With neither module available, the portrait doubles as the prototype token. A failed token operation can leave an NPC in place. Inspect the sheet before continuing.

Each item or feature can have up to 32 rules. NPC feature lists and trait lists allow up to 256 entries each. The draft must fit within 30,000 UTF-8 bytes of compact JSON and the whole message within 32 KiB. Omit empty optional lists. If the limits are exceeded, the proposal is rejected in full.

The active GM can choose **Treasure** or **Add an action** for an NPC during the review. Confirm the additions in a second preview before creating the document.

### Prepare an encounter in Foundry

Check the encounter summary, creature counts and XP before accepting. Each approval creates the following linked set.

1. A private journal with the encounter name, notes, roster and XP.
2. A new [Scene](https://foundryvtt.com/api/v14/classes/foundry.documents.Scene.html) of the same name, linked to the journal. The 40 × 40 square map starts blank, inactive and hidden from navigation.
3. An inactive [Combat](https://foundryvtt.com/api/v14/classes/foundry.documents.Combat.html) tied to that scene, with no initiative or participants. Combat has no folder or ownership setting. The tracker may show the generic name **PWQ Encounter**. The current scene and ongoing combat stay unchanged.

If [Monk’s Enhanced Journal](https://github.com/ironmonk108/monks-enhanced-journal) is active and registers its v14 Encounter type, the approval names the enhanced sheet. PWQ keeps the private text page readable without the add-on. Only NPCs you explicitly link appear in the enhanced roster. Selecting the same NPC twice combines the counts. The hidden roster setting does not place any tokens. Loot suggestions in the notes remain text. Without a registered Encounter type, PWQ creates the ordinary private journal.

**Stage linked encounter** appears when every group has an eligible world NPC at the proposed level. Select by exact actor ID from up to 256 matching NPCs per group. Leave every group blank for a plain roster. A second approval shows the proposed links. Both reviews must finish within the relay deadline. Changes to the selected actors, active GM or world can cancel the proposal.

For up to 24 creatures, select **Preview hidden tokens after saving** and enter the starting column and row, counting from 1 at the top left. After the export completes, a separate Foundry-only preview lists the new scene, level, NPC identifiers, positions and token sizes. **Leave encounter empty** is the default. **Add tokens and combatants** places hidden, unlinked tokens in one batch, then adds their hidden combatants in a second batch. The GM must start combat manually. Changes to the scene or encounter, occupied squares or an invalid position can cancel placement.

The connector asks the open Foundry directories and tracker to refresh after an export, including interrupted writes. It leaves the viewed Scene and active Combat unchanged. These writes are separate. A partial result or lost confirmation can leave some documents or participants in Foundry. Inspect Journals, Scenes and Encounters before continuing. The connector never retries, rolls back or removes documents automatically. An identical encounter proposal conflicts if any member of the original set remains, even after a rename or move. Give a deliberately different encounter a distinct name.

The module uses [Actor.getTokenDocument](https://foundryvtt.com/api/v14/classes/foundry.documents.Actor.html#gettokendocument) to prepare placements and [Scene.createEmbeddedDocuments](https://foundryvtt.com/api/v14/classes/foundry.documents.Scene.html#createembeddeddocuments) only after a separate approval. Verify PF2e data preparation in a disposable v14 world before relying on these options.


## Protocol

- GM and player browsers use `POST /v1/ticket` with a bearer header and the configured Foundry Origin. The body includes integer `protocol: 1` with the world, role and user. The client verifies the returned protocol before opening its socket. An opaque one-use ticket expires after 15 seconds. The first frame on `/v1/module` consumes it, keeping credentials out of URLs.
- The GM’s authenticated socket sends the active roster, with each player's Foundry name, default character token and a user-specific SHA-256 verifier of `cn-v1:<world>:<userId>:<playerKey>`. Only the verifier is stored on the user's Foundry flag. The public relay URL is a world setting. A copied verifier cannot serve as a bearer token. The authenticated GM connection mirrors server-side registrations automatically.
- A PWQ browser can also read the player’s live world library when its exact HTTPS origin appears in `pwq_origins`. Forward WebSocket upgrades to `/v2/browser-library`. In the module, approve the player setup and opt into **Allow desktop library**. Only the current player registration can be used. A desktop reader and a browser reader cannot use that registration simultaneously.
- The reader sends `{world, token}` in the first text frame within five seconds. Check for `ready: true` and `protocol: 2` before requesting `{"op":"list"}`, then `{"op":"read","uuid":"Actor.robin"}` for a listed UUID. One request may be outstanding. Discard the directory and open document on invalidation or disconnection. The default directory includes world journals, actors and items. The browser endpoint excludes publication, GM credentials, scenes, raw assets and offline snapshots. The Foundry tab rechecks each document before sharing it.
- If the player library advertises `directory: 1`, request `{"op":"list","cursor":1}` for inert formatting and a `packs` catalogue of currently permitted journal, item and actor compendiums. Request `{"op":"pack","pack":"atlas.books"}` with a listed ID. Replace the current page with the returned `docs` and use `read` only for one of those UUIDs. Continue a truncated pack with its `next` token as `cursor`. Large books return `page`, `pageName` and `pageCount`. Turn pages by repeating the document read with a one-based `page` number. Return to the world directory with `list`. A grant or revision change invalidates the selection. Relays without the directory capability support the original plain world listing.
- The GM-only `/v2/browser-choices` socket accepts `{world, token}` within five seconds and sends `{"op":"ready"}`. Request one `{"op":"list"}` within 15 seconds. The response contains `op: choices`, up to 2,048 identified world and actor item labels of 80 characters or less in `choices` and a `truncated` flag. Each entry has only `name` and `pf2eKind`. It gives no access to documents, compendiums, statistics or publication. Discard suggestions immediately on invalidation, revocation or close. Close after use to free the GM reader. The socket expires after one minute.
- `GET /compatibility.json` returns `relay`, `connector` and `features`. A shared listener or one without a compatible active PF2e GM reports `connector: null` and an empty list. The authenticated wizard `ready` frame gives the world-specific result. Check for `export_folders`, `encounter_set`, `strike_range` and `wizard_grant` as needed. A version alone cannot establish access. CI images identify the tested commit as `git-<sha>`, including when promoted to a release tag. Unstamped relay builds report `dev`.
- The GM wizard accepts a first frame of `{world, nonce, expires, digest, proof}` or the legacy `{world, token}` within five seconds. For a signed proposal use the exact UTF-8 wire message returned by PWQ Server. The digest is its lowercase SHA-256 hex value. The proof is the lowercase HMAC-SHA256 hex value over `pwq-wizard-v1:{world}:{expires}:{nonce}:{digest}` using the 64 ASCII characters of the signing key. The nonce is 32 random lowercase hex digits. The expiry is a Unix time in seconds, at most 60 seconds ahead. The relay spends a nonce at admission and checks the deadline again at dispatch. Spent nonces stay in memory through GM reconnects. Run one relay process per world. Restarting it clears that cache, so keep grants short-lived and always review the exact creation.
- After the wizard `ready` frame, submit one `{"op":"wizard","draft":…}` proposal within 15 seconds and before any signed grant expires. The relay and Foundry each validate the closed PF2e schema. The response contains only `op: result` and `status` (`created`, `reused`, `rejected`, `conflict`, `partial` or `failed`). The `created` receipt covers the reviewed documents. A `reused` receipt means the GM chose an existing item without making a write. Optional token and combatant placement runs independently in Foundry. The connection then closes. There is no library read, document update, snapshot or automatic retry.
- Browser event viewers are disabled by default. To enable them, add `pwq_origins: ["https://quill.example.org"]` to the relay YAML and restart. List each trusted PWQ site origin exactly, without path, wildcard or trailing slash. Only use a site you trust with the recorder token. Forward WebSocket upgrades to `/v1/browser-events` with the original Origin header intact. This route is independent of the Foundry publishing and desktop endpoints.
- The viewer sends a first text frame containing only `world` and `token` within five seconds. The relay verifies the registration and publisher and acknowledges with `{"ready":true,"protocol":1}`. It then streams public events, including dice details where available. Disconnect the desktop recorder before connecting in the browser since these share one subscription per registration. Keep tokens out of URLs, logs and proxy headers.
- The desktop opens `wss://<relay>/v1/events` with `Authorization: Bearer <desktopKey>` and `X-Call-Notes-Protocol: 1` during the upgrade. Preserve the custom header in both directions. The client checks the echoed version before accepting data. Use a separate player token for every campaign. The relay matches the token against active world and user registrations. Unknown or ambiguous matches receive HTTP 403 and duplicate subscriptions receive 409. A registered player whose browser module is disconnected receives 502. If no GM is online the relay returns 503. The relay routes only the corresponding browser’s stream. Player publishers cannot broadcast to the table. The relay validates the narrow schema and never forwards a raw ChatMessage. A compromised publisher could fabricate messages in its own feed.
- A relay advertising `gmEvents: 1` accepts a separate `recorder` registration on the authenticated active GM socket. It uses the GM desktop verifier described below. Event and library grants are independent. The GM relay secret is never a desktop credential.
- When the relay advertises `rolls: 1`, the browser can supply a single public `d20` face from 1 through 20 alongside `total`. The relay forwards that optional field only to desktops requesting `X-PWQ-Rolls: 1`. Older clients still receive a plain description and total.
- For additive results, `X-PWQ-Dice: 1` alongside `X-PWQ-Rolls: 1` enables `dice: 1` in this recorder’s listening message. The optional event object `dice` requires `total`. Its `faces` array holds 2–16 [public results](https://foundryvtt.com/api/v14/interfaces/foundry.dice.DiceTermResult.html) in order. Each contains `sides` (2–20), `value` (1 through sides) and `state` (`kept`, `dropped` or `rerolled`). Only kept results contribute to the sum. An optional `keep` value (`highest` or `lowest`) requires a matching single kept d20 and a dropped d20. The connector checks evaluated [roll terms](https://foundryvtt.com/api/v14/classes/foundry.dice.Roll.html) locally. Unnegotiated receivers get no `dice` field.
- For optional die colours, a desktop also sends `X-PWQ-Die-Style: 1` with `X-PWQ-Rolls: 1`. The relay advertises `dieStyle: 1` in that recorder’s listening notification. Only a public event with `d20` can include a `dieStyle` object containing `body` and optionally `label` and `edge`, each an integer from 0 to 16777215 (packed RGB). The relay strips this object for older desktops.
- The desktop receives text frames like the following.

  ```json
  {"id":"6VbcMqp1WdMr4kQ1","kind":"hero_point","user":"Alex","token":"Mara","text":"Reroll with Hero Point · 12 + 5 = 17","total":17,"d20":12}
  ```

### Library protocol 2

The browser still authenticates with a one-use ticket. A compatible relay advertises `library: 2` in the ready frame. Only an opted-in browser replies with library enrollment. The GM supplies a scoped SHA-256 verifier of `pwq-library-v2:<world>:<userId>:<desktopKey>`. Only this verifier is saved for the additional key in GM client settings. The roster, user flags and public feed never contain it.

The desktop opens `wss://<relay>/v2/library` with `Authorization: Bearer <desktopKey>` and `X-Call-Notes-Protocol: 2`. Require the echoed version and omit Origin. Each browser accepts one library reader alongside its existing event connection. Requests can only reach that user’s enrolled tab. Each reconnect gets a new session identifier.

| Request | Result |
| --- | --- |
| `list` | World, user, GM status, visible document metadata, truncation flag and GM-only audience choices |
| `read` with a document UUID | Fresh permission check and a plain-text document with permitted links |
| `publish` with name, text, audience, UUID and revision | GM review followed by `published` with the page UUID and revision. Use empty UUID and revision for creation. |
| `invalidate` from the browser | Request a full list unless the paired browser indicates an available delta. |
| `sync` with `since` | Consecutive changes or a replacement list when the sequence no longer matches. |
| `pack` with ID and optional revision | Visible metadata for one pack, or confirmation that a previously checked index is unchanged. |
| `snapshot` with a world document UUID | A fresh read, a filtered copy on an opted-in relay and an expiry timestamp. |
| `autosync` with up to 32 visible pack IDs | When a sequenced live list advertises `autoSync: true`, return a `plan` with cached revisions, expiry times, reserved slots and limits. Drop deselected pack copies. |
| `pack` with ID and `snapshot: true` | Check one selected pack and return its index and cached revisions for background copying. |
| `snapshot` with UUID and revision | Require matching directory metadata and a fresh authorised read before saving a world or selected pack document. |

A live GM desktop reader may add `X-PWQ-PF2e-Kinds: 1` to a sync1 connection. The relay requests `pf2eKinds: 1` for world lists, deltas and opened pack lists. Identified PF2e items may have `pf2eKind` set to `actions`, `passives`, `effects`, `attacks` or `items`. Treat these as authoring suggestions only. A matching name cannot identify a document. Legacy readers, players, detail reads, offline snapshots and other systems omit these fields.

The desktop requests `X-PWQ-Library: sync1` for these extensions. The relay adds `sync: 1` to browser requests. A list containing `seq` and `packs` indicates support for incremental updates and pack reads. Unnegotiated connections retain the older full list behaviour. The separate offline connection adds `X-PWQ-Offline: 1` and allows only `list`, `read` and `clear`.

Send one operation at a time. Requests are limited to 256 KiB and responses to 4 MiB. Lists contain at most 10,000 documents. The relay validates message shapes, rejects ambiguous credentials and refuses publication on a player connection. Only the paired GM browser can issue a write to Foundry. The relay and any TLS-terminating proxy can see documents in transit.

## Checks

From the source checkout, install the relay dependencies in `.venv` and make Node 22+ and OpenSSL available. Run the same source checks as CI.

```sh
node --test tests/*.test.mjs
.venv/bin/python relay/test_server.py
.venv/bin/python -m unittest discover -s tests -p 'test_*.py'
```

The tests use synthetic Foundry documents, temporary TLS certificates and loopback sockets. The integration suite routes real JavaScript library frames through the Python relay and verifies formatted content, permission changes and multi-frame responses.

Run `sh tests/relay-image.sh` from the source checkout for the same Docker image tests used in CI. For Podman set `CONTAINER_ENGINE=podman`. The test defaults to the host architecture. Passing `amd64` or `arm64` explicitly requires a matching host or emulation. After building the image above, run `sh tests/container.sh` to exercise Caddy TLS termination and authenticated WebSocket delivery using Podman and a simulated Foundry endpoint. From the source repository run `python3 package.py` to create both archives. Packaging uses explicit source lists and excludes local secrets.

Before deployment exercise a real v14 table with separate browser profiles. Reload both accounts in each login order. Check that the GM sends the roster automatically, the player waits for the recorder and the desktop receives nothing before **Connect Foundry**. Confirm public chat, a normal roll and a Hero Point reroll arrive once. Check that a whisper, a blind result and a hidden NPC roll never arrive. Disconnect the GM, rotate a player's token and check that the previous credential is refused.

The Foundry tab remembers up to 4,096 recently sent public chat or roll IDs for one world, account and role. Duplicate hooks during a reconnect cannot replay those events. Forgetting the registration clears the window. A browser reload also clears it. There is no recording buffer or replay.

Use `node tests/bench-session.mjs` for four accelerated hours with synthetic rolls, private exclusions, duplicate hooks, journal removals and reconnects. It tests connector projections with simulated receive times. Verify audio clock alignment separately on the recording client. Use `node tests/bench-books.mjs` for first-page rendering of two synthetic 300-page books. The template fixture measures connector work and bytes. Real DOM parsing still needs a Foundry test. Both checks run in the release gate without wall-time thresholds.

A live compendium reader reuses revision hashes for identical visible rows on its most recent index page. Each refresh still checks the current role, visibility, index and ordering. Unchanged rows need no additional digest when one item changes. The pack benchmark also measures five single-item refreshes.

Run `node tests/bench-packs.mjs` to measure a synthetic 10,000-entry index, ten cache validations and 100 document selections including twenty denials. It also reopens the reader and checks an idle interval. Compare CPU time, index requests, document loads, outgoing bytes and unexpected socket closures on the same runtime. The idle count covers Node timer callbacks started during reopening. Measure browser energy use, system wakeups and actual network reconnects separately in a test world.

Also exercise a player and a GM library connection independently with recording stopped. Use a synthetic world to verify page grants, temporarily revealed pages, secret sections, unidentified inventory, visible map pins and removal of access while a page is open. Reject a handout, approve a second and check ownership in both tabs. Edit it in Foundry during a third review to verify conflict handling. Confirm that an unrelated page cannot be overwritten.

See [Disposable Foundry v14 acceptance](tests/acceptance/README.md) for the offline checks, isolated GM and player verification and opt-in NPC export checks with zero, one or ten strikes.

Run `python3 tests/bench-relay.py` for the CI soak or add `--players 4 --cycles 30 --rounds 500` for 120,000 events. Two ephemeral loopback worlds use matching player IDs and separate rotating grants. The benchmark checks event isolation, chunked library replies, invalidation ordering, roster revocation, socket shutdown and refusal of retired credentials. Only the disposable configuration raises handshake limits. A synthetic HTTP responder stands in for Foundry. The separate HTTPS suite covers TLS.

Batch timings include all players and every tenth batch also reads the private directories. Python allocation counts include clients, relay and the last minute of authentication history. Peak RSS is for the combined process. Compare like runtimes and sample sizes. CI fails on incorrect routing or lifecycle behaviour, with no machine-specific time or memory thresholds.

### Game content and artwork

A new wizard creation can carry reviewed publication and licence notices. Check the attribution in the approval prompt. Source credits are saved in connector flags and rendered in NPC GM notes, item descriptions or the encounter journal. Reusing an existing item leaves it unchanged. If either endpoint rejects the payload, upgrade both before trying again. Never remove notices to fit the size limit.

For policy catalogues both peers must advertise `wizard_notices`. The relay and module check every referenced SHA-256 against the exact UTF-8 declaration and reject missing or surplus declarations. A single reviewed creation can carry up to 192 KiB including the required credits, with at most 128 KiB per declaration. Ordinary proposals retain their 32 KiB limit. Duplicate notices appear once. These checks preserve operator decisions and cannot establish ownership or permission.

Pack portraits and tokens are referenced inside Foundry only. Scene previews skip non-world backgrounds, foregrounds, tiles and token textures. Operators and GMs remain responsible for checking the rights to artwork copied into world folders.

### Campaign Wizard sources

As the active GM of a PF2e world, open **Configure Settings → PW: Quill (Connector) → Configure Compendiums**.
Choose the Actor and Item packs you can share, then **Save**. **Select all** and
**Deselect all** affect the listed compendiums only. **World actors**, **World items**
and **Share public descriptions** are independent. All sources start unchecked.
The setting follows your Foundry user in this world across logins. Newly installed
packs stay unselected.

With **Share public descriptions** enabled, previews keep visible captions
such as **8 HP** on nested damage expressions and inline rolls. Roll commands
and hidden checks stay in Foundry. Select the template again to refresh an
older preview. This leaves any saved campaign copy untouched.

The paired PWQ campaign owner can search these sources while the GM is
connected. Opening the catalogue requires no additional prompt, pairing code or
timed unlock. The connector keeps search results in memory, rechecks permissions
and loads individual documents on selection. Saving changed settings or losing GM
access invalidates existing searches. Reopen the catalogue to use the new list.
Previously saved campaign creations remain available. Creating a document in
Foundry still requires the GM to review the specific proposal.

If a monster disappeared from search after a preview with an older connector,
reload the active GM's Foundry tab after updating the module. Reopen the
catalogue in Campaign Wizard and search again. This rebuilds the in-memory
index without changing the saved source selection.

Proxy WebSocket upgrades for `/v2/browser-catalogue` with the existing exact
PWQ origin allowlist and per-world wizard signing key. This channel does not
use player credentials, offline snapshots or publication permission.

### Mounted world credentials

Set `PWQ_CONFIG_FILE` to override the relay's YAML path. Each world accepts
`gm_secret_file` and `wizard_secret_file` relative to that file or absolute.
For a world named `game`, environment overrides are `PWQ_RELAY_GM_SECRET_game`
and `PWQ_RELAY_WIZARD_SECRET_game`, each with an optional `_FILE` suffix.
Use the exact world ID. Prefer YAML file references for IDs that are awkward
in a shell. A mounted file takes priority over inline settings. Only a missing
file with a configured inline value falls back. Existing validation still
requires distinct keys. Restart the relay after changing credentials.

Run `python relay/server.py config.yaml --check-config` to validate locally or
`--print-config` for counts without paths, world names or credentials.

A separate [link syntax service](link-check/README.md) can check text on request through the PWQ Server plugin registry.
