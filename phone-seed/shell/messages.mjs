// Messages (passcode lane, board #67, issue #979, 2026-11-07): texts over the cellular modem through ModemManager,
// for the Messages app (apps/messages). Built and tested on the Mac with no SIM: the modem provider is written from
// ModemManager's D-Bus API and docs/MODEM.md, and not yet run against a card (UNVERIFIED until the first SIM). With no SIM
// (or the modem parked) status says so and nothing is sent; no message is ever said to be sent when it was not.
//
// Store: ~/.local/share/phone/messages.json (0600): threads by the other side's number, messages {id, thread, dir
// "in"|"out", body, at, status "sending"|"sent"|"failed"|"received", read}. Texts that arrive are kept here and removed
// from the modem (SIM storage is small).
// MMS (board #225, pictures and group texts) goes through mmsd-tng (shell/mms.mjs, bin/phone-mms). A binary SMS (the
// MMS notification) is handed to mmsd-tng, which downloads the message; it arrives here as an event, its text becomes
// the body, its pictures are copied to ~/.local/share/phone/mms/<message id>/ and listed in parts [{type, file, size,
// name}], and mmsd-tng's copy is deleted. A group thread has members [numbers without ours] and the address is the
// sorted members joined with ","; an incoming group message has from. Sending to several people, or with a picture,
// is an MMS: status stays "sending" until mmsd-tng reports it sent (ref is mmsd-tng's message path meanwhile).
// UNVERIFIED with a carrier: mmsd-tng only works with a SIM, so this is tested against a fake of its D-Bus API.
// Privacy: no route answers while the phone is locked except status (the lock screen shows the notification, which
// follows "Hide notification content"); nothing here logs a message body or a number.
// Who may do what (security review #68): ctx.from "shell" is the shell's WebKit, which is the Messages app but also any
// other page under ~/phone/apps (same origin), so it is not proof of the owner's intent on its own. Reading, deleting
// and marking conversations need "shell". Sending needs "Confirm it's you" showing the recipient and the start of the
// text, except from the shell to a number the owner already has a conversation with (texting a new number, a short
// code included, always asks). Any other caller (an agent with the token) always asks.
//
//   GET  /api/messages/status            -> {ok, provider, ready, why, number?}
//   GET  /api/messages/threads           -> {ok, threads: [{id, address, last, unread, at}]}
//   GET  /api/messages/thread?id=        -> {ok, thread, messages}
//   GET  /api/messages/status            -> ... and mms: true when picture and group messages can be sent
//   GET  /api/messages/part?id=&n=       -> a picture or other attachment of a message (the shell only, not while locked)
//   POST /api/messages/send {to, body}   -> {ok, id, thread, status} or {ok:false, code}
//        to may be a list (a group, MMS); thread: an existing conversation instead of to; attachments: [{type,
//        data (base64), name?}] (JPEG, PNG or GIF, about 1 MB in all)
//   POST /api/messages/read {thread}     POST /api/messages/delete {thread|id}     POST /api/messages/retry {id}
//   event {type:"messages", thread, change: "new"|"status"|"read"|"deleted"}

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import * as MMS from "./mms.mjs";
import { sendFile } from "./util.mjs";

const HOME = process.env.HOME || os.homedir();
export const LIMITS = { bodyMax: 1530, segmentsMax: 10, keep: 20000, sendPerMinute: 10 };
let deps = { file: path.join(HOME, ".local/share/phone/messages.json"), isLocked: () => true, broadcast: () => {}, notify: () => {}, auth: null,
  provider: null, log: (l) => console.log(l), now: () => Date.now(), country: "1",
  mms: null, mmsManual: null, mmsDir: path.join(HOME, ".local/share/phone/mms"), mmsRoot: path.join(HOME, ".mms"),
  mmsHold: () => false };      // true: do not start mmsd-tng (the fake modem's SIM is not one mmsd-tng could use)
let db = null, sendTimes = [];
export function init(d) { const f = deps.file; deps = { ...deps, ...d }; if (deps.file !== f) db = null; }
export function _reset() { db = null; sendTimes = []; mmsState = { at: 0, running: false, service: false }; wapSeen.clear(); ownNumber = null; mmsApplied = null; if (mmsWatcher) { mmsWatcher.stop(); mmsWatcher = null; } }
const say = (l) => { try { deps.log("messages: " + l); } catch { /* none */ } };

