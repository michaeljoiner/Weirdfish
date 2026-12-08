// Wi-Fi extras (ui lane, board #60, issue #985): captive portal sign-in, sharing a network as a QR code, joining one
// from a QR code, hidden networks. The list, connect and power stay in system.mjs.
//   GET  /api/wifi/portal         -> {ok, portal: {ssid, url, since}|null}
//   POST /api/wifi/portal/open    -> {ok}  opens the sign-in page in the browser
//   POST /api/wifi/share {pin?}   -> {ok, ssid, security, password, qr}  the network in use; with a passcode set it must come
//                                    along (403-style {ok:false, error:"pin"}), as iOS asks for Face ID before a password
//   POST /api/wifi/hidden {ssid, password?} -> {ok} | {ok:false, error}  joins a network that does not broadcast its name
//   POST /api/wifi/join {qr}      -> {ok, ssid} | {ok:false, error}  a WIFI:S:...;T:...;P:...;H:...;; code (Photos' Live Text)
//   event {type:"wifi-portal", portal}
//
// Captive portals: `nmcli monitor` reports each connection; 2 s after the phone joins a network the server fetches
// GNOME's connectivity check (http://nmcheck.gnome.org/check_network_status.txt, what NetworkManager itself uses on
// GNOME). The expected text means online; a redirect or another page means a sign-in page sits in front, and a
// notification ("Sign in to Cafe") opens Settings > Wi-Fi, whose top row opens the page. While a portal is up the check
// runs again every 20 s for at most 15 minutes; nothing runs on a working or no connection.
// Security review #68 (issue #1014): the sign-in button opens the fixed check URL, never the address a network's
// redirect named (the portal catches the check URL anyway, and a network cannot send the owner's browser, with its
// cookies and installed web apps, to a page of its choosing). Every POST here is refused while the phone is locked.
// Sharing asks phone-pin whether a passcode is set (the flag file alone is not trusted, as server.mjs pinRefused).
// Agents run as the owner and can read NetworkManager's secrets themselves (nmcli -s), so the passcode is the guard
// that matters here; a confirm sheet for agents waits for the caller kind (the confirm stage, issue #1014).

import { spawn } from "node:child_process";
import { run, broadcast, ENV } from "./util.mjs";
import * as lockpin from "./lockpin.mjs";
import { lockRefusal } from "./lockstate.mjs";
import { notify } from "./notifications.mjs";

const CHECK_URL = "http://nmcheck.gnome.org/check_network_status.txt";
const CHECK_TEXT = "NetworkManager is online";
let portal = null;          // {ssid, url, since}
let opener = null;          // set by server.mjs: (url) => open the browser at url
export const setOpener = (fn) => { opener = fn; };

const splitTerse = (l) => l.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ":"));
async function current() {
  const r = await run("nmcli", ["-t", "-f", "ACTIVE,SSID", "dev", "wifi"], { timeout: 6000 });
  for (const l of r.out.split("\n")) { const [a, s] = splitTerse(l); if (a === "yes" && s) return s; }
  return null;
}
async function activeUuid(ssid) {
  const r = await run("nmcli", ["-t", "-f", "UUID,TYPE,NAME", "con", "show", "--active"], { timeout: 6000 });
  for (const l of r.out.split("\n")) {
    const [uuid, type] = splitTerse(l);
    if (!/wireless/.test(type || "")) continue;
    const s = (await run("nmcli", ["-g", "802-11-wireless.ssid", "con", "show", "uuid", uuid])).out;
    if (s === ssid) return uuid;
  }
  return null;
}

// ---- captive portal ----
async function probe() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(CHECK_URL, { redirect: "manual", signal: ctl.signal, headers: { "Cache-Control": "no-cache" } });
    if (r.status >= 300 && r.status < 400) return { portal: true, url: r.headers.get("location") || CHECK_URL };
    let body = "";        // the first 4 KB is plenty for the check text; a portal page can be any size
    if (r.body) { const rd = r.body.getReader(); while (body.length < 4096) { const { done, value } = await rd.read(); if (done) break; body += Buffer.from(value).toString("utf8"); } rd.cancel().catch(() => {}); }
    if (r.ok && body.trim().startsWith(CHECK_TEXT)) return { portal: false };
    return { portal: true, url: CHECK_URL };       // some other page answered: open the check URL, the portal takes it
  } catch { return null; }                         // no answer at all: offline or DNS down, not a portal we can show
  finally { clearTimeout(t); }
}
let recheck = 0, recheckUntil = 0;
async function checkPortal(reason) {
  clearTimeout(recheck); recheck = 0;
  const ssid = await current();
  if (!ssid) { setPortal(null); return; }
  const p = await probe();
  if (p && p.portal) {
    const fresh = !portal || portal.ssid !== ssid;
    setPortal({ ssid, url: p.url, since: fresh ? Date.now() : portal.since });
    if (fresh) {
      recheckUntil = Date.now() + 15 * 60000;
      console.log("wifi: " + ssid + " needs a sign-in (" + reason + ")");
      notify({ app: "Wi-Fi", desktopEntry: "phone-wifi", title: "Sign in to " + ssid, body: "This network needs a sign-in before the internet works.",
        tag: "wifi-portal", navigate: { view: "settings", section: "wifi" } }).catch(() => {});
    }
    if (Date.now() < recheckUntil) recheck = setTimeout(() => checkPortal("again"), 20000);
  } else if (p && !p.portal) {
    if (portal) console.log("wifi: " + portal.ssid + " is online now");
    setPortal(null);
  }
}
function setPortal(p) {
  const same = JSON.stringify(p) === JSON.stringify(portal);
  portal = p;
  if (!same) broadcast({ type: "wifi-portal", portal });
}
let monT = 0;
function monitor() {
  let mon;
  try { mon = spawn("nmcli", ["monitor"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  mon.on("error", () => { /* no nmcli (the Mac) */ });
  let buf = "";
  mon.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (/: connected$|Connectivity is now|is now the primary connection/.test(l)) { clearTimeout(monT); monT = setTimeout(() => checkPortal("joined").catch(() => {}), 2000); }
      else if (/: disconnected$|unavailable$/.test(l) && portal) { clearTimeout(recheck); setPortal(null); }
    }
  });
  mon.on("exit", (code) => { if (code !== null) setTimeout(monitor, 10000); });
}
if (process.platform === "linux") { monitor(); setTimeout(() => checkPortal("start").catch(() => {}), 8000); }

