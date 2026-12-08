// Agents app: chats with the agents (Claude Code, Codex and the rest), the one place for them since the home screen's
// Agents page went (owner 2026-11-14). It runs the shell's own chat.js (/chat.js), so threads, agents, models and running
// turns are the same server data and the same /api/events stream as the thread sheet the home page still opens from a
// notification. Opened in the home page's app frame, it borrows haptics, toasts, Settings and the undo sheet from the
// home page (window.parent.phoneAgentsHost, app.js); opened on its own (a desktop browser) it runs without them.
import { createChat, chatHelpers } from "/chat.js";
import { setPhoneName } from "/theme/name.js";     // the title is the agent's name (#122); name.js fetches it on load

const { $, el, escapeHtml, toMs, store, api, gesture } = chatHelpers();
let host = null;
try { host = window.parent !== window && window.parent.phoneAgentsHost || null; } catch (e) { /* not framed */ }

// Toasts and haptics: the home page's when framed, the app kit's on its own (theme/app-kit.js).
const toast = host ? host.toast : (msg) => window.PK.toast(msg, 3000);
const haptic = host ? host.haptic : (p) => window.PK.haptic(p || "click");

const state = { agent: "claude", agents: [], fresh: false, status: null, controls: null, openApp: null };
const shown = () => !document.hidden;
const chat = createChat({
  $, el, api, toast, haptic, gesture, store, toMs, escapeHtml, state,
  springEasing: host && host.springEasing, motionOff: host && host.motionOff,
  settings: () => ({ open: (s) => (host ? host.openSettings(s) : toast("Open Settings on the phone to change agents")) }),
  confirmUndo: (turn, n, done, s, a) => (host ? host.confirmUndo(turn, n, done, s, a) : toast("Undo works when Agents is opened on the phone")),
  focusField: host && host.focusField,
  homeVisible: shown,
  maybeReload: () => {},
  syncTimer: () => syncTimer(),
  warmPages: () => {},
  onAgentsPage: () => shown(),       // the app's page is on screen while the app is
});

// The 1 s clock of the running cards and the thread view: only while a turn runs and the app is visible.
let timer = 0;
function syncTimer() {
  const want = chat.running() && shown();
  if (want && !timer) timer = setInterval(() => chat.tickTimer(), 1000);
  else if (!want && timer) { clearInterval(timer); timer = 0; }
}
document.addEventListener("visibilitychange", () => { if (shown()) chat.agentsShown(); syncTimer(); });

// Events: the home page already holds the one /api/events stream and hands each event on (phone-event). A page opened
// on its own has no parent, so it opens its own. "compose" is the share sheet's "Ask agent" text (shell/share.mjs).
const FOR_CHAT = new Set(["turn", "text", "tool", "thinking", "status", "error", "done", "queued", "thread", "thread-deleted",
  "undone", "active", "dictation", "compose", "agent-use", "agents-changed"]);
const onEvent = (ev) => { if (!ev) return; if (ev.type === "name") setPhoneName(ev.name); else if (FOR_CHAT.has(ev.type)) chat.onEvent(ev); };
let parentWin = null;
try { if (host) parentWin = window.parent; } catch (e) { /* ignore */ }
if (parentWin) {
  const fn = (e) => onEvent(e.detail);
  const re = () => chat.reconnect();
  parentWin.addEventListener("phone-event", fn);
  parentWin.addEventListener("phone-events-open", re);
  window.addEventListener("pagehide", () => { parentWin.removeEventListener("phone-event", fn); parentWin.removeEventListener("phone-events-open", re); });
} else {
  let openedOnce = false;
  const open = () => {
    const es = new EventSource("/api/events");
    es.onopen = () => { if (openedOnce) chat.reconnect(); openedOnce = true; };
    es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* bad event */ } };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(open, 3000); };
  };
  open();
}

// Back (the home page calls it before it closes the app, and hides the keyboard first): close the topmost thing in here.
// app-kit.js keeps this as the app's handler behind its own stack (PK.onBack).
window.phoneBack = () => chat.back();
// A chat from a notification, search or the assistant while the app is open (app.js showAgentsApp). No id: the latest.
// app.js reads this name as "main.js has run" (composeToAgents), so it is set after the event listener above.
window.phoneOpenThread = (id) => chat.openTranscript(id || undefined);

// A hardware keyboard: Escape closes the topmost sheet or menu; with nothing open, "/" or Ctrl+N starts a new chat.
window.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.isComposing) return;
  const typing = e.target && e.target.matches && e.target.matches("input, textarea, [contenteditable]");
  if (e.key === "Escape") { if (chat.back()) e.preventDefault(); else if (typing) e.target.blur(); return; }
  if (chat.isOpen()) return;
  if ((e.key === "/" && !typing) || (e.key === "n" && e.ctrlKey && !e.altKey && !e.metaKey)) { e.preventDefault(); chat.newChat(true); }
});

// Status bar colour: the home page reads theme-color (app.js appBar). The screen's top is the theme background.
const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
if (bg) document.querySelector('meta[name="theme-color"]').content = bg;

// Where to land (app.js showAgentsApp sets the hash): #thread=ID opens that chat, #latest the newest one.
chat.loadAgents();
chat.loadSession().then(() => {
  const want = (location.hash.match(/thread=([\w-]+)/) || [])[1];
  if (want) chat.openTranscript(decodeURIComponent(want));
  else if (/^#latest\b/.test(location.hash)) chat.openTranscript();
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
});
api("/api/status").then((s) => { if (s && s.agent) chat.statusAgent(s.agent); }).catch(() => {});

// The session pill (shell/runs.mjs) steps aside for the Agents app's own runs while the app is on screen: the app
// shows them itself, and the pill would cover the composer (pill1 lane, 2026-11-18). The server forgets the mark after
// 20 s, so the app renews it every 10 s while visible and sends nothing when it goes (a request from a page being
// unloaded is cancelled).
let runWatchT = 0, onScreen = true;
const runWatch = () => {
  clearInterval(runWatchT); runWatchT = 0;
  if (!shown() || !onScreen) return;
  const send = () => fetch("/api/runs/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: "agents", on: true }) }).catch(() => {});
  send();
  runWatchT = setInterval(send, 10000);
};
document.addEventListener("visibilitychange", runWatch);
runWatch();
// Closing the app takes "open" off the home page's #appview (the page stays loaded a moment, still "visible"): the app
// watches that class through its parent (same origin), and the pill comes back at once instead of after the 20 s mark.
try {
  const av = host && window.parent.document.getElementById("appview");
  // Disconnected on pagehide: #appview outlives this frame, so a live observer kept every closed Agents page alive.
  const mo = av && new MutationObserver(() => {
    const now = av.classList.contains("open");
    if (now === onScreen) return;
    onScreen = now;
    if (now) { runWatch(); chat.loadAgents(); }
    else { clearInterval(runWatchT); runWatchT = 0; fetch("/api/runs/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: "agents", on: false }) }).catch(() => {}); }
  });
  if (mo) {
    mo.observe(av, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("pagehide", () => mo.disconnect());
  }
} catch (e) { /* not framed by the home page: the mark runs out by itself */ }
window.addEventListener("pagehide", () => { clearInterval(runWatchT); runWatchT = 0; clearInterval(timer); timer = 0; });
