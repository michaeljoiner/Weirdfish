// Battery details: charge rate, charger input, time to full or left, level history.
//   GET /api/battery/details -> see compute() below; docs/API.md and docs/POWER.md ("Battery details").
// Nothing runs between requests. History is a small ring file (battery-history.json in STATE_DIR)
// that notifications.mjs feeds from its existing event driven battery poll (record(), one call per
// level or status change), so it costs no extra wakeups.
//
// qcom_battmgr values (tmp/ksrc/drivers/power/supply/qcom_battmgr.c) are not all trustworthy:
// the gauge reports one cell of a 2S pack (qcom,vbatt_num = 2); while charging, battery current_now
// reads 0 to 15 mA and power_now is a constant -14.27 W next to 2 W of USB input (measured on the
// phone 2026-10-16), and time_to_full_avg / time_to_empty_avg are constants (1800 / 3600 s). So
// the charging power shown is the charger INPUT (usb voltage x current), the pack rate comes from
// the level history or input x 0.85, and those battery fields are not used while charging.

import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, readJSON, readText, writeFileAtomic } from "./util.mjs";

const PS = process.env.PHONE_PS_DIR || "/sys/class/power_supply";
const HIST = process.env.PHONE_BAT_HISTORY || path.join(STATE_DIR, "battery-history.json");
const CELLS = 2;                       // qcom,vbatt_num = 2 (docs/POWER.md); voltage_now is per cell
const DESIGN_MAH = 4800;               // qcom,batt_capacity_mah = 0x12c0, used when charge_full is missing
// Each cell of the 2S pack is 2400 mAh (stock's 4800 is the two cells' sum). The pack gauge's Qmax per cell
// (oem_bcc, kernel patch 0109) is its measured chemical capacity; health is the weaker cell's Qmax over this.
const CELL_DESIGN_MAH = 2400;
const BCC = process.env.PHONE_BCC_FILE || "/sys/bus/auxiliary/devices/pmic_glink.power-supply.0/oem_bcc";
const DAY = 24 * 3600 * 1000;
const MAX_POINTS = 700;
// Sleep with the screen off, written by shell/idled.py: {screenOffNowS, asleepS, held: {reason: s}}
const DOZE = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-doze.json");

const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

// ---- sysfs ---------------------------------------------------------------------

// USB connector temperatures and the overheat protection (kernel patch 0040, qcom_battmgr module
// parameters): usbtemp = "L,R" in 0.001 C (INT_MIN when unreadable), usb_overheat 0 ok, 1 tripped,
// 2 latched after a second trip. null when the driver has no protection.
const BM = "/sys/module/qcom_battmgr/parameters";
export function readPort() {
  const t = readText(path.join(BM, "usbtemp"));
  if (!t) return null;
  const temps = t.split(",").map(Number).filter((v) => Number.isFinite(v) && v > -30000 && v < 100000);
  return { tempC: temps.length ? Math.round(Math.max(...temps) / 100) / 10 : null, overheat: Number(readText(path.join(BM, "usb_overheat"))) || 0 };
}

