// Passcode entry: the keypad (digits) and the letter keyboard (alphanumeric), shared by the lock screen (lock.js)
// and Settings > Security (settings.js). docs/SECURITY.md "Passcode" (2026-11-04, task #45).
//
// What it never does: keep the passcode anywhere but this closure, log it, or let the on-screen keyboard (phone-osk)
// see it. It is in the DOM only while the owner has tapped the eye (board #66, pwfield.js): the dots then show the
// characters, marked data-phone-secret so no agent's screen read takes them, and they go back to dots as soon as the
// entry empties (a submit, a wrong code, clear, destroy). reveal:false leaves the eye out. The OSK cannot draw over the session lock anyway, and it learns words: a passcode
// typed into it could come back as a suggestion. So the letter keyboard is drawn here, with no key previews (a
// preview bubble shows each character to anyone looking over a shoulder).
//
// passcodeEntry({kind:"digits"|"text", len, title, sub, look:"lock"|"settings", left:{label, fn}, onCancel,
//   onSubmit(code) -> true | string (an error: shake, clear) | {error, wait}, haptic(pattern), submitLabel})
// returns {el, set(title, sub), lockout(sec, note), clear(), destroy(), focus()}.
// Art: keys/*.png (keys/make-keys.py), used as CSS masks; no SVG here.
import { wireToggle } from "./pwfield.js";

const mk = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const LETTERS = { 2: "ABC", 3: "DEF", 4: "GHI", 5: "JKL", 6: "MNO", 7: "PQRS", 8: "TUV", 9: "WXYZ" };
const ROWS = {
  abc: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  num: ["1234567890", "-/:;()$&@\"", ".,?!'"],
  sym: ["[]{}#%^*+=", "_\\|~<>`", ".,?!'"],
};

// The glow fades when the finger lifts. The lift is taken from the document too (WebKitGTK on the phone did not
// always send pointerup to a key whose pointerdown was cancelled, which left keys lit), and a key held longer than
// 1.5 s with no event lets go by itself.
const release = (btn) => { if (btn.classList.contains("down")) { btn.classList.remove("down"); btn.classList.add("up"); } clearTimeout(btn._rel); };
const held = new Map();     // pointerId -> key
const liftAll = (e) => {
  const k = held.get(e.pointerId);
  if (k) { held.delete(e.pointerId); release(k); }
};
if (typeof document !== "undefined") for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, liftAll, true);
// One touch is one press. On the phone a single tap once gave two dots (ui's step 12 lock cycle, 2026-11-08: the first
// tap after a wake from a dark lock). It did not happen in the harness, so the double came from the input path: a
// mouse-type pointerdown emulated from the touch, or a bounce from the touch device. Dropped: a second pointerdown on
// the same key within 80 ms (no finger taps a key twice that fast), and a mouse-type pointerdown on any key within
// 800 ms of a touch one (a ghost of that touch). A wrong digit costs a passcode attempt.
let lastTouchAt = -1e9;
function ghost(btn, e) {
  const now = performance.now();
  if (e.pointerType === "mouse" && now - lastTouchAt < 800) return true;
  if (now - (btn._downAt || -1e9) < 80) return true;
  btn._downAt = now;
  if (e.pointerType === "touch" || e.pointerType === "pen") lastTouchAt = now;
  return false;
}
function press(btn, fn) {
  // Input on touch down (as a hardware keypad: no wait for the finger to lift); the glow comes up at once and
  // fades after the lift. A second finger on another key is its own press.
  btn.addEventListener("pointerdown", (e) => {
    if (btn.disabled) return;
    e.preventDefault();
    if (ghost(btn, e)) return;
    const prev = held.get(e.pointerId);
    if (prev && prev !== btn) release(prev);
    held.set(e.pointerId, btn);
    btn.classList.remove("up");
    btn.classList.add("down");
    clearTimeout(btn._rel);
    btn._rel = setTimeout(() => { held.delete(e.pointerId); release(btn); }, 1500);
    fn(e);
  });
  btn.addEventListener("pointerup", () => release(btn));
  btn.addEventListener("pointercancel", () => release(btn));
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
}

