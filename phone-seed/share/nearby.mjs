// Quick Share (Nearby Share) connection engine: UKEY2 handshake, SecureMessage encryption,
// payload framing, receive and send over one TCP socket. A port of NearDrop's
// NearbyShare/*.swift (github.com/grishka/NearDrop, Unlicense) to Node built-ins.
// Protocol notes: port/share/RESEARCH.md and NearDrop's PROTOCOL.md.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import * as P from "./proto.mjs";

const MAX_FRAME = 5 * 1024 * 1024;
const MAX_BYTES_PENDING = 5 * 1024 * 1024;   // all unfinished BYTES payloads of one connection together
const MAX_PAYLOAD_IDS = 16;                  // unfinished BYTES payloads at once
export const MAX_FILES = 500;
const CHUNK = 512 * 1024;
const KEEPALIVE_MS = 10000;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const sha512 = (b) => crypto.createHash("sha512").update(b).digest();
const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info), 32));
const rand64 = () => crypto.randomBytes(8).readBigInt64BE();
const D2D_SALT = sha256(Buffer.from("D2D"));
const SM_SALT = sha256(Buffer.from("SecureMessage"));

// Big-endian coordinate as a signed (two's complement) integer, the way Java's BigInteger
// writes it: a leading 0x00 when the top bit is set.
const signed = (b) => (b[0] & 0x80 ? Buffer.concat([Buffer.alloc(1), b]) : b);
function coord(b) {
  if (b.length > 32) return b.subarray(b.length - 32);
  if (b.length < 32) return Buffer.concat([Buffer.alloc(32 - b.length), b]);
  return b;
}

export function pinFromAuth(key) {
  let hash = 0, mult = 1;
  for (const u of key) {
    const s = u > 127 ? u - 256 : u;
    hash = (hash + s * mult) % 9973;
    mult = (mult * 31) % 9973;
  }
  return String(Math.abs(hash)).padStart(4, "0");
}

export const b64url = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
export const unb64url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

// Endpoint info: flags (version 3 bits | hidden 1 bit | device type 3 bits | reserved), 16
// random bytes, name length, UTF-8 name. Device types: 0 unknown, 1 phone, 2 tablet, 3 laptop.
export function endpointInfo(name, type = 1) {
  let n = Buffer.from(name, "utf8");
  if (n.length > 255) n = n.subarray(0, 255);
  return Buffer.concat([Buffer.from([(type & 7) << 1]), crypto.randomBytes(16), Buffer.from([n.length]), n]);
}

export function parseEndpointInfo(b) {
  if (!b || b.length < 17) return null;
  const hidden = (b[0] & 0x10) !== 0;
  const type = (b[0] >> 1) & 7;
  let name = null;
  if (!hidden && b.length >= 18 && b.length >= 18 + b[17]) name = b.subarray(18, 18 + b[17]).toString("utf8");
  return { type, hidden, name };
}

// mDNS instance name: 0x23, 4 char endpoint id, service id hash FC 9F 5E, two zero bytes.
export function serviceName(endpointId) {
  return b64url(Buffer.concat([Buffer.from([0x23]), Buffer.from(endpointId, "ascii"), Buffer.from([0xfc, 0x9f, 0x5e, 0, 0])]));
}
export function parseServiceName(name) {
  const b = unb64url(name);
  if (b.length < 10 || b[0] !== 0x23 || b[5] !== 0xfc || b[6] !== 0x9f || b[7] !== 0x5e) return null;
  return b.subarray(1, 5).toString("ascii");
}
export function newEndpointId() {
  const a = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return Array.from(crypto.randomBytes(4), (x) => a[x % a.length]).join("");
}

const offline = (v1) => P.encode(P.OfflineFrame, { version: 1, v1 });
const shareFrame = (v1) => P.encode(P.ShareFrame, { version: 1, v1 });

