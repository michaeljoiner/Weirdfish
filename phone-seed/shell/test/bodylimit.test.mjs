// #132 item 1: the server's early 413 used a 1 MB cap for every route but the vCard import, so an edited photo, a scan,
// an edited screenshot or a note's picture over 1 MB never reached its module. node --test shell/test/bodylimit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bodyMax, JSON_MAX } from "../bodylimit.mjs";

const SHELL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => fs.readFileSync(path.join(SHELL, f), "utf8");
const MB = 1 << 20;

test("each file route takes its module's limit; everything else stays at 1 MB", () => {
  assert.equal(bodyMax("/api/photos/save"), 80 * MB);
  assert.equal(bodyMax("/api/photos/scan"), 80 * MB);
  assert.equal(bodyMax("/api/shots/save"), 40 * MB);
  assert.equal(bodyMax("/api/notes/attach"), 16 * MB);
  assert.equal(bodyMax("/api/notes/save"), 4 * MB);
  assert.equal(bodyMax("/api/notes/create"), 4 * MB);
  assert.equal(bodyMax("/api/contacts/import"), 10e6);
  assert.equal(bodyMax("/api/contacts/import/vcf"), 10e6);
  assert.equal(bodyMax("/api/passwords/import"), 6e6);
  assert.equal(bodyMax("/api/messages/send"), 2 * MB);        // an MMS: 1 MB of pictures as base64
  assert.equal(bodyMax("/api/mods/red-clock/assets"), 3 * MB);   // one mod asset (2 MB) as base64
  assert.equal(bodyMax("/api/mods/import"), 12 * MB);
  assert.equal(bodyMax("/api/mods/import/preview"), 12 * MB);
  assert.equal(bodyMax("/api/mods/red-clock/assets/x"), JSON_MAX);
  for (const p of ["/api/photos/delete", "/api/photos/save2", "/api/photos/saved", "/api/settings", "/api/shots/codes", "/api/name", "/", "", undefined, null])
    assert.equal(bodyMax(p), JSON_MAX, String(p));
  // a 2 MB edit, the case the sweep found, now fits
  assert.ok(2 * MB <= bodyMax("/api/photos/save"));
});

test("the table matches the limits the modules read with", () => {
  // the passwords import takes a CSV of LIMITS.importMax characters, up to 3 bytes each
  assert.match(src("passwords.mjs"), /importMax: 2e6/);
  assert.ok(bodyMax("/api/passwords/import") >= 3 * 2e6);
  assert.match(src("mms.mjs"), /LIMITS = \{ total: 1000000,/);
  assert.ok(bodyMax("/api/messages/send") >= 1000000 * 4 / 3 + 20000);
  assert.match(src("mods.mjs"), /asset: 2 \* 1024 \* 1024,/);
  assert.ok(bodyMax("/api/mods/x/assets") >= 2 * MB * 4 / 3 + 20000);
  const photos = src("photos.mjs");
  assert.match(photos, /async function saveEdit[\s\S]{0,200}readBody\(req, 80 << 20\)/);
  assert.match(photos, /"\/api\/photos\/scan"[^\n]*readBody\(req, 80 << 20\)/);
  assert.match(src("shots.mjs"), /async function save\(req[\s\S]{0,160}readBody\(req, 40 << 20\)/);
  const notes = src("notes.mjs");
  assert.match(notes, /"\/api\/notes\/attach"[\s\S]{0,60}readBody\(req, 16 << 20\)/);
  assert.match(notes, /const raw = await readBody\(req, 4 << 20\)/);
  // the server uses this table for its early 413 and its own body()
  const server = src("server.mjs");
  assert.match(server, /import \{ bodyMax as routeBodyMax \} from "\.\/bodylimit\.mjs"/);
  assert.match(server, /req\._path = p;\n\s*if \(bodyTooBig\(req\)\)/);
});
