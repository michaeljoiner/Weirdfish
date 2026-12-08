// Checks for shell/lockcam.mjs (locked camera, board #64, docs/SECURITY.md "Locked camera") with a fake clock and
// picture folders in a temp dir. node --test shell/test/lockcam.test.mjs   (Mac or phone)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as L from "../lockcam.mjs";

let now, logs, pics, vids, ended;
const pad = (n) => String(n).padStart(2, "0");
const camName = (ms, kind = "IMG") => { const d = new Date(ms); return `${kind}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${kind === "IMG" ? "jpg" : "mp4"}`; };
function setup() {
  L._reset();
  now = new Date(2026, 10, 7, 9, 30, 0).getTime(); logs = [];
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lockcam-"));
  pics = path.join(d, "Pictures"); vids = path.join(d, "Videos");
  fs.mkdirSync(pics); fs.mkdirSync(vids);
  ended = [];
  L.init({ now: () => now, log: (l) => logs.push(l), pics, vids, onEnd: (r) => ended.push(r) });
}
const ask = (p, lsid, name) => L.decide({ p, locked: true, lsid, name });

test("only the lock screen, only while locked, can open a session", () => {
  setup();
  assert.equal(L.start({ locked: false, fromLocker: true }).code, "unlocked");
  assert.equal(L.start({ locked: true, fromLocker: false }).code, "caller");          // an agent's curl
  const s = L.start({ locked: true, fromLocker: true });
  assert.ok(s.ok && s.lsid.length >= 20);
  assert.ok(L.active());
  // unlocked: the module has no say (normal rules)
  assert.equal(L.decide({ p: "/api/camera/delete", locked: false, lsid: s.lsid }), null);
  assert.equal(L.decide({ p: "/api/notifications", locked: true, lsid: s.lsid }), null);
});

test("what a session allows, filters and refuses", () => {
  setup();
  const { lsid } = L.start({ locked: true, fromLocker: true });
  for (const p of ["/api/camera/stream", "/api/camera/capture", "/api/camera/record", "/api/camera/switch", "/api/camera/focus", "/api/camera/stop", "/api/camera/status"])
    assert.equal(ask(p, lsid).allow, true, p);
  for (const p of ["/api/camera/delete", "/api/camera/open", "/api/camera/settings", "/api/camera/grab", "/api/camera/photos"])
    assert.equal(ask(p, lsid).allow, false, p);
  // no or wrong session id: refused, like today
  assert.equal(ask("/api/camera/stream").allow, false);
  assert.equal(ask("/api/camera/stream", "x".repeat(lsid.length)).reason, "wrong session");
  assert.equal(ask("/api/camera/stream", "short").allow, false);
  // photos: only this session's shots
  const before = camName(now - 60e3), after = camName(now), vid = camName(now, "VID");
  const touch = (dir, n, ms) => { const f = path.join(dir, n); fs.writeFileSync(f, "x"); fs.utimesSync(f, ms / 1000, ms / 1000); };
  touch(pics, before, now - 60e3); touch(pics, after, now); touch(vids, vid, now);
  assert.equal(ask("/api/camera/photo", lsid, before).allow, false);
  assert.equal(ask("/api/camera/thumb", lsid, before).allow, false);
  assert.equal(ask("/api/camera/photo", lsid, after).allow, true);
  assert.equal(ask("/api/camera/photo", lsid, vid).allow, true);
  assert.equal(ask("/api/camera/photo", lsid, "../../etc/passwd").allow, false);
  assert.equal(ask("/api/camera/photo", lsid, "Screenshots/Screenshot.png").allow, false);
});

test("the photo list shows this session's shots only", () => {
  setup();
  const old1 = path.join(pics, camName(now - 3600e3)), old2 = path.join(pics, camName(now - 2 * 86400e3));
  fs.writeFileSync(old1, "old"); fs.writeFileSync(old2, "older");
  fs.utimesSync(old1, (now - 3600e3) / 1000, (now - 3600e3) / 1000); fs.utimesSync(old2, (now - 2 * 86400e3) / 1000, (now - 2 * 86400e3) / 1000);
  const { lsid } = L.start({ locked: true, fromLocker: true });
  const mk = (f) => { fs.writeFileSync(f, "x"); fs.utimesSync(f, now / 1000, now / 1000); };
  now += 10e3; mk(path.join(pics, camName(now)));
  now += 10e3; mk(path.join(vids, camName(now, "VID")));
  const r = L.photos(lsid, [camName(now + 1000), camName(now - 7200e3)]);
  assert.ok(r.ok);
  assert.deepEqual(r.items.map((x) => [x.video, !!x.pending]), [[false, true], [true, false], [false, false]]);
  assert.equal(L.photos("nope").code, "session");
});

