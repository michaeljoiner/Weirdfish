// Geolocation for sites in the phone browser (main world of the top frame, docs/GPS.md "Permissions").
// Chromium on Linux has no location provider of its own here (its network provider needs a Google key), so
// navigator.geolocation is answered by the phone: this shim asks cs.js, cs.js asks the extension's worker (bg.js), and
// the worker asks the phone server (POST /api/location/web) with the site's origin. The phone asks the owner the
// first time a site wants the location (While using, Only this time, Don't allow; Precise or Approximate) and
// remembers the answer per site (Settings > Location).
// watchPosition reads the phone's current answer every 5 s, only while the page is visible; the first read may
// start a short GPS run on the phone (rate limited there). Nothing runs on a page that never asks.
(() => {
  const geo = navigator.geolocation;
  if (!geo || window.__phoneGeo) return;
  window.__phoneGeo = true;
  let seq = 0, granted = null;
  const pending = new Map();
  addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.__phoneGeo !== "res") return;
    const f = pending.get(d.id);
    if (f) { pending.delete(d.id); f(d); }
  });
  const ask = (locate) => new Promise((res) => {
    const id = `${Date.now()}-${++seq}`;
    pending.set(id, res);
    postMessage({ __phoneGeo: "req", id, locate: !!locate }, location.origin === "null" ? "*" : location.origin);
    setTimeout(() => { if (pending.delete(id)) res({ ok: false, code: "timeout" }); }, 60000);
  });
  const ERR = { 1: "User denied Geolocation", 2: "Position unavailable", 3: "Timeout expired" };
  const err = (code) => ({ code, message: ERR[code], PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
  const position = (p) => {
    const coords = { latitude: p.lat, longitude: p.lon, accuracy: p.accuracy_m, altitude: p.altitude ?? null, altitudeAccuracy: null, heading: null, speed: null };
    coords.toJSON = () => ({ ...coords, toJSON: undefined });
    return { coords, timestamp: p.at || Date.now(), toJSON() { return { coords: coords.toJSON(), timestamp: this.timestamp }; } };
  };
  async function once(ok, fail, opts, locate) {
    const t = opts && opts.timeout > 0 && opts.timeout < 3e8 && granted ? opts.timeout : 0;   // the question itself is not timed
    const r = await (t ? Promise.race([ask(locate), new Promise((x) => setTimeout(() => x({ ok: false, code: "timeout" }), t))]) : ask(locate));
    if (r.ok && r.pos) { granted = true; try { ok(position(r.pos)); } catch (e) { setTimeout(() => { throw e; }); } return r.pos; }
    if (r.code === "denied" || r.code === "off") granted = false;
    if (typeof fail === "function") try { fail(err(r.code === "denied" || r.code === "off" ? 1 : r.code === "timeout" ? 3 : 2)); } catch (e) { setTimeout(() => { throw e; }); }
    return null;
  }
  const watches = new Map();
  let wid = 0;
  function poll(w) {
    clearTimeout(w.t);
    if (!watches.has(w.id)) return;
    if (document.hidden) { w.t = 0; return; }       // resumed by visibilitychange
    w.t = setTimeout(async () => {
      const p = await once((pos) => {
        const c = pos.coords, k = `${c.latitude},${c.longitude},${Math.round(c.accuracy)}`;
        if (k !== w.last && watches.has(w.id)) { w.last = k; w.ok(pos); }
      }, (e) => { if (watches.has(w.id) && e.code === 1) { watches.delete(w.id); w.fail && w.fail(e); } }, w.opts, false);
      if (p !== undefined) poll(w);
    }, 5000);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) for (const w of watches.values()) if (!w.t) poll(w); });
  const shim = {
    getCurrentPosition(ok, fail, opts) { once(ok, fail, opts, true); },
    watchPosition(ok, fail, opts) {
      const w = { id: ++wid, ok, fail, opts, last: "", t: 0 };
      watches.set(w.id, w);
      once((pos) => { const c = pos.coords; w.last = `${c.latitude},${c.longitude},${Math.round(c.accuracy)}`; ok(pos); },
        (e) => { if (e.code === 1) watches.delete(w.id); fail && fail(e); }, opts, true).then(() => poll(w));
      return w.id;
    },
    clearWatch(id) { const w = watches.get(id); if (w) { clearTimeout(w.t); watches.delete(id); } },
  };
  for (const k of Object.keys(shim)) {
    try { Object.defineProperty(Object.getPrototypeOf(geo), k, { value: shim[k], configurable: true, writable: true }); } catch (e) { /* frozen */ }
  }
  // navigator.permissions.query({name: "geolocation"}) follows the phone's answer as far as this page has seen it.
  const perms = navigator.permissions;
  if (perms && perms.query) {
    const q = perms.query.bind(perms);
    perms.query = (d) => d && d.name === "geolocation"
      ? Promise.resolve({ name: "geolocation", state: granted === true ? "granted" : granted === false ? "denied" : "prompt", onchange: null, addEventListener() {}, removeEventListener() {} })
      : q(d);
  }
})();
