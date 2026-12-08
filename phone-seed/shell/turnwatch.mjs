// How a running agent turn notices new output in its file (server.mjs makeTurnRuntime, #80).
// New output wakes the reader through inotify on the turn directory (fs.watch) with a 5 s check for a missed event;
// without inotify (or after the watcher fails) a 250 ms poll does it. An OpenCode turn also gets its 5 s retry
// watcher, and that one must survive a watcher failure too: until #80 the 'error' path re-armed only the poll, so
// an OpenCode turn stuck in provider retries was never ended and held the sleep inhibitor up to the 40-minute cap.
import fs from "node:fs";

// rt: the turn runtime (fields timer, ocTimer, kickT, watch). opts: { dir, base, read, kick, oc (async fn or null),
// watch (fs.watch, injectable for tests) }.
export function stopTurnWatch(rt) {
  clearInterval(rt.timer); rt.timer = null;
  clearTimeout(rt.kickT); rt.kickT = null;
  clearInterval(rt.ocTimer); rt.ocTimer = null;
  if (rt.watch) { try { rt.watch.close(); } catch { /* closed */ } rt.watch = null; }
}

function armTimers(rt, opts, pollMs) {
  rt.timer = setInterval(() => opts.read(), pollMs);
  if (opts.oc) rt.ocTimer = setInterval(() => { opts.oc().catch(() => {}); }, 5000);
}

export function startTurnWatch(rt, opts) {
  stopTurnWatch(rt);
  const watchFn = opts.watch || fs.watch;
  try {
    rt.watch = watchFn(opts.dir, { persistent: false }, (ev, name) => { if (!name || name === opts.base) opts.kick(); });
    rt.watch.on("error", () => { stopTurnWatch(rt); armTimers(rt, opts, 250); });
  } catch { rt.watch = null; }
  armTimers(rt, opts, rt.watch ? 5000 : 250);
}
