// Size and age limits for the phone's own caches (#133 item 7): the photo thumbnails, the Files thumbnails and the PDF
// pages grew without end. pruneCache drops files older than maxAgeMs, then the oldest until the folder is under 80%
// of maxBytes; a hit (cacheHit) moves a file's mtime up, at most once a day, so the oldest means the least used.
// Left-over temporary files (".tmp" in the name) go after an hour. Flat folders only, as these caches are.
import fsp from "node:fs/promises";
import path from "node:path";

const DAY = 86400000;

export function cacheHit(file) {
  fsp.stat(file).then((st) => {
    if (Date.now() - st.mtimeMs > DAY) { const now = new Date(); return fsp.utimes(file, now, now); }
  }).catch(() => {});
}

export async function pruneCache(dir, { maxBytes, maxAgeMs }) {
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return { removed: 0, bytes: 0 }; }
  const now = Date.now(), files = [];
  for (let i = 0; i < names.length; i += 64) {
    const sts = await Promise.all(names.slice(i, i + 64).map((n) => fsp.lstat(path.join(dir, n)).then((st) => ({ n, st }), () => null)));
    for (const x of sts) if (x && x.st.isFile()) files.push(x);
  }
  let removed = 0, total = 0;
  const keep = [];
  for (const f of files) {
    const age = now - f.st.mtimeMs;
    if (age > maxAgeMs || (f.n.includes(".tmp") && age > 3600000)) { await fsp.rm(path.join(dir, f.n), { force: true }).catch(() => {}); removed++; }
    else { keep.push(f); total += f.st.size; }
  }
  if (total > maxBytes) {
    keep.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    for (const f of keep) {
      if (total <= maxBytes * 0.8) break;
      await fsp.rm(path.join(dir, f.n), { force: true }).catch(() => {});
      total -= f.st.size; removed++;
    }
  }
  return { removed, bytes: total };
}

// pruneCache now and then once a day, the first run a little after the server's start (it is no rush).
export function prunePeriodically(list, firstMs = 120000) {
  const go = () => { for (const [dir, lim] of list) pruneCache(dir, lim).then((r) => { if (r.removed) console.log(`cache: ${r.removed} old files removed from ${dir}`); }).catch(() => {}); };
  setTimeout(go, firstMs).unref?.();
  setInterval(go, DAY).unref?.();
}
