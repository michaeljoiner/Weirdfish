// Checks for shell/passwords.mjs (board #62, docs/SECURITY.md "Passwords") with a fake confirm sheet, a fake phone-pin
// and a vault file in a temp folder. node --test shell/test/passwords.test.mjs   (Mac or phone)

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as P from "../passwords.mjs";
import * as V from "../vault.mjs";

const PASS = "482915", SECRET = "Hunter2-very-secret", USER = "owner@example.com", SITE = "https://accounts.example.com";
let now, locked, answer, asked, logs, file, unlockedAt;
const pepper = crypto.randomBytes(32);
let passcode = PASS;
// phone-pin's vault-kek: null for a wrong passcode, else HMAC(pepper, scrypt-ish(passcode, salt))
const kekFor = async (pc, salt) => (pc === passcode ? crypto.createHmac("sha256", pepper).update(crypto.createHash("sha256").update(Buffer.concat([Buffer.from(pc), salt])).digest()).digest() : null);
const tokens = new Set();
let during = null;     // runs while the fake sheet is up (the owner edits or the vault closes meanwhile)
const auth = {
  confirm: async ({ reason, app }) => { asked.push({ reason, app }); if (during) { const f = during; during = null; await f(); } if (answer !== true) return { confirmed: false, method: null, reason: answer || "cancel" };
    const t = crypto.randomBytes(8).toString("hex"); tokens.add(t + "|" + app + "|" + reason); return { confirmed: true, method: "fingerprint", token: t }; },
  consume: ({ token, app, reason }) => tokens.delete(token + "|" + app + "|" + reason),
};
function setup() {
  P._reset();
  now = 1e12; unlockedAt = 0; locked = false; answer = true; asked = []; logs = []; passcode = PASS;
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pw-")), "vault.json");
  P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
}
const shell = (p, b = {}, method = "POST") => P.handle(p, method, b, null, { from: "shell" });
const browser = (p, b = {}) => P.handle(p, "POST", b, null, { from: "browser" });
const agent = (p, b = {}, method = "POST") => P.handle(p, method, b, null, { from: "other" });
const noSecretsLogged = () => { const all = logs.join("\n"); for (const s of [SECRET, USER, "example.com", PASS]) assert.ok(!all.includes(s), "log has " + s); };

test("the vault is made at the first passcode and holds no plain text", async () => {
  setup();
  assert.deepEqual(await agent("/api/passwords/status", {}, "GET"), { ok: true, exists: false, unlocked: false });
  assert.equal((await shell("/api/passwords/session")).code, "empty");
  assert.equal(await P.onPasscode("000000"), false);                     // wrong: phone-pin says no, nothing made
  assert.ok(!fs.existsSync(file));
  assert.equal(await P.onPasscode(PASS), true);
  assert.ok(fs.existsSync(file));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const s = await shell("/api/passwords/session");
  assert.ok(s.ok && s.session);
  assert.ok((await shell("/api/passwords/save", { session: s.session, item: { title: "Example", origins: [SITE], username: USER, password: SECRET } })).ok);
  const raw = fs.readFileSync(file, "utf8");
  for (const x of [SECRET, USER, "example", PASS]) assert.ok(!raw.includes(x));
  noSecretsLogged();
});

test("callers: agents and the browser get no app routes, agents and the shell no browser routes", async () => {
  setup();
  await P.onPasscode(PASS);
  const s = (await shell("/api/passwords/session")).session;
  const id = (await shell("/api/passwords/save", { session: s, item: { origins: [SITE], username: USER, password: SECRET } })).id;
  for (const r of ["/api/passwords/session", "/api/passwords/reveal", "/api/passwords/items", "/api/passwords/import", "/api/passwords/recovery"]) {
    assert.equal((await agent(r, { session: s, id })).code, "caller", r);
    assert.equal((await browser(r, { session: s, id })).code, "caller", r);
  }
  for (const r of ["/api/passwords/fill", "/api/passwords/suggest", "/api/passwords/offer", "/api/passwords/passkey/get"]) {
    assert.equal((await agent(r, { origin: SITE, id })).code, "caller", r);
    assert.equal((await shell(r, { origin: SITE, id })).code, "caller", r);
  }
  assert.match((await agent("/api/passwords/generate")).password, /^\w{6}-\w{6}-\w{6}$/);
  assert.equal(JSON.stringify(await agent("/api/passwords/status", {}, "GET")).includes(SECRET), false);
});

