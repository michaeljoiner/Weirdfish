// Phone browser worker (docs/BROWSER.md). Loaded into the shared browser profile
// (~/.local/share/phone/browser/chromium: the browser and every web app, one login) and into the
// older per-app web app profiles.
//
// Shared profile ("browser mode", when the bar host phone.browser answers):
//   Tabs: every browser tab is a popup window this extension opens. Chromium gives such windows
//   no tab strip, toolbar or address bar and its real 360 px phone width (its normal window keeps a
//   500 px desktop minimum even in fullscreen, measured 2026-10-17). Their Wayland app id is
//   chrome-<this extension's id>-Default; Hyprland puts them on the "browser" workspace, whose
//   bottom gap holds the bar (bar.py), and focuses one when Chromium asks (focus_on_activate).
//   The bar (address, tab grid, menu) is drawn by bar.py; this worker sends it the state of the
//   tab in front and carries out its commands.
//   A normal Chromium window (Ctrl+N, a JS window.open) becomes tabs; links an app window or a tab
//   opens in a new window go to the web app for that site or to a new tab.
//   Windows that have been off screen for a while (bar.py watches Hyprland) and play no sound are
//   minimized: Chromium then treats their pages as hidden (no drawing, timers throttled), like
//   background tabs. A focus from Hyprland (switcher, the tab grid) brings them back.
//   Tabs come back after the browser was closed or stopped (phone-memd, the switcher): the open
//   tabs are kept in chrome.storage.local and reopened as placeholders (restore.html) the first time
//   the browser is shown; a placeholder loads its page when it comes to the front.
//   Muted autoplay video waits for a tap (autoplay.js, registered here while the setting is on).
// Per-app profile: links an app window opens in a new window go to phone-open-url.
// Nothing polls: tab, window, download, message and port events drive everything.

// A new version of this worker (shell/webapps.mjs builds the extension with a new worker file name
// whenever a file changes) replaces the running one at once instead of waiting.
self.addEventListener("install", () => self.skipWaiting());
importScripts("applinks.js");          // phoneAppLinks: what an app link is ("app store links" below)

const OPEN_HOST = "phone.open_url", BAR_HOST = "phone.browser";
// The running build's major version from its own client hints, so "Desktop site" never names an old Chrome (#151).
const CHROME_MAJOR = ((navigator.userAgentData && navigator.userAgentData.brands) || [])
  .map((b) => b.brand === "Chromium" || b.brand === "Google Chrome" ? b.version : "").find(Boolean) || "156";
