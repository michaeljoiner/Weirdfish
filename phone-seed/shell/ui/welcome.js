// First run: one flow, one overlay (#welcome), one progress bar (owner 2026-11-25: "make the Onboarding flow look nicer,
// more logical flow, everything streamlined and doesnt kick u out to separate apps its all integrated"). It replaced
// ui/setup.js (a release image's first-boot setup) and the old welcome tour, which ran one after the other with their
// own looks, and handed off to Settings pages and to Bazaar. docs/ONBOARDING.md has the pages and the rules.
//
// Sections and pages (each page shows only when it has something to do, see VISIBLE):
//   Security      password (first boot only, always first, never again), pin, finger (only when the reader works)
//   Connectivity  wifi, location and timezone (first boot)
//   Your agent    name, agents (sign in, in place), control (first boot: the agents' root rule, after its warning)
//   Personalize   appearance, wallpaper, display
//   Home screen   myapps, sites, getapps (Flathub apps installed in the background), gestures
//   done
// A development phone (no first-boot flag) gets "hello" instead of the password and skips location, time zone and
// control. Modes: firstboot (the flag, GET /api/setup pending, or a first-boot run a reload interrupted), welcome (first
// run on a development phone, or Settings > About > Welcome tour / POST /api/welcome {open:true}: replay), preview
// (POST /api/setup/preview {step}, the "setup-preview" event or #setup-preview: the first-boot pages with no writes).
// Where the flow is lives on the server (POST /api/welcome {page, setupStep}), so a reload comes back on that page.
// Back: the header arrow or the system back gesture (window.phoneLayerBack); it returns to the page the owner came
// from, never to the password. Skip (header) jumps to the summary from the agent section on.
// The only step that leaves the flow is an agent's own sign-in page in the browser; when the sign-in ends, the flow
// brings the home screen (and itself) back to the front (POST /api/navigate {view:"home"}).
import { nameProblem, tidyName } from "./settings-assistant.js";
import { applyAppearance } from "./customize.js";
import { WARNING } from "./settings-agentsroot.js";          // the same warnings Settings, Agents shows (#242)
import { passcodeEntry, passcodeStrength } from "./passcode.js";
import { enrollSheet } from "./settings-fingerprints.js";
import { FINGER_LABEL } from "./fp-ui.js";
import { fingerView, mergeFingers } from "./welcome-finger.js";
import { wallpaperFirstView } from "./welcome-wall.js";
import { LIVE_LOOKS, lookCss, liveThumbs } from "./livewall.js";
import { qr, drawQr } from "./qr.js";
import { secretBox } from "./pwfield.js";             // the eye on every password field (#66)
import { pairButton } from "./pairsheet.js";   // #69: send the key from a computer or another phone

