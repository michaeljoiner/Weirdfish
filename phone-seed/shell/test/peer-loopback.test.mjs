// peer.mjs: the loopback address check (security review #68). A process that binds 127.0.0.2 with the browser's source
// port makes a second /proc/net/tcp line with the same ports; only the 127.0.0.1 line may match, and a connection that
// does not come from 127.0.0.1 never passes. node --test shell/test/peer-loopback.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parseTcp, fromLoopback, fromBrowser } from "../peer.mjs";

const H = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const line = (laddr, lport, raddr, rport, inode) => `   0: ${laddr}:${lport.toString(16).toUpperCase().padStart(4, "0")} ${raddr}:${rport.toString(16).toUpperCase().padStart(4, "0")} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 20 4 30 10 -1`;

test("parseTcp takes only the 127.0.0.1 line", () => {
  const text = H + [line("0200007F", 40001, "0100007F", 7777, "111"), line("0100007F", 40001, "0100007F", 7777, "222")].join("\n") + "\n";
  assert.equal(parseTcp(text, 40001, 7777), "222");
  const only = H + line("0200007F", 40001, "0100007F", 7777, "111") + "\n";
  assert.equal(parseTcp(only, 40001, 7777), null);
  const toOther = H + line("0100007F", 40001, "0200007F", 7777, "333") + "\n";
  assert.equal(parseTcp(toOther, 40001, 7777), null);
});

test("fromLoopback and fromBrowser refuse a connection that is not 127.0.0.1 on both ends", () => {
  const req = (r, l) => ({ socket: { remoteAddress: r, localAddress: l, remotePort: 40001, localPort: 7777 } });
  assert.equal(fromLoopback(req("127.0.0.1", "127.0.0.1")), true);
  assert.equal(fromLoopback(req("::ffff:127.0.0.1", "::ffff:127.0.0.1")), true);
  assert.equal(fromLoopback(req("127.0.0.2", "127.0.0.1")), false);
  assert.equal(fromLoopback(req("127.0.0.1", "127.0.0.3")), false);
  assert.equal(fromLoopback({}), false);
  assert.equal(fromBrowser(req("127.0.0.2", "127.0.0.1"), { procRoot: "/nonexistent" }), false);
});

test("parseTcp skips a TIME_WAIT line (inode 0) and keeps looking (bug audit 2026-11-18)", () => {
  const text = H + [line("0100007F", 40001, "0100007F", 7777, "0"), line("0100007F", 40001, "0100007F", 7777, "444")].join("\n") + "\n";
  assert.equal(parseTcp(text, 40001, 7777), "444");
  assert.equal(parseTcp(H + line("0100007F", 40001, "0100007F", 7777, "0") + "\n", 40001, 7777), null);
});
