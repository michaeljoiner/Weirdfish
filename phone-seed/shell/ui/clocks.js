// Lock screen clock styles (issue #849, owner's pick 2026-11-04: "stacked" by default, many to choose from, all
// working in the always-on view). One renderer for the lock screen (lock.js #lock-clock), the locker's always-on view
// (lock.js #aod-clock) and the home page's own always-on view (app.js), so the AOD is the same code as the lock.
// Settings > Security > Lock screen > Clock style picks one (/api/appearance "lockClock"). Fonts are the phone's own
// (clocks.css: Geist, Geist Mono, and the system's URW fonts by local() name); no SVG, no remote fonts.
//
// renderClock(el, date, id, {aod}) fills el (classes clk, clk-<id>, aod) with spans: .h .c .m for digital styles, a
// dial with hands for "analog". In the always-on view every style turns dim and thin (outlined for the heavy ones), so
// few pixels are lit; the page moves the whole block a few pixels every minute (burn-in), as before.
import { is24 } from "./timefmt.js";

export const CLOCKS = [
  { id: "stacked", name: "Stacked", note: "Hours over minutes" },
  { id: "classic", name: "Classic", note: "Semibold, one line" },
  { id: "thin", name: "Thin", note: "Light and airy" },
  { id: "bold", name: "Bold", note: "Heavy and tight" },
  { id: "split", name: "Split", note: "Bold hours, light minutes" },
  { id: "condensed", name: "Condensed", note: "Tall narrow figures" },
  { id: "serif", name: "Editorial", note: "Book serif" },
  { id: "geometric", name: "Geometric", note: "Round shapes" },
  { id: "mono", name: "Digital", note: "Monospaced" },
  { id: "outline", name: "Outline", note: "Drawn figures" },
  { id: "analog", name: "Analog", note: "Hands on a dial" },
];
export const CLOCK_DEFAULT = "stacked";
// Where the clock sits (locklayouts.css; appearance lockLayout). The same list as shell/appearance.mjs LOCK_LAYOUTS.
export const LAYOUTS = [
  { id: "compact", name: "Compact", note: "Date-sized, one line at the top" },   // the default (owner, gallery 4, 2026-11-07)
  { id: "center", name: "Centered", note: "High, the classic place" },
  { id: "low", name: "Low", note: "Near the bottom, cards above" },
  { id: "left", name: "Top left", note: "Smaller, aligned left" },
  { id: "hero", name: "Hero", note: "Huge, half the screen" },
  { id: "side", name: "Side stack", note: "Hours over minutes, left edge" },
  { id: "status", name: "Big date", note: "Small clock, large date" },
  { id: "dynamic", name: "Dynamic", note: "Large, shrinks for notifications" },
  { id: "free", name: "Free", note: "Drag it anywhere" },
];
export const LAYOUT_DEFAULT = "compact";   // owner's pick from gallery 4 (2026-11-07); shell/appearance.mjs has the same default
export const clockIds = CLOCKS.map((c) => c.id);

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

export function renderClock(el, d, id, o = {}) {
  if (!clockIds.includes(id)) id = CLOCK_DEFAULT;
  const aod = !!o.aod;
  // 12-hour (no AM/PM) unless Settings > Date & time asks for 24-hour (timefmt.js, #150); 24-hour hours are always 2 digits.
  const h24 = is24();
  let h = h24 ? d.getHours() : d.getHours() % 12;
  if (!h24 && h === 0) h = 12;
  const hs = id === "stacked" || h24 ? String(h).padStart(2, "0") : String(h);
  const ms = String(d.getMinutes()).padStart(2, "0");
  const sig = id + (aod ? "/aod/" : "/") + hs + ":" + ms;
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  // Keep the element's own classes (clk-preview in Settings): only the clock's are swapped.
  for (const c of [...el.classList]) if (c === "clk" || c === "aod" || (c.startsWith("clk-") && c !== "clk-preview")) el.classList.remove(c);
  el.classList.add("clk", "clk-" + id);
  if (aod) el.classList.add("aod");
  el.setAttribute("aria-label", (h24 ? hs : h) + ":" + ms);
  el.textContent = "";
  if (id === "analog") {
    const dial = mk("div", "dial");
    for (let i = 0; i < 12; i++) { const t = mk("i", "tick" + (i % 3 === 0 ? " q" : "")); t.style.transform = "rotate(" + i * 30 + "deg)"; dial.append(t); }
    const hr = mk("b", "hand hr"), mn = mk("b", "hand mn");
    hr.style.transform = "rotate(" + ((d.getHours() % 12) * 30 + d.getMinutes() * 0.5) + "deg)";
    mn.style.transform = "rotate(" + d.getMinutes() * 6 + "deg)";
    dial.append(hr, mn, mk("b", "hub"));
    el.append(dial);
    return;
  }
  el.append(mk("span", "h", hs), mk("span", "c", ":"), mk("span", "m", ms));
}
