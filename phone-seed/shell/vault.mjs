// The Passwords vault (passcode lane, board #62, issue #983, 2026-11-06): the encrypted store, one-time codes,
// passkeys (a WebAuthn authenticator in software), the password generator and CSV import. A library with no server
// state: shell/passwords.mjs holds the key in memory and decides who may ask for what (docs/SECURITY.md "Passwords").
//
// File format (~/.local/share/phone/vault.json, 0600):
//   {v: 1, id, created, wraps: {passcode: {salt, iv, ct, tag}, recovery: {...}}, items: [{id, iv, ct, tag}],
//    secrets?: {slot: {iv, ct, tag}}}   (secrets: other modules' keys and passwords, sealSecret below)
// Every item is AES-256-GCM under the vault key K with its own random IV and the vault id plus item id as associated
// data, so items cannot be swapped between vaults or slots. Titles, sites and user names are encrypted too: the file
// tells nothing but how many items there are. K is random (32 bytes) and stored only wrapped (AES-256-GCM) under a key
// encryption key: the passcode's (made by phone-pin as root from the passcode and a root-only pepper, see passwords.mjs)
// and the recovery code's (scrypt here).
//
// Passkeys: ES256 (P-256) keys made here, the private key inside the encrypted item. makeCredential and getAssertion
// produce what navigator.credentials.create/get resolve with (attestation "none", sign count 0, user verified because
// the caller confirmed with the fingerprint or the passcode first). The origin always comes from the caller (Chromium's
// sender URL in the browser extension), never from the page.

import crypto from "node:crypto";

export const VERSION = 1;
const b64 = (b) => Buffer.from(b).toString("base64");
const unb64 = (s) => Buffer.from(String(s), "base64");
export const b64url = (b) => Buffer.from(b).toString("base64url");
export const unb64url = (s) => Buffer.from(String(s), "base64url");

// ---------- AES-256-GCM ----------
function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: b64(iv), ct: b64(ct), tag: b64(c.getAuthTag()) };
}
function open(key, box, aad) {
  const iv = unb64(box.iv), tag = unb64(box.tag);
  if (iv.length !== 12 || tag.length !== 16) throw new Error("bad box");      // a truncated tag is never accepted (review #68)
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(unb64(box.ct)), d.final()]);      // throws on a wrong key or a changed byte
}

// ---------- the vault and its key ----------
export function newVault(now = Date.now()) {
  const key = crypto.randomBytes(32);
  return { doc: { v: VERSION, id: crypto.randomUUID(), created: now, wraps: {}, items: [] }, key };
}
// Wrap K under a key encryption key (32 bytes). salt is kept with the wrap so the KEK can be made again.
export function addWrap(doc, name, key, kek, salt) {
  if (!Buffer.isBuffer(kek) || kek.length !== 32) throw new Error("kek must be 32 bytes");
  doc.wraps[name] = { ...seal(kek, key, doc.id + "/wrap/" + name), salt: salt ? b64(salt) : undefined };
  return doc;
}
export function wrapSalt(doc, name) { const w = doc.wraps[name]; return w && w.salt ? unb64(w.salt) : null; }
export function unwrap(doc, name, kek) {
  const w = doc.wraps && doc.wraps[name];
  if (!w) return null;
  try { const k = open(kek, w, doc.id + "/wrap/" + name); return k.length === 32 ? k : null; } catch { return null; }
}

