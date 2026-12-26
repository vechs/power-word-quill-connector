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
   ```

4. Restart the native service or run one of these commands in `relay/`. Use the same pair of files for subsequent Compose operations. The extra mount is writable. The rest of the container filesystem stays read-only.

   ```sh
   podman compose -f compose.yaml -f compose.snapshots.yaml up -d
   docker compose -f compose.yaml -f compose.snapshots.yaml up -d
   ```

Run one relay process per database. Preserve the `X-PWQ-Library` and `X-PWQ-Offline` headers through the WebSocket proxy alongside the [existing protocol headers](README.md#https-and-websockets).

## Save and read

Enable desktop library access for your own Foundry account. Open a live journal page, actor or item and choose **Save offline → Confirm**. The paired browser checks the document again for every save. Saving a new copy replaces the previous one and starts a new lifetime. Offline reads never extend it.

Disconnect the live library and choose **Open offline copies** with the same campaign token. Only the saved pages for that world and account appear. You cannot publish or follow links. The relay keeps visible text, inert formatting and public item details. It omits secret sections, audience controls, link targets, scenes, pins, packs and event history. No process reads Foundry's data directory.

Each copy may occupy up to 512 KiB. A user in one world may save 128 copies totalling 8 MiB. The relay allows up to 4096 copies and 128 MiB of page data across worlds. Leave additional disk space for SQLite. At capacity, clear copies or wait for expiry.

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
