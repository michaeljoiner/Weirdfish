import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A throwaway HOME and runtime dir before the modules load: they read and write ~/.local/share/phone and start
// timers and watchers, which the exit after the tests ends.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wanotif-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
// A shared web app of the test's own (the stock social web apps are not in the public tree).
process.env.PHONE_USER_APPS_DIR = path.join(TMP, "apps");
fs.mkdirSync(path.join(TMP, "apps", "wnfixture"), { recursive: true });
fs.writeFileSync(path.join(TMP, "apps", "wnfixture", "manifest.json"),
  JSON.stringify({ type: "webapp", name: "Fixture", url: "https://www.example.com/", browser: "chromium", shared: true }));
const { classMatchesWebapp, webappHost, chromeAppId, BROWSER_TAB_CLASS } = await import("../webapps.mjs");
const { open, handle, webappIdOf, isBrowserNotif, _setTestDeps } = await import("../notifications.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

test("classMatchesWebapp matches root and deep-link web app windows without cross-app confusion", () => {
  const gmail = { url: "https://mail.google.com/", browser: "chromium", shared: true };
  const voice = { url: "https://voice.google.com/", browser: "chromium", shared: true };
  const yt = { url: "https://m.youtube.com/", browser: "chromium", shared: true };
  const ytm = { url: "https://music.youtube.com/", browser: "chromium", shared: true };
  const x = { url: "https://x.com/", browser: "chromium", shared: true };
  const scoped = { url: "https://example.com/chat/", scope: "https://example.com/chat/", browser: "chromium", shared: true };

  assert.equal(webappHost("https://www.instagram.com/"), "instagram.com");
  assert.equal(classMatchesWebapp(chromeAppId(gmail.url), gmail), true);
  assert.equal(classMatchesWebapp("chrome-mail.google.com__mail_u_0_-Default", gmail), true);
  assert.equal(classMatchesWebapp("chrome-voice.google.com__-Default", gmail), false);
  assert.equal(classMatchesWebapp("chrome-mail.google.com__-Default", voice), false);

  assert.equal(classMatchesWebapp("chrome-m.youtube.com__watch-Default", yt), true);
  assert.equal(classMatchesWebapp("chrome-www.youtube.com__watch-Default", yt), true);
  assert.equal(classMatchesWebapp("chrome-music.youtube.com__-Default", yt), false);
  assert.equal(classMatchesWebapp("chrome-music.youtube.com__watch-Default", ytm), true);

  assert.equal(classMatchesWebapp("chrome-x.com__alice_status_123-Default", x), true);
  assert.equal(classMatchesWebapp(BROWSER_TAB_CLASS, x), false);

  assert.equal(classMatchesWebapp("chrome-example.com__chat_room_42-Default", scoped), true);
  assert.equal(classMatchesWebapp("chrome-example.com__docs_intro-Default", scoped), false);
});

test("webappIdOf and isBrowserNotif identify shared web apps and browser notifications", () => {
  assert.equal(webappIdOf({ desktopEntry: "phone-webapp-gmail" }), "gmail");
  assert.equal(webappIdOf({ desktopEntry: "phone-webapp-x.desktop" }), "x");
  assert.equal(webappIdOf({ appId: "phone-webapp-yt-music" }), "yt-music");
  assert.equal(webappIdOf({ desktopEntry: "phone-browser" }), null);

  assert.equal(isBrowserNotif({ desktopEntry: "phone-webapp-gmail" }), true);
  assert.equal(isBrowserNotif({ desktopEntry: "phone-browser" }), true);
  assert.equal(isBrowserNotif({ desktopEntry: "phone-messages", appId: "messages" }), false);
});

test("open() thaws Chromium before default action and lets Chromium focus the relevant web app window", async () => {
  const log = [];
  let active = { address: "0x1", class: "phone.shell" };
  let polls = 0;

  _setTestDeps({
    rpc: async (cmd, args) => {
      log.push(["rpc", cmd, args]);
      if (cmd === "get") {
        return { ok: true, n: { id: 7, desktopEntry: "phone-webapp-x", appId: "phone-webapp-x", app: "X", hasDefault: true } };
      }
      if (cmd === "action") {
        // Simulate X's Service Worker calling clients.openWindow -> Hyprland switches to X window
        active = { address: "0x9", class: "chrome-x.com__alice_status_123-Default" };
      }
      return { ok: true };
    },
    thawWebapp: async (id) => { log.push(["thawWebapp", id]); return true; },
    thawBrowser: async () => { log.push(["thawBrowser"]); return true; },
    run: async (bin, args) => {
      if (args.includes("activewindow")) { polls++; return { out: JSON.stringify(active) }; }
      return { out: "[]" };
    },
    hypr: async (...a) => { log.push(["hypr", ...a]); return { out: "" }; },
    openManifestApp: async (_f, id) => { log.push(["openManifestApp", id]); return { ok: true }; },
    openBrowser: async () => { log.push(["openBrowser"]); return { ok: true }; },
    barCommand: async (c) => { log.push(["barCommand", c]); return true; },
    waitMs: async () => {},
    pollIntervalMs: 1,
    pollSteps: 5,
  });

  const r = await open(7);
  assert.deepEqual(r, { ok: true, how: "action" });
  const thawIdx = log.findIndex((x) => x[0] === "thawWebapp" && x[1] === "x");
  const actIdx = log.findIndex((x) => x[0] === "rpc" && x[1] === "action");
  assert.ok(thawIdx >= 0 && actIdx > thawIdx, "must thaw Chromium before ActionInvoked");
  assert.equal(log.some((x) => x[0] === "openManifestApp"), false, "must not re-open when Chromium already focused");
  assert.equal(polls, 2, "checks before + stops on first poll after focus");
});

test("open() falls back to focusing existing web app window when ActionInvoked does not switch focus", async () => {
  const log = [];
  const active = { address: "0x1", class: "phone.shell" };
  const clients = [
    { address: "0x1", class: "phone.shell", mapped: true },
    { address: "0x42", class: "chrome-mail.google.com__mail_u_0_-Default", mapped: true },
  ];

  _setTestDeps({
    rpc: async (cmd, args) => {
      log.push(["rpc", cmd, args]);
      if (cmd === "get") {
        return { ok: true, n: { id: 8, desktopEntry: "phone-webapp-gmail", appId: "phone-webapp-gmail", app: "Gmail", hasDefault: true } };
      }
      return { ok: true };
    },
    thawWebapp: async (id) => { log.push(["thawWebapp", id]); return true; },
    run: async (_bin, args) => {
      if (args.includes("activewindow")) return { out: JSON.stringify(active) };
      if (args.includes("clients")) return { out: JSON.stringify(clients) };
      return { out: "[]" };
    },
    hypr: async (...a) => { log.push(["hypr", ...a]); return { out: "" }; },
    openManifestApp: async (_f, id) => { log.push(["openManifestApp", id]); return { ok: true }; },
    waitMs: async () => {},
    pollIntervalMs: 1,
    pollSteps: 3,
  });

  const r = await open(8);
  assert.deepEqual(r, { ok: true, how: "action+window" });
  assert.ok(log.some((x) => x[0] === "hypr" && x[1] === "focuswindow" && x[2] === "0x42"), "focuses existing Gmail window");
  assert.equal(log.some((x) => x[0] === "openManifestApp"), false);
});

test("open() launches web app via openManifestApp when no window is open and ActionInvoked is a no-op", async () => {
  const log = [];

  _setTestDeps({
    rpc: async (cmd, args) => {
      log.push(["rpc", cmd, args]);
      if (cmd === "get") {
        return { ok: true, n: { id: 9, desktopEntry: "phone-webapp-wnfixture", appId: "phone-webapp-wnfixture", app: "Fixture", hasDefault: true } };
      }
      return { ok: true };
    },
    thawWebapp: async (id) => { log.push(["thawWebapp", id]); return true; },
    run: async (_bin, args) => {
      if (args.includes("activewindow")) return { out: JSON.stringify({ address: "0x1", class: "phone.shell" }) };
      return { out: "[]" };
    },
    hypr: async (...a) => { log.push(["hypr", ...a]); return { out: "" }; },
    openManifestApp: async (_f, id) => { log.push(["openManifestApp", id]); return { ok: true }; },
    waitMs: async () => {},
    pollIntervalMs: 1,
    pollSteps: 2,
  });

  const r = await open(9);
  assert.deepEqual(r, { ok: true, how: "action+window" });
  assert.ok(log.some((x) => x[0] === "openManifestApp" && x[1] === "wnfixture"));
});

test("open() on browser notification falls back to focusing the notifying site's tab", async () => {
  const log = [];

  _setTestDeps({
    rpc: async (cmd, args) => {
      log.push(["rpc", cmd, args]);
      if (cmd === "get") {
        return { ok: true, n: { id: 10, desktopEntry: "phone-browser", appId: "phone-browser", app: "Browser", site: "app.slack.com", hasDefault: true } };
      }
      return { ok: true };
    },
    thawBrowser: async () => { log.push(["thawBrowser"]); return true; },
    run: async (_bin, args) => {
      if (args.includes("activewindow")) return { out: JSON.stringify({ address: "0x1", class: "phone.shell" }) };
      return { out: "[]" };
    },
    barCommand: async (cmd) => { log.push(["barCommand", cmd]); return true; },
    openBrowser: async (_f, url) => { log.push(["openBrowser", url]); return { ok: true }; },
    waitMs: async () => {},
    pollIntervalMs: 1,
    pollSteps: 2,
  });

  const r = await open(10);
  assert.deepEqual(r, { ok: true, how: "action+window" });
  assert.ok(log.some((x) => x[0] === "barCommand" && x[1].focusSite === "app.slack.com"));
  assert.ok(log.some((x) => x[0] === "openBrowser"));
});

test("/api/notifications/action and /reply thaw Chromium for web app notifications", async () => {
  const log = [];

  _setTestDeps({
    rpc: async (cmd, args) => {
      log.push(["rpc", cmd, args]);
      if (cmd === "get") {
        return { ok: true, n: { id: 11, desktopEntry: "phone-webapp-voice", appId: "phone-webapp-voice", app: "Voice" } };
      }
      return { ok: true };
    },
    thawWebapp: async (id) => { log.push(["thawWebapp", id]); return true; },
  });

  await handle("/api/notifications/action", "POST", { id: 11, key: "mark-read" });
  await handle("/api/notifications/reply", "POST", { id: 11, text: "On my way" });

  assert.deepEqual(
    log.map((x) => (x[0] === "rpc" ? `${x[0]}:${x[1]}` : `${x[0]}:${x[1]}`)),
    ["rpc:get", "thawWebapp:voice", "rpc:action", "rpc:get", "thawWebapp:voice", "rpc:reply"],
  );
});
