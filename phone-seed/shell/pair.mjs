// Send text to the phone (board task #69, docs/ONBOARDING.md "Send a key to the phone"): a long key, a public key or
// a password reaches the phone without typing it on the touch screen. The phone shows a QR code and a short URL
// (http://<phone>:<port>/<code>); a computer or another phone on the same Wi-Fi, or on the USB cable, opens it and
// sends the text; the phone shows where it came from and a masked preview, and the owner taps "Use it" on the phone.
//
// The rules (docs/SECURITY.md has the threat model):
// - A listener exists only while the sheet is open: open() starts it, close() / accept() / the 10 minute timer / the
//   phone locking stop it. Nothing listens otherwise.
// - It binds to the Wi-Fi and USB link addresses only (never cellular, waydroid or VPN links) and answers only
//   private, link-local and loopback peers.
// - One code per session, 6 characters out of 31 (8.9e8). 8 wrong codes end the session. A rejected text burns the
//   code and a new one is made, so a code works for one text only.
// - The text stays in memory until the owner accepts or rejects it. It is never logged, written or broadcast: the
//   event carries a masked preview, its length and the sender's address. Only the shell page gets it, from accept().
// - Plain HTTP: anyone who can sniff the Wi-Fi can read the text. The sheet says so; the USB cable has no such risk.
import http from "node:http";
import os from "node:os";
import crypto from "node:crypto";

export const TTL_MS = 10 * 60_000;
export const MAX_BAD = 8;
export const MAX_POSTS = 20;
export const MAX_BODY = 16 << 10;
export const PORT = 7790;                 // tried first so the URL is easy to type; any free port when it is taken
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";   // no 0/O, 1/I/L
// Interfaces a sender may use: Wi-Fi (wl*), the USB link (usb*), wired Ethernet (en*, eth*). Not wwan/rmnet
// (cellular), waydroid, tun/tailscale/wg (VPN), docker or lo.
const IFACE_OK = /^(wl|usb|en|eth)/;

// Zero-width and other invisible characters that ride along with copied text (BOM, ZWSP/ZWNJ/ZWJ, word joiner, soft
// hyphen, bidi marks). They are never part of a key and make it "invalid".
const INVISIBLE = /[­​-‏‪-‮⁠-⁤﻿]/g;

// What each kind accepts. key: an API key or token, one word, every space and line break removed (a key copied out
// of a wrapped page or a terminal often has them). ssh: one public key line, line breaks folded to spaces. text:
// anything up to 4096 characters, trimmed (a Wi-Fi password may have inner spaces).
export const KINDS = {
  key: { max: 1024, label: "key" },
  ssh: { max: 8192, label: "public key" },
  text: { max: 4096, label: "text" },
};

