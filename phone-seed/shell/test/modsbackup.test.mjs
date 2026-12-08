// Personal backup & restore (shell/modsbackup.mjs) and User Apps (USER_APPS_DIR) tests.
// node --test shell/test/modsbackup.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsbackup-test-"));
const MODS_DIR = path.join(tmp, "mods");
const USER_APPS = path.join(tmp, "user-apps");
const BACKUP_FILE = path.join(tmp, "weirdfish-backup-test.tar.gz");
process.env.PHONE_MODS_DIR = MODS_DIR;
process.env.PHONE_USER_APPS_DIR = USER_APPS;
process.env.PHONE_MODS_RESTART_MS = "600000";

const U = await import("../util.mjs");
U.setBroadcast(() => {});
const M = await import("../mods.mjs");
const MB = await import("../modsbackup.mjs");
const A = await import("../appport.mjs");
const AM = await import("../appmake.mjs");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082", "hex");
const STOCK_APPS = path.join(U.ROOT, "apps");

test("user apps: scaffold into USER_APPS_DIR with metadata, refuse stock shadow, resolved by util, appport and mods", async () => {
  assert.throws(() => AM.scaffold(USER_APPS, "notes", { stockDir: STOCK_APPS }), /built-in app/);
  const r = AM.scaffold(USER_APPS, "my-timer", { name: "My Timer", color: "#ff9f0a", stockDir: STOCK_APPS, agent: "claude", asked: "Make a kitchen timer app" });
  assert.equal(r.dir, path.join(USER_APPS, "my-timer"));
  const man = JSON.parse(fs.readFileSync(path.join(r.dir, "manifest.json"), "utf8"));
  assert.equal(man.name, "My Timer");
  assert.ok(man.created && man.updated);
  assert.deepEqual(man.createdBy, { agent: "claude", prompt: "Make a kitchen timer app" });

  // util.resolveAppDir & allAppDirs
  const loc = U.resolveAppDir("my-timer", STOCK_APPS);
  assert.ok(loc && loc.userOwned === true && loc.dir === r.dir);
  assert.equal(U.resolveAppDir("notes", STOCK_APPS)?.userOwned, false);
  assert.ok(U.allAppDirs(STOCK_APPS).some((x) => x.id === "my-timer" && x.userOwned === true));

  // appport.pageApp finds user apps
  assert.equal(A.pageApp("my-timer")?.name, "My Timer");

  // mods target app:my-timer works on user apps
  const h = M.hooks("app:my-timer");
  assert.equal(h.ok, true);
  const cm = await M.save({ name: "Timer Accent", targets: ["app:my-timer"], css: `[data-part="app-header"] { color: orange; }` });
  assert.equal(cm.ok, true);
});

test("personal backup & restore: preserves mod options, store.json, assets, state, and user apps", async () => {
  // Create a mod with optionDefs + custom option values + asset + store.json
  const s = await M.save({
    name: "Clock Tint",
    targets: ["home"],
    css: `[data-part="status-clock"] { color: var(--mod-clock-tint-accent); }`,
    options: [{ id: "accent", name: "Colour", type: "colour", default: "#ff9f0a" }],
    createdBy: { agent: "claude", prompt: "Tint my clock" },
  });
  assert.equal(s.ok, true);
  assert.equal(M.setOptions(s.mod.id, { values: { accent: "#30d158" } }).ok, true);
  assert.equal(M.putAsset(s.mod.id, { path: "bg.png", data: PNG.toString("base64") }).ok, true);
  fs.writeFileSync(path.join(MODS_DIR, s.mod.id, "store.json"), JSON.stringify({ streak: 42 }));
  // Drop a fake .built/ and node_modules/ to confirm they are excluded
  fs.mkdirSync(path.join(MODS_DIR, ".built"), { recursive: true });
  fs.writeFileSync(path.join(MODS_DIR, ".built", "cache.js"), "ignored");
  fs.mkdirSync(path.join(USER_APPS, "my-timer", "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(USER_APPS, "my-timer", "node_modules", "junk.js"), "ignored");

  const b = await MB.createBackup({ modsDir: MODS_DIR, appsDir: USER_APPS, outPath: BACKUP_FILE, osVersion: "shell abc1234" });
  assert.equal(b.ok, true, b.error);
  assert.ok(b.mods.includes("clock-tint"));
  assert.ok(b.apps.includes("my-timer"));
  assert.match(b.sha256, /^[0-9a-f]{64}$/);

  const info = await MB.inspectBackup(BACKUP_FILE, { allowedRoots: [tmp] });
  assert.equal(info.ok, true, info.error);
  assert.equal(info.format, "weirdfish-backup");
  assert.equal(info.os, "shell abc1234");
  assert.ok(info.mods.includes("clock-tint"));
  assert.ok(info.apps.includes("my-timer"));

  // Wipe both mods and user apps completely, then restore
  fs.rmSync(MODS_DIR, { recursive: true, force: true });
  fs.rmSync(USER_APPS, { recursive: true, force: true });
  M.load();
  assert.equal(M.list().mods.length, 0);
  assert.equal(fs.existsSync(path.join(USER_APPS, "my-timer")), false);

  const res = await MB.restoreBackup(BACKUP_FILE, {
    modsDir: MODS_DIR,
    appsDir: USER_APPS,
    stockAppsDir: STOCK_APPS,
    reloadMods: M.load,
    allowedRoots: [tmp],
  });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.restored.mods.includes("clock-tint"));
  assert.ok(res.restored.apps.includes("my-timer"));

  // Verify personal state survived: option values, store.json, assets, createdBy, user app, and excluded caches stayed out
  const got = M.get("clock-tint");
  assert.equal(got.ok, true);
  assert.equal(got.mod.optionValues.accent, "#30d158");
  assert.equal(got.mod.createdBy.prompt, "Tint my clock");
  assert.equal(got.mod.assets.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(MODS_DIR, "clock-tint", "store.json"), "utf8")), { streak: 42 });
  assert.equal(fs.existsSync(path.join(MODS_DIR, ".built", "cache.js")), false);
  assert.equal(fs.existsSync(path.join(USER_APPS, "my-timer", "index.html")), true);
  assert.equal(fs.existsSync(path.join(USER_APPS, "my-timer", "node_modules")), false);
});

test("backup safety: rejects symlink and non-backup archives", async () => {
  const badStage = path.join(tmp, "bad-stage");
  fs.mkdirSync(badStage, { recursive: true });
  fs.writeFileSync(path.join(badStage, "backup-manifest.json"), JSON.stringify({ format: "weirdfish-backup", version: 1, mods: [], apps: [] }));
  fs.symlinkSync("/etc/passwd", path.join(badStage, "evil-link"));
  const badTar = path.join(tmp, "bad.tar.gz");
  execFileSync("tar", ["-czf", badTar, "-C", badStage, "."]);
  const r = await MB.inspectBackup(badTar, { allowedRoots: [tmp] });
  assert.equal(r.ok, false);
  assert.match(r.error, /unsupported entry type|links/i);
});

test.after(async () => { await M.stopServices(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
