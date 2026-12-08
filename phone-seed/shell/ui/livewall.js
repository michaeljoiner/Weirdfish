// Live wallpaper (livewall lane, 2026-10-19). A small WebGL fragment shader drawn at 1/5 of the panel
// resolution into one canvas behind the home pages and stretched by CSS (water and light look best soft).
//
// Cost model, the reason for every rule below: a still canvas costs nothing (no frames, the GPU powers off
// 66 ms after its last job, docs/GPU.md). So the picture moves only in "moments", like iOS: the unlock, coming
// back home from an app, page swipes, pull downs and touches on the home screen. Each moment eases the motion
// out over about two seconds, draws a last frame and stops requestAnimationFrame entirely. Nothing runs while
// the screen is off, in always-on display, under the lock screen (also while it is dragged and flies away: the
// unlock moment starts once it is gone), under an app, Settings, a thread or the switcher, under open search, or
// with Reduce motion on. "Always moving" (off by default) adds a
// slow drift at a capped frame rate (setTimeout, not rAF) while the home screen is in front.
// No timers exist at rest. Without WebGL the look is a static CSS gradient.
//
// API (customize.js): setLiveWall(cfg) with cfg = {look, always, log} or null; LIVE_LOOKS; lookMean(id);
// liveThumbs() -> Promise<{id: dataURL}>; onStill(fn): fn(blobUrl) after a still was captured (lock screen).

export const LIVE_LOOKS = [["water", "Water"], ["chrome", "Liquid metal"], ["matrix", "Rain"], ["ink", "Ink"], ["shards", "Prism"]];

const DIV = 5;                  // canvas = panel / DIV
const ALWAYS_FPS = 30;          // "Always moving" frame cap
const ALWAYS_RATE = 0.35;       // drift speed in always mode (1 = full moment speed)
const TAU_OUT = 0.55;           // s, ease-out time constant after a moment
const MAX_MOMENT = 6000;        // ms, a moment never runs longer than this without a new trigger
// The slow tail of a moment (issue #569, 2026-10-22). A page swipe kept the GPU powered for about 4 s at 120 frames
// a second (465 frames per swipe; four swipes in 12 s: GPU powered 74% of the time against 17% with a still wallpaper,
// 84 display commits a second against 16). Once no finger is down, the page offset and zoom are within a few pixels of
// rest, no ripple runs and the clock eases out below SLOW_SPEED, the picture moves about a pixel per 60 Hz frame (water
// at full speed: 1.1 px), so it draws every second vblank; and the ease-out ends at END_SPEED instead of 0.01 (the last
// 0.4 s moved water by under a pixel in all).
const SLOW_SPEED = 0.6, END_SPEED = 0.02;
// Coming home from an app (2026-10-21, the owner: the picture "did a little shake" on the way home). The
// arrival used to set the zoom to 105% on its first frame (a jump from the 100% frame left on screen when
// the app opened), spring it back in about 0.6 s and run the clock at full speed: a quick in and out jolt.
// Now it starts from the exact frame that was showing, eases in from rest, peaks at a lower speed, swells
// the zoom by a little over 1% and back on a smooth curve (no jump at either end) and glides out slower.
const HOME = { rate: 0.4, ramp: 0.7, swell: 0.012, swellS: 2.2, tauOut: 0.75 };
// The unlock (2026-10-21, issue #535) had the same jump: zoom set to 108% on its first frame while the lock
// slid off the picture. It now takes a livelier profile of the same kind: quicker ease, higher peak speed and
// a larger swell, still starting from the frame on screen with no step.
const UNLOCK = { rate: 0.75, ramp: 0.45, swell: 0.025, swellS: 1.8, tauOut: 0.6 };

// Mean colours (for text contrast and the glass, through customize.js) and the no-WebGL still.
const ACC = "var(--accent, #6ea8ff)";
const META = {
  chrome: { mean: "#3A3E48", css: "radial-gradient(60% 18% at 45% 30%, #f4f1ec 0%, transparent 70%), radial-gradient(50% 40% at 70% 70%, color-mix(in srgb, " + ACC + " 40%, #8a8fa0) 0%, transparent 70%), linear-gradient(160deg, #6f7380, #1d2027 55%, #3a3f4c)" },
  shards: { mean: "#120C24", css: "radial-gradient(60% 40% at 35% 25%, color-mix(in srgb, " + ACC + " 40%, transparent) 0%, transparent 70%), radial-gradient(55% 35% at 70% 70%, rgba(240,60,165,0.3) 0%, transparent 70%), linear-gradient(#0b0818, #05040c)" },
  ink: { mean: "#0B0A10", css: "radial-gradient(55% 30% at 35% 30%, color-mix(in srgb, " + ACC + " 40%, transparent) 0%, transparent 70%), radial-gradient(50% 30% at 70% 70%, rgba(240,55,140,0.28) 0%, transparent 70%), linear-gradient(#060509, #030305)" },
  water: { mean: "#0A3A44", css: "radial-gradient(70% 30% at 60% 25%, rgba(140,200,220,0.35) 0%, transparent 70%), linear-gradient(#0f4c58, #062a33 60%, #03161c)" },
  matrix: { mean: "#040A06", div: 3, css: "repeating-linear-gradient(90deg, transparent 0 14px, color-mix(in srgb, " + ACC + " 10%, transparent) 14px 16px), linear-gradient(#020503, #010201)" },
};
export const lookMean = (id) => (META[id] || META.chrome).mean;
export const lookCss = (id) => (META[id] || META.chrome).css;

