// Media cards (board #50): the now-playing controls in the notification shade, the control center and the lock screen,
// drawn as Android draws them. One card per player (GET /api/controls/media `players`, the `media` event), the playing
// one first. Expanded: the cover fills the card behind a scrim tinted from the cover, the app's icon and name, the
// output chip, title and artist, a large play or pause, a seek bar to scrub with previous and next beside it. Compact
// (the shade before it is pulled down): one row, cover, title, artist, play or pause and next, a thin progress line.
// The host page owns the gestures (swipe to dismiss, tap to open) with its own notification swipe code, so the two feel
// the same; this module draws, keeps the clock and handles the buttons and the seek bar. Plain ES module.
//
//   const cards = createMediaCards(box, { api, compact, hap, refresh, output, attach });
//   cards.paint(players)       draw (a card is rebuilt only when what it shows changed)
//   cards.stop()               stop the clock (the page is hidden)

const SVG = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.6v12.8a1 1 0 0 0 1.5.86l10.2-6.4a1 1 0 0 0 0-1.72L9.5 4.74A1 1 0 0 0 8 5.6z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><rect x="5" y="5.5" width="2.6" height="13" rx="1"/><path d="M19 6.6v10.8a1 1 0 0 1-1.55.83L9.6 13a1.2 1.2 0 0 1 0-2l7.85-5.23A1 1 0 0 1 19 6.6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><rect x="16.4" y="5.5" width="2.6" height="13" rx="1"/><path d="M5 6.6v10.8a1 1 0 0 0 1.55.83L14.4 13a1.2 1.2 0 0 0 0-2L6.55 5.77A1 1 0 0 0 5 6.6z"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M9 18.5a2.5 2.5 0 1 1-2.5-2.5H9V5.5l10-2v12a2.5 2.5 0 1 1-2.5-2.5H19V7.2L11 8.8v9.7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  out: '<svg viewBox="0 0 24 24"><path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" /><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

export const artSrc = (m) => (m && m.art ? "/api/controls/media-art?player=" + encodeURIComponent(m.player) + "&v=" + hash(m.art) : null);
export const appIconSrc = (m) => "/api/appicon?class=" + encodeURIComponent(m.icon || m.appId || m.player) + "&size=64";
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
export function fmt(ms) {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + x : m + ":" + x;
}
// Where the track is now: the server's position as of `at`, run on while it plays.
export function posOf(m, now = Date.now()) {
  if (!m) return 0;
  const p = m.position + (m.playing ? now - m.at : 0);
  return m.length ? Math.min(m.length, Math.max(0, p)) : Math.max(0, p);
}

// The card's colours from its cover, as Android's media player takes them (Material's tonal palette from the art): a
// dark tone of the cover's main hue for the scrim (white text stays readable on any cover), a light one for the play
// button. One small canvas read per cover, kept by URL. The cover comes from this page's origin, so the canvas is clean.
const tints = new Map();
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
export function tintOf(img) {
  if (tints.has(img.src)) return tints.get(img.src);
  let t = null;
  try {
    const N = 20, c = document.createElement("canvas");
    c.width = c.height = N;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(img, 0, 0, N, N);
    const d = x.getImageData(0, 0, N, N).data;
    // hue buckets weighted by saturation (a grey border does not win over the colour in the middle)
    const buckets = new Array(12).fill(0).map(() => ({ w: 0, s: 0, l: 0 }));
    let grey = 0, gl = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [h, s, l] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
      if (s < 0.12 || l < 0.06 || l > 0.96) { grey++; gl += l; continue; }
      const b = buckets[Math.floor(h / 30) % 12], w = s * s * (1 - Math.abs(l - 0.5));
      b.w += w; b.s += s * w; b.l += l * w; b.h = (b.h || 0) + h * w;
    }
    const best = buckets.reduce((a, b) => (b.w > a.w ? b : a));
    if (best.w > 0.4) {
      const h = Math.round(best.h / best.w), s = best.s / best.w;
      t = { bg: `hsl(${h} ${Math.round(Math.min(0.6, s) * 100)}% 20%)`, hi: `hsl(${h} ${Math.round(Math.min(0.85, s + 0.15) * 100)}% 78%)`, ink: `hsl(${h} 60% 14%)` };
    } else if (grey) {
      const l = gl / grey;
      t = { bg: `hsl(0 0% ${Math.round(Math.min(0.24, Math.max(0.12, l * 0.35)) * 100)}%)`, hi: "hsl(0 0% 90%)", ink: "hsl(0 0% 12%)" };
    }
  } catch (e) { /* a tainted or broken image: the theme's colours */ }
  tints.set(img.src, t);
  if (tints.size > 30) tints.delete(tints.keys().next().value);
  return t;
}
function applyTint(card, t) {
  if (!t) return;
  card.style.setProperty("--mc-bg", t.bg);
  card.style.setProperty("--mc-hi", t.hi);
  card.style.setProperty("--mc-ink", t.ink);
  card.classList.add("tinted");
}

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function btn(cls, svg, label, on) {
  const b = mk("button", cls);
  b.type = "button";
  b.innerHTML = svg;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", (e) => { e.stopPropagation(); on(); });
  return b;
}

