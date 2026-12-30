import { eligible, seed, check } from "./fixture.mjs";

Hooks.once("ready", async () => {
  if (!eligible()) return;
  try {
    const { Library } = await import("../power-word-quill-connector/library.mjs");
    if (!game.journal.size) {
      if (!await seed(() => foundry.applications.api.DialogV2.prompt({
        window:{ title:"Seed disposable PWQ fixture?" }, rejectClose:false,
        content:'<p>Create one synthetic five-page journal in this empty world. Close to cancel.</p>' +
          '<label>Type pwq-v14-fixture <input type="text" name="approval" autocomplete="off"></label>',
        ok:{ label:"Create fixture", callback:(_event, button) => button.form.elements.approval.value }
      }))) return;
    }
    const pages = await check(Library);
    ui.notifications.info("PWQ fixture passed. Verified " + pages + " pages.", {permanent:true});
  } catch {
    ui.notifications.error("PWQ fixture failed. Inspect the disposable world before starting over.", {permanent:true});
  }
});