// ---------- numbers, segments ----------
// A comparable form: +<country><number> for full numbers, the digits alone for short codes (5 or 6 digits) and
// alphanumeric senders ("Bank") kept as they came. 10 digits are taken as the owner's country (+1 by default).
export function normNumber(s, country = deps.country) {
  const raw = String(s || "").trim();
  if (!raw) return null;
  if (/[A-Za-z]/.test(raw)) return /^[A-Za-z0-9 ._-]{2,11}$/.test(raw) && /[A-Za-z]/.test(raw) && !/\s{2}/.test(raw) && raw.split(/\s+/).length <= 2 && !/^(call|text)\b/i.test(raw) ? raw : null;
  const plus = raw.startsWith("+");
  const d = raw.replace(/\D/g, "");
  if (d.length < 3 || d.length > 15) return null;
  if (plus) return "+" + d;
  if (d.length <= 6) return d;                                   // short code
  if (d.length === 10 && country === "1") return "+1" + d;
  if (d.length === 11 && d.startsWith("1") && country === "1") return "+" + d;
  return "+" + (d.startsWith(country) ? d : country + d);
}
export const threadId = (addr) => "t" + crypto.createHash("sha256").update(addr).digest("hex").slice(0, 12);
// GSM 03.38 basic set (one septet) and the extension set (two): a text that fits uses 160/153 per part, else UCS-2 70/67.
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = "^{}\\[~]|€\f";
export function segments(body) {
  const s = String(body || "");
  let septets = 0, gsm = true;
  for (const ch of s) { if (GSM.includes(ch)) septets += 1; else if (GSM_EXT.includes(ch)) septets += 2; else { gsm = false; break; } }
  if (gsm) return { encoding: "gsm7", units: septets, parts: septets <= 160 ? (septets ? 1 : 0) : Math.ceil(septets / 153), perPart: septets <= 160 ? 160 : 153 };
  const units = [...s].reduce((n, ch) => n + (ch.codePointAt(0) > 0xffff ? 2 : 1), 0);   // UTF-16 code units
  return { encoding: "ucs2", units, parts: units <= 70 ? 1 : Math.ceil(units / 67), perPart: units <= 70 ? 70 : 67 };
}

// ---------- store ----------
function load() {
  if (db) return db;
  try { db = JSON.parse(fs.readFileSync(deps.file, "utf8")); if (!db || !Array.isArray(db.messages)) throw new Error("bad"); db.threads = db.threads || {}; }
  catch { db = { v: 1, threads: {}, messages: [] }; }
  return db;
}
function save() {
  const d = load();
  if (d.messages.length > LIMITS.keep) d.messages = d.messages.slice(-LIMITS.keep);
  fs.mkdirSync(path.dirname(deps.file), { recursive: true });
  const tmp = deps.file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
  fs.renameSync(tmp, deps.file);
}
const newId = () => "m" + crypto.randomBytes(8).toString("hex");
const groupAddress = (members) => [...new Set(members)].sort().join(",");
function addMessage(m) {
  const d = load();
  const members = m.members && new Set(m.members).size > 1 ? [...new Set(m.members)].sort() : null;
  const address = members ? members.join(",") : m.address;
  const t = threadId(address);
  if (!d.threads[t]) d.threads[t] = { id: t, address, created: m.at, ...(members ? { members } : {}) };
  const msg = { id: m.id || newId(), thread: t, dir: m.dir, body: m.body, at: m.at, status: m.status, read: m.dir === "out" || !!m.read };
  if (m.parts && m.parts.length) msg.parts = m.parts;
  if (m.from) msg.from = m.from;
  if (m.mms) msg.mms = true;
  d.messages.push(msg);
  return msg;
}
// What the list and a notification show for a message with no text.
function snippet(m) {
  if (m.body) return m.body;
  const ps = m.parts || [];
  if (!ps.length) return "";
  const pics = ps.filter((x) => x.type.startsWith("image/")).length;
  return pics === ps.length ? (pics > 1 ? pics + " pictures" : "Picture") : ps.length > 1 ? ps.length + " attachments" : "Attachment";
}
function threadList() {
  const d = load();
  const by = new Map();
  for (const m of d.messages) { const t = by.get(m.thread) || { last: null, unread: 0 }; t.last = m; if (!m.read) t.unread++; by.set(m.thread, t); }
  return [...by].map(([id, t]) => ({ id, address: d.threads[id] ? d.threads[id].address : "?", ...(d.threads[id] && d.threads[id].members ? { members: d.threads[id].members } : {}),
    last: { body: snippet(t.last).slice(0, 140), at: t.last.at, dir: t.last.dir, status: t.last.status, ...(t.last.from ? { from: t.last.from } : {}) }, unread: t.unread, at: t.last.at }))
    .sort((a, b) => b.at - a.at);
}

