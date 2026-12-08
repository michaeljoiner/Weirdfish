// The welcome flow's Fingerprint page after an enrolment (board #17): it says the print saved, with the count, and
// "Add another finger" is only an option next to Continue. node --test shell/test/welcome-finger.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fingerView, mergeFingers, savedCount } from "../ui/welcome-finger.js";

const rt = { finger: "right-thumb", name: "Right thumb" };
const ri = { finger: "right-index-finger", name: "Right index" };

test("no prints yet: Add a fingerprint is the main button, Not now skips", () => {
  const v = fingerView([], 5, false);
  assert.equal(v.primary, "add");
  assert.equal(v.addLabel, "Add a fingerprint");
  assert.equal(v.skipLabel, "Not now");
  assert.equal(v.status, null);
});

test("just saved: says Fingerprint saved with the count, Continue first, Add another finger optional", () => {
  const v = fingerView([rt], 5, true);
  assert.equal(v.title, "Fingerprint saved");
  assert.equal(v.status, "1 fingerprint saved");
  assert.equal(v.primary, "continue");
  assert.equal(v.addLabel, "Add another finger");
  assert.equal(v.addDisabled, false);
  assert.equal(fingerView([rt, ri], 5, true).status, "2 fingerprints saved");
});

test("coming back to the page (Back, resume): the saved state, never the first ask", () => {
  const v = fingerView([rt], 5, false);
  assert.equal(v.title, "Fingerprint");
  assert.equal(v.status, "1 fingerprint saved");
  assert.equal(v.primary, "continue");
  assert.match(v.lead, /Already set up/);
});

test("at the sensor's limit Add another is off", () => {
  const v = fingerView([1, 2, 3].map((i) => ({ finger: "f" + i, name: "F" + i })), 3, true);
  assert.equal(v.addDisabled, true);
  assert.match(v.addLabel, /full/);
});

test("a print this run saved stays listed when the server's list is stale, without duplicates", () => {
  assert.deepEqual(mergeFingers([], [rt]), [rt]);
  assert.deepEqual(mergeFingers([rt], [rt]), [rt]);
  assert.deepEqual(mergeFingers([rt], [rt, ri]).map((f) => f.finger), ["right-thumb", "right-index-finger"]);
  assert.deepEqual(mergeFingers(undefined, undefined), []);
});

test("savedCount", () => {
  assert.equal(savedCount(1), "1 fingerprint saved");
  assert.equal(savedCount(3), "3 fingerprints saved");
});

// The page wiring: the enrol sheet opens only from the add button's tap, and the sheet tells the page a print saved.
const W = readFileSync(new URL("../ui/welcome.js", import.meta.url), "utf8");
const F = readFileSync(new URL("../ui/settings-fingerprints.js", import.meta.url), "utf8");
const page = W.slice(W.indexOf("  async finger(P) {"), W.indexOf("  // Wi-Fi (board task #243)"));

test("the Fingerprint page never opens the enrol sheet by itself", () => {
  assert.ok(page.length > 100, "found the page");
  const calls = page.split("enrollSheet(").length - 1;
  assert.equal(calls, 1, "one call site, inside enrol()");
  // enrol() is called only from the add button's handler and the passcode pad's submit (both taps).
  const uses = [...page.matchAll(/\benrol\(/g)].length;
  assert.equal(uses, 2);
  assert.doesNotMatch(page.slice(0, page.indexOf("const add = btn(")), /\benrol\((S\.code|code)\)/);
  assert.match(page, /fingerView\(fingers, max, justSaved\)/);
  assert.match(page, /mergeFingers\(fps\.fingers, S\.fpSaved\)/);
});

test("the enrol sheet reports a finished print to the welcome flow, and the picker skips enrolled fingers", () => {
  const done = F.slice(F.indexOf("function done()"), F.indexOf("function fail("));
  assert.match(done, /h\.onSaved\) h\.onSaved\(finger\)/);
  assert.match(F, /const taken = new Set\(fingers\.map\(\(f\) => f\.finger\)\)/);
  assert.match(F, /c\.disabled = taken\.has\(k\)/);
  assert.match(page, /onSaved: \(finger\) =>/);
});

test("a print saved this run keeps the step reachable by Back (a replay with prints already skips it)", () => {
  assert.match(W, /finger: \(\) => .*\|\| S\.fpSaved\.length > 0\)/);
});

test("closing the sheet redraws the step even when the passcode pad redrew the page first", () => {
  // the sheet holds the h of the page that opened it; after the pad that page is stale, so P.alive() would skip the redraw
  assert.match(page, /reload: \(\) => \{ if \(S\.root && S\.cur === "finger"\) draw\("finger", 0\); \}/);
  assert.doesNotMatch(page, /reload: \(\) => \{ if \(P\.alive\(\)\)/);
});
