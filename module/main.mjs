import { Catalogue, registerCatalogueSettings } from "./catalogue.mjs";
let catalogue;
import { clean, Encounters, EventHistory, FILTERS, markersEnabled, project } from "./events.mjs";

import { digest, fullGM, journalCoverage, Library, WizardReview } from "./library.mjs";

const MODULE = "power-word-quill-connector";
const PROTOCOL = 1;
const HEX = /^[0-9a-f]{64}$/;

const role = () => game.user.isGM ? "gm" : "player";
const legacyKey = () => [MODULE, game.world.id, game.user.id, role()].join(".");
const registered = new Set();
let socket, retry, handshake, encounters, listening = false, ready = false, generation = 0, failures = 0;
let rejections = 0;
let history = new EventHistory();
let status = "Offline", waitingForGM = false;
let connectedWorld;
let lastRoster, library, wizardReview, detailedRolls = false, styledRolls = false, showDice = false;

// Local UI hint only. Current role and negotiated handlers remain authoritative.
function wizardHint() {
  if (!fullGM()) return "";
  if (game.system?.id !== "pf2e") {
    return game.system?.id === "dnd5e"
      ? "D&D 5e supports manual drafts in PWQ. Wizard export requires PF2e."
      : "Wizard export requires a PF2e world.";
  }
  if (!ready || socket?.readyState !== WebSocket.OPEN || connectedWorld?.id !== game.world.id ||
      connectedWorld.user !== game.user.id || connectedWorld.role !== role())
    return "Connect the active GM to the relay for Campaign Wizard.";
  if (!wizardReview) return "The connected relay has not enabled signed Wizard review.";
  if (!catalogue) return "Signed Wizard review connected. Live catalogue unavailable on this relay.";
  return "Wizard review and live catalogue connected. Choose Configure Compendiums to manage sources.";
}

function report(message) {
  if (status === message) return;
  status = message;
  const element = document.querySelector("[data-call-notes-status]");
  if (element) element.textContent = message;
}

function filters() {
  return game.settings.get(MODULE, "events");
}

function filterForm() {
  const selected = filters();
  const checked = kind => kind === "encounter" ? markersEnabled(game, selected) : selected[kind] !== false;
  const fields = Object.entries(FILTERS).map(([kind, label]) =>
    `<label><input type="checkbox" name="event-${kind}" ${checked(kind) ? "checked" : ""}> ${label}</label>`);
  return `<fieldset><legend>Send public events</legend>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px">${fields.join("")}</div>
    <p>Save filters without re-entering your player token. Changes apply to new events only.</p></fieldset>`;
}

async function saveFilters(button) {
  const selected = Object.fromEntries(Object.keys(FILTERS).map(kind =>
    [kind, button.form.elements["event-" + kind].checked]));
  if (selected.encounter) selected.markerScope = game.user.isGM ? "gm" : "player";
  await game.settings.set(MODULE, "events", selected);
}

function endpoint(input) {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw Error("Use a plain HTTPS relay URL.");
  }
  return url.href.replace(/\/+$/, "");
}

// Register once the world and current User are available. Client settings
// share a browser profile, so give each identity its own independent slot.
function registrationKey() {
  const world = game.world.id;
  const name = `registration-${world.length}-${world}-${game.user.id}-${role()}`;
  if (!registered.has(name)) {
    game.settings.register(MODULE, name, {
      name: "Saved relay connection", scope: "client", config: false, type: Object, default: {}
    });
    registered.add(name);
  }
  return name;
}

function savedConnection() {
  const saved = game.settings.get(MODULE, registrationKey());
  return saved?.token ? saved : null;
}

async function storeConnection(connection) {
  const old = legacyKey();
  await game.settings.set(MODULE, registrationKey(), connection);
  const stored = savedConnection();
  if (stored?.url !== connection.url || stored?.token !== connection.token ||
      stored?.library !== connection.library || stored?.recorder !== connection.recorder) throw Error();
  localStorage.removeItem(old);
}

