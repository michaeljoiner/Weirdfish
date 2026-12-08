// A small WebDAV client for CalDAV and CardDAV (ui lane, board #82; docs/ACCOUNTS.md). Enough for account sync:
// discovery (well-known, current-user-principal, calendar-home-set, addressbook-home-set), the collections in a home,
// each member's ETag (PROPFIND Depth 1, or sync-collection with a sync token), the bodies (calendar-multiget,
// addressbook-multiget), and PUT with If-Match / If-None-Match and DELETE with If-Match. No dependencies: the
// XML is read by the tiny parser below (namespaces resolved, text only), written by hand.
//   const c = client({ url, auth: { user, pass } | { bearer: () => token } })
//   await c.discover() -> {principal, calendarHome, addressbookHome}
//   await c.collections(home, "calendar"|"tasks"|"addressbook") -> [{href, name, color, ctag, syncToken, readonly}]
//     calendar: collections that take events (VEVENT, or no component list); tasks: those that list VTODO
//   await c.members(href) -> [{href, etag}]       await c.syncCollection(href, token) -> {token, changed:[{href, etag}], gone:[href]}
//   await c.fetch(href, hrefs, kind) -> [{href, etag, data}]   (kind "addressbook", else a calendar or tasks collection)
//   await c.put(href, body, type, {etag?|create}) -> {etag|null, href}  (412 -> throws {code:"conflict"}; href: where the server put it)
//   await c.remove(href, etag?)
const NS = { "DAV:": "d", "urn:ietf:params:xml:ns:caldav": "c", "urn:ietf:params:xml:ns:carddav": "card", "http://calendarserver.org/ns/": "cs", "http://apple.com/ns/ical/": "ical" };

