// Checks for POST /api/shots/codes (shell/shots.mjs, board #70: the Camera's live QR codes). node --test
// shell/test/shotscodes.test.mjs. A stand-in zbarimg in ~/.local/bin (HOME is a temporary folder) prints what
// zbarimg -q --xml prints for a Wi-Fi code and a binary (base64) one.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codes-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(path.join(process.env.HOME, ".local/bin"), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const ZB = path.join(process.env.HOME, ".local/bin/zbarimg");
const XML = `<barcodes xmlns='http://zbar.sourceforge.net/2008/barcode'><source href='x.jpg'><index num='0'>` +
  `<symbol type='QR-Code' quality='1' orientation='UP'><data><![CDATA[WIFI:S:Cafe Rio;T:WPA;P:espresso42;;]]></data></symbol>` +
  `<symbol type='QR-Code' quality='1'><data format='base64'><![CDATA[${Buffer.from("héllo").toString("base64")}]]></data></symbol>` +
  `</index></source></barcodes>`;
const S = await import("../shots.mjs");

function call(body) {
  const req = Readable.from(body == null ? [] : [body]); req.method = "POST"; req.headers = {};
  return new Promise((resolve) => {
    const res = { writeHead() {}, end: (s) => resolve(JSON.parse(s)) };
    S.serve(req, res, new URL("http://127.0.0.1:7777/api/shots/codes"));
  });
}
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);

test("no zbarimg: says so (the page stops scanning)", async () => {
  fs.rmSync(ZB, { force: true });
  assert.match((await call(JPEG)).error, /not installed/);
});

test("codes in a frame, base64 decoded; only JPEG or PNG, 1 MB at most; the frame does not stay", async () => {
  fs.writeFileSync(ZB, "#!/bin/sh\n[ -f \"$3\" ] || exit 9\ncat <<'X'\n" + XML + "\nX\n", { mode: 0o755 });
  const r = await call(JPEG);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.codes, [{ type: "QR-Code", data: "WIFI:S:Cafe Rio;T:WPA;P:espresso42;;" }, { type: "QR-Code", data: "héllo" }]);
  assert.match((await call(Buffer.from("GIF89a....."))).error, /JPEG or PNG/);
  assert.match((await call(Buffer.concat([JPEG, Buffer.alloc(1 << 20)]))).error, /JPEG or PNG/);
  assert.deepEqual(fs.readdirSync(process.env.XDG_RUNTIME_DIR).filter((f) => f.startsWith("phone-codes-")), []);
});

test("a frame that comes while one is read is dropped, not queued", async () => {
  fs.writeFileSync(ZB, "#!/bin/sh\nsleep 0.4\ncat <<'X'\n" + XML + "\nX\n", { mode: 0o755 });
  const [a, b] = await Promise.all([call(JPEG), new Promise((ok) => setTimeout(() => ok(call(JPEG)), 50))]);
  assert.equal(a.codes.length, 2);
  assert.equal(b.busy, true);
});

test("the OCR path shares the parser", () => {
  assert.deepEqual(S.parseZbar(XML).map((c) => c.data), ["WIFI:S:Cafe Rio;T:WPA;P:espresso42;;", "héllo"]);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