// One side of a connection. Subclasses: Inbound (server, receives) and Outbound (client, sends).
class Channel extends EventEmitter {
  constructor(sock, isServer) {
    super();
    this.sock = sock;
    this.isServer = isServer;
    this.buf = Buffer.alloc(0);
    this.encrypted = false;
    this.closed = false;
    this.sendSeq = 0;
    this.recvSeq = 0;
    this.payloads = new Map();       // BYTES payload id -> {parts: [Buffer], n: bytes}
    this.pending = 0;                // bytes held in this.payloads
    this.ecdh = crypto.createECDH("prime256v1");
    this.ecdh.generateKeys();
    sock.setNoDelay(true);
    sock.on("data", (d) => this.onData(d));
    sock.on("error", (e) => this.fail(e));
    sock.on("close", () => this.onClose());
  }

  log(...a) { if (process.env.SHARE_DEBUG) console.error(this.isServer ? "[in]" : "[out]", ...a); }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 4 && !this.closed) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_FRAME) return this.fail(new Error("frame too large"));
      if (this.buf.length < 4 + len) break;
      const frame = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      try { this.encrypted ? this.onSecure(frame) : this.onPlain(frame); }
      catch (e) { return this.fail(e); }
    }
  }

  write(frame) {
    if (this.closed) return true;
    const h = Buffer.alloc(4);
    h.writeUInt32BE(frame.length);
    return this.sock.write(Buffer.concat([h, frame]));
  }

  myKey() {
    const pub = this.ecdh.getPublicKey();                 // 04 || X || Y
    return P.encode(P.GenericPublicKey, { type: 1, ec: { x: signed(pub.subarray(1, 33)), y: signed(pub.subarray(33, 65)) } });
  }

  deriveKeys(peerKeyBytes, clientInitRaw, serverInitRaw) {
    const k = P.decode(P.GenericPublicKey, peerKeyBytes);
    if (!k.ec || !k.ec.x || !k.ec.y) throw new Error("peer key is not P-256");
    const peer = Buffer.concat([Buffer.from([4]), coord(k.ec.x), coord(k.ec.y)]);
    const secret = sha256(this.ecdh.computeSecret(peer));
    const info = Buffer.concat([clientInitRaw, serverInitRaw]);
    this.authKey = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.from("UKEY2 v1 auth"), info, 32));
    const next = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.from("UKEY2 v1 next"), info, 32));
    this.pin = pinFromAuth(this.authKey);
    const client = hkdf(next, D2D_SALT, "client"), server = hkdf(next, D2D_SALT, "server");
    const keys = {
      cEnc: hkdf(client, SM_SALT, "ENC:2"), cSig: hkdf(client, SM_SALT, "SIG:1"),
      sEnc: hkdf(server, SM_SALT, "ENC:2"), sSig: hkdf(server, SM_SALT, "SIG:1"),
    };
    if (this.isServer) Object.assign(this, { decKey: keys.cEnc, recvMac: keys.cSig, encKey: keys.sEnc, sendMac: keys.sSig });
    else Object.assign(this, { decKey: keys.sEnc, recvMac: keys.sSig, encKey: keys.cEnc, sendMac: keys.cSig });
  }

  sendSecure(v1) {
    const d2d = P.encode(P.DeviceToDeviceMessage, { message: offline(v1), seq: ++this.sendSeq });
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv("aes-256-cbc", this.encKey, iv);
    const body = Buffer.concat([c.update(d2d), c.final()]);
    const hb = P.encode(P.HeaderAndBody, {
      header: { sigScheme: 1, encScheme: 2, iv, publicMetadata: P.encode(P.GcmMetadata, { type: 13, version: 1 }) },
      body,
    });
    const sig = crypto.createHmac("sha256", this.sendMac).update(hb).digest();
    return this.write(P.encode(P.SecureMessage, { headerAndBody: hb, signature: sig }));
  }

  onSecure(frame) {
    const sm = P.decode(P.SecureMessage, frame);
    if (!sm.headerAndBody || !sm.signature) throw new Error("bad secure message");
    const mac = crypto.createHmac("sha256", this.recvMac).update(sm.headerAndBody).digest();
    if (!crypto.timingSafeEqual(mac, sm.signature.length === 32 ? sm.signature : Buffer.alloc(32))) throw new Error("bad hmac");
    const hb = P.decode(P.HeaderAndBody, sm.headerAndBody);
    const d = crypto.createDecipheriv("aes-256-cbc", this.decKey, hb.header.iv);
    const plain = Buffer.concat([d.update(hb.body), d.final()]);
    const d2d = P.decode(P.DeviceToDeviceMessage, plain);
    if (d2d.seq !== ++this.recvSeq) throw new Error(`sequence ${d2d.seq}, expected ${this.recvSeq}`);
    const f = P.decode(P.OfflineFrame, d2d.message || Buffer.alloc(0)).v1 || {};
    if (f.type === P.OFF.PAYLOAD_TRANSFER) this.onPayload(f.payloadTransfer || {});
    else if (f.type === P.OFF.KEEP_ALIVE) { if (!(f.keepAlive && f.keepAlive.ack)) this.sendSecure({ type: P.OFF.KEEP_ALIVE, keepAlive: { ack: true } }); }
    else if (f.type === P.OFF.DISCONNECTION) this.end();
    else this.log("ignored frame type", f.type);
  }

  onPayload(t) {
    const h = t.header || {}, c = t.chunk || {};
    if (t.packetType === P.PAYLOAD.CONTROL) {
      if (t.control && t.control.event === P.PAYLOAD.CANCELED) { this.cancelled = true; this.fail(new Error("cancelled by the other device")); }
      return;
    }
    if (h.type === P.PAYLOAD.FILE) return this.onFileChunk(h, c);
    if (h.type !== P.PAYLOAD.BYTES) return;
    const id = String(h.id);
    if (Number(h.totalSize || 0n) > MAX_FRAME) throw new Error("bytes payload too large");
    // The peer is not authenticated (UKEY2 only proves the session), so bound what it can
    // make us hold: per payload, in total and in number of open payloads.
    let p = this.payloads.get(id);
    if (!p) {
      if (this.payloads.size >= MAX_PAYLOAD_IDS) throw new Error("too many open payloads");
      p = { parts: [], n: 0 };
      this.payloads.set(id, p);
    }
    if (c.body && c.body.length) {
      p.n += c.body.length;
      this.pending += c.body.length;
      if (p.n > MAX_FRAME || this.pending > MAX_BYTES_PENDING) throw new Error("bytes payload too large");
      p.parts.push(c.body);
    }
    if (!((c.flags || 0) & 1)) return;
    this.payloads.delete(id);
    this.pending -= p.n;
    const data = Buffer.concat(p.parts);
    if (this.onBytes(id, data)) return;
    const sf = P.decode(P.ShareFrame, data).v1 || {};
    if (sf.type === P.SHARE.CANCEL) { this.cancelled = true; return this.fail(new Error("cancelled by the other device")); }
    this.onShare(sf);
  }

  onBytes() { return false; }
  onFileChunk() {}

  sendBytes(data, id = rand64()) {
    const header = { id, type: P.PAYLOAD.BYTES, totalSize: BigInt(data.length), isSensitive: false };
    this.sendSecure({ type: P.OFF.PAYLOAD_TRANSFER, payloadTransfer: { packetType: 1, header, chunk: { offset: 0n, flags: 0, body: data } } });
    return this.sendSecure({ type: P.OFF.PAYLOAD_TRANSFER, payloadTransfer: { packetType: 1, header, chunk: { offset: BigInt(data.length), flags: 1 } } });
  }
  sendShare(v1) { return this.sendBytes(shareFrame(v1)); }

  pairedKeyEncryption() {
    this.sendShare({ type: P.SHARE.PAIRED_KEY_ENCRYPTION, pairedKeyEncryption: { secretIdHash: crypto.randomBytes(6), signedData: crypto.randomBytes(72) } });
  }
  pairedKeyResult() {
    this.sendShare({ type: P.SHARE.PAIRED_KEY_RESULT, pairedKeyResult: { status: 3 } });   // UNABLE
  }

  startEncrypted() {
    this.encrypted = true;
    this.keepalive = setInterval(() => this.sendSecure({ type: P.OFF.KEEP_ALIVE, keepAlive: { ack: false } }), KEEPALIVE_MS);
  }

  connectionResponse() {
    this.write(offline({ type: P.OFF.CONNECTION_RESPONSE, connectionResponse: { status: 0, response: 1, osInfo: { type: P.OS_LINUX } } }));
  }

  ukeyAlert(type) {
    this.write(P.encode(P.Ukey2Message, { type: P.UKEY.ALERT, data: P.encode(P.Ukey2Alert, { type }) }));
    this.fail(new Error("ukey2 alert " + type));
  }

  // Polite end: a DISCONNECTION frame, then close the socket after the writes flush.
  end() {
    if (this.closed) return;
    try {
      if (this.encrypted) this.sendSecure({ type: P.OFF.DISCONNECTION, disconnection: {} });
      else this.write(offline({ type: P.OFF.DISCONNECTION, disconnection: {} }));
    } catch { /* socket gone */ }
    this.closed = true;
    clearInterval(this.keepalive);
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 2000).unref();
  }

  fail(err) {
    if (this.error || this.finished) return this.end();
    this.error = err;
    this.log("fail:", err.message);
    this.end();
    this.emit("error", err);
  }

  onClose() {
    clearInterval(this.keepalive);
    this.closed = true;
    if (!this.finished && !this.error) { this.error = new Error("connection closed"); this.emit("error", this.error); }
    this.cleanup();
    this.emit("close");
  }
  cleanup() {}
}