const DESKTOP_UA = `Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
const START_PAGE = "/config/chromium-webapp/start.html";
const isWeb = (u) => /^https?:\/\//i.test(u || "");

let bar = null;              // native port to bar.py; null in a per-app profile
let shared = null;           // true: browser mode (the bar host answered), false: per-app profile
let front = null;            // the tab window in front (focused)
const tabWins = new Set();   // our tab windows (popups this worker opened)
const thumbs = new Map();    // windowId -> { b: base64 jpeg of its page as last seen, tv: when taken (ms), url } ("pictures of the tabs" below)
const winUsed = new Map();   // windowId -> last active timestamp (ms), for idle background discard
const navStates = new Map(); // tabId -> { back, fwd } from cs.js
let closedTabs = [];         // recently closed web tabs [{url, title}], newest last (up to 20)
const MAX_CLOSED = 20;
const IDLE_DISCARD_MS = 20 * 60 * 1000;   // auto-discard off-screen tabs/webapps idle > 20 min when > 4 loaded
const MAX_LOADED_TABS = 4;
// "Desktop site" is kept per site, as Safari and Chrome on Android do: the menu switch adds or removes the page's site
// (its host without www. or m.), every tab and web app window of that site then gets the desktop site, also after a
// restart (desktopSites in chrome.storage.local).
const siteOf = (u) => { try { return new URL(u).hostname.replace(/^(www|m|mobile)\./, ""); } catch { return ""; } };
let desktopSites = new Set();
const desktopReady = chrome.storage.local.get("desktopSites").then((r) => { desktopSites = new Set(r.desktopSites || []); }).catch(() => {});
const isDesktop = (t) => !!t && desktopSites.has(siteOf(t.url || t.pendingUrl));

const save = () => chrome.storage.session.set({ tabWins: [...tabWins], front, lastFront, closedTabs: closedTabs.slice(-MAX_CLOSED) }).catch(() => {});
const openHost = (msg) => new Promise((res) => {
  try { chrome.runtime.sendNativeMessage(OPEN_HOST, msg, (r) => res(chrome.runtime.lastError ? null : r)); }
  catch { res(null); }
});

function rememberClosed(url, title) {
  if (!isWeb(url) || isHome(url)) return;
  closedTabs = closedTabs.filter((x) => x.url !== url);
  closedTabs.push({ url, title: String(title || url).slice(0, 200) });
  if (closedTabs.length > MAX_CLOSED) closedTabs.splice(0, closedTabs.length - MAX_CLOSED);
  save();
}

// ---- tabs (popup windows) ----------------------------------------------------------------------

// ---- the new tab page -------------------------------------------------------------------------
// What a new tab shows (owner 2026-11-25): google.com itself by default, or the owner's choice from the menu's
// "New tab page" or Settings > Default apps: the built-in page (newtab.html, offline), DuckDuckGo, Bing, a blank page
// or any address. The choice lives in the shell's settings (shell/webapps.mjs browserHome); bar.py reads it there and
// sends it ({t: "home"}) at its start and at every change, and it is kept in chrome.storage.local so the first tab
// of the next start has it before the bar answers. A page that cannot be reached becomes the built-in page instead
// of Chromium's error screen: when the phone is offline the built-in page opens straight away, a failed navigation
// (no DNS, no route, refused) is replaced by it, and so is one that has shown nothing after HOME_WAIT_MS.
const NEW_TAB = chrome.runtime.getURL("newtab.html");          // the built-in page
const HOME_WAIT_MS = 8000;
let home = { kind: "google", url: "https://www.google.com/", engine: "Google" };
const homeReady = chrome.storage.local.get("homePage").then((r) => { if (r.homePage && r.homePage.kind) home = r.homePage; }).catch(() => {});
function setHome(h) {
  if (!h || typeof h.kind !== "string") return;
  home = { kind: h.kind, url: h.kind === "blank" ? "about:blank" : isWeb(h.url) ? h.url : "", engine: String(h.engine || "Google").slice(0, 40) };
  chrome.storage.local.set({ homePage: home }).catch(() => {});       // newtab.js reads the engine's name from it
}
const homeUrl = () => (home.kind === "builtin" || !home.url ? NEW_TAB : home.url);
// A tab on the new tab page as it opened (nothing typed or followed yet): not kept for the next start, not offered
// under "Reopen closed tab". The built-in page never was (it is not a web page).
function isHome(u) {
  if (!isWeb(u) || !isWeb(home.url)) return false;
  try { const a = new URL(u), b = new URL(home.url); return a.origin === b.origin && a.pathname === b.pathname && !a.search; } catch { return false; }
}
const homeTabs = new Map();   // tab id -> { url, timer }: a new tab whose home page has not shown yet
function watchHome(tabId, url) {
  homeTabs.set(tabId, { url, timer: setTimeout(() => fallbackHome(tabId, "slow"), HOME_WAIT_MS) });
}
function endHome(tabId) {
  const h = homeTabs.get(tabId);
  if (h) { clearTimeout(h.timer); homeTabs.delete(tabId); }
}
function fallbackHome(tabId, why) {
  if (!homeTabs.has(tabId)) return;
  endHome(tabId);
  console.log("new tab page not reached (" + why + "): the built-in page");
  chrome.tabs.update(tabId, { url: NEW_TAB + "#offline" }).catch(() => {});
}
chrome.webNavigation.onErrorOccurred.addListener((d) => {
  // ERR_ABORTED: the owner went somewhere else before it loaded; that is not a failure
  if (d.frameId === 0 && homeTabs.has(d.tabId) && !/ERR_ABORTED/.test(d.error || "")) fallbackHome(d.tabId, d.error);
});
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  const h = homeTabs.get(d.tabId);
  if (h && d.frameId === 0 && d.url !== h.url && !d.url.startsWith(NEW_TAB)) endHome(d.tabId);      // typed or tapped away
});
chrome.webNavigation.onCommitted.addListener((d) => {
  const h = homeTabs.get(d.tabId);
  if (h && d.frameId === 0 && isWeb(d.url)) clearTimeout(h.timer);         // it answers: no longer slow (an error may still follow)
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => { if (d.frameId === 0 && isWeb(d.url)) endHome(d.tabId); });
chrome.tabs.onRemoved.addListener((id) => endHome(id));

// ---- app store links ------------------------------------------------------------------------------------------
// docs/BROWSER.md "App store links". A page's "Open in app" often goes through an attribution hop (onelink.me,
// app.link, ...) that redirects a phone to the Play Store or the App Store. When a page of a tab or web app window is
// replaced by a store page through a redirect (not typed, not a link to the store itself), the owner is taken back to
// the page they were on, with a word; a second bounce in the same tab within 10 s is left alone (a hop that went
// through its own page first would come back again), and so is a tab that had no page before (cs.js then shows the
// "This app is for Android" sheet on the Play Store page). Links straight to the store and typed addresses load.
const lastWeb = new Map();     // tab id -> the last ordinary web page it committed
const bounced = new Map();     // tab id -> when it was last sent back
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || !isWeb(d.url)) return;
  const store = phoneAppLinks.storePage(d.url), q = d.transitionQualifiers || [];
  if (!store) {
    const link = phoneAppLinks.appLink(d.url);
    if (!link) { lastWeb.set(d.tabId, d.url); return; }
    // Back from the store landed on the hop's own page (it went through one): one more step back
    if (link.kind === "hop" && q.includes("forward_back") && Date.now() - (bounced.get(d.tabId) || 0) < 10000) chrome.tabs.goBack(d.tabId).catch(() => {});
    return;
  }
  if (!q.includes("server_redirect") && !q.includes("client_redirect")) return;
  if (d.transitionType === "typed" || d.transitionType === "auto_bookmark" || !lastWeb.has(d.tabId)) return;
  if (Date.now() - (bounced.get(d.tabId) || 0) < 10000) return;
  bounced.set(d.tabId, Date.now());
  console.log("store redirect sent back:", d.url.slice(0, 120));
  chrome.tabs.goBack(d.tabId).then(() => setTimeout(() => {
    chrome.tabs.sendMessage(d.tabId, { appToast: store.kind === "ios" ? "That link wanted an iPhone app: you stayed on the web"
      : "That link wanted the Android app: you stayed on the web" }).catch(() => {});
  }, 900)).catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => { lastWeb.delete(id); bounced.delete(id); });

let lastFront = null;        // the tab in front before the newest new tab ("Continue with this tab" on the new tab page)
async function newTab(url) {
  const prev = front;
  if (prev !== null) snap(prev);     // its picture for the tab grid, taken while the new window is being made (not waited for)
  await homeReady;
  const page = url || (navigator.onLine === false && isWeb(homeUrl()) ? NEW_TAB + "#offline" : homeUrl());
  const w = await chrome.windows.create({ type: "popup", url: page, focused: true });
  if (!url && isWeb(page) && w.tabs && w.tabs[0]) watchHome(w.tabs[0].id, page);
  if (prev !== null && prev !== w.id) lastFront = prev;
  tabWins.add(w.id);
  front = w.id;
  winUsed.set(w.id, Date.now());
  save();
  pushState();
  persist();
  return w;
}

// ---- tabs kept across browser runs -------------------------------------------------------------
// The web tabs (address, title, which one is in front) go to chrome.storage.local after a
// navigation, a title change, a switch or a close from the bar. Never on a window's removal: when
// the browser is stopped, Chromium closes every window, and the list must survive that.
const RESTORE = chrome.runtime.getURL("restore.html");
const KEEP_TABS = 12;           // reopened as placeholders (each is a minimized window)
const SAVE_TABS = 200;          // all of them are kept; the ones past KEEP_TABS are listed on the new tab page (#151)
function placeholder(u) {                          // a restored tab not loaded yet: {u, t}, else null
  if (!(u || "").startsWith(RESTORE + "#")) return null;
  try { return JSON.parse(decodeURIComponent(u.slice(RESTORE.length + 1))); } catch { return null; }
}
const tabUrl = (t) => { const u = t.pendingUrl || t.url || ""; const p = placeholder(u); return p ? p.u : u; };
const tabTitle = (t) => { const p = placeholder(t.pendingUrl || t.url); return p ? p.t || p.u : t.title || ""; };

let persistTimer = null;
function persist() { if (shared) { clearTimeout(persistTimer); persistTimer = setTimeout(writeTabs, 1500); } }
async function writeTabs() {
  const tabs = [];
  let frontUrl = null;
  for (const w of await ordered()) {
    const url = tabUrl(w.tabs[0]);
    if (!isWeb(url) || isHome(url)) continue;            // not the new tab page as it opened: the next start shows a fresh one
    if (w.id === front) frontUrl = url;
    tabs.push({ url, title: tabTitle(w.tabs[0]).slice(0, 200) });
  }
  await chrome.storage.local.set({ lastTabs: { tabs: tabs.slice(-SAVE_TABS), front: frontUrl, at: Date.now() } }).catch(() => {});
}

// Once per browser run, when the browser is first shown (cold start, the Browser tile, a link): the
// front tab (or the requested URL) opens IMMEDIATELY so the user never waits behind background tabs,
// and the remaining saved tabs come back asynchronously in parallel batches as minimized placeholders
// (restore.html). Hyprland focuses each new window as it maps it: those focus events are ignored
// (quiet) while the background placeholders settle, and focus is returned to the active tab if needed.
let restoring = null;
const quiet = new Set();
function restoreTabs(skip, openFront = true) { return restoring || (restoring = doRestore(skip, openFront)); }
async function restoreBackground(list, keepWinId) {
  if (!list.length) return;
  // the pictures kept from the last run, so the tab grid shows these pages before they load again
  const kept = await storedThumbs(list.map((t) => t.url));
  // After the tab in front is on screen, and with the bar holding it there ({t: "hold"}): Hyprland gives each new
  // window the focus, minimized or not, and the last placeholder ended up in front of the owner's tab (a dark page
  // with a title under a bar naming another site, 2026-11-25). bar.py hands the focus back as each one maps.
  const shown = keepWinId || front;
  if (shown !== null) await whenShown(shown, 1200);
  barSend({ t: "hold", on: true });
  const created = [];
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4);
    const ws = await Promise.all(batch.map(async (t) => {
      const url = RESTORE + "#" + encodeURIComponent(JSON.stringify({ u: t.url, t: String(t.title || "").slice(0, 200) }));
      let w = await chrome.windows.create({ type: "popup", state: "minimized", url }).catch(() => null);
      if (!w) w = await chrome.windows.create({ type: "popup", focused: false, url }).catch(() => null);
      if (w && kept.has(t.url)) thumbs.set(w.id, kept.get(t.url));
      return w;
    }));
    for (const w of ws) {
      if (!w) continue;
      quiet.add(w.id);
      tabWins.add(w.id);
      created.push(w.id);
    }
  }
  save();
  pushState();
  if (created.length) {
    if (keepWinId && tabWins.has(keepWinId) && front === keepWinId) {
      await chrome.windows.update(keepWinId, { focused: true }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 400));
    for (const id of created) quiet.delete(id);
  }
  barSend({ t: "hold", on: false });
}
async function doRestore(skip, openFront) {
  const s = await chrome.storage.session.get("restored").catch(() => ({}));
  if (s.restored || tabWins.size) { chrome.storage.session.set({ restored: true }).catch(() => {}); return null; }
  await chrome.storage.session.set({ restored: true }).catch(() => {});
  const last = (await chrome.storage.local.get("lastTabs").catch(() => ({}))).lastTabs;
  const all = (last && Array.isArray(last.tabs) ? last.tabs : []).filter((t) => t && isWeb(t.url) && t.url !== skip);
  // The front tab always comes back; past KEEP_TABS the oldest wait on the new tab page ("Tabs from last time")
  // instead of being dropped (they were, silently, before #151).
  const fi = all.findIndex((t) => t.url === last.front);
  const keep = all.slice(-KEEP_TABS);
  if (fi >= 0 && fi < all.length - KEEP_TABS) keep.splice(0, 1, all[fi]);
  const older = all.filter((t) => !keep.includes(t));
  if (older.length) {
    const prev = (await chrome.storage.local.get("olderTabs").catch(() => ({}))).olderTabs;
    const seen = new Set(older.map((t) => t.url));
    const merged = [...older, ...((prev && prev.tabs) || []).filter((t) => !seen.has(t.url))].slice(0, SAVE_TABS);
    chrome.storage.local.set({ olderTabs: { tabs: merged, at: Date.now() } }).catch(() => {});
  }
  if (!keep.length) return null;
  let pick = null;
  let bgList = keep;
  if (openFront) {
    const frontItem = keep.find((t) => t.url === last.front) || keep[keep.length - 1];
    if (frontItem) {
      const w = await newTab(frontItem.url).catch(() => null);
      if (w) {
        pick = w.id;
        bgList = keep.filter((t) => t !== frontItem);
      }
    }
  }
  if (bgList.length) {
    // Restore background placeholders without blocking the first tab's paint.
    restoreBackground(bgList, pick).catch(() => {});
  }
  return pick;
}

// A placeholder in front loads its page (restore.js, location.replace: no history entry).
async function loadIfPlaceholder(winId) {
  const t = await tabOf(winId);
  if (t && placeholder(t.pendingUrl || t.url)) chrome.runtime.sendMessage({ load: t.id }).catch(() => {});
}

async function tabOf(winId) {
  const [t] = await chrome.tabs.query({ windowId: winId }).catch(() => []);
  return t || null;
}

async function frontTab() {
  if (front !== null && tabWins.has(front)) { const t = await tabOf(front); if (t) return t; }
  for (const id of tabWins) { const t = await tabOf(id); if (t) { front = id; return t; } }
  return null;
}

async function showTab(winId) {
  // Focus only: Chromium asks Hyprland to activate it, and a minimized window comes back on that
  // focus. (state "normal" from minimized made Hyprland maximize it and it stopped drawing.)
  // The tab being left gets its picture for the tab grid first, while it is still the one drawn: the switch waits
  // for the capture itself (bounded, SNAP_WAIT_MS), never for the scaling and encoding that follow.
  if (front !== null && front !== winId) await Promise.race([snap(front).got, new Promise((r) => setTimeout(r, SNAP_WAIT_MS))]);
  front = winId;
  winUsed.set(winId, Date.now());
  save();
  await chrome.windows.update(winId, { focused: true }).catch(() => {});
  loadIfPlaceholder(winId);
  pushState();
  persist();
}

async function ordered() {
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["popup"] }).catch(() => []);
  return wins.filter((w) => tabWins.has(w.id) && w.tabs && w.tabs[0]).sort((a, b) => a.id - b.id);
}

// ---- normal windows and links --------------------------------------------------------------------

// A normal Chromium window has the desktop tab strip and toolbar (and does not fit 360 px): its tabs
// become our tabs (or go to their web app), then it closes. A window opened by a service worker's
// clients.openWindow() or window.open() can start at "" or about:blank briefly before committing its URL,
// so wait a short beat for it to settle instead of losing the notification's target link.
async function settleTabUrl(tab) {
  let url = tab.pendingUrl || tab.url || "";
  if (url && url !== "about:blank") return url;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const cur = await chrome.tabs.get(tab.id).catch(() => null);
    if (!cur) return "";
    url = cur.pendingUrl || cur.url || "";
    if (url && url !== "about:blank") return url;
  }
  return url === "about:blank" ? "" : url;
}

async function absorbNormal(w) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ windowId: w.id }); } catch { return; }
  for (const t of tabs) {
    const url = await settleTabUrl(t);
    if (url.includes(START_PAGE)) {
      const target = decodeURIComponent((url.split("#")[1] || ""));
      await routeOrTab(isWeb(target) ? target : "", null);
    } else await routeOrTab(isWeb(url) ? url : (url && !url.startsWith("chrome://newtab") ? url : ""), null);
  }
  chrome.windows.remove(w.id).catch(() => {});
}

// Navigate an already-open web app window to a deep link (e.g. from a notification click's
// clients.openWindow() or a link from another app) and focus it instead of opening a duplicate window.
async function openApp(req) {
  const url = req && isWeb(req.url) ? req.url : "";
  const host = String((req && req.host) || "").toLowerCase().replace(/^(www|m|mobile)\./, "");
  if (!url || !host) return;
  let scopeHost = "", scopePath = "";
  if (req.scope && isWeb(req.scope)) {
    try { const s = new URL(req.scope); scopeHost = s.hostname.toLowerCase().replace(/^(www|m|mobile)\./, ""); scopePath = s.pathname; } catch { /* ignore */ }
  }
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["app"] }).catch(() => []);
  const match = wins.find((w) => {
    if (tabWins.has(w.id) || !w.tabs || !w.tabs[0]) return false;
    const u = tabUrl(w.tabs[0]);
    if (!isWeb(u)) return false;
    if (scopeHost) {
      try { const pu = new URL(u); return pu.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "") === scopeHost && pu.pathname.startsWith(scopePath); }
      catch { return false; }
    }
    return siteOf(u) === host;
  });
  if (!match) return;
  const t = match.tabs[0];
  if ((t.pendingUrl || t.url || "") !== url) await chrome.tabs.update(t.id, { url }).catch(() => {});
  await chrome.windows.update(match.id, { focused: true }).catch(() => {});
}

// Bring the browser tab for a notifying site to the front (when the site is not an installed web app).
async function focusSite(site) {
  const host = String(site || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^(www|m|mobile)\./, "");
  const wins = await ordered();
  const hit = host && wins.find((w) => {
    const u = tabUrl(w.tabs[0]);
    if (!isWeb(u)) return false;
    const s = siteOf(u);
    return s === host || s.endsWith("." + host);
  });
  if (hit) { await showTab(hit.id); return; }
  const t = await frontTab();
  if (t) await showTab(t.windowId);
}

// A link: to an installed web app's site -> that app (through the shell); else a new tab.
async function routeOrTab(url, fromWin) {
  if (url && isWeb(url)) {
    const r = await openHost({ url, from: "browser" });
    if (r && r.action === "close") return;            // a web app took it
  }
  await newTab(url);
}

chrome.windows.onCreated.addListener(async (w) => {
  if (shared === null) await whenModeKnown;
  if (!shared) return;
  if (w.type === "normal" && !w.incognito) absorbNormal(w);
});

// The start page (bin/phone-browser, shell/webapps.mjs: a cold start) is an app window; it becomes
// the first tab.
const startsTaken = new Set();
async function absorbStart() {
  await stateReady;
  const all = await chrome.tabs.query({}).catch(() => []);
  for (const t of all) {
    const url = t.pendingUrl || t.url || "";
    if (!url.includes(START_PAGE) || startsTaken.has(t.id)) continue;
    startsTaken.add(t.id);
    const target = decodeURIComponent(url.split("#")[1] || "");
    // The start window closes only once the first tab's window is on screen (whenShown). It used to close as soon as
    // the tab's window was asked for, about 100 ms before Hyprland mapped it: the start window's workspace emptied,
    // the home screen showed for those frames and its status bar layers closed and opened again (measured on the
    // phone 2026-11-25: closewindow at 795 ms, workspace 1 at 836 ms, the tab at 894 ms).
    if (isWeb(target)) {
      const w = await newTab(target);                      // open the requested link immediately
      whenShown(w.id).then(() => chrome.windows.remove(t.windowId).catch(() => {}));
      restoreTabs(target, false);                          // restore saved tabs in the background
    } else {
      const back = await restoreTabs("", true);            // opens the saved front tab immediately
      const id = back === null ? (await newTab("")).id : back;
      whenShown(id).then(() => chrome.windows.remove(t.windowId).catch(() => {}));
    }
  }
}
// Resolves when the window has the focus (Hyprland mapped it and gave it the keyboard), at the latest after `ms`.
function whenShown(winId, ms = 1500) {
  return new Promise((res) => {
    let timer = 0;
    const done = () => { chrome.windows.onFocusChanged.removeListener(on); clearTimeout(timer); res(); };
    const on = (id) => { if (id === winId) done(); };
    chrome.windows.onFocusChanged.addListener(on);
    timer = setTimeout(done, ms);       // a missed event only keeps the hidden start window that much longer
    // The event can come before this listener (seen 2026-11-25: the start window then stayed its 1.5 s): 250 ms on,
    // well after Hyprland mapped the window, a window that says it has the focus counts as shown.
    setTimeout(() => chrome.windows.get(winId).then((w) => { if (w.focused) done(); }, done), 250);
  });
}
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (shared && info.url && info.url.includes(START_PAGE)) absorbStart();
  if (tabWins.has(tab.windowId) && ("status" in info || "url" in info || "title" in info || "audible" in info)) {
    if (tab.windowId === front) pushState();
    if ("url" in info || "title" in info) persist();
  }
});

// target=_blank clicks (cs.js) and window.open without features, from a web app or a tab.
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || !sender.tab) return;
  // newtab.js: the search pill and mic open the address editor (bar.py); "Continue with this tab"
  if (m.ntp === "edit" || m.ntp === "mic") { barSend({ t: "edit", mic: m.ntp === "mic" }); return; }
  if (m.ntp === "switch") { if (tabWins.has(m.id)) showTab(m.id); return; }
  if (m.ntp === "last") { lastTab(sender.tab.windowId).then(reply, () => reply(null)); return true; }
  if (m.ready) { reply({ load: sender.tab.windowId === front && !quiet.has(sender.tab.windowId) }); return; }   // restore.js
  // cs.js: is this a web app window, and which site is the app's (the site of the first page it showed)
  if (m.ctx) { appSiteOf(sender.tab.windowId, sender.url).then((site) => reply({ appSite: site }), () => reply({ appSite: null })); return true; }
  // geo.js through cs.js: a site wants the location. The phone asks the owner (first time) and answers; the origin
  // comes from Chromium (sender), never from the page.
  if (m.geo) {
    let u; try { u = new URL(sender.url || sender.tab.url); } catch { reply({ ok: false, code: "bad" }); return; }
    fetch("http://127.0.0.1:7777/api/location/web", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ origin: u.origin, path: u.pathname, locate: !!m.geo.locate }) })
      .then((r) => r.json()).then(reply, () => reply({ ok: false, code: "unavailable" }));
    return true;
  }
  // notify.js through cs.js: a site asks for notification permission. The phone asks the owner on its own sheet (the
  // first time) and Chromium's setting for the site is set to the answer; the origin comes from Chromium (sender).
  // notify.js through cs.js: the page set its app badge (Badging API). The phone shows the count on the Home icon
  // of the web app that owns this address (shell/badges.mjs); a page that belongs to no web app sets nothing.
  if (typeof m.badge === "number") {
    let u; try { u = new URL(sender.url || sender.tab.url); } catch { return; }
    fetch("http://127.0.0.1:7777/api/badges", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ origin: u.origin, path: u.pathname, count: m.badge }) }).catch(() => {});
    return;
  }
  if (m.notifyAsk) { notifyAsk(sender).then(reply, () => reply({ state: "default" })); return true; }
  // cs.js's "This app is for Android" sheet: is Waydroid there, with which store, is the app installed; Install/Open
  // hands the package to Android (open-host, which checks it). Only a tab or web app page asks (sender.tab).
  if (m.androidApp && typeof m.androidApp.pkg === "string") {
    openHost({ android: { pkg: m.androidApp.pkg.slice(0, 200), install: !!m.androidApp.install } }).then((r) => reply(r || {}), () => reply({}));
    return true;
  }
  if ("fs" in m) { if (sender.tab.windowId === front) barSend({ t: "fs", on: !!m.fs }); return; }
  if ("color" in m) { pageColor(sender.tab, m.color); return; }                                             // color.js
  if (m.navState && sender.tab) {
    navStates.set(sender.tab.id, { back: !!m.navState.back, fwd: !!m.navState.fwd });
    if (sender.tab.windowId === front) pushState();
    return;
  }
  if (m.webShare && sender.tab) {
    const payload = { t: "share", url: m.webShare.url || "", title: m.webShare.title || "", text: m.webShare.text || "" };
    if (bar) { barSend(payload); reply({ ok: true }); }
    else { openHost({ share: payload }).then((r) => reply({ ok: !!(r && r.ok) }), () => reply({ ok: false })); return true; }
    return;
  }
  // cs.js: the shell's Back (Alt+Left) on a page with no history behind it closes the app: home, like Android
  // Through the native host (open-host, in every profile), which sends phone-server's token: this worker cannot read
  // it, and its own fetch carried this extension's Origin, which the server refuses for /api/navigate (403, so Back
  // at a web app's first page did nothing; issue eddb63be, 2026-11-03).
  if (m.home) { openHost({ home: true }); return; }
  // cs.js: whether a Back here would leave the app (no page behind it), at each load and history change. Passed on to
  // bar.py, which finds the Hyprland window, only when it flips for that window (cs.js restarts on every load);
  // phone-shell.py shows Android's predictive back to home there while it is true (ui lane, 2026-11-03).
  if ("backRoot" in m) { if (!tabWins.has(sender.tab.windowId)) sendRoot(sender.tab, !!m.backRoot); return; }
  if (m.open && isWeb(m.open)) linkFrom(sender.tab.windowId, m.open, null);
});

async function lastTab(self) {
  const wins = (await ordered()).filter((w) => w.id !== self && isWeb(tabUrl(w.tabs[0])));
  const w = wins.find((x) => x.id === lastFront) || wins[wins.length - 1];
  if (!w) return null;
  const t = w.tabs[0];
  return { id: w.id, url: tabUrl(t), title: tabTitle(t), thumb: (thumbs.get(w.id) || {}).b || null };
}

// Status bar colour (color.js reports the page's colour when it changes): bar.py finds the Hyprland window
// by its title and tells phone-shell.py, which colours the status bar for that window only. Sent again when
// the title changes, so a report that came before Hyprland had the new title still finds its window. host: a web
// app's window is also found by its class (chrome-<host>_...) when the title does not match yet (a page still
// loading, issue #565).
const colors = new Map();     // window id -> "#rrggbb", the page's colour as last reported
const hosts = new Map();      // window id -> the reporting page's host
async function pageColor(tab, color) {
  if (!/^#[0-9a-f]{6}$/i.test(color || "")) return;
  colors.set(tab.windowId, color);
  try { hosts.set(tab.windowId, new URL(tab.url || tab.pendingUrl || "").host); } catch { hosts.delete(tab.windowId); }
  sendColor(tab.windowId, tab.title);
}
async function sendColor(win, title) {
  if (!bar || !colors.has(win)) return;
  const w = await chrome.windows.get(win).catch(() => null);
  if (w) barSend({ t: "color", color: colors.get(win), title: title || "", host: hosts.get(win) || "", tab: tabWins.has(win), focused: !!w.focused });
}
chrome.tabs.onUpdated.addListener((id, info, tab) => { if ("title" in info && colors.has(tab.windowId)) sendColor(tab.windowId, tab.title); });
chrome.windows.onRemoved.addListener((id) => { colors.delete(id); hosts.delete(id); roots.delete(id); });
const roots = new Map();      // web app window id -> the last backRoot sent for it (bar.py page_root)
async function sendRoot(tab, root) {
  const win = tab.windowId;
  if (!bar || roots.get(win) === root) return;
  roots.set(win, root);
  let host = ""; try { host = new URL(tab.url || tab.pendingUrl || "").host; } catch { /* no URL yet */ }
  const w = await chrome.windows.get(win).catch(() => null);
  if (w) barSend({ t: "backroot", root, title: tab.title || "", host, tab: false, focused: !!w.focused });
  else roots.delete(win);     // never sent: the next report must not be taken as a repeat
}

async function linkFrom(srcWin, url, newTabId) {
  if (!shared) {                         // per-app profile: the phone decides (default browser or app)
    const r = await openHost({ url, from: "app" });
    if (r && newTabId !== null) chrome.tabs.remove(newTabId).catch(() => {});
    return;
  }
  if (newTabId !== null) chrome.tabs.remove(newTabId).catch(() => {});
  await routeOrTab(url, srcWin);
}

chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  let sw, dw;
  try {
    sw = await chrome.windows.get((await chrome.tabs.get(d.sourceTabId)).windowId);
    dw = await chrome.windows.get((await chrome.tabs.get(d.tabId)).windowId);
  } catch { return; }
  if (dw.type !== "normal") return;               // page popups (sign-in windows) keep their opener
  if (sw.type !== "app" && !tabWins.has(sw.id)) return;
  if (isWeb(d.url)) linkFrom(sw.id, d.url, d.tabId);
  // about:blank first (window.open() then a URL): absorbNormal takes the window when it settles
});

// ---- focus, and minimizing windows that are off screen ----------------------------------------------

// bar.py knows from Hyprland which windows are on screen. When a window has been off screen for a
// while it asks {t: "minimize", title, keep}: the windows with that title (Hyprland's title is the
// page title here too) are minimized, unless focused, audible, a page's own popup, or the same
// title is also on screen (keep); audible ones only while the screen is dark (dark, #124). Minimized, Chromium treats their pages as hidden (no drawing,
// timers throttled); a focus from Hyprland brings them back.
chrome.windows.onFocusChanged.addListener(async (id) => {
  await stateReady;
  if (!shared || id === chrome.windows.WINDOW_ID_NONE || quiet.has(id)) return;
  winUsed.set(id, Date.now());
  if (tabWins.has(id)) { if (id !== front) { front = id; save(); persist(); } loadIfPlaceholder(id); pushState(); }
});

async function minimize(title, keep, dark) {
  if (!title || (keep || []).includes(title)) return;
  for (const w of await chrome.windows.getAll({ populate: true }).catch(() => [])) {
    if (w.type !== "app" && !tabWins.has(w.id)) continue;           // never a page's popup
    if (w.focused || w.state === "minimized" || !w.tabs[0] || w.tabs[0].title !== title) continue;
    // Audible windows stay unless the screen is dark (AOD or off, #124): minimized, Chromium drops a hidden video's
    // track and keeps its sound, so the video core powers down. An audible call page (keepLoaded) always stays.
    if (w.tabs.some((t) => t.audible) && (!dark || w.tabs.some(keepLoaded))) continue;
    await chrome.windows.update(w.id, { state: "minimized" }).catch(() => {});
  }
  trimIdle().catch(() => {});
}

// Low memory (issue #261): before phone-memd would end the whole browser (every tab and web app is one
// process tree), it asks through the bar for {t: "discard"}. Every tab and web app window that is not focused
// and not playing sound is discarded by Chromium itself (chrome.tabs.discard): its renderer ends, the window,
// address, title and history stay, and the page loads again when it comes to the front. Placeholders hold no
// page already.
// Pages that must stay loaded to ring for an incoming call (docs/CALLS.md) are never discarded, by this
// or by Chromium's own memory saver (autoDiscardable false, set when such a page loads).
const KEEP_LOADED = /^https:\/\/voice\.google\.com\//;
const keepLoaded = (t) => KEEP_LOADED.test(t.pendingUrl || t.url || "");
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status === "complete" && keepLoaded(tab) && tab.autoDiscardable !== false) chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
});
// ---- calls: the Google Voice bridge (voice-call.js, docs/CALLS.md) --------------------------------------------
// The page's call state goes to the phone's call framework (POST /api/calls/provider/voice; phone-server takes this
// extension's origin on that route only). Actions come back through the bar socket ({t: "call"}) and go to the
// Voice tab, which presses Voice's own buttons. Several Voice tabs: the one with a call, else the first.
const VOICE_PAGE = /^https:\/\/voice\.google\.com\//;
const voiceState = new Map();     // tab id -> last report
chrome.runtime.onMessage.addListener((m, sender) => {
  if (!m || !m.voiceCall || !sender.tab || !VOICE_PAGE.test(sender.url || "")) return;
  voiceState.set(sender.tab.id, m.voiceCall);
  fetch("http://127.0.0.1:7777/api/calls/provider/voice", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...m.voiceCall, tab: sender.tab.id }) }).catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => {
  if (!voiceState.delete(id)) return;
  fetch("http://127.0.0.1:7777/api/calls/provider/voice", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: "none", gone: true, tab: id }) }).catch(() => {});
});
async function voiceAction(a) {
  const tabs = await chrome.tabs.query({ url: "https://voice.google.com/*" }).catch(() => []);
  const busy = tabs.find((t) => (voiceState.get(t.id) || {}).state && voiceState.get(t.id).state !== "none");
  const tab = busy || tabs[0];
  if (!tab) return;
  if (tab.discarded) await chrome.tabs.reload(tab.id).catch(() => {});
  chrome.tabs.sendMessage(tab.id, { voiceAction: a }).catch(() => {});
}

async function discardHidden(all = false) {
  let n = 0;
  for (const w of await chrome.windows.getAll({ populate: true }).catch(() => [])) {
    if ((!all && w.focused) || (w.type !== "app" && !tabWins.has(w.id))) continue;
    for (const t of w.tabs || []) {
      if (t.discarded || t.audible || keepLoaded(t) || placeholder(t.pendingUrl || t.url)) continue;
      if (await chrome.tabs.discard(t.id).catch(() => null)) n++;
    }
  }
  console.log("discarded", n, all ? "(all off-screen)" : "(hidden)");
}

// Keep memory bounded across long sessions: when more than MAX_LOADED_TABS windows have live renderers,
// discard minimized background windows that have been idle for IDLE_DISCARD_MS (never focused, audible,
// or keepLoaded like Google Voice). Runs opportunistically when windows are minimized — zero idle wakeups.
async function trimIdle() {
  const now = Date.now();
  const wins = await chrome.windows.getAll({ populate: true }).catch(() => []);
  const live = [];
  for (const w of wins) {
    if (w.type !== "app" && !tabWins.has(w.id)) continue;
    const t = w.tabs && w.tabs[0];
    if (!t || t.discarded || placeholder(t.pendingUrl || t.url)) continue;
    live.push({ w, t, used: winUsed.get(w.id) || 0 });
  }
  if (live.length <= MAX_LOADED_TABS) return;
  let remaining = live.length;
  for (const { w, t, used } of live.sort((a, b) => a.used - b.used)) {
    if (remaining <= MAX_LOADED_TABS) break;
    if (w.focused || w.state !== "minimized" || t.audible || keepLoaded(t)) continue;
    if (used && now - used < IDLE_DISCARD_MS) continue;
    if (await chrome.tabs.discard(t.id).catch(() => null)) remaining--;
  }
}

chrome.windows.onRemoved.addListener(async (id) => {
  await stateReady;
  thumbs.delete(id);
  closingWins.delete(id);
  winUsed.delete(id);
  if (!tabWins.delete(id)) return;
  if (front === id) front = null;
  save();
  frontTab().then(() => pushState());
});
chrome.tabs.onRemoved.addListener((id) => { navStates.delete(id); });

// ---- notification permission on the phone's sheet (notify.js, shell/webnotify.mjs) ---------------------------------
// The answers live in the shell (per site); Chromium's own content setting for each site is made to match, so pages,
// service workers and push all see the same permission and Chromium never shows its own prompt for it. The whole
// list comes from bar.py at its start and after a change in Settings ({t: "notify", rules: {origin: allow|deny}}).
async function setNotifyRule(origin, access) {
  try { await chrome.contentSettings.notifications.set({ primaryPattern: origin + "/*", setting: access === "allow" ? "allow" : "block" }); }
  catch (e) { console.warn("notification rule", origin, e && e.message); }
}
async function notifyAsk(sender) {
  let u;
  try { u = new URL(sender.url || sender.tab.url); } catch { return { state: "denied" }; }
  if (!/^https?:$/.test(u.protocol)) return { state: "denied" };
  const r = await fetch("http://127.0.0.1:7777/api/web-notify/ask", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ origin: u.origin, path: u.pathname }) }).then((x) => x.json()).catch(() => null);
  const state = r && (r.state === "granted" || r.state === "denied") ? r.state : "default";
  if (state !== "default") await setNotifyRule(u.origin, state === "granted" ? "allow" : "deny");
  return { state };
}
async function syncNotify(rules) {
  if (!rules || typeof rules !== "object") return;
  try { await chrome.contentSettings.notifications.clear({}); } catch { /* none set */ }
  for (const [origin, access] of Object.entries(rules)) if (isWeb(origin)) await setNotifyRule(origin, access);
}

// ---- ad blocking --------------------------------------------------------------------------------
// uBlock Origin Lite comes from the Chrome Web Store through the system policy
// (/etc/chromium/policies/managed/phone.json, installation_mode normal_installed: kept up to date by Chromium,
// cannot be removed, can be switched off). The menu's "Block ads" enables or disables it (docs/BROWSER.md).
const UBOL_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh";
// Asked once and kept until it changes: sendState runs at every step of a page load, and used to ask Chromium for
// this, the autoplay setting, the bookmark and every window each time (five calls a push, 2026-11-25).
let adblockKnown;                            // undefined: not asked yet
async function adblockOn() {                 // true, false, or null when it is not installed
  if (adblockKnown === undefined) {
    const e = await chrome.management.get(UBOL_ID).catch(() => null);
    adblockKnown = e ? e.enabled : null;
  }
  return adblockKnown;
}
for (const ev of ["onEnabled", "onDisabled", "onInstalled", "onUninstalled"]) {
  chrome.management[ev].addListener(() => { adblockKnown = undefined; pushState(); });
}

// ---- muted autoplay ----------------------------------------------------------------------------------
// autoplay.js runs in the page's own world in every frame while "pauseAutoplay" is on (default). It is
// a registered content script, so turning the setting off removes it from pages entirely; the
// registration persists across browser runs.
const AUTOPLAY_ID = "phone-autoplay";
let autoplayKnown;                           // undefined: not read yet (kept like adblockKnown)
async function autoplayPaused() {
  if (autoplayKnown === undefined) autoplayKnown = (await chrome.storage.local.get("pauseAutoplay").catch(() => ({}))).pauseAutoplay !== false;
  return autoplayKnown;
}
chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && ch.pauseAutoplay) autoplayKnown = undefined; });
async function applyAutoplay() {
  const on = await autoplayPaused();
  const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [AUTOPLAY_ID] }).catch(() => [])).length > 0;
  if (on && !have) {
    await chrome.scripting.registerContentScripts([{ id: AUTOPLAY_ID, js: ["autoplay.js"], matches: ["http://*/*", "https://*/*"],
      allFrames: true, runAt: "document_start", world: "MAIN", persistAcrossSessions: true }]).catch((e) => console.warn("autoplay", e));
  } else if (!on && have) {
    await chrome.scripting.unregisterContentScripts({ ids: [AUTOPLAY_ID] }).catch(() => {});
  }
  return on;
}

// ---- the bar ----------------------------------------------------------------------------------------

let modeKnown;
const whenModeKnown = new Promise((r) => { modeKnown = r; });

let barBackoff = 500;
function connectBar() {
  let port;
  try { port = chrome.runtime.connectNative(BAR_HOST); } catch { shared = false; modeKnown(); return; }
  bar = port;
  roots.clear();              // a new bar.py (and phone-shell behind it) starts with no backRoot: send each one again
  port.onMessage.addListener((m) => {
    barBackoff = 500;
    if (!shared) { shared = true; modeKnown(); absorbStart(); chrome.windows.getAll().then((ws) => ws.forEach((w) => w.type === "normal" && !w.incognito && absorbNormal(w))); }
    onBar(m).catch((e) => console.warn("bar command", m && m.t, e));
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    if (bar === port) bar = null;
    if (shared === null) { shared = false; modeKnown(); return; }     // no host: a per-app profile
    if (err && !shared) return;
    const wait = barBackoff;
    barBackoff = Math.min(5000, barBackoff * 2);
    setTimeout(connectBar, wait);                                      // bar.py ended: start it again with backoff
  });
}

function barSend(m) { if (bar) { try { bar.postMessage(m); } catch { /* closed */ } } }

let pushTimer = null;
function pushState() { clearTimeout(pushTimer); pushTimer = setTimeout(sendState, 40); }
let markKnown = {};          // { url, marked }: whether the page in front is bookmarked, until a bookmark changes

async function sendState() {
  if (!bar) return;
  const t = await frontTab();
  const count = tabWins.size;
  if (!t) { barSend({ t: "state", tab: null, count, canReopen: closedTabs.length > 0 }); return; }
  const url = tabUrl(t), held = !!placeholder(t.pendingUrl || t.url);
  let marked = false;
  if (isWeb(url)) {
    if (markKnown.url !== url) markKnown = { url, marked: (await chrome.bookmarks.search({ url }).catch(() => [])).length > 0 };
    marked = markKnown.marked;
  }
  const nav = navStates.get(t.id);
  const extOwn = url.startsWith("chrome-extension://" + chrome.runtime.id + "/") || url === "about:blank";
  barSend({ t: "state", tab: { id: t.id, win: t.windowId, url, title: tabTitle(t), loading: !held && t.status === "loading", audible: !!t.audible,
    canGoBack: nav ? nav.back : !extOwn, canGoForward: nav ? nav.fwd : false },
    count, desktop: isDesktop(t), bookmarked: marked, autoplayPaused: await autoplayPaused(), adblock: await adblockOn(),
    canReopen: closedTabs.length > 0 });
}

// ---- pictures of the tabs (the tab grid, bar.py) ---------------------------------------------------------------
// Owner 2026-11-25: the tabs view shows "live preview thumbnails of each tab, like Chrome on iOS and Android". A tab's
// picture is taken when the tab is left (another tab comes to the front, a new tab opens) and when the tab grid opens
// (the tab in front; the grid shows first and gets the picture after), never on a timer and never while a page just
// sits there. One chrome.tabs.captureVisibleTab, cut to the top of the page and scaled to THUMB_W in this worker, kept
// as a base64 JPEG (15 to 30 kB). bar.py holds each as one texture and asks only for the ones it does not have
// ({t: "tabs", have}). The pictures of the open tabs are also kept in chrome.storage.local by address (th_<hash>), so
// tabs restored after a browser stop show their pages in the grid before they load again.
const THUMB_W = 360, THUMB_H = 382;       // bar.py Thumb.ASPECT (1.06); a card is about 180 px wide, 490 panel px
const SNAP_WAIT_MS = 160;                 // the longest a tab switch waits for the capture of the tab being left
const SNAP_FRESH_MS = 3000;               // a picture this new is not taken again (grid opened, then a card tapped)
const OWN_PAGES = chrome.runtime.getURL("");
const snapping = new Set();
const closingWins = new Set();            // windows the owner is closing: no picture of those
const thumbKey = (url) => {               // FNV-1a of the address: the storage key of its picture
  let h = 2166136261;
  for (let i = 0; i < url.length; i++) { h ^= url.charCodeAt(i); h = Math.imul(h, 16777619); }
  return "th_" + (h >>> 0).toString(36) + "_" + url.length;
};
// snap(winId) -> { got, done }: got resolves when the capture itself is back (the window may change after that),
// done with the new picture { b, tv, url } or null (nothing to capture, or the one kept is fresh).
function snap(winId) {
  let taken;
  const got = new Promise((r) => { taken = r; });
  const done = doSnap(winId, taken).catch(() => null).finally(taken);
  return { got, done };
}
async function doSnap(winId, taken) {
  if (snapping.has(winId) || closingWins.has(winId) || !tabWins.has(winId)) return null;
  const old = thumbs.get(winId);
  if (old && Date.now() - old.tv < SNAP_FRESH_MS) return null;
  const t = await tabOf(winId);
  const url = t ? tabUrl(t) : "";
  // not chrome:// pages (not allowed), not a placeholder or a discarded page (nothing drawn)
  if (!t || t.discarded || placeholder(t.pendingUrl || t.url) || !(isWeb(url) || url.startsWith(OWN_PAGES))) return null;
  snapping.add(winId);
  let bmp = null;
  try {
    const data = await chrome.tabs.captureVisibleTab(winId, { format: "jpeg", quality: 80 });
    taken();
    bmp = await createImageBitmap(await (await fetch(data)).blob());
    const sw = bmp.width, sh = Math.min(bmp.height, Math.round(sw * THUMB_H / THUMB_W));     // the top of the page
    const c = new OffscreenCanvas(THUMB_W, Math.max(1, Math.round(THUMB_W * sh / sw)));
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "medium";
    g.drawImage(bmp, 0, 0, sw, sh, 0, 0, c.width, c.height);
    const buf = new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: 0.75 })).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    const th = { b: btoa(s), tv: Date.now(), url };
    if (!tabWins.has(winId)) return null;                     // closed meanwhile
    thumbs.set(winId, th);
    if (isWeb(url)) {
      if (old && old.url !== url) chrome.storage.local.remove(thumbKey(old.url)).catch(() => {});
      chrome.storage.local.set({ [thumbKey(url)]: { u: url, b: th.b, at: th.tv } }).catch(() => {});
    }
    return th;
  } finally {
    snapping.delete(winId);
    if (bmp) try { bmp.close(); } catch { /* closed */ }
  }
}
// The kept pictures of these addresses (url -> { b, tv, url }); every other kept picture is removed (tabs closed
// since). Once per browser run, at the restore.
async function storedThumbs(urls) {
  const all = await chrome.storage.local.get(null).catch(() => ({}));
  const keep = new Set(urls), out = new Map(), gone = [];
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith("th_")) continue;
    if (v && v.b && keep.has(v.u)) out.set(v.u, { b: v.b, tv: v.at || 1, url: v.u });
    else gone.push(k);
  }
  if (gone.length) chrome.storage.local.remove(gone).catch(() => {});
  return out;
}
// A tab closed by the owner (the grid's x or swipe, Close all): its kept picture goes too.
function forgetThumb(winId) {
  closingWins.add(winId);
  const th = thumbs.get(winId);
  thumbs.delete(winId);
  if (th && isWeb(th.url)) chrome.storage.local.remove(thumbKey(th.url)).catch(() => {});
}

// A site's favicon as base64 PNG (Chromium's own favicon store), for tab cards without a picture of their page: a
// tab restored from last time has not drawn yet. Never a letter tile (the owner, 2026-11-18).
const favCache = new Map();
async function favicon(url) {
  if (!isWeb(url)) return null;
  const key = new URL(url).host;
  if (favCache.has(key)) return favCache.get(key);
  let b64 = null;
  try {
    const buf = new Uint8Array(await (await fetch(chrome.runtime.getURL("/_favicon/?pageUrl=" + encodeURIComponent(url) + "&size=64"))).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    b64 = btoa(s);
  } catch { /* none */ }
  if (favCache.size > 200) favCache.clear();
  favCache.set(key, b64);
  return b64;
}
const localUrl = (u) => /^https?:\/\/(localhost|127\.|\[::1\]|10\.|192\.168\.)/.test(u || "");

// Address bar text -> URL, or null for a search.
function toUrl(text) {
  const s = text.trim();
  if (/^(https?|file|chrome|about|view-source):/i.test(s)) return s;
  if (/\s/.test(s)) return null;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/.*)?$/i.test(s)) return "http://" + s;
  if (/^[^\s/?#]+\.[a-z][a-z0-9-]{1,62}(:\d+)?([/?#].*)?$/i.test(s)) return "https://" + s;
  return null;
}

async function suggest(q) {
  const items = [];
  const seen = new Set();
  const add = (it) => { const k = it.url || it.kind + it.title; if (!seen.has(k)) { seen.add(k); items.push(it); } };
  q = q.trim();
  if (!q) {
    // not Chromium's own stock entry (the Web Store), which a new profile lists before any site was visited
    for (const s of (await chrome.topSites.get().catch(() => [])).filter((x) => !localUrl(x.url) && !x.url.startsWith("https://chrome.google.com/webstore")).slice(0, 8)) add({ kind: "top", title: s.title, url: s.url });
    return items;
  }
  const u = toUrl(q);
  add(u ? { kind: "go", title: q, url: u } : { kind: "search", title: q });
  const low = q.toLowerCase();
  for (const w of await ordered()) {
    const t = w.tabs[0];
    if (w.id !== front && (tabTitle(t).toLowerCase().includes(low) || tabUrl(t).toLowerCase().includes(low)))
      add({ kind: "tab", title: tabTitle(t), url: tabUrl(t), id: w.id });
  }
  // Bookmarks and history are asked for together. History is ranked as an address bar ranks it: a site whose name
  // starts with what was typed comes first ("wik" finds wikipedia.org before a page that only mentions it; its home
  // page before its inner pages), then pages typed or visited often, with a little for the last three days. Before
  // 2026-11-25 it was typed and visit counts only, so a much-visited page that merely contained the letters won.
  const [marks, hist] = await Promise.all([chrome.bookmarks.search(q).catch(() => []),
    chrome.history.search({ text: q, maxResults: 60, startTime: 0 }).catch(() => [])]);
  const now = Date.now();
  const score = (h) => {
    let host = "", path = "/";
    try { const p = new URL(h.url); host = p.hostname.replace(/^(www|m|mobile)\./, ""); path = p.pathname + p.search; } catch { /* not a URL */ }
    return (host.startsWith(low) ? 1000 + (path === "/" ? 200 : 0) : host.includes(low) ? 150 : 0)
      + Math.min(200, (h.typedCount || 0) * 20) + Math.min(100, (h.visitCount || 0) * 2)
      + (now - (h.lastVisitTime || 0) < 3 * 864e5 ? 30 : 0);
  };
  const ranked = hist.map((h) => ({ h, s: score(h) })).sort((a, b) => b.s - a.s);
  // a site that starts with the typed text goes right under the first row, ready for one tap
  if (ranked.length && ranked[0].s >= 1000) add({ kind: "history", title: ranked[0].h.title || ranked[0].h.url, url: ranked[0].h.url });
  for (const b of marks.filter((b) => b.url).slice(0, 3)) add({ kind: "bookmark", title: b.title, url: b.url });
  for (const { h } of ranked.slice(0, 8)) add({ kind: "history", title: h.title || h.url, url: h.url });
  if (u) add({ kind: "search", title: q });
  return items.slice(0, 10);
}

// What "Add to Home screen" needs from the page in front: its web manifest and icons, read in the page's own (signed
// in) context. The icons (manifest icons, apple-touch-icon, link rel=icon, as the live page has them) go to the shell
// with the rest; shell/webapps.mjs inspect() measures them next to the ones it finds itself and picks the best.
async function pageInfo(tab) {
  let info = { url: tab.url, title: tab.title, icons: [] };
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      const q = (s) => document.querySelector(s);
      const m = q('link[rel~="manifest"]');
      const icons = [...document.querySelectorAll('link[rel~="icon"], link[rel~="apple-touch-icon"], link[rel~="apple-touch-icon-precomposed"]')]
        .filter((l) => /^https?:/.test(l.href)).slice(0, 12)
        .map((l) => ({ url: l.href, size: Math.max(0, ...String(l.sizes && l.sizes.value || "").split(/\s+/).map((x) => parseInt(x, 10) || 0)),
          src: /apple/i.test(l.rel) ? "apple" : "icon" }));
      return { manifest: m ? m.href : null, themeColor: q('meta[name="theme-color"]')?.content || null, icons,
        appName: q('meta[name="application-name"]')?.content || q('meta[name="apple-mobile-web-app-title"]')?.content || null };
    } });
    info = { ...info, ...(r?.result || {}) };
  } catch { /* chrome:// page */ }
  if (info.manifest) {
    try {
      const mf = await (await fetch(info.manifest, { credentials: "include" })).json();
      const start = new URL(mf.start_url || info.url, info.manifest).href;
      info.startUrl = new URL(start).origin === new URL(info.url).origin ? start : info.url;
      info.scope = new URL(mf.scope || ".", new URL(mf.start_url || info.url, info.manifest)).href;
      info.name = mf.short_name || mf.name || info.appName || info.title;
      info.display = mf.display || null;
      info.themeColor = mf.theme_color || info.themeColor;
      info.background = mf.background_color || null;
      const man = [];
      for (const ic of Array.isArray(mf.icons) ? mf.icons : []) {
        try {
          const sizes = String(ic.sizes || "").split(/\s+/).map((x) => parseInt(x, 10) || 0);
          if (/\bmonochrome\b/.test(ic.purpose || "") && !/\b(any|maskable)\b/.test(ic.purpose || "")) continue;   // a one-colour glyph
          man.push({ url: new URL(ic.src, info.manifest).href, size: Math.max(0, ...sizes), src: "manifest" });
        } catch { /* bad src */ }
      }
      info.icons = [...man.slice(0, 12), ...info.icons];
    } catch { /* no manifest or not JSON */ }
  }
  if (!info.name) info.name = info.appName || info.title || new URL(info.url).hostname;
  return info;
}

const RULE_TYPES = ["main_frame", "sub_frame", "xmlhttprequest", "script", "stylesheet", "image", "media", "font", "ping", "websocket", "other"];
// Two session rules carry the desktop headers for the listed sites: requests to the site (its pages and frames), and
// everything those pages load (initiator). Priority 2: they win over mobileHints for the same headers.
const DESK_RULES = [1000000002, 1000000003];
async function desktopRules() {
  await desktopReady;
  const domains = [...desktopSites].filter(Boolean);
  const action = { type: "modifyHeaders", requestHeaders: [
    { header: "user-agent", operation: "set", value: DESKTOP_UA },
    { header: "sec-ch-ua-mobile", operation: "set", value: "?0" },
    { header: "sec-ch-ua-platform", operation: "set", value: '"Linux"' }] };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DESK_RULES, addRules: domains.length ? [
      { id: DESK_RULES[0], priority: 2, action, condition: { requestDomains: domains, resourceTypes: ["main_frame", "sub_frame"] } },
      { id: DESK_RULES[1], priority: 2, action, condition: { initiatorDomains: domains, resourceTypes: RULE_TYPES } }] : [] });
  } catch (e) { console.warn("desktop sites:", e && e.message); }
}
async function setDesktop(tab, on) {
  const site = siteOf(tab.url);
  if (!site) return;
  if (on) desktopSites.add(site); else desktopSites.delete(site);
  await chrome.storage.local.set({ desktopSites: [...desktopSites] }).catch(() => {});
  await desktopRules();
  // every open tab or window of that site: the desktop site lays out at the window's own width, the phone site at PHONE_WIDTH
  for (const x of await chrome.tabs.query({}).catch(() => [])) {
    if (siteOf(x.url) !== site) continue;
    await fitNarrow(x.id);
    if (x.id !== tab.id) chrome.tabs.reload(x.id).catch(() => {});
  }
  await chrome.tabs.reload(tab.id);
}

// Mobile client hints on every request (ua.js does the script side and says why): Chromium on Linux sends
// Sec-CH-UA-Mobile ?0 and Sec-CH-UA-Platform "Linux" whatever --user-agent says, and x.com answered those with its
// desktop site (owner 2026-11-14). Chrome on Android's values instead. The high-entropy hints a site asks for go the
// same way. Session rules end with the browser; every worker start sets them again. Tab ids stay far below this id.
const HINTS_RULE = 1000000001;
async function mobileHints() {
  const set = (header, value) => ({ header, operation: "set", value });
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [HINTS_RULE], addRules: [{
      id: HINTS_RULE, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [
        set("sec-ch-ua-mobile", "?1"), set("sec-ch-ua-platform", '"Android"'), set("sec-ch-ua-platform-version", '"14.0.0"'),
        set("sec-ch-ua-model", '"OnePlus 10T"'), set("sec-ch-ua-arch", '""'), set("sec-ch-ua-bitness", '""'),
        set("sec-ch-ua-form-factors", '"Mobile"')] },
      condition: { resourceTypes: RULE_TYPES } }] });
  } catch (e) { console.warn("mobile client hints:", e && e.message); }
}

// Phone width (#202, browser2 2026-11-18). Pages lay out at the window's width in CSS px: the panel's 1080 px over
// Chromium's scale, which is Settings > Display size times Text size (Chromium on Linux multiplies the Wayland scale by
// GTK's text-scaling-factor, which appearance.mjs sets): 2.0 x 1.15 gives 2.3125 and a 468 px page, 2.0 x 1.0 a 540 px
// one. Chrome on Android gives a phone 360 to 480 px; past that many sites switch to their tablet layout. So a page
// wider than PHONE_WIDTH is zoomed down to it (540 / 480 = 112.5%), in tabs and web app windows. Only in portrait (a
// turned phone gets the wide layout, as on Android), never for a tab on "Desktop site". Set again at every main-frame
// commit and window resize. (x.com's side rail at 2.0 was its reading of screen.width, not the page width: ua.js.)
// The width can be changed for testing: {"width": N} on the bar socket (phoneWidth in chrome.storage.local, 0 = default).
const PHONE_WIDTH = 480, DESKTOP_WIDTH = 980;
let phoneWidth = PHONE_WIDTH;
chrome.storage.local.get("phoneWidth").then((r) => { if (r.phoneWidth > 0) phoneWidth = r.phoneWidth; }).catch(() => {});
// Per origin (Chromium keeps it in the profile), so the next page of that site, in any tab or web app, lays out at the
// phone width from its first frame. The origins zoomed that way are listed (phoneZoomed in chrome.storage.local), and
// only those are set back to 100% when the window gets narrow enough (a zoom the owner set is never touched). A tab on
// "Desktop site" gets its own zoom (980 px across) for itself only (per tab, which Chromium resets at each navigation, so it is set again at
// each commit). x.com is on the list from the start: a test on 2026-11-18 left it zoomed.
let zoomedOrigins = null;
async function zoomed() {
  if (!zoomedOrigins) zoomedOrigins = (await chrome.storage.local.get("phoneZoomed").catch(() => ({}))).phoneZoomed
    || { "https://x.com": 1, "https://twitter.com": 1 };
  return zoomedOrigins;
}
async function fitNarrow(tabId) {
  try {
    await desktopReady;
    const t = await chrome.tabs.get(tabId);
    const url = t.url || t.pendingUrl;
    if (!isWeb(url)) return;
    const w = await chrome.windows.get(t.windowId);
    const width = w.width || 0;
    if (!width || (w.height || 0) <= width) return;             // landscape: as it is
    const desk = isDesktop(t), origin = new URL(url).origin, list = await zoomed();
    // Desktop site: laid out at 980 px, the width Chrome on Android and Safari give it, and shown whole (zoomed out;
    // pinch to read), instead of a desktop layout cut off at the window's edge.
    // "No zoom of ours" is the profile's default zoom, not 100%: shell/chromium-scale.mjs sets a default above 100%
    // when Chromium's UI scale is lowered for its dialogs (#70), and the page's natural width is the window's over it.
    const def = (await chrome.tabs.getZoomSettings(tabId).catch(() => null))?.defaultZoomFactor || 1;
    const want = desk ? Math.max(0.25, Math.round(width / DESKTOP_WIDTH * 1000) / 1000)
      : width / def > phoneWidth + 1 ? Math.round(width / phoneWidth * 1000) / 1000 : def;
    if (want === def && !desk && !list[origin]) return;          // not ours to change
    if (Math.abs((await chrome.tabs.getZoom(tabId)) - want) < 0.004) return;
    if (desk) await chrome.tabs.setZoomSettings(tabId, { mode: "automatic", scope: "per-tab" });
    await chrome.tabs.setZoom(tabId, want);
    if (!desk && (want !== def) !== !!list[origin]) {
      if (want !== def) list[origin] = 1; else delete list[origin];
      chrome.storage.local.set({ phoneZoomed: list }).catch(() => {});
    }
  } catch { /* the tab or window went away */ }
}
async function fitAll() { for (const t of await chrome.tabs.query({}).catch(() => [])) fitNarrow(t.id); }
chrome.webNavigation.onCommitted.addListener((d) => { if (d.frameId === 0) { fitNarrow(d.tabId); noteAppSite(d); } });
// A web app window's site: the site of the first web page it committed (its start URL; --app=<url> opens nothing
// else first). cs.js asks for it to send links to other sites to the browser. Kept in chrome.storage.session, since
// the worker can be stopped and started again while the windows stay.
let appSites = null;          // window id -> site
// The registrable domain, roughly (no public suffix list): the last two labels, three for a two-letter country code
// under a short second level (co.uk, com.au). So mail.google.com and accounts.google.com are one site, google.com.
function regDomain(u) {
  let h; try { h = new URL(u).hostname.toLowerCase(); } catch { return ""; }
  if (/^[\d.]+$|:/.test(h)) return h;
  const p = h.split(".");
  const n = p.length >= 3 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3 ? 3 : 2;
  return p.slice(-n).join(".");
}
async function sites() {
  if (!appSites) appSites = new Map(Object.entries((await chrome.storage.session.get("appSites").catch(() => ({}))).appSites || {}).map(([k, v]) => [Number(k), v]));
  return appSites;
}
async function appSiteOf(win, url) {
  if (shared === null) await whenModeKnown;
  if (!shared || tabWins.has(win)) return null;
  const map = await sites();
  if (!map.has(win)) {
    const w = await chrome.windows.get(win).catch(() => null);
    if (!w || w.type !== "app" || !isWeb(url)) return null;
    map.set(win, regDomain(url));
    chrome.storage.session.set({ appSites: Object.fromEntries(map) }).catch(() => {});
  }
  return map.get(win) || null;
}
async function noteAppSite(d) {
  if (!isWeb(d.url)) return;
  const t = await chrome.tabs.get(d.tabId).catch(() => null);
  if (t) await appSiteOf(t.windowId, d.url).catch(() => {});
}
chrome.windows.onRemoved.addListener(async (id) => { const m = await sites(); if (m.delete(id)) chrome.storage.session.set({ appSites: Object.fromEntries(m) }).catch(() => {}); });
chrome.windows.onBoundsChanged.addListener(async (w) => {
  for (const t of await chrome.tabs.query({ windowId: w.id }).catch(() => [])) fitNarrow(t.id);
});

async function onBar(m) {
  await stateReady;
  const t = await frontTab();
  switch (m.t) {
    case "hello": pushState(); break;
    case "home": setHome(m.home); break;                     // bar.py: the new tab page from the shell's settings
    case "notify": await syncNotify(m.rules); break;         // bar.py: the notification answers from the shell (shell/webnotify.mjs)
    case "call": voiceAction(m.call || {}); break;           // shell/calls.mjs: an action for the Voice page
    case "agent": agentSnap(m.agent || {}); break;           // shell/agentuse.mjs: the phone-use agent reads the page in front
    case "open": {                                           // from the shell (POST /api/open, already routed)
      const target = isWeb(m.url) ? m.url : "";
      await newTab(target);
      restoreTabs(target, false);
      break;
    }
    case "openApp": await openApp(m); break;
    case "focusSite": await focusSite(m.site); break;
    case "front": {                                                     // the Browser tile: show the tab in front, or a new one
      if (t) await showTab(t.windowId);
      else {
        const back = await restoreTabs("", true);
        if (back === null) await newTab("");
      }
      break;
    }
    case "nav": {
      const u = toUrl(m.text);
      if (!t) { await newTab(u || ""); if (!u && m.text.trim()) { const n = await frontTab(); if (n) await chrome.search.query({ text: m.text.trim(), tabId: n.id }); } break; }
      if (u) await chrome.tabs.update(t.id, { url: u });
      else if (m.text.trim()) await chrome.search.query({ text: m.text.trim(), tabId: t.id });
      break;
    }
    case "newtab": await newTab(m.url || ""); if (m.edit) barSend({ t: "edit" }); break;      // newTab takes the old tab's picture itself
    case "back": if (t) await chrome.tabs.goBack(t.id).catch(() => {}); break;
    case "fwd": if (t) await chrome.tabs.goForward(t.id).catch(() => {}); break;
    case "reload": if (t) { if (placeholder(t.pendingUrl || t.url)) loadIfPlaceholder(t.windowId); else await chrome.tabs.reload(t.id); } break;
    case "stop": if (t) await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => window.stop() }).catch(() => {}); break;
    case "activate": await showTab(m.id); break;
    case "minimize": await minimize(m.title, m.keep, !!m.dark); break;
    case "pip": await pipCmd(m.pip || {}); break;        // phone-shell.py through bar.py: picture in picture (pip.js)
    case "discard": await discardHidden(!!m.all); break;   // phone-memd, low memory (issue #261)
    case "step": {      // swipe on the address bar: the next or previous tab
      const wins = await ordered();
      const i = wins.findIndex((w) => w.id === front), j = i + (m.dir > 0 ? 1 : -1);
      if (i >= 0 && j >= 0 && j < wins.length) await showTab(wins[j].id);
      break;
    }
    case "close": {
      const wins = await ordered();
      const closing = wins.find((w) => w.id === m.id);
      if (closing && closing.tabs && closing.tabs[0]) rememberClosed(tabUrl(closing.tabs[0]), tabTitle(closing.tabs[0]));
      forgetThumb(m.id);
      if (wins.length <= 1) await newTab("");                           // the browser stays, with a new tab
      else if (m.id === front) { const i = wins.findIndex((w) => w.id === m.id); await showTab(wins[i > 0 ? i - 1 : 1].id); }
      await chrome.windows.remove(m.id).catch(() => {});
      persist();
      break;
    }
    case "reopen": {
      const prev = closedTabs.pop();
      if (prev && isWeb(prev.url)) { save(); await newTab(prev.url); }
      else pushState();
      break;
    }
    case "closeall": {
      const wins = await ordered();
      for (const w of wins) if (w.tabs && w.tabs[0]) rememberClosed(tabUrl(w.tabs[0]), tabTitle(w.tabs[0]));
      for (const w of wins) forgetThumb(w.id);
      await newTab("");
      for (const w of wins) await chrome.windows.remove(w.id).catch(() => {});
      persist();
      break;
    }
    case "tabs": {
      // The list goes out at once with the pictures already taken (the grid used to wait 100 to 300 ms for a capture
      // first); bar.py says which pictures and icons it holds ("have": window id -> tv, "icons": hosts) and gets only
      // the others. Then the tab in front is captured as it is now and follows as {t: "thumb"}.
      const wins = await ordered();
      const have = m.have || {}, icons = new Set(m.icons || []);
      const list = await Promise.all(wins.map(async (w) => {
        const tab = w.tabs[0], url = tabUrl(tab), th = thumbs.get(w.id);
        let host = "";
        try { if (isWeb(url)) host = new URL(url).host; } catch { /* no host */ }
        const it = { id: w.id, title: tabTitle(tab) || url, url, host, active: w.id === front, audible: !!tab.audible, tv: th ? th.tv : 0 };
        if (th && have[w.id] !== th.tv) it.thumb = th.b;
        if (host && !icons.has(host)) it.icon = await favicon(url);
        return it;
      }));
      barSend({ t: "tabs", list });
      if (front !== null) {
        const id = front, th = await snap(id).done;
        if (th) barSend({ t: "thumb", id, tv: th.tv, thumb: th.b });
      }
      break;
    }
    case "suggest": barSend({ t: "suggest", q: m.q, items: await suggest(m.q || "") }); break;
    case "bookmark": {
      if (!t || !isWeb(t.url)) break;
      const found = await chrome.bookmarks.search({ url: t.url });
      if (found.length) await Promise.all(found.map((b) => chrome.bookmarks.remove(b.id)));
      else await chrome.bookmarks.create({ title: t.title || t.url, url: t.url });
      barSend({ t: "toast", text: found.length ? "Bookmark removed" : "Bookmarked" });
      pushState();
      break;
    }
    case "install": if (t && isWeb(t.url)) barSend({ t: "install", ...(await pageInfo(t)) }); else barSend({ t: "install", error: "This page cannot be added" }); break;
    case "find": {
      if (!t) break;
      const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, args: [m.q || "", !!m.back, !!m.fresh], func: pageFind }).catch(() => [null]);
      const f = (r && r.result) || { n: 0, i: 0 };
      // n and i: "3/12" in the find bar; a match found only the old way (window.find) has no count
      barSend({ t: "found", q: m.q, ok: f.n > 0 || !!f.old, ...(f.old ? {} : { n: f.n, i: f.i }) });
      break;
    }
    case "desktop": if (t && isWeb(t.url)) await setDesktop(t, !isDesktop(t)); pushState(); break;
    case "width": {      // testing: the page width web pages are zoomed to (see PHONE_WIDTH); 0 = the default
      phoneWidth = m.width > 0 ? m.width : PHONE_WIDTH;
      await chrome.storage.local.set({ phoneWidth: m.width > 0 ? m.width : 0 }).catch(() => {});
      await fitAll();
      break;
    }
    case "autoplay": {                     // the menu's switch: on = muted videos wait for a tap
      await chrome.storage.local.set({ pauseAutoplay: !!m.on });
      await applyAutoplay();
      if (t && isWeb(tabUrl(t))) await chrome.tabs.reload(t.id);
      pushState();
      break;
    }
    case "adblock": {                      // the menu's switch: on = uBlock Origin Lite filters every page
      await chrome.management.setEnabled(UBOL_ID, !!m.on).catch((e) => console.warn("adblock", e));
      if (t && isWeb(tabUrl(t))) await chrome.tabs.reload(t.id);
      pushState();
      break;
    }
    case "share": if (t) barSend({ t: "share", url: t.url, title: t.title }); break;
    case "states": {
      const wins = await chrome.windows.getAll({ populate: true });
      barSend({ t: "states", list: wins.map((w) => ({ id: w.id, type: w.type, state: w.state, focused: w.focused, tab: tabWins.has(w.id),
        title: (w.tabs[0]?.title || "").slice(0, 40), audible: w.tabs.some((x) => x.audible), discarded: w.tabs.some((x) => x.discarded) })) });
      break;
    }
    case "probe": {     // debugging (docs/BROWSER.md "Troubleshooting"): what each page sees, logged by bar.py
      const list = [];
      for (const w of await chrome.windows.getAll({ populate: true }).catch(() => [])) {
        const t = w.tabs && w.tabs[0];
        if (!t || !isWeb(t.url) || t.discarded || placeholder(t.url)) continue;
        const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, world: "MAIN", func: () => ({
          iw: innerWidth, vw: document.documentElement.clientWidth, dpr: devicePixelRatio, mobile: navigator.userAgentData?.mobile,
          platform: navigator.userAgentData?.platform, uaMobile: / Mobile /.test(navigator.userAgent), touch: navigator.maxTouchPoints,
          meta: document.querySelector('meta[name="viewport"]')?.content || null, ow: outerWidth, sw: screen.width, sh: screen.height,
          mq: ["(pointer: coarse)", "(pointer: fine)", "(hover: none)", "(any-pointer: fine)", "(any-hover: hover)", "(display-mode: standalone)"]
            .filter((q) => matchMedia(q).matches).join(" "), touchEv: "ontouchstart" in window }) }).catch(() => [null]);
        list.push({ win: w.id, type: w.type, width: w.width, zoom: await chrome.tabs.getZoom(t.id).catch(() => null),
          desktop: isDesktop(t), host: new URL(t.url).host, page: r && r.result });
      }
      barSend({ t: "probe", list });
      break;
    }
  }
}

// Find in page (bar.py's find bar). Runs inside the page (no closure), in this extension's own world there, which
// keeps the matches between calls. Every match is marked (CSS Custom Highlight API: no change to the page's DOM beyond
// one <style>), the current one in a stronger colour and scrolled into view, and the count goes back for "3/12", as
// Chrome on Android shows it. Before 2026-11-25 this was window.find(): one match selected, no count, no marks.
// q "": the marks go. fresh: the text was typed (start at the first match on screen); else step forward or back.
// A phrase that spans elements ("<b>foo</b>bar") is not matched node by node: window.find() still finds it (old: true).
function pageFind(q, back, fresh) {
  const S = globalThis.__phoneFind || (globalThis.__phoneFind = { q: "", ranges: [], i: -1 });
  const hl = globalThis.CSS && CSS.highlights;
  const wipe = () => { if (hl) { hl.delete("phone-find"); hl.delete("phone-find-cur"); } S.ranges = []; S.i = -1; S.q = ""; };
  if (!q) { wipe(); getSelection().removeAllRanges(); return { n: 0, i: 0 }; }
  if (!hl || typeof Highlight !== "function") return { old: window.find(q, false, back, true, false, true, false), n: 0, i: 0 };
  let built = false;
  if (q !== S.q || S.ranges.some((r) => r.collapsed)) {
    wipe();
    S.q = q;
    built = true;
    if (!document.getElementById("phone-find-style")) {
      const st = document.createElement("style");
      st.id = "phone-find-style";
      st.textContent = "::highlight(phone-find){background-color:#ffe066;color:#000}::highlight(phone-find-cur){background-color:#ff9632;color:#000}";
      (document.head || document.documentElement).append(st);
    }
    const low = q.toLowerCase(), MAX = 1000;
    const walk = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && S.ranges.length < MAX; n = walk.nextNode()) {
      const text = n.nodeValue;
      if (text.length < low.length) continue;
      const tl = text.toLowerCase();
      if (tl.length !== text.length) continue;                       // a letter whose lower case is longer: offsets would be off
      let at = tl.indexOf(low);
      if (at < 0) continue;
      const el = n.parentElement;
      if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|TITLE)$/.test(el.tagName)) continue;
      if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) continue;      // display: none, visibility: hidden
      for (; at >= 0 && S.ranges.length < MAX; at = tl.indexOf(low, at + low.length)) {
        const r = new Range();
        r.setStart(n, at);
        r.setEnd(n, at + low.length);
        S.ranges.push(r);
      }
    }
    if (!S.ranges.length) { const old = window.find(q, false, back, true, false, true, false); S.q = ""; return { old, n: 0, i: 0 }; }
    hl.set("phone-find", new Highlight(...S.ranges));
    // start at the first match on screen or below it
    let first = S.ranges.findIndex((r) => r.getBoundingClientRect().bottom > 0);
    if (first < 0) first = 0;
    S.i = back ? first + 1 : first - 1;
  }
  const n = S.ranges.length;
  if (!n) return { n: 0, i: 0 };
  if (built || !fresh || S.i < 0) S.i = (S.i + (back ? -1 : 1) + n) % n;
  const cur = S.ranges[S.i], mark = new Highlight(cur);
  mark.priority = 1;
  hl.set("phone-find-cur", mark);
  const off = (rc) => rc.top < 8 || rc.bottom > innerHeight - 8;
  if (off(cur.getBoundingClientRect())) {
    const el = cur.startContainer.parentElement;
    if (el) el.scrollIntoView({ block: "center", inline: "nearest" });
    const rc = cur.getBoundingClientRect();                          // a block taller than the screen: the match itself
    if (off(rc)) scrollBy(0, rc.top - innerHeight / 3);
  }
  return { n, i: S.i + 1 };
}

// Downloads: no Chromium download UI shows here, so the bar says it and the phone notifies. Chromium's download bubble
// is turned off: with no toolbar it hung off the left edge of the window (board #357).
try { chrome.downloads.setUiOptions({ enabled: false }).catch(() => {}); } catch { /* no downloads.ui permission */ }
chrome.downloads.onCreated.addListener((d) => barSend({ t: "download", state: "started", name: (d.filename || d.url).split("/").pop() }));
chrome.downloads.onChanged.addListener(async (d) => {
  if (!d.state || d.state.current === "in_progress") return;
  const [it] = await chrome.downloads.search({ id: d.id }).catch(() => []);
  if (!it) return;
  const name = (it.filename || "").split("/").pop() || "file";
  barSend({ t: "download", state: d.state.current, name });
  openHost({ notify: d.state.current === "complete" ? { title: "Downloaded", body: name, file: it.filename } : { title: "Download failed", body: name } });
});

chrome.bookmarks.onCreated.addListener(() => { markKnown = {}; pushState(); });
chrome.bookmarks.onRemoved.addListener(() => { markKnown = {}; pushState(); });
chrome.bookmarks.onChanged.addListener(() => { markKnown = {}; pushState(); });

// Worker start (browser start, or woken by an event): pick up our tab windows and the bar again.
const stateReady = (async () => {
  try {
    const s = await chrome.storage.session.get(["tabWins", "front", "lastFront", "closedTabs"]);
    const live = new Set((await chrome.windows.getAll().catch(() => [])).map((w) => w.id));
    for (const id of s.tabWins || []) if (live.has(id)) tabWins.add(id);
    front = live.has(s.front) ? s.front : null;
    lastFront = live.has(s.lastFront) ? s.lastFront : null;
    if (Array.isArray(s.closedTabs)) closedTabs = s.closedTabs.filter((x) => x && isWeb(x.url)).slice(-MAX_CLOSED);
  } catch { /* none */ }
})();
stateReady.then(() => {
  mobileHints();
  desktopRules();
  // a worker start finds web app windows that loaded before it (the X app opened with the browser)
  fitAll();
  connectBar();
  applyAutoplay();
});

// ---- picture in picture (board task #35, pip.js, docs/BROWSER.md "Picture in picture") ---------------------------------
// From phone-shell.py through bar.py. {arm}: the pill was touched in a tab or web app; its tab is remembered, since by the
// lift a quick switch may have focused another Chromium window. {on: true[, manual]}: float the video of the armed tab
// (else the last focused one), in every frame, in the page's own world, where the shell's key press at the touch-down
// counts as the user gesture Chromium asks for. {on: false}: the floating video goes back into its page, still playing.
let pipArmed = null;
const PIP_ARM_MS = 10000;

async function focusedTab() {
  const w = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
  return (w && w.tabs || []).find((x) => x.active) || null;
}

async function pipCmd(p) {
  if (p.arm) {
    const t = await focusedTab();
    pipArmed = t && isWeb(t.url) ? { tabId: t.id, t: Date.now() } : null;
    return;
  }
  if (p.on === false || p.close) {
    // {close: true}: the owner's close X (#60): back into the page and paused there (pip.js close)
    for (const t of await chrome.tabs.query({}).catch(() => [])) {
      if (t.discarded || !isWeb(t.url)) continue;
      chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, world: "MAIN", args: [!!p.close],
        func: (close) => (window.__phonePip ? window.__phonePip[close ? "close" : "exit"](document) : "no script") }).catch(() => {});
    }
    return;
  }
  let tabId = pipArmed && Date.now() - pipArmed.t < PIP_ARM_MS ? pipArmed.tabId : null;
  pipArmed = null;
  if (tabId === null && p.audible) {
    // {audible: true} (#63): a video its page dropped from PiP floats again, from behind another app (the shell's
    // pip_reenter): the tab that plays sound, not the last focused window, which may be another web app
    const t = (await chrome.tabs.query({ audible: true }).catch(() => [])).find((x) => !x.discarded && isWeb(x.url));
    tabId = t ? t.id : null;
    if (tabId === null) { console.log("pip again: no tab plays sound"); return; }
  }
  if (tabId === null) { const t = await focusedTab(); tabId = t && isWeb(t.url) ? t.id : null; }
  if (tabId === null) return;
  const rs = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", args: [!!p.manual],
    func: (manual) => (window.__phonePip ? window.__phonePip.enter(document, { manual }) : "no script") }).catch((e) => [{ result: "error " + (e && e.message) }]);
  console.log("pip", p.manual ? "manual" : p.audible ? "again" : "auto", (rs || []).map((r) => r && r.result).join(","));
}

// ---- phone use: the agent reads the page in front (shell/agentuse.mjs, docs/AGENT-USE.md) ------------------------------
// The tab of the focused window (a browser tab or a web app window), measured in the page: every visible element a
// person could read or touch, in CSS px of the viewport, plus the viewport and scroll. The answer goes to phone-server
// with this extension's origin (server.mjs EXT_PATHS), matched there by the request id. Nothing is clicked from here:
// the agent acts through the phone's own touch, like a person.
async function agentSnap(req) {
  let snap = null;
  try {
    const w = await chrome.windows.getLastFocused({ populate: true });
    const t = (w && w.tabs || []).find((x) => x.active);
    if (t && isWeb(t.url)) {
      const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: pageSnapshot });
      snap = r && r.result ? { ...r.result, title: t.title || r.result.title, url: t.url } : null;
    } else if (t) snap = { items: [], title: t.title || "", url: t.url || "", vh: 0, dpr: 0, note: "not a web page" };
  } catch (e) { snap = null; }
  fetch("http://127.0.0.1:7777/api/agent-use/browser", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: req.id, snap }) }).catch(() => {});
}
// Runs inside the page (no closure). Same rule as the home screen's uiDump: an element counts only if it is what a
// finger at its center would hit.
function pageSnapshot() {
  const SEL = "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[role=textbox],[role=searchbox],[role=combobox],[contenteditable=true],[onclick],label[for]";
  const vw = innerWidth, vh = innerHeight, items = [];
  const nodes = document.body ? document.body.querySelectorAll("*") : [];
  for (const n of nodes) {
    if (items.length >= 250) break;
    const inter = n.matches(SEL);
    let own = "";
    if (!inter) { for (const c of n.childNodes) if (c.nodeType === 3) own += c.textContent; own = own.replace(/\s+/g, " ").trim(); if (!own) continue; }
    const r = n.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
    const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2)), cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
    const top = document.elementFromPoint(cx, cy);
    if (!top || !(n === top || n.contains(top) || top.contains(n))) continue;
    if (inter && n.parentElement && n.parentElement.closest(SEL) && n.parentElement.closest(SEL) !== n) continue;   // the outer control speaks for it
    const tag = n.tagName.toLowerCase(), type = (n.getAttribute("type") || "").toLowerCase();
    // a secret field (a password, one-time code, card number or security code) is never read, only named (board #139:
    // a password field's value was its text in the agent's screen read); same rule as theme/ui-walk.js isSecretField
    // and a field seen as secret once stays so after a "show password" eye makes it type=text (data-phone-secret), as
    // does a text field named like one (name, id, aria-label, placeholder: password, PIN, OTP, card number, CVV)
    const nameWords = [n.getAttribute("name"), n.id, n.getAttribute("aria-label"), n.getAttribute("placeholder")].filter(Boolean).join(" ")
      .replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const namedSecret = (tag === "input" || tag === "textarea") && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden|search)$/.test(type)
      && (nameWords.some((x) => /^(pass|password|passwd|pwd|passcode|passphrase|pin|otp|totp|cvv|cvc|csc|ccnum|cardnumber|cardnum)$/.test(x))
        || [["card", "number"], ["security", "code"], ["verification", "code"], ["one", "time"]].some(([a, b]) => nameWords.includes(a) && nameWords.includes(b)));
    const secret = n.getAttribute("data-phone-secret") === "1" || type === "password" || namedSecret
      || /\b(current-password|new-password|one-time-code|cc-number|cc-csc)\b/i.test(n.getAttribute("autocomplete") || "");
    if (secret && (tag === "input" || tag === "textarea")) n.setAttribute("data-phone-secret", "1");
    if (!inter && own && n.closest("[data-phone-secret]")) own = "(hidden)";
    const editable = tag === "textarea" || n.isContentEditable || (tag === "input" && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/.test(type));
    const text = inter
      ? (secret ? (n.getAttribute("aria-label") || n.getAttribute("placeholder") || n.title || "Password")
        : (n.getAttribute("aria-label") || (editable ? n.getAttribute("placeholder") : "") || n.innerText || n.value || n.title || n.getAttribute("alt") || "")).replace(/\s+/g, " ").trim()
      : own;
    const role = n.getAttribute("role") || (tag === "a" ? "link" : editable ? "textbox" : tag === "input" ? (type || "input") : tag === "select" ? "combobox" : inter ? (tag === "button" ? "button" : tag) : "text");
    const it = { role, text: text.slice(0, 90), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), interactive: inter, editable };
    if (editable && !secret) it.value = String(n.value ?? n.innerText ?? "").slice(0, 80);
    if (secret) it.password = true;
    if (document.activeElement === n) it.focused = true;
    if (type === "checkbox" || type === "radio") it.checked = !!n.checked;
    const ac = n.getAttribute("aria-checked") || n.getAttribute("aria-pressed"); if (ac) it.checked = ac === "true";
    if (n.disabled || n.getAttribute("aria-disabled") === "true") it.disabled = true;
    items.push(it);
  }
  const se = document.scrollingElement || document.documentElement;
  return { items, vh, vw, dpr: devicePixelRatio, title: document.title, scrollY: Math.round(se.scrollTop), scrollMax: Math.max(0, se.scrollHeight - vh) };
}
