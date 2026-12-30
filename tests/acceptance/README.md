# Disposable Foundry v14 acceptance

Run `node --test tests/acceptance.test.mjs` from the checkout to exercise the setup guards, cancellation, duplicate names, inherited permissions, an image page, hidden page, secret block and role-specific reads against the production library. No licensed software or network access is needed for this step. The Node document and DOM fixtures cannot validate a specific Foundry or PF2e release.

## Optional operator check

Use a licensed, isolated localhost installation. Never point the fixture at a real campaign, a shared data directory or a running service. The setup script only stages files. It does not start a process, install PF2e, activate a licence, configure a relay or connect to a world.

1. Run `python3 tests/acceptance/prepare.py`. Use the **new** directory it prints as Foundry's user data root for a separate v14 test instance. Keep the server isolated from incoming network traffic. Open it on `127.0.0.1` or `localhost`.
2. Install a compatible PF2e release and create a blank world with ID `pwq-v14-fixture`. Use exactly two users, a full GM named **PWQ Guide** and an ordinary player named **PWQ Reader**. Leave all world collections empty. Keep connector credentials blank.
3. As the GM, enable the connector and **PWQ disposable acceptance fixture**. Reload. The GM can close to cancel or type the exact world ID to create one synthetic journal. The fixture checks the empty collections again after confirmation. It never edits or deletes documents. A failure after creation requires inspection before using a fresh root.
4. Expect a notification confirming **5 pages**. Keep the GM active and open the reader in a separate browser profile. Expect **4 pages**. Reload each client to rerun the checks. The read-back uses the real connector list and read handlers against an in-memory sink. It checks the ordered pages, two different Log IDs, media placeholder, hidden page exclusion and secret filtering. No relay or PWQ login is used.
5. Record the Foundry build, PF2e version, connector commit and per-role pass counts. For optional module compatibility, repeat in another fresh root with the desired Enhanced Journal version enabled, keeping the fixture journal native. This does not certify custom sheet fields. Stop the isolated test instance before disposing of that root.

The fixture uses Foundry's [DialogV2 prompt](https://foundryvtt.com/api/v14/classes/foundry.applications.api.DialogV2.html#prompt) and [JournalEntry creation](https://foundryvtt.com/api/v14/classes/foundry.documents.JournalEntry.html#create). Both the fixture and its manifest stay outside the release archives.