export function cleanText(kind, raw) {
  let t = String(raw ?? "").replace(INVISIBLE, "").replace(/ /g, " ");
  if (kind === "key") {
    t = t.replace(/\s+/g, "");
    if (/^(['"`]).*\1$/.test(t)) t = t.slice(1, -1);         // pasted in quotes, as in an .env line
    if (!t) return { ok: false, error: "Nothing was sent." };
    if (t.length > KINDS.key.max) return { ok: false, error: "That is too long for a key." };
    if (!/^[\x21-\x7e]+$/.test(t)) return { ok: false, error: "A key has only letters, digits and symbols. Copy it again." };
    return { ok: true, text: t };
  }
  if (kind === "ssh") {
    t = t.replace(/\s+/g, " ").trim();
    if (!t) return { ok: false, error: "Nothing was sent." };
    if (/PRIVATE KEY/.test(t)) return { ok: false, error: "That is a private key. Send the public key: the one line of the .pub file." };
    if (t.length > KINDS.ssh.max) return { ok: false, error: "That is too long for a public key." };
    if (!/^(ssh-|ecdsa-|sk-)/.test(t)) return { ok: false, error: "A public key starts with ssh-ed25519, ssh-rsa or ecdsa-. Send the .pub file's line." };
    return { ok: true, text: t };
  }
  t = t.replace(/\r\n?/g, "\n").trim();
  if (!t) return { ok: false, error: "Nothing was sent." };
  if (t.length > KINDS.text.max) return { ok: false, error: "That is too long." };
  return { ok: true, text: t };
}

// What the phone shows before the owner accepts: never the whole secret.
export function preview(kind, text) {
  if (kind === "ssh") {
    const [type, body = "", ...rest] = text.split(" ");
    return `${type} …${body.slice(-8)}${rest.length ? " " + rest.join(" ").slice(0, 40) : ""}`;
  }
  if (text.length <= 8) return "•".repeat(text.length);
  return text.slice(0, 4) + "…" + text.slice(-4);
}

export function isLocalPeer(addr) {
  let a = String(addr || "").toLowerCase();
  if (a.startsWith("::ffff:")) a = a.slice(7);
  const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [x, y] = [Number(m[1]), Number(m[2])];
    return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  return a === "::1" || /^fe[89ab]/.test(a) || /^f[cd]/.test(a);
}

// The phone's addresses a sender can reach: [{iface, address}], Wi-Fi first, then wired, then USB.
export function lanAddresses(ifs = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifs || {})) {
    if (!IFACE_OK.test(name)) continue;
    for (const a of list || []) if (a && !a.internal && (a.family === "IPv4" || a.family === 4) && isLocalPeer(a.address)) out.push({ iface: name, address: a.address });
  }
  const rank = (n) => (n.startsWith("wl") ? 0 : n.startsWith("usb") ? 2 : 1);
  return out.sort((p, q) => rank(p.iface) - rank(q.iface));
}

export function newCode(rand = crypto.randomInt) {
  let c = "";
  for (let i = 0; i < 6; i++) c += ALPHABET[rand(ALPHABET.length)];
  return c;
}
// Codes are typed by people: case and a dash or space in the middle do not matter.
const norm = (c) => String(c || "").toUpperCase().replace(/[\s-]/g, "");
const sameCode = (a, b) => { const x = Buffer.from(norm(a)), y = Buffer.from(norm(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

let cur = null;
let emit = () => {};
let log = (line) => console.log(line);
let now = () => Date.now();
let addrs = () => lanAddresses();
export function init(deps = {}) {
  if (deps.broadcast) emit = deps.broadcast;
  if (deps.log) log = deps.log;
  if (deps.now) now = deps.now;
  if (deps.addresses) addrs = deps.addresses;
  if (deps.port !== undefined) portPref = deps.port;
}
let portPref = PORT;

const urls = (s) => s.hosts.map((h) => `http://${h.address}:${s.port}/${s.code}`);
function pub(s) {
  if (!s) return { ok: true, open: false };
  return { ok: true, open: true, id: s.id, kind: s.kind, code: s.code, urls: urls(s), hosts: s.hosts, port: s.port, expires: s.expires,
    received: s.received ? { preview: s.received.preview, length: s.received.text.length, from: s.received.from } : null };
}

export function state() { return pub(cur); }

export async function open({ kind = "text", label = "" } = {}) {
  if (!KINDS[kind]) return { ok: false, code: "kind", error: "Unknown kind." };
  close("replaced");
  const hosts = addrs();
  if (!hosts.length) return { ok: false, code: "offline", error: "Connect to Wi-Fi or plug in the USB cable first." };
  const s = { id: crypto.randomBytes(8).toString("hex"), kind, label: String(label).slice(0, 60), code: newCode(), servers: [], hosts: [],
    port: 0, bad: 0, posts: 0, received: null, expires: now() + TTL_MS, timer: null };
  const handler = (req, res) => serve(s, req, res);
  let port = portPref;
  for (const h of hosts) {
    const srv = http.createServer(handler);
    srv.headersTimeout = 10_000; srv.requestTimeout = 20_000; srv.keepAliveTimeout = 1000; srv.maxConnections = 16;
    const ok = await listen(srv, port, h.address) || (s.servers.length === 0 && port !== 0 && await listen(srv, 0, h.address));
    if (!ok) continue;
    port = srv.address().port;
    s.servers.push(srv); s.hosts.push(h);
  }
  if (!s.servers.length) return { ok: false, code: "listen", error: "Could not open the pairing link." };
  s.port = port;
  s.timer = setTimeout(() => { if (cur === s) close("expired"); }, TTL_MS);
  s.timer.unref?.();
  cur = s;
  log(`pair: open for a ${kind} on port ${port} (${s.hosts.map((h) => h.iface).join(", ")})`);
  emit({ type: "pair", id: s.id, state: "waiting" });
  return pub(s);
}
function listen(srv, port, host) {
  return new Promise((ok) => {
    srv.once("error", () => ok(false));
    srv.listen(port, host, () => ok(true));
  });
}

export function close(why = "closed", id) {
  if (!cur || (id && id !== cur.id)) return { ok: true, closed: false };
  const s = cur;
  cur = null;
  clearTimeout(s.timer);
  s.received = null;
  for (const srv of s.servers) { try { srv.close(); srv.closeAllConnections?.(); } catch { /* gone */ } }
  log(`pair: closed (${why})`);
  emit({ type: "pair", id: s.id, state: "closed", why });
  return { ok: true, closed: true };
}

// The owner tapped "Use it": the text goes to the shell page and the session ends.
export function accept(id) {
  if (!cur || cur.id !== id) return { ok: false, code: "gone", error: "That pairing has ended." };
  if (!cur.received) return { ok: false, code: "empty", error: "Nothing has been sent yet." };
  const { text, kind } = { text: cur.received.text, kind: cur.kind };
  log(`pair: accepted a ${kind} (${text.length} characters)`);
  close("accepted");
  return { ok: true, kind, text };
}

// The owner tapped "Not mine": the text is dropped and a new code replaces the old one.
export function reject(id) {
  if (!cur || cur.id !== id) return { ok: false, code: "gone", error: "That pairing has ended." };
  cur.received = null;
  cur.code = newCode();
  log("pair: rejected; new code");
  emit({ type: "pair", id: cur.id, state: "waiting" });
  return pub(cur);
}

// ---- the sender's page ---------------------------------------------------------------------------------------------

const HEAD = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  connection: "close",
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CSS = `body{font:16px/1.45 system-ui,sans-serif;max-width:34em;margin:0 auto;padding:24px 16px;color:#111;background:#fafafa}
@media(prefers-color-scheme:dark){body{color:#eee;background:#151515}textarea,input{background:#222;color:#eee;border-color:#444}}
h1{font-size:1.3em;margin:0 0 .4em}textarea,input{width:100%;box-sizing:border-box;font:14px ui-monospace,monospace;padding:10px;border:1px solid #bbb;border-radius:10px}
textarea{min-height:8em}button{margin-top:12px;font:inherit;padding:10px 22px;border:0;border-radius:22px;background:#2563eb;color:#fff}
.dim{opacity:.7;font-size:.9em}.err{color:#c0262d}`;
function page(res, status, title, body) {
  res.writeHead(status, HEAD);
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style><h1>${esc(title)}</h1>${body}</html>`);
}
function form(s, err) {
  const what = KINDS[s.kind].label;
  const hint = s.kind === "ssh" ? "Paste the one line of your .pub file (for example ~/.ssh/id_ed25519.pub). Never the private key."
    : s.kind === "key" ? "Paste the key. Spaces and line breaks are removed." : "Paste the text.";
  return `${s.label ? `<p>${esc(s.label)}</p>` : ""}<p class="dim">${esc(hint)}</p>${err ? `<p class="err">${esc(err)}</p>` : ""}
<form method="post" autocomplete="off"><textarea name="text" required autofocus spellcheck="false" autocapitalize="off" aria-label="${esc(what)}"></textarea>
<button type="submit">Send to the phone</button></form><p class="dim">The phone asks before it uses it. This link works once.</p>`;
}

function readForm(req) {
  return new Promise((ok) => {
    const len = Number(req.headers["content-length"] || 0);
    if (len > MAX_BODY) { req.resume(); return ok(null); }
    const chunks = [];
    let n = 0;
    req.on("data", (c) => { n += c.length; if (n > MAX_BODY) { req.destroy(); ok(null); } else chunks.push(c); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const type = String(req.headers["content-type"] || "");
      if (type.startsWith("application/json")) { try { return ok(String(JSON.parse(raw).text ?? "")); } catch { return ok(null); } }
      if (type.startsWith("text/plain")) return ok(raw);
      ok(new URLSearchParams(raw).get("text"));
    });
    req.on("error", () => ok(null));
  });
}

async function serve(s, req, res) {
  if (cur !== s || now() > s.expires) { res.writeHead(410, HEAD); return res.end("Gone"); }
  if (!isLocalPeer(req.socket.remoteAddress)) { req.socket.destroy(); return; }
  const code = decodeURIComponent(new URL(req.url, "http://x").pathname.slice(1) || "");
  if (!code) {
    if (req.method !== "GET") { res.writeHead(405, HEAD); return res.end(); }
    return page(res, 200, "Send to the phone", `<p>Type the code the phone shows.</p><form method="get" action="/go"><input name="c" maxlength="9" autocapitalize="characters" autofocus aria-label="Code"><button>Next</button></form>`);
  }
  if (code === "go" && req.method === "GET") {
    const c = norm(new URL(req.url, "http://x").searchParams.get("c")).replace(/[^A-Z0-9]/g, "");
    res.writeHead(303, { ...HEAD, location: "/" + c }); return res.end();
  }
  // Only a code-shaped path counts as a try: browsers fetch /favicon.ico, /apple-touch-icon.png and the like.
  if (!/^[A-Za-z0-9 -]{4,12}$/.test(code)) { res.writeHead(404, HEAD); return res.end(); }
  if (!sameCode(code, s.code)) {
    s.bad++;
    log(`pair: wrong code (${s.bad} of ${MAX_BAD})`);
    if (s.bad >= MAX_BAD) { page(res, 403, "Too many tries", "<p>Open the sheet on the phone again for a new code.</p>"); close("too many wrong codes"); return; }
    return page(res, 404, "Wrong code", `<p>That code is not the one the phone shows. <a href="/">Try again</a>.</p>`);
  }
  if (req.method === "GET") {
    if (s.received) return page(res, 409, "Waiting for the phone", "<p>Something was already sent. Accept or reject it on the phone first.</p>");
    return page(res, 200, "Send to the phone", form(s));
  }
  if (req.method !== "POST") { res.writeHead(405, HEAD); return res.end(); }
  if (++s.posts > MAX_POSTS) { page(res, 429, "Too many tries", "<p>Open the sheet on the phone again.</p>"); close("too many sends"); return; }
  if (s.received) return page(res, 409, "Waiting for the phone", "<p>Something was already sent. Accept or reject it on the phone first.</p>");
  const raw = await readForm(req);
  if (cur !== s) { res.writeHead(410, HEAD); return res.end("Gone"); }
  if (raw == null) return page(res, 413, "Too long", form(s, "That is too long."));
  const c = cleanText(s.kind, raw);
  if (!c.ok) return page(res, 400, "Not sent", form(s, c.error));
  const from = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  s.received = { text: c.text, from, preview: preview(s.kind, c.text) };
  log(`pair: a ${s.kind} arrived from ${from} (${c.text.length} characters)`);
  emit({ type: "pair", id: s.id, state: "received", received: pub(s).received });
  return page(res, 200, "Sent", "<p>Now look at the phone and tap <b>Use it</b>. You can close this page.</p>");
}

// ---- the shell's routes (server.mjs: POSTs are the shell's only, and open/accept wait for the unlock) -----------

export async function route(p, method, body = {}) {
  if (p === "/api/pair" && method === "GET") return [200, state()];
  if (method !== "POST") return undefined;
  if (p === "/api/pair/open") { const r = await open(body); return [r.ok ? 200 : r.code === "kind" ? 400 : 503, r]; }
  if (p === "/api/pair/accept") { const r = accept(String(body.id || "")); return [r.ok ? 200 : 409, r]; }
  if (p === "/api/pair/reject") { const r = reject(String(body.id || "")); return [r.ok ? 200 : 409, r]; }
  if (p === "/api/pair/close") return [200, close("closed on the phone", body.id ? String(body.id) : undefined)];
  return undefined;
}

export function _reset() { close("test"); }
