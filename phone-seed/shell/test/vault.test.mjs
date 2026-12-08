// Checks for shell/vault.mjs (Passwords, board #62): the encrypted store, one-time codes (RFC 6238 vectors), site
// matching, CSV import and passkeys checked the way a relying party checks them.
// node --test shell/test/vault.test.mjs   (Mac or phone; no files, no network)

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as V from "../vault.mjs";

const kek = () => crypto.randomBytes(32);

test("items round trip, and a changed byte, a swapped slot or a wrong key is refused", () => {
  const { doc, key } = V.newVault(1000);
  const id = V.putItem(doc, key, { kind: "login", title: "Example", origins: ["example.com"], username: "me", password: "s3cret-Pw" }, 2000);
  const it = V.getItem(doc, key, id);
  assert.equal(it.password, "s3cret-Pw");
  assert.deepEqual(it.origins, ["https://example.com"]);
  assert.ok(!JSON.stringify(doc).includes("s3cret") && !JSON.stringify(doc).includes("example.com") && !JSON.stringify(doc).includes("\"me\""));
  // tamper: one byte of the ciphertext
  const box = doc.items[0];
  const ct = Buffer.from(box.ct, "base64"); ct[0] ^= 1;
  const bad = { ...doc, items: [{ ...box, ct: ct.toString("base64") }] };
  assert.throws(() => V.getItem(bad, key, id));
  // swap: the same box under another id
  const id2 = V.putItem(doc, key, { title: "Other", password: "x" });
  const swapped = { ...doc, items: [{ ...doc.items[1], id }, { ...doc.items[0], id: id2 }] };
  assert.throws(() => V.getItem(swapped, key, id));
  // wrong key
  assert.throws(() => V.getItem(doc, crypto.randomBytes(32), id));
  // summary shows no secret
  const s = V.summary(it);
  assert.equal(s.password, undefined);
  assert.equal(s.hasPassword, true);
  assert.equal(s.title, "Example");
  assert.ok(V.removeItem(doc, id) && !V.getItem(doc, key, id));
});

test("wraps: the passcode KEK and the recovery code open the key, others do not", () => {
  const { doc, key } = V.newVault();
  const k1 = kek(), salt = crypto.randomBytes(16);
  V.addWrap(doc, "passcode", key, k1, salt);
  assert.ok(V.unwrap(doc, "passcode", k1).equals(key));
  assert.equal(V.unwrap(doc, "passcode", kek()), null);
  assert.ok(V.wrapSalt(doc, "passcode").equals(salt));
  const code = V.recoveryCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
  const rs = crypto.randomBytes(16);
  V.addWrap(doc, "recovery", key, V.recoveryKek(code, rs), rs);
  const typed = code.toLowerCase().replace(/-/g, " ");                 // the owner types it in lower case, with spaces
  assert.ok(V.unwrap(doc, "recovery", V.recoveryKek(typed, rs)).equals(key));
  // a wrap cannot be moved to another name (associated data)
  const moved = { ...doc, wraps: { recovery: doc.wraps.passcode } };
  assert.equal(V.unwrap(moved, "recovery", k1), null);
  assert.throws(() => V.addWrap(doc, "x", key, Buffer.alloc(16)));
});

test("item fields are cleaned", () => {
  const { doc, key } = V.newVault();
  const id = V.putItem(doc, key, { kind: "weird", password: 123, junk: "y".repeat(10), origins: ["http://evil.com", "bank.com", "bank.com", "com"] });
  const it = V.getItem(doc, key, id);
  assert.equal(it.kind, "login");
  assert.equal(it.password, "123");
  assert.equal(it.junk, undefined);
  assert.deepEqual(it.origins, ["https://bank.com"]);               // http and a bare suffix dropped, duplicates merged
  assert.throws(() => V.putItem(doc, key, { password: "x".repeat(5000) }));
  assert.throws(() => V.putItem(doc, key, { password: "x", totp: "not a secret!" }));
});