// ---------- shaders (GLSL ES 1.0, highp: Adreno mediump is fp16 and time would band) ----------
const VERT = "attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";
const HEAD = `precision highp float;
uniform vec2 R; uniform float T; uniform float Z; uniform vec2 O; uniform vec3 A; uniform vec4 P[3];
uniform sampler2D S; uniform vec2 SR;              // texture S: the ripple height field (water) or the glyph atlas (rain)
vec2 uv0(){ return ((gl_FragCoord.xy - 0.5 * R) / R.y) * Z + O; }
vec2 ripple(vec2 uv){
  for (int i = 0; i < 3; i++) {
    vec2 d = uv - P[i].xy; float r = length(d) + 1e-4; float a = P[i].z;
    float front = 0.62 * a;                       // ring radius grows with age
    float env = exp(-a * 1.4) * P[i].w * exp(-8.0 * (r - front) * (r - front));
    uv += d / r * sin(r * 34.0 - a * 11.0) * env * 0.022;
  }
  return uv;
}
float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y); }
float fbm(vec2 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { s += a * noise(p); p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; } return s; }
// cosine palette (a + b cos(2 pi (c t + d)))
vec3 pal(float t, vec3 a, vec3 b, vec3 c, vec3 d){ return a + b * cos(6.28318 * (c * t + d)); }
// the accent with more chroma (a muted theme accent still glows)
vec3 accS(){ float l = dot(A, vec3(0.3, 0.59, 0.11)); return clamp(l + (A - l) * 1.7, 0.0, 1.0); }
// a grey or white theme accent has no colour to glow with: fall back to the look's own hue
vec3 accOr(vec3 d){ float ch = max(A.r, max(A.g, A.b)) - min(A.r, min(A.g, A.b)); return ch < 0.18 ? d : accS(); }
// tone map (no grain)
vec3 finish(vec3 c){
  return c / (1.0 + 0.12 * c);          // the dither is added by the full-resolution pass (BLIT_FS)
}
`;
const FRAG = {
  // Liquid metal: a slow height field shaded as polished chrome in a studio (two soft boxes and a floor
  // gradient), thin-film iridescence at grazing angles, tinted toward the theme accent.
  chrome: `
float hf(vec2 p, float t){
  vec2 q = p + 0.32 * vec2(sin(p.y * 2.3 + t * 0.6), sin(p.x * 2.1 - t * 0.5));
  return 0.5 * sin(q.x * 3.1 + t * 0.4) * sin(q.y * 2.7 - t * 0.3) + 0.25 * sin((q.x + q.y) * 4.3 + t * 0.7)
       + 0.12 * sin(length(q - vec2(0.15 * sin(t * 0.3), 0.2)) * 9.0 - t * 1.2);
}
void main(){
  vec2 uv = ripple(uv0()); float t = T * 0.5;
  vec2 p = uv * 2.3 + vec2(0.05 * sin(t * 0.2), 0.04 * cos(t * 0.17));
  float e = 0.012, h = hf(p, t);
  vec2 g = vec2(hf(p + vec2(e, 0.0), t) - h, hf(p + vec2(0.0, e), t) - h) / e;
  vec3 n = normalize(vec3(-g * 0.34, 1.0));
  vec3 r = reflect(vec3(0.0, 0.0, -1.0), n);
  float box1 = exp(-pow((r.y - 0.42) * 4.5, 2.0)) * smoothstep(0.85, 0.15, abs(r.x + 0.1));
  float box2 = exp(-pow((r.x + 0.55) * 5.0, 2.0)) * smoothstep(-0.6, 0.5, r.y);
  float env = 0.035 + 0.30 * smoothstep(-0.3, 1.0, r.y) + 1.5 * box1 + 0.8 * box2 + 0.25 * exp(-pow((r.x - 0.6) * 6.0, 2.0));
  float fres = pow(1.0 - max(n.z, 0.0), 1.6);
  vec3 irid = pal(h * 0.7 + fres * 2.2 + t * 0.04, vec3(0.5), vec3(0.5), vec3(1.0), vec3(0.0, 0.33, 0.67));
  vec3 metal = mix(vec3(0.78, 0.80, 0.86), irid, 0.35 + 0.4 * fres);
  metal = mix(metal, A, 0.22);
  vec3 col = metal * env + irid * fres * 0.35;
  col += vec3(1.0, 0.97, 0.92) * pow(box1, 6.0) * 0.6;               // hot core of the soft box, a little bloom
  vec2 v = uv0() * vec2(1.3, 0.8); col *= 1.0 - 0.45 * dot(v, v);
  gl_FragColor = vec4(finish(col), 1.0);
}`,
  // Prism: holographic glass shards drifting at different depths (near ones bigger, faster, parallax with the
  // pages), each refracting the nebula behind it with a chromatic split, a lit edge and a moving sheen.
  shards: `
mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec3 bg(vec2 uv, float t){
  vec3 c = vec3(0.012, 0.010, 0.030);
  c += A * 0.32 * exp(-5.0 * dot(uv - vec2(-0.12 + 0.05 * sin(t * 0.2), 0.22), uv - vec2(-0.12 + 0.05 * sin(t * 0.2), 0.22)));
  c += vec3(0.95, 0.25, 0.65) * 0.22 * exp(-6.0 * dot(uv - vec2(0.18, -0.2), uv - vec2(0.18, -0.2)));
  c += vec3(0.10, 0.75, 0.95) * 0.16 * exp(-9.0 * dot(uv - vec2(0.05, -0.02 + 0.06 * cos(t * 0.15)), uv - vec2(0.05, -0.02 + 0.06 * cos(t * 0.15))));
  return c;
}
void main(){
  vec2 uv = ripple(uv0()); float t = T * 0.6;
  vec3 col = bg(uv, t);
  for (int i = 0; i < 11; i++) {
    float fi = float(i), z = 0.35 + 0.65 * fract(fi * 0.618 + 0.2);       // depth: 1 is near
    vec2 c = vec2(fract(fi * 0.371 + 0.13) - 0.5, fract(fi * 0.537 + t * 0.012 * z + 0.3) * 1.4 - 0.7);
    c.x = c.x * 0.5 + 0.03 * sin(t * 0.3 + fi);
    c -= O * z * 1.5;                                                   // parallax with the page swipe
    float a = fi * 1.7 + t * (0.06 + 0.05 * z) * (mod(fi, 2.0) * 2.0 - 1.0);
    vec2 q = rot(a) * (uv - c) / (0.10 + 0.17 * z);
    // an irregular triangle: three half planes at jittered angles, stretched into a shard
    float a0 = fi * 2.3, j1 = hash(vec2(fi, 1.0)) - 0.5, j2 = hash(vec2(fi, 2.0)) - 0.5;
    vec2 qs = q * vec2(1.0, 0.55);
    float sd = max(max(dot(qs, vec2(cos(a0), sin(a0))), dot(qs, vec2(cos(a0 + 2.1 + j1), sin(a0 + 2.1 + j1)))),
                   dot(qs, vec2(cos(a0 + 4.2 + j2), sin(a0 + 4.2 + j2)))) - 0.22;
    float aa = (1.5 + 5.0 * (1.0 - z)) / R.y / (0.10 + 0.17 * z);       // far shards are out of focus
    float inside = smoothstep(aa, -aa, sd);
    if (inside > 0.0) {
      vec2 off = rot(-a) * vec2(0.06, 0.035) * z;
      vec3 refr = vec3(bg(uv + off * 0.8, t).r, bg(uv + off, t).g, bg(uv + off * 1.25, t).b) * 1.5;
      vec3 holo = pal(q.x * 0.6 + q.y + fi * 0.13 + t * 0.05, vec3(0.5), vec3(0.5), vec3(1.0), vec3(0.0, 0.33, 0.67));
      float sheen = pow(0.5 + 0.5 * sin(q.x * 3.0 - q.y * 2.0 + t * 1.3 + fi), 8.0);
      vec3 glass = refr + holo * (0.10 + 0.22 * sheen) * z + 0.02;
      float rim = smoothstep(aa * 2.5, 0.0, abs(sd));
      glass += mix(vec3(1.0), holo, 0.5) * rim * (0.25 + 0.35 * z);
      col = mix(col, glass, inside * (0.45 + 0.35 * z));
    }
  }
  vec2 v = uv0() * vec2(1.3, 0.8); col *= 1.0 - 0.35 * dot(v, v);
  gl_FragColor = vec4(finish(col), 1.0);
}`,
  // Ink: coloured smoke in a dark void, advected by a slowly turning flow (two steps of curl-like warping),
  // low frequencies only, so labels stay readable; accent and a magenta ink that fold into each other.
  ink: `
vec2 flow(vec2 p, float t){
  float e = 0.08;
  float n = fbm(p + t * 0.05);
  return vec2(fbm(p + vec2(0.0, e) + t * 0.05) - n, -(fbm(p + vec2(e, 0.0) + t * 0.05) - n)) / e;
}
void main(){
  vec2 uv = ripple(uv0()); float t = T * 0.45;
  vec2 p = uv * 1.6 + vec2(0.0, -t * 0.03);
  p += 0.22 * flow(p, t);
  p += 0.16 * flow(p * 1.7 + 4.0, t * 1.3);
  float a = fbm(p * 1.3 + vec2(t * 0.04, 0.0));
  float b = fbm(p * 1.1 + vec2(3.3, -t * 0.05));
  vec3 col = vec3(0.006, 0.006, 0.011);
  float ia = smoothstep(0.42, 0.78, a), ib = smoothstep(0.45, 0.8, b);
  col += accOr(vec3(0.15, 0.55, 1.0)) * ia * 0.75;
  col += vec3(0.95, 0.22, 0.55) * ib * 0.55;
  col += vec3(1.0) * smoothstep(0.7, 0.9, a) * smoothstep(0.6, 0.85, b) * 0.25;    // where the inks meet, a lit fold
  col *= 0.75 + 0.25 * smoothstep(-0.5, 0.3, uv.y);
  vec2 v = uv0() * vec2(1.3, 0.8); col *= 1.0 - 0.35 * dot(v, v);
  gl_FragColor = vec4(finish(col), 1.0);
}`,
  // Water: a pool seen from above. Four directional waves with exact slopes, the ripple simulation from
  // touches (texture S, a CPU height field), Fresnel reflection of a sky gradient, the tiled floor refracted
  // through the surface with moving caustics, and sun glints. Calm and deep in tone so labels read.
  water: `
float caus(vec2 p, float t){
  vec2 q = p;
  q += 0.42 * vec2(sin(q.y * 1.7 + t * 0.9), sin(q.x * 1.9 - t * 0.7));
  q += 0.27 * vec2(sin(q.y * 2.9 - t * 1.1 + 1.3), sin(q.x * 2.3 + t * 0.8 + 2.1));
  float f = sin(q.x * 2.1) + sin(q.y * 2.4) + 0.6 * sin((q.x + q.y) * 1.6 + t * 0.5);
  return pow(0.16 / (abs(f) + 0.16), 2.4);
}
float rh(vec2 st){ return texture2D(S, st).r - 0.5; }
void main(){
  vec2 uv = uv0(); float t = T;
  vec2 st = gl_FragCoord.xy / R;
  vec2 g = vec2(0.0);
  vec2 p = uv * 13.0;
  vec2 d0 = vec2(0.8, 0.6), d1 = vec2(-0.5, 0.866), d2 = vec2(0.95, -0.31), d3 = vec2(0.2, 0.98);
  // Gerstner-like: sharpen crests by feeding each wave's phase with the previous slope
  float ph0 = dot(p, d0) * 1.6 + t * 1.1;
  g += 0.10 * 1.6 * cos(ph0) * d0;
  float ph1 = dot(p + g * 0.6, d1) * 2.3 + t * 1.5;
  g += 0.06 * 2.3 * cos(ph1) * d1;
  float ph2 = dot(p + g * 0.4, d2) * 3.7 + t * 2.0;
  g += 0.03 * 3.7 * cos(ph2) * d2;
  g += 0.016 * 5.9 * cos(dot(p, d3) * 5.9 + t * 2.6) * d3;
  g += 0.008 * 9.3 * cos(dot(p, vec2(-0.9, -0.4)) * 9.3 + t * 3.3) * vec2(-0.9, -0.4);
  vec2 ts = 1.0 / SR;
  float r0 = rh(st);
  g += vec2(rh(st + vec2(ts.x, 0.0)) - rh(st - vec2(ts.x, 0.0)), rh(st + vec2(0.0, ts.y)) - rh(st - vec2(0.0, ts.y))) * 4.0;
  vec3 n = normalize(vec3(-g, 1.0));
  vec3 v = normalize(vec3(uv.x * 0.3, uv.y * 0.3 - 0.1, 1.0));
  float fres = 0.02 + 0.98 * pow(1.0 - max(dot(n, v), 0.0), 5.0);
  vec2 fp = (uv + n.xy * 0.05) * 7.0;
  vec2 tile = abs(fract(fp * 0.5) - 0.5);
  float grout = smoothstep(0.47, 0.5, max(tile.x, tile.y));
  vec3 floorc = mix(vec3(0.05, 0.30, 0.36), vec3(0.10, 0.42, 0.46), grout * 0.5);
  floorc += (caus(fp * 1.5, t * 1.2) * 0.32 + caus(fp * 2.3 + 1.7, t * 1.5) * 0.18) * vec3(0.55, 0.95, 1.0);
  vec3 deep = vec3(0.004, 0.05, 0.085);
  vec3 water = mix(floorc, deep, 0.5 - 0.2 * uv.y);
  water *= 0.88 + 0.5 * dot(n.xy, vec2(0.6, 0.8));                     // the surface's own relief
  vec3 r = reflect(-v, n);
  vec3 sky = mix(vec3(0.42, 0.58, 0.70), vec3(0.08, 0.18, 0.32), clamp(r.y * 0.6 + 0.5, 0.0, 1.0));
  vec3 col = mix(water, sky, min(fres, 0.5) * 0.6);
  vec3 hv = normalize(normalize(vec3(0.35, 0.55, 0.75)) + v);
  col += pow(max(dot(n, hv), 0.0), 1600.0) * 2.2 * vec3(1.0, 0.97, 0.9);   // sun glints
  col += max(r0, 0.0) * 0.6 * vec3(0.6, 0.9, 1.0) - max(-r0, 0.0) * 0.25;   // crests light, troughs shade                               // ripple crests catch light
  vec2 vv = uv * vec2(1.3, 0.8); col *= 1.0 - 0.35 * dot(vv, vv);
  gl_FragColor = vec4(finish(col), 1.0);
}`,
  // Rain: falling glyph columns (a pre-drawn glyph atlas in texture S) in the theme accent, two depth layers,
  // bright heads and fading tails, soft glow, dim overall and darker across the icon rows.
  matrix: `
float glyph(vec2 f, float id){
  vec2 a = vec2(mod(id, 8.0), floor(id / 8.0));
  return texture2D(S, (a + clamp(f, 0.04, 0.96)) / vec2(8.0, 4.0)).r;
}
vec3 layer(vec2 uv, float t, float cols, float sp, float k, float seed){
  vec2 g = vec2((uv.x + 0.5) * cols, (uv.y + 0.5) * cols * 1.15);
  float cx = floor(g.x);
  float h1 = hash(vec2(cx, seed)), h2 = hash(vec2(cx, seed + 1.0));
  float y = g.y + t * sp * (0.55 + 0.9 * h1) + h2 * 60.0;
  float cy = floor(y);
  vec2 f = vec2(fract(g.x), fract(y));
  float period = 14.0 + floor(h2 * 22.0);
  float kk = mod(cy, period) / period;
  float len = 0.35 + 0.5 * h1;
  float trail = kk < len ? pow(1.0 - kk / len, 2.2) : 0.0;
  float id = floor(hash(vec2(cx, cy) + floor(t * (0.3 + hash(vec2(cy, cx)) * 1.5))) * 32.0);
  float gl = glyph(f, id);
  float head = step(kk * period, 0.99);
  vec3 a = accOr(vec3(0.22, 1.0, 0.45));
  vec3 c = a * trail * gl * k + vec3(0.85, 1.0, 0.9) * head * gl * k * 1.2;
  return c + a * trail * k * 0.05 * pow(1.0 - abs(f.x - 0.5) * 2.0, 2.0);   // soft column glow, no box                                       // a faint column glow
}
void main(){
  vec2 uv = uv0(); float t = T * 1.2;
  vec3 col = vec3(0.004, 0.008, 0.006);
  col += layer(uv + O * 0.3, t, 34.0, 4.0, 0.30, 3.0);
  col += layer(uv + O * 0.8, t, 20.0, 6.5, 0.60, 9.0);
  float band = 0.55 + 0.45 * smoothstep(0.12, 0.42, abs(uv.y - 0.02));    // darker where the icons sit
  col *= band;
  vec2 v = uv * vec2(1.3, 0.8); col *= 1.0 - 0.3 * dot(v, v);
  gl_FragColor = vec4(finish(col), 1.0);
}`,
};

