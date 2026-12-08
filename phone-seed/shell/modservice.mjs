// Service mods (#280, docs/MODS-V2.md "Service mods"): a program in a mod's folder, run by the server as the transient
// user unit phone-mod-<id> with MemoryMax, CPUQuota and Restart=on-failure. shell/mods.mjs decides which services
// should run (enabled, the owner's level 2 OK for this version, not the stock look) and calls sync(); this module
// starts and stops them, freezes the ones without the run:background permission while the screen is off, proxies
// /api/mod/<id>/... to the service's own unix socket, and reports a crash loop (5 restarts in 10 minutes) or a memory
// kill to mods.mjs, which switches that mod off.
//
// The program: service/main.mjs or main.js (node), main.py (python3) or an executable service/main. It gets
//   PHONE_API          http://127.0.0.1:7777 (send the X-Phone-Token line of PHONE_API_HEADER, and X-Phone-Mod: <id>)
//   PHONE_API_HEADER   the token header file
//   PHONE_MOD_ID       its mod id
//   PHONE_MOD_SOCKET   the unix socket to serve its routes on (HTTP): GET /hello there is GET /api/mod/<id>/hello
//   PHONE_MOD_DATA     a folder of its own for data (kept when it is switched off, removed with the mod)
// Backends: "systemd" on the phone; "spawn" (a child process with the same restart rule) for tests and a dev Mac.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, execFile } from "node:child_process";

export const SERVICE_LIMITS = { memoryMB: 150, cpuPercent: 20, minMemoryMB: 16, maxMemoryMB: 512, minCpuPercent: 5, maxCpuPercent: 100,
  restarts: 5, windowMs: 10 * 60 * 1000, restartSec: 2, files: 50, bytes: 2 * 1024 * 1024, pollMs: 20000, socketWaitMs: 3000 };
export const REASONS = {
  loop: (n = SERVICE_LIMITS.restarts) => `Its background part kept stopping (${n} times in ${SERVICE_LIMITS.windowMs / 60000} minutes).`,
  memory: (mb) => `Its background part used more than its ${mb} MB of memory.`,
  start: "Its background part has no program to start (service/main.mjs, main.py or an executable main).",
};
export const unitName = (id) => `phone-mod-${id}`;

// The program to run for a service folder, or null.
export function programOf(dir) {
  const has = (f) => { try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; } };
  if (has("main.mjs")) return { cmd: process.execPath, args: [path.join(dir, "main.mjs")] };
  if (has("main.js")) return { cmd: process.execPath, args: [path.join(dir, "main.js")] };
  if (has("main.py")) return { cmd: process.env.PHONE_PYTHON || "python3", args: [path.join(dir, "main.py")] };
  if (has("main")) { try { fs.accessSync(path.join(dir, "main"), fs.constants.X_OK); return { cmd: path.join(dir, "main"), args: [] }; } catch { return null; } }
  return null;
}

// systemd-run's arguments for one service (pure; the phone's backend runs them).
export function unitArgs(s) {
  const p = (k, v) => ["-p", `${k}=${v}`];
  return ["--user", "--unit", unitName(s.id), "--collect", "--quiet", "--description", `Mod ${s.id} (background part)${s.key ? ` v${String(s.key).slice(0, 12)}` : ""}`,
    ...p("MemoryMax", `${s.memoryMB}M`), ...p("MemorySwapMax", "0"), ...p("CPUQuota", `${s.cpuPercent}%`),
    ...p("Restart", "on-failure"), ...p("RestartSec", `${SERVICE_LIMITS.restartSec}s`), ...p("StartLimitIntervalSec", "0"),
    ...p("OOMPolicy", "stop"), ...p("TimeoutStopSec", "5s"),
    "--working-directory", s.dir, ...Object.entries(s.env).map(([k, v]) => `--setenv=${k}=${v}`), "--", s.program.cmd, ...s.program.args];
}

const run = (cmd, args, timeout = 8000) => new Promise((resolve) => execFile(cmd, args, { timeout }, (err, out, errOut) =>
  resolve({ ok: !err, out: String(out || ""), err: String(errOut || (err && err.message) || "") })));

// ---- backends: start(spec, events) / stop(id) / freeze(id, on) / poll(id) ----

