// Screen recording: start and stop bin/screenrec (wf-recorder in the user unit phone-screenrec)
// and tell the pages when it starts or stops. Nothing runs while not recording; the state is the
// flag file $XDG_RUNTIME_DIR/phone-screenrec ("<start epoch> <file>"), read on demand.
//   GET  /api/screenrec          -> {ok, on, since, file}
//   POST /api/screenrec {on, delay?}  on: true starts (after delay ms, default 0), false stops
//   POST /api/screenrec/changed  (from bin/screenrec) -> broadcasts {type:"screenrec", on, since, file}

import fs from "node:fs";
import path from "node:path";
import { ROOT, run, broadcast } from "./util.mjs";

const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
const FLAG = path.join(RUN, "phone-screenrec");
const BIN = path.join(ROOT, "bin/screenrec");

export function state() {
  try {
    const [since, ...f] = fs.readFileSync(FLAG, "utf8").trim().split(" ");
    return { on: true, since: Number(since) * 1000, file: f.join(" ") };
  } catch { return { on: false, since: null, file: null }; }
}

export async function handle(p, method, b) {
  if (p === "/api/screenrec/changed" && method === "POST") {
    broadcast({ type: "screenrec", ...state() });
    return { ok: true };
  }
  if (p !== "/api/screenrec") return undefined;
  if (method !== "POST") return { ok: true, ...state() };
  if (typeof b.on !== "boolean") return { ok: false, error: "on must be true or false" };
  const delay = Math.max(0, Math.min(5000, Number(b.delay) || 0));
  const r = await run(BIN, b.on ? ["start", String(Math.round(delay))] : ["stop"], { timeout: 25000 });
  if (!r.ok) return { ok: false, error: (r.err || "screenrec failed").slice(0, 200) };
  return { ok: true, ...state(), starting: b.on && !state().on };
}
