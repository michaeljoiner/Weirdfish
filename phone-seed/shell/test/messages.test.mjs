// Checks for shell/messages.mjs (Messages, board #67) with the mock provider, a fake ModemManager (recorded commands),
// a fake confirm sheet and a store in a temp folder. node --test shell/test/messages.test.mjs   (Mac or phone)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as M from "../messages.mjs";

const BODY = "Running late, see you at 7? Bring the charger";
let locked, events, notes, logs, file, answer, asked, now;
let trustAsked = [];   // board #86: the trust category each confirm offered
const auth = { confirm: async ({ reason, trust }) => { asked.push(reason); trustAsked.push(trust); return answer === true ? { confirmed: true, token: "t" } : { confirmed: false, reason: answer }; }, consume: () => true };
function setup(provider) {
  M._reset();
  locked = false; events = []; notes = []; logs = []; answer = true; asked = []; now = 1.8e12;
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "msg-")), "messages.json");
  M.init({ file, isLocked: () => locked, broadcast: (e) => events.push(e), notify: (n) => notes.push(n), auth, provider, log: (l) => logs.push(l), now: () => now });
}
const app = (p, b = {}, method = "POST") => M.handle(p, method, b, null, { from: "shell" });
const agent = (p, b = {}, method = "POST") => M.handle(p, method, b, null, { from: "other" });
const noBodiesLogged = () => { const all = logs.join("\n"); assert.ok(!all.includes("late") && !all.includes("555") && !all.includes("+1"), "a log line has a body or number: " + all); };

test("numbers", () => {
  assert.equal(M.normNumber("(555) 010-2020"), "+15550102020");
  assert.equal(M.normNumber("1 555 010 2020"), "+15550102020");
  assert.equal(M.normNumber("+44 20 7946 0958"), "+442079460958");
  assert.equal(M.normNumber("72975"), "72975");                      // short code
  assert.equal(M.normNumber("AMAZON"), "AMAZON");                    // alphanumeric sender
  assert.equal(M.normNumber("12"), null);
  assert.equal(M.normNumber("call me"), null);
  assert.equal(M.threadId("+15550102020"), M.threadId(M.normNumber("555-010-2020")));
});

test("SMS parts: GSM-7 and UCS-2", () => {
  assert.deepEqual(M.segments("a".repeat(160)), { encoding: "gsm7", units: 160, parts: 1, perPart: 160 });
  assert.equal(M.segments("a".repeat(161)).parts, 2);
  assert.equal(M.segments("a".repeat(306)).parts, 2);
  assert.equal(M.segments("a".repeat(307)).parts, 3);
  assert.equal(M.segments("€".repeat(80)).units, 160);               // the extension set counts twice
  assert.equal(M.segments("hi 😀").encoding, "ucs2");
  assert.equal(M.segments("😀".repeat(35)).parts, 1);                 // 70 UTF-16 units
  assert.equal(M.segments("😀".repeat(36)).parts, 2);
});

test("no SIM: status says so and nothing is sent or stored", async () => {
  setup(M.mockProvider({ ready: false, why: "No SIM card" }));
  assert.deepEqual(await app("/api/messages/status", {}, "GET"), { ok: true, provider: "mock", ready: false, why: "No SIM card", number: undefined, mms: false });
  const r = await app("/api/messages/send", { to: "5550102020", body: BODY });
  assert.deepEqual([r.ok, r.code], [false, "not-ready"]);
  assert.deepEqual((await app("/api/messages/threads", {}, "GET")).threads, []);
  setup(null);
  assert.equal((await app("/api/messages/status", {}, "GET")).why, "No SIM card");
});

