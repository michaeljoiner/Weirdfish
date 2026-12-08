// The first-run flow's server side (shell/welcome.mjs, docs/ONBOARDING.md): where the flow is (page, first-boot step),
// the Get apps list and its background installs. node --test shell/test/welcome.test.mjs. Runs in a temporary HOME
// with a fake flatpak on PATH; nothing is installed and nothing reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "welcome-"));
process.env.HOME = TMP;
const BIN = path.join(TMP, ".local/bin");      // on the server's own PATH (util.mjs ENV)
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(BIN, "flatpak"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
fs.mkdirSync(path.join(TMP, ".local/share/flatpak/repo"), { recursive: true });
const W = await import("../welcome.mjs");

test("a new user: shown, no first-boot run yet", async () => {
  const g = await W.handle("/api/welcome", "GET", {});
  assert.equal(g.show, true);
  assert.deepEqual(g.setup, { ran: false, step: null, done: false });
  assert.equal(g.page, null);
});

test("the page is saved; the first-boot step is where the flow is, not the furthest", async () => {
  assert.equal((await W.handle("/api/welcome", "POST", { page: "wifi" })).ok, true);
  let g = await W.handle("/api/welcome", "GET", {});
  assert.equal(g.page, "wifi");
  assert.equal(g.setup.ran, false, "a page alone does not make it a first-boot run");
  await W.handle("/api/welcome", "POST", { page: "timezone", setupStep: 6 });
  await W.handle("/api/welcome", "POST", { page: "wifi", setupStep: 4 });
  g = await W.handle("/api/welcome", "GET", {});
  assert.deepEqual([g.page, g.setup.ran, g.setup.step], ["wifi", true, 4]);
  await W.handle("/api/welcome", "POST", { page: "../etc" });
  assert.equal((await W.handle("/api/welcome", "GET", {})).page, "wifi", "a bad page name is ignored");
});

test("Get apps: the list, local icons only, and only listed apps install", async () => {
  const id = W.CATALOG[0].id;
  const icons = path.join(TMP, ".local/share/flatpak/appstream/flathub/aarch64/active/icons/128x128");
  fs.mkdirSync(icons, { recursive: true });
  fs.writeFileSync(path.join(icons, id + ".png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const l = await W.handle("/api/welcome/apps", "GET", {});
  assert.equal(l.apps.length, W.CATALOG.length);
  assert.match(l.apps[0].icon, /^data:image\/png;base64,/);
  assert.equal(l.apps[1].icon, null);
  assert.equal(l.apps[0].installed, false);
  const r = await W.handle("/api/welcome", "POST", { install: ["org.evil.App", 42] });
  assert.deepEqual(r, { ok: true, install: null }, "nothing outside the list starts a job");
});

test("installs wait for the network, then run one after another", async () => {
  const seen = [];
  let up = false;
  W.deps.online = async () => up;
  W.deps.wait = async () => { up = true; };
  W.deps.install = async (id) => { seen.push(id); return id !== W.CATALOG[2].id; };
  const want = [W.CATALOG[1].id, W.CATALOG[2].id, "not.listed"];
  const r = await W.handle("/api/welcome", "POST", { install: want });
  assert.equal(r.ok, true);
  assert.deepEqual(r.install.queue.slice().sort(), want.slice(0, 2).sort());
  for (let i = 0; i < 50 && (await W.handle("/api/welcome", "GET", {})).install.state !== "finished"; i++) await new Promise((x) => setTimeout(x, 10));
  const g = await W.handle("/api/welcome", "GET", {});
  assert.deepEqual(seen, want.slice(0, 2));
  assert.deepEqual(g.install.done, [W.CATALOG[1].id]);
  assert.deepEqual(g.install.failed, [W.CATALOG[2].id]);
});

test("done: never shown again, the first-boot record stays", async () => {
  await W.handle("/api/welcome", "POST", { setupDone: true });
  await W.handle("/api/welcome", "POST", { done: true, how: "finished" });
  const g = await W.handle("/api/welcome", "GET", {});
  assert.equal(g.show, false);
  assert.equal(g.setup.done, true);
  assert.equal(g.page, null);
  await W.handle("/api/welcome", "POST", { page: "name" });
  assert.equal((await W.handle("/api/welcome", "GET", {})).page, null, "no page is kept once it is done");
});
