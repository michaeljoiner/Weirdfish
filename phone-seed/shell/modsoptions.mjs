// Mod options (#284, docs/MODS-V2.md "Options"): the settings a mod lists and the owner sets in the Mods app. Pure
// helpers, no I/O; shell/mods.mjs keeps a mod's list as `optionDefs` and the owner's values as `options`.
//
//   checkOptionDefs(list)          -> {ok, value: [def]} or {ok: false, error}. A def is {id, type, name, default, ...}:
//       colour  {default}                         a CSS colour: #rgb..#rrggbbaa, rgb()/hsl(), a name, var(--theme-var)
//       number  {default, min, max, step?, unit?} unit: px, %, em, rem, s, ms or deg (CSS gets "12px", scripts 12)
//       switch  {default}                         true or false (CSS gets 1 or 0)
//       choice  {default, choices: [{value, name}] or ["a", "b"]}   values are short lowercase words (CSS idents)
//       text    {default, max?}                   60 characters at most (CSS gets a quoted string)
//   optionValue(def, v)            -> {ok, value} (the value cleaned: a number clamped and on its step) or {ok: false, error}
//   effectiveOptions(defs, values) -> {id: value}: each def's owner value when it still fits, else its default. What a
//                                     script reads as mod.options and in the `options` event.
//   cssOptions(defs, values)       -> {id: css text}: the same values as CSS (unit added, switch 1/0, text quoted)
//   rootBlock(id, defs, values)    -> ":root { --mod-<id>-<k>: v; ... }\n" or "" (no options): the first rule of the
//                                     mod's block in each sheet it is in, so var(--mod-<id>-<k>) works in its css
//   setValues(defs, old, body)     -> {ok, value} or {ok: false, error}: POST /api/mods/<id>/options {values} (merged
//                                     over the old values; null resets one) or {reset: true}

export const OPTION_TYPES = ["colour", "number", "switch", "choice", "text"];
export const OPTION_LIMITS = { defs: 12, name: 40, choices: 12, text: 60 };
const ID = /^[a-z][a-z0-9-]{0,30}$/;
const WORD = /^[a-z0-9][a-z0-9-]{0,29}$/;
const UNITS = ["", "px", "%", "em", "rem", "s", "ms", "deg"];
const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FN = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.]+(?:deg)?%?\s*(?:[,\s]\s*[0-9.]+%?\s*){2}(?:[,/]\s*[0-9.]+%?\s*)?\)$/;
const VAR = /^var\(--[a-z][a-z0-9-]{0,40}\)$/;
const NAMED = /^(?:[a-z]{3,20}|currentColor)$/;
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export function colourOk(v) {
  if (typeof v !== "string") return false;
  const s = v.trim();
  return s.length <= 60 && (HEX.test(s) || FN.test(s) || VAR.test(s) || NAMED.test(s));
}

const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : null);
// a number on the def's range and step (step from min); the step's decimals kept, no float dust
function fitNumber(d, n) {
  let v = Math.min(d.max, Math.max(d.min, n));
  if (d.step) v = d.min + Math.round((v - d.min) / d.step) * d.step;
  const dec = d.step ? (String(d.step).split(".")[1] || "").length : 6;
  return Math.min(d.max, Number(v.toFixed(dec)));
}

function checkDef(o, i) {
  const at = `option ${i + 1}`;
  if (!o || typeof o !== "object") return { error: `${at} is not an object` };
  if (typeof o.id !== "string" || !ID.test(o.id)) return { error: `${at}: id is a short lowercase name (a-z, 0-9, -)` };
  if (!OPTION_TYPES.includes(o.type)) return { error: `option ${o.id}: type is ${OPTION_TYPES.join(", ")}` };
  const d = { id: o.id, type: o.type, name: clean(o.name, OPTION_LIMITS.name) || o.id.replace(/-/g, " ") };
  switch (o.type) {
    case "colour":
      if (!colourOk(o.default)) return { error: `option ${o.id}: default is a CSS colour (#hex, rgb(), hsl(), a name or var(--theme-variable))` };
      d.default = o.default.trim();
      break;
    case "number": {
      const min = num(o.min), max = num(o.max), step = o.step == null ? null : num(o.step);
      if (min == null || max == null || min >= max) return { error: `option ${o.id}: a number needs min and max (min below max)` };
      if (step != null && !(step > 0 && step <= max - min)) return { error: `option ${o.id}: step is above 0 and no more than max - min` };
      const unit = o.unit == null ? "" : String(o.unit);
      if (!UNITS.includes(unit)) return { error: `option ${o.id}: unit is one of ${UNITS.filter(Boolean).join(", ")} (or none)` };
      Object.assign(d, { min, max, ...(step ? { step } : {}), ...(unit ? { unit } : {}) });
      const dv = num(o.default);
      if (dv == null) return { error: `option ${o.id}: default is a number` };
      d.default = fitNumber(d, dv);
      break;
    }
    case "switch":
      if (typeof o.default !== "boolean") return { error: `option ${o.id}: default is true or false` };
      d.default = o.default;
      break;
    case "choice": {
      if (!Array.isArray(o.choices) || o.choices.length < 2 || o.choices.length > OPTION_LIMITS.choices) return { error: `option ${o.id}: choices is a list of 2 to ${OPTION_LIMITS.choices}` };
      const seen = new Set();
      d.choices = [];
      for (const c of o.choices) {
        const value = typeof c === "string" ? c : c && c.value;
        if (typeof value !== "string" || !WORD.test(value) || seen.has(value)) return { error: `option ${o.id}: each choice is a different short lowercase word` };
        seen.add(value);
        d.choices.push({ value, name: clean(typeof c === "object" ? c.name : "", OPTION_LIMITS.name) || value.replace(/-/g, " ") });
      }
      if (!seen.has(o.default)) return { error: `option ${o.id}: default is one of the choices` };
      d.default = o.default;
      break;
    }
    case "text": {
      const max = o.max == null ? OPTION_LIMITS.text : Math.trunc(num(o.max) ?? 0);
      if (!(max >= 1 && max <= OPTION_LIMITS.text)) return { error: `option ${o.id}: max is 1 to ${OPTION_LIMITS.text}` };
      if (typeof o.default !== "string") return { error: `option ${o.id}: default is text` };
      d.max = max;
      d.default = clean(o.default, max);
      break;
    }
  }
  return { def: d };
}