test("send from the app; a failure says so and can be retried", async () => {
  const p = M.mockProvider();
  setup(p);
  const r = await app("/api/messages/send", { to: "(555) 010-2020", body: BODY });
  assert.ok(r.ok && r.status === "sent");
  assert.deepEqual(p.sent, [{ address: "+15550102020", body: BODY }]);
  assert.equal(asked.length, 1);                                       // a new number asks, even from the app (review #68)
  assert.match(asked[0], /^Text \+15550102020 \(new number\): "Running late/);
  assert.ok((await app("/api/messages/send", { to: "5550102020", body: "second" })).ok);
  assert.equal(asked.length, 1);                                       // an existing conversation does not
  const th = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.equal(th.length, 1);
  assert.equal(th[0].last.body, "second");
  const conv = await app("/api/messages/thread", { id: th[0].id });
  assert.equal(conv.messages.length, 2);
  assert.equal(conv.messages[0].dir, "out");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // the network fails: "failed", then a retry that works
  setup(M.mockProvider({ fail: true }));
  const f = await app("/api/messages/send", { to: "5550102020", body: "x" });
  assert.deepEqual([f.ok, f.status, f.code], [false, "failed", "failed"]);
  M.init({ provider: M.mockProvider() });
  const rr = await app("/api/messages/retry", { id: f.id });
  assert.ok(rr.ok && rr.status === "sent");
  noBodiesLogged();
});

test("checks: numbers, empty, too long, rate", async () => {
  setup(M.mockProvider());
  assert.equal((await app("/api/messages/send", { to: "AMAZON", body: "hi" })).code, "number");
  assert.equal((await app("/api/messages/send", { to: "5550102020", body: "   " })).code, "empty");
  assert.equal((await app("/api/messages/send", { to: "5550102020", body: "a".repeat(1600) })).code, "long");
  let rate = null;
  for (let i = 0; i < 12 && !rate; i++) { const r = await app("/api/messages/send", { to: "5550102020", body: "n" + i }); if (r.code === "rate") rate = i; }
  assert.equal(rate, 10);
});

test("an agent can text only after Confirm it's you, which names the recipient", async () => {
  const p = M.mockProvider();
  setup(p);
  answer = "cancelled";
  assert.equal((await agent("/api/messages/send", { to: "5550102020", body: BODY })).code, "cancelled");
  assert.equal(p.sent.length, 0);
  answer = true;
  assert.ok((await agent("/api/messages/send", { to: "5550102020", body: BODY })).ok);
  assert.match(asked.at(-1), /^Text \+15550102020 \(new number\): "Running late, see you at 7\? Bring the charger"$/);
  // an agent always asks, even for a known number, and cannot read, delete or retry
  assert.ok((await agent("/api/messages/send", { to: "5550102020", body: "again" })).ok);
  assert.match(asked.at(-1), /^Text \+15550102020: "again"$/);
  for (const r of ["/api/messages/threads", "/api/messages/thread", "/api/messages/read", "/api/messages/delete", "/api/messages/retry"])
    assert.equal((await agent(r, { id: "x", thread: "x" }, r.endsWith("s") || r.endsWith("thread") ? "GET" : "POST")).code, "caller", r);
  noBodiesLogged();
});

test("board #86: an agent's text offers the messages trust category; the owner's own send never does", async () => {
  setup(M.mockProvider());
  answer = true; trustAsked = [];
  assert.ok((await agent("/api/messages/send", { to: "5550102020", body: BODY })).ok);
  assert.deepEqual(trustAsked, ["messages"]);
  trustAsked = [];
  assert.ok((await app("/api/messages/send", { to: "5550109999", body: BODY })).ok);    // a new number from the app
  assert.deepEqual(trustAsked, [undefined]);
});

test("locked: nothing to read or send; status still answers", async () => {
  setup(M.mockProvider());
  await app("/api/messages/send", { to: "5550102020", body: BODY });
  locked = true;
  for (const [p, m] of [["/api/messages/threads", "GET"], ["/api/messages/thread", "GET"], ["/api/messages/send", "POST"], ["/api/messages/delete", "POST"]])
    assert.equal((await M.handle(p, m, { to: "5550102020", body: "x", thread: "t" }, null, { from: "shell" })).code, "locked", p);
  assert.ok((await app("/api/messages/status", {}, "GET")).ok);
});

test("receiving: stored, notified, removed from the modem; read and delete", async () => {
  const p = M.mockProvider();
  setup(p);
  p.inbox.push({ ref: "/org/freedesktop/ModemManager1/SMS/3", address: "5550102020", body: BODY, at: now - 5000 }, { ref: "x", address: "AMAZON", body: "Your code is 123456", at: now - 1000 });
  assert.equal(await M.receive(), 2);
  const th = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.deepEqual(th.map((t) => [t.address, t.unread]), [["AMAZON", 1], ["+15550102020", 1]]);
  assert.equal(notes.length, 2);
  assert.equal(notes[1].navigate.app, "messages");
  assert.ok(events.some((e) => e.type === "messages" && e.change === "new"));
  assert.equal((await app("/api/messages/read", { thread: th[1].id })).read, 1);
  assert.equal((await app("/api/messages/threads", {}, "GET")).threads.find((t) => t.id === th[1].id).unread, 0);
  assert.equal((await app("/api/messages/delete", { thread: th[0].id })).deleted, 1);
  assert.equal((await app("/api/messages/threads", {}, "GET")).threads.length, 1);
  noBodiesLogged();
});

test("ModemManager provider: the commands it runs (no shell, text escaped for GVariant)", async () => {
  const calls = [];
  const fake = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(" ");
    if (a.includes("-L -J")) return { ok: true, out: JSON.stringify({ "modem-list": ["/org/freedesktop/ModemManager1/Modem/0"] }) };
    if (a.includes("-m 0 -J")) return { ok: true, out: JSON.stringify({ modem: { generic: { state: "registered", "own-numbers": ["+15550109999"] }, "3gpp": { "registration-state": "home" } } }) };
    if (a.includes("Messaging.Create")) return { ok: true, out: "(objectpath '/org/freedesktop/ModemManager1/SMS/7',)" };
    if (a.includes("Sms.Send")) return { ok: true, out: "()" };
    if (a.includes("--messaging-list-sms")) return { ok: true, out: JSON.stringify({ "modem.messaging.sms": ["/org/freedesktop/ModemManager1/SMS/4"] }) };
    if (a.includes("-s 4 -J")) return { ok: true, out: JSON.stringify({ sms: { content: { number: "+15550102020", text: "hi" }, properties: { "pdu-type": "deliver", state: "received", timestamp: "2026-11-07T10:00:00+00:00" } } }) };
    return { ok: true, out: "" };
  };
  const mp = M.modemProvider({ run: fake });
  assert.deepEqual(await mp.status(), { ready: true, why: "", number: "+15550109999" });
  const tricky = "it's \\ fine\nok";
  const s = await mp.send("+15550102020", tricky);
  assert.deepEqual(s, { ok: true, ref: "/org/freedesktop/ModemManager1/SMS/7" });
  const create = calls.find((c) => c.join(" ").includes("Messaging.Create"));
  assert.equal(create[0], "gdbus");
  assert.equal(create.at(-1), "{'number': <'+15550102020'>, 'text': <'it\\'s \\\\ fine\\nok'>}");
  assert.equal(M.gv("a'b"), "'a\\'b'");
  const got = await mp.list();
  assert.deepEqual(got.map((g) => [g.address, g.body]), [["+15550102020", "hi"]]);
  // no SIM, as ModemManager reports it on this phone (docs/MODEM.md)
  const noSim = M.modemProvider({ run: async (c, a) => a.join(" ").includes("-L") ? { ok: true, out: JSON.stringify({ "modem-list": ["/org/freedesktop/ModemManager1/Modem/0"] }) }
    : { ok: true, out: JSON.stringify({ modem: { generic: { state: "failed", "state-failed-reason": "sim-missing" } } }) } });
  assert.deepEqual(await noSim.status(), { ready: false, why: "No SIM card" });
  const noModem = M.modemProvider({ run: async () => ({ ok: true, out: JSON.stringify({ "modem-list": [] }) }) });
  assert.equal((await noModem.status()).ready, false);
});

