// Checks for severe weather alerts (shell/weather.mjs, board #80): parsing the NWS answer, the cache, non-US points, and
// that each alert notifies once. node --test shell/test/wxalerts.test.mjs. fetch is a stand-in; HOME is temporary.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wx-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(path.join(process.env.HOME, ".local/share/phone"), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const STATE = path.join(process.env.HOME, ".local/share/phone");
fs.writeFileSync(path.join(STATE, "weather.json"), JSON.stringify({ units: "us", places: [{ id: "37.8,-122.27", name: "Oakland", lat: 37.8, lon: -122.27 }, { id: "51.51,-0.13", name: "London", lat: 51.51, lon: -0.13 }] }));
const feature = (id, event, severity, extra = {}) => ({ id, properties: { id, event, severity, status: "Actual", urgency: "Expected", headline: event + " issued for the East Bay",
  description: "Gusts to 60 mph.\n\nTrees may fall.", instruction: "Stay indoors.", areaDesc: "East Bay Hills", senderName: "NWS San Francisco", ends: "2099-11-09T18:00:00-08:00", ...extra } });
let calls = [];
let answer = { features: [feature("a1", "Wind Advisory", "Moderate"), feature("a2", "Red Flag Warning", "Severe"), feature("t1", "Test Message", "Minor", { status: "Test" }), feature("a3", "Special Weather Statement", "Minor")] };
globalThis.fetch = async (u, o) => {
  calls.push({ u: String(u), ua: o && o.headers && o.headers["User-Agent"] });
  if (/point=51\./.test(String(u))) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => answer };
};
const W = await import("../weather.mjs");

test("NWS alerts: tests dropped, most severe first, text clipped; a generic User-Agent", async () => {
  const l = await W.alertsFor(37.8, -122.27);
  assert.deepEqual(l.map((a) => a.event), ["Red Flag Warning", "Wind Advisory", "Special Weather Statement"]);
  assert.equal(l[0].instruction, "Stay indoors.");
  assert.equal(calls[0].ua, "phone-weather/1 (personal phone)");
  assert.ok(!/@/.test(calls[0].ua));
  await W.alertsFor(37.8, -122.27);
  assert.equal(calls.length, 1);                                     // cached 10 minutes
  assert.deepEqual(await W.alertsFor(51.51, -0.13), []);            // not a US point: none
});

test("checkAlerts: one notification for the warning; the advisory (off by default, saved place) and Minor ones none", async () => {
  const n1 = await W.checkAlerts();
  assert.equal(n1, 1);
  const led = JSON.parse(fs.readFileSync(path.join(STATE, "weather-alerts.json"), "utf8"));
  assert.equal(led.v, 2);
  assert.deepEqual(Object.keys(led.ev), ["37.8,-122.27|red flag warning"]);
  assert.equal(await W.checkAlerts(), 0);                           // the same alert again: nothing
  fs.writeFileSync(path.join(STATE, "weather.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(STATE, "weather.json"), "utf8")), alerts: false }));
  assert.equal(await W.checkAlerts(), 0);                           // turned off
});

// ---- planAlerts, the calm rules (weather.mjs) ----
const A = (id, event, severity, extra = {}) => ({ id, event, severity, urgency: "Expected", headline: event + " issued by NWS", description: "* WHAT...Water over roads.\n\n* WHERE...Coast.",
  sender: "NWS San Francisco CA", ends: "2099-01-01T00:00:00Z", ...extra });
const HERE = (alerts) => ({ id: "here", name: "Petaluma", here: true, alerts });
const PL = (alerts) => ({ id: "38,-122", name: "Oakland", alerts });
const T0 = Date.UTC(2026, 10, 25, 20);

test("rule 2: an update or segment of one warning (new NWS id) is the same alert; one notification per place", () => {
  let p = W.planAlerts(null, [HERE([A("x.001.1", "Coastal Flood Warning", "Severe")])], T0);
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].silent, false);
  assert.equal(p.posts[0].urgency, "normal");                       // rule 6: a 5 s banner, held by Do Not Disturb
  assert.equal(p.posts[0].tag, "wx-here");
  assert.equal(p.posts[0].body.split("\n")[0], "Water over roads."); // the WHAT line, not the headline
  p.ledger.notes.here = { id: 7, sig: p.posts[0].sig };
  const p2 = W.planAlerts(p.ledger, [HERE([A("x.002.1", "Coastal Flood Warning", "Severe"), A("x.001.1", "Coastal Flood Warning", "Severe")])], T0 + 13 * 60000);
  assert.equal(p2.posts.length, 0);                                 // same event, same end: nothing at all
});