const CSS = `
#welcome { position: fixed; inset: 0; z-index: 8500; background: var(--bg); color: var(--text); display: flex; flex-direction: column;
  overflow: hidden; -webkit-user-select: none; user-select: none; font-family: var(--font); animation: wl-open 0.32s ease both; }
#welcome.closing { animation: wl-close 0.42s cubic-bezier(0.4, 0, 0.2, 1) both; pointer-events: none; }
@keyframes wl-open { from { opacity: 0; } }
@keyframes wl-close { to { opacity: 0; transform: scale(1.04); } }
html.wl-open #edge, html.wl-open #edge-r { z-index: 8501; }
#welcome button { font-family: inherit; -webkit-tap-highlight-color: transparent; }
#welcome .st-btn:disabled { opacity: 0.42; }
#welcome .wl-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* header: back, progress (one segment per section), skip */
#welcome .wl-top { flex: none; display: grid; grid-template-columns: calc(76px * var(--u)) minmax(0, 1fr) calc(76px * var(--u));
  align-items: center; padding: calc(36px * var(--u)) calc(6px * var(--u)) calc(4px * var(--u)); min-height: calc(44px * var(--u)); }
#welcome .wl-back { justify-self: start; width: calc(44px * var(--u)); height: calc(44px * var(--u)); display: grid; place-items: center;
  color: var(--text); background: none; border: 0; border-radius: var(--radius-round); cursor: pointer; transition: opacity 0.2s, background 0.15s; }
#welcome .wl-back:active { background: var(--surface-2); }
#welcome .wl-back svg { width: calc(24px * var(--u)); height: calc(24px * var(--u)); }
#welcome .wl-back.off, #welcome .wl-skipall.off { opacity: 0; visibility: hidden; pointer-events: none; }
#welcome .wl-prog { display: flex; gap: calc(4px * var(--u)); align-items: center; transition: opacity 0.3s; }
#welcome .wl-prog.off { opacity: 0; }
#welcome .wl-prog i { flex: 1; height: calc(4px * var(--u)); border-radius: var(--radius-pill); position: relative; overflow: hidden;
  background: var(--dot-off, var(--surface-2)); }
#welcome .wl-prog i b { position: absolute; inset: 0; border-radius: inherit; background: var(--accent); transform-origin: left center;
  transform: scaleX(var(--f, 0)); transition: transform 0.55s cubic-bezier(0.2, 0.8, 0.2, 1); }
#welcome .wl-skipall { justify-self: end; min-width: calc(44px * var(--u)); height: calc(44px * var(--u)); padding: 0 calc(10px * var(--u));
  background: none; border: 0; border-radius: var(--radius-pill); color: var(--text-dim); font-size: calc(15px * min(var(--t), 1.25)); cursor: pointer; transition: opacity 0.2s; }
#welcome .wl-skipall:active { background: var(--surface-2); }

/* pages: a stage of absolutely placed pages, the old one slides out while the new one slides in */
#welcome .wl-stage { position: relative; flex: 1; min-height: 0; }
#welcome .wl-page { position: absolute; inset: 0; display: flex; flex-direction: column; }
#welcome .wl-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column;
  padding: calc(10px * var(--u)) calc(22px * var(--u)) calc(16px * var(--u)); }
#welcome .wl-body > * { flex: none; }
#welcome .wl-foot { flex: none; position: relative; display: flex; flex-direction: column; gap: calc(4px * var(--u)); background: var(--bg);
  padding: calc(10px * var(--u)) calc(22px * var(--u)) calc(22px * var(--u) + var(--kb, 0px)); }
#welcome .wl-foot[hidden] { display: none; }
#welcome .wl-foot::before { content: ""; position: absolute; left: 0; right: 0; top: calc(-20px * var(--u)); height: calc(20px * var(--u));
  background: linear-gradient(to bottom, transparent, var(--bg)); opacity: 0; transition: opacity 0.2s; pointer-events: none; }
#welcome .wl-page.lift .wl-foot::before { opacity: 1; }
#welcome .wl-foot .st-btn.big { width: 100%; margin: 0; }
#welcome .wl-foot .st-btn.link { min-height: calc(44px * var(--u)); }
#welcome .wl-page.in-f { animation: wl-in-f 0.38s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
#welcome .wl-page.in-b { animation: wl-in-b 0.38s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
#welcome .wl-page.out-f { animation: wl-out-f 0.24s cubic-bezier(0.4, 0, 1, 1) both; pointer-events: none; }
#welcome .wl-page.out-b { animation: wl-out-b 0.24s cubic-bezier(0.4, 0, 1, 1) both; pointer-events: none; }
@keyframes wl-in-f { from { opacity: 0; transform: translateX(calc(40px * var(--u))); } }
@keyframes wl-in-b { from { opacity: 0; transform: translateX(calc(-40px * var(--u))); } }
@keyframes wl-out-f { to { opacity: 0; transform: translateX(calc(-40px * var(--u))); } }
@keyframes wl-out-b { to { opacity: 0; transform: translateX(calc(40px * var(--u))); } }
#welcome .wl-body.rise > * { animation: wl-rise 0.46s cubic-bezier(0.2, 0.8, 0.2, 1) both; animation-delay: calc(var(--i, 0) * 34ms + 30ms); }
@keyframes wl-rise { from { opacity: 0; transform: translateY(calc(12px * var(--u))); } }
@keyframes wl-fade-in { from { opacity: 0; } }
@keyframes wl-fade-out { to { opacity: 0; } }
html[data-rm="1"] #welcome .wl-page.in-f, html[data-rm="1"] #welcome .wl-page.in-b { animation: wl-fade-in 0.18s linear both; }
html[data-rm="1"] #welcome .wl-page.out-f, html[data-rm="1"] #welcome .wl-page.out-b { animation: wl-fade-out 0.14s linear both; }
html[data-rm="1"] #welcome .wl-body.rise > *, html[data-rm="1"] #welcome .wl-mv { animation: none; }
html[data-rm="1"] #welcome.closing { animation: wl-fade-out 0.2s linear both; }
html[data-rm="1"] #welcome .wl-prog i b { transition: none; }
@media (prefers-reduced-motion: reduce) {
  #welcome .wl-page.in-f, #welcome .wl-page.in-b { animation: wl-fade-in 0.18s linear both; }
  #welcome .wl-page.out-f, #welcome .wl-page.out-b { animation: wl-fade-out 0.14s linear both; }
  #welcome .wl-body.rise > *, #welcome .wl-mv { animation: none; }
  #welcome.closing { animation: wl-fade-out 0.2s linear both; }
  #welcome .wl-prog i b { transition: none; }
}

/* page head */
#welcome .wl-glyph { width: calc(52px * var(--u)); height: calc(52px * var(--u)); border-radius: calc(16px * var(--u)); display: grid; place-items: center;
  margin: calc(6px * var(--u)) 0 calc(18px * var(--u)); color: var(--accent);
  background: color-mix(in srgb, var(--accent) 15%, var(--surface-2)); border: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border)); }
#welcome .wl-glyph svg { width: calc(26px * var(--u)); height: calc(26px * var(--u)); }
#welcome .wl-eyebrow { font-family: var(--font-mono); font-size: calc(11.5px * var(--t)); letter-spacing: var(--label-tracking, 0.08em);
  text-transform: var(--label-transform, uppercase); color: var(--accent); margin: 0 0 calc(6px * var(--u)); }
#welcome h1 { font-size: calc(30px * var(--t-title, min(var(--t), 1.4))); font-weight: 700; letter-spacing: -0.022em; line-height: 1.12;
  margin: 0 0 calc(10px * var(--u)); text-wrap: balance; outline: none; /* design: ok: large title */ }
#welcome .wl-lead { color: var(--text-dim); font-size: calc(15.5px * var(--t)); line-height: 1.45; margin: 0 0 calc(20px * var(--u)); text-wrap: pretty; }
#welcome .wl-fp-status { color: var(--accent); font-weight: 600; font-size: calc(15px * var(--t)); margin: calc(-4px * var(--u)) 0 calc(8px * var(--u)); }
#welcome .wl-note { color: var(--text-dim-2, var(--text-dim)); font-size: calc(13px * var(--t)); line-height: 1.42; margin: calc(4px * var(--u)) 0 calc(12px * var(--u)); }
#welcome .wl-center { align-items: center; text-align: center; }
#welcome .wl-center .wl-mid { margin: auto 0; display: flex; flex-direction: column; align-items: center; width: 100%; }
/* The glow is a circle 1.6x the fish that fades to nothing at its own edge (closest-side), and the hero is padded so
   that whole circle sits inside the page: the scrolling body used to cut its top off (owner, 8.2 walk). */
#welcome .wl-hero { --fish: calc(176px * var(--u)); position: relative; display: grid; place-items: center;
  padding: calc(var(--fish) * 0.36) 0; margin: 0 0 calc(var(--fish) * -0.24 + 18px * var(--u)); }
#welcome .wl-hero.small { --fish: calc(136px * var(--u)); }
#welcome .wl-hero::before { content: ""; position: absolute; left: 50%; top: 50%; width: calc(var(--fish) * 1.6); height: calc(var(--fish) * 1.6);
  transform: translate(-50%, -50%); border-radius: 50%; pointer-events: none;
  background: radial-gradient(circle closest-side, color-mix(in srgb, var(--accent) 26%, transparent) 0%,
    color-mix(in srgb, var(--accent) 11%, transparent) 48%, transparent 100%); }
#welcome .wl-fish { position: relative; width: var(--fish); height: auto; }
#welcome .wl-badge { display: inline-flex; align-items: center; padding: calc(5px * var(--u)) calc(12px * var(--u)); border-radius: var(--radius-pill);
  background: var(--surface-2); border: 1px solid var(--border); color: var(--text-dim); font-family: var(--font-mono);
  font-size: calc(11px * var(--t)); letter-spacing: 0.05em; text-transform: uppercase; margin: 0 0 calc(14px * var(--u)); }

/* cards and rows */
#welcome .wl-list { background: var(--card); border: 1px solid var(--border-2); border-radius: var(--radius-card); overflow: hidden;
  margin: 0 0 calc(14px * var(--u)); box-shadow: var(--elev, none); }
#welcome .wl-list > * + * { border-top: 1px solid var(--border); }
#welcome .wl-row { display: flex; align-items: center; gap: calc(14px * var(--u)); width: 100%; box-sizing: border-box; min-height: calc(58px * var(--u));
  padding: calc(11px * var(--u)) calc(16px * var(--u)); background: none; border: 0; color: var(--text); text-align: left; font-size: inherit; }
#welcome button.wl-row { cursor: pointer; transition: background 0.15s; }
#welcome button.wl-row:active { background: var(--surface-2); }
#welcome .wl-row .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: calc(2px * var(--u)); }
#welcome .wl-row .tx b { font-size: calc(15.5px * var(--t)); font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
#welcome .wl-row .tx span { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.35; }
#welcome .wl-row .val { flex: none; font-size: calc(14px * var(--t)); color: var(--text-dim); max-width: 55%; text-align: right; overflow-wrap: anywhere; }
#welcome .wl-ic { flex: none; width: calc(36px * var(--u)); height: calc(36px * var(--u)); border-radius: calc(11px * var(--u));
  display: grid; place-items: center; background: var(--surface-2); color: var(--accent); }
#welcome .wl-ic svg { width: calc(19px * var(--u)); height: calc(19px * var(--u)); }
#welcome .wl-ic.ok { background: color-mix(in srgb, var(--ok) 18%, var(--surface-2)); color: var(--ok); }
#welcome .wl-ic.dim { color: var(--text-dim); }
#welcome .wl-trail { flex: none; color: var(--text-dim-2, var(--text-dim)); display: grid; place-items: center; }
#welcome .wl-trail svg { width: calc(18px * var(--u)); height: calc(18px * var(--u)); }
#welcome svg.s { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
#welcome .wl-radio { flex: none; width: calc(24px * var(--u)); height: calc(24px * var(--u)); border-radius: 50%; display: grid; place-items: center;
  box-shadow: inset 0 0 0 calc(2px * var(--u)) var(--border-2); color: transparent; transition: background 0.18s, box-shadow 0.18s; }
#welcome .wl-radio svg { width: 62%; height: 62%; }
#welcome .on > .wl-radio, #welcome .wl-radio.on { background: var(--accent); box-shadow: none; color: var(--accent-text); }
#welcome .wl-state { display: flex; align-items: center; gap: calc(14px * var(--u)); padding: calc(14px * var(--u)) calc(16px * var(--u));
  border-radius: var(--radius-card); background: var(--card); border: 1px solid var(--border-2); margin: 0 0 calc(14px * var(--u)); }
#welcome .wl-state .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
#welcome .wl-state .tx b { font-size: calc(15.5px * var(--t)); font-weight: 600; }
#welcome .wl-state .tx span { font-size: calc(13px * var(--t)); color: var(--text-dim); }
#welcome .wl-lbl { font-family: var(--font-mono); font-size: calc(11.5px * var(--t)); color: var(--text-label, var(--text-dim));
  text-transform: var(--label-transform, uppercase); letter-spacing: var(--label-tracking, 0.06em); margin: calc(6px * var(--u)) calc(4px * var(--u)) calc(8px * var(--u)); }

/* busy and errors */
#welcome .wl-spin { flex: none; width: calc(18px * var(--u)); height: calc(18px * var(--u)); border-radius: 50%; box-sizing: border-box;
  border: calc(2px * var(--u)) solid color-mix(in srgb, currentColor 22%, transparent); border-top-color: currentColor; animation: wl-spin 0.8s linear infinite; }
@keyframes wl-spin { to { transform: rotate(360deg); } }
#welcome .wl-status { display: flex; align-items: center; gap: calc(10px * var(--u)); color: var(--text-dim); font-size: calc(14px * var(--t));
  min-height: calc(28px * var(--u)); margin: 0 calc(4px * var(--u)) calc(10px * var(--u)); }
#welcome .wl-status .wl-spin { color: var(--accent); }
#welcome .wl-status:empty { display: none; }
#welcome .wl-wait { margin: auto; display: grid; place-items: center; color: var(--accent); opacity: 0; animation: wl-fade-in 0.3s 0.25s both; }
#welcome .wl-wait .wl-spin { width: calc(28px * var(--u)); height: calc(28px * var(--u)); }
#welcome .wl-err { color: var(--danger); font-size: calc(13.5px * var(--t)); line-height: 1.4; margin: calc(4px * var(--u)) calc(4px * var(--u)) calc(10px * var(--u)); }
#welcome .wl-err:empty { display: none; }
#welcome .wl-warn { color: var(--text-dim); font-size: calc(13px * var(--t)); line-height: 1.4; margin: calc(6px * var(--u)) calc(4px * var(--u)) 0; }
#welcome .wl-warn:empty { display: none; }
#welcome .st-btn .wl-spin { display: inline-block; vertical-align: -0.2em; margin-right: calc(8px * var(--u)); width: 1em; height: 1em; }

/* fields */
#welcome .wl-field { position: relative; margin: 0 0 calc(10px * var(--u)); }
#welcome .wl-field .st-input, #welcome .wl-input { width: 100%; box-sizing: border-box; flex: none; height: calc(52px * var(--u)); border-radius: var(--radius);
  padding: 0 calc(16px * var(--u)); font-size: calc(16px * var(--t)); -webkit-user-select: text; user-select: text; }
#welcome .wl-rules { display: flex; flex-direction: column; gap: calc(6px * var(--u)); margin: calc(4px * var(--u)) calc(4px * var(--u)) calc(12px * var(--u)); }
#welcome .wl-rule { display: flex; align-items: center; gap: calc(10px * var(--u)); font-size: calc(13.5px * var(--t)); color: var(--text-dim); transition: color 0.2s; }
#welcome .wl-rule i { flex: none; width: calc(18px * var(--u)); height: calc(18px * var(--u)); border-radius: 50%; display: grid; place-items: center;
  box-shadow: inset 0 0 0 calc(1.5px * var(--u)) var(--border-2); color: transparent; transition: background 0.2s, box-shadow 0.2s; }
#welcome .wl-rule i svg { width: 70%; height: 70%; }
#welcome .wl-rule.ok { color: var(--text); }
#welcome .wl-rule.ok i { background: var(--ok); box-shadow: none; color: var(--bg); }

/* pin pad inside the page */
#welcome .wl-pad { flex: 1; display: flex; flex-direction: column; justify-content: center; }

/* Wi-Fi */
#welcome .wl-sig { position: relative; }
#welcome .wl-sig svg path { opacity: 0.25; }
#welcome .wl-sig[data-l="1"] svg .a1, #welcome .wl-sig[data-l="2"] svg .a1, #welcome .wl-sig[data-l="2"] svg .a2,
#welcome .wl-sig[data-l="3"] svg path { opacity: 1; }
#welcome .wl-join { display: flex; flex-direction: column; gap: calc(10px * var(--u)); padding: calc(14px * var(--u)) calc(16px * var(--u)) calc(16px * var(--u));
  background: var(--surface); }
#welcome .wl-join .wl-field { margin: 0; }
#welcome .wl-join.busy .st-input, #welcome .wl-join.busy .pw-eye { opacity: 0.6; }
#welcome .wl-join-acts { display: flex; gap: calc(8px * var(--u)); }
#welcome .wl-join-acts .st-btn { flex: 1; min-height: calc(46px * var(--u)); }

/* agents */
#welcome .wl-agent { display: flex; flex-direction: column; }
#welcome .wl-logo { flex: none; width: calc(40px * var(--u)); height: calc(40px * var(--u)); border-radius: calc(12px * var(--u)); display: grid; place-items: center;
  background: var(--surface-2); color: var(--text); padding: calc(8px * var(--u)); box-sizing: border-box; font-weight: 700; font-size: calc(16px * var(--t)); }
#welcome .wl-logo svg { width: 100%; height: 100%; display: block; }
#welcome .wl-mini { flex: none; min-height: calc(44px * var(--u)); padding: 0 calc(18px * var(--u)); font-size: calc(14px * var(--t)); font-weight: 600; }
#welcome .wl-done-badge { flex: none; display: inline-flex; align-items: center; gap: calc(6px * var(--u)); color: var(--ok); font-size: calc(14px * var(--t)); font-weight: 600; }
#welcome .wl-done-badge svg { width: calc(18px * var(--u)); height: calc(18px * var(--u)); }
#welcome .wl-panel { display: flex; flex-direction: column; gap: calc(10px * var(--u)); padding: calc(4px * var(--u)) calc(16px * var(--u)) calc(16px * var(--u));
  animation: wl-rise 0.3s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
#welcome .wl-panel:empty { display: none; }
#welcome .wl-panel p { margin: 0; color: var(--text-dim); font-size: calc(14px * var(--t)); line-height: 1.42; }
#welcome .wl-panel .st-btn.big { width: 100%; margin: 0; }
#welcome .wl-code { display: flex; align-items: center; gap: calc(12px * var(--u)); padding: calc(12px * var(--u)) calc(14px * var(--u));
  border-radius: var(--radius); background: var(--surface); border: 1px dashed var(--border-2); }
#welcome .wl-code b { flex: 1; min-width: 0; font-family: var(--font-mono); font-size: calc(22px * min(var(--t), 1.15)); font-weight: 500; letter-spacing: 0.08em; white-space: nowrap; }
#welcome .wl-qr { display: grid; place-items: center; gap: calc(8px * var(--u)); padding: calc(6px * var(--u)) 0; }
#welcome .wl-qr canvas { width: calc(180px * var(--u)); height: calc(180px * var(--u)); border-radius: calc(12px * var(--u)); image-rendering: pixelated; }

/* icon grid: Your apps, Popular sites */
#welcome .wl-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: calc(16px * var(--u)) calc(6px * var(--u)); margin: calc(4px * var(--u)) 0 calc(16px * var(--u)); }
#welcome .wl-tile { display: flex; flex-direction: column; align-items: center; gap: calc(7px * var(--u)); background: none; border: 0; padding: calc(4px * var(--u)) 0;
  color: var(--text); min-height: calc(44px * var(--u)); cursor: pointer; min-width: 0; }
#welcome .wl-tile .ic { position: relative; width: calc(56px * var(--u)); height: calc(56px * var(--u)); transition: opacity 0.22s, transform 0.22s, filter 0.22s; }
#welcome .wl-tile .app-icon { --ic: calc(56px * var(--u)); width: 100%; height: 100%; }
#welcome .wl-tile .ic > img { width: 100%; height: 100%; border-radius: var(--ic-radius, 27%); object-fit: cover; display: block; background: var(--surface-2); }
#welcome .wl-tile .nm { font-size: calc(12px * min(var(--t), 1.3)); color: var(--text-dim); max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#welcome .wl-tile.off .ic { opacity: 0.36; transform: scale(0.9); filter: grayscale(0.7); }
#welcome .wl-tile .bd { position: absolute; right: calc(-6px * var(--u)); bottom: calc(-6px * var(--u)); width: calc(23px * var(--u)); height: calc(23px * var(--u));
  border-radius: 50%; display: grid; place-items: center; background: var(--accent); color: var(--accent-text); box-shadow: 0 0 0 calc(2.5px * var(--u)) var(--bg);
  transition: background 0.2s, color 0.2s, transform 0.2s; }
#welcome .wl-tile .bd svg { width: 62%; height: 62%; }
#welcome .wl-tile.off .bd { background: var(--bg); color: transparent; box-shadow: 0 0 0 calc(2.5px * var(--u)) var(--bg), inset 0 0 0 calc(1.5px * var(--u)) var(--text-dim-3, var(--border-2)); }
#welcome .wl-tile.lock .bd { background: var(--surface-3, var(--surface-2)); color: var(--text-dim); }
#welcome .wl-tile:active .ic { transform: scale(0.94); }

/* Get apps */
#welcome .wl-appic { flex: none; width: calc(44px * var(--u)); height: calc(44px * var(--u)); border-radius: 24%; object-fit: cover; }
#welcome .wl-appic.g { display: grid; place-items: center; color: #fff; }
#welcome .wl-appic.g svg { width: 52%; height: 52%; }
#welcome .wl-type { display: inline-block; vertical-align: 0.12em; margin-left: calc(8px * var(--u)); padding: calc(2px * var(--u)) calc(7px * var(--u)); border-radius: var(--radius-pill);
  font-style: normal; font-family: var(--font-mono); font-size: calc(10.5px * var(--t)); font-weight: 600; letter-spacing: 0.03em; white-space: nowrap;
  color: var(--text-dim); background: var(--surface-2); border: 1px solid var(--border); }

#welcome .wl-learnbox { display: flex; flex-direction: column; align-items: flex-start; margin: calc(-4px * var(--u)) 0 calc(8px * var(--u)); }
#welcome .wl-learn { min-height: calc(44px * var(--u)); padding: 0 calc(4px * var(--u)); color: var(--accent); font-size: calc(14px * var(--t)); }
#welcome .wl-more-tx { margin-top: 0; animation: wl-fade-in 0.2s ease both; }

/* Popular sites: a sticky search and chip row over a long list */
#welcome .wl-sticky { position: sticky; top: calc(-10px * var(--u)); z-index: 2; background: var(--bg); margin: 0 calc(-22px * var(--u)) calc(4px * var(--u));
  padding: calc(10px * var(--u)) calc(22px * var(--u)) calc(4px * var(--u)); }
#welcome .wl-sticky .wl-field { margin-bottom: calc(8px * var(--u)); }
#welcome .wl-chiprow { display: flex; gap: calc(8px * var(--u)); overflow-x: auto; scrollbar-width: none; margin: 0 calc(-22px * var(--u));
  padding: 0 calc(22px * var(--u)) calc(6px * var(--u)); overscroll-behavior-x: contain; }
#welcome .wl-chiprow::-webkit-scrollbar { display: none; }
#welcome .wl-chiprow .wl-chip { flex: none; font-size: calc(14px * var(--t)); padding: 0 calc(14px * var(--u)); white-space: nowrap; }
#welcome .wl-chiprow .wl-chip[hidden] { display: none; }
#welcome .wl-site-ic { flex: none; width: calc(40px * var(--u)); height: calc(40px * var(--u)); border-radius: 24%; object-fit: cover; background: var(--surface-2); }
#welcome .wl-mono { display: grid; place-items: center; color: #fff; font-weight: 700; font-size: calc(18px * min(var(--t), 1.3)); text-shadow: 0 1px 2px rgba(0,0,0,0.18); }
#welcome .wl-site-ic.fresh { animation: wl-fade-in 0.25s ease both; }
#welcome .wl-site .tx span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#welcome .wl-site.added { opacity: 0.6; }
#welcome .wl-more { height: calc(48px * var(--u)); display: grid; place-items: center; }
#welcome .wl-more[hidden] { display: none; }

/* appearance, wallpaper, display (from the 2026-11-18 tour) */
#welcome .wl-seg { display: flex; background: var(--seg-track, var(--surface-2)); border-radius: var(--radius-pill); padding: calc(3px * var(--u)); gap: calc(3px * var(--u));
  margin: 0 0 calc(14px * var(--u)); }
#welcome .wl-seg button { flex: 1; min-width: 0; min-height: calc(44px * var(--u)); border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-dim);
  font-size: calc(14px * var(--t)); font-weight: 500; cursor: pointer; transition: background 0.18s, color 0.18s; padding: 0 calc(4px * var(--u)); }
#welcome .wl-seg button.on { background: var(--accent); color: var(--accent-text); font-weight: 600; }
#welcome .wl-tgrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: calc(8px * var(--u)); margin: 0 0 calc(14px * var(--u)); }
#welcome .wl-thm { display: flex; flex-direction: column; align-items: center; gap: calc(6px * var(--u)); padding: calc(6px * var(--u)); border-radius: var(--radius);
  background: var(--card); border: 1.5px solid var(--border); color: var(--text); cursor: pointer; min-height: calc(44px * var(--u)); box-sizing: border-box; transition: border-color 0.18s; }
#welcome .wl-thm.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--card)); }
#welcome .wl-tchip { width: 100%; height: calc(50px * var(--u)); border-radius: var(--radius-sm); padding: calc(6px * var(--u)); box-sizing: border-box; display: flex;
  align-items: flex-end; border: 1px solid rgba(128, 128, 128, 0.22); }
#welcome .wl-tcard { width: 100%; border-radius: calc(6px * var(--u)); padding: calc(5px * var(--u)); display: flex; align-items: center; justify-content: space-between; gap: calc(4px * var(--u)); }
#welcome .wl-tlines { display: flex; flex-direction: column; gap: calc(3px * var(--u)); flex: 1; }
#welcome .wl-tlines i { display: block; height: calc(3px * var(--u)); border-radius: var(--radius-pill); opacity: 0.85; }
#welcome .wl-tlines i:last-child { width: 65%; opacity: 0.45; }
#welcome .wl-tacc { width: calc(14px * var(--u)); height: calc(14px * var(--u)); border-radius: 50%; flex: none; }
#welcome .wl-tname { font-size: calc(12px * min(var(--t), 1.3)); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
#welcome .wl-swatches { display: flex; align-items: center; justify-content: space-between; gap: calc(4px * var(--u)); background: var(--card); border: 1px solid var(--border-2);
  border-radius: var(--radius-card); padding: calc(6px * var(--u)) calc(10px * var(--u)); margin: 0 0 calc(14px * var(--u)); }
#welcome .wl-sw { width: calc(44px * var(--u)); height: calc(44px * var(--u)); border: 0; background: none; padding: 0; display: grid; place-items: center; cursor: pointer; flex: none; }
#welcome .wl-sw i { width: calc(28px * var(--u)); height: calc(28px * var(--u)); border-radius: 50%; box-shadow: inset 0 0 0 1px rgba(128, 128, 128, 0.35); transition: transform 0.15s; }
#welcome .wl-sw.on i { transform: scale(1.1); box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--text); }
#welcome .wl-wprev { width: calc(132px * var(--u)); height: calc(232px * var(--u)); margin: 0 auto calc(16px * var(--u)); border-radius: calc(26px * var(--u));
  border: calc(3px * var(--u)) solid var(--border-2); background: var(--surface-2) center / cover; display: flex; flex-direction: column; align-items: center;
  padding-top: calc(30px * var(--u)); box-sizing: border-box; overflow: hidden; position: relative; box-shadow: var(--shadow-card, 0 12px 30px rgba(0,0,0,.35)); transition: background-image 0.2s; }
#welcome .wl-wprev::after { content: ""; position: absolute; inset: 0; background: linear-gradient(180deg, rgba(0,0,0,0.34) 0%, transparent 48%, rgba(0,0,0,0.22) 100%); pointer-events: none; }
#welcome .wl-wprev .wc { position: relative; z-index: 1; color: #fff; text-shadow: 0 1px 6px rgba(0,0,0,0.45); font-size: calc(34px * min(var(--t), 1.3)); font-weight: 700;
  line-height: 1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; /* design: ok: mini lock clock */ }
#welcome .wl-wprev .wd { position: relative; z-index: 1; color: rgba(255,255,255,0.9); text-shadow: 0 1px 4px rgba(0,0,0,0.45); font-size: calc(11px * min(var(--t), 1.3));
  font-weight: 500; margin-top: calc(4px * var(--u)); }
#welcome .wl-wgrid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: calc(8px * var(--u)); margin: 0 0 calc(12px * var(--u)); }
#welcome .wl-wp { height: calc(78px * var(--u)); border-radius: var(--radius-sm); border: 2px solid var(--border); background: var(--surface-2) center / cover;
  cursor: pointer; padding: 0; overflow: hidden; transition: border-color 0.18s, transform 0.18s; }
#welcome .wl-wp.live { position: relative; overflow: hidden; padding: 0; }
#welcome .wl-wp-art { position: absolute; inset: 0; border-radius: inherit; }
#welcome .wl-wp-name { position: absolute; left: 0; right: 0; bottom: 0; padding: calc(14px * var(--u)) 2px calc(5px * var(--u)); text-align: center;
  font-size: calc(11px * var(--t)); font-weight: 600; color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.6); background: linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0.5)); }
#welcome .wl-wp-live { position: absolute; top: calc(5px * var(--u)); left: calc(5px * var(--u)); padding: 1px calc(6px * var(--u)); border-radius: 99px;
  font-size: calc(9.5px * var(--t)); font-weight: 700; letter-spacing: 0.02em; color: #fff; background: rgba(0,0,0,0.45); }
#welcome .wl-wp.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
#welcome .wl-wp:active { transform: scale(0.96); }
#welcome .wl-dprev { background: var(--card); border: 1px solid var(--border-2); border-radius: var(--radius-card); padding: calc(14px * var(--u)) calc(16px * var(--u)); margin: 0 0 calc(14px * var(--u)); }
#welcome .wl-dprev .dp-h { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: calc(6px * var(--u)); }
#welcome .wl-dprev .dp-t { font-size: calc(16px * var(--wl-pt, 1)); font-weight: 600; }
#welcome .wl-dprev .dp-m { font-size: calc(12px * var(--wl-pt, 1)); color: var(--text-dim); font-family: var(--font-mono); }
#welcome .wl-dprev .dp-b { font-size: calc(14px * var(--wl-pt, 1)); color: var(--text-dim); line-height: 1.4; }

/* name */
#welcome .wl-name { font-size: calc(18px * var(--t)) !important; font-weight: 500; }
#welcome .wl-chips { display: flex; flex-wrap: wrap; gap: calc(8px * var(--u)); margin: calc(4px * var(--u)) 0 calc(14px * var(--u)); }
#welcome .wl-chip { min-height: calc(44px * var(--u)); padding: 0 calc(16px * var(--u)); border-radius: var(--radius-pill); border: 1px solid var(--border-2);
  background: var(--surface-2); color: var(--text); font-size: calc(15px * var(--t)); font-weight: 500; cursor: pointer; transition: background 0.18s, color 0.18s; }
#welcome .wl-chip.on { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
#welcome .wl-chips.presets { flex-wrap: nowrap; margin: 0 0 calc(18px * var(--u)); }
#welcome .wl-chips.presets .wl-chip { flex: 1; min-height: calc(52px * var(--u)); font-size: calc(16px * var(--t)); }
#welcome .wl-say { display: flex; align-items: center; gap: calc(10px * var(--u)); color: var(--text); font-size: calc(15px * var(--t)); margin: calc(2px * var(--u)) calc(4px * var(--u)) calc(4px * var(--u));
  min-height: calc(26px * var(--u)); }
#welcome .wl-say svg { flex: none; width: calc(18px * var(--u)); height: calc(18px * var(--u)); color: var(--accent); }
#welcome .wl-say:empty { visibility: hidden; }

/* gestures */
#welcome .wl-g { display: flex; align-items: center; gap: calc(14px * var(--u)); padding: calc(11px * var(--u)) calc(16px * var(--u)); min-height: calc(58px * var(--u)); }
#welcome .wl-g > svg { flex: none; width: calc(30px * var(--u)); height: calc(44px * var(--u)); fill: none; stroke-linecap: round; stroke-linejoin: round; overflow: visible; }
#welcome .wl-g .ph { stroke: var(--text-dim-2, var(--text-dim)); stroke-width: 1.4; }
#welcome .wl-g .ar { stroke: var(--accent); stroke-width: 2.2; }
#welcome .wl-g .ar-f { fill: var(--accent); stroke: none; }
#welcome .wl-mv { animation: wl-nudge 2.6s ease-in-out infinite; }
@keyframes wl-nudge { 0%, 100% { transform: translate(0, 0); opacity: 1; } 50% { transform: translate(var(--dx, 0), var(--dy, 0)); opacity: 0.55; } }
#welcome .wl-g .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
#welcome .wl-g .tx b { font-size: calc(15px * var(--t)); font-weight: 600; }
#welcome .wl-g .tx span { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.35; }

/* done */
#welcome .wl-check { width: calc(84px * var(--u)); height: calc(84px * var(--u)); margin: calc(8px * var(--u)) 0 calc(20px * var(--u)); color: var(--accent); }
#welcome .wl-check circle { stroke-dasharray: 240; stroke-dashoffset: 240; animation: wl-draw 0.7s 0.15s cubic-bezier(0.65, 0, 0.35, 1) forwards; }
#welcome .wl-check path { stroke-dasharray: 60; stroke-dashoffset: 60; animation: wl-draw 0.42s 0.7s cubic-bezier(0.65, 0, 0.35, 1) forwards; }
@keyframes wl-draw { to { stroke-dashoffset: 0; } }
html[data-rm="1"] #welcome .wl-check circle, html[data-rm="1"] #welcome .wl-check path { animation: none; stroke-dashoffset: 0; }
@media (prefers-reduced-motion: reduce) { #welcome .wl-check circle, #welcome .wl-check path { animation: none; stroke-dashoffset: 0; } }
#welcome .wl-sum { width: 100%; text-align: left; }
#welcome .wl-preview { position: absolute; left: 50%; top: calc(16px * var(--u)); transform: translateX(-50%); z-index: 2; pointer-events: none;
  font-family: var(--font-mono); font-size: calc(10.5px * var(--t)); color: var(--text-dim-3, var(--text-dim)); letter-spacing: 0.04em; white-space: nowrap; }
`;

