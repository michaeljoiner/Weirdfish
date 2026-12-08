// #133 item 9: watchTree watches each folder to a depth, skips dot folders and named ones, and follows new folders.
// node --test shell/test/watchtree.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { watchTree } from "../watchtree.mjs";

const R = fs.mkdtempSync(path.join(os.tmpdir(), "wtree-"));
for (const d of ["a/b/c/d", "app/node_modules/x/y", ".git/objects", "app/js"]) fs.mkdirSync(path.join(R, d), { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("depth, skip and dot folders; a new folder is picked up and its files reported", async () => {
  const seen = [];
  const t = watchTree(R, { depth: 2, skip: (n) => n === "node_modules", onEvent: (dir, n) => seen.push(path.relative(R, path.join(dir, n || ""))) });
  await t.ready;
  const rel = () => t.dirs().map((d) => path.relative(R, d) || ".").sort();
  assert.deepEqual(rel(), [".", "a", "a/b", "app", "app/js"]);
  fs.mkdirSync(path.join(R, "app/new"));
  await wait(500);
  assert.ok(rel().includes("app/new"));
  fs.writeFileSync(path.join(R, "app/new/f.js"), "1");
  fs.writeFileSync(path.join(R, "app/node_modules/x/n.js"), "1");
  await wait(300);
  assert.ok(seen.includes("app/new/f.js"), seen.join(","));
  assert.ok(!seen.some((s) => s.includes("node_modules/x")));
  t.close();
  assert.deepEqual(t.dirs(), []);
});
