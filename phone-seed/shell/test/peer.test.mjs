// Checks for shell/peer.mjs (fix 1 of the 2026-11-04 sandbox audit): a client that only sends the extension's Origin
// header is refused; the phone's own Chromium (its binary, by inode) passes. Real HTTP connections on 127.0.0.1 and a
// fake /proc tree describing them. node --test shell/test/peer.test.mjs (Mac or phone).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseTcp, peerPid, fromBrowser } from "../peer.mjs";

const T = fs.mkdtempSync(path.join(os.tmpdir(), "peer-"));
const PROC = path.join(T, "proc"), BIN = path.join(T, "chromium"), OTHER = path.join(T, "curl"), FAKEBIN = path.join(T, "fake-chromium");
fs.mkdirSync(PROC);
fs.writeFileSync(BIN, "browser binary");
fs.writeFileSync(OTHER, "another program");
fs.writeFileSync(FAKEBIN, "browser binary");        // same contents and name, another file: must not pass
const EXT_ORIGIN = "chrome-extension://oagpnekhgaaicffknadfoiebfffcegak";
const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");

// The same gate as server.mjs's, with peer.mjs's check: the extension routes need Origin AND the browser.
function gate(req) {
  const p = req.url.split("?")[0];
  const ext = req.headers.origin === EXT_ORIGIN && p === "/api/location/web" && fromBrowser(req, { procRoot: PROC, browserBin: BIN });
  return ext || req.headers["x-phone-token"] === "tok";
}
let describe = null;     // set per test: (clientPort, serverPort) -> writes the fake /proc for that connection
const srv = http.createServer((req, res) => {
  if (describe) describe(req.socket.remotePort, req.socket.localPort);
  const ok = gate(req);
  res.writeHead(ok ? 200 : 401).end(ok ? "ok" : "token");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const PORT = srv.address().port;
const ask = (headers) => new Promise((ok, bad) => {
  const r = http.request({ host: "127.0.0.1", port: PORT, path: "/api/location/web", method: "POST", headers, agent: false }, (res) => { res.resume(); ok(res.statusCode); });
  r.on("error", bad);
  r.end("{}");
});
function procFor(exe, cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-chromium.scope\n") {
  return (clientPort, serverPort) => {
    fs.rmSync(PROC, { recursive: true, force: true });
    fs.mkdirSync(path.join(PROC, "net"), { recursive: true });
    fs.writeFileSync(path.join(PROC, "net/tcp"), "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
      `   0: 0100007F:${hex(serverPort)} 0100007F:${hex(clientPort)} 01 0:0 00:0 0 1000 0 777001 1\n` +
      `   1: 0100007F:${hex(clientPort)} 0100007F:${hex(serverPort)} 01 0:0 00:0 0 1000 0 777002 1\n`);
    for (const [pid, link] of [["100", "socket:[777001]"], ["4242", "socket:[777002]"]]) {
      fs.mkdirSync(path.join(PROC, pid, "fd"), { recursive: true });
      fs.symlinkSync(link, path.join(PROC, pid, "fd", "7"));
    }
    fs.symlinkSync(exe, path.join(PROC, "4242", "exe"));
    fs.writeFileSync(path.join(PROC, "4242", "cgroup"), cgroup);
  };
}

test("a client that only sends the extension's Origin is refused (401)", async () => {
  describe = procFor(OTHER);
  assert.equal(await ask({ Origin: EXT_ORIGIN }), 401);
});

test("the browser binary passes without the token", async () => {
  describe = procFor(BIN);
  assert.equal(await ask({ Origin: EXT_ORIGIN }), 200);
});

test("a copy of the browser at another inode (a sandbox's own file) is refused", async () => {
  describe = procFor(FAKEBIN);
  assert.equal(await ask({ Origin: EXT_ORIGIN }), 401);
});

test("the browser binary inside a Flatpak scope is refused", async () => {
  describe = procFor(BIN, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-org.evil.App-1234.scope\n");
  assert.equal(await ask({ Origin: EXT_ORIGIN }), 401);
});

test("the browser without the extension's Origin still needs the token", async () => {
  describe = procFor(BIN);
  assert.equal(await ask({}), 401);
  assert.equal(await ask({ "X-Phone-Token": "tok" }), 200);
});

test("no /proc entry for the connection: refused", async () => {
  describe = (c, s) => { fs.rmSync(PROC, { recursive: true, force: true }); fs.mkdirSync(path.join(PROC, "net"), { recursive: true }); fs.writeFileSync(path.join(PROC, "net/tcp"), "header\n"); };
  assert.equal(await ask({ Origin: EXT_ORIGIN }), 401);
});

test("parseTcp picks the client's socket, not the server's", () => {
  const t = "h\n   0: 0100007F:1E61 0100007F:D431 01 0:0 00:0 0 1000 0 11 1\n   1: 0100007F:D431 0100007F:1E61 01 0:0 00:0 0 1000 0 22 1\n";
  assert.equal(parseTcp(t, 0xD431, 0x1E61), "22");
  assert.equal(parseTcp(t, 0xD432, 0x1E61), null);
  assert.equal(peerPid({ socket: {} }, PROC), null);
});

test.after(() => { srv.close(); fs.rmSync(T, { recursive: true, force: true }); });
