// Content script of the phone browser extension (bg.js), top frame of every web page.
// 1. A link that would open a new window (target=_blank or another new name) is handed to the
//    worker instead, which opens it as a browser tab or in the web app for that site. Without this,
//    Chromium opens such links in its desktop window. Runs after the page's own click handlers
//    (bubble phase on window) and leaves links the page handled itself alone.
// 2. Element fullscreen (a video) is reported, so the bar steps aside.
// 4. Geolocation (geo.js, main world): its questions go to the worker, which asks the phone (docs/GPS.md).
// 3. Back (the shell's back gesture sends Alt+Left to the focused window): with no page behind this one in
//    the history (Navigation API), there is nothing to go back to, so Back closes the app: the worker goes home.
//    Whether that is so is also reported at each load and history change (the worker passes on flips only), so the
//    shell's back swipe can show Android's predictive back to home before the lift (phone-shell.py BackEdge).
// 5. In a web app window, a link to another site (same window) leaves the app: it opens in the browser (or in the web
//    app for that site), as an installed app on Android or iOS does, instead of turning the app window into a page
//    with no address bar. Sign-in pages stay in the app (they come back to it). The worker says whether this window
//    is a web app and its site ({ctx}); until it answers, links behave as before.
let appSite = null;
try { chrome.runtime.sendMessage({ ctx: true }, (r) => { void chrome.runtime.lastError; appSite = (r && r.appSite) || null; }); } catch { /* extension reloaded */ }
const AUTH = /(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com)$|^(login|auth|sso|signin|id|account|accounts)\./i;
const AUTH_PATH = /\/(oauth2?|login|signin|sign-in|sso|authorize|auth)(\/|$|\?)/i;
function leavesApp(href) {
  if (!appSite) return false;
  let u; try { u = new URL(href); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (h === appSite || h.endsWith("." + appSite)) return false;
  return !AUTH.test(h) && !AUTH_PATH.test(u.pathname);
}
addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const a = e.composedPath().find((n) => n instanceof HTMLAnchorElement && n.href);
  if (!a || a.hasAttribute("download") || /\bopener\b/i.test(a.rel)) return;
  // App links (intent:, market:, itms-apps:, attribution hops) are taken in the capture phase below (appClick)
  if (!/^https?:/i.test(a.href)) return;
  const target = (a.target || "").toLowerCase();
  if ((!target || target === "_self" || target === "_top" || target === "_parent") && !leavesApp(a.href)) return;
  e.preventDefault();
  try { chrome.runtime.sendMessage({ open: a.href }); } catch { /* extension reloaded */ }
});
// 6. App links (docs/BROWSER.md "App store links"; applinks.js says what a link is). The browser says it is Chrome on
//    Android, so pages offer Android app links; none may strand the owner. A tap on one, taken before the page's own
//    handlers: a link with a web version (an intent: fallback or https page, an attribution hop's web address) opens
//    that here, as Chrome on Android does with the app missing; one back to this same page only says so; an Android
//    app (market:, intent: with a package and no web version) gets the "This app is for Android" sheet; an iPhone App
//    Store link (itms-apps:) says it cannot open here. A Play Store app page shows the sheet over the page. Links a
//    page fires from script go to phone-open-scheme (policy), hops that land in a store are sent back by bg.js.
const appLinks = globalThis.phoneAppLinks;
addEventListener("click", (e) => {
  if (!appLinks || !e.isTrusted || e.button !== 0) return;
  const a = e.composedPath().find((n) => n instanceof HTMLAnchorElement && n.href);
  const k = a && appLinks.appLink(a.href);
  if (!k || k.page || k.kind === "hop") return;            // store pages load (sheet there); bg.js watches hops
  e.preventDefault();
  e.stopImmediatePropagation();
  if (k.kind === "web") {
    if (appLinks.samePage(k.url, location.href)) appToast("This is the web version already");
    else location.assign(k.url);
  } else if (k.kind === "android") appSheet(k.pkg);
  else appToast("That link is for an iPhone app");
}, true);
if (appLinks && window.top === window) {
  const k = appLinks.storePage(location.href);
  if (k && k.kind === "android" && k.pkg) {
    const show = () => appSheet(k.pkg, true);
    if (document.readyState === "loading") addEventListener("DOMContentLoaded", show, { once: true }); else show();
  }
}
try { chrome.runtime.onMessage.addListener((m) => { if (m && typeof m.appToast === "string") appToast(m.appToast); }); } catch { /* extension reloaded */ }
// The sheet and the toast: a closed shadow root at the end of the page, phone-sized (44 px targets), light or dark
// with the theme (prefers-color-scheme follows it), so the page's styles do not reach them.
let appUi = null;
function appHost() {
  if (appUi && appUi.host.isConnected) return appUi.root;
  const host = document.createElement("phone-app-sheet");
  host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    :host { --bg: #fff; --fg: #1b1b1f; --sub: #5f6368; --btn: #e8eaed; --acc: #1a73e8; --on: #fff; }
    @media (prefers-color-scheme: dark) { :host { --bg: #2a2a2e; --fg: #ececf0; --sub: #a8abb2; --btn: #3c3c42; --acc: #8ab4f8; --on: #10243f; } }
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    .scrim { position: fixed; inset: 0; background: rgba(0,0,0,.4); pointer-events: auto; }
    .sheet { position: fixed; left: 0; right: 0; bottom: 0; background: var(--bg); color: var(--fg); pointer-events: auto;
      border-radius: 20px 20px 0 0; padding: 20px 20px calc(16px + env(safe-area-inset-bottom)); box-shadow: 0 -4px 24px rgba(0,0,0,.25);
      max-width: 520px; margin: 0 auto; }
    h2 { margin: 0 0 6px; font-size: 19px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 15px; line-height: 1.4; color: var(--sub); overflow-wrap: anywhere; }
    .row { display: flex; gap: 10px; }
    button { flex: 1; min-height: 48px; border: 0; border-radius: 24px; font-size: 16px; font-weight: 600; background: var(--btn); color: var(--fg); }
    button.main { background: var(--acc); color: var(--on); }
    .toast { position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%); max-width: calc(100% - 32px);
      background: #323236; color: #fff; padding: 12px 18px; border-radius: 22px; font-size: 15px; pointer-events: none; }
  </style>`;
  (document.body || document.documentElement).appendChild(host);
  appUi = { host, root };
  return root;
}
function appToast(text) {
  const root = appHost(), t = document.createElement("div");
  t.className = "toast";
  t.textContent = text;
  root.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}
let sheetOpen = false;
function appSheet(pkg, onStorePage) {
  if (sheetOpen) return;
  sheetOpen = true;
  const ask = (m) => new Promise((res) => { try { chrome.runtime.sendMessage({ androidApp: m }, (r) => { void chrome.runtime.lastError; res(r || {}); }); } catch { res({}); } });
  ask({ pkg, check: true }).then((st) => {
    const root = appHost();
    const scrim = document.createElement("div"), sheet = document.createElement("div");
    scrim.className = "scrim";
    sheet.className = "sheet";
    const h = document.createElement("h2"), p = document.createElement("p"), row = document.createElement("div");
    h.textContent = "This app is for Android";
    row.className = "row";
    const stay = document.createElement("button");
    stay.textContent = onStorePage ? "Stay on the web" : "Stay here";
    const close = () => { scrim.remove(); sheet.remove(); sheetOpen = false; };
    stay.onclick = close;
    scrim.onclick = close;
    if (st.waydroid && pkg && (st.installed || st.store)) {
      p.textContent = st.installed ? "It is installed in Android apps." : `Install it in Android apps (Waydroid)? It opens in ${st.store}${pkg ? " (" + pkg + ")" : ""}.`;
      const go = document.createElement("button");
      go.className = "main";
      go.textContent = st.installed ? "Open" : "Install";
      go.onclick = () => { ask({ pkg, install: true }); close(); appToast(st.installed ? "Opening Android apps…" : `Opening ${st.store}…`); };
      row.append(stay, go);
    } else {
      p.textContent = st.waydroid ? "Android apps (Waydroid) has no app store here to install it from."
        : "Android apps (Waydroid) is not set up on this phone. The website works here instead.";
      row.append(stay);
    }
    sheet.append(h, p, row);
    root.append(scrim, sheet);
  });
}
document.addEventListener("fullscreenchange", () => {
  try { chrome.runtime.sendMessage({ fs: !!document.fullscreenElement }); } catch { /* extension reloaded */ }
});
addEventListener("keydown", (e) => {
  if (!e.isTrusted || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.key !== "ArrowLeft") return;
  let can = true;
  try { can = window.navigation ? window.navigation.canGoBack : true; } catch { /* no Navigation API: leave Back to the browser */ }
  if (can) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  try { chrome.runtime.sendMessage({ home: true }); } catch { /* extension reloaded */ }
}, true);
// The shell goes home on that report alone (no Alt+Left reaches this page), so anything uncertain reports false: the
// moment a navigation starts (a push, or a move to another history entry) and when the page goes away; the page that
// comes next reports the truth (currententrychange, pageshow). A wrong true would send the owner home from a page
// with history (media's review, 2026-11-03).
const sendRoot = (root) => { try { chrome.runtime.sendMessage({ backRoot: root }); } catch { /* extension reloaded */ } };
const sendNav = () => {
  try {
    if (!window.navigation) return;
    chrome.runtime.sendMessage({ navState: { back: !!window.navigation.canGoBack, fwd: !!window.navigation.canGoForward } });
  } catch { /* extension reloaded */ }
};
const backRoot = () => { try { if (window.navigation) { sendRoot(!window.navigation.canGoBack); sendNav(); } } catch { /* no Navigation API */ } };
if (window.navigation) {
  window.navigation.addEventListener("currententrychange", backRoot);
  window.navigation.addEventListener("navigate", (e) => {
    const cur = window.navigation.currentEntry;
    if (e.navigationType === "push" || (e.navigationType === "traverse" && (!cur || e.destination.index !== cur.index))) sendRoot(false);
  });
}
addEventListener("pageshow", backRoot);
addEventListener("pagehide", () => { if (window.navigation) sendRoot(false); });
addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== window || !d || typeof d.id !== "string") return;
  const targetOrigin = location.origin === "null" ? "*" : location.origin;
  if (d.__phoneGeo === "req") {
    const back = (r) => postMessage({ __phoneGeo: "res", id: d.id, ...(r || { ok: false, code: "unavailable" }) }, targetOrigin);
    try { chrome.runtime.sendMessage({ geo: { locate: !!d.locate } }, (r) => { void chrome.runtime.lastError; back(r); }); } catch { back(null); }
  } else if (typeof d.__phoneBadge === "number") {
    // notify.js: the page set or cleared its app badge (Badging API); the worker tells the phone (Home icon counts)
    try { chrome.runtime.sendMessage({ badge: d.__phoneBadge }); } catch { /* extension reloaded */ }
  } else if (d.__phoneNotify === "req") {
    // notify.js (main world): the page asks for notification permission; the worker asks the phone (its own sheet)
    const back = (r) => postMessage({ __phoneNotify: "res", id: d.id, state: (r && r.state) || "default" }, targetOrigin);
    try { chrome.runtime.sendMessage({ notifyAsk: true }, (r) => { void chrome.runtime.lastError; back(r); }); } catch { back(null); }
  } else if (d.__phoneShare === "req") {
    const back = (r) => postMessage({ __phoneShare: "res", id: d.id, ok: !!(r && r.ok) }, targetOrigin);
    try { chrome.runtime.sendMessage({ webShare: { title: d.title || "", text: d.text || "", url: d.url || "" } }, (r) => { void chrome.runtime.lastError; back(r); }); } catch { back(null); }
  }
});
