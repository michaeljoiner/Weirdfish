// Ask from search (docs/ASK.md): the agent half of the push-up search sheet (search.js). Typing keeps search.js's
// local results; this adds, around them:
//   - an action row on top when the text is a device command (GET /api/ask/parse, the voice assistant's own parser:
//     "turn on wifi", "timer 5 min", "open camera"); Go or a tap runs it and the sheet says what happened in one line
//   - a quick answer card for the time, date, battery and weather (run as soon as the typing pauses, no side effects)
//   - an Ask row: on top when the text reads like a question or a request, else just above "Search the web"
//   - the conversation: each question with its answer streaming in, the live step, a compact transcript for tasks,
//     Stop, Copy and Open in Agents; follow-ups keep the context (shell/ask.mjs holds the conversation)
//   - a mic in the field (voice typing through /api/dictation, client "search"): a spoken question is sent when it ends
// When the brain starts driving the screen (phone use) the sheet steps aside (closes); the agentd pill shows the run
// and its Stop, and the answer comes back as a notification and in the sheet when it opens again.
// Events come through app.js's one stream as window "phone-event" (types ask, assistant-task, dictation).
// Nothing runs while the sheet is closed and nothing was asked: no timers, no requests.
//   createAsk({el, api, haptic, input, list, close, render, isOpen, openThread, host}) ->
//     {rows(raw), conv(typing), enter(raw) -> bool, onInput(raw), onOpen(), onClose(), mic, busy()}