test("RFC 6238 one-time codes", () => {
  const s1 = Buffer.from("12345678901234567890"), s256 = Buffer.from("12345678901234567890123456789012");
  const s512 = Buffer.from("1234567890123456789012345678901234567890123456789012345678901234");
  const at = (secret, t, algo) => V.totp({ secret, digits: 8, period: 30, algo }, t * 1000).code;
  assert.equal(at(s1, 59, "sha1"), "94287082");
  assert.equal(at(s1, 1111111109, "sha1"), "07081804");
  assert.equal(at(s1, 2000000000, "sha1"), "69279037");
  assert.equal(at(s256, 59, "sha256"), "46119246");
  assert.equal(at(s512, 59, "sha512"), "90693936");
  // otpauth URI and base32
  const b32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";                       // base32 of s1
  assert.ok(V.base32Decode(b32).equals(s1));
  const p = V.parseOtpauth("otpauth://totp/Example:me@example.com?secret=" + b32 + "&issuer=Example&digits=8");
  assert.equal(p.issuer, "Example");
  assert.equal(V.totp(p, 59000).code, "94287082");
  assert.equal(V.totp(b32, 59000).code, "287082");                    // a bare secret: 6 digits, 30 s
  assert.equal(V.parseOtpauth("otpauth://hotp/x?secret=" + b32), null);
  assert.equal(V.parseOtpauth("otpauth://totp/x?secret=AB"), null);
});

test("site matching", () => {
  assert.ok(V.originMatches("https://example.com", "https://example.com"));
  assert.ok(V.originMatches("example.com", "https://login.example.com"));
  assert.ok(!V.originMatches("login.example.com", "https://example.com"));
  assert.ok(!V.originMatches("example.com", "https://example.com.evil.net"));
  assert.ok(!V.originMatches("example.com", "https://notexample.com"));
  assert.ok(!V.originMatches("example.com", "http://example.com"));
  assert.ok(!V.originMatches("https://example.com:8443", "https://example.com"));
  assert.ok(!V.originMatches("co.uk", "https://bank.co.uk"));
  assert.ok(!V.originMatches("bank.co.uk", "https://other.co.uk"));
  assert.ok(V.originMatches("http://localhost:3000", "http://localhost:3000"));
  assert.ok(V.originMatches("android://com.example.app", "android://com.example.app"));
  assert.ok(!V.originMatches("android://com.example.app", "https://com.example.app"));
  const items = [{ kind: "login", origins: ["https://a.com"] }, { kind: "login", origins: ["https://b.com"] }, { kind: "passkey", origins: ["https://a.com"] }];
  assert.equal(V.matchesFor(items, "https://www.a.com").length, 1);
});

test("generated passwords and the audit", () => {
  for (let i = 0; i < 200; i++) {
    const p = V.generatePassword();
    assert.match(p, /^[a-zA-Z2-9]{6}-[a-zA-Z2-9]{6}-[a-zA-Z2-9]{6}$/);
    assert.ok(/[A-Z]/.test(p) && /[0-9]/.test(p) && !V.weakPassword(p));
  }
  const a = V.audit([{ id: "1", password: "same-Pass-123!" }, { id: "2", password: "same-Pass-123!" }, { id: "3", password: "abc" }, { id: "4", password: "Tr0ub4dor&3-long" }]);
  assert.deepEqual(a.reused, [["1", "2"]]);
  assert.deepEqual(a.weak, ["3"]);
  assert.ok(V.weakPassword("password123") && V.weakPassword("aaaaaaaaaaaaaaaa") && V.weakPassword("abcdefgh"));
});

test("CSV import: Chrome, iCloud and quoted fields", () => {
  const chrome = 'name,url,username,password,note\r\nExample,https://example.com/login,me,"pa,ss""word",\r\n"Multi","https://m.com","you","p2","line1\nline2"\r\nEmpty,https://e.com,x,,\r\n';
  const r = V.importCsv(chrome);
  assert.equal(r.items.length, 2);
  assert.equal(r.skipped, 1);
  assert.equal(r.items[0].password, 'pa,ss"word');
  assert.deepEqual(r.items[0].origins, ["https://example.com"]);
  assert.equal(r.items[1].notes, "line1\nline2");
  const icloud = "Title,URL,Username,Password,Notes,OTPAuth\nBank,https://bank.com,me,pw,,otpauth://totp/Bank:me?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ\n";
  const r2 = V.importCsv(icloud);
  assert.ok(r2.items[0].totp.startsWith("otpauth://"));
  assert.throws(() => V.importCsv("a,b\n1,2\n"));
  // imported rows go through cleanItem like any other
  const { doc, key } = V.newVault();
  for (const it of r.items) V.putItem(doc, key, it);
  assert.equal(V.allItems(doc, key).length, 2);
});