async function restoreConnection() {
  const current = savedConnection();
  if (current) return current;
  const old = localStorage.getItem(legacyKey());
  if (!old) return null;
  const { url, token } = JSON.parse(old);
  if (!HEX.test(token) || endpoint(url) !== url) throw Error();
  await storeConnection({ url, token });
  return { url, token };
}

function verifier(secret, prefix = "cn-v1") {
  return digest(`${prefix}:${game.world.id}:${game.user.id}:${secret}`);
}

function libraryForm(saved, gm) {
  if (gm && !fullGM()) return "";
  const key = gm ? `<label>GM desktop key
      <input type="password" name="desktop" maxlength="64" autocomplete="new-password"
        placeholder="${saved?.library || saved?.recorder ? "Saved · leave blank to keep" : "Paste a separate Power Word Quill token"}"></label>
    <label><input type="checkbox" name="recorder" ${saved?.recorder ? "checked" : ""}>
      Relay public events to my recorder</label>
    <p>Use your PWQ campaign token here, separate from the GM relay key. Event recording starts
      only when you connect during capture. Library access separately permits reading GM text
      and proposing handouts for review.</p>` :
    "<p>Allow your paired PWQ desktop or browser to read visible documents even outside capture.</p>";
  return `<fieldset><legend>World library</legend>
    <label><input type="checkbox" name="library" ${saved?.library ? "checked" : ""}> Allow desktop library</label>
    ${key}<p>Clear this checkbox and select Save and connect to revoke access.</p></fieldset>`;
}

// A PWQ preset is a local clipboard transfer, never an authority to change a
// world's address, enrol a GM, or silently replace a player's registration.
function playerSetup(input, url, relay, secret) {
  const setup = JSON.parse(input);
  const player = game.user;
  if (Object.keys(setup).sort().join() !== "pwq,relay,token,world" ||
      setup.pwq !== 1 || typeof setup.token !== "string" || !HEX.test(setup.token) ||
      typeof setup.world !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(setup.world) ||
      setup.relay !== url || new URL(url).origin !== url) throw Error();
  const current = () => game.user === player && !player.isGM && game.world.id === setup.world &&
    endpoint(game.settings.get(MODULE, "relay")) === url && endpoint(relay.value.trim()) === url &&
    secret.value.trim() === input;
  return { token: setup.token, current };
}

async function register(button) {
  const { relay, secret } = button.form.elements;
  try {
    const url = endpoint(relay.value.trim());
    const saved = savedConnection();
    const input = secret.value.trim();
    const setup = input.startsWith("{") ? playerSetup(input, url, relay, secret) : null;
    if (setup) {
      if (!setup.current()) {
        return ui.notifications.error("The PWQ player setup must match this world and its GM-configured relay.");
      }
      if (!await foundry.applications.api.DialogV2.confirm({
        window: { title: "Authorise PWQ for this player?" },
        content: "<p>Only accept a setup you copied from your own PWQ account. This replaces any previous player token and grants access to the selected public events and optional library.</p>",
        defaultYes: false
      })) return;
      if (!setup.current()) throw Error();
    }
    const token = setup?.token || input || saved?.token;
    if (!HEX.test(token)) throw Error();
    if (saved && saved.url !== url && token === saved.token) {
      return ui.notifications.error("Enter a new key when changing relay addresses.");
    }
    // Only the public relay address is world-readable. Existing credentials
    // stay pinned to the URL that was confirmed when the key was entered.
    let access = button.form.elements.library?.checked === true;
    let recorder;
    if (game.user.isGM) {
      const desktop = button.form.elements.desktop?.value.trim();
      const events = button.form.elements.recorder?.checked === true;
      const previous = saved?.library || saved?.recorder;
      if (desktop && !access && !events) return ui.notifications.error("Choose library access or public events to pair your desktop.");
      if (access || events) {
        if (!fullGM() || (desktop && (!HEX.test(desktop) || desktop === token || desktop === saved?.token)) ||
            (!desktop && (saved?.url !== url || !HEX.test(previous)))) {
          return ui.notifications.error("Enter a separate GM desktop key from Power Word Quill.");
        }
        const scoped = desktop ? await verifier(desktop, "pwq-library-v2") : previous;
        if (access) access = scoped;
        if (events) {
          recorder = scoped;
          await saveFilters(button);
        }
      }
      await game.settings.set(MODULE, "relay", url);
    } else {
      const hash = await verifier(token);
      if (setup && !setup.current()) throw Error();
      const changed = game.user.getFlag(MODULE, "verifier") !== hash;
      if (changed && !secret.value.trim()) {
        return ui.notifications.error("Registration changed. Enter the current player token.");
      }
      await saveFilters(button);
      if (setup && !setup.current()) throw Error();
      if (changed) await game.user.setFlag(MODULE, "verifier", hash);
    }
    if (setup && !setup.current()) throw Error();
    await storeConnection({ url, token, ...(access ? { library: access } : {}), ...(recorder ? { recorder } : {}) });
    if (saved?.url !== url || saved?.token !== token || saved?.library !== access) revokeLibrary();
    if (saved?.url !== url || saved?.token !== token || saved?.recorder !== recorder) history = new EventHistory();
    return restart();
  } catch {
    ui.notifications.error("PW: Quill (Connector) needs HTTPS, a 64-character lowercase hexadecimal key and permission to save settings.");
  }
}