// ---------- providers ----------
// A provider: {name, status() -> {ready, why, number?}, send(address, body) -> {ok, ref?, error?}, list() -> [{ref, address, body, at}], remove(ref)}.
// list() gives a binary SMS (an MMS notification, WAP push) as {ref, address, at, wap: Buffer} with no body.
// The mock answers like a SIM that works, for the app's tests and the harness; on the phone it is used only with
// PHONE_MESSAGES_PROVIDER=mock (development).
export function mockProvider({ ready = true, why = "", fail = false } = {}) {
  const sent = [], inbox = [];
  return { name: "mock", sent, inbox, status: async () => ({ ready, why: ready ? "" : why || "No SIM card" }),
    send: async (address, body) => { if (fail) return { ok: false, error: "network" }; sent.push({ address, body }); return { ok: true, ref: "mock-" + sent.length }; },
    list: async () => inbox.splice(0), remove: async () => ({ ok: true }) };
}
// ModemManager over D-Bus (gdbus and mmcli as the phone user, no sudo: rootfs polkit rule 50-phone-modemmanager allows Messaging; execFile, no shell, so the text
// only needs GVariant string escaping). UNVERIFIED: no SIM has been in this phone.
export const gv = (s) => "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + "'";
const MM = "org.freedesktop.ModemManager1";
export function modemProvider({ run = runCmd } = {}) {
  const gd = (args) => run("gdbus", ["call", "--system", "--dest", MM, ...args]);
  const modemPath = async () => {
    const r = await run("mmcli", ["-L", "-J"]);
    if (!r.ok) return null;
    try { const list = JSON.parse(r.out)["modem-list"] || []; return list[0] || null; } catch { return null; }
  };
  return {
    name: "modem",
    async status() {
      const mp = await modemPath();
      if (!mp) return { ready: false, why: "Cellular is off (no modem in ModemManager)" };
      const r = await run("mmcli", ["-m", mp.split("/").pop(), "-J"]);
      let st = null;
      try { st = JSON.parse(r.out).modem; } catch { /* none */ }
      if (!st) return { ready: false, why: "The modem did not answer" };
      const g = st.generic || {};
      if (g.state === "failed" && /sim-missing/.test(g["state-failed-reason"] || "")) return { ready: false, why: "No SIM card" };
      if (g.state === "locked") return { ready: false, why: "The SIM is locked (PIN)" };
      const reg = ((st["3gpp"] || {})["registration-state"] || "");
      if (!/home|roaming/.test(reg)) return { ready: false, why: "No mobile network" };
      return { ready: true, why: "", number: (g["own-numbers"] || [])[0] || undefined };
    },
    async send(address, body) {
      const mp = await modemPath();
      if (!mp) return { ok: false, error: "no modem" };
      const c = await gd(["--object-path", mp, "--method", MM + ".Modem.Messaging.Create", "{'number': <" + gv(address) + ">, 'text': <" + gv(body) + ">}"]);
      const m = c.ok ? c.out.match(/'(\/org\/freedesktop\/ModemManager1\/SMS\/\d+)'/) : null;
      if (!m) return { ok: false, error: "create failed" };
      const s = await gd(["--object-path", m[1], "--method", MM + ".Sms.Send"]);
      if (!s.ok) { await gd(["--object-path", mp, "--method", MM + ".Modem.Messaging.Delete", "objectpath " + gv(m[1])]); return { ok: false, error: "send failed" }; }
      return { ok: true, ref: m[1] };
    },
    async list() {
      const mp = await modemPath();
      if (!mp) return [];
      const r = await run("mmcli", ["-m", mp.split("/").pop(), "--messaging-list-sms", "-J"]);
      let paths = [];
      try { paths = JSON.parse(r.out)["modem.messaging.sms"] || []; } catch { return []; }
      const out = [];
      for (const p of paths) {
        const q = await run("mmcli", ["-s", p.split("/").pop(), "-J"]);
        try {
          const s = JSON.parse(q.out).sms, c = s.content || {}, pr = s.properties || {};
          // Only texts that fully arrived: a long text's parts show as "receiving" until ModemManager has them all
          // (modem2 2026-11-18: the old test let a partial "deliver" PDU through and then deleted it from the modem).
          if (pr.state !== "received") continue;
          // A binary SMS with no text is almost always an MMS notification (WAP push): receive() hands it to mmsd-tng.
          // mmcli prints the bytes as hex (UNVERIFIED on a real notification; anything else falls back to the note).
          const hex = !c.text && c.data && c.data !== "--" ? String(c.data).replace(/[\s:]/g, "") : "";
          const item = { ref: p, address: c.number, body: c.text || "", at: Date.parse(pr.timestamp) || deps.now() };
          if (hex) { if (/^([0-9a-fA-F]{2})+$/.test(hex)) item.wap = Buffer.from(hex, "hex"); else item.body = MMS_NOTE; }
          out.push(item);
        } catch { /* skip */ }
      }
      return out;
    },
    async remove(ref) { const mp = await modemPath(); return mp ? gd(["--object-path", mp, "--method", MM + ".Modem.Messaging.Delete", "objectpath " + gv(ref)]) : { ok: false }; },
  };
}
// Exported so server.mjs can put the fake modem in front of it (cellular.fakeable, docs/MODEM.md "Fake modem").
export function runCmd(cmd, args, timeout = 15000) {
  return new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (e, out) => resolve({ ok: !e, out: String(out || "") })));
}

