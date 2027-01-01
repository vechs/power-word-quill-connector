// Folder identity belongs to this world. A folder with a matching name in
// another sidebar, nested folder or pack is never a destination.
export const EXPORTS = "PWQ Exports";
const CREATING = new WeakMap();

function roots(type) {
  return Array.from(game.folders).filter(f => f.type === type && f.name === EXPORTS &&
    !f.pack && !f.inCompendium && !f.folder && !f._source?.folder);
}

export function inFolder(doc, folder) {
  return (doc?.folder?.id ?? doc?.folder) === folder.id;
}

export function currentFolder(folder, type) {
  const matches = roots(type);
  return matches.length === 1 && matches[0] === folder && typeof folder.id === "string" && !!folder.id &&
    game.folders.get(folder.id) === folder && folder.canUserModify(game.user, "update");
}

// No adoption flag, recolouring or moving an existing folder. If a GM
// already has two matching roots, stop rather than guess the destination.
export async function exportFolder(type, current) {
  if (!["Actor", "Item", "Scene", "JournalEntry"].includes(type) || !current()) return;
  const matches = roots(type);
  if (matches.length) return currentFolder(matches[0], type) ? matches[0] : undefined;
  const folders = game.folders;
  if (!CREATING.has(folders)) CREATING.set(folders, new Set());
  const pending = CREATING.get(folders);
  if (pending.has(type)) return;
  pending.add(type);
  try {
    const folder = await foundry.documents.Folder.implementation.create({
      name:EXPORTS, type, folder:null, color:"#281925"
    }, { renderSheet:false });
    if (current() && folders === game.folders && folder && currentFolder(folder, type)) return folder;
  } finally {
    pending.delete(type);
  }
}

// Re-render attached Foundry sidebars and popouts, never open a sheet or
// switch scenes. A UI extension failing to redraw must not alter a receipt.
export function refreshExports(...collections) {
  for (const collection of collections) {
    try {
      Promise.resolve(collection?.render?.(false)).catch(() => {});
    } catch { /* Another sidebar may still be able to refresh. */ }
  }
}
