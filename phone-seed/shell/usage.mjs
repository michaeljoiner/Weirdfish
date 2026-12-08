// Battery use by app, from CPU time. Each app runs in its own cgroup (app-NAME-PID.scope, see
// bin/app-run and docs/MEMORY.md), and cpu.stat holds its CPU time since it started. A baseline
// is saved when the charger is removed (notifications.mjs calls unplugged()), so the numbers read
// "since unplugged"; without one they read "since boot". Nothing runs between requests.
// Apps that were closed since the baseline are not counted (their cgroup is gone).
//   GET /api/battery/usage -> {since, sinceKind: unplugged|boot, totalSec, items: [{name, kind, sec, share}]}

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { STATE_DIR, readJSON } from "./util.mjs";

const CG = "/sys/fs/cgroup";
const USER = `${CG}/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service`;
const BASE = path.join(STATE_DIR, "usage-base.json");

const usec = (dir) => {
  try { return Number(fs.readFileSync(path.join(dir, "cpu.stat"), "utf8").match(/^usage_usec (\d+)/m)?.[1]) || 0; } catch { return 0; }
};
const subdirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };
const unescape = (s) => s.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

// Busy CPU time of the whole system in microseconds (USER_HZ is 100 on arm64).
function busyTotal() {
  try {
    const f = fs.readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
    const [user, nice, system, , , irq, softirq, steal] = f;
    return (user + nice + system + irq + softirq + (steal || 0)) * 10000;
  } catch { return 0; }
}

// Name= from a .desktop file (web apps are org.gnome.Epiphany.WebApp_<hash>)
function desktopName(id) {
  for (const dir of [path.join(os.homedir(), ".local/share/applications"), "/usr/share/applications"]) {
    try { return fs.readFileSync(path.join(dir, id + ".desktop"), "utf8").match(/^Name=(.+)$/m)?.[1]; } catch { /* next */ }
  }
  return null;
}

function pretty(name) {
  const n = unescape(name);
  const d = desktopName(n);
  if (d) return d;
  if (/^org\.|^com\.|^io\.|^net\./.test(n)) return n.split(".").pop().replace(/^./, (c) => c.toUpperCase());
  return n.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());
}

// Every cgroup we report: {key (cgroup path), name, kind}
function groups() {
  const out = [];
  const app = `${USER}/app.slice`;
  for (const d of subdirs(app)) {
    const m = d.match(/^app-(.+?)-\d+\.scope$/) || d.match(/^app-(?:flatpak-)?(.+?)(?:-\d+)?\.scope$/);
    if (m) out.push({ key: `${app}/${d}`, name: pretty(m[1]), kind: "app" });
    else if (/^phone-/.test(d)) out.push({ key: `${app}/${d}`, name: d === "phone-waydroid-session.service" ? "Android apps" : "Phone shell", kind: "system" });
    else out.push({ key: `${app}/${d}`, name: "Background services", kind: "system" });
  }
  for (const d of subdirs(`${USER}/session.slice`)) {
    const key = `${USER}/session.slice/${d}`;
    if (d === "phone-waydroid-session.service") out.push({ key, name: "Android apps", kind: "app" });
    else if (/^(pipewire|wireplumber|pipewire-pulse)/.test(d)) out.push({ key, name: "Audio", kind: "system" });
    else out.push({ key, name: "Background services", kind: "system" });
  }
  out.push({ key: `${USER}/init.scope`, name: "Background services", kind: "system" });
  for (const d of subdirs(CG)) {
    if (/^lxc\.payload\./.test(d)) out.push({ key: `${CG}/${d}`, name: "Android apps", kind: "app" });
  }
  // Hyprland and the session leader live in the session scope of user-1000.slice
  for (const d of subdirs(`${CG}/user.slice/user-${process.getuid()}.slice`)) {
    if (/^session-.*\.scope$/.test(d)) out.push({ key: `${CG}/user.slice/user-${process.getuid()}.slice/${d}`, name: "Display and compositor", kind: "system" });
  }
  out.push({ key: `${CG}/system.slice`, name: "System services", kind: "system" });
  return out;
}

function snapshot() {
  const cpu = {};
  for (const g of groups()) cpu[g.key] = usec(g.key);
  return { at: Date.now(), total: busyTotal(), cpu };
}

// Called when the charger is removed.
export function unplugged() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(BASE, JSON.stringify({ kind: "unplugged", ...snapshot() }));
  } catch { /* no state dir */ }
}

function bootTime() {
  try { return Date.now() - Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000; } catch { return null; }
}

function usage() {
  let base = readJSON(BASE, null);
  const boot = bootTime();
  if (!base || !base.at || (boot && base.at < boot)) base = { kind: "boot", at: boot, total: 0, cpu: {} };
  const now = snapshot();
  const total = Math.max(1, now.total - base.total);
  const by = new Map();
  let counted = 0;
  for (const g of groups()) {
    const d = Math.max(0, (now.cpu[g.key] || 0) - (base.cpu[g.key] || 0));
    counted += d;
    const k = g.name + "|" + g.kind;
    const cur = by.get(k) || { name: g.name, kind: g.kind, us: 0 };
    cur.us += d;
    by.set(k, cur);
  }
  const rest = Math.max(0, total - counted);
  by.set("Kernel|system", { name: "Kernel and drivers", kind: "system", us: rest });
  const items = [...by.values()].filter((x) => x.us >= 1e6)        // at least a second of CPU
    .map((x) => ({ name: x.name, kind: x.kind, sec: Math.round(x.us / 1e6), share: Math.round((x.us / total) * 1000) / 10 }))
    .sort((a, b) => b.sec - a.sec);
  return { ok: true, since: base.at, sinceKind: base.kind, totalSec: Math.round(total / 1e6), items };
}

export async function handle(p, method) {
  if (p === "/api/battery/usage" && method !== "POST") return usage();
  return undefined;
}