test("CBOR round trip", () => {
  const m = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.alloc(32, 7)], ["fmt", "none"], ["a", [1, "x", new Map()]]]);
  const d = V.cborDecode(V.cbor(m));
  assert.equal(d.get(3), -7);
  assert.ok(d.get(-2).equals(Buffer.alloc(32, 7)));
  assert.equal(d.get("a")[1], "x");
  assert.throws(() => V.cbor(1.5));
});

// The relying party's side, written from the WebAuthn spec, independent of vault.mjs's encoder.
function parseAuthData(ad) {
  const r = { rpIdHash: ad.subarray(0, 32), flags: ad[32], count: ad.readUInt32BE(33) };
  if (r.flags & 0x40) {
    r.aaguid = ad.subarray(37, 53);
    const n = ad.readUInt16BE(53);
    r.credId = ad.subarray(55, 55 + n);
    r.cose = V.cborDecode(ad.subarray(55 + n));
  }
  return r;
}

test("passkeys: create and sign in verify as a relying party would", () => {
  const origin = "https://login.example.com", rpId = "example.com";
  const challenge = crypto.randomBytes(32), user = { id: Buffer.from("user-42"), name: "me@example.com", displayName: "Me" };
  const { passkey, response } = V.makeCredential({ rpId, rpName: "Example", origin, challenge, user });
  // registration
  const cd = JSON.parse(V.unb64url(response.response.clientDataJSON));
  assert.deepEqual(cd, { type: "webauthn.create", challenge: V.b64url(challenge), origin, crossOrigin: false });
  const att = V.cborDecode(V.unb64url(response.response.attestationObject));
  assert.equal(att.get("fmt"), "none");
  assert.equal(att.get("attStmt").size, 0);
  const ad = parseAuthData(att.get("authData"));
  assert.ok(ad.rpIdHash.equals(crypto.createHash("sha256").update(rpId).digest()));
  assert.equal(ad.flags & 0x45, 0x45);                                  // UP, UV, AT
  assert.equal(ad.flags & 0x18, 0x18);                                  // BE, BS
  assert.equal(ad.count, 0);
  assert.equal(V.b64url(ad.credId), response.id);
  assert.equal(ad.cose.get(1), 2); assert.equal(ad.cose.get(3), -7); assert.equal(ad.cose.get(-1), 1);
  const jwk = { kty: "EC", crv: "P-256", x: V.b64url(ad.cose.get(-2)), y: V.b64url(ad.cose.get(-3)) };
  const pub = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const spki = crypto.createPublicKey({ key: V.unb64url(response.response.publicKey), format: "der", type: "spki" });
  assert.deepEqual(pub.export({ format: "jwk" }), spki.export({ format: "jwk" }));
  // sign in
  const ch2 = crypto.randomBytes(32);
  const a = V.getAssertion({ passkey, origin, challenge: ch2 });
  const cd2 = V.unb64url(a.response.clientDataJSON);
  assert.equal(JSON.parse(cd2).type, "webauthn.get");
  assert.equal(JSON.parse(cd2).challenge, V.b64url(ch2));
  const ad2 = V.unb64url(a.response.authenticatorData);
  assert.equal(ad2.length, 37);
  assert.equal(ad2[32] & 0x05, 0x05);
  const signed = Buffer.concat([ad2, crypto.createHash("sha256").update(cd2).digest()]);
  assert.ok(crypto.verify("sha256", signed, { key: pub, dsaEncoding: "der" }, V.unb64url(a.response.signature)));
  assert.equal(V.unb64url(a.response.userHandle).toString(), "user-42");
  // a changed challenge does not verify
  const other = Buffer.concat([ad2, crypto.createHash("sha256").update(V.clientDataJSON("webauthn.get", crypto.randomBytes(32), origin)).digest()]);
  assert.ok(!crypto.verify("sha256", other, { key: pub, dsaEncoding: "der" }, V.unb64url(a.response.signature)));
});

