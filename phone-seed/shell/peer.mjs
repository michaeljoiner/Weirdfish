// Who is on the other end of a 127.0.0.1 connection to phone-server (security audit 2026-11-04, fix 1;
// tmp/security/sandbox-audit/report.html). The browser extension's routes (EXT_PATHS in server.mjs) used to be let
// through on the Origin header alone; any local program can send that header (a Flatpak with network shares this
// network namespace). Now they also need the connection to come from the phone's own Chromium: the process holding
// the client socket must run the host's browser binary (compared by device and inode, not by path name: a sandbox
// can have its own file at /usr/lib/chromium/chromium) and must not sit in a Flatpak scope.
//
// peerPid(req, procRoot)      -> pid holding the client end of req's socket, or null
// fromBrowser(req, opts)      -> true only for the phone's own Chromium (any of its processes: the extension's
//                                requests come from its network service process, the same binary)
// Every failure answers null / false: the route then needs the API token like any other.

import fs from "node:fs";

export const BROWSER_BIN = "/usr/lib/chromium/chromium";

// /proc/net/tcp: the client's socket has local port = the client's port and remote port = the server's. Both addresses
// must be 127.0.0.1 (0100007F) too (security review #68): 127.0.0.0/8 is all loopback, so a process that binds
// 127.0.0.2 with the browser's source port made a second line with the same ports, and a port-only match could pick the
// browser's line for the impostor's connection. The callers also require the connection itself to come from 127.0.0.1.
const LOOP = "0100007F";
export function parseTcp(text, clientPort, serverPort) {
  const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
  for (const line of String(text).split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    const [laddr, lport = ""] = f[1].toUpperCase().split(":"), [raddr, rport = ""] = f[2].toUpperCase().split(":");
    // inode 0 is a TIME_WAIT line (no socket): keep looking, the live connection may come after it
    if (laddr === LOOP && raddr === LOOP && lport === hex(clientPort) && rport === hex(serverPort) && f[9] !== "0") return f[9];
  }
  return null;
}
export const fromLoopback = (req) => { const s = req && req.socket; return !!s && /^(::ffff:)?127\.0\.0\.1$/.test(String(s.remoteAddress || "")) && /^(::ffff:)?127\.0\.0\.1$/.test(String(s.localAddress || "")); };

