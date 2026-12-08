// Haptics: the bridge from the home screen, the overlay and server events to
// phone-hapticd (shell/hapticd.py), which owns the vibration motor.
//   POST /api/haptic  {pattern}   tick tap click press thud success warning error notify
//                                 {pattern, test: true} plays even when haptics are off
// alert(pattern) for server modules: a ringing call (calls.mjs) vibrates even when haptics are off (#182);
// the switch is touch feedback only.
//   GET  /api/haptics             {enabled, keyboard, intensity}
//   POST /api/haptics {enabled?, keyboard?, intensity?}
// Settings live in settings.json under "haptics"; hapticd re-reads them on "reload".

import net from "node:net";
import path from "node:path";
import { settings, saveSettings, broadcast } from "./util.mjs";

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "phone-haptics.sock");
const DEFAULTS = { enabled: true, keyboard: true, intensity: 70 };
const PATTERNS = new Set(["tick", "tap", "click", "press", "thud", "success", "warning", "error", "notify"]);

// One long-lived connection; reconnect on the next message if it dropped.
let conn = null;
function send(line) {
  if (!conn || conn.destroyed) {
    conn = net.createConnection(SOCK);
    conn.on("error", () => { conn.destroy(); conn = null; });
  }
  conn.write(line + "\n");
}

export function haptics() {
  return { ...DEFAULTS, ...(settings.haptics || {}) };
}

// For other server modules (agent turn finished, charger plugged in, ...).
export function haptic(pattern) {
  if (PATTERNS.has(pattern)) send(pattern);
}
export function alert(pattern) {
  if (PATTERNS.has(pattern)) send("alert " + pattern);
}

export async function handle(p, method, b) {
  if (p === "/api/haptic") {
    if (method !== "POST") return undefined;
    if (!PATTERNS.has(b.pattern)) return { ok: false, error: `pattern is one of ${[...PATTERNS].join(", ")}` };
    send((b.test ? "test " : "") + b.pattern);
    return { ok: true };
  }
  if (p === "/api/haptics") {
    if (method === "POST") {
      const h = haptics();
      if (typeof b.enabled === "boolean") h.enabled = b.enabled;
      if (typeof b.keyboard === "boolean") h.keyboard = b.keyboard;
      if (b.intensity !== undefined) {
        const v = Math.round(Number(b.intensity));
        if (!Number.isFinite(v)) return { ok: false, error: "intensity is 0 to 100" };
        h.intensity = Math.min(100, Math.max(0, v));
      }
      settings.haptics = h;
      saveSettings();
      send("reload");
      broadcast({ type: "haptics", ...h });
      return { ok: true, ...h };
    }
    return haptics();
  }
  return undefined;
}
