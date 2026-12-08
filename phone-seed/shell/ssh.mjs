// SSH on a release image (board task #44, from #7: a release phone had no shell but a serial login). An image built
// without the owner's key has sshd off. Settings > Privacy > Diagnostics > SSH adds the owner's public key here (this
// server runs as the owner and writes ~/.ssh/authorized_keys itself) and asks the root helper phone-setup (setup.mjs)
// to turn sshd on, which needs the lock screen PIN or the phone's password. Key only: passwords stay off in sshd.
// A development image always has SSH ("fixed").
//
//   GET  /api/ssh                          {ok, enabled, fixed, needsAuth, keys: [{type, fp, comment}], user, host}
//   POST /api/ssh {enabled, pin?, password?}   {ok, enabled}; codes: need-key, need-pin, need-password, wrong, wait, dev, down
//   POST /api/ssh/keys {key}               {ok, fp, added}: one public key line (ssh-ed25519 AAAA... comment)
//   POST /api/ssh/keys/remove {fp}         {ok, removed}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as setup from "./setup.mjs";

export const KEYS = process.env.PHONE_SSH_KEYS || path.join(os.homedir(), ".ssh", "authorized_keys");
export const TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa",
  "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"];

// A public key in the shape ssh-keygen writes (the same test as phone-setup's ssh_key_ok): {type, blob, comment, fp}
// with fp as ssh-keygen -l prints it (SHA256:...), or null. { options: true } also reads an authorized_keys line whose
// key follows sshd options (from="...",no-pty), as a terminal may have written it. A pasted key must start with its
// type: sshd reads anything before the type as options and rejects the line (review of #44).
const OPTIONS = new RegExp('^(?:agent-forwarding|cert-authority|command|environment|expiry-time|from|no-agent-forwarding|no-port-forwarding|no-pty|no-user-rc|no-X11-forwarding|no-touch-required|permitlisten|permitopen|port-forwarding|principals|pty|restrict|tunnel|user-rc|verify-required|X11-forwarding)(?:="[^"]*")?(?:,(?:agent-forwarding|cert-authority|command|environment|expiry-time|from|no-agent-forwarding|no-port-forwarding|no-pty|no-user-rc|no-X11-forwarding|no-touch-required|permitlisten|permitopen|port-forwarding|principals|pty|restrict|tunnel|user-rc|verify-required|X11-forwarding)(?:="[^"]*")?)*$', 'i');   // sshd's option names, without spaces
export function parseKey(line, { options = false } = {}) {
  if (typeof line !== "string") return null;
  const words = line.trim().split(/\s+/);
  // the type first, or (an authorized_keys line) after one options word, as sshd reads it and phone-setup counts it
  const starts = options && words.length > 2 && OPTIONS.test(words[0]) ? [0, 1] : [0];
  for (const i of starts) {
    if (i >= words.length - 1) continue;
    const type = words[i], blob = words[i + 1];
    if (!TYPES.includes(type) || !/^[A-Za-z0-9+/]{40,16384}={0,2}$/.test(blob)) continue;
    const raw = Buffer.from(blob, "base64");
    if (raw.length < 4 || raw.toString("base64").replace(/=+$/, "") !== blob.replace(/=+$/, "")) continue;
    const n = raw.readUInt32BE(0);
    if (n !== type.length || raw.subarray(4, 4 + n).toString() !== type) continue;
    const fp = "SHA256:" + crypto.createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");
    return { type, blob, comment: words.slice(i + 2).join(" ").slice(0, 80), fp };
  }
  return null;
}

// The file's text, or "" when there is none yet. Any other failure throws: a file the owner can't read (made with
// sudo, EACCES), a folder, a link. Then a key is never added by rewriting a file this server could not read.
function readKeys() {
  let st;
  try { st = fs.lstatSync(KEYS); } catch (e) { if (e.code === "ENOENT") return ""; throw e; }
  if (st.isSymbolicLink()) throw Object.assign(new Error("~/.ssh/authorized_keys is a link; fix it in a terminal first"), { code: "ELINK" });
  return fs.readFileSync(KEYS, "utf8");
}

