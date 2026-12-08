// #133 item 8: Trash, Restore and Delete run one gio per 100 items, and still say which ones failed and why.
// A fake gio on util.mjs's PATH (~/.local/bin) moves files like the real one and refuses names with "locked".
// node --test shell/test/files-gio.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "filesgio-"));
const H = path.join(TMP, "home"), LOG = path.join(TMP, "gio.log"), T = path.join(H, ".local/share/Trash");
process.env.HOME = H; process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
for (const d of [".local/bin", "Documents", ".local/share/Trash/files", ".local/share/Trash/info"]) fs.mkdirSync(path.join(H, d), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
fs.writeFileSync(path.join(H, ".local/bin/gio"), `#!/bin/bash
# bash, not sh: dec() needs printf %b to read \\xHH, which dash (Debian/Ubuntu /bin/sh) does not do
echo "$*" >> "${LOG}"
T="${T}"; rc=0
dec() { printf '%b' "$(printf '%s' "$1" | sed 's/%\\([0-9A-Fa-f][0-9A-Fa-f]\\)/\\\\x\\1/g')"; }   # the URI's %XX back to bytes, as gio does
enc() { printf '%s' "$1" | sed -e 's/%/%25/g' -e 's/ /%20/g' -e 's/#/%23/g' -e 's/?/%3F/g'; }   # trashinfo's Path is escaped
if [ "$1" = trash ] && [ "$2" = -- ]; then shift 2
  for p in "$@"; do case "$p" in *locked*) echo "gio: file://$p: Error trashing file: Permission denied" >&2; rc=2;;
    *) n=$(basename "$p"); mv "$p" "$T/files/$n"; printf '[Trash Info]\\nPath=%s\\nDeletionDate=2026-11-09T20:00:00\\n' "$(enc "$p")" > "$T/info/$n.trashinfo";; esac; done
elif [ "$1" = trash ] && [ "$2" = --restore ]; then shift 2
  for u in "$@"; do n=$(dec "\${u#trash:///}"); p=$(dec "$(sed -n 's/^Path=//p' "$T/info/$n.trashinfo")"); mv "$T/files/$n" "$p"; rm "$T/info/$n.trashinfo"; done
elif [ "$1" = remove ]; then shift
  for u in "$@"; do n=$(dec "\${u#trash:///}"); rm -r "$T/files/$n" "$T/info/$n.trashinfo"; done
fi
exit $rc
`, { mode: 0o755 });
const F = await import("../files.mjs");
test.after(() => setTimeout(() => process.exit(), 50));
const post = async (p, body) => {
  let out = "";
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = "POST"; req.headers = { "content-type": "application/json" };
  const res = { writeHead() {}, setHeader() {}, end(s) { out = String(s || ""); } };
  await F.serve(req, res, new URL("http://x" + p));
  return JSON.parse(out);
};
const calls = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const doc = (n) => path.join(H, "Documents", n);

test("trash: one spawn for many files; the refused one is named with gio's reason", async () => {
  for (const n of ["a.txt", "b.txt", "c.txt", "locked.txt"]) fs.writeFileSync(doc(n), n);
  const r = await post("/api/files/trash", { paths: ["a.txt", "b.txt", "c.txt", "locked.txt"].map(doc) });
  assert.equal(calls().length, 1);
  assert.equal(r.done, 3);
  assert.deepEqual(r.failed, [{ name: "locked.txt", error: "Error trashing file: Permission denied" }]);
  assert.deepEqual(fs.readdirSync(path.join(T, "files")).sort(), ["a.txt", "b.txt", "c.txt"]);
});

test("restore and delete: one spawn each", async () => {
  fs.writeFileSync(LOG, "");
  const r1 = await post("/api/files/restore", { ids: ["a.txt", "b.txt"] });
  assert.equal(r1.done, 2);
  assert.ok(fs.existsSync(doc("a.txt")) && fs.existsSync(doc("b.txt")));
  const r2 = await post("/api/files/purge", { ids: ["c.txt"] });
  assert.equal(r2.done, 1);
  assert.deepEqual(fs.readdirSync(path.join(T, "files")), []);
  assert.equal(calls().length, 2);
});

test("restore and delete send the trash name URI-encoded (#, %, ? and spaces survive)", async () => {
  const n = "50% #1 done?.txt";
  fs.writeFileSync(doc(n), "x");
  const t1 = await post("/api/files/trash", { paths: [doc(n)] });
  assert.equal(t1.done, 1, JSON.stringify(t1));
  fs.writeFileSync(LOG, "");
  assert.equal((await post("/api/files/restore", { ids: [n] })).done, 1);
  assert.ok(calls()[0].includes("trash:///50%25%20%231%20done%3F.txt"), calls()[0]);
  assert.ok(fs.existsSync(doc(n)));
  assert.equal((await post("/api/files/trash", { paths: [doc(n)] })).done, 1);
  assert.equal((await post("/api/files/purge", { ids: [n] })).done, 1);
  assert.deepEqual(fs.readdirSync(path.join(T, "files")), []);
});

test("no new hidden top-level names in the home folder (bug audit 2026-11-18)", async () => {
  const mk = await post("/api/files/mkdir", { dir: H, name: ".ssh" });
  assert.equal(mk.ok, false); assert.ok(!fs.existsSync(path.join(H, ".ssh")));
  assert.equal((await post("/api/files/mkdir", { dir: H, name: "Music" })).ok, true, "an ordinary folder is fine");
  fs.writeFileSync(path.join(H, "notes.sh"), "echo hi");
  const rn = await post("/api/files/rename", { path: path.join(H, "notes.sh"), name: ".profile" });
  assert.equal(rn.ok, false); assert.ok(!fs.existsSync(path.join(H, ".profile")));
  assert.equal((await post("/api/files/rename", { path: path.join(H, "notes.sh"), name: "notes2.sh" })).ok, true);
  fs.writeFileSync(doc(".bashrc"), "evil");
  const mv = await post("/api/files/move", { paths: [doc(".bashrc")], to: H });
  assert.equal(mv.done, 0); assert.ok(!fs.existsSync(path.join(H, ".bashrc")) && fs.existsSync(doc(".bashrc")));
  assert.equal((await post("/api/files/mkdir", { dir: path.join(H, "Documents"), name: ".hidden-ok" })).ok, true, "hidden names deeper down stay allowed");
});
