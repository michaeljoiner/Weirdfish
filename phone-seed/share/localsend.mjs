// LocalSend protocol v2 (github.com/localsend/protocol, the open protocol of the LocalSend app
// for iPhone, Android, macOS, Windows and Linux): multicast discovery on 224.0.0.167:53317 and
// an HTTPS REST API on port 53317 with a self-signed certificate. The official apps (1.18+) use
// mutual TLS: each side shows its own certificate, and a device's fingerprint is the uppercase
// hex SHA-256 of its certificate (DER), checked against the TLS handshake. Receive and send.
// Used by share/daemon.mjs only while sharing is on or a scan runs.

import https from "node:https";
import http from "node:http";
import dgram from "node:dgram";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

const GROUP = "224.0.0.167";
const PORT = 53317;
const BASE = "/api/localsend/v2";
const ASK_MS = 60000;

const MAX_DEVICES = 64;
const REGISTER_EVERY_MS = 5000;       // at most one /register reply per sender (IP + fingerprint) in this time
const MAX_REGISTERS = 4;              // concurrent /register replies
const WIND_MAX_MS = 30 * 60000;       // a transfer may run this long after sharing turns off

// The Wi-Fi interface's IPv4 address and netmask. Sharing listens on this address only, so
// the USB link to a computer and Waydroid's bridge never see it. null without Wi-Fi.
export function lanInfo() {
  const ifs = os.networkInterfaces();
  const want = process.env.SHARE_IFACE;       // tests on a Mac: SHARE_IFACE=en0
  for (const n of Object.keys(ifs).filter((x) => (want ? x === want : x.startsWith("wl"))).sort()) {
    for (const a of ifs[n] || []) if (a.family === "IPv4" && !a.internal) return { address: a.address, netmask: a.netmask, iface: n };
  }
  return null;
}
export const lanAddress = () => (lanInfo() || {}).address || null;
const ip4 = (s) => String(s).split(".").reduce((n, x) => ((n << 8) | (Number(x) & 255)) >>> 0, 0);
export function inLan(ip) {
  const l = lanInfo();
  if (!l || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const m = ip4(l.netmask);
  return (ip4(ip) & m) === (ip4(l.address) & m);
}
const certFpOf = (sock) => {
  const pc = sock && sock.getPeerCertificate && sock.getPeerCertificate();
  return pc && pc.raw ? crypto.createHash("sha256").update(pc.raw).digest("hex").toUpperCase() : null;
};
// HTTPS to a LocalSend device: the certificate is self-signed, so instead of a CA the
// connection is pinned to the fingerprint the device announced (as the official apps do).
// Requests use agent: false (no reused sockets), so every request does its own handshake and
// is checked here before any byte of it is sent.
function pinned(req, dev) {
  if (dev.protocol === "http" || !dev.fingerprint) return;
  const want = String(dev.fingerprint).toUpperCase();
  req.on("socket", (sock) => {
    const check = () => { if (certFpOf(sock) !== want) req.destroy(new Error("certificate does not match the device's fingerprint")); };
    if (sock.encrypted && !sock.connecting && sock.getPeerCertificate && sock.getPeerCertificate().raw) check();
    else sock.once("secureConnect", check);
  });
}

function cert(dir) {
  const key = path.join(dir, "localsend-key.pem"), crt = path.join(dir, "localsend-cert.pem");
  if (!fs.existsSync(key) || !fs.existsSync(crt)) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", key, "-out", crt, "-days", "3650", "-subj", "/CN=LocalSend User"], { stdio: "ignore", timeout: 15000 });
    fs.chmodSync(key, 0o600);
  }
  const pem = fs.readFileSync(crt, "utf8");
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  return { key: fs.readFileSync(key), cert: pem, fingerprint: crypto.createHash("sha256").update(der).digest("hex").toUpperCase() };
}

function readBody(req, max = 2e6) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on("data", (d) => { n += d.length; if (n > max) { reject(new Error("too large")); req.destroy(); } else parts.push(d); });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

