// node --test shell/test/web-notify-model.test.mjs: the per-site page of Settings > Privacy > Website notifications
// (shell/ui/web-notify-model.js, board #5).
import test from "node:test";
import assert from "node:assert/strict";
import { siteHint, notifEntryFor, sitePage, SWITCHES } from "../ui/web-notify-model.js";

const gmail = { origin: "https://mail.google.com", host: "mail.google.com", name: "Gmail", access: "allow", app: "gmail", appId: "phone-webapp-gmail" };
const site = { origin: "https://news.example", host: "news.example", name: "news.example", access: "deny", app: "", appId: "" };
const apps = [
  { appId: "phone-webapp-gmail", name: "Gmail", allow: true, banner: true, haptic: false, lockscreen: false },
  { appId: "chrome-mail.google.com__-Default", name: "gmail", allow: true, banner: false, haptic: false, lockscreen: true },
  { appId: "org.phone.clock", name: "Clock", allow: true, banner: true, haptic: true, lockscreen: true },
];

test("the list row: the answer, and the host when the name is not the host", () => {
  assert.equal(siteHint(gmail), "Allowed · mail.google.com");
  assert.equal(siteHint(site), "Not allowed");
  assert.equal(siteHint({ ...site, access: "allow" }), "Allowed");
});

test("notifyd's entries for a web app: its own id and same-named ones, merged; other apps left out", () => {
  const e = notifEntryFor(gmail, apps);
  assert.deepEqual(e.ids, ["phone-webapp-gmail", "chrome-mail.google.com__-Default"]);
  assert.equal(e.allow, true);
  assert.equal(e.banner, true);        // on for any of them
  assert.equal(e.lockscreen, true);
  assert.equal(e.haptic, false);
  assert.equal(notifEntryFor(site, apps), null, "a plain site has no web app");
  assert.equal(notifEntryFor({ ...gmail, appId: "phone-webapp-other", name: "Other" }, apps), null);
  assert.equal(notifEntryFor(gmail, null), null);
});

test("an allowed web app: its switch, then banner, vibrate and lock screen as in Settings > Notifications", () => {
  const m = sitePage(gmail, apps);
  assert.equal(m.title, "Gmail");
  assert.equal(m.sub, "mail.google.com");
  assert.equal(m.allowed, true);
  assert.equal(m.isApp, true);
  assert.deepEqual(m.switches.map((s) => s.key), SWITCHES.map((s) => s.key));
  assert.deepEqual(m.switches.map((s) => s.on), [true, false, true]);
  assert.ok(m.switches.every((s) => !s.disabled));
  assert.equal(m.about, "");
});

test("the switches are dimmed when the app's notifications are off in Settings > Notifications", () => {
  const off = apps.map((a) => ({ ...a, allow: false }));
  const m = sitePage(gmail, off);
  assert.ok(m.switches.every((s) => s.disabled));
  assert.match(m.about, /off in Settings > Notifications/);
});

test("a site that is not allowed: no switches, and the way back said", () => {
  const m = sitePage({ ...gmail, access: "deny" }, apps);
  assert.equal(m.allowed, false);
  assert.equal(m.notif, null);
  assert.deepEqual(m.switches, []);
  assert.match(m.about, /can't send notifications/);
  assert.match(sitePage(site, apps).about, /Ask again/);
});

test("an allowed web app that has not sent anything yet, and a plain website", () => {
  const m = sitePage(gmail, []);
  assert.deepEqual(m.switches, []);
  assert.match(m.about, /once it has sent one/);
  const w = sitePage({ ...site, access: "allow" }, apps);
  assert.equal(w.isApp, false);
  assert.deepEqual(w.switches, []);
  assert.match(w.about, /website in the Browser/);
});