export function createMediaCards(box, o) {
  const cards = new Map();       // player -> card element (card._m is its data)
  let tick = 0;
  const keyOf = (m) => [m.player, m.title, m.artist, m.art, m.playing, m.length, m.canSeek, m.canPrev, m.canNext, m.app, o.compact ? "" : JSON.stringify(o.output ? o.output() : null)].join("\t");

  async function act(card, action) {
    const m = card._m;
    if (o.hap) o.hap("tap");
    if (action === "play-pause") { m.position = posOf(m); m.at = Date.now(); m.playing = !m.playing; build(card, m); }
    try { await o.api("/api/controls/media", { action, player: m.player }); } catch (e) { /* the refresh shows the truth */ }
    if (o.refresh) setTimeout(o.refresh, action === "play-pause" ? 300 : 700);       // a new track takes a moment to reach MPRIS
  }

  function build(card, m) {
    card._m = m;
    card._key = keyOf(m);
    card.textContent = "";
    card.className = "mc " + (o.compact ? "mc-compact" : "mc-full") + (m.playing ? " playing" : "") + (o.cls ? " " + o.cls : "");
    card.dataset.player = m.player;
    card.setAttribute("aria-label", [m.title, m.artist, m.app].filter(Boolean).join(", "));
    const bg = mk("div", "mc-bg"), src = artSrc(m);
    if (src) {
      const i = new Image();
      i.alt = "";
      i.decoding = "async";
      i.onload = () => applyTint(card, tintOf(i));
      i.onerror = () => { i.remove(); card.classList.add("noart"); };
      i.src = src;
      bg.append(i);
    } else card.classList.add("noart");
    bg.append(mk("i", "mc-scrim"));
    const inner = mk("div", "mc-in");
    const txt = mk("div", "mc-txt");
    txt.append(mk("div", "mc-title", m.title || m.app || "Playing"), mk("div", "mc-artist", m.artist || m.album || m.app || ""));
    const play = btn("mc-play", m.playing ? SVG.pause : SVG.play, m.playing ? "Pause" : "Play", () => act(card, "play-pause"));
    const prev = btn("mc-prev", SVG.prev, "Previous", () => act(card, "previous"));
    const next = btn("mc-next", SVG.next, "Next", () => act(card, "next"));
    prev.disabled = m.canPrev === false;
    next.disabled = m.canNext === false;
    if (o.compact) {
      const thumb = mk("span", "mc-thumb");
      if (src) { const i = new Image(); i.alt = ""; i.src = src; i.onerror = () => { i.remove(); thumb.innerHTML = SVG.note; }; thumb.append(i); } else thumb.innerHTML = SVG.note;
      const btns = mk("div", "mc-btns");
      btns.append(play, next);
      inner.append(thumb, txt, btns);
      const line = mk("div", "mc-line");
      line.append(mk("i", "mc-fill"));
      card.append(bg, inner, line);
    } else {
      const head = mk("div", "mc-head");
      const ic = new Image();
      ic.className = "mc-appic"; ic.alt = ""; ic.onerror = () => ic.replaceWith(mk("span", "mc-appic none"));
      ic.src = appIconSrc(m);
      head.append(ic, mk("span", "mc-app", m.app || ""));
      const out = o.output && o.output();
      if (out) {
        const chip = mk("button", "mc-out" + (out.on ? " on" : ""));
        chip.type = "button";
        chip.innerHTML = SVG.out;
        chip.append(mk("span", "", out.name || "Output"));
        chip.setAttribute("aria-label", "Audio output: " + (out.name || "choose"));
        chip.setAttribute("aria-expanded", out.on ? "true" : "false");
        chip.addEventListener("click", (e) => { e.stopPropagation(); out.click(); });
        head.append(chip);
      }
      const mid = mk("div", "mc-mid");
      mid.append(txt, play);
      const seek = mk("div", "mc-seek" + (m.canSeek ? "" : " fixed"));
      const bar = mk("div", "mc-bar");
      bar.setAttribute("role", "slider");
      bar.setAttribute("aria-label", "Seek");
      bar.append(mk("i", "mc-track"), mk("i", "mc-fill"), mk("i", "mc-knob"));
      seek.append(prev, bar, next);
      const times = mk("div", "mc-times");
      times.append(mk("span", "mc-el"), mk("span", "mc-len", m.length ? fmt(m.length) : ""));
      inner.append(head, mid, seek, times);
      card.append(bg, inner);
      if (m.canSeek) scrub(card, bar);
      if (o.extra) o.extra(card, m);
    }
    paintPos(card, Date.now());
  }

  // The seek bar: touch anywhere on it and drag; the knob and the elapsed time follow the finger, the seek goes on the
  // lift. The bar holds the finger (stopPropagation, pointer capture), so neither the card's swipe nor the tray's pull
  // take it.
  function scrub(card, bar) {
    let id = null;
    const at = (e) => { const r = bar.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1))); };
    const show = (f) => { card._scrub = f; paintPos(card, Date.now()); };
    bar.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (id !== null) return;
      id = e.pointerId;
      try { bar.setPointerCapture(id); } catch (err) { /* ignore */ }
      card.classList.add("scrubbing");
      if (o.hap) o.hap("tick");
      if (o.fast) o.fast(1500);
      show(at(e));
    });
    bar.addEventListener("pointermove", (e) => { if (e.pointerId !== id) return; e.stopPropagation(); show(at(e)); if (o.fast) o.fast(1500); });
    const end = (e, cancel) => {
      if (e.pointerId !== id) return;
      e.stopPropagation();
      id = null;
      card.classList.remove("scrubbing");
      const f = card._scrub, m = card._m;
      card._scrub = null;
      if (cancel || f == null || !m.length) { paintPos(card, Date.now()); return; }
      m.position = Math.round(f * m.length); m.at = Date.now();
      paintPos(card, Date.now());
      if (o.hap) o.hap("tick");
      o.api("/api/controls/media", { action: "seek", player: m.player, position: m.position }).catch(() => {});
    };
    bar.addEventListener("pointerup", (e) => end(e, false));
    bar.addEventListener("pointercancel", (e) => end(e, true));
    bar.addEventListener("click", (e) => e.stopPropagation());
  }

  function paintPos(card, now) {
    const m = card._m;
    if (!m) return;
    const f = card._scrub != null ? card._scrub : m.length ? posOf(m, now) / m.length : 0;
    const fill = card.querySelector(".mc-fill"), knob = card.querySelector(".mc-knob"), el = card.querySelector(".mc-el");
    if (fill) fill.style.transform = "scaleX(" + f.toFixed(4) + ")";
    if (knob) knob.style.left = (f * 100).toFixed(2) + "%";
    if (el) { const t = m.length ? fmt(f * m.length) : m.position ? fmt(posOf(m, now)) : ""; if (el.textContent !== t) el.textContent = t; }
  }
  function ticking() {
    clearInterval(tick); tick = 0;
    if ([...cards.values()].some((c) => c._m.playing && c._m.length)) tick = setInterval(() => {
      if (document.hidden || box.hidden) return;
      const now = Date.now();
      for (const c of cards.values()) if (c._m.playing && c._scrub == null) paintPos(c, now);
    }, 500);
  }

  function paint(list) {
    list = (list || []).slice(0, o.max || 3);
    const seen = new Set();
    let ref = null;
    for (const m of list) {
      seen.add(m.player);
      let c = cards.get(m.player);
      if (!c) { c = mk("div"); cards.set(m.player, c); build(c, m); if (o.attach) o.attach(c); }
      else if (c._scrub != null || c._held) { c._m = { ...m }; /* the finger is on it: redrawn on the next paint */ }
      else if (c._key !== keyOf(m)) build(c, m);
      else { c._m = m; paintPos(c, Date.now()); }
      const want = ref ? ref.nextSibling : box.firstChild;
      if (c !== want) box.insertBefore(c, want);
      ref = c;
    }
    for (const [p, c] of cards) if (!seen.has(p)) { c.remove(); cards.delete(p); }
    box.hidden = !list.length && !leaving.size;
    box.classList.toggle("multi", list.length > 1);
    ticking();
  }
  // A card the host swipes away leaves the map when its motion starts (a paint meanwhile would put it back, or drop
  // it mid-flight), and the page when the host says the motion is over.
  const leaving = new Set();
  function forget(card) { for (const [p, c] of cards) if (c === card) cards.delete(p); leaving.add(card); }
  function gone(card) { leaving.delete(card); card.remove(); if (!cards.size && !leaving.size) box.hidden = true; ticking(); }
  return { paint, forget, gone, stop() { clearInterval(tick); tick = 0; }, get size() { return cards.size; } };
}