// Receiving side. Events: "intro" {name, type, pin, files:[{name,size,mime,kind}], text:{title,kind}|null}
// once the sender is waiting for consent; "progress" {done, total}; "done" {saved:[path], text};
// "error" (Error). Call accept(destFor) or reject(status). destFor(file) -> absolute path.
export class Inbound extends Channel {
  constructor(sock) {
    super(sock, true);
    this.state = "request";
    this.files = new Map();          // payload id (string) -> {meta, path, fd, got}
    this.saved = [];
  }

  onPlain(frame) {
    if (this.state === "request") {
      const f = P.decode(P.OfflineFrame, frame).v1 || {};
      if (f.type !== P.OFF.CONNECTION_REQUEST || !f.connectionRequest) throw new Error("expected a connection request");
      this.peer = parseEndpointInfo(f.connectionRequest.endpointInfo) || { type: 0, name: null };
      if (!this.peer.name) this.peer.name = f.connectionRequest.endpointName || "Unknown device";
      this.state = "clientInit";
    } else if (this.state === "clientInit") {
      const m = P.decode(P.Ukey2Message, frame);
      if (m.type !== P.UKEY.CLIENT_INIT) return this.ukeyAlert(2);
      const ci = P.decode(P.Ukey2ClientInit, m.data || Buffer.alloc(0));
      if (ci.version !== 1) return this.ukeyAlert(100);
      if (!ci.random || ci.random.length !== 32) return this.ukeyAlert(101);
      const cm = (ci.commitments || []).find((c) => c.cipher === P.UKEY.P256_SHA512);
      if (!cm) return this.ukeyAlert(102);
      if (ci.nextProtocol !== "AES_256_CBC-HMAC_SHA256") return this.ukeyAlert(103);
      this.commitment = cm.commitment;
      this.clientInitRaw = Buffer.from(frame);
      this.serverInitRaw = P.encode(P.Ukey2Message, {
        type: P.UKEY.SERVER_INIT,
        data: P.encode(P.Ukey2ServerInit, { version: 1, random: crypto.randomBytes(32), cipher: P.UKEY.P256_SHA512, publicKey: this.myKey() }),
      });
      this.write(this.serverInitRaw);
      this.state = "clientFinish";
    } else if (this.state === "clientFinish") {
      const m = P.decode(P.Ukey2Message, frame);
      if (m.type !== P.UKEY.CLIENT_FINISH) throw new Error("expected ClientFinish");
      if (!this.commitment || !sha512(frame).equals(this.commitment)) throw new Error("commitment mismatch");
      const cf = P.decode(P.Ukey2ClientFinished, m.data || Buffer.alloc(0));
      this.deriveKeys(cf.publicKey, this.clientInitRaw, this.serverInitRaw);
      this.state = "connResponse";
    } else if (this.state === "connResponse") {
      const f = P.decode(P.OfflineFrame, frame).v1 || {};
      if (f.type !== P.OFF.CONNECTION_RESPONSE) return this.log("plain frame ignored", f.type);
      this.connectionResponse();
      this.startEncrypted();
      this.pairedKeyEncryption();
      this.state = "pke";
    }
  }