// Entries that were made and not destroyed yet. A page that drops one by re-rendering (or a scrim tap) without
// destroy() left its keydown listener and its typed digits behind (#131): each new entry ends the ones no longer on
// screen, and a detached entry ends itself at its next key.
const live = new Set();
export function passcodeEntry(o) {
  for (const x of [...live]) if (!x.el.isConnected) x.destroy();
  const kind = o.kind === "text" ? "text" : "digits";
  const len = kind === "digits" ? Math.max(4, Math.min(6, o.len || 6)) : 0;
  const haptic = o.haptic || (() => {});
  const root = mk("div", "pc pc-" + kind + " pc-" + (o.look || "lock"));
  root.setAttribute("role", "group");
  const head = mk("div", "pc-head");
  const glyph = mk("i", "pc-glyph");
  const title = mk("div", "pc-title", o.title || "");
  const sub = mk("div", "pc-sub", o.sub || "");
  sub.setAttribute("aria-live", "polite");
  const bar = mk("div", "pc-bar");
  const barFill = mk("i");
  bar.append(barFill);
  head.append(glyph, title, sub, bar);
  const dots = mk("div", "pc-dots");
  dots.setAttribute("aria-hidden", "true");
  dots.setAttribute("data-phone-secret", "1");
  // the eye (#66): to the right of the dots, with a spacer as wide on the left so the dots stay centred
  const row = mk("div", "pc-dotrow");
  let shown = false, eyeCtl = null;
  if (o.reveal !== false) {
    const eye = mk("button", "pw-eye pc-eye");
    eye.type = "button";
    eye.append(mk("i"));
    row.append(mk("span", "pc-eye-pad"), dots, eye);
    eyeCtl = wireToggle(eye, { what: "passcode", shown: () => shown, disabled: () => !code && !shown,
      apply: (s) => { shown = s; dots.classList.toggle("shown", s); drawDots(-1); } });
  } else row.append(dots);
  root.append(head, row);
  let code = "", busy = false, cd = 0, locked = false, dead = false;
  const hideCode = () => { if (shown) { shown = false; dots.classList.remove("shown"); if (eyeCtl) eyeCtl.paint(); } };

  // ---- dots: one per digit (digits), or a field of bullets that grows (text); with the eye on, the characters ----
  const drawDots = (popAt) => {
    if (!code) hideCode();                    // an empty entry starts hidden again: the next code is never shown unasked
    const face = (d, i) => {
      const ch = shown && i < code.length ? (code[i] === " " ? "␣" : code[i]) : "";
      d.classList.toggle("ch", !!ch);
      if (d.textContent !== ch) d.textContent = ch;
    };
    if (kind === "digits") {
      if (dots.children.length !== len) { dots.textContent = ""; for (let i = 0; i < len; i++) dots.append(mk("i")); }
      [...dots.children].forEach((d, i) => {
        d.classList.toggle("on", i < code.length);
        face(d, i);
        if (i === popAt) { d.classList.remove("pop"); void d.offsetWidth; d.classList.add("pop"); }
      });
      return;
    }
    while (dots.children.length > code.length) dots.lastChild.remove();
    while (dots.children.length < code.length) { const d = mk("i", "on"); dots.append(d); if (dots.children.length - 1 === popAt) d.classList.add("pop"); }
    [...dots.children].forEach(face);
    dots.classList.toggle("empty", code.length === 0);
    if (enterKey) enterKey.disabled = code.length < 4 || busy || locked;
  };
  const set = (t, s) => { if (t != null) title.textContent = t; if (s != null) sub.textContent = s; };
  const shake = () => {
    dots.classList.remove("shake");
    void dots.offsetWidth;
    dots.classList.add("shake");
  };
  const fail = (msg) => {
    sub.textContent = typeof msg === "string" ? msg : "";
    code = "";
    shake();
    haptic("error");
    setTimeout(() => { if (!dead) drawDots(-1); }, 120);   // the dots empty while they shake, not before
    updateRight();
  };
  const submit = async () => {
    if (busy || locked || !code) return;
    busy = true;
    root.classList.add("busy");
    const c = code;
    let r;
    try { r = await o.onSubmit(c); } catch (e) { r = "Something went wrong"; }
    busy = false;
    root.classList.remove("busy");
    if (dead) return;
    if (r === true) { code = ""; drawDots(-1); updateRight(); return; }
    if (r && typeof r === "object") { fail(r.error || ""); if (r.wait > 0) lockout(r.wait, r.error); return; }
    fail(r);
  };
  const add = (ch) => {
    if (busy || locked) return;
    const max = kind === "digits" ? len : 64;
    if (code.length >= max) return;
    code += ch;
    haptic("tick");
    if (dots.classList.contains("shake")) dots.classList.remove("shake");
    drawDots(code.length - 1);
    updateRight();
    // let the last dot fill first; a delete in those 90 ms cancels it (a short code would cost a try)
    if (kind === "digits" && code.length === len) setTimeout(() => { if (code.length === len) submit(); }, 90);
  };
  const del = () => {
    if (busy || locked || !code) return;
    code = code.slice(0, -1);
    haptic("tick");
    drawDots(-1);
    updateRight();
  };

  // ---- keypad ----
  let rightKey = null, enterKey = null;
  const updateRight = () => {
    if (!rightKey) return;
    const delMode = code.length > 0 || !o.onCancel;
    rightKey.classList.toggle("pc-del", delMode);
    rightKey.textContent = delMode ? "" : (o.cancelLabel || "Cancel");
    rightKey.setAttribute("aria-label", delMode ? "Delete" : (o.cancelLabel || "Cancel"));
  };
  if (kind === "digits") {
    const pad = mk("div", "pc-pad");
    const digit = (dgt) => {
      const b = mk("button", "pc-key");
      b.type = "button";
      b.setAttribute("aria-label", dgt);
      b.append(mk("span", "pc-n", dgt), mk("span", "pc-l", LETTERS[dgt] || ""));
      press(b, () => add(dgt));
      pad.append(b);
    };
    for (const dgt of "123456789") digit(dgt);
    const left = mk("button", "pc-key pc-txt", o.left ? o.left.label : "");
    left.type = "button";
    if (o.left) press(left, () => { haptic("tick"); o.left.fn(); });
    else left.classList.add("pc-none");
    pad.append(left);
    digit("0");
    rightKey = mk("button", "pc-key pc-txt");
    rightKey.type = "button";
    press(rightKey, () => { if (code.length || !o.onCancel) del(); else { haptic("tick"); o.onCancel(); } });
    pad.append(rightKey);
    root.append(pad);
  } else {
    // ---- letter keyboard: three layers (letters with shift, numbers, symbols), no previews ----
    const kb = mk("div", "pc-kb");
    let layer = "abc", caps = false, capsLock = false, lastShift = 0;
    const draw = () => {
      kb.textContent = "";
      const rows = ROWS[layer];
      rows.forEach((row, ri) => {
        const r = mk("div", "pc-row" + (ri === 1 && layer === "abc" ? " pc-row-in" : ""));
        if (ri === 2) {
          const k = mk("button", "pc-k pc-mod " + (layer === "abc" ? (caps ? "pc-shift-on" : "pc-shift") : ""), layer === "abc" ? "" : layer === "num" ? "#+=" : "123");
          k.type = "button";
          k.setAttribute("aria-label", layer === "abc" ? "Shift" : layer === "num" ? "Symbols" : "Numbers");
          press(k, () => {
            haptic("tick");
            if (layer === "abc") {
              const n = performance.now();
              if (caps && n - lastShift < 350) capsLock = true; else { caps = !caps; capsLock = false; }
              lastShift = n;
            } else layer = layer === "num" ? "sym" : "num";
            draw();
          });
          r.append(k);
        }
        for (const ch of row) {
          const out = layer === "abc" && caps ? ch.toUpperCase() : ch;
          const k = mk("button", "pc-k", out);
          k.type = "button";
          press(k, () => { add(out); if (caps && !capsLock && layer === "abc") { caps = false; draw(); } });
          r.append(k);
        }
        if (ri === 2) {
          const k = mk("button", "pc-k pc-mod pc-del");
          k.type = "button";
          k.setAttribute("aria-label", "Delete");
          let rep = 0;
          press(k, () => {
            del();
            clearInterval(rep);
            const t0 = performance.now();
            rep = setInterval(() => { if (!k.classList.contains("down")) { clearInterval(rep); return; } if (performance.now() - t0 > 450) del(); }, 90);
          });
          r.append(k);
        }
        kb.append(r);
      });
      const r = mk("div", "pc-row pc-row-b");
      const mode = mk("button", "pc-k pc-mod pc-wide", layer === "abc" ? "123" : "ABC");
      mode.type = "button";
      press(mode, () => { haptic("tick"); layer = layer === "abc" ? "num" : "abc"; draw(); });
      const left = o.left ? mk("button", "pc-k pc-mod pc-wide pc-small", o.left.label) : null;
      if (left) { left.type = "button"; press(left, () => { haptic("tick"); o.left.fn(); }); }
      const space = mk("button", "pc-k pc-space", "space");
      space.type = "button";
      press(space, () => add(" "));
      enterKey = mk("button", "pc-k pc-mod pc-wide pc-enter");
      enterKey.type = "button";
      enterKey.setAttribute("aria-label", o.submitLabel || "Done");
      press(enterKey, () => { haptic("tick"); submit(); });
      r.append(mode);
      if (left) r.append(left);
      r.append(space, enterKey);
      kb.append(r);
      if (o.onCancel) {
        const c = mk("button", "pc-cancel", o.cancelLabel || "Cancel");
        c.type = "button";
        press(c, () => { haptic("tick"); o.onCancel(); });
        kb.prepend(c);
      }
      drawDots(-1);
    };
    draw();
    root.append(kb);
    // A hardware keyboard (USB or Bluetooth): typed characters go in the same way, Enter submits. Only while this
    // entry is on screen; the listener is removed in destroy().
    root._keys = (e) => {
      if (!root.isConnected) { api.destroy(); return; }
      if (!root.getClientRects().length || e.ctrlKey || e.altKey || e.metaKey) return;   // hidden (a sheet's scrim): not typed into
      if (e.key === "Enter") { e.preventDefault(); if (code.length >= 4) submit(); return; }   // as the Enter key's 4-character minimum
      if (e.key === "Backspace") { e.preventDefault(); del(); return; }
      if (e.key.length === 1 && e.key >= " " && e.key <= "~") { e.preventDefault(); add(e.key); }
    };
    document.addEventListener("keydown", root._keys);
  }
  if (kind === "digits") {
    root._keys = (e) => {
      if (!root.isConnected) { api.destroy(); return; }
      if (!root.getClientRects().length || e.ctrlKey || e.altKey || e.metaKey) return;   // hidden (a sheet's scrim): not typed into
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); add(e.key); }
      else if (e.key === "Backspace") { e.preventDefault(); del(); }
    };
    document.addEventListener("keydown", root._keys);
  }
  drawDots(-1);
  updateRight();

  // ---- the wait after too many wrong passcodes: keys off, a live countdown and a bar that runs down ----
  function lockout(sec, note) {
    clearInterval(cd);
    if (!(sec > 0)) return;
    locked = true;
    root.classList.add("locked");
    const end = performance.now() + sec * 1000, total = sec * 1000;
    const fmt = (s) => (s >= 60 ? Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") : s + " s");
    const tick = () => {
      const left = Math.max(0, end - performance.now());
      if (left <= 0) {
        clearInterval(cd);
        locked = false;
        root.classList.remove("locked");
        sub.textContent = "";
        barFill.style.transform = "";
        if (enterKey) enterKey.disabled = code.length < 4;
        return;
      }
      sub.textContent = (note ? note + ". " : "") + "Try again in " + fmt(Math.ceil(left / 1000));
      barFill.style.transform = "scaleX(" + (left / total).toFixed(4) + ")";
    };
    tick();
    cd = setInterval(tick, 250);
  }
  const api = {
    el: root,
    set,
    lockout,
    clear() { code = ""; drawDots(-1); updateRight(); },
    unlocked() { root.classList.add("open"); },
    destroy() {
      dead = true;
      clearInterval(cd);
      code = "";
      for (const d of dots.children) d.textContent = "";   // a shown code leaves the DOM with the entry
      hideCode();
      if (root._keys) document.removeEventListener("keydown", root._keys);
      root._keys = null;
      live.delete(api);
    },
  };
  live.add(api);
  return api;
}

