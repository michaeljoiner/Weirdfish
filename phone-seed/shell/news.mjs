// News widget backend: headlines from a few US RSS feeds (AP, NPR, BBC US & Canada), fetched here so
// the home screen never calls the network itself. Cached for 10 minutes; a failed feed is left out
// and the last good result is served when every feed fails (the phone may be offline).

const FEEDS = [
  { source: "AP", url: "https://feeds.apnews.com/rss/apf-topnews" },
  { source: "NPR", url: "https://feeds.npr.org/1001/rss.xml" },
  { source: "BBC US", url: "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml" },
];
const PER_FEED = 4;
const TTL = 10 * 60 * 1000;
let cache = { at: 0, items: [], updated: null };

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();

// Titles of the first items of an RSS 2.0 (or Atom) document.
export function parseTitles(xml, max = PER_FEED) {
  const out = [];
  const re = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < max) {
    const t = /<title\b[^>]*>([\s\S]*?)<\/title>/.exec(m[2]);
    const title = t ? decode(t[1]) : "";
    if (title) out.push(title);
  }
  return out;
}

async function fetchFeed(f) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(f.url, { signal: ctl.signal, headers: { "user-agent": "Mozilla/5.0 (phone news widget)", accept: "application/rss+xml, application/xml, text/xml" } });
    if (!r.ok) return [];
    const xml = await r.text();
    return parseTitles(xml).map((title) => ({ source: f.source, title }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function load() {
  const parts = await Promise.all(FEEDS.map(fetchFeed));
  // Interleave the feeds so every source shows near the top.
  const items = [];
  for (let i = 0; i < PER_FEED; i++) for (const p of parts) if (p[i]) items.push(p[i]);
  if (items.length) cache = { at: Date.now(), items, updated: new Date().toISOString() };
  else cache.at = Date.now();     // all feeds failed: keep the old items, retry after the TTL
}

export async function handle(p, method, body, url) {
  if (p !== "/api/news") return undefined;
  if (method !== "GET") return { error: "GET only" };
  const force = url && url.searchParams.get("refresh") === "1";
  if (force || Date.now() - cache.at > TTL) await load();
  return { items: cache.items, updated: cache.updated, stale: Date.now() - cache.at > TTL, feeds: FEEDS.map((f) => f.source) };
}
