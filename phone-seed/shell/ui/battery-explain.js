// Settings > Battery, "What used the battery" (board #41): the page's numbers in plain words, with what to do about
// them. explainBattery() is a pure function of GET /api/battery/details, /api/battery/usage and /api/power, so it is
// tested without a page (shell/test/batteryexplain.test.mjs); renderExplain() draws its result into the Battery use
// card. Costs behind the wording, from docs/POWER.md and the 2026-11-07 battery report (port/tmp/power/report.html):
// awake with the screen off about 1.3 W against 40 to 130 mW asleep (10 to 30 times as much), the lit screen 1.8 to
// 2.2 W, asleep about 1% of the battery an hour. The CPU shares say nothing about the screen, the radios or the GPU,
// so the text says so instead of naming an app as the whole story.

import { fmtDur as fmt } from "./battery-details.js";

const fmtDur = (s) => (fmt(s) || "under a minute").trim();   // fmt gave "4 h " for whole hours

// shell/idled.py hold reasons, as a reason in a sentence
const HOLD = { inhibitor: "an agent or an app at work", ssh: "a computer connected over SSH", audio: "audio playing",
  "screen recording": "screen recording" };
// shell/usage.mjs system names, as the owner would call them
const WHAT = { "Phone shell": "the home and lock screens", "Display and compositor": "drawing the screen",
  "Kernel and drivers": "the system itself", "Background services": "background services", "System services": "system services",
  Audio: "sound", "Android apps": "Android apps" };

const H = 3600 * 1000;
const pctOf = (x) => Math.round(x);

// The battery level at time t (ms) from the 24 h history [{t, l, c}]: the first point at or after t within 30 min.
export function levelAt(hist, t) {
  let best = null;
  for (const p of hist || []) {
    if (p.t >= t && p.t - t <= 30 * 60 * 1000 && (!best || p.t < best.t)) best = p;
  }
  return best ? best.l : null;
}

function list(parts) {
  if (parts.length <= 1) return parts.join("");
  return parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
}

