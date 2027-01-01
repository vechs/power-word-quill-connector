// GM-local follow-up to a reviewed scene, private journal and inactive combat. Nothing here
// accepts a relay command or emits a scene, actor, placement or receipt.
const MAX = 24;
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const outstanding = new WeakSet();

function destination({ scene, combat }) {
  // Never infer an export target from a viewed or active scene.
  const level = scene.initialLevel ?? scene.firstLevel;
  const { user, users, world, system } = game;
  if (scene.isView || !validId(scene.id) || !validId(level?.id) ||
      !Number.isInteger(CONST.GRID_TYPES?.SQUARE) || scene.grid?.type !== CONST.GRID_TYPES.SQUARE || !Number.isSafeInteger(scene.grid?.size) ||
      scene.grid.size <= 0 || system.id !== "pf2e" || !user.active || !user.isGM ||
      user.role !== CONST.USER_ROLES.GAMEMASTER || users.activeGM !== user ||
      game.scenes.get(scene.id) !== scene || !scene.availableLevels?.has(level) ||
      !scene.canUserModify(user, "update") || !combat.canUserModify(user, "update")) return;
  if (typeof scene.name !== "string" || typeof level.name !== "string") return;
  const { sceneX:x, sceneY:y, sceneWidth:w, sceneHeight:h } = scene.dimensions;
  if (![x,y,w,h].every(Number.isSafeInteger) || w <= 0 || h <= 0) return;
  return { user, world, system, scene, combat, level, name:scene.name, levelName:level.name,
    levelId:level.id, id:scene.id, size:scene.grid.size, x, y, w, h };
}

export function placementOptions(d, escape) {
  if (d.creatures.reduce((sum, c) => sum + c.count, 0) > MAX) return;
  return {
    content: `<label><input type="checkbox" name="stage"> Preview hidden tokens after saving</label>
      <p>New scene · ${escape(d.name)}. Select all NPCs above.
      Start at a square counted from the top left. A separate confirmation adds hidden tokens and hidden combatants. It never starts combat.</p>
      <label>Column <input type="number" min="1" step="1" name="col" value="1"></label>
      <label>Row <input type="number" min="1" step="1" name="row" value="1"></label>`,
    select(fields) {
      if (fields?.stage?.checked !== true) return;
      return { col:Number(fields.col?.value), row:Number(fields.row?.value) };
    }
  };
}

function fits({ scene, size, x, y, w, h }, tokens) {
  const occupied = Array.from(scene.tokens);
  for (const t of tokens) {
    if (t.x < x || t.y < y || t.x + t.width * size > x + w || t.y + t.height * size > y + h) return false;
    for (const existing of occupied) {
      if (![existing.x, existing.y, existing.width, existing.height].every(Number.isFinite) ||
          existing.width <= 0 || existing.height <= 0) return false;
      if (existing.x < t.x + t.width * size && t.x < existing.x + existing.width * size &&
          existing.y < t.y + t.height * size && t.y < existing.y + existing.height * size) return false;
    }
    occupied.push(t);
  }
  return true;
}

function confirmation(content) {
  return new Promise(resolve => {
    const dialog = new foundry.applications.api.DialogV2({
      window:{ title:"Power Word Quill · Preview token placement" },
      modal:true, position:{ width:620 }, content,
      buttons:[
        { action:"cancel", label:"Leave encounter empty", default:true, callback:() => finish(false) },
        { action:"place", label:"Add tokens and combatants", callback:() => finish(true) }
      ]
    });
    const timeout = setTimeout(() => {
      finish(false);
      void dialog.close();
    }, 90000);
    function finish(value) { clearTimeout(timeout); resolve(value); }
    dialog.addEventListener("close", () => finish(false), { once:true });
    Promise.resolve(dialog.render({ force:true })).catch(() => finish(false));
  });
}

function samePosition(a, b) {
  return ["actorId","level","x","y","width","height","hidden","actorLink"].every(k => a[k] === b[k]);
}

