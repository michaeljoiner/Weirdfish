// The capture layer's look (#87, owner 2026-12-07: "make the screen not flash to black when i do fingerprint unlock").
// No DOM here, so node --test runs it (shell/test/fp-unlock.test.mjs).
//
// For a capture the server raises the backlight to HBM (4095) so the white spot lights the finger. Until #87 the
// rest of the screen went opaque black for that, which on a lit lock screen read as a black flash before every unlock.
// Stock optical-sensor phones dim instead: a black layer whose alpha takes back what HBM adds, so the screen looks as
// bright as before and only the spot is brighter. The panel's 100% is DBV 3515 (GET /api/brightness answers percent
// of that); sRGB values on glass give light about as value^2.2, so a layer of alpha a over HBM shows
// 4095 * (1 - a)^2.2, and the level stays the same when 1 - a = (level / 4095)^(1 / 2.2).
//
// Around the spot the layer stays fully black out to KEEP_R (the keep-out circle, fp-ui.js FP_KEEPOUT, radius 120 of
// the spot's 85.5), so the light near the sensor (the light a capture sees) is the same as with the old blackout.
export const HBM = 4095;
export const NORMAL_MAX = 3515;        // 100% on /api/brightness (kernel #143, panel HBM range)
export const KEEP_R = 120;             // panel px, the keep-out circle
const MIN_ALPHA = 0.3;                 // never lighter than this: HBM glare and heat over a bright UI
const MAX_ALPHA = 0.97;

// pct: the owner's level in percent of NORMAL_MAX (GET /api/brightness {value}); null or junk when unknown.
// Answers the layer's alpha, or 1 (the old full blackout) when the level is unknown.
export function dimAlpha(pct) {
  const p = Number(pct);
  if (pct == null || pct === "" || !Number.isFinite(p) || p <= 0) return 1;
  const level = Math.min(HBM, (p * NORMAL_MAX) / 100);
  const a = 1 - Math.pow(level / HBM, 1 / 2.2);
  return Math.round(Math.min(MAX_ALPHA, Math.max(MIN_ALPHA, a)) * 1000) / 1000;
}

// The layer's CSS background. sensor {x, y, d} and keepR in panel px, k = CSS px per panel px.
// mode "dim": a white disc, black to keepR, then black at `alpha`. "full": a white disc on black (the old blackout,
// kept for the always-on wake and when the level is unknown). "spent": plain black (after the capture, while a match
// from the always-on wake carries the screen straight to home: no lit spot left on a black screen).
export function layerBackground(mode, sensor, k, alpha = 1, keepR = KEEP_R) {
  if (mode === "spent") return "#000";
  const r = (sensor.d / 2) * k, cx = sensor.x * k, cy = sensor.y * k;
  const disc = `#fff 0 ${r - 0.5}px, #000 ${r + 0.5}px`;
  if (mode !== "dim" || !(alpha < 1)) return `radial-gradient(circle ${r}px at ${cx}px ${cy}px, ${disc})`;
  const R = keepR * k;
  return `radial-gradient(circle ${R + 1}px at ${cx}px ${cy}px, ${disc} ${R}px, rgba(0,0,0,${alpha}) ${R + 1}px)`;
}
