// phone-share: nearby sharing for the phone over Wi-Fi LAN: Google Quick Share (nearby.mjs),
// LocalSend (localsend.mjs, iPhone/Android/Mac apps) and a browser drop page (drop.mjs, for an
// iPhone with nothing installed). One switch turns all three on for 10 minutes.
// Runs only on demand as the user unit phone-share (systemd/phone-share.service), started by
// shell/share.mjs. It exits by itself when it is not visible, not scanning and has no transfer,
// so nothing (no socket, no mDNS, no BLE) runs while sharing is off.
//
// Control: HTTP over the unix socket $XDG_RUNTIME_DIR/phone-share.sock (JSON):
//   GET  /state                        -> state()
//   POST /visible {on, minutes?}       on: publish mDNS and listen for minutes (default 10)
//   POST /scan {on, seconds?}          look for receivers (mDNS browse + BLE wake-up), default 60 s
//   POST /send {device, files?, url?}  send files (absolute paths) or a link to a found device
//   POST /respond {id, accept}         answer an incoming request
//   POST /cancel {id}                  stop a transfer
//   POST /offer {files, clear?}        files the drop page offers for download (turns sharing on)
//   GET  /qr                           {url, svg}: the drop page link and its QR code
// Changes go to the shell as POST /api/share/event (broadcast as the `share` event).
// Docs: docs/SHARE.md. Protocol: share/nearby.mjs.

