// Mobile-friendly History page (history.html): live search over chrome.history, grouped by day,
// per-entry removal, and a range confirmation sheet for clearing history.
const $ = (id) => document.getElementById(id);
const list = $("list"), empty = $("empty"), clearBtn = $("clear"), moreBtn = $("more");
const qInput = $("q"), qClr = $("qclr"), scrim = $("sheet-scrim");

const fav = (u) => chrome.runtime.getURL("/_favicon/?pageUrl=" + encodeURIComponent(u) + "&size=64");
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
const isInternal = (u) => !u || u.startsWith("chrome-extension://") || u.startsWith("chrome://") || u === "about:blank";

let limit = 100;
let timer = 0;

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(ms) {
  const d = new Date(ms), now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((today - target) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

function timeLabel(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

async function draw() {
  const q = qInput.value.trim();
  qClr.hidden = !q;
  const raw = await chrome.history.search({ text: q, startTime: 0, maxResults: limit + 1 }).catch(() => []);
  const items = raw.filter((h) => !isInternal(h.url));
  const hasMore = raw.length > limit;
  const shown = items.slice(0, limit);

  list.textContent = "";
  let curDay = null, card = null;
  for (const h of shown) {
    const dk = dayKey(h.lastVisitTime || Date.now());
    if (dk !== curDay) {
      curDay = dk;
      const heading = document.createElement("h2");
      heading.className = "day";
      heading.textContent = dayLabel(h.lastVisitTime || Date.now());
      list.append(heading);
      card = document.createElement("div");
      card.className = "card";
      list.append(card);
    }
    const row = document.createElement("div");
    row.className = "row";
    const a = document.createElement("a");
    a.className = "main";
    a.href = h.url;
    a.innerHTML = '<img alt=""><span class="rt"><span class="t"></span><span class="meta"></span></span>';
    a.querySelector("img").src = fav(h.url);
    const hn = host(h.url);
    a.querySelector(".t").textContent = h.title || hn || h.url;
    const tm = timeLabel(h.lastVisitTime);
    a.querySelector(".meta").textContent = [hn, tm].filter(Boolean).join(" · ");
    const x = document.createElement("button");
    x.className = "x";
    x.type = "button";
    x.textContent = "✕";
    x.setAttribute("aria-label", "Remove from history");
    x.onclick = async () => {
      await chrome.history.deleteUrl({ url: h.url }).catch(() => {});
      draw();
    };
    row.append(a, x);
    card.append(row);
  }

  empty.textContent = q ? "No matching history" : "No history yet";
  empty.hidden = shown.length > 0;
  clearBtn.hidden = shown.length === 0 && !q;
  moreBtn.hidden = !hasMore;
}

qInput.addEventListener("input", () => {
  limit = 100;
  clearTimeout(timer);
  timer = setTimeout(draw, 120);
});
qClr.addEventListener("click", () => {
  qInput.value = "";
  limit = 100;
  draw();
  qInput.focus();
});
moreBtn.addEventListener("click", () => {
  limit += 100;
  draw();
});

clearBtn.addEventListener("click", () => { scrim.hidden = false; });
scrim.addEventListener("click", (e) => { if (e.target === scrim) scrim.hidden = true; });
scrim.querySelectorAll("button.opt").forEach((b) => {
  b.addEventListener("click", async () => {
    const r = b.dataset.range;
    scrim.hidden = true;
    if (r === "cancel") return;
    const now = Date.now();
    if (r === "all") {
      await chrome.history.deleteAll().catch(() => {});
    } else {
      let start = now - 3600 * 1000;
      if (r === "day") { const d = new Date(); start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
      else if (r === "week") start = now - 7 * 86400 * 1000;
      await chrome.history.deleteRange({ startTime: start, endTime: now + 60000 }).catch(() => {});
    }
    limit = 100;
    draw();
  });
});

chrome.history.onVisited.addListener(() => { clearTimeout(timer); timer = setTimeout(draw, 300); });
chrome.history.onVisitRemoved.addListener(() => { clearTimeout(timer); timer = setTimeout(draw, 150); });
draw();
