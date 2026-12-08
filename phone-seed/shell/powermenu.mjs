// Power menu (ui lane, board #53, issue #682; docs/SHELL.md "Power menu"). Holding the power key for 1.2 s with the
// screen on opens it (bin/power-key; a release between 0.5 and 1.2 s still starts the assistant): Power off, Restart,
// Emergency, Cancel, drawn by shell/ui/powermenu.js on the overlay page above any app.
//   POST /api/system/power-menu          -> {ok}  (bin/power-key) opens the menu: broadcasts {type:"power-menu", open:true}
//   POST /api/system/power-menu/nonce    -> {ok, nonce}  the overlay page, right after that event: the opening's nonce
//   POST /api/system/power {action, nonce} -> {ok}  action "poweroff" or "restart": systemctl through logind
//   POST /api/system/power-menu/close    -> {ok}  the menu went away (Cancel, a tap outside, the key again)
//
// Only the owner's finger opens it. Agents use the same API with the same token, and an agent must never power the
// phone off (docs/SYSTEM.md, "Never"): the server opens the menu only while it reads the power key down itself
// (evtest --query on the pmic_pwrkey device; an agent cannot hold a physical key), and a power action needs the
// one-time nonce of that opening, valid 60 s. Nothing runs while the menu is closed: no timers, no key polling.
// Security review #68 (issue #1015): the key must be a real device (its sysfs path not under /devices/virtual, where
// a uinput device named pmic_pwrkey would sit), and the nonce is not on the event stream, which every token holder
// reads. The overlay asks for it: with the caller kind from server.mjs (ctx.from, peer.mjs) only the overlay and shell
// pages get it; without one (until that wiring lands) it is handed out once per opening, so a token holder that took
// it first leaves the owner's menu without one (the menu then says so) instead of sharing it quietly.

import fs from "node:fs";
import crypto from "node:crypto";
import { run, broadcast } from "./util.mjs";

const NONCE_MS = 60000;
let open = null;          // {nonce, at, given} while a menu is up

// The power key's evdev node (the PMIC's pwrkey), or null.
export function keyDevice(root = "/sys/class/input") {
  try {
    for (const d of fs.readdirSync(root)) {
      if (!d.startsWith("event")) continue;
      let name = "", real = "";
      try { name = fs.readFileSync(root + "/" + d + "/device/name", "utf8").trim(); real = fs.realpathSync(root + "/" + d); } catch { continue; }
      if (name === "pmic_pwrkey" && !real.includes("/devices/virtual/")) return "/dev/input/" + d;
    }
  } catch { /* no sysfs (the Mac harness) */ }
  return null;
}
// evtest --query exits 10 while the key is down, 0 while it is up.
async function keyDown() {
  const dev = keyDevice();
  if (!dev) return false;
  const r = await run("evtest", ["--query", dev, "EV_KEY", "KEY_POWER"], { timeout: 1500 });
  return r.code === 10;
}

export function state() { return { open: !!open && Date.now() - open.at < NONCE_MS }; }

export async function handle(p, method, b, url, ctx) {
  if (!p.startsWith("/api/system/power")) return undefined;
  if (method !== "POST") return p === "/api/system/power-menu" ? { ok: true, ...state() } : undefined;
  if (p === "/api/system/power-menu") {
    if (!(await keyDown())) return { ok: false, error: "the power key is not held" };
    open = { nonce: crypto.randomBytes(16).toString("hex"), at: Date.now(), given: false };
    console.log("power menu: opened by the power key");
    broadcast({ type: "power-menu", open: true });
    return { ok: true };
  }
  if (p === "/api/system/power-menu/nonce") {
    if (!open || Date.now() - open.at > NONCE_MS) return { ok: false, error: "the power menu is not open" };
    if (ctx && ctx.from) { if (ctx.from !== "overlay" && ctx.from !== "shell") return { ok: false, error: "only the phone's own pages" }; }
    else if (open.given) { console.log("power menu: the nonce was asked for twice"); return { ok: false, error: "already given" }; }
    open.given = true;
    return { ok: true, nonce: open.nonce };
  }
  if (p === "/api/system/power-menu/close") {
    if (open) console.log("power menu: closed");
    open = null;
    broadcast({ type: "power-menu", closed: true });
    return { ok: true };
  }
  if (p === "/api/system/power") {
    const action = b && b.action;
    if (action !== "poweroff" && action !== "restart") return { ok: false, error: "action is poweroff or restart" };
    if (!open || !b.nonce || b.nonce !== open.nonce || Date.now() - open.at > NONCE_MS) return { ok: false, error: "open the power menu with the power key first" };
    open = null;
    console.log("power menu: " + action);
    broadcast({ type: "power-menu", closed: true, action });
    // A moment for the pages to show "Powering off" before logind starts the shutdown. As the session's user:
    // logind's polkit rules allow the active local session to power off or reboot (no sudo, phone-sudo refuses it).
    setTimeout(() => {
      run("systemctl", [action === "restart" ? "reboot" : "poweroff"], { timeout: 10000 })
        .then((r) => { if (!r.ok) { console.log("power menu: systemctl failed: " + (r.err || r.code)); broadcast({ type: "power-menu", failed: action, error: (r.err || "").slice(0, 160) }); } });
    }, 600);
    return { ok: true };
  }
  return undefined;
}
// tests (shell/test/review69.test.mjs): an opening without the key, the menu's state
export const _test = { open: () => { open = { nonce: crypto.randomBytes(16).toString("hex"), at: Date.now(), given: false }; }, close: () => { open = null; } };