// ---------- receiving ----------
// Texts waiting on the modem: into the store, a notification each (it follows the lock screen's privacy setting in the
// notification daemon), then off the modem. Called on ModemManager's Added signal and once a minute while it runs.
const MMS_NOTE = "[A picture or group message (MMS) arrived. This phone could not fetch it.]";
const WAP_HOLD = 10 * 60e3;       // how long a notification waits on the modem for mmsd-tng before the note above
const wapSeen = new Map();        // ref -> when this server first saw it
export async function receive() {
  const p = deps.provider;
  if (!p) return 0;
  let got = [];
  try { got = await p.list(); } catch { return 0; }
  let n = 0;
  for (let g of got) {
    if (g.wap) {
      let r = { ok: false };
      if (deps.mms) { try { await mmsCheck(true); r = await deps.mms.push(g.wap); } catch { r = { ok: false }; } }
      if (r && r.ok) { wapSeen.delete(g.ref); try { await p.remove(g.ref); } catch { /* next pass hands it over again; mmsd-tng drops the repeat */ } say("MMS notification handed over"); continue; }
      if (!wapSeen.has(g.ref)) wapSeen.set(g.ref, deps.now());
      if (deps.mms && deps.now() - wapSeen.get(g.ref) < WAP_HOLD) continue;      // stays on the modem for the next pass
      wapSeen.delete(g.ref);
      g = { ...g, body: MMS_NOTE };
    }
    const address = normNumber(g.address) || String(g.address || "Unknown").slice(0, 32);
    const m = addMessage({ address, dir: "in", body: String(g.body || "").slice(0, LIMITS.bodyMax * 2), at: g.at || deps.now(), status: "received" });
    n++;
    save();
    try { await p.remove(g.ref); } catch { /* stays on the modem until the next pass */ }
    deps.broadcast({ type: "messages", thread: m.thread, change: "new" });
    try { deps.notify({ app: "Messages", appId: "messages", from: address, title: address, body: m.body, tag: "sms-" + m.thread, navigate: { view: "app", app: "messages", thread: m.thread } }); } catch { /* none */ }
  }
  if (n) say(n + " received");
  return n;
}

// ModemManager's Messaging.Added signal, watched with `gdbus monitor` (as the phone user, no sudo): each one runs
// receive(). Restarts with a growing pause when the monitor ends (ModemManager stopped, the modem parked). Only for the
// modem provider; stop() ends it. UNVERIFIED on the phone (no SIM).
let watcher = null;
export function watch({ spawnFn = spawn, now = () => Date.now() } = {}) {
  if (watcher || !deps.provider || deps.provider.name !== "modem") return false;
  let child = null, wait = 5000, stopped = false, buf = "", timer = null;
  const start = () => {
    if (stopped) return;
    const t0 = now();
    child = spawnFn("gdbus", ["monitor", "--system", "--dest", MM]);
    child.stdout.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.includes(MM + ".Modem.Messaging.Added")) receive().catch(() => {});
      }
    });
    child.on("exit", () => {
      child = null;
      if (stopped) return;
      wait = now() - t0 > 60e3 ? 5000 : Math.min(wait * 2, 300e3);
      timer = setTimeout(start, wait);
      timer.unref?.();
    });
    receive().catch(() => {});            // whatever arrived while nothing watched
  };
  start();
  watcher = { stop() { stopped = true; clearTimeout(timer); if (child) child.kill(); watcher = null; } };
  return true;
}
export const stopWatch = () => { if (watcher) watcher.stop(); if (mmsWatcher) { mmsWatcher.stop(); mmsWatcher = null; } };

