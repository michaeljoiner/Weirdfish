// node --test shell/test/webnotify.test.mjs: notification permission per site (shell/webnotify.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webnotify-"));
process.env.PHONE_STATE_DIR = dir;
process.env.XDG_DATA_HOME = dir;
process.env.HOME = dir;          // util.mjs's STATE_DIR is $HOME/.local/share/phone: without this the test wrote the real file
const wn = await import("../webnotify.mjs");

test("origins: http and https only, as Chromium names them", () => {
  assert.equal(wn.originOf("https://example.com/a/b?c"), "https://example.com");
  assert.equal(wn.originOf("http://127.0.0.1:8765/"), "http://127.0.0.1:8765");
  assert.equal(wn.originOf("javascript:alert(1)"), "");
  assert.equal(wn.originOf("chrome-extension://abc/x"), "");
  assert.equal(wn.originOf(""), "");
});

test("a stored answer is used without a sheet", async () => {
  wn._reset({ "https://a.example": { access: "allow" }, "https://b.example": { access: "deny" } });
  assert.deepEqual(await wn.check("https://a.example/page"), { ok: true, state: "granted" });
  assert.deepEqual(await wn.check("https://b.example"), { ok: true, state: "denied" });
  assert.equal(wn.pendingAsks().length, 0);
});

test("the first ask waits for the sheet; callers for one site share it; the answer is kept", async () => {
  wn._reset();
  const p1 = wn.check("https://c.example/x", { name: "C app", app: "c-app" });
  const p2 = wn.check("https://c.example/y");
  const asks = wn.pendingAsks();
  assert.equal(asks.length, 1);
  assert.equal(asks[0].origin, "https://c.example");
  assert.equal(asks[0].name, "C app");
  assert.equal(asks[0].app, "c-app");
  assert.equal(wn.answer(asks[0].id, "maybe").ok, false);
  assert.equal(wn.answer(asks[0].id, "allow").ok, true);
  assert.equal((await p1).state, "granted");
  assert.equal((await p2).state, "granted");
  assert.equal(wn.answer(asks[0].id, "allow").ok, false);
  assert.equal((await wn.check("https://c.example")).state, "granted");
  assert.deepEqual(wn.rules(), { "https://c.example": "allow" });
});

test("no answer leaves it open and asks again", async () => {
  wn._reset();
  assert.equal((await wn.check("https://d.example", { timeoutMs: 20 })).state, "default");
  assert.deepEqual(wn.rules(), {});
  const p = wn.check("https://d.example", { timeoutMs: 2000 });
  wn.answer(wn.pendingAsks()[0].id, "deny");
  assert.equal((await p).state, "denied");
});

test("Settings: allow, deny, ask again", () => {
  wn._reset({ "https://e.example": { access: "allow", name: "E" } });
  assert.equal(wn.set("https://e.example", "deny").ok, true);
  assert.equal(wn.list().sites[0].access, "deny");
  assert.equal(wn.list().sites[0].name, "E");
  assert.equal(wn.set("https://e.example", "sometimes").ok, false);
  assert.equal(wn.set("ftp://e.example", "allow").ok, false);
  assert.equal(wn.set("https://e.example", "ask").ok, true);
  assert.equal(wn.list().sites.length, 0);
});

test("the web app a site belongs to is kept with the answer and listed with its notifyd id (board #5)", async () => {
  wn._reset();
  const p = wn.check("https://mail.example/inbox", { name: "Mail", app: "mail-app" });
  wn.answer(wn.pendingAsks()[0].id, "allow");
  await p;
  let s = wn.list().sites[0];
  assert.equal(s.app, "mail-app");
  assert.equal(s.appId, "phone-webapp-mail-app");
  assert.equal(wn.set("https://mail.example", "deny").ok, true);      // Settings keeps the app
  s = wn.list().sites[0];
  assert.equal(s.access, "deny");
  assert.equal(s.app, "mail-app");
  assert.deepEqual(wn.rules(), { "https://mail.example": "deny" }, "the extension's rules keep their shape");
  const { STATE_DIR } = await import("../util.mjs");
  const kept = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "web-notify.json"), "utf8"));
  assert.equal(kept.sites["https://mail.example"].app, "mail-app");
});

test("answers from before the app was kept are matched through appFor; a plain site has none", () => {
  wn._reset({ "https://old.example": { access: "allow", name: "Old" }, "https://plain.example": { access: "deny" },
    "https://odd.example": { access: "allow", app: "../etc" } });
  const appFor = (o) => (o === "https://old.example" ? "old-app" : o === "https://odd.example" ? "Bad Id" : "");
  const by = Object.fromEntries(wn.list({ appFor }).sites.map((s) => [s.origin, s]));
  assert.equal(by["https://old.example"].appId, "phone-webapp-old-app");
  assert.equal(by["https://plain.example"].app, "");
  assert.equal(by["https://plain.example"].appId, "");
  assert.equal(by["https://odd.example"].app, "", "ids that are not app ids are dropped");
  assert.equal(wn.list({ appFor: () => { throw new Error("no apps"); } }).sites.length, 3, "a failing lookup is not fatal");
  assert.equal(wn.list().sites.find((s) => s.origin === "https://old.example").app, "", "no lookup, no app");
});

test.after(() => { wn._reset(); fs.rmSync(dir, { recursive: true, force: true }); });
