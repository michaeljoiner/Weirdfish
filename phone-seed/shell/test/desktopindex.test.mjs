// #133 item 10: the .desktop index is kept until an application folder changes. node --test shell/test/desktopindex.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dindex-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
const A = path.join(process.env.HOME, ".local/share/applications");
fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const put = (id, name) => fs.writeFileSync(path.join(A, id + ".desktop"), `[Desktop Entry]\nType=Application\nName=${name}\nExec=${id}\n`);
put("one", "One");
const I = await import("../icons.mjs");
test.after(() => setTimeout(() => process.exit(), 50));
// Only the entries this test writes: the index also reads /usr/share/applications and the other system folders,
// which hold real .desktop files on a dev PC or WSL.
const ids = () => I.desktopIndex().filter((d) => d.userOwned).map((d) => d.id).sort();

test("kept between calls; a new or removed entry shows after the folder's watch fires", async () => {
  assert.deepEqual(ids(), ["one"]);
  const a = I.desktopIndex();
  assert.equal(I.desktopIndex(), a);                      // the same array: not rebuilt
  put("two", "Two");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(ids(), ["one", "two"]);
  fs.unlinkSync(path.join(A, "one.desktop"));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(ids(), ["two"]);
});
