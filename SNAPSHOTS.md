# Read selected Foundry pages while the table is offline

The optional snapshot store keeps pages on **your relay**. The desktop still needs HTTPS access to the relay. Foundry and its paired browser can be offline. Ordinary library connections always require a live browser.

## Enable storage

Leave the `snapshots` section out of `config.yaml` to disable storage. Before enabling it, agree with the table on which material may be retained and for how long. Use a trusted host with an encrypted local disk. The SQLite file contains readable text and scoped registration verifiers. Exclude the directory from web serving, shared folders, backups and source control. Never mount Foundry data into the relay.

1. Follow [relay setup](README.md#configure-the-relay) and update the relay, connector and desktop together. Keep the existing private configuration mount read-only.
2. From `relay/`, create a dedicated directory with `mkdir -m 700 snapshots` as the service user. Use the [Compose user mapping](README.md#run-with-compose-and-existing-caddy) for that account. The relay creates a mode-0600 file inside it.
3. Add this top-level section to the private YAML. With native Python, substitute the absolute path on the host. Choose a lifetime from 1 to 604800 seconds. The default is one day.

   ```yaml
   snapshots:
     path: /snapshots/library.sqlite3
     ttl_seconds: 86400
     max_pages: 128
     max_bytes: 8388608
   ```

4. Restart the native service or run one of these commands in `relay/`. Use the same pair of files for subsequent Compose operations. The extra mount is writable. The rest of the container filesystem stays read-only.

   ```sh
   podman compose -f compose.yaml -f compose.snapshots.yaml up -d
   docker compose -f compose.yaml -f compose.snapshots.yaml up -d
   ```

Run one relay process per database. Preserve the `X-PWQ-Library` and `X-PWQ-Offline` headers through the WebSocket proxy alongside the [existing protocol headers](README.md#https-and-websockets).

## Save and read

Enable desktop library access for your own Foundry account. For a single world journal page, actor or item, open it and choose **Save offline → Confirm**. The original v0.2.6 supports manual saves only. Omit `max_pages` and `max_bytes` on that version.

For automatic updates, use matching builds of the desktop, relay and connector with sync support.

1. Choose **Foundry → Connect**. Verify the world, account and role, then choose **Sync offline → Confirm**. PWQ remembers this choice for the paired account and campaign on this device.
2. Leave the paired browser and live desktop library connected. PWQ checks saved revisions and expiry times, then requests missing, changed or expiring documents one at a time. The browser rechecks access for each save. Interactive requests take priority.
3. To include a pack, open it under **Compendiums** and choose **Sync this pack offline**. Select up to 32 packs. **Stop syncing this pack** removes its copies when the relay receives the next plan.
4. Check the progress count. **Partial sync** can indicate a storage limit, truncated directory or failed read. On desktop, select the progress count to see the copy limit, stale or expiring count, failures and earliest expiry. Check permissions and quotas, then choose **Resync** or **Refresh**. New copies use available space in order of journal pages, actor summaries, world items, selected packs and embedded inventory. Existing copies retain their slots.

Each save starts a new lifetime. Offline reads never extend it. **Stop sync** stops scheduling new saves on this device. To erase copies, stop syncing on all desktops for this account and follow the clearing instructions below.

Disconnect the live library and choose **Open offline copies** with the same campaign token. Only the saved pages for that world and account appear. Saved pack documents appear under **Compendiums**. You cannot publish or follow links. The relay keeps visible text, inert formatting and public item details. It omits secret sections, audience controls, link targets, scenes, pins and event history. No process reads Foundry's data directory.

Each copy may occupy up to 512 KiB. Each user in one world defaults to 128 copies totalling 8 MiB. Optionally set `max_pages` from 1 to 1024 and `max_bytes` from 1 to 33554432 (32 MiB). Lowering a limit can remove older copies on restart. The relay allows up to 4096 copies and 128 MiB of page data across worlds. Leave additional disk space for SQLite. At capacity, clear copies or wait for expiry.

## Expiry and revocation

The offline connection closes when the earliest copy expires. Reconnect for any remaining copies. The relay rejects expired copies immediately and prunes them on startup, on save and once a minute. A checksum keyed by the world secret detects damage and prevents reusing a file with a different issuer. It does not encrypt the content.

A browser transport disconnect or a relay restart preserves saved copies. A player disappearing from a live GM roster counts as logout and clears that player's copies. The relay also clears copies on observed registration changes, explicit library revocation and full browser invalidation. For incremental edits it closes offline readers and suspends access until the checked update arrives. It drops changed and removed copies while keeping unrelated ones. An interrupted check discards suspended copies. It rejects ambiguous tokens.

**A disconnected relay cannot see permission changes.** A change made with the paired browser or library closed may go unnoticed until the next live check. Anyone with the matching token may still read saved material until revocation or expiry. Choose a short lifetime. Clear the copies before revoking access when possible. Disabling storage alone leaves the file on disk.

To remove all copies for your own account, choose **Clear offline copies → Confirm** in the offline library. To revoke copies as the operator, stop the relay and run the following in `relay/` as its service user, replacing the synthetic world and user IDs. Restart the service afterwards.

```sh
../.venv/bin/python server.py config.yaml --clear-snapshots example-world example-user
```

For Compose, use a one-off container while the service is stopped. Substitute `docker compose` if appropriate.

```sh
podman compose -f compose.yaml -f compose.snapshots.yaml run --rm --no-deps call-notes-relay \
  /config/config.yaml --clear-snapshots example-world example-user
```

For permanent removal, also revoke the live registration to prevent new saves. If retiring the store, stop the relay, remove the dedicated private snapshot directory and omit both the YAML section and the Compose override.

## Compare saved copies without exposing documents

An operator can compare two local inventories for one world and account. From `relay/` as the service user, run the following with your own IDs. Store each result privately, outside the web root and source tree.

```sh
umask 077
../.venv/bin/python server.py config.yaml --snapshot-manifest example-world example-user > before.json
# After a live sync:
../.venv/bin/python server.py config.yaml --snapshot-manifest example-world example-user > after.json
diff -u before.json after.json
```

Compare successful runs only. A busy store or invalid signature can prevent a read. The command opens the existing snapshot database read-only and exits. It never mounts a Foundry directory, requests new copies, contacts a browser, refreshes expiry or changes permissions.

Each key under `copies` is a keyed fingerprint of a document within one registration. Each value is a keyed fingerprint of the saved projection, including its revision. Both use HMAC-SHA-256. A renewal of unchanged content produces the same pair. A different value indicates a change. Token rotation also changes the keys. The inventory excludes expired, suspended and unchecked copies. A missing entry alone cannot tell you whether a source was deleted, revoked or simply expired.

The inventory reports only what is available on this relay. It cannot prove that a disconnected Foundry world has stayed unchanged or grant anyone access. Treat the counts and change history as private metadata and discard them after comparison.