test("the modem watcher: a Messaging.Added line runs receive; only for the modem provider", async () => {
  const { EventEmitter } = await import("node:events");
  const p = M.mockProvider();
  setup(p);
  assert.equal(M.watch({ spawnFn: () => { throw new Error("not for mock"); } }), false);
  const kids = [];
  const spawnFn = (cmd, args) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => c.emit("exit"); c.args = [cmd, ...args]; kids.push(c); return c; };
  const modem = { ...p, name: "modem" };
  M.init({ provider: modem });
  assert.equal(M.watch({ spawnFn }), true);
  assert.deepEqual(kids[0].args.slice(0, 5), ["gdbus", "monitor", "--system", "--dest", "org.freedesktop.ModemManager1"]);
  p.inbox.push({ ref: "r1", address: "5550102020", body: "hello", at: now });
  kids[0].stdout.emit("data", "/org/freedesktop/ModemManager1/Modem/0: org.freedesktop.ModemManager1.Modem.Messaging.Added ('/org/freedesktop/ModemManager1/SMS/5', true)\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await app("/api/messages/threads", {}, "GET")).threads.length, 1);
  M.stopWatch();
});

// ---------- MMS (board #225): shell/mms.mjs mockClient stands in for mmsd-tng ----------
import * as MMS from "../mms.mjs";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let mdir, mroot;
function setupMms(provider, mms) {
  setup(provider);
  const base = path.dirname(file);
  mdir = path.join(base, "mms"); mroot = path.join(base, "store");
  fs.mkdirSync(mroot, { recursive: true });
  M.init({ mms, mmsDir: mdir, mmsRoot: mroot });
}
// A stored PDU as mmsd-tng keeps it: junk header, then the parts back to back; attachments name offset and length.
function pdu(name, parts) {
  const f = path.join(mroot, name), head = Buffer.from("HEADER--"), atts = [];
  let off = head.length;
  for (const [id, type, buf] of parts) { atts.push({ id, type, file: f, offset: off, len: buf.length }); off += buf.length; }
  fs.writeFileSync(f, Buffer.concat([head, ...parts.map((x) => x[2])]));
  return atts;
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const partRes = () => { const r = { code: 0, head: null, chunks: [], writeHead(c, h) { r.code = c; r.head = h; }, end(b) { if (b) r.chunks.push(b); r.done = true; }, write(b) { r.chunks.push(b); return true; }, on() { return r; }, once() { return r; }, emit() { return true; } }; return r; };

test("MMS in: a picture with text becomes a message with parts, and mmsd-tng's copy is deleted", async () => {
  const c = MMS.mockClient();
  setupMms(M.mockProvider(), c);
  M.mmsWatch();
  const atts = pdu("a1", [["<smil>", "application/smil", Buffer.from("<smil/>")], ["<t>", "text/plain; charset=utf-8", Buffer.from("Look at this late one")], ["<cat.png>", "image/png", PNG]]);
  const m = { path: "/org/ofono/mms/modemmanager/a1", status: "received", date: now - 5000, sender: "+15550102020", recipients: ["+15550109999"], own: "+15550109999", subject: "", attachments: atts };
  c.inbox.push(m);
  c.emit({ ev: "added", msg: m });
  await tick();
  const ths = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.equal(ths.length, 1);
  assert.equal(ths[0].address, "+15550102020");
  assert.equal(ths[0].members, undefined);
  const t = await app("/api/messages/thread?id=" + ths[0].id, {}, "GET");
  const msgs = (await M.handle("/api/messages/thread", "GET", {}, new URL("http://x/api/messages/thread?id=" + ths[0].id), { from: "shell" })).messages;
  assert.ok(t);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].body, "Look at this late one");
  assert.deepEqual(msgs[0].parts, [{ type: "image/png", file: "0.png", size: PNG.length, name: "cat.png" }]);
  assert.deepEqual(fs.readFileSync(path.join(mdir, msgs[0].id, "0.png")), PNG);
  assert.deepEqual(c.removed, [m.path]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body, "Look at this late one");
  // the same message again (mmsd-tng kept it): not imported twice
  c.emit({ ev: "added", msg: m });
  await tick();
  assert.equal((await M.handle("/api/messages/thread", "GET", {}, new URL("http://x/?id=" + ths[0].id), { from: "shell" })).messages.length, 1);
  noBodiesLogged();
  // the picture: the shell only, not while locked
  const url = new URL("http://x/api/messages/part?id=" + msgs[0].id + "&n=0");
  let r = partRes(); M.servePart({ headers: {} }, r, url, { from: "other" }); assert.equal(r.code, 403);
  locked = true; r = partRes(); M.servePart({ headers: {} }, r, url, { from: "shell" }); assert.equal(r.code, 423); locked = false;
  r = partRes(); M.servePart({ headers: {} }, r, new URL("http://x/?id=" + msgs[0].id + "&n=4"), { from: "shell" }); assert.equal(r.code, 404);
  r = partRes(); M.servePart({ headers: {} }, r, url, { from: "shell" });
  assert.equal(r.code, 200);
  assert.equal(r.head["Content-Type"], "image/png");
  // deleting the message deletes its files
  await app("/api/messages/delete", { id: msgs[0].id });
  assert.equal(fs.existsSync(path.join(mdir, msgs[0].id)), false);
  M.stopWatch();
});

