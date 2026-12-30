import OBR from "@owlbear-rodeo/sdk";
import { reviewer } from "./selection.mjs";

const query = id => document.getElementById(id);
const status = query("status"), preview = query("preview"), follow = query("follow");
const copy = query("copy"), payload = query("payload"), controls = query("controls");
function show(data, message) {
  payload.value = data;
  controls.hidden = !data;
  status.textContent = message;
}
const actions = reviewer(OBR, show, data => navigator.clipboard.writeText(data));
let unsubscribe, timer, generation = 0;
function stop() {
  generation++;
  clearTimeout(timer);
  unsubscribe?.();
  unsubscribe = undefined;
  follow.textContent = "Follow selection";
  follow.setAttribute("aria-pressed", "false");
}
function reset() {
  stop();
  actions.clear("Select visible character tokens in this scene.");
}
// Never retain the SDK scene event. Re-read the selection through the same
// role, visibility and identity checks as a manual preview after a burst.
function invalidate() {
  if (!unsubscribe) return;
  actions.clear("Checking selection…");
  clearTimeout(timer);
  const epoch = ++generation;
  timer = setTimeout(() => {
    if (generation === epoch && unsubscribe && !document.hidden) actions.review();
  }, 200);
}
if (OBR.isAvailable) OBR.onReady(async () => {
  let epoch = 0;
  function changed({ role }) {
    epoch++;
    preview.hidden = follow.hidden = role !== "GM";
    if (preview.hidden) {
      stop();
      actions.clear("Only a GM can preview a selection.");
    } else if (unsubscribe) invalidate();
    else reset();
  }
  OBR.player.onChange(changed);
  OBR.scene.onReadyChange(reset);
  window.addEventListener("pagehide", reset);
  document.addEventListener("visibilitychange", reset);
  try {
    const role = await OBR.player.getRole();
    if (!epoch) changed({ role });
  } catch {
    if (!epoch) actions.clear("Open this tool as GM in Owlbear Rodeo.");
  }
});
follow.addEventListener("click", async () => {
  if (unsubscribe) return reset();
  if (follow.hidden || document.hidden) return;
  const epoch = ++generation;
  try {
    if (await OBR.player.getRole() !== "GM" || !await OBR.scene.isReady() ||
        epoch !== generation || document.hidden) return;
    unsubscribe = OBR.scene.items.onChange(invalidate);
    follow.textContent = "Stop following";
    follow.setAttribute("aria-pressed", "true");
    await actions.review();
  } catch {
    if (epoch === generation) reset();
  }
});
preview.addEventListener("click", () => {stop(); return actions.review();});
copy.addEventListener("click", () => {stop(); return actions.review(true);});
query("clear").addEventListener("click", reset);