  onShare(f) {
    if (this.state === "pke" && f.type === P.SHARE.PAIRED_KEY_ENCRYPTION) { this.pairedKeyResult(); this.state = "pkr"; }
    else if (this.state === "pkr" && f.type === P.SHARE.PAIRED_KEY_RESULT) this.state = "intro";
    else if (this.state === "intro" && f.type === P.SHARE.INTRODUCTION) this.onIntro(f.introduction || {});
    else this.log("share frame ignored", f.type, "in", this.state);
  }

  onIntro(intro) {
    this.state = "consent";
    const files = intro.files || [], texts = intro.texts || [];
    if (files.length > MAX_FILES) return this.reject(P.STATUS.UNSUPPORTED);
    if (files.length) {
      for (const m of files) {
        this.files.set(String(m.payloadId), {
          meta: { name: m.name || "file", size: Number(m.size || 0n), mime: m.mimeType || "application/octet-stream", kind: m.type || 0 },
          path: null, fd: null, got: 0,
        });
      }
      this.text = null;
    } else if (texts.length === 1 && [P.TEXT_TYPE.TEXT, P.TEXT_TYPE.URL, P.TEXT_TYPE.ADDRESS, P.TEXT_TYPE.PHONE].includes(texts[0].type)) {
      this.text = { id: String(texts[0].payloadId), title: texts[0].title || "", kind: texts[0].type === P.TEXT_TYPE.URL ? "url" : "text" };
    } else {
      return this.reject(P.STATUS.UNSUPPORTED);
    }
    this.total = [...this.files.values()].reduce((s, f) => s + f.meta.size, 0);
    this.emit("intro", {
      name: this.peer.name, type: this.peer.type, pin: this.pin,
      files: [...this.files.values()].map((f) => f.meta), text: this.text, total: this.total,
    });
  }