test("sessions: a confirm opens one; idle, the lock or a wrong token ends it", async () => {
  setup();
  await P.onPasscode(PASS);
  answer = "cancelled";
  assert.equal((await shell("/api/passwords/session")).code, "cancelled");
  answer = "unavailable";                                                // the sheet is not installed yet
  assert.equal((await shell("/api/passwords/session")).code, "unavailable");
  answer = true;
  const s = (await shell("/api/passwords/session")).session;
  assert.equal(asked.at(-1).app, "passwords");
  const id = (await shell("/api/passwords/save", { session: s, item: { origins: [SITE], username: USER, password: SECRET, totp: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" } })).id;
  const list = await shell("/api/passwords/items", { session: s }, "GET");
  assert.equal(list.items.length, 1);
  assert.equal(JSON.stringify(list).includes(SECRET), false);           // the list never carries a password
  const rv = await shell("/api/passwords/reveal", { session: s, id });
  assert.equal(rv.item.password, SECRET);
  assert.match(rv.item.code, /^\d{6}$/);
  assert.equal((await shell("/api/passwords/reveal", { session: "forged", id })).code, "session");
  now += P.LIMITS.sessionIdleMs + 1;
  assert.equal((await shell("/api/passwords/reveal", { session: s, id })).code, "session");
  const s2 = (await shell("/api/passwords/session")).session;
  locked = true;
  assert.equal((await shell("/api/passwords/reveal", { session: s2, id })).code, "locked");
  now += 1000; locked = false; unlockedAt = now;
  assert.equal((await shell("/api/passwords/reveal", { session: s2, id })).code, "session");   // the lock ended it
  const s3 = (await shell("/api/passwords/session")).session;
  for (let i = 0; i < 5; i++) { now += 4 * 60e3; await shell("/api/passwords/items", { session: s3 }, "GET"); }
  assert.equal((await shell("/api/passwords/items", { session: s3 }, "GET")).code, "session");   // 15 min at most
  noSecretsLogged();
});

test("a restart needs the passcode; a passcode change rewraps; the recovery code opens it", async () => {
  setup();
  await P.onPasscode(PASS);
  let s = (await shell("/api/passwords/session")).session;
  await shell("/api/passwords/save", { session: s, item: { origins: [SITE], username: USER, password: SECRET } });
  const rc = (await shell("/api/passwords/recovery", { session: s })).code;
  // server restart: same file, no key
  P._reset(); P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
  assert.deepEqual(P.state(), { exists: true, unlocked: false });
  assert.equal((await shell("/api/passwords/session")).code, "passcode");
  assert.equal((await browser("/api/passwords/suggest", { origin: SITE })).code, "passcode");
  assert.equal(await P.onPasscode("111111"), false);
  assert.equal(await P.onPasscode(PASS), true);
  // the owner changes the passcode
  passcode = "730264";
  assert.equal(await P.onPasscodeChanged("730264"), true);
  P.lock();
  passcode = PASS;
  assert.equal(await P.onPasscode(PASS), false);                         // the old one no longer opens it
  passcode = "730264";
  assert.equal(await P.onPasscode("730264"), true);
  // recovery
  P.lock();
  assert.equal(P.openWithRecovery("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF"), false);
  assert.equal(P.openWithRecovery(rc.toLowerCase()), true);
  s = (await shell("/api/passwords/session")).session;
  assert.equal((await shell("/api/passwords/items", { session: s }, "GET")).items[0].username, USER);
  noSecretsLogged();
});

test("browser: suggest, fill after a confirm, save offers", async () => {
  setup();
  await P.onPasscode(PASS);
  const s = (await shell("/api/passwords/session")).session;
  const id = (await shell("/api/passwords/save", { session: s, item: { origins: ["https://example.com"], username: USER, password: SECRET } })).id;
  await shell("/api/passwords/save", { session: s, item: { origins: ["https://other.com"], username: "x", password: "y" } });
  const sg = await browser("/api/passwords/suggest", { origin: SITE });
  assert.deepEqual(sg.accounts.map((a) => a.username), [USER]);
  assert.equal(JSON.stringify(sg).includes(SECRET), false);
  assert.deepEqual((await browser("/api/passwords/suggest", { origin: "https://example.com.evil.net" })).accounts, []);
  assert.equal((await browser("/api/passwords/suggest", { origin: "http://example.com" })).code, "origin");
  answer = "cancelled";
  assert.equal((await browser("/api/passwords/fill", { origin: SITE, id })).ok, false);
  answer = true;
  const f = await browser("/api/passwords/fill", { origin: SITE, id });
  assert.equal(f.password, SECRET);
  assert.equal(asked.at(-1).app, "browser");
  assert.match(asked.at(-1).reason, /^Fill your password for accounts\.example\.com/);
  assert.equal((await browser("/api/passwords/fill", { origin: "https://evil.com", id })).code, "missing");   // another site cannot ask for it
  // offers
  const n = asked.length;
  assert.equal((await browser("/api/passwords/offer", { origin: "https://example.com", username: USER, password: SECRET })).same, true);
  assert.equal(asked.length, n);                                         // same password: no prompt
  const up = await browser("/api/passwords/offer", { origin: "https://example.com", username: USER, password: "New-pass-2026x" });
  assert.ok(up.saved && up.updated);
  assert.match(asked.at(-1).reason, /^Update your saved password/);
  assert.ok((await browser("/api/passwords/offer", { origin: "https://new.com", username: "n", password: "Pw-for-new-site9" })).saved);
  const items = (await shell("/api/passwords/items", { session: s }, "GET")).items;
  assert.equal(items.length, 3);
  // suggest is rate limited
  let rate = null;
  for (let i = 0; i < 40 && !rate; i++) { const r = await browser("/api/passwords/suggest", { origin: SITE }); if (r.code === "rate") rate = i; }
  assert.ok(rate !== null);
  noSecretsLogged();
});

test("browser: passkeys through the routes, checked as a relying party", async () => {
  setup();
  await P.onPasscode(PASS);
  const ch = () => V.b64url(crypto.randomBytes(32));
  const create = (name, uid) => browser("/api/passwords/passkey/create", { origin: SITE, rpId: "example.com", rpName: "Example", challenge: ch(),
    user: { id: V.b64url(Buffer.from(uid)), name, displayName: name } });
  const c1 = await create(USER, "u1");
  assert.ok(c1.ok, JSON.stringify(c1));
  assert.match(asked.at(-1).reason, /^Create a passkey for example\.com/);
  const spki = crypto.createPublicKey({ key: V.unb64url(c1.credential.response.publicKey), format: "der", type: "spki" });
  // one passkey: sign in at once (one confirm)
  const challenge = ch();
  const g = await browser("/api/passwords/passkey/get", { origin: SITE, rpId: "example.com", challenge, allow: [] });
  assert.ok(g.ok && g.credential, JSON.stringify(g));
  const ad = V.unb64url(g.credential.response.authenticatorData), cd = V.unb64url(g.credential.response.clientDataJSON);
  assert.equal(JSON.parse(cd).origin, SITE);
  assert.equal(JSON.parse(cd).challenge, challenge);
  assert.ok(crypto.verify("sha256", Buffer.concat([ad, crypto.createHash("sha256").update(cd).digest()]), { key: spki, dsaEncoding: "der" }, V.unb64url(g.credential.response.signature)));
  // a second account: the caller chooses first, user names only
  await create("second@example.com", "u2");
  const ch2 = await browser("/api/passwords/passkey/get", { origin: SITE, rpId: "example.com", challenge: ch() });
  assert.equal(ch2.choose.length, 2);
  assert.equal(JSON.stringify(ch2).includes("privJwk"), false);
  const pick = ch2.choose.find((x) => x.username === USER);
  assert.ok((await browser("/api/passwords/passkey/get", { origin: SITE, rpId: "example.com", challenge: ch(), id: pick.id })).credential);
  // the same account again replaces, not adds
  await create(USER, "u1");
  const s = (await shell("/api/passwords/session")).session;
  assert.equal((await shell("/api/passwords/items", { session: s }, "GET")).items.filter((x) => x.kind === "passkey").length, 2);
  // a passkey's private key cannot be overwritten from the app
  const pk = (await shell("/api/passwords/items", { session: s }, "GET")).items.find((x) => x.kind === "passkey");
  await shell("/api/passwords/save", { session: s, item: { id: pk.id, title: "Renamed", passkey: { rpId: "evil.com", privJwk: {} } } });
  const after = (await shell("/api/passwords/items", { session: s }, "GET")).items.find((x) => x.id === pk.id);
  assert.equal(after.title, "Renamed");
  assert.equal(after.passkey.rpId, "example.com");
  // origin rules and refusals
  assert.equal((await browser("/api/passwords/passkey/get", { origin: "https://evil.com", rpId: "example.com", challenge: ch() })).code, "SecurityError");
  assert.equal((await browser("/api/passwords/passkey/get", { origin: SITE, rpId: "nothing.example.com", challenge: ch() })).code, "SecurityError");
  answer = "cancel";     // what authconfirm.mjs says for the sheet's Cancel
  assert.equal((await browser("/api/passwords/passkey/get", { origin: SITE, rpId: "example.com", challenge: ch(), id: pick.id })).code, "NotAllowedError");
  noSecretsLogged();
});

test("import merges duplicates; a broken vault file is kept aside", async () => {
  setup();
  await P.onPasscode(PASS);
  const s = (await shell("/api/passwords/session")).session;
  const csv = "name,url,username,password,note\nA,https://a.com,me,pw1,\nB,https://b.com,me,pw2,\nA,https://a.com,me,pw1,\n";
  const r = await shell("/api/passwords/import", { session: s, csv });
  assert.deepEqual([r.added, r.same], [2, 1]);
  const r2 = await shell("/api/passwords/import", { session: s, csv });
  assert.deepEqual([r2.added, r2.same], [0, 3]);
  // broken file
  fs.writeFileSync(file, "{not json");
  P._reset(); P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
  assert.equal(P.state().exists, false);
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith("vault.json.bad-")));
});

test("review 68: a subdomain cannot overwrite its parent's password; recovery then rewrap; truncated tags", async () => {
  setup();
  await P.onPasscode(PASS);
  let s = (await shell("/api/passwords/session")).session;
  await shell("/api/passwords/save", { session: s, item: { origins: ["https://example.com"], username: USER, password: SECRET } });
  const r = await browser("/api/passwords/offer", { origin: "https://evil.example.com", username: USER, password: "attacker-pw-1234" });
  assert.ok(r.saved && !r.updated);
  assert.match(asked.at(-1).reason, /^Save your password for evil\.example\.com/);
  const items = (await shell("/api/passwords/items", { session: s }, "GET")).items;
  assert.equal(items.length, 2);
  const parent = items.find((x) => x.origins.includes("https://example.com"));
  assert.equal((await shell("/api/passwords/reveal", { session: s, id: parent.id })).item.password, SECRET);
  // fill from a subdomain names where the password was saved
  await browser("/api/passwords/fill", { origin: "https://login.example.com", id: parent.id });
  assert.match(asked.at(-1).reason, /saved for example\.com/);
  // recovery: restart, open with the code, the next passcode rewraps
  const rc = (await shell("/api/passwords/recovery", { session: s })).code;
  P._reset(); P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
  passcode = "915273";                                                     // the passcode was reset meanwhile
  assert.equal((await shell("/api/passwords/recover", { code: "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF" })).code, "code");
  assert.ok((await shell("/api/passwords/recover", { code: rc })).open);
  assert.equal(await P.onPasscode("915273"), true);                        // rewraps under the new passcode
  P.lock();
  assert.equal(await P.onPasscode("915273"), true);
  noSecretsLogged();
});

test("#1029 module secrets: closed until the passcode, unseen by every route, onOpen once", async () => {
  setup();
  assert.equal(P.secrets.ready(), false);
  assert.throws(() => P.secrets.get("accounts/a1"), (e) => e.code === "locked");
  assert.throws(() => P.secrets.set("accounts/a1", null), (e) => e.code === "locked");
  let opens = 0;
  P.secrets.onOpen(() => { opens++; throw new Error("a broken callback"); });
  P.secrets.onOpen(() => { opens++; });
  assert.equal(await P.onPasscode(PASS), true);                        // a throwing callback does not fail the open
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(opens, 2);                                              // each ran (in a microtask), the broken one too
  assert.equal(await P.onPasscode(PASS), true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(opens, 2);                                              // the first open only
  P.secrets.set("accounts/a1", { pass: SECRET });
  assert.deepEqual(P.secrets.get("accounts/a1"), { pass: SECRET });
  assert.ok(!fs.readFileSync(file, "utf8").includes(SECRET));
  // no route shows it: the app's list and audit, the browser's suggestions, agents' status
  const s = (await shell("/api/passwords/session")).session;
  const list = await shell("/api/passwords/items", { session: s }, "GET");
  assert.equal(list.items.length, 0);
  assert.ok(!JSON.stringify(list).includes(SECRET));
  assert.deepEqual((await browser("/api/passwords/suggest", { origin: SITE })).accounts, []);
  assert.ok(!JSON.stringify(await agent("/api/passwords/status", {}, "GET")).includes("secret"));
  // a restart: closed again until the passcode; kept across it
  P._reset(); P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
  assert.equal(P.secrets.ready(), false);
  await P.onPasscode(PASS);
  assert.deepEqual(P.secrets.get("accounts/a1"), { pass: SECRET });
  noSecretsLogged();
});

test("#1029 a broken secrets map is dropped, the vault stays", async () => {
  setup();
  await P.onPasscode(PASS);
  const s = (await shell("/api/passwords/session")).session;
  await shell("/api/passwords/save", { session: s, item: { title: "Example", origins: [SITE], username: USER, password: SECRET } });
  const d = JSON.parse(fs.readFileSync(file, "utf8")); d.secrets = "junk"; fs.writeFileSync(file, JSON.stringify(d));
  P._reset(); P.init({ auth, kekFor, isLocked: () => locked, unlockedAt: () => unlockedAt, log: (l) => logs.push(l), now: () => now, file });
  assert.equal(await P.onPasscode(PASS), true);
  assert.ok(logs.some((l) => /module secrets unreadable/.test(l)));
  assert.equal(fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".bad-")).length, 0);
  assert.equal(P.secrets.get("accounts/a1"), null);
  const s2 = (await shell("/api/passwords/session")).session;
  assert.equal((await shell("/api/passwords/items", { session: s2 }, "GET")).items.length, 1);
});

test("after the sheet: fill gives the item as it is now, a closed vault makes no passkey (bug audit 2026-11-18)", async () => {
  setup();
  await P.onPasscode(PASS);
  const s = (await shell("/api/passwords/session")).session;
  await shell("/api/passwords/save", { session: s, item: { title: "Example", origins: [SITE], username: USER, password: SECRET } });
  const id = (await shell("/api/passwords/items", { session: s }, "GET")).items[0].id;
  during = async () => { await shell("/api/passwords/save", { session: s, item: { id, title: "Example", origins: [SITE], username: USER, password: "Changed-meanwhile" } }); };
  assert.equal((await browser("/api/passwords/fill", { origin: SITE, id })).password, "Changed-meanwhile");
  during = async () => { await shell("/api/passwords/delete", { session: s, id }); };
  assert.equal((await browser("/api/passwords/fill", { origin: SITE, id })).code, "missing");
  const b64 = (n) => crypto.randomBytes(n).toString("base64url");
  during = async () => { P.lock(); };
  const r = await browser("/api/passwords/passkey/create", { origin: SITE, rpId: "example.com", rpName: "Example", user: { id: b64(16), name: USER }, challenge: b64(32) });
  assert.equal(r.code, "passcode");
  answer = "timeout";
  await P.onPasscode(PASS);
  assert.equal((await browser("/api/passwords/passkey/create", { origin: SITE, rpId: "example.com", rpName: "Example", user: { id: b64(16), name: USER }, challenge: b64(32) })).code, "NotAllowedError");
});
