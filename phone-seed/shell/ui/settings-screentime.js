// Settings > Screen time (shell/screentime.mjs): today's total, the last 7 days, time per app,
// and daily limits. Called once by settings.js with its builders. It reads /api/screentime when
// the page opens; nothing refreshes while it is open or closed.

const CSS = `
.stt-hero { padding: calc(16px * var(--u)) calc(16px * var(--u)) calc(12px * var(--u)); }
.stt-big { font-size: calc(36px * var(--t)); font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.stt-sub { font-size: calc(13px * var(--t)); color: var(--text-dim); margin-top: 2px; }
.stt-chart { display: flex; align-items: flex-end; gap: calc(8px * var(--u)); height: calc(96px * var(--u)); margin-top: calc(14px * var(--u)); }
.stt-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
.stt-col i { display: block; width: 100%; border-radius: 6px 6px 3px 3px; background: var(--border); min-height: 3px; }
.stt-col.today i { background: var(--accent); }
.stt-col span { font-size: calc(11px * var(--t)); color: var(--text-dim); }
.stt-app { display: flex; align-items: center; gap: calc(12px * var(--u)); width: 100%; min-height: calc(58px * var(--u)); padding: calc(8px * var(--u)) calc(16px * var(--u)); text-align: left; border-top: 1px solid var(--border); }
.stt-app:first-child { border-top: 0; }
.stt-app img { width: calc(34px * var(--u)); height: calc(34px * var(--u)); border-radius: 26%; flex: none; object-fit: cover; background: var(--surface-2, var(--border)); }
.stt-app .grow { flex: 1; min-width: 0; }
.stt-app .grow b { display: block; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stt-app .grow small { display: block; font-size: calc(12.5px * var(--t)); color: var(--text-dim); }
.stt-app .bar { height: 4px; border-radius: 2px; background: var(--border); margin-top: 5px; overflow: hidden; }
.stt-app .bar i { display: block; height: 100%; background: var(--accent); transform-origin: 0 50%; }
.stt-letter { width: calc(34px * var(--u)); height: calc(34px * var(--u)); border-radius: 26%; flex: none; display: grid; place-items: center; background: var(--surface-2, var(--border)); color: var(--text-dim-2); font-weight: 600; font-size: calc(15px * var(--t)); }
.stt-app .v { font-variant-numeric: tabular-nums; color: var(--text-dim); font-size: calc(14px * var(--t)); }
.stt-lim { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 calc(16px * var(--u)) calc(14px * var(--u)); }
.stt-lim button { height: 40px; padding: 0 14px; border-radius: var(--radius-pill); background: var(--surface-2, var(--border)); font-weight: 600; font-size: calc(14px * var(--t)); color: var(--text); }
.stt-lim button.on { background: var(--accent); color: var(--accent-text); }
`;