  accept(destFor) {
    if (this.state !== "consent" || this.closed) return false;
    try {
      for (const f of this.files.values()) {
        f.path = destFor(f.meta);
        fs.mkdirSync(path.dirname(f.path), { recursive: true });
        f.fd = fs.openSync(f.path, "wx");
      }
    } catch (e) { this.reject(P.STATUS.NOT_ENOUGH_SPACE); this.emit("error", e); return false; }
    this.state = "receiving";
    this.got = 0;
    this.sendShare({ type: P.SHARE.RESPONSE, response: { status: P.STATUS.ACCEPT } });
    return true;
  }

  reject(status = P.STATUS.REJECT) {
    if (this.closed) return;
    this.sendShare({ type: P.SHARE.RESPONSE, response: { status } });
    this.finished = true;
    this.end();
  }

  onBytes(id, data) {
    if (this.text && id === this.text.id && this.state === "receiving") {
      this.finish({ saved: [], text: { kind: this.text.kind, title: this.text.title, value: data.toString("utf8") } });
      return true;
    }
    return false;
  }

  onFileChunk(h, c) {
    const f = this.files.get(String(h.id));
    if (!f || this.state !== "receiving") return;            // previews or unknown ids
    const off = Number(c.offset || 0n);
    if (off !== f.got) throw new Error(`offset ${off}, expected ${f.got}`);
    if (c.body && c.body.length) {
      if (f.got + c.body.length > f.meta.size) throw new Error("file larger than announced");
      fs.writeSync(f.fd, c.body);
      f.got += c.body.length;
      this.got += c.body.length;
      this.emit("progress", { done: this.got, total: this.total });
    }
    if ((c.flags || 0) & 1) {
      fs.closeSync(f.fd);
      f.fd = null;
      f.complete = true;
      this.saved.push(f.path);
      if ([...this.files.values()].every((x) => x.complete)) this.finish({ saved: this.saved, text: null });
    }
  }

