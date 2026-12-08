// Popular sites (phone-seed/sites/catalog.json, shell/webapps.mjs "Popular sites"): the catalog itself, and the install
// path online (the site's own icon, fetched once and cached) and offline (a letter icon or none, never a failure).
// node --test shell/test/sites.test.mjs. A temporary HOME; the site is never really fetched (siteDeps.inspect).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEED = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sites-"));
process.env.HOME = TMP;
const cat = JSON.parse(fs.readFileSync(path.join(SEED, "sites/catalog.json"), "utf8"));

test("catalog: valid, unique, https, one entry per site", () => {
  const ids = new Set(), keys = new Map(), cats = new Set(cat.categories.map((c) => c.id));
  assert.ok(cat.sites.length >= 250 && cat.sites.length <= 450, "between 250 and 450 sites: " + cat.sites.length);
  for (const c of cat.categories) assert.match(c.color, /^#[0-9A-Fa-f]{6}$/, c.id + " colour");
  for (const s of cat.sites) {
    assert.match(s.id, /^[a-z0-9][a-z0-9-]{0,40}$/, "id " + s.id);
    assert.ok(!ids.has(s.id), "duplicate id " + s.id); ids.add(s.id);
    assert.ok(s.name && s.name.length <= 40, s.id + " name");
    const u = new URL(s.url);
    assert.equal(u.protocol, "https:", s.id + " is https");
    assert.ok(!/[?&](utm_|ref=|fbclid|gclid)/i.test(u.search), s.id + " has no tracking parameters");
    assert.ok(cats.has(s.cat), s.id + " category " + s.cat);
    if (s.themeColor) assert.match(s.themeColor, /^#[0-9A-Fa-f]{6}$/, s.id + " themeColor");
    // One entry per site: the host (www/m dropped), or host and scope path where two entries share a host.
    const host = u.hostname.replace(/^(www|m|mobile)\./, "");
    if (s.scope) assert.equal(new URL(s.scope).protocol, "https:", s.id + " scope is https");
    const key = s.scope ? new URL(s.scope).hostname.replace(/^(www|m|mobile)\./, "") + new URL(s.scope).pathname.replace(/\/+$/, "") : host;
    assert.ok(!keys.has(key), s.id + " duplicates " + keys.get(key) + " (" + key + ")"); keys.set(key, s.id);
  }
  for (const id of cat.popular) assert.ok(ids.has(id), "popular " + id + " is in the catalog");
  assert.ok(cat.popular.length >= 20 && cat.popular.length <= 30);
  for (const id of ["gmail", "google-maps", "youtube", "yt-music", "instagram", "x"]) {
    assert.ok(ids.has(id), "bundled " + id + " listed");
    const m = JSON.parse(fs.readFileSync(path.join(SEED, "sites", id, "manifest.json"), "utf8"));
    assert.equal(cat.sites.find((s) => s.id === id).url, m.url, id + " url matches its bundled manifest");
  }
});

const W = await import("../webapps.mjs");
const apps = () => path.join(TMP, ".local/share/phone/apps");

test("list: every site, icons only for bundled ones before any fetch", () => {
  const l = W.sites();
  assert.equal(l.sites.length, cat.sites.length);
  assert.ok(l.categories.length > 10 && l.popular.length > 10);
  assert.match(l.sites.find((s) => s.id === "gmail").icon, /^\/sites\/gmail\//);
  assert.equal(l.sites.find((s) => s.id === "github").icon, null);
  assert.equal(l.sites.find((s) => s.id === "github").installed, false);
});

test("online: the site's icon is fetched once, cached and used by the install", async () => {
  let calls = 0;
  const tmp = path.join(TMP, ".local/share/phone/webapp-tmp");
  W.siteDeps.inspect = async () => {
    calls++;
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, "0123456789abcdef.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    return { ok: true, iconToken: "0123456789abcdef", iconGenerated: false, themeColor: "#123456" };
  };
  const r = await W.siteIcons(["github", "not-a-site", "../etc"]);
  assert.deepEqual(Object.keys(r.icons), ["github"]);
  assert.match(r.icons.github, /^\/site-icons\/github\.png\?v=\d+$/);
  await W.siteIcons(["github"]);
  assert.equal(calls, 1, "a cached icon is not fetched again");
  const a = await W.addSite("github");
  assert.deepEqual([a.ok, a.icon], [true, "site"]);
  const m = JSON.parse(fs.readFileSync(path.join(apps(), "github/manifest.json"), "utf8"));
  assert.equal(m.url, "https://github.com/");
  assert.equal(m.themeColor, "#181717", "the catalog's colour first");
  assert.ok(fs.existsSync(path.join(apps(), "github", m.icon)));
  assert.equal((await W.addSite("github")).already, true);
  assert.equal(W.sites().sites.find((s) => s.id === "github").installed, true);
});

test("offline: installs anyway, with a letter icon or none", async () => {
  W.siteDeps.inspect = async () => ({ ok: false, error: "Could not load (no network)" });
  const a = await W.addSite("lichess");
  assert.equal(a.ok, true);
  assert.ok(a.icon === "letter" || a.icon === null);
  const m = JSON.parse(fs.readFileSync(path.join(apps(), "lichess/manifest.json"), "utf8"));
  assert.equal(m.url, "https://lichess.org/");
  assert.ok(!fs.existsSync(path.join(TMP, ".local/share/phone/site-icons/lichess.none")), "offline is not remembered as no icon");
});

test("shared host: a scoped entry installs with its scope; bundled ones install as they are", async () => {
  W.siteDeps.inspect = async () => ({ ok: false });
  const a = await W.addSite("google-sheets");
  assert.equal(a.ok, true);
  const m = JSON.parse(fs.readFileSync(path.join(apps(), "google-sheets/manifest.json"), "utf8"));
  assert.equal(m.scope, "https://docs.google.com/spreadsheets/");
  assert.equal(W.sites().sites.find((s) => s.id === "google-docs").installed, false, "Docs is not Sheets");
  const g = await W.addSite("gmail");      // a development seed still has apps/gmail (release images drop it): already there
  assert.ok(g.ok && (g.already || g.icon === "bundled"), JSON.stringify(g));
  assert.equal((await W.addSite("no-such-site")).ok, false);
});