import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Inbound, Outbound, endpointInfo, serviceName, parseServiceName, parseEndpointInfo, newEndpointId, b64url, unb64url } from "./nearby.mjs";
import { LocalSend, lanInfo } from "./localsend.mjs";
import { Drop } from "./drop.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const HOME = os.homedir();
const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
const SOCK = path.join(RUN, "phone-share.sock");
const API = process.env.PHONE_API || "http://127.0.0.1:7777";
// phone-server's per-boot token (docs/API.md "Token"), read for every call.
const TOKEN_FILE = `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`}/phone-api-token`;
const token = () => { try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; } };
const CONF = path.join(HOME, ".local/share/phone/share.json");
const TYPE = "_FC9F5ED42C8A._tcp";
const ASK_SECONDS = 60;
const MAX_INBOUND = 4;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
function conf() { try { return JSON.parse(fs.readFileSync(CONF, "utf8")); } catch { return {}; } }
const deviceName = () => String(conf().name || os.hostname() || "Phone").slice(0, 60);

const endpointId = newEndpointId();
const ls = new LocalSend({ alias: deviceName(), dir: path.join(HOME, ".local/share/phone/share"), log });
const drop = new Drop({ name: deviceName(), log });
let visibleUntil = 0, visTimer = null, server = null, publisher = null;
let scanUntil = 0, scanTimer = null, browser = null, ble = null;
const devices = new Map();        // endpoint id -> {id, name, type, host, port}
const transfers = new Map();      // id -> transfer record
let seq = 0;

// ---- state and events -------------------------------------------------------

function pub(t) {
  return {
    id: t.id, dir: t.dir, via: t.via || "quickshare", peer: t.peer, state: t.state, pin: t.pin || null, files: t.files || [],
    text: t.text ? { kind: t.text.kind, title: t.text.title } : null, done: t.done || 0, total: t.total || 0,
    saved: t.saved || [], error: t.error || null, started: t.started,
  };
}

function state() {
  return {
    ok: true, name: deviceName(), visible: visibleUntil > Date.now(), until: visibleUntil || null,
    scanning: scanUntil > Date.now(), scanUntil: scanUntil || null,
    devices: [...devices.values(), ...ls.devices.values()].map(({ id, name, type, kind }) => ({ id, name, type, kind: kind || "quickshare" })),
    transfers: [...transfers.values()].map(pub),
    drop: drop.url ? { url: drop.url, offered: drop.offered.map(({ name, size }) => ({ name, size })) } : null,
  };
}

function api(p, body) {
  return fetch(API + p, { method: "POST", headers: { "Content-Type": "application/json", ...(token() ? { "X-Phone-Token": token() } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) })
    .then((r) => r.json()).catch(() => ({ ok: false }));
}

let evTimer = null;
function changed() {
  maybeExit();                    // before the debounce: every change may be the last one
  if (evTimer) return;
  evTimer = setTimeout(() => { evTimer = null; api("/api/share/event", state()); }, 150);
}

// One app identity for every share notification (banner, progress, results, the accept prompt),
// so the shade groups them under "Share" with the app's icon.
const APP = "Share", ICON_FILE = path.join(ROOT, "apps/share/icon.png"), ENTRY = "phone-share";
const notify = (n) => api("/api/notifications/send", { app: APP, icon: ICON_FILE, desktopEntry: ENTRY, navigate: { view: "app", app: "share" }, ...n });

// ---- visibility: TCP listener + mDNS ------------------------------------------

function startServer() {
  if (server) return Promise.resolve();
  server = net.createServer(onInbound);
  server.maxConnections = MAX_INBOUND;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const lan = lanInfo();
    if (!lan) { server = null; return reject(new Error("Wi-Fi is not connected")); }
    server.listen(Number(conf().port) || 0, lan.address, () => resolve());   // Wi-Fi only, not usb0 or waydroid0
  });
}

function stopServer() {
  if (server) { server.close(); server = null; }
}

function publish() {
  if (publisher) return;
  const port = server.address().port;
  const info = b64url(endpointInfo(deviceName(), 1));
  publisher = spawn("avahi-publish", ["-s", serviceName(endpointId), TYPE, String(port), `n=${info}`], { stdio: ["ignore", "ignore", "pipe"] });
  publisher.stderr.on("data", (d) => log("avahi-publish:", String(d).trim()));
  publisher.on("exit", () => { publisher = null; });
  publisher.on("error", (e) => { log("avahi-publish:", e.message); publisher = null; });
  log(`visible as "${deviceName()}" on port ${port}`);
}

function unpublish() {
  if (publisher) { publisher.kill("SIGTERM"); publisher = null; }
}

async function setVisible(on, minutes = 10) {
  clearTimeout(visTimer);
  if (on) {
    minutes = Math.max(1, Math.min(60, Number(minutes) || 10));
    await startServer();
    publish();
    await startLocal(true);
    await drop.start().catch((e) => log("drop:", e.message));
    visibleUntil = Date.now() + minutes * 60000;
    visTimer = setTimeout(() => setVisible(false), minutes * 60000);
  } else {
    visibleUntil = 0;
    unpublish();
    stopServer();                     // running transfers keep their sockets
    drop.wind();                      // no new requests; running uploads finish (30 min cap)
    ls.wind();
    log("hidden");
  }
  changed();
}

// ---- LocalSend and the drop page ----------------------------------------------

let lsWired = false;
async function startLocal(receive) {
  if (!lsWired) {
    lsWired = true;
    ls.on("device", (d) => { log(`found ${d.name} (LocalSend)`); changed(); });
    ls.on("request", (s) => onSession(s, "localsend"));
    drop.on("request", (s) => onSession(s, "browser"));
  }
  try { await ls.start(receive); ls.announce(); setTimeout(() => ls.announce(), 2500).unref(); }
  catch (e) { log("localsend:", e.message); }
}

// An incoming LocalSend or browser upload waiting for consent: same prompt, folders and
// notifications as Quick Share.
// One prompt per sender at a time, and none for 10 s after the owner declined that sender.
const declinedAt = new Map();          // ip -> ms
function throttled(ip) {
  if (!ip) return false;
  if (Date.now() - (declinedAt.get(ip) || 0) < 10000) return true;
  return [...transfers.values()].some((t) => t.ip === ip && t.state === "ask");
}

function onSession(s, via) {
  if (throttled(s.ip)) { s.decide(false); return; }
  const id = "in" + ++seq;
  const t = { id, dir: "in", via, peer: s.peer, state: "ask", started: Date.now(), files: s.files.map(({ name, size, mime }) => ({ name, size, mime })),
    total: s.total, done: 0, ip: s.ip };
  t.session = s;
  transfers.set(id, t);
  log(`request from ${t.peer} (${via}): ${summary(t)}`);
  s.on("progress", (p) => { t.done = p.done; progress(t); });
  s.on("done", (d) => { t.state = "done"; t.saved = d.saved; finishIn(t, { saved: d.saved, text: null }); changed(); });
  s.on("error", (e) => {
    if (t.state === "done") return;
    t.error = e.message;
    if (t.state === "receiving") notify({ title: `Transfer from ${t.peer} failed`, body: e.message, tag: "share-" + id });
    t.state = t.state === "ask" ? "cancelled" : "failed";
    closeAsk(t);
    changed();
  });
  s.on("close", () => { closeAsk(t); setTimeout(() => { transfers.delete(id); changed(); }, 30000).unref(); changed(); });
  ask(t);
  changed();
}

// ---- receiving ---------------------------------------------------------------

// At most 200 bytes of UTF-8 (filesystems allow 255; room for " (12)"), extension kept.
function cutBytes(str, max) {
  let out = "";
  for (const ch of str) { if (Buffer.byteLength(out + ch) > max) break; out += ch; }
  return out;
}
function uniquePath(dir, name) {
  name = path.basename(String(name)).replace(/[\x00-\x1f/\\]/g, "_").replace(/^\.+/, "") || "file";
  if (Buffer.byteLength(name) > 200) {
    const ext = cutBytes(path.extname(name), 20);
    name = cutBytes(name.slice(0, name.length - path.extname(name).length), 200 - Buffer.byteLength(ext)) + ext;
  }
  let p = path.join(dir, name);
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

function folderFor(meta) {
  if (meta.mime.startsWith("image/") || meta.kind === 1) return path.join(HOME, "Pictures");
  if (meta.mime.startsWith("video/") || meta.kind === 2) return path.join(HOME, "Videos");
  return path.join(HOME, "Downloads");
}

const sizeText = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " kB");
function summary(t) {
  if (t.text) return t.text.kind === "url" ? `Link: ${t.text.title}` : "Text";
  const f = t.files;
  return (f.length === 1 ? f[0].name : `${f.length} files`) + `, ${sizeText(t.total)}`;
}

function onInbound(sock) {
  const id = "in" + ++seq;
  const t = { id, dir: "in", peer: "Unknown device", state: "connecting", started: Date.now(), files: [],
    ip: (sock.remoteAddress || "").replace(/^::ffff:/, "") };
  transfers.set(id, t);
  sock.setTimeout(45000, () => sock.destroy());
  const ib = new Inbound(sock);
  t.ch = ib;
  ib.on("intro", (i) => {
    if (throttled(t.ip)) { t.state = "declined"; ib.reject(2); return; }
    Object.assign(t, { peer: i.name || "Unknown device", pin: i.pin, files: i.files, text: i.text, total: i.total, state: "ask" });
    log(`request from ${t.peer}: ${summary(t)} (PIN ${t.pin})`);
    ask(t);
    changed();
  });
  ib.on("progress", (p) => { t.done = p.done; progress(t); });
  ib.on("done", (d) => { t.state = "done"; t.saved = d.saved; finishIn(t, d); changed(); });
  ib.on("error", (e) => {
    if (t.state === "done") return;
    t.error = e.message;
    if (t.state === "receiving") notify({ title: `Transfer from ${t.peer} failed`, body: e.message, tag: "share-" + id });
    t.state = "failed";
    changed();
  });
  ib.on("close", () => { closeAsk(t); setTimeout(() => { transfers.delete(id); changed(); }, 30000).unref(); changed(); });
  changed();
}

// The accept prompt: a critical notification with Accept and Decline, answered from the banner,
// the shade or POST /respond. It times out after ASK_SECONDS.
function ask(t) {
  const body = summary(t) + (t.pin ? `\nPIN ${t.pin}` : "");
  const p = spawn(path.join(ROOT, "bin/notify"), ["-a", APP, "-i", ICON_FILE, "--desktop-entry", ENTRY, "-u", "critical",
    "-A", "accept=Accept", "-A", "decline=Decline", "--print-id", "--wait", String(ASK_SECONDS), "--", `${t.peer} wants to share`, body],
  { stdio: ["ignore", "pipe", "pipe"] });
  t.asker = p;
  p.on("error", (e) => log("notify:", e.message));
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { const n = parseInt(String(d), 10); if (n) t.askId = n; });
  p.on("exit", () => {
    t.asker = null;
    if (t.state !== "ask") return;
    const r = out.trim();
    respond(t, r === "action:accept", r === "timeout" ? 5 : 2);
  });
}

function closeAsk(t) {
  if (t.asker) { t.asker.kill("SIGTERM"); t.asker = null; }
  if (t.askId) { api("/api/notifications/close", { id: t.askId }); t.askId = null; }
}

function respond(t, accept, status = 2) {
  if (!t || t.state !== "ask") return false;
  closeAsk(t);
  const no = (st) => (t.session ? t.session.decide(false) : t.ch.reject(st));
  if (!accept) { t.state = "declined"; if (t.ip) declinedAt.set(t.ip, Date.now()); no(status); changed(); return true; }
  if (t.total) {
    const need = new Map();
    for (const f of t.files) need.set(folderFor(f), (need.get(folderFor(f)) || 0) + f.size);
    for (const [dir, n] of need) {
      fs.mkdirSync(dir, { recursive: true });
      const s = fs.statfsSync(dir);
      if (s.bavail * s.bsize < n + 200e6) { t.state = "failed"; t.error = "Not enough space"; no(3); changed(); return true; }
    }
  }
  t.state = "receiving";
  t.done = 0;
  const dest = (meta) => uniquePath(folderFor({ kind: 0, ...meta }), meta.name);
  if (t.session) {
    // Reserve each name now (uploads may run in parallel), so two files never get the same path.
    const taken = new Set();
    t.session.decide(true, (meta) => {
      let p = dest(meta);
      for (let i = 1; taken.has(p); i++) p = uniquePath(path.dirname(p), `${path.parse(meta.name).name} (${i})${path.extname(meta.name)}`);
      taken.add(p);
      return p;
    });
  } else t.ch.accept(dest);
  changed();
  return true;
}

let progTimer = 0;
function progress(t) {
  const now = Date.now();
  if (now - (t.lastProg || 0) < 1000) return;
  t.lastProg = now;
  const pct = t.total ? Math.floor((t.done / t.total) * 100) : 0;
  notify({ title: `Receiving from ${t.peer}`, body: summary(t), progress: pct, urgency: "low", tag: "share-" + t.id, silent: true });
  clearTimeout(progTimer);
  progTimer = setTimeout(changed, 300);
}

async function finishIn(t, d) {
  log(`received from ${t.peer}: ${d.saved.length} file(s)${d.text ? ", " + d.text.kind : ""}`);
  if (d.text) {
    const v = d.text.value;
    if (d.text.kind === "url" && /^https?:\/\//i.test(v)) {
      await api("/api/open", { url: v });
      notify({ title: `Link from ${t.peer}`, body: v.slice(0, 300), tag: "share-" + t.id });
    } else {
      const file = uniquePath(path.join(HOME, "Downloads"), `Text from ${t.peer.replace(/[^\w .-]/g, "")}.txt`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, v);
      const c = spawn("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"] });
      c.on("error", () => {});
      c.stdin.on("error", () => {});
      c.stdin.end(v);
      t.saved = [file];
      notify({ title: `Text from ${t.peer}`, body: `Copied. Saved as ${path.basename(file)}`, tag: "share-" + t.id });
    }
    return;
  }
  const names = d.saved.map((p) => path.basename(p));
  const where = [...new Set(d.saved.map((p) => "~/" + path.relative(HOME, path.dirname(p))))].join(", ");
  const img = d.saved.length === 1 && /\.(png|jpe?g|webp)$/i.test(d.saved[0]) ? d.saved[0] : undefined;
  notify({ title: `Received from ${t.peer}`, body: `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} in ${where}`, image: img, tag: "share-" + t.id });
}

// ---- finding receivers and sending -------------------------------------------

function startScan(seconds = 60) {
  clearTimeout(scanTimer);
  seconds = Math.max(10, Math.min(180, Number(seconds) || 60));
  scanUntil = Date.now() + seconds * 1000;
  scanTimer = setTimeout(stopScan, seconds * 1000);
  if (!browser) {
    browser = spawn("avahi-browse", ["-rpk", TYPE], { stdio: ["ignore", "pipe", "ignore"] });
    let rest = "";
    browser.stdout.on("data", (d) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop();
      for (const l of lines) onBrowse(l);
    });
    browser.on("exit", () => { browser = null; });
    browser.on("error", (e) => { log("avahi-browse:", e.message); browser = null; });
  }
  startLocal(false);
  if (!ble) {
    ble = spawn("/usr/bin/python3", [path.join(HERE, "ble-adv.py")], { stdio: ["ignore", "pipe", "pipe"] });
    ble.stdout.on("data", (d) => log(String(d).trim()));
    ble.stderr.on("data", (d) => log(String(d).trim()));
    ble.on("exit", () => { ble = null; });
    ble.on("error", (e) => { log("ble-adv:", e.message); ble = null; });
  }
  changed();
}

function stopScan() {
  clearTimeout(scanTimer);
  scanUntil = 0;
  if (browser) browser.kill("SIGTERM");
  if (ble) ble.kill("SIGTERM");
  browser = ble = null;
  devices.clear();
  ls.wind(true);                      // keeps running if sharing is on
  changed();
}

function unescapeAvahi(s) { return s.replace(/\\(\d{3})/g, (_, n) => String.fromCharCode(Number(n))).replace(/\\(.)/g, "$1"); }

function onBrowse(line) {
  const f = line.split(";");
  if (f[0] === "-" && f.length >= 6) {          // one interface/protocol record went away
    const id = parseServiceName(unescapeAvahi(f[3]));
    const d = id && devices.get(id);
    if (d && d.recs.delete(f[1] + f[2]) && !d.recs.size) { devices.delete(id); changed(); }
    return;
  }
  if (f[0] !== "=" || f.length < 10) return;
  const [, iface, proto, rawName, , , , addr, port, ...txtParts] = f;
  const id = parseServiceName(unescapeAvahi(rawName));
  if (!id || id === endpointId || iface === "lo") return;
  const m = /"n=([^"]*)"/.exec(txtParts.join(";"));
  const info = m ? parseEndpointInfo(unb64url(m[1])) : null;
  if (!info || info.hidden || !info.name) return;
  const old = devices.get(id);
  const recs = old ? old.recs : new Set();
  recs.add(iface + proto);
  if (old && old.proto === "IPv4" && proto !== "IPv4") return;
  const host = proto === "IPv6" && addr.startsWith("fe80") ? `${addr}%${iface}` : addr;
  devices.set(id, { id, name: info.name, type: info.type, host, port: Number(port), proto, recs });
  if (!old) log(`found ${info.name}`);
  changed();
}

function send(b) {
  const dev = devices.get(String(b.device)) || ls.devices.get(String(b.device));
  if (!dev) return { ok: false, error: "device not found (scan again)" };
  let files = [];
  if (!b.url) {
    files = (Array.isArray(b.files) ? b.files : []).map(String);
    if (!files.length) return { ok: false, error: "no files" };
    for (const p of files) {
      if (!path.isAbsolute(p)) return { ok: false, error: "paths must be absolute: " + p };
      try { if (!fs.statSync(p).isFile()) return { ok: false, error: "not a file: " + p }; }
      catch { return { ok: false, error: "no such file: " + p }; }
    }
  }
  const id = "out" + ++seq;
  const t = { id, dir: "out", peer: dev.name, state: "connecting", started: Date.now(), done: 0,
    files: files.map((p) => ({ name: path.basename(p), size: fs.statSync(p).size })) };
  t.total = t.files.reduce((s, f) => s + f.size, 0);
  if (b.url) t.text = { kind: "url", title: String(b.url).slice(0, 80) };
  transfers.set(id, t);
  if (dev.kind === "localsend") {
    if (b.url) { transfers.delete(id); return { ok: false, error: "links go over Quick Share only" }; }
    t.via = "localsend";
    const job = ls.send(dev, files);
    t.ch = { fail: () => job.cancel() };
    job.on("waiting", () => { t.state = "waiting"; changed(); });
    job.on("accepted", () => { t.state = "sending"; changed(); });
    job.on("progress", (p) => { t.done = p.done; clearTimeout(t.pt); t.pt = setTimeout(changed, 250); });
    const end = () => setTimeout(() => { transfers.delete(id); changed(); }, 30000).unref();
    job.on("done", () => { t.state = "done"; t.done = t.total; end(); changed(); notify({ title: `Sent to ${t.peer}`, body: summary(t), urgency: "low", tag: "share-" + id }); });
    job.on("rejected", (st) => { t.state = "declined"; t.error = st === 403 ? "Declined" : st === 409 ? "Busy with another transfer" : `Refused (HTTP ${st})`; end(); changed(); });
    job.on("error", (e) => { if (t.state !== "cancelled") { t.state = "failed"; t.error = e.message; } end(); changed(); });
    changed();
    return { ok: true, id };
  }
  const sock = net.connect({ host: dev.host, port: dev.port });
  sock.setTimeout(90000, () => sock.destroy(new Error("timed out")));
  const ob = new Outbound(sock, { name: deviceName(), endpointId, files, url: b.url ? String(b.url) : undefined });
  t.ch = ob;
  ob.on("pin", (p) => { t.pin = p; t.state = "waiting"; changed(); });
  ob.on("accepted", () => { t.state = "sending"; changed(); });
  ob.on("progress", (p) => { t.done = p.done; clearTimeout(t.pt); t.pt = setTimeout(changed, 250); });
  ob.on("done", () => { t.state = "done"; t.done = t.total; changed(); notify({ title: `Sent to ${t.peer}`, body: summary(t), urgency: "low", tag: "share-" + id }); });
  ob.on("rejected", (s) => { t.state = "declined"; t.error = s === 3 ? "Not enough space" : s === 5 ? "Timed out" : "Declined"; changed(); });
  ob.on("error", (e) => { if (t.state !== "done" && t.state !== "declined") { t.state = "failed"; t.error = e.message; changed(); } });
  ob.on("close", () => { setTimeout(() => { transfers.delete(id); changed(); }, 30000).unref(); changed(); });
  changed();
  return { ok: true, id };
}

function cancel(id) {
  const t = transfers.get(String(id));
  if (!t) return { ok: false, error: "no such transfer" };
  if (t.state === "ask") respond(t, false);
  else if (t.ch) { t.state = "cancelled"; t.ch.fail(new Error("cancelled")); }
  changed();
  return { ok: true };
}

// ---- lifetime ------------------------------------------------------------------

const active = (t) => ["connecting", "ask", "waiting", "receiving", "sending"].includes(t.state);
let exitTimer = null;
function maybeExit() {
  clearTimeout(exitTimer);
  if (visibleUntil > Date.now() || scanUntil > Date.now() || [...transfers.values()].some(active)) return;
  exitTimer = setTimeout(() => {
    if (visibleUntil > Date.now() || scanUntil > Date.now() || [...transfers.values()].some(active)) return;
    log("nothing to do, exiting");
    shutdown(0);
  }, 3000);
}

function shutdown(code) {
  unpublish();
  ls.stop();
  drop.stop();
  if (browser) browser.kill("SIGTERM");
  if (ble) ble.kill("SIGTERM");
  for (const t of transfers.values()) closeAsk(t);
  try { fs.unlinkSync(SOCK); } catch { /* gone */ }
  api("/api/share/event", { ...state(), visible: false, scanning: false, devices: [], running: false })
    .finally(() => process.exit(code));
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

// ---- control socket ------------------------------------------------------------

async function handle(method, p, b) {
  if (p === "/state") return state();
  if (p === "/qr") {
    if (!drop.url) return { ok: false, error: "sharing is off" };
    const r = await new Promise((resolve) => {
      const q = spawn("qrencode", ["-t", "SVG", "-m", "2", "--svg-path", "-o", "-", drop.url], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      q.stdout.on("data", (d) => { out += d; });
      q.on("error", () => resolve(""));
      q.on("exit", () => resolve(out));
    });
    return { ok: !!r, url: drop.url, svg: r.slice(r.indexOf("<svg")) };
  }
  if (method !== "POST") return { ok: false, error: "POST expected" };
  if (p === "/visible") { await setVisible(!!b.on, b.minutes); return state(); }
  if (p === "/scan") { if (b.on === false) stopScan(); else startScan(b.seconds); return state(); }
  if (p === "/send") return send(b);
  if (p === "/respond") return { ok: respond(transfers.get(String(b.id)), !!b.accept) };
  if (p === "/cancel") return cancel(b.id);
  if (p === "/offer") {
    const files = (Array.isArray(b.files) ? b.files : []).map(String).filter((f) => path.isAbsolute(f) && fs.existsSync(f) && fs.statSync(f).isFile());
    if (b.clear) drop.clearOffer();
    if (!(visibleUntil > Date.now())) await setVisible(true, 10);
    drop.offer(files);
    changed();
    return state();
  }
  return { ok: false, error: "unknown route" };
}

try { fs.unlinkSync(SOCK); } catch { /* not there */ }
const ctl = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; if (body.length > 1e6) req.destroy(); });
  req.on("end", async () => {
    let b = {};
    try { b = body ? JSON.parse(body) : {}; } catch { /* empty */ }
    let out;
    try { out = await handle(req.method, req.url.split("?")[0], b); }
    catch (e) { out = { ok: false, error: e.message }; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  });
});
ctl.listen(SOCK, () => {
  fs.chmodSync(SOCK, 0o600);
  log(`phone-share up, endpoint ${endpointId}`);
  maybeExit();
});
