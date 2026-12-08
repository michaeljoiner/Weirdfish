// One time format for every shell page (#150). Settings > Date & time > 24-hour time is appearance.clock24 in
// /api/appearance; each page mirrors it to <html data-clock24> (customize.js, overlay.js, lock.js) and these read it.
// The apps get the same rule from the kit (PK.time, theme/app-kit.js), the native status bar from phone-shell.py.
const pad = (n) => String(n).padStart(2, "0");

export const is24 = () => document.documentElement.dataset.clock24 === "1";

// The big clocks (status bar, lock, shade, home widget): "9:41" with no AM/PM as iOS draws them, or "09:41" / "21:05".
export const clock = (d) => (is24() ? pad(d.getHours()) : String(d.getHours() % 12 || 12)) + ":" + pad(d.getMinutes());

// A time inside text (notification times, "Wake up 7:00 AM"): "9:41 AM", or "09:41".
export const time = (t) => {
  const d = t instanceof Date ? t : new Date(t);
  return is24() ? clock(d) : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
};

// "HH:MM" as stored by alarms, schedules and Focus ("07:30") to the text above.
export const hhmm = (s) => { const [h, m] = String(s).split(":").map(Number); return time(new Date(2000, 0, 1, h || 0, m || 0)); };

// Set from appearance; a change fires "clock24" on document so the ticking clocks redraw at once, not at the next minute.
export function setClock24(on) {
  if (typeof on !== "boolean" || on === is24()) return;
  if (on) document.documentElement.dataset.clock24 = "1"; else delete document.documentElement.dataset.clock24;
  document.dispatchEvent(new Event("clock24"));
}
