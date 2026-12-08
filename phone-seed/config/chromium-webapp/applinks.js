// What an app link is (docs/BROWSER.md "Links to other apps", "App store links"). The browser says it is Chrome on
// Android (the only identity that gets every site's phone layout), so pages hand it links meant for Android apps:
// intent: links, market: links, Play Store pages, attribution hops (onelink.me, app.link, page.link, adj.st) that
// end in the Play Store. None of them may strand the owner: a link with a web version goes there, a link to an app
// gets the "This app is for Android" sheet (cs.js), iPhone links say so. Pure functions: cs.js uses them in every
// page (a content script listed before it), shell/test/applinks.test.mjs tests them.
//   appLink(href) -> null (an ordinary link, or one phone-open-scheme handles: geo:, mailto:, tel:, ...)
//                  | { kind: "web", url }          the web version of an app link
//                  | { kind: "android", pkg }      an Android app (pkg may be ""); page: true for a Play Store page
//                  | { kind: "ios", page? }        an iPhone App Store link
//                  | { kind: "hop" }               an attribution hop with no web address in it (bg.js watches where it lands)
(function (root) {
  const HOPS = /(^|\.)(onelink\.me|app\.link|page\.link|adj\.st|go\.link|sng\.link|bnc\.lt|smart\.link)$/i;
  // Where those services carry the web address: AppsFlyer (af_web_dp, deep_link_value), Branch ($fallback_url,
  // $desktop_url, $canonical_url), Firebase Dynamic Links (link, ofl), Adjust (adj_redirect, adj_fallback, redirect)
  const WEB_PARAMS = ["af_web_dp", "$fallback_url", "$desktop_url", "$canonical_url", "ofl", "link", "deep_link_value",
    "adj_fallback", "adj_redirect", "fallback", "redirect"];
  const isStore = (u) => /^(play\.google\.com|apps\.apple\.com|itunes\.apple\.com)$/i.test(u.hostname) || HOPS.test(u.hostname);

  function httpUrl(s) {
    let u;
    try { u = new URL(String(s || "").trim()); } catch { return null; }
    return /^https?:$/.test(u.protocol) ? u : null;
  }

  function storePage(u) {
    const h = u.hostname.toLowerCase();
    if (h === "play.google.com" && /^\/store\/apps\/details\/?$/.test(u.pathname)) return { kind: "android", pkg: pkgOf(u.searchParams.get("id")), page: true };
    if ((h === "apps.apple.com" || h === "itunes.apple.com") && /\/app\//.test(u.pathname)) return { kind: "ios", page: true };
    return null;
  }

  const pkgOf = (s) => (/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/.test(s || "") ? s : "");

  // The web address inside an attribution hop, if it has one that is not another store or hop
  function webOfHop(u) {
    for (const k of WEB_PARAMS) {
      const w = httpUrl(u.searchParams.get(k));
      if (w && !isStore(w)) return w.href;
    }
    return null;
  }

  // intent://HOST/PATH?Q#Intent;scheme=https;package=P;S.browser_fallback_url=ENC;end   (also intent:#Intent;...)
  function intent(s) {
    const i = s.indexOf("#Intent;");
    const body = i < 0 ? s : s.slice(0, i), extras = {};
    for (const part of (i < 0 ? "" : s.slice(i + 8)).split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) { let v = part.slice(eq + 1); try { v = decodeURIComponent(v); } catch { /* as it is */ } extras[part.slice(0, eq)] = v; }
    }
    const fb = httpUrl(extras["S.browser_fallback_url"]);
    if (fb) { const sp = storePage(fb); return sp || (HOPS.test(fb.hostname) ? (webOfHop(fb) ? { kind: "web", url: webOfHop(fb) } : { kind: "hop" }) : { kind: "web", url: fb.href }); }
    const scheme = (extras.scheme || "").toLowerCase(), rest = body.slice("intent:".length);
    if ((scheme === "http" || scheme === "https") && rest.startsWith("//")) {
      const w = httpUrl(scheme + ":" + rest);
      if (w) return storePage(w) || { kind: "web", url: w.href };
    }
    if (scheme && scheme !== "market" && !extras.package) return null;      // geo:, mailto:, ... phone-open-scheme
    if (scheme === "market") return market("market:" + rest);
    return { kind: "android", pkg: pkgOf(extras.package) };
  }

  function market(s) {
    const q = s.indexOf("?");
    let id = "";
    if (q >= 0) for (const kv of s.slice(q + 1).split("&")) { const [k, v] = kv.split("="); if (k === "id") { try { id = decodeURIComponent(v || ""); } catch { id = ""; } } }
    return { kind: "android", pkg: pkgOf(id) };
  }

  function appLink(href) {
    const s = String(href || "").trim();
    const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    if (scheme === "intent") return intent(s);
    if (scheme === "market") return market(s);
    if (scheme === "itms-apps" || scheme === "itms-appss" || scheme === "itms" || scheme === "itmss") return { kind: "ios" };
    if (scheme !== "http" && scheme !== "https") return null;
    const u = httpUrl(s);
    if (!u) return null;
    const sp = storePage(u);
    if (sp) return sp;
    if (HOPS.test(u.hostname)) { const w = webOfHop(u); return w ? { kind: "web", url: w } : { kind: "hop" }; }
    return null;
  }

  // The same page (a hop back to where the owner already is): no load, only a word
  const samePage = (a, b) => { const x = httpUrl(a), y = httpUrl(b); return !!x && !!y && x.origin === y.origin && x.pathname.replace(/\/$/, "") === y.pathname.replace(/\/$/, ""); };

  const api = { appLink, samePage, storePage: (s) => { const u = httpUrl(s); return u ? storePage(u) : null; } };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.phoneAppLinks = api;
})(typeof globalThis === "object" ? globalThis : this);
