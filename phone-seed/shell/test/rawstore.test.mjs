// #133 item 11: synced items' raw copies live in one side file per calendar or list, written only when they change;
// the main file goes without them. node --test shell/test/rawstore.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rawstore-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
const STATE = path.join(process.env.HOME, ".local/share/phone");
fs.mkdirSync(STATE, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const { rawStore } = await import("../rawstore.mjs");
test.after(() => setTimeout(() => process.exit(), 50));      // calendar.mjs keeps its timers
const D = path.join(TMP, "raw");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const writes = [];
const main = (items) => writes.push(JSON.parse(JSON.stringify(items)));

test("an old file's inline copies move out on the next save; a later load fills them back", () => {
  const items = [{ id: "a", cal: "c1", sync: { href: "/a", raw: "AAA" } }, { id: "b", cal: "c2", sync: { href: "/b", raw: "BB" } }, { id: "l", cal: "local" }];
  const s = rawStore(D, (e) => e.cal);
  assert.equal(s.fill(items), true);
  s.save(items, main);
  assert.deepEqual(read(path.join(D, "c1.json")), { a: "AAA" });
  assert.deepEqual(read(path.join(D, "c2.json")), { b: "BB" });
  assert.deepEqual(writes.at(-1)[0].sync, { href: "/a" });          // the main file: no raw
  assert.equal(items[0].sync.raw, "AAA");                            // memory: unchanged
  const again = writes.at(-1);
  const s2 = rawStore(D, (e) => e.cal);
  assert.equal(s2.fill(again), false);
  assert.equal(again[0].sync.raw, "AAA");
  assert.equal(again[1].sync.raw, "BB");
});

test("only marked or moved groups are written; a dropped group's file goes", () => {
  const items = [{ id: "a", cal: "c1", sync: {} }, { id: "b", cal: "c2", sync: {} }];   // as a lean main file has them
  const s = rawStore(D, (e) => e.cal);
  assert.equal(s.fill(items), false);
  assert.equal(items[0].sync.raw, "AAA");
  const t2 = fs.statSync(path.join(D, "c2.json")).mtimeMs;
  items[0].sync.raw = "AAAA"; s.mark("c1");
  s.save(items, main);
  assert.deepEqual(read(path.join(D, "c1.json")), { a: "AAAA" });
  assert.equal(fs.statSync(path.join(D, "c2.json")).mtimeMs, t2);   // not rewritten
  items[1].cal = "c1";                                               // moved, unmarked
  s.save(items, main);
  assert.deepEqual(read(path.join(D, "c1.json")), { a: "AAAA", b: "BB" });
  assert.equal(fs.existsSync(path.join(D, "c2.json")), false);
});

test("an inline copy wins over a side file (a crash between the side file and the main file)", () => {
  fs.writeFileSync(path.join(D, "c9.json"), JSON.stringify({ z: "OLD" }));
  const items = [{ id: "z", cal: "c9", sync: { raw: "NEW" } }];
  rawStore(D, (e) => e.cal).fill(items);
  assert.equal(items[0].sync.raw, "NEW");
});

test("calendar.mjs: an old calendar.json is kept once, then saved lean with its copies beside it, and read back", async () => {
  const RAW = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTART:20261110T100000Z\r\nDTEND:20261110T110000Z\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  fs.writeFileSync(path.join(STATE, "calendar.json"), JSON.stringify({ v: 2, calendars: [{ id: "personal", name: "Personal", kind: "local" }, { id: "work1", name: "Work", kind: "dav", acct: "g", href: "/w/" }],
    events: [{ id: "e1", cal: "work1", title: "Standup", start: "2026-11-10T10:00", end: "2026-11-10T11:00", ex: [], repeat: "none", sync: { href: "/w/1.ics", etag: "1", raw: RAW, uid: "u1", dirty: false } }], gone: [] }, null, 1));
  const C = await import("../calendar.mjs");
  assert.ok(fs.existsSync(path.join(STATE, "calendar.json.before-raw-split")));
  C.dav.commit();
  const lean = read(path.join(STATE, "calendar.json"));
  assert.equal(lean.events[0].sync.raw, undefined);
  assert.equal(lean.events[0].sync.etag, "1");
  assert.ok(!fs.readFileSync(path.join(STATE, "calendar.json"), "utf8").includes("\n"));      // no indent
  assert.deepEqual(read(path.join(STATE, "calendar-raw", "work1.json")), { e1: RAW });
  const C2 = await import("../calendar.mjs?again");
  assert.match(C2.dav.toIcs(C2.dav.dirty("work1")[0] || { ...lean.events[0], sync: { raw: read(path.join(STATE, "calendar-raw", "work1.json")).e1 } }), /UID:u1/);
  const idx = C2.dav.index("work1");
  assert.equal(idx.get("/w/1.ics").etag, "1");
});
