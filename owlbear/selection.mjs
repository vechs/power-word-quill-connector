// Keep the SDK and all item data at the edge. This is a one-shot export,
// never a scene subscription. A token's asset name is not its public label.
export function project(ids, items) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
      new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !id)) return null;
  const labels = new Map();
  for (const item of items) {
    if (!ids.includes(item?.id) || item.type !== "IMAGE" ||
        item.layer !== "CHARACTER" || item.visible !== true ||
        item.attachedTo != null || item.textItemType !== "LABEL" ||
        item.text?.type !== "PLAIN") continue;
    const text = item.text.plainText;
    if (typeof text !== "string" || text.length > 200 || /\p{Cc}/u.test(text)) continue;
    const label = text.trim();
    if (!label || [...label].length > 100) continue;
    if (labels.has(item.id)) return null;
    labels.set(item.id, label);
  }
  if (!labels.size) return null;
  return JSON.stringify({
    provider: "owlbear", version: 1,
    labels: ids.filter(id => labels.has(id)).map(id => labels.get(id)),
  });
}

export async function readSelection(obr, current) {
  const permitted = async () => current() && await obr.player.getRole() === "GM" &&
    current() && await obr.scene.isReady() && current();
  if (!await permitted()) return null;
  const ids = await obr.player.getSelection();
  if (!current() || !Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
      ids.some(id => typeof id !== "string" || !id)) return null;
  const items = await obr.scene.items.getItems(ids);
  if (!await permitted()) return null;
  const selected = await obr.player.getSelection();
  if (!current() || selected?.length !== ids.length ||
      !ids.every((id, i) => id === selected[i])) return null;
  return project(ids, items);
}

// A change or closed popover invalidates every pending operation. Even for
// manual copy, readers see only the exact JSON approved on the last preview.
export function reviewer(obr, view, write) {
  let generation = 0;
  let preview = null;
  function clear(message) {
    generation++;
    preview = null;
    view("", message);
  }
  async function review(copy = false) {
    if (copy && !preview) return;
    const previous = preview;
    clear("Checking the selection…");
    const id = generation;
    const current = () => generation === id;
    let data;
    try {
      data = await readSelection(obr, current);
    } catch {
      if (current()) clear("Could not check the scene. Try again.");
      return;
    }
    if (!current()) return;
    if (!data || (copy && previous !== data)) {
      clear(copy ? "Selection changed. Preview again." :
        "Select up to 100 visible character tokens with plain labels as GM.");
      return;
    }
    preview = data;
    if (!copy) {
      view(data, "Review the labels below. Only this JSON will be copied.");
      return;
    }
    try {
      await write(data);
      if (current()) clear("Copied. Paste into your campaign’s Owlbear preview in PWQ.");
    } catch {
      if (current()) view(data, "Automatic copy unavailable. Select the JSON and copy it manually.");
    }
  }
  return { clear, review };
}
