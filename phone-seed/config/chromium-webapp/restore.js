// Placeholder of a restored tab (restore.html): loads its page when bg.js says this tab is in front
// ({load: <tab id>}) or on a tap. location.replace keeps the placeholder out of the tab's history.
let data = {};
try { data = JSON.parse(decodeURIComponent(location.hash.slice(1))) || {}; } catch { /* bad hash */ }
const url = /^https?:\/\//i.test(data.u || "") ? data.u : "";
document.title = data.t || url || "Tab";
document.getElementById("t").textContent = data.t || "";
document.getElementById("u").textContent = url;
const go = () => { if (url) location.replace(url); };
document.querySelector("main").addEventListener("click", go);
// Either message order works: bg.js answers "ready" with load when this tab is already in front.
let me = null;
chrome.runtime.onMessage.addListener((m) => { if (m && m.load !== undefined && m.load === me) go(); });
chrome.tabs.getCurrent((t) => {
  me = t ? t.id : null;
  chrome.runtime.sendMessage({ ready: true }).then((r) => { if (r && r.load) go(); }).catch(() => {});
});
