// On-device translation (apps/translate, the Translate chip in Live Text). The engine is
// Bergamot, the Marian translator Firefox uses (MPL-2.0), as WebAssembly; the models are the
// browsermt/Mozilla int8 student models (about 21 MB per direction). Nothing leaves the phone
// when translating. Network use is only the download the owner starts per language.
// The worker (shell/translate-worker.cjs) starts on the first request and exits 90 s after the
// last one, so nothing runs while idle.
//
//   GET  /api/translate                 -> {ok, engine, target, languages:[{code, name, installed}], job}
//   POST /api/translate {text, from?, to?} -> {ok, text, from, to, detected, ms}; from "auto" or missing
//                                          guesses the language; to defaults to the saved target
//   POST /api/translate/target {code}   -> saves the default target language
//   POST /api/translate/install {code}  -> {ok}: downloads the engine (once) and both directions
//                                          (en<->code) in the background; event `translate {job}`
//   POST /api/translate/remove {code}   -> {ok}
// Files: ~/.local/share/phone/translate/{engine,models/<from><to>,settings.json}.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { STATE_DIR, ENV, ROOT, run, broadcast, readJSON, writeJSON } from "./util.mjs";

const DIR = path.join(STATE_DIR, "translate");
const ENGINE = path.join(DIR, "engine");
const MODELS = path.join(DIR, "models");
const SETTINGS = path.join(DIR, "settings.json");
const TARBALL = "https://registry.npmjs.org/@browsermt/bergamot-translator/-/bergamot-translator-0.4.9.tgz";
const INTEGRITY = "sha512-bNuuCwM/JnsIYQCKXcYKFT4Qc5vLMoB8Nbvz8ReIgs7xzebK8Sa+R8iEK8mLvNBe/WaZ6zrPaUQilLsRT/ea8Q==";
const REGISTRY = "https://bergamot.s3.amazonaws.com/models/index.json";
const LANGS = { en: "English", bg: "Bulgarian", cs: "Czech", de: "German", es: "Spanish", et: "Estonian", fr: "French", it: "Italian", pt: "Portuguese", ru: "Russian", uk: "Ukrainian" };

let job = null;   // {code, phase, done, total, error}
const engineOk = () => fs.existsSync(path.join(ENGINE, "bergamot-translator-worker.wasm")) && fs.existsSync(path.join(ENGINE, "bergamot-translator-worker.js"));
const pairOk = (p) => { try { return fs.readdirSync(path.join(MODELS, p)).some((f) => /^model/.test(f)); } catch { return false; } };
const installed = (code) => code === "en" || (pairOk("en" + code) && pairOk(code + "en"));
const settings = () => readJSON(SETTINGS, { target: "en" });

function state() {
  return {
    ok: true, engine: engineOk(), target: settings().target,
    languages: Object.entries(LANGS).map(([code, name]) => ({ code, name, installed: installed(code) })),
    job,
  };
}

