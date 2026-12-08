// A folder tree watched to a set depth, one non-recursive fs.watch per folder (#133 item 9). fs.watch's recursive
// mode puts an inotify watch on every folder below, however deep (a Downloads full of projects, an app that brought
// node_modules). A folder made, moved or removed re-syncs the set.
//   const t = watchTree(root, { depth, skip: (name) => bool, onEvent: (dir, name) => {} }); t.dirs(); t.close()
// onEvent gets every event in a watched folder (name may be null), dot names and skipped folders excepted.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export function watchTree(root, { depth = 0, skip = () => false, onEvent = () => {} } = {}) {
  const watched = new Map();             // dir -> FSWatcher
  let timer = null, closed = false;
  const resync = () => { clearTimeout(timer); timer = setTimeout(() => sync().catch(() => {}), 300); };
  const ignore = (n) => n.startsWith(".") || skip(n);
  function watch(dir) {
    if (watched.has(dir) || closed) return;
    try {
      const w = fs.watch(dir, (_ev, name) => {
        if (!name) { resync(); return onEvent(dir, null); }
        const n = String(name);
        if (ignore(n)) return;
        if (!path.extname(n)) resync();          // most likely a folder
        onEvent(dir, n);
      });
      w.on("error", () => { w.close(); watched.delete(dir); resync(); });
      w.unref?.();
      watched.set(dir, w);
    } catch { /* gone or unreadable */ }
  }
  async function dirsOf(dir, d, out) {
    out.add(dir);
    if (d <= 0) return;
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    await Promise.all(ents.filter((e) => e.isDirectory() && !ignore(e.name)).map((e) => dirsOf(path.join(dir, e.name), d - 1, out)));
  }
  async function sync() {
    if (closed) return;
    const want = new Set();
    await dirsOf(root, depth, want);
    for (const [d, w] of watched) if (!want.has(d)) { w.close(); watched.delete(d); }
    for (const d of want) watch(d);
  }
  const ready = sync().catch(() => {});
  return { ready, dirs: () => [...watched.keys()], close() { closed = true; clearTimeout(timer); for (const w of watched.values()) w.close(); watched.clear(); } };
}