// ---------- GL helpers ----------
function makeProgram(gl, frag, raw) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const e = gl.getShaderInfoLog(s); gl.deleteShader(s); throw new Error(e || "shader"); }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, raw || HEAD + FRAG[frag]));
  gl.bindAttribLocation(p, 0, "p");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "link");
  const u = {};
  for (const n of ["R", "T", "Z", "O", "A", "P", "S", "SR", "L", "F"]) u[n] = gl.getUniformLocation(p, n);
  return { p, u };
}
// Second pass: the low-resolution picture (an 8-bit texture, LINEAR) drawn at the panel's full resolution, with one
// 8-bit step of interleaved gradient noise (Jimenez 2014) as dither, so neither blocks nor banding show. WebKitGTK
// does not smooth a CSS-stretched canvas (main, 2026-10-20), so the canvas itself is panel sized.
const BLIT_FS = `precision highp float;
uniform sampler2D L; uniform vec2 F;
void main(){
  vec3 c = texture2D(L, gl_FragCoord.xy / F).rgb;
  c += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;
const GL_OPTS = { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "low-power" };
function setupQuad(gl) {
  const b = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // one triangle covers the screen
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
}
function accentRGB() {
  const v = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (!m && /^#([0-9a-f]{3})$/i.test(v)) m = [0, v.slice(1).split("").map((c) => c + c).join("")];
  if (!m) return [0.43, 0.66, 1.0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// ---------- textures: the glyph atlas (rain) and the ripple field (water) ----------
let atlasCanvas = null;
function atlas() {
  if (atlasCanvas) return atlasCanvas;
  const c = document.createElement("canvas");
  c.width = 256; c.height = 128;
  const g = c.getContext("2d");
  g.fillStyle = "#000"; g.fillRect(0, 0, 256, 128);
  g.fillStyle = "#fff"; g.textAlign = "center"; g.textBaseline = "middle";
  g.font = "600 26px 'Geist Mono', monospace";
  const chars = "0123456789ZXKTRHNEW=+*<>:%$#@&|ABC";
  for (let i = 0; i < 32; i++) {
    const x = (i % 8) * 32 + 16, y = Math.floor(i / 8) * 32 + 17;
    g.save(); g.translate(x, y);
    if (i % 3 === 1) g.scale(-1, 1);              // mirrored glyphs read as code, not text
    g.fillText(chars[i], 0, 0);
    g.restore();
  }
  atlasCanvas = c;
  return c;
}
function lookTex(g, p, look) {
  if (look !== "water" && look !== "matrix") return;
  const tx = g.createTexture();
  g.activeTexture(g.TEXTURE0);
  g.bindTexture(g.TEXTURE_2D, tx);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
  if (look === "matrix") { g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true); g.texImage2D(g.TEXTURE_2D, 0, g.LUMINANCE, g.LUMINANCE, g.UNSIGNED_BYTE, atlas()); g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false); }
  else {
    g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
    const z = new Uint8Array(SIM_W * SIM_H).fill(128);
    g.texImage2D(g.TEXTURE_2D, 0, g.LUMINANCE, SIM_W, SIM_H, 0, g.LUMINANCE, g.UNSIGNED_BYTE, z);
  }
  g.uniform1i(p.u.S, 0);
  g.uniform2f(p.u.SR, look === "water" ? SIM_W : 256, look === "water" ? SIM_H : 128);
}
// Water ripples: a 72x160 height field stepped on the CPU (two buffers, the classic wave update) only while a
// ripple is alive, uploaded as an 11 KB texture per frame; when it has died down it is cleared and stops.
const SIM_W = 72, SIM_H = 160;
let sim = null;
function newSim() { return { a: new Float32Array(SIM_W * SIM_H), b: new Float32Array(SIM_W * SIM_H), u8: new Uint8Array(SIM_W * SIM_H), live: false, steps: 0, acc: 0 }; }
function simDrop(cx, cy) {
  if (!sim) return;
  const x = Math.round(cx / window.innerWidth * (SIM_W - 1)), y = Math.round((1 - cy / window.innerHeight) * (SIM_H - 1));
  for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) {
    const xx = x + i, yy = y + j;
    if (xx < 1 || yy < 1 || xx >= SIM_W - 1 || yy >= SIM_H - 1) continue;
    const r2 = (i * i + j * j) / 5;
    sim.a[yy * SIM_W + xx] -= 1.6 * Math.exp(-r2);
  }
  sim.live = true;
}
function simStep(dt) {
  if (!sim || !sim.live) return false;
  sim.acc += dt;
  let n = 0;
  while (sim.acc >= 1 / 60 && n < 3) {
    sim.acc -= 1 / 60; n++;
    const a = sim.a, b = sim.b, W = SIM_W;
    let mx = 0;
    for (let y = 1; y < SIM_H - 1; y++) for (let x = 1, i = y * W + 1; x < W - 1; x++, i++) {
      const v = ((a[i - 1] + a[i + 1] + a[i - W] + a[i + W]) * 0.5 - b[i]) * 0.975;
      b[i] = v;
      const m = v < 0 ? -v : v; if (m > mx) mx = m;
    }
    sim.a = b; sim.b = a; sim.steps++;
    if (mx < 0.008) { sim.a.fill(0); sim.b.fill(0); sim.live = false; break; }
  }
  const a = sim.a, u = sim.u8;
  for (let i = 0; i < u.length; i++) { const v = 128 + a[i] * 110; u[i] = v < 0 ? 0 : v > 255 ? 255 : v; }
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SIM_W, SIM_H, gl.LUMINANCE, gl.UNSIGNED_BYTE, u);
  return true;
}

// ---------- state ----------
const root = document.documentElement;
let cfg = null;                 // {look, always, log}
let cv = null, gl = null, prog = null, failed = false, fb = null;
let T = 7.0;                    // animation clock (s); a moment continues where the last one stopped
let speed = 0, target = 0, zoom = 1, zoomV = 0, offX = 0;
let prof = null, swellZ = 0;    // a gentle moment's profile ({t0, rate, ramp, swell, swellS, tauOut}, HOME) and its zoom swell
let raf = 0, timer = 0, last = 0, holdUntil = 0, momentEnd = 0, touching = 0, slow = false;
const rip = [];                 // {x, y, t0, amp}
const stats = { moments: 0, frames: 0, lastMoment: null, stillMs: 0, stills: 0, stillSkips: 0 };   // stillMs: the last still's capture
let mo = null, mo2 = null, cur = null, stillCb = null, acc = [0.43, 0.66, 1.0];

const reduced = () => root.dataset.rm === "1" || (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
const $ = (id) => document.getElementById(id);
const has = (id, c) => { const n = $(id); return !!n && n.classList.contains(c); };
// Is the wallpaper on screen and the screen lit? Not while the lock screen is up, dragged or flying off: the lock
// slides off the frame captured at screen off (the same one its backdrop shows) and the unlock moment starts when
// it is gone. Started at the finger's landing, the moment's first WebGL frames (the GPU waking, a full screen
// blit) came with the drag's first frames: 24 to 70 ms each instead of 8 (lock-wall lane, 2026-10-22).
// `away`: an app is in front. document.hidden alone is not enough (a compositor rule may keep the hidden home
// window rendering at a low rate), so a launch (the page's .launch-ghost) or the shell's 'phone-away' event sets
// it, and only 'phone-home' or the page coming back visible clears it.
let away = false;
function visible() {
  if (!cfg || away || document.hidden || has("aod", "show")) return false;
  if (has("lock", "show")) return false;
  if (has("appview", "open") || has("settings", "open") || has("transcript", "open") || has("switcher", "open")) return false;
  return !screenOff;
}
let screenOff = false;

function log(s) { if (cfg && cfg.log) console.log("livewall: " + s); }

function ensureCanvas() {
  if (cv) return;
  cv = document.createElement("canvas");
  cv.id = "livewall";
  cv.setAttribute("aria-hidden", "true");
  cv.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;display:block";
  const wall = $("wall");
  if (wall && wall.parentNode) wall.after(cv); else document.body.prepend(cv);
  // A GPU reset: the CSS stand-in shows meanwhile, and on restore the look's program is built again (#146; restore ran
  // initGL and draw only, prog stayed null, and the wall was a black canvas until a reload).
  const mine = cv;
  cv.addEventListener("webglcontextlost", (e) => { e.preventDefault(); gl = null; prog = null; blit = fbo = ltex = null; stop(); fallback(true); log("context lost"); });
  cv.addEventListener("webglcontextrestored", () => {
    if (cv !== mine || !cfg) return;               // turned off meanwhile
    if (initGL()) useLook(cfg.look);
    fallback(!gl || !prog);
    draw();
    if (gl && prog && cfg.always && visible()) drift();
    log("context restored" + (prog ? "" : ", still fallback"));
  });
}
let lw = 0, lh = 0, fbo = null, ltex = null, blit = null;
function size() {
  const dpr = window.devicePixelRatio || 1;
  const dv = (cfg && META[cfg.look] && META[cfg.look].div) || DIV;
  const W = Math.max(64, Math.round(window.innerWidth * dpr)), H = Math.max(64, Math.round(window.innerHeight * dpr));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const w = Math.max(32, Math.round(W / dv)), h = Math.max(32, Math.round(H / dv));
  if (gl && (w !== lw || h !== lh || !fbo)) {
    lw = w; lh = h;
    gl.activeTexture(gl.TEXTURE1);
    if (!ltex) ltex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, ltex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (!fbo) fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, ltex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
  }
}
function initGL() {
  if (failed) return false;
  try {
    gl = cv.getContext("webgl", GL_OPTS);
    if (!gl) throw new Error("no webgl");
    setupQuad(gl);
    lw = lh = 0; fbo = ltex = null;
    blit = makeProgram(gl, null, BLIT_FS);
    size();
    return true;
  } catch (e) { failed = true; gl = null; blit = null; console.log("livewall: still fallback (" + e.message + ")"); return false; }
}
function useLook(look) {
  if (!gl) return;
  try {
    if (prog) gl.deleteProgram(prog.p);
    prog = makeProgram(gl, look); gl.useProgram(prog.p);
    lookTex(gl, prog, look);
    sim = look === "water" ? newSim() : null;
  }
  catch (e) { prog = null; failed = true; console.log("livewall: shader failed, still fallback: " + e.message); }
}
function fallback(on) {
  if (on && cfg) { cv.style.background = lookCss(cfg.look); } else if (cv) cv.style.background = "";
}

function draw() {
  if (!gl || !prog) return;
  size();
  const u = prog.u, now = performance.now();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);                 // pass 1: the look at low resolution
  gl.viewport(0, 0, lw, lh);
  gl.useProgram(prog.p);
  gl.uniform2f(u.R, lw, lh);
  gl.uniform1f(u.T, T);
  gl.uniform1f(u.Z, zoom + swellZ);
  gl.uniform2f(u.O, offX, 0);
  gl.uniform3f(u.A, acc[0], acc[1], acc[2]);
  const P = new Float32Array(12);
  for (let i = 0; i < 3; i++) {
    const r = rip[i];
    if (r) { P[i * 4] = r.x; P[i * 4 + 1] = r.y; P[i * 4 + 2] = (now - r.t0) / 1000; P[i * 4 + 3] = r.amp; }
    else P[i * 4 + 2] = 99;
  }
  gl.uniform4fv(u.P, P);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);                // pass 2: smooth upscale and dither at full size
  gl.viewport(0, 0, cv.width, cv.height);
  gl.useProgram(blit.p);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, ltex);
  gl.uniform1i(blit.u.L, 1);
  gl.uniform2f(blit.u.F, cv.width, cv.height);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.activeTexture(gl.TEXTURE0);
  stats.frames++;
  if (cur) cur.frames++;
}

// ---------- the moment loop ----------
function frame() {
  // performance.now(), not the rAF argument: WebKitGTK's rAF timestamp is not on performance.now()'s clock
  // (seen 2026-10-19: a moment never ended because its hold deadline was never reached).
  const now = performance.now();
  raf = 0;
  if (!visible()) { stop(); return; }
  // the slow tail draws at half rate: a vblank under 12 ms after the last drawn frame is skipped (8.3 ms at 120 Hz)
  if (slow && last && now - last < 12) { raf = requestAnimationFrame(frame); return; }
  const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
  last = now;
  // gaps: full-rate frames only (the half-rate ones are 16.7 ms by design and counted in `half`)
  if (cur) { const g = now - cur.prev; cur.prev = now; if (!cur.frames) cur.first = g; else if (slow) cur.half++; else cur.gaps.push(g); }
  const base = cfg.always ? ALWAYS_RATE : 0;
  let want = touching || now < holdUntil ? 1 : base;
  // a gentle moment (home, unlock): the target speed moves on a smoothstep from the speed it found (prof.v0: 0
  // after an app, about 1 when the unlock drag was already moving it) to the profile's peak
  const pe = prof ? (now - prof.t0) / 1000 : 0;
  if (prof && prof.rate && !touching && now < holdUntil) { const x = Math.min(1, pe / prof.ramp); want = prof.v0 + (Math.max(base, prof.rate) - prof.v0) * x * x * (3 - 2 * x); }
  // the swell: from the zoom on screen (prof.base, left by a moment an app cut short) to 0, plus a sin^2 bump;
  // both have zero slope at the ends. Without a profile a leftover swell eases away.
  if (prof && pe < prof.swellS) { const x = pe / prof.swellS; swellZ = prof.base * (1 - x * x * (3 - 2 * x)) + prof.swell * Math.pow(Math.sin(Math.PI * x), 2); }
  else if (swellZ) { swellZ *= Math.exp(-dt / 0.35); if (swellZ < 1e-4) swellZ = 0; }
  // ease toward the target speed: quick in (0.18 s), slow out (TAU_OUT)
  const tau = want > speed ? 0.18 : prof ? prof.tauOut : TAU_OUT;
  speed += (want - speed) * (1 - Math.exp(-dt / tau));
  T += dt * speed;
  if (T > 10000) T -= 9000;
  // zoom and page offset settle on a critically damped spring
  const k = 60, c = 2 * Math.sqrt(k);
  zoomV += (-(zoom - 1) * k - zoomV * c) * dt; zoom += zoomV * dt;
  offX += (0 - offX) * (1 - Math.exp(-dt / 0.35));
  while (rip.length && (now - rip[0].t0) > 2600) rip.shift();
  const simLive = simStep(dt);
  draw();
  const still = !touching && Math.abs(zoom - 1) < 0.001 && Math.abs(offX) < 0.001 && !swellZ && !rip.length && !simLive && !(sim && sim.live);
  const settled = still && now >= holdUntil && Math.abs(speed - base) < END_SPEED;
  if ((settled && !cfg.always) || now > momentEnd) { endMoment(); if (cfg.always && visible()) drift(); return; }
  if (settled && cfg.always) { endMoment(); drift(); return; }
  // half rate: easing out (not in), no finger, the offset within 10 panel px of rest (moving under half a pixel per frame)
  slow = !touching && want <= speed && speed < SLOW_SPEED && Math.abs(offX) < 0.004 && Math.abs(zoom - 1) < 0.002 && !rip.length && !simLive && !(sim && sim.live);
  raf = requestAnimationFrame(frame);
}
function endMoment() {
  if (cur) {
    const g = cur.gaps.slice().sort((a, b) => a - b);
    // first: ms from the trigger to the first drawn frame; gaps: the first 60 frame gaps in ms (for /api/ui-text)
    stats.lastMoment = { kind: cur.kind, frames: cur.frames, ms: Math.round(performance.now() - cur.t0), first: Math.round(cur.first || 0),
      p95: g.length ? Math.round(g[Math.floor(g.length * 0.95)] * 10) / 10 : 0, max: g.length ? Math.round(g[g.length - 1] * 10) / 10 : 0,
      over12: g.filter((x) => x > 12).length, half: cur.half, gaps: cur.gaps.slice(0, 60).map((x) => Math.round(x * 10) / 10).join(" ") };
    log("moment " + JSON.stringify(stats.lastMoment));
    cur = null;
  }
  last = 0; prof = null; slow = false;
  if (busyEnd) { busyEnd = 0; busyHint(0); }
}
// "Always moving": a slow drift at ALWAYS_FPS from a timeout (no rAF: no vblank wakeups between frames).
function drift() {
  clearTimeout(timer); timer = 0;
  if (!cfg || !cfg.always || !gl || !visible() || searchOpen() || raf) return;
  const t0 = performance.now();
  timer = setTimeout(() => {
    timer = 0;
    if (!cfg || !cfg.always || raf || !visible() || searchOpen()) return;
    const dt = Math.min(0.1, (performance.now() - t0) / 1000);
    speed = ALWAYS_RATE;
    T += dt * speed;
    if (swellZ) { swellZ *= Math.exp(-dt / 0.35); if (swellZ < 1e-4) swellZ = 0; }   // a swell left by a cut moment
    draw();
    drift();
  }, 1000 / ALWAYS_FPS);
}
function stop() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0; clearTimeout(timer); timer = 0;
  if (cur) endMoment();
  touching = 0;
  // Stopped mid-moment (an app opened over a swipe's ease-out): the canvas keeps that frame, so the clock,
  // zoom and offset stay where they are, but their velocities go to rest. The next moment eases in from
  // there instead of resuming at the old speed (2026-10-21). swellZ stays: it is part of the frame shown.
  speed = 0; zoomV = 0; prof = null; holdUntil = 0; slow = false;
}
// A moment: run for at least `ms`, with an optional zoom kick (pick) and page nudge. `gentle` (HOME, UNLOCK) gives
// it a profile instead: smooth ease in from rest, a lower peak speed, a zoom swell that starts and ends at 0.
function moment(kind, ms, zoomFrom, nudge, gentle) {
  if (!cfg || !gl || !prog) return;
  if (reduced() || !visible() || searchOpen()) return;
  const now = performance.now();
  holdUntil = Math.max(holdUntil, now + ms);
  momentEnd = Math.max(momentEnd, now + ms + MAX_MOMENT);
  if (zoomFrom) { zoom = Math.max(zoom, zoomFrom); zoomV = 0; }
  if (nudge) offX += nudge;
  // a second call of the same kind keeps the first's curve; another kind takes over from the swell and speed on screen
  if (gentle) { if (!prof || prof.kind !== kind) prof = { ...gentle, kind, t0: now, base: swellZ, v0: speed }; }
  else if (prof) prof.rate = 0;               // a touch or swipe during the arrival runs at its own speed
  clearTimeout(timer); timer = 0;
  if (!cur) { stats.moments++; cur = { kind, t0: now, prev: now, frames: 0, half: 0, gaps: [] }; }
  slow = false;                               // a new trigger draws its next vblank
  if (!raf) { last = 0; raf = requestAnimationFrame(frame); }
  busyHint(now + ms + EASE_TAIL);
}
// A moment eases out for seconds after the finger lifts, past phone-idled's 2 s touch hold; at the 60 Hz scan
// the page then draws at 30 fps. Tell the shell how long the motion still runs (refreshgov busy hint), once per
// moment and again only when its end moves later; endMoment releases it (2026-10-21).
const EASE_TAIL = 2800;          // ms the ease-out runs after the moment's own time
let busyEnd = 0;
function busyHint(end) {
  if (end < busyEnd + 300 && end > 0) return;
  busyEnd = end;
  const secs = end > 0 ? (end - performance.now()) / 1000 : 0;
  try { window.webkit.messageHandlers.host.postMessage(JSON.stringify({ op: "refresh-busy", secs: Math.max(0, secs) })); } catch (e) { /* not hosted */ }
}

// ---------- triggers ----------
function toUV(cx, cy) {
  const W = window.innerWidth, H = window.innerHeight;
  return [(cx / W - 0.5) * (W / H), 0.5 - cy / H];
}
let downX = 0, downY = 0;
function onDown(e) {
  away = false;                // the home page only gets touches when it is in front (a launch that failed)
  if (!cfg || reduced()) return;
  const t = e.target;
  // touches on sheets, Settings, search, an app or the lock screen are not on the wallpaper (the unlock moment
  // starts when the lock is gone, onDom)
  if (t && t.closest && t.closest("#settings,#transcript,#appview,#switcher,#cz,#aod,#lock,#search,.sheet")) return;
  downX = e.clientX; downY = e.clientY;
  touching = 1;
  // a finger on an icon may be a launch: wait until it moves (a page swipe) before starting a moment
  onIcon = !!(t && t.closest && t.closest(".app,.app-icon,button,a"));
  if (!onIcon) moment("touch", 900);
}
let onIcon = false;
function onMove(e) {
  if (!touching || !cfg) return;
  const dx = e.clientX - downX;
  if (onIcon && Math.hypot(dx, e.clientY - downY) > 12) { onIcon = false; moment("swipe", 900); }
  // pages slide: the picture follows a little (parallax, like Android's onOffsetsChanged)
  if (Math.abs(dx) > 12) { offX = Math.max(-0.12, Math.min(0.12, -dx / window.innerWidth * 0.12)); }
}
function onUp(e) {
  if (!touching) return;
  touching = 0;
  if (!cfg || reduced()) return;
  if (onIcon) { onIcon = false; return; }                 // a tap on an icon: the app opens, no moment
  const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
  // a tap on empty wallpaper drops a ripple (water, liquid, glow use it)
  if (moved < 12 && e.target && e.target.closest && !e.target.closest("button,a,input,textarea,.app,.app-icon,#lock")) {
    if (sim) simDrop(e.clientX, e.clientY);
    else {
      const [x, y] = toUV(e.clientX, e.clientY);
      rip.push({ x, y, t0: performance.now(), amp: 1 });
      if (rip.length > 3) rip.shift();
    }
    moment("ripple", 1200);
  } else moment(moved > 40 && Math.abs(e.clientY - downY) > Math.abs(e.clientX - downX) ? "pull" : "swipe", 1200);
}
// A cancelled touch is no lift (2026-10-21): onUp read its target and position (often the last one, or 0,0) as a
// tap or a swipe and ran a moment for it. It only lets go of the finger. A lift that never comes is also let go
// when the page hides or the shell sends phone-away (stop() clears touching), else by the next touch.
function onCancel() { touching = 0; onIcon = false; }
function onEvent(e) {
  const ev = e.detail || {};
  // the still is taken after app.js has put the lock (or the always-on view) up for this event
  if (ev.type === "lock") { screenOff = true; stop(); setTimeout(captureStill, 0); }
  else if (ev.type === "unlock") { screenOff = false; setTimeout(() => moment("unlock", 1600, 0, 0, UNLOCK), 30); }
  // /api/navigate (assistant, alarms, share) also brings home to the front: the gentle arrival, not the unlock's
  // zoom kick, and nothing of its own while a 'phone-home' arrival is already waiting (2026-10-21)
  else if (ev.type === "navigate" && ev.view !== "lock") { screenOff = false; setTimeout(() => { if (!homeWait) moment("home", 1400, 0, 0, HOME); }, 30); }
  else if (ev.type === "navigate" && ev.view === "lock") screenOff = false;
}
function goAway() { away = true; stop(); onIcon = false; cancelHome(); }
// The arrival waiting to start: {t: timeout, f: 'phone-motion-done' listener}. One at a time: a return home
// brings both 'phone-home' and 'visibilitychange', and each used to schedule its own 'home' moment, so a second
// kick landed 0 to 30 ms into the first (2026-10-21).
let homeWait = null, motionDone = 0;
function cancelHome() {
  if (!homeWait) return;
  clearTimeout(homeWait.t);
  if (homeWait.f) window.removeEventListener("phone-motion-done", homeWait.f);
  homeWait = null;
}
function onMotionDone() { motionDone = Date.now(); }
function onVis(e) {
  if (document.hidden) { stop(); onIcon = false; cancelHome(); return; }
  if (e && e.type === "phone-home") away = false;
  else if (away && e && e.type === "visibilitychange") away = false;
  if (!cfg || homeWait) return;
  // back on the home screen from an app: the picture eases into motion from the frame it stopped on (HOME)
  // When the shell's motion layer is closing an app into its icon (window.__motionClose, app.js), the moment
  // waits until that motion is over: started at once, its first WebGL frames competed with the close for the
  // GPU and the compositor (20-40 ms frame gaps at the start of every close, applaunch 2026-10-20), and a
  // moment run under the layer is partly spent when it unmaps, so the first frame seen is not the one left
  // on screen. A close that already ended (its 'phone-motion-done' came before this event) does not wait
  // for a second one; the window is 3 s, as in app.js (it was 1.5 s, so a slow pill drag did not wait).
  const mc = window.__motionClose && Date.now() - window.__motionClose < 3000 && motionDone < window.__motionClose;
  const go = () => { homeWait = null; if (visible()) moment("home", 1400, 0, 0, HOME); else if (cfg && cfg.always) drift(); };
  if (mc) {                       // the shell sends 'phone-motion-done' when its layer is gone (3 s at most)
    const f = () => { window.removeEventListener("phone-motion-done", f); clearTimeout(homeWait.t); homeWait.f = null; homeWait.t = setTimeout(go, 30); };
    homeWait = { f, t: setTimeout(f, 3000) };
    window.addEventListener("phone-motion-done", f);
  } else homeWait = { f: null, t: setTimeout(go, 60) };
}
function onDom() {
  if (!cfg) return;
  const was = lockWas;
  lockWas = has("lock", "show");
  if (!visible()) { stop(); return; }
  // Search opened over a moment (a pull down starts one): its frost covers the picture within about 0.3 s, so the
  // moment gets 0.6 s more instead of its 4 s ease-out, and none starts while it is open (2026-10-22: 470 frames
  // of WebGL went on under the open pane and the keyboard's slide).
  if (searchOpen()) { if (raf) { holdUntil = 0; momentEnd = Math.min(momentEnd, performance.now() + 600); } clearTimeout(timer); timer = 0; return; }
  if (!raf && !timer) {
    // the lock just went away (the unlock's fly-off is over), or a sheet closed: a short moment; with always on,
    // the drift resumes
    if (was && !lockWas) moment("unlock", 1600, 0, 0, UNLOCK);
    else if (cfg.always) drift();
  }
}
const searchOpen = () => has("search", "open");
let lockWas = false;

function attach() {
  if (mo) return;
  // the listeners were off while no look was set: a screen-off seen before then must not stick (2026-10-20: an
  // "Always moving" pick after a screen off and wake never started, screenOff was still true)
  screenOff = false; away = false;
  document.addEventListener("pointerdown", onDown, { capture: true, passive: true });
  document.addEventListener("pointermove", onMove, { capture: true, passive: true });
  document.addEventListener("pointerup", onUp, { capture: true, passive: true });
  document.addEventListener("pointercancel", onCancel, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("phone-event", onEvent);
  window.addEventListener("phone-home", onVis);
  window.addEventListener("phone-away", goAway);
  window.addEventListener("phone-motion-done", onMotionDone);
  mo = new MutationObserver(onDom);
  // a launch ghost appears when an app is opened from the grid: the app will be in front
  // (app.js makes the ghost once and then toggles its `hidden`)
  const watchGhost = (n) => { if (n.classList && n.classList.contains("launch-ghost")) { mo2.observe(n, { attributes: true, attributeFilter: ["hidden"] }); if (!n.hidden) goAway(); } };
  mo2 = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "attributes") { if (!m.target.hidden) goAway(); }
      else for (const n of m.addedNodes) watchGhost(n);
    }
  });
  mo2.observe(document.body, { childList: true });
  document.querySelectorAll(".launch-ghost").forEach(watchGhost);
  for (const id of ["lock", "aod", "appview", "settings", "transcript", "switcher", "search"]) { const n = $(id); if (n) mo.observe(n, { attributes: true, attributeFilter: ["class"] }); }
  lockWas = has("lock", "show");
}
function detach() {
  if (!mo) return;
  document.removeEventListener("pointerdown", onDown, { capture: true });
  document.removeEventListener("pointermove", onMove, { capture: true });
  document.removeEventListener("pointerup", onUp, { capture: true });
  document.removeEventListener("pointercancel", onCancel, { capture: true });
  document.removeEventListener("visibilitychange", onVis);
  window.removeEventListener("phone-event", onEvent);
  window.removeEventListener("phone-home", onVis);
  window.removeEventListener("phone-away", goAway);
  window.removeEventListener("phone-motion-done", onMotionDone);
  cancelHome();
  mo.disconnect(); mo = null;
  if (mo2) { mo2.disconnect(); mo2 = null; }
}

// The lock screen and Settings backdrops are plain images (--wallpaper, --wall-soft). When the screen goes
// off, draw one frame and keep it as a blob, so the next lock screen shows the picture where it stopped.
// Synchronous (lock-wall lane, 2026-10-22): canvas.toBlob answered only after the page's next rendering update,
// which a page that is not drawn (screen off, a reload in the dark) gets at the wake, so the first frames of that
// lock screen showed the old still or the look's CSS gradient, then the picture. Quarter size: the look is drawn
// at 1/5 of the panel, so the copy loses nothing that shows, and it takes about 35 ms. A reload in the dark
// showed its first paint (plain --bg, no still, no notifications) for about 4 frames of the wake's fade in: a page
// loaded in the dark gets no frames on the panel until the wake (img.decode() does not resolve there either), and
// loading the blob at once through an Image did not change it (page2 lane, issue #573). That first paint is black
// now (html.boot-veil, app.js; issue #587).
// A lock with no frame drawn since the last still (the look stood still, or the screen was off) keeps that still:
// the copy would be the same picture (#147; it ran on every lock). A new look forces one (setLiveWall).
let stillUrl = "", stillFrames = -1;
function captureStill(force) {
  if (!gl || !prog || !stillCb) return;
  if (!force && stillUrl && stats.frames === stillFrames) { stats.stillSkips++; return; }
  const t0 = performance.now();
  draw();                                        // same task as the copy: the drawing buffer is still there
  let b = null;
  try {
    const c = document.createElement("canvas");
    c.width = cv.width >> 2; c.height = cv.height >> 2;
    c.getContext("2d").drawImage(cv, 0, 0, c.width, c.height);
    const s = atob(c.toDataURL("image/jpeg", 0.9).split(",")[1]), u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    b = new Blob([u], { type: "image/jpeg" });
  } catch (e) { log("still failed: " + e.message); return; }
  const old = stillUrl, url = stillUrl = URL.createObjectURL(b);
  stats.stillMs = Math.round(performance.now() - t0);
  stats.stills++; stillFrames = stats.frames;
  stillCb(url);
  if (old) setTimeout(() => URL.revokeObjectURL(old), 5000);
}
export function onStill(fn) { stillCb = fn; }
export function captureNow() { captureStill(true); }

export function setLiveWall(c) {
  const on = c && LIVE_LOOKS.some(([id]) => id === c.look);
  if (!on) {
    cfg = null; stop(); detach();
    if (cv) {
      const ext = gl && gl.getExtension("WEBGL_lose_context");
      if (ext) ext.loseContext();              // give the GPU memory back
      cv.remove(); cv = null; gl = null; prog = null; blit = fbo = ltex = null; lw = lh = 0;
    }
    root.removeAttribute("data-livewall");
    return;
  }
  const lookChanged = !cfg || cfg.look !== c.look;
  cfg = { look: c.look, always: !!c.always, log: !!c.log };
  root.dataset.livewall = c.look;
  ensureCanvas();
  if (!gl && !failed) initGL();
  acc = accentRGB();
  if (gl && lookChanged) useLook(c.look);
  fallback(!gl || !prog);
  attach();
  stop();
  draw();                                        // the still frame
  if (lookChanged) captureStill(true);
  if (gl && prog && visible()) { if (lookChanged && !reduced()) moment("pick", 1600, 1.04); else if (cfg.always) drift(); }
}
// A new theme or accent: the Glow look follows the accent.
export function liveAccent() { if (!cfg) return; acc = accentRGB(); if (!raf) draw(); }

// Picker tiles: each look drawn once on a small offscreen canvas, read back as an image, context freed. One look
// per idle slice (#147: all 8 compiled and drawn in one task as the wallpaper controls opened), each tile handed to
// onTile as it is ready, and kept in sessionStorage under its shader and the accent, so a reopen or a reload of the
// page draws nothing. liveThumbs(onTile?) -> Promise<{id: dataURL}> with every tile that could be drawn.
let thumbs = null;
const idleSlice = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 200 }) : (f) => setTimeout(f, 16);
function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619); return (h >>> 0).toString(36); }
export function liveThumbs(onTile) {
  const a = accentRGB(), aKey = a.map((v) => Math.round(v * 255)).join(".");
  if (thumbs && thumbs.aKey === aKey) { if (onTile) thumbs.p.then((o) => { for (const id in o) onTile(id, o[id]); }); return thumbs.p; }
  const out = {}, todo = [];
  const key = (id) => "lwt:" + id + ":" + hash(VERT + HEAD + (FRAG[id] || "")) + ":" + aKey;
  for (const [id] of LIVE_LOOKS) {
    let u = null;
    try { u = sessionStorage.getItem(key(id)); } catch (e) { /* no storage: draw it */ }
    if (u) { out[id] = u; if (onTile) onTile(id, u); } else todo.push(id);
  }
  const p = new Promise((resolve) => {
    if (!todo.length) { resolve(out); return; }
    let c = null, g = null;
    const done = () => {
      const ext = g && g.getExtension("WEBGL_lose_context");
      if (ext) ext.loseContext();
      resolve(out);
    };
    try {
      c = document.createElement("canvas");
      c.width = 68; c.height = 120;
      g = c.getContext("webgl", { ...GL_OPTS, preserveDrawingBuffer: true });
      if (!g) throw new Error("no webgl");
      setupQuad(g);
      g.viewport(0, 0, c.width, c.height);
    } catch (e) { done(); return; }          // tiles fall back to the CSS stills
    const one = () => {
      const id = todo.shift();
      if (!id || g.isContextLost()) { done(); return; }
      try {
        const pr = makeProgram(g, id);
        g.useProgram(pr.p);
        lookTex(g, pr, id);
        g.uniform2f(pr.u.R, c.width, c.height); g.uniform1f(pr.u.T, 7.0); g.uniform1f(pr.u.Z, 1); g.uniform2f(pr.u.O, 0, 0);
        g.uniform3f(pr.u.A, a[0], a[1], a[2]);
        const P = new Float32Array(12); P[2] = P[6] = P[10] = 99; g.uniform4fv(pr.u.P, P);
        g.drawArrays(g.TRIANGLES, 0, 3);
        const u = out[id] = c.toDataURL("image/jpeg", 0.85);
        g.deleteProgram(pr.p);
        try { sessionStorage.setItem(key(id), u); } catch (e) { /* full: drawn again next time */ }
        if (onTile) onTile(id, u);
      } catch (e) { /* this tile keeps its CSS still */ }
      if (todo.length) idleSlice(one); else done();
    };
    idleSlice(one);
  });
  thumbs = { aKey, p };
  return p;
}

// One still of a look for a page without the moving canvas: the lock screen (phone-locker's lock.html). Until
// 2026-11-18 it showed the look's CSS stand-in (lookCss), which for Rain is a set of thin vertical stripes; the owner:
// "i dont like how the lock screen looks when u have a live wallpaper set". Drawn the way the home page draws it (the
// look's own fraction of the panel, the page's accent, the picker tile's clock T 7), read back as a JPEG data URL,
// context freed at once. About one frame of GPU work per wallpaper change. null without WebGL or on a shader error.
export function lookStill(id, W, H) {
  if (!LIVE_LOOKS.some(([l]) => l === id)) return null;
  const dv = (META[id] && META[id].div) || DIV, a = accentRGB();
  let g = null, url = null;
  try {
    const c = document.createElement("canvas");
    c.width = Math.max(32, Math.round(W / dv)); c.height = Math.max(32, Math.round(H / dv));
    g = c.getContext("webgl", { ...GL_OPTS, preserveDrawingBuffer: true });
    if (!g) return null;
    setupQuad(g);
    g.viewport(0, 0, c.width, c.height);
    const pr = makeProgram(g, id);
    g.useProgram(pr.p);
    lookTex(g, pr, id);
    g.uniform2f(pr.u.R, c.width, c.height); g.uniform1f(pr.u.T, 7.0); g.uniform1f(pr.u.Z, 1); g.uniform2f(pr.u.O, 0, 0);
    g.uniform3f(pr.u.A, a[0], a[1], a[2]);
    const P = new Float32Array(12); P[2] = P[6] = P[10] = 99; g.uniform4fv(pr.u.P, P);
    g.drawArrays(g.TRIANGLES, 0, 3);
    url = c.toDataURL("image/jpeg", 0.92);
  } catch (e) { console.log("livewall: lock still failed: " + e.message); url = null; }
  const ext = g && g.getExtension("WEBGL_lose_context");
  if (ext) ext.loseContext();
  return url;
}

// For checks over ssh: window.phoneLiveWall() in the home page.
window.phoneLiveWall = () => ({ cfg, webgl: !!gl, look: !!prog, fallback: failed, size: cv ? [cv.width, cv.height] : null, running: !!raf, drift: !!timer, T: Math.round(T * 100) / 100, ...stats });