// The recovery code: 24 characters of Crockford base32 (120 bits) in six groups, shown to the owner once. Its KEK is
// scrypt(N=2^15) of the code without dashes, upper case; 120 bits need no slow hash, scrypt only adds margin.
const B32C = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function recoveryCode() {
  let s = "";
  for (let i = 0; i < 24; i++) s += B32C[crypto.randomInt(32)];
  return s.match(/.{4}/g).join("-");
}
export const normRecovery = (c) => String(c).toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
export function recoveryKek(code, salt) {
  return crypto.scryptSync(normRecovery(code), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

// ---------- items ----------
const KINDS = new Set(["login", "passkey", "note", "wifi"]);
const aadFor = (doc, id) => doc.id + "/item/" + id;
// Fields an item may carry (anything else is dropped, so a caller cannot grow the file with junk).
const FIELDS = ["kind", "title", "origins", "username", "password", "totp", "notes", "passkey", "ssid", "created", "updated", "used", "uses"];
export function cleanItem(it, now = Date.now()) {
  if (!it || typeof it !== "object") throw new Error("not an item");
  const o = {};
  for (const k of FIELDS) if (it[k] !== undefined) o[k] = it[k];
  o.kind = KINDS.has(o.kind) ? o.kind : "login";
  for (const k of ["title", "username", "password", "totp", "notes", "ssid"]) {
    if (o[k] === undefined || o[k] === null) { delete o[k]; continue; }
    o[k] = String(o[k]);
    if (o[k].length > (k === "notes" ? 20000 : 4096)) throw new Error(k + " too long");
  }
  o.origins = Array.isArray(o.origins) ? [...new Set(o.origins.map(normOrigin).filter(Boolean))].slice(0, 20) : [];
  if (o.totp && !parseOtpauth(o.totp)) throw new Error("totp is not an otpauth:// URI or a base32 secret");
  o.created = Number(o.created) || now;
  o.updated = now;
  return o;
}
export function putItem(doc, key, item, now = Date.now()) {
  const id = item.id && /^[A-Za-z0-9_-]{8,64}$/.test(item.id) ? item.id : b64url(crypto.randomBytes(12));
  const clean = cleanItem(item, now);
  const box = { id, ...seal(key, Buffer.from(JSON.stringify(clean)), aadFor(doc, id)) };
  const i = doc.items.findIndex((x) => x.id === id);
  if (i >= 0) doc.items[i] = box; else doc.items.push(box);
  return id;
}
export function getItem(doc, key, id) {
  const box = doc.items.find((x) => x.id === id);
  if (!box) return null;
  return { id, ...JSON.parse(open(key, box, aadFor(doc, id)).toString("utf8")) };
}
export function removeItem(doc, id) {
  const n = doc.items.length;
  doc.items = doc.items.filter((x) => x.id !== id);
  return doc.items.length < n;
}
export function allItems(doc, key) { return doc.items.map((b) => getItem(doc, key, b.id)); }

// ---------- secrets of other server modules (ui lane, issue #1029) ----------
// Account passwords and tokens (shell/accounts.mjs) kept beside the items, never among them: the Passwords app, the
// browser's fill and the audit list items only. One AES-256-GCM box per name in doc.secrets; the slot is an HMAC of
// the name under K, so the file shows neither the names nor how they relate. value: anything JSON; null removes it.
export const SECRET_NAME = /^[a-z0-9-]{1,32}\/[A-Za-z0-9._-]{1,64}$/;      // "<module>/<name>", e.g. "accounts/3f9a0c11d2e4"
export const SECRET_MAX = 16 * 1024;                                         // bytes of JSON a slot holds at most
function slotOf(key, name) {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) throw new Error("bad secret name");
  return crypto.createHmac("sha256", key).update("secret/" + name).digest("base64url").slice(0, 32);
}
// doc.secrets as a map with no prototype (a slot named like "__proto__" or "constructor" is only ever a key)
function secretMap(doc) {
  const m = Object.create(null);
  if (doc.secrets && typeof doc.secrets === "object" && !Array.isArray(doc.secrets)) for (const k of Object.keys(doc.secrets)) m[k] = doc.secrets[k];
  return m;
}
export function sealSecret(doc, key, name, value) {
  const slot = slotOf(key, name);
  const m = secretMap(doc);
  if (value == null) delete m[slot];
  else {
    const plain = Buffer.from(JSON.stringify(value));
    if (plain.length > SECRET_MAX) throw new Error("secret too big");
    m[slot] = seal(key, plain, doc.id + "/secret/" + slot);
  }
  doc.secrets = m;
  return doc;
}
export function openSecret(doc, key, name) {
  const slot = slotOf(key, name);
  const m = secretMap(doc);
  if (!Object.prototype.hasOwnProperty.call(m, slot)) return null;
  const box = m[slot];
  if (!box || typeof box !== "object") return null;
  return JSON.parse(open(key, box, doc.id + "/secret/" + slot).toString());      // open() refuses a short IV or tag, a wrong key, a moved slot
}
// What a list may show without revealing anything secret: no password, no TOTP secret, no private key, no notes.
export function summary(it) {
  const s = { id: it.id, kind: it.kind, title: it.title || titleFor(it), username: it.username || "", origins: it.origins || [],
    hasPassword: !!it.password, hasTotp: !!it.totp, hasNotes: !!it.notes, updated: it.updated, used: it.used || 0 };
  if (it.passkey) s.passkey = { rpId: it.passkey.rpId, userName: it.passkey.userName || "", created: it.passkey.created };
  if (it.ssid) s.ssid = it.ssid;
  return s;
}
function titleFor(it) {
  if (it.passkey) return it.passkey.rpId;
  const o = (it.origins || [])[0];
  try { return o ? new URL(o).hostname.replace(/^www\./, "") : it.ssid || "Untitled"; } catch { return "Untitled"; }
}

// ---------- sites ----------
// An origin is scheme://host[:port]. Only https, and http for localhost. Android apps as android://<package>.
export function normOrigin(s) {
  if (typeof s !== "string") return null;
  s = s.trim();
  if (/^android:\/\/[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i.test(s)) return s.toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) return null;
    if (!u.hostname || !u.hostname.includes(".") && u.hostname !== "localhost") return null;
    return u.origin.toLowerCase();
  } catch { return null; }
}
// Common two-part public suffixes: a saved "example.co.uk" must not match "other.co.uk". Not the whole Public Suffix
// List (no network, no 200 KB file): a saved site matches its own host and the hosts under it, which never crosses a
// suffix unless someone saved a bare suffix, and those are refused here.
const TWO_PART = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "ne.jp",
  "or.jp", "com.br", "com.cn", "com.mx", "co.in", "co.za", "com.tr", "co.kr", "com.sg", "com.hk", "github.io", "gitlab.io",
  "pages.dev", "vercel.app", "netlify.app", "herokuapp.com", "web.app", "firebaseapp.com", "blogspot.com", "appspot.com",
  "workers.dev", "myshopify.com", "cloudfront.net", "azurewebsites.net", "onrender.com", "fly.dev", "ngrok.io", "ngrok-free.app",
  "glitch.me", "repl.co", "replit.app", "surge.sh", "deno.dev", "s3.amazonaws.com", "amplifyapp.com", "translate.goog"]);
