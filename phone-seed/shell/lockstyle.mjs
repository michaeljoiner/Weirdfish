// Lock screen look beyond the clock style and layout (board #43, the lock screen editor in shell/ui/lockedit.js):
// the clock's tint and weight and the widget row under it, kept in settings.appearance next to lockClock, lockLayout
// and lockCorners (lockcorners.mjs).
//   lockTint    null (white, fitted to the wallpaper as before) | "wall" (the wallpaper's own colour, worked out by the
//               page each time the wallpaper changes) | "#rrggbb" (one the owner picked)
//   lockWeight  null (the style's own weight) | 100..900 (Geist styles only; the page ignores it for the others)
//   lockWidgets the widget row, in order: up to 4 of WIDGETS, none by default
// Every lock* key changes what a locked phone shows, so server.mjs asks for the passcode before it takes one while
// the phone is locked (LOCK_KEYS, lockKeysIn).

export const WIDGETS = ["date", "weather", "battery", "alarm"];
export const MAX_WIDGETS = 4;
export const LOCK_KEYS = ["lockClock", "lockLayout", "lockClockPos", "lockCorners", "lockTint", "lockWeight", "lockWidgets"];

const HEX = /^#[0-9a-f]{6}$/i;

export const tintOf = (v) => (v === "wall" ? "wall" : typeof v === "string" && HEX.test(v) ? v.toLowerCase() : null);
export const weightOf = (v) => (Number.isFinite(v) && v >= 100 && v <= 900 ? Math.round(v / 10) * 10 : null);
export function widgetsOf(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const w of v) if (WIDGETS.includes(w) && !out.includes(w) && out.length < MAX_WIDGETS) out.push(w);
  return out;
}

// A change from POST /api/appearance: {value} to store (null removes the key) or {error}.
export function parseTint(v) {
  if (v === null || v === "" || v === "auto") return { value: null };
  const t = tintOf(v);
  return t ? { value: t } : { error: 'lockTint is "auto", "wall" or a colour #rrggbb' };
}
export function parseWeight(v) {
  if (v === null || v === "" || v === "auto") return { value: null };
  const n = typeof v === "string" ? Number(v) : v;
  const w = weightOf(n);
  return w ? { value: w } : { error: "lockWeight is 100 to 900, or null for the style's own" };
}
export function parseWidgets(v) {
  if (v === null) return { value: [] };
  if (!Array.isArray(v)) return { error: "lockWidgets is a list of " + WIDGETS.join(", ") };
  if (v.length > MAX_WIDGETS) return { error: "lockWidgets holds at most " + MAX_WIDGETS };
  for (const w of v) if (!WIDGETS.includes(w)) return { error: "lockWidgets are " + WIDGETS.join(", ") };
  if (new Set(v).size !== v.length) return { error: "lockWidgets lists each widget once" };
  return { value: v.slice() };
}

// Does this POST /api/appearance body change the lock screen? (server.mjs: then a locked phone wants the passcode.)
export const lockKeysIn = (b) => !!b && typeof b === "object" && LOCK_KEYS.some((k) => b[k] !== undefined);
