// The eye on a password or PIN field (board task #66): one component for every secret field the phone's own UI draws
// (onboarding, Wi-Fi, accounts, agent sign-ins, SIM PIN). Passcode pads (passcode.js) draw dots and are not inputs.
//
// The eye never takes focus, so the field keeps its caret and the on-screen keyboard stays up: pointerdown and
// mousedown are cancelled. WebKitGTK then sends no click for a touch (theme/textsel.js has the same case), so the eye
// acts on pointerup (a tap that moved under 24 px) and on click (a mouse or a keyboard), with one 400 ms dedupe so a
// browser that sends both toggles once. Before 8.3 the onboarding eye listened for click only and did nothing on the
// phone (owner, 2026-12-05).
//
// Shown, the field is type=text with autocomplete off, so phone-osk treats it as sensitive (no learning, prediction
// or autocorrect: keyboard/osk/typist.py); data-phone-secret keeps it out of an agent's screen read (theme/ui-walk.js)
// and out of the Copy and Cut menu (theme/textsel.js).
//
// Look: .pw-field / .pw-eye in passcode.css (linked by index.html, lock.html and confirm.html); the glyph is the
// keys/eye.png and keys/eye-off.png masks (keys/make-eye.py).

const MOVE_PX = 24, DEDUPE_MS = 400;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// Mark a field secret and the way phone-osk and the agents should see it, shown or hidden.
export function markSecret(input) {
  input.setAttribute("data-phone-secret", "1");
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("autocorrect", "off");
  input.setAttribute("spellcheck", "false");
  if (!input.getAttribute("autocomplete")) input.setAttribute("autocomplete", "off");
  return input;
}

// Show or hide one field's text, keeping its focus, caret and selection (a type change can reset both).
export function setShown(input, show) {
  const want = show ? "text" : "password";
  if (input.type === want) return;
  const doc = input.ownerDocument;
  const focused = !!doc && doc.activeElement === input;
  let s = null, e = null;
  try { s = input.selectionStart; e = input.selectionEnd; } catch { /* a type without a caret */ }
  if (show) {
    input.dataset.pwAutocomplete = input.getAttribute("autocomplete") || "";
    input.setAttribute("autocomplete", "off");                      // "new-password" on a text field is not sensitive
  } else if (input.dataset.pwAutocomplete != null) {
    if (input.dataset.pwAutocomplete) input.setAttribute("autocomplete", input.dataset.pwAutocomplete);
    delete input.dataset.pwAutocomplete;
  }
  input.type = want;
  if (focused && doc.activeElement !== input) { try { input.focus({ preventScroll: true }); } catch { input.focus(); } }
  if (s != null) { try { input.setSelectionRange(s, e == null ? s : e); } catch { /* ignore */ } }
}

// The eye's tap handling and label, for anything that can be shown or hidden: an input (wireEye below) or the passcode
// pad's dots (passcode.js). opts: shown() -> bool, apply(show), disabled() -> bool, what, now, onChange(show).
// Returns { toggle, set, shown, paint }.
export function wireToggle(eye, opts) {
  const what = opts.what || "password";
  const clock = opts.now || now;
  let down = null, ran = -Infinity;
  const shown = () => !!opts.shown();
  const paint = () => {
    const on = shown();
    eye.setAttribute("aria-pressed", String(on));
    eye.setAttribute("aria-label", (on ? "Hide " : "Show ") + what);
  };
  const set = (show) => { opts.apply(!!show); paint(); if (opts.onChange) opts.onChange(!!show); };
  const toggle = () => {
    const t = clock();
    if (t - ran < DEDUPE_MS) return;
    ran = t;
    if (opts.disabled && opts.disabled()) return;
    set(!shown());
  };
  eye.addEventListener("pointerdown", (e) => { e.preventDefault(); down = { id: e.pointerId, x: e.clientX, y: e.clientY }; }, { passive: false });
  eye.addEventListener("pointerup", (e) => {
    if (!down || e.pointerId !== down.id) return;
    const d = down; down = null;
    e.preventDefault();
    if (Math.hypot((e.clientX || 0) - (d.x || 0), (e.clientY || 0) - (d.y || 0)) < MOVE_PX) toggle();
  });
  eye.addEventListener("pointercancel", () => { down = null; });
  eye.addEventListener("mousedown", (e) => e.preventDefault());
  eye.addEventListener("click", (e) => { e.preventDefault(); toggle(); });
  paint();
  return { toggle, set, shown, paint };
}

// Wire a button as the eye of one or more fields: tapping it shows or hides them all. Returns { toggle, set, shown }.
export function wireEye(eye, inputs, opts = {}) {
  const fields = Array.isArray(inputs) ? inputs : [inputs];
  const { toggle, set, shown } = wireToggle(eye, { ...opts, shown: () => fields[0].type !== "password",
    apply: (show) => { for (const f of fields) setShown(f, show); }, disabled: () => fields.some((f) => f.disabled) });
  return { toggle, set, shown };
}

// Put the eye on a field: returns the box to place where the field would go (the field moves inside it).
// opts: className (extra classes on the box), what ("password", "PIN"...), onChange(shown).
export function secretBox(input, opts = {}) {
  const doc = input.ownerDocument;
  markSecret(input);
  input.classList.add("pw-input");
  const box = doc.createElement("div");
  box.className = "pw-field" + (opts.className ? " " + opts.className : "");
  const eye = doc.createElement("button");
  eye.type = "button";
  eye.className = "pw-eye";
  eye.append(doc.createElement("i"));
  if (input.parentNode) input.parentNode.replaceChild(box, input);
  box.append(input, eye);
  const ctl = wireEye(eye, input, opts);
  return { box, eye, input, ...ctl };
}
