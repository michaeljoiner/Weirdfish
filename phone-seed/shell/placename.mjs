// Offline reverse geocoding: the town a position is in, from GeoNames cities1000 (places with 1000 or more
// people, CC BY 4.0, https://www.geonames.org; trimmed copy in shell/data/places.tsv.gz, built by
// the recipe in docs/GPS.md). No network.
//   placeName(lat, lon) -> {name, region, country, km} | null
// A position belongs to the place whose centre is nearest relative to the place's size (radius grows with the
// square root of the population), so a point on the edge of a big town is not given to a small neighbour whose
// centre happens to be closer. Each new lookup unpacks the file (about 6 MB of text) and scans it, then lets it go; answers are memoised.

import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "data", "places.tsv.gz");
const memo = new Map();

export function placeName(lat, lon) {
  lat = Number(lat); lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const key = lat.toFixed(3) + "," + lon.toFixed(3);
  if (memo.has(key)) return memo.get(key);
  let text;
  try { text = zlib.gunzipSync(fs.readFileSync(FILE)).toString("utf8"); } catch { return null; }
  const cos = Math.max(0.1, Math.cos(lat * Math.PI / 180));
  let best = null, bestS = Infinity, bestD = 0;
  for (const win of [0.4, 2]) {
    // Rows are sorted by latitude: skip lines until the window starts, stop when it ends.
    for (let i = text.indexOf("\n") + 1, j; i > 0 && i < text.length; i = j + 1) {
      j = text.indexOf("\n", i); if (j < 0) j = text.length;
      const f = text.slice(i, j).split("\t");
      const la = +f[3];
      if (la < lat - win) continue;
      if (la > lat + win) break;
      let dl = Math.abs(+f[4] - lon); if (dl > 180) dl = 360 - dl;
      if (dl * cos > win) continue;
      const dy = (la - lat) * 111.2, dx = dl * 111.2 * cos;
      const d = Math.sqrt(dx * dx + dy * dy);
      const r = Math.max(1, 0.8 * Math.sqrt(+f[5] / 1000));    // rough town radius in km
      const s = d / r;
      if (s < bestS) { bestS = s; best = f; bestD = d; }
    }
    if (best) break;
  }
  let out = null;
  if (best && bestD < 60) out = { name: best[0], region: best[1], country: best[2], km: Math.round(bestD * 10) / 10 };
  if (memo.size > 200) memo.delete(memo.keys().next().value);
  memo.set(key, out);
  return out;
}
