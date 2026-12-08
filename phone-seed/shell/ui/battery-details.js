// Battery details panel for Settings > Battery (settings.js calls batteryDetails(h).load()).
// Shows level, status, charge rate with a speed label, time to full or left, charger input,
// battery temperature, health, cycles and a 24 h level chart, from GET /api/battery/details
// (shell/batterydetails.mjs). It refreshes every 3 s only while the Battery page is open and the
// page is visible; closing the page stops the timer. Colors via theme variables only; the only
// animated property is the transform of the level bar.

const CSS = `
.bd-hero { padding: calc(18px * var(--u)) calc(16px * var(--u)) calc(14px * var(--u)); }
.bd-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: calc(4px * var(--u)) calc(12px * var(--u)); }
.bd-level { font-size: calc(44px * var(--t)); font-weight: 600; letter-spacing: -0.03em; line-height: 1; font-variant-numeric: tabular-nums; }
.bd-status { font-size: calc(15px * var(--t)); color: var(--text-dim); text-align: right; margin-left: auto; }
.bd-bar { height: calc(8px * var(--u)); border-radius: var(--radius-pill, 999px); background: var(--border); margin-top: calc(14px * var(--u)); overflow: hidden; }
.bd-bar i { display: block; height: 100%; width: 100%; background: var(--accent); transform-origin: left center; transform: scaleX(0); transition: transform .6s ease; border-radius: inherit; }
.bd-bar.low i { background: var(--danger); }
.bd-big { display: flex; flex-wrap: wrap; gap: calc(12px * var(--u)) calc(24px * var(--u)); margin-top: calc(16px * var(--u)); }
.bd-big > div { min-width: 0; }
.bd-big b { display: block; font-size: calc(22px * var(--t)); font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
.bd-big span { display: block; font-size: calc(12.5px * var(--t)); color: var(--text-dim); margin-top: calc(2px * var(--u)); }
.bd-chart { padding: calc(12px * var(--u)) calc(16px * var(--u)) calc(14px * var(--u)); }
.bd-chart svg { width: 100%; height: calc(72px * var(--u)); display: block; overflow: visible; }
.bd-chart .ax { display: flex; justify-content: space-between; font-size: calc(11px * var(--t)); color: var(--text-dim); margin-top: calc(4px * var(--u)); }
`;

// shell/idled.py hold reasons, as the owner reads them
const HOLD = { charger: "the charger", inhibitor: "agent turns and apps", ssh: "SSH", audio: "audio", "screen recording": "screen recording" };

const TYPE = { C: "USB-C", PD: "USB-C PD", PD_PPS: "USB-C PD PPS", DCP: "Wall adapter", SDP: "USB port", CDP: "USB port", BrickID: "Fast charge adapter" };

export function fmtDur(s) {
  if (s == null || !(s > 0)) return null;
  const m = Math.max(1, Math.round(s / 60));
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  return h + " h" + (m % 60 ? " " + (m % 60) + " min" : "");      // "4 h", not "4 h " (the trim was on the minutes only)
}

// Chart geometry from history points [{t, l, c}] over the last 24 h: returns path strings,
// one for charging runs and one for the rest, in a 0..W by 0..H box (level 100 at the top).
export function chartPaths(hist, now, W = 300, H = 60) {
  const t0 = now - 24 * 3600 * 1000;
  const pts = (hist || []).filter((p) => p.t >= t0 && p.t <= now + 60000);
  const X = (t) => ((Math.min(t, now) - t0) / (now - t0)) * W;
  const Y = (l) => H - (Math.max(0, Math.min(100, l)) / 100) * H;
  const runs = { charge: "", use: "" };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (b.t - a.t > 3 * 3600 * 1000) continue;                  // a gap (phone was off): do not draw across it
    const k = b.c ? "charge" : "use";
    runs[k] += `M${X(a.t).toFixed(1)} ${Y(a.l).toFixed(1)}L${X(b.t).toFixed(1)} ${Y(b.l).toFixed(1)}`;
  }
  return { ...runs, count: pts.length };
}

