// On-device translation worker: Bergamot (the Marian engine Firefox uses, MPL-2.0) compiled to
// WebAssembly, run in Node. Started by shell/translate.mjs only when something asks for a
// translation; it exits after IDLE_MS without a request, so nothing stays in memory.
// Protocol: one JSON object per line on stdin {id, from, to, text}, answer on stdout
// {id, ok, text?, error?, ms}. Engine files in $DIR/engine, models in $DIR/models/<from><to>/
// (vocab*.spm, lex*.bin, model*.bin), all fetched by shell/translate.mjs on the owner's request.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const DIR = process.env.TRANSLATE_DIR || path.join(require("node:os").homedir(), ".local/share/phone/translate");
const ENGINE = path.join(DIR, "engine");
const IDLE_MS = +(process.env.TRANSLATE_IDLE_MS || 90000);

const GEMM = {
  int8_prepare_a: "int8PrepareAFallback", int8_prepare_b: "int8PrepareBFallback",
  int8_prepare_b_from_transposed: "int8PrepareBFromTransposedFallback",
  int8_prepare_b_from_quantized_transposed: "int8PrepareBFromQuantizedTransposedFallback",
  int8_prepare_bias: "int8PrepareBiasFallback", int8_multiply_and_add_bias: "int8MultiplyAndAddBiasFallback",
  int8_select_columns_of_b: "int8SelectColumnsOfBFallback",
};

function loadModule() {
  return new Promise((resolve, reject) => {
    const wasm = fs.readFileSync(path.join(ENGINE, "bergamot-translator-worker.wasm"));
    const Module = {
      print: () => {}, printErr: () => {},
      instantiateWasm(info, accept) {
        const gemm = Object.fromEntries(Object.entries(GEMM).map(([k, n]) => [k, (...a) => Module.asm[n](...a)]));
        WebAssembly.instantiate(wasm, { ...info, wasm_gemm: gemm }).then(({ instance }) => accept(instance)).catch(reject);
        return {};
      },
      onRuntimeInitialized: () => resolve(Module),
    };
    global.Module = Module;
    const glue = fs.readFileSync(path.join(ENGINE, "bergamot-translator-worker.js"), "utf8");
    (0, eval)(glue);   // emscripten glue, global scope (it reads the global Module)
  });
}

let M = null, service = null;
const models = new Map();   // "enes" -> TranslationModel

function aligned(buf, align) {
  const mem = new M.AlignedMemory(buf.byteLength, align);
  mem.getByteArrayView().set(new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return mem;
}

function model(pair) {
  if (models.has(pair)) return models.get(pair);
  const dir = path.join(DIR, "models", pair);
  const files = fs.readdirSync(dir);
  const pick = (re) => { const f = files.find((x) => re.test(x)); if (!f) throw new Error("model files missing for " + pair); return fs.readFileSync(path.join(dir, f)); };
  const vocabs = new M.AlignedMemoryList();
  vocabs.push_back(aligned(pick(/^vocab.*\.spm$/), 64));
  const config = [
    "beam-size: 1", "normalize: 1.0", "word-penalty: 0", "cpu-threads: 0", "gemm-precision: int8shiftAlphaAll",
    "skip-cost: true", "alignment: soft", "quiet: true", "quiet-translation: true", "max-length-break: 128",
    "mini-batch-words: 1024", "workspace: 128", "max-length-factor: 2.0",
  ].join("\n") + "\n";
  const m = new M.TranslationModel(config, aligned(pick(/^model.*\.bin$/), 256), aligned(pick(/^lex.*\.bin$/), 64), vocabs, null);
  models.set(pair, m);
  return m;
}

const has = (pair) => fs.existsSync(path.join(DIR, "models", pair));

function translate(from, to, text) {
  const input = new M.VectorString();
  const opts = new M.VectorResponseOptions();
  // One request per paragraph keeps line breaks; Marian splits sentences inside each.
  const paras = text.split(/\n/);
  for (const p of paras) { input.push_back(p); opts.push_back({ alignment: false, html: false, qualityScores: false }); }
  let res;
  if (has(from + to)) res = service.translate(model(from + to), input, opts);
  else if (from !== "en" && to !== "en" && has(from + "en") && has("en" + to)) res = service.translateViaPivoting(model(from + "en"), model("en" + to), input, opts);
  else { input.delete(); opts.delete(); throw new Error("no model for " + from + " to " + to); }
  const out = [];
  for (let i = 0; i < res.size(); i++) out.push(res.get(i).getTranslatedText());
  input.delete(); opts.delete(); res.delete && res.delete();
  return out.join("\n");
}

let idle = null;
function arm() { clearTimeout(idle); idle = setTimeout(() => process.exit(0), IDLE_MS); }

(async () => {
  arm();
  const t0 = Date.now();
  try { M = await loadModule(); service = new M.BlockingService({ cacheSize: 0 }); }
  catch (e) { process.stdout.write(JSON.stringify({ id: 0, ok: false, error: "engine: " + e.message }) + "\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ id: 0, ok: true, ready: true, ms: Date.now() - t0 }) + "\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    arm();
    let q;
    try { q = JSON.parse(line); } catch { return; }
    const t = Date.now();
    let r;
    try { r = { id: q.id, ok: true, text: translate(q.from, q.to, String(q.text || "")) }; }
    catch (e) { r = { id: q.id, ok: false, error: e.message || String(e) }; }
    r.ms = Date.now() - t;
    process.stdout.write(JSON.stringify(r) + "\n");
  });
  rl.on("close", () => process.exit(0));
})();