// Every qcom_battmgr sysfs read is a synchronous round trip to the ADSP (5 to 40 ms, serialized
// by the driver; perf lane, 2026-10-16), so a sync read of all ~22 fields blocked phone-server for
// about 250 ms on every Battery page refresh. Live fields are read with fs.promises so the event
// loop stays free; fields that are constant on this driver or change over days (health, cycles,
// capacities, time_to_*, charge type) are read at most every 10 minutes.
const fsp = fs.promises;
const readA = async (f) => { try { return (await fsp.readFile(f, "utf8")).trim(); } catch { return null; } };
const numA = async (f) => { const v = await readA(f); if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
// One read at a time: the driver serializes them anyway, and ~25 parallel reads would hold every
// libuv pool thread (other fs and crypto work queued behind the ADSP for ~250 ms).
const seq = async (thunks) => { const out = []; for (const t of thunks) out.push(await t()); return out; };
const SLOW_MS = 10 * 60000;
let slow = null, slowAt = 0;

async function readSlow(B) {
  if (slow && Date.now() - slowAt < SLOW_MS) return slow;
  const f = (k) => numA(path.join(B, k));
  const [health, chargeType, cycles, chargeFull, chargeDesign, energyFull, energyDesign, ttfA, ttfN, tteA, tteN, soh] = await seq([
    () => readA(path.join(B, "health")), () => readA(path.join(B, "charge_type")), () => f("cycle_count"), () => f("charge_full"),
    () => f("charge_full_design"), () => f("energy_full"), () => f("energy_full_design"), () => f("time_to_full_avg"),
    () => f("time_to_full_now"), () => f("time_to_empty_avg"), () => f("time_to_empty_now"), () => f("state_of_health")]);
  const oemT = readText(path.join(BM, "oplus_oem_gauge"));    // plain module parameter, no ADSP round trip
  const oem = oemT == null || oemT === "" ? null : /^(Y|1)/i.test(oemT.trim());
  const bcc = parseBcc(await readA(BCC));                     // one ADSP request (about 35 ms), world readable
  slow = { health, chargeType, cycles, chargeFull, chargeDesign, energyFull, energyDesign, ttf: ttfA ?? ttfN, tte: tteA ?? tteN, soh, oem, bcc };
  slowAt = Date.now();
  return slow;
}

export async function readRaw() {
  const B = path.join(PS, "qcom-battmgr-bat"), U = path.join(PS, "qcom-battmgr-usb");
  const ucsiName = ((await fsp.readdir(PS).catch(() => [])).find((d) => d.startsWith("ucsi-source-psy"))) || null;
  const C = ucsiName && path.join(PS, ucsiName);
  const hasUsb = fs.existsSync(U);
  const none = () => null;
  const [capacity, status, temp, voltage, current, power, st, usbOnline, usbV, usbI, usbLimit, usbTypeS, cOnline, cV, cI] = await seq([
    () => numA(path.join(B, "capacity")), () => readA(path.join(B, "status")), () => numA(path.join(B, "temp")),
    () => numA(path.join(B, "voltage_now")), () => numA(path.join(B, "current_now")), () => numA(path.join(B, "power_now")),
    () => readSlow(B),
    hasUsb ? () => numA(path.join(U, "online")) : none, hasUsb ? () => numA(path.join(U, "voltage_now")) : none,
    hasUsb ? () => numA(path.join(U, "current_now")) : none, hasUsb ? () => numA(path.join(U, "input_current_limit")) : none,
    hasUsb ? () => readA(path.join(U, "usb_type")) : none,
    C ? () => numA(path.join(C, "online")) : none, C ? () => numA(path.join(C, "voltage_now")) : none,
    C ? () => numA(path.join(C, "current_now")) : none]);
  const usbType = (usbTypeS || "").match(/\[([^\]]+)\]/)?.[1] || null;   // "Unknown SDP DCP CDP ACA C [PD] PD_DRP"
  return {
    capacity, status, health: st.health, chargeType: st.chargeType, temp, voltage, current, power,
    cycles: st.cycles, chargeFull: st.chargeFull, chargeDesign: st.chargeDesign, energyFull: st.energyFull, energyDesign: st.energyDesign,
    ttf: st.ttf, tte: st.tte, soh: st.soh, oem: st.oem, bcc: st.bcc,
    usb: hasUsb ? { online: usbOnline, voltage: usbV, current: usbI, limit: usbLimit, type: usbType } : null,
    ucsi: C ? { online: cOnline, voltage: cV, current: cI } : null,
    port: readPort(),
  };
}

// ---- history ring ----------------------------------------------------------------

export function loadHistory() { const h = readJSON(HIST, []); return Array.isArray(h) ? h : []; }

// Called by notifications.mjs on every battery event. Skips repeats inside 60 s unless level or
// status changed; trims to 24 h and MAX_POINTS.
export function record(level, status, now = Date.now(), file = HIST) {
  if (!Number.isFinite(level)) return;
  try {
    let h = readJSON(file, []);
    if (!Array.isArray(h)) h = [];
    const last = h[h.length - 1];
    const chg = status === "Charging" ? 1 : 0;
    if (last && last.l === level && last.c === chg && now - last.t < 600000) return;   // same state: one point per 10 min
    h.push({ t: now, l: level, c: chg });
    h = h.filter((p) => now - p.t <= DAY);
    if (h.length > MAX_POINTS) h = h.slice(-MAX_POINTS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(h));
  } catch { /* state dir not writable */ }
}

// ---- computations (pure) ------------------------------------------------------------

// True when the status says Charging but the level has not risen over 12 minutes or more of
// charging history (a weak or refusing charger: status alone is not proof, 2026-10-16).
export function stalled(hist, now, win = 45 * 60000) {
  const pts = [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const p = hist[i];
    if (p.c !== 1 || now - p.t > win) break;
    pts.unshift(p);
  }
  if (pts.length < 2) return false;
  const a = pts[0], b = pts[pts.length - 1];
  return b.t - a.t >= 12 * 60000 && now - b.t < 20 * 60000 && b.l <= a.l && a.l < 100;
}

