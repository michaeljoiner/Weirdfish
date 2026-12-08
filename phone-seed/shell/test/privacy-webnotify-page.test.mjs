// node --test shell/test/privacy-webnotify-page.test.mjs: the per-site page of Settings > Privacy > Website
// notifications (board #5), drawn by the real shell/ui/settings-privacy.js into a small fake DOM, with the helpers
// settings.js hands it (row, toggle, btn: their behaviour copied from settings.js, the switch's "back where it was if
// the change fails" included) and an api() backed by the real shell/webnotify.mjs store in a temporary HOME. notifyd
// is a fake list of apps that records each change.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pvwn-"));
process.env.HOME = TMP; process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const wn = await import("../webnotify.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 50); });

// ---- a fake DOM: just what settings-privacy.js and the helpers use ----
class E {
  constructor(tag, cls = "", text) { this.tag = tag; this.className = cls; this.kids = []; this.parent = null; this.style = {}; this.attrs = {}; this._text = text == null ? "" : String(text); this.onclick = null; }
  get classList() {
    const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
    return { add: (c) => { const s = set(); s.add(c); this.className = [...s].join(" "); },
      remove: (c) => { const s = set(); s.delete(c); this.className = [...s].join(" "); },
      contains: (c) => set().has(c),
      toggle: (c, v) => { const s = set(); if (v === undefined ? !s.has(c) : v) s.add(c); else s.delete(c); this.className = [...s].join(" "); } };
  }
  set textContent(v) { this.kids = []; this._text = String(v); }
  get textContent() { return this._text + this.kids.map((k) => k.textContent).join(" "); }
  set innerHTML(v) { this.kids = []; this._html = v; }
  append(...xs) { for (const x of xs) { if (x.parent) x.remove(); x.parent = this; this.kids.push(x); } }
  remove() { if (this.parent) { this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null; } }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  hasAttribute(k) { return k in this.attrs; }
  addEventListener() {}
  closest() { return null; }
  all() { return this.kids.flatMap((k) => [k, ...k.all()]); }
  querySelectorAll(sel) { const c = sel.replace(/^\./, ""); return this.all().filter((k) => k.classList.contains(c)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  click() { if (this.onclick) return this.onclick({ target: this }); }
}
globalThis.document = { getElementById: () => null, head: new E("head") };
globalThis.window = { addEventListener() {} };

// ---- the helpers, as settings.js builds them ----
const toasts = [];
const el = (tag, cls, text) => new E(tag, cls, text);
const failed = (r) => r === false || !!(r && typeof r === "object" && r.ok === false);
function row(label, right, sub) {
  const r = el("div", "st-row");
  const g = el("div", "grow");
  g.append(el("span", "", label));
  if (sub) g.append(el("span", "dim", sub));
  r.append(g);
  if (right != null) r.append(typeof right === "string" ? el("span", "mono-v", right) : right);
  r.label = label; r.right = right; r.sub = sub;
  return r;
}
function toggle(on, fn) {           // settings.js toggle(): on at once, back where it was if the change fails
  const t = el("button", "switch" + (on ? " on" : ""));
  t.onclick = async () => {
    const next = !t.classList.contains("on");
    t.classList.toggle("on", next);
    let r; try { r = await fn(next); } catch { r = { ok: false }; }
    if (failed(r)) { t.classList.toggle("on", !next); if (!(r && r.said)) toasts.push((r && r.error) || "Couldn't change it"); }
  };
  return t;
}
function btn(label, cls, fn) { const b = el("button", "st-btn " + (cls || ""), label); b.label = label; b.onclick = (e) => fn(e); return b; }
const pages = {}, cards = {}, sums = {};
function makePage(id, title, load) {
  const page = el("div", "st-page"), body = el("div", "st-body"), nav = el("div", "st-nav");
  nav.append(el("div", "st-ntitle", title)); page.append(nav, body);
  return (pages[id] = { el: page, body, title, load });
}
function group(id, title, body) { const g = el("div", "st-group"), c = el("div", "st-card"); g.append(c); body.append(g); cards[id] = c; }

// ---- the fake server: web-notify from the real store, notifyd from a list ----
let notifApps = [], notifPosts = [], notifFail = false, sitesFail = false;
async function api(url, body) {
  if (url === "/api/web-notify/sites") {
    if (!body) return { ...wn.list(), rules: wn.rules() };
    if (sitesFail) return { ok: false, error: "nope" };
    const r = wn.set(body.origin, body.access, body.name);
    return r.ok ? { ...r, ...wn.list() } : r;
  }
  if (url === "/api/notifications/apps") return notifApps.map((a) => ({ ...a }));
  if (url === "/api/notifications/app") {
    notifPosts.push(body);
    if (notifFail) return { ok: false, error: "notifyd says no" };
    const a = notifApps.find((x) => x.appId === body.appId); if (a) Object.assign(a, body);
    return { ok: true };
  }
  if (url === "/api/privacy") return { cam: [], mic: [] };
  if (url === "/api/privacy/log") return { items: [] };
  if (url === "/api/app-access/apps") return { apps: [] };
  return {};
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

const { privacyPage } = await import("../ui/settings-privacy.js");
privacyPage({ makePage, group, cards, row, btn, toggle, note: (c, t) => { c.textContent = t; }, el, api,
  toast: (t) => toasts.push(t), haptic: () => {}, sums, open: (id) => pages[id] && pages[id].load({}) });
const card = () => cards.privacyWebNotify;
const page = () => pages["webnotify-site"].body;
const rowsOf = (body) => body.querySelectorAll(".st-row");
const rowNamed = (body, label) => rowsOf(body).find((r) => r.label === label);
const askAgain = () => page().all().find((x) => x.label === "Ask again");

function seed() {
  wn._reset({
    "https://mail.google.com": { access: "allow", name: "Gmail", app: "gmail" },
    "https://news.example": { access: "deny", name: "news.example" },
  });
  notifApps = [
    { appId: "phone-webapp-gmail", name: "Gmail", allow: true, banner: true, haptic: false, lockscreen: false },
    { appId: "chrome-mail.google.com__-Default", name: "Gmail", allow: true, banner: false, haptic: false, lockscreen: true },
    { appId: "org.phone.clock", name: "Clock", allow: true, banner: true, haptic: true, lockscreen: true },
  ];
  notifPosts = []; notifFail = false; sitesFail = false; toasts.length = 0;
}
async function openSite(name) {
  await pages.privacy.load({}); await flush();
  const r = card().querySelectorAll(".st-row").find((x) => x.textContent.includes(name));
  assert.ok(r, `a row for ${name}`);
  r.click(); await flush();
}

test("the Privacy card: one row per site with its answer, no switch on the list", async () => {
  seed();
  await pages.privacy.load({}); await flush();
  const rows = card().querySelectorAll(".st-row");
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Gmail.*Allowed · mail\.google\.com/);
  assert.match(rows[1].textContent, /news\.example.*Not allowed/);
  assert.equal(card().querySelectorAll(".switch").length, 0);
  assert.equal(rows[0].querySelectorAll(".st-chev").length, 1);
});

test("an allowed web app's page: Allow on, its three notifyd switches merged over its ids, Ask again", async () => {
  seed();
  await openSite("Gmail");
  assert.match(page().querySelector(".st-title").textContent, /Gmail/);
  assert.equal(pages["webnotify-site"].el.querySelector(".st-ntitle").textContent, "Gmail");
  assert.deepEqual(rowsOf(page()).map((r) => r.label), ["Allow notifications", "Pop on screen", "Vibrate", "Show on lock screen"]);
  const on = (label) => rowNamed(page(), label).right.classList.contains("on");
  assert.equal(on("Allow notifications"), true);
  assert.equal(on("Pop on screen"), true);          // on for one of its ids
  assert.equal(on("Vibrate"), false);
  assert.equal(on("Show on lock screen"), true);
  assert.ok(askAgain(), "Ask again is there");
});

test("a switch goes to every notifyd id of the web app, and comes back with a toast when notifyd refuses", async () => {
  seed();
  await openSite("Gmail");
  const vib = rowNamed(page(), "Vibrate").right;
  await vib.click(); await flush();
  assert.deepEqual(notifPosts, [{ appId: "phone-webapp-gmail", haptic: true }, { appId: "chrome-mail.google.com__-Default", haptic: true }]);
  assert.equal(vib.classList.contains("on"), true);
  notifFail = true; notifPosts = [];
  const pop = rowNamed(page(), "Pop on screen").right;
  await pop.click(); await flush();
  assert.equal(notifPosts.length, 2);
  assert.equal(pop.classList.contains("on"), true, "back where it was");
  assert.ok(toasts.includes("notifyd says no"));
  assert.ok(!notifPosts.some((p) => p.appId === "org.phone.clock"), "other apps untouched");
});

test("Allow off: stored as deny, the switches go, the card follows", async () => {
  seed();
  await openSite("Gmail");
  await rowNamed(page(), "Allow notifications").right.click(); await flush();
  assert.deepEqual(wn.rules(), { "https://mail.google.com": "deny", "https://news.example": "deny" });
  assert.deepEqual(rowsOf(page()).map((r) => r.label), ["Allow notifications"]);
  assert.equal(rowNamed(page(), "Allow notifications").right.classList.contains("on"), false);
  assert.match(page().querySelector(".pv-about").textContent, /can't send notifications/);
  assert.match(card().querySelectorAll(".st-row")[0].textContent, /Gmail.*Not allowed/);
  assert.equal(wn.list().sites.find((s) => s.origin === "https://mail.google.com").app, "gmail", "the app is kept");
});

test("a denied plain site: Allow turns it on; a failed save puts the switch back", async () => {
  seed();
  await openSite("news.example");
  assert.deepEqual(rowsOf(page()).map((r) => r.label), ["Allow notifications"]);
  sitesFail = true;
  const sw = rowNamed(page(), "Allow notifications").right;
  await sw.click(); await flush();
  assert.equal(sw.classList.contains("on"), false, "back where it was");
  assert.ok(toasts.includes("nope"));
  assert.equal(wn.rules()["https://news.example"], "deny");
  sitesFail = false;
  await rowNamed(page(), "Allow notifications").right.click(); await flush();
  assert.equal(wn.rules()["https://news.example"], "allow");
  assert.match(page().querySelector(".pv-about").textContent, /website in the Browser/);
});

test("Ask again forgets the answer: the page says so and the site leaves the card", async () => {
  seed();
  await openSite("Gmail");
  await askAgain().click(); await flush();
  assert.equal(wn.rules()["https://mail.google.com"], undefined);
  assert.equal(rowsOf(page()).length, 0, "nothing left to set");
  assert.match(page().querySelector(".pv-about").textContent, /Gmail will ask again/);
  const rows = card().querySelectorAll(".st-row");
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /news\.example/);
});

test("an allowed web app that has not sent anything yet: no switches, and why", async () => {
  seed();
  notifApps = [];
  await openSite("Gmail");
  assert.deepEqual(rowsOf(page()).map((r) => r.label), ["Allow notifications"]);
  assert.match(page().querySelector(".pv-about").textContent, /once it has sent one/);
});

test("no sites: the card explains itself", async () => {
  wn._reset({});
  await pages.privacy.load({}); await flush();
  assert.equal(card().querySelectorAll(".st-row").length, 0);
  assert.match(card().textContent, /ask before they send notifications/);
});