let TLS = null;                 // {key, cert} of this phone, set by start()

const RESPONSE_MAX = 1 << 20;
function request(dev, method, p, body, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const mod = dev.protocol === "http" ? http : https;
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = mod.request({
      host: dev.ip, port: dev.port, method, path: p, rejectUnauthorized: false, timeout, agent: false, ...(TLS || {}),
      headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {},
    }, (res) => {
      // A peer's answers are small JSON (info, a session's file tokens): a device on the LAN that streams more is cut
      // off instead of filling the server's memory (bug audit 2026-11-18).
      const parts = []; let n = 0;
      res.on("data", (d) => { if ((n += d.length) > RESPONSE_MAX) { req.destroy(new Error("answer too large")); return; } parts.push(d); });
      res.on("end", () => {
        const raw = Buffer.concat(parts).toString("utf8");
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    pinned(req, dev);
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(data);
  });
}

// Events: "device" {id, name, type, ip, port, protocol, fingerprint}; "request" (session) when a
// sender waits for consent: session = {id, peer, ip, files:[{id,name,size,mime}], total,
// decide(accept, destFor)}; session emits "progress" {done,total}, "done" {saved}, "error".
export class LocalSend extends EventEmitter {
  constructor({ alias, dir, deviceModel = "OnePlus 10T", log = () => {} }) {
    super();
    Object.assign(this, { alias, dir, deviceModel, log });
    this.session = null;
    this.devices = new Map();
    this.accepting = false;
    this.lastRegister = new Map();   // ip -> ms
    this.registers = 0;
  }

  info(extra = {}) {
    return { alias: this.alias, version: "2.1", deviceModel: this.deviceModel, deviceType: "mobile",
      fingerprint: this.fp, port: this.port, protocol: "https", download: false, ...extra };
  }

  // receive: true while sharing is on (accept requests); false for a send scan (discovery only).
  async start(receive = true) {
    if (receive) this.accepting = true; else this.scanning = true;
    clearTimeout(this.windTimer);
    if (this.server) { if (!this.udp) await this.startUdp(); return; }
    const lan = lanInfo();
    if (!lan) throw new Error("Wi-Fi is not connected");
    const c = cert(this.dir);
    this.fp = c.fingerprint;
    TLS = { key: c.key, cert: c.cert };
    this.server = https.createServer({ key: c.key, cert: c.cert, requestCert: true, rejectUnauthorized: false }, (req, res) => this.route(req, res).catch((e) => {
      this.log("localsend:", e.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }));
    this.server.on("tlsClientError", () => {});
    await new Promise((resolve, reject) => {
      this.server.once("error", (e) => {
        if (e.code !== "EADDRINUSE") return reject(e);
        this.server.listen(0, lan.address, resolve);   // 53317 taken: any port (announced anyway), still on Wi-Fi only
      });
      this.server.listen(PORT, lan.address, resolve);
    });
    this.port = this.server.address().port;
    await this.startUdp();
    this.log(`localsend on ${lan.address}:${this.port}`);
  }

  // Multicast needs the socket bound to 0.0.0.0 (a unicast bind gets no group traffic on
  // Linux); onUdp drops anything that does not come from the Wi-Fi subnet.
  async startUdp() {
    const lan = lanInfo();
    if (!lan) { this.log("localsend udp: Wi-Fi is not connected"); return; }   // the next start() tries again
    this.udp = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.udp.on("message", (m, r) => this.onUdp(m, r));
    this.udp.on("error", (e) => this.log("localsend udp:", e.message));
    await new Promise((resolve) => this.udp.bind(PORT, resolve));
    try {
      this.udp.addMembership(GROUP, lan.address);
      this.udp.setMulticastInterface(lan.address);
    } catch (e) { this.log("localsend multicast:", e.message); }
  }

  // Sharing turned off: no new requests and no discovery, but a running upload may finish
  // (for at most WIND_MAX_MS); then everything closes.
  // scanOver: the send scan ended (otherwise: sharing turned off). Keeps running while the other
  // reason still holds.
  wind(scanOver = false) {
    if (scanOver) this.scanning = false; else this.accepting = false;
    if (this.accepting || this.scanning) return;
    if (this.udp) { try { this.udp.close(); } catch { /* closed */ } this.udp = null; }
    this.devices.clear();
    const s = this.session;
    if (s && s.state === "ask") s.decide(false);
    if (!s || s.state !== "receiving") return this.stop();
    s.once("close", () => { if (!this.accepting && !this.scanning) this.stop(); });
    clearTimeout(this.windTimer);
    this.windTimer = setTimeout(() => { if (!this.accepting) { s.fail(new Error("sharing turned off")); this.stop(); } }, WIND_MAX_MS);
    this.windTimer.unref();
  }

  stop() {
    this.accepting = this.scanning = false;
    clearTimeout(this.windTimer);
    if (this.server) { this.server.close(); this.server.closeAllConnections?.(); this.server = null; }
    if (this.udp) { try { this.udp.close(); } catch { /* closed */ } this.udp = null; }
    if (this.session && this.session.state === "ask") this.session.decide(false);
    this.devices.clear();
  }

  announce() {
    if (!this.udp) return;
    const m = Buffer.from(JSON.stringify(this.info({ announce: true, announcement: true })));
    this.udp.send(m, PORT, GROUP);
  }

  // certFp: the fingerprint proven by this request's TLS client certificate (verified), or
  // none for UDP announcements (claimed only). Claimed data never moves a known device.
  addDevice(j, ip, certFp) {
    if (!this.accepting && !this.scanning) return;
    if (j && certFp) j = { ...j, fingerprint: certFp };
    if (!j || typeof j.fingerprint !== "string" || !/^[0-9A-Fa-f]{64}$/.test(j.fingerprint) || j.fingerprint.toUpperCase() === this.fp || !j.alias) return;
    const fp = j.fingerprint.toUpperCase();
    const id = "ls-" + crypto.createHash("sha1").update(fp).digest("hex").slice(0, 10);
    const old = this.devices.get(id);
    if (old && old.ip !== ip && !certFp) return;
    if (!old && this.devices.size >= MAX_DEVICES) return;
    const d = { id, name: String(j.alias).slice(0, 60), type: j.deviceType === "desktop" ? 3 : j.deviceType === "mobile" ? 1 : 0,
      ip, port: Number(j.port) || PORT, protocol: j.protocol === "http" ? "http" : "https", fingerprint: fp, kind: "localsend",
      verified: !!certFp || !!(old && old.verified) };
    this.devices.set(id, d);
    if (!old || old.ip !== ip || old.name !== d.name) this.emit("device", d);
  }

  onUdp(msg, rinfo) {
    if (msg.length > 4096 || !inLan(rinfo.address)) return;
    let j;
    try { j = JSON.parse(msg.toString("utf8")); } catch { return; }
    if (!j || typeof j !== "object" || j.fingerprint === this.fp) return;
    this.addDevice(j, rinfo.address);
    if (!(j.announce || j.announcement)) return;
    // Answer with /register, at most once per sender every 5 s and 4 at a time.
    const now = Date.now(), key = rinfo.address + " " + j.fingerprint;
    if (now - (this.lastRegister.get(key) || 0) < REGISTER_EVERY_MS || this.registers >= MAX_REGISTERS) return;
    this.lastRegister.set(key, now);
    if (this.lastRegister.size > 256) this.lastRegister.clear();
    this.registers++;
    const dev = { ip: rinfo.address, port: Number(j.port) || PORT, protocol: j.protocol === "http" ? "http" : "https", fingerprint: j.fingerprint };
    request(dev, "POST", BASE + "/register", this.info(), 4000).catch(() => {
      if (this.udp) this.udp.send(Buffer.from(JSON.stringify(this.info({ announce: false, announcement: false }))), PORT, GROUP);
    }).finally(() => { this.registers--; });
  }

  async route(req, res) {
    const url = new URL(req.url, "https://x");
    const p = url.pathname, ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const certFp = certFpOf(req.socket);
    const send = (code, obj) => {
      res.writeHead(code, obj ? { "Content-Type": "application/json" } : {});
      res.end(obj ? JSON.stringify(obj) : undefined);
    };
    if (p === BASE + "/info" || p === "/api/localsend/v1/info") return send(200, this.info());
    if (p === BASE + "/register" && req.method === "POST") {
      try { this.addDevice(JSON.parse(await readBody(req, 1e5)), ip, certFp); } catch { /* bad body */ }
      return send(200, this.info());
    }
    if (p === BASE + "/prepare-upload" && req.method === "POST") return this.prepare(req, ip, send, certFp);
    if (p === BASE + "/upload" && req.method === "POST") return this.upload(req, url, ip, send);
    if (p === BASE + "/cancel" && req.method === "POST") {
      const s = this.session;
      if (s && s.id === url.searchParams.get("sessionId") && s.ip === ip) s.fail(new Error("cancelled by the sender"));
      return send(200);
    }
    return send(404);
  }

  async prepare(req, ip, send, certFp) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return send(400); }
    if (!this.accepting) return send(403);
    if (this.session && ["ask", "receiving"].includes(this.session.state)) return send(409);
    const files = Object.values(body.files || {}).slice(0, 500).map((f) => ({
      id: String(f.id), name: String(f.fileName || "file"), size: Math.max(0, Number(f.size) || 0),
      mime: String(f.fileType || "application/octet-stream"), sha256: f.sha256 ? String(f.sha256).toLowerCase() : null,
    }));
    if (!files.length) return send(400);
    if (body.info) this.addDevice(body.info, ip, certFp);
    const s = new EventEmitter();
    Object.assign(s, {
      id: crypto.randomUUID(), ip, peer: String((body.info && body.info.alias) || ip).slice(0, 60), files, state: "ask",
      total: files.reduce((n, f) => n + f.size, 0), done: 0, saved: [], slots: new Map(),
    });
    this.session = s;
    const timer = setTimeout(() => s.decide(false), ASK_MS);
    s.decide = (accept, destFor) => {
      if (s.state !== "ask") return false;
      clearTimeout(timer);
      if (!accept) { s.state = "declined"; send(403); s.emit("close"); return true; }
      const tokens = {};
      for (const f of files) {
        const token = crypto.randomBytes(12).toString("hex");
        s.slots.set(f.id, { meta: f, token, path: destFor(f), got: 0, complete: false });
        tokens[f.id] = token;
      }
      s.state = "receiving";
      send(200, { sessionId: s.id, files: tokens });
      return true;
    };
    s.fail = (err) => {
      if (s.state === "done" || s.state === "failed") return;
      s.state = "failed";
      for (const slot of s.slots.values()) if (!slot.complete) { try { fs.unlinkSync(slot.path); } catch { /* not created */ } }
      s.emit("error", err);
      s.emit("close");
    };
    req.socket.on("close", () => { if (s.state === "ask") { clearTimeout(timer); s.state = "cancelled"; s.emit("error", new Error("the sender gave up")); s.emit("close"); } });
    this.emit("request", s);
  }

  upload(req, url, ip, send) {
    const s = this.session;
    const slot = s && s.slots.get(url.searchParams.get("fileId") || "");
    if (!s || s.id !== url.searchParams.get("sessionId") || s.ip !== ip || !slot || slot.token !== url.searchParams.get("token")) {
      req.resume();
      return send(403);
    }
    if (s.state !== "receiving" || slot.complete || slot.busy) { req.resume(); return send(409); }
    slot.busy = true;
    fs.mkdirSync(path.dirname(slot.path), { recursive: true });
    const out = fs.createWriteStream(slot.path, { flags: "wx" });
    const hash = crypto.createHash("sha256");
    let failed = false;
    req.on("data", (d) => {
      slot.got += d.length;
      s.done += d.length;
      hash.update(d);
      if (slot.got > slot.meta.size) { failed = true; req.destroy(); s.fail(new Error("file larger than announced")); }
      s.emit("progress", { done: s.done, total: s.total });
    });
    req.pipe(out);
    out.on("error", (e) => { failed = true; req.destroy(); send(500); s.fail(e); });
    req.on("close", () => { if (!req.complete && !failed) { failed = true; out.destroy(); s.fail(new Error("upload interrupted")); } });
    out.on("finish", () => {
      if (failed) return;
      if (slot.meta.sha256 && hash.digest("hex") !== slot.meta.sha256) { send(422); return s.fail(new Error("checksum mismatch")); }
      slot.complete = true;
      s.saved.push(slot.path);
      send(200);
      if ([...s.slots.values()].every((x) => x.complete)) { s.state = "done"; s.emit("done", { saved: s.saved }); s.emit("close"); }
    });
  }

  // Send files to a LocalSend device. Returns an EventEmitter: "waiting", "accepted",
  // "progress" {done,total}, "done", "rejected" (http status), "error"; cancel() stops it.
  send(dev, paths) {
    const t = new EventEmitter();
    const files = {};
    const list = paths.map((p) => {
      const st = fs.statSync(p);
      const id = crypto.randomUUID();
      const f = { id, fileName: path.basename(p), size: st.size, fileType: mimeOf(p), sha256: null, preview: null,
        metadata: { modified: st.mtime.toISOString() } };
      files[id] = f;
      return { id, path: p, size: st.size };
    });
    const total = list.reduce((n, f) => n + f.size, 0);
    let cancelled = false, sessionId = null, current = null;
    t.cancel = () => {
      cancelled = true;
      if (current) current.destroy(new Error("cancelled"));
      if (sessionId) request(dev, "POST", `${BASE}/cancel?sessionId=${encodeURIComponent(sessionId)}`, undefined, 4000).catch(() => {});
    };
    (async () => {
      t.emit("waiting");
      const r = await request(dev, "POST", BASE + "/prepare-upload", { info: this.info(), files }, 120000);
      if (cancelled) return;
      if (r.status === 204) { t.emit("done"); return; }
      if (r.status !== 200 || !r.json || !r.json.files) { t.emit("rejected", r.status); return; }
      sessionId = r.json.sessionId;
      t.emit("accepted");
      let done = 0;
      for (const f of list) {
        const token = r.json.files[f.id];
        if (!token) continue;                      // the receiver skipped this file
        await new Promise((resolve, reject) => {
          const mod = dev.protocol === "http" ? http : https;
          const q = new URLSearchParams({ sessionId, fileId: f.id, token });
          const req = mod.request({ host: dev.ip, port: dev.port, method: "POST", path: `${BASE}/upload?${q}`, rejectUnauthorized: false, agent: false, ...(TLS || {}),
            headers: { "Content-Type": "application/octet-stream", "Content-Length": f.size } }, (res) => {
            res.resume();
            res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error("upload refused: HTTP " + res.statusCode))));
          });
          current = req;
          pinned(req, dev);
          req.on("error", reject);
          const rs = fs.createReadStream(f.path);
          rs.on("data", (d) => { done += d.length; t.emit("progress", { done, total }); });
          rs.on("error", reject);
          rs.pipe(req);
        });
        if (cancelled) return;
      }
      t.emit("done");
    })().catch((e) => { if (!cancelled) t.emit("error", e); });
    return t;
  }
}

const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", mp3: "audio/mpeg", m4a: "audio/mp4",
  ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf", txt: "text/plain", zip: "application/zip" };
export const mimeOf = (p) => MIME[path.extname(p).slice(1).toLowerCase()] || "application/octet-stream";