async function unregister() {
  history = new EventHistory();
  revokeLibrary();
  stop();
  try {
    // A local storage error must not prevent revocation on the GM's roster.
    await Promise.all([storeConnection({}), game.user.isGM ? null : game.user.unsetFlag(MODULE, "verifier")]);
    ui.notifications.info("PW: Quill (Connector) disconnected.");
  } catch {
    ui.notifications.error("PW: Quill (Connector) stopped. Retry Disconnect and forget to finish removing the registration.");
  }
}

// Explicit, local snapshot for the setup assistant. Never copy settings,
// user identifiers, verifiers, ticket material or document information.
async function copySetupCheck() {
  const module = game.modules?.get(MODULE);
  const world = connectedWorld;
  if (!module?.active || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(module.version)) {
    return ui.notifications.warn("Check the installed PWQ connector version and enable it in this world.");
  }
  if (!ready || socket?.readyState !== WebSocket.OPEN || !world ||
      world.id !== game.world.id || world.user !== game.user.id || world.role !== role() ||
      world.url !== game.settings.get(MODULE, "relay") || !game.users.activeGM ||
      (game.user.isGM ? game.users.activeGM.id !== world.user :
        game.user.getFlag(MODULE, "verifier") !== world.verifier)) {
    return ui.notifications.warn("Save and connect with the active GM online before copying a setup check.");
  }
  try {
    await navigator.clipboard.writeText("PWQ-CHECK " + JSON.stringify({
      version: module.version, generation: game.release.generation, protocol: PROTOCOL,
      relay: world.url, world: world.id, origin: window.location.origin, role: world.role,
      library: Boolean(library?.valid()), time: Date.now()
    }));
    ui.notifications.info("Setup check copied. Return to PWQ and choose Check clipboard within five minutes.");
  } catch {
    ui.notifications.error("Could not copy the setup check. Check clipboard permissions.");
  }
}

