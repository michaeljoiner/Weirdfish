// #132 item 7: the IP position is asked over HTTPS only (ipinfo.io, then wttr.in) and never with Location off; the
// status bar weather does not fall back to wttr.in's IP guess then either. node --test shell/test/location-off.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => fs.readFileSync(path.join(dir, f), "utf8");

test("no plain-HTTP location or weather lookups are left", () => {
  // (elsewhere http:// is an XML namespace, a URL base, a feed's own address or the captive portal check)
  for (const f of ["location.mjs", "weather.mjs", "server.mjs"])
    assert.doesNotMatch(src(f), /["'`]http:\/\/(?!127\.0\.0\.1|localhost|\[::1\])[a-z]/i, f);
});

test("here() returns before any network lookup when Location is off", () => {
  const s = src("location.mjs");
  const body = s.slice(s.indexOf("export async function here("));
  const off = body.indexOf("if (!pos && !enabled()) return null;"), ip = body.indexOf("await within(ipP()", body.indexOf("if (!pos) {"));
  assert.ok(off > 0 && ip > off, "the Location-off return comes before the IP lookup");
  assert.match(s, /get\("https:\/\/ipinfo\.io\/json", 5000\)/);
});

test("weather: no IP guess with Location off; the first saved place for the status bar", () => {
  const w = src("weather.mjs");
  assert.doesNotMatch(w, /r\.code === "off" \? await location\.here\(\)/);
  assert.match(w, /error: location\.enabled\(\) \? "no location" : "location off"/);
  assert.match(w, /\(!location\.enabled\(\) && state\(\)\.places\[0\]\)/);
  assert.match(src("server.mjs"), /if \(!location\.enabled\(\)\) \{ if \(!failed\) weather = null; return; \}\n\s*try \{\n\s*const r = await fetch\("https:\/\/wttr\.in/);
});
