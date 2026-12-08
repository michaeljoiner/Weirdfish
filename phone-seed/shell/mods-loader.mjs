// The server's mods loader (#274, docs/MODS-V2.md "Patch mods" level B and "Start guard"). phone-server starts as
//   node --import ./shell/mods-loader.mjs shell/server.mjs
// and this file, before any shell module loads, lays the built patch mods for the server's own modules
// (shell/**/*.mjs, shell/*.json imported as modules) over stock: the load hook (shell/mods-loader-hooks.mjs) returns
// the built source while the module's URL stays the stock path, so relative imports and import.meta.url don't change.
//
// It is stock and on the deny list (shell/modpatch.mjs DENY), and imports no shell module: a patch can't reach it.
// It reads what shell/mods.mjs built last time, mods/.built/<path> with its .manifest.json, and never builds.
//
// Start guard, outside the patched code: mods/boot.json counts starts with server patches that did not reach the
// healthy mark (an HTTP answer from the server) within 30 s; a start that didn't reach it ends the process after
// 30 s, so systemd starts it again. Two such starts in a row with the same patches and the third one starts stock,
// writing {fallback: {ids, at, reason}}; shell/mods.mjs then switches those mods off and tells the owner.
//
// Stock (no patch loaded): PHONE_MODS=off, the mods/STOCK file, the stock look (state.json stock:true), a built file
// whose stock file changed since the build (shell/mods.mjs builds again and asks for a restart), or any error here.
// What was loaded is in globalThis.__phoneModsLoader {loaded: {path: sha256}, ids, fallback, healthy, why}.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.PHONE_MODS_STOCK_DIR || path.join(HERE, ".."));
const DIR = process.env.PHONE_MODS_DIR || path.join(os.homedir(), ".local/share/phone/mods");
const BUILT = path.join(DIR, ".built");
const BOOT = path.join(DIR, "boot.json");
const START_MS = Number(process.env.PHONE_MODS_START_MS) || 30000;
const HEALTH_URL = process.env.PHONE_MODS_HEALTH_URL || "http://127.0.0.1:7777/";
const FAILS = 2;
// level B: the server's own modules (shell/modpatch.mjs ALLOW); the deny list is the build's, a built file is only
// ever one that passed it
const LEVEL_B = [/^shell\/(?:[^/]+\/)*[^/]+\.mjs$/, /^shell\/[^/]+\.json$/];
const PROTECTED = /^shell\/(?:mods[^/]*|modpatch\.mjs|mods-[^/]*)$/;

const info = { loaded: {}, ids: [], fallback: null, healthy: false, why: "" };
globalThis.__phoneModsLoader = info;
// node keys modules by the real path (symlinks resolved), as it resolves them
const real = (f) => { try { return fs.realpathSync(f); } catch { return f; } };
const log = (s) => console.log(`mods-loader: ${s}`);
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
function writeJSON(f, v) {
  try { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); const t = `${f}.tmp-${process.pid}`; fs.writeFileSync(t, JSON.stringify(v) + "\n"); fs.renameSync(t, f); }
  catch (e) { log(`can't write ${path.basename(f)}: ${e.message}`); }
}

// The built level B files that still sit on the stock they were built from -> {rel: {source, ids}} or null with why.
function wanted() {
  if (process.env.PHONE_MODS === "off") return { why: "PHONE_MODS=off" };
  if (fs.existsSync(path.join(DIR, "STOCK"))) return { why: "the STOCK file" };
  if (readJSON(path.join(DIR, "state.json"), {}).stock === true) return { why: "the stock look" };
  const man = readJSON(path.join(BUILT, ".manifest.json"), null);
  if (!man || !man.files) return { why: "" };
  const files = {};
  for (const [rel, e] of Object.entries(man.files)) {
    if (!LEVEL_B.some((re) => re.test(rel)) || PROTECTED.test(rel) || rel.split("/").some((s) => !s || s.startsWith("."))) continue;
    let st = null;
    try { st = fs.statSync(path.join(ROOT, rel)); } catch { /* gone */ }
    if (!st || st.size !== e.size || st.mtimeMs !== e.mtimeMs) return { why: `${rel} changed since the build` };   // all or none
    const source = fs.readFileSync(path.join(BUILT, rel), "utf8");
    if (e.sha && crypto.createHash("sha256").update(source).digest("hex") !== e.sha) return { why: `the built ${rel} doesn't match its build` };
    files[rel] = { source, ids: Array.isArray(e.ids) ? e.ids : [] };
  }
  return { files };
}

