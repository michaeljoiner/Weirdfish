// Settings > Privacy > "While an agent works" (board #86, shell/agenttrust.mjs, docs/SECURITY.md decision 8): whether
// "Confirm it's you" interrupts the owner while an agent they started is working. The server is the judge: a change
// that trusts more answers 403 {code:"confirm"} until the owner confirms (fingerprint or passcode) for "Change agent
// trust"; this page then asks for that sheet and sends the change again with its single-use token.

export const REASON = "Change agent trust";        // agenttrust.mjs REASON: the token is bound to this text
export const CATS = [
  ["apps", "Taps and keys in apps", "Delete, send, sign in, Enter in a form"],
  ["messages", "Texts the agent sends", "To anyone, new numbers too"],
  ["assistant", "Voice assistant after reading the web", "Steps it asks for after reading a page or the screen"],
];
const WHY = { cancel: "Cancelled", timeout: "Timed out, try again", "no-passcode": "Set up a passcode first", rate: "Too many requests, try again in a minute", busy: "Another confirm is open" };

// What a switch asks for, as a change to the policy {mode, cats}.
export function patchFor(cur, what, on) {
  if (what === "unlocked") return { mode: on ? "unlocked" : "grace" };
  if (what === "grace") return { mode: on ? "grace" : "ask" };
  return { cats: { ...cur.cats, [what]: !!on } };
}
export function summary(s) {
  if (!s) return "";
  return s.mode === "unlocked" ? "Don't ask" : s.mode === "grace" ? "Ask every 15 min" : "Always ask";
}

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let data = {};
  try { data = await r.json(); } catch (e) { /* no body */ }
  return { ok: r.ok, status: r.status, data };
}

// Sends the change; when the server wants the owner, shows "Confirm it's you" and sends it again with the token.
export async function send(patch) {
  let r = await post("/api/privacy/agent-trust", patch);
  if (r.status === 403 && r.data.code === "confirm") {
    const c = await post("/api/auth/confirm", { reason: REASON });
    if (!c.data.confirmed) return { ok: false, error: WHY[c.data.reason || (c.status === 429 ? "rate" : "")] || "The confirm sheet is not available" };
    r = await post("/api/privacy/agent-trust", { ...patch, token: c.data.token });
  }
  return r.ok ? { ok: true, state: r.data } : { ok: false, error: r.data.error || "Couldn't change it" };
}

// The card: h has el, row, toggle, note (settings.js builders). `card` is emptied and filled; load() reads again.
export function agentTrustCard(h, card) {
  const { el, row, toggle, note } = h;
  async function load() {
    let s;
    try { const r = await fetch("/api/privacy/agent-trust"); s = await r.json(); } catch (e) { s = null; }
    card.textContent = "";
    if (!s || !s.ok) { note(card, "Unavailable"); return; }
    render(s);
  }
  const change = (s, what) => async (on) => {
    const r = await send(patchFor(s, what, on));
    if (r.ok) render(r.state);
    return r;
  };
  function render(s) {
    card.textContent = "";
    card.append(row("Don't ask while an agent is working", toggle(s.mode === "unlocked", change(s, "unlocked")),
      "On your unlocked phone, during a task you started. Locking the phone ends it."));
    if (s.mode !== "unlocked") {
      const left = s.graceLeftMs > 0 ? ` (${Math.ceil(s.graceLeftMs / 60000)} min left now)` : "";
      card.append(row("Ask once every 15 minutes", toggle(s.mode === "grace", change(s, "grace")),
        "After one OK, no more asking for 15 minutes or until the phone locks" + left));
    }
    if (s.mode !== "ask") for (const [k, label, sub] of CATS) card.append(row(label, toggle(!!s.cats[k], change(s, k)), sub));
    card.append(el("div", "st-pad pv-about", "Always asks: payments and purchases. Never covered: passwords and passkeys, "
      + "security settings, app lock, mods and automations. Agents never see your passwords or passkeys."));
  }
  return { load };
}