// ---------- icons (24 x 24, stroked) ----------
const ICON = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  tick: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  chev: '<path d="M9 5l7 7-7 7"/>',
  wifi: '<path d="M2.5 9a14 14 0 0 1 19 0"/><path d="M5.8 12.6a9.2 9.2 0 0 1 12.4 0"/><path d="M9.1 16.1a4.4 4.4 0 0 1 5.8 0"/><circle cx="12" cy="19.5" r="0.6"/>',
  sig: '<path class="a3" d="M2.5 9a14 14 0 0 1 19 0"/><path class="a2" d="M5.8 12.6a9.2 9.2 0 0 1 12.4 0"/><path class="a1" d="M9.1 16.1a4.4 4.4 0 0 1 5.8 0"/><path class="a1" d="M12 19.5h.01"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
  lockSm: '<rect x="6.5" y="11" width="11" height="8.5" rx="2"/><path d="M9 11V8.8a3 3 0 0 1 6 0V11"/>',
  finger: '<path d="M8.2 19.6c-1-1.6-1.7-3.6-1.7-5.6a5.5 5.5 0 0 1 11 0"/><path d="M12 11.5c-1.4 0-2.5 1.1-2.5 2.5 0 2.3.8 4.4 2 6"/><path d="M14.5 14c0 2.1-.5 4.1-1.3 5.8"/><path d="M5 9.6A8.5 8.5 0 0 1 19.4 8"/><path d="M17.5 17.6c.3-1.1.5-2.3.5-3.6"/>',
  pin: '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="13.5" cy="8.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="16" cy="12" r="1.2" fill="currentColor" stroke="none"/><path d="M13 15.5a2 2 0 0 1 2 2 3.5 3.5 0 0 1-3.5 3.5"/>',
  image: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.5"/><path d="M4.5 17l4.5-4.5 3.5 3.5 2.5-2.5 4 3.5"/>',
  type: '<path d="M4 7V5h16v2"/><path d="M12 5v14"/><path d="M9 19h6"/>',
  spark: '<path d="M12 3.5l1.9 5.2 5.2 1.9-5.2 1.9L12 17.7l-1.9-5.2-5.2-1.9 5.2-1.9z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
  bag: '<path d="M5 8h14l-1.2 12H6.2z"/><path d="M9 10.5V7a3 3 0 0 1 6 0v3.5"/>',
  apps: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8"/>',
  star: '<path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8z"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11"/><path d="M11 10.5V4a1.5 1.5 0 0 1 3 0v6.5"/><path d="M14 10.5V5.5a1.5 1.5 0 0 1 3 0V13"/><path d="M17 9.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-1a7 7 0 0 1-5.5-2.7L4 15.6a1.6 1.6 0 0 1 2.4-2.1L8 15"/>',
  talk: '<path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16h-6.5L6 19.8V16A1.5 1.5 0 0 1 4.5 14.5z"/><path d="M8.5 10h.01M12 10h.01M15.5 10h.01"/>',
  mic: '<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v2.5"/>',
  shield: '<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6z"/>',
  shieldOk: '<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6z"/><path d="M8.8 12.2l2.2 2.2 4.4-4.6"/>',
  undo: '<path d="M9 7L4.5 11.5 9 16"/><path d="M5 11.5h9.5a5 5 0 0 1 0 10H12"/>',
  power: '<path d="M12 3.5v8"/><path d="M7 6.5a7.5 7.5 0 1 0 10 0"/>',
  key: '<circle cx="8.5" cy="14.5" r="3.5"/><path d="M11 12l8-8"/><path d="M16 7l2 2"/>',
  ext: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="M12 4v11"/><path d="M7 10.5l5 5 5-5"/><path d="M5 20h14"/>',
  // Get apps glyphs (no icon in the appstream cache yet)
  chat: '<path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16h-6.5L6 19.8V16A1.5 1.5 0 0 1 4.5 14.5z"/>',
  social: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  radio: '<rect x="3.5" y="8" width="17" height="12" rx="2.5"/><path d="M7 8l9-4.5"/><circle cx="15.5" cy="14" r="2.5"/><path d="M7 12.5h3M7 15.5h3"/>',
  book: '<path d="M5 4.5h10.5A3.5 3.5 0 0 1 19 8v11.5H8.5A3.5 3.5 0 0 1 5 16z"/><path d="M5 16a3.5 3.5 0 0 1 3.5-3.5H19"/>',
  check: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12.2l2.4 2.4 4.6-4.8"/>',
  music: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16"/>',
  chess: '<path d="M8 20h8"/><path d="M9 20l1-6h4l1 6"/><path d="M10 14c-1.5-1-2-2.3-2-3.5C8 8 10 6.5 12 6.5s4 1.5 4 4c0 1.2-.5 2.5-2 3.5"/><path d="M12 3.5v3"/><path d="M10.5 5h3"/>',
};
const GLYPH_TINT = { chat: "#3D7EF0", social: "#6E56CF", radio: "#E2832F", book: "#B5762E", globe: "#4B5563", check: "#2E9F6B", key: "#C0392B", music: "#D9478A", grid: "#3F6FB5", chess: "#5C4A3A" };

// Gesture pictures: a phone outline (30 x 44 box) with an arrow where the finger goes; the arrow nudges that way.
const PHONE = '<rect class="ph" x="3" y="1.5" width="24" height="41" rx="5"/>';
const arrow = (d, hx, hy, ang, dx, dy) => `<g class="wl-mv" style="--dx:${dx}px;--dy:${dy}px"><path class="ar" d="${d}"/><path class="ar-f" transform="translate(${hx} ${hy}) rotate(${ang})" d="M0 -3.4L3 1.6H-3z"/></g>`;
const GESTURE = {
  home: PHONE + arrow("M15 39V27", 15, 25, 0, 0, -3),
  switcher: PHONE + arrow("M15 39V29", 15, 27, 0, 0, -2) + '<rect class="ar" x="10" y="15" width="10" height="7" rx="1.5"/>',
  search: PHONE + arrow("M15 32V16", 15, 14, 0, 0, -3),
  pull: PHONE + arrow("M15 4V15", 15, 17, 180, 0, 3),
  back: PHONE + arrow("M4 22H15", 17, 22, 90, 3, 0),
  corner: PHONE + arrow("M5 40L13 31", 14.5, 29.3, 43, 2, -2),
};

const CURATED_THEMES = ["dynamic", "graphite", "midnight", "ember", "forest", "tokyo-night", "catppuccin", "tron", "oled", "paper", "catppuccin-latte", "rose-pine", "flexoki-light"];
const ACCENTS_DARK = ["#EDEDEA", "#6EA8FF", "#FF8A3D", "#5FD18A", "#C792EA", "#FF5F87"];
const ACCENTS_LIGHT = ["#2C64ED", "#1B1B1A", "#D95D24", "#1F8A5B", "#7B4CE2", "#C9365E"];
const TEXT_STEPS = [[0.9, "90%"], [1, "100%"], [1.15, "115%"], [1.3, "130%"], [1.5, "150%"]];
const DISPLAY_STEPS = [["small", "Small"], ["default", "Default"], ["large", "Large"], ["larger", "Larger"]];
const NAMES = ["Agent", "Computer"];   // the two presets (owner, 8.2 walk); any other name goes in the text field
// Apps "Your apps" keeps on Home (no switch): the basics a phone needs (owner 2026-11-25).
const REQUIRED_APPS = new Set(["builtin:browser", "camera", "builtin:settings", "builtin:files", "phone", "messages", "photos"]);
const MIN_PASSWORD = 8;
const POPULAR_ZONES = ["America/Los_Angeles", "America/New_York", "Europe/London", "Europe/Paris", "Asia/Tokyo", "Australia/Sydney", "America/Chicago"];

// The flow, in order. sec: the progress segment. Old setup.js step numbers (0 password .. 7 done) map onto these for a
// phone that saved one before this module (OLD_SETUP).
const FLOW = [
  ["password", "secure"], ["hello", null], ["pin", "secure"], ["finger", "secure"],
  ["wifi", "connect"], ["location", "connect"], ["timezone", "connect"],
  ["name", "agent"], ["agents", "agent"], ["control", "agent"],
  ["appearance", "look"], ["wallpaper", "look"], ["display", "look"],
  ["myapps", "home"], ["sites", "home"], ["getapps", "home"], ["gestures", "home"],
  ["done", null],
];
const SEC_NAME = { secure: "Security", connect: "Connectivity", agent: "Your agent", look: "Personalize", home: "Home screen" };
const OLD_SETUP = ["password", "pin", "finger", "wifi", "location", "timezone", "control", "done"];
const ids = FLOW.map(([id]) => id);
const secOf = (id) => (FLOW.find(([x]) => x === id) || [])[1] || null;
const SKIPPABLE_FROM = ids.indexOf("name");   // first boot: Skip (to the summary) from the agent section on

// ---------- state ----------
const S = {
  root: null, stage: null, live: null, mode: "welcome", preview: false, replay: false,
  cur: null, hist: [], seq: 0, onBack: null, cleanup: [],
  code: null,        // the passcode typed on the PIN page: for the fingerprint grant and the agents' root rule; memory only
  zoneGuess: null, locTurnedOn: false,
  fpSaved: [], fpJust: false,   // prints enrolled during this run; one just finished, for the Fingerprint page (#17)
};
let C = {};          // what the flow knows about the phone (loaded at open, updated by the pages)
let info = {};       // the summary on the done page
const fb = () => S.mode === "firstboot" || S.preview;

