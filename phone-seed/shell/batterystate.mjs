// The battery's level and charge state, read once and shared (#133 item 2). Each sysfs read of the battery is an ADSP
// round trip (5 to 40 ms); read with readFileSync it blocked every request, and status, the control center and the
// battery poll each read it on their own. Here: async reads, callers at the same moment share one, and the answer is
// kept until the power_supply udev monitor (notifications.mjs) reports a change, 30 s at most.
import fsp from "node:fs/promises";

const BAT = (process.env.PHONE_POWER_SUPPLY || "/sys/class/power_supply") + "/qcom-battmgr-bat";
const KEEP_MS = 30000;
let last = null, at = 0, gen = 0, inflight = null;

const text = (f) => fsp.readFile(f, "utf8").then((t) => t.trim(), () => null);

// {capacity: 0-100 or null, status: "Charging" | "Discharging" | "Full" | "Not charging" | null}
export function battery() {
  if (last && Date.now() - at < KEEP_MS) return Promise.resolve(last);
  if (inflight && inflight.gen === gen) return inflight.p;
  const g = gen;
  const p = Promise.all([text(`${BAT}/capacity`), text(`${BAT}/status`)]).then(([c, status]) => {
    const n = c == null || c === "" ? NaN : Number(c);
    const r = { capacity: Number.isFinite(n) ? n : null, status: status || null };
    if (g === gen) { last = r; at = Date.now(); }
    return r;
  }).finally(() => { if (inflight && inflight.p === p) inflight = null; });
  inflight = { gen: g, p };
  return p;
}

// A power_supply change (charger in or out, a level step): the next battery() reads afresh.
export function changed() { gen++; last = null; }
