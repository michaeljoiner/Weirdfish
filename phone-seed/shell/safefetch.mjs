// Fetch a link the owner (or an agent) typed, from the internet only (ui lane, board #69, security review #68,
// issue #1012). The server runs on the phone with the owner's rights, so a link must not reach the phone itself
// (127.0.0.1, its own services), the home network (routers, NAS, printers) or link-local and private addresses:
//   - every address a host name resolves to is checked when the connection is made (the lookup below), so a name that
//     answers with a public address first and a private one later (DNS rebinding) is refused too
//   - an address written in the link is checked directly (no lookup happens for those)
//   - redirects are followed by hand, at most 5, and each new link is checked the same way
//   - the body is read as a stream and dropped past maxBytes (the Content-Length is checked first)
// safeFetch(url, {maxBytes, timeout, accept, headers}) -> {status, headers, text, buf, url}; url is the last link after
// redirects, buf the raw bytes (an icon), headers extra request headers (User-Agent, Accept-Language). Throws Error with
// .code "EPRIVATE", "ETOOBIG", "EREDIRECTS", "EPROTO" or a network error. Users: calendar.mjs (feeds), webapps.mjs
// (Add to Home's page, manifest and icons, #132).

import dns from "node:dns";
import net from "node:net";
import http from "node:http";
import https from "node:https";

export function privateAddress(ip) {
  ip = String(ip).toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const m4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip) || /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (m4) ip = m4[1];
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    const h = parseInt(ip.split(":")[0] || "0", 16);
    return (h & 0xfe00) === 0xfc00 || (h & 0xffc0) === 0xfe80 || (h & 0xffc0) === 0xfec0 || (h & 0xff00) === 0xff00 ||
      ip.startsWith("::ffff:") || ip.startsWith("2001:db8:") || /^::(\d|[0-9a-f]{1,4}(:[0-9a-f]{1,4})?$)/.test(ip) ||   // IPv4-compatible ::/96, dotted or hex
      ip.startsWith("64:ff9b:") || ip.startsWith("2002:");       // NAT64 and 6to4 written in hex can carry any IPv4 address
  }
  return true;          // not an address at all: refuse
}

const refuse = () => Object.assign(new Error("That link points to this phone or your own network"), { code: "EPRIVATE" });
const guardedLookup = (bad) => function (host, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  dns.lookup(host, { all: true, family: opts.family || 0, hints: opts.hints }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => bad(a.address))) return cb(refuse());
    if (opts.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
  });
};

function once(u, { maxBytes, timeout, accept, headers, signal, bad, truncate }) {
  return new Promise((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && bad(host)) return reject(refuse());
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i.test(host)) return reject(refuse());
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, { lookup: guardedLookup(bad), timeout, signal, maxHeaderSize: 64 << 10, headers: { "User-Agent": "phone-calendar/1", ...headers, Accept: accept } }, (res) => {
      const len = Number(res.headers["content-length"]);
      if (len > maxBytes && !truncate) { res.destroy(); return reject(Object.assign(new Error("The file is too big"), { code: "ETOOBIG" })); }
      if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); return resolve({ status: res.statusCode, headers: res.headers, text: "", buf: Buffer.alloc(0) }); }
      const parts = []; let n = 0;
      // truncate: keep the first maxBytes and stop reading (a page whose head is all that is wanted), not an error.
      const done = () => { const buf = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, text: buf.toString("utf8"), buf, truncated: n > maxBytes }); };
      res.on("data", (d) => {
        n += d.length;
        if (n > maxBytes) {
          if (truncate) { parts.push(d.subarray(0, d.length - (n - maxBytes))); res.removeAllListeners("end"); res.destroy(); done(); return; }
          res.destroy(Object.assign(new Error("The file is too big"), { code: "ETOOBIG" })); return;
        }
        parts.push(d);
      });
      res.on("error", reject);
      res.on("end", done);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("The server did not answer in time"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
  });
}

// privateOk(ip): tests only (a local server stands in for the internet); nothing in the server passes it.
export async function safeFetch(link, { maxBytes = 8 << 20, timeout = 20000, accept = "*/*", headers = {}, redirects = 5, privateOk = null, truncate = false } = {}) {
  const bad = (ip) => privateAddress(ip) && !(privateOk && privateOk(ip));
  const signal = AbortSignal.timeout(timeout + 5000);     // the whole fetch, redirects included
  let u = new URL(link);
  for (let i = 0; ; i++) {
    if (u.protocol !== "https:" && u.protocol !== "http:") throw Object.assign(new Error("Only http and https links"), { code: "EPROTO" });
    if (u.username || u.password) throw Object.assign(new Error("Links with a user name are not fetched"), { code: "EPROTO" });
    const r = await once(u, { maxBytes, timeout, accept, headers, signal, bad, truncate });
    if (r.status < 300 || r.status >= 400) return { ...r, url: u.href };
    if (i >= redirects || !r.headers.location) throw Object.assign(new Error("Too many redirects"), { code: "EREDIRECTS" });
    u = new URL(r.headers.location, u);
  }
}