const unreadable = (e) => ({ ok: false, code: "system",
  error: e.code === "EACCES" ? "~/.ssh/authorized_keys can't be read by you (made with sudo?). In a terminal: sudo chown $USER: ~/.ssh/authorized_keys"
    : e.code === "ELINK" ? e.message : "Could not read ~/.ssh/authorized_keys: " + e.message });

export function listKeys(text = readKeys()) {
  return text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).map((l) => parseKey(l, { options: true })).filter(Boolean)
    .map(({ type, fp, comment }) => ({ type, fp, comment }));
}

// Write the whole file again (a new file renamed over the old one), with the modes sshd's StrictModes wants.
function writeKeys(text) {
  const dir = path.dirname(KEYS);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, ".authorized_keys.new");
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, KEYS);
}

export function addKey(line) {
  // one line only: a pasted private key or several keys at once is refused, not half-read
  if (typeof line !== "string" || line.length > 20000 || line.trim().includes("\n")) {
    return { ok: false, code: "format", error: "Paste one public key: a single line that starts with ssh-ed25519, ecdsa-sha2-... or ssh-rsa" };
  }
  if (/PRIVATE KEY/.test(line)) return { ok: false, code: "format", error: "That is a private key. Paste the .pub file's line instead, and keep the private key on your computer." };
  const k = parseKey(line);
  if (!k) return { ok: false, code: "format", error: "Not a public key. Paste the line from your .pub file (ssh-ed25519 AAAA... name)." };
  let have;
  try { have = readKeys(); } catch (e) { return unreadable(e); }
  if (listKeys(have).some((x) => x.fp === k.fp)) return { ok: true, fp: k.fp, added: false };
  // written as type, key and comment, whatever spacing the paste had
  writeKeys((have && !have.endsWith("\n") ? have + "\n" : have) + [k.type, k.blob, k.comment].filter(Boolean).join(" ") + "\n");
  return { ok: true, fp: k.fp, added: true };
}

export function removeKey(fp) {
  if (typeof fp !== "string" || !fp.startsWith("SHA256:")) return { ok: false, code: "format", error: "fp must be a SHA256: fingerprint" };
  let text;
  try { text = readKeys(); } catch (e) { return unreadable(e); }
  const lines = text.split("\n");
  const keep = lines.filter((l) => { const k = l.trim() && !l.trim().startsWith("#") ? parseKey(l, { options: true }) : null; return !k || k.fp !== fp; });
  if (keep.length === lines.length) return { ok: true, removed: false };
  writeKeys(keep.join("\n").replace(/\n*$/, "\n"));
  return { ok: true, removed: true };
}

// What the helper says. A helper that is down or older than #44 (no ssh field): treated as a development phone, the
// card stays hidden.
export function shape(st) {
  let keys = [], keysError = null;
  try { keys = listKeys(); } catch (e) { keysError = unreadable(e).error; }
  const base = { ok: true, keys, keysError, user: os.userInfo().username, host: os.hostname() };
  if (!st || !st.ok || typeof st.ssh !== "boolean") return { ...base, enabled: true, fixed: true, needsAuth: null };
  return { ...base, enabled: st.ssh, fixed: !!st.sshFixed, needsAuth: st.sshFixed ? null : st.sshAuth || null };
}

export async function state() { return shape(await setup.status()); }

export async function set(enabled, { pin, password } = {}) {
  if (typeof enabled !== "boolean") return { ok: false, code: "format", error: "enabled must be true or false" };
  const r = await setup.ssh(enabled, { pin, password });
  if (!r.ok) return { ok: false, code: r.code, error: r.error, retryMs: r.retryMs };
  return { ok: true, enabled: !!r.enabled };
}

// Adding or removing a key and the switch come from the phone's own screens only: an app page allowed the "ssh" API
// family must not add a key that logs in as the owner (review of #44). from: "shell", or anything else.
export const shellOnly = (from) => from === "shell" ? null
  : { ok: false, code: "shell-only", error: "Only Settings on the phone itself can change SSH keys or turn SSH on or off" };

export const httpFor = (r) => r.code === "dev" ? 409 : r.code === "shell-only" ? 403 : r.code === "need-key" ? 400 : setup.httpFor(r);
