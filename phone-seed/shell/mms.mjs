// MMS (board #225, 2026-11-18): the client for mmsd-tng, the daemon that speaks MMS to the carrier (WAP push in,
// download from the MMSC, send). shell/messages.mjs owns the conversations; this file only talks to mmsd-tng through
// bin/phone-mms (a JSON bridge to its D-Bus API, org.ofono.mms on the session bus) and takes a received message's
// parts out of mmsd-tng's stored PDU.
// Built and tested with no SIM: against a fake bridge in the unit tests and a fake org.ofono.mms service on the phone
// (shell/test/fake-mmsd.py). Real mmsd-tng only publishes its Service object once a modem has a working SIM, so the
// carrier side (download, send) is UNVERIFIED until the first SIM.
// Nothing here logs a number, a subject or a body.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";

const HOME = process.env.HOME || os.homedir();
// total: what one MMS may carry in all. mmsd-tng's own default (TotalMaxAttachmentSize) is 1100000 and carriers drop
// larger ones without a word, so stay under it with room for headers.
export const LIMITS = { total: 1000000, parts: 8, textMax: 5000, recipients: 10, partMax: 30 << 20 };
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/heic": ".heic", "image/bmp": ".bmp",
  "video/mp4": ".mp4", "video/3gpp": ".3gp", "video/quicktime": ".mov", "audio/amr": ".amr", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac",
  "audio/ogg": ".ogg", "text/vcard": ".vcf", "text/x-vcard": ".vcf", "text/calendar": ".ics", "application/pdf": ".pdf" };
export const SENDABLE = new Set(["image/jpeg", "image/png", "image/gif"]);
export const baseType = (t) => String(t || "").split(";")[0].trim().toLowerCase().replace(/^"|"$/g, "");
export const extFor = (t) => EXT[baseType(t)] || ".bin";
const charsetOf = (t) => (/charset\s*=\s*"?([\w.:-]+)/i.exec(String(t || "")) || [])[1] || "utf-8";
function decodeText(buf, type) {
  let cs = charsetOf(type).toLowerCase();
  if (cs === "us-ascii" || cs === "ascii") cs = "utf-8";
  try { return new TextDecoder(cs).decode(buf); } catch { return new TextDecoder("utf-8").decode(buf); }
}

// A received message's parts, read from mmsd-tng's PDU file by offset and length. Text parts become the body; the
// SMIL layout is dropped; everything else is written to dir as <n><ext> (0600). root is the only folder a part may be
// read from (mmsd-tng's store), so a wrong path in a D-Bus answer cannot make the server copy some other file.
export function extract(m, dir, { root = path.join(HOME, ".mms") } = {}) {
  const texts = [], parts = [];
  let n = 0;
  for (const a of (m.attachments || []).slice(0, 40)) {
    const type = baseType(a.type);
    if (type === "application/smil") continue;
    const file = path.resolve(String(a.file || ""));
    const len = Number(a.len), off = Number(a.offset);
    if (!file.startsWith(path.resolve(root) + path.sep) || !(len >= 0) || !(off >= 0) || len > LIMITS.partMax) continue;
    let buf;
    try {
      const fd = fs.openSync(file, "r");
      try { buf = Buffer.alloc(len); const got = fs.readSync(fd, buf, 0, len, off); if (got !== len) buf = buf.subarray(0, got); } finally { fs.closeSync(fd); }
    } catch { continue; }
    if (type === "text/plain") { const t = decodeText(buf, a.type).replace(/\r\n/g, "\n").trim(); if (t) texts.push(t); continue; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = n + extFor(type);
    fs.writeFileSync(path.join(dir, name), buf, { mode: 0o600 });
    const label = String(a.id || "").replace(/^<|>$/g, "").replace(/[^\w .()-]/g, "").slice(0, 60);
    parts.push({ type, file: name, size: buf.length, name: label || name });
    n++;
  }
  return { body: texts.join("\n").slice(0, LIMITS.textMax * 4), parts };
}

function runJson(bin, args, timeout = 40000) {
  return new Promise((resolve) => execFile(bin, args, { timeout, maxBuffer: 8 << 20 }, (e, out) => {
    const line = String(out || "").trim().split("\n").pop();
    try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: e ? "the MMS service did not answer" : "bad answer" }); }
  }));
}
const tmpFile = (data) => { const f = path.join(os.tmpdir(), "phone-mms-" + crypto.randomBytes(8).toString("hex")); fs.writeFileSync(f, data, { mode: 0o600 }); return f; };
const rm = (f) => { try { fs.unlinkSync(f); } catch { /* gone */ } };