test("passkeys: the origin rules", () => {
  const user = { id: Buffer.from("u") }, challenge = Buffer.alloc(32);
  const make = (rpId, origin) => V.makeCredential({ rpId, origin, challenge, user });
  assert.throws(() => make("example.com", "https://example.com.evil.net"), { code: "SecurityError" });
  assert.throws(() => make("example.com", "http://example.com"), { code: "SecurityError" });
  assert.throws(() => make("com", "https://example.com"), { code: "SecurityError" });
  assert.throws(() => make("co.uk", "https://bank.co.uk"), { code: "SecurityError" });
  assert.throws(() => make("sub.example.com", "https://example.com"), { code: "SecurityError" });
  const { passkey } = make("example.com", "https://example.com");
  assert.throws(() => V.getAssertion({ passkey, origin: "https://evil.com", challenge }), { code: "SecurityError" });
  // excludeCredentials: the site already knows this passkey
  assert.throws(() => V.makeCredential({ rpId: "example.com", origin: "https://example.com", challenge, user, existing: [passkey],
    excludeCredentialIds: [V.unb64url(passkey.credId)] }), { code: "InvalidStateError" });
  const items = [{ kind: "passkey", passkey }, { kind: "passkey", passkey: { ...passkey, rpId: "other.com" } }];
  assert.equal(V.passkeysFor(items, "example.com").length, 1);
  assert.equal(V.passkeysFor(items, "example.com", ["nope"]).length, 0);
  assert.equal(V.passkeysFor(items, "example.com", [passkey.credId]).length, 1);
  // the private key never shows in a summary
  assert.equal(JSON.stringify(V.summary({ id: "p", kind: "passkey", passkey })).includes("privJwk"), false);
});

test("review 68: a truncated or long tag and a short IV are refused", () => {
  const { doc, key } = V.newVault();
  const id = V.putItem(doc, key, { password: "x" });
  const box = doc.items[0];
  for (const bad of [{ ...box, tag: Buffer.from(box.tag, "base64").subarray(0, 4).toString("base64") }, { ...box, iv: Buffer.alloc(8).toString("base64") }, { ...box, tag: Buffer.alloc(17).toString("base64") }])
    assert.throws(() => V.getItem({ ...doc, items: [bad] }, key, id));
  assert.equal(V.getItem(doc, key, id).password, "x");
  assert.equal(V.isPublicSuffix("workers.dev"), true);
});

test("#1029 module secrets: sealed per name, bound to the vault, names hidden, capped", () => {
  const { doc, key } = V.newVault(1000);
  V.sealSecret(doc, key, "accounts/abc123", { pass: "dav-Pw-1" });
  assert.deepEqual(V.openSecret(doc, key, "accounts/abc123"), { pass: "dav-Pw-1" });
  assert.equal(V.openSecret(doc, key, "accounts/other"), null);
  const raw = JSON.stringify(doc);
  assert.ok(!raw.includes("dav-Pw-1") && !raw.includes("accounts") && !raw.includes("abc123"));
  assert.equal(doc.items.length, 0);                                                   // not an item
  // a wrong key: the slot name does not even match; the right slot under a wrong key throws
  assert.equal(V.openSecret(doc, crypto.randomBytes(32), "accounts/abc123"), null);
  const slot = Object.keys(doc.secrets)[0];
  const other = V.newVault(1000);
  other.doc.secrets = { [slot]: doc.secrets[slot] };
  assert.throws(() => V.openSecret({ ...other.doc, id: other.doc.id }, key, "accounts/abc123"));   // moved to another vault id: AAD
  const ct = Buffer.from(doc.secrets[slot].ct, "base64"); ct[0] ^= 1;
  assert.throws(() => V.openSecret({ ...doc, secrets: { [slot]: { ...doc.secrets[slot], ct: ct.toString("base64") } } }, key, "accounts/abc123"));
  // names and sizes
  for (const bad of ["accounts", "Accounts/x", "a/b/c", "x/" + "y".repeat(65), "../x", "__proto__", ""]) assert.throws(() => V.sealSecret(doc, key, bad, 1), /name/);
  assert.throws(() => V.sealSecret(doc, key, "accounts/big", "x".repeat(17000)), /too big/);
  // removing, and a map that is not an object
  V.sealSecret(doc, key, "accounts/abc123", null);
  assert.equal(V.openSecret(doc, key, "accounts/abc123"), null);
  assert.equal(V.openSecret({ ...doc, secrets: "junk" }, key, "accounts/abc123"), null);
  assert.equal(V.openSecret({ ...doc, secrets: [1, 2] }, key, "accounts/abc123"), null);
});
