// App Library (owner 2026-10-29: "an app library on the far right page like iOS has").
// The last pager page, after the last Apps page. app.js owns the pager (placePages, setPage, the dots) and
// calls refresh() when the app list changes and shown() when the page comes on screen; this file builds
// the page's content only. Every installed app is here, also apps removed from the Home Screen and apps
// inside folders.
//   - a search field: typing filters the list (best matches first, no letters); Cancel brings the whole list back
//   - Suggestions: one row of the four most used apps (search.js's "sr.use" counts), icons with names
//   - every app as a scrollable A to Z list, an icon on the left and the name on the right, a letter over each
//     group (board #100, owner 2026-11-07; it replaced iOS-style category boxes)
//   - a letter index down the right edge: touch or drag it to jump to a letter, a tick at each new one. It sits
//     outside the scroller, so it stays put while the list moves, and keeps its touches from the pager
// Icons are button.app with _app and _key, the same as the grid's tiles: the pager's gesture gives them
// the press look and the long press menu (app.js openAppMenu, with "Add to Home Screen" for a hidden app),
// and search.js counts their launches. No timers, no listeners beyond the field's own; nothing here runs
// while the page is off screen. Page rules as for the other pages (style.css "App Library"): no filter,
// backdrop-filter or opacity animation on the page.