// ---------- helpers ----------
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k === "attrs") for (const [a, b] of Object.entries(v)) e.setAttribute(a, b);
    else if (k === "style" && typeof v === "string") e.style.cssText = v;
    else e[k] = v;
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
  return e;
}
function svg(body, box = "0 0 24 24", cls = "s") {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", box);
  s.setAttribute("aria-hidden", "true");
  if (cls) s.setAttribute("class", cls);
  s.innerHTML = body;
  return s;
}
async function call(path, body) {
  try {
    const r = await fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let j = {};
    try { j = await r.json(); } catch { /* empty */ }
    return Array.isArray(j) ? j : { status: r.status, ...(j && typeof j === "object" ? j : {}) };
  } catch {
    return { ok: false, status: 0, error: "The phone did not answer. Try again." };
  }
}
const get = (path) => call(path);
// Changes: in preview they only pretend (the debug route writes nothing).
const post = (path, body) => (S.preview ? Promise.resolve({ ok: true, status: 200, preview: true }) : call(path, body));
const within = (p, ms, fallback) => Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms))]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const haptic = (k) => { try { window.phoneAgentsHost && window.phoneAgentsHost.haptic(k); } catch { /* none */ } };
const reduced = () => document.documentElement.dataset.rm === "1" || (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

function btn(label, cls, fn) {
  const b = el("button", { type: "button", className: "st-btn big " + (cls || "") });
  b.append(label);
  b.addEventListener("click", () => { if (b.disabled || b.dataset.busy) return; haptic("tap"); fn(b); });
  return b;
}
// A button's busy look: a spinner and a label; done(): back to its own label.
function busy(b, label) {
  const keep = [...b.childNodes];
  b.dataset.busy = "1";
  b.replaceChildren(el("span", { className: "wl-spin", attrs: { "aria-hidden": "true" } }), label);
  return () => { delete b.dataset.busy; b.replaceChildren(...keep); };
}
const spin = () => el("span", { className: "wl-spin", attrs: { "aria-hidden": "true" } });
const status = () => el("div", { className: "wl-status", attrs: { "aria-live": "polite" } });
const setStatus = (box, text) => box.replaceChildren(...(text ? [spin(), el("span", { textContent: text })] : []));
const errLine = () => el("div", { className: "wl-err", attrs: { role: "alert" } });
const glyph = (name) => el("div", { className: "wl-glyph" }, svg(ICON[name]));
const h1 = (t) => el("h1", { textContent: t, tabIndex: -1 });
const lead = (t) => el("p", { className: "wl-lead", textContent: t });
const note = (t) => el("p", { className: "wl-note", textContent: t });
const ic = (name, cls) => el("div", { className: "wl-ic" + (cls ? " " + cls : "") }, svg(ICON[name]));
function row(lead1, title, sub, trail, tag) {
  const r = el(tag || "div", { className: "wl-row" }, lead1, el("div", { className: "tx" }, el("b", { textContent: title }), sub ? el("span", { textContent: sub }) : null), trail);
  if (tag === "button") r.type = "button";
  return r;
}
// What kind of app a row adds (owner, 8.2 walk: say where apps come from): "Linux app" (Flathub) or "Web app" (a site).
const typeBadge = (text) => el("i", { className: "wl-type", textContent: text });
function stateCard(ok, title, sub, icon) {
  return el("div", { className: "wl-state" }, ic(icon || (ok ? "tick" : "clock"), ok ? "ok" : "dim"),
    el("div", { className: "tx" }, el("b", { textContent: title }), sub ? el("span", { textContent: sub }) : null));
}
function swtch(on, label, onChange) {
  const sw = el("button", { type: "button", className: "switch" + (on ? " on" : ""), attrs: { role: "switch", "aria-label": label, "aria-checked": String(!!on) } });
  sw.addEventListener("click", () => {
    const v = !sw.classList.contains("on");
    sw.classList.toggle("on", v); sw.setAttribute("aria-checked", String(v)); haptic("click");
    onChange(v, sw);
  });
  return sw;
}
// Detail kept off the page until asked for (owner 2026-11-25: one short line per page, the rest behind Learn more).
function learnMore(text) {
  const box = el("p", { className: "wl-note wl-more-tx", textContent: text, hidden: true });
  const b = el("button", { type: "button", className: "st-btn link wl-learn", textContent: "Learn more", attrs: { "aria-expanded": "false" } });
  b.addEventListener("click", () => {
    box.hidden = !box.hidden;
    b.textContent = box.hidden ? "Learn more" : "Show less";
    b.setAttribute("aria-expanded", String(!box.hidden));
    if (!box.hidden) box.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
  });
  return el("div", { className: "wl-learnbox" }, b, box);
}
// The agents' root rule in four short lines (the full text, WARNING from settings-agentsroot.js, is behind Learn more).
const SHORT_WARNING = [["spark", "Install apps and change settings"], ["shield", "A guard blocks risky commands"],
  ["undo", "Every change can be undone"], ["power", "Turn it off any time in Settings"]];
const radio = (on) => el("span", { className: "wl-radio" + (on ? " on" : "") }, svg(ICON.tick));
// A password field with the eye (board tasks #339, #66): the shared pwfield.js eye, which works on a touch (the old
// one here listened for click only, which WebKitGTK never sends after the cancelled pointerdown).
function secretField(placeholder, label, what = "password") {
  const input = el("input", { type: "password", className: "st-input", placeholder, autocomplete: "off", spellcheck: false, attrs: { "aria-label": label, autocapitalize: "off", autocorrect: "off" } });
  const f = secretBox(input, { className: "wl-field", what });
  return { input, box: f.box, eye: f.eye, set: f.set };
}
// The agent before it has a name of the owner's: "your agent"; once named (or on a second run), the name.
const who = () => (C.name && C.name !== "Agent" ? C.name : "your agent");
const Who = () => { const w = who(); return w.charAt(0).toUpperCase() + w.slice(1); };
const zoneName = (z) => String(z || "").replace(/_/g, " ").replace(/\//g, " / ");

// ---------- which pages show ----------
const VISIBLE = {
  password: () => fb(),
  hello: () => !fb(),
  pin: () => fb() || !C.pinInit,
  finger: () => !!(C.fp && C.fp.available) && (C.pinSet || !!S.code) && (fb() || !(C.fp.fingers || []).length || S.fpSaved.length > 0),   // one saved this run: Back still reaches it (#17)
  wifi: () => true,
  location: () => fb(),
  timezone: () => fb(),
  name: () => true,
  agents: () => true,
  control: () => !!(C.root && C.root.ok !== false && !C.root.fixed) && (fb() || !C.rootInit),
  appearance: () => true, wallpaper: () => true, display: () => true,
  myapps: () => !!window.phoneHomeApps,
  sites: () => C.sites == null || C.sites.length > 0,
  getapps: () => C.apps == null || C.apps.length > 0,
  gestures: () => true,
  done: () => true,
};
const visible = () => (S.only ? [S.only] : ids.filter((id) => VISIBLE[id]()));
function nextOf(id) {
  if (S.only) return null;
  const from = ids.indexOf(id);
  return ids.slice(from + 1).find((x) => VISIBLE[x]()) || null;
}
function backOf(id) {
  if (S.only) return null;
  for (let i = S.hist.length - 1; i >= 0; i--) {
    const h = S.hist[i];
    if (h !== "password" && h !== id && VISIBLE[h]()) return { id: h, pop: S.hist.length - i };
  }
  const from = ids.indexOf(id);
  const prev = ids.slice(0, from).reverse().find((x) => VISIBLE[x]());
  return prev && prev !== "password" ? { id: prev, pop: S.hist.length } : null;
}
const canSkip = (id) => !S.only && id !== "done" && id !== "hello" && id !== "password" && (fb() ? ids.indexOf(id) >= SKIPPABLE_FROM : true);

// ---------- the frame ----------
function chrome(id) {
  const seq = visible();
  const back = S.root.querySelector(".wl-back"), skip = S.root.querySelector(".wl-skipall"), prog = S.root.querySelector(".wl-prog");
  const b = !!backOf(id) || !!S.only;      // a single sheet: the arrow closes it
  back.classList.toggle("off", !b); back.tabIndex = b ? 0 : -1;
  const sk = canSkip(id);
  skip.classList.toggle("off", !sk); skip.tabIndex = sk ? 0 : -1;
  // One segment per section; each fills with its pages up to this one.
  const secs = [...new Set(seq.map(secOf).filter(Boolean))];
  if (prog.children.length !== secs.length) prog.replaceChildren(...secs.map(() => el("i", {}, el("b"))));
  const at = ids.indexOf(id);
  secs.forEach((s, k) => {
    const pages = seq.filter((x) => secOf(x) === s);
    const done = id === "done" ? pages.length : pages.filter((x) => ids.indexOf(x) <= at).length;
    prog.children[k].style.setProperty("--f", String(pages.length ? done / pages.length : 0));
  });
  const n = seq.indexOf(id) + 1;
  prog.setAttribute("aria-valuenow", String(n));
  prog.setAttribute("aria-valuemax", String(seq.length));
  prog.setAttribute("aria-label", "Step " + n + " of " + seq.length + (secOf(id) ? ", " + SEC_NAME[secOf(id)] : ""));
  prog.classList.toggle("off", id === "hello" || id === "password" || !!S.only);
}

function endPage() {
  for (const f of S.cleanup.splice(0)) { try { f(); } catch { /* gone */ } }
  S.onBack = null;
}

async function draw(id, dir) {
  if (!S.root) return;
  const seq = ++S.seq;
  endPage();
  S.cur = id;
  S.root.dataset.step = id;
  const page = el("div", { className: "wl-page" });
  const body = el("div", { className: "wl-body" }, el("div", { className: "wl-wait" }, spin()));
  const foot = el("div", { className: "wl-foot", hidden: true });
  page.append(body, foot);
  const alive = () => seq === S.seq && !!S.root;
  const lift = () => page.classList.toggle("lift", body.scrollHeight - body.scrollTop - body.clientHeight > 2);
  body.addEventListener("scroll", lift, { passive: true });
  let first = true;
  const P = {
    page, body, alive,
    // The page's content; the first fill (and any with rise) comes in with a short stagger.
    set(...nodes) {
      if (!alive()) return;
      body.classList.remove("rise");
      body.replaceChildren(...nodes.flat().filter((x) => x != null && x !== false));
      [...body.children].forEach((c, i) => c.style.setProperty("--i", String(Math.min(i, 8))));
      if (first || P.riseNext) { void body.offsetWidth; body.classList.add("rise"); }
      first = false; P.riseNext = false;
      requestAnimationFrame(lift);
    },
    foot(...btns) { if (!alive()) return; foot.replaceChildren(...btns.flat().filter(Boolean)); foot.hidden = !foot.children.length; requestAnimationFrame(lift); },
    next() { if (alive()) next(); },
    later(fn, ms) { const t = setTimeout(() => { if (alive()) fn(); }, ms); S.cleanup.push(() => clearTimeout(t)); },
    every(fn, ms) { const t = setInterval(() => { if (alive()) fn(); }, ms); S.cleanup.push(() => clearInterval(t)); },
    on(target, type, fn) { target.addEventListener(type, fn); S.cleanup.push(() => target.removeEventListener(type, fn)); },
    back(fn) { if (alive()) S.onBack = fn; },
    lift,
  };
  chrome(id);
  const built = Promise.resolve().then(() => PAGES[id](P)).catch((e) => {
    console.warn("welcome: page " + id + " failed", e);
    P.set(h1("Something went wrong"), lead("Skip it for now and set it up later."));
    P.foot(btn("Continue", "primary", () => P.next()));
  });
  await Promise.race([built, sleep(260)]);
  if (!alive()) return;
  // Swap: the old page leaves the way the owner is going, the new one comes in from the other side.
  for (const o of [...S.stage.children]) {
    if (o === page) continue;
    if (!dir) { o.remove(); continue; }
    o.classList.add(dir < 0 ? "out-b" : "out-f");
    o.addEventListener("animationend", () => o.remove(), { once: true });
    setTimeout(() => o.remove(), 450);
  }
  if (dir) page.classList.add(dir < 0 ? "in-b" : "in-f");
  page.addEventListener("animationend", (e) => { if (e.target === page) page.classList.remove("in-f", "in-b"); });
  S.stage.append(page);
  const t = page.querySelector("h1");
  S.live.textContent = (t ? t.textContent + ". " : "") + (S.root.querySelector(".wl-prog").getAttribute("aria-label") || "");
  if (t && dir) setTimeout(() => { if (alive() && !document.activeElement?.matches("input")) t.focus({ preventScroll: true }); }, 60);
  save(id);
}

function go(id, dir = 1) {
  if (!S.root || !id) return;
  if (dir > 0 && S.cur && S.cur !== id) S.hist.push(S.cur);
  draw(id, dir);
}
function next() {
  // A detour (Get apps -> Wi-Fi) comes back to the page that sent the owner there.
  const n = S.returnTo && S.returnTo !== S.cur ? S.returnTo : nextOf(S.cur);
  S.returnTo = null;
  if (n) go(n, 1); else close("finished");
}
function back() {
  if (!S.root) return false;
  if (S.onBack && S.onBack()) return true;
  const b = backOf(S.cur);
  if (!b) { if (S.only) { close("skip"); return true; } return false; }
  S.hist.splice(S.hist.length - b.pop);
  haptic("tick");
  draw(b.id, -1);
  return true;
}
function save(id) {
  if (S.preview || S.replay || S.only) return;
  post("/api/welcome", { page: id, ...(S.mode === "firstboot" ? { setupStep: ids.indexOf(id) } : {}) }).catch(() => {});
}

// ---------- pages ----------
const PAGES = {
  // Release image, first boot: the owner's password, before anything (board task #18). Set once: there is no way back
  // to this page, and the flag is gone once it is set (the helper refuses a second one).
  password(P) {
    const a = secretField("Password", "Password");
    const b = secretField("Type it again", "Type the password again");   // its own eye too (owner, #66)
    for (const f of [a.input, b.input]) f.autocomplete = "new-password";
    const rule = (t) => el("div", { className: "wl-rule" }, el("i", {}, svg(ICON.tick)), el("span", { textContent: t }));
    const r1 = rule(MIN_PASSWORD + "+ characters"), r2 = rule("Passwords match");
    const err = errLine();
    const go1 = btn("Continue", "primary", async () => {
      if (go1.disabled) return;
      const done = busy(go1, "Saving");
      const r = await post("/api/setup/password", { password: a.input.value });
      done();
      if (!P.alive()) return;
      if (r.ok || r.code === "done") { a.input.value = b.input.value = ""; C.pending = false; P.next(); return; }
      err.textContent = r.status === 423 ? "Unlock the phone first, then try again." : (r.error || "Could not save the password. Try again.");
    });
    go1.disabled = true;
    const check = () => {
      const x = a.input.value, y = b.input.value;
      r1.classList.toggle("ok", x.length >= MIN_PASSWORD);
      r2.classList.toggle("ok", !!y && x === y);
      go1.disabled = x.length < MIN_PASSWORD || x !== y;
      err.textContent = "";
    };
    a.input.addEventListener("input", check);
    b.input.addEventListener("input", check);
    a.input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); b.input.focus(); } });
    b.input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go1.click(); } });
    P.body.classList.add("wl-center");
    P.set(
      el("div", { className: "wl-hero small" }, el("img", { className: "wl-fish", src: "weirdfish.webp", alt: "" })),
      h1("Welcome to Weirdfish"),
      lead("Choose a password for this phone."),
      el("div", { style: "width:100%;text-align:left" }, a.box, b.box, el("div", { className: "wl-rules" }, r1, r2), err),
    );
    P.foot(go1);
    P.later(() => a.input.focus(), 420);
  },

  // A development phone's first run, and the replay from Settings > About.
  hello(P) {
    P.body.classList.add("wl-center");
    P.set(el("div", { className: "wl-mid" },
      el("div", { className: "wl-hero" }, el("img", { className: "wl-fish", src: "weirdfish.webp", alt: "" })),
      el("div", { className: "wl-badge", textContent: "Experimental · OnePlus 10T" }),
      h1("Welcome to Weirdfish"),
      lead("Let's set up your phone."),
      // The replay (Settings > About) never asks for the password again (board #19): say where it lives instead.
      S.replay ? note("Your password was set at first setup. Change it in Settings > Security.") : null,
      ));
    P.foot(btn("Get started", "primary", () => P.next()), btn("Skip setup", "link", () => close("skip")));
  },

  // Lock screen passcode (#346): Settings, Security's own pad, in the page. Kind, then typed twice; a weak one is
  // shown with a plain warning and kept if typed again (as Settings does).
  async pin(P) {
    const sec = await get("/api/security");
    C.pinSet = !!(sec.pin && sec.pin.set) || C.pinSet;
    if (sec.pin) { C.pinKind = sec.pin.kind; C.pinLen = sec.pin.len; }
    const head = [glyph("lock"), h1("Set a passcode")];
    if (C.pinSet) {
      P.set(...head,
        stateCard(true, "Passcode is on", null));
      P.foot(btn("Continue", "primary", () => P.next()));
      return;
    }
    const choose = () => {
      P.back(null);
      const kinds = el("div", { className: "wl-list" });
      const kind = (k, len, name, line, rec) => {
        const r = row(ic(rec ? "shieldOk" : "lock", rec ? "" : "dim"), name, line, el("span", { className: "wl-trail" }, svg(ICON.chev)), "button");
        r.addEventListener("click", () => { haptic("tick"); enter(k, len); });
        kinds.append(r);
      };
      kind("digits", 6, "6 digits", "Recommended", true);
      kind("digits", 4, "4 digits", "Quicker, easier to guess");
      kind("text", 0, "Letters and numbers", "Strongest");
      P.set(...head,
        lead("Asked when the phone wakes or restarts."),
        kinds,
        note("Forget it and only a reinstall gets you back in."));
      P.foot(btn("Not now", "link", () => P.next()));
    };
    const enter = (k, len) => {
      let first = null, warned = null;
      const strength = el("div", { className: "pc-strength", hidden: true });
      const pad = passcodeEntry({
        kind: k, len, look: "settings", cancelLabel: "Back", title: "Choose a passcode", sub: k === "text" ? "4 or more characters" : "",
        submitLabel: "Next", haptic, onCancel: () => { pad.destroy(); choose(); },
        onSubmit: async (code) => {
          if (first === null) {
            const st = passcodeStrength(code, k);
            if (st.level === "weak" && code !== warned) {
              warned = code;
              strength.className = "pc-strength weak";
              strength.textContent = st.note + " Type the same one again to use it anyway, or type another.";
              strength.hidden = false;
              return true;
            }
            first = code; warned = null;
            strength.className = "pc-strength " + st.level;
            strength.textContent = st.note;
            strength.hidden = false;
            pad.set("Confirm passcode", "Type it once more");
            return true;
          }
          if (code !== first) { first = null; strength.hidden = true; pad.set("Choose a passcode", ""); return "They did not match. Start again"; }
          const r = await post("/api/security/pin", { action: "set", pin: code, kind: k });
          first = null;
          if (r.ok === false || r.status >= 400) {
            pad.set("Choose a passcode", "");
            return r.status === 423 ? "The phone is locked. Unlock it, then try again." : r.status === 429 ? "Too many tries, wait" : r.error || "Could not save the passcode";
          }
          S.code = code; C.pinSet = true; C.pinKind = k; C.pinLen = len;
          haptic("success");
          pad.destroy();
          P.next();
          return true;
        },
      });
      S.cleanup.push(() => pad.destroy());
      P.back(() => { pad.destroy(); choose(); return true; });
      P.riseNext = true;
      P.set(el("div", { className: "pc-setup wl-pad" }, pad.el, strength));
      P.foot();
    };
    choose();
  },

  // Fingerprint: only when the reader works (GET /api/fingerprints available; release images ship without its private
  // backend, so they never see this page) and a passcode is there to back it up. The enrol sheet is Settings, Security's.
  async finger(P) {
    const fps = await get("/api/fingerprints");
    if (!fps.available) { P.next(); return; }
    // A print that completed is kept even if the list comes back stale right after (#17), so the page never looks like
    // the first ask again and the next enrolment's finger picker skips it (no silent duplicate or overwrite).
    const fingers = mergeFingers(fps.fingers, S.fpSaved);
    C.fp = { ...(C.fp || {}), available: true, fingers };
    const max = fps.max || 5;
    const justSaved = S.fpJust;
    S.fpJust = false;
    const v = fingerView(fingers, max, justSaved);
    const err = errLine();
    const h = {
      el: (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; },
      raw: async (path, body) => { const r = await post(path, body); return { ok: r.ok !== false && !(r.status >= 400), status: r.status, data: r }; },
      haptic, toast: (t) => { err.textContent = t; },
      // Not P.alive(): after the passcode pad the page is drawn again before the sheet opens, so this P is stale by
      // then, and the page used to stay on its first ask after a print saved (#17). Redraw while the step is still up.
      reload: () => { if (S.root && S.cur === "finger") draw("finger", 0); },
      onSaved: (finger) => { S.fpSaved = mergeFingers(S.fpSaved, [{ finger, name: FINGER_LABEL[finger] || "Fingerprint" }]); S.fpJust = true; },
    };
    // Only ever from a tap on the add button: nothing here opens the enrol sheet by itself.
    const enrol = (code) => { if (S.preview) { err.textContent = "Preview: the enrol sheet would open here."; return; } enrollSheet(code, fingers, h); };
    const add = btn(v.addLabel, v.primary === "add" ? "primary" : "", () => {
      err.textContent = "";
      if (S.code) { enrol(S.code); return; }
      // A passcode set before this run: asked once, as Settings does.
      const pad = passcodeEntry({
        kind: C.pinKind === "text" ? "text" : "digits", len: C.pinLen, look: "settings", cancelLabel: "Cancel", haptic,
        title: "Enter your passcode", submitLabel: "Continue", onCancel: () => { pad.destroy(); draw("finger", 0); },
        onSubmit: async (code) => {
          const r = await h.raw("/api/security/verify", { pin: code });
          if (!r.ok) { const w = Math.ceil(((r.data && r.data.retryMs) || 0) / 1000); const m = r.status === 429 ? "Too many tries, wait" : "Wrong passcode"; return w > 0 ? { error: m, wait: w } : m; }
          S.code = code;
          pad.destroy();
          draw("finger", 0);
          enrol(code);
          return true;
        },
      });
      S.cleanup.push(() => pad.destroy());
      P.back(() => { pad.destroy(); draw("finger", 0); return true; });
      P.set(el("div", { className: "pc-setup wl-pad" }, pad.el));
      P.foot();
    });
    add.classList.add("wl-fp-add");
    add.disabled = v.addDisabled;
    const status = v.status ? el("p", { className: "wl-fp-status", textContent: v.status, attrs: { role: "status" } }) : null;
    const list = fingers.length ? el("div", { className: "wl-list" }, ...fingers.map((f) => row(ic("finger", "ok"), f.name, null))) : null;
    if (justSaved) haptic("success");
    P.set(glyph(justSaved ? "check" : "finger"), h1(v.title), status, lead(v.lead),
      list, note("New on this phone. Your passcode always works."), err);
    P.foot(...(v.primary === "continue" ? [btn("Continue", "primary", () => P.next()), add] : [add, btn(v.skipLabel, "link", () => P.next())]));
  },

  // Wi-Fi (board task #243): the list GET /api/wifi gives (it rescans when its scan is over 30 s old), refreshed while
  // the page is up; a secure network asks for its password in its own row; a hidden one under Other network. Progress
  // (scanning, connecting) is neutral; only failures are red (owner, 8.1).
  async wifi(P) {
    let w = null, joined = null, joining = null, open = null, hidden = false, loading = false;
    const st = status();
    const top = el("div");
    const list = el("div", { className: "wl-list", hidden: true });
    const err = errLine();
    const again = btn("Scan again", "link", () => load(true));
    const bars = (sig) => { const l = sig > 66 ? 3 : sig > 33 ? 2 : 1; const d = el("div", { className: "wl-ic wl-sig" }, svg(ICON.sig)); d.dataset.l = String(l); return d; };
    // One join box per network, kept across renders: a render while connecting (or the list refreshing) used to
    // build a new, empty box, so the typed password went away and a wrong-password error landed in the old one
    // (owner, 8.2 walk). Dropped on Cancel and after joining.
    const boxes = new Map();
    const joinBox = (ssid, isHidden) => {
      const key = isHidden ? "\u0000hidden" : ssid;
      if (!boxes.has(key)) boxes.set(key, makeJoinBox(ssid, isHidden));
      return boxes.get(key);
    };
    const makeJoinBox = (ssid, isHidden) => {
      const name = isHidden ? el("input", { type: "text", className: "st-input wl-input", placeholder: "Network name", autocomplete: "off", spellcheck: false, attrs: { "aria-label": "Network name", autocapitalize: "off" } }) : null;
      const f = secretField(isHidden ? "Password (if it has one)" : "Password", "Wi-Fi password" + (ssid ? " for " + ssid : ""));
      const e2 = errLine();
      // While connecting the fields stay filled but locked, Cancel waits, and Join reads "Connecting".
      const lock = (on) => { f.input.disabled = on; if (name) name.disabled = on; cancel.disabled = on; box.classList.toggle("busy", on); };
      const join = btn("Join", "primary", () => {
        const id = isHidden ? name.value.trim() : ssid;
        if (!id) { e2.textContent = "Type the network's name."; (name || f.input).focus(); return; }
        connect(id, f.input.value, isHidden, join, e2, lock);
      });
      const cancel = btn("Cancel", "", () => { boxes.delete(isHidden ? "\u0000hidden" : ssid); open = null; hidden = false; render(); });
      if (name) name.addEventListener("input", () => { e2.textContent = ""; });
      f.input.addEventListener("input", () => { e2.textContent = ""; });
      f.input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); join.click(); } });
      const box = el("div", { className: "wl-join" },
        isHidden ? el("b", { textContent: "Other network", style: "font-size:calc(15px * var(--t))" }) : el("b", { textContent: ssid, style: "font-size:calc(15px * var(--t))" }),
        name, f.box, e2, el("div", { className: "wl-join-acts" }, cancel, join));
      box.pw = f.input;
      setTimeout(() => (name || f.input).focus(), 200);
      return box;
    };
    const render = () => {
      const cur = (w && w.current && w.current.ssid) || joined;
      if (cur) joined = info.wifi = cur;
      if (w && w.enabled === false) {
        const on = el("button", { type: "button", className: "st-btn primary wl-mini", textContent: "Turn on" });
        on.addEventListener("click", async () => {
          const done = busy(on, "");
          await post("/api/wifi/power", { on: true });
          done();
          if (S.preview) w = { ...w, enabled: true }; else await sleep(1500);
          load(true);
        });
        top.replaceChildren(el("div", { className: "wl-list" }, row(ic("wifi", "dim"), "Wi-Fi is off", null, on)));
      } else if (cur) {
        top.replaceChildren(stateCard(true, "Connected", cur, "tick"));
      } else top.replaceChildren();
      const nets = ((w && w.networks) || []).filter((n) => n && n.ssid && n.ssid !== cur).slice(0, 8);
      const rows = nets.map((n) => {
        if (open === n.ssid) return joinBox(n.ssid, false);
        const right = joining === n.ssid ? el("span", { className: "wl-trail" }, spin()) : n.secure ? el("span", { className: "wl-trail" }, svg(ICON.lockSm)) : null;
        const r = row(bars(n.signal), n.ssid, n.known ? "Saved" : n.secure ? "Secured" : "Open", right, "button");
        r.addEventListener("click", () => {
          if (joining) return;
          haptic("tick"); err.textContent = "";
          if (n.secure && !n.known) { open = n.ssid; hidden = false; render(); } else connect(n.ssid, "", false, null, err);
        });
        return r;
      });
      if (w && w.enabled !== false) {
        if (hidden) rows.push(joinBox("", true));
        else {
          const o = row(ic("plus", "dim"), "Other network", "Hidden name", null, "button");
          o.addEventListener("click", () => { haptic("tick"); hidden = true; open = null; render(); });
          rows.push(o);
        }
      }
      list.replaceChildren(...rows);
      list.hidden = !rows.length || !w || w.enabled === false;
      again.hidden = !w || w.enabled === false;
      const cont = btn("Continue", "primary", () => P.next());
      cont.disabled = !cur;
      P.foot(cont, cur ? null : btn("Skip for now", "link", () => P.next()));
      P.lift();
    };
    const connect = async (ssid, password, isHidden, b, eLine, lock) => {
      if (joining || !ssid) return;
      joining = ssid; eLine.textContent = ""; err.textContent = "";
      const done = b ? busy(b, "Connecting") : null;
      if (lock) lock(true);
      setStatus(st, "Connecting to " + ssid + "…");
      render();
      const r = await post(isHidden ? "/api/wifi/hidden" : "/api/wifi/connect", { ssid, password });
      joining = null; if (done) done();
      if (lock) lock(false);
      setStatus(st, "");
      if (!P.alive()) return;
      if (r.ok === false) {
        eLine.textContent = r.needPassword ? "That password didn't work. Check it and try again."
          : r.error ? String(r.error).replace(/\.?$/, ".") : "Couldn't connect to " + ssid + ". Move closer to the router and try again.";
        render();
        haptic("error");
        const pw = b && b.closest(".wl-join") && b.closest(".wl-join").pw;
        if (pw && r.needPassword) { pw.focus(); pw.select(); }
        return;
      }
      haptic("success");
      boxes.clear();
      joined = ssid; open = null; hidden = false;
      C.online = true;
      if (!S.preview) post("/api/welcome", { warm: true }).catch(() => {});   // fill the store's catalog in the background
      await load(false);
    };
    const load = async (scan) => {
      if (loading || !P.alive()) return;
      loading = true;
      if (scan || !w) { again.disabled = true; if (!joined) setStatus(st, "Looking for networks…"); }
      const r = await get("/api/wifi");
      loading = false; again.disabled = false;
      if (!P.alive()) return;
      if (joining) return;
      setStatus(st, "");
      if (r.status === 0 || r.status >= 400) { if (!w) err.textContent = "Wi-Fi is not available right now."; return; }
      w = S.preview && joined ? { ...r, current: { ssid: joined } } : r;
      if (open || hidden) return;          // typing a password: the list stays as it is
      render();
      if (!joined && !(w.networks || []).length && w.enabled !== false) setStatus(st, "Still looking…");
    };
    P.set(glyph("wifi"), h1("Connect to Wi-Fi"),
      lead("For apps, updates and your agent."),
      top, st, list, err, el("div", { style: "align-self:center" }, again));
    again.className = "st-btn link";
    render();
    await load(true);
    P.every(() => { if (!open && !hidden && !joining) load(false); }, 9000);
  },

  // Location (board task #27; #344): one answer for the built-in apps. "Use location" turns Location on and lets
  // Weather and Camera geotags use it, and starts the lookup the time zone page uses. Not now leaves it off: nothing
  // places the phone, not even by its IP address.
  location(P) {
    let precise = true, wifi = true;
    const err = errLine();
    const list = el("div", { className: "wl-list" },
      row(ic("pin"), "Precise location", "Off: about 3 km", swtch(true, "Precise location", (v) => { precise = v; })),
      row(ic("wifi"), "Wi-Fi positioning", "Faster indoors", swtch(true, "Wi-Fi positioning", (v) => { wifi = v; })));
    const allow = btn("Use location", "primary", async () => {
      err.textContent = "";
      const done = busy(allow, "Turning on");
      let r = await post("/api/location", { enabled: true, wifi });
      if (r.ok !== false) r = await post("/api/location/apps", { app: "builtins", access: "while", precise });
      done();
      if (!P.alive()) return;
      if (r.ok === false) { err.textContent = r.error || "Could not turn Location on. Try again."; return; }
      S.locTurnedOn = true; info.location = true;
      S.zoneGuess = S.preview ? null : get("/api/time?guess=1&wait=10000");   // runs while the owner reads the next page
      P.next();
    });
    const later = btn("Not now", "link", async () => {
      S.zoneGuess = null; info.location = false;
      if (S.locTurnedOn) { await post("/api/location", { enabled: false }); S.locTurnedOn = false; }   // Back, then Not now
      P.next();
    });
    P.set(glyph("pin"), h1("Location"),
      lead("For your time zone, weather and photo places."),
      list,
      learnMore("Wi-Fi positioning sends the IDs of nearby networks (never your traffic) to beacondb.net. Not now keeps Location off: nothing looks up where the phone is. Websites and other apps still ask for themselves."),
      err);
    P.foot(allow, later);
  },

  // Time zone (board task #24; #344): the one the location suggests (the lookup the location page started, up to 10 s),
  // else the current one (UTC on a fresh image), and a search over tzdata's zones. Set by the root helper (POST /api/time).
  async timezone(P) {
    const head = [glyph("globe"), h1("Time zone")];
    if (S.zoneGuess) P.set(...head, el("div", { className: "wl-status" }, spin(), el("span", { textContent: "Finding where you are…" })));
    let t = S.zoneGuess ? await S.zoneGuess : await get("/api/time?guess=1");
    if (S.zoneGuess && (!t || (t.locationOn && !t.guess))) t = await get("/api/time?guess=1&wait=8000");   // the lookup went on: ask once more
    if (!P.alive()) return;
    t = t || {};
    const guess = t.guess && t.guess.zone ? t.guess : null;
    let picked = (guess && guess.zone) || t.zone || "UTC";
    const err = errLine();
    const list = el("div", { className: "wl-list" });
    const search = el("input", { type: "search", className: "st-input wl-input", placeholder: "Search a city or region", autocomplete: "off", spellcheck: false, attrs: { "aria-label": "Search time zones", autocapitalize: "off" } });
    let timer = 0, gen = 0;
    const find = async () => {
      const g = ++gen;
      let zones;
      if (search.value) zones = (await get("/api/time/zones?q=" + encodeURIComponent(search.value))).zones || [];
      else {
        // No search yet: the picked zone, then a few big ones (the full list starts at Abidjan).
        const want = [...new Set([picked, ...POPULAR_ZONES])].slice(0, 6);
        zones = (await Promise.all(want.map(async (z) => ((await get("/api/time/zones?q=" + encodeURIComponent(zoneName(z.split("/").pop())))).zones || [])
          .find((x) => x.zone === z)))).filter(Boolean);
      }
      if (g !== gen || !P.alive()) return;
      list.replaceChildren(...zones.slice(0, 6).map((z) => {
        const on = z.zone === picked;
        const sub = (guess && z.zone === guess.zone ? "Suggested · " : "") + String(z.offset || "").replace("UTC", "UTC ");
        const r2 = row(radio(on), zoneName(z.city || z.zone), sub, null, "button");
        r2.addEventListener("click", () => { haptic("tick"); picked = z.zone; find(); });
        return r2;
      }));
      if (!zones.length) list.replaceChildren(row(ic("globe", "dim"), "No match", "Try a nearby city"));
    };
    search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(find, 180); });
    const go1 = btn("Continue", "primary", async () => {
      if (picked === t.zone && !(guess && guess.zone === picked)) { info.zone = picked; P.next(); return; }
      const done = busy(go1, "Saving");
      const r = await post("/api/time", guess && picked === guess.zone ? { auto: true } : { zone: picked });
      done();
      if (!P.alive()) return;
      if (r.ok === false) { err.textContent = r.error || "Could not set the time zone. Try again."; return; }
      info.zone = picked;
      P.next();
    });
    P.riseNext = true;
    P.set(...head,
      lead(guess ? "Near " + (guess.place || zoneName(guess.zone)) + "." : "Pick your time zone."),
      el("div", { className: "wl-field" }, search), list, err);
    P.foot(go1);
    find();
  },

  // Name your agent: the same checks as Settings (settings-assistant.js nameProblem, GET /api/assistant/wake-check).
  // Two presets (Agent, Computer) as a choice; the field below holds only a name of the owner's own, empty while a
  // preset is picked, so it never reads as if the preset were typed (owner, 8.2 walk).
  name(P) {
    let pick = !C.name || NAMES.includes(C.name) ? C.name || "Agent" : null;
    const input = el("input", { className: "st-input wl-input wl-name", type: "text", maxLength: 24, value: pick ? "" : C.name, placeholder: "Type a name", autocomplete: "off", spellcheck: false,
      attrs: { autocapitalize: "words", "aria-label": "Your agent's name" } });
    const say = el("div", { className: "wl-say" }), err = errLine(), warn = el("p", { className: "wl-warn" });
    const chips = el("div", { className: "wl-chips presets", attrs: { role: "group", "aria-label": "Suggested names" } });
    const cur = () => (input.value.trim() ? tidyName(input.value) : pick || "");
    const go1 = btn("Continue", "primary", async () => {
      const n = cur();
      if (nameProblem(n)) return;
      if (n !== C.name || !C.custom) {
        const done = busy(go1, "Saving");
        const r = await post("/api/name", { name: n });
        done();
        if (!P.alive()) return;
        if (r.ok === false || (!S.preview && !r.ok)) { err.textContent = r.error || "Could not save the name. Try again."; return; }
        C.name = r.name || n; C.custom = true;
      }
      P.next();
    });
    let gen = 0, timer = 0;
    const sayIt = (t) => say.replaceChildren(...(t ? [svg(ICON.mic), el("span", { textContent: t })] : []));
    const update = () => {
      const n = cur(), bad = nameProblem(n);
      chips.querySelectorAll(".wl-chip").forEach((c) => { const on = !input.value.trim() && c.textContent === pick; c.classList.toggle("on", on); c.setAttribute("aria-pressed", String(on)); });
      sayIt(bad ? "" : "Say “Hey " + n + "” or “OK " + n + "”");
      err.textContent = bad && input.value.trim() ? bad : "";
      warn.textContent = "";
      go1.disabled = !!bad;
      clearTimeout(timer);
      if (bad) return;
      const g = ++gen;
      timer = setTimeout(async () => {
        const r = await get("/api/assistant/wake-check?name=" + encodeURIComponent(n));
        if (g !== gen || !P.alive() || !r || r.ok === false || r.status >= 400) return;
        if (r.usable === false) { sayIt(""); err.textContent = r.reason || "This name can't be a wake word. Try another."; go1.disabled = true; return; }
        if (r.warn) warn.textContent = r.warn;
        if (r.bare) sayIt("Say “Hey " + n + "”, “OK " + n + "” or just “" + n + "”");
      }, 350);
    };
    for (const n of NAMES) {
      const c = el("button", { type: "button", className: "wl-chip", textContent: n });
      c.addEventListener("click", () => { haptic("tick"); pick = n; input.value = ""; update(); });
      chips.append(c);
    }
    input.addEventListener("input", () => { if (!input.value.trim() && !pick) pick = "Agent"; update(); });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); go1.click(); } });
    P.set(glyph("talk"), h1("Name your agent"),
      lead("It's also the wake word."),
      chips, el("p", { className: "wl-lbl", textContent: "Or type your own" }),
      el("div", { className: "wl-field" }, input), say, err, warn);
    P.foot(go1, btn("Skip", "link", () => P.next()));
    update();
  },

  // Sign in to the agents GET /api/agents lists, in place (owner 2026-11-25: handing off to Settings, Agents threw them
  // out of the flow). The server's login events (type "login": starting, url, prompt, done) fill each card: a code to
  // copy and the sign-in page (the browser: the only step that leaves the flow; the flow comes back to the front when it
  // ends), a QR code for another device when the sign-in uses a code, or a field to paste a key into (OpenRouter).
  // An agent that is not installed can be installed here (POST /api/agents/install, the same events).
  async agents(P) {
    let agents = await (C.agentsP || get("/api/agents"));
    C.agentsP = null;
    if (!Array.isArray(agents)) agents = [];
    if (!P.alive()) return;
    const run = new Map();     // id -> {kind, state, ev, submitted, away, err}
    const errs = new Map();
    const cards = new Map();
    const refresh = async () => {
      const l = await get("/api/agents");
      if (Array.isArray(l)) agents = l;
      if (P.alive()) { for (const a of agents) paint(a.id); foot(); }
    };
    const signedIn = () => agents.filter((a) => a.loggedIn === true);
    const start = async (a, kind) => {
      errs.delete(a.id);
      run.set(a.id, { kind, state: "starting" });
      paint(a.id);
      if (S.preview) {   // a pretend run, so the preview shows each state
        await sleep(700);
        if (!run.has(a.id)) return;
        const pasteKey = a.id === "openrouter" || a.id === "opencode";
        onLogin({ detail: { type: "login", id: a.id, ...(kind === "install" ? { state: "done", ok: true } : pasteKey
          ? { state: "prompt", text: a.id === "openrouter" ? "Paste your OpenRouter API key (openrouter.ai/keys)" : "Paste your OpenCode Go API key (opencode.ai/auth)", secret: true }
          : { state: "url", url: "https://example.com/device", code: a.id === "codex" ? "WFSH-2026" : undefined }) } });
        return;
      }
      const r = await call(kind === "install" ? "/api/agents/install" : "/api/agents/login", { id: a.id });
      if (r.ok === false) { run.delete(a.id); errs.set(a.id, r.error || "Could not start. Try again."); paint(a.id); }
    };
    const cancel = (a) => { run.delete(a.id); paint(a.id); if (!S.preview) call("/api/agents/login/cancel", { id: a.id }).catch(() => {}); };
    const openUrl = (url) => { if (S.preview) return; call("/api/open", { url }).catch(() => {}); };
    const keyLink = (text) => {     // a prompt naming where its key comes from: "Paste your OpenRouter API key (openrouter.ai/keys)"
      const m = /\b((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/[^\s)]*)/i.exec(text || "");
      return m ? (m[1].startsWith("http") ? m[1] : "https://" + m[1]) : null;
    };
    const panel = (a, s) => {
      const out = [];
      if (s.state === "starting") {
        out.push(el("div", { className: "wl-status" }, spin(), el("span", { textContent: s.kind === "install" ? "Installing…" : "Starting…" })));
      } else if (s.state === "url") {
        const ev = s.ev || {};
        out.push(el("p", { textContent: ev.code ? "Enter this code when asked." : "Sign in, then you'll come right back." }));
        if (ev.code) {
          const cp = el("button", { type: "button", className: "st-btn wl-mini", attrs: { "aria-label": "Copy the code" } }, svg(ICON.copy), " Copy");
          cp.querySelector("svg").style.cssText = "width:1.05em;height:1.05em;vertical-align:-0.15em";
          cp.addEventListener("click", async () => { try { await navigator.clipboard.writeText(ev.code); haptic("success"); cp.lastChild.textContent = " Copied"; } catch { cp.lastChild.textContent = " Type it in"; } });
          out.push(el("div", { className: "wl-code" }, el("b", { textContent: ev.code }), cp));
        }
        const o = btn("", "primary", () => { s.away = true; openUrl(ev.url); });
        o.replaceChildren(svg(ICON.ext), " Open sign-in");
        o.querySelector("svg").style.cssText = "width:1.05em;height:1.05em;vertical-align:-0.18em;margin-right:4px";
        out.push(o);
        if (ev.code && ev.url && qr(ev.url)) {
          const box = el("div", { className: "wl-qr", hidden: true });
          const cv = el("canvas", { attrs: { role: "img", "aria-label": "QR code of the sign-in page" } });
          drawQr(cv, ev.url, 360);
          box.append(cv, el("p", { textContent: "Scan, sign in, enter the code." }));
          const t = btn("Use another device", "link", () => {
            box.hidden = !box.hidden; t.textContent = box.hidden ? "Use another device" : "Hide QR code"; P.lift();
            if (!box.hidden) box.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
          });
          out.push(t, box);
        }
      } else if (s.state === "prompt") {
        const ev = s.ev || {};
        const text = String(ev.text || "Paste the code here").replace(/[:\s]+$/, "");
        const link = keyLink(text) || (a.id === "opencode" && ev.secret ? "https://opencode.ai/auth" : null);   // #69: OpenCode's own prompt names no page
        out.push(el("p", { textContent: link ? text.replace(/\s*\([^)]*\)\s*$/, "") + "." : text + "." }));
        if (link) {
          const k = btn("", "", () => { s.away = true; openUrl(link); });
          k.replaceChildren(svg(ICON.ext), " Get a key");
          k.querySelector("svg").style.cssText = "width:1.05em;height:1.05em;vertical-align:-0.18em;margin-right:4px";
          out.push(k);
        } else if (s.url) {
          const k = btn("Open sign-in", "", () => { s.away = true; openUrl(s.url); });
          out.push(k);
        }
        const f = ev.secret ? secretField(link ? "Paste the key" : "Paste the code", text, link ? "key" : "code") : null;
        const input = f ? f.input : el("input", { type: "text", className: "st-input wl-input", placeholder: "Paste the code", autocomplete: "off", spellcheck: false, attrs: { "aria-label": text, autocapitalize: "off" } });
        const send = btn("Continue", "primary", () => {
          const v = input.value.trim();
          if (!v) return;
          s.submitted = true; s.state = "checking"; paint(a.id);
          if (S.preview) { setTimeout(() => onLogin({ detail: { type: "login", id: a.id, state: "done", ok: true } }), 800); return; }
          call("/api/agents/login/input", { id: a.id, text: v }).then((r) => { if (r.ok === false) { s.state = "prompt"; s.err = r.error || "Could not send it. Try again."; paint(a.id); } });
        });
        send.disabled = true;
        input.addEventListener("input", () => { send.disabled = !input.value.trim(); });
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send.click(); } });
        const fieldBox = f ? f.box : el("div", { className: "wl-field" }, input);
        fieldBox.style.margin = "0";
        out.push(fieldBox);
        // #69: a fresh phone has nothing to paste. The key comes from a computer or another phone instead: a QR code and a
        // short URL on the Wi-Fi or USB link, and the owner accepts it here (shell/pair.mjs, ui/pairsheet.js).
        if (ev.secret || ev.token) {
          out.push(pairButton("Send it from another device", { kind: "key", title: link ? "Send the key to this phone" : "Send the code to this phone",
            what: link ? "the key" : "the code", haptic, preview: S.preview, onText: (t) => { input.value = t; input.dispatchEvent(new Event("input")); send.focus(); } }));
        }
        if (s.err) out.push(el("div", { className: "wl-err", textContent: s.err, attrs: { role: "alert" } }));
        out.push(send);
      } else if (s.state === "checking") {
        out.push(el("div", { className: "wl-status" }, spin(), el("span", { textContent: "Checking…" })));
      }
      if (s.state !== "checking") out.push(btn("Cancel", "link", () => cancel(a)));
      return out;
    };
    const paint = (id) => {
      const c = cards.get(id), a = agents.find((x) => x.id === id);
      if (!c || !a) return;
      const s = run.get(id);
      if (c.title) {
        c.title.textContent = a.name;
        if (a.installed && a.loggedIn !== true && a.free) c.title.append(el("span", { className: "st-pill free", textContent: "Free" }));
      }
      const sub = !a.installed ? "Not installed yet"
        : a.loggedIn === true ? "Signed in" + (a.account ? " · " + a.account : "")
        : a.free ? "Not signed in · Free models available"
        : "Not signed in" + (a.blurb ? " · " + a.blurb : "");
      c.sub.textContent = sub;
      let act = null;
      if (a.loggedIn === true && a.installed) act = el("span", { className: "wl-done-badge" }, svg(ICON.tick), "Signed in");
      else if (!s) {
        act = el("button", { type: "button", className: "st-btn wl-mini", textContent: a.installed ? "Sign in" : "Install", attrs: { "aria-label": (a.installed ? "Sign in to " : "Install ") + a.name } });
        act.addEventListener("click", () => { haptic("tap"); start(a, a.installed ? "login" : "install"); });
      }
      c.act.replaceChildren(...(act ? [act] : []));
      const e = errs.get(id);
      c.panel.replaceChildren(...(s ? panel(a, s) : []), ...(e && !s ? [el("div", { className: "wl-err", textContent: e, attrs: { role: "alert" } })] : []));
      P.lift();
    };
    const onLogin = (e) => {
      const d = e.detail || {};
      if (d.type !== "login" || !cards.has(d.id) || d.state === "output") return;
      const a = agents.find((x) => x.id === d.id);
      if (d.state === "done") {
        const s = run.get(d.id) || { kind: "login" };
        run.delete(d.id);
        if (d.ok === false) {
          if (d.text !== "Cancelled") { errs.set(d.id, s.kind === "install" ? "Install failed. Try again." : "Sign-in didn't finish. Try again."); haptic("error"); }
          paint(d.id);
          if (s.away && !S.preview) call("/api/navigate", { view: "home" }).catch(() => {});
          return;
        }
        haptic("success");
        if (S.preview && a) { if (s.kind === "install") a.installed = true; else a.loggedIn = true; paint(d.id); foot(); }
        // Back from the browser: the home screen (with this page on it) comes to the front by itself.
        if (s.away && !S.preview) call("/api/navigate", { view: "home" }).catch(() => {});
        if (!S.preview) refresh().then(() => {
          const b = agents.find((x) => x.id === d.id);
          if (s.kind === "install" && b && b.installed && b.loggedIn !== true) start(b, "login");   // installed: straight on to its sign-in
        });
        return;
      }
      const s = run.get(d.id) || { kind: "login" };
      if (d.state === "prompt" && s.submitted) s.err = d.token ? "That key didn't work." : "That didn't work.";
      else if (d.state !== "prompt") s.err = null;
      s.submitted = false;
      s.state = d.state; s.ev = d;
      if (d.state === "url") { s.away = true; s.url = d.url; }    // the CLI may open the browser by itself
      run.set(d.id, s);
      paint(d.id);
    };
    P.on(window, "phone-event", onLogin);
    const list = el("div", { className: "wl-list" });
    const order = [...agents].sort((x, y) => (y.installed - x.installed) || (y.primary - x.primary));
    for (const a of order) {
      // The logo inline (as chat.js logoInto does), so its currentColor follows the theme's text colour.
      const logo = el("span", { className: "wl-logo", attrs: { "aria-hidden": "true" } });
      fetch(a.logo || "/theme/agents/" + a.id + ".svg").then((r) => (r.ok ? r.text() : "")).catch(() => "").then((t) => {
        if (t.includes("<svg")) logo.innerHTML = t; else logo.textContent = a.name.charAt(0);
      });
      const sub = el("span");
      const act = el("div", { style: "flex:none" });
      const panelBox = el("div", { className: "wl-panel" });
      const title = el("b", { textContent: a.name });
      if (a.installed && a.loggedIn !== true && a.free) title.append(el("span", { className: "st-pill free", textContent: "Free" }));
      const head = el("div", { className: "wl-row" }, logo, el("div", { className: "tx" }, title, sub), act);
      cards.set(a.id, { title, sub, act, panel: panelBox });
      list.append(el("div", { className: "wl-agent" }, head, panelBox));
    }
    const foot = () => {
      const any = signedIn().length > 0;
      info.agents = signedIn().map((a) => a.name);
      const cont = btn("Continue", "primary", () => P.next());
      cont.disabled = !any;
      P.foot(cont, any ? null : btn("Skip for now", "link", () => P.next()));
    };
    P.set(glyph("spark"), h1("Sign in to an AI"),
      lead("Pick one or more. Switch any time."),
      agents.length ? list : stateCard(false, "No agents yet", null));
    for (const a of agents) paint(a.id);
    foot();
  },

  // The agents' root rule (board task #242): what they may do, then Allow. While setup is open (or 15 minutes after the
  // password) no credential is needed; later the helper wants the passcode (the one typed on the PIN page is still in
  // memory, else it is asked here) or, with no passcode, the password.
  async control(P) {
    let g = C.root && C.root.ok !== undefined ? C.root : await within(get("/api/agents/root"), 5000, {});
    if (!P.alive()) return;
    C.root = g;
    // Short bullets (owner 2026-11-25: no prose); the full warnings of Settings, Agents behind Learn more.
    const items = el("div", { className: "wl-list" }, ...SHORT_WARNING.map(([icon, t]) => row(ic(icon), t, null)));
    const more = learnMore(WARNING.map(([t, d]) => t + ". " + d).join(" "));
    const head = [glyph("shieldOk"), h1("Allow agents")];
    if (g.enabled) {
      P.set(...head, stateCard(true, "Agents are allowed", null), items, more);
      P.foot(btn("Continue", "primary", () => P.next()));
      return;
    }
    const err = errLine();
    const allowWith = async (cred, b) => {
      err.textContent = "";
      const done = b ? busy(b, "Allowing") : null;
      const r = await post("/api/agents/root", { enabled: true, ...cred });
      if (done) done();
      if (!P.alive()) return r;
      if (r.ok !== false || r.code === "dev") { C.root = { ...g, enabled: true }; info.control = true; haptic("success"); P.next(); return r; }
      return r;
    };
    const explain = (r) => r.code === "locked" || r.status === 423 ? "Unlock the phone first, then try again."
      : r.code === "wrong" ? "That wasn't right. Try again."
        : r.code === "wait" ? "Too many tries. Wait a moment, then try again."
          : r.code === "down" || r.code === "helper" ? "The system helper did not answer. Try again in a moment."
            : (r.error || "Could not turn this on. Try again.");
    const askPin = () => {
      const pad = passcodeEntry({
        kind: C.pinKind === "text" ? "text" : "digits", len: C.pinLen, look: "settings", cancelLabel: "Cancel", haptic,
        title: "Enter your passcode", sub: "To let agents make changes", submitLabel: "Allow", onCancel: () => { pad.destroy(); draw("control", 0); },
        onSubmit: async (code) => {
          const r = await allowWith({ pin: code });
          if (r.ok !== false || r.code === "dev") { S.code = code; pad.destroy(); return true; }
          return r.code === "wrong" ? "Wrong passcode" : explain(r);
        },
      });
      S.cleanup.push(() => pad.destroy());
      P.back(() => { pad.destroy(); draw("control", 0); return true; });
      P.riseNext = true;
      P.set(el("div", { className: "pc-setup wl-pad" }, pad.el));
      P.foot();
    };
    const askPassword = () => {
      const f = secretField("Phone password", "The phone's password");
      const e2 = errLine();
      const ok = btn("Allow", "primary", async () => {
        const r = await allowWith({ password: f.input.value }, ok);
        if (P.alive() && r.ok === false && r.code !== "dev") e2.textContent = explain(r);
      });
      f.input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); ok.click(); } });
      P.back(() => { draw("control", 0); return true; });
      P.riseNext = true;
      P.set(...head, lead("Enter the phone's password."), f.box, e2);
      P.foot(ok, btn("Cancel", "link", () => draw("control", 0)));
      setTimeout(() => f.input.focus(), 250);
    };
    const allow = btn("Allow", "primary", async () => {
      const r = await allowWith(S.code ? { pin: S.code } : {}, allow);
      if (!P.alive() || r.ok !== false || r.code === "dev") return;
      if (r.code === "need-pin" || (r.code === "wrong" && S.code)) { S.code = null; askPin(); return; }
      if (r.code === "need-password") { askPassword(); return; }
      err.textContent = explain(r);
    });
    P.set(...head,
      lead("So " + who() + " can install apps and fix things."),
      items, more, err);
    P.foot(allow, btn("Not now", "link", () => { info.control = false; P.next(); }));
  },

  async appearance(P) {
    const ap = await get("/api/appearance");
    const all = Array.isArray(ap.themes) ? ap.themes : [];
    let curTheme = ap.theme || "graphite";
    const curObj = all.find((x) => x.id === curTheme) || {};
    let mode = curObj.mode === "light" ? "light" : "dark";
    info.themeName = curObj.name || info.themeName || "Graphite";
    const seg = el("div", { className: "wl-seg", attrs: { role: "radiogroup", "aria-label": "Theme mode" } });
    const grid = el("div", { className: "wl-tgrid" });
    const sw = el("div", { className: "wl-swatches" });
    const apply = (patch) => { if (S.preview) return; try { applyAppearance(patch); } catch { /* ok */ } post("/api/appearance", patch).catch(() => {}); };
    const swatches = (th) => {
      const list = (th && th.mode === "light" ? ACCENTS_LIGHT : ACCENTS_DARK).slice();
      if (th && th.accent && !list.some((c) => c.toLowerCase() === th.accent.toLowerCase())) list.unshift(th.accent);
      const cur = (ap.accent || (th && th.accent) || getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()).toLowerCase();
      sw.replaceChildren(...list.slice(0, 6).map((c) => {
        const b = el("button", { type: "button", className: "wl-sw" + (c.toLowerCase() === cur ? " on" : ""), attrs: { "aria-label": "Accent " + c } }, el("i"));
        b.firstChild.style.background = c;
        b.addEventListener("click", () => { haptic("tick"); ap.accent = c; sw.querySelectorAll(".wl-sw").forEach((x) => x.classList.toggle("on", x === b)); apply({ accent: c }); });
        return b;
      }));
    };
    const tiles = () => {
      const curated = CURATED_THEMES.map((id) => all.find((t) => t.id === id)).filter(Boolean);
      const pool = curated.length ? curated : all;
      grid.replaceChildren(...pool.filter((t) => mode === "all" || t.dynamic || (t.mode || "dark") === mode).slice(0, 9).map((t) => {
        const chip = el("div", { className: "wl-tchip" });
        chip.style.background = t.bg || "#0A0A0B";
        const card = el("div", { className: "wl-tcard" });
        card.style.background = t.surface || t.bg || "#131315";
        const lines = el("div", { className: "wl-tlines" }, el("i"), el("i"));
        lines.firstChild.style.background = lines.lastChild.style.background = t.text || "#EDEDEA";
        const dot = el("div", { className: "wl-tacc" });
        dot.style.background = t.accent || "#EDEDEA";
        card.append(lines, dot); chip.append(card);
        const tile = el("button", { type: "button", className: "wl-thm" + (t.id === curTheme ? " on" : ""), attrs: { "aria-pressed": String(t.id === curTheme) } }, chip, el("span", { className: "wl-tname", textContent: t.name }));
        tile.addEventListener("click", () => {
          haptic("tick");
          curTheme = t.id; info.themeName = t.name; ap.theme = t.id; ap.accent = null;
          grid.querySelectorAll(".wl-thm").forEach((x) => { x.classList.toggle("on", x === tile); x.setAttribute("aria-pressed", String(x === tile)); });
          apply({ theme: t.id });
          swatches(t);
        });
        return tile;
      }));
    };
    for (const [m, label] of [["dark", "Dark"], ["light", "Light"], ["all", "All"]]) {
      const b = el("button", { type: "button", className: m === mode ? "on" : "", textContent: label, attrs: { role: "radio", "aria-checked": String(m === mode) } });
      b.addEventListener("click", () => {
        haptic("tick"); mode = m;
        seg.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); });
        tiles();
      });
      seg.append(b);
    }
    tiles(); swatches(curObj);
    P.set(glyph("palette"), h1("Appearance"),
      lead("Theme and accent colour."),
      seg, grid, el("div", { className: "wl-lbl", textContent: "Accent colour" }), sw,
      S.preview ? note("Preview: not applied.") : null);
    P.foot(btn("Continue", "primary", () => P.next()));
  },

  async wallpaper(P) {
    const [ap, wp] = await Promise.all([get("/api/appearance"), get("/api/wallpapers")]);
    const items = Array.isArray(wp.items) ? wp.items : [];
    let curFile = (ap.wallpaper && ap.wallpaper.kind === "image" && ap.wallpaper.file) || "";
    const curItem = items.find((x) => x.file === curFile);
    info.wallpaperName = curItem ? curItem.name : curFile ? "Photo" : "Theme";
    const now = new Date();
    const prev = el("div", { className: "wl-wprev", attrs: { "aria-hidden": "true" } },
      el("div", { className: "wc", textContent: (window.phoneFmtTime ? window.phoneFmtTime(now) : String(now.getHours() % 12 || 12) + ":" + String(now.getMinutes()).padStart(2, "0")) }),
      el("div", { className: "wd", textContent: now.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" }) }));
    const src = (it) => it.thumb || it.url || "/api/wallpaper?file=" + encodeURIComponent(it.file);
    const setPrev = (it) => { prev.style.backgroundImage = it ? `url("${src(it)}")` : ""; info.wallpaperName = it ? it.name : "Theme"; };
    setPrev(curItem);
    const apply = (patch) => { if (S.preview) return; try { applyAppearance(patch); } catch { /* ok */ } post("/api/appearance", patch).catch(() => {}); };
    const grid = el("div", { className: "wl-wgrid" });
    // Live wallpapers (board #18): their own labelled row in the first view, not behind More; More adds the rest of both.
    const liveGrid = el("div", { className: "wl-wgrid wl-wlive" });
    let curLive = (ap.livewall && ap.livewall.look) || "";
    const liveName = (id) => (LIVE_LOOKS.find(([k]) => k === id) || [])[1] || "";
    if (curLive && liveName(curLive)) info.wallpaperName = "Live: " + liveName(curLive);
    const thumbs = {};
    const pick = (b) => [grid, liveGrid].forEach((g) => g.querySelectorAll(".wl-wp").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", String(x === b)); }));
    // No "Theme" tile (owner, 8.2 walk): a phone with no wallpaper yet opens this page on the first real one, picked
    // and set, so the preview and the phone agree from the start.
    const { stills, lives } = wallpaperFirstView(items, LIVE_LOOKS.map(([k]) => k), curFile, curLive);
    if (!curFile && !curLive && stills.length) {
      curFile = stills[0].file; setPrev(stills[0]);
      apply({ wallpaper: { kind: "image", file: curFile, dim: 0, blur: false }, livewall: null });
    }
    const tile = (it) => {
      const on = !curLive && it.file === curFile;
      const b = el("button", { type: "button", className: "wl-wp" + (on ? " on" : ""), attrs: { "aria-label": it.name, "aria-pressed": String(on) } });
      b.style.backgroundImage = `url("${src(it)}")`;
      b.addEventListener("click", () => { haptic("tick"); curFile = it.file; curLive = ""; pick(b); setPrev(it); apply({ wallpaper: { kind: "image", file: it.file, dim: 0, blur: false }, livewall: null }); });
      return b;
    };
    const liveTile = (id) => {
      const on = curLive === id;
      const b = el("button", { type: "button", className: "wl-wp live" + (on ? " on" : ""), attrs: { "aria-label": "Live wallpaper: " + liveName(id), "aria-pressed": String(on) } },
        el("i", { className: "wl-wp-art" }), el("span", { className: "wl-wp-name", textContent: liveName(id) }), el("b", { className: "wl-wp-live", textContent: "Live" }));
      b.dataset.look = id;
      b.firstChild.style.background = thumbs[id] ? `center / cover url("${thumbs[id]}")` : lookCss(id);
      b.addEventListener("click", () => {
        haptic("tick"); curLive = id; pick(b);
        prev.style.backgroundImage = thumbs[id] ? `url("${thumbs[id]}")` : lookCss(id);
        info.wallpaperName = "Live: " + liveName(id);
        apply({ livewall: { look: id, always: false } });
      });
      return b;
    };
    if (curLive) prev.style.backgroundImage = lookCss(curLive);
    for (const it of stills) grid.append(tile(it));
    for (const id of lives) liveGrid.append(liveTile(id));
    // The shader draws each look once as a still (cached for the session), the CSS gradient stands in until then.
    try {
      liveThumbs((id, u) => {
        thumbs[id] = u;
        for (const n of liveGrid.children) if (n.dataset.look === id && n.firstChild) n.firstChild.style.background = `center / cover url("${u}")`;
        if (curLive === id) prev.style.backgroundImage = `url("${u}")`;
      });
    } catch { /* no WebGL: the gradients stay */ }
    const rest = items.filter((x) => !stills.includes(x)), restLive = LIVE_LOOKS.map(([k]) => k).filter((k) => !lives.includes(k));
    const more = rest.length || restLive.length ? btn("More wallpapers", "link", () => {
      for (const it of rest) grid.append(tile(it));
      for (const id of restLive) liveGrid.append(liveTile(id));
      more.remove(); P.lift();
    }) : null;
    P.set(h1("Wallpaper"), prev, grid,
      lives.length ? el("div", { className: "wl-lbl", textContent: "Live" }) : null, lives.length ? liveGrid : null,
      more ? el("div", { style: "align-self:center" }, more) : null,
      S.preview ? note("Preview: not applied.") : null);
    P.foot(btn("Continue", "primary", () => P.next()));
  },

  async display(P) {
    const ap = await get("/api/appearance");
    let curText = Number(ap.text) || 1, curDisp = ap.display || "default";
    const apply = (patch) => { if (S.preview) return; try { applyAppearance(patch); } catch { /* ok */ } post("/api/appearance", patch).catch(() => {}); };
    const preview = el("div", { className: "wl-dprev" },
      el("div", { className: "dp-h" }, el("span", { className: "dp-t", textContent: "Preview" }), el("span", { className: "dp-m" })),
      el("div", { className: "dp-b", textContent: "Text across the phone looks like this." }));
    const sync = () => { preview.style.setProperty("--wl-pt", String(curText)); preview.querySelector(".dp-m").textContent = Math.round(curText * 100) + "%"; };
    sync();
    const seg = (label, steps, isOn, onPick) => {
      const s = el("div", { className: "wl-seg", attrs: { role: "radiogroup", "aria-label": label } });
      for (const [val, name] of steps) {
        const b = el("button", { type: "button", className: isOn(val) ? "on" : "", textContent: name, attrs: { role: "radio", "aria-checked": String(isOn(val)) } });
        b.addEventListener("click", () => { haptic("tick"); s.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); }); onPick(val); });
        s.append(b);
      }
      return s;
    };
    const textSeg = seg("Text size", TEXT_STEPS, (v) => Math.abs(curText - v) < 0.02, (v) => { curText = v; sync(); apply({ text: v }); });
    const dispSeg = seg("Display size", DISPLAY_STEPS, (v) => curDisp === v, (v) => { curDisp = v; apply({ display: v }); });
    P.set(glyph("type"), h1("Display & text"), lead("Make it easy to read."), preview,
      el("div", { className: "wl-lbl", textContent: "Text size" }), textSeg,
      el("div", { className: "wl-lbl", textContent: "Display size" }), dispSeg,
      el("div", { className: "wl-list" }, row(ic("type", "dim"), "Bold text", null, swtch(ap.boldText === true, "Bold text", (v) => apply({ boldText: v })))),
      S.preview ? note("Preview: not applied.") : null);
    P.foot(btn("Continue", "primary", () => P.next()));
  },

  // Your apps (owner 2026-11-25): which apps are on Home. The basics stay; one switched off goes to the App Library
  // (still installed, in search; Home edit mode brings it back). One save on Continue (window.phoneHomeApps, app.js).
  async myapps(P) {
    const home = window.phoneHomeApps;
    for (let i = 0; i < 20 && home && !home.ready(); i++) await sleep(250);
    if (!P.alive()) return;
    const items = home && home.ready() ? home.list().sort((a, b) => a.name.localeCompare(b.name)) : [];
    const want = new Map(items.map((a) => [a.key, a.onHome || REQUIRED_APPS.has(a.key)]));
    const count = el("span");
    const tally = () => { const n = [...want.values()].filter(Boolean).length; count.textContent = n + " of " + items.length + " on Home"; };
    const tile = (a) => {
      const req = REQUIRED_APPS.has(a.key);
      let icon = null;
      try { icon = a.icon ? a.icon() : null; } catch { icon = null; }
      const t = el("button", { type: "button", className: "wl-tile" + (req ? " lock" : want.get(a.key) ? "" : " off"),
        attrs: { "aria-pressed": String(!!want.get(a.key)), "aria-label": a.name + (req ? ", always on the Home screen" : "") } },
        el("span", { className: "ic" }, icon || el("span", { className: "app-icon letter", textContent: a.name.charAt(0) }), el("span", { className: "bd" }, svg(req ? ICON.lockSm : ICON.tick))),
        el("span", { className: "nm", textContent: a.name }));
      t.addEventListener("click", () => {
        if (req) { haptic("error"); count.textContent = a.name + " always stays"; setTimeout(tally, 1800); return; }
        const v = !want.get(a.key); want.set(a.key, v);
        t.classList.toggle("off", !v); t.setAttribute("aria-pressed", String(v)); haptic("tick"); tally();
      });
      return t;
    };
    tally();
    const save = () => {
      if (items.length && !S.preview) {
        const on = items.filter((a) => want.get(a.key) && !a.onHome).map((a) => a.key);
        const off = items.filter((a) => !want.get(a.key) && a.onHome && !REQUIRED_APPS.has(a.key)).map((a) => a.key);
        if (on.length || off.length) home.set(on, off);
      }
      P.next();
    };
    P.set(glyph("apps"), h1("Your apps"),
      lead("Tap to keep or hide. Hidden apps stay installed."),
      items.length ? el("div", { className: "wl-status", style: "margin-bottom:4px" }, count) : null,
      items.length ? el("div", { className: "wl-grid" }, ...items.map(tile)) : stateCard(false, "Apps still loading", null));
    P.foot(btn("Continue", "primary", save));
  },

  // Popular sites (owner 2026-11-25: hundreds to pick from, all unticked): phone-seed/sites/catalog.json through
  // GET /api/webapps/sites. Search, category chips, Popular first; rows render 40 at a time as the list scrolls. Icons:
  // a letter tile on the category's colour, replaced by the site's own icon (POST /api/webapps/sites/icons, the server
  // fetches and caches it) for the rows on screen while the phone is online. Ticked ones install in the background
  // (POST /api/webapps/sites {ids, background}), so the flow goes straight on. Also its own sheet: "phone-sites".
  async sites(P) {
    const r = await (C.sitesP || get("/api/webapps/sites"));
    C.sitesP = null;
    if (!P.alive()) return;
    const all = Array.isArray(r.sites) ? r.sites : [];
    C.sites = all;
    if (!all.length) { P.next(); return; }
    const cats = Array.isArray(r.categories) ? r.categories : [];
    const tint = new Map(cats.map((c) => [c.id, c.color]));
    const catName = new Map(cats.map((c) => [c.id, c.name.toLowerCase()]));
    const byId = new Map(all.map((s) => [s.id, s]));
    const popular = (Array.isArray(r.popular) ? r.popular : []).map((id) => byId.get(id)).filter(Boolean);
    const host = (u) => { try { return new URL(u).hostname.replace(/^(www|m|mobile)\./, ""); } catch { return ""; } };
    const pick = new Set();
    const icons = new Map(all.filter((s) => s.icon).map((s) => [s.id, s.icon]));
    let view = popular.length ? "popular" : "all", q = "", shown = [], drawn = 0, online = null;
    const err = errLine();
    const search = el("input", { type: "search", className: "st-input wl-input", placeholder: "Search " + all.length + " sites", autocomplete: "off", spellcheck: false,
      attrs: { "aria-label": "Search sites", autocapitalize: "off", enterkeyhint: "search" } });
    const chips = el("div", { className: "wl-chiprow", attrs: { role: "tablist", "aria-label": "Categories" } });
    const list = el("div", { className: "wl-list wl-sites", attrs: { role: "list" } });
    const empty = el("p", { className: "wl-note", textContent: "No match.", hidden: true });
    const more = el("div", { className: "wl-more", attrs: { "aria-hidden": "true" } });
    const go1 = btn("Continue", "primary", async () => {
      if (!pick.size) { P.next(); return; }
      const done = busy(go1, "Adding");
      const out = await post("/api/webapps/sites", { ids: [...pick], background: true });
      done();
      if (!P.alive()) return;
      if (out.ok === false) { err.textContent = out.error || "Couldn't add them. Try again."; return; }
      info.sites = [...pick].map((id) => byId.get(id).name);
      haptic("success");
      if (S.only) { close("finished"); return; }
      P.next();
    });
    const label = () => {
      go1.textContent = pick.size ? "Add " + pick.size + (pick.size === 1 ? " site" : " sites") : S.only ? "Done" : "Continue";
      const sel = chips.querySelector('[data-v="selected"]');
      sel.hidden = !pick.size; sel.textContent = "Selected · " + pick.size;
      if (!pick.size && view === "selected") setView(popular.length ? "popular" : "all");
    };
    // Letter tile until the site's own icon is known.
    const tile = (s) => {
      const u = icons.get(s.id);
      if (u) { const im = el("img", { className: "wl-site-ic", src: u, alt: "", loading: "lazy", decoding: "async" }); im.addEventListener("error", () => im.replaceWith(letter(s)), { once: true }); return im; }
      return letter(s);
    };
    const letter = (s) => {
      const t = el("span", { className: "wl-site-ic wl-mono", textContent: ([...s.name].find((c) => /[\p{L}\p{N}]/u.test(c)) || "?").toUpperCase() });
      t.style.background = s.themeColor && !/^#(f{3}|f{6})$/i.test(s.themeColor) ? s.themeColor : tint.get(s.cat) || "var(--accent)";
      return t;
    };
    const row = (s) => {
      const on = pick.has(s.id), added = !!s.installed;
      const r2 = el("button", { type: "button", className: "wl-row wl-site" + (on ? " on" : "") + (added ? " added" : ""),
        attrs: { role: "listitem", "aria-pressed": String(on || added), "aria-label": s.name + (added ? ", added" : "") } },
        tile(s), el("div", { className: "tx" }, el("b", { textContent: s.name }, typeBadge("Web app")), el("span", { textContent: host(s.url) })),
        added ? el("span", { className: "val", textContent: "Added" }) : radio(on));
      r2.dataset.id = s.id;
      if (!added) r2.addEventListener("click", () => {
        const v = !pick.has(s.id);
        if (v) pick.add(s.id); else pick.delete(s.id);
        r2.classList.toggle("on", v); r2.setAttribute("aria-pressed", String(v));
        r2.querySelector(".wl-radio").classList.toggle("on", v);
        haptic("tick"); label();
      });
      if (!icons.has(s.id)) iconSeen.observe(r2);
      return r2;
    };
    // Icons for the rows that come on screen, a batch at a time, once the phone is known to be online.
    const queue = new Set();
    let flushT = 0;
    const flush = async () => {
      flushT = 0;
      if (online === null) online = S.preview ? true : (await call("/api/welcome", { online: true })).online === true;
      if (!online || !queue.size || !P.alive()) return;
      const ids = [...queue].slice(0, 24);
      ids.forEach((id) => queue.delete(id));
      const out = await call("/api/webapps/sites/icons", { ids });
      if (!P.alive()) return;
      for (const [id, u] of Object.entries((out && out.icons) || {})) {
        icons.set(id, u);
        const rw = list.querySelector('[data-id="' + id + '"]');
        if (rw) { const old = rw.querySelector(".wl-site-ic"); const im = tile(byId.get(id)); im.classList.add("fresh"); old.replaceWith(im); }
      }
      if (queue.size) flushT = setTimeout(flush, 200);
    };
    const iconSeen = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { iconSeen.unobserve(e.target); if (!icons.has(e.target.dataset.id)) queue.add(e.target.dataset.id); }
      if (queue.size && !flushT) flushT = setTimeout(flush, 250);
    }, { root: P.body, rootMargin: "120px 0px" });
    S.cleanup.push(() => { iconSeen.disconnect(); clearTimeout(flushT); });
    const filter = () => {
      if (q) {
        const w = q.toLowerCase().split(/\s+/).filter(Boolean);
        const hay = (s) => (s.name + " " + host(s.url) + " " + (s.kw || "") + " " + (catName.get(s.cat) || "")).toLowerCase();
        return all.filter((s) => w.every((x) => hay(s).includes(x)))
          .sort((a, b) => (b.name.toLowerCase().startsWith(w[0]) - a.name.toLowerCase().startsWith(w[0])) || a.name.localeCompare(b.name));
      }
      if (view === "popular") return popular;
      if (view === "selected") return all.filter((s) => pick.has(s.id));
      if (view === "all") return [...all].sort((a, b) => a.name.localeCompare(b.name));
      return all.filter((s) => s.cat === view);
    };
    const drawMore = () => {
      const next = shown.slice(drawn, drawn + 40);
      drawn += next.length;
      list.append(...next.map(row));
      more.hidden = drawn >= shown.length;
      P.lift();
    };
    const moreSeen = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && drawn < shown.length) drawMore(); }, { root: P.body, rootMargin: "300px 0px" });
    moreSeen.observe(more);
    S.cleanup.push(() => moreSeen.disconnect());
    const draw2 = () => {
      shown = filter(); drawn = 0;
      list.replaceChildren();
      list.hidden = !shown.length; empty.hidden = !!shown.length;
      drawMore();
    };
    const setView = (v) => {
      view = v;
      chips.querySelectorAll(".wl-chip").forEach((c) => {
        const on = c.dataset.v === v && !q;
        c.classList.toggle("on", on); c.setAttribute("aria-selected", String(on));
        if (on) c.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduced() ? "auto" : "smooth" });
      });
      draw2();
    };
    const chip = (v, name) => {
      const c = el("button", { type: "button", className: "wl-chip", textContent: name, attrs: { role: "tab" } });
      c.dataset.v = v;
      c.addEventListener("click", () => { haptic("tick"); if (q) { q = ""; search.value = ""; } setView(v); P.body.scrollTo({ top: 0 }); });
      return c;
    };
    if (popular.length) chips.append(chip("popular", "Popular"));
    const sel = chip("selected", "Selected");
    sel.hidden = true;
    chips.append(sel, ...cats.filter((c) => all.some((s) => s.cat === c.id)).map((c) => chip(c.id, c.name)), chip("all", "All"));
    let st = 0;
    search.addEventListener("input", () => {
      clearTimeout(st);
      st = setTimeout(() => { q = search.value.trim(); chips.querySelectorAll(".wl-chip").forEach((c) => c.classList.toggle("on", !q && c.dataset.v === view)); draw2(); }, 120);
    });
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); search.blur(); } });
    P.set(glyph("star"), h1(S.only ? "Add sites" : "Popular sites"), lead("Websites that open as web apps on your Home screen, signed in with the Browser."),
      el("div", { className: "wl-sticky" }, el("div", { className: "wl-field" }, search), chips), list, empty, more, err);
    P.foot(go1, S.only ? null : btn("Skip", "link", () => P.next()));
    setView(view);
    label();
  },

  // Get apps (owner 2026-11-25: the page opened Bazaar, which took the owner out of the flow): a few phone-ready
  // Flathub apps to tick, installed in the background once the phone is online (POST /api/welcome {install}). The App
  // Store stays on Home for the rest.
  async getapps(P) {
    const r = await (C.appsP || get("/api/welcome/apps"));
    C.appsP = null;
    if (!P.alive()) return;
    const apps = Array.isArray(r.apps) ? r.apps : [];
    C.apps = apps;
    if (!apps.length) { P.next(); return; }
    const queued = new Set([...((r.install && r.install.queue) || []), ...((r.install && r.install.done) || []), ...(r.install && r.install.current ? [r.install.current] : [])]);
    const pick = new Set();
    const err = errLine();
    const offline = el("div");
    const go1 = btn("Continue", "primary", async () => {
      if (!pick.size) { P.next(); return; }
      const done = busy(go1, "Starting");
      const out = await post("/api/welcome", { install: [...pick] });
      done();
      if (!P.alive()) return;
      if (out.ok === false) { err.textContent = out.error || "Could not start the installs. Try again."; return; }
      info.installs = apps.filter((a) => pick.has(a.id)).map((a) => a.name);
      haptic("success");
      P.next();
    });
    const label = () => { go1.textContent = pick.size ? "Install " + pick.size + (pick.size === 1 ? " app" : " apps") : "Continue"; };
    const icon = (a) => {
      if (a.icon) return el("img", { className: "wl-appic", src: a.icon, alt: "" });
      const g = el("span", { className: "wl-appic g" }, svg(ICON[a.glyph] || ICON.bag));
      g.style.background = GLYPH_TINT[a.glyph] || "var(--accent)";
      return g;
    };
    const list = el("div", { className: "wl-list" }, ...apps.map((a) => {
      const have = a.installed || queued.has(a.id);
      const right = have ? el("span", { className: "val", textContent: a.installed ? "Installed" : "Installing" })
        : swtch(false, "Install " + a.name, (v) => { if (v) pick.add(a.id); else pick.delete(a.id); label(); });
      const r2 = row(icon(a), a.name, a.blurb, right);
      r2.querySelector(".tx b").append(typeBadge("Linux app"));
      return r2;
    }));
    // Where they come from (owner, 8.2 walk): Flathub, as user Flatpaks (shell/welcome.mjs CATALOG).
    P.set(glyph("bag"), h1("Get apps"),
      lead("Linux apps from Flathub, the free app store for Linux. They install in the background."),
      list, offline, err,
      note("The first one is a large download. Later, find more Linux apps in Bazaar, the app store, and add any website as a web app from the Browser."));
    P.foot(go1, btn("Skip", "link", () => P.next()));
    // Offline: say the installs wait for a connection, and offer the Wi-Fi page (it is part of this flow).
    const on = S.preview ? { online: true } : await call("/api/welcome", { online: true });
    if (!P.alive() || on.online !== false) return;
    const wifi = btn("Connect to Wi-Fi", "", () => { S.returnTo = "getapps"; go("wifi", 1); });
    offline.replaceChildren(el("div", { className: "wl-state" }, ic("wifi", "dim"),
      el("div", { className: "tx" }, el("b", { textContent: "Offline" }), el("span", { textContent: "They install once you're online." }))));
    offline.append(el("div", { style: "margin:-4px 0 12px" }, wifi));
    P.lift();
  },

  gestures(P) {
    const corner = swtch(!!C.corner, "Swipe from a corner to talk to " + who(), async (v, sw) => {
      const r = await post("/api/assistant/config", { cornerSwipe: v });
      if (r.ok === false) { sw.classList.toggle("on", !v); sw.setAttribute("aria-checked", String(!v)); return; }
      C.corner = v;
    });
    const g = (kind, title, text, right) => el("div", { className: "wl-g" }, svg(GESTURE[kind], "0 0 30 44", ""), el("div", { className: "tx" }, el("b", { textContent: title }), el("span", { textContent: text })), right);
    P.set(glyph("hand"), h1("Getting around"),
      lead("Everything is a swipe."),
      el("div", { className: "wl-list" },
        g("home", "Home", "Swipe up from the bottom"),
        g("switcher", "Switch apps", "Swipe up and pause"),
        g("search", "Search and ask", "Swipe up on Home"),
        g("pull", "Notifications", "Pull down from the top"),
        g("back", "Back", "Swipe in from either side"),
        g("corner", "Talk to " + who(), "Swipe up from a bottom corner", corner)));
    P.foot(btn("Continue", "primary", () => P.next()));
  },

  async done(P) {
    // GET /api/wifi can rescan (about 5 s): the summary does not wait for that.
    const [w, sec] = await Promise.all([within(get("/api/wifi"), 1200, {}), within(get("/api/security"), 1500, {})]);
    if (!P.alive()) return;
    const wifi = (w.current && w.current.ssid) || info.wifi || null;
    const pinOn = !!(sec.pin && sec.pin.set) || C.pinSet;
    const sr = (icon, label, value, ok) => row(ic(icon, ok ? "ok" : "dim"), label, null, el("span", { className: "val", textContent: value }));
    const rows = [
      sr("wifi", "Wi-Fi", wifi || "Not connected", !!wifi),
      sr("lock", "Passcode", pinOn ? "On" : "Not set", pinOn),
      sr("spark", "Agent", (C.name || "Agent") + (info.agents && info.agents.length ? " · " + info.agents[0] : ""), !!(info.agents && info.agents.length)),
      sr("palette", "Look", info.themeName || "Theme", true),
    ];
    if (info.sites && info.sites.length) rows.push(sr("star", "Sites added", String(info.sites.length), true));
    if (info.installs && info.installs.length) rows.push(sr("down", "Installing", info.installs.length === 1 ? info.installs[0] : info.installs.length + " apps", true));
    P.body.classList.add("wl-center");
    P.set(el("div", { className: "wl-mid" },
      svg('<circle cx="42" cy="42" r="37" stroke-width="4"/><path d="M27 43l10 10 20-21" stroke-width="5"/>', "0 0 84 84", "s wl-check"),
      h1("You're all set"),
      lead("Change anything later in Settings."),
      el("div", { className: "wl-list wl-sum" }, ...rows)));
    P.foot(btn("Start using Weirdfish", "primary", () => close("finished")));
    haptic("success");
  },
};