Hooks.once("init", () => {
  game.settings.register(MODULE, "relay", {
    name: "Relay URL", scope: "world", config: false, type: String, default: ""
  });
  game.settings.register(MODULE, "events", {
    name: "Public events", scope: "user", config: false, type: Object, default: {},
    onChange: syncEncounters
  });
  registerCatalogueSettings(() => catalogue?.clear());
  class Settings extends foundry.applications.api.DialogV2 {
    constructor() {
      const gm = game.user.isGM;
      let saved;
      try { saved = savedConnection(); } catch { /* Allow recovery through the form. */ }
      const address = (saved?.url ?? game.settings.get(MODULE, "relay"))
        .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const label = gm ? "GM relay key" : "Player token or PWQ setup";
      const hint = gm
        ? "Connect the relay once. Players register themselves automatically. The key stays in this browser for your world and GM account. Use a trusted, separate browser profile."
        : "Verify the relay address matches Power Word Quill, then paste your own PWQ setup or player token. This browser remembers it for your world and user. Only public events are shared while your recorder is connected.";
      super({
        window: { title: "PW: Quill (Connector)" },
        position: { width: 520 },
        content: `<p>${hint}</p>
          <p>Protocol ${PROTOCOL} · <span data-call-notes-status role="status">${status}</span></p>
          <label>Relay URL <input type="url" name="relay" value="${address}" placeholder="https://relay.example.org"></label>
          <label>${label} <input type="password" name="secret" autocomplete="new-password" maxlength="${gm ? 64 : 1024}"
            placeholder="${saved ? "Saved · leave blank to keep" : "Enter key"}"></label>
          ${saved ? "<p>Saved in this browser. Connects automatically when you join this world.</p>" : ""}
          ${libraryForm(saved, gm)}
          ${gm && fullGM() ? `<p>${wizardHint()}</p>` : ""}
          <details data-pwq-journals><summary>Check journal visibility</summary>
            <p role="status"></p>
            <p>World journals only. For missing pages, check permanent Observer access to the journal and page,
              the page type and any Enhanced Journal description settings. Media opens in Foundry.</p>
          </details>
          <details><summary>Verify setup in PWQ</summary>
            <p>After connecting, copy a check for this world and paste it using Check clipboard in PWQ.
            This includes the world ID, server and relay addresses, software versions, role and library status.
            It cannot sign anyone in.</p>
            <button type="button" data-pwq-check>Copy setup check</button>
          </details>
          ${gm && !fullGM() ? "" : filterForm()}`,
        buttons: [
          { action: "save", label: "Save and connect", callback: (_, button) => register(button) },
          ...(gm && !fullGM() ? [] : [{ action: "filters", label: "Save filters", callback: async (_, button) => {
            try {
              await saveFilters(button);
              ui.notifications.info("PW: Quill (Connector) filters saved.");
            } catch {
              ui.notifications.error("Could not save PW: Quill (Connector) filters. Check your Foundry permissions.");
            }
          } }]),
          { action: "forget", label: "Disconnect and forget", callback: unregister }
        ]
      });
      this.addEventListener?.("render", () => {
        this.element.querySelector("[data-pwq-check]")?.addEventListener("click", copySetupCheck);
        const details = this.element.querySelector("[data-pwq-journals]");
        details?.addEventListener("toggle", () => {
          const out = details.querySelector('[role="status"]');
          if (!details.open) {
            out.textContent = "";
            return;
          }
          out.textContent = "Journal check unavailable. Connect as a player or active GM.";
          try {
            const counts = journalCoverage();
            if (!counts) return;
            const lines = [counts.journals + " journals", counts.text + " text pages",
              counts.media + " media references", counts.enhanced + " enhanced descriptions"];
            const skipped = counts.omitted;
            if (skipped?.missingMedia) lines.push(skipped.missingMedia + " media pages need a source");
            if (skipped?.enhanced) lines.push(skipped.enhanced + " enhanced descriptions unavailable or excluded");
            if (skipped?.unsupported) lines.push(skipped.unsupported + " unsupported page types");
            if (!ready || socket?.readyState !== WebSocket.OPEN) lines.push("Relay disconnected");
            else if (!library?.valid()) lines.push("Desktop library inactive");
            out.textContent = lines.join(" · ");
          } catch { /* No raw exceptions or document details in the dialog. */ }
        });
      });
    }
  }
  game.settings.registerMenu(MODULE, "connection", {
    name: "PW: Quill (Connector)", label: "Configure relay", restricted: false,
    hint: "Check connection status and manage PW: Quill (Connector) registration.",
    icon: "fa-solid fa-link", type: Settings
  });
});

function roster() {
  if (!game.user.isGM || !ready || socket?.readyState !== WebSocket.OPEN) return;
  const players = [];
  for (const u of game.users) {
    if (u.isGM || !u.active) continue;
    const hash = u.getFlag(MODULE, "verifier");
    const name = clean(u.name, 100);
    if (!name || !HEX.test(hash)) continue;
    const actor = u.character;
    const token = actor?.hasPlayerOwner && actor.type === "character"
      ? clean(actor.prototypeToken?.name ?? actor.name, 100) : "";
    players.push({ id: u.id, name, token, verifier: hash });
  }
  const packet = JSON.stringify({ players });
  if (packet === lastRoster) return;
  socket.send(packet);
  lastRoster = packet;
}