// The real client. unit is started on demand (ensure) and is not enabled at boot: with no SIM nothing runs.
export function client({ bin = path.join(HOME, "phone/bin/phone-mms"), run = runJson, spawnFn = spawn, unit = "mmsd-tng.service" } = {}) {
  const j = (args, t) => run(bin, args, t);
  return {
    name: "mmsd",
    status: () => j(["status"], 10000),
    ensure: () => new Promise((resolve) => execFile("systemctl", ["--user", "start", unit], { timeout: 20000 }, (e) => resolve(!e))),
    list: () => j(["list"]),
    async send({ to, subject, parts }) { const f = tmpFile(JSON.stringify({ to, subject, parts })); try { return await j(["send", f]); } finally { rm(f); } },
    remove: (p) => j(["delete", p]),
    async push(buf) { const f = tmpFile(buf); try { return await j(["push", f]); } finally { rm(f); } },
    settings: (o) => j(o ? ["settings", JSON.stringify(o)] : ["settings"]),
    process: () => j(["process"]),
    // One JSON event per line from `phone-mms monitor`; restarts with a growing pause when it ends.
    monitor(onEvent) {
      let child = null, stopped = false, wait = 5000, timer = null, buf = "";
      const start = () => {
        if (stopped) return;
        const t0 = Date.now();
        child = spawnFn(bin, ["monitor"], { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.on("data", (d) => {
          buf += String(d);
          let i;
          while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { onEvent(JSON.parse(line)); } catch { /* not ours */ } }
        });
        child.on("error", () => {});
        child.on("exit", () => { child = null; if (stopped) return; wait = Date.now() - t0 > 60e3 ? 5000 : Math.min(wait * 2, 300e3); timer = setTimeout(start, wait); timer.unref?.(); });
      };
      start();
      return { stop() { stopped = true; clearTimeout(timer); if (child) child.kill(); } };
    },
  };
}

// For the unit tests and the harness: answers like mmsd-tng with a SIM. inbox holds messages for list(); emit(ev)
// plays an event to the monitor.
export function mockClient({ service = true, fail = false } = {}) {
  const c = { name: "mock", sent: [], inbox: [], removed: [], pushed: [], settingsSet: [], on: null, started: 0,
    status: async () => ({ ok: true, running: true, service }),
    ensure: async () => { c.started++; return true; },
    list: async () => ({ ok: true, messages: c.inbox.slice() }),
    send: async (m) => { if (fail) return { ok: false, error: "refused" }; c.sent.push(m); return { ok: true, path: "/org/ofono/mms/modemmanager/mock" + c.sent.length }; },
    remove: async (p) => { c.removed.push(p); c.inbox = c.inbox.filter((m) => m.path !== p); return { ok: true }; },
    push: async (buf) => { if (!service) return { ok: false, error: "Modem is not active!" }; c.pushed.push(buf); return { ok: true }; },
    settings: async (o) => { if (o) c.settingsSet.push(o); return { ok: true, settings: {} }; },
    process: async () => ({ ok: true }),
    monitor(onEvent) { c.on = onEvent; return { stop() { c.on = null; } }; },
    emit(ev) { if (c.on) c.on(ev); },
  };
  return c;
}