export function checkOptionDefs(list) {
  if (list == null) return { ok: true, value: [] };
  if (!Array.isArray(list)) return { ok: false, error: "options is a list of option definitions" };
  if (list.length > OPTION_LIMITS.defs) return { ok: false, error: `a mod has at most ${OPTION_LIMITS.defs} options` };
  const out = [], ids = new Set();
  for (const [i, o] of list.entries()) {
    const r = checkDef(o, i);
    if (r.error) return { ok: false, error: r.error };
    if (ids.has(r.def.id)) return { ok: false, error: `two options are called ${r.def.id}` };
    ids.add(r.def.id);
    out.push(r.def);
  }
  return { ok: true, value: out };
}

export function optionValue(d, v) {
  switch (d.type) {
    case "colour": return colourOk(v) ? { ok: true, value: v.trim() } : { ok: false, error: `${d.name} takes a colour` };
    case "number": { const n = num(v); return n == null ? { ok: false, error: `${d.name} takes a number` } : { ok: true, value: fitNumber(d, n) }; }
    case "switch": return typeof v === "boolean" ? { ok: true, value: v } : v === 1 || v === 0 ? { ok: true, value: v === 1 } : { ok: false, error: `${d.name} is on or off` };
    case "choice": return d.choices.some((c) => c.value === v) ? { ok: true, value: v } : { ok: false, error: `${d.name} is one of ${d.choices.map((c) => c.value).join(", ")}` };
    case "text": return typeof v === "string" ? { ok: true, value: clean(v, d.max || OPTION_LIMITS.text) } : { ok: false, error: `${d.name} takes text` };
  }
  return { ok: false, error: "unknown option" };
}

const defsOf = (defs) => (Array.isArray(defs) ? defs : []);
const valuesOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
export function effectiveOptions(defs, values) {
  const vals = valuesOf(values), out = {};
  for (const d of defsOf(defs)) {
    const r = Object.hasOwn(vals, d.id) ? optionValue(d, vals[d.id]) : null;
    out[d.id] = r && r.ok ? r.value : d.default;
  }
  return out;
}

const cssText = (s) => `"${String(s).replace(/[\\"]/g, (c) => "\\" + c).replace(/[<>{};]/g, (c) => "\\" + c.charCodeAt(0).toString(16) + " ")}"`;
export function cssOptions(defs, values) {
  const eff = effectiveOptions(defs, values), out = {};
  for (const d of defsOf(defs)) {
    const v = eff[d.id];
    out[d.id] = d.type === "number" ? `${v}${d.unit || ""}` : d.type === "switch" ? (v ? "1" : "0") : d.type === "text" ? cssText(v) : String(v);
  }
  return out;
}

export function rootBlock(id, defs, values) {
  const c = cssOptions(defs, values), ks = Object.keys(c);
  if (!ks.length) return "";
  return `:root { ${ks.map((k) => `--mod-${id}-${k}: ${c[k]};`).join(" ")} }\n`;
}

export function setValues(defs, old, body) {
  const list = defsOf(defs);
  if (!list.length) return { ok: false, error: "this mod has no options" };
  if (body && body.reset === true) return { ok: true, value: {} };
  const vals = body && body.values;
  if (!vals || typeof vals !== "object" || Array.isArray(vals)) return { ok: false, error: "send {values: {option: value}} or {reset: true}" };
  const next = { ...valuesOf(old) };
  for (const k of Object.keys(next)) if (!list.some((d) => d.id === k)) delete next[k];
  for (const [k, v] of Object.entries(vals)) {
    const d = list.find((x) => x.id === k);
    if (!d) return { ok: false, error: `this mod has no option ${String(k).slice(0, 30)}` };
    if (v === null) { delete next[k]; continue; }
    const r = optionValue(d, v);
    if (!r.ok) return r;
    if (r.value === d.default) delete next[k]; else next[k] = r.value;
  }
  return { ok: true, value: next };
}
