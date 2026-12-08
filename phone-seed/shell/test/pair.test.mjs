// Send text to the phone (board task #69, shell/pair.mjs): cleaning, previews, peers, and one full session on loopback.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as pair from "../pair.mjs";

const events = [], logs = [];
pair.init({ broadcast: (e) => events.push(e), log: (l) => logs.push(l), addresses: () => [{ iface: "wlan0", address: "127.0.0.1" }], port: 0 });
afterEach(() => { pair._reset(); events.length = 0; logs.length = 0; });

const send = (url, text, type = "application/x-www-form-urlencoded") =>
  fetch(url, { method: "POST", headers: { "content-type": type }, body: type.includes("json") ? JSON.stringify({ text }) : new URLSearchParams({ text }).toString(), redirect: "manual" });

test("cleanText: keys lose whitespace, invisible characters and quotes", () => {
  assert.deepEqual(pair.cleanText("key", "  sk-abc​123\n 456﻿ "), { ok: true, text: "sk-abc123456" });
  assert.deepEqual(pair.cleanText("key", '"sk-quoted-key"'), { ok: true, text: "sk-quoted-key" });
  assert.equal(pair.cleanText("key", "   ").ok, false);
  assert.equal(pair.cleanText("key", "clé-ünïcode").ok, false);
  assert.equal(pair.cleanText("key", "x".repeat(2000)).ok, false);
});

