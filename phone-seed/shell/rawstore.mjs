// The servers' raw copies of synced calendar events and reminders, kept beside the main file (#133 item 11). Up to
// 200 KB per synced item sat inside calendar.json and reminders.json, which are rewritten (pretty-printed, at once) on
// every change. In memory nothing moves: items keep sync.raw. On disk each group (a calendar, a reminders list) has
// <dir>/<group>.json = {itemId: raw}, written only when one of its copies changed (mark), and the main file goes
// without them (lean). Side files are written before the main file, so a crash between the two leaves the main file
// as it was, raws inline; on load an inline raw wins over a side file.
import fs from "node:fs";
import path from "node:path";
import { readJSON, writeFileAtomic } from "./util.mjs";

const GROUP = /^[\w-]{1,80}$/;

export function rawStore(dir, groupOf) {
  const dirty = new Set(), lastSig = new Map();
  let all = false;
  const file = (g) => path.join(dir, g + ".json");
  const ok = (g) => GROUP.test(String(g));
  // per group: its items' raws and a cheap signature (ids and lengths) that catches an item moved between groups
  const collect = (items) => {
    const groups = new Map();
    for (const it of items) {
      if (!it || !it.sync || typeof it.sync.raw !== "string") continue;
      const g = groupOf(it);
      if (!ok(g)) continue;
      if (!groups.has(g)) groups.set(g, { m: {}, sig: [] });
      const x = groups.get(g);
      x.m[it.id] = it.sync.raw; x.sig.push(it.id + ":" + it.sync.raw.length);
    }
    for (const x of groups.values()) x.sig = x.sig.sort().join(",");
    return groups;
  };
  return {
    // load: fill sync.raw from the side files; true when the main file still had raws inline (the old layout)
    fill(items) {
      const cache = new Map();
      let inline = false;
      for (const it of items) {
        if (!it || !it.sync) continue;
        if (typeof it.sync.raw === "string") { inline = true; continue; }
        const g = groupOf(it);
        if (!ok(g)) continue;
        if (!cache.has(g)) cache.set(g, readJSON(file(g), {}) || {});
        const r = cache.get(g)[it.id];
        if (typeof r === "string") it.sync.raw = r;
      }
      for (const [g, x] of collect(items)) lastSig.set(g, x.sig);
      if (inline) all = true;        // the next save moves them out
      return inline;
    },
    // a group whose raw copies changed (a sync applied or sent one)
    mark(group) { dirty.add(group); },
    // save: the changed groups' side files, then the main file through writeMain(lean items)
    save(items, writeMain) {
      const groups = collect(items);
      const write = [...groups].filter(([g, x]) => all || dirty.has(g) || lastSig.get(g) !== x.sig);
      const gone = [...lastSig.keys(), ...dirty].filter((g) => ok(g) && !groups.has(g));
      if (write.length) fs.mkdirSync(dir, { recursive: true });
      for (const [g, x] of write) { writeFileAtomic(file(g), JSON.stringify(x.m)); lastSig.set(g, x.sig); }
      for (const g of gone) { fs.rmSync(file(g), { force: true }); lastSig.delete(g); }
      writeMain(items.map((it) => (it && it.sync && typeof it.sync.raw === "string" && ok(groupOf(it))
        ? { ...it, sync: Object.fromEntries(Object.entries(it.sync).filter(([k]) => k !== "raw")) } : it)));
      dirty.clear(); all = false;
    },
  };
}
