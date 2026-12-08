// Lock screen PIN: a client for phone-pin (usr/local/sbin/phone-pin, root, socket /run/phone-pin.sock).
// The PIN is checked by PAM (service phone-lock, account phonepin); this file keeps no hash and no counters.
// Policy (strong auth, rate limits) lives in phone-pin; docs/SECURITY.md has the whole design.

import net from "node:net";
import fs from "node:fs";

export const SOCK = process.env.PHONE_PIN_SOCK || "/run/phone-pin.sock";
export const PIN_FLAG = "/var/lib/phone-lock/pin-set";   // world readable; present while a PIN is set

// One request, one answer. {ok:false, code:"down"} when the helper is not installed or does not answer.
export function ask(req, timeout = 8000) {
  return new Promise((resolve) => {
    let buf = "", done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); s.destroy(); resolve(v); } };
    const s = net.connect(SOCK);
    const t = setTimeout(() => finish({ ok: false, code: "down", error: "the PIN service did not answer" }), timeout);
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) { try { finish(JSON.parse(buf.slice(0, i))); } catch { finish({ ok: false, code: "down", error: "bad answer" }); } }
    });
    s.on("error", () => finish({ ok: false, code: "down", error: "the PIN service is not running" }));
    s.on("close", () => finish({ ok: false, code: "down", error: "the PIN service closed the connection" }));
  });
}

// Is a PIN set? A file test, for the start of the server and the session (no round trip).
export const pinSet = () => fs.existsSync(PIN_FLAG);

export const status = () => ask({ op: "status" });
export const verify = (pin) => ask({ op: "verify", pin: typeof pin === "string" ? pin : "" });
// kind: "digits" (4 to 6) or "text" (4 to 64 printable ASCII); phone-pin infers it when absent.
export const setPin = (pin, old, kind) => ask({ op: "set", pin, old, kind: kind === "text" || kind === "digits" ? kind : undefined });
export const removePin = (pin) => ask({ op: "remove", pin });
export const unlockWith = (method) => ask({ op: "unlock", method });
export const biometricFailed = () => ask({ op: "biofail" });   // a no-op from the session since 2026-11-04 (fpjvd counts)
// A counted passcode check that opens a 5 minute window fpjvd asks phone-pin about before enrolling or deleting.
export const grant = (pin, purpose) => ask({ op: "grant", pin: typeof pin === "string" ? pin : "", purpose });

// HTTP status for a helper answer that is not ok.
export const httpFor = (r) => r.code === "wait" ? 429 : r.code === "pin" ? 403 : r.code === "down" ? 503
  : r.code === "strong" || r.code === "ticket" || r.code === "method" || r.code === "denied" ? 403 : r.code === "system" ? 500 : 400;

// phone-pin "vault-kek" (passcode lane, #996): the passcode is checked (counted like verify) and the Passwords vault's
// key encryption key comes back: HMAC(root-only pepper, scrypt(passcode, salt)). Never logged. null when refused.
export async function vaultKek(pin, salt) {
  const r = await ask({ op: "vault-kek", pin: typeof pin === "string" ? pin : "", salt: Buffer.from(salt).toString("base64") });
  return r && r.ok && typeof r.kek === "string" ? Buffer.from(r.kek, "base64") : null;
}