function register(map) {
  if (typeof module.registerHooks === "function") {
    return import("./mods-loader-hooks.mjs").then((h) => { h.setFiles(map); module.registerHooks({ load: h.load }); });
  }
  // older node: the hooks run on their own thread; their load is the async one
  module.register(new URL("./mods-loader-hooks.mjs", import.meta.url), { data: { files: map } });
  return Promise.resolve();
}
// The healthy mark: the server answers HTTP. Checked every second from the start; the count goes back to 0.
function watchHealth(key) {
  const t0 = Date.now();
  const tick = async () => {
    if (info.healthy) return;
    let ok = false;
    try { const r = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(2000) }); ok = r.status < 500; await r.arrayBuffer().catch(() => {}); } catch { /* not yet */ }
    if (ok) { info.healthy = true; writeJSON(BOOT, { key, fails: 0, healthyAt: new Date().toISOString() }); log(`healthy with ${info.ids.join(", ")}`); return; }
    if (Date.now() - t0 >= START_MS) { log(`no answer in ${Math.round(START_MS / 1000)} s with server patches (${info.ids.join(", ")}): stopping, the next start counts it`); process.exit(75); }
    setTimeout(tick, 1000).unref();
  };
  // unref'd: the server keeps the process alive, the guard doesn't
  setTimeout(tick, Math.min(1000, START_MS)).unref();
}

try {
  const w = wanted();
  if (!w.files || !Object.keys(w.files).length) {
    info.why = w.why || "no server patches";
    if (w.why) log(`stock: ${w.why}`);
    const b = readJSON(BOOT, null);
    if (b && b.fails && !b.fallback) writeJSON(BOOT, { key: "", fails: 0 });
  } else {
    const loaded = Object.fromEntries(Object.entries(w.files).map(([rel, f]) => [rel, crypto.createHash("sha256").update(f.source).digest("hex")]));
    const ids = [...new Set(Object.values(w.files).flatMap((f) => f.ids))].sort();
    const key = crypto.createHash("sha256").update(JSON.stringify(loaded)).digest("hex").slice(0, 16);
    const boot = readJSON(BOOT, {});
    const fails = boot.key === key ? Number(boot.fails) || 0 : 0;
    if (fails >= FAILS) {
      info.fallback = { ids, at: new Date().toISOString(), reason: "the phone's server did not start with it", files: Object.keys(loaded) };
      info.why = "start guard";
      writeJSON(BOOT, { key, fails: 0, fallback: info.fallback });
      log(`stock: the server did not start with ${ids.join(", ")} ${fails} times in a row`);
    } else {
      writeJSON(BOOT, { key, fails: fails + 1, at: new Date().toISOString(), ids });
      const map = Object.fromEntries(Object.entries(w.files).map(([rel, f]) => [pathToFileURL(real(path.join(ROOT, rel))).href, f.source]));
      await register(map);
      info.loaded = loaded;
      info.ids = ids;
      log(`server patches from ${ids.join(", ")}: ${Object.keys(loaded).join(", ")}`);
      watchHealth(key);
    }
  }
} catch (e) {
  info.loaded = {}; info.ids = [];
  info.why = `loader error: ${e.message}`;
  writeJSON(BOOT, { key: "", fails: 0 });
  log(`stock: ${e.message}`);
}
