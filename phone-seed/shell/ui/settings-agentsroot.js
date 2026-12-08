// Settings > Agents: the switch for the agents themselves on a release image (board task #242, agentsroot.mjs,
// docs/SECURITY.md T7). Off, the phone has no rule that lets an agent act as root without the password, and no
// agent turn starts. Turning it on shows what it means, then asks for the passcode (or the phone's password when
// there is none) on the phone's own keys; the root helper checks it. Turning it off needs one tap.
// A development image always has the rule: the card stays empty there.

import { passcodeEntry } from "./passcode.js";

export const WARNING = [
  ["Agents can change this phone", "An agent you sign in to can install software, change settings and edit system files as root, without asking for your password."],
  ["A guard stops the worst", "Commands that would break startup, erase the phone or remove the undo snapshots are refused, and every root command is written to a log. The guard catches mistakes; it does not hold back an agent that sets out to get around it."],
  ["Each turn can be undone", "The phone takes a snapshot before and after an agent works. Settings > History puts a turn's changes back."],
  ["You can turn it off again", "Here, at any time. Agents then stop working until you turn them back on."],
];

export function agentsRootCard(h, card, onChange) {
  const { row, btn, el, api, toast, haptic } = h;
  const wrap = (r) => { const d = r.querySelector(".grow .dim"); if (d) d.style.whiteSpace = "normal"; return r; };
  const pad = (...kids) => { const p = el("div", "st-pad"); p.style.cssText = "display:flex;gap:8px"; p.append(...kids); card.append(p); return p; };
  // Off the page until it has something to show: the group is taken out of the DOM (a comment keeps its place), so a
  // development image's Agent page is laid out exactly as before.
  const grp = card.parentNode, mark = document.createComment("agents-root");
  grp.replaceWith(mark);
  const show = (on) => { if (on && !grp.isConnected) mark.after(grp); else if (!on && grp.isConnected) grp.remove(); grp.hidden = !on; };
  let st = null;

  async function load() {
    try { st = await api("/api/agents/root"); } catch (e) { st = null; }
    card.textContent = "";
    if (!st || !st.ok || typeof st.enabled !== "boolean" || st.fixed) { show(false); return; }   // an answer it cannot read shows nothing (#254)
    show(true);
    if (st.enabled) {
      card.append(wrap(row("Agents are on", null, "Agents can act as root on this phone without your password. A guard refuses the most harmful commands and each turn can be undone in History.")));
      pad(btn("Turn off agents", "", () => change(false)));
    } else {
      card.append(wrap(row("Agents are off", null, "Nothing on this phone can act as root without your password. Turn agents on to sign in to one and let it work on the phone.")));
      pad(btn("Turn on agents", "", () => warn()));
    }
  }

  function warn() {
    card.textContent = "";
    for (const [a, b] of WARNING) card.append(wrap(row(a, null, b)));
    pad(btn("Cancel", "", () => load()), btn("Turn on", "danger", () => (st.needsAuth ? credential(st.needsAuth) : change(true))));
  }

  async function send(body) {
    try {
      const res = await fetch("/api/agents/root", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await res.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false, error: "The phone server did not answer" }; }
  }

  async function change(enabled, cred) {
    const r = await send({ enabled, ...(cred || {}) });
    if (!r.ok && !cred) { haptic("error"); toast(r.error || "Could not change it"); }
    if (r.ok) { haptic("click"); if (onChange) onChange(r.enabled); }
    if (r.ok || !cred) await load();
    return r;
  }

  async function credential(auth) {
    const pin = auth === "pin";
    let sec = null;
    if (pin) { try { sec = (await api("/api/security")).pin || null; } catch (e) { sec = null; } }
    const digits = pin && sec && sec.kind !== "text" && sec.len > 0;
    card.textContent = "";
    card.append(wrap(row(pin ? "Enter your passcode" : "Enter the phone's password", null,
      pin ? "The lock screen passcode confirms that you are the owner." : "The password chosen when the phone was set up confirms that you are the owner.")));
    let entry = null;
    entry = passcodeEntry({ look: "settings", haptic, kind: digits ? "digits" : "text", len: digits ? sec.len : 0,
      title: pin ? "Enter your passcode" : "Enter the phone's password", sub: "To turn agents on", submitLabel: "Turn on", cancelLabel: "Cancel",
      onCancel: () => { entry.destroy(); load(); },
      onSubmit: async (code) => {
        const r = await change(true, pin ? { pin: code } : { password: code });
        if (r.ok) { entry.destroy(); return true; }
        const wait = Math.ceil((r.retryMs || 0) / 1000);
        if (r.code === "wait" || wait > 0) return { error: "Too many tries", wait: wait || 30 };
        if (r.code === "wrong") return pin ? "Wrong passcode" : "Wrong password";
        entry.destroy(); load(); toast(r.error || "Could not turn agents on");
        return true;
      } });
    card.append(entry.el);
    if (sec && sec.retryMs > 0) entry.lockout(Math.ceil(sec.retryMs / 1000), "Too many tries");
    if (entry.focus) entry.focus();
  }

  return { load };
}
