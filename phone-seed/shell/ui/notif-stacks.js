// SPDX-License-Identifier: MIT
// Notification stacks (#294, docs/NOTIFICATIONS.md): the one model the shade (overlay.js) and the lock screen (lock.js)
// draw. Pure: no DOM, no clock. Tested in shell/test/notif-stacks.test.mjs.
//
//   stackModel(items, { expanded, gone, flat }) -> [group]
//   group = { key, appId, app, items, multi, open, crit, more, rows }
//   row   = { kind: "card", n } | { kind: "thread", key, title, items, open, more, cards }
//
// A group is an app; inside an open group a conversation (n.thread, from phone-notifyd) with several notifications
// is a stack of its own. `more` is what a collapsed stack hides behind its newest card. `cards` of a thread row
// and the card rows are what is on screen.

export const SEP = "\u0001";
export const threadKey = (appId, thread) => appId + SEP + (thread || "");
// The conversation of a notification; one stored before #294 has no thread and falls back to its title.
export const threadOf = (n) => (typeof n.thread === "string" ? n.thread : String(n.summary || "").trim().toLowerCase().replace(/\s+/g, " "));

const newest = (a, b) => (b.updated || 0) - (a.updated || 0) || (b.id || 0) - (a.id || 0);

export function stackModel(items, { expanded = null, gone = null, flat = false } = {}) {
  const has = (k) => !!expanded && expanded.has(k);
  const shown = (items || []).filter((n) => n && !n.silent && !(gone && gone.has(n.id))).sort(newest);
  const byApp = new Map();
  for (const n of shown) {
    let g = byApp.get(n.appId);
    if (!g) byApp.set(n.appId, (g = { key: n.appId, appId: n.appId, app: n.app, items: [] }));
    g.items.push(n);
  }
  const groups = [...byApp.values()];
  for (const g of groups) g.crit = g.items.some((n) => n.urgency === 2);
  groups.sort((a, b) => b.crit - a.crit);          // stable: inside each, the newest group first
  const only = groups.length === 1;
  for (const g of groups) {
    g.multi = g.items.length > 1;
    g.open = g.multi && (only || has(g.key));
    g.more = g.multi && !g.open ? g.items.length - 1 : 0;
    g.rows = rowsOf(g, has, flat);
  }
  return groups;
}

function rowsOf(g, has, flat) {
  if (!g.multi || !g.open) return [{ kind: "card", n: g.items[0] }];
  if (flat) return g.items.map((n) => ({ kind: "card", n }));
  const threads = new Map();
  for (const n of g.items) {
    const t = threadOf(n);
    const k = t ? t : SEP + n.id;            // no thread: on its own
    if (!threads.has(k)) threads.set(k, { t, items: [] });
    threads.get(k).items.push(n);
  }
  if (threads.size === 1) return g.items.map((n) => ({ kind: "card", n }));    // one conversation: all of it at once
  const rows = [];
  for (const { t, items } of threads.values()) {
    if (items.length === 1) { rows.push({ kind: "card", n: items[0] }); continue; }
    const key = threadKey(g.appId, t), open = has(key);
    rows.push({ kind: "thread", key, thread: t, title: items[0].summary || g.app, items, open, more: open ? 0 : items.length - 1, cards: open ? items : [items[0]] });
  }
  return rows;
}

// The notifications on screen for a group, top to bottom.
export const visible = (g) => g.rows.flatMap((r) => (r.kind === "card" ? [r.n] : r.cards));

// What a swipe on notification `id` dismisses: its whole collapsed stack (group or thread), else itself.
export function swipeTargets(groups, id) {
  for (const g of groups) {
    if (!g.items.some((n) => n.id === id)) continue;
    if (g.multi && !g.open) return { ids: g.items.map((n) => n.id), stack: "group", key: g.key };
    for (const r of g.rows) if (r.kind === "thread" && !r.open && r.items.some((n) => n.id === id)) return { ids: r.items.map((n) => n.id), stack: "thread", key: r.key };
    return { ids: [id], stack: null, key: null };
  }
  return { ids: [], stack: null, key: null };
}

// What a tap on notification `id` does: "expand" the collapsed stack it tops (key), else "open" it.
export function tapAction(groups, id) {
  const t = swipeTargets(groups, id);
  return t.stack ? { do: "expand", key: t.key } : { do: "open", key: null };
}

// The list's shape: which stacks and cards are on screen, in order. The same shape means cards can be patched in place.
export const shapeOf = (groups) => JSON.stringify(groups.map((g) => [g.key, g.app, g.items.length, g.open ? 1 : 0,
  g.rows.map((r) => (r.kind === "card" ? r.n.id : [r.key, r.open ? 1 : 0, r.items.length, r.cards.map((n) => n.id)]))]));
