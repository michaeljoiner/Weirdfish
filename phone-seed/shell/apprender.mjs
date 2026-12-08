// apprender.mjs: open a web app in headless Chromium, with phone-server's token, and say what it shows (board #59).
// bin/app-check --render and POST /api/apps/check use it, so an agent gets a screenshot, the page's errors and its
// visible text in one call, about 5 to 10 s, while the phone is locked too. Agents must not hand-roll their own
// headless browser or CDP scripts: this is the sanctioned way (AGENTS.md rule 3, docs/APPS.md).
// It only loads the page: no taps, no typing. The app runs on 127.0.0.1:7777 with the shell's token, as it does on
// the phone, so what its startup code does (localStorage, API reads) is real.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const VIEW = { width: 412, height: 919 };   // the panel 1080x2412 at the default scale 2.62, in CSS px

export function findChromium() {
  if (process.env.APP_CHECK_CHROMIUM === "none") return null;   // tests: behave as if there were none
  return [process.env.APP_CHECK_CHROMIUM, "/usr/lib/chromium/chromium", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p)) || null;
}

function apiToken() {
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  try { return fs.readFileSync(path.join(dir, "phone-api-token"), "utf8").trim(); } catch { return ""; }
}

// renderApp(id) -> {ok:true, url, screenshot, size, text, pageErrors, console, failed, overflow, ms}
//               | {ok:false, skipped?:true, error}   (skipped: rendering is not possible here; look on screen instead)
export async function renderApp(id, { api = process.env.PHONE_API || "http://127.0.0.1:7777", out, timeoutMs = 15000, settleMs = 1200 } = {}) {
  const t0 = Date.now();
  const chromium = findChromium();
  if (!chromium) return { ok: false, skipped: true, error: "no Chromium here (/usr/lib/chromium/chromium)" };
  const base = api.replace(/\/+$/, "");
  const url = `${base}/apps/${encodeURIComponent(id)}/index.html`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (r.status === 404) return { ok: false, error: `phone-server does not serve apps/${id}: is the app under ~/phone/apps or ~/.local/share/phone/apps, with an index.html?` };
  } catch (e) { return { ok: false, skipped: true, error: `phone-server is not answering at ${base} (${e.cause?.code || e.message})` }; }
  const token = apiToken();
  out ||= path.join(os.tmpdir(), `app-check-${id}.png`);
  const tmpRoot = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const profile = fs.mkdtempSync(path.join(tmpRoot, "app-check."));
  const ch = spawn(chromium, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-background-networking", "--disable-sync", "--mute-audio", "--hide-scrollbars", `--user-data-dir=${profile}`,
    `--window-size=${VIEW.width},${VIEW.height}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore", detached: true });
  const res = { ok: false, url };
  let ws = null;
  try {
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100);
      try { port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { /* not yet */ }
      if (ch.exitCode != null) throw new Error(`Chromium exited (${ch.exitCode}) before it started`);
    }
    if (!port) throw new Error("Chromium did not start in 10 s");
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error("DevTools did not connect")); });
    let id_ = 0, loaded = false;
    const waiting = new Map();
    const pageErrors = [], consoleMsgs = [], failed = [], reqs = new Map();
    const send = (method, params = {}) => new Promise((ok, bad) => {
      const n = ++id_;
      waiting.set(n, { ok, bad });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    const short = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 300);
    const local = (u) => String(u || "").replace(base, "");
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && waiting.has(m.id)) {
        const w = waiting.get(m.id); waiting.delete(m.id);
        return m.error ? w.bad(new Error(m.error.message)) : w.ok(m.result);
      }
      const p = m.params || {};
      if (m.method === "Page.loadEventFired") loaded = true;
      else if (m.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        pageErrors.push(short((d.exception && d.exception.description) || d.text) + (d.url ? ` (${local(d.url)}:${(d.lineNumber ?? 0) + 1})` : ""));
      } else if (m.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "warning" || p.type === "assert")) {
        consoleMsgs.push({ level: p.type === "warning" ? "warn" : "error", text: short((p.args || []).map((a) => a.value ?? a.description ?? "").join(" ")) });
      } else if (m.method === "Network.responseReceived" && p.response && p.response.status >= 400 && !/favicon\.ico$/.test(p.response.url)) {
        failed.push(`${p.response.status} ${local(p.response.url)}`);
      } else if (m.method === "Network.requestWillBeSent") {
        reqs.set(p.requestId, p.request && p.request.url);
      } else if (m.method === "Network.loadingFailed" && !p.canceled) {
        failed.push(`${p.errorText} ${local(reqs.get(p.requestId))}`);
      }
    };
    await send("Network.enable");
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: true });
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    if (token) await send("Network.setCookie", { name: "phone_token", value: token, url: base + "/", path: "/" });
    await send("Page.navigate", { url });
    const until = t0 + timeoutMs;
    while (!loaded && Date.now() < until) await sleep(100);
    if (!loaded) throw new Error(`the page did not finish loading in ${Math.round(timeoutMs / 1000)} s`);
    await sleep(settleMs);   // the app's first render and its startup fetches
    const ev = await send("Runtime.evaluate", { returnByValue: true, expression:
      "({text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 600)," +
      " overflow: document.documentElement.scrollWidth > innerWidth + 1, title: document.title})" });
    const v = (ev && ev.result && ev.result.value) || {};
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
    Object.assign(res, { ok: true, screenshot: out, size: `${VIEW.width}x${VIEW.height}`, title: v.title || "", text: v.text || "",
      pageErrors, console: consoleMsgs, failed, overflow: !!v.overflow, tokenSent: !!token });
  } catch (e) {
    res.error = String(e.message || e);
  } finally {
    try { ws && ws.close(); } catch { /* closed */ }
    try { process.kill(-ch.pid, "SIGTERM"); } catch { /* gone */ }
    for (let i = 0; i < 30 && ch.exitCode == null && ch.signalCode == null; i++) await sleep(100);
    try { process.kill(-ch.pid, "SIGKILL"); } catch { /* gone */ }
    await sleep(200);
    fs.rmSync(profile, { recursive: true, force: true });
    res.ms = Date.now() - t0;
  }
  return res;
}