export function isPublicSuffix(host) {
  const h = host.toLowerCase();
  return !h.includes(".") || TWO_PART.has(h) || /^[a-z]{2,}$/.test(h);
}
// Does a saved origin fill on this page's origin? Same scheme and port; the page host is the saved host or under it.
export function originMatches(saved, page) {
  const a = normOrigin(saved), b = normOrigin(page);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith("android://") || b.startsWith("android://")) return false;
  const A = new URL(a), B = new URL(b);
  if (A.protocol !== B.protocol || A.port !== B.port) return false;
  if (isPublicSuffix(A.hostname)) return false;
  return B.hostname.endsWith("." + A.hostname);
}
export function matchesFor(items, page) { return items.filter((it) => it.kind === "login" && (it.origins || []).some((o) => originMatches(o, page))); }

// ---------- one-time codes (RFC 6238) ----------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function parseOtpauth(s) {
  if (typeof s !== "string") return null;
  if (!s.startsWith("otpauth://")) { const k = base32Decode(s); return k && k.length >= 10 ? { secret: k, digits: 6, period: 30, algo: "sha1" } : null; }
  try {
    const u = new URL(s);
    if (u.host !== "totp") return null;
    const k = base32Decode(u.searchParams.get("secret") || "");
    if (!k || k.length < 10) return null;
    const digits = Number(u.searchParams.get("digits") || 6), period = Number(u.searchParams.get("period") || 30);
    const algo = (u.searchParams.get("algorithm") || "SHA1").toLowerCase();
    if (![6, 7, 8].includes(digits) || !(period >= 10 && period <= 120) || !["sha1", "sha256", "sha512"].includes(algo)) return null;
    const label = decodeURIComponent(u.pathname.replace(/^\//, ""));
    return { secret: k, digits, period, algo, issuer: u.searchParams.get("issuer") || label.split(":")[0] || "", label };
  } catch { return null; }
}
export function hotp(secret, counter, digits = 6, algo = "sha1") {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algo, secret).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, "0");
}
export function totp(spec, nowMs = Date.now()) {
  const p = typeof spec === "string" ? parseOtpauth(spec) : spec;
  if (!p) return null;
  const step = Math.floor(nowMs / 1000 / p.period);
  return { code: hotp(p.secret, step, p.digits, p.algo), left: p.period - Math.floor(nowMs / 1000) % p.period, period: p.period };
}

