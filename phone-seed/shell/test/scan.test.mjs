// Checks for saving scans (shell/photos.mjs saveScan, board #81). node --test shell/test/scan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "scan-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const P = await import("../photos.mjs");
const DIR = path.join(process.env.HOME, "Documents/Scans");
const PDF = Buffer.from("%PDF-1.4\n% a page\n%%EOF\n");

test("a PDF lands in Documents/Scans; a taken name gets a number; never replaced", async () => {
  const a = await P.saveScan(PDF, "Scan 2026-11-07 10.09", "pdf");
  assert.deepEqual([a.ok, a.name], [true, "Scan 2026-11-07 10.09.pdf"]);
  const b = await P.saveScan(PDF, "Scan 2026-11-07 10.09", "pdf");
  assert.equal(b.name, "Scan 2026-11-07 10.09 2.pdf");
  assert.deepEqual(fs.readdirSync(DIR).sort(), ["Scan 2026-11-07 10.09 2.pdf", "Scan 2026-11-07 10.09.pdf"]);
});

test("only real PDFs and JPEGs, and a clean name", async () => {
  assert.equal((await P.saveScan(Buffer.from("<html>no</html>"), "x", "pdf")).ok, false);
  assert.equal((await P.saveScan(PDF, "x", "jpg")).ok, false);
  assert.equal((await P.saveScan(PDF, "x", "exe")).ok, false);
  const r = await P.saveScan(PDF, "../../etc/passwd", "pdf");
  assert.equal(r.ok, true);
  assert.equal(path.dirname(r.path), DIR);
  assert.ok(!/[\/]/.test(r.name));
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