// ---------- MMS (mmsd-tng through shell/mms.mjs) ----------
let mmsState = { at: 0, running: false, service: false }, mmsWatcher = null, ownNumber = null;
// Is mmsd-tng there and has it a Service (a modem with a working SIM)? start: start its unit when it is not running.
// Asked at most once a minute; its up and down events keep the answer fresh in between.
async function mmsCheck(start) {
  const c = deps.mms;
  if (!c) return mmsState;
  if (start && deps.mmsHold()) start = false;
  if (deps.now() - mmsState.at < 60e3 && (mmsState.running || !start)) return mmsState;
  let s = {};
  try { s = await c.status(); if (start && !s.running && await c.ensure()) s = await c.status(); } catch { s = {}; }
  mmsState = { at: deps.now(), running: !!s.running, service: !!s.service };
  if (mmsState.running) { mmsWatch(); await mmsApply(false); }
  return mmsState;
}
// Listen to mmsd-tng's events (one small bridge process). Started the first time mmsd-tng is seen running, so a phone
// with no SIM has neither the daemon nor the listener.
export function mmsWatch() {
  if (!mmsWatcher && deps.mms && deps.mms.monitor) mmsWatcher = deps.mms.monitor(mmsEvent);
  return !!mmsWatcher;
}
// mmsd-tng's settings. This server hands the notifications over itself (receive()), so mmsd-tng must not also take
// them off the modem. The carrier's MMS address comes from mmsd-tng's own lookup in the provider database; a manual
// one (Settings > Mobile network > APN, deps.mmsManual() -> {mmsc, proxy, port}) replaces it. Sent again only when
// something changed, or when mmsd-tng has just started (force).
let mmsApplied = null;
async function mmsApply(force) {
  const o = { AutoProcessSMSWAP: false };
  let m = null;
  try { m = deps.mmsManual ? deps.mmsManual() : null; } catch { m = null; }
  if (m && m.mmsc) { o.CarrierMMSC = String(m.mmsc); o.CarrierMMSProxy = m.proxy ? String(m.proxy) + (m.port ? ":" + m.port : "") : "NULL"; }
  const key = JSON.stringify(o);
  if (!force && key === mmsApplied) return;
  try { const r = await deps.mms.settings(o); if (r && r.ok) mmsApplied = key; } catch { /* next check */ }
}
const rmDir = (id) => { if (/^m[0-9a-f]{16}$/.test(id)) try { fs.rmSync(path.join(deps.mmsDir, id), { recursive: true, force: true }); } catch { /* none */ } };
// One message from mmsd-tng into the store. Only received ones; ours (drafts, sent) are tracked by ref.
async function importMms(m) {
  if (!m || !m.path || (m.status !== "received" && m.status !== "read")) return false;
  const d = load();
  d.mmsSeen = d.mmsSeen || [];
  const key = path.basename(m.path) + ":" + (m.date || 0);
  if (d.mmsSeen.includes(key)) { try { await deps.mms.remove(m.path); } catch { /* next sync */ } return false; }
  const sender = normNumber(m.sender) || String(m.sender || "Unknown").slice(0, 32);
  let rc = [...new Set((m.recipients || []).map((x) => normNumber(x)).filter(Boolean))].filter((x) => x !== sender);
  const own = normNumber(m.own) || ownNumber;
  // Our own number is among the recipients. When the modem does not know it (many SIMs), a single recipient is us.
  if (own) rc = rc.filter((x) => x !== own); else if (rc.length === 1) rc = [];
  const id = newId();
  let ex = { body: "", parts: [] };
  try { ex = MMS.extract(m, path.join(deps.mmsDir, id), { root: deps.mmsRoot }); } catch { /* an unreadable PDU still shows as a message */ }
  const subject = String(m.subject || "").trim();
  const body = ([subject && !/^no ?subject$/i.test(subject) ? subject : "", ex.body].filter(Boolean).join("\n") || (ex.parts.length ? "" : "[Empty picture message]")).slice(0, LIMITS.bodyMax * 4);
  const msg = addMessage({ id, address: sender, members: rc.length ? [sender, ...rc].slice(0, 40) : null, dir: "in", from: sender, body, parts: ex.parts, mms: true, at: m.date || deps.now(), status: "received" });
  d.mmsSeen.push(key);
  if (d.mmsSeen.length > 300) d.mmsSeen = d.mmsSeen.slice(-300);
  save();
  try { await deps.mms.remove(m.path); } catch { /* seen: the next sync removes it */ }
  deps.broadcast({ type: "messages", thread: msg.thread, change: "new" });
  try { deps.notify({ app: "Messages", appId: "messages", from: sender, title: sender, body: snippet(msg), tag: "sms-" + msg.thread, navigate: { view: "app", app: "messages", thread: msg.thread } }); } catch { /* none */ }
  say("1 MMS received");
  return true;
}
function setOut(msg, status, drop) {
  if (msg.status === status && !msg.ref) return;
  const ref = msg.ref;
  msg.status = status;
  if (drop) delete msg.ref;
  save();
  deps.broadcast({ type: "messages", thread: msg.thread, change: "status" });
  say("MMS " + status);
  if (drop && ref && deps.mms) deps.mms.remove(ref).catch(() => {});
}
// Everything mmsd-tng holds: received messages come in, ours get their state. A message of ours that mmsd-tng no
// longer knows was not sent.
export async function mmsSync() {
  const c = deps.mms;
  if (!c) return 0;
  let r;
  try { r = await c.list(); } catch { return 0; }
  if (!r || !r.ok) return 0;
  let n = 0;
  const by = new Map((r.messages || []).map((m) => [m.path, m]));
  for (const m of r.messages || []) if (await importMms(m)) n++;
  for (const msg of load().messages) {
    if (!msg.mms || msg.dir !== "out" || msg.status !== "sending") continue;
    const m = msg.ref ? by.get(msg.ref) : null;
    if (m && m.status === "sent") setOut(msg, "sent", true);
    else if (m && m.status === "sending_failed") setOut(msg, "failed", true);
    else if (!m && deps.now() - msg.at > 120e3) setOut(msg, "failed", true);
  }
  return n;
}
export function mmsEvent(ev) {
  if (!ev || !deps.mms) return;
  if (ev.ev === "up") {
    mmsState = { at: 0, running: true, service: false };
    mmsApply(true).then(() => mmsSync()).catch(() => {});
  } else if (ev.ev === "down") mmsState = { at: deps.now(), running: false, service: false };
  else if (ev.ev === "added") { mmsState.service = true; importMms(ev.msg).catch(() => {}); }
  else if (ev.ev === "status" || ev.ev === "send-error") {
    const msg = ev.path ? load().messages.find((x) => x.ref === ev.path) : null;
    if (!msg) return;
    if (ev.ev === "send-error" || ev.status === "sending_failed") setOut(msg, "failed", true);
    else if (ev.status === "sent") setOut(msg, "sent", true);
  }
}
async function sendMms(msg, tos, body) {
  const dir = path.join(deps.mmsDir, msg.id), parts = [];
  let r = { ok: false };
  try {
    if (body) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(dir, "text.txt"), body, { mode: 0o600 }); parts.push({ id: "text.txt", type: "text/plain", file: path.join(dir, "text.txt") }); }
    for (const p of msg.parts || []) parts.push({ id: p.file, type: p.type, file: path.join(dir, p.file) });
    r = await deps.mms.send({ to: tos, parts });
  } catch { r = { ok: false }; }
  if (r && r.ok && r.path) { msg.ref = r.path; msg.status = "sending"; } else msg.status = "failed";
  save();
  deps.broadcast({ type: "messages", thread: msg.thread, change: "status" });
  say("MMS " + (msg.status === "failed" ? "refused" : "queued"));
  return msg.status;
}
// GET /api/messages/part?id=&n=: one attachment, for the Messages app's <img>. server.mjs routes it here.
export function servePart(req, res, url, ctx = {}) {
  const end = (code) => { res.writeHead(code); res.end(); };
  if (deps.isLocked()) return end(423);
  if ((ctx.from || "other") !== "shell") return end(403);
  const id = url.searchParams.get("id"), n = Number(url.searchParams.get("n"));
  const m = load().messages.find((x) => x.id === id), part = m && m.parts ? m.parts[n] : null;
  if (!part || !/^m[0-9a-f]{16}$/.test(id) || path.basename(part.file) !== part.file) return end(404);
  const file = path.join(deps.mmsDir, id, part.file);
  let st = null;
  try { st = fs.statSync(file); } catch { st = null; }
  if (!st || !st.isFile()) return end(404);
  const inline = /^(image\/(jpeg|png|gif|webp|bmp)|audio\/|video\/)/.test(part.type);
  res.writeHead(200, { "Content-Type": inline ? part.type : "application/octet-stream", "Content-Length": st.size, "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=86400", ...(inline ? {} : { "Content-Disposition": "attachment" }) });
  return sendFile(res, file);
}