export function screenTimePage(h) {
  const { makePage, group, cards, row, btn, el, api, toast, haptic, sums } = h;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);
  let open = null;   // cls whose limit choices are shown

  const fmt = (s) => {
    s = Math.round(s / 60);
    if (s < 1) return "under 1 min";
    if (s < 60) return s + " min";
    return Math.floor(s / 60) + " h" + (s % 60 ? " " + (s % 60) + " min" : "");
  };
  const short = (s) => { const m = Math.round(s / 60); return m < 60 ? m + "m" : (m / 60).toFixed(m < 600 ? 1 : 0).replace(/\.0$/, "") + "h"; };
  const DAY = ["S", "M", "T", "W", "T", "F", "S"];

  const p = makePage("screentime", "Screen time", load);
  group("stHero", "", p.body);
  group("stApps", "Most used today", p.body);
  group("stMore", "", p.body);

  // Names: the server names a window class from its .desktop entry, else from the class, and keeps the
  // first name it found. Chromium gives each site or app id its own class, so the default browser came out
  // as many raw names ("chrome oagpnek... Default", "127 0 0 1"). Here a class with a web app manifest
  // takes the app's name, any other Chromium window counts as Browser, and rows with the same name merge
  // (time and opens add up; a limit is set on every class of the row).
  let appNames = null;
  async function loadNames() {
    if (appNames) return;
    appNames = new Map();
    try { for (const a of await api("/api/apps")) if (a.class) appNames.set(a.class, a.name); } catch (e) { /* names stay as sent */ }
  }
  const BROWSER = /^(chrome-|chromium|phone-browser)/i;
  const KNOWN = { hl_linux: "Half-Life", gamescope: "Steam games", "xdg-desktop-portal-gtk": "File picker", "sh.phone.osktest": "Keyboard test" };
  function displayName(it) {
    if (appNames && appNames.has(it.cls)) return appNames.get(it.cls);
    if (KNOWN[it.cls]) return KNOWN[it.cls];
    if (BROWSER.test(it.cls)) return "Browser";
    const n = String(it.name || "").trim();
    return n ? n[0].toUpperCase() + n.slice(1) : "Other windows";
  }
  function merge(items) {
    const by = new Map();
    for (const it of items) {
      const name = displayName(it);
      const g = by.get(name);
      if (!g) { by.set(name, { ...it, name, classes: [it.cls], icon: BROWSER.test(it.cls) && !appNames.has(it.cls) ? "browser" : it.cls }); continue; }
      g.sec += it.sec; g.opens += it.opens; g.classes.push(it.cls);
      if (it.limit && (!g.limit || it.limit < g.limit)) g.limit = it.limit;
    }
    return [...by.values()].sort((x, y) => y.sec - x.sec);
  }
  const iconSrc = (it) => it.icon === "browser" ? "/api/appicon?app=stock:browser" : "/api/appicon?class=" + encodeURIComponent(it.icon) + "&size=96";

  function render(d) {
    const raw = d;
    d = { ...d, items: merge(d.items || []) };
    if (sums.screentime) sums.screentime.textContent = d.total ? fmt(d.total) : "";
    const hero = cards.stHero;
    hero.textContent = "";
    const box = el("div", "stt-hero");
    const avg = d.days.reduce((a, x) => a + x.total, 0) / Math.max(1, d.days.filter((x) => x.total > 0).length);
    box.append(el("div", "stt-sub", "Today"), el("div", "stt-big", d.total ? fmt(d.total) : "0 min"),
      el("div", "stt-sub", "Daily average " + fmt(avg || 0)));
    const chart = el("div", "stt-chart");
    const max = Math.max(60, ...d.days.map((x) => x.total));
    for (const day of d.days) {
      const c = el("div", "stt-col" + (day.date === d.date ? " today" : ""));
      const bar = el("i");
      bar.style.height = Math.max(3, Math.round((day.total / max) * 100)) + "%";
      const dt = new Date(day.date + "T12:00:00");
      c.append(el("span", "", day.total ? short(day.total) : ""), bar, el("span", "", DAY[dt.getDay()]));
      chart.append(c);
    }
    box.append(chart);
    hero.append(box);

    const list = cards.stApps;
    list.textContent = "";
    if (!d.items.length) list.append(row("No app time yet today", null, "Time counts while an app is on screen"));
    const top = Math.max(1, ...d.items.map((x) => x.sec));
    for (const it of d.items) {
      const b = el("button", "stt-app");
      const img = el("img");
      img.alt = ""; img.loading = "lazy";
      img.src = iconSrc(it);
      img.onerror = () => { img.onerror = null; img.replaceWith(letterIcon(it.name)); };
      const g = el("div", "grow");
      const lim = it.limit ? " · limit " + fmt(it.limit * 60) : "";
      g.append(el("b", "", it.name), el("small", "", it.opens + (it.opens === 1 ? " open" : " opens") + lim));
      const bar = el("div", "bar"), f = el("i");
      f.style.transform = "scaleX(" + (it.sec / top).toFixed(3) + ")";
      if (it.limit && it.sec >= it.limit * 60) f.style.background = "var(--danger)";
      bar.append(f); g.append(bar);
      b.append(img, g, el("span", "v", fmt(it.sec)));
      b.onclick = () => { haptic("tick"); open = open === it.cls ? null : it.cls; render(raw); };
      list.append(b);
      if (open === it.cls) list.append(limits(it));
    }

    const more = cards.stMore;
    more.textContent = "";
    const r = row("Clear history", btn("Clear", "", async () => {
      try { render(await api("/api/screentime/clear", {})); toast("Screen time cleared"); } catch (e) { toast("Could not clear"); }
    }), "Counts the time an app is on screen. Apps inside the home screen (Clock, Notes) are not counted. Kept on the phone for 5 weeks");
    r.querySelector(".grow .dim").style.whiteSpace = "normal";
    more.append(r);
  }

  function limits(it) {
    const box = el("div", "stt-lim");
    for (const [m, label] of [[0, "No limit"], [15, "15 min"], [30, "30 min"], [60, "1 h"], [120, "2 h"], [180, "3 h"]]) {
      const b = el("button", (it.limit || 0) === m ? "on" : "", label);
      b.onclick = async () => {
        haptic("tick");
        try {
          open = null;
          let r = null;
          for (const cls of it.classes || [it.cls]) r = await api("/api/screentime/limit", { cls, minutes: m });
          render(r);
          toast(m ? "Daily limit " + label + " for " + it.name : "No limit for " + it.name);
        } catch (e) { toast("Could not set the limit"); }
      };
      box.append(b);
    }
    return box;
  }

  function letterIcon(name) {
    const i = el("span", "stt-letter", (name || "?")[0].toUpperCase());
    return i;
  }

  async function load() {
    try { await loadNames(); render(await api("/api/screentime")); } catch (e) { cards.stApps.textContent = ""; cards.stApps.append(row("Screen time is not available")); }
  }
  return { load };
}