// ---- XML: elements as {name: "d:href", attrs, children:[], text}; names carry our prefix for the namespace ----
export function parseXml(s) {
  const root = { name: "#root", children: [], text: "" }, stack = [root], nsStack = [{}];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const unesc = (t) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");
  let m;
  while ((m = re.exec(s))) {
    if (m[1] !== undefined) { stack[stack.length - 1].text += m[1]; continue; }
    if (m[6] !== undefined) { stack[stack.length - 1].text += unesc(m[6]); continue; }
    if (!m[3]) continue;                                // comment or declaration
    if (m[2] === "/") { if (stack.length > 1) { stack.pop(); nsStack.pop(); } continue; }
    const ns = { ...nsStack[nsStack.length - 1] }, attrs = {};
    for (const a of m[4].matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (a[1] === "xmlns") ns[""] = a[2] ?? a[3];
      else if (a[1].startsWith("xmlns:")) ns[a[1].slice(6)] = a[2] ?? a[3];
      else attrs[a[1].replace(/^.*:/, "")] = unesc(a[2] ?? a[3]);
    }
    const [pre, local] = m[3].includes(":") ? m[3].split(":") : ["", m[3]];
    const uri = ns[pre] || "";
    const el = { name: (NS[uri] || uri || "x") + ":" + local, attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(el);
    if (!m[5]) { stack.push(el); nsStack.push(ns); }
  }
  return root;
}
const kids = (el, name) => (el ? el.children.filter((c) => c.name === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;
const find = (el, name) => { if (!el) return null; for (const c of el.children) { if (c.name === name) return c; const r = find(c, name); if (r) return r; } return null; };
const text = (el) => (el ? (el.text + el.children.map(text).join("")).trim() : "");
const xesc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The <d:response> elements of a multistatus as {href, props: {name: element}, status}
export function responses(xml) {
  const ms = find(parseXml(xml), "d:multistatus");
  const out = [];
  for (const r of kids(ms, "d:response")) {
    const href = decodeURIComponent(text(kid(r, "d:href")));
    const props = {};
    let ok = false;
    for (const ps of kids(r, "d:propstat")) {
      const good = /\s2\d\d\s/.test(" " + text(kid(ps, "d:status")) + " ");
      if (good) ok = true;
      for (const p of kid(ps, "d:prop") ? kid(ps, "d:prop").children : []) if (good) props[p.name] = p;
    }
    out.push({ href, props, status: text(kid(r, "d:status")), ok });
  }
  return { list: out, token: text(find(ms, "d:sync-token")) };
}

export function client({ url, auth, fetchImpl = fetch, timeout = 20000 }) {
  const base = new URL(url);
  const abs = (h) => new URL(h, base).toString();
  async function req(method, href, { body, depth, headers = {}, okStatus = [200, 201, 204, 207] } = {}) {
    const h = { ...headers };
    if (auth && auth.bearer) h.Authorization = "Bearer " + (await auth.bearer());
    else if (auth && auth.user != null) h.Authorization = "Basic " + Buffer.from(auth.user + ":" + (auth.pass || "")).toString("base64");
    if (depth != null) h.Depth = String(depth);
    if (body && !h["Content-Type"]) h["Content-Type"] = "application/xml; charset=utf-8";
    const r = await fetchImpl(abs(href), { method, headers: h, body, redirect: "follow", signal: AbortSignal.timeout(timeout) });
    // 401: the sign-in. A 403 is a refusal of this one request (a read-only object, a sync token the server forgot,
    // RFC 6578), except during discovery, where discover() reads it as the sign-in too.
    if (r.status === 401) { const e = new Error("the server refused the sign-in (401)"); e.code = "auth"; throw e; }
    if (r.status === 412) { const e = new Error("changed on the server"); e.code = "conflict"; throw e; }
    if (!okStatus.includes(r.status)) { const e = new Error(method + " " + href + ": HTTP " + r.status); e.code = "http"; e.status = r.status; throw e; }
    return r;
  }
  // a reply's text, 40 MB at most (a multiget of 100 objects; a server that sends more is not followed)
  const MAX = 40 << 20;
  async function textOf(r) {
    if (Number(r.headers.get("content-length")) > MAX) { const e = new Error("the server's answer is too big"); e.code = "http"; e.status = 507; throw e; }
    const t = await r.text();
    if (t.length > MAX) { const e = new Error("the server's answer is too big"); e.code = "http"; e.status = 507; throw e; }
    return t;
  }
  const propfind = async (href, depth, props) => responses(await (req("PROPFIND", href, { depth,
    body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ical="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>` })).then(textOf));

  return {
    base,
    async discover() {
      // the well-known path first (servers redirect it to their DAV root), then the URL as given
      let principal = null;
      for (const start of [base.pathname.length > 1 ? base.pathname : null, "/.well-known/caldav", "/.well-known/carddav", "/"].filter(Boolean)) {
        try {
          const r = await propfind(start, 0, "<d:current-user-principal/>");
          const p = r.list[0] && r.list[0].props["d:current-user-principal"];
          if (p) { principal = text(kid(p, "d:href")); break; }
        } catch (e) { if (e.code === "auth") throw e; if (e.status === 403) { const a = new Error("the server refused the sign-in (403)"); a.code = "auth"; throw a; } }
      }
      if (!principal) { const e = new Error("no CalDAV or CardDAV account found at that address"); e.code = "discover"; throw e; }
      const r = await propfind(principal, 0, "<c:calendar-home-set/><card:addressbook-home-set/>");
      const pr = r.list[0] ? r.list[0].props : {};
      return { principal, calendarHome: text(kid(pr["c:calendar-home-set"], "d:href")) || null, addressbookHome: text(kid(pr["card:addressbook-home-set"], "d:href")) || null };
    },
    async collections(home, kind) {
      const r = await propfind(home, 1, "<d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/><ical:calendar-color/><d:current-user-privilege-set/><c:supported-calendar-component-set/>");
      const out = [];
      for (const x of r.list) {
        const rt = x.props["d:resourcetype"];
        if (!rt || !find(rt, kind === "addressbook" ? "card:addressbook" : "c:calendar")) continue;
        const comps = x.props["c:supported-calendar-component-set"], has = (n) => comps && comps.children.some((c) => new RegExp("^" + n + "$", "i").test(c.attrs.name || ""));
        if (kind === "calendar" && comps && comps.children.length && !has("VEVENT")) continue;
        if (kind === "tasks" && !has("VTODO")) continue;
        const priv = x.props["d:current-user-privilege-set"];
        const readonly = priv ? !find(priv, "d:write") && !find(priv, "d:all") && !find(priv, "d:write-content") : false;
        out.push({ href: x.href, name: text(x.props["d:displayname"]) || x.href.split("/").filter(Boolean).pop(),
          color: (text(x.props["ical:calendar-color"]) || "").slice(0, 7) || null, ctag: text(x.props["cs:getctag"]) || null, syncToken: text(x.props["d:sync-token"]) || null, readonly });
      }
      return out;
    },
    async members(href) {
      const r = await propfind(href, 1, "<d:getetag/><d:resourcetype/>");
      return r.list.filter((x) => x.ok && x.props["d:getetag"] && !(x.props["d:resourcetype"] && x.props["d:resourcetype"].children.length))
        .map((x) => ({ href: x.href, etag: text(x.props["d:getetag"]) }));
    },
    async syncCollection(href, token) {
      const r = responses(await (req("REPORT", href, { depth: 1,
        body: `<?xml version="1.0" encoding="utf-8"?><d:sync-collection xmlns:d="DAV:"><d:sync-token>${xesc(token || "")}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>` })).then(textOf));
      const changed = [], gone = [];
      for (const x of r.list) { if (/\s404\s/.test(" " + x.status + " ")) gone.push(x.href); else if (x.props["d:getetag"]) changed.push({ href: x.href, etag: text(x.props["d:getetag"]) }); }
      return { token: r.token, changed, gone };
    },
    async fetch(href, hrefs, kind) {
      if (!hrefs.length) return [];
      const [ns, rep, dataTag] = kind !== "addressbook" ? ["urn:ietf:params:xml:ns:caldav", "c:calendar-multiget", "c:calendar-data"] : ["urn:ietf:params:xml:ns:carddav", "card:addressbook-multiget", "card:address-data"];
      const out = [];
      for (let i = 0; i < hrefs.length; i += 100) {
        const part = hrefs.slice(i, i + 100);
        const body = `<?xml version="1.0" encoding="utf-8"?><${rep} xmlns:d="DAV:" xmlns:${rep.split(":")[0]}="${ns}"><d:prop><d:getetag/><${dataTag}/></d:prop>${part.map((h) => `<d:href>${xesc(h)}</d:href>`).join("")}</${rep}>`;
        const r = responses(await (req("REPORT", href, { depth: 1, body })).then(textOf));
        for (const x of r.list) if (x.ok && x.props[dataTag === "c:calendar-data" ? "c:calendar-data" : "card:address-data"]) out.push({ href: x.href, etag: text(x.props["d:getetag"]), data: text(x.props[dataTag === "c:calendar-data" ? "c:calendar-data" : "card:address-data"]) });
      }
      return out;
    },
    async put(href, body, type, { etag = null, create = false } = {}) {
      const headers = { "Content-Type": type };
      if (etag) headers["If-Match"] = etag; else if (create) headers["If-None-Match"] = "*";
      const r = await req("PUT", href, { body, headers });
      // a weak or missing ETag means the server changed what it stored: the next sync reads its copy
      const tag = r.headers.get("etag"), loc = r.headers.get("location");
      let at = href;
      try { if (loc) { const u = new URL(loc, abs(href)); if (u.origin === new URL(abs(href)).origin) at = decodeURIComponent(u.pathname); } } catch { /* as sent */ }
      return { href: at, etag: tag && !/^W\//.test(tag) ? tag : null };
    },
    async remove(href, etag = null) {
      await req("DELETE", href, { headers: etag ? { "If-Match": etag } : {}, okStatus: [200, 204, 404] });
    },
  };
}