// systemd user units. Restarts are systemd's; poll() reads NRestarts and Result for the fault check.
export function systemdBackend({ exec = run } = {}) {
  return {
    name: "systemd",
    async start(s) {
      const unit = unitName(s.id);
      const st = await this.poll(s.id);
      const live = st && ["active", "activating", "reloading"].includes(st.state);
      // still running from before a server restart: kept when it runs this version, else started again
      if (live && (!s.key || st.description.endsWith(` v${String(s.key).slice(0, 12)}`))) return { ok: true, adopted: true, restarts: st.restarts };
      if (live) await exec("systemctl", ["--user", "stop", unit + ".service"]);
      await exec("systemctl", ["--user", "reset-failed", unit + ".service"]);
      const r = await exec("systemd-run", unitArgs(s));
      return r.ok ? { ok: true, restarts: 0 } : { ok: false, error: r.err.trim().slice(0, 200) };
    },
    async stop(id) { await exec("systemctl", ["--user", "stop", unitName(id) + ".service"]); },
    // the phone-mod-* units running now: a server restart sweeps the ones no mod wants any more
    async list() {
      const r = await exec("systemctl", ["--user", "list-units", "phone-mod-*.service", "--plain", "--no-legend", "--state=active,activating,reloading"]);
      return r.ok ? r.out.split("\n").map((l) => /^phone-mod-([a-z0-9][a-z0-9-]{0,47})\.service\s/.exec(l.trim())).filter(Boolean).map((x) => x[1]) : [];
    },
    async freeze(id, on) { await exec("systemctl", ["--user", on ? "freeze" : "thaw", unitName(id) + ".service"]); },
    async poll(id) {
      const r = await exec("systemctl", ["--user", "show", unitName(id) + ".service", "-p", "ActiveState", "-p", "NRestarts", "-p", "Result", "-p", "LoadState", "-p", "Description"]);
      if (!r.ok) return null;
      const kv = Object.fromEntries(r.out.trim().split("\n").map((l) => l.split("=")).map(([k, ...v]) => [k, v.join("=")]));
      if (kv.LoadState === "not-found") return null;
      return { state: kv.ActiveState, restarts: Number(kv.NRestarts) || 0, oom: kv.Result === "oom-kill", description: kv.Description || "" };
    },
  };
}

// A child process per service with the unit's restart rule (on failure, after restartMs). No memory or CPU limit:
// for tests and a development Mac only.
export function spawnBackend({ restartMs = SERVICE_LIMITS.restartSec * 1000 } = {}) {
  const kids = new Map();   // id -> {proc, restarts, stopped, oom, timer}
  const launch = (s, k) => {
    const proc = spawn(s.program.cmd, s.program.args, { cwd: s.dir, env: { ...process.env, ...s.env }, stdio: ["ignore", "inherit", "inherit"] });
    k.proc = proc;
    proc.on("exit", (code, signal) => {
      if (k.proc !== proc) return;
      k.proc = null;
      if (k.stopped || (code === 0 && !signal)) return;
      k.restarts++;
      k.timer = setTimeout(() => { if (!k.stopped) launch(s, k); }, restartMs);
    });
    proc.on("error", () => {});
  };
  return {
    name: "spawn",
    async start(s) {
      const old = kids.get(s.id);
      if (old && !old.stopped) return { ok: true, adopted: true, restarts: old.restarts };
      const k = { proc: null, restarts: 0, stopped: false, oom: false, timer: 0 };
      kids.set(s.id, k);
      launch(s, k);
      return { ok: true, restarts: 0 };
    },
    async stop(id) {
      const k = kids.get(id);
      if (!k) return;
      k.stopped = true;
      clearTimeout(k.timer);
      const p = k.proc;
      kids.delete(id);
      if (p && p.exitCode == null) await new Promise((res) => { const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} res(); }, 3000); p.once("exit", () => { clearTimeout(t); res(); }); try { p.kill("SIGTERM"); } catch { clearTimeout(t); res(); } });
    },
    async list() { return [...kids.keys()]; },
    async freeze(id, on) { const k = kids.get(id); if (k && k.proc) try { k.proc.kill(on ? "SIGSTOP" : "SIGCONT"); } catch {} },
    async poll(id) { const k = kids.get(id); return k ? { state: k.proc ? "active" : "activating", restarts: k.restarts, oom: k.oom, pid: k.proc && k.proc.pid } : null; },
  };
}

// ---- the manager ----