// { head, lines: [string], tips: [string] }, or null without battery details
export function explainBattery({ details: d, usage: u, power: p } = {}, now = Date.now()) {
  if (!d || d.ok === false) return null;
  const out = { head: "", lines: [], tips: [] };
  const plugged = !!d.plugged || d.status === "Charging" || d.status === "Full";
  const since = u && u.since && u.since < now ? u.since : null;
  const fromWhen = u && u.sinceKind === "unplugged" ? "since you unplugged" : "since the phone started";

  // 1. How fast it is going down
  let rate = null;
  if (since && !plugged && d.level != null) {
    const l0 = levelAt(d.history, since), el = now - since;
    if (l0 != null && el >= 20 * 60 * 1000) {
      const drop = l0 - d.level;
      rate = drop / (el / H);
      out.head = drop > 0
        ? `Down ${drop}% in ${fmtDur(el / 1000)} ${fromWhen}, about ${rate < 10 ? rate.toFixed(1) : pctOf(rate)}% an hour.`
        : `Holding steady: ${d.level}% after ${fmtDur(el / 1000)} ${fromWhen}.`;
    }
  }
  if (!out.head) out.head = plugged ? `On the charger now. Here is what used the battery ${fromWhen}.`
    : `At ${d.level}%. Here is what used the battery ${fromWhen}.`;

  // 2. Sleep with the screen off (phone-idled, since restart), and what kept it awake
  const sl = d.sleep;
  const held = sl ? Object.entries(sl.held || {}).filter(([k, s]) => k !== "charger" && s >= 60).sort((a, b) => b[1] - a[1]) : [];
  if (sl && sl.screenOffNowS >= 1800) {
    const asleep = Math.min(100, pctOf((Math.min(sl.asleepS, sl.screenOffNowS) / sl.screenOffNowS) * 100));
    if (asleep >= 80) out.lines.push(`With the screen off the phone slept ${asleep}% of the time, as it should.`);
    else if (held.length) {
      out.lines.push(`With the screen off it stayed awake ${100 - asleep}% of the time, kept up by ${list(held.slice(0, 2).map(([k, s]) =>
        (HOLD[k] || k) + " (" + fmtDur(s) + ")"))}. Awake with the screen off uses 10 to 30 times what sleep does.`);
    } else if ((sl.held || {}).charger) {
      out.lines.push("With the screen off it stayed awake on the charger, which takes nothing from the battery.");
    } else out.lines.push(`With the screen off the phone slept ${asleep}% of the time.`);
  }
  // 3. Screen off on battery, per hour (idled reads the level at each screen change)
  const bo = sl && ((sl.battOffTotal && sl.battOffTotal.s >= 1800) ? sl.battOffTotal : sl.battOff);
  if (bo && bo.s >= 1800 && bo.pct >= 0) {
    const r = bo.pct / (bo.s / 3600);
    out.lines.push(r >= 3 ? `Screen off on battery it lost about ${r.toFixed(1)}% an hour. Asleep it would be about 1%.`
      : `Screen off on battery it lost about ${r.toFixed(1)}% an hour, close to the 1% it uses asleep.`);
  }
  // 4. Who kept the processor busy (shell/usage.mjs), with what that cannot show
  const items = (u && u.items || []).filter((x) => x.share >= 5).slice(0, 3);
  if (items.length) {
    out.lines.push(`Most of the processor's work went to ${list(items.map((x) => (x.kind === "system" && WHAT[x.name] ? WHAT[x.name] : x.name) +
      " (" + (x.share < 10 ? x.share.toFixed(1) : pctOf(x.share)) + "%)"))}. The lit screen is usually the biggest single cost and is not part of this list.`);
  }

  // 5. What to do, only where it applies
  const heldS = Object.fromEntries(held);
  if ((heldS.ssh || 0) >= 1800) out.tips.push("Close SSH sessions when you are done: the phone cannot sleep while one is open.");
  if ((heldS.inhibitor || 0) >= 1800) out.tips.push("Agent turns and downloads keep the phone awake while they run. Long ones are best started on the charger.");
  const topApp = (u && u.items || []).find((x) => x.kind === "app");
  if (topApp && topApp.share >= 30) out.tips.push(`${topApp.name} used the most. If you were not using it, swipe it away in the app switcher.`);
  if (p && p.screenTimeout >= 120) out.tips.push("A shorter screen timeout (above) saves the most on a normal day: the lit screen costs more than anything else.");
  if (p && !p.saver && !plugged && d.level != null && d.level <= 40 && rate != null && rate >= 8) {
    out.tips.push("Battery saver (above) caps the fast cores and dims the screen, which stretches what is left.");
  }
  return out;
}

const CSS = `
.bx { padding: calc(14px * var(--u)) calc(16px * var(--u)) calc(12px * var(--u)); display: flex; flex-direction: column; gap: calc(8px * var(--u)); }
.bx-head { font-size: calc(17px * var(--t)); font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; }
.bx p { margin: 0; font-size: calc(14.5px * var(--t)); line-height: 1.4; color: var(--text-dim); }
.bx ul { margin: calc(2px * var(--u)) 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: calc(6px * var(--u)); }
.bx li { font-size: calc(14.5px * var(--t)); line-height: 1.4; padding-left: calc(18px * var(--u)); position: relative; }
.bx li::before { content: ""; position: absolute; left: calc(4px * var(--u)); top: .62em; width: calc(6px * var(--u)); height: calc(6px * var(--u)); border-radius: 50%; background: var(--accent); }
`;

// The explainer as a block for the top of the Battery use card (el: settings.js's element helper), or null
export function renderExplain(el, x) {
  if (!x) return null;
  if (!document.getElementById("bx-style")) {
    const s = document.createElement("style");
    s.id = "bx-style";
    s.textContent = CSS;
    document.head.append(s);
  }
  const box = el("div", "bx");
  box.append(el("div", "bx-head", x.head));
  for (const t of x.lines) box.append(el("p", "", t));
  if (x.tips.length) {
    const ul = el("ul");
    for (const t of x.tips) ul.append(el("li", "", t));
    box.append(ul);
  }
  return box;
}
