// Downloads page: built from chrome.downloads, redrawn on its events. The 1 s timer runs only
// while this page is open and a download is in progress.
const list = document.getElementById("list"), empty = document.getElementById("empty"), clear = document.getElementById("clear");
const qInput = document.getElementById("q"), qClr = document.getElementById("qclr");
const scrim = document.getElementById("scrim"), confirmClear = document.getElementById("confirm-clear"), cancelClear = document.getElementById("cancel-clear");
let timer = null;
const size = (n) => n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " kB";
const site = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

function meta(d) {
  const from = site(d.finalUrl || d.url);
  if (d.state === "in_progress") return (d.totalBytes > 0 ? size(d.bytesReceived) + " of " + size(d.totalBytes) : size(d.bytesReceived)) + (d.paused ? ", paused" : "");
  if (d.state === "interrupted") return "Failed" + (from ? " · " + from : "");
  if (!d.exists) return "File deleted";
  return [d.fileSize > 0 ? size(d.fileSize) : "", from].filter(Boolean).join(" · ");
}

async function draw() {
  const q = qInput.value.trim().toLowerCase();
  qClr.hidden = !q;
  const all = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 150 });
  const items = q ? all.filter((d) => ((d.filename || d.url || "") + " " + site(d.finalUrl || d.url)).toLowerCase().includes(q)) : all;
  list.textContent = "";
  if (items.length) {
    const card = document.createElement("div");
    card.className = "card";
    for (const d of items) {
      const row = document.createElement("div");
      row.className = "row" + (d.state === "complete" && !d.exists ? " gone" : "");
      const b = document.createElement("button");
      b.className = "main";
      b.type = "button";
      b.innerHTML = '<div class="name"></div><div class="meta"></div>';
      b.querySelector(".name").textContent = (d.filename || d.url).split("/").pop() || "file";
      b.querySelector(".meta").textContent = meta(d);
      b.onclick = () => { if (d.state === "complete" && d.exists) chrome.runtime.sendNativeMessage("phone.open_url", { open: d.filename }); };
      const x = document.createElement("button");
      x.className = "x"; x.type = "button"; x.textContent = "✕"; x.setAttribute("aria-label", "Remove from list");
      x.onclick = () => { if (d.state === "in_progress") chrome.downloads.cancel(d.id); chrome.downloads.erase({ id: d.id }); };
      row.append(b, x);
      card.append(row);
    }
    list.append(card);
  }
  empty.textContent = q ? "No matching downloads" : "No downloads yet";
  empty.hidden = items.length > 0;
  clear.hidden = all.length === 0;
  const busy = all.some((d) => d.state === "in_progress");
  if (busy && !timer) timer = setInterval(draw, 1000);
  else if (!busy && timer) { clearInterval(timer); timer = null; }
}
qInput.addEventListener("input", draw);
qClr.addEventListener("click", () => { qInput.value = ""; draw(); qInput.focus(); });
clear.onclick = () => { scrim.hidden = false; };
cancelClear.onclick = () => { scrim.hidden = true; };
scrim.onclick = (e) => { if (e.target === scrim) scrim.hidden = true; };
confirmClear.onclick = () => { scrim.hidden = true; chrome.downloads.erase({}).then(draw); };
for (const ev of ["onCreated", "onChanged", "onErased"]) chrome.downloads[ev].addListener(draw);
draw();
