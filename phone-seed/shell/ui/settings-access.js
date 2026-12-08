// Settings > Accessibility (ui lane, board #74, issue #684, parity B24). One place for what makes the phone easier to
// see and use, as iOS and Android have: Bold text, Text and display size, Increase contrast, Reduce transparency (Vision),
// Reduce motion (Motion), Haptics (Touch), Speak Screen and Screen reader (Spoken content). The switches are fields of /api/appearance
// (boldText, contrast, reduceTransparency, reduceMotion, speakScreen, screenReader; the appearance event repaints every shell page, and apps read them when they open
// through theme/app-kit.js). Called once by settings.js with its builders.

export function accessibilityPage(h) {
  const { makePage, group, cards, row, toggle, el, api, toast, haptic, sums, open, segmented } = h;
  const p = makePage("accessibility", "Accessibility", load);
  group("accessVision", "Vision", p.body);
  group("accessDisplay", "Display", p.body);
  group("accessMotion", "Motion", p.body);
  group("accessTouch", "Touch", p.body);
  group("accessSpeech", "Spoken content", p.body);

  const CHEV = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
  function nav(label, sub, value, target) {
    const r = el("button", "st-row st-nav-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", label));
    if (sub) g.append(el("span", "dim", sub));
    const v = el("span", "mono-v", value || "");
    const c = el("span", "st-chev");
    c.innerHTML = CHEV;
    r.append(g, v, c);
    r.onclick = () => { haptic("tick"); if (open) open(target); };
    return r;
  }
  const TEXT = { 0.9: "Smaller", 1: "Default", 1.15: "Larger", 1.3: "Largest" };
  const on = (a) => [a.boldText && "Bold text", a.contrast && "Contrast", a.reduceTransparency && "Solid", a.reduceMotion && "Less motion"].filter(Boolean);
  function summary(a) { if (sums.accessibility) { const l = on(a); sums.accessibility.textContent = l.length ? l.slice(0, 2).join(", ") + (l.length > 2 ? " +" + (l.length - 2) : "") : ""; } }

  // one switch: sends {key: value}; the server's answer (or a failure) sets the page again
  function sw(a, key, label, sub, after) {
    const t = toggle(a[key] === true, async (v) => {          // toggle() plays the click
      if (key === "reduceMotion" && window.setReduceMotion) { window.setReduceMotion(v); a[key] = v; summary(a); return; }
      let r = null;
      try { r = await api("/api/appearance", { [key]: v }); } catch { r = null; }
      if (!r || r.ok === false) { toast("Couldn't change it"); load(); return; }
      Object.assign(a, r);
      summary(a);
      if (after) after(r);
    });
    return row(label, t, sub);
  }

  // Screen reader (#200, ui/reader.js): it changes what a touch does, so turning it on asks first and says how to use
  // it and how to get out (TalkBack's dialog). Off needs no question. The shell pages reload with it (ui/sr-boot.js).
  function readerRow(a) {
    const send = async (v) => {
      let r = null;
      try { r = await api("/api/appearance", { screenReader: v }); } catch { r = null; }
      if (!r || r.ok === false) { toast("Couldn't change it"); load(); return; }
      Object.assign(a, r);
    };
    const t = toggle(a.screenReader === true, (v) => {
      if (!v) { api("/api/a11y/say", { text: "Screen reader off" }).catch(() => {}); send(false); return; }
      const wrap = document.getElementById("confirm"), sheet = document.getElementById("confirm-sheet");
      if (!wrap || !sheet) { send(true); return; }
      sheet.textContent = "";
      sheet.append(el("div", "c-title", "Turn on Screen reader?"),
        el("div", "c-text", "Touch something to hear it. Double-tap anywhere to open or press it. Drag with two fingers to scroll."),
        el("div", "c-text", "To turn it off, double-tap this switch again, or hold both volume keys for 3 seconds."));
      const go = el("button", "st-btn big", "Turn on");
      const no = el("button", "st-btn big", "Cancel");
      let done = false;
      go.onclick = () => { done = true; haptic("click"); wrap.hidden = true; send(true); };
      no.onclick = () => { wrap.hidden = true; };
      sheet.append(go, no);
      wrap.hidden = false;
      const mo = new MutationObserver(() => { if (wrap.hidden) { mo.disconnect(); if (!done) load(); } });
      mo.observe(wrap, { attributes: true, attributeFilter: ["hidden"] });
    });
    return row("Screen reader", t, "Hear what you touch; double-tap to open it");
  }

  async function load() {
    let a;
    try { a = await api("/api/appearance"); } catch { a = null; }
    for (const k of ["accessVision", "accessMotion", "accessTouch", "accessSpeech"])   /* accessDisplay is filled by loadFilters */ cards[k].textContent = "";
    if (!a || a.ok === false) { cards.accessVision.append(row("Settings unavailable")); return; }
    summary(a);
    cards.accessVision.append(
      sw(a, "boldText", "Bold text", "Heavier letters on every screen"),
      nav("Text and display size", "", TEXT[a.text] || "", "textsize"),
      sw(a, "contrast", "Increase contrast", "Dimmed text and lines drawn closer to the text colour"),
      sw(a, "reduceTransparency", "Reduce transparency", "Solid panels and cards instead of Liquid Glass"),
    );
    const rm = typeof a.reduceMotion === "boolean" ? a.reduceMotion : (() => { try { return localStorage.getItem("reduceMotion") === "1"; } catch { return false; } })();
    cards.accessMotion.append(sw({ ...a, reduceMotion: rm }, "reduceMotion", "Reduce motion", "Fades in place of zooms and slides; drags still follow your finger"));
    cards.accessTouch.append(nav("Haptics", "Vibration strength and where it is felt", "", "haptics"));
    // Speak Screen (#193, shell/speakscreen.mjs): the two-finger pull reads the screen instead of opening the whole
    // control center; its controller (ui/speakscreen.js) has pause, skip and speed
    cards.accessSpeech.append(sw(a, "speakScreen", "Speak Screen", "Swipe down with two fingers from the top to hear what is on screen"));
    cards.accessSpeech.append(readerRow(a));
    loadFilters();
  }

  // Display filters (shell/displayfilter.mjs, board #192): one screen shader for the whole phone. Colour correction and
  // Grayscale are the same setting (mode), so turning one on turns the other off; Invert goes on top of either.
  const TYPES = [["deutan", "Green weak"], ["protan", "Red weak"], ["tritan", "Blue weak"]];
  const TYPE_SUB = { deutan: "For red-green, green weak (deuteranomaly)", protan: "For red-green, red weak (protanomaly)", tritan: "For blue-yellow (tritanomaly)" };
  let lastType = "deutan";
  // the picker when settings.js does not hand its segmented() over (an older settings.js): same markup and classes
  function typePicker(options, current, onPick) {
    const seg = el("div", "seg");
    seg.setAttribute("role", "radiogroup");
    const pick = (b) => seg.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); });
    for (const [val, label] of options) {
      const b = el("button", "", label);
      b.setAttribute("role", "radio");
      b.onclick = async () => {
        const before = seg.querySelector("button.on");
        if (before === b) return;
        haptic("tick");
        pick(b);
        const r = await onPick(val);
        if (r && r.ok === false && seg.querySelector("button.on") === b) { pick(before); haptic("error"); toast(r.error || "Couldn't change it"); }
      };
      seg.append(b);
      if (String(val) === String(current)) pick(b);
    }
    return seg;
  }
  async function loadFilters(given) {
    const card = cards.accessDisplay;
    let f = given;
    if (!f) { try { f = await api("/api/displayfilter"); } catch { f = null; } }
    card.textContent = "";
    if (!f || f.ok === false || f.installed === false) { card.append(row("Colour filters unavailable")); return; }
    const correcting = TYPE_SUB[f.mode] != null;
    if (correcting) lastType = f.mode;
    const send = async (patch) => {
      let r = null;
      try { r = await api("/api/displayfilter", patch); } catch { r = null; }
      if (!r || r.ok === false) return { ok: false, error: (r && r.error) || "Couldn't change it" };
      loadFilters(r);
      return r;
    };
    card.append(row("Colour correction", toggle(correcting, (v) => send({ mode: v ? lastType : "off" })), correcting ? TYPE_SUB[f.mode] : "Makes colours that look alike easier to tell apart"));
    if (correcting) {
      const pad = el("div", "st-pad");
      pad.append((segmented || typePicker)(TYPES, f.mode, (v) => send({ mode: v })));
      card.append(pad);
    }
    card.append(
      row("Grayscale", toggle(f.mode === "gray", (v) => send({ mode: v ? "gray" : "off" })), "No colour on the whole screen"),
      row("Invert colours", toggle(f.invert === true, (v) => send({ invert: v })), "Light becomes dark, photos and videos too"),
    );
  }
  return { summary: () => api("/api/appearance").then(summary).catch(() => {}) };
}
