// Settings > Agents (#259: the page and app are "Agents"; the name below is the voice assistant's) (name default "Agent" since 2026-11-18, "Computer" before; #122, owner 11/08): the voice part of the Agents page, folded in from the old
// Settings > Assistant page. Three sections on the Agents settings page (settings.js makes it, id "agents"):
//   Assistant name - what the voice assistant is called and calls itself; it is also the wake phrase ("Hey <name>", "OK <name>"). A text field
//            with a live preview, plain checks while typing, media's wake-check (can the spotter build it, and a
//            warning for names that may wake the phone by mistake or be missed), a "Say it to test" listen, and Save.
//            The welcome's Name step (welcome.js) uses the same checks (nameProblem, wake-check). The name is ui's single source of truth (GET/POST /api/name, window.phoneName,
//            the "phone-name" event); this page only edits it. A name without measured wake tuning (anything but
//            Computer and Agent, wake-check's "tuned") gets a note that its wake word is untested (#259).
//   Voice  - wake word on or off and when, listening now.
//   Wake phrases (#263) - the owner's own phrases, up to 4, in place of the name's "Hey <name>" / "OK <name>": each with
//            Test it (one listen, heard or not and how strongly: the strictest threshold the try passes), Tune (boost
//            and threshold from 3 or more tries and near misses said by the phone's voices) and Remove; an Add box with
//            the server's checks and false-alarm warnings (POST /api/assistant/wake-check {phrase}). Saved with POST
//            /api/assistant/config {wakePhrases}; "Use the name's phrases" sends null.
//   Spoken replies - the voice and its speed, Hear it, Ask something.
// Which agent answers by voice follows the Agents page's Provider/Model/Effort row ("one brain", #122). An older pinned
// voice agent stays visible with a way back to the same row, so nothing is hidden.
// Calls: /api/assistant (config, voices), /api/assistant/wake-check, /api/assistant/wake-test (media), /api/name (ui).
// The page id "assistant" still opens this (open("assistant") from Privacy and older links): settings.js aliases it.
import { choiceRow } from "./choice.js";

export const DEFAULT_NAME = "Agent";

const CSS = `
.an-box { display: flex; flex-direction: column; gap: calc(6px * var(--u)); }
.an-box .st-input { width: 100%; flex: none; font-size: calc(17px * var(--t)); padding: 0 calc(12px * var(--u)); }
.an-prev { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; min-height: 1.4em; }
.an-err { font-size: calc(13px * var(--t)); color: var(--danger); line-height: 1.4; }
.an-err:empty { display: none; }
.an-status { font-size: calc(13px * var(--t)); color: var(--text); line-height: 1.4; }
.an-status:empty { display: none; }
.an-warn { font-size: calc(13px * var(--t)); color: var(--text); line-height: 1.4; }
.an-warn:empty { display: none; }
.an-about { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; }
.wp-item { display: flex; flex-direction: column; gap: calc(6px * var(--u)); }
.wp-item + .wp-item, .wp-item + .an-box { border-top: 1px solid var(--line, rgba(127,127,127,.18)); }
.wp-item .st-testrow, .wp-add .st-testrow { flex-wrap: wrap; }
`;

