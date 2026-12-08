// #132 item 5: files sent with util.sendFile (stream.pipeline) are closed when the client aborts (a video seek) and a
// file missing at open time closes the response instead of throwing. node --test shell/test/sendfile.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sendfile-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const { sendFile } = await import("../util.mjs");
const BIG = path.join(TMP, "big.bin");
fs.writeFileSync(BIG, Buffer.alloc(32 << 20, 7));
const fds = () => fs.readdirSync("/dev/fd").length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const f = req.url === "/missing" ? path.join(TMP, "gone.bin") : BIG;
  res.writeHead(200, { "Content-Type": "application/octet-stream" });
  sendFile(res, f, req.url === "/range" ? { start: 100, end: 199 } : undefined);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
test.after(() => server.close());

test("aborted downloads leave no open file behind", async () => {
  await wait(50);
  const before = fds();
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/big" }, (res) => { res.once("data", () => { req.destroy(); resolve(); }); });
      req.on("error", () => resolve());
    });
  }
  await wait(300);
  assert.ok(fds() <= before + 2, `open fds ${before} -> ${fds()}`);
});

test("a file gone at open time closes the response, no uncaught exception", async () => {
  let uncaught = null;
  const h = (e) => { uncaught = e; };
  process.on("uncaughtException", h);
  const r = await new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port, path: "/missing" }, (res) => {
      res.resume(); res.on("end", () => resolve("end")); res.on("error", () => resolve("error")); res.on("aborted", () => resolve("aborted"));
    }).on("error", () => resolve("error"));
  });
  process.off("uncaughtException", h);
  assert.ok(["end", "error", "aborted"].includes(r));
  assert.equal(uncaught, null);
});

test("a range is sent whole", async () => {
  const body = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: "/range" }, (res) => {
    const parts = []; res.on("data", (c) => parts.push(c)); res.on("end", () => resolve(Buffer.concat(parts)));
  }));
  assert.equal(body.length, 100);
});