export function batteryDetails(h) {
  const { api, el, row, cards, pages, root } = h;
  let timer = 0, busy = false, last = null;
  if (!document.getElementById("bd-style")) {
    const s = document.createElement("style");
    s.id = "bd-style";
    s.textContent = CSS;
    document.head.append(s);
  }
  const NS = "http://www.w3.org/2000/svg";
  const isOpen = () => !document.hidden && root.classList.contains("open") && pages.battery.el.classList.contains("open");

  // Static skeleton, filled by paint().
  const hero = el("div", "bd-hero");
  const level = el("div", "bd-level", "");
  const status = el("div", "bd-status", "");
  const top = el("div", "bd-top"); top.append(level, status);
  const bar = el("div", "bd-bar"); const fill = document.createElement("i"); bar.append(fill);
  const big = el("div", "bd-big");
  hero.append(top, bar, big);
  const rows = el("div");
  const chart = el("div", "bd-chart");
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 300 60"); svg.setAttribute("preserveAspectRatio", "none");
  const mk = (cls, stroke, op) => {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("fill", "none"); p.setAttribute("stroke", stroke); p.setAttribute("stroke-width", "2");
    p.setAttribute("stroke-linecap", "round"); p.setAttribute("vector-effect", "non-scaling-stroke");
    if (op) p.setAttribute("opacity", op);
    return p;
  };
  const grid = document.createElementNS(NS, "path");
  grid.setAttribute("d", "M0 30H300M0 0H300M0 60H300"); grid.setAttribute("stroke", "var(--border)");
  grid.setAttribute("stroke-width", "1"); grid.setAttribute("vector-effect", "non-scaling-stroke");
  const useP = mk("use", "var(--text-dim)"), chgP = mk("chg", "var(--accent)");
  svg.append(grid, useP, chgP);
  const ax = el("div", "ax"); ax.append(el("span", "", "24 h ago"), el("span", "", "now"));
  chart.append(svg, ax);

  function stat(b, label) { const d = el("div"); d.append(el("b", "", b), el("span", "", label)); return d; }

  function paint(d) {
    last = d;
    const card = cards.charging;
    if (!d || !d.ok) { card.textContent = ""; card.append(row("Battery details unavailable")); return; }
    if (!card.contains(hero)) { card.textContent = ""; card.append(hero, rows, chart); }
    level.textContent = d.level + "%";
    const st = d.status === "Charging" ? "Charging" : d.status === "Full" ? "Fully charged" : d.status === "Not charging" ? "Plugged in, not charging" : "On battery";
    status.textContent = d.stalled ? "Plugged in, not gaining charge" : st;
    fill.style.transform = "scaleX(" + Math.max(0.01, d.level / 100) + ")";
    bar.classList.toggle("low", d.status === "Discharging" && d.level <= 20);
    big.textContent = "";
    if (d.status === "Charging") {
      if (d.chargeW != null) big.append(stat(d.chargeW.toFixed(1) + " W", d.stalled ? "from the charger" : d.speed || "Charging"));
      const t = fmtDur(d.toFullSec);
      big.append(stat(d.stalled ? "Not rising" : t || "Estimating", d.stalled ? "level flat for 12 min or more" : "until full"));
    } else if (d.status === "Discharging") {
      if (d.drawW != null) big.append(stat(d.drawW.toFixed(1) + " W", "using now"));
      big.append(stat(fmtDur(d.toEmptySec) || "Estimating", "left at this rate"));
    }
    rows.textContent = "";
    const b = d.battery || {};
    const rs = [];
    if (d.charger) {
      const ch = d.charger;
      const vi = [ch.voltage != null ? ch.voltage.toFixed(1) + " V" : null, ch.current != null ? ch.current + " mA" : null].filter(Boolean).join(" at ");
      if (vi) rs.push(row("Charger input", vi, (TYPE[ch.type] || ch.type || "") + (ch.contract ? (ch.type ? ", " : "") + "offers " + ch.contract.voltage + " V" : "") || null));
      if (ch.limit != null) rs.push(row("Input limit", ch.limit + " mA"));
    }
    if (d.status === "Charging" && d.batteryW != null && d.chargeW != null) rs.push(row("Into the battery", d.batteryW.toFixed(1) + " W", "The rest runs the phone"));
    // USB connector temperature (two sensors in the port) and the overheat cut-off
    if (d.port && d.port.overheat) rs.push(row("USB port", "Too hot", d.port.overheat === 2 ? "Charging off until restart" : "Charging paused until it cools"));
    else if (d.port && d.port.tempC != null && d.plugged) rs.push(row("USB port", d.port.tempC.toFixed(1) + " °C"));
    if (b.tempC != null) rs.push(row("Temperature", b.tempC.toFixed(1) + " °C"));
    if (b.voltage != null) rs.push(row("Battery voltage", b.voltage.toFixed(2) + " V"));
    // Health from the cells' measured capacity (pack gauge Qmax), labelled as an estimate; the driver's "Good"
    // and the learned full charge are not shown as health: the learned value moves by hundreds of mAh (#673).
    if (b.healthBasis === "qmax") {
      rs.push(row("Health", "About " + b.healthPct + "%", "Estimate from what the cells hold: " + Math.min(...b.qmaxMah) + " of " + b.cellDesignMah + " mAh"));
    } else if (b.health) rs.push(row("Health", b.health, b.healthPct ? "About " + b.healthPct + "% of design capacity (estimate)" : null));
    if (b.percentLow) rs.push(row("Percent shown", "May read low", "The gauge counts a full charge as " + b.learnedCellMah +
      " mAh, the cells hold about " + Math.min(...b.qmaxMah) + ". The phone powers off by cell voltage, not by this number. One full charge cycle should fix it."));
    if (b.cycles != null) rs.push(row("Cycles", String(b.cycles)));
    // How much of the screen-off time since boot the phone slept, and what kept it awake (idled)
    const sl = d.sleep;
    if (sl && sl.screenOffNowS >= 600) {
      const pct = Math.min(100, Math.round((sl.asleepS / sl.screenOffNowS) * 100));
      const held = Object.entries(sl.held || {}).filter(([, s]) => s >= 60).sort((x, y) => y[1] - x[1]).slice(0, 3)
        .map(([k, s]) => (HOLD[k] || k) + " " + fmtDur(s)).join(", ");
      rs.push(row("Asleep with the screen off", pct + "%", (fmtDur(Math.min(sl.asleepS, sl.screenOffNowS)) || "under a minute") + " of " +
        fmtDur(sl.screenOffNowS) + " since restart" + (held ? ". Kept awake by " + held : "")));
    }
    // Battery lost with the screen off and no charger (idled reads the level at each screen change)
    // since the first measurement (kept across restarts), else since this restart
    const bo = (sl && sl.battOffTotal && sl.battOffTotal.s >= 1800) ? sl.battOffTotal : sl && sl.battOff;
    if (bo && bo.s >= 1800) {
      const since = bo.since ? "since " + new Date(bo.since * 1000).toLocaleDateString() : "since restart";
      rs.push(row("Screen off on battery", (bo.pct / (bo.s / 3600)).toFixed(1) + "% per hour",
        bo.pct + "% over " + fmtDur(bo.s) + " " + since));
    }
    rows.append(...rs);
    const c = chartPaths(d.history, d.at || Date.now());
    chart.hidden = c.count < 2;
    useP.setAttribute("d", c.use); chgP.setAttribute("d", c.charge);
  }

  // The screen dark (h.idle, the home page's idle(): document.hidden misses a dark screen, #131): no 3 s requests, a
  // look every 30 s instead, and the 3 s refresh again once it is lit.
  const idle = h.idle || (() => document.hidden);
  let doze = 0;
  const dozeCheck = () => { doze = 0; if (!isOpen()) return; if (idle()) doze = setTimeout(dozeCheck, 30000); else { refresh(); start(); } };
  async function refresh() {
    if (busy || !isOpen()) { if (!isOpen()) stop(); return; }
    if (idle()) { stop(); if (!doze) doze = setTimeout(dozeCheck, 30000); return; }
    busy = true;
    try { paint(await api("/api/battery/details")); } catch (e) { if (!last) paint(null); }
    busy = false;
  }
  function stop() { clearInterval(timer); timer = 0; }
  function start() { if (!timer) timer = setInterval(refresh, 3000); }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else if (isOpen()) { refresh(); start(); } });

  return {
    // Called by the Battery page loader. Returns false when the route is missing (old server).
    async load() {
      let d;
      try { d = await api("/api/battery/details"); } catch (e) { return false; }
      if (!d || d.ok === undefined) return false;
      paint(d);
      start();
      return true;
    },
    stop,
  };
}