// opts: {backend, runDir, api, headerFile, dataDir(id), onFault(id, reason), now}
export function createManager(opts) {
  const o = { now: () => Date.now(), ...opts };
  const sockDir = path.join(o.runDir, "phone-mods");
  const running = new Map();   // id -> {spec, restarts, times: [ms], started, frozen}
  let screen = "on", pollT = 0, chain = Promise.resolve(), swept = false;
  const socketOf = (id) => path.join(sockDir, id + ".sock");
  const serial = (fn) => (chain = chain.then(fn, fn));

  async function start(d) {
    const program = programOf(d.dir);
    if (!program) { o.onFault(d.id, REASONS.start); return; }
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const data = o.dataDir(d.id);
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    const sock = socketOf(d.id);
    const spec = { id: d.id, key: d.key, dir: d.dir, program, memoryMB: d.memoryMB, cpuPercent: d.cpuPercent, background: d.background,
      env: { PHONE_API: o.api, PHONE_API_HEADER: o.headerFile, PHONE_MOD_ID: d.id, PHONE_MOD_SOCKET: sock, PHONE_MOD_DATA: data } };
    const prev = await o.backend.poll(d.id);
    if (!prev || !["active", "activating"].includes(prev.state)) fs.rmSync(sock, { force: true });
    const r = await o.backend.start(spec);
    if (!r.ok) { console.error(`mods: ${d.id} background part did not start: ${r.error}`); o.onFault(d.id, REASONS.loop()); return; }
    running.set(d.id, { spec, key: d.key, restarts: r.restarts || 0, times: [], started: o.now(), frozen: false });
    console.log(`mods: ${d.id} background part ${r.adopted ? "already running" : "started"} (${o.backend.name}, ${d.memoryMB} MB, ${d.cpuPercent}% CPU)`);
    if (screen !== "on" && !d.background) await freeze(d.id, true);
    schedule();
  }
  async function stop(id) {
    running.delete(id);
    await o.backend.stop(id);
    fs.rmSync(socketOf(id), { force: true });
    console.log(`mods: ${id} background part stopped`);
  }
  async function freeze(id, on) {
    const r = running.get(id);
    if (!r || r.frozen === on) return;
    r.frozen = on;
    await o.backend.freeze(id, on);
  }

  // The fault check: restarts counted from the backend's counter, a memory kill at once.
  async function check() {
    for (const [id, r] of [...running]) {
      const st = await o.backend.poll(id);
      if (!running.has(id)) continue;
      if (!st) continue;
      const now = o.now();
      if (st.oom) { await stop(id); o.onFault(id, REASONS.memory(r.spec.memoryMB)); continue; }
      for (let i = r.restarts; i < st.restarts; i++) r.times.push(now);
      r.restarts = st.restarts;
      r.times = r.times.filter((t) => now - t < SERVICE_LIMITS.windowMs);
      if (r.times.length >= SERVICE_LIMITS.restarts) { await stop(id); o.onFault(id, REASONS.loop()); }
    }
  }
  function schedule() {
    clearTimeout(pollT);
    if (!running.size) return;
    pollT = setTimeout(() => serial(check).finally(schedule), o.pollMs || SERVICE_LIMITS.pollMs);
    pollT.unref?.();
  }

  return {
    // want: [{id, dir, memoryMB, cpuPercent, background, key}]: start what is missing, stop what is not wanted, restart
    // one whose code or limits changed (key).
    sync: (want) => serial(async () => {
      const byId = new Map(want.map((d) => [d.id, d]));
      if (!swept && o.backend.list) {
        swept = true;
        for (const id of await o.backend.list()) if (!byId.has(id) && !running.has(id)) { await o.backend.stop(id); fs.rmSync(socketOf(id), { force: true }); console.log(`mods: ${id} background part left from before stopped`); }
      }
      for (const id of [...running.keys()]) if (!byId.has(id) || byId.get(id).key !== running.get(id).key) await stop(id);
      for (const d of want) if (!running.has(d.id)) await start(d);
    }),
    check: () => serial(check),
    // the screen file (phone-screen: on, off or aod): services without run:background are frozen while it is dark
    screen: (state) => serial(async () => {
      screen = state === "on" ? "on" : "off";
      for (const [id, r] of running) if (!r.spec.background) await freeze(id, screen !== "on");
    }),
    running: () => [...running.keys()],
    status: (id) => { const r = running.get(id); return r ? { running: true, frozen: r.frozen, restarts: r.restarts, since: new Date(r.started).toISOString() } : { running: false }; },
    socket: (id) => (running.has(id) ? socketOf(id) : null),
    stopAll: () => serial(async () => { clearTimeout(pollT); for (const id of [...running.keys()]) await stop(id); }),
  };
}

// The socket of a service that just started may not be there yet: wait a little for it.
export async function waitSocket(sock, ms = SERVICE_LIMITS.socketWaitMs) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (fs.existsSync(sock)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return fs.existsSync(sock);
}

// One HTTP request to a service's socket. -> {status, headers, body: Buffer}
export function request(sock, { method = "GET", path: p = "/", headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, method, path: p, headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) }, timeout: timeoutMs }, (res) => {
      const parts = [];
      let n = 0;
      res.on("data", (c) => { n += c.length; if (n > 4 << 20) { req.destroy(new Error("answer too big")); return; } parts.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("the background part did not answer")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// Headers that go to a service: never the phone's token or cookies (the service has its own header file).
export function forwardHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) if (!/^(x-phone-token|cookie|authorization|host|connection|content-length|transfer-encoding)$/i.test(k)) out[k] = v;
  return out;
}