test("MMS in: a group message makes a group thread; a picture alone reads Picture; a path outside the store is not read", async () => {
  const c = MMS.mockClient();
  setupMms(M.mockProvider(), c);
  M.mmsWatch();
  const secret = path.join(path.dirname(file), "secret.txt");
  fs.writeFileSync(secret, "do not copy");
  const atts = [...pdu("g1", [["<p.jpg>", "image/jpeg", PNG]]), { id: "<x>", type: "image/png", file: secret, offset: 0, len: 11 }];
  c.emit({ ev: "added", msg: { path: "/org/ofono/mms/modemmanager/g1", status: "received", date: now, sender: "5550102020", recipients: ["+15550109999", "+15550103030"], own: "+15550109999", subject: "", attachments: atts } });
  await tick();
  const ths = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.deepEqual(ths[0].members, ["+15550102020", "+15550103030"]);
  assert.equal(ths[0].address, "+15550102020,+15550103030");
  assert.equal(ths[0].last.body, "Picture");
  assert.equal(ths[0].last.from, "+15550102020");
  const msgs = (await M.handle("/api/messages/thread", "GET", {}, new URL("http://x/?id=" + ths[0].id), { from: "shell" })).messages;
  assert.equal(msgs[0].parts.length, 1);
  // a reply in the thread goes to both, as an MMS
  const r = await app("/api/messages/send", { thread: ths[0].id, body: "On my way" });
  assert.deepEqual([r.ok, r.status, r.thread], [true, "sending", ths[0].id]);
  assert.deepEqual(c.sent[0].to, ["+15550102020", "+15550103030"]);
  assert.equal(c.sent[0].parts[0].type, "text/plain");
  assert.equal(fs.readFileSync(c.sent[0].parts[0].file, "utf8"), "On my way");
  M.stopWatch();
});