test("it ends: idle, 10 minutes, the page, a new session", () => {
  setup();
  let { lsid } = L.start({ locked: true, fromLocker: true });
  // stream frames do not keep it alive
  for (let i = 0; i < 5; i++) { now += 30e3; ask("/api/camera/stream", lsid); }
  assert.equal(ask("/api/camera/capture", lsid).reason, "no session");
  ({ lsid } = L.start({ locked: true, fromLocker: true }));
  for (let i = 0; i < 11; i++) { now += 60e3; ask("/api/camera/focus", lsid); }               // busy, but 10 min at most
  assert.equal(ask("/api/camera/capture", lsid).allow, false);
  ({ lsid } = L.start({ locked: true, fromLocker: true }));
  assert.equal(L.end("closed", "someone-else").ended, false);
  assert.equal(L.end("closed", "").ended, false);                                              // a caller needs the id
  assert.equal(L.end("closed", lsid).ended, true);
  assert.equal(ask("/api/camera/stream", lsid).allow, false);
  const a = L.start({ locked: true, fromLocker: true }), b = L.start({ locked: true, fromLocker: true });
  assert.equal(ask("/api/camera/stream", a.lsid).allow, false);                               // one at a time: the old id is dead
  assert.equal(ask("/api/camera/stream", b.lsid).allow, true);
  assert.ok(logs.every((l) => l.startsWith("lockcam: ") && !l.includes(b.lsid)));             // the id is never logged
});

test("names: the camera module's date format", () => {
  assert.equal(L.nameTime("IMG_20261107_093005.jpg"), new Date(2026, 10, 7, 9, 30, 5).getTime());
  assert.equal(L.nameTime("VID_20261107_093005_2.mp4"), new Date(2026, 10, 7, 9, 30, 5).getTime());
  assert.equal(L.nameTime("IMG_2026110_093005.jpg"), null);
  assert.equal(L.nameTime("Screenshots/IMG_20261107_093005.jpg"), null);
});

test("review 68: future-named old files, onEnd, the ping, odd ids", () => {
  setup();
  const { lsid } = L.start({ locked: true, fromLocker: true });
  // a file named an hour ahead (a clock or time zone change), written yesterday: not this session's
  const ahead = camName(now + 3600e3), f = path.join(pics, ahead);
  fs.writeFileSync(f, "x"); fs.utimesSync(f, (now - 86400e3) / 1000, (now - 86400e3) / 1000);
  assert.equal(ask("/api/camera/photo", lsid, ahead).allow, false);
  // named a little ahead but written now: still refused (the name is later than now)
  fs.utimesSync(f, now / 1000, now / 1000);
  assert.equal(ask("/api/camera/photo", lsid, ahead).allow, false);
  assert.equal(L.photos(lsid).items.length, 0);
  // a burst being merged (no file yet) counts by its fresh name
  assert.equal(L.decide({ p: "/api/camera/thumb", locked: true, lsid, name: camName(now), pending: [camName(now)] }).allow, true);
  // the ping keeps a session alive past the idle limit; without it, onEnd stops the camera
  for (let i = 0; i < 6; i++) { now += 30e3; assert.ok(L.ping(lsid).ok); }
  assert.equal(ask("/api/camera/capture", lsid).allow, true);
  now += 3 * 60e3;
  assert.equal(ask("/api/camera/capture", lsid).allow, false);
  assert.deepEqual(ended, ["idle"]);
  const s2 = L.start({ locked: true, fromLocker: true });
  L.end("lock");
  assert.deepEqual(ended, ["idle", "lock"]);
  // a multi-byte id does not throw
  const s3 = L.start({ locked: true, fromLocker: true });
  assert.equal(ask("/api/camera/stream", "é".repeat(s3.lsid.length)).allow, false);
});
