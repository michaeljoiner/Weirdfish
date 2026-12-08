// What a page shows, for GET /api/ui-text (the agents' screen_read, shell/agentuse.mjs): the visible controls and text
// of one document, each with its box in CSS px of that document's viewport. Shared since 2026-11-07 (board #77) by the
// shell (shell/ui/app.js uiDump, which scales to device px and adds the app frame's offset) and theme/app-bridge.js, which
// answers the shell's {phone:"dump"} from inside an app on its own origin (per-app origins, issue #1017).
//   walk(doc, limit) -> [{role, text, label?, x, y, w, h, on?, focused?, password?}]
// A field whose value is a secret: a password, a one-time code, a card number or its security code (board #139, the code
// sweep: a password field's typed value was the element's text in every screen read and went to the cloud model). Its
// value is never read; it is named by its aria-label or placeholder, else "Password".
export const SECRET_AC = /\b(current-password|new-password|one-time-code|cc-number|cc-csc)\b/i;
// A "show password" eye turns the field into type=text (the Coordinator's review of #139), so a field seen as secret once
// keeps a mark (data-phone-secret, which a later walk or the browser's walker also sees), and a text field named like a
// secret (name, id, aria-label or placeholder: password, PIN, one-time code, card number, CVV) counts as one from the start.
const SECRET_WORDS = new Set(["pass", "password", "passwd", "pwd", "passcode", "passphrase", "pin", "otp", "totp", "cvv", "cvc", "csc", "ccnum", "cardnumber", "cardnum"]);
const SECRET_PAIRS = [["card", "number"], ["security", "code"], ["verification", "code"], ["one", "time"]];
export function secretName(s) {
  const w = String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return w.some((x) => SECRET_WORDS.has(x)) || SECRET_PAIRS.some(([a, b]) => w.includes(a) && w.includes(b));
}
export function isSecretField(n) {
  if (!n) return false;
  const at = (k) => (n.getAttribute ? n.getAttribute(k) : null);
  const type = String(at("type") || n.type || "").toLowerCase();
  const tag = String(n.tagName || "").toUpperCase();
  const field = tag === "INPUT" || tag === "TEXTAREA";
  const secret = at("data-phone-secret") === "1" || type === "password" || SECRET_AC.test(String(at("autocomplete") || ""))
    || (field && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden|search)$/.test(type)
      && secretName([at("name"), at("id"), at("aria-label"), at("placeholder")].filter(Boolean).join(" ")));
  if (secret && field && n.setAttribute && at("data-phone-secret") !== "1") { try { n.setAttribute("data-phone-secret", "1"); } catch {} }
  return secret;
}

// What a control says: its aria-label, a field's value (never a secret field's), placeholder, its texts, its title.
export function controlText(n, parts = null) {
  const secret = isSecretField(n);
  const t = n.getAttribute("aria-label") || (secret ? "" : n.value) || n.placeholder || (parts && parts.join(" ")) || n.title || (secret ? "Password" : "");
  return String(t || "").replace(/\s+/g, " ").trim();
}

export const UI_SEL = "button, a, input, textarea, select, [role=button], [role=switch], [role=slider], [role=tab], [contenteditable=true]";

export function walk(doc, limit = 300) {
  const items = [];
  if (!doc || !doc.body) return items;
  const view = doc.defaultView;
  for (const n of doc.body.querySelectorAll("*")) {
    if (items.length >= limit) break;
    const interactive = n.matches(UI_SEL);
    let own = "";
    for (const c of n.childNodes) if (c.nodeType === 3) own += c.textContent;
    own = own.replace(/\s+/g, " ").trim();
    // text the page marks as a secret on show (the Wi-Fi share sheet's "Show" password, data-phone-secret) is never read
    if (own && !interactive && n.closest && n.closest("[data-phone-secret]")) own = "(hidden)";
    if (!interactive && !own) continue;
    const r = n.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= view.innerHeight || r.left >= view.innerWidth) continue;
    const cx = Math.min(view.innerWidth - 1, Math.max(0, r.left + r.width / 2));
    const cy = Math.min(view.innerHeight - 1, Math.max(0, r.top + r.height / 2));
    const top = doc.elementFromPoint(cx, cy);
    if (!top || !(n === top || n.contains(top) || top.contains(n))) continue;
    const cs = view.getComputedStyle(n);
    if (cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
    // a control's text nodes joined with spaces: a Settings row of "Sound" and "Ring" read "SoundRing" with textContent,
    // and that showed on the agent's pill (2026-11-08); `label` keeps the first one, the row's name, for the pill
    let parts = null;
    if (interactive && !n.getAttribute("aria-label") && !n.value && !n.placeholder) {
      parts = [];
      const tw = doc.createTreeWalker(n, 4);
      for (let c = tw.nextNode(); c && parts.length < 12; c = tw.nextNode()) { const v = c.textContent.replace(/\s+/g, " ").trim(); if (v) parts.push(v); }
    }
    const text = interactive ? controlText(n, parts) : own;
    // a search field says so (searchbox), whatever it holds: an Enter there only searches (board #102: Maps' box kept the
    // last query, so it read as "coffee near me" and the agent asked the owner to confirm the Enter)
    const role = n.getAttribute("role") || (n.tagName === "INPUT" && (n.type === "search" || n.getAttribute("enterkeyhint") === "search") ? "searchbox" : n.tagName.toLowerCase());
    const item = { role: interactive ? role : "text", text: text.slice(0, 80),
      x: r.left, y: r.top, w: r.width, h: r.height };
    if (parts && parts.length > 1) item.label = parts[0].slice(0, 80);
    const pressed = n.getAttribute("aria-pressed") || n.getAttribute("aria-checked");
    if (pressed) item.on = pressed === "true";
    // For the phone-use agent (shell/agentuse.mjs): where typing goes, and fields it must never type into.
    if (doc.activeElement === n) item.focused = true;
    if (isSecretField(n)) item.password = true;
    items.push(item);
  }
  return items;
}