// ---------- passwords ----------
// iOS-style strong password: three groups of six, one upper case letter and one digit, 71 bits or more.
export function generatePassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz", upper = "ABCDEFGHJKLMNPQRSTUVWXYZ", digits = "23456789";
  const chars = [];
  for (let i = 0; i < 18; i++) chars.push(lower[crypto.randomInt(lower.length)]);
  const u = crypto.randomInt(18);
  let d = crypto.randomInt(18);
  while (d === u) d = crypto.randomInt(18);
  chars[u] = upper[crypto.randomInt(upper.length)];
  chars[d] = digits[crypto.randomInt(digits.length)];
  return [0, 6, 12].map((i) => chars.slice(i, i + 6).join("")).join("-");
}
// Rough strength: reused (same password on another item) and weak (short, or one class only, or very common shapes).
export function audit(items) {
  const byPw = new Map();
  for (const it of items) if (it.password) { const h = crypto.createHash("sha256").update(it.password).digest("hex"); byPw.set(h, [...(byPw.get(h) || []), it.id]); }
  const reused = [...byPw.values()].filter((ids) => ids.length > 1);
  const weak = items.filter((it) => it.password && weakPassword(it.password)).map((it) => it.id);
  return { reused, weak };
}
export function weakPassword(p) {
  if (p.length < 8) return true;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  if (p.length < 12 && classes < 3) return true;
  return /^(.)\1+$/.test(p) || /^(password|qwerty|letmein|welcome|iloveyou|admin|123456)/i.test(p);
}

// ---------- CSV import (Chrome and Google Password Manager, Firefox, iCloud Passwords, Bitwarden CSV) ----------
export function parseCsv(text) {
  const rows = [];
  let row = [], f = "", q = false;
  const s = String(text).replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ""));
}
const COLS = { title: ["name", "title"], url: ["url", "website", "login_uri", "origin"], username: ["username", "login_username", "user", "email"],
  password: ["password", "login_password"], notes: ["note", "notes", "comments", "extra"], totp: ["otpauth", "totp", "login_totp", "otp"] };
export function importCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { items: [], skipped: 0 };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [k, names] of Object.entries(COLS)) col[k] = head.findIndex((h) => names.includes(h));
  if (col.password < 0) throw new Error("no password column");
  const items = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const get = (k) => (col[k] >= 0 ? (r[col[k]] || "").trim() : "");
    const pw = col.password >= 0 ? r[col.password] || "" : "";
    const origin = normOrigin(get("url"));
    const totpRaw = get("totp");
    if (!pw && !totpRaw) { skipped++; continue; }
    items.push({ kind: "login", title: get("title") || undefined, origins: origin ? [origin] : [], username: get("username"), password: pw,
      notes: get("notes") || undefined, totp: totpRaw && parseOtpauth(totpRaw) ? totpRaw : undefined });
  }
  return { items, skipped };
}