export const speedLabel = (w) => (w == null ? null : w < 7.5 ? "Slow charging" : w > 18 ? "Fast charging" : "Charging");

// With qcom_battmgr's oplus_oem_gauge=1 (kernel patch 0086) the charge_* files are the SUM of both cells
// (counter 2 x rm, full 2 x fcc, design 4800000 = stock's DT); without it they are one cell's charge (design
// 4000000). Two series cells carry the same charge, so energy = one cell's mAh x both cells' voltage: the
// summed numbers must not be multiplied by CELLS again. The parameter is the sure signal; a design capacity of
// 4.5 Ah or more is the fallback (the generic path never reports that).
export function chargeSummed(r) {
  return r.oem === true || (r.oem == null && r.chargeDesign >= 4.5e6);
}

// oem_bcc text ("qmax_1=2277\nqmax_2=2256\n...raw=0x...") -> {qmax_1: 2277, ...}; {} when missing.
export function parseBcc(t) {
  const o = {};
  for (const line of String(t || "").split("\n")) {
    const m = line.trim().match(/^(\w+)=(-?\d+)$/);
    if (m) o[m[1]] = Number(m[2]);
  }
  return o;
}

// Health from the pack gauge's Qmax: the weaker cell over 2400 mAh, as a whole percent. The learned full charge
// (charge_full) is not used: it moved between 546 and 1445 mAh within days while Qmax stayed at about 95%
// (issue #311, #673). null when either cell's Qmax is missing or outside 500 to 3000 mAh.
export function qmaxHealth(bcc) {
  const q = [bcc?.qmax_1, bcc?.qmax_2];
  if (!q.every((v) => Number.isFinite(v) && v >= 500 && v <= 3000)) return null;
  const weak = Math.min(...q);
  return { pct: Math.min(100, Math.round((weak / CELL_DESIGN_MAH) * 100)), qmaxMah: q, weakMah: weak, cellDesignMah: CELL_DESIGN_MAH };
}

// Battery energy at 100 percent in Wh: energy_full if the driver has it, else charge_full (uAh) x
// per-cell voltage x cells (x 1 when charge_full is already the two-cell sum), else the design capacity.
export function packWh(r) {
  if (r.energyFull > 0) return r.energyFull / 1e6;
  const sum = chargeSummed(r);
  const mah = r.chargeFull > 0 ? r.chargeFull / 1000 : sum ? DESIGN_MAH : DESIGN_MAH / CELLS;
  const v = r.voltage > 3e6 && r.voltage < 4.6e6 ? r.voltage / 1e6 : 3.85;
  return (mah / 1000) * v * (sum ? 1 : CELLS);
}

// Watts the level has been moving at, from history points of the current state (charging or not)
// in the last `win` ms. Needs two points at least 1 percent and 90 s apart. Positive number.
export function slopeW(hist, charging, wh, now, win = 40 * 60000) {
  const c = charging ? 1 : 0;
  const pts = [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const p = hist[i];
    if (p.c !== c || now - p.t > win) break;
    pts.unshift(p);
  }
  if (pts.length < 2) return null;
  const a = pts[0], b = pts[pts.length - 1];
  const dp = Math.abs(b.l - a.l), dt = b.t - a.t;
  if (dp < 1 || dt < 90000) return null;
  if (charging ? b.l < a.l : b.l > a.l) return null;
  return (dp / 100) * wh / (dt / 3600000);
}

const inputW = (u) => (u && u.online === 1 && u.voltage > 3e6 && u.voltage < 25e6 && u.current > 0 ? (u.voltage / 1e6) * (u.current / 1e6) : null);