  finish(result) {
    this.finished = true;
    this.end();
    this.emit("done", result);
  }

  cleanup() {
    for (const f of this.files.values()) {
      if (f.fd !== null) { try { fs.closeSync(f.fd); } catch { /* closed */ } f.fd = null; }
      if (!f.complete && f.path) { try { fs.unlinkSync(f.path); } catch { /* never created */ } }
    }
  }
}

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  avif: "image/avif", mp4: "video/mp4", mkv: "video/x-matroska", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", ogg: "audio/ogg", opus: "audio/opus", flac: "audio/flac", m4a: "audio/mp4", wav: "audio/wav",
  pdf: "application/pdf", txt: "text/plain", zip: "application/zip", apk: "application/vnd.android.package-archive",
};
export function mimeOf(file) { return MIME[path.extname(file).slice(1).toLowerCase()] || "application/octet-stream"; }
function kindOf(mime, file) {
  if (mime.startsWith("image/")) return P.FILE_TYPE.IMAGE;
  if (mime.startsWith("video/")) return P.FILE_TYPE.VIDEO;
  if (mime.startsWith("audio/")) return P.FILE_TYPE.AUDIO;
  if (file.toLowerCase().endsWith(".apk")) return P.FILE_TYPE.APP;
  return P.FILE_TYPE.UNKNOWN;
}

// Sending side. new Outbound(sock, {name, endpointId, files:[path]} | {name, endpointId, url})
// Events: "pin" (string) once keys are agreed; "accepted"; "progress" {done,total}; "done";
// "rejected" (status number); "error".
export class Outbound extends Channel {
  constructor(sock, opts) {
    super(sock, false);
    this.opts = opts;
    this.state = "connecting";
    const start = () => this.begin();
    if (sock.connecting) sock.once("connect", start); else setImmediate(start);
  }

  begin() {
    const { name, endpointId } = this.opts;
    this.write(offline({
      type: P.OFF.CONNECTION_REQUEST,
      connectionRequest: { endpointId, endpointName: name, endpointInfo: endpointInfo(name, 1), mediums: [P.MEDIUM_WIFI_LAN] },
    }));
    this.clientFinishRaw = P.encode(P.Ukey2Message, { type: P.UKEY.CLIENT_FINISH, data: P.encode(P.Ukey2ClientFinished, { publicKey: this.myKey() }) });
    this.clientInitRaw = P.encode(P.Ukey2Message, {
      type: P.UKEY.CLIENT_INIT,
      data: P.encode(P.Ukey2ClientInit, {
        version: 1, random: crypto.randomBytes(32), nextProtocol: "AES_256_CBC-HMAC_SHA256",
        commitments: [{ cipher: P.UKEY.P256_SHA512, commitment: sha512(this.clientFinishRaw) }],
      }),
    });
    this.write(this.clientInitRaw);
    this.state = "serverInit";
  }

  onPlain(frame) {
    if (this.state === "serverInit") {
      const m = P.decode(P.Ukey2Message, frame);
      if (m.type === P.UKEY.ALERT) throw new Error("receiver sent a UKEY2 alert");
      if (m.type !== P.UKEY.SERVER_INIT) return this.ukeyAlert(2);
      const si = P.decode(P.Ukey2ServerInit, m.data || Buffer.alloc(0));
      if (si.version !== 1) return this.ukeyAlert(100);
      if (!si.random || si.random.length !== 32) return this.ukeyAlert(101);
      if (si.cipher !== P.UKEY.P256_SHA512) return this.ukeyAlert(102);
      this.deriveKeys(si.publicKey, this.clientInitRaw, Buffer.from(frame));
      this.write(this.clientFinishRaw);
      this.connectionResponse();
      this.state = "connResponse";
      this.emit("pin", this.pin);
    } else if (this.state === "connResponse") {
      const f = P.decode(P.OfflineFrame, frame).v1 || {};
      if (f.type !== P.OFF.CONNECTION_RESPONSE) return this.log("plain frame ignored", f.type);
      if (!f.connectionResponse || f.connectionResponse.response !== 1) throw new Error("connection refused by the receiver");
      this.startEncrypted();
      this.pairedKeyEncryption();
      this.state = "pke";
    }
  }

