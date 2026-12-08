// Settings > Wi-Fi extras (ui lane, board #60; server side shell/wifiplus.mjs): the captive portal's "Sign in" row, Share
// (the network as a QR code another phone joins by scanning, and its password, after the passcode as iOS asks for Face
// ID), and Other network (a hidden network: its name and password). The sheets use the home page's #confirm sheet,
// as choice.js does. Joining from a QR code is Photos' Live Text ("Join Wi-Fi") on a photo or screenshot of it.

import { drawQr } from "./qr.js";
import { passcodeEntry } from "./passcode.js";
import { secretBox } from "./pwfield.js";

export function wifiExtras(h) {
  const { el, row, btn, api, raw, toast, haptic, security, reload } = h;
  const wrap = () => document.getElementById("confirm"), sheet = () => document.getElementById("confirm-sheet");
  const open = (cls) => { const s = sheet(); s.textContent = ""; s.className = cls || ""; wrap().hidden = false; return s; };
  const close = () => { wrap().hidden = true; sheet().className = ""; };

  // The top row while the network in use needs a sign-in (wifi-portal event, GET /api/wifi/portal).
  function portalRow(portal) {
    if (!portal) return null;
    const r = row("Sign in to " + portal.ssid, btn("Sign in", "primary", async () => {
      try { await api("/api/wifi/portal/open", {}); } catch (e) { toast("Could not open the sign-in page"); }
    }), "This network needs a sign-in before the internet works");
    r.classList.add("wf-portal");
    return r;
  }

  function showQr(d) {
    const s = open("wf-share");
    const c = el("canvas", "wf-qr");
    drawQr(c, d.qr, 600);
    const pw = el("div", "wf-pw");
    const dots = d.password ? "•".repeat(Math.min(12, d.password.length)) : "No password";
    const pwText = el("span", "mono", dots);
    pwText.dataset.phoneSecret = "1";       // never in an agent's screen read, shown or not (board #139, theme/ui-walk.js)
    pw.append(el("span", "dim", "Password"), pwText);
    let shown = false;
    const reveal = btn("Show", "link", () => { shown = !shown; pwText.textContent = shown ? d.password : dots; reveal.textContent = shown ? "Hide" : "Show"; });
    if (d.password) pw.append(reveal);
    const done = el("button", "st-btn link big", "Done");
    done.type = "button";
    done.onclick = () => { haptic("tick"); close(); };
    s.append(el("div", "c-title", d.ssid), el("div", "c-text", "Point another phone's camera at the code to join."), c, pw, done);
  }

  async function share() {
    haptic("tap");
    if (!security || !security.has()) {
      const r = await raw("/api/wifi/share", {});
      // the server asks phone-pin, not this page's idea of the passcode: "pin" means one is set after all
      if (r.data && r.data.error === "pin") return askPasscode();
      if (!r.ok || r.data.ok === false) { toast(r.data.error || "Could not share this network"); return; }
      showQr(r.data);
      return;
    }
    askPasscode();
  }
  function askPasscode() {
    const s = open("wf-share");
    const len = security ? security.len() : 0;
    let pad = null;
    pad = passcodeEntry({ look: "settings", kind: len ? "digits" : "text", len, title: "Enter your passcode", sub: "To share the Wi-Fi password",
      haptic, cancelLabel: "Cancel", submitLabel: "Share", onCancel: () => { pad.destroy(); close(); },
      onSubmit: async (code) => {
        const r = await raw("/api/wifi/share", { pin: code });
        if (r.ok && r.data.ok) { pad.destroy(); showQr(r.data); return true; }
        if (r.data.error === "pin") return "Wrong passcode";
        if (r.data.error === "wait") return { error: "Too many tries", wait: Math.ceil((r.data.retryMs || 30000) / 1000) };
        pad.destroy(); close(); toast(r.data.error || "Could not share this network"); return true;
      } });
    s.append(pad.el);
  }

  // A network that does not show its name: type it, and its password if it has one.
  function other() {
    haptic("tap");
    const s = open("wf-other");
    const name = el("input", "st-input");
    Object.assign(name, { placeholder: "Network name", autocapitalize: "off", spellcheck: false });
    name.setAttribute("aria-label", "Network name");
    const pw = el("input", "st-input");
    Object.assign(pw, { type: "password", placeholder: "Password, if it has one", autocapitalize: "off", spellcheck: false });
    pw.setAttribute("aria-label", "Password");
    const err = el("div", "c-text wf-err");
    err.hidden = true;
    const join = el("button", "st-btn primary big", "Join");
    const cancel = el("button", "st-btn link big", "Cancel");
    join.type = cancel.type = "button";
    cancel.onclick = () => { haptic("tick"); close(); };
    join.onclick = async () => {
      const ssid = name.value.trim();
      if (!ssid) { name.focus(); return; }
      haptic("click");
      join.disabled = true; join.textContent = "Joining...";
      err.hidden = true;
      const r = await raw("/api/wifi/hidden", { ssid, password: pw.value });
      join.disabled = false; join.textContent = "Join";
      if (r.ok && r.data.ok !== false) { haptic("success"); close(); toast("Connected to " + ssid); if (reload) reload(); return; }
      err.textContent = r.data.error || "Could not join " + ssid;
      err.hidden = false;
      haptic("error");
    };
    const col = el("div", "rm-actions");
    col.append(join, cancel);
    s.append(el("div", "c-title", "Other network"), el("div", "c-text", "For a network that does not show its name."), name, secretBox(pw).box, err, col);   // the eye: #66
  }

  function otherRow() {
    const r = el("button", "st-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", "Other network"), el("span", "dim", "A network that does not show its name"));
    r.append(g);
    r.onclick = other;
    return r;
  }

  return { portalRow, share, otherRow };
}