// ---------- open and close ----------
async function open(o = {}) {
  if (S.root) {
    if (o.preview && S.preview) teardown(); else return;
  }
  if (!document.getElementById("wl-css")) document.head.append(el("style", { id: "wl-css", textContent: CSS }));
  S.mode = o.preview ? "firstboot" : o.mode || "welcome";
  S.preview = !!o.preview; S.replay = !!o.replay; S.only = o.only && PAGES[o.only] ? o.only : null;
  S.hist = []; S.cur = null; S.code = null; S.fpSaved = []; S.fpJust = false; S.zoneGuess = null; S.locTurnedOn = false; S.returnTo = null;
  info = { agents: [], sites: [], installs: [] };
  const root = el("div", { id: "welcome", attrs: { role: "dialog", "aria-modal": "true", "aria-label": fb() ? "Set up this phone" : "Welcome" } });
  const back = el("button", { type: "button", className: "wl-back off", attrs: { "aria-label": "Back" } }, svg(ICON.back));
  back.addEventListener("click", () => back.classList.contains("off") || window.phoneLayerBack());
  const skip = el("button", { type: "button", className: "wl-skipall off", textContent: "Skip" , attrs: { "aria-label": "Skip to the end" } });
  skip.addEventListener("click", () => { if (skip.classList.contains("off")) return; haptic("tap"); go("done", 1); });
  const prog = el("div", { className: "wl-prog off", attrs: { role: "progressbar", "aria-valuemin": "1" } });
  S.stage = el("div", { className: "wl-stage" }, el("div", { className: "wl-page" }, el("div", { className: "wl-body" }, el("div", { className: "wl-wait" }, spin()))));
  S.live = el("div", { className: "wl-sr", attrs: { "aria-live": "polite" } });
  root.append(el("div", { className: "wl-top" }, back, prog, skip), S.stage, S.live);
  if (S.preview) root.append(el("div", { className: "wl-preview", textContent: "PREVIEW · NOTHING IS SAVED" }));
  S.root = root;
  document.body.append(root);
  document.documentElement.classList.add("wl-open");
  // What the pages need to know first (each with a time limit, so a slow helper cannot hold the flow).
  const [w, su, sec, fps, ar, nm, as] = await Promise.all([
    o.w ? Promise.resolve(o.w) : get("/api/welcome"), within(get("/api/setup"), 4000, {}), within(get("/api/security"), 4000, {}),
    within(get("/api/fingerprints"), 4000, {}), within(get("/api/agents/root"), 4000, {}), get("/api/name"), within(get("/api/assistant"), 3000, {})]);
  if (S.root !== root) return;
  C = {
    pending: !!su.pending, pinSet: !!(sec.pin && sec.pin.set), pinInit: !!(sec.pin && sec.pin.set),
    pinKind: sec.pin && sec.pin.kind, pinLen: sec.pin && sec.pin.len,
    fp: { available: !!fps.available, fingers: fps.fingers || [] },
    root: ar && ar.status === 200 ? ar : null, rootInit: !!(ar && ar.enabled),
    name: nm.name || "Agent", custom: nm.custom === true, corner: !!(as.config && as.config.cornerSwipe),
    sites: null, apps: null,
  };
  // Slow lists start now and are ready by their pages.
  C.agentsP = get("/api/agents");
  C.appsP = get("/api/welcome/apps");
  C.appsP.then((r) => { if (Array.isArray(r.apps)) C.apps = r.apps; });
  C.sitesP = get("/api/webapps/sites");
  C.sitesP.then((r) => { if (Array.isArray(r.sites)) C.sites = r.sites; });
  // Where to start: the preview's step, else the page a reload left (never the password once it is set).
  let start = visible()[0];
  if (S.preview && Number.isInteger(o.step)) start = visible()[Math.max(0, Math.min(visible().length - 1, o.step))] || start;
  else if (o.resume && ids.includes(o.resume) && !S.replay) start = o.resume;
  if (start === "password" && !C.pending && !S.preview) start = nextOf("password");
  if (!VISIBLE[start]()) start = nextOf(start) || "done";
  draw(start, 0);
}