test("MMS out: a picture is queued, stays sending until mmsd-tng says sent; a failure can be retried", async () => {
  const c = MMS.mockClient();
  setupMms(M.mockProvider(), c);
  M.mmsWatch();
  const pic = { type: "image/png", name: "shot.png", data: PNG.toString("base64") };
  const r = await app("/api/messages/send", { to: "555 010 2020", body: "", attachments: [pic] });
  assert.deepEqual([r.ok, r.status], [true, "sending"]);
  assert.equal(c.sent.length, 1);
  assert.deepEqual(c.sent[0].parts.map((p) => p.type), ["image/png"]);
  assert.deepEqual(fs.readFileSync(c.sent[0].parts[0].file), PNG);
  const get = async () => (await M.handle("/api/messages/thread", "GET", {}, new URL("http://x/?id=" + r.thread), { from: "shell" })).messages;
  assert.equal((await get())[0].status, "sending");
  c.emit({ ev: "status", path: "/org/ofono/mms/modemmanager/mock1", status: "sent" });
  await tick();
  assert.equal((await get())[0].status, "sent");
  assert.equal((await get())[0].ref, undefined);
  assert.ok(c.removed.includes("/org/ofono/mms/modemmanager/mock1"));
  // a send error marks it failed, and retry queues it again
  const r2 = await app("/api/messages/send", { to: "5550102020", body: "second", attachments: [pic] });
  c.emit({ ev: "send-error", path: "/org/ofono/mms/modemmanager/mock2" });
  await tick();
  assert.equal((await get())[1].status, "failed");
  const r3 = await app("/api/messages/retry", { id: r2.id });
  assert.deepEqual([r3.ok, r3.status], [true, "sending"]);
  assert.equal(c.sent.length, 3);
  assert.deepEqual(c.sent[2].parts.map((p) => p.type), ["text/plain", "image/png"]);
  // refused: wrong type, too big, too many people, from an agent without the owner's yes
  assert.equal((await app("/api/messages/send", { to: "5550102020", body: "", attachments: [{ type: "application/pdf", data: "AAAA" }] })).code, "type");
  assert.equal((await app("/api/messages/send", { to: "5550102020", body: "", attachments: [{ type: "image/jpeg", data: Buffer.alloc(1000001).toString("base64") }] })).code, "big");
  assert.equal((await app("/api/messages/send", { to: Array.from({ length: 11 }, (_, i) => "55501020" + (10 + i)), body: "hi" })).code, "many");
  answer = "denied";
  const r4 = await agent("/api/messages/send", { to: ["5550102020", "5550103030"], body: "hello both" });
  assert.equal(r4.ok, false);
  assert.match(asked.at(-1), /\+15550102020, \+15550103030/);
  assert.equal(c.sent.length, 3);
  noBodiesLogged();
  M.stopWatch();
});

test("MMS off (no service): a picture is refused, a text still goes; the status says mms false", async () => {
  const c = MMS.mockClient({ service: false });
  const p = M.mockProvider();
  setupMms(p, c);
  assert.equal((await app("/api/messages/status", {}, "GET")).mms, false);
  const r = await app("/api/messages/send", { to: "5550102020", body: "x", attachments: [{ type: "image/png", data: PNG.toString("base64") }] });
  assert.deepEqual([r.ok, r.code], [false, "mms-off"]);
  assert.equal((await app("/api/messages/send", { to: "5550102020", body: BODY })).status, "sent");
  assert.equal(p.sent.length, 1);
});

