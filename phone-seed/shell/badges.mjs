// Counts on Home icons for web apps (owner 2026-11-25: "Badging API counts on Home icons, and the notification count
// as a fallback, cleared when the app clears it").
//
// A web app's page calls navigator.setAppBadge(n) or clearAppBadge(); Chromium on Linux takes the call and shows
// nothing, so the extension's shim (config/chromium-webapp/notify.js, through bg.js) reports it here:
// POST /api/webapps/badge {origin, path, count} -> the web app that owns that address (webapps.webappForUrl) gets the
// count. An app that never used the Badging API shows the number of its notifications still in the notification
// center instead. count 0 (or clearAppBadge) clears it, and an app that has set a badge once is not second-guessed by
// the fallback again (its own 0 means 0). Kept in STATE_DIR/badges.json so a restart of the server keeps them.
//   GET /api/badges -> {ok, badges: {<app id>: n}}     event {type: "badges", badges} when it changes
// The Home screen draws them (shell/ui/badges.js). Idle cost: none, no timers.
import path from "node:path";
import fs from "node:fs";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";

const FILE = path.join(STATE_DIR, "badges.json");
let own = (() => { const s = readJSON(FILE, {}); return s && s.apps && typeof s.apps === "object" ? s.apps : {}; })();   // app id -> count set by the app itself
let last = "";
function save() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(FILE + ".tmp", JSON.stringify({ apps: own })); fs.renameSync(FILE + ".tmp", FILE); }
  catch (e) { console.error(`badges: ${e.message}`); }
}

// The app set (count > 0), cleared (0) or forgot (null: back to the notification count) its badge.
export function set(app, count) {
  const id = String(app || "");
  if (!/^[A-Za-z0-9._+-]{1,80}$/.test(id)) return { ok: false, error: "app needed" };
  if (count === null) delete own[id];
  else own[id] = Math.max(0, Math.min(9999, Math.floor(Number(count) || 0)));
  save();
  return { ok: true };
}

// items: the notification center's notifications; idOf(n): the web app a notification belongs to, or null.
export function counts(items = [], idOf = () => null) {
  const out = {};
  for (const n of items) { const id = idOf(n); if (id && !(id in own)) out[id] = (out[id] || 0) + 1; }
  for (const [id, c] of Object.entries(own)) if (c > 0) out[id] = c;
  return out;
}

// Tell the pages when the counts changed (called after a badge call and after notification events).
export function publish(badges) {
  const s = JSON.stringify(badges);
  if (s === last) return false;
  last = s;
  broadcast({ type: "badges", badges });
  return true;
}
export function _reset(apps = {}) { own = apps; last = ""; }
