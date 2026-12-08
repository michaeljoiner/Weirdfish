// #133 item 7: cache folders pruned by age, then by size (oldest first), temporary leftovers after an hour.
// node --test shell/test/cacheprune.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneCache, cacheHit } from "../cacheprune.mjs";

const D = fs.mkdtempSync(path.join(os.tmpdir(), "cprune-"));
const DAY = 86400000;
const put = (n, kb, ageMs) => { const f = path.join(D, n); fs.writeFileSync(f, Buffer.alloc(kb * 1024)); const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t); };

test("age first, then the oldest until under 80% of the cap; a fresh .tmp stays, an old one goes", async () => {
  put("old.jpg", 10, 40 * DAY); put("a.jpg", 30, 5 * DAY); put("b.jpg", 30, 4 * DAY); put("c.jpg", 30, 3 * DAY); put("d.jpg", 30, 1 * DAY);
  put("x.tmp.jpg", 1, 2 * 3600000); put("y.tmp.jpg", 1, 60000);
  const r = await pruneCache(D, { maxBytes: 100 * 1024, maxAgeMs: 30 * DAY });
  assert.deepEqual(fs.readdirSync(D).sort(), ["c.jpg", "d.jpg", "y.tmp.jpg"]);
  assert.equal(r.removed, 4);
});

test("a hit makes a file young again (once a day)", async () => {
  put("hit.jpg", 1, 10 * DAY);
  cacheHit(path.join(D, "hit.jpg"));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(Date.now() - fs.statSync(path.join(D, "hit.jpg")).mtimeMs < 60000);
});

test("a missing folder is nothing to do", async () => {
  assert.deepEqual(await pruneCache(path.join(D, "none"), { maxBytes: 1, maxAgeMs: 1 }), { removed: 0, bytes: 0 });
});