export function compute(r, hist, now = Date.now()) {
  const wh = packWh(r);
  const charging = r.status === "Charging";
  const full = r.status === "Full";
  const plugged = !!(r.usb && r.usb.online === 1) || charging || full;
  const inW = inputW(r.usb);
  // power_now on the 10T is stuck at one value (-14.27 W for minutes at 2 W of input, checked
  // 2026-10-16), so it is not used while charging; on battery only a positive reading counts.
  const batW = r.power != null && r.power > 0 ? r.power / 1e6 : null;
  const slope = slopeW(hist, charging, wh, now);

  let chargeW = null, source = null;
  if (charging) {
    if (inW != null) { chargeW = inW; source = "input"; }
    else if (slope != null) { chargeW = slope; source = "level"; }
  }
  // Rate the pack gains energy at, for the time to full.
  // The level history can jump a few percent at once (the gauge re-estimates after a rest), which made
  // the slope claim more power into the pack than the charger delivers: never more than 95% of the input.
  let packW = charging ? (slope ?? (inW != null ? inW * 0.85 : null)) : null;
  if (packW != null && inW != null && packW > inW * 0.95) packW = inW * 0.95;
  // Rate it loses energy at (screen on, apps, radios), for the time left.
  let drawW = null;
  if (!charging && !full) {
    if (slope != null) drawW = slope;
    else if (batW != null && batW >= 0.05 && batW <= 20) drawW = batW;
  }

  let ttf = null;
  if (charging && r.capacity != null && packW != null && packW >= 0.5) {
    const rest = 100 - r.capacity;
    const slow = Math.max(0, Math.min(rest, 100 - Math.max(r.capacity, 80)));   // the last 20 percent charge at about half speed
    const eff = rest + slow;
    ttf = Math.round(((eff / 100) * wh / packW) * 3600);
    if (ttf > 86400) ttf = null;
  }
  let tte = null;
  if (!charging && !full && r.capacity != null && drawW != null && drawW >= 0.05) {
    tte = Math.round(((r.capacity / 100) * wh / drawW) * 3600);
    if (tte > 14 * 86400) tte = null;
  }

  const designMah = r.chargeDesign > 0 ? r.chargeDesign / 1000 : null;
  const fullMah = r.chargeFull > 0 ? r.chargeFull / 1000 : null;
  // Health: the Qmax estimate when the pack gauge gives one, else the learned full over design, else the driver's.
  const qh = qmaxHealth(r.bcc);
  const learnedCellMah = fullMah ? (chargeSummed(r) ? fullMah / CELLS : fullMah) : null;
  const healthPct = qh ? qh.pct : designMah && fullMah ? Math.min(100, Math.round((fullMah / designMah) * 100)) : r.soh > 0 ? r.soh : null;
  const healthBasis = qh ? "qmax" : designMah && fullMah ? "learned" : r.soh > 0 ? "soh" : null;
  return {
    ok: r.capacity != null,
    level: r.capacity, status: full ? "Full" : charging ? "Charging" : plugged && r.status === "Not charging" ? "Not charging" : "Discharging",
    plugged,
    charger: plugged ? { type: r.usb?.type || null, voltage: round(r.usb?.voltage > 0 ? r.usb.voltage / 1e6 : null, 2), current: r.usb?.current > 0 ? Math.round(r.usb.current / 1000) : null,
      limit: r.usb?.limit > 0 ? Math.round(r.usb.limit / 1000) : null, contract: r.ucsi && r.ucsi.online === 1 && r.ucsi.voltage > 0 ? { voltage: round(r.ucsi.voltage / 1e6, 1) } : null } : null,
    chargeType: r.chargeType && !/^(n\/a|unknown|none)$/i.test(r.chargeType) ? r.chargeType : null,
    stalled: charging && stalled(hist, now),
    chargeW: round(chargeW), chargeSource: source, speed: charging ? speedLabel(chargeW) : null,
    batteryW: round(charging ? packW : drawW),
    drawW: round(drawW),
    toFullSec: ttf, toEmptySec: tte,
    battery: { voltage: round(r.voltage != null ? (r.voltage / 1e6) * CELLS : null, 2), tempC: r.temp != null ? round(r.temp / 10) : null, health: r.health,
      cycles: r.cycles, designMah: designMah && Math.round(designMah), fullMah: fullMah && Math.round(fullMah),
      healthPct, healthBasis, healthEstimate: healthPct != null,
      qmaxMah: qh ? qh.qmaxMah : null, cellDesignMah: qh ? qh.cellDesignMah : null,
      learnedCellMah: learnedCellMah && Math.round(learnedCellMah),
      // The shown percent is the gauge's remaining over its learned full charge: with that far below the cells'
      // Qmax, the percent falls faster than the charge does and reads low (docs/HARDWARE.md, "Battery").
      percentLow: !!(qh && learnedCellMah && learnedCellMah < 0.8 * qh.weakMah) },
    port: r.port || null,
    history: downsample(hist, now),
  };
}

export function downsample(hist, now, n = 120) {
  const h = hist.filter((p) => now - p.t <= DAY);
  if (h.length <= n) return h;
  const step = h.length / n;
  return Array.from({ length: n }, (_, i) => h[Math.min(h.length - 1, Math.floor(i * step))]).concat(h[h.length - 1]);
}

export async function handle(p, method) {
  if (p === "/api/battery/details" && method !== "POST") {
    const r = await readRaw();
    const now = Date.now();
    if (r.capacity != null) record(r.capacity, r.status, now);        // the open view counts as a sample
    const hist = loadHistory();
    return { ...compute(r, hist, now), sleep: readJSON(DOZE, null), at: now };
  }
  return undefined;
}
