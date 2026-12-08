// Settings > Privacy > Diagnostics > SSH: log in to a release phone from a computer (board task #44, shell/ssh.mjs).
// Off by default: a release image built without the owner's key has sshd off. The owner pastes a public key (the
// line of their .pub file), then turns SSH on with the passcode (or the phone's password when there is none); the root
// helper checks it. Key only, never a password. Turning it off needs one tap. A development image always has SSH:
// the card stays out of the page there, as the Agents card does.

import { passcodeEntry } from "./passcode.js";
import { pairButton } from "./pairsheet.js";   // #69: send the .pub line from the computer instead of typing it

const CSS = `
.sh-key { width: 100%; box-sizing: border-box; min-height: calc(84px * var(--u)); resize: vertical; user-select: text;
  -webkit-user-select: text; font-family: var(--font-mono); font-size: calc(12px * var(--t)); line-height: 1.4;
  padding: calc(10px * var(--u)); border-radius: calc(10px * var(--u)); border: 1px solid var(--line, rgba(127,127,127,.3));
  background: transparent; color: var(--text); }
.sh-cmd { font-family: var(--font-mono); font-size: calc(12px * var(--t)); user-select: text; -webkit-user-select: text;
  word-break: break-all; }
`;

export function sshCard(h, card) {
  const { row, btn, el, api, toast, haptic } = h;
  if (!document.getElementById("sh-css")) { const s = el("style"); s.id = "sh-css"; s.textContent = CSS; document.head.append(s); }
  const wrap = (r) => { const d = r.querySelector(".grow .dim"); if (d) d.style.whiteSpace = "normal"; return r; };
  const pad = (...kids) => { const p = el("div", "st-pad"); p.style.cssText = "display:flex;gap:8px;flex-wrap:wrap"; p.append(...kids); card.append(p); return p; };
  const grp = card.parentNode, mark = document.createComment("ssh");
  grp.replaceWith(mark);
  const show = (on) => { if (on && !grp.isConnected) mark.after(grp); else if (!on && grp.isConnected) grp.remove(); grp.hidden = !on; };
  let st = null;

  async function post(path, body) {
    try {
      const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await res.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false, error: "The phone server did not answer" }; }
  }

  async function load() {
    try { st = await api("/api/ssh"); } catch (e) { st = null; }
    card.textContent = "";
    if (!st || !st.ok || typeof st.enabled !== "boolean" || st.fixed) { show(false); return; }
    show(true);
    const keys = Array.isArray(st.keys) ? st.keys : [];
    if (st.enabled) {
      card.append(wrap(row("SSH is on", null, "A computer with one of the keys below can log in to this phone over Wi-Fi or the USB cable. Passwords are never accepted.")));
      const how = el("div", "st-pad");
      how.append(el("div", "dim", "From your computer:"), el("div", "sh-cmd", `ssh ${st.user}@${st.host}.local`),
        el("div", "dim", "Over the USB cable:"), el("div", "sh-cmd", `ssh ${st.user}@fe80::1%<interface>`));
      card.append(how);
    } else {
      card.append(wrap(row("SSH is off", null, "Nothing can log in to this phone over the network. Turn it on to use a terminal on this phone from your computer, with your own key.")));
    }
    for (const k of keys) {
      const rm = btn("Remove", "link", async () => {
        const r = await post("/api/ssh/keys/remove", { fp: k.fp });
        if (!r.ok) { haptic("error"); toast(r.error || "Could not remove the key"); } else haptic("click");
        load();
      });
      card.append(wrap(row(k.comment || k.type, rm, k.fp)));
    }
    if (st.keysError) card.append(wrap(row("Can't read your keys", null, st.keysError)));
    else if (!keys.length) card.append(wrap(row("No keys yet", null, "Add the public key of the computer you will log in from.")));
    if (st.enabled) {
      pad(btn("Add a key", "", () => addKey()), btn("Turn off SSH", "", () => change(false)));
    } else {
      const on = btn("Turn on SSH", "danger", () => (st.needsAuth ? credential(st.needsAuth) : change(true)));
      on.disabled = !keys.length;
      pad(btn("Add a key", "", () => addKey()), on);
    }
  }

  function addKey() {
    card.textContent = "";
    card.append(wrap(row("Add a public key", null, "On your computer, open the .pub file (for example ~/.ssh/id_ed25519.pub; make one with ssh-keygen -t ed25519) and paste its one line here. Never paste the private key.")));
    const box = el("textarea", "sh-key");
    box.setAttribute("autocapitalize", "off");
    box.setAttribute("autocomplete", "off");
    box.setAttribute("spellcheck", "false");
    box.placeholder = "ssh-ed25519 AAAA... name";
    const p = el("div", "st-pad");
    // #69: an 80+ character key can't be typed on a fresh phone. The computer that holds it sends it instead: a QR code and
    // short URL on the Wi-Fi or USB link (shell/pair.mjs), accepted here; the owner still taps Add.
    p.append(box, pairButton("Send it from the computer", { kind: "ssh", title: "Send a public key to this phone", what: "the line of your .pub file",
      haptic, onText: (t) => { box.value = t; box.focus(); } }));
    card.append(p);
    pad(btn("Cancel", "", () => load()), btn("Add", "", async () => {
      const r = await post("/api/ssh/keys", { key: box.value.trim() });
      if (!r.ok) { haptic("error"); toast(r.error || "Could not add the key"); return; }
      haptic("click");
      toast(r.added ? "Key added" : "That key was already there");
      load();
    }));
    box.focus();
  }

  async function change(enabled, cred) {
    const r = await post("/api/ssh", { enabled, ...(cred || {}) });
    if (!r.ok && !cred) { haptic("error"); toast(r.error || "Could not change it"); }
    if (r.ok) haptic("click");
    if (r.ok || !cred) await load();
    return r;
  }

  async function credential(auth) {
    const pin = auth === "pin";
    let sec = null;
    if (pin) { try { sec = (await api("/api/security")).pin || null; } catch (e) { sec = null; } }
    const digits = pin && sec && sec.kind !== "text" && sec.len > 0;
    card.textContent = "";
    let entry = null;
    entry = passcodeEntry({ look: "settings", haptic, kind: digits ? "digits" : "text", len: digits ? sec.len : 0,
      title: pin ? "Enter your passcode" : "Enter the phone's password", sub: "To turn SSH on", submitLabel: "Turn on", cancelLabel: "Cancel",
      onCancel: () => { entry.destroy(); load(); },
      onSubmit: async (code) => {
        const r = await change(true, pin ? { pin: code } : { password: code });
        if (r.ok) { entry.destroy(); return true; }
        const wait = Math.ceil((r.retryMs || 0) / 1000);
        if (r.code === "wait" || wait > 0) return { error: "Too many tries", wait: wait || 30 };
        if (r.code === "wrong") return pin ? "Wrong passcode" : "Wrong password";
        entry.destroy(); load(); toast(r.error || "Could not turn SSH on");
        return true;
      } });
    card.append(entry.el);
    if (sec && sec.retryMs > 0) entry.lockout(Math.ceil(sec.retryMs / 1000), "Too many tries");
    if (entry.focus) entry.focus();
  }

  return { load };
}