// Explicit pairing changes also revoke offline grants, even when no desktop
// is currently reading. Ordinary socket loss or tab closure is not an opt-out.
function revokeLibrary() {
  if (!library) return;
  library.close();
  library = undefined;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ library: 2, revoke: true }));
}

function stop(message = "Offline") {
  generation++;
  clearTimeout(retry);
  clearTimeout(handshake);
  waitingForGM = ready = listening = detailedRolls = styledRolls = showDice = false;
  connectedWorld = undefined;
  lastRoster = undefined;
  encounters = undefined;
  catalogue?.close();
  catalogue = undefined;
  wizardReview?.close();
  wizardReview = undefined;
  library?.close();
  library = undefined;
  socket?.close();
  socket = undefined;
  report(message);
}

function restart() {
  stop();
  failures = rejections = 0;
  return connect(generation);
}

const UPGRADE = "Relay protocol mismatch. Update the module and relay together.";
const NETWORK = "Cannot reach the relay. Check the HTTPS address, certificate, Foundry origin and proxy.";
const DUPLICATE = "This account is already connected. Close the other Foundry tab.";

function waitForGM() {
  stop("Waiting for the active GM.");
  waitingForGM = true;
}

async function connect(version) {
  const gm = game.user.isGM;
  const fail = (message, delay = 0) => {
    if (version !== generation) return;
    stop(message);
    if (!delay) return ui.notifications.error("PW: Quill (Connector) · " + message);
    report(message + " Retrying in " + delay + "s.");
    if (failures++ === 0) ui.notifications.warn("PW: Quill (Connector) · " + status);
    const next = generation;
    retry = setTimeout(() => connect(next), delay * 1000);
  };
  let token, url, access, hash, recorder;
  try {
    const saved = await restoreConnection();
    if (version !== generation) return;
    if (!saved) return report("Offline. Enter the relay address and your key.");
    ({ token, url, library: access, recorder } = saved);
    if (!HEX.test(token) || endpoint(url) !== url) return fail("Invalid local registration. Register again.");
    if (!gm) hash = await verifier(token);
    if (!gm && hash !== game.user.getFlag(MODULE, "verifier")) {
      return fail("Registration has changed. Paste the current player token.");
    }
  } catch { return fail("Cannot read local registration. Check browser storage and register again."); }
  if (version !== generation) return;
  if (!game.users.activeGM || (gm && game.users.activeGM.id !== game.user.id)) return waitForGM();
  const backoff = Math.min(30, 2 ** (failures + 1));
  try {
    report("Requesting a relay ticket…");
    // Browsers cannot attach an Authorization header to WebSocket(). Use
    // authenticated HTTPS first, then consume a short-lived single-use ticket.
    const response = await fetch(url + "/v1/ticket", {
      method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ protocol: PROTOCOL, world: game.world.id, role: gm ? "gm" : "player", id: game.user.id })
    });
    if (version !== generation) return;
    const advertised = response.headers.get("X-Call-Notes-Protocol");
    if (advertised !== null && advertised !== String(PROTOCOL)) return fail(UPGRADE);
    switch (response.status) {
      case 401:
      case 403:
        if (gm) return fail("Registration rejected. Check the world ID and GM key.");
        // The active GM may still be syncing the player verifier.
        return fail("Waiting for player registration. Check your token and world with the GM.",
          rejections++ < 3 ? Math.min(backoff, 8) : 0);
      case 409: return fail(DUPLICATE, backoff);
      case 426: return fail(UPGRADE);
      case 429: {
        const seconds = Number(response.headers.get("Retry-After"));
        return fail("Relay sign-in rate limited.", Math.max(backoff, Number.isSafeInteger(seconds) ? Math.min(86400, seconds) : 0));
      }
      case 503:
        rejections = 0;
        return fail(gm ? "The relay cannot reach Foundry. Check foundry_url."
                             : "Waiting for the GM to connect the relay.", backoff);
    }
    if (!response.ok) return fail(NETWORK, backoff);
    const { ticket, protocol } = await response.json();
    if (version !== generation) return;
    if (protocol !== PROTOCOL || !HEX.test(ticket)) return fail(UPGRADE);
    report("Opening a secure WebSocket…");
    const ws = new WebSocket(url.replace(/^https:/, "wss:") + "/v1/module");
    const identity = { id: game.world.id, user: game.user.id, role: role(), url, verifier: hash };
    socket = ws;
    handshake = setTimeout(() => fail("Relay handshake timed out. Check WebSocket proxying.", backoff), 12000);
    ws.onopen = () => {
      if (version !== generation) return ws.close();
      ws.send(ticket);
    };
    ws.onmessage = event => {
      if (version !== generation) return;
      let data;
      try { data = JSON.parse(event.data); } catch { return fail(UPGRADE); }
      if (ready && data?.library === 2 && data.catalogue === 1 && catalogue) {
        void catalogue.handle(data).catch(()=>ws.close());
        return;
      }
      if (ready && data?.library === 2 && data.wizardGrant !== undefined) {
        if (!wizardReview || data.wizardGrant !== 1) return ws.close();
        void wizardReview.handle(data).catch(() => ws.close());
        return;
      }
      if (ready && data?.library === 2 && library) {
        void library.handle(data).catch(() => ws.close());
        return;
      }
      if (!ready) {
        if (data?.ready !== true) return fail(UPGRADE);
        clearTimeout(handshake);
        ready = true;
        connectedWorld = identity;
        detailedRolls = data.rolls === 1;
        failures = rejections = 0;
        ui.notifications.info("PW: Quill (Relay) connected.");
        if (access && data.library === 2 && (gm ? fullGM() && HEX.test(access) : access === true)) {
          library = new Library(ws, gm, hash, observeLibrary);
          if (!library.valid()) return ws.close();
          ws.send(JSON.stringify({ library: 2, enable: access }));
        } else if (access && data.library !== 2) {
          ui.notifications.warn("Update PW: Quill (Relay) to use the desktop library.");
        }
        if (gm) {
          const connector = game.modules?.get(MODULE)?.version;
          if (data.wizard === 1 && fullGM() && game.system?.id === "pf2e" &&
            typeof connector === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(connector)) {
            const art = data.wizardGrant === true && data.wizardArtwork === 1;
            if (data.wizardGrant === true) wizardReview = new WizardReview(ws, art);
            if (wizardReview && data.catalogue === 1) catalogue = new Catalogue(ws);
            ws.send(JSON.stringify({ wizard:1, connector,
              ...(data.wizardNotices === 1 ? {wizardNotices:1} : {}),
              ...(data.wizardTemplateOrigin === 1 ? {wizardTemplateOrigin:1} : {}),
              ...(data.wizardRuleProfiles === 1 ? {wizardRuleProfiles:1} : {}),
              ...(catalogue ? {catalogue:1} : {}), ...(art ? {wizardArtwork:1} : {}) }));
          }
          if (recorder && fullGM() && HEX.test(recorder)) {
            if (data.gmEvents === 1) ws.send(JSON.stringify({ recorder }));
            else ui.notifications.warn("Update PW: Quill (Relay) to record GM events.");
          }
          roster();
          return report("Connected · syncing player registrations.");
        }
      }
      if ((gm && (!recorder || !fullGM())) || typeof data?.listening !== "boolean") return fail(UPGRADE);
      showDice = detailedRolls && data.listening && data.dice === 1;
      styledRolls = detailedRolls && data.listening && data.dieStyle === 1;
      if (listening !== data.listening) {
        listening = data.listening;
        syncEncounters(filters());
      }
      report(listening ? "Connected · recorder subscribed." : "Connected · waiting for the recorder.");
    };
    ws.onclose = () => fail(ready ? "Relay connection lost." : "Relay handshake failed. Check WebSocket proxying.", backoff);
  } catch { fail(NETWORK, backoff); }
}