function teardown() {
  endPage();
  if (S.root) S.root.remove();
  S.root = null; S.cur = null; S.code = null;
  document.documentElement.classList.remove("wl-open");
}

function close(how) {
  if (!S.root) return;
  const r = S.root, preview = S.preview, first = S.mode === "firstboot", only = S.only;
  endPage();
  S.root = null; S.cur = null; S.code = null; S.only = null; S.seq++;
  if (!preview && !only) {
    (async () => {
      if (first) await call("/api/welcome", { setupDone: true });
      await call("/api/welcome", { done: true, how });
    })();
  }
  r.classList.add("closing");
  setTimeout(() => r.remove(), reduced() ? 220 : 440);
  document.documentElement.classList.remove("wl-open");
  if (!preview && !only) window.dispatchEvent(new Event("phone-setup-done"));
}

// The system back gesture (app.js goBack asks phoneLayerBack first): one page back; while the flow is up it never
// falls through to the page under it.
const prevLayerBack = window.phoneLayerBack;
window.phoneLayerBack = () => {
  if (S.root) { back(); return true; }
  return typeof prevLayerBack === "function" ? prevLayerBack() : false;
};

window.addEventListener("phone-welcome", () => open({ mode: "welcome", replay: true }));
// The popular-sites picker on its own (Settings, the Browser, an agent): window event "phone-sites", or
// POST /api/welcome {open: true, page: "sites"} (event {type: "welcome", open: true, page: "sites"}).
window.addEventListener("phone-sites", () => open({ mode: "welcome", replay: true, only: "sites" }));
window.addEventListener("phone-event", (e) => {
  const d = e.detail || {};
  if (d.type === "welcome" && d.open) open({ mode: "welcome", replay: true, only: d.page === "sites" ? "sites" : null });
  else if (d.type === "setup-preview") { if (d.step < 0) { if (S.preview) teardown(); } else open({ preview: true, step: d.step }); }   // {step: -1} closes a preview
  // The password set from elsewhere (another page, an agent with the API): no password page left to show.
  else if (d.type === "setup" && d.pending === false) { C.pending = false; if (S.cur === "password" && !S.preview) next(); }
});

// First run: a release image's first boot (the flag), a first-boot run a reload interrupted, or a new user.
(async () => {
  if (location.hash === "#setup-preview") { open({ preview: true }); return; }
  const [w, s] = await Promise.all([get("/api/welcome"), get("/api/setup")]);
  const su = (w && w.setup) || {};
  const resume = w.page || (Number.isInteger(su.step) ? (su.done ? "name" : OLD_SETUP[su.step]) : null);
  if (s.pending) open({ mode: "firstboot", w });
  else if (su.ran && (!su.done || w.show)) open({ mode: "firstboot", resume, w });
  else if (w.show) open({ mode: "welcome", resume, w });
})();
