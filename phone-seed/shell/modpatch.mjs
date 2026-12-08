// Patch mods: the engine (#270, docs/MODS-V2.md "Patch mods" and "How a patch mod is rebased over an OS update").
// Pure functions over files: no routes, no serving, no state of its own (steps #272, #274 and #275 use the built files).
//
// A patch part keeps, per file, the stock file it was made against and the file as the mod wants it:
//   <mod dir>/patch/base/<path>       the stock file the change was made on
//   <mod dir>/patch/changed/<path>    the file as the mod wants it
//   <mod dir>/patch/patch.diff        written from those two, for people and agents to read
//   <mod dir>/patch/history/<1..3>/{base,changed}/<path>   the last three pairs before a rebase (1 is the newest), so an
//                                     undone OS update finds the change that fitted the older stock
//
// Stock is never edited. rebase() fits one mod to the stock files as they are now; build() lays every enabled mod onto
// stock, oldest first, with a three-way merge (git merge-file: current, the mod's base, the mod's changed file). A mod is
// all or nothing over its files: one file that doesn't fit and the mod is left out whole, with a reason the owner reads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

// ---- limits, paths ----

export const LIMITS = { files: 20, fileBytes: 512 * 1024, totalBytes: 2 * 1024 * 1024, history: 3 };

// Where a patch may go (relative to ~/phone), with the level that uses the built file (docs/MODS-V2.md):
// A served by the file handler, B loaded by the server's loader, C started by the stock launcher.
const ALLOW = [
  [/^shell\/ui\/[^/].*$/, "A"], [/^apps\/[^/].*$/, "A"], [/^theme\/[^/].*$/, "A"],
  [/^shell\/(?:[^/]+\/)*[^/]+\.mjs$/, "B"], [/^shell\/[^/]+\.json$/, "B"],
  [/^shell\/[^/]+\.py$/, "C"], [/^hypr\/hyprland\.lua$/, "C"], [/^bin\/[^/]+$/, "C"], [/^systemd\/[^/]+\.(?:service|socket|timer|path)$/, "C"],
];
// Never patchable, kept in code: the mods system itself, the lock, passcode (and its eye, pwfield.js), fingerprint and confirm pages and their
// server halves, snapshots and updates, the agents' root. Patterns match the whole path.
export const DENY = [
  /^shell\/mods[^/]*$/, /^shell\/modpatch\.mjs$/, /^shell\/mods-[^/]*$/, /^shell\/ui\/mods[^/]*$/, /^bin\/phone-mod[^/]*$/,
  /^shell\/mods-loader[^/]*$/, /^bin\/phone-launch[^/]*$/,
  /^shell\/ui\/(?:passcode[^/]*|pwfield\.js|confirm\.[a-z]+|lock-fp\.js|settings-fingerprints\.js|settings-applock\.js|settings-agenttrust\.js|lock\.(?:html|js))$/,
  /^shell\/(?:lockpin|lockstate|authconfirm|agenttrust|confirmsheet|fprint|snap|updates|shell-update|agentsroot|peer|appport)\.mjs$/,
  /^bin\/phone-shell-update$/,
  /^shell\/(?:phone-locker|fprint-helper|alarmd)\.py$/, /^systemd\/phone-(?:locker|server|shell)\.(?:service|socket)$/,
  // the agents' virtual finger (it must keep refusing the confirm sheet) and the location privacy gate (#287)
  /^shell\/agentd\.py$/, /^bin\/phone-location-agent$/, /^systemd\/phone-(?:agentd|location-agent)\.service$/,
  // the drop-ins that start programs through the launcher
  /^systemd\/phone-[a-z-]+\.service\.d\/launch\.conf$/,
];

