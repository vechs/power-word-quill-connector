import strikes from "./scenario.mjs";
import { eligible, seed, check, checkExport } from "./fixture.mjs";

Hooks.once("ready", async () => {
  if (!eligible()) return;
  try {
    const { Library, WizardReview } = await import("../power-word-quill-connector/library.mjs");
    if (strikes !== null) {
      if (game.user !== game.users.activeGM || game.actors.size) return;
      const passed = await checkExport(WizardReview, strikes, () => foundry.applications.api.DialogV2.prompt({
        window:{title:"Review disposable NPC export?"}, rejectClose:false,
        content:'<p>Test one private NPC with ' + strikes + ' strikes in the empty test world. ' +
          'Approval in the next dialog may create the PWQ Exports folder and NPC.</p>' +
          '<label>Type pwq-v14-fixture <input type="text" name="approval" autocomplete="off"></label>',
        ok:{label:"Review NPC", callback:(_event, button) => button.form.elements.approval.value}
      }));
      if (passed) ui.notifications.info("PWQ fixture verified " + strikes + " strikes.", {permanent:true});
      return;
    }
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