const SUGGEST_N = 4;
// d: { el, appIcon, haptic, launch(item, iconEl), recentHold() (ms of the last long press),
//      blur(input) (lets the keyboard go the way app.js does), useCounts(), probe(kind) / probeStop(kind) (frame stats) }
export function createLibrary(d) {
  const { el, appIcon, haptic } = d;
  const page = el("section", "page");
  page.id = "page-lib";
  page.setAttribute("aria-label", "App Library");
  const scroll = el("div");
  scroll.id = "lib-scroll";
  const head = el("div", "lib-head");
  const field = el("label", "lib-field");
  field.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg>';
  const input = el("input");
  Object.assign(input, { type: "search", placeholder: "App Library", autocomplete: "off", autocapitalize: "none", spellcheck: false, enterKeyHint: "search" });
  input.setAttribute("autocorrect", "off");
  input.setAttribute("aria-label", "Search the App Library");
  field.append(input);
  const cancel = el("button", "lib-cancel", "Cancel");
  cancel.type = "button";
  head.append(field, cancel);
  const sug = el("div", "lib-sug");
  sug.setAttribute("aria-label", "Suggestions");
  const list = el("div", "lib-list");
  const index = el("div", "lib-index");
  index.setAttribute("aria-hidden", "true");     // a scrubber for the finger; the list itself is what is read
  scroll.append(head, sug, list);
  page.append(scroll, index);

  let items = [];          // every app item from app.js (key, name, spec, app)
  let sig = "", sugSig = "";
  let searching = false;

  // One launchable icon. sug: icon with its name under it (the Suggestions row); row: icon and name in a line.
  function appBtn(it, kind) {
    const b = el("button", "app lib-app" + (kind === "row" ? " lib-row" : " lib-sug-app"));
    b.type = "button";
    b.append(appIcon(it.spec, kind === "row"));
    b.append(el(kind === "row" ? "span" : "div", kind === "row" ? "lib-row-name" : "app-name", it.name));
    b.setAttribute("aria-label", it.name);
    b._app = it;
    b._key = it.key;
    b._lib = true;
    b.onclick = () => {
      if (Date.now() - d.recentHold() < 500) return;      // the lift of a long press, not a tap
      haptic("tap");
      if (searching && document.activeElement === input) d.blur(input);
      d.launch(it, b.firstChild);
    };
    return b;
  }

  const useOf = (u, k) => { const e = u[k]; if (!e) return 0; const age = (Date.now() - e[1]) / 86400000; return Math.log2(1 + e[0]) * Math.max(0.2, 1 - age / 14); };
  const byName = (a, b) => a.name.localeCompare(b.name);
  const letterOf = (it) => (/[a-z]/i.test(it.name[0] || "") ? it.name[0].toUpperCase() : "#");

  function suggestions(u) {
    const used = items.filter((it) => u[it.key]).sort((a, b) => useOf(u, b.key) - useOf(u, a.key));
    for (const it of items) { if (used.length >= SUGGEST_N) break; if (!used.includes(it)) used.push(it); }
    return used.slice(0, SUGGEST_N);
  }

  // One row per app, kept between keystrokes: a search only picks, orders and re-places them (#147; every keystroke
  // made every row and a new Image per icon again, and the icons blinked). Emptied when the app list really changes.
  let rows = new Map(), letters = new Map();
  const rowOf = (it) => { let r = rows.get(it.key); if (!r) rows.set(it.key, (r = appBtn(it, "row"))); return r; };
  const letterEl = (L) => { let h = letters.get(L); if (!h) { h = el("div", "lib-letter", L); h.dataset.letter = L; letters.set(L, h); } return h; };
  function build() {
    const s = suggestions(d.useCounts());
    sugSig = s.map((it) => it.key).join(",");
    sug.textContent = "";
    for (const it of s) sug.append(appBtn(it, "sug"));
    buildList();
  }

  // The A to Z list, a letter over each group; while searching, only the matches, best first, with no letters.
  function buildList() {
    const q = searching ? input.value.trim().toLowerCase() : "";
    // The name anywhere; from three letters also a word of the description that starts with them
    const words = (it) => (q.length >= 3 && it.app && it.app.description ? (" " + it.app.description.toLowerCase()).includes(" " + q) : false);
    const hit = (it) => !q || it.name.toLowerCase().includes(q) || words(it);
    const shown = items.filter(hit).sort((a, b) => {
      if (q) { const pa = a.name.toLowerCase().startsWith(q), pb = b.name.toLowerCase().startsWith(q); if (pa !== pb) return pa ? -1 : 1; }
      const la = letterOf(a), lb = letterOf(b);
      if (la !== lb) return la === "#" ? 1 : lb === "#" ? -1 : la.localeCompare(lb);      // "#" last, as on iOS
      return byName(a, b);
    });
    if (!shown.length) { list.replaceChildren(el("div", "lib-none", "No apps match")); index.textContent = ""; index.dataset.sig = ""; return; }
    const out = [], idx = [];
    let letter = null;
    for (const it of shown) {
      const L = q ? "" : letterOf(it);
      if (L && L !== letter) { letter = L; out.push(letterEl(L)); idx.push(L); }
      out.push(rowOf(it));
    }
    list.replaceChildren(...out);              // moves the kept rows; nothing is drawn again
    const sig = idx.join("");
    if (index.dataset.sig !== sig) { index.dataset.sig = sig; index.replaceChildren(...idx.map((L) => el("span", "", L))); }
  }

  function setSearching(on) {
    if (on === searching) return;
    searching = on;
    page.classList.toggle("listing", on);     // shows Cancel, hides Suggestions and the index (style.css)
    buildList();
    scroll.scrollTop = 0;
  }
  input.addEventListener("focus", () => setSearching(true));
  input.addEventListener("input", () => { setSearching(true); buildList(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { const first = list.querySelector(".lib-row"); if (first) first.click(); }
    else if (e.key === "Escape") reset();
  });
  cancel.onclick = () => { haptic("tick"); reset(); };
  function reset() {
    input.value = "";
    if (document.activeElement === input) d.blur(input);
    setSearching(false);
  }

  // The letter index, as on iOS: the letter under the finger brings its group to the top of the list, with a
  // haptic tick per letter. The letters near the finger swell and lean out of the rail (a fisheye), and a large
  // copy of the current letter floats beside the finger, so the target reads under a thumb. The finger may wander off
  // the rail sideways and keep scrubbing. Its touches stop here, so the pager neither swipes nor long-presses under
  // it, and the list does not scroll with the finger.
  const bubble = el("div", "lib-bubble");
  bubble.setAttribute("aria-hidden", "true");
  page.append(bubble);
  let onLetter = null, raf = 0, fy = 0, geo = null;
  const reduced = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Everything a scrub measures, read once when it starts (#169): the letters' layout boxes (a transform does not move
  // them, and the swell scales about each letter's own middle, so its centre stays put), the rail and the page, and
  // where each group's heading sits in the list. Reading a letter's box after setting its neighbour's transform
  // forced a layout per letter per frame (760 in one top-to-bottom scrub in the harness).
  function measureScrub() {
    const spans = [...index.children], sc = scroll.getBoundingClientRect();
    const boxes = spans.map((s) => s.getBoundingClientRect());
    const heads = new Map();
    for (const h of list.querySelectorAll(".lib-letter[data-letter]")) heads.set(h.dataset.letter, h.getBoundingClientRect().top - sc.top + scroll.scrollTop);
    geo = { spans, tops: boxes.map((r) => r.top), mids: boxes.map((r) => r.top + r.height / 2), pr: page.getBoundingClientRect(), ir: index.getBoundingClientRect(), heads,
      u: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--u")) || 1 };
  }
  function fisheye() {
    raf = 0;
    if (!geo) return;
    const { spans, mids, u } = geo, reach = 64 * u, off = reduced();
    for (let i = 0; i < spans.length; i++) {
      if (off) { spans[i].style.transform = ""; continue; }
      const t = Math.max(0, 1 - Math.abs(mids[i] - fy) / reach);
      const k = t * t * (3 - 2 * t);                                      // smoothstep: a round swell, no corner
      spans[i].style.transform = k ? `translateX(${(-26 * k * u).toFixed(1)}px) scale(${(1 + 0.9 * k).toFixed(3)})` : "";
    }
  }
  function scrubTo(y) {
    if (!index.children.length) return;
    if (!geo || onLetter === null) measureScrub();
    const { spans, tops, pr, ir, heads } = geo;
    fy = y;
    if (!raf) raf = requestAnimationFrame(fisheye);
    // The letter whose own box holds the finger (the boxes, not an even split: the end caps are taller)
    let k = 0;
    for (let i = 0; i < tops.length; i++) { if (y >= tops[i]) k = i; else break; }
    bubble.style.transform = `translateY(${(Math.max(ir.top, Math.min(ir.bottom, y)) - pr.top).toFixed(1)}px)`;
    const L = spans[k].textContent;
    if (L === onLetter) return;
    const first = onLetter === null;
    onLetter = L;
    bubble.textContent = L;
    if (first) { page.classList.add("scrubbing"); if (d.probe) d.probe("libScrub"); }      // frame stats for /api/ui-text while probes are armed (#1315)
    for (const s of spans) s.classList.toggle("on", s.textContent === L);
    if (heads.has(L)) scroll.scrollTop = Math.max(0, heads.get(L) - 4);
    haptic(first ? "tap" : "tick");
  }
  function endScrub() {
    geo = null;
    if (onLetter === null) return;
    onLetter = null;
    page.classList.remove("scrubbing");
    if (d.probeStop) d.probeStop("libScrub");
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (const s of index.children) { s.classList.remove("on"); s.style.transform = ""; }
  }
  index.addEventListener("touchstart", (e) => { e.stopPropagation(); scrubTo(e.touches[0].clientY); }, { passive: true });
  index.addEventListener("touchmove", (e) => { e.stopPropagation(); if (e.cancelable) e.preventDefault(); scrubTo(e.touches[0].clientY); }, { passive: false });
  index.addEventListener("touchend", (e) => { e.stopPropagation(); endScrub(); });
  index.addEventListener("touchcancel", endScrub);
  // Opening an app from here hides the home page; coming back finds the Library at the top again.
  document.addEventListener("visibilitychange", () => { if (document.hidden) { endScrub(); scroll.scrollTop = 0; } });
  for (const t of ["pointerdown", "pointermove", "pointerup"]) index.addEventListener(t, (e) => e.stopPropagation());

  // The list scrolls up and down inside a page that swipes sideways: the first 10 px pick the axis, as
  // for the Agents list (app.js agentsAxisLock). Sideways belongs to the pager.
  let x0 = 0, y0 = 0, axis = 0;
  scroll.addEventListener("touchstart", (e) => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; axis = 0; }, { passive: true });
  scroll.addEventListener("touchmove", (e) => {
    if (!axis) {
      const t = e.touches[0], dx = t.clientX - x0, dy = t.clientY - y0;
      if (Math.hypot(dx, dy) < 10) return;
      axis = Math.abs(dx) > Math.abs(dy) ? 1 : 2;
    }
    if (axis === 1 && e.cancelable) e.preventDefault();
  }, { passive: false });

  return {
    el: page,
    // The app list changed (install, uninstall, rename, icon). Cheap when nothing did.
    refresh(next) {
      items = next;
      const s = next.map((it) => it.key + "|" + it.name + "|" + JSON.stringify(it.spec)).join(";");
      if (s === sig) return;
      sig = s;
      rows = new Map(); letters = new Map();   // names, icons or the set changed: rows are made again
      build();
    },
    // The page came on screen: Suggestions follow the latest use (rebuilt only when they changed).
    // It always opens at the top, Suggestions first, as on iOS (owner 2026-11-14).
    shown() {
      endScrub();
      scroll.scrollTop = 0;
      if (!items.length) return;
      const s = suggestions(d.useCounts()).map((it) => it.key).join(",");
      if (s !== sugSig) build();
    },
    // The pager left the page: an unused search goes, as on iOS.
    // left() also sends the list back to the top, so the page slides in at the top the next time.
    left() { endScrub(); if (searching && !input.value) reset(); if (document.activeElement === input) d.blur(input); scroll.scrollTop = 0; },
    isTyping: () => document.activeElement === input,
  };
}
