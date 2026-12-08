// #132 item 6: Add to Home's inspect() fetched with plain fetch (redirects followed anywhere, no private-address check,
// the whole body buffered before the size check). It goes through safeFetch now. node --test shell/test/webapps-inspect.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "webapps-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
// The server looks for tools on the phone's PATH only (util.mjs ENV): offer this computer's rsvg-convert and magick there.
fs.mkdirSync(path.join(process.env.HOME, ".local/bin"), { recursive: true });
for (const t of ["rsvg-convert", "magick"]) {
  const d = process.env.PATH.split(":").find((x) => fs.existsSync(path.join(x, t)));
  if (d) fs.symlinkSync(path.join(d, t), path.join(process.env.HOME, ".local/bin", t));
}
const { safeFetch } = await import("../safefetch.mjs");
const W = await import("../webapps.mjs");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000c0000000c00806000000", "hex");
let seenUA = "";
const server = http.createServer((req, res) => {
  seenUA = req.headers["user-agent"] || "";
  if (req.url === "/go") { res.writeHead(302, { Location: "/icon.png" }); return res.end(); }
  if (req.url === "/icon.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(Buffer.concat([PNG, Buffer.from([0xff, 0xfe, 0x80])])); }
  // A page over inspect's 3 MB cap whose head names an icon (news.google.com, owner's 8.2 walk).
  if (req.url === "/bigpage") { res.writeHead(200, { "Content-Type": "text/html" }); res.write('<html><head><title>Big</title><link rel="icon" sizes="192x192" href="/icon.png"></head><body>'); let n = 0; const t = setInterval(() => { if (n++ > 60 || res.destroyed) { clearInterval(t); return res.end(); } res.write(Buffer.alloc(64 << 10, 97)); }, 1); return; }
  if (req.url === "/huge") { res.writeHead(200, { "Content-Type": "text/html" }); let n = 0; const t = setInterval(() => { if (n++ > 40 || res.destroyed) { clearInterval(t); return res.end(); } res.write(Buffer.alloc(64 << 10, 97)); }, 1); return; }
  res.writeHead(200, { "Content-Type": "text/html" }); res.end("<title>Local</title>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

test("inspect refuses the phone itself and the home network", async () => {
  for (const u of [base + "/", "http://localhost:7777/", "http://192.168.0.1/", "http://10.0.0.1/", "http://[::1]/", "router.lan"]) {
    const r = await W.inspect(u);
    assert.equal(r.ok, false, u);
    assert.match(r.error, /this phone or your own network/, u);
  }
});

test("safeFetch returns the bytes, the last link after redirects and sends the given User-Agent", async () => {
  const r = await safeFetch(base + "/go", { privateOk: () => true, headers: { "User-Agent": "test-ua" }, timeout: 3000 });
  assert.equal(r.status, 200);
  assert.equal(r.url, base + "/icon.png");
  assert.ok(r.buf.subarray(0, 8).equals(PNG.subarray(0, 8)));
  assert.equal(r.buf.at(-1), 0x80);   // binary kept (text would have turned it into U+FFFD)
  assert.equal(seenUA, "test-ua");
  assert.equal(typeof r.text, "string");
});

test("a body over the limit stops while it streams in", async () => {
  await assert.rejects(safeFetch(base + "/huge", { privateOk: () => true, maxBytes: 256 << 10, timeout: 3000 }), (e) => e.code === "ETOOBIG");
});

test("truncate keeps the first maxBytes of a big body instead of refusing it", async () => {
  const r = await safeFetch(base + "/huge", { privateOk: () => true, maxBytes: 256 << 10, timeout: 3000, truncate: true });
  assert.equal(r.status, 200);
  assert.equal(r.buf.length, 256 << 10);
  assert.equal(r.truncated, true);
});

test("inspect reads the head of a page over its size cap (Google News got no icon)", async () => {
  W._test.privateOk = () => true;
  try {
    const r = await W.inspect(base + "/bigpage");
    assert.equal(r.ok, true, r.error);
    assert.equal(r.iconGenerated, false);
    assert.equal(r.iconSize, 192);
  } finally { W._test.privateOk = null; }
});

test("calendar's default User-Agent is unchanged", async () => {
  await safeFetch(base + "/", { privateOk: () => true, timeout: 3000 });
  assert.equal(seenUA, "phone-calendar/1");
});

// #354: Add to Home keeps the site's own icon. Manifest icons first, then apple-touch-icon, then the favicon (an .ico's
// largest PNG frame); a small icon is kept (the shell plates it), a page that refuses us still gets the icons the
// browser saw, and only a site with no icon at all gets the generated letter.
import zlib from "node:zlib";
function png(w, h = w) {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h, 0x7f); for (let y = 0; y < h; y++) raw[y * (w * 4 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function ico(...frames) {               // an .ico holding PNG frames
  const head = Buffer.alloc(6 + frames.length * 16); head.writeUInt16LE(1, 2); head.writeUInt16LE(frames.length, 4);
  let off = head.length;
  frames.forEach((f, i) => { const e = 6 + i * 16, w = f.readUInt32BE(16); head[e] = w >= 256 ? 0 : w; head[e + 1] = head[e]; head.writeUInt32LE(f.length, e + 8); head.writeUInt32LE(off, e + 12); off += f.length; });
  return Buffer.concat([head, ...frames]);
}
const SITES = {
  "/m/": ["text/html", '<title>Manifest Site</title><link rel="manifest" href="/m/app.webmanifest"><link rel="icon" href="/m/fav.ico">'],
  "/m/app.webmanifest": ["application/manifest+json", JSON.stringify({ short_name: "Mani", theme_color: "#336699", icons: [{ src: "i192.png", sizes: "192x192" }, { src: "i512.png", sizes: "512x512" }] })],
  "/m/i192.png": ["image/png", png(192)], "/m/i512.png": ["image/png", png(512)], "/m/fav.ico": ["image/x-icon", ico(png(16), png(32))],
  "/a/": ["text/html", '<title>Apple Only</title><link rel="apple-touch-icon" href="/a/touch.png"><link rel="icon" href="/a/f.ico">'],
  "/a/touch.png": ["image/png", png(180)], "/a/f.ico": ["image/x-icon", ico(png(16))],
  "/f/": ["text/html", '<title>Favicon Only</title><link rel="shortcut icon" href="/f/favicon.ico">'],
  "/f/favicon.ico": ["image/x-icon", ico(png(16), png(48), png(32))],
  "/s/": ["text/html", '<title>Svg Only</title><link rel="icon" href="/s/i.svg" type="image/svg+xml">'],
  "/s/i.svg": ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#c33"/></svg>'],
  "/n/": ["text/html", '<title>Nothing Here</title><meta name="theme-color" content="#225522">'],
  "/x/icon.png": ["image/png", png(256)],
};
const site = http.createServer((req, res) => {
  const p = req.url.split("?")[0];
  if (p === "/x/") { res.writeHead(403, { "Content-Type": "text/html" }); return res.end("no robots"); }
  const s = SITES[p];
  if (!s) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": s[0] }); res.end(s[1]);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const S = `http://127.0.0.1:${site.address().port}`;
test.after(() => site.close());
const local = async (fn) => { W._test.privateOk = () => true; try { return await fn(); } finally { W._test.privateOk = null; } };
const which = (b) => fs.existsSync(path.join(process.env.HOME, ".local/bin", b));

test("a manifest's largest icon wins over the favicon", () => local(async () => {
  const r = await W.inspect(S + "/m/");
  assert.equal(r.ok, true); assert.equal(r.name, "Manifest Site"); assert.equal(r.iconSize, 512); assert.equal(r.iconGenerated, false);
  assert.match(r.icon, /^data:image\/png;base64,/); assert.match(r.iconToken, /^[0-9a-f]{16}$/);
}));

test("apple-touch-icon when there is no manifest", () => local(async () => {
  const r = await W.inspect(S + "/a/");
  assert.equal(r.iconSize, 180); assert.equal(r.iconGenerated, false);
}));

test("a favicon-only site keeps its own icon: the .ico's largest frame, as PNG", () => local(async () => {
  const r = await W.inspect(S + "/f/");
  assert.equal(r.ok, true); assert.equal(r.iconGenerated, false); assert.equal(r.iconSize, 48);
  assert.match(r.icon, /^data:image\/png;base64,/);
  const b = Buffer.from(r.icon.split(",")[1], "base64");
  assert.equal(W.sniff(b).w, 48);
}));

test("icoPng picks the largest PNG frame", () => {
  assert.equal(W.sniff(W.icoPng(ico(png(16), png(64), png(32)))).w, 64);
  assert.equal(W.icoPng(png(16)), null);
});

test("an SVG-only site gets a raster icon", { skip: !which("rsvg-convert") && "no rsvg-convert" }, () => local(async () => {
  const r = await W.inspect(S + "/s/");
  assert.equal(r.iconGenerated, false); assert.match(r.icon, /^data:image\/png;base64,/); assert.equal(r.iconSize, 512);
}));

test("a page that refuses us still uses the icons the browser read from it", () => local(async () => {
  const r = await W.inspect(S + "/x/", [{ url: S + "/x/icon.png", size: 256, src: "manifest" }]);
  assert.equal(r.ok, true); assert.equal(r.iconSize, 256); assert.equal(r.iconGenerated, false);
  assert.equal(r.name, "127.0.0.1");
}));

test("only a site with no icon at all gets the letter icon", { skip: !which("rsvg-convert") && !which("magick") && "no rsvg-convert or magick" }, () => local(async () => {
  const r = await W.inspect(S + "/n/");
  assert.equal(r.ok, true); assert.equal(r.iconGenerated, true); assert.equal(r.iconSize, 512);
}));

test("an address that does not answer at all is still an error", () => local(async () => {
  const r = await W.inspect("http://127.0.0.1:1/");
  assert.equal(r.ok, false); assert.match(r.error, /Could not load/);
}));

test("an added web app's icon is the one Home and the Library are served", () => local(async () => {
  const I = await import("../icons.mjs");
  const { USER_APPS_DIR } = await import("../util.mjs");
  const r = await W.inspect(S + "/a/");
  const a = await W.add({ url: S + "/a/", name: "Apple Only", iconToken: r.iconToken });
  assert.equal(a.ok, true);
  const m = JSON.parse(fs.readFileSync(path.join(USER_APPS_DIR, a.id, "manifest.json"), "utf8"));
  assert.equal(m.icon, "icon.png");
  const f = I.manifestIcon(a.id, m, false, 256);
  assert.equal(f, path.join(USER_APPS_DIR, a.id, "icon.png"));
  assert.equal(W.sniff(fs.readFileSync(f)).w, 180);
  assert.ok(I.allIconSources().includes(fs.realpathSync(f)), "prewarmed with the rest");
}));

// Links go to the web app that owns them; a bare maps.google.com/?q= link is Google Maps' even though
// its scope is www.google.com/maps.
test("maps links open the Google Maps web app, mail links Gmail, others none", async () => {
  // the seed's own apps/google-maps and apps/gmail (util.mjs ROOT is the seed here)
  const id = (u) => W.webappForUrl(u)?.id || null;
  assert.equal(id("https://maps.google.com/?q=1600+Amphitheatre+Parkway"), "google-maps");
  assert.equal(id("https://www.google.com/maps/place/Somewhere"), "google-maps");
  assert.equal(id("https://www.google.com/maps?q=cafe"), "google-maps");
  assert.equal(id("https://mail.google.com/mail/u/0/"), "gmail");
  assert.equal(id("https://www.google.com/search?q=maps"), null);
});