// Level C runs only where bin/phone-launch starts the program (#275, #287): program -> the unit to restart (or
// reload: "hyprctl" for the compositor's config, which `hyprctl reload` reads again without ending the session), a
// plain name, and the shell/ modules it imports (they load through the same launcher). A level C file not listed here
// builds but is "unbuilt" for the mod (it would have no effect). shell/test/phonelaunch.test.mjs checks the imports
// against the code. Each unit starts through a drop-in, systemd/<unit>.d/launch.conf (the unit files stay as they are).
export const LAUNCHED = {
  "shell/phone-shell.py": { unit: "phone-shell.service", name: "the home screen", with: ["shell/cameraview.py", "shell/gpuwatch.py", "shell/motion.py", "shell/motiond.py", "shell/tzwatch.py"] },
  "shell/idled.py": { unit: "phone-idled.service", name: "the screen timeout and battery saver", with: ["shell/audio_probe.py", "shell/refreshgov.py"] },
  "shell/rotate.py": { unit: "phone-rotate.service", name: "auto-rotate", with: [] },
  "shell/memd.py": { unit: "phone-memd.service", name: "the memory manager", with: ["shell/audio_probe.py", "shell/memd_policy.py"] },
  "shell/thermald.py": { unit: "phone-thermald.service", name: "the heat policy", with: [] },
  "shell/notifyd.py": { unit: "phone-notifyd.service", name: "the notification server", with: ["shell/tzwatch.py"] },
  "shell/hapticd.py": { unit: "phone-hapticd.service", name: "haptics", with: [] },
  "shell/autobright.py": { unit: "phone-autobright.service", name: "auto-brightness", with: ["shell/ssclight.py"] },
  "bin/phone-gyrod": { unit: "phone-gyrod.service", name: "the gyroscope service", with: [] },
  "bin/keyboard-theme": { unit: "phone-keyboard-theme.service", name: "the keyboard theme", with: [] },
  "hypr/hyprland.lua": { reload: "hyprctl", name: "the window manager", with: [] },
};
// A level C path -> every {program, unit, reload, name} that runs it (a module can be imported by several programs).
export function launchedAll(rel) {
  const out = [];
  for (const [prog, e] of Object.entries(LAUNCHED)) if (rel === prog || e.with.includes(rel)) out.push({ program: prog, unit: e.unit || null, reload: e.reload || null, name: e.name });
  return out;
}
// The first of them, or null.
export const launchedBy = (rel) => launchedAll(rel)[0] || null;
const BINARY = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|svgz|woff2?|ttf|otf|mp3|ogg|wav|flac|opus|m4a|mp4|webm|mkv|mov|pdf|zip|gz|xz|zst|bin|so|o|a|wasm)$/i;

// A path as given -> {ok, path, level} or {ok:false, error}. Relative to ~/phone, plain segments only.
export function checkPath(p) {
  const s = String(p ?? "");
  if (!s || s.length > 200 || s.startsWith("/") || s.includes("\\") || s.includes("\0")) return { ok: false, error: `not a path in ~/phone: ${JSON.stringify(s.slice(0, 60))}` };
  const segs = s.split("/");
  if (segs.some((x) => !x || x === "." || x === ".." || x.startsWith("."))) return { ok: false, error: `not a plain path: ${s}` };
  if (DENY.some((re) => re.test(s))) return { ok: false, code: "denied", error: `${s} is protected: the mods system, the lock, passcode and confirm pages, updates and snapshots can't be patched` };
  if (BINARY.test(s)) return { ok: false, error: `${s} is not a text file: change pictures and sounds through a mod's assets` };
  const a = ALLOW.find(([re]) => re.test(s));
  if (!a) return { ok: false, error: `${s} can't be patched: patches go to shell/, apps/, theme/, bin/, hypr/hyprland.lua and systemd/ user units` };
  return { ok: true, path: s, level: a[1] };
}

// Plain names of the OS's main files, for the reasons the owner reads: "the notification shade's code (overlay.js)".
const NAMES = {
  "shell/ui/app.js": "the home screen's code", "shell/ui/index.html": "the home screen", "shell/ui/style.css": "the home screen's style",
  "shell/ui/overlay.js": "the notification shade's code", "shell/ui/overlay.html": "the notification shade", "shell/ui/overlay.css": "the notification shade's style",
  "shell/ui/search.js": "search", "shell/ui/settings.js": "Settings", "shell/ui/homeedit.js": "home screen editing",
  "shell/server.mjs": "the phone's server", "shell/phone-shell.py": "the phone's shell", "shell/notifications.mjs": "notifications",
  "theme/app-kit.js": "the apps' shared code", "theme/app-kit.css": "the apps' shared style", "theme/theme.css": "the theme",
  "hypr/hyprland.lua": "the window manager's settings", "bin/idled.py": "the idle daemon",
};
export function plainName(p) {
  const base = path.posix.basename(p);
  if (NAMES[p]) return `${NAMES[p]} (${base})`;
  const app = /^apps\/([^/]+)\//.exec(p);
  if (app) return `the ${app[1]} app's code (${base})`;
  return base;
}
// a file's owner-facing "what" for "no longer fits the new version of ..."
const what = (p) => (NAMES[p] ? NAMES[p] : plainName(p));

