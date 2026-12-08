"use strict";
// Maps spoken directions: what to say and when, from the route steps and the distance to the next turn.
// Pure (no DOM, no network): app.js feeds it once per position fix and speaks what it returns through
// POST /api/maps/say. Node tests load it too (shell/test/mapsvoice.test.mjs). docs/APPS.md "Maps app".
//
// Each turn gets up to three prompts, like the big map apps:
//   far   "In half a mile, turn right onto Main Street"   (driving at speed, or a long walk or ride)
//   near  "In 500 feet, turn right onto Main Street"
//   now   "Turn right onto Main Street, then turn left onto Oak Avenue"   (a second turn close behind is added)
// A prompt is only said when its distance is crossed; when a fix lands past several at once, only the closest one
// is said. After a turn, a long road gets "Continue on Elm Road for 3 miles". Arrival and a new route have their own.
(function (root) {
  // ---------------------------------------------------------------- distances in words
  function distWords(m, imperial) {
    m = Math.max(0, m);
    if (imperial) {
      const ft = m * 3.28084, mi = m / 1609.344;
      if (ft < 950) { const r = ft < 300 ? 50 : 100; return Math.max(r, Math.round(ft / r) * r) + " feet"; }
      if (mi < 0.2) return "1,000 feet";
      if (mi < 0.375) return "a quarter mile";
      if (mi < 0.625) return "half a mile";
      if (mi < 0.875) return "three quarters of a mile";
      if (mi < 1.25) return "1 mile";
      if (mi < 10) { const h = Math.round(mi * 2) / 2; return (h % 1 ? h.toFixed(1) : String(h)) + " miles"; }
      return Math.round(mi) + " miles";
    }
    if (m < 950) { const r = m < 300 ? 50 : 100; return Math.max(r, Math.round(m / r) * r) + " meters"; }
    const km = m / 1000;
    if (km < 1.25) return "1 kilometer";
    if (km < 10) { const h = Math.round(km * 2) / 2; return (h % 1 ? h.toFixed(1) : String(h)) + " kilometers"; }
    return Math.round(km) + " kilometers";
  }

  // ---------------------------------------------------------------- road names said the way people say them
  // OSM names are spelled out already ("Main Street"); refs and the odd short form are not.
  const SUFFIX = { St: "Street", Ave: "Avenue", Av: "Avenue", Rd: "Road", Blvd: "Boulevard", Dr: "Drive", Ln: "Lane", Ct: "Court",
    Pl: "Place", Hwy: "Highway", Pkwy: "Parkway", Fwy: "Freeway", Expy: "Expressway", Cir: "Circle", Ter: "Terrace", Trl: "Trail" };
  const DIRS = { N: "North", S: "South", E: "East", W: "West", NE: "Northeast", NW: "Northwest", SE: "Southeast", SW: "Southwest" };
  const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  // Route numbers are said in pairs: 101 "one oh one", 116 "one sixteen", 880 "eight eighty", 5 and 80 as they are.
  const TEENS = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const two = (n) => (n < 10 ? ONES[n] : n < 20 ? TEENS[n - 10] : TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : ""));
  function routeNum(n) {
    if (n.length < 3) return two(+n);
    const d = ONES[+n[0]], rest = n.slice(1);
    return d + " " + (rest === "00" ? "hundred" : rest[0] === "0" ? "oh " + ONES[+rest[1]] : two(+rest));
  }
  function roadSpeech(t) {
    return String(t || "")
      .replace(/\bI-(\d+)(?: (N|S|E|W)\b)?/g, (_, n, d) => "Interstate " + routeNum(n) + (d ? " " + DIRS[d] : ""))
      .replace(/\b(US|SR|CA|Hwy|Highway|Route) ?-?(\d{1,3})\b(?: (N|S|E|W)\b)?/g, (_, k, n, d) => (k === "US" ? "U S " : k === "SR" ? "State Route " : k === "CA" ? "California " : k === "Hwy" ? "Highway " : k + " ") + routeNum(n) + (d ? " " + DIRS[d] : ""))
      .replace(/\b([A-Z][a-z]+) (St|Ave|Av|Rd|Blvd|Dr|Ln|Ct|Pl|Hwy|Pkwy|Fwy|Expy|Cir|Ter|Trl)\.?(?=$|[\s,;)]| (?:N|S|E|W|NE|NW|SE|SW)\b)/g, (_, a, s) => a + " " + SUFFIX[s])
      .replace(/(Street|Avenue|Road|Boulevard|Drive|Lane|Way|Court|Place|Highway|Parkway) (NE|NW|SE|SW|N|S|E|W)\b/g, (_, a, d) => a + " " + DIRS[d]);
  }

  // The step's text as an instruction to speak (shell/maps.mjs stepText writes it for the screen).
  function phrase(s) {
    if (!s) return "";
    if (s.type === "arrive") return s.modifier === "left" ? "your destination is on the left" : s.modifier === "right" ? "your destination is on the right" : "your destination is ahead";
    return roadSpeech(s.text);
  }
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const low = (t) => (/^(I|U S|Interstate|California|Highway|State Route)\b/.test(t) ? t : t.charAt(0).toLowerCase() + t.slice(1));
  const short = (name) => String(name || "").split(",")[0].trim().slice(0, 80);

  // ---------------------------------------------------------------- when to speak
  // Distances in metres for each prompt, from the travel mode and the speed on this stretch (the route's own
  // estimate: the step's distance over its duration, so it needs no GPS speed).
  function limits(mode, speed, imperial) {
    if (mode === "walking") return { far: 400, near: 50, now: 15, chain: 30, cont: 600 };
    if (mode === "cycling") return { far: 600, near: 120, now: 25, chain: 60, cont: 1500 };
    const v = speed > 0 ? speed : 13;
    return {
      far: v >= 22 ? (imperial ? 1609 : 1500) : 800,
      near: Math.min(400, Math.max(120, v * 12)),
      now: Math.min(90, Math.max(25, v * 3.5)),
      chain: Math.min(250, Math.max(80, v * 8)),
      cont: v >= 22 ? 5000 : 3000,
    };
  }

  // new Planner({mode, imperial, destName}); start(steps, toNext) -> text; update({steps, ni, toNext, arrived}) -> text|null;
  // rerouted(steps, toNext) -> text. ni is the index of the next maneuver step (app.js navUpdate), toNext the metres to it.
  function Planner(o) {
    this.mode = o.mode || "driving";
    this.imperial = !!o.imperial;
    this.destName = short(o.destName);
    this.key = null;        // the step the stages below belong to
    this.done = {};         // far, near, now: already said (or passed) for this step
    this.arrivedSaid = false;
  }
  Planner.prototype.lim = function (steps, ni) {
    const prev = steps[ni - 1];
    const speed = prev && prev.duration > 0 ? prev.distance / prev.duration : 0;
    return limits(this.mode, speed, this.imperial);
  };
  // "then ..." when the maneuver after this one comes close behind it.
  Planner.prototype.then = function (steps, ni, L) {
    const s = steps[ni], n = steps[ni + 1];
    if (!s || !n || s.type === "arrive" || !(s.distance <= L.chain)) return "";
    return ", then " + low(phrase(n));
  };
  // Mark every stage at or beyond d as passed; return the closest stage crossed now (or null).
  Planner.prototype.cross = function (d, L) {
    let hit = null;
    for (const k of ["far", "near", "now"]) if (d <= L[k] && !this.done[k]) { this.done[k] = true; hit = k; }
    return hit;
  };
  Planner.prototype.enter = function (steps, ni, toNext, L) {
    this.steps = steps; this.key = ni; this.done = {};
    // A stage that is already about here when the step starts is not said separately.
    for (const k of ["far", "near"]) if (L[k] >= toNext - 30) this.done[k] = true;
    if (steps[ni] && steps[ni].type === "arrive") this.done.now = true;   // arrival has its own prompt
    if (!(L.far < toNext - 30) || L.far <= L.near * 1.6) this.done.far = true;
  };
  Planner.prototype.say = function (stage, steps, ni, toNext, L) {
    const s = steps[ni];
    if (stage === "now") return cap(phrase(s)) + this.then(steps, ni, L) + ".";
    return "In " + distWords(toNext, this.imperial) + ", " + low(phrase(s)) + (stage === "near" ? this.then(steps, ni, L) : "") + ".";
  };
  Planner.prototype.start = function (steps, toNext) {
    const ni = Math.min(1, steps.length - 1), L = this.lim(steps, ni);
    this.enter(steps, ni, toNext, L);
    let t = cap(phrase(steps[0]));
    if (ni > 0 && toNext <= L.near && steps[ni].type !== "arrive") { t += ", then " + low(phrase(steps[ni])); this.done.far = this.done.near = true; }
    if (ni > 0 && toNext <= L.now) this.done.now = true;
    return t + ".";
  };
  Planner.prototype.rerouted = function (steps, toNext) {
    const ni = Math.min(1, steps.length - 1), L = this.lim(steps, ni);
    this.enter(steps, ni, toNext, L);
    this.done.far = true;
    const stage = this.cross(toNext, L);
    if (stage) return "New route. " + this.say(stage, steps, ni, toNext, L);
    return "New route. In " + distWords(toNext, this.imperial) + ", " + low(phrase(steps[ni])) + ".";
  };
  Planner.prototype.update = function (o) {
    const steps = o.steps, ni = o.ni, toNext = o.toNext;
    if (o.arrived) {
      if (this.arrivedSaid) return null;
      this.arrivedSaid = true;
      return this.destName ? "You have arrived at " + this.destName + "." : "You have arrived.";
    }
    if (!steps || !steps[ni]) return null;
    const L = this.lim(steps, ni);
    if (steps !== this.steps || ni !== this.key) {
      const fresh = this.steps === steps && this.key != null && ni > this.key;
      this.enter(steps, ni, toNext, L);
      // Just made a turn onto a long stretch: say how long it goes on.
      if (fresh && toNext > L.cont) {
        const road = steps[ni - 1] && steps[ni - 1].road;
        return "Continue" + (road ? " on " + roadSpeech(road) : "") + " for " + distWords(toNext, this.imperial) + ".";
      }
    }
    const stage = this.cross(toNext, L);
    return stage ? this.say(stage, steps, ni, toNext, L) : null;
  };

  const api = { distWords, roadSpeech, phrase, limits, Planner };
  if (typeof module === "object" && module.exports) module.exports = api;
  root.MapsVoice = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
