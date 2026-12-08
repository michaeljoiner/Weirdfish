"use strict";
// Maps: OpenStreetMap vector tiles drawn by MapLibre GL JS 4.7.1 on WebGL (BSD-3-Clause, vendor/; board #319, it was
// Leaflet raster tiles before). Everything remote goes through the phone server (shell/maps.mjs): tiles, glyphs and
// icons are cached on the phone, search, reverse lookup and routing run there. The GPS runs only while the app follows
// you or navigates and the page is visible (docs/GPS.md, docs/APPS.md "Maps app").
(() => {
  const $ = (id) => document.getElementById(id);
  const enc = encodeURIComponent;
  // X-Phone-App: location access is asked and kept per app (shell/location-perm.mjs); this is Maps.
  const api = (p, body) => fetch(p, body === undefined ? { headers: { "X-Phone-App": "maps" } } : { method: "POST", headers: { "Content-Type": "application/json", "X-Phone-App": "maps" }, body: JSON.stringify(body) }).then((r) => r.json());

  // WebKitGTK follows each touch tap with an emulated mouse press 20 to 40 ms later: drop those within 500 ms. MapLibre
  // listens to mouse events (not pointer events), so those go too, or a double tap zoomed twice (its tap handler and the
  // echoed dblclick). The click stays: it is how a tap reaches the map's click handler.
  let touchAt = -1e9;
  for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
    if (e.pointerType === "touch") touchAt = performance.now();
    else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
  }, true);
  window.addEventListener("touchstart", () => { touchAt = performance.now(); }, { capture: true, passive: true });
  window.addEventListener("touchend", () => { touchAt = performance.now(); }, { capture: true, passive: true });
  for (const t of ["mousedown", "mousemove", "mouseup", "dblclick", "contextmenu"]) window.addEventListener(t, (e) => {
    if (performance.now() - touchAt < 500) { e.stopImmediatePropagation(); if (t === "contextmenu") e.preventDefault(); }
  }, true);

  const store = {
    get(k, d) { try { const v = localStorage.getItem("maps." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("maps." + k, JSON.stringify(v)); } catch {} },
  };

  // ---------------------------------------------------------------- icons
  const P = {
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    loc: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/>',
    locfill: '<path d="M4 11.5L20 4l-7.5 16-1.8-6.7z" fill="currentColor"/>',
    layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12.5l9 5 9-5M3 16.5l9 5 9-5" opacity=".6"/>',
    home: '<path d="M4 11l8-7 8 7v9H4z"/><path d="M10 20v-6h4v6"/>',
    work: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2M3 13h18"/>',
    star: '<path d="M12 3.5l2.6 5.5 6 .8-4.4 4.1 1.1 5.9L12 16.9 6.7 19.8l1.1-5.9L3.4 9.8l6-.8z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    pin: '<path d="M12 21s-7-6.2-7-11a7 7 0 0114 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    dir: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
    share: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    car: '<path d="M3 13l2-6h14l2 6v5h-3v-2H6v2H3z"/><circle cx="7.5" cy="13.5" r="1"/><circle cx="16.5" cy="13.5" r="1"/>',
    walk: '<circle cx="13" cy="4.5" r="1.8"/><path d="M13 8l-3 4 3 3v5M10 12l-3 1M13 8l3 3 3 .5M13 15l3 5"/>',
    bike: '<circle cx="6" cy="16" r="3.5"/><circle cx="18" cy="16" r="3.5"/><path d="M6 16l4-8h5l3 8M10 8H8M12 16l3-8"/>',
    swap: '<path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/>',
    up: '<path d="M12 20V5M6 11l6-6 6 6"/>',
    flag: '<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>',
    round: '<path d="M12 21v-5"/><circle cx="12" cy="10" r="5"/><path d="M15.5 6.5L17 4M15.5 6.5L18 7"/>',
    vol: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 010 6M18 6.5a7.5 7.5 0 010 11"/>',
    voloff: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
  };
  const ic = (n, c = "") => `<svg class="i ${c}" viewBox="0 0 24 24">${P[n]}</svg>`;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  $("sicon").innerHTML = ic("search");
  $("sclear").innerHTML = ic("close");
  $("sback").innerHTML = ic("back");
  $("bstyle").innerHTML = ic("layers");
  $("loc").innerHTML = ic("loc");

  // ---------------------------------------------------------------- units
  const imperial = /^en-(US|LR|MM)/i.test(navigator.language || "");
  function fmtDist(m) {
    if (imperial) {
      const ft = m * 3.28084;
      if (ft < 500) return Math.round(ft / 10) * 10 + " ft";
      const mi = m / 1609.344;
      return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + " mi";
    }
    if (m < 1000) return (m < 100 ? Math.round(m / 5) * 5 : Math.round(m / 10) * 10) + " m";
    const km = m / 1000;
    return (km < 10 ? km.toFixed(1) : Math.round(km)) + " km";
  }
  function fmtDur(s) {
    const m = Math.max(1, Math.round(s / 60));
    if (m < 60) return m + " min";
    const h = Math.floor(m / 60);
    return h + " h" + (m % 60 ? " " + (m % 60) + " min" : "");
  }
  const clock = (ms) => PK.time(new Date(ms));
  function dist(a, b) {
    const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
    return 12742018 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // ---------------------------------------------------------------- map
  // Zoom levels are MapLibre's (512 px tiles): one less than Leaflet's for the same scale. A view saved by the Leaflet
  // map (no "gl") is moved down one level once.
  let v0 = store.get("view", null);
  if (v0 && !v0.gl) v0 = { ...v0, z: Math.max(0, v0.z - 1), gl: 1 };
  // dark map in dark themes: colour of --bg decides (canvas resolves any CSS colour format)
  let styleMode = store.get("style", "auto");
  function bgLum() {
    try {
      const c = document.createElement("canvas"); c.width = c.height = 1;
      const x = c.getContext("2d");
      x.fillStyle = "#808080"; x.fillStyle = getComputedStyle(document.body).backgroundColor;
      x.fillRect(0, 0, 1, 1);
      const d = x.getImageData(0, 0, 1, 1).data;
      return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255;
    } catch { return 1; }
  }
  const wantDark = () => styleMode === "dark" || (styleMode === "auto" && bgLum() < 0.45);
  // The dark style is recoloured on the server (shell/maps.mjs buildStyle), the same look the dark PNG tiles had (#91).
  const styleUrl = (dark) => "/api/maps/style.json" + (dark ? "?dark=1" : "");
  let styleDark = wantDark();
  document.documentElement.classList.toggle("dark", styleDark);

  let map = null;
  try {
    maplibregl.setWorkerCount(3);
    // First open with no saved view: the whole world until initialPosition() moves to where the phone is (no fixed home
    // town in the code; every phone that runs this starts the same).
    map = new maplibregl.Map({
      container: "map", style: styleUrl(styleDark), attributionControl: false,
      center: v0 ? [v0.lon, v0.lat] : [0, 25], zoom: v0 ? v0.z : 1, bearing: (v0 && v0.b) || 0, pitch: (v0 && v0.p) || 0,
      maxZoom: 19.5, maxPitch: 70, fadeDuration: 150, refreshExpiredTiles: false, clickTolerance: 4,
      // pinch, rotate, two-finger tilt, fling, double tap, two-finger tap and double-tap-and-drag are MapLibre's own
      // handlers (touchZoomRotate, touchPitch, dragPan inertia, doubleClickZoom's tap and tap-drag zoom)
      dragRotate: true, touchPitch: true, pitchWithRotate: true, keyboard: false,
      // the style's URLs are paths on this server; tiles are fetched from a worker, which cannot resolve a bare path
      transformRequest: (url) => ({ url: new URL(url, location.href).href }),
    });
  } catch (e) {
    $("map").innerHTML = '<div class="nogl">The map could not start: this screen has no WebGL. Search, saved places and directions still work.</div>';
  }
  const GL = !!map;
  if (!GL) {    // a stand-in with the calls the rest of the app makes, so search and the sheets still work without WebGL
    const noop = () => stub;
    const stub = { on: noop, once: noop, off: noop, easeTo: noop, flyTo: noop, jumpTo: noop, fitBounds: noop, resize: noop, getZoom: () => 2,
      getBearing: () => 0, getPitch: () => 0, getCenter: () => ({ lng: 0, lat: 0 }), getSource: () => null, getLayer: () => null, isStyleLoaded: () => false,
      unproject: () => ({ lng: 0, lat: 0 }), getContainer: () => $("map"), touchZoomRotate: { enable: noop }, setStyle: noop };
    map = stub;
  }
  const ll = (lat, lon) => [lon, lat];            // MapLibre takes [lon, lat]
  if (GL) {
    map.addControl(new maplibregl.ScaleControl({ unit: imperial ? "imperial" : "metric", maxWidth: 110 }), "bottom-left");
    // The OSM licence wants visible credit: the attribution stays open (not the compact "i" button)
    map.addControl(new maplibregl.AttributionControl({ compact: false }), "bottom-right");
  }
  let tileErr = 0;
  let tileOkAt = Date.now();
  let lastErr = "";
  map.on("error", (e) => {
    lastErr = String((e && e.error && (e.error.message || e.error)) || "").slice(0, 120);
    if (e && (e.tile || e.sourceId)) { tileErr++; setTimeout(refreshStatus, 4500); }
  });
  map.on("sourcedata", (e) => { if (e.tile && e.isSourceLoaded !== undefined) { tileOkAt = Date.now(); if (tileErr) { tileErr = 0; refreshStatus(); } } });
  map.on("moveend", () => {
    const c = map.getCenter();
    store.set("view", { lat: c.lat, lon: c.lng, z: +map.getZoom().toFixed(2), b: +map.getBearing().toFixed(1), p: +map.getPitch().toFixed(1), gl: 1 });
  });
  map.on("rotate", drawCompass); map.on("pitch", drawCompass);
  map.on("style.load", () => { addOverlays(); drawCompass(); });

  // Compass: shown once the map is turned or tilted; a tap turns it back to north and flat (Google and Apple do the same).
  const cmp = $("compass");
  function drawCompass() {
    const b = map.getBearing(), p = map.getPitch();
    const show = GL && (Math.abs(b) > 0.5 || p > 0.5 || hdgUp);
    if (cmp.hidden === show) cmp.hidden = !show;
    if (show) cmp.firstChild.style.transform = `rotate(${-b}deg)`;
  }
  cmp.onclick = () => {
    if (hdgUp) { hdgUp = false; drawLoc(); }
    map.easeTo({ bearing: 0, pitch: 0, duration: 450 });
  };

  function applyStyle() {
    const dark = wantDark();
    document.documentElement.classList.toggle("dark", dark);
    if (GL && dark !== styleDark) { styleDark = dark; map.setStyle(styleUrl(dark), { diff: false }); }   // style.load puts the overlays back
    barColor(dark ? "#1d2024" : "#e8e6df");
    $("bstyle").title = "Map style: " + styleMode;
  }
  function barColor(c) {
    if (nav) return;
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement("meta"); m.name = "theme-color"; document.head.append(m); }
    if (m.content !== c) m.content = c;
  }
  $("bstyle").onclick = () => {
    styleMode = styleMode === "auto" ? "dark" : styleMode === "dark" ? "light" : "auto";
    store.set("style", styleMode); applyStyle();
    toast("Map style: " + (styleMode === "auto" ? "follows the theme" : styleMode));
  };

  // ---------------------------------------------------------------- overlays (accuracy ring, route lines)
  // GeoJSON sources and layers the app draws over the style; a style change (dark, light) drops them and
  // style.load adds them back from the data kept here.
  const EMPTY = { type: "FeatureCollection", features: [] };
  let accData = EMPTY, routeData = EMPTY;
  function addOverlays() {
    if (!GL || map.getSource("rt")) return;
    const firstLabel = (map.getStyle().layers.find((l) => l.type === "symbol") || {}).id;
    map.addSource("rt", { type: "geojson", data: routeData });
    map.addSource("acc", { type: "geojson", data: accData });
    // routes go under the labels, like Google's; the other routes grey, the chosen one blue with a darker edge
    map.addLayer({ id: "rt-alt", type: "line", source: "rt", filter: ["==", ["get", "sel"], false], layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#7a8699", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 4, 16, 8], "line-opacity": 0.85 } }, firstLabel);
    map.addLayer({ id: "rt-edge", type: "line", source: "rt", filter: ["==", ["get", "sel"], true], layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#0d47a1", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 6, 16, 12] } }, firstLabel);
    map.addLayer({ id: "rt-main", type: "line", source: "rt", filter: ["==", ["get", "sel"], true], layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#1a73e8", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 4, 16, 8] } }, firstLabel);
    map.addLayer({ id: "acc-fill", type: "fill", source: "acc", paint: { "fill-color": ["get", "c"], "fill-opacity": 0.12 } });
    map.addLayer({ id: "acc-line", type: "line", source: "acc", paint: { "line-color": ["get", "c"], "line-width": 1, "line-opacity": 0.6 } });
  }
  const setData = (id, d) => { const src = GL && map.getSource(id); if (src) src.setData(d); };
  // a circle of radius metres as a 48-point polygon (good to well under a pixel at the sizes an accuracy ring has)
  function circle(lat, lon, r) {
    const pts = [], dLat = r / 111320, dLon = r / (111320 * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
    for (let i = 0; i <= 48; i++) { const a = (i / 48) * 2 * Math.PI; pts.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]); }
    return pts;
  }
  // [lat, lon] geometry (the server's) as a GeoJSON line
  const line = (g, props) => ({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: g.map((p) => [p[1], p[0]]) } });
  function bounds(g) {
    const b = new maplibregl.LngLatBounds();
    for (const p of g) b.extend([p[1], p[0]]);
    return b;
  }

  const toast = (t) => PK.toast(t, 2200);

  // ---------------------------------------------------------------- saved places
  let saved = { home: null, work: null, favorites: [], recents: [] };
  async function loadPlaces() { try { const j = await api("/api/maps/places"); if (j.ok) { saved = j; drawChips(); } } catch {} }
  async function placesOp(body) { try { const j = await api("/api/maps/places", body); if (j.ok) { saved = j; drawChips(); } return j; } catch { toast("Could not save"); return { ok: false }; } }
  const same = (a, b) => a && b && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lon - b.lon) < 1e-5;
  const favOf = (p) => saved.favorites.find((f) => same(f, p));

  function drawChips() {
    const c = $("chips");
    c.textContent = "";
    const add = (icon, label, fn, cls) => { const b = document.createElement("button"); b.className = cls || ""; b.innerHTML = ic(icon) + esc(label); b.onclick = fn; c.append(b); };
    add("home", saved.home ? "Home" : "Set home", () => (saved.home ? pick(saved.home) : setNew("home")), saved.home ? "" : "dim");
    add("work", saved.work ? "Work" : "Set work", () => (saved.work ? pick(saved.work) : setNew("work")), saved.work ? "" : "dim");
    for (const f of saved.favorites.slice(0, 6)) add("star", f.name, () => pick(f));
  }
  function setNew(kind) { openPanel(); panelMode = { kind: "set", which: kind }; $("q").placeholder = "Search for your " + kind + " address"; renderPanel(); }

  // ---------------------------------------------------------------- location
  let me = null;                    // {lat, lon, acc, approx, t}
  let dot = null;
  let follow = false;               // false | true (centred) | "free"
  let hdgUp = false;                // following with the map turned to where the phone points (compass), or the route's way while navigating
  let seq = 0, fixAt = 0, firstFixAt = 0, gpsSince = 0, locOff = false, locDenied = false, heading = null, hSeq = 0, lastCenterAt = 0;

  function showMe(lat, lon, acc, approx) {
    me = { lat, lon, acc, approx, t: Date.now() };
    if (!dot && GL) {
      const el = document.createElement("div");
      el.className = "me"; el.innerHTML = '<div class="cone"></div><div class="dotx"></div>';
      // flat on the map, turned with it: the cone's own rotation is the compass heading from north
      dot = new maplibregl.Marker({ element: el, rotationAlignment: "map", pitchAlignment: "map" }).setLngLat(ll(lat, lon)).addTo(map);
    } else if (dot) dot.setLngLat(ll(lat, lon));
    if (dot) dot.getElement().classList.toggle("approx", !!approx);
    const c = approx ? "#8a94a3" : "#2f7de1";
    accData = { type: "FeatureCollection", features: [{ type: "Feature", properties: { c }, geometry: { type: "Polygon", coordinates: [circle(lat, lon, acc || 20)] } }] };
    setData("acc", accData);
  }
  function drawHeading() {
    const el = dot && dot.getElement();
    if (!el) return;
    el.classList.toggle("hd", heading != null && !!follow);
    const c = el.querySelector(".cone");
    if (c && heading != null) c.style.transform = `rotate(${heading}deg)`;
    if (hdgUp && follow === true && !nav && heading != null && Math.abs(((heading - map.getBearing() + 540) % 360) - 180) > 3) map.easeTo({ bearing: heading, duration: 500 });
  }
  // the locate button: off, following (north up), following turned with the compass
  function drawLoc() {
    const b = $("loc");
    b.classList.toggle("on", follow === true); b.classList.toggle("free", follow === "free"); b.classList.toggle("hdg", follow === true && hdgUp);
    b.innerHTML = follow === true && hdgUp ? '<img src="img/heading.png" alt="">' : follow ? ic("locfill") : ic("loc");
    b.setAttribute("aria-label", follow === true && hdgUp ? "Stop following" : follow === true ? "Turn the map with the compass" : "My location");
    // a pinch while following zooms around the blue dot, so the map stays on you
    if (GL) map.touchZoomRotate.enable(follow === true ? { around: "center" } : undefined);
    drawCompass();
  }

  async function getFix(maxAge, wait) { return api("/api/location/fix", { maxAge, wait }); }
  // The camera on the blue dot: while navigating tilted and turned to the road ahead, with the dot low on the screen.
  function centerOnMe(first) {
    if (!me) return;
    const z = Math.max(map.getZoom(), nav ? 16 : 15);
    const cam = { center: ll(me.lat, me.lon), zoom: first ? z : map.getZoom() };
    if (nav) { cam.zoom = Math.max(map.getZoom(), 16); cam.pitch = 50; cam.offset = [0, Math.round(innerHeight * 0.22)]; const c = courseAt(); if (c != null) cam.bearing = c; }
    else if (hdgUp && heading != null) cam.bearing = heading;
    if (first) map.jumpTo(cam); else map.easeTo({ ...cam, duration: 800, easing: (t) => t });
  }
  async function loop(my) {
    let first = true;
    gpsSince = Date.now(); refreshStatus();
    while (follow && my === seq && !document.hidden) {
      let j = null;
      try { j = await getFix(first ? 5 : 0, first ? 90 : 20); } catch { j = null; }
      if (my !== seq) return;
      if (j && j.source === "off") { locOff = true; stop(); refreshStatus(); return; }
      if (j && j.code === "denied") { locDenied = true; stop(); refreshStatus(); return; }
      locOff = false; locDenied = false;
      if (j && j.fix) {
        if (!fixAt) firstFixAt = Date.now();
        fixAt = Date.now();
        showMe(j.fix.lat, j.fix.lon, j.fix.accuracy_m, false);
        $("loc").classList.remove("wait");
        if (nav) navUpdate();
        if (follow === true) { centerOnMe(first); lastCenterAt = Date.now(); }
        first = false;
      } else if (!j) await new Promise((r) => setTimeout(r, 3000));
      refreshStatus();
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  async function compassLoop(my) {
    while (follow && my === hSeq && !document.hidden) {
      try { const j = await api("/api/maps/heading"); heading = j.heading; drawHeading(); } catch { heading = null; }
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  function stop() {
    follow = false; hdgUp = false; seq++; hSeq++; heading = null; drawHeading();
    $("loc").classList.remove("wait"); drawLoc();
    refreshStatus();
  }
  function start() {
    follow = true; fixAt = 0; locOff = false;
    drawLoc(); $("loc").classList.add("wait");
    if (me && !me.approx) map.easeTo({ center: ll(me.lat, me.lon), zoom: Math.max(map.getZoom(), 15), duration: 600 });
    loop(++seq); compassLoop(++hSeq);
  }
  $("loc").onclick = () => {
    if (!follow) start();
    else if (follow === "free") { follow = true; drawLoc(); centerOnMe(false); if (me && !nav) map.easeTo({ center: ll(me.lat, me.lon), zoom: Math.max(map.getZoom(), 15), duration: 600 }); }
    else if (nav) return;
    else if (!hdgUp && heading != null) { hdgUp = true; drawLoc(); drawHeading(); }
    else { const was = hdgUp; stop(); if (was) map.easeTo({ bearing: 0, pitch: 0, duration: 450 }); }
  };
  // A finger that pans the map leaves the blue dot (the button turns into "back to me"); a pinch or a turn does not.
  map.on("dragstart", () => { if (follow === true) { follow = "free"; hdgUp = false; drawLoc(); } });
  // Hidden (screen off, app left): both loops end so the GPS and the compass can stop; shown again they resume.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (follow) { seq++; hSeq++; } navAwake(false); }
    else { if (follow) { loop(++seq); compassLoop(++hSeq); } if (nav) navAwake(true); applyStyle(); }
  });
  addEventListener("pagehide", () => { follow = false; seq++; hSeq++; navAwake(false); });

  // First look without touching the GPS: the best position the phone already knows (last fix, Wi-Fi, internet provider).
  async function initialPosition() {
    try {
      const j = await api("/api/location/here");
      if (j.code === "denied") locDenied = true;
      const h = j.here;
      if (j.ok && h && !follow) {
        locOff = !!h.locationOff;
        showMe(h.lat, h.lon, h.accuracy_m, h.approx || h.source === "ip");
        me.source = h.source; me.ageS = h.ageS;
        if (!v0) map.jumpTo({ center: ll(h.lat, h.lon), zoom: h.approx ? 10 : 14 });
      }
    } catch {}
    refreshStatus();
  }

  // ---------------------------------------------------------------- status chip
  let statusT = 0;
  function refreshStatus() {
    const e = $("status");
    let msg = "", warn = false;
    if (navigator.onLine === false || (tileErr >= 6 && Date.now() - tileOkAt > 4000)) { msg = navigator.onLine === false ? "Offline. Places you have seen on the map still show; search and directions need a connection." : "Map tiles are not loading. Areas you have not viewed before may stay blank while offline."; warn = true; }
    else if (locOff && follow !== false) msg = "Location is off. Turn it on in Settings > Location.", warn = true;
    else if (locDenied) msg = "Maps is not allowed to use your location. Change it in Settings > Location.", warn = true;
    else if (locOff && me && me.approx) { msg = "Location is off. The blue dot is a rough guess from your internet provider."; warn = true; }
    else if (follow && !fixAt) { const s = Math.round((Date.now() - gpsSince) / 1000); msg = "Looking for GPS, " + s + " s. Near a window it takes 10 to 20 seconds."; }
    else if (follow && me && !me.approx) { const age = (Date.now() - fixAt) / 1000; if (age > 25) { msg = "GPS signal lost, " + Math.round(age) + " s ago. Showing the last position."; warn = true; } else if (!nav && Date.now() - firstFixAt < 6000) msg = "Accurate to " + Math.round(me.acc || 0) + " m"; }
    else if (!follow && me && me.approx && !nav && me.t && Date.now() - me.t < 60000) msg = me.source === "ip" ? "Rough position from your internet provider. Tap the locate button for GPS." : "Last known position. Tap the locate button for GPS.";
    e.hidden = !msg; e.textContent = msg; e.className = warn ? "warn" : "";
    clearTimeout(statusT);
    if (msg && !warn && !(follow && !fixAt)) statusT = setTimeout(() => { e.hidden = true; }, 5000);
    if (follow && !fixAt) statusT = setTimeout(refreshStatus, 1000);
  }
  addEventListener("online", refreshStatus); addEventListener("offline", refreshStatus);

  // ---------------------------------------------------------------- places on the map
  let pinMk = null, fromMk = null;
  function pinAt(lat, lon, cls = "") {
    if (!GL) return null;
    const el = document.createElement("div");
    el.className = "pin " + cls; el.innerHTML = "<i></i>";
    return new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(ll(lat, lon)).addTo(map);
  }
  function setPin(p) { clearPin(); pinMk = pinAt(p.lat, p.lon, favOf(p) ? "fav" : ""); }
  function clearPin() { if (pinMk) { pinMk.remove(); pinMk = null; } }

  let view = "map", place = null, pSeq = 0;
  function body(cls) { document.body.classList.toggle("sheetup", cls === "sheet"); document.body.classList.toggle("panelup", cls === "panel"); }
  const sheet = $("sheet");
  new ResizeObserver(() => { document.documentElement.style.setProperty("--sh", sheet.hidden ? "0px" : sheet.offsetHeight + "px"); }).observe(sheet);
  function closeSheet() { sheet.hidden = true; sheet.textContent = ""; document.documentElement.style.setProperty("--sh", "0px"); body(null); }

  // Select a place: pin, card and the map moves to it.
  function selectPlace(p, opts = {}) {
    place = p; view = "place"; pSeq++;
    setPin(p);
    if (!opts.keep) {
      // a smooth flight there (zooming out and in on a long way, like Google's); the pin sits above the sheet
      if (p.bbox && !opts.dropped) map.fitBounds([[p.bbox[1], p.bbox[0]], [p.bbox[3], p.bbox[2]]], { maxZoom: 16, padding: { top: 120, bottom: 280, left: 24, right: 24 }, bearing: map.getBearing(), duration: 1400 });
      else map.flyTo({ center: ll(p.lat, p.lon), zoom: Math.max(map.getZoom(), 14), offset: [0, -110], speed: 1.6, curve: 1.42 });
    }
    drawPlace();
  }
  function pick(p) { closePanel(); placesOp({ action: "recent", place: { name: p.name, lat: p.lat, lon: p.lon, address: p.address || p.sub || "" } }); selectPlace({ name: p.name, address: p.address || p.sub || "", lat: p.lat, lon: p.lon, bbox: p.bbox }); }

  function osmUrl(p) { return `https://www.openstreetmap.org/?mlat=${p.lat.toFixed(6)}&mlon=${p.lon.toFixed(6)}#map=17/${p.lat.toFixed(6)}/${p.lon.toFixed(6)}`; }
  const coords = (p) => p.lat.toFixed(5) + ", " + p.lon.toFixed(5);

  const prow = (id, icon, label, value) => `<button class="pk-row" id="${id}"><span class="ri">${ic(icon)}</span><span class="pk-main"><span class="pk-label">${esc(label)}</span></span>${value ? `<span class="pk-value">${esc(value)}</span>` : ""}</button>`;
  function drawPlace() {
    const p = place;
    body("sheet");
    sheet.hidden = false;
    const fav = favOf(p), isHome = same(saved.home, p), isWork = same(saved.work, p);
    const away = me && !me.approx ? fmtDist(dist([me.lat, me.lon], [p.lat, p.lon])) + " from you" : me ? "About " + fmtDist(dist([me.lat, me.lon], [p.lat, p.lon])) + " from your rough position" : "";
    sheet.innerHTML = `<div class="sh-head"><div class="t"><h2>${esc(p.name)}</h2><p>${esc(p.address || (p.loading ? "Looking up the address..." : ""))}</p>${away ? `<p>${esc(away)}</p>` : ""}</div><button class="pk-ib" id="pc" aria-label="Close">${ic("close")}</button></div>
      <div class="acts"><button class="pri" id="pdir">${ic("dir")}Directions</button><button id="pfav" class="${fav ? "on" : ""}">${ic("star")}${fav ? "Saved" : "Save"}</button><button id="psh">${ic("share")}Share</button></div>
      <div class="list pk-group">
        ${prow("pcopy", "copy", "Copy coordinates", coords(p))}
        ${prow("pweb", "globe", "Open in browser")}
        ${prow("phome", "home", isHome ? "Remove as home" : "Set as home")}
        ${prow("pwork", "work", isWork ? "Remove as work" : "Set as work")}
      </div>`;
    $("pc").onclick = clearAll;
    $("pdir").onclick = () => startRoute(p);
    $("pfav").onclick = async () => { const f = favOf(p); if (f) await placesOp({ action: "remove-fav", id: f.id }); else await placesOp({ action: "add-fav", place: p }); setPin(p); drawPlace(); };
    $("psh").onclick = () => api("/api/share/sheet", { text: `${p.name}${p.address ? "\n" + p.address : ""}\n${osmUrl(p)}`, url: osmUrl(p), title: p.name }).then((j) => { if (j && j.ok === false) toast("Could not open the share sheet"); }).catch(() => toast("Could not open the share sheet"));
    $("pcopy").onclick = () => api("/api/maps/copy", { text: coords(p) }).then((j) => { if (!j.ok) toast("Could not copy"); });     // success: the system Copied chip (#198)
    $("pweb").onclick = () => api("/api/open", { url: osmUrl(p) });
    $("phome").onclick = async () => { await placesOp(isHome ? { action: "clear-home" } : { action: "set-home", place: p }); toast(isHome ? "Home removed" : "Home set"); drawPlace(); };
    $("pwork").onclick = async () => { await placesOp(isWork ? { action: "clear-work" } : { action: "set-work", place: p }); toast(isWork ? "Work removed" : "Work set"); drawPlace(); };
  }
  function clearAll() { view = "map"; place = null; clearPin(); clearRoute(); closeSheet(); }

  // Long press drops a pin and looks up the address.
  async function dropPin(ll) {
    const p = { name: "Dropped pin", address: "", lat: ll.lat, lon: ll.lng, loading: true };
    if (navigator.vibrate) try { navigator.vibrate(15); } catch {}
    closePanel(); clearRoute();
    selectPlace(p, { dropped: true, keep: true });
    const my = pSeq;
    try {
      const j = await api(`/api/maps/reverse?lat=${ll.lat}&lon=${ll.lng}`);
      if (my !== pSeq || !j.ok) return;
      const pl = j.place;
      place = { name: pl.name, address: pl.address, lat: ll.lat, lon: ll.lng };
    } catch { if (my !== pSeq) return; place = { ...p, loading: false, address: "No address found offline" }; }
    drawPlace();
  }
  // A pin needs one finger held still for 600 ms. A second finger at any point (a pinch, even one that rests before
  // it moves) cancels it, and no new hold starts until every finger has lifted (board #91: pinches dropped pins).
  // Pointers are counted in the capture phase on window, so the map's own handlers cannot hide a down or an up.
  let lpT = 0, lpXY = null, lpId = null, multi = false, suppressClick = 0;
  const downs = new Set();
  const mapEl = $("map");
  const lpCancel = () => { clearTimeout(lpT); lpT = 0; };
  addEventListener("pointerdown", (e) => {
    downs.add(e.pointerId);
    if (downs.size > 1) { multi = true; lpCancel(); return; }
    if (e.button > 0 || !e.isPrimary || multi || !mapEl.contains(e.target) || document.body.classList.contains("nav")) return;
    lpXY = [e.clientX, e.clientY]; lpId = e.pointerId;
    lpCancel();
    lpT = setTimeout(() => {
      lpT = 0;
      if (multi || downs.size !== 1 || !downs.has(lpId)) return;
      const r = mapEl.getBoundingClientRect();
      suppressClick = Date.now() + 600; dropPin(map.unproject([lpXY[0] - r.left, lpXY[1] - r.top]));
    }, 600);
  }, true);
  addEventListener("pointermove", (e) => {
    if (lpT && (e.pointerId !== lpId || Math.hypot(e.clientX - lpXY[0], e.clientY - lpXY[1]) > 12)) lpCancel();
  }, true);
  for (const t of ["pointerup", "pointercancel"]) addEventListener(t, (e) => {
    downs.delete(e.pointerId);
    lpCancel();
    if (!downs.size) multi = false;
  }, true);
  // WebKit's touch events as a second witness: a pointer event lost on the way still leaves these
  addEventListener("touchstart", (e) => { if (e.touches.length > 1) { multi = true; lpCancel(); } }, { capture: true, passive: true });
  addEventListener("touchend", (e) => { if (!e.touches.length) { downs.clear(); multi = false; } }, { capture: true, passive: true });
  map.on("zoomstart", lpCancel); map.on("rotatestart", lpCancel); map.on("pitchstart", lpCancel); map.on("dragstart", lpCancel);
  map.on("click", (e) => {
    if (Date.now() < suppressClick) return;
    // a tap on (or within a finger of) a grey route picks it
    if (GL && routes.length > 1 && !nav && map.getLayer("rt-alt")) {
      const p = e.point, f = map.queryRenderedFeatures([[p.x - 14, p.y - 14], [p.x + 14, p.y + 14]], { layers: ["rt-alt"] })[0];
      if (f) { routeIdx = f.properties.i; route = routes[routeIdx]; route.from = routes[0].from; drawRoute(); return; }
    }
    if (!$("panel").hidden) return;
    $("q").blur();
    if (view === "place") clearAll();
  });

  // ---------------------------------------------------------------- search
  const panel = $("panel");
  let panelMode = { kind: "go" };    // go | set (which) | start (route start)
  let sugg = null, suggFor = "", sT = 0, sSeq = 0, searching = false;
  function openPanel() {
    panel.hidden = false; body("panel");
    $("sback").hidden = false; $("sicon").hidden = true;
    $("sclear").hidden = !$("q").value;
    renderPanel();
  }
  function closePanel() {
    panel.hidden = true; panelMode = { kind: "go" };
    $("q").value = ""; $("q").blur(); $("q").placeholder = "Search places and addresses";
    $("sback").hidden = true; $("sicon").hidden = false; $("sclear").hidden = true;
    sugg = null; sSeq++;
    body(sheet.hidden ? null : "sheet");
  }
  $("q").addEventListener("focus", openPanel);
  $("sback").onclick = () => { const m = panelMode; closePanel(); if (m.kind === "start" && route) drawRoute(); };
  $("sclear").onclick = () => { $("q").value = ""; $("sclear").hidden = true; sugg = null; sSeq++; renderPanel(); $("q").focus(); };
  $("q").addEventListener("input", () => {
    const v = $("q").value.trim();
    $("sclear").hidden = !v;
    clearTimeout(sT); sugg = null;
    if (v.length < 2) { sSeq++; renderPanel(); return; }
    sT = setTimeout(() => doSearch(v, true), 350);
  });
  $("sf").onsubmit = (e) => { e.preventDefault(); clearTimeout(sT); const v = $("q").value.trim(); if (v) { $("q").blur(); doSearch(v, false); } };

  function parseCoords(v) {
    const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(v);
    if (!m) return null;
    const lat = +m[1], lon = +m[2];
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { name: lat.toFixed(5) + ", " + lon.toFixed(5), address: "Coordinates", lat, lon } : null;
  }
  async function doSearch(v, suggest) {
    const c = parseCoords(v);
    if (c) { sugg = { list: [c], coord: true }; renderPanel(); return; }
    const my = ++sSeq;
    searching = true; if (!suggest) renderPanel();
    const at = me && !me.approx ? me : map.getCenter();
    const lat = at.lat, lon = at.lon ?? at.lng;
    let j;
    try { j = await api(`/api/maps/search?q=${enc(v)}&lat=${lat}&lon=${lon}${suggest ? "&suggest=1" : ""}`); } catch { j = { ok: false, offline: true, error: "Search needs a network connection." }; }
    if (my !== sSeq) return;
    searching = false;
    sugg = j.ok ? { list: j.results, q: v, full: !suggest } : { error: j.error || "Search failed.", offline: j.offline };
    renderPanel();
  }

  function rowEl(icon, title, sub, onclick, extra) {
    const b = document.createElement("div");
    b.className = "pk-row"; b.setAttribute("role", "button"); b.tabIndex = 0;
    b.innerHTML = `<span class="ic">${ic(icon)}</span><span class="pk-main"><div class="pk-label">${esc(title)}</div>${sub ? `<div class="pk-detail">${esc(sub)}</div>` : ""}</span>` + (extra && extra.d ? `<span class="pk-value">${esc(extra.d)}</span>` : "");
    b.onclick = onclick;
    if (extra && extra.remove) { const x = document.createElement("button"); x.className = "pk-ib"; x.innerHTML = ic("close"); x.setAttribute("aria-label", "Remove"); x.onclick = (e) => { e.stopPropagation(); extra.remove(); }; b.append(x); }
    return b;
  }
  const head = (t, action) => { const h = document.createElement("div"); h.className = "pk-section-h"; h.textContent = t; if (action) { const b = document.createElement("button"); b.className = "pk-link"; b.textContent = action[0]; b.onclick = action[1]; h.append(b); } return h; };
  // rows go into the current inset group (.pk-group); a section header or a message starts a new one
  let grp = null;
  const put = (row) => { if (!grp) { grp = document.createElement("div"); grp.className = "pk-group"; panel.append(grp); } grp.append(row); };
  const sect = (h) => { grp = null; panel.append(h); };
  const note = (t) => { grp = null; const d = document.createElement("div"); d.className = "pk-empty"; d.textContent = t; panel.append(d); };
  const away = (p) => (me ? fmtDist(dist([me.lat, me.lon], [p.lat, p.lon])) : "");

  function onChoose(p) {
    const m = panelMode;
    if (m.kind === "set") { placesOp({ action: m.which === "home" ? "set-home" : "set-work", place: p }); closePanel(); toast((m.which === "home" ? "Home" : "Work") + " set"); selectPlace({ name: p.name, address: p.address || p.sub || "", lat: p.lat, lon: p.lon }); return; }
    if (m.kind === "start") { closePanel(); routeStart = { name: p.name, lat: p.lat, lon: p.lon }; fetchRoute(); return; }
    pick(p);
  }
  function renderPanel() {
    panel.textContent = ""; grp = null;
    const mk = (p, icon) => rowEl(icon || "pin", p.name, p.sub || p.address || "", () => onChoose(p), { d: away(p) });
    if (panelMode.kind === "start" && !$("q").value.trim()) {
      put(rowEl("loc", "My Location", "Start where you are", () => { closePanel(); routeStart = null; fetchRoute(); }));
    }
    if (searching) { note("Searching..."); return; }
    if (sugg && sugg.error) { note(sugg.error + (sugg.offline ? " Saved places and recent searches still work." : "")); }
    else if (sugg) {
      if (!sugg.list.length) { note(sugg.full ? "Nothing found for \"" + sugg.q + "\"." : "Press search for more results."); }
      for (const p of sugg.list) put(mk(p));
      return;
    }
    if (panelMode.kind === "set") { note("Type an address and pick it from the list."); }
    const q = $("q").value.trim();
    if (q.length >= 2 && !sugg) { note("Searching..."); return; }
    if (panelMode.kind === "set") return;
    if (saved.home || saved.work) {
      sect(head("Places"));
      if (saved.home) put(rowEl("home", "Home", saved.home.address || saved.home.name, () => onChoose(saved.home), { d: away(saved.home) }));
      if (saved.work) put(rowEl("work", "Work", saved.work.address || saved.work.name, () => onChoose(saved.work), { d: away(saved.work) }));
    }
    if (saved.favorites.length) {
      sect(head("Favorites"));
      for (const f of saved.favorites) put(rowEl("star", f.name, f.address || "", () => onChoose(f), { d: away(f), remove: () => placesOp({ action: "remove-fav", id: f.id }).then(renderPanel) }));
    }
    if (saved.recents.length) {
      sect(head("Recent", ["Clear", async () => { if (await PK.confirm("Clear recent places?", { ok: "Clear", danger: true })) { await placesOp({ action: "clear-recents" }); renderPanel(); } }]));
      for (const r of saved.recents) put(rowEl("clock", r.name, r.sub || r.address || "", () => onChoose(r), { d: away(r), remove: () => placesOp({ action: "remove-recent", t: r.t }).then(renderPanel) }));
    }
    if (!panel.childElementCount) { note("Search for a place, an address or coordinates. Press and hold the map to drop a pin."); }
  }

  // ---------------------------------------------------------------- routes
  let route = null, routes = [], routeIdx = 0, mode = store.get("mode", "driving"), routeStart = null, rSeq = 0, steps = false;
  const MODES = [["driving", "Drive", "car"], ["walking", "Walk", "walk"], ["cycling", "Cycle", "bike"]];
  function showRoutes(list, sel) { routeData = { type: "FeatureCollection", features: list.map(([r, i]) => line(r.geometry, { i, sel: i === sel })) }; setData("rt", routeData); }
  function clearRoute() { showRoutes([], -1); routes = []; route = null; if (fromMk) { fromMk.remove(); fromMk = null; } steps = false; }

  function startRoute(p) { dest = p; routeStart = null; steps = false; view = "route"; fetchRoute(); }
  let dest = null;
  async function origin() {
    if (routeStart) return routeStart;
    if (me && !me.approx && Date.now() - me.t < 600000) return me;
    return null;
  }
  async function fetchRoute() {
    const my = ++rSeq;
    let from = await origin();
    drawRouteSheet({ loading: true });
    if (!from) {
      // Need a real position: ask for one fix (GPS runs until it arrives or 25 s pass).
      try { const j = await getFix(120, 25); if (j.fix) { showMe(j.fix.lat, j.fix.lon, j.fix.accuracy_m, false); from = me; } else if (j.source === "off") locOff = true; } catch {}
      if (my !== rSeq) return;
      if (!from && me) from = me;   // a rough position is better than none, the sheet says so
      if (!from) { drawRouteSheet({ error: locOff ? "Location is off, so there is no start point. Turn it on in Settings > Location or choose a start." : "No GPS fix yet. Choose a start point, or try again outside." }); return; }
    }
    let j;
    try { j = await api(`/api/maps/route?from=${from.lat},${from.lon}&to=${dest.lat},${dest.lon}&mode=${mode}`); } catch { j = { ok: false, offline: true, error: "Directions need a network connection." }; }
    if (my !== rSeq) return;
    if (!j.ok) { drawRouteSheet({ error: j.error || "No route found." }); return; }
    routes = j.routes; routeIdx = 0; route = routes[0];
    route.from = from;
    drawRoute();
  }
  function drawRoute() {
    showRoutes(routes.map((x, i) => [x, i]), routeIdx);
    const r = routes[routeIdx];
    if (fromMk) fromMk.remove();
    fromMk = routeStart ? pinAt(routeStart.lat, routeStart.lon, "from") : null;
    if (!pinMk && dest) setPin(dest);
    drawRouteSheet({});
    // the overview: north up and flat, the whole route between the search bar and the sheet (its real height)
    const bot = Math.min(innerHeight * 0.6, (sheet.hidden ? 0 : sheet.offsetHeight) + 30);
    map.fitBounds(bounds(r.geometry), { padding: { top: 130, bottom: bot, left: 40, right: 40 }, maxZoom: 16, bearing: 0, pitch: 0, duration: 1000 });
  }
  function drawRouteSheet(st) {
    view = "route"; body("sheet"); sheet.hidden = false;
    const startName = routeStart ? routeStart.name : "My Location";
    let h = `<div class="sh-head"><div class="t"><h2>Directions</h2></div><button class="pk-ib" id="rc" aria-label="Close">${ic("close")}</button></div>
      <div class="modes pk-seg">${MODES.map(([k, l, i]) => { const r = routes && route && k === mode ? route : null; return `<button data-m="${k}" class="${k === mode ? "pk-on" : ""}">${ic(i)}${r ? fmtDur(r.duration) : l}</button>`; }).join("")}</div>
      <div class="ends pk-group"><button class="pk-row" id="rfrom"><i></i><span class="pk-main"><span class="pk-label">${esc(startName)}</span></span><span class="pk-link">Change</span></button><button class="pk-row" id="rto"><i class="b"></i><span class="pk-main"><span class="pk-label">${esc(dest.name)}</span></span></button></div>`;
    if (st.loading) h += `<div class="err">Finding the way...</div>`;
    else if (st.error) h += `<div class="err">${esc(st.error)}</div><button class="pk-btn pk-block sheet-btn" id="rretry">Try again</button>`;
    else {
      const r = routes[routeIdx];
      if (routes.length > 1) h += `<div class="alts">${routes.map((x, i) => `<button data-r="${i}" class="pk-tb${i === routeIdx ? " pk-on" : ""}">${fmtDur(x.duration)} · ${fmtDist(x.distance)}</button>`).join("")}</div>`;
      const approx = !routeStart && me && me.approx ? `<div class="err">Starting from a rough position. Turn on GPS with the locate button for accurate directions.</div>` : "";
      h += `<div class="sum"><b>${fmtDur(r.duration)}</b><span>${fmtDist(r.distance)} · arrive ${clock(Date.now() + r.duration * 1000)}</span></div>${approx}
        <button class="pk-btn pk-primary pk-block sheet-btn" id="rstart">Start</button>
        <button class="pk-btn pk-block sheet-btn" id="rsteps">${steps ? "Hide steps" : "Show steps"}</button>`;
      if (steps) h += `<div class="steps pk-group">${r.steps.map((s, i) => `<button class="pk-row step" data-s="${i}"><span class="ar">${arrow(s)}</span><span class="pk-main"><span class="pk-label">${esc(s.text)}</span></span><span class="pk-value">${s.distance ? fmtDist(s.distance) : ""}</span></button>`).join("")}</div>`;
    }
    sheet.innerHTML = h;
    $("rc").onclick = () => { rSeq++; clearRoute(); if (dest) selectPlace(dest, { keep: true }); };
    $("rfrom").onclick = () => { panelMode = { kind: "start" }; $("q").placeholder = "Choose a starting point"; $("q").focus(); };
    $("rto").onclick = () => { if (dest) { const t = dest; if (routeStart) { const s = routeStart; routeStart = { name: t.name, lat: t.lat, lon: t.lon }; dest = s; setPin(dest); fetchRoute(); } } };
    for (const b of sheet.querySelectorAll(".modes button")) b.onclick = () => { mode = b.dataset.m; store.set("mode", mode); routes = []; route = null; showRoutes([], -1); fetchRoute(); };
    for (const b of sheet.querySelectorAll(".alts button")) b.onclick = () => { routeIdx = +b.dataset.r; route = routes[routeIdx]; route.from = routes[0].from; drawRoute(); };
    if ($("rretry")) $("rretry").onclick = fetchRoute;
    if ($("rstart")) $("rstart").onclick = beginNav;
    if ($("rsteps")) $("rsteps").onclick = () => { steps = !steps; drawRouteSheet({}); };
    for (const b of sheet.querySelectorAll(".step")) b.onclick = () => { const s = routes[routeIdx].steps[+b.dataset.s]; map.flyTo({ center: ll(s.at[0], s.at[1]), zoom: 16, offset: [0, -110], speed: 1.6 }); };
  }

  function arrow(s) {
    if (s.type === "arrive") return ic("flag");
    if (/roundabout|rotary/.test(s.type)) return ic("round");
    return `<svg class="i" viewBox="0 0 24 24" style="transform:rotate(${rot(s)}deg)"><path d="M12 20V5M6 11l6-6 6 6"/></svg>`;
  }
  const ROT = { straight: 0, "slight right": 45, right: 90, "sharp right": 135, uturn: 180, "sharp left": -135, left: -90, "slight left": -45 };
  const rot = (s) => (ROT[s.modifier] != null ? ROT[s.modifier] : 0);

  // ---------------------------------------------------------------- navigation
  let nav = null;      // {route, cum, snap, off, arrived, dest, voice: MapsVoice.Planner}
  let awakeT = 0;
  // voice: true keeps the speech voice loaded on the phone too, so a prompt does not wait for it.
  function navAwake(on) {
    clearInterval(awakeT); awakeT = 0;
    const ping = () => api("/api/maps/awake", { on: true, voice: voiceOn }).catch(() => {});
    if (on) { ping(); awakeT = setInterval(ping, 30000); }
    else api("/api/maps/awake", { on: false }).catch(() => {});
  }
  // Spoken directions (voice.js decides what and when; POST /api/maps/say speaks it with the assistant's voice on the
  // Navigation media role). The planner runs with the voice off too, so turning it on does not replay old prompts.
  let voiceOn = store.get("voice", true);
  function speak(text) {
    if (!voiceOn || !text || !nav) return;
    const n = nav;
    api("/api/maps/say", { text }).then((r) => {
      if (r.ok || r.busy || r.replaced || r.stopped || n.voiceErr || nav !== n) return;
      n.voiceErr = true;
      toast(/not installed/.test(r.error || "") ? "Spoken directions need a voice: none is installed." : "Spoken directions are unavailable right now.");
    }).catch(() => {});
  }
  function toggleVoice() {
    voiceOn = !voiceOn; store.set("voice", voiceOn);
    toast(voiceOn ? "Spoken directions on" : "Spoken directions off");
    if (nav) { navAwake(true); navUpdate(true); }
  }
  function cumulative(g) { const c = [0]; for (let i = 1; i < g.length; i++) c.push(c[i - 1] + dist(g[i - 1], g[i])); return c; }
  function beginNav() {
    if (!route) return;
    closePanel();
    nav = { route, cum: cumulative(route.geometry), snap: 0, off: 0, arrived: false, dest, t0: Date.now(),
      voice: window.MapsVoice ? new MapsVoice.Planner({ mode, imperial, destName: dest && dest.name }) : null };
    showRoutes([[route, routeIdx]], routeIdx);
    document.body.classList.add("nav");
    navAwake(true);
    closeSheet();
    if (!follow) start(); else if (follow === "free") $("loc").click();
    if (me && !me.approx) centerOnMe(false);
    navMeta(true);
    navUpdate(true, "start");
  }
  function navMeta(on) {
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement("meta"); m.name = "theme-color"; document.head.append(m); }
    if (on) { const c = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(); const d = document.createElement("canvas").getContext("2d"); d.fillStyle = c || "#2f7de1"; m.content = d.fillStyle; }
  }
  function endNav() {
    nav = null; navAwake(false);
    document.body.classList.remove("nav"); $("nav").hidden = true;
    stop(); applyStyle();
    clearAll();
    map.easeTo({ bearing: 0, pitch: 0, duration: 600 });
  }
  // The road's direction at the blue dot: from the snapped point to the route about 40 m on (degrees from north).
  function courseAt() {
    if (!nav) return null;
    const g = nav.route.geometry, c = nav.cum, i = nav.snap;
    let j = i + 1;
    while (j < g.length - 1 && c[j] - c[i] < 40) j++;
    if (j >= g.length) return null;
    const r = Math.PI / 180, a = g[i], b = g[j];
    const y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
    const x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  function nearest(g, ll, from, to) {
    let b = from, bd = Infinity;
    for (let i = from; i <= to; i++) { const d = dist(g[i], ll); if (d < bd) { bd = d; b = i; } }
    return [b, bd];
  }
  // initial: draw only (no position step); say: "start" or "reroute" for the first prompt of a route.
  function navUpdate(initial, say) {
    if (!nav) return;
    const g = nav.route.geometry, r = nav.route;
    if (me && !me.approx && !initial) {
      const ll = [me.lat, me.lon];
      let [i, d] = nearest(g, ll, nav.snap, Math.min(g.length - 1, nav.snap + 80));
      if (d > 60) { const w = nearest(g, ll, 0, g.length - 1); if (w[1] < d) { i = w[0]; d = w[1]; } }
      if (d > Math.max(50, (me.acc || 0) * 1.5)) { if (++nav.off >= 3 && !nav.rerouting) reroute(); } else { nav.off = 0; nav.snap = Math.max(nav.snap, i); }
    }
    const rem = nav.cum[g.length - 1] - nav.cum[nav.snap];
    const frac = nav.cum[g.length - 1] ? rem / nav.cum[g.length - 1] : 0;
    const remT = r.duration * frac;
    let ni = r.steps.findIndex((s) => s.i > nav.snap);
    if (ni < 0) ni = r.steps.length - 1;
    const s = r.steps[ni];
    const toNext = Math.max(0, nav.cum[Math.max(s.i, nav.snap)] - nav.cum[nav.snap]);
    if (rem < 30 && !initial && !nav.arrived) { nav.arrived = true; toast("You have arrived"); if (navigator.vibrate) try { navigator.vibrate([60, 60, 60]); } catch {} }
    if (nav.voice) {
      const v = nav.voice;
      speak(say === "start" ? v.start(r.steps, toNext) : say === "reroute" ? v.rerouted(r.steps, toNext) : initial ? null : v.update({ steps: r.steps, ni, toNext, arrived: nav.arrived }));
    }
    const n = $("nav"); n.hidden = false;
    n.innerHTML = `<div class="ar">${arrow(s)}</div><div><div class="d">${nav.arrived ? "Arrived" : fmtDist(toNext)}</div><div class="r">${esc(nav.arrived ? nav.dest.name : s.text)}</div></div>`;
    body("sheet"); sheet.hidden = false;
    sheet.innerHTML = `<div class="navbar"><div class="e"><b>${nav.arrived ? "You have arrived" : fmtDur(remT)}</b><span>${fmtDist(rem)} · ${clock(Date.now() + remT * 1000)}${me && me.acc > 60 ? " · weak GPS" : ""}</span></div><button class="pk-ib" id="nvoice" aria-label="${voiceOn ? "Turn spoken directions off" : "Turn spoken directions on"}" aria-pressed="${voiceOn}">${ic(voiceOn ? "vol" : "voloff")}</button><button class="pk-btn" id="nend">${nav.arrived ? "Done" : "End"}</button></div>`;
    $("nend").onclick = endNav;
    $("nvoice").onclick = toggleVoice;
  }
  async function reroute() {
    if (!nav || !me) return;
    nav.rerouting = true;
    try {
      const j = await api(`/api/maps/route?from=${me.lat},${me.lon}&to=${nav.dest.lat},${nav.dest.lon}&mode=${mode}`);
      if (nav && j.ok) {
        const r = j.routes[0];
        showRoutes([[r, 0]], 0);
        nav = { ...nav, route: r, cum: cumulative(r.geometry), snap: 0, off: 0, rerouting: false };
        toast("Rerouted"); navUpdate(true, "reroute");
        return;
      }
    } catch {}
    if (nav) { nav.rerouting = false; nav.off = -5; }
  }

  // ---------------------------------------------------------------- Back (left-edge swipe; app-kit.js chains it)
  // Search panel -> close it; navigation -> ask before ending; directions -> back to the place; place -> the map;
  // the map -> false (the shell closes the app).
  window.phoneBack = () => {
    if (!panel.hidden) { $("sback").click(); return true; }
    if (nav) { PK.confirm("End navigation?", { ok: "End", danger: true }).then((ok) => { if (ok && nav) endNav(); }); return true; }
    if (view === "route" && dest) { $("rc") ? $("rc").click() : clearAll(); return true; }
    if (view === "place" || !sheet.hidden) { clearAll(); return true; }
    return false;
  };

  // ---------------------------------------------------------------- frame timing (perf.js, board #319)
  // window.__mapsPerf(kind, seconds): moves the camera every frame the way a finger would (zoom in and out like a
  // pinch, turn, tilt, a long flight), for perf.js to time. Not used by the app itself.
  window.__mapsPerf = (kind, sec) => new Promise((done) => {
    if (!GL) return done(false);
    const c0 = { zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), center: map.getCenter() };
    if (kind === "fly") { map.flyTo({ center: [c0.center.lng + 0.6, c0.center.lat + 0.3], zoom: c0.zoom, duration: sec * 1000 }); setTimeout(() => { map.jumpTo(c0); done(true); }, sec * 1000 + 50); return; }
    const t0 = performance.now();
    const step = (t) => {
      const u = (t - t0) / 1000;
      if (u >= sec) { map.jumpTo(c0); return done(true); }
      const w = Math.sin(u * Math.PI);            // one cycle every 2 s
      if (kind === "zoom") map.jumpTo({ zoom: c0.zoom + 1.5 * w });
      else if (kind === "rotate") map.jumpTo({ bearing: c0.bearing + 90 * u });
      else if (kind === "pitch") map.jumpTo({ pitch: 30 + 30 * w });
      else if (kind === "pinch") map.jumpTo({ zoom: c0.zoom + 1.2 * w, bearing: c0.bearing + 25 * w });
      else if (kind === "pan") map.jumpTo({ center: map.unproject([innerWidth / 2 + 300 * Math.sin(u * 2), innerHeight / 2 + 200 * Math.cos(u * 2)]) });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });

  // window.__mapsDebug(): the map's load state for perf.js (perf=dbg), since an app frame's console is not in the journal
  window.__mapsDebug = () => {
    if (!GL) return { gl: false };
    const src = map.getSource("openmaptiles"), sc = src && map.style && map.style.sourceCaches && map.style.sourceCaches.openmaptiles;
    const tiles = sc ? Object.values(sc._tiles || {}) : [];
    return { styleLoaded: map.isStyleLoaded(), loaded: map.loaded(), layers: map.getStyle().layers.length, z: +map.getZoom().toFixed(2),
      tiles: tiles.length, tileStates: [...new Set(tiles.map((t) => t.state))].join("/"), tileErr, lastErr,
      webgl2: !!map.painter && !!map.painter.context && map.painter.context.gl instanceof WebGL2RenderingContext };
  };
  // window.__mapsPixelRatio(n): sets the canvas pixel ratio when n > 0 and returns the one before. For perf.js only.
  window.__mapsPixelRatio = (n) => {
    if (!GL) return 0;
    const was = map.getPixelRatio();
    if (n > 0 && n !== was) map.setPixelRatio(n);
    return was;
  };
  // window.__mapsRenderTimer(): times MapLibre's own render of each frame (style, placement, GL calls; not the
  // GPU's work) until the returned stop() gives the list in ms. For perf.js only.
  window.__mapsRenderTimer = () => {
    if (!GL || typeof map._render !== "function") return () => [];
    const own = map._render, times = [];
    map._render = function (...a) { const t = performance.now(); const r = own.apply(this, a); times.push(performance.now() - t); return r; };
    return () => { map._render = own; return times; };
  };

  // ---------------------------------------------------------------- start
  applyStyle();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", applyStyle, { once: true });   // after app-kit.js syncBar
  drawChips();
  loadPlaces();
  initialPosition();
  refreshStatus();
})();