const CSS = `
#search .sr-mic { flex: none; width: calc(32px * var(--u)); height: calc(32px * var(--u)); border-radius: 50%; display: grid; place-items: center; color: var(--text-dim); position: relative; }
#search .sr-mic::before { content: ""; position: absolute; inset: calc(50% - 22px); }       /* a 44 px hit box */
#search .sr-mic[hidden] { display: none; }
#search .sr-mic svg { width: calc(18px * var(--u)); height: calc(18px * var(--u)); }
#search .sr-mic.on { background: var(--accent); color: var(--accent-text); }
#search .sr-row.sr-ask .sr-ic, #search .sr-row.sr-do .sr-ic { background: color-mix(in srgb, var(--accent) 18%, var(--surface-2)); color: var(--accent); }
#search .sr-row.sr-ask b { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
#search .sr-row .sr-go { flex: none; font-size: calc(12px * var(--t)); color: var(--text-dim-2); padding: 0 calc(4px * var(--u)); }
#search .sr-conv { display: flex; flex-direction: column; gap: calc(8px * var(--u)); padding-top: calc(6px * var(--u)); }
#search .sr-turn { display: flex; flex-direction: column; gap: calc(6px * var(--u)); padding: calc(12px * var(--u)) calc(12px * var(--u)) calc(8px * var(--u));
  border-radius: var(--radius-md); background: var(--surface-2); min-width: 0; }
#search .sr-turn.run { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent); }
#search .sr-q { font-size: calc(13px * var(--t)); color: var(--text-dim); overflow-wrap: anywhere; }
#search .sr-a { font-size: calc(15px * var(--t)); line-height: 1.42; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; }
#search .sr-a:empty { display: none; }
#search .sr-turn.small .sr-a { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
#search .sr-st { display: flex; align-items: center; gap: calc(8px * var(--u)); font-size: calc(13px * var(--t)); color: var(--text-dim-2); min-width: 0; }
#search .sr-st span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#search .sr-st[hidden] { display: none; }
#search .sr-dot { flex: none; width: calc(8px * var(--u)); height: calc(8px * var(--u)); border-radius: 50%; background: var(--accent); }
#search .sr-turn.run .sr-dot { animation: sr-pulse 1.1s ease-in-out infinite; }
html[data-rm="1"] #search .sr-turn.run .sr-dot { animation: none; }
@keyframes sr-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
#search .sr-turn.ok .sr-dot { background: none; color: var(--accent); width: calc(18px * var(--u)); height: calc(18px * var(--u)); }
#search .sr-turn.ok .sr-dot svg { width: 100%; height: 100%; display: block; }
#search .sr-turn.ok .sr-st { color: var(--text); font-size: calc(15px * var(--t)); }
#search .sr-turn.bad .sr-dot { background: var(--danger, #e5484d); }
/* a finished run or task: a check and what it did ("Opened cnn.com"), the live transcript gone */
#search .sr-turn.fin .sr-dot { background: none; color: var(--accent); width: calc(16px * var(--u)); height: calc(16px * var(--u)); }
#search .sr-turn.fin .sr-dot svg { width: 100%; height: 100%; display: block; }
#search .sr-turn.fin .sr-st { color: var(--text-dim); }
#search .sr-turn.stop .sr-dot { background: var(--text-dim-2); }
#search .sr-steps { list-style: none; margin: 0; padding: 0 0 0 calc(16px * var(--u)); display: flex; flex-direction: column; gap: calc(2px * var(--u));
  font-family: var(--font-mono); font-size: calc(12px * var(--t)); color: var(--text-dim-3, var(--text-dim)); min-width: 0; }
/* four lines kept for the transcript while a task runs, so Stop does not move under the finger as steps arrive */
#search .sr-steps.fix { min-height: calc(4 * 1.35 * 12px * var(--t)); line-height: 1.35; }
#search .sr-steps li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#search .sr-steps:empty:not(.fix) { display: none; }
#search .sr-acts { display: flex; gap: calc(8px * var(--u)); flex-wrap: wrap; }
#search .sr-acts:empty { display: none; }
#search .sr-acts button { min-height: 44px; padding: 0 calc(14px * var(--u)); border-radius: var(--radius-pill); background: var(--surface-3, var(--surface)); color: var(--text);
  font-size: calc(13px * var(--t)); font-weight: 500; }
#search .sr-acts button.stop { color: var(--danger, #e5484d); }
#search .sr-acts button:active { opacity: 0.7; }
#search .sr-card { display: flex; align-items: baseline; gap: calc(10px * var(--u)); flex-wrap: wrap; }
#search .sr-card b { font-size: calc(26px * var(--t)); font-weight: 600; font-variant-numeric: tabular-nums; } /* design: ok: hero number */
#search .sr-card span { font-size: calc(13px * var(--t)); color: var(--text-dim); }
`;
const SVG = (d, w = 1.8) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON = {
  ask: SVG('<path d="M12 3.5l1.9 4.6 4.6 1.9-4.6 1.9L12 16.5l-1.9-4.6L5.5 10l4.6-1.9z"/><path d="M18.5 15.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z"/>'),
  mic: SVG('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
  toggle: SVG('<rect x="3" y="7" width="18" height="10" rx="5"/><circle cx="16" cy="12" r="2.6"/>'),
  level: SVG('<circle cx="12" cy="12" r="3.5"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4"/>'),
  timer: SVG('<circle cx="12" cy="13" r="7.5"/><path d="M12 9v4l2.5 2M9.5 3h5"/>'),
  open: SVG('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M10 14l5-5M10.5 9H15v4.5"/>'),
  call: SVG('<path d="M6.5 3.5h3l1.5 4-2 1.5a11 11 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2 2A16 16 0 0 1 4.5 5.5a2 2 0 0 1 2-2z"/>'),
  info: SVG('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>'),
  undo: SVG('<path d="M9 7L4.5 11.5 9 16"/><path d="M5 11.5h9.5a5 5 0 0 1 0 10H12"/>'),
  check: SVG('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 2.2),
};
// Reads like a question or a request (Siri's own row would show): the cue words, a question mark, or a long text.
// This only places the Ask row (top or bottom); the brain decides what the words mean.
const CUE = /^(what|what's|whats|who|who's|whom|whose|when|where|where's|why|how|how's|which|is|are|was|were|do|does|did|can|could|would|will|should|shall|may|might|has|have|tell|explain|describe|define|summari[sz]e|translate|compare|show|find|search|look|make|build|create|write|draft|add|remove|delete|change|set|turn|switch|put|move|send|text|message|email|call|play|pause|resume|skip|open|go|take|install|uninstall|update|fix|help|remind|schedule|book|order|give|list|plan|calculate|use|check|clear|close|start|stop|enable|disable|read|post|reply|download|watch|listen|navigate|directions|i|i'm|im|my|please|hey|ok)\b/i;
export function looksAsk(raw) {
  const t = String(raw || "").trim();
  if (!t) return false;
  const n = t.split(/\s+/).length;
  return /\?$/.test(t) || (n >= 2 && CUE.test(t)) || n >= 5;
}
const INFO = new Set(["time", "date", "battery", "weather"]);
// what the turn is doing right now, not a step it did: the status line shows these, the transcript never keeps them
const LIVE = new Set(["Thinking", "Working", "Going on", "Working on it", "Waiting for the AI service"]);
// light markdown off: the brain is asked for plain text, but a ** or a # still slips through
const plain = (s) => String(s || "").trim().replace(/\*\*([^*]+)\*\*/g, "$1").replace(/^#{1,4}\s+/gm, "").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1");

export function createAsk(d) {
  const { el, api, haptic, input } = d;
  let list = d.list;                 // search.js makes the list after the field: setList()
  const call = (p, b) => Promise.resolve().then(() => api(p, b)).catch(() => null);
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);

  let name = "Agent", nameRead = false;
  const turns = [];                  // {id, q, a, state, status, steps, taskId, thread, error, intent, card, node}
  let lastAt = 0, restored = false, warmed = 0, watching = false;
  const running = () => turns.some((t) => t.state === "thinking" || t.state === "answering" || t.state === "task");

  // ---------- intent parse and quick answers (debounced, dropped when the text moved on) ----------
  let parsed = { q: "", intent: null }, parseT = 0;
  const info = new Map();            // query -> {say, card} for time/date/battery/weather
  function onInput(raw) {
    const q = raw.trim();
    clearTimeout(parseT);
    if (q.length < 3) { parsed = { q, intent: null }; return; }
    if (parsed.q === q) return;
    parseT = setTimeout(async () => {
      const r = await call("/api/ask/parse?q=" + encodeURIComponent(q));
      if (input.value.trim() !== q) return;
      parsed = { q, intent: (r && r.intent) || null };
      if (parsed.intent && INFO.has(parsed.intent.kind) && !info.has(q)) {
        info.set(q, null);
        setTimeout(async () => {
          if (input.value.trim() !== q) { info.delete(q); return; }
          const a = await call("/api/ask", { text: q });
          if (a && a.ok && a.kind === "intent") info.set(q, { say: a.say, card: a.card }); else info.delete(q);
          if (input.value.trim() === q && d.isOpen()) d.render(true);
        }, 200);
      }
      if (d.isOpen()) d.render(true);
    }, 60);
    // the provider connection and a spare session get ready while the owner is still typing a question
    if (looksAsk(q) && Date.now() - warmed > 30000) { warmed = Date.now(); call("/api/ask/warm", {}); }
  }

  function row(cls, icon, title, sub, act, go) {
    const b = el("button", "sr-row " + cls);
    const ic = el("span", "sr-ic");
    ic.innerHTML = icon;
    const t = el("span", "sr-t");
    t.append(el("b", "", title));
    if (sub) t.append(el("span", "", sub));
    b.append(ic, t);
    if (go) b.append(el("span", "sr-go", go));
    b.onclick = () => { haptic("tap"); act(); };
    return b;
  }
  function infoCard(r) {
    const b = el("div", "sr-ans");
    const c = r.card || {};
    if (c.type === "weather" && c.temp != null) { b.append(el("b", "", c.temp + "°  " + (c.words || "").replace(/^./, (x) => x.toUpperCase()))); b.append(el("span", "", [c.place, c.hi != null ? "H " + c.hi + "°  L " + c.lo + "°" : ""].filter(Boolean).join("  ·  "))); }
    else if (c.type === "battery") { b.append(el("b", "", c.pct + "%")); b.append(el("span", "", c.charging ? "Charging" : c.full ? "Full" : "Battery")); }
    else if (c.type === "time") { b.append(el("b", "", c.big)); b.append(el("span", "", c.sub || "")); }
    else { b.append(el("b", "", r.say)); }
    return b;
  }
  // Rows for search.js: top (before the local results) and bottom (above "Search the web").
  function rows(raw) {
    const q = raw.trim();
    const out = { top: [], bottom: [], askTop: false, intent: null };
    if (!q) return out;
    const it = parsed.q === q ? parsed.intent : null;
    if (it && INFO.has(it.kind)) {
      const r = info.get(q);
      if (r) out.top.push(infoCard(r));
    } else if (it) {
      out.intent = it;
      out.top.push(row("sr-do", ICON[it.icon] || ICON.info, it.label, "Do it now", () => submit(q), "Go"));
    }
    const follow = turns.length > 0;
    const askRow = row("sr-ask", ICON.ask, q, (follow ? "Follow-up" : "Ask " + name) + " · answers, actions and tasks", () => submit(q));
    if (answering()) { out.top.unshift(row("sr-ask", ICON.ask, q, "Answer · goes on with the task", () => submit(q), "Go")); out.askTop = true; return out; }
    if (!it && looksAsk(q)) { out.top.push(askRow); out.askTop = true; }
    else out.bottom.push(row("sr-ask", ICON.ask, "Ask " + name + " about “" + q + "”", follow ? "Follow-up" : "Answers, actions and tasks", () => submit(q)));
    return out;
  }
  // Go on the keyboard: an action row or a top Ask row wins over the first local result.
  const answering = () => turns.length > 0 && !!turns[turns.length - 1].asking;
  function enter(raw) {
    const q = raw.trim();
    if (!q) return false;
    if (answering()) { submit(q); return true; }     // the answer to the agent's question, whatever it looks like
    const it = parsed.q === q ? parsed.intent : null;
    if (it && !INFO.has(it.kind)) { submit(q); return true; }
    if (!it && looksAsk(q)) { submit(q); return true; }
    return false;
  }

  // ---------- the conversation ----------
  const conv = el("div", "sr-conv");
  function paint(t) {
    if (!t.node) {
      const n = t.node = el("div", "sr-turn");
      n._q = el("div", "sr-q");
      n._a = el("div", "sr-a");
      n._st = el("div", "sr-st");
      n._dot = el("i", "sr-dot");
      n._stt = el("span");
      n._st.append(n._dot, n._stt);
      n._steps = el("ol", "sr-steps");
      n._acts = el("div", "sr-acts");
      n.append(n._q, n._a, n._st, n._steps, n._acts);
    }
    const n = t.node;
    const run = t.state === "thinking" || t.state === "answering" || t.state === "task";
    n.classList.toggle("run", run);
    n.classList.toggle("ok", t.state === "done" && !!t.intent);
    // a run that drove the screen or a task ends on a clear line (owner, 2026-11-18: "still shows thinking")
    const fin = t.state === "done" && !t.intent && !t.held && !!(t.use || t.taskId || t.summary);
    const quit = fin && /^Stopped/.test(t.summary || "");      // "Stopped waiting for an answer": a plain dot, no check
    n.classList.toggle("fin", fin && !quit);
    n.classList.toggle("stop", t.state === "stopped" || quit);
    n.classList.toggle("bad", t.state === "error");
    n._q.textContent = t.q;
    const body = t.intent ? "" : t.a;      // a device command's answer is the one confirmation line below
    if (n._a._v !== body) { n._a._v = body; n._a.textContent = plain(body); }
    if (t.card && !n._card) { n._card = infoCard({ say: "", card: t.card }); n._card.className = "sr-card"; n.insertBefore(n._card, n._a); }
    const st = t.state === "error" ? (t.error || "That didn't work.") : t.state === "stopped" ? "Stopped" : t.state === "done" ? (t.intent ? t.a : t.held ? "Waiting for your answer" : fin ? (t.summary || "Done") : "")
      : t.state === "task" ? (t.status || "Working on it") : t.state === "answering" ? "" : (t.status || "Thinking");
    n._st.hidden = !st;
    n._dot.innerHTML = t.state === "done" && (t.intent || (fin && !quit)) ? ICON.check : "";
    n._stt.textContent = st;
    // the transcript: the last few steps of a task or a phone-use run, while it runs (the finished line replaces it)
    const steps = (t.taskId || t.use) && (run || t.held) ? t.steps.filter((x) => x !== st && !LIVE.has(x)).slice(-4) : [];   // the live step is the status line
    const key = steps.join("\n");
    n._steps.classList.toggle("fix", !!(t.taskId || t.use) && run);
    if (n._steps._k !== key) { n._steps._k = key; n._steps.textContent = ""; for (const s of steps) n._steps.append(el("li", "", s)); }
    n._acts.textContent = "";
    const btn = (cls, text, fn) => { const b = el("button", cls, text); b.type = "button"; b.onclick = (e) => { e.stopPropagation(); haptic("tap"); fn(); }; n._acts.append(b); };
    // Stop while it runs or while a run waits for the answer (held); a plain question back holds nothing
    if (run || t.held) btn("stop", "Stop", () => { call("/api/ask/stop", { turn: t.id }); t.state = "stopped"; t.asking = t.held = false; paint(t); });
    if (!run && t.a && !t.intent) btn("", "Copy", () => { try { navigator.clipboard.writeText(plain(t.a)); } catch (e) { /* no clipboard */ } });
    if (t.thread && d.openThread) btn("", "Open in Agents", () => { d.close(); d.openThread(t.thread); });
  }
  // The block for search.js: the whole conversation with an empty field, the newest turn only (two lines) while typing.
  function convNode(typing) {
    if (!turns.length) return null;
    conv.textContent = "";
    const show = typing ? turns.slice(-1) : turns;
    for (const t of turns) t.node && t.node.classList.toggle("small", typing);
    for (const t of show) { paint(t); conv.append(t.node); }
    return conv;
  }
  const atEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const toEnd = () => requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });

  async function submit(text) {
    const q = String(text || "").trim();
    if (!q) return;
    haptic("tap");
    if (!watching) { watching = true; call("/api/ask/watch", { on: true }); }
    for (const x of turns) if (x.asking || x.held) { x.asking = x.held = false; if (x.node) paint(x); }
    const t = { id: 0, q, a: "", state: "thinking", status: "Thinking", steps: [], at: Date.now() };
    turns.push(t);
    if (turns.length > 12) turns.shift();
    lastAt = Date.now();
    input.value = "";
    input.placeholder = "Ask a follow-up or search";
    parsed = { q: "", intent: null };
    // the answer gets the room: the keyboard goes (a tap on the field brings it back)
    input.blur();
    d.host({ op: "osk", show: false });
    d.render(false);
    toEnd();
    const r = await call("/api/ask", { text: q });
    if (!r || !r.ok) { t.state = "error"; t.error = (r && (r.say || r.error)) || "Could not reach the phone's server."; paint(t); haptic("error"); return; }
    if (r.kind === "intent") {
      t.intent = r.intent; t.a = r.say || "Done."; t.card = r.card || null; t.state = "done";
      paint(t);
      haptic("tick");
      // opening an app or placing a call leaves the sheet: the app is what the owner wanted to see
      if (r.intent === "open" || r.intent === "websearch" || r.intent === "call") setTimeout(() => d.close(), 350);
      return;
    }
    t.id = r.turn;
    paint(t);
  }

  function byId(id) { return turns.find((t) => t.id === id); }
  window.addEventListener("phone-event", (e) => {
    const ev = e.detail || {};
    if (ev.type === "ask") {
      const t = byId(ev.turn);
      if (!t) return;
      const end = atEnd();
      if (ev.reset) t.a = "";
      if (ev.delta) { t.a += ev.delta; t.state = t.state === "task" ? "task" : "answering"; }
      if (ev.status) { t.status = ev.status; if (t.state === "answering") t.state = "thinking"; if (!LIVE.has(ev.status) && t.steps[t.steps.length - 1] !== ev.status) t.steps.push(ev.status); }
      if (ev.summary) t.summary = ev.summary;
      if (ev.thread) t.thread = ev.thread;
      if (ev.taskId) { t.taskId = ev.taskId; if (ev.state === "task") t.state = "task"; }
      if (ev.state === "using") {
        // the brain drives the screen now: the sheet steps aside, the agentd pill shows the run and its Stop
        t.use = true; t.state = "thinking";
        if (d.isOpen()) setTimeout(() => d.close(), 250);
      }
      if ((ev.state === "done" || ev.state === "error") && t.state === "stopped") return;
      if (ev.state === "done" || ev.state === "error" || ev.state === "stopped") {
        t.state = ev.state;
        if (typeof ev.text === "string" && ev.text) t.a = ev.text;
        if (ev.error) t.error = ev.error;
        lastAt = Date.now();
        // a question back (mid-task, ev.asking, or before it started: the answer ends in "?"): the field is ready for
        // the answer, and Go sends whatever is typed as the answer
        const was = !!t.asking;
        // asking false from the server: nothing waits any more (the run that asked ended, or was stopped)
        t.asking = ev.state === "done" && !t.intent && (ev.asking === false && ev.summary ? false : !!ev.asking || /\?["'\u201d)]*\s*$/.test(t.a.trim()));
        t.held = ev.state === "done" && !!ev.asking;          // the server holds the run for the answer (ask.mjs holdRun)
        if (was && !t.asking && input.placeholder === "Your answer") input.placeholder = "Ask a follow-up or search";
        if (d.isOpen()) haptic(ev.state === "done" ? "tick" : "error");
        if (t.asking) {
          input.placeholder = "Your answer";
          // mid-task (shell/ask.mjs): the run waits on its app, the server brought Home to the front, and the sheet
          // comes back (its open raises the keyboard); already open: the field takes the focus and the keyboard comes up
          if (!d.isOpen() && ev.asking && d.open) setTimeout(() => { if (!d.isOpen()) { d.open(); haptic("tap"); } }, 350);
          else if (d.isOpen()) setTimeout(() => { if (d.isOpen() && !input.value) { input.focus({ preventScroll: true }); d.host({ op: "osk", show: true }); } }, 200);
        }
      }
      if (ev.state === "task" && t.state !== "done" && t.state !== "error") t.state = "task";
      if (t.node && d.isOpen()) { paint(t); if (end) toEnd(); }
      return;
    }
    if (ev.type === "assistant-task" && ev.taskId) {
      const t = turns.find((x) => x.taskId === ev.taskId);
      if (!t) return;
      if (ev.step && ev.step.kind !== "text" && ev.step.text) { t.status = ev.step.text; if (t.steps[t.steps.length - 1] !== ev.step.text) t.steps.push(ev.step.text); if (t.steps.length > 40) t.steps.shift(); }
      if (t.node && d.isOpen()) { const end = atEnd(); paint(t); if (end) toEnd(); }
      return;
    }
    if (ev.type === "run" && ev.run && ev.run.source === "search") {
      // Single source of truth with runs.mjs (#39 P1): retire duplicate/stale live status once the run registry
      // reaches a terminal state or updates the screen-driving step.
      const run = ev.run;
      const t = turns.slice().reverse().find((x) => x.state === "thinking" || x.state === "answering" || x.state === "task" || x.held);
      if (t) {
        if (run.state === "done" || run.state === "failed" || run.state === "stopped") {
          t.state = run.state === "failed" ? "error" : run.state;
          t.asking = t.held = false;
          if (run.label) t.summary = run.label;
          if (run.state === "failed" && !t.error) t.error = run.label || "That didn't work.";
        } else if (run.screen && run.label) {
          t.use = true;
          t.status = run.label;
        }
        if (t.node && d.isOpen()) paint(t);
      }
      return;
    }
    if (ev.type === "dictation" && ev.client === "search") onDictation(ev);
  });

  // The event stream came back (phone-server restarted, app.js "phone-events-open"): events sent while it was down are
  // gone, and a restarted server has forgotten its turns. A turn still running or waiting here takes the server's word,
  // or ends, so it never says "Thinking" or "Waiting for your answer" for ever (owner, 2026-11-18).
  window.addEventListener("phone-events-open", async () => {
    const open = turns.filter((t) => t.id && (t.state === "thinking" || t.state === "answering" || t.state === "task" || t.held));
    if (!open.length) return;
    const r = await call("/api/ask");
    if (!r || !r.ok) return;
    const srv = Array.isArray(r.turns) ? r.turns : [];
    for (const t of open) {
      const x = srv.find((s) => s.id === t.id && s.q === t.q);
      if (x && (x.state === "thinking" || x.state === "answering" || x.state === "using" || x.state === "task" || x.asking)) continue;
      if (x) { t.state = x.state; t.a = x.a || t.a; t.error = x.error; t.summary = x.summary || ""; t.asking = t.held = !!x.asking; }
      else { t.state = "error"; t.error = "Interrupted: the phone's server restarted."; t.asking = t.held = false; }
      if (t.node && d.isOpen()) paint(t);
    }
    if (!turns.some((t) => t.asking) && input.placeholder === "Your answer") input.placeholder = "Ask a follow-up or search";
  });

  // ---------- voice typing (the mic in the field) ----------
  const mic = el("button", "sr-mic");
  mic.type = "button";
  mic.innerHTML = ICON.mic;
  mic.setAttribute("aria-label", "Dictate");
  mic.hidden = true;
  let dict = false, dictOk = null;
  function micState(on) { dict = on; mic.classList.toggle("on", on); mic.setAttribute("aria-pressed", on ? "true" : "false"); }
  mic.onclick = async (e) => {
    e.preventDefault();
    haptic("tap");
    if (dict) { call("/api/dictation/stop", {}); return; }
    micState(true);
    input.value = "";
    d.render(false);
    const r = await call("/api/dictation/start", { client: "search", partials: true, stream: true, silenceMs: 1200, noSpeechMs: 5000, maxSeconds: 30 });
    if (!r || !r.ok || r.already) { micState(false); input.placeholder = (r && r.already) ? "The microphone is busy" : (r && r.error) || "Voice typing is not available"; haptic("error"); }
  };
  function onDictation(ev) {
    if (typeof ev.text === "string" && ev.text && dict) { input.value = ev.text; d.render(false); onInput(ev.text); }
    if (ev.state === "idle") {
      micState(false);
      const text = (ev.text || "").trim();
      if (ev.error) { input.placeholder = ev.error; return; }
      if (!ev.final || !text || !d.isOpen()) return;
      // a spoken request is sent when it ends (Siri), a spoken name stays a search
      input.value = text;
      d.render(false);
      if (looksAsk(text) || text.split(/\s+/).length >= 2) submit(text);
    }
  }
  const micShow = () => { mic.hidden = !dictOk || !!input.value; };
  input.addEventListener("input", micShow);

  async function onOpen() {
    if (!nameRead) { nameRead = true; call("/api/name").then((r) => { if (r && r.name) name = r.name; }); }
    if (dictOk === null) { dictOk = false; call("/api/dictation").then((r) => { dictOk = !!(r && r.available); micShow(); }); }
    micShow();
    input.placeholder = "Search or ask";
    // the conversation stays while it runs or for 2 minutes after; else the sheet opens fresh
    if (turns.length && !running() && Date.now() - lastAt > 120000) { turns.length = 0; call("/api/ask/reset", {}); }
    if (turns.length) { input.placeholder = turns[turns.length - 1].asking ? "Your answer" : "Ask a follow-up or search"; if (!watching) { watching = true; call("/api/ask/watch", { on: true }); } }
    if (!restored) {
      // after a page reload: a conversation the server still holds (running, or ended in the last 2 minutes)
      restored = true;
      const r = await call("/api/ask");
      if (r && r.ok && Array.isArray(r.turns) && r.turns.length && !turns.length) {
        const last = r.turns[r.turns.length - 1];
        if (r.running || Date.now() - (last.at || 0) < 120000) {
          for (const x of r.turns) turns.push({ id: x.id, q: x.q, a: x.a || "", state: x.state, status: x.status, summary: x.summary || "", steps: x.steps || [], taskId: x.taskId, thread: x.thread, error: x.error, use: x.kind === "use", asking: !!x.asking, held: !!x.asking, at: x.at });
          lastAt = Date.now();
          if (d.isOpen() && !input.value) { d.render(false); toEnd(); }
        }
      }
    }
  }
  function onClose() {
    if (dict) call("/api/dictation/stop", { cancel: true });
    micState(false);
    clearTimeout(parseT);
    if (watching) { watching = false; call("/api/ask/watch", { on: false }); }
  }
  return { setList: (l) => { list = l; }, rows, conv: convNode, enter, onInput, onOpen, onClose, mic, busy: running, hasConv: () => turns.length > 0, toEnd };
}
