// Settings > Location (shell/location.mjs, docs/GPS.md): the Location switch, what the engine is
// doing, which apps may know where you are (location-perm.mjs), and a GPS test for outdoors. Called once by
// settings.js with its builders. While the page is open it reads /api/location every 2 s (1 s during a test); the
// app list is read when the page opens and after a change; nothing polls when it is closed.

export function locationPage(h) {
  const { makePage, group, cards, row, btn, note, el, api, toast, haptic, sums, pages } = h;
  const post = (path, body) => api(path, body || {});
  const isOpen = () => pages.location && pages.location.el.classList.contains("open");
  let timer = 0, last = null, polling = false, openApp = null;

  const ENGINE = { off: "Idle", starting: "Starting the modem", searching: "Searching for satellites", fix: "Position found", stopping: "Stopping" };
  function ago(s) {
    if (s == null) return "never";
    if (s < 90) return s + " s ago";
    if (s < 5400) return Math.round(s / 60) + " min ago";
    return s < 172800 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago";
  }

  function summary(s) {
    if (!sums.location || !s) return;
    sums.location.textContent = !s.enabled ? "Off" : s.active ? "In use" : "On";
  }

  function render(s) {
    last = s;
    summary(s);
    const main = cards.location;
    main.textContent = "";
    const sw = el("button", "switch" + (s.enabled ? " on" : ""));
    sw.setAttribute("aria-pressed", String(!!s.enabled));
    sw.onclick = async () => {
      const next = !sw.classList.contains("on");
      sw.classList.toggle("on", next);
      sw.setAttribute("aria-pressed", String(next));
      haptic("click");
      let r;
      try { r = await post("/api/location", { enabled: next }); } catch (e) { r = null; }
      if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Could not change Location"); }
      load();
    };
    const r1 = row("Location", sw, "Apps can ask where you are. The modem and GPS run only while one is asking");
    r1.querySelector(".grow .dim").style.whiteSpace = "normal";
    main.append(r1);

    if (s.enabled) {
      const ws = el("button", "switch" + (s.wifi ? " on" : ""));
      ws.setAttribute("aria-pressed", String(!!s.wifi));
      ws.onclick = async () => {
        const next = !ws.classList.contains("on");
        ws.classList.toggle("on", next);
        ws.setAttribute("aria-pressed", String(next));
        haptic("click");
        let r;
        try { r = await post("/api/location", { wifi: next }); } catch (e) { r = null; }
        if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Could not change Wi-Fi positioning"); }
        load();
      };
      const r2 = row("Wi-Fi positioning", ws, s.wifi
        ? "On. While an app asks, the names of nearby Wi-Fi networks are sent to beacondb.net to guess where you are. GPS alone sends nothing"
        : "Off. Only GPS is used, which sends nothing. Turn on for a quick rough position indoors; the names of nearby Wi-Fi networks then go to beacondb.net");
      r2.querySelector(".grow .dim").style.whiteSpace = "normal";
      main.append(r2);

      const gs = el("button", "switch" + (s.geotag ? " on" : ""));
      gs.setAttribute("aria-pressed", String(!!s.geotag));
      gs.onclick = async () => {
        const next = !gs.classList.contains("on");
        gs.classList.toggle("on", next);
        gs.setAttribute("aria-pressed", String(next));
        haptic("click");
        let r;
        try { r = await post("/api/location", { geotag: next }); } catch (e) { r = null; }
        if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Could not change geotagging"); }
        load();
      };
      const r3 = row("Geotag photos", gs, s.geotag
        ? "On. New photos carry where they were taken. The GPS runs while the Camera is open, which uses battery. Anyone you send a photo to can read the position"
        : "Off. Photos carry no position. Turn on to add GPS to new photos; the GPS then runs while the Camera is open");
      r3.querySelector(".grow .dim").style.whiteSpace = "normal";
      main.append(r3);
    }

    const st = cards.locationStatus;
    st.textContent = "";
    st.parentNode.hidden = !s.enabled;
    cards.locationTest.parentNode.hidden = !s.enabled;
    if (!s.enabled) return;
    st.append(row("Now", s.active ? ENGINE[s.engine] || s.engine : "Idle", s.active ? "Used by " + s.clients + (s.clients === 1 ? " app" : " apps") : "Nothing is asking, so GPS is off"));
    if (s.engine === "searching" || s.engine === "fix") st.append(row("Satellites", s.sv.tracking + " of " + s.sv.in_view, "Tracked, in view"));
    const k = s.known || (s.last ? { source: "gps", ageS: s.last.ageS, accuracy_m: s.last.accuracy_m } : null);
    if (k) st.append(row("Last position", ago(k.ageS), (k.source === "wifi" ? "Wi-Fi" : "GPS") + (k.accuracy_m != null ? ", accurate to " + Math.round(k.accuracy_m) + " m" : "") + (k.sameNet ? ". Still on the same network" : "")));
    else st.append(row("Last position", "None yet"));
    renderTest(s.test || {});
  }

  function renderTest(t) {
    const card = cards.locationTest;
    card.textContent = "";
    const pad = el("div", "st-pad");
    if (!t.running && !t.startedAt) {
      const p = el("div", "dim", "Go outside, hold the phone still with the sky in view, and tap Start. A first fix can take a few minutes.");
      p.style.cssText = "font-size:calc(13px * var(--t));margin-bottom:10px;color:var(--text-dim)";
      pad.append(p);
    } else {
      const lines = [];
      if (t.running) lines.push("Searching for " + t.elapsedS + " s: " + (t.sv ? t.sv.tracking + " tracked, " + t.sv.in_view + " in view" : ""));
      if (t.fix) lines.push("Fix after " + (t.ttff != null ? t.ttff : t.sinceStartS) + " s, accurate to " + Math.round(t.fix.accuracy_m) + " m, " + (t.fix.satellites || "?") + " satellites");
      else if (!t.running) lines.push("No fix in " + t.elapsedS + " s (" + (t.sv ? t.sv.tracking + " tracked of " + t.sv.in_view + " in view" : "") + (t.error ? ", " + t.error : "") + "). Try again in the open.");
      const p = el("div", "", lines.join("\n"));
      p.style.cssText = "font-size:calc(14px * var(--t));white-space:pre-line;margin-bottom:10px";
      pad.append(p);
    }
    const row2 = el("div", "st-testrow");
    row2.append(t.running ? btn("Stop", "", () => testCall(false)) : btn(t.startedAt ? "Test again" : "Start test", "primary", () => testCall(true)));
    pad.append(row2);
    card.append(pad);
  }

  async function testCall(on) {
    let r;
    try { r = await post("/api/location/test", { on }); } catch (e) { r = null; }
    if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Could not start the test"); }
    load();
  }

  // ---- apps (GET/POST /api/location/apps) ----
  const ACCESS = { while: "While using the app", once: "Allowed once", ask: "Ask next time", deny: "Never" };
  function used(ms) { return ms ? "Used " + ago(Math.round((Date.now() - ms) / 1000)) : ""; }
  function seg(options, current, onPick) {
    const g = el("div", "seg");
    for (const [val, label] of options) {
      const b = el("button", val === current ? "on" : "", label);
      b.onclick = () => { haptic("tick"); g.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); onPick(val); };
      g.append(b);
    }
    return g;
  }
  async function setApp(app, patch) {
    let r;
    try { r = await post("/api/location/apps", { app, ...patch }); } catch (e) { r = null; }
    if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Could not change it"); return; }
    renderApps(r);
  }
  function renderApps(r) {
    const card = cards.locationApps;
    card.textContent = "";
    if (!r || !r.apps) { note(card, "Could not read the app list"); return; }
    for (const a of r.apps) {
      const sub = [a.access === "deny" ? ACCESS.deny : ACCESS[a.access] + (a.access === "ask" ? "" : a.precise ? ", precise" : ", approximate"), used(a.lastUsed)].filter(Boolean).join(". ");
      const right = el("span", "mono-v", a.access === "deny" ? "Never" : a.access === "ask" ? "Ask" : a.access === "once" ? "Once" : "Allowed");
      const r1 = row(a.name, right, sub);
      r1.style.cursor = "pointer";
      r1.onclick = () => { haptic("tick"); openApp = openApp === a.id ? null : a.id; renderApps(r); };
      card.append(r1);
      if (openApp !== a.id) continue;
      const pad = el("div", "st-pad");
      pad.append(seg([["while", "While using"], ["ask", "Ask"], ["deny", "Never"]], a.access === "once" ? "ask" : a.access, (v) => setApp(a.id, { access: v })));
      if (a.access !== "deny") {
        const ps = el("button", "switch" + (a.precise ? " on" : ""));
        ps.setAttribute("aria-pressed", String(!!a.precise));
        ps.onclick = (e) => { e.stopPropagation(); haptic("click"); setApp(a.id, { access: a.access === "ask" || a.access === "once" ? "while" : a.access, precise: !a.precise }); };
        const pr = row("Precise location", ps, a.precise ? "The exact position" : "About 3 km, enough for weather");
        pr.querySelector(".grow .dim").style.whiteSpace = "normal";
        pad.append(pr);
      }
      if (a.kind === "builtin") {
        const p = el("div", "dim", "The built-in apps share the answer given in Setup or at the first question; changing one here changes only that app.");
        p.style.cssText = "font-size:calc(13px * var(--t));margin-top:8px;color:var(--text-dim)";
        pad.append(p);
      }
      card.append(pad);
    }
    if (!r.apps.some((a) => a.kind !== "builtin")) {
      const p = el("div", "dim", "Sites in the browser and other apps show up here after they ask for your location.");
      p.style.cssText = "font-size:calc(13px * var(--t));padding:10px 16px;color:var(--text-dim)";
      card.append(p);
    }
  }
  async function loadApps() {
    let r;
    try { r = await api("/api/location/apps"); } catch (e) { r = null; }
    renderApps(r);
  }

  async function load() {
    let s;
    try { s = await api("/api/location"); } catch (e) { s = null; }
    if (!s || !s.ok) { note(cards.location, "Location service unavailable"); return; }
    const opened = !polling;
    render(s);
    cards.locationApps.parentNode.hidden = !s.enabled;
    if (opened && s.enabled) loadApps();
    clearTimeout(timer);
    polling = isOpen();
    if (polling) timer = setTimeout(load, s.test && s.test.running ? 1000 : 2000);
  }

  const p = makePage("location", "Location", load);
  group("location", "", p.body);
  group("locationApps", "Apps", p.body);
  group("locationStatus", "Status", p.body);
  group("locationTest", "GPS test", p.body);
  api("/api/location").then((s) => { if (s && s.ok) summary(s); }).catch(() => {});
  // A deep link from an app (navigate {view:"settings", section:"location", app}): that app's row opens, so its
  // access is one tap away (Weather's "Use my current location").
  return { load, focusApp: (id) => { openApp = typeof id === "string" ? id : null; } };
}