// Use one batch only. Hooks can veto or change documents, so an incomplete
// receipt always requires manual inspection. Never delete or replay a batch.
export async function stageEncounter(d, selection, target, referencesCurrent, escape) {
  const { journal, scene, combat } = target;
  const { col, row } = selection.stage;
  if (outstanding.has(scene)) return "busy";
  outstanding.add(scene);
  let sent = false;
  try {
    const scope = destination(target);
    if (!scope) return "unavailable";
    const { size, levelId } = scope;
    const stamp = journal._stats?.modifiedTime;
    const mods = selection.refs.map(ref => ref.actor._stats?.modifiedTime);
    const current = () => {
      const now = destination(target);
      return now && Object.keys(scope).every(k => now[k] === scope[k]) && referencesCurrent() &&
        mods.every((mod, i) => mod === selection.refs[i].actor._stats?.modifiedTime) &&
        stamp === journal._stats?.modifiedTime;
    };
    if (!current() || !Number.isSafeInteger(col) || !Number.isSafeInteger(row) || col < 1 || row < 1)
      return "unavailable";
    const tokens = [], lines = [];
    let left = col, top = row, depth = 0;
    const columns = Math.ceil(Math.sqrt(d.creatures.reduce((n, c) => n + c.count, 0)));
    for (const [i, ref] of selection.refs.entries()) {
      for (let k = 0; k < d.creatures[i].count; k++) {
        if (!current() || tokens.length >= MAX) return "unavailable";
        if (tokens.length && tokens.length % columns === 0) {
          left = col;
          top += depth;
          depth = 0;
        }
        const x = scope.x + (left - 1) * size, y = scope.y + (top - 1) * size;
        if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return "unavailable";
        const token = await ref.actor.getTokenDocument(
          { x, y, level:levelId, hidden:true, actorLink:false }, { parent:scene });
        const data = token.toObject();
        if (data.actorId !== ref.id || data.hidden !== true || data.actorLink !== false ||
            data.x !== x || data.y !== y || data.level !== levelId ||
            ![data.width, data.height].every(n => Number.isFinite(n) && n > 0 && n <= 20)) return "unavailable";
        delete data._id;
        tokens.push(data);
        lines.push(`<tr><td>${escape(ref.name)} · ${ref.id}</td><td>${left}</td><td>${top}</td>
          <td>${data.width} × ${data.height}</td></tr>`);
        left += Math.ceil(data.width);
        depth = Math.max(depth, Math.ceil(data.height));
      }
    }
    if (!current() || scene.tokens.contents.length || combat.combatants.contents.length || !fits(scope, tokens)) return "unavailable";
    if (!await confirmation(`<p>Saved private journal <strong>${escape(journal.name)}</strong>.</p>
      <p>Place ${tokens.length} hidden, unlinked tokens on <strong>${escape(scope.name)}</strong>
      (${scope.id}) · ${escape(scope.levelName)} (${levelId})?</p>
      <table><thead><tr><th>NPC</th><th>Column</th><th>Row</th><th>Size</th></tr></thead>
      <tbody>${lines.join("")}</tbody></table>
      <p>Add matching hidden combatants to PWQ Encounter on this scene. Do not activate, roll initiative or start combat.</p>`)) return "cancelled";
    if (!current() || scene.tokens.contents.length || combat.combatants.contents.length || !fits(scope, tokens)) return "unavailable";
    const expected = tokens.map(t => ({ ...t }));
    sent = true;
    const created = await scene.createEmbeddedDocuments("Token", tokens);
    const tokenReceipt = () => current() && created.length === expected.length &&
      scene.tokens.contents.length === expected.length && expected.every(e => created.some(t =>
        t.parent === scene && validId(t.id) && scene.tokens.get(t.id) === t && samePosition(e, t.toObject()))) &&
      new Set(created.map(t => t.id)).size === expected.length;
    if (!tokenReceipt() || combat.combatants.contents.length) return "inspect";
    const combatants = created.map(t => ({ actorId:t.toObject().actorId, sceneId:scene.id, tokenId:t.id,
      name:"PWQ NPC", hidden:true, initiative:null }));
    const added = await combat.createEmbeddedDocuments("Combatant", combatants);
    if (!tokenReceipt() || added.length !== expected.length ||
        combat.combatants.contents.length !== expected.length || !created.every(t => added.some(c =>
          c.parent === combat && combat.combatants.get(c.id) === c && c.hidden === true &&
          c.initiative === null && c.tokenId === t.id && c.sceneId === scene.id &&
          c.actorId === t.toObject().actorId))) return "inspect";
    return "placed";
  } catch {
    return sent ? "inspect" : "unavailable";
  } finally {
    outstanding.delete(scene);
  }
}

export function notifyStage(outcome) {
  if (outcome === "placed") ui.notifications.info("PWQ placed the reviewed hidden tokens and combatants.");
  if (outcome === "busy") ui.notifications.warn("Encounter saved. Another placement is already being reviewed.");
  if (outcome === "unavailable")
    ui.notifications.warn("Encounter saved. Placement cancelled. Check the new scene, NPCs and free grid squares.");
  if (outcome === "inspect")
    ui.notifications.warn("Encounter saved. Token placement is uncertain. Inspect the scene and combatants before placing any more tokens.");
}