// ---------- language guess (script, then stop words) ----------
const STOP = {
  en: "the and is are was of to in that it for with you this not on be have at",
  es: "el la los las que de y en es por un una con para no se del al lo como",
  fr: "le la les des est et que un une dans pour pas qui sur avec du au ce il",
  de: "der die das und ist nicht ein eine zu den mit von sich auf für dem ich es",
  it: "il lo la gli le che di e è un una per non con del della sono si nel",
  pt: "o a os as que de e é um uma para não com do da em se no na por",
  cs: "a je v se na to že s z do jsem by jako ale pro o tak ve",
  et: "ja on ei et see ka oli kui mis ta mida aga nii siis ning",
};
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(" "))]));
export function detect(text) {
  const s = text.slice(0, 2000);
  const cyr = (s.match(/[Ѐ-ӿ]/g) || []).length, lat = (s.match(/[A-Za-zÀ-ž]/g) || []).length;
  if (cyr > lat) {
    if (/[іїєґ]/i.test(s)) return "uk";
    if (/[ъ]/i.test(s) && !/[ыэё]/i.test(s)) return "bg";
    return "ru";
  }
  const words = s.replace(/\S+@\S+|https?:\/\/\S+|\b[\w-]+\.(com|org|net|io|dev|app)\S*/gi, " ").toLowerCase().match(/[\p{L}]+/gu) || [];
  let best = "en", score = 0;
  for (const [k, set] of Object.entries(STOPSETS)) {
    let n = 0;
    for (const w of words) if (set.has(w)) n++;
    if (k === "de" && /[ß]|\b\w+ung\b/.test(s)) n += 2;
    if (k === "es" && /[ñ¿¡]/.test(s)) n += 3;
    if (k === "pt" && /[ãõç]/.test(s)) n += 3;
    if (k === "fr" && /[êèàç]|\b(l|d|qu)'/.test(s)) n += 2;
    if (k === "cs" && /[ěščřžůň]/.test(s)) n += 4;
    if (k === "et" && /[õäöü]/.test(s) && !/ß/.test(s)) n += 1;
    if (n > score) { score = n; best = k; }
  }
  return score >= 2 ? best : "en";   // too little to tell: most text on this phone is English
}

// ---------- worker ----------
let worker = null;   // {proc, ready: Promise, pending: Map, buf}
let seq = 0;
function startWorker() {
  const proc = spawn("nice", ["-n", "5", process.execPath, path.join(ROOT, "shell/translate-worker.cjs")], {
    env: { ...ENV, TRANSLATE_DIR: DIR }, stdio: ["pipe", "pipe", "ignore"],
  });
  const w = { proc, pending: new Map(), buf: "" };
  w.ready = new Promise((resolve, reject) => { w.onReady = resolve; w.onFail = reject; });
  proc.stdout.on("data", (d) => {
    w.buf += d;
    let i;
    while ((i = w.buf.indexOf("\n")) >= 0) {
      const line = w.buf.slice(0, i); w.buf = w.buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id === 0) { m.ok ? w.onReady() : w.onFail(new Error(m.error)); continue; }
      const p = w.pending.get(m.id);
      if (p) { w.pending.delete(m.id); p(m); }
    }
  });
  proc.on("exit", () => {
    if (worker === w) worker = null;
    w.onFail(new Error("translator stopped"));
    for (const p of w.pending.values()) p({ ok: false, error: "translator stopped" });
  });
  proc.on("error", () => {});
  return w;
}
async function ask(from, to, text) {
  if (!worker) worker = startWorker();
  const w = worker;
  await w.ready;
  const id = ++seq;
  return new Promise((resolve) => {
    w.pending.set(id, resolve);
    w.proc.stdin.write(JSON.stringify({ id, from, to, text }) + "\n");
    setTimeout(() => { if (w.pending.has(id)) { w.pending.delete(id); resolve({ ok: false, error: "timed out" }); } }, 60000);
  });
}

async function translate(b) {
  const text = typeof b.text === "string" ? b.text.trim().slice(0, 20000) : "";
  if (!text) return { ok: false, error: "nothing to translate" };
  if (!engineOk()) return { ok: false, error: "No languages downloaded yet", needs: "engine" };
  const detected = !b.from || b.from === "auto";
  const from = detected ? detect(text) : b.from;
  let to = b.to && b.to !== "auto" ? b.to : settings().target || "en";
  if (to === from) to = from === "en" ? (Object.keys(LANGS).find((c) => c !== "en" && installed(c)) || "es") : "en";
  if (!LANGS[from] || !LANGS[to]) return { ok: false, error: "unknown language" };
  for (const c of [from, to]) if (!installed(c)) return { ok: false, error: LANGS[c] + " is not downloaded", needs: c, from, to, detected };
  const t0 = Date.now();
  let r;
  try { r = await ask(from, to, text); } catch (e) { r = { ok: false, error: e.message }; }
  return { ...r, from, to, detected, ms: Date.now() - t0 };
}

