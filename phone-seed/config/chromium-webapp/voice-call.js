// Google Voice call bridge (docs/CALLS.md): reports the page's call state to the phone's call framework
// (shell/calls.mjs) and runs Answer, Decline, End, Mute, Hold, the keypad and Dial on Voice's own buttons, the way a
// CallKit app reports its calls. Runs on https://voice.google.com/* only, top frame, isolated world.
//
// What it reads: only Voice's call controls (buttons found by their accessible names) and the short text of the panel
// that holds them (the caller's name or number, the call timer). It never reads messages, the contact list or
// history. Google's markup is not documented and changes, so everything is found by label, nothing by class name;
// when nothing matches the bridge reports "no call" and the framework falls back to the notification rule.

(() => {
  if (window.top !== window || window.__phoneVoiceCall) return;
  window.__phoneVoiceCall = true;

  // Button names, lowercase, as Voice's accessible labels (aria-label, title or visible text) say them.
  const RE = {
    answer: /^(answer|accept)( (the )?(call|incoming call))?$/,
    decline: /^(decline|reject|ignore)( (the )?(call|incoming call))?$/,
    end: /^(end( the)? call|end|hang ?up|hang up call|leave call)$/,
    mute: /^(mute|unmute|turn (on|off) (the )?(microphone|mic))( (microphone|mic|call|audio))?$/,
    hold: /^(hold|resume|unhold|put (call )?on hold|take (call )?off hold|resume call|hold call)$/,
    keypad: /^((open|show|hide|close) )?(the )?(dial ?pad|keypad)$/,
    call: /^(call|start call|place call|make call)$/,
  };
  const TIMER = /^\d{1,2}:\d{2}(:\d{2})?$/;
  const PHONE = /^\+?[\d\s().-]{7,20}$/;
  const GENERIC = /^(incoming( voice| video)? call|calling\.*|ringing\.*|connecting\.*|on hold|google voice|voice|call|via .*|from .*|mobile|home|work|unknown|private|\d+ ?(s|sec|min))$/i;

  const label = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  const shown = (el) => { if (!el.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
  function buttons() {
    const out = {};
    for (const el of document.querySelectorAll("button, [role=button]")) {
      if (el.disabled || !shown(el)) continue;
      const l = label(el);
      if (!l || l.length > 40) continue;
      for (const [k, re] of Object.entries(RE)) if (!out[k] && re.test(l)) out[k] = el;
    }
    return out;
  }
  // The call panel: the nearest ancestor of the call buttons that holds two short lines of its own text besides the
  // buttons (caller, number, timer). Past 600 characters it is no longer the call panel, so nothing is read.
  function panelOf(b) {
    const own = new Set(Object.values(b).map((x) => label(x)));
    let el = (b.answer || b.end || b.decline || {}).parentElement;
    for (let i = 0; el && i < 8; i++, el = el.parentElement) {
      const text = el.innerText || "";
      if (text.length > 600) return null;
      const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && l.length <= 48 && !own.has(l.toLowerCase()));
      if (lines.length >= 2) return el;
    }
    return null;
  }
  function caller(panel, b) {
    if (!panel) return { name: "", number: "", timer: false };
    const own = new Set(Object.values(b).map((x) => label(x)));
    let name = "", number = "", timer = false;
    for (const raw of panel.innerText.split("\n")) {
      const l = raw.trim();
      if (!l || l.length > 48 || own.has(l.toLowerCase())) continue;
      if (TIMER.test(l)) { timer = true; continue; }
      if (!number && PHONE.test(l) && l.replace(/\D/g, "").length >= 7) { number = l; continue; }
      if (!name && !GENERIC.test(l) && /[a-z]/i.test(l) && l.split(" ").length <= 5) name = l;
    }
    return { name, number, timer };
  }

  let outgoing = false, last = "", lastSent = 0;
  function read() {
    const b = buttons();
    let state = "none";
    if (b.answer || (b.decline && !b.end)) state = "ringing";
    else if (b.end) state = "active";
    const c = state === "none" ? { name: "", number: "", timer: false } : caller(panelOf(b), b);
    if (state === "active" && outgoing && !c.timer) state = "dialing";
    if (state === "none") outgoing = false;
    const muted = b.mute ? /^unmute|turn on/.test(label(b.mute)) || b.mute.getAttribute("aria-pressed") === "true" : false;
    const held = b.hold ? /^(resume|unhold|take)/.test(label(b.hold)) : false;
    return {
      state, direction: state === "none" ? "" : state === "ringing" ? "in" : outgoing ? "out" : "",
      name: c.name, number: c.number, muted, held,
      caps: { answer: !!b.answer, decline: !!b.decline, hangup: !!b.end, mute: !!b.mute, hold: !!b.hold, dtmf: !!b.keypad || !!dialKey("1") },
      signedIn: !/accounts\.google\.com|workspace\.google\.com/.test(location.host) && !!document.querySelector("[aria-label], [role=main]"),
    };
  }
  function report(force) {
    const s = read();
    const sig = JSON.stringify(s);
    if (!force && sig === last && Date.now() - lastSent < 60000) return;
    last = sig; lastSent = Date.now();
    try { chrome.runtime.sendMessage({ voiceCall: s }).catch(() => {}); } catch { /* the extension reloaded */ }
  }

  let pending = 0;
  const soon = () => { if (!pending) pending = setTimeout(() => { pending = 0; report(false); }, 250); };
  new MutationObserver(soon).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-label", "aria-pressed", "disabled", "hidden", "style", "class"] });
  setInterval(() => report(false), 15000);       // a heartbeat: the framework knows the bridge is alive
  report(true);

  // The keypad's button for one key: its visible text starts with the key ("2 ABC").
  function dialKey(k) {
    for (const el of document.querySelectorAll("button, [role=button]")) {
      if (!shown(el)) continue;
      const t = (el.innerText || "").trim();
      if (t === k || t.startsWith(k + "\n") || label(el) === k) return el;
    }
    return null;
  }
  const press = (el) => { if (!el) return false; el.click(); return true; };
  async function dtmf(digits) {
    let b = buttons();
    if (!dialKey("1") && b.keypad) { press(b.keypad); await new Promise((r) => setTimeout(r, 300)); }
    let n = 0;
    for (const k of String(digits || "")) {
      if (!/^[0-9*#]$/.test(k)) continue;
      if (press(dialKey(k))) n++;
      await new Promise((r) => setTimeout(r, 120));
    }
    return n > 0;
  }

  // Dial: Voice's own link for a new call fills the number (?a=nc,<number>); the page's Call button then starts it.
  // The link carries phone_dial=<ms> from the phone (shell/calls.mjs or this script), and only a link younger than
  // 20 s presses Call, so a reload or a saved link never calls by itself.
  async function dial(number) {
    const n = String(number || "").replace(/[^\d+*#]/g, "");
    if (!n) return false;
    const acct = (location.pathname.match(/^\/u\/\d+\//) || ["/u/0/"])[0];       // the signed-in account the page uses
    location.href = `${location.origin}${acct}calls?a=nc,${encodeURIComponent(n)}&phone_dial=${Date.now()}`;
    return true;
  }
  (async () => {
    const t = Number(new URLSearchParams(location.search).get("phone_dial") || 0);
    if (!t || Date.now() - t > 20000) return;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const b = buttons();
      if (b.end) { outgoing = true; report(true); return; }     // the link started the call itself
      if (b.call) { outgoing = true; press(b.call); setTimeout(() => report(true), 500); return; }
    }
    try { chrome.runtime.sendMessage({ voiceCall: { ...read(), error: "dial: no Call button" } }).catch(() => {}); } catch { /* gone */ }
  })();

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (!m || !m.voiceAction) return;
    const { action, arg } = m.voiceAction;
    (async () => {
      const b = buttons();
      let ok = false;
      if (action === "answer") ok = press(b.answer);
      else if (action === "decline") ok = press(b.decline) || press(!b.answer ? b.end : null);
      else if (action === "hangup") ok = press(b.end) || press(b.decline);
      else if (action === "mute") { const now = read().muted; ok = now === !!arg ? true : press(b.mute); }
      else if (action === "hold") { const now = read().held; ok = now === !!arg ? true : press(b.hold); }
      else if (action === "dtmf") ok = await dtmf(arg);
      else if (action === "dial") ok = await dial(arg);
      setTimeout(() => report(true), 400);
      reply({ ok });
    })();
    return true;
  });
})();
