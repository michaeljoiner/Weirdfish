// peer.mjs fromShell and fromLocker (passcode lane wiring, 2026-11-07): the socket's process must be WebKit's network
// process (by inode) in the phone-shell or phone-locker unit, not in a Flatpak. A fake /proc tree and fake requests.
// node --test shell/test/peer-units.test.mjs   (Mac or phone)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fromShell, fromLocker } from "../peer.mjs";

const T = fs.mkdtempSync(path.join(os.tmpdir(), "peerunits-"));
const PROC = path.join(T, "proc"), NET = path.join(T, "WebKitNetworkProcess"), FAKE = path.join(T, "fake-WebKitNetworkProcess"), CURL = path.join(T, "curl");
fs.mkdirSync(PROC);
fs.writeFileSync(NET, "webkit"); fs.writeFileSync(FAKE, "webkit"); fs.writeFileSync(CURL, "curl");
const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
let pids = 100;
// one client connection: its tcp line, and the process holding it
function conn({ exe, cgroup, port }) {
  const pid = String(pids++), inode = String(500000 + pids);
  fs.mkdirSync(path.join(PROC, pid, "fd"), { recursive: true });
  fs.symlinkSync(exe, path.join(PROC, pid, "exe"));
  fs.writeFileSync(path.join(PROC, pid, "cgroup"), cgroup);
  fs.symlinkSync(`socket:[${inode}]`, path.join(PROC, pid, "fd", "7"));
  fs.appendFileSync(path.join(PROC, "net", "tcp"), `   1: 0100007F:${hex(port)} 0100007F:${hex(7777)} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1\n`);
  return { socket: { remotePort: port, localPort: 7777, remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" } };
}
fs.mkdirSync(path.join(PROC, "net"));
fs.writeFileSync(path.join(PROC, "net", "tcp"), "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
const opts = { procRoot: PROC, netBins: [NET] };
const U = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/";

test("the shell's and the locker's network processes pass, each only for its own check", () => {
  const sh = conn({ exe: NET, cgroup: U + "phone-shell.service\n", port: 40001 });
  const lk = conn({ exe: NET, cgroup: U + "phone-locker.service\n", port: 40002 });
  assert.equal(fromShell(sh, opts), true);
  assert.equal(fromLocker(sh, opts), false);
  assert.equal(fromLocker(lk, opts), true);
  assert.equal(fromShell(lk, opts), false);
});

test("others do not: curl in the shell's unit, a lookalike binary, a Flatpak, another unit, no socket", () => {
  assert.equal(fromShell(conn({ exe: CURL, cgroup: U + "phone-shell.service\n", port: 40003 }), opts), false);
  assert.equal(fromShell(conn({ exe: FAKE, cgroup: U + "phone-shell.service\n", port: 40004 }), opts), false);
  assert.equal(fromShell(conn({ exe: NET, cgroup: U + "app-flatpak-org.evil.App-1234.scope\n", port: 40005 }), opts), false);
  assert.equal(fromShell(conn({ exe: NET, cgroup: U + "phone-shell-evil.service\n", port: 40006 }), opts), false);
  assert.equal(fromShell(conn({ exe: NET, cgroup: U + "epiphany.service\n", port: 40007 }), opts), false);
  assert.equal(fromShell({ socket: { remotePort: 49999, localPort: 7777, remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" } }, opts), false);
  // review #68: the shell's own process and port, but the connection comes from 127.0.0.2: refused
  const imp = conn({ exe: NET, cgroup: U + "phone-shell.service\n", port: 40009 });
  imp.socket.remoteAddress = "127.0.0.2";
  assert.equal(fromShell(imp, opts), false);
  assert.equal(fromShell({}, opts), false);
  assert.equal(fromShell(conn({ exe: NET, cgroup: U + "phone-shell.service\n", port: 40008 }), { procRoot: PROC, netBins: ["/nonexistent"] }), false);
});
