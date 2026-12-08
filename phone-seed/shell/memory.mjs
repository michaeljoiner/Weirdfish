// Memory page and app memory manager bridge (daemon: shell/memd.py, policy: docs/MEMORY.md).
//   GET  /api/memory                 system memory, zram, apps with state, closed apps, settings
//   POST /api/memory/settings {freeze?: bool, allow?: [class], allowApp?: {class, on}}
//   POST /api/memory/free            close every background app that is not exempt
//   POST /api/memory/thaw {target}   wake a frozen app (cgroup, class or window address)
//   POST /api/memory/reopen {id}     relaunch a closed app card ("k-...")
//   POST /api/memory/forget {id}     drop a closed app card
// phone-memd listens on $XDG_RUNTIME_DIR/phone-memd.sock (one JSON line in, one out). When it
// is not running the page still shows memory and zram, with no apps.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { cleanExec, desktopForClass } from "./icons.mjs";

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "phone-memd.sock");

export function ask(req, timeout = 2500) {
  return new Promise((resolve) => {
    const s = net.createConnection(SOCK);
    let buf = "", done = false;
    const end = (v) => { if (!done) { done = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeout, () => end(null));
    s.on("error", () => end(null));
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => { buf += d; if (buf.includes("\n")) { try { end(JSON.parse(buf)); } catch { end(null); } } });
    s.on("close", () => end(null));
  });
}

// Fire and forget for hot paths (focus, switcher): never delays the caller.
const poke = (req) => { ask(req, 800).catch(() => {}); };
export const thawWindow = (address) => poke({ cmd: "thaw", target: address });
export const thawRecent = () => poke({ cmd: "thaw-recent" });

let launcher = null;
export const setLauncher = (fn) => { launcher = fn; };

const readInt = (f) => { try { return parseInt(fs.readFileSync(f, "utf8"), 10) || 0; } catch { return 0; } };

function system() {
  const m = {};
  try {
    for (const l of fs.readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const [k, v] = l.split(":");
      if (v) m[k] = parseInt(v, 10) * 1024;
    }
  } catch { /* not linux */ }
  const mm = (() => { try { return fs.readFileSync("/sys/block/zram0/mm_stat", "utf8").trim().split(/\s+/).map(Number); } catch { return null; } })();
  const zram = mm && mm.length > 2 ? {
    disksize: readInt("/sys/block/zram0/disksize"), orig: mm[0], compr: mm[1], used: mm[2],
    ratio: mm[1] ? Math.round((mm[0] / mm[1]) * 100) / 100 : null,
  } : null;
  return {
    total: m.MemTotal || 0, available: m.MemAvailable || 0,
    swapTotal: m.SwapTotal || 0, swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0), zram,
  };
}

const nameOf = (cls) => desktopForClass(cls)?.name || cls;

export async function overview() {
  const st = await ask({ cmd: "status" });
  const sys = system();
  const out = { memd: !!st, ...sys, psi: st?.psi || null, low: st?.low || null, counters: st?.counters || null,
    settings: st?.settings || { freeze: true, allow: [] }, apps: [], killed: [] };
  if (!st) return out;
  const allow = new Set(out.settings.allow || []);
  out.apps = (st.apps || []).map((a) => ({
    id: a.id, class: a.class, name: nameOf(a.class), state: a.state, mem: a.mem, swap: a.swap,
    lastUsedAgo: a.lastUsedAgo, exempt: a.exempt, allowed: allow.has(a.class), audio: a.audio,
    title: a.windows?.[0]?.title || "",
  }));
  for (const cls of allow) if (!out.apps.some((a) => a.class === cls)) {
    out.apps.push({ id: "allow:" + cls, class: cls, name: nameOf(cls), state: "closed", mem: 0, swap: 0, lastUsedAgo: null, exempt: "allowed", allowed: true });
  }
  out.killed = killedCards(st);
  return out;
}

// Closed apps as switcher cards (same shape as server.mjs windows(), plus killed: true).
export function killedCards(st) {
  return (st?.killed || []).map((k) => ({
    id: k.id, title: k.title, class: k.class, name: nameOf(k.class), workspace: null, killed: true,
    thumb: k.thumb ? `/thumbs/${k.thumb}?v=${Math.round(k.at * 1000)}` : null,
  }));
}
export async function closedCards() { return killedCards(await ask({ cmd: "status" }, 1200)); }

export async function reopen(id) {
  const st = await ask({ cmd: "status" });
  const k = (st?.killed || []).find((x) => x.id === id);
  if (!k) return { ok: false, error: "no such closed app", code: 404 };
  let cmd = k.cmd, appId = k.appId || undefined;
  if (!cmd) {
    const d = desktopForClass(k.class);
    if (d) { cmd = cleanExec(d.exec); appId = d.id; }
  }
  if (!cmd) cmd = k.class;
  if (!cmd || !launcher) return { ok: false, error: "no launch command for that app", code: 400 };
  launcher(cmd, appId);
  await ask({ cmd: "forget", id });
  return { ok: true };
}

export async function handle(p, method, b) {
  if (!p.startsWith("/api/memory")) return undefined;
  if (p === "/api/memory" && method === "GET") return overview();
  if (method !== "POST") return undefined;
  if (p === "/api/memory/settings") {
    const req = { cmd: "set" };
    if (typeof b.freeze === "boolean") req.freeze = b.freeze;
    if (Array.isArray(b.allow)) req.allow = b.allow.map(String);
    if (b.allowApp && typeof b.allowApp.class === "string") {
      const cur = (await ask({ cmd: "status" }))?.settings?.allow || [];
      const cls = b.allowApp.class.toLowerCase();
      req.allow = [...new Set(b.allowApp.on ? [...cur, cls] : cur.filter((c) => c !== cls))];
    }
    const r = await ask(req);
    return r || { ok: false, error: "phone-memd is not running" };
  }
  if (p === "/api/memory/free") return (await ask({ cmd: "free" })) || { ok: false, error: "phone-memd is not running" };
  if (p === "/api/memory/thaw") return (await ask({ cmd: "thaw", target: String(b.target || "") })) || { ok: false };
  if (p === "/api/memory/forget") return (await ask({ cmd: "forget", id: String(b.id || "") })) || { ok: false };
  if (p === "/api/memory/reopen") { const r = await reopen(String(b.id || "")); return r; }
  return undefined;
}