Hooks.once("ready", restart);
window.addEventListener("pagehide", () => stop());
window.addEventListener("pageshow", event => { if (event.persisted) restart(); });
// Foundry may update user flags or a PF2E character many times in one
// action. Only identity, membership and registration changes affect the GM.
function affectsRoster(changed) {
  if (!changed || "name" in changed || "character" in changed ||
      "role" in changed || "active" in changed || "-=flags" in changed) return true;
  if ("flags" in changed) {
    const flags = changed.flags;
    if (!flags || typeof flags !== "object" || MODULE in flags || ("-=" + MODULE) in flags) return true;
  }
  return Object.keys(changed).some(k => k === "flags.-=" + MODULE ||
    k === "flags." + MODULE || k.startsWith("flags." + MODULE + "."));
}

function membershipChanged(user) {
  if (!game.ready) return;
  if (user.id === game.user.id && library && !library.gm && user.getFlag(MODULE, "verifier") !== library.verifier) {
    revokeLibrary();
    return stop("Registration has changed. Paste the current player token.");
  }
  library?.invalidate();
  if (game.user.isGM) {
    if (game.users.activeGM?.id !== game.user.id) {
      if (!waitingForGM) waitForGM();
    } else if (waitingForGM) return restart();
    else roster();
  } else if (user.id === game.user.id && !user.getFlag(MODULE, "verifier")) stop();
  else if (waitingForGM && game.users.activeGM) return restart();
}