test("rule 1: advisories off by default and only for My Location; Minor never", () => {
  const al = [A("m", "Wind Advisory", "Moderate"), A("n", "Special Weather Statement", "Minor")];
  assert.equal(W.planAlerts(null, [HERE(al)], T0).posts.length, 0);
  const on = W.planAlerts(null, [HERE(al)], T0, { notify: { advisories: true } });
  assert.equal(on.posts.length, 1);
  assert.equal(on.posts[0].urgency, "low");                         // the list only, no banner
  assert.equal(W.planAlerts(null, [PL(al)], T0, { notify: { advisories: true } }).posts.length, 0);
  assert.equal(W.planAlerts(null, [HERE([A("s", "Red Flag Warning", "Severe")])], T0, { notify: { severe: false } }).posts.length, 0);
});

test("rule 3: escalation alerts again; a lapse and re-issue inside the cooldown is quiet; after it, new", () => {
  const n = { notify: { advisories: true } };
  let p = W.planAlerts(null, [HERE([A("a", "Wind Advisory", "Moderate")])], T0, n);
  p.ledger.notes.here = { id: 1, sig: p.posts[0].sig };
  // a new event (Warning) at the same place: loud, the title is the worst one, the text lists both
  const p2 = W.planAlerts(p.ledger, [HERE([A("a", "Wind Advisory", "Moderate"), A("b", "High Wind Warning", "Severe")])], T0 + HOUR, n);
  assert.equal(p2.posts[0].silent, false);
  assert.equal(p2.posts[0].title, "High Wind Warning and 1 more");
  // gone for 7 hours, then back 8 hours after it alerted: inside the 12 h cooldown, so a quiet update
  const p3 = W.planAlerts(p2.ledger, [HERE([])], T0 + 2 * HOUR, n);
  assert.deepEqual(p3.closes, [{ spot: "here", tag: "wx-here" }]);   // rule 4: alerts over, notification away
  p3.ledger.notes.here = { id: 2, sig: "old" };
  const p4 = W.planAlerts(p3.ledger, [HERE([A("c", "High Wind Warning", "Severe")])], T0 + 9 * HOUR, n);
  assert.equal(p4.posts.length, 1);
  assert.equal(p4.posts[0].silent, true);
  // a day later it is new again
  const p5 = W.planAlerts(p4.ledger, [HERE([A("d", "High Wind Warning", "Severe")])], T0 + 40 * HOUR, n);
  assert.equal(p5.posts[0].silent, false);
});

test("rules 2, 5, 6: the same event at two places once; one loud post per check; only life-threatening ones critical", () => {
  const p = W.planAlerts(null, [HERE([A("t", "Tornado Warning", "Extreme", { urgency: "Immediate" })]), PL([A("t2", "Tornado Warning", "Extreme"), A("f", "Flood Watch", "Severe")])], T0);
  assert.equal(p.posts.length, 2);
  assert.equal(p.posts[0].urgency, "critical");
  assert.equal(p.posts[1].title, "Flood Watch, Oakland");           // the tornado warning stays with My Location
  assert.equal(p.posts[1].silent, true);                            // rule 5
  assert.equal(p.posts[1].navigate.link, "place=38,-122");          // a tap opens that place
});

test("upgrade: alerts already notified under the old id list send nothing", () => {
  const p = W.planAlerts(["x.001.1"], [HERE([A("x.001.1", "Coastal Flood Warning", "Severe")])], T0);
  assert.equal(p.posts.length, 0);
  assert.ok(p.ledger.ev["here|coastal flood warning"]);
});
const HOUR = 3600000;

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