// The owner-facing reasons (docs/MODS-V2.md, the table under "How a patch mod is rebased").
export const REASONS = {
  conflict: (p) => `The OS update changed the same lines of ${plainName(p)} that this mod changes.`,
  gone: (p) => `The OS no longer has the file this mod changes (${path.posix.basename(p)}).`,
  syntax: (p) => `This mod no longer fits the new version of ${what(p)}.`,
  denied: () => "The OS now protects the file this mod changes.",
  absorbed: () => "The OS now includes this change",
  overlap: (name) => `It changes the same lines as your mod ${name}.`,
};

// ---- small helpers ----

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 15000, maxBuffer: 8 << 20, ...opts }, (err, stdout, stderr) =>
    resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), missing: err && err.code === "ENOENT" }));
});
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "modpatch-"));
const readOr = (f, d = null) => { try { return fs.readFileSync(f, "utf8"); } catch { return d; } };
function writeFile(f, text) { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + ".tmp-" + process.pid; fs.writeFileSync(t, text); fs.renameSync(t, f); }
const pdir = (modDir) => path.join(modDir, "patch");
const isText = (s) => typeof s === "string" && !s.includes("\0");

// Three-way merge: current (where we are), base (what the mod started from), changed (what the mod wants).
// -> {ok:true, text} or {ok:false, conflict:true}
export async function merge3(current, base, changed) {
  if (base === changed) return { ok: true, text: current };       // the mod changes nothing here
  if (current === base) return { ok: true, text: changed };       // stock as the mod saw it: exactly its file
  if (current === changed) return { ok: true, text: current };
  const d = tmpDir();
  try {
    const [c, b, o] = ["current", "base", "changed"].map((n) => path.join(d, n));
    fs.writeFileSync(c, current); fs.writeFileSync(b, base); fs.writeFileSync(o, changed);
    const r = await run("git", ["merge-file", "-p", "-q", c, b, o]);
    if (r.code === 0) return { ok: true, text: r.stdout };
    if (r.code > 0) return { ok: false, conflict: true };
    throw new Error("git merge-file failed: " + (r.stderr || "exit " + r.code).trim().slice(0, 200));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// The same merge for a person to repair (phone-mod rebase, #277): the text with git's conflict markers
// (<<<<<<< the OS now / ||||||| the mod's base / ======= / >>>>>>> the mod) and whether it has any.
export async function mergeShow(current, base, changed) {
  const d = tmpDir();
  try {
    const [c, b, o] = ["current", "base", "changed"].map((n) => path.join(d, n));
    fs.writeFileSync(c, current); fs.writeFileSync(b, base); fs.writeFileSync(o, changed);
    const r = await run("git", ["merge-file", "-p", "-q", "--diff3", "-L", "the OS now", "-L", "the mod's base", "-L", "the mod", c, b, o]);
    if (r.code < 0) throw new Error("git merge-file failed: " + (r.stderr || "exit " + r.code).trim().slice(0, 200));
    return { conflict: r.code > 0, text: r.stdout };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// A unified diff (git diff, diff -u, or a mod's patch.diff) applied to stock -> {ok, files: {path: changed}} or
// {ok:false, error}. Paths with a/ and b/ prefixes or without. Only changes to files stock has: a new, deleted or
// renamed file needs a stock change.
export async function applyDiff(diff, stock) {
  const text = String(diff || "");
  if (!text.trim()) return { ok: false, error: "the diff is empty" };
  if (Buffer.byteLength(text) > LIMITS.totalBytes) return { ok: false, error: `a diff is ${LIMITS.totalBytes / 1024 / 1024} MB at most` };
  const heads = [...text.matchAll(/^--- (\S+)[^\n]*\n\+\+\+ (\S+)/gm)].map((m) => [m[1], m[2]]);
  if (!heads.length) return { ok: false, error: "not a unified diff (no --- and +++ lines)" };
  if (/^(?:new|deleted) file mode |^rename (?:from|to) |^GIT binary patch/m.test(text) || heads.some(([a, b]) => a === "/dev/null" || b === "/dev/null"))
    return { ok: false, error: "the diff adds, deletes, renames or changes a binary file: that needs a stock change" };
  const strip = heads.every(([a, b]) => a.startsWith("a/") && b.startsWith("b/")) ? 1 : 0;
  const names = [];
  for (const [a, b] of heads) {
    const p = strip ? b.slice(2) : b;
    if ((strip ? a.slice(2) : a) !== p) return { ok: false, error: `the diff renames ${p}: that needs a stock change` };
    if (!names.includes(p)) names.push(p);
  }
  if (names.length > LIMITS.files) return { ok: false, error: `a patch changes ${LIMITS.files} files at most` };
  const d = tmpDir();
  try {
    for (const p of names) {
      const c = checkPath(p);
      if (!c.ok) return { ok: false, code: "refused-paths", refused: [{ path: p, error: c.error }], error: `${c.error}; this needs a stock change` };
      const now = stock(p);
      if (now == null) return { ok: false, error: `${p} is not in the OS: a new file needs a stock change` };
      writeFile(path.join(d, p), now);
    }
    fs.writeFileSync(path.join(d, ".mod.diff"), text.endsWith("\n") ? text : text + "\n");
    const r = await run("git", ["apply", `-p${strip}`, "--whitespace=nowarn", "--recount", ".mod.diff"], { cwd: d });
    if (r.code !== 0) return { ok: false, error: "the diff does not apply to the OS as it is now: " + (r.stderr || "").trim().split("\n").slice(0, 3).join("; ").slice(0, 300) };
    return { ok: true, files: Object.fromEntries(names.map((p) => [p, readOr(path.join(d, p), "")])) };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// ---- syntax checks per file type ----

function cssBalanced(src) {
  let depth = 0, q = null;
  const s = src.replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\/\*/.test(s)) return "a comment is not closed";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; else if (c === "\n") return "a string is not closed"; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth < 0) return "a } has no {"; }
  }
  return q ? "a string is not closed" : depth ? "a { is not closed" : null;
}
function htmlBalanced(src) {
  for (const tag of ["script", "style", "template", "textarea"]) {
    const open = (src.match(new RegExp(`<${tag}\\b`, "gi")) || []).length, close = (src.match(new RegExp(`</${tag}\\s*>`, "gi")) || []).length;
    if (open !== close) return `<${tag}> opened ${open} and closed ${close} times`;
  }
  if (/<\/?[a-zA-Z][^<>]*$/.test(src)) return "a tag is not closed";
  return null;
}
async function nodeCheck(text, module) {
  const d = tmpDir();
  try {
    // module code is checked as .mjs: a .js check runs it as a script and misses a name declared twice
    const f = path.join(d, module ? "x.mjs" : "x.cjs");
    fs.writeFileSync(f, text);
    const r = await run(process.execPath, ["--check", f]);
    return r.code === 0 ? null : firstLine(r.stderr);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
async function pyCheck(text) {
  const d = tmpDir();
  try {
    const f = path.join(d, "x.py");
    fs.writeFileSync(f, text);
    const r = await run(process.env.PHONE_PYTHON || "python3", ["-c", "import sys,py_compile; py_compile.compile(sys.argv[1], doraise=True)", f]);
    if (r.missing) return null;                        // no python here: the launcher's own start check catches it
    return r.code === 0 ? null : firstLine(r.stderr);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// hypr/hyprland.lua is also run by Hyprland itself (#287): `Hyprland --verify-config` loads it as the compositor would
// (a call to something that isn't there fails here, not at the next reload) without starting a compositor. Loading
// runs the file's top-level code, so it goes through a wrapper that turns commands and writes into no-ops first.
const VERIFY_WRAPPER = (f) => `-- phone mods: checking a patched hyprland.lua (shell/modpatch.mjs)
PHONE_CONFIG_PATCHED = true
hl.exec_cmd = function() end
os.execute = function() return nil end
os.remove = function() return nil end
os.rename = function() return nil end
io.popen = function() return nil end
local open = io.open
io.open = function(p, m) if m and m:find("[wa+]") then return nil, "read only while checking" end return open(p, m) end
dofile(${JSON.stringify(f)})
`;
async function luaCheck(text, p) {
  const d = tmpDir();
  try {
    const f = path.join(d, "x.lua");
    fs.writeFileSync(f, text);
    const r = await run("luac", ["-p", f]);
    const name = path.posix.basename(p || "x.lua");
    if (!r.missing && r.code !== 0) return firstLine(r.stderr.replaceAll(f, name).replace(/^luac:\s*/, ""));   // no luac here: skipped, as the design says
    if (p !== "hypr/hyprland.lua") return null;
    fs.writeFileSync(path.join(d, "check.lua"), VERIFY_WRAPPER(f));
    const v = await run(process.env.PHONE_HYPRLAND || "Hyprland", ["--verify-config", "-c", path.join(d, "check.lua")], { timeout: 20000 });
    if (v.missing) return null;                        // no Hyprland here (tests, a Mac): the launcher's fallback still holds
    if (v.code === 0) return null;
    const res = (v.stdout + "\n" + v.stderr).split("Config parsing result:").pop();
    return firstLine(res.replace(/\x1b\[[0-9;]*m/g, "").replaceAll(f, name).replace(/stack traceback:[\s\S]*/, ""));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
async function shCheck(text, shell) {
  const d = tmpDir();
  try {
    const f = path.join(d, "x.sh");
    fs.writeFileSync(f, text);
    const r = await run(shell, ["-n", f]);
    if (r.missing) return null;
    return r.code === 0 ? null : firstLine(r.stderr);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
const firstLine = (s) => String(s).split("\n").map((x) => x.trim()).filter((x) => x && !/^at |^Node\.js v/.test(x)).slice(0, 2).join(" ").slice(0, 200) || "it doesn't parse";
const looksModule = (t) => /^\s*(?:import\s*[\w{*"'(]|export\s)/m.test(t);

// -> null when the file parses for its type, else a short message (for logs and agents, not the owner)
export async function syntaxCheck(p, text) {
  if (!isText(text)) return "not a text file";
  const ext = path.posix.extname(p).toLowerCase();
  if (ext === ".mjs") return nodeCheck(text, true);
  if (ext === ".js") return nodeCheck(text, looksModule(text));
  if (ext === ".cjs") return nodeCheck(text, false);
  if (ext === ".json") { try { JSON.parse(text); return null; } catch (e) { return e.message.slice(0, 200); } }
  if (ext === ".css") return cssBalanced(text);
  if (ext === ".html" || ext === ".htm") return htmlBalanced(text);
  if (ext === ".py") return pyCheck(text);
  if (ext === ".lua") return luaCheck(text, p);
  // bin/* and others: by the shebang
  const bang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
  const prog = bang ? path.posix.basename(bang[1] === "/usr/bin/env" || bang[1].endsWith("/env") ? bang[2] || "" : bang[1]) : "";
  if (/^python/.test(prog)) return pyCheck(text);
  if (prog === "node") return nodeCheck(text.replace(/^#!.*\n/, "\n"), looksModule(text));
  if (prog === "sh" || prog === "bash" || prog === "dash") return shCheck(text, prog === "sh" ? "sh" : prog);
  return null;                                       // a unit file or another text: nothing to run
}

// ---- storing a patch part ----

// files: {path: {base, changed}} -> {ok, files:[paths]} or {ok:false, error}. Checks paths and limits, writes base/,
// changed/ and patch.diff into <modDir>/patch (a fresh part: history cleared).
export async function writePart(modDir, files) {
  const entries = Object.entries(files || {});
  if (!entries.length) return { ok: false, error: "a patch needs at least one file" };
  if (entries.length > LIMITS.files) return { ok: false, error: `a patch changes ${LIMITS.files} files at most` };
  let total = 0;
  for (const [p, f] of entries) {
    const c = checkPath(p);
    if (!c.ok) return c;
    if (!f || !isText(f.base) || !isText(f.changed)) return { ok: false, error: `${p}: base and changed must be text` };
    if (f.base === f.changed) return { ok: false, error: `${p}: the changed file is the same as stock` };
    const n = Math.max(Buffer.byteLength(f.base), Buffer.byteLength(f.changed));
    if (n > LIMITS.fileBytes) return { ok: false, error: `${p} is over ${LIMITS.fileBytes / 1024} KB` };
    total += n;
  }
  if (total > LIMITS.totalBytes) return { ok: false, error: `a patch is ${LIMITS.totalBytes / 1024 / 1024} MB at most` };
  const dir = pdir(modDir);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [p, f] of entries) { writeFile(path.join(dir, "base", p), f.base); writeFile(path.join(dir, "changed", p), f.changed); }
  writeFile(path.join(dir, "patch.diff"), await diffOf(Object.fromEntries(entries)));
  return { ok: true, files: entries.map(([p]) => p).sort() };
}

// -> {files: {path: {base, changed}}, history: [{files: {path: {base, changed}}}]} (history newest first), or null
export function readPart(modDir) {
  const dir = pdir(modDir);
  const list = listFiles(path.join(dir, "changed"));
  if (!list.length) return null;
  const pairs = (root) => Object.fromEntries(listFiles(path.join(root, "changed")).map((p) => [p, { base: readOr(path.join(root, "base", p), ""), changed: readOr(path.join(root, "changed", p), "") }]));
  const history = [];
  for (let k = 1; k <= LIMITS.history; k++) { const h = path.join(dir, "history", String(k)); if (fs.existsSync(h)) history.push({ files: pairs(h) }); }
  return { files: pairs(dir), history };
}
function listFiles(root, rel = "") {
  let out = [];
  let ents = [];
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const r = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) out = out.concat(listFiles(root, r));
    else if (e.isFile() && !e.name.includes(".tmp-")) out.push(r);
  }
  return out.sort();
}

// patch.diff: unified diffs from git diff --no-index, a/<path> and b/<path>
export async function diffOf(files) {
  const d = tmpDir();
  try {
    const out = [];
    for (const [p, f] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
      writeFile(path.join(d, "a", p), f.base); writeFile(path.join(d, "b", p), f.changed);
      const r = await run("git", ["diff", "--no-index", "--no-color", "--no-prefix", "--", "a/" + p, "b/" + p], { cwd: d });
      out.push(r.stdout);
    }
    return out.join("");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// ---- fitting one mod to stock ----

// Reads stock through stock(path) -> text or null (gone). Default: files under root.
export const stockFrom = (root) => (p) => readOr(path.join(root, p));

// rebase(mod, stock) -> the mod against the stock files as they are now; nothing is written.
//   {state: "kept"}                         stock is the mod's base everywhere
//   {state: "rebased", files, restored?}    fits: files is {path: {base, changed}} to keep (restored: from history)
//   {state: "absorbed", reason}             stock already has the change (every file)
//   {state: "suspended", why, path, reason} conflict | gone | syntax | denied, and the reason the owner reads
// mod: {files: {path: {base, changed}}, history?: [{files}]} as readPart returns it.
export async function rebase(mod, stock) {
  const out = {};
  let changed = false, restored = false, absorbed = 0;
  const n = Object.keys(mod.files).length;
  for (const [p, f] of Object.entries(mod.files)) {
    const c = checkPath(p);
    if (!c.ok) return { state: "suspended", why: "denied", path: p, reason: REASONS.denied(p) };
    const now = stock(p);
    if (now == null) return { state: "suspended", why: "gone", path: p, reason: REASONS.gone(p) };
    // 1. stock is the base: nothing to do
    if (now === f.base) { out[p] = f; continue; }
    // stock already is the changed file (the OS took the same change)
    if (now === f.changed) { absorbed++; out[p] = f; continue; }
    // 2. stock is one of the last bases (an undone update): its changed file, no merge
    const old = (mod.history || []).map((h) => h.files[p]).find((x) => x && x.base === now);
    if (old) { out[p] = old; changed = true; restored = true; continue; }
    // 3. merge onto the new stock
    const m = await merge3(now, f.base, f.changed);
    if (!m.ok) return { state: "suspended", why: "conflict", path: p, reason: REASONS.conflict(p) };
    if (m.text === now) { absorbed++; out[p] = f; continue; }
    const bad = await syntaxCheck(p, m.text);
    if (bad) return { state: "suspended", why: "syntax", path: p, reason: REASONS.syntax(p), detail: bad };
    out[p] = { base: now, changed: m.text };
    changed = true;
  }
  if (absorbed === n) return { state: "absorbed", reason: REASONS.absorbed() };
  if (!changed) return { state: "kept" };
  return { state: "rebased", files: out, ...(restored ? { restored: true } : {}) };
}

// Keeps a rebase: the new pairs become base/ and changed/, the old pair goes to history (the last three kept), and
// patch.diff is written again. A restored pair (an undone update) is taken out of history so it isn't kept twice.
export async function commitRebase(modDir, files) {
  const dir = pdir(modDir);
  const cur = readPart(modDir);
  if (!cur) throw new Error("no patch part in " + modDir);
  const hist = path.join(dir, "history");
  const keep = [cur, ...cur.history.map((h) => ({ files: h.files }))]
    .filter((h) => !Object.entries(files).every(([p, f]) => h.files[p] && h.files[p].base === f.base && h.files[p].changed === f.changed))
    .slice(0, LIMITS.history);
  const staging = path.join(dir, "history.new");
  fs.rmSync(staging, { recursive: true, force: true });
  keep.forEach((h, i) => { for (const [p, f] of Object.entries(h.files)) { writeFile(path.join(staging, String(i + 1), "base", p), f.base); writeFile(path.join(staging, String(i + 1), "changed", p), f.changed); } });
  fs.rmSync(hist, { recursive: true, force: true });
  if (fs.existsSync(staging)) fs.renameSync(staging, hist);
  for (const [p, f] of Object.entries(files)) { writeFile(path.join(dir, "base", p), f.base); writeFile(path.join(dir, "changed", p), f.changed); }
  writeFile(path.join(dir, "patch.diff"), await diffOf(files));
}

// ---- building ----

// build(mods, stock) -> every patched file with all the enabled mods that fit laid on it, oldest first.
//   mods: [{id, name, files, history?}] in order (oldest first), enabled ones only.
//   -> {files: {path: text}, results: {id: {state, reason?, why?, path?, files?}}}
// Each mod is first fitted to stock (rebase above; a fitted mod builds from its new pair). Then each file is merged,
// mod by mod; a mod whose change meets an earlier mod's on the same lines is left out whole ("overlap") and the build
// runs again without it, so a mod is never half applied. Built files are syntax checked; a file that fails leaves out
// the last mod that touched it.
export async function build(mods, stock) {
  const results = {};
  const fitted = [];
  for (const m of mods) {
    const r = await rebase(m, stock);
    results[m.id] = r;
    if (r.state === "kept") fitted.push({ ...m });
    else if (r.state === "rebased") fitted.push({ ...m, files: r.files });
  }
  let live = fitted;
  for (let round = 0; round <= mods.length; round++) {
    const files = {}, last = {};
    let out = null;
    for (const m of live) {
      const next = {};
      for (const [p, f] of Object.entries(m.files)) {
        const cur = p in files ? files[p] : stock(p);
        const r = await merge3(cur, f.base, f.changed);
        if (!r.ok) { out = { id: m.id, why: "overlap", path: p, with: await meets(live, m, p, f, stock) || last[p] }; break; }
        next[p] = r.text;
      }
      if (out) break;
      for (const [p, t] of Object.entries(next)) { files[p] = t; last[p] = m.id; }
    }
    if (!out) {
      for (const [p, t] of Object.entries(files)) {
        const bad = await syntaxCheck(p, t);
        if (bad) { out = { id: last[p], why: "syntax", path: p, detail: bad }; break; }
      }
    }
    if (!out) return { files, results };
    const other = out.with ? mods.find((x) => x.id === out.with) : null;
    results[out.id] = { state: "suspended", why: out.why, path: out.path,
      reason: out.why === "overlap" ? REASONS.overlap(other ? other.name || other.id : "another mod") : REASONS.syntax(out.path), ...(out.detail ? { detail: out.detail } : {}) };
    live = live.filter((m) => m.id !== out.id);
  }
  throw new Error("build did not settle");
}

// The earlier mod whose change on p meets m's: the first one that, laid alone on stock, m can't merge onto.
async function meets(live, m, p, f, stock) {
  for (const o of live) {
    if (o === m) break;
    const of = o.files[p];
    if (!of) continue;
    const one = await merge3(stock(p), of.base, of.changed);
    if (one.ok && !(await merge3(one.text, f.base, f.changed)).ok) return o.id;
  }
  return null;
}

// When a patch mod is made or changed: would it build with the enabled ones? -> null or the reason it can't.
export async function checkNew(mod, enabled, stock) {
  const r = await build([...enabled, mod], stock);
  const mine = r.results[mod.id];
  return mine && mine.state === "suspended" ? mine.reason : null;
}