// ---------- downloads ----------
async function fetchBuf(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error("download failed (" + r.status + ")");
  return Buffer.from(await r.arrayBuffer());
}
const maybeGunzip = (b) => (b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b) : b);
const emit = () => broadcast({ type: "translate", job });

async function installEngine() {
  const tgz = await fetchBuf(TARBALL);
  const sum = "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64");
  if (sum !== INTEGRITY) throw new Error("engine checksum mismatch");
  const tmp = path.join(DIR, "engine.tmp");
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  await fsp.writeFile(path.join(tmp, "p.tgz"), tgz);
  const r = await run("tar", ["-xzf", path.join(tmp, "p.tgz"), "-C", tmp, "package/worker", "package/README.md"], { timeout: 60000 });
  if (!r.ok) throw new Error("could not unpack the engine");
  await fsp.rm(ENGINE, { recursive: true, force: true });
  await fsp.rename(path.join(tmp, "package/worker"), ENGINE);
  await fsp.writeFile(path.join(ENGINE, "LICENSE-NOTE"), "@browsermt/bergamot-translator 0.4.9, MPL-2.0, https://github.com/browsermt/bergamot-translator\n");
  await fsp.rm(tmp, { recursive: true, force: true });
}

async function installPair(reg, pair) {
  const entry = reg[pair];
  if (!entry) throw new Error("no model " + pair);
  const tmp = path.join(MODELS, pair + ".tmp");
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  for (const kind of ["vocab", "lex", "model"]) {
    const f = entry[kind];
    const buf = maybeGunzip(await fetchBuf(f.name));
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    if (f.expectedSha256Hash && sha !== f.expectedSha256Hash) throw new Error("checksum mismatch in " + path.basename(f.name));
    await fsp.writeFile(path.join(tmp, path.basename(f.name)), buf);
    job.done++; emit();
  }
  await fsp.rm(path.join(MODELS, pair), { recursive: true, force: true });
  await fsp.rename(tmp, path.join(MODELS, pair));
}

async function install(code) {
  if (job && !job.error && job.phase !== "done") return { ok: false, error: "a download is already running" };
  if (!LANGS[code] || code === "en") return { ok: false, error: "unknown language" };
  job = { code, phase: "starting", done: 0, total: 6 + (engineOk() ? 0 : 1), error: null };
  emit();
  (async () => {
    try {
      await fsp.mkdir(MODELS, { recursive: true });
      if (!engineOk()) { job.phase = "engine"; emit(); await installEngine(); job.done++; emit(); }
      job.phase = "models"; emit();
      const reg = JSON.parse(maybeGunzip(await fetchBuf(REGISTRY)).toString("utf8"));
      for (const pair of ["en" + code, code + "en"]) if (!pairOk(pair)) await installPair(reg, pair); else { job.done += 3; emit(); }
      job.phase = "done"; job.done = job.total;
    } catch (e) { job.error = e.message || String(e); job.phase = "failed"; }
    emit();
  })();
  return { ok: true, job };
}

export async function handle(p, method, b) {
  if (!p.startsWith("/api/translate")) return undefined;
  if (p === "/api/translate" && method === "GET") return state();
  if (method !== "POST") return undefined;
  if (p === "/api/translate") return translate(b);
  if (p === "/api/translate/target") {
    if (!LANGS[b.code]) return { ok: false, error: "unknown language" };
    fs.mkdirSync(DIR, { recursive: true });
    writeJSON(SETTINGS, { ...settings(), target: b.code });
    return state();
  }
  if (p === "/api/translate/install") return install(b.code);
  if (p === "/api/translate/remove") {
    if (!LANGS[b.code] || b.code === "en") return { ok: false, error: "unknown language" };
    if (worker) worker.proc.kill();
    for (const pair of ["en" + b.code, b.code + "en"]) await fsp.rm(path.join(MODELS, pair), { recursive: true, force: true });
    return state();
  }
  return undefined;
}
