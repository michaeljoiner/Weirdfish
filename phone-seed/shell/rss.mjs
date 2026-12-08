// RSS Reader backend: the one preconfigured feed (CNN Top Stories), fetched here because the
// app's page cannot call CNN directly (CORS). Cached for 10 minutes; the last good result is
// served when the fetch fails (the phone may be offline).

const FEED = { source: "CNN", url: "http://rss.cnn.com/rss/cnn_topstories.rss" };
const MAX = 30;
const TTL = 10 * 60 * 1000;
let cache = { at: 0, items: [], updated: null };

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, "&")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ").trim();

const field = (xml, name) => {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decode(m[1]) : "";
};

// Items of an RSS 2.0 document: title, link, date (ISO) and a short description.
export function parseItems(xml, max = MAX) {
  const out = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < max) {
    const title = field(m[1], "title");
    if (!title) continue;
    const pub = field(m[1], "pubDate");
    const t = pub ? Date.parse(pub) : NaN;
    out.push({
      title,
      link: field(m[1], "link"),
      date: Number.isNaN(t) ? null : new Date(t).toISOString(),
      description: field(m[1], "description").slice(0, 300),
    });
  }
  return out;
}

async function load() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(FEED.url, { signal: ctl.signal, headers: { "user-agent": "Mozilla/5.0 (phone rss reader)", accept: "application/rss+xml, application/xml, text/xml" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const items = parseItems(await r.text());
    if (items.length) cache = { at: Date.now(), items, updated: new Date().toISOString() };
    else cache.at = Date.now();
  } catch {
    cache.at = Date.now();   // keep the old items, retry after the TTL
  } finally {
    clearTimeout(timer);
  }
}

export async function handle(p, method, body, url) {
  if (p !== "/api/rss/cnn") return undefined;
  if (method !== "GET") return { error: "GET only" };
  const force = url && url.searchParams.get("refresh") === "1";
  if (force || Date.now() - cache.at > TTL) await load();
  return { source: FEED.source, items: cache.items, updated: cache.updated, stale: Date.now() - cache.at > TTL };
}