test("an MMS notification (binary SMS) goes to mmsd-tng and leaves the modem; without it the note comes after the hold", async () => {
  const c = MMS.mockClient();
  const p = M.mockProvider();
  const removed = [];
  p.remove = async (ref) => { removed.push(ref); return { ok: true }; };
  setupMms(p, c);
  p.inbox.push({ ref: "s1", address: "+15550102020", body: "", at: now, wap: Buffer.from([0x00, 0x06, 0x22]) });
  assert.equal(await M.receive(), 0);
  assert.deepEqual(c.pushed.map((b) => [...b]), [[0, 6, 34]]);
  assert.deepEqual(removed, ["s1"]);
  assert.deepEqual((await app("/api/messages/threads", {}, "GET")).threads, []);
  // mmsd-tng cannot take it: it stays on the modem, then becomes the note
  const c2 = MMS.mockClient({ service: false }), p2 = M.mockProvider();
  const item = { ref: "s2", address: "+15550102020", body: "", at: now, wap: Buffer.from([1]) };
  p2.list = async () => [item];
  const gone = [];
  p2.remove = async (ref) => { gone.push(ref); return { ok: true }; };
  setupMms(p2, c2);
  assert.equal(await M.receive(), 0);
  assert.deepEqual(gone, []);
  now += 11 * 60e3;
  assert.equal(await M.receive(), 1);
  assert.deepEqual(gone, ["s2"]);
  const ths = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.match(ths[0].last.body, /could not fetch/);
});

test("mmsd-tng comes up: its SMS watching is switched off and what it holds is synced", async () => {
  const c = MMS.mockClient();
  setupMms(M.mockProvider(), c);
  M.mmsWatch();
  const r = await app("/api/messages/send", { to: ["5550102020", "5550103030"], body: "group hello" });
  assert.equal(r.status, "sending");
  c.inbox.push({ path: "/org/ofono/mms/modemmanager/mock1", status: "sent", date: now, sender: "", recipients: [], own: "", subject: "", attachments: [] });
  c.inbox.push({ path: "/org/ofono/mms/modemmanager/in9", status: "received", date: now, sender: "+15550104040", recipients: [], own: "", subject: "Hi", attachments: pdu("in9", [["<t>", "text/plain", Buffer.from("there")]]) });
  c.emit({ ev: "up" });
  await tick();
  assert.deepEqual(c.settingsSet.at(-1), { AutoProcessSMSWAP: false });
  // a manual MMS address from Settings replaces mmsd-tng's own lookup
  M.init({ mmsManual: () => ({ mmsc: "http://mms.example.net/mms", proxy: "192.0.2.9", port: "8080" }) });
  c.emit({ ev: "up" });
  await tick();
  assert.deepEqual(c.settingsSet.at(-1), { AutoProcessSMSWAP: false, CarrierMMSC: "http://mms.example.net/mms", CarrierMMSProxy: "192.0.2.9:8080" });
  const ths = (await app("/api/messages/threads", {}, "GET")).threads;
  assert.equal(ths.length, 2);
  const mine = (await M.handle("/api/messages/thread", "GET", {}, new URL("http://x/?id=" + r.thread), { from: "shell" })).messages[0];
  assert.equal(mine.status, "sent");
  const theirs = ths.find((t) => t.address === "+15550104040");
  assert.equal(theirs.last.body, "Hi\nthere");
  M.stopWatch();
});

test("mms.mjs: types, extensions and a text part in another charset", () => {
  assert.equal(MMS.baseType('Text/Plain; charset="utf-8"'), "text/plain");
  assert.equal(MMS.extFor("image/jpeg; name=a.jpg"), ".jpg");
  assert.equal(MMS.extFor("application/x-thing"), ".bin");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmsx-")), f = path.join(root, "p");
  fs.writeFileSync(f, Buffer.concat([Buffer.from("xx"), Buffer.from([0x63, 0x61, 0x66, 0xe9])]));
  const ex = MMS.extract({ attachments: [{ id: "<t>", type: "text/plain; charset=iso-8859-1", file: f, offset: 2, len: 4 }] }, path.join(root, "out"), { root });
  assert.deepEqual(ex, { body: "café", parts: [] });
  assert.equal(fs.existsSync(path.join(root, "out")), false);
});
