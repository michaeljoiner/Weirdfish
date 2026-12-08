// Web push while the browser is frozen (owner 2026-11-25: "push messages must arrive while the app is closed/frozen").
//
// Chromium receives web push over one long-lived connection of its own (GCM/FCM, mtalk.google.com port 5228), held by
// the shared browser's process tree. phone-memd freezes that tree 15 s after its last window leaves the screen
// (docs/MEMORY.md), so a push then sat unread in the socket until the owner opened the browser again. This module is
// the small part that stays awake instead of the browser: while the browser is frozen it reads the kernel's own table
// of TCP connections (/proc/net/tcp and tcp6: two file reads, no process) every POLL_MS and looks at the browser's
// push connection. Unread bytes there (a push, or the server's heartbeat), or a connection the server has closed, and
// the browser is thawed through phone-memd (webapps.thawBrowser, as every hand-off to a frozen browser does): Chromium
// reads the push, the site's service worker shows its notification, and memd freezes the tree again 15 s later.
// With no push connection at all (after a suspend, which drops Wi-Fi) the browser gets one thaw every RECONNECT_MS to
// connect again and take what is waiting at the push service.
//
// Opt-in by nature: it runs only while at least one site may send notifications (shell/webnotify.mjs) and the browser
// is running; otherwise there is no timer at all. Not covered: a browser that is not running (swiped away from the
// switcher, or never opened since boot), and the phone asleep (it suspends 5 s after the screen goes off on battery
// and Wi-Fi goes down with it, docs/CALLS.md "Screen off on battery"): those pushes arrive when the browser next runs.
// Cost and measurements: docs/BROWSER.md "Push".
import fs from "node:fs";
import path from "node:path";
import { BROWSER_PROFILE, thawBrowser } from "./webapps.mjs";
import * as webNotify from "./webnotify.mjs";

const POLL_MS = 3000;
const RECONNECT_MS = 10 * 60 * 1000;      // no push connection while frozen: one thaw after this long, then 30 and 90 min apart
                                          // while none appears (a site with notifications but no push keeps no connection)
const THAW_GAP_MS = 20 * 1000;            // memd keeps a thawed app running 15 s; not again before it is frozen anew
const PUSH_PORTS = new Set([5228, 5229, 5230]);
const UID = typeof process.getuid === "function" ? process.getuid() : -1;

let timer = null, lastThaw = 0, lastSeen = Date.now(), dry = 0;      // dry: thaws in a row that found no push connection
export const stats = { polls: 0, thaws: 0, why: "", at: 0 };

const wanted = () => Object.values(webNotify.rules()).includes("allow");

// The browser's main cgroup when it runs and memd has frozen it, else "".
function frozenScope() {
  let pid = 0;
  try { pid = Number(fs.readlinkSync(path.join(BROWSER_PROFILE, "SingletonLock")).split("-").pop()); } catch { return null; }   // not running
  try {
    const cg = (fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").match(/^0::(.*)$/m) || [])[1] || "";
    if (!/\/app-[^/]+\.scope$/.test(cg)) return "";
    return fs.readFileSync(`/sys/fs/cgroup${cg}/cgroup.freeze`, "utf8").trim() === "1" ? cg : "";
  } catch { return null; }
}

// Our user's connections to the push ports: [{state, rx}] (state 1 = established; rx = bytes not read yet).
export function pushSockets(text, uid = UID) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || !/^\d+:$/.test(f[0])) continue;
    const port = parseInt(f[2].split(":").pop(), 16);
    if (!PUSH_PORTS.has(port) || Number(f[7]) !== uid) continue;
    out.push({ state: parseInt(f[3], 16), rx: parseInt(f[4].split(":")[1] || "0", 16) });
  }
  return out;
}
const readTable = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };

async function poll() {
  if (!wanted()) return stop();
  const cg = frozenScope();
  if (cg === null) return;                 // the browser is not running: nothing to wake (this check is one readlink)
  if (!cg) { lastSeen = Date.now(); return; }      // running and not frozen: Chromium reads its pushes itself
  stats.polls++;
  const socks = [...pushSockets(readTable("/proc/net/tcp")), ...pushSockets(readTable("/proc/net/tcp6"))];
  const now = Date.now();
  let why = "";
  if (socks.some((s) => s.rx > 0)) why = "data on the push connection";
  else if (socks.some((s) => s.state !== 1)) why = "the push connection was closed";
  else if (!socks.length && now - Math.max(lastSeen, lastThaw) > RECONNECT_MS * 3 ** Math.min(dry, 2)) why = "no push connection";
  if (socks.length) { lastSeen = now; dry = 0; }
  if (!why || now - lastThaw < THAW_GAP_MS) return;
  lastThaw = now;
  stats.thaws++; stats.why = why; stats.at = now;
  if (!socks.length) dry++;
  console.log(`pushwake: thawing the browser (${why})`);
  await thawBrowser().catch(() => {});
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }
// Called at server start and whenever the notification answers change: runs the poll only while some site is allowed.
export function kick() {
  if (!wanted()) return stop();
  if (!timer) { timer = setInterval(() => { poll().catch((e) => console.error("pushwake:", e.message)); }, POLL_MS); timer.unref?.(); }
}
