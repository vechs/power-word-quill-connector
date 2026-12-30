# Owlbear Rodeo character selection

This optional extension runs inside Owlbear Rodeo. It lets a GM follow or preview the visible character labels they selected and copy them into the read-only Owlbear preview in Power Word Quill. It has no connection to PWQ Server, the Foundry module or the relay. The extension makes no scene edits and subscribes to changes only while following a selection. PWQ does not embed Owlbear.

## Build and install

Use Node 24 and npm in this directory.

```sh
npm ci --ignore-scripts
npm test
```

The tests build the static site into `dist/` and exercise the bundled SDK with a simulated room. Use `npm run build` to build it again. Only the files under `dist/` belong on a web server. No Node process, credentials or separate service are required at runtime.

1. Serve those files at the root of a dedicated HTTPS origin. The manifest uses root-relative paths. Serve `index.html` at `/`, `panel.js` as JavaScript and `manifest.json` as JSON. Allow the Owlbear room to open the popover on this origin. Keep PWQ's own framing policy unchanged.
2. Use the Owlbear extension installer to add your manifest URL, for example `https://owlbear-tools.example.org/manifest.json`. Enable the extension in your room.
3. In PWQ, select **Owlbear Rodeo** as the campaign VTT. Use a PWQ build that supports selection format v1.

## Preview and copy

As GM, select 1–100 tokens in a ready scene. Open **PWQ · Character selection** and choose **Preview selection**. Review the exact JSON, including possible spoilers. Choose **Copy JSON** and paste it in PWQ. If clipboard writing is blocked, select the text in the preview and use the browser's copy command. Use **Clear** to remove the preview. Anything already copied can remain in your device's clipboard history.

Only unattached, visible character images with plain label text are eligible. Hidden items, attachments, notes, rich text, blank labels, control characters and labels over 100 characters are skipped. A token's private asset name, notes, image, metadata, IDs and position are never exported. Duplicate labels are preserved in selection order. Visibility refers to the token's visible flag. The extension cannot determine which players have explored a fog-covered area.

```json
{"provider":"owlbear","version":1,"labels":["Mara","Reef stalker","Reef stalker"]}
```

Choose **Follow selection** for a live local preview while the popover is visible. Updates invalidate the old selection immediately. After 200 ms of quiet, the extension checks the current GM role and reads the selected tokens again. Changes never write the clipboard. Switching scenes, leaving the popover, losing GM access or choosing **Copy JSON** stops the subscription. The PWQ campaign receives only the selection you explicitly copy and paste.

Selection, scene or role changes can clear the preview. Automatic copying rechecks access and rereads the labels. Refresh the preview after a change. The copied text is a snapshot that anyone can edit. It proves no identity or permission and cannot grant access to a campaign.

## SDK and notices

This integration uses the official [Owlbear Rodeo SDK](https://github.com/owlbear-rodeo/sdk) 3.1.0 under the MIT license, copyright Owlbear Rodeo. The [manifest](https://docs.owlbear.rodeo/extensions/reference/manifest/) uses version 1. The popover requests only clipboard writing. The SDK and dependencies are bundled locally. The build derives the [third-party notices](build.mjs) from the actual bundle inputs and ships them at `/notices.txt`, linked from **Licenses**. Keep this file alongside the script when hosting the extension.