// ---------- routes ----------
const NO = (code, error) => ({ ok: false, code, error });
// null when the send may go ahead, else the refusal. A conversation "exists" when the owner has sent to or received
// from that number before.
async function confirmSend(to, body, shell, ctx, pictures = 0) {
  const d = load(), t = threadId(to);
  if (!body.trim() && pictures) body = pictures > 1 ? pictures + " pictures" : "A picture";
  else if (pictures) body = (pictures > 1 ? pictures + " pictures, " : "A picture, ") + body;
  to = to.split(",").join(", ");
  const known = d.messages.some((m) => m.thread === t && m.status !== "failed");
  if (shell && known) return null;
  if (!deps.auth) return NO("unavailable", "Confirm it's you is not available");
  const preview = body.replace(/\s+/g, " ").trim();
  const reason = ("Text " + to + (known ? "" : " (new number)") + ": \"" + (preview.length > 90 ? preview.slice(0, 89) + "..." : preview) + "\"").slice(0, 139);
  // An agent's text may be answered by the owner's agent trust (agenttrust.mjs, board #86); the owner's own sends from
  // the Messages app never are (they show the sheet for a new number, as before).
  const r = await deps.auth.confirm({ reason, app: "messages", by: shell ? "messages" : (ctx.by || "agent"), ...(shell ? {} : { trust: "messages" }) });
  if (!r.confirmed) return NO(r.reason || "not-confirmed", "not confirmed");
  if (r.token && !deps.auth.consume({ token: r.token, app: "messages", reason })) return NO("token", "confirm token refused");
  return null;
}
async function status() {
  if (!deps.provider) return { ok: true, provider: "none", ready: false, why: "No SIM card" };
  try {
    const s = await deps.provider.status();
    if (s.number) ownNumber = normNumber(s.number);
    // mmsd-tng is started the first time the SIM is ready, and never without one (with none, this only looks
    // whether one is running, which is how the fake service of the no-SIM test gets its listener).
    const mms = deps.mms ? (await mmsCheck(!!s.ready)).service && !!s.ready : false;
    return { ok: true, provider: deps.provider.name, ready: !!s.ready, why: s.why || "", number: s.number, mms };
  }
  catch { return { ok: true, provider: deps.provider.name, ready: false, why: "The modem did not answer" }; }
}
async function sendOne(msg, body) {
  const p = deps.provider;
  let r = { ok: false };
  try { if (p) r = await p.send(load().threads[msg.thread].address, body); } catch { r = { ok: false }; }
  msg.status = r && r.ok ? "sent" : "failed";
  save();
  deps.broadcast({ type: "messages", thread: msg.thread, change: "status" });
  say("send " + msg.status);
  return msg.status;
}
const MMS_OFF = "Picture and group messages are not available right now";
// A message to several people or with pictures. Checked like a text (ready, rate, Confirm it's you), then handed to
// mmsd-tng; the answer is "sending" and the status event follows.
async function sendMmsRoute(tos, body, atts, shell, ctx) {
  if (tos.length > MMS.LIMITS.recipients) return NO("many", "at most " + MMS.LIMITS.recipients + " people in a group");
  if (!body.trim() && !atts.length) return NO("empty", "nothing to send");
  if (body.length > MMS.LIMITS.textMax) return NO("long", "too long");
  if (atts.length > MMS.LIMITS.parts) return NO("many", "at most " + MMS.LIMITS.parts + " pictures");
  const files = [];
  let total = Buffer.byteLength(body);
  for (const a of atts) {
    const type = MMS.baseType(a && a.type);
    if (!a || !MMS.SENDABLE.has(type) || typeof a.data !== "string" || !/^[A-Za-z0-9+/=\s]*$/.test(a.data)) return NO("type", "only JPEG, PNG and GIF pictures can be sent");
    const buf = Buffer.from(a.data, "base64");
    if (!buf.length) return NO("type", "an empty picture");
    total += buf.length;
    files.push({ type, buf, name: String(a.name || "").replace(/[^\w .()-]/g, "").slice(0, 60) });
  }
  if (total > MMS.LIMITS.total) return NO("big", "too big for a picture message (about 1 MB at most)");
  const st = await status();
  if (!st.ready) return NO("not-ready", st.why || "cannot send texts now");
  if (!st.mms) return NO("mms-off", MMS_OFF);
  const now = deps.now();
  sendTimes = sendTimes.filter((t) => now - t < 60e3);
  if (sendTimes.length >= LIMITS.sendPerMinute) return NO("rate", "too many texts in a minute");
  const address = tos.length > 1 ? groupAddress(tos) : tos[0];
  const c = await confirmSend(address, body, shell, ctx, files.length);
  if (c) return c;
  sendTimes.push(now);
  const id = newId(), dir = path.join(deps.mmsDir, id), parts = [];
  try {
    if (files.length) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    files.forEach((f, i) => { const name = i + MMS.extFor(f.type); fs.writeFileSync(path.join(dir, name), f.buf, { mode: 0o600 }); parts.push({ type: f.type, file: name, size: f.buf.length, name: f.name || name }); });
  } catch { rmDir(id); return NO("storage", "could not keep the pictures"); }
  const msg = addMessage({ id, address: tos[0], members: tos.length > 1 ? tos : null, dir: "out", body, parts, mms: true, at: now, status: "sending" });
  save();
  deps.broadcast({ type: "messages", thread: msg.thread, change: "new" });
  const s2 = await sendMms(msg, tos, body);
  return { ok: s2 !== "failed", id: msg.id, thread: msg.thread, status: s2, code: s2 === "failed" ? "failed" : undefined };
}
export async function handle(p, method, b = {}, url = null, ctx = {}) {
  if (!p.startsWith("/api/messages")) return undefined;
  if (p === "/api/messages/status") return status();
  if (deps.isLocked()) return NO("locked", "unlock the phone to read or send texts");
  const shell = (ctx.from || "other") === "shell";
  if (!shell && p !== "/api/messages/send") return NO("caller", "only the Messages app can read or change conversations");
  const q = (k) => (url && url.searchParams ? url.searchParams.get(k) : null) || b[k];
  if (p === "/api/messages/threads") return { ok: true, threads: threadList() };
  if (p === "/api/messages/thread") {
    const id = q("id"), d = load();
    if (!d.threads[id]) return NO("missing", "no such conversation");
    return { ok: true, thread: { id, address: d.threads[id].address, ...(d.threads[id].members ? { members: d.threads[id].members } : {}) }, messages: d.messages.filter((m) => m.thread === id).slice(-500) };
  }
  if (method !== "POST") return NO("method", "POST only");
  if (p === "/api/messages/send") {
    const body = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n") : "";
    const th = typeof b.thread === "string" ? load().threads[b.thread] : null;
    const tos = [...new Set((th ? th.members || [th.address] : Array.isArray(b.to) ? b.to : [b.to]).map((x) => normNumber(x)))];
    if (!tos.length || tos.some((t) => !t || /[A-Za-z]/.test(t))) return NO("number", "not a phone number");
    const atts = Array.isArray(b.attachments) ? b.attachments : [];
    if (tos.length > 1 || atts.length) return sendMmsRoute(tos, body, atts, shell, ctx);
    const to = tos[0];
    if (!body.trim()) return NO("empty", "nothing to send");
    const sg = segments(body);
    if (body.length > LIMITS.bodyMax || sg.parts > LIMITS.segmentsMax) return NO("long", "too long: " + sg.parts + " parts, at most " + LIMITS.segmentsMax);
    const st = await status();
    if (!st.ready) return NO("not-ready", st.why || "cannot send texts now");
    const now = deps.now();
    sendTimes = sendTimes.filter((t) => now - t < 60e3);
    if (sendTimes.length >= LIMITS.sendPerMinute) return NO("rate", "too many texts in a minute");
    const c = await confirmSend(to, body, shell, ctx);
    if (c) return c;
    sendTimes.push(now);
    const msg = addMessage({ address: to, dir: "out", body, at: now, status: "sending" });
    save();
    deps.broadcast({ type: "messages", thread: msg.thread, change: "new" });
    const s2 = await sendOne(msg, body);
    return { ok: s2 === "sent", id: msg.id, thread: msg.thread, status: s2, code: s2 === "sent" ? undefined : "failed" };
  }
  if (p === "/api/messages/retry") {
    const d = load(), m = d.messages.find((x) => x.id === b.id && x.dir === "out" && x.status === "failed");
    if (!m) return NO("missing", "no failed text with that id");
    const st = await status();
    if (!st.ready) return NO("not-ready", st.why);
    const now = deps.now();
    sendTimes = sendTimes.filter((t) => now - t < 60e3);
    if (sendTimes.length >= LIMITS.sendPerMinute) return NO("rate", "too many texts in a minute");
    const c = await confirmSend(d.threads[m.thread].address, m.body, shell, ctx, (m.parts || []).length);
    if (c) return c;
    sendTimes.push(now);
    m.status = "sending"; save();
    if (m.mms) {
      if (!(await mmsCheck(true)).service) { m.status = "failed"; save(); return NO("mms-off", MMS_OFF); }
      const s3 = await sendMms(m, d.threads[m.thread].members || [d.threads[m.thread].address], m.body);
      return { ok: s3 !== "failed", id: m.id, status: s3 };
    }
    const s2 = await sendOne(m, m.body);
    return { ok: s2 === "sent", id: m.id, status: s2 };
  }
  if (p === "/api/messages/read") {
    const d = load();
    let n = 0;
    for (const m of d.messages) if (m.thread === b.thread && !m.read) { m.read = true; n++; }
    if (n) { save(); deps.broadcast({ type: "messages", thread: b.thread, change: "read" }); }
    return { ok: true, read: n };
  }
  if (p === "/api/messages/delete") {
    const d = load();
    const before = d.messages.length;
    const going = d.messages.filter((m) => (b.id ? m.id === b.id : b.thread && m.thread === b.thread));
    if (b.id) d.messages = d.messages.filter((m) => m.id !== b.id);
    else if (b.thread) { d.messages = d.messages.filter((m) => m.thread !== b.thread); delete d.threads[b.thread]; }
    for (const m of going) { if (m.mms) rmDir(m.id); if (m.ref && deps.mms) deps.mms.remove(m.ref).catch(() => {}); }
    const gone = before - d.messages.length;
    if (gone) { save(); deps.broadcast({ type: "messages", thread: b.thread || null, change: "deleted" }); say(gone + " deleted"); }
    return { ok: true, deleted: gone };
  }
  return NO("unknown", "no such route");
}
