// Display filters (Settings > Accessibility > Display, board #192): colour correction for protanopia, deuteranopia and
// tritanopia, grayscale, and colour inversion. They are one Hyprland screen shader (decoration.screen_shader), a
// fragment shader run over the finished frame. Night light is separate (hyprsunset sets the display hardware's
// colour matrix after the frame is drawn), so the two stack without knowing about each other: filter first, warmth
// after. Off means no shader at all, so no cost.
//   GET  /api/displayfilter -> {ok, installed, mode, invert, modes}
//   POST /api/displayfilter {mode? ("off"|"protan"|"deutan"|"tritan"|"gray"), invert? (bool)}
// The shader is a file per combination in the state folder (Hyprland does not re-read a path it already has), set
// with `hyprctl eval` (Hyprland 0.56, Lua config). A compositor reload drops the option; the server sets it again at
// its own start. Settings live in settings.json under displayFilter.
//
// The maths, from the published colour-vision literature (Machado, Oliveira and Fernandes 2009 for what each
// deficiency sees; the usual error-redistribution step for the correction):
//   seen = S * rgb               what a viewer with the deficiency sees (linear RGB)
//   lost = rgb - seen            the part they cannot tell apart
//   out  = rgb + E * lost        move that part onto the channels they do see
// so out = (I + E * (I - S)) * rgb, one 3x3 matrix per mode. Every row sums to 1: greys stay grey.

import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, settings, saveSettings, run, which, writeFileAtomic } from "./util.mjs";
import * as journal from "./settingsjournal.mjs";

export const MODES = ["off", "protan", "deutan", "tritan", "gray"];

const SEEN = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
};
// where the lost part goes: red-green losses onto green and blue, blue-yellow losses onto red and green
const SPREAD = {
  protan: [[0, 0, 0], [0.7, 1, 0], [0.7, 0, 1]],
  deutan: [[0, 0, 0], [0.7, 1, 0], [0.7, 0, 1]],
  tritan: [[1, 0, 0.7], [0, 1, 0.7], [0, 0, 0]],
};
const LUMA = [0.2126, 0.7152, 0.0722];      // Rec. 709, linear
const I3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const mul = (a, b) => a.map((r) => [0, 1, 2].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));

// The 3x3 matrix (rows) a mode applies to linear RGB; null for "off".
export function matrix(mode) {
  if (mode === "gray") return [LUMA, LUMA, LUMA];
  if (!SEEN[mode]) return null;
  const lost = I3.map((r, i) => r.map((v, j) => v - SEEN[mode][i][j]));
  const add = mul(SPREAD[mode], lost);
  return I3.map((r, i) => r.map((v, j) => v + add[i][j]));
}

// The fragment shader for a combination, or null when nothing is on.
export function shader(mode, invert) {
  const m = matrix(mode);
  if (!m && !invert) return null;
  const f = (v) => { const s = v.toFixed(6); return s.includes(".") ? s : s + ".0"; };
  // GLSL mat3 takes columns
  const cols = m ? [0, 1, 2].map((j) => `vec3(${[0, 1, 2].map((i) => f(m[i][j])).join(", ")})`).join(", ") : "";
  return `#version 300 es
// phone display filter: ${mode}${invert ? " + invert" : ""} (written by shell/displayfilter.mjs, do not edit)
precision highp float;
in vec2 v_texcoord;
uniform sampler2D tex;
layout(location = 0) out vec4 fragColor;
void main() {
    vec4 px = texture(tex, v_texcoord);
    vec3 c = px.rgb;
${m ? `    c = pow(max(c, 0.0), vec3(2.2));
    c = clamp(mat3(${cols}) * c, 0.0, 1.0);
    c = pow(c, vec3(1.0 / 2.2));
` : ""}${invert ? "    c = 1.0 - c;\n" : ""}    fragColor = vec4(c, px.a);
}
`;
}

const cfg = () => {
  const c = { mode: "off", invert: false, ...(settings.displayFilter || {}) };
  if (!MODES.includes(c.mode)) c.mode = "off";
  c.invert = c.invert === true;
  return c;
};
const fileFor = (c) => path.join(STATE_DIR, `display-filter-${c.mode}${c.invert ? "-invert" : ""}.frag`);

// Make the compositor match the settings. Returns {ok, error?}.
export async function apply() {
  const c = cfg();
  const src = shader(c.mode, c.invert);
  let target = "";
  if (src) {
    target = fileFor(c);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    writeFileAtomic(target, src);
  }
  const r = await run("hyprctl", ["eval", `hl.config({ decoration = { screen_shader = ${JSON.stringify(target)} } })`]);
  if (!r.ok || /error/i.test(r.out)) return { ok: false, error: (r.err || r.out || "hyprctl failed").slice(0, 200) };
  return { ok: true };
}

const state = () => ({ ok: true, installed: !!which("hyprctl"), ...cfg(), modes: MODES });

export async function handle(p, method, b) {
  if (p !== "/api/displayfilter") return undefined;
  if (method !== "POST") return state();
  if (!which("hyprctl")) return { ok: false, error: "no compositor control (hyprctl)" };
  const before = cfg(), c = { ...before };
  if (b.mode != null) {
    if (!MODES.includes(String(b.mode))) return { ok: false, error: `mode must be one of ${MODES.join(", ")}` };
    c.mode = String(b.mode);
  }
  if (typeof b.invert === "boolean") c.invert = b.invert;
  settings.displayFilter = { mode: c.mode, invert: c.invert };
  const r = await apply();
  if (!r.ok) {                               // the screen did not change: keep the old setting
    settings.displayFilter = { mode: before.mode, invert: before.invert };
    return { ok: false, error: r.error };
  }
  saveSettings();
  return state();
}

// At server start (login, or a restart after a compositor reload): put the filter back.
if (cfg().mode !== "off" || cfg().invert) setTimeout(() => apply().catch(() => {}), 3000);

// Undo of an agent turn (board #61): the old filter back on the screen.
journal.onRestore("displayFilter", async (changes) => {
  const c = { ...(settings.displayFilter || {}) };
  for (const x of changes) { if (!x.field) return; if (x.before === undefined) delete c[x.field]; else c[x.field] = x.before; }
  settings.displayFilter = c;
  await apply();
});