// The same checks the server makes (ui's shell/name.mjs checkName): 1 to 3 words of letters in any script, 2 to 16 each,
// a vowel in each Latin word, 24 in all, ' and - only inside a word. The server's error text wins when it answers.
// Returns "" when fine, else a plain sentence.
export function nameProblem(raw) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  if (!s) return "Type a name";
  const words = s.split(" ");
  if (words.length > 3) return "Up to three words";
  if (s.length > 24) return "Up to 24 letters";
  for (const w of words) {
    if (!/^\p{L}+(?:['-]\p{L}+)?$/u.test(w)) return "Letters only (no numbers or symbols)";
    if (w.replace(/['-]/g, "").length < 2) return "Each word needs two letters or more";
    if (w.length > 16) return "Words up to 16 letters";
    if (/^[a-z'-]+$/i.test(w) && !/[aeiouy]/i.test(w)) return "\u201c" + w + "\u201d needs a vowel so it can be said";
  }
  if (/^(hey|hi|ok|okay|stop|yes|no|cancel|help|undo)$/i.test(s)) return "Pick a name, not a command word";
  if (/^(phone|home|back|settings|search)$/i.test(s)) return "\u201c" + s + "\u201d is a word the phone already listens for";
  return "";
}
export const tidyName = (raw) => String(raw || "").trim().replace(/\s+/g, " ").replace(/(^|\s)(\p{Ll})/gu, (m, a, c) => a + c.toUpperCase());

export function assistantPage(h) {
  const { group, cards, row, btn, note, el, api, toast, haptic, agentsBody, toggle } = h;
  const post = (path, body) => api(path, body || {});
  if (!document.getElementById("an-css")) { const st = el("style"); st.id = "an-css"; st.textContent = CSS; document.head.append(st); }
  const MODE = { off: "Off", auto: "Screen on or charging", charging: "While charging", screen: "While the screen is on", always: "Always" };
  const MODE_SUB = {
    off: "Nothing listens. Use the power key or the button below.",
    auto: "Listens while the screen is on or the charger is in. Nothing runs with the screen off on battery.",
    charging: "Listens only on the charger, so it costs no battery.",
    screen: "Listens while the screen is on.",
    always: "Listens while the phone is awake, screen on or off. Costs battery.",
  };
  const nameNow = () => (typeof window.phoneName === "string" && window.phoneName) || DEFAULT_NAME;
  const phrases = (n) => "\u201cHey " + n + "\u201d or \u201cOK " + n + "\u201d";

  // Up to four short options: a segmented control, as settings.js segmented() draws it.
  function segmented(items, cur, fn) {
    const seg = el("div", "seg");
    for (const [id, label] of items) {
      const b = el("button", String(id) === String(cur) ? "on" : "", label);
      b.onclick = () => { haptic("tick"); seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); fn(id); };
      seg.append(b);
    }
    return seg;
  }
  const pick = (label, items, cur, onPick, sub, title) => choiceRow({ label, sub, items, cur, onPick, title, haptic });

  async function load() {
    renderName();
    renderPill();
    let a;
    try { a = await api("/api/assistant"); } catch (e) { a = null; }
    if (!a || !a.ok) { note(cards.agentsVoice, "Voice not installed (port/assistant/build.sh)"); return; }
    render(a);
  }

  async function renderPill() {
    const card = cards.agentsPill;
    if (!card || !toggle) return;
    let s = null;
    try { s = await api("/api/runs/settings"); } catch { s = null; }
    card.textContent = "";
    const on = !!(s && s.pillRemember === true);
    card.append(row("Remember where I put it",
      toggle(on, (v) => post("/api/runs/settings", { pillRemember: v }), "Could not save"),
      "Keep the session pill where you last dragged or tucked it"));
  }

  async function set(body) {
    let a;
    try { a = await post("/api/assistant/config", body); } catch (e) { a = null; }
    if (!a || !a.ok) { toast("Could not save"); return; }
    render(a);
  }

  // ---- Name ----
  const nm = { input: null, preview: null, problem: null, test: null, save: null, status: null, checkGen: 0, timer: 0, ok: false };
  function renderName() {
    const card = cards.agentsName;
    if (nm.input) { if (document.activeElement !== nm.input) nm.input.value = nameNow(); updateName(); return; }
    card.textContent = "";
    const box = el("div", "st-pad an-box");
    const input = el("input", "st-input an-in");
    input.type = "text";
    input.id = "an-name";
    input.maxLength = 24;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("autocapitalize", "words");
    input.value = nameNow();
    input.setAttribute("aria-label", "Assistant name");
    const preview = el("div", "an-prev");
    const problem = el("div", "an-err");
    problem.setAttribute("role", "status");
    const warn = el("div", "an-warn");
    const about = el("div", "an-about", "Your voice assistant answers to this name and uses it when it talks to you. Say \u201cHey\u201d and the name to wake it.");
    const tune = el("div", "an-about an-tune");
    const btns = el("div", "st-testrow");
    const test = btn("Say it to test", "", sayTest);
    const save = btn("Save", "", saveName);
    btns.append(test, save);
    const status = el("div", "an-status");
    status.setAttribute("aria-live", "polite");
    box.append(about, input, preview, problem, warn, tune, btns, status);
    card.append(box);
    const reset = btn("Use \u201c" + DEFAULT_NAME + "\u201d", "link", () => { input.value = DEFAULT_NAME; updateName(); saveName(); });
    nm.resetRow = row("Default name", reset, "Hey " + DEFAULT_NAME + " and OK " + DEFAULT_NAME + " wake the phone");
    card.append(nm.resetRow);
    Object.assign(nm, { input, preview, problem, warn, tune, test, save, status });
    input.addEventListener("input", updateName);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveName(); } });
    updateName();
  }
  function updateName() {
    const n = tidyName(nm.input.value);
    const bad = nameProblem(n);
    const cur = nameNow();
    const own = lastA && lastA.config && lastA.config.wakePhrases;      // #263: the wake phrases are the owner's own
    nm.preview.textContent = bad ? "" : own ? "Your wake phrases are set under Wake phrases, below." : "Say " + phrases(n) + ".";
    nm.problem.textContent = bad;
    nm.warn.textContent = "";
    nm.tune.textContent = "";
    nm.ok = !bad;
    nm.save.disabled = !!bad || n === cur;
    nm.test.disabled = !!bad;
    nm.resetRow.hidden = cur === DEFAULT_NAME && n === DEFAULT_NAME;
    nm.status.textContent = "";
    // media's check: can the spotter make a keyword from it (every sound known, two syllables or more)
    clearTimeout(nm.timer);
    if (bad) return;
    const gen = ++nm.checkGen;
    nm.timer = setTimeout(async () => {
      let r = null;
      try { r = await api("/api/assistant/wake-check?name=" + encodeURIComponent(n)); } catch { r = null; }
      if (gen !== nm.checkGen || !r || !r.ok) return;          // no answer: the plain checks stand
      if (r.usable === false) { nm.problem.textContent = r.reason || "The wake word can't be made from this name"; nm.preview.textContent = ""; nm.ok = false; nm.save.disabled = true; nm.test.disabled = true; return; }
      if (lastA && lastA.config && lastA.config.wakePhrases) return;    // the name is not the wake word now (#263)
      nm.warn.textContent = r.warn || "";
      // the wake word is spelled from the name on the phone; only Computer and Agent were tuned on recordings (#37, #259)
      nm.tune.textContent = r.tuned === false ? "The wake word \u201cHey " + n + "\u201d is built from the name on the phone and has not been tuned on recordings like \u201cHey Computer\u201d. It may miss you or wake by mistake more often." : "";
      if (r.bare) nm.preview.textContent = "Say " + phrases(n) + ", or just \u201c" + n + "\u201d.";
    }, 400);
  }
  async function sayTest() {
    const n = tidyName(nm.input.value);
    if (nameProblem(n)) return;
    nm.test.disabled = true;
    nm.status.textContent = "Say \u201cHey " + n + "\u201d now\u2026";
    let r = null;
    try { r = await post("/api/assistant/wake-test", { name: n, seconds: 6 }); } catch { r = null; }
    nm.test.disabled = !nm.ok;
    if (!r || !r.ok) { nm.status.textContent = "The test could not listen. Is the wake word installed?"; return; }
    if (r.heard) { haptic("success"); nm.status.textContent = "Heard it" + (r.phrase ? ": \u201c" + r.phrase + "\u201d" : "") + "."; }
    else nm.status.textContent = "Didn't catch it. Try again a little louder, or pick a name with more syllables.";
  }
  async function saveName() {
    const n = tidyName(nm.input.value);
    if (nameProblem(n) || !nm.ok) return;
    nm.save.disabled = true;
    let r = null;
    try { r = await post("/api/name", { name: n }); } catch { r = null; }
    if (!r || !r.ok) { nm.problem.textContent = (r && r.error) || "Could not save the name"; nm.save.disabled = false; return; }
    haptic("success");
    // the server's broadcast reaches theme/name.js (window.phoneName, the "phone-name" event), which redraws every
    // screen that shows the name, this one included
    toast("Now called " + (r.name || n));
    nm.input.value = r.name || n;
    nm.save.disabled = true;
  }

  // Which agent answers by voice: the Agents row, unless an older setting pinned one (then say so and offer the way back).
  function renderAgent(a) {
    const card = cards.agentsVoicePin;
    const c = a.config;
    card.textContent = "";
    card.parentNode.hidden = !c.agent;
    if (!c.agent) return;
    const back = btn("Use the Agents row", "link", () => set({ agent: null, model: null }));
    card.append(row("Voice answers from " + c.agent + (c.model ? " (" + String(c.model).split("/").pop() + ")" : ""), back,
      "Set before typing and voice shared one Provider and Model; the Agents row decides for both once you switch back"));
  }

  let lastA = null;
  function render(a) {
    lastA = a;
    renderAgent(a);
    renderPhrases(a);
    const c = a.config;
    const n = nameNow();
    const card = cards.agentsVoice;
    card.textContent = "";
    card.append(pick("Wake word", a.wakeModes.map((m) => [m, MODE[m], MODE_SUB[m]]), c.wake, (m) => set({ wake: m }), MODE_SUB[c.wake]));
    const said = c.wakePhrases ? (a.wakeWords || []).map((w) => "\u201c" + w + "\u201d").join(", ") : phrases(n);
    const ph = row("Wake phrase", null, c.wake === "off" ? "Off: hold the power key to talk" : said);
    ph.classList.toggle("disabled", c.wake === "off");
    card.append(ph);
    // board #139 item 4: true since the audio of the last request is no longer kept and the journal has no words, unless
    // the assistant's debug log is on (POST /api/assistant/config {debugLog})
    // #179: swipe up and in from a bottom corner opens the assistant listening, on top of apps and on home (phone-shell.py
    // CornerZone reads cornerSwipe from the assistant's config.json). Off by default.
    if (toggle) card.append(row("Swipe from a corner", toggle(c.cornerSwipe === true, (on) => post("/api/assistant/config", { cornerSwipe: on }), "Could not save"),
      "Swipe up and in from a bottom corner to talk to " + n));
    if (a.wake && a.wake.listening) card.append(row("Listening now", "On", c.debugLog
      ? "Debug log on: what you say is written to the system log"
      : "Audio stays on the phone and is not kept after your request"));
    // board #141 item 6: a listener that stopped is started again after 5, 15, then every 60 s
    else if (a.wake && a.wake.retry && c.wake !== "off") {
      const r = a.wake.retry, secs = Math.max(1, Math.round(r.inMs / 1000));
      card.append(row("Listening now", "Restarting", r.fails >= 3
        ? `The wake word listener keeps stopping. Trying again every minute; hold the power key to talk meanwhile`
        : `The wake word listener stopped. Trying again in ${secs} s`));
    }

    const v = cards.agentsSpeech;
    v.textContent = "";
    // Natural voices (Pocket TTS, Supertonic) first; the older, lighter voices below them, each marked in the sheet.
    const isNatural = (x) => x.engine === "Pocket TTS" || x.engine === "Supertonic";
    const voices = [...a.voices.filter(isNatural), ...a.voices.filter((x) => !isNatural(x))];
    v.append(pick("Voice", voices.map((x) => [x.id, x.name, isNatural(x) ? "Natural" : "Classic, lighter"]), c.voice, (id) => set({ voice: id }).then(() => test())));
    const cur = a.voices.find((x) => x.id === c.voice);
    if (cur && cur.engine === "Pocket TTS") {
      v.append(row("Speed", "Natural pace", "Natural voices keep the pace of the voice they were made from"));
    } else {
      const sp = el("div", "st-pad");
      const head = el("div", "st-pad-head");
      head.append(el("span", "", "Speed"), el("span", "mono-v", c.speed.toFixed(2) + "x"));
      sp.append(head, segmented([[0.9, "Slower"], [1, "Normal"], [1.15, "Faster"]], c.speed, (s) => set({ speed: s })));
      v.append(sp);
    }
    const tp = el("div", "st-pad");
    tp.append(el("div", "st-testrow"));
    tp.firstChild.append(btn("Hear it", "", test), btn("Ask something", "", () => post("/api/assistant/start", { trigger: "settings" })));
    v.append(tp);
  }

  // ---- Wake phrases (#263) ----
  const wp = { status: new Map(), adding: "", addCheck: null, busy: null };
  const quote = (t) => "\u201c" + t + "\u201d";
  async function savePhrases(list) {
    let r = null;
    try { r = await post("/api/assistant/config", { wakePhrases: list }); } catch { r = null; }
    if (!r || !r.ok) { toast((r && r.error) || "Could not save"); return null; }
    render(r);
    return r;
  }
  function tunedText(p) {
    const t = p.tuned;
    if (!t) return "Not tuned. Test it 3 times, then Tune.";
    return "Tuned: heard " + t.hits + " of " + t.tries + " tries" + (t.near ? ", woke on " + t.fired + " of " + t.near + " near misses" : "") + ".";
  }
  async function testPhrase(text, extra) {
    if (wp.busy) return;
    wp.busy = text;
    wp.status.set(text, "Say " + quote(text) + " now\u2026");
    renderPhrases(lastA);
    let r = null;
    try { r = await post("/api/assistant/wake-test", { phrase: text, seconds: 5, ...(extra || {}) }); } catch { r = null; }
    wp.busy = null;
    let msg;
    if (!r || !r.ok) msg = (r && r.error) || "The test could not listen.";
    else if (r.heard) {
      haptic("success");
      const s = r.strength;
      msg = "Heard it" + (s && s.label !== "missed" ? ", " + s.label + (s.label === "weak" ? ": it only just passed, so Tune will help" : "") : "") + ".";
    } else if (r.spoke) msg = r.strength && r.strength.thr != null
      ? "Didn't wake on that one, but it came close. Tune can loosen the setting to catch it."
      : "Didn't wake on that one. It still counts as a try for Tune.";
    else msg = "Didn't hear anything. Try closer to the phone.";
    if (r && r.ok) msg += " Tries so far: " + r.tries + (r.tries >= 3 ? "." : " (Tune needs 3).");
    wp.status.set(text, msg);
    wp.tries = wp.tries || new Map();
    if (r && r.ok) wp.tries.set(text.toLowerCase(), r.tries);
    renderPhrases(lastA);
  }
  async function tunePhrase(text) {
    if (wp.busy) return;
    wp.busy = text;
    wp.status.set(text, "Tuning. This takes about half a minute\u2026");
    renderPhrases(lastA);
    let r = null;
    try { r = await post("/api/assistant/wake-tune", { phrase: text }); } catch { r = null; }
    wp.busy = null;
    if (!r || !r.ok) wp.status.set(text, (r && r.error) || "Could not tune.");
    else {
      haptic("success");
      wp.status.set(text, "Tuned. " + (r.warn || "It heard all your tries and none of the near misses."));
      await load();
      return;
    }
    renderPhrases(lastA);
  }
  function phraseItem(text, sub, own, list) {
    const box = el("div", "st-pad wp-item");
    const head = row(text, null, sub);
    box.append(head);
    if (own) {
      const busy = wp.busy === text;
      const tries = (wp.tries && wp.tries.get(text.toLowerCase())) || 0;
      const b = el("div", "st-testrow");
      const t = btn("Test it", "", () => testPhrase(text)); t.disabled = !!wp.busy;
      const u = btn("Tune", "", () => tunePhrase(text)); u.disabled = !!wp.busy || tries < 3;
      const x = btn("Remove", "link", () => savePhrases(list.filter((p) => p.text !== text).map((p) => ({ text: p.text, boost: p.boost, thr: p.thr, tuned: p.tuned })))); x.disabled = busy;
      b.append(t, u, x);
      box.append(b);
    }
    const st = el("div", "an-status", wp.status.get(text) || "");
    st.setAttribute("aria-live", "polite");
    box.append(st);
    return box;
  }
  function renderPhrases(a) {
    const card = cards.agentsPhrases;
    if (!card || !a) return;
    const focused = document.activeElement && document.activeElement.id === "wp-in";
    if (focused) return;                       // never redraw under the owner's typing
    card.textContent = "";
    const list = a.config.wakePhrases;
    const n = nameNow();
    if (!list) {
      card.append(el("div", "st-pad an-about", "Now: " + phrases(n) + ", from the assistant's name. Add your own phrase to use it instead, or as well."));
    } else {
      for (const p of list) card.append(phraseItem(p.text, tunedText(p), true, list));
    }
    // the Add box
    if (!list || list.length < 4) {
      const box = el("div", "st-pad an-box wp-add");
      const input = el("input", "st-input an-in");
      input.id = "wp-in"; input.type = "text"; input.maxLength = 32; input.autocomplete = "off"; input.spellcheck = false;
      input.setAttribute("autocapitalize", "words");
      input.setAttribute("aria-label", "New wake phrase");
      input.placeholder = "A new phrase, like Hey Juniper";
      input.value = wp.adding;
      const problem = el("div", "an-err"); problem.setAttribute("role", "status");
      const warn = el("div", "an-warn");
      const b = el("div", "st-testrow");
      const test = btn("Test it", "", () => { const t = wp.addCheck && wp.addCheck.text; if (t) testPhrase(t); });
      const add = btn("Add", "", async () => {
        const c = wp.addCheck;
        if (!c || !c.usable) return;
        const cur = list ? list.map((p) => ({ text: p.text, boost: p.boost, thr: p.thr, tuned: p.tuned }))
          : [{ text: "Hey " + n }, { text: "OK " + n }];      // the name's phrases stay unless the owner removes them
        let r = await savePhrases([...cur, { text: c.text }].slice(-4));
        if (!r && !list) r = await savePhrases([{ text: c.text }]);   // a name the phrase checks refuse: the new phrase alone
        if (r) { wp.adding = ""; wp.addCheck = null; toast("Added " + quote(c.text)); renderPhrases(r); }
      });
      test.disabled = add.disabled = true;
      b.append(test, add);
      const st = el("div", "an-status", (wp.addCheck && wp.status.get(wp.addCheck.text)) || "");
      box.append(input, problem, warn, b, st);
      card.append(box);
      let timer = 0, gen = 0;
      const check = () => {
        wp.adding = input.value;
        clearTimeout(timer);
        problem.textContent = warn.textContent = "";
        test.disabled = add.disabled = true;
        if (!input.value.trim()) { wp.addCheck = null; return; }
        const g = ++gen;
        timer = setTimeout(async () => {
          let r = null;
          try { r = await post("/api/assistant/wake-check", { phrase: input.value }); } catch { r = null; }
          if (g !== gen || !r || !r.ok) return;
          wp.addCheck = r.usable ? { ...r, usable: true } : null;
          if (!r.usable) { problem.textContent = r.reason || "It can't be a wake phrase"; return; }
          warn.textContent = r.warn || "";
          test.disabled = !!wp.busy;
          add.disabled = !!(list && list.some((p) => p.text.toLowerCase() === r.text.toLowerCase()));
        }, 350);
      };
      input.addEventListener("input", check);
      if (wp.adding) check();
    }
    if (list) card.append(row("Use the name's phrases", btn("Use", "link", () => savePhrases(null)), phrases(n) + " instead of these"));
  }

  function test() { post("/api/assistant/say", { text: "Hi, I'm " + nameNow() + ". Hold the power key, or say my name, and ask me anything." }); }

  // The sections, on the Agents settings page: Name above the agents' sign-in cards, the rest below them.
  const nameCard = group("agentsName", "Assistant name", agentsBody);
  const firstGroup = agentsBody.querySelector(".st-group");
  if (firstGroup && firstGroup !== nameCard.parentNode) agentsBody.insertBefore(nameCard.parentNode, firstGroup);
  group("agentsVoice", "Voice", agentsBody);
  group("agentsPhrases", "Wake phrases", agentsBody);
  group("agentsVoicePin", "", agentsBody).parentNode.hidden = true;
  group("agentsSpeech", "Spoken replies", agentsBody);
  group("agentsPill", "Session pill", agentsBody);
  // What went to the cloud model (settings-ai.js, #43); its switches live in About > AI features.
  if (h.navRow) {
    const r = h.navRow("Data ledger", null, "ailedger");
    const g = r.querySelector(".grow");
    if (g) g.append(el("span", "dim", "What went to a cloud model, when and why"));
    group("agentsData", "Your data", agentsBody).append(r);
  }
  // the name changed somewhere else (the Agents page's menu, another screen): show it
  window.addEventListener("phone-name", () => { if (nm.input) { renderName(); load(); } });
  return { load, renderName };
}
