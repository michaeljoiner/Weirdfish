// "Confirm it's you" sheet (fingerprint lane, 2026-11-04; docs/SECURITY.md C1 to C9). Shown by phone-locker.py in
// confirm mode on the session lock surface, confirm.html?id=REQUEST. It shows who asks and why (as plain text), the
// fingerprint ring at the sensor (fp-ui.js: the same touch, spot and HBM path as the lock screen) and the passcode
// keys (passcode.js). It cannot confirm anything by itself: the server finishes the request only after phone-pin's
// "confirm" op said yes (fpjvd's single-use ticket, or a counted passcode). When the request ends, for any reason,
// the page tells the locker, which gives the session lock back once the server agrees.

import { ring, bindRing, endCapture, retryCapture } from "./fp-ui.js";
import { passcodeEntry } from "./passcode.js";

const $ = (id) => document.getElementById(id);
const host = (m) => { try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
const ID = new URLSearchParams(location.search).get("id") || "";
const STRONG = {
  boot: "Enter your passcode after a restart",
  "72h": "Enter your passcode: it has been 72 hours",
  "4h": "Enter your passcode",
  biometric: "Too many tries. Enter your passcode",
};

async function call(path, body) {
  try {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let data = {};
    try { data = await r.json(); } catch (e) { /* no body */ }
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: {} };
  }
}
const haptic = (pattern) => { call("/api/haptic", { pattern }); };

let info = null, r = null, unbind = null, pin = null, over = false;

function msg(text) { $("cf-msg").textContent = text || ""; }

function fpOn() {
  if (!r) r = ring({ parent: document.body, cls: "lock" });
  r.el.classList.remove("match", "miss");
  r.show();
  if (!unbind) unbind = bindRing(document.body, r, call, () => !over && !pin);
  msg("Touch the fingerprint sensor");
}
function fpOff() {
  endCapture();
  if (unbind) { unbind(); unbind = null; }
  if (r) r.hide();
}

function end(text) {
  if (over) return;
  over = true;
  fpOff();
  if (pin) { pin.destroy(); pin = null; }
  $("cf-pin").hidden = true;
  $("cf").hidden = false;
  $("cf-actions").hidden = true;
  msg(text || "");
  host({ op: "confirm-ended" });
}

async function cancel() {
  if (over) return;
  await call("/api/auth/sheet", { id: ID, op: "cancel" });
  end("Cancelled");
}

// The confirm mark (phone-pin op "mark"): the owner's own word, shown only on the real sheet and the lock screen's
// keys, so a look-alike sheet an app draws cannot show it (C1). Plain text.
function showMark(box) {
  if (!box) return;
  box.textContent = "";
  box.hidden = !info.mark;
  if (!info.mark) return;
  const l = document.createElement("span"); l.className = "pc-mark-l"; l.textContent = "Your mark";
  const w = document.createElement("b"); w.textContent = String(info.mark).slice(0, 24);
  box.append(l, w);
}

function showPasscode(note) {
  if (over) return;
  fpOff();
  $("cf-pass").hidden = true;
  const box = $("cf-pin");
  box.textContent = "";
  box.className = "pc-pane in " + (info.kind === "text" ? "text" : "digits");
  box.hidden = false;
  pin = passcodeEntry({
    kind: info.kind === "text" ? "text" : "digits",
    len: info.len || 6,
    title: note || "Enter your passcode",
    sub: info.reason,                       // plain text: passcode.js sets textContent
    look: "lock",
    onCancel: cancel,
    haptic,
    onSubmit: async (code) => {
      const x = await call("/api/auth/sheet", { id: ID, op: "passcode", pin: code });
      if (x.ok) return true;
      if (x.data.code === "wait") return { error: "Too many tries", wait: Math.ceil((x.data.retryMs || 0) / 1000) };
      if (x.status === 409) { end(""); return true; }
      return "Wrong passcode";
    },
  });
  box.append(pin.el);
  if (info.mark) { const m = document.createElement("div"); m.className = "pc-mark pc-mark-pane"; box.prepend(m); showMark(m); }
  if (pin.focus) pin.focus();
}

// What the request is about, in plain lines from the server (a mod's maker, what it reaches, its permissions; #269).
// Plain text only.
function showDetail() {
  const ul = $("cf-detail");
  ul.textContent = "";
  const lines = Array.isArray(info.detail) ? info.detail.slice(0, 8) : [];
  for (const line of lines) { const li = document.createElement("li"); li.textContent = String(line).slice(0, 200); ul.append(li); }
  ul.hidden = !lines.length;
}

// A tap request (a sandboxed mod, or any OK while no passcode is set): Allow / Don't allow on this protected sheet.
// The server takes the Allow only from this page's own connection (phone-locker), never from an API token.
function showTap() {
  fpOff();
  $("cf-pass").hidden = true;
  $("cf-cancel").textContent = "Don't allow";
  const allow = $("cf-allow");
  allow.hidden = false;
  msg("");
  allow.onclick = async () => {
    if (over) return;
    allow.disabled = true;
    const x = await call("/api/auth/sheet", { id: ID, op: "allow" });
    if (x.ok) { end("Allowed"); return; }
    if (x.status === 409) { end(""); return; }
    allow.disabled = false;
    msg("That didn't work. Try again");
  };
}

function onEvent(e) {
  if (over || !e) return;
  if (e.type === "fingerprint-captured") { endCapture(); if (r) r.captured(); return; }
  if (e.type === "auth-confirm-end" && e.id === ID) { end(""); return; }
  if (e.type !== "auth-confirm" || e.id !== ID) return;
  if (e.event === "match") { if (r) r.pulse("match"); msg("Confirmed"); }
  else if (e.event === "no-match") { if (r) r.pulse("miss"); msg("Not recognized. Try again"); }
  else if (e.event === "retry") {
    if (retryCapture(call, r, { maxRetries: 2, delayMs: 60 })) return;
    msg("Touch again and hold still");
    if (r) r.release();
  }
  else if (e.event === "pin-required") showPasscode(STRONG[e.reason] || "Enter your passcode");
}

async function start() {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(ID)) { end("Nothing to confirm"); return; }
  const cur = await call("/api/auth/current");
  info = cur.data || {};
  if (!info.active || info.id !== ID) { end("Nothing to confirm"); return; }
  $("cf-who").textContent = info.who || "";
  if (info.title) { $("cf-title").textContent = String(info.title).slice(0, 60); document.title = $("cf-title").textContent; }
  $("cf-reason").textContent = info.reason || "";
  showDetail();
  showMark($("cf-mark"));
  const es = new EventSource("/api/events");
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* not JSON */ } };
  const ready = await call("/api/auth/sheet", { id: ID, op: "ready" });
  if (!ready.ok) { end("Nothing to confirm"); return; }
  Object.assign(info, ready.data);
  $("cf-cancel").onclick = cancel;
  $("cf-pass").onclick = () => showPasscode();
  if (info.tap) { showTap(); return; }
  if (info.fingerprint) { fpOn(); $("cf-pass").hidden = !info.passcode; }
  else showPasscode(info.strong ? STRONG[info.strong] : "Enter your passcode");
}

start();
