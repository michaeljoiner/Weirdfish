// #132 item 3: writeJSON and theme.css are written to a temporary file, flushed, then renamed over the old one, so a
// reset mid-write leaves the old file or the new one. node --test shell/test/atomicwrite.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const { writeJSON, readJSON, writeFileAtomic } = await import("../util.mjs");
const left = (d) => fs.readdirSync(d).filter((f) => f.endsWith(".tmp"));

test("writeJSON replaces the file whole and leaves no temporary file", () => {
  const f = path.join(TMP, "a.json");
  writeJSON(f, { n: 1 });
  writeJSON(f, { n: 2, list: [1, 2, 3] });
  assert.deepEqual(readJSON(f, null), { n: 2, list: [1, 2, 3] });
  assert.deepEqual(left(TMP), []);
});

test("the old file's mode is kept; a new file is 0644 or the mode given", () => {
  const f = path.join(TMP, "secret.json");
  fs.writeFileSync(f, "{}"); fs.chmodSync(f, 0o600);
  writeJSON(f, { key: "x" });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const g = path.join(TMP, "new.json");
  writeJSON(g, {});
  assert.equal(fs.statSync(g).mode & 0o777, 0o644);
  writeFileAtomic(path.join(TMP, "p"), "x", 0o600);
  assert.equal(fs.statSync(path.join(TMP, "p")).mode & 0o777, 0o600);
});

test("a symlink keeps pointing at its target, which gets the new content", () => {
  const real = path.join(TMP, "real.css"), link = path.join(TMP, "theme.css");
  fs.writeFileSync(real, "old"); fs.symlinkSync(real, link);
  writeFileAtomic(link, "new");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(real, "utf8"), "new");
});

test("a failed write throws and leaves the old file and no temporary file", () => {
  const d = path.join(TMP, "ro"); fs.mkdirSync(d);
  const f = path.join(d, "keep.json");
  writeJSON(f, { keep: true });
  fs.chmodSync(d, 0o555);   // no new file in the folder: the temporary file cannot be made
  try {
    if (process.getuid?.() !== 0) assert.throws(() => writeJSON(f, { keep: false }));
    assert.deepEqual(readJSON(f, null), { keep: true });
    assert.deepEqual(left(d), []);
  } finally { fs.chmodSync(d, 0o755); }
  assert.throws(() => writeJSON(path.join(TMP, "missing", "x.json"), {}));
});

test("theme.css and the watcher: written atomically, .tmp names skipped by live reload", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const ap = fs.readFileSync(path.join(dir, "../appearance.mjs"), "utf8");
  assert.doesNotMatch(ap, /fs\.writeFileSync\(THEME_CSS/);
  assert.equal((ap.match(/writeFileAtomic\(THEME_CSS/g) || []).length, 2);
  const srv = fs.readFileSync(path.join(dir, "../server.mjs"), "utf8");
  assert.match(srv, /if \(file && file\.endsWith\("\.tmp"\)\) return;/);
});