// ---------- CBOR (only what WebAuthn needs) ----------
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
export function cbor(v) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([cborHead(2, v.length), Buffer.from(v)]);
  if (typeof v === "number") return Number.isInteger(v) ? (v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v)) : (() => { throw new Error("no floats"); })();
  if (typeof v === "string") { const b = Buffer.from(v, "utf8"); return Buffer.concat([cborHead(3, b.length), b]); }
  if (Array.isArray(v)) return Buffer.concat([cborHead(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (v && typeof v === "object") return cbor(new Map(Object.entries(v)));
  throw new Error("cbor: unsupported value");
}
export function cborDecode(buf) {
  let i = 0;
  const b = Buffer.from(buf);
  const len = (ai) => { if (ai < 24) return ai; if (ai === 24) return b[i++]; if (ai === 25) { const n = b.readUInt16BE(i); i += 2; return n; } if (ai === 26) { const n = b.readUInt32BE(i); i += 4; return n; } throw new Error("cbor: length"); };
  const item = () => {
    const h = b[i++], major = h >> 5, n = len(h & 31);
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2) { const v = b.subarray(i, i + n); i += n; return Buffer.from(v); }
    if (major === 3) { const v = b.toString("utf8", i, i + n); i += n; return v; }
    if (major === 4) { const a = []; for (let k = 0; k < n; k++) a.push(item()); return a; }
    if (major === 5) { const m = new Map(); for (let k = 0; k < n; k++) { const key = item(); m.set(key, item()); } return m; }
    throw new Error("cbor: major " + major);
  };
  const v = item();
  if (i !== b.length) throw new Error("cbor: trailing bytes");
  return v;
}

// ---------- passkeys (WebAuthn Level 3, a software platform authenticator) ----------
export const AAGUID = Buffer.alloc(16);                     // all zero, as Apple's and Google's synced passkeys report
const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 };
// The vault is in the owner's encrypted off-phone backup (#669), so the credential is backup eligible and backed up.
const FLAGS = FLAG.UP | FLAG.UV | FLAG.BE | FLAG.BS;
// rpId must be the origin's host or a parent of it, never a public suffix; https only (WebAuthn's rule, done here
// because the browser's own check does not run when the extension answers for navigator.credentials).
export function rpIdAllowed(rpId, origin) {
  const o = normOrigin(origin);
  if (!o || !o.startsWith("https://") || typeof rpId !== "string") return false;
  const host = new URL(o).hostname, rp = rpId.toLowerCase();
  if (isPublicSuffix(rp)) return false;
  return host === rp || host.endsWith("." + rp);
}
export function clientDataJSON(type, challenge, origin) {
  // Key order as browsers write it (type, challenge, origin, crossOrigin); the RP parses JSON, the order is cosmetic.
  return Buffer.from(JSON.stringify({ type, challenge: b64url(challenge), origin, crossOrigin: false }), "utf8");
}
function authData(rpId, flags, attested) {
  const h = crypto.createHash("sha256").update(rpId).digest();
  const count = Buffer.alloc(4);                             // sign count 0: synced passkeys do not count
  return Buffer.concat([h, Buffer.from([flags]), count, attested || Buffer.alloc(0)]);
}
function coseKey(jwk) {
  return cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, unb64url(jwk.x)], [-3, unb64url(jwk.y)]]));
}
// navigator.credentials.create: a new ES256 key for this site and account. Returns the passkey to store in the vault
// item and the response for the page. excludeCredentialIds: the site's list of ids it already knows (refuse a second).
export function makeCredential({ rpId, rpName, origin, challenge, user, existing = [], excludeCredentialIds = [], now = Date.now() }) {
  if (!rpIdAllowed(rpId, origin)) throw Object.assign(new Error("rpId not allowed for this origin"), { code: "SecurityError" });
  if (!user || !user.id) throw Object.assign(new Error("no user id"), { code: "TypeError" });
  const ex = new Set(excludeCredentialIds.map((x) => b64url(Buffer.from(x))));
  if (existing.some((p) => p.rpId === rpId && ex.has(p.credId))) throw Object.assign(new Error("already registered"), { code: "InvalidStateError" });
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const credId = crypto.randomBytes(16);
  const attested = Buffer.concat([AAGUID, Buffer.from([0, credId.length]), credId, coseKey(jwk)]);
  const ad = authData(rpId, FLAGS | FLAG.AT, attested);
  const cdj = clientDataJSON("webauthn.create", challenge, origin);
  const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", ad]]));
  const passkey = { rpId, rpName: rpName || rpId, credId: b64url(credId), userHandle: b64url(Buffer.from(user.id)), userName: user.name || "",
    displayName: user.displayName || "", privJwk: jwk, alg: -7, created: now };
  return {
    passkey,
    response: { id: passkey.credId, rawId: passkey.credId, type: "public-key", authenticatorAttachment: "platform",
      response: { clientDataJSON: b64url(cdj), attestationObject: b64url(attestationObject), authenticatorData: b64url(ad),
        publicKey: b64url(publicKey.export({ format: "der", type: "spki" })), publicKeyAlgorithm: -7, transports: ["internal", "hybrid"] } },
  };
}
// navigator.credentials.get: sign with the chosen passkey. allowCredentialIds empty means a discoverable sign in.
export function getAssertion({ passkey, origin, challenge }) {
  if (!rpIdAllowed(passkey.rpId, origin)) throw Object.assign(new Error("rpId not allowed for this origin"), { code: "SecurityError" });
  const ad = authData(passkey.rpId, FLAGS);
  const cdj = clientDataJSON("webauthn.get", challenge, origin);
  const key = crypto.createPrivateKey({ key: passkey.privJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.concat([ad, crypto.createHash("sha256").update(cdj).digest()]), { key, dsaEncoding: "der" });
  return { id: passkey.credId, rawId: passkey.credId, type: "public-key", authenticatorAttachment: "platform",
    response: { clientDataJSON: b64url(cdj), authenticatorData: b64url(ad), signature: b64url(sig), userHandle: passkey.userHandle } };
}
export function passkeysFor(items, rpId, allowCredentialIds = []) {
  const allow = new Set(allowCredentialIds.map((x) => (typeof x === "string" ? x : b64url(Buffer.from(x)))));
  return items.filter((it) => it.kind === "passkey" && it.passkey && it.passkey.rpId === rpId && (!allow.size || allow.has(it.passkey.credId)));
}
