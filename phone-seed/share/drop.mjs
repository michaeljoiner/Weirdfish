// Browser drop page: lets a phone with nothing installed (an iPhone in Safari) upload files to
// this phone and download files the owner offered, on the same Wi-Fi. Plain HTTP (browsers
// refuse self-signed certificates), only while sharing is on, and every path starts with a
// random token, so other devices on the network get 404 without the QR code or the link.
// Used by share/daemon.mjs.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { lanInfo, mimeOf } from "./localsend.mjs";

const PORT = 53318;
const ASK_MS = 60000;
const WIND_MAX_MS = 30 * 60000;

function deviceFromUA(ua = "") {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Browser";
}

// Events: "request" (session) like LocalSend's: {id, peer, ip, files, total, decide(accept, destFor)},
// with "progress", "done" {saved}, "error", "close".
export class Drop extends EventEmitter {
  constructor({ name, log = () => {} }) {
    super();
    Object.assign(this, { name, log });
    this.offered = [];           // [{id, path, name, size}]
    this.sessions = new Map();
    this.bad = new Map();        // ip -> wrong token count
  }

  get url() { return this.server && this.ip ? `http://${this.ip}:${this.port}/${this.token}` : null; }

  async start() {
    this.accepting = true;
    clearTimeout(this.windTimer);
    if (this.server && this.token) return;
    const lan = lanInfo();
    if (!lan) throw new Error("Wi-Fi is not connected");
    this.token = crypto.randomBytes(6).toString("base64url");   // a new link each round
    if (this.server) return;                  // still winding down: keep its running uploads
    this.ip = lan.address;
    this.server = http.createServer((req, res) => this.route(req, res).catch((e) => {
      this.log("drop:", e.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }));
    await new Promise((resolve, reject) => {
      this.server.once("error", (e) => (e.code === "EADDRINUSE" ? this.server.listen(0, lan.address, resolve) : reject(e)));
      this.server.listen(PORT, lan.address, resolve);
    });
    this.port = this.server.address().port;
    this.log(`drop page on ${this.port}`);
  }

  // Sharing turned off: the link stops working (new token next time), running uploads finish
  // (for at most WIND_MAX_MS), then the server closes.
  wind() {
    this.accepting = false;
    this.token = null;
    this.clearOffer();
    for (const s of this.sessions.values()) if (s.state === "ask") s.decide(false);
    const busy = [...this.sessions.values()].filter((s) => s.state === "receiving");
    if (!busy.length) return this.stop();
    let left = busy.length;
    for (const s of busy) s.once("close", () => { if (--left === 0 && !this.accepting) this.stop(); });
    clearTimeout(this.windTimer);
    this.windTimer = setTimeout(() => { if (!this.accepting) { for (const s of busy) s.fail(new Error("sharing turned off")); this.stop(); } }, WIND_MAX_MS);
    this.windTimer.unref();
  }

  stop() {
    this.accepting = false;
    clearTimeout(this.windTimer);
    if (this.server) { this.server.close(); this.server.closeAllConnections?.(); this.server = null; }
    for (const s of this.sessions.values()) if (s.state === "ask") s.decide(false);
    this.sessions.clear();
    this.token = null;
  }

  offer(paths) {
    const known = new Set(this.offered.map((f) => f.path));
    for (const p of paths) {
      if (known.has(p)) continue;
      const st = fs.statSync(p);
      this.offered.push({ id: crypto.randomBytes(6).toString("hex"), path: p, name: path.basename(p), size: st.size });
    }
  }
  clearOffer() { this.offered = []; }

  async route(req, res) {
    const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    // While winding down (token cleared) only the uploads of accepted sessions get through.
    const winding = !this.token && parts[1] === "upload";
    if (!winding && ((this.bad.get(ip) || 0) > 20 || !this.token || parts[0] !== this.token)) {
      if (parts[0] && parts[0] !== "favicon.ico") this.bad.set(ip, (this.bad.get(ip) || 0) + 1);
      res.writeHead(404); return res.end();
    }
    const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
    const sub = parts.slice(1).join("/");
    if (!sub && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(page(this.name));
    }
    if (sub === "list") return json(200, { name: this.name, files: this.offered.map(({ id, name, size }) => ({ id, name, size })) });
    if (parts[1] === "file" && parts[2]) {
      const f = this.offered.find((x) => x.id === parts[2]);
      if (!f) { res.writeHead(404); return res.end(); }
      let st;
      try { st = fs.statSync(f.path); } catch { res.writeHead(410); return res.end(); }
      res.writeHead(200, { "Content-Type": mimeOf(f.path), "Content-Length": st.size,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
      return fs.createReadStream(f.path).pipe(res);
    }
    if (sub === "prepare" && req.method === "POST") return this.accepting ? this.prepare(req, ip, json) : json(403, { error: "Sharing is off" });
    if (sub === "upload" && req.method === "PUT") return this.upload(req, url, ip, json);
    res.writeHead(404); res.end();
  }

  async prepare(req, ip, json) {
    let body = "";
    for await (const d of req) { body += d; if (body.length > 1e6) return json(400, { error: "too large" }); }
    let list;
    try { list = JSON.parse(body).files; } catch { return json(400, { error: "bad body" }); }
    if (!Array.isArray(list) || !list.length) return json(400, { error: "no files" });
    if ([...this.sessions.values()].some((s) => s.ip === ip && s.state === "ask")) return json(409, { error: "busy" });
    const files = list.slice(0, 200).map((f, i) => ({ id: String(i), name: String(f.name || "file").slice(0, 200), size: Math.max(0, Number(f.size) || 0), mime: String(f.type || "application/octet-stream") }));
    const s = new EventEmitter();
    Object.assign(s, { id: crypto.randomBytes(8).toString("hex"), ip, peer: `${deviceFromUA(req.headers["user-agent"])} (browser)`, files, state: "ask",
      total: files.reduce((n, f) => n + f.size, 0), done: 0, saved: [], slots: new Map() });
    this.sessions.set(s.id, s);
    const timer = setTimeout(() => s.decide(false), ASK_MS);
    s.decide = (accept, destFor) => {
      if (s.state !== "ask") return false;
      clearTimeout(timer);
      if (!accept) { s.state = "declined"; json(403, { error: "Declined on the phone" }); this.sessions.delete(s.id); s.emit("close"); return true; }
      for (const f of files) s.slots.set(f.id, { meta: f, path: destFor(f), got: 0, complete: false });
      s.state = "receiving";
      json(200, { session: s.id });
      return true;
    };
    s.fail = (err) => {
      if (s.state === "done" || s.state === "failed") return;
      s.state = "failed";
      for (const slot of s.slots.values()) if (!slot.complete) { try { fs.unlinkSync(slot.path); } catch { /* not created */ } }
      this.sessions.delete(s.id);
      s.emit("error", err);
      s.emit("close");
    };
    req.socket.on("close", () => { if (s.state === "ask") { clearTimeout(timer); s.state = "cancelled"; this.sessions.delete(s.id); s.emit("error", new Error("the page was closed")); s.emit("close"); } });
    this.emit("request", s);
  }

  upload(req, url, ip, json) {
    const s = this.sessions.get(url.searchParams.get("session") || "");
    const slot = s && s.slots.get(url.searchParams.get("i") || "");
    if (!s || s.ip !== ip || !slot || s.state !== "receiving") { req.resume(); return json(403, { error: "not allowed" }); }
    if (slot.complete || slot.busy) { req.resume(); return json(409, { error: "already sent" }); }   // never touches the file
    slot.busy = true;
    fs.mkdirSync(path.dirname(slot.path), { recursive: true });
    const out = fs.createWriteStream(slot.path, { flags: "wx" });
    let failed = false;
    req.on("data", (d) => {
      slot.got += d.length; s.done += d.length;
      if (slot.got > slot.meta.size) { failed = true; req.destroy(); out.destroy(); s.fail(new Error("file larger than announced")); }
      s.emit("progress", { done: s.done, total: s.total });
    });
    req.pipe(out);
    out.on("error", (e) => { failed = true; req.destroy(); s.fail(e); });
    req.on("close", () => { if (!req.complete && !failed) { failed = true; out.destroy(); s.fail(new Error("upload interrupted")); } });
    out.on("finish", () => {
      if (failed) return;
      slot.complete = true;
      s.saved.push(slot.path);
      json(200, { ok: true });
      if ([...s.slots.values()].every((x) => x.complete)) { s.state = "done"; s.emit("done", { saved: s.saved }); s.emit("close"); this.sessions.delete(s.id); }
    });
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// The page the other phone sees. Self-contained (no external files), works in Safari.
function page(name) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Share with ${esc(name)}</title>
<style>
:root{color-scheme:light dark;--bg:#f4f4f6;--card:#fff;--text:#111;--dim:#666;--acc:#10b981;--line:#e3e3e8}
@media(prefers-color-scheme:dark){:root{--bg:#0a0a0b;--card:#17171a;--text:#eee;--dim:#999;--line:#2a2a2e}}
*{box-sizing:border-box}body{margin:0;font:16px/1.4 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--text);padding:24px 16px 40px;max-width:560px;margin:auto}
h1{font-size:26px;margin:0 0 4px}p{color:var(--dim);margin:0 0 18px}
.card{background:var(--card);border-radius:16px;padding:16px;margin:0 0 16px;border:1px solid var(--line)}
h2{font-size:15px;margin:0 0 10px}
button,.btn{display:block;width:100%;height:50px;border:0;border-radius:25px;background:var(--acc);color:#fff;font:600 17px -apple-system,system-ui,sans-serif;text-align:center;line-height:50px;text-decoration:none}
button:disabled{opacity:.4}
.row{display:flex;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid var(--line);align-items:center}
.row a{color:var(--acc);font-weight:600;text-decoration:none;white-space:nowrap}
.n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden;margin-top:12px}.bar b{display:block;height:100%;width:0;background:var(--acc)}
#msg{margin-top:10px;color:var(--dim);min-height:1.4em}
input{display:none}
</style></head><body>
<h1>Share with ${esc(name)}</h1><p>Same Wi-Fi only. This page works while sharing is on.</p>
<div class="card"><h2>Send to ${esc(name)}</h2>
<label class="btn" for="f">Choose photos or files</label><input id="f" type="file" multiple>
<div class="bar" id="bar" hidden><b id="fill"></b></div><div id="msg"></div></div>
<div class="card" id="dl" hidden><h2>Files from ${esc(name)}</h2><div id="list"></div></div>
<script>
const base=location.pathname.replace(/\\/$/,"");
const msg=t=>document.getElementById("msg").textContent=t;
const size=n=>n>=1e9?(n/1e9).toFixed(1)+" GB":n>=1e6?(n/1e6).toFixed(1)+" MB":Math.max(1,Math.round(n/1e3))+" kB";
async function list(){try{const r=await (await fetch(base+"/list")).json();const L=document.getElementById("list");L.innerHTML="";
for(const f of r.files){const d=document.createElement("div");d.className="row";d.innerHTML='<span class="n"></span><a>Download</a>';d.firstChild.textContent=f.name+" · "+size(f.size);d.lastChild.href=base+"/file/"+f.id;L.append(d)}
document.getElementById("dl").hidden=!r.files.length}catch(e){}}
document.getElementById("f").onchange=async e=>{const files=[...e.target.files];if(!files.length)return;
msg("Waiting for ${esc(name)} to accept...");
let r;try{r=await fetch(base+"/prepare",{method:"POST",body:JSON.stringify({files:files.map(f=>({name:f.name,size:f.size,type:f.type}))})})}catch(x){return msg("The phone did not answer. Is sharing still on?")}
const j=await r.json().catch(()=>({}));if(!r.ok)return msg(j.error||"Declined");
const total=files.reduce((n,f)=>n+f.size,0);let done=0;document.getElementById("bar").hidden=false;
for(let i=0;i<files.length;i++){msg("Sending "+files[i].name);
await new Promise((ok,bad)=>{const x=new XMLHttpRequest();x.open("PUT",base+"/upload?session="+j.session+"&i="+i);
x.upload.onprogress=p=>{document.getElementById("fill").style.width=((done+p.loaded)/total*100)+"%"};
x.onload=()=>x.status==200?ok():bad();x.onerror=bad;x.send(files[i])}).catch(()=>{msg("Failed while sending "+files[i].name);throw 0});
done+=files[i].size}
msg("Sent "+files.length+" file"+(files.length>1?"s":"")+". Done.");e.target.value=""};
list();setInterval(list,5000);
</script></body></html>`;
}