Hooks.on("updateUser", (user, changed) => {
  if (user.id === game.user.id && changed && "role" in changed) {
    revokeLibrary();
    return restart();
  }
  if (affectsRoster(changed)) membershipChanged(user);
  else if (library?.session) library.invalidate();
});
for (const hook of ["userConnected", "deleteUser", "createUser"]) {
  Hooks.on(hook, user => {
    if (hook === "deleteUser" && user.id === game.user.id) {
      revokeLibrary();
      return stop();
    }
    return membershipChanged(user);
  });
}
Hooks.on("updateActor", (actor, changed) => {
  if (!ready || (!library?.session && !game.user.isGM)) return;
  if (library?.session && (!changed || !Object.keys(changed).every(k =>
      ["system", "_stats", "_id"].includes(k.split(".", 1)[0])))) {
    libraryChange(library, "Actor", "update", actor, changed);
  }
  if (!game.user.isGM) return;
  if (changed && !("name" in changed || "type" in changed || "ownership" in changed ||
      "items" in changed || "prototypeToken" in changed || "prototypeToken.name" in changed ||
      Object.keys(changed).some(k => k.startsWith("ownership.")))) return;
  if (game.users.some(u => u.active && !u.isGM && u.character?.id === actor.id)) roster();
});

// These scene changes can affect sight, but do not change scene names,
// permission levels, dimensions or note data. Unknown fields fail closed.
const sightOnly = new Set(["_id", "_stats", "backgroundColor", "darkness", "environment", "fog",
  "lights", "playlist", "playlistSound", "sounds", "tiles", "tokens", "walls", "weather"]);

// Only edits with a known, local projection can use a delta. Permissions,
// module flags, bulk embedded updates and unknown changes require eviction.
const localFields = {
  Actor: ["name", "type", "prototypeToken", "system", "img"],
  Item: ["name", "type", "system", "img"],
  JournalEntry: ["name"],
  JournalEntryPage: ["name", "text", "title"],
  Scene: ["name", "navName", "width", "height", "padding", "grid"],
  Level: ["name", "background", "foreground", "elevation"],
  Note: ["x", "y", "entryId", "pageId", "levels"]
};

