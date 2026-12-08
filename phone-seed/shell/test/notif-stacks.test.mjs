// Notification stacks (#294, docs/NOTIFICATIONS.md): grouping by app and conversation, collapsed and open stacks,
// what a tap and a swipe act on.   node --test shell/test/notif-stacks.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { stackModel, visible, swipeTargets, tapAction, shapeOf, threadKey, threadOf } from "../ui/notif-stacks.js";

let id = 0;
const N = (appId, summary, o = {}) => ({ id: ++id, appId, app: appId[0].toUpperCase() + appId.slice(1), summary, body: "text " + id,
  thread: summary.toLowerCase(), updated: 1000 + id, time: 1000 + id, urgency: 1, ...o });
const ids = (ns) => ns.map((n) => n.id);

function sample() {
  id = 0;
  return [
    N("chat", "Alice"),      // 1
    N("chat", "Alice"),      // 2
    N("chat", "Bob"),        // 3
    N("mail", "Invoice"),    // 4
    N("chat", "Alice"),      // 5
    N("weather", "Rain"),    // 6
  ];
}

test("groups by app, newest group first, newest card on top", () => {
  const gs = stackModel(sample());
  assert.deepEqual(gs.map((g) => g.appId), ["weather", "chat", "mail"]);
  const chat = gs[1];
  assert.equal(chat.multi, true);
  assert.equal(chat.open, false);
  assert.equal(chat.more, 3);                       // "+3" behind the newest
  assert.deepEqual(ids(visible(chat)), [5]);
  assert.deepEqual(ids(chat.items), [5, 3, 2, 1]);
  assert.equal(gs[0].multi, false);
  assert.equal(gs[0].more, 0);
});

test("an open group lists conversations; one with several is a stack of its own", () => {
  const gs = stackModel(sample(), { expanded: new Set(["chat"]) });
  const chat = gs[1];
  assert.equal(chat.open, true);
  assert.equal(chat.more, 0);
  assert.deepEqual(chat.rows.map((r) => r.kind), ["thread", "card"]);
  const alice = chat.rows[0];
  assert.equal(alice.key, threadKey("chat", "alice"));
  assert.equal(alice.open, false);
  assert.equal(alice.more, 2);
  assert.deepEqual(ids(alice.cards), [5]);
  assert.deepEqual(ids(visible(chat)), [5, 3]);
  const open = stackModel(sample(), { expanded: new Set(["chat", threadKey("chat", "alice")]) })[1];
  assert.deepEqual(ids(visible(open)), [5, 2, 1, 3]);
  assert.equal(open.rows[0].more, 0);
});

test("a group that is one conversation opens straight to all of its cards", () => {
  id = 0;
  const items = [N("chat", "Alice"), N("chat", "Alice"), N("chat", "Alice"), N("mail", "x")];
  const chat = stackModel(items, { expanded: new Set(["chat"]) }).find((g) => g.appId === "chat");
  assert.deepEqual(chat.rows.map((r) => r.kind), ["card", "card", "card"]);
  assert.deepEqual(ids(visible(chat)), [3, 2, 1]);
});

test("the only group in the list is open; flat has no thread level", () => {
  id = 0;
  const items = [N("chat", "Alice"), N("chat", "Alice"), N("chat", "Bob")];
  const [g] = stackModel(items);
  assert.equal(g.open, true);
  assert.deepEqual(g.rows.map((r) => r.kind), ["card", "thread"]);
  const [f] = stackModel(items, { flat: true });
  assert.deepEqual(ids(visible(f)), [3, 2, 1]);
  const lock = stackModel(sample(), { flat: true, expanded: new Set(["chat"]) })[1];
  assert.deepEqual(ids(visible(lock)), [5, 3, 2, 1]);
});

test("notifications without a thread stay apart; an old stored one falls back to its title", () => {
  id = 0;
  const items = [N("sys", "", { thread: "" }), N("sys", "", { thread: "" }), N("mail", "x")];
  const sys = stackModel(items, { expanded: new Set(["sys"]) }).find((g) => g.appId === "sys");
  assert.deepEqual(sys.rows.map((r) => r.kind), ["card", "card"]);
  assert.equal(threadOf({ summary: "  Hello   World " }), "hello world");
  assert.equal(threadOf({ summary: "X", thread: "t1" }), "t1");
});

test("critical groups first; silent and cleared ones are left out", () => {
  id = 0;
  const items = [N("a", "one"), N("b", "two", { urgency: 2 }), N("c", "three"), N("d", "four", { silent: true })];
  assert.deepEqual(stackModel(items).map((g) => g.appId), ["b", "c", "a"]);
  assert.deepEqual(stackModel(items, { gone: new Set([2]) }).map((g) => g.appId), ["c", "a"]);
  assert.deepEqual(stackModel([]), []);
});

test("a swipe takes the whole collapsed stack, a tap expands it", () => {
  let gs = stackModel(sample());
  assert.deepEqual(swipeTargets(gs, 5), { ids: [5, 3, 2, 1], stack: "group", key: "chat" });
  assert.deepEqual(tapAction(gs, 5), { do: "expand", key: "chat" });
  assert.deepEqual(swipeTargets(gs, 6), { ids: [6], stack: null, key: null });
  assert.deepEqual(tapAction(gs, 6), { do: "open", key: null });
  gs = stackModel(sample(), { expanded: new Set(["chat"]) });
  assert.deepEqual(swipeTargets(gs, 5), { ids: [5, 2, 1], stack: "thread", key: threadKey("chat", "alice") });
  assert.deepEqual(swipeTargets(gs, 3), { ids: [3], stack: null, key: null });
  gs = stackModel(sample(), { expanded: new Set(["chat", threadKey("chat", "alice")]) });
  assert.deepEqual(swipeTargets(gs, 5).ids, [5]);
  assert.equal(tapAction(gs, 2).do, "open");
  assert.deepEqual(swipeTargets(gs, 99).ids, []);
});

test("the shape changes with what is on screen, not with what a card says", () => {
  const a = shapeOf(stackModel(sample()));
  const changed = sample(); changed[5].body = "other words";
  assert.equal(shapeOf(stackModel(changed)), a);
  assert.notEqual(shapeOf(stackModel(sample(), { expanded: new Set(["chat"]) })), a);
  const more = sample(); more.push(N("mail", "Invoice"));
  assert.notEqual(shapeOf(stackModel(more)), a);
});

test("a replaced notification (same id) is one card, at its new place", () => {
  const items = sample();
  const upd = { ...items[3], body: "new", updated: 5000 };      // mail 4, replaced in place by tag or id
  const next = items.map((n) => (n.id === 4 ? upd : n));
  const gs = stackModel(next);
  assert.equal(gs[0].appId, "mail");
  assert.equal(gs.flatMap((g) => g.items).filter((n) => n.id === 4).length, 1);
});
