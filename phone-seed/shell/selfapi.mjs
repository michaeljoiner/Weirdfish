// The server calling its own API (ask.mjs, assistant.mjs, runs.mjs). JSON in, parsed JSON or null out.
// #80: these fetches had no timeout, so one route that never answered (a daemon behind it hung) left the voice
// assistant or the Ask sheet "thinking" for good. Routes are local and answer in milliseconds; the few that can run
// long on purpose (an undo restores snapshots, an ask waits for the whole answer) get a longer cap.
import { apiHeaders } from "./util.mjs";

export const API_TIMEOUT_MS = 30000;
export const API_SLOW_TIMEOUT_MS = 180000;
const SLOW = /^\/api\/(undo|ask|assistant\/ask)(\/|$|\?)/;

export function apiTimeout(p) { return SLOW.test(p) ? API_SLOW_TIMEOUT_MS : API_TIMEOUT_MS; }

export function selfApi(base, p, body, timeoutMs = apiTimeout(p)) {
  const opt = body === undefined ? { headers: apiHeaders() } : { method: "POST", headers: apiHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) };
  opt.signal = AbortSignal.timeout(timeoutMs);
  return fetch(base + p, opt).then((r) => r.json()).catch(() => null);
}