export function peerPid(req, procRoot = "/proc") {
  try {
    const s = req.socket;
    if (!s || !Number.isInteger(s.remotePort) || !Number.isInteger(s.localPort)) return null;
    const inode = parseTcp(fs.readFileSync(procRoot + "/net/tcp", "utf8"), s.remotePort, s.localPort);
    if (!inode) return null;
    const want = `socket:[${inode}]`;
    for (const pid of fs.readdirSync(procRoot)) {
      if (!/^\d+$/.test(pid)) continue;
      let fds;
      try { fds = fs.readdirSync(`${procRoot}/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        try { if (fs.readlinkSync(`${procRoot}/${pid}/fd/${fd}`) === want) return Number(pid); } catch { /* gone */ }
      }
    }
  } catch { /* no /proc */ }
  return null;
}

export function fromBrowser(req, { procRoot = "/proc", browserBin = BROWSER_BIN } = {}) {
  if (req._fromBrowser !== undefined) return req._fromBrowser;
  if (req.socket && req.socket._fromBrowser !== undefined) return (req._fromBrowser = req.socket._fromBrowser);   // kept per socket, as below
  let ok = false;
  if (!fromLoopback(req)) { req._fromBrowser = false; return false; }
  try {
    const sk = req.socket;
    if (sk && Number.isInteger(sk.remotePort) && Number.isInteger(sk.localPort)) {
      const inode = parseTcp(fs.readFileSync(procRoot + "/net/tcp", "utf8"), sk.remotePort, sk.localPort);
      const bin = fs.statSync(browserBin), want = inode && `socket:[${inode}]`;
      // Only the browser's own processes are searched for the socket (cheaper on the A510s than every process's fds,
      // and a shorter window): a process that is not the browser binary cannot pass anyway.
      for (const pid of want ? fs.readdirSync(procRoot) : []) {
        if (!/^\d+$/.test(pid)) continue;
        let exe;
        try { exe = fs.statSync(`${procRoot}/${pid}/exe`); } catch { continue; }
        if (exe.dev !== bin.dev || exe.ino !== bin.ino) continue;
        let cg = "";
        try { cg = fs.readFileSync(`${procRoot}/${pid}/cgroup`, "utf8"); } catch { /* none */ }
        if (/app-flatpak-/.test(cg)) continue;
        let fds;
        try { fds = fs.readdirSync(`${procRoot}/${pid}/fd`); } catch { continue; }
        if (fds.some((fd) => { try { return fs.readlinkSync(`${procRoot}/${pid}/fd/${fd}`) === want; } catch { return false; } })) { ok = true; break; }
      }
    }
  } catch { ok = false; }
  req._fromBrowser = ok;
  if (req.socket) req.socket._fromBrowser = ok;
  return ok;
}

// The shell's own page and the lock page (passcode lane, 2026-11-07: Passwords #996, Automations #1003, locked camera
// #1007, Messages #1010). The client socket's process must be WebKit's network process (the binary, by device and inode)
// running in the phone-shell or phone-locker unit's cgroup (systemd puts it there, under the unit that started it), and
// not in a Flatpak scope. Code running as the owner can move a process between its own user units, so this is a strong
// filter against sandboxed apps and stray clients (curl with the token, an agent), not against the owner's own code
// (docs/SECURITY.md T7, C8). Every failure answers false.
export const WEBKIT_NET = ["/usr/lib/webkitgtk-6.0/WebKitNetworkProcess", "/usr/lib/webkit2gtk-4.1/WebKitNetworkProcess"];
// The answer is kept on the socket (#135, #133 item 6): a keep-alive connection has the same process at its other
// end for its whole life, and each check reads /proc/net/tcp and every WebKit process's fds.
function fromUnitWebKit(req, unit, { procRoot = "/proc", netBins = WEBKIT_NET } = {}) {
  const key = "_from_" + unit;
  if (req[key] !== undefined) return req[key];
  if (req.socket && req.socket[key] !== undefined) return (req[key] = req.socket[key]);
  let ok = false;
  if (!fromLoopback(req)) { req[key] = false; return false; }      // review #68: both ends 127.0.0.1
  try {
    const sk = req.socket;
    if (sk && Number.isInteger(sk.remotePort) && Number.isInteger(sk.localPort)) {
      const inode = parseTcp(fs.readFileSync(procRoot + "/net/tcp", "utf8"), sk.remotePort, sk.localPort);
      const bins = netBins.map((b) => { try { return fs.statSync(b); } catch { return null; } }).filter(Boolean);
      const want = inode && `socket:[${inode}]`;
      for (const pid of want && bins.length ? fs.readdirSync(procRoot) : []) {
        if (!/^\d+$/.test(pid)) continue;
        let exe;
        try { exe = fs.statSync(`${procRoot}/${pid}/exe`); } catch { continue; }
        if (!bins.some((b) => b.dev === exe.dev && b.ino === exe.ino)) continue;
        let cg = "";
        try { cg = fs.readFileSync(`${procRoot}/${pid}/cgroup`, "utf8"); } catch { continue; }
        if (/app-flatpak-/.test(cg) || !new RegExp("/" + unit.replace(".", "\\.") + "(/|\\s|$)", "m").test(cg)) continue;
        let fds;
        try { fds = fs.readdirSync(`${procRoot}/${pid}/fd`); } catch { continue; }
        if (fds.some((fd) => { try { return fs.readlinkSync(`${procRoot}/${pid}/fd/${fd}`) === want; } catch { return false; } })) { ok = true; break; }
      }
    }
  } catch { ok = false; }
  req[key] = ok;
  if (req.socket) req.socket[key] = ok;
  return ok;
}
export const fromShell = (req, opts) => fromUnitWebKit(req, "phone-shell.service", opts);
export const fromLocker = (req, opts) => fromUnitWebKit(req, "phone-locker.service", opts);
export const fromOverlay = (req, opts) => fromUnitWebKit(req, "phone-overlay.service", opts);