// ---- QR codes ----
const esc = (s) => String(s).replace(/([\\;,:"])/g, "\\$1");
export function wifiQr(ssid, security, password) {
  return "WIFI:T:" + security + ";S:" + esc(ssid) + ";" + (security === "nopass" ? "" : "P:" + esc(password) + ";") + ";";
}
export function parseWifiQr(s) {
  s = String(s || "");
  if (!/^WIFI:/i.test(s)) return null;
  const out = {};
  let key = "", val = "", inKey = true;
  for (let i = 5; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) { if (inKey) key += s[++i]; else val += s[++i]; continue; }
    if (inKey && c === ":") { inKey = false; continue; }
    if (!inKey && c === ";") { if (key) out[key.toUpperCase()] = val; key = ""; val = ""; inKey = true; continue; }
    if (inKey) key += c; else val += c;
  }
  if (!out.S) return null;
  return { ssid: out.S, security: (out.T || "nopass").toUpperCase(), password: out.P || "", hidden: /^true$/i.test(out.H || "") };
}

async function connect({ ssid, password, hidden }) {
  if (typeof ssid !== "string" || !ssid || ssid.length > 32 * 4) return { ok: false, error: "missing network name" };
  if (ssid.startsWith("-") || /[\0\n]/.test(ssid)) return { ok: false, error: "That network name cannot be joined from here" };     // nmcli would read it as an option
  if (password != null && (typeof password !== "string" || password.length > 64 || /[\0\n]/.test(password))) return { ok: false, error: "Wrong password" };
  const args = ["--wait", "40", "dev", "wifi", "connect", ssid];
  if (password) args.push("password", String(password));
  if (hidden) args.push("hidden", "yes");
  const r = await run("nmcli", args, { timeout: 45000 });
  if (!r.ok) {
    const e = (r.err || r.out || "").toLowerCase();
    return { ok: false, error: /secrets|password|802-1x|psk/.test(e) ? "Wrong password" : /no network with ssid|not found/.test(e) ? "No network with that name nearby" : "Could not join " + ssid };
  }
  setTimeout(() => checkPortal("joined").catch(() => {}), 2000);
  return { ok: true, ssid };
}

// null when sharing may go ahead: no passcode is set (phone-pin says so, or it is down and no flag file says one is),
// or the right one came along. Else {ok:false, error:"pin"|"wait"|..., retryMs}.
async function passcodeRefused(given) {
  const flag = lockpin.pinSet();
  const typed = typeof given === "string" && given.length > 0;
  const r = await (typed ? lockpin.verify(given) : lockpin.status()).catch(() => ({ ok: false, code: "down" }));
  if (!flag && r.code === "down") return null;
  if (r.ok && r.pinSet === false) return null;
  if (r.code === "nopin") return null;
  if (r.ok && typed) return null;
  if (r.code === "wait") return { ok: false, error: "wait", retryMs: r.retryMs || 30000 };
  if (r.ok || r.code === "pin") return { ok: false, error: "pin", retryMs: 0 };
  return { ok: false, error: "The passcode could not be checked" + (r.code === "down" ? " (phone-pin is not running)" : "") };
}

export async function handle(p, method, b) {
  if (!p.startsWith("/api/wifi/")) return undefined;
  if (p === "/api/wifi/portal" && method === "GET") return { ok: true, portal };
  if (method !== "POST") return undefined;
  { const no = lockRefusal(); if (no) return no; }
  if (p === "/api/wifi/portal/open") {
    if (!opener) return { ok: false, error: "no browser" };
    opener(CHECK_URL);
    return { ok: true };
  }
  if (p === "/api/wifi/share") {
    const no = await passcodeRefused(b && b.pin);
    if (no) return no;
    const ssid = await current();
    if (!ssid) return { ok: false, error: "Not connected to a Wi-Fi network" };
    const uuid = await activeUuid(ssid);
    if (!uuid) return { ok: false, error: "No saved profile for " + ssid };
    const r = await run("nmcli", ["-s", "-g", "802-11-wireless-security.key-mgmt,802-11-wireless-security.psk", "con", "show", "uuid", uuid], { timeout: 6000 });
    const [mgmt, psk] = r.out.split("\n");
    const security = !mgmt ? "nopass" : /sae/.test(mgmt) ? "SAE" : /wpa|psk/.test(mgmt) ? "WPA" : "WEP";
    if (security !== "nopass" && !psk) return { ok: false, error: "The password is not stored on the phone" };
    return { ok: true, ssid, security, password: psk || "", qr: wifiQr(ssid, security, psk || "") };
  }
  if (p === "/api/wifi/hidden") return connect({ ssid: b && b.ssid, password: b && b.password, hidden: true });
  if (p === "/api/wifi/join") {
    const q = parseWifiQr(b && b.qr);
    if (!q) return { ok: false, error: "Not a Wi-Fi code" };
    return connect({ ssid: q.ssid, password: q.security === "NOPASS" ? "" : q.password, hidden: q.hidden });
  }
  return undefined;
}