function libraryChange(reader, kind, action, doc, changed) {
  if (doc?.parent?.isToken || doc?.isToken) return;
  if (doc?.inCompendium || doc?.parent?.inCompendium) {
    if (reader.incremental) reader.invalidate();
    return;
  }
  if (action === "update") {
    if (!changed || typeof changed !== "object") return reader.invalidate();
    const fields = Object.keys(changed).map(key => key.split(".", 1)[0]);
    if (kind === "Scene" && fields.every(field => sightOnly.has(field))) return reader.checkVisibility();
    if (!fields.every(field => ["_id", "_stats", "sort"].includes(field) ||
        localFields[kind].includes(field))) return reader.invalidate();
    if (kind === "Item" && [...Object.keys(changed), ...Object.keys(changed.system ?? {})]
        .some(key => /^(?:system\.)?(?:-=)?(?:identified|identification)(?:\.|$)/.test(key))) {
      return reader.invalidate();
    }
  }
  const uuid = kind === "Note" || kind === "Level" ? doc?.parent?.uuid : doc?.uuid;
  // A delta has no insertion positions. Rebuild only when the ordering
  // could change. Ordinary page text edits still use incremental updates.
  if (kind === "JournalEntryPage" && (action === "create" || Object.hasOwn(changed ?? {}, "sort"))) {
    return reader.invalidate();
  }
  reader.changed(uuid, action !== "update");
}

// Only attach library listeners while a desktop actually has a library open.
// The roster and chat subscription remain independent of the library.
function observeLibrary(reader) {
  const listeners = [];
  const on = (name, callback) => listeners.push([name, Hooks.on(name, callback)]);
  const sight = () => reader.checkVisibility();
  for (const kind of ["JournalEntry", "JournalEntryPage", "Actor", "Item", "Scene", "Note", "Level"]) {
    for (const action of ["create", "update", "delete"]) {
      if (kind === "Actor" && action === "update") continue;
      on(action + kind, (doc, changed) => libraryChange(reader, kind, action, doc, changed));
    }
  }
  // A category edit can move a whole range of readable pages.
  for (const action of ["create", "update", "delete"]) {
    on(action + "JournalEntryCategory", () => reader.invalidate());
  }
  for (const event of ["createCompendium", "updateCompendium", "deleteCompendium"]) {
    on(event, () => { if (reader.incremental) reader.invalidate(); });
  }
  on("updateSetting", setting => {
    if ((reader.incremental && setting.key === "core.compendiumConfiguration") ||
        ["monks-enhanced-journal.allow-player", "monks-enhanced-journal.sheet-settings"].includes(setting.key)) {
      reader.invalidate();
    }
  });
  if (!reader.gm) {
    for (const hook of ["canvasReady", "canvasTearDown", "sightRefresh"]) on(hook, sight);
  }
  return () => {
    for (const [name, id] of listeners) Hooks.off(name, id);
  };
}

function canPublish() {
  return listening && (!game.user.isGM || fullGM()) && socket?.readyState === WebSocket.OPEN && (socket.bufferedAmount ?? 0) <= 65536;
}

Hooks.on("createChatMessage", message => {
  if (!canPublish()) return;
  try {
    const event = project(game, message, filters(), fullGM(), styledRolls, showDice);
    if (!event) return;
    if (!detailedRolls) delete event.d20;
    history.publish(game, event, row => socket.send(JSON.stringify(row)));
  } catch {
    // Unknown system data fails closed. Never log the underlying message.
  }
});

function syncEncounters(selected) {
  if (!listening || !markersEnabled(game, selected)) {
    encounters = undefined;
  } else if (!encounters) {
    // Never replay turns that took place while the filter was off.
    encounters = new Encounters();
    observeCombat(game.combat, { baseline: true });
  }
}

function observeCombat(combat, options) {
  if (!encounters) return;
  try {
    const selected = filters();
    if (!markersEnabled(game, selected)) return;
    const events = encounters.observe(game, combat, { ...options, selected, gmRecorder: fullGM() });
    for (const event of events) {
      if (canPublish()) socket.send(JSON.stringify(event));
    }
  } catch {
    // Unresolved player visibility must never produce a marker.
  }
}

// combatStart runs only for the initiating client. Observe committed changes
// on the player's client instead. Shared snapshots coalesce overlapping hooks.
Hooks.on("combatTurnChange", combat => observeCombat(combat));
Hooks.on("updateCombat", (combat, changed) => {
  if ("round" in changed || "turn" in changed) observeCombat(combat);
});
Hooks.on("deleteCombat", combat => observeCombat(combat, { deleted: true }));