  onShare(f) {
    if (this.state === "pke" && f.type === P.SHARE.PAIRED_KEY_ENCRYPTION) { this.pairedKeyResult(); this.state = "pkr"; }
    else if (this.state === "pkr" && f.type === P.SHARE.PAIRED_KEY_RESULT) this.introduce();
    else if (this.state === "intro" && f.type === P.SHARE.RESPONSE) {
      const st = (f.response && f.response.status) || 0;
      if (st === P.STATUS.ACCEPT) { this.state = "sending"; this.emit("accepted"); this.sendAll().catch((e) => this.fail(e)); }
      else { this.finished = true; this.emit("rejected", st); this.end(); }
    } else this.log("share frame ignored", f.type, "in", this.state);
  }

  introduce() {
    const intro = {};
    if (this.opts.url) {
      this.textId = rand64();
      const u = String(this.opts.url);
      let title = "Link";
      try { title = new URL(u).host || title; } catch { /* plain text */ }
      intro.texts = [{ title, type: /^https?:\/\//.test(u) ? P.TEXT_TYPE.URL : P.TEXT_TYPE.TEXT, payloadId: this.textId, size: BigInt(Buffer.byteLength(u)), id: rand64() }];
    } else {
      this.queue = this.opts.files.map((p) => {
        const size = fs.statSync(p).size, mime = mimeOf(p);
        return { path: p, size, id: rand64(), mime, name: path.basename(p).replace(/[\\/?%*:|"<>=]/g, "_") };
      });
      intro.files = this.queue.map((q) => ({ name: q.name, type: kindOf(q.mime, q.path), payloadId: q.id, size: BigInt(q.size), mimeType: q.mime, id: rand64() }));
      this.total = this.queue.reduce((s, q) => s + q.size, 0);
    }
    this.sendShare({ type: P.SHARE.INTRODUCTION, introduction: intro });
    this.state = "intro";
  }

  drain() { return new Promise((r) => { if (this.closed) return r(); this.sock.once("drain", r); this.sock.once("close", r); }); }

  async sendAll() {
    if (this.opts.url) {
      this.sendBytes(Buffer.from(String(this.opts.url)), this.textId);
      this.finished = true;
      this.emit("done");
      setTimeout(() => this.end(), 500);
      return;
    }
    let done = 0;
    const buf = Buffer.alloc(CHUNK);
    for (const q of this.queue) {
      const fd = fs.openSync(q.path, "r");
      try {
        let off = 0;
        const header = { id: q.id, type: P.PAYLOAD.FILE, totalSize: BigInt(q.size), isSensitive: false };
        while (off < q.size) {
          if (this.closed) throw this.error || new Error("connection closed");
          const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, q.size - off), off);
          if (n <= 0) throw new Error("short read on " + q.path);
          const ok = this.sendSecure({ type: P.OFF.PAYLOAD_TRANSFER, payloadTransfer: { packetType: 1, header, chunk: { offset: BigInt(off), flags: 0, body: buf.subarray(0, n) } } });
          off += n;
          done += n;
          this.emit("progress", { done, total: this.total });
          if (!ok) await this.drain();
        }
        this.sendSecure({ type: P.OFF.PAYLOAD_TRANSFER, payloadTransfer: { packetType: 1, header, chunk: { offset: BigInt(off), flags: 1 } } });
      } finally { fs.closeSync(fd); }
    }
    this.finished = true;
    this.emit("done");
    // The receiver sends DISCONNECTION when it has everything; close anyway after a while.
    setTimeout(() => this.end(), 15000).unref();
  }
}
