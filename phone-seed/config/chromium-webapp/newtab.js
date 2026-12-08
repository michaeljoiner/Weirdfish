// New tab page (newtab.html): the search pill, the sites used most, "Continue with this tab", tabs from the last run
// that were not reopened (bg.js, past its 12) and recent bookmarks. Built once on load.
const fav = (u, size = 64) => chrome.runtime.getURL("/_favicon/?pageUrl=" + encodeURIComponent(u) + "&size=" + size);
const host = (u) => { try { return new URL(u).hostname.replace(/^(www|m)\./, ""); } catch { return u; } };
const $ = (id) => document.getElementById(id);
const ask = (m) => new Promise((res) => { try { chrome.runtime.sendMessage(m, (r) => { void chrome.runtime.lastError; res(r || null); }); } catch { res(null); } });

// The pill names the search engine in plain words, no logo (owner 2026-11-25). bg.js keeps the new tab page choice and
// the engine's name in chrome.storage ("homePage", from the shell's settings). Google's own extras (AI Mode, a photo
// to Google Lens) show only with Google as the engine. "#offline": this page stands in for one that could not load.
chrome.storage.local.get("homePage").then((r) => {
  const h = r.homePage || {}, engine = h.engine || "Google", google = /^google$/i.test(engine);
  $("go").textContent = "Search " + engine;
  $("lens").hidden = !google;
  $("ai").hidden = !google;
  if (location.hash === "#offline") {
    let site = "";
    try { site = new URL(h.url).hostname.replace(/^www\./, ""); } catch { /* no address: the built-in page was the choice */ }
    $("offline").textContent = (site ? site + " can't be reached right now. " : "No connection. ") + "This page works offline.";
    $("offline").hidden = false;
  }
}).catch(() => {});

// The pill opens the address editor (bar.py) at the top; the mic opens it listening (the phone's dictation).
$("go").addEventListener("click", () => ask({ ntp: "edit" }));
$("mic").addEventListener("click", () => ask({ ntp: "mic" }));
// Google Lens: pick a photo (the Files picker), and it goes to Lens's upload page, as Chrome's Lens button does.
const lens = $("lensform"), pick = lens.querySelector("input");
$("lens").addEventListener("click", () => pick.click());
pick.addEventListener("change", () => {
  if (!pick.files.length) return;
  lens.action = "https://lens.google.com/v3/upload?hl=en&st=" + Date.now();
  lens.submit();
});

function site(it) {
  const a = document.createElement("a");
  a.className = "site";
  a.href = it.url;
  a.innerHTML = '<span class="ic"><img alt=""></span><span class="t"></span>';
  a.querySelector("img").src = fav(it.url);
  const h = host(it.url);
  // the site's short name: its host without www. and the top-level part (github.com -> github), else the title
  a.querySelector(".t").textContent = (h.split(".").length > 1 ? h.split(".").slice(-2, -1)[0] : it.title || h).replace(/^./, (c) => c.toUpperCase());
  return a;
}

function row(it, onOpen) {
  const a = document.createElement("a");
  a.href = it.url;
  a.className = "row";
  a.innerHTML = '<img alt=""><span class="rt"><span class="t"></span><span class="h"></span></span>';
  a.querySelector("img").src = fav(it.url);
  let h = it.url, rest = "";
  try { const u = new URL(it.url); h = u.hostname.replace(/^www\./, ""); rest = u.pathname + u.search; } catch { /* kept as is */ }
  a.querySelector(".t").textContent = it.title || h;
  a.querySelector(".h").textContent = it.title ? h : (h + (rest === "/" ? "" : rest));
  if (onOpen) a.addEventListener("click", async (e) => { e.preventDefault(); await onOpen(); location.href = it.url; });
  return a;
}

async function older() {
  const o = (await chrome.storage.local.get("olderTabs").catch(() => ({}))).olderTabs;
  const list = (o && Array.isArray(o.tabs)) ? o.tabs : [];
  if (!list.length) return;
  const box = $("older");
  box.innerHTML = '<div class="oh"><h2></h2><button type="button">Clear</button></div><div class="rows"></div>';
  box.querySelector("h2").textContent = "Tabs from last time (" + list.length + ")";
  const left = list.slice();
  const store = () => chrome.storage.local.set({ olderTabs: { tabs: left, at: Date.now() } }).catch(() => {});
  box.querySelector("button").addEventListener("click", () => { chrome.storage.local.remove("olderTabs").catch(() => {}); box.hidden = true; });
  // opened: it is no longer waiting (await the write: the page goes away with the navigation)
  for (const it of list) box.querySelector(".rows").append(row(it, () => { left.splice(left.indexOf(it), 1); return store(); }));
  box.hidden = false;
}

async function cont() {
  const t = await ask({ ntp: "last" });
  if (!t || !t.url) return;
  const box = $("cont"), a = box.querySelector("a");
  a.href = t.url;
  a.addEventListener("click", (e) => { e.preventDefault(); ask({ ntp: "switch", id: t.id }); });
  const th = a.querySelector(".th");
  if (t.thumb) th.style.backgroundImage = "url(data:image/jpeg;base64," + t.thumb + ")";
  else { const i = document.createElement("img"); i.alt = ""; i.src = fav(t.url); th.append(i); }
  a.querySelector(".t").textContent = t.title || host(t.url);
  a.querySelector(".h img").src = fav(t.url, 32);
  a.querySelector(".h span").textContent = host(t.url);
  box.hidden = false;
}

(async () => {
  older();
  cont();
  const top = (await chrome.topSites.get().catch(() => [])).filter((s) => /^https?:/.test(s.url) && !/^https?:\/\/(localhost|127\.|\[::1\]|10\.|192\.168\.)/.test(s.url));   // not test pages on the phone
  const seen = new Set(), sites = [];
  for (const s of top) { const h = host(s.url); if (!seen.has(h)) { seen.add(h); sites.push(s); } if (sites.length === 8) break; }
  if (sites.length) { for (const s of sites) $("top").querySelector(".sites").append(site(s)); $("top").hidden = false; }
  const marks = (await chrome.bookmarks.getRecent(6).catch(() => [])).filter((b) => b.url);
  if (marks.length) { for (const b of marks) $("marks").querySelector(".rows").append(row(b)); $("marks").hidden = false; }
})();