// How guessable a new passcode is, in words for Settings. {level: "weak"|"ok"|"good", note}. Never sent anywhere.
export function passcodeStrength(code, kind) {
  if (kind === "digits") {
    const n = code.length;
    const same = /^(\d)\1+$/.test(code);
    const run = "01234567890".includes(code) || "09876543210".includes(code);
    const pairs = n % 2 === 0 && code === code.slice(0, 2).repeat(n / 2);
    const year = n === 4 && /^(19|20)\d\d$/.test(code);
    const common = ["1234", "0000", "1111", "1212", "7777", "1004", "2000", "4444", "2222", "6969", "123456", "654321",
      "111111", "000000", "123123", "112233", "121212", "696969", "159753", "789456", "147258", "666666", "520520"].includes(code);
    if (same || run || pairs || common) return { level: "weak", note: "This passcode is one of the first that anyone tries." };
    if (year) return { level: "weak", note: "Years are among the first guesses." };
    return n >= 6 ? { level: "good", note: "6 digits: a million combinations, and waits grow after 4 wrong tries." }
      : { level: "ok", note: "4 digits: 10,000 combinations. 6 digits are much harder to guess." };
  }
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(code)).length;
  const lower = code.toLowerCase();
  if (["password", "passw0rd", "qwerty", "letmein", "iloveyou", "abcd", "abc123", "admin", "welcome"].some((w) => lower.includes(w)) || /^(.)\1+$/.test(code))
    return { level: "weak", note: "This one is on every list of common passwords." };
  if (code.length >= 10 && classes >= 2) return { level: "good", note: "Long and mixed: the strongest choice here." };
  if (code.length >= 8) return { level: "ok", note: "Good. Longer, or with a symbol, is stronger still." };
  return { level: "ok", note: "Short. 8 or more characters hold up much better." };
}
