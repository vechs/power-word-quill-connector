import OBR from "@owlbear-rodeo/sdk";
import { reviewer } from "./selection.mjs";

const query = id => document.getElementById(id);
const status = query("status"), preview = query("preview");
const copy = query("copy"), payload = query("payload"), controls = query("controls");
function show(data, message) {
  payload.value = data;
  controls.hidden = !data;
  status.textContent = message;
}
const actions = reviewer(OBR, show, data => navigator.clipboard.writeText(data));
function reset() {
  actions.clear("Select visible character tokens in this scene.");
}
if (OBR.isAvailable) OBR.onReady(async () => {
  let epoch = 0;
  function changed({ role }) {
    epoch++;
    preview.hidden = role !== "GM";
    if (preview.hidden) actions.clear("Only a GM can preview a selection.");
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
preview.addEventListener("click", () => actions.review());
copy.addEventListener("click", () => actions.review(true));
query("clear").addEventListener("click", reset);
