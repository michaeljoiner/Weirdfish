// A client for phone-setup (usr/local/sbin/phone-setup, root, socket /run/phone-setup.sock on every image): the
// first-boot password of a release image (board task #18, below), the time zone and the factory reset (#24).
// The image ships with the owner's password locked and the flag below; the home page asks for a password once
// (ui/setup.js), this sends it to the helper, which sets it with chpasswd and removes the flag. docs/SECURITY.md,
// "First boot". Development phones have no flag and no socket: pending() is false and nothing here runs.

import net from "node:net";
import fs from "node:fs";

export const SOCK = process.env.PHONE_SETUP_SOCK || "/run/phone-setup.sock";
export const PENDING = process.env.PHONE_SETUP_PENDING || "/var/lib/phone-setup/pending";   // world readable

// Is the first-boot password still to be chosen? A file test (no round trip).
export const pending = () => fs.existsSync(PENDING);

// One request, one answer. {ok:false, code:"down"} when the helper is not there or does not answer.
function ask(req, timeout = 15000) {
  return new Promise((resolve) => {
    let buf = "", done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); s.destroy(); resolve(v); } };
    const s = net.connect(SOCK);
    const t = setTimeout(() => finish({ ok: false, code: "down", error: "the setup service did not answer" }), timeout);
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) { try { finish(JSON.parse(buf.slice(0, i))); } catch { finish({ ok: false, code: "down", error: "bad answer" }); } }
    });
    s.on("error", () => finish({ ok: false, code: "down", error: "the setup service is not running" }));
    s.on("close", () => finish({ ok: false, code: "down", error: "the setup service closed the connection" }));
  });
}

export const setPassword = (password) => ask({ op: "password", password: typeof password === "string" ? password : "" });
// Time zone and factory reset (board task #24, timezone.mjs, ui/settings-system.js): the same helper, on every image.
export const status = () => ask({ op: "status" }, 8000);
export const setTimeZone = (zone) => ask({ op: "timezone", zone: typeof zone === "string" ? zone : "" });
// What a reset would do (changes nothing).
export const resetPlan = () => ask({ op: "reset", dry: true }, 60000);
// Arms the reset and restarts the phone: needs the lock screen PIN, or the owner's password when no PIN is set (the
// helper checks them; agents run as the owner, so the session alone is not enough).
export const reset = ({ pin, password }) => ask({ op: "reset", pin: typeof pin === "string" ? pin : undefined,
  password: typeof password === "string" ? password : undefined }, 60000);

// The agents' passwordless root (board task #242, agentsroot.mjs): turning it on needs the PIN or password unless the
// first-boot setup is still open; turning it off needs nothing.
export const agentsRoot = (enable, { pin, password } = {}) => ask({ op: "agents-root", enable: enable === true,
  pin: typeof pin === "string" ? pin : undefined, password: typeof password === "string" ? password : undefined }, 60000);

// SSH on a release image (board task #44, ssh.mjs): turning it on needs the PIN or password always (it opens a network
// service) and a key in ~/.ssh/authorized_keys; turning it off needs nothing.
export const ssh = (enable, { pin, password } = {}) => ask({ op: "ssh", enable: enable === true,
  pin: typeof pin === "string" ? pin : undefined, password: typeof password === "string" ? password : undefined }, 60000);

// HTTP status for a helper answer that is not ok.
export const httpFor = (r) => r.code === "done" ? 409 : r.code === "format" ? 400 : r.code === "down" ? 503 :
  r.code === "wrong" || r.code === "need-pin" || r.code === "need-password" ? 403 : r.code === "wait" ? 429 : 500;