test("cleanText: ssh folds a wrapped line, refuses private keys and non-keys", () => {
  const k = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wmN/Cr3JXqmLW7u+g9pTh+wyqDHpSQEIQczXkVx9q me@laptop";
  assert.deepEqual(pair.cleanText("ssh", k.replace(" me@", "\r\n me@") + "\n"), { ok: true, text: k });
  assert.equal(pair.cleanText("ssh", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc").ok, false);
  assert.equal(pair.cleanText("ssh", "hello").ok, false);
});

test("cleanText: text keeps inner spaces", () => {
  assert.deepEqual(pair.cleanText("text", "  my wifi pass  "), { ok: true, text: "my wifi pass" });
});

test("preview never shows the whole secret", () => {
  assert.equal(pair.preview("key", "sk-1234567890abcdef"), "sk-1…cdef");
  assert.equal(pair.preview("key", "short"), "•••••");
  assert.match(pair.preview("ssh", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wmN me@laptop"), /^ssh-ed25519 …/);
});

test("isLocalPeer: private, link-local and loopback only", () => {
  for (const a of ["192.168.0.20", "10.1.2.3", "172.16.42.2", "172.31.0.1", "169.254.3.4", "127.0.0.1", "::1", "fe80::1", "fd00::5", "::ffff:192.168.1.9"]) assert.equal(pair.isLocalPeer(a), true, a);
  for (const a of ["8.8.8.8", "172.32.0.1", "100.64.0.1", "2001:db8::1", "", "::ffff:1.1.1.1"]) assert.equal(pair.isLocalPeer(a), false, a);
});

test("lanAddresses: Wi-Fi and USB, not cellular, VPN, waydroid or loopback", () => {
  const ifs = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    usb0: [{ address: "172.16.42.1", family: "IPv4", internal: false }],
    wlan0: [{ address: "192.168.1.50", family: "IPv4", internal: false }, { address: "fe80::2", family: "IPv6", internal: false }],
    wwan0: [{ address: "10.20.30.40", family: "IPv4", internal: false }],
    waydroid0: [{ address: "192.168.240.1", family: "IPv4", internal: false }],
    tailscale0: [{ address: "100.100.1.1", family: "IPv4", internal: false }],
  };
  assert.deepEqual(pair.lanAddresses(ifs), [{ iface: "wlan0", address: "192.168.1.50" }, { iface: "usb0", address: "172.16.42.1" }]);
});

test("codes: 6 characters, no look-alikes", () => {
  for (let i = 0; i < 200; i++) assert.match(pair.newCode(), /^[2-9A-HJKMNP-Z]{6}$/);
});

test("no listener until open, none after close", async () => {
  assert.equal(pair.state().open, false);
  const s = await pair.open({ kind: "key" });
  assert.equal(s.ok, true);
  const r = await fetch(s.urls[0]);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(r.headers.get("cache-control"), "no-store");
  pair.close();
  await assert.rejects(fetch(s.urls[0]));
  assert.equal(pair.state().open, false);
});

test("a full session: send, preview, accept once; nothing logged or broadcast in clear", async () => {
  const secret = "sk-opencode-0123456789abcdefSECRET";
  const s = await pair.open({ kind: "key", label: "OpenCode Go API key" });
  const r = await send(s.urls[0], "  " + secret.slice(0, 10) + "\n" + secret.slice(10) + "​ ");
  assert.equal(r.status, 200);
  const st = pair.state();
  assert.equal(st.received.length, secret.length);
  assert.equal(st.received.preview, "sk-o…CRET");
  assert.equal(st.received.from, "127.0.0.1");
  // a second send waits for the owner
  assert.equal((await send(s.urls[0], "other")).status, 409);
  const got = pair.accept(s.id);
  assert.deepEqual(got, { ok: true, kind: "key", text: secret });
  assert.equal(pair.accept(s.id).ok, false);                    // one time
  await assert.rejects(fetch(s.urls[0]));                        // and the listener is gone
  const blob = JSON.stringify(events) + logs.join("\n");
  assert.equal(blob.includes(secret), false);
  assert.equal(blob.includes(s.code), false);
  assert.deepEqual(events.map((e) => e.state), ["waiting", "received", "closed"]);
});

test("reject burns the code", async () => {
  const s = await pair.open({ kind: "text" });
  await send(s.urls[0], "not mine");
  const r = pair.reject(s.id);
  assert.notEqual(r.code, s.code);
  assert.equal(r.received, null);
  assert.equal((await fetch(s.urls[0])).status, 404);
  assert.equal((await send(r.urls[0], "mine", "application/json")).status, 200);
  assert.equal(pair.accept(s.id).text, "mine");
});

test("wrong codes end the session after MAX_BAD; other paths don't count", async () => {
  const s = await pair.open({ kind: "key" });
  const base = s.urls[0].replace(/[^/]+$/, "");
  assert.equal((await fetch(base + "favicon.ico")).status, 404);
  assert.equal((await fetch(base + "apple-touch-icon.png")).status, 404);
  assert.equal(pair.state().open, true);
  for (let i = 0; i < pair.MAX_BAD - 1; i++) assert.equal((await fetch(base + "AAAAAA")).status, 404);
  assert.equal(pair.state().open, true);
  assert.equal((await fetch(base + "AAAAAA")).status, 403);
  assert.equal(pair.state().open, false);
});

test("the code is case and dash insensitive; /go redirects a typed code", async () => {
  const s = await pair.open({ kind: "key" });
  const base = s.urls[0].replace(/[^/]+$/, "");
  const typed = s.code.slice(0, 3).toLowerCase() + "-" + s.code.slice(3).toLowerCase();
  assert.equal((await fetch(base + typed)).status, 200);
  const g = await fetch(base + "go?c=" + encodeURIComponent(typed), { redirect: "manual" });
  assert.equal(g.status, 303);
  assert.equal(g.headers.get("location"), "/" + s.code);
});

test("bad input is refused with the form again, and a too-big body is refused", async () => {
  const s = await pair.open({ kind: "ssh" });
  const r = await send(s.urls[0], "-----BEGIN OPENSSH PRIVATE KEY-----\nxyz");
  assert.equal(r.status, 400);
  assert.match(await r.text(), /private key/);
  assert.equal(pair.state().received, null);
  const big = await send(s.urls[0], "ssh-ed25519 " + "A".repeat(pair.MAX_BODY));
  assert.equal(big.status, 413);
});

test("routes", async () => {
  assert.deepEqual((await pair.route("/api/pair", "GET"))[1], { ok: true, open: false });
  const [code, o] = await pair.route("/api/pair/open", "POST", { kind: "nope" });
  assert.equal(code, 400); assert.equal(o.ok, false);
  const [c2, s] = await pair.route("/api/pair/open", "POST", { kind: "key" });
  assert.equal(c2, 200);
  assert.equal((await pair.route("/api/pair/accept", "POST", { id: s.id }))[0], 409);   // nothing sent yet
  assert.equal((await pair.route("/api/pair/close", "POST", { id: "other" }))[1].closed, false);
  assert.equal((await pair.route("/api/pair/close", "POST", { id: s.id }))[1].closed, true);
});

test("offline: no address, no listener", async () => {
  pair.init({ addresses: () => [] });
  const r = await pair.open({ kind: "key" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "offline");
  pair.init({ addresses: () => [{ iface: "wlan0", address: "127.0.0.1" }] });
});
