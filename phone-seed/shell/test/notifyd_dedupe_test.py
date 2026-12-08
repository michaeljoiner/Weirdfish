#!/usr/bin/env python3
# Checks for shell/notifyd.py's duplicate and thread handling (#294, docs/NOTIFICATIONS.md), without a session bus.
#   python3 shell/test/notifyd_dedupe_test.py
# The key and window cases run anywhere (gi is stubbed when missing); the daemon cases need Linux (timerfd).
import os
import sys
import tempfile
import types
import unittest

HOME = tempfile.mkdtemp(prefix="notifyd-test-")
os.environ["HOME"] = HOME
os.environ["XDG_RUNTIME_DIR"] = HOME
try:
    import gi  # noqa: F401
except ImportError:
    gi = types.ModuleType("gi")
    gi.require_version = lambda *a: None
    repo = types.ModuleType("gi.repository")
    repo.Gio = repo.GLib = types.SimpleNamespace()
    sys.modules.update({"gi": gi, "gi.repository": repo})
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import notifyd  # noqa: E402

LINUX = hasattr(os, "timerfd_create") and hasattr(notifyd.GLib, "unix_fd_add_full")


class Keys(unittest.TestCase):
    def test_dup_key(self):
        k = notifyd.dup_key("phone-webapp-instagram", "https://www.instagram.com/direct", "Alice", "hi  there")
        self.assertEqual(len(k), 12)
        # case, white space, scheme, www and path do not count
        self.assertEqual(k, notifyd.dup_key("phone-webapp-instagram", "instagram.com", " alice ", "Hi there\n"))
        self.assertNotEqual(k, notifyd.dup_key("phone-webapp-instagram", "instagram.com", "Alice", "hi there!"))
        self.assertNotEqual(k, notifyd.dup_key("browser", "instagram.com", "Alice", "hi there"))
        self.assertNotEqual(k, notifyd.dup_key("phone-webapp-instagram", "threads.net", "Alice", "hi there"))
        self.assertIsNone(notifyd.dup_key("x", None, "", "  "))

    def test_thread_key(self):
        self.assertEqual(notifyd.thread_key(None, "  Alice   Smith "), "alice smith")
        self.assertEqual(notifyd.thread_key("t-42", "Alice"), "t-42")
        self.assertEqual(notifyd.thread_key(None, ""), "")
        self.assertEqual(len(notifyd.thread_key(None, "x" * 500)), notifyd.THREAD_MAX)

    def n(self, nid, t, **o):
        return {"id": nid, "appId": "app", "dup": "k1", "updated": t, "urgency": 1, **o}

    def test_windows(self):
        t = 1_000_000_000
        a = [self.n(1, t)]
        self.assertEqual(notifyd.find_dup(a, "app", "k1", False, t + 500)["id"], 1)
        self.assertIsNone(notifyd.find_dup(a, "app", "k1", False, t + notifyd.DUP_BURST_MS + 1))       # others: the burst only
        self.assertEqual(notifyd.find_dup(a, "app", "k1", True, t + 24 * 3600 * 1000)["id"], 1)         # a site: a day later
        self.assertIsNone(notifyd.find_dup(a, "app", "k1", True, t + notifyd.DUP_WEB_MS + 1))
        self.assertIsNone(notifyd.find_dup(a, "other", "k1", True, t))
        self.assertIsNone(notifyd.find_dup(a, "app", "k2", True, t))
        self.assertIsNone(notifyd.find_dup(a, "app", None, True, t))
        # no tag on either (#310): the same words from the same app are the same notification at any age
        self.assertEqual(notifyd.find_dup(a, "app", "k1", False, t + 7 * 24 * 3600 * 1000, True)["id"], 1)
        self.assertIsNone(notifyd.find_dup([self.n(1, t, tag="x")], "app", "k1", False, t + notifyd.DUP_BURST_MS + 1, True))
        self.assertIsNone(notifyd.find_dup([self.n(1, t, urgency=2)], "app", "k1", False, t + 60_000, True))   # critical: the burst only
        # `seen` (the last repeat) keeps the window open; the newest match wins
        self.assertEqual(notifyd.find_dup([self.n(1, t), self.n(2, t, seen=t + 5000)], "app", "k1", False, t + 12000)["id"], 2)

    def test_never_merged(self):
        t = 1_000_000_000
        self.assertIsNone(notifyd.find_dup([self.n(1, t, call=True)], "app", "k1", True, t + 1))
        self.assertIsNone(notifyd.find_dup([self.n(1, t, progress=40)], "app", "k1", True, t + 1))
        crit = [self.n(1, t, urgency=2)]
        self.assertIsNotNone(notifyd.find_dup(crit, "app", "k1", True, t + 1000))
        self.assertIsNone(notifyd.find_dup(crit, "app", "k1", True, t + 60_000))                       # critical: the burst only

    def test_stored_copies(self):
        # what the phone held on 2026-11-21: a web app's copies a day apart, and a burst from another sender
        day = 24 * 3600 * 1000
        web = lambda i, t, k: {"id": i, "appId": "phone-webapp-instagram", "desktopEntry": "phone-webapp-instagram", "dup": k, "updated": t, "time": t}
        api = lambda i, t, k: {"id": i, "appId": "computer", "dup": k, "updated": t, "time": t}
        items = [web(4054, 1000, "a"), web(4055, 1005, "b"), web(4105, 1000 + day, "a"), web(4107, 2000 + day, "b"),
                 api(1, 5000, "c"), api(2, 5400, "c"), api(3, 5000 + 60_000, "c"), {"id": 9, "appId": "x", "dup": None, "updated": 1}]
        kept, dropped = notifyd.drop_stored_dups(items)
        self.assertEqual(sorted(dropped), [1, 2, 4054, 4055])           # untagged copies of "c" at any age (#310)
        self.assertEqual(sorted(n["id"] for n in kept), [3, 9, 4105, 4107])
        top = next(n for n in kept if n["id"] == 4105)
        self.assertEqual(top["repeats"], 1)
        self.assertEqual(top["time"], 1000)            # the first time it was posted

    def test_stored_waydroid_updater(self):
        # what the phone held on 2026-11-21 (#310): four untagged copies 17 min apart, stored with dup "default"
        T0 = 1795298772153
        wd = lambda i, t: notifyd.backfill({"id": i, "appId": "waydroid.org.lineageos.waydroidupdater", "tag": None, "dup": "default",
                                            "summary": "System update available", "urgency": 1, "updated": t, "time": t,
                                            "body": "A new android update is available. Tap me for more details."})
        kept, dropped = notifyd.drop_stored_dups([wd(4132, T0), wd(4134, T0 + 1_037_000), wd(4136, T0 + 2_065_000), wd(4138, T0 + 3_106_000)])
        self.assertEqual(sorted(dropped), [4132, 4134, 4136])
        self.assertEqual([n["id"] for n in kept], [4138])
        self.assertEqual((kept[0]["repeats"], kept[0]["time"]), (3, T0))

    def test_backfill(self):
        n = notifyd.backfill({"id": 1, "appId": "a", "summary": "Hello  There", "body": "x"})
        self.assertEqual(n["thread"], "hello there")
        self.assertEqual(n["dup"], notifyd.dup_key("a", None, "Hello There", "x"))
        # a key stored wrong before #310 is computed again
        self.assertEqual(notifyd.backfill({"id": 1, "appId": "a", "summary": "Hi", "body": "", "dup": "default"})["dup"],
                         notifyd.dup_key("a", None, "Hi", ""))

    def test_webapps_scans_stock_and_user_dirs(self):
        stock = tempfile.mkdtemp(prefix="notifyd-stock-")
        user = tempfile.mkdtemp(prefix="notifyd-user-")
        os.makedirs(os.path.join(stock, "x"))
        with open(os.path.join(stock, "x", "manifest.json"), "w") as f:
            f.write('{"type":"webapp","name":"X","url":"https://x.com/","shared":true}')
        os.makedirs(os.path.join(user, "slack"))
        with open(os.path.join(user, "slack", "manifest.json"), "w") as f:
            f.write('{"type":"webapp","name":"Slack","url":"https://app.slack.com/","shared":true}')
        os.makedirs(os.path.join(user, "x"))
        with open(os.path.join(user, "x", "manifest.json"), "w") as f:
            f.write('{"type":"webapp","name":"UserX","url":"https://x.com/","shared":true}')
        old_stock, old_user = notifyd.APPS_DIR, notifyd.USER_APPS_DIR
        try:
            notifyd.APPS_DIR, notifyd.USER_APPS_DIR = stock, user
            notifyd._webapps["key"] = None
            sl = notifyd.webapp_for_site("https://app.slack.com/client")
            self.assertIsNotNone(sl)
            self.assertEqual(sl[0], "slack")
            self.assertEqual(sl[1], "Slack")
            xm = notifyd.webapp_for_site("x.com")
            self.assertIsNotNone(xm)
            self.assertEqual(xm[1], "X")  # stock wins on id collision
        finally:
            notifyd.APPS_DIR, notifyd.USER_APPS_DIR = old_stock, old_user
            notifyd._webapps["key"] = None


@unittest.skipUnless(LINUX, "the daemon needs Linux timerfd and GLib")
class Daemon(unittest.TestCase):
    def setUp(self):
        try:
            os.unlink(notifyd.STATE_FILE)
        except OSError:
            pass
        self.d = notifyd.Notifyd(None)
        self.d.alert_out = lambda *a, **k: None            # no tone, no buzz
        self.events = []
        self.d.push = self.events.append

    def post(self, summary, body, rid=0, hints=None, entry=None, app="Test", actions=()):
        h = dict(hints or {})
        if entry:
            h["desktop-entry"] = entry
        return self.d.notify(app, rid, "", summary, body, list(actions), h, -1)

    def test_tag_and_id_replace(self):
        a, _ = self.post("Download", "10%", hints={"x-canonical-private-synchronous": "dl"})
        b, _ = self.post("Download", "20%", hints={"x-canonical-private-synchronous": "dl"})
        self.assertEqual(a, b)
        c, _ = self.post("Other", "one")
        d, _ = self.post("Other", "two", rid=c)
        self.assertEqual(c, d)
        self.assertEqual(len(self.d.active), 2)
        self.assertEqual(self.d.active[c]["body"], "two")
        self.assertTrue(self.events[-1]["replaced"])
        self.assertEqual(self.d.active[c]["repeats"], 0)

    def test_burst_merges_and_stays_quiet(self):
        a, banner1 = self.post("Alice", "hi")
        first = dict(self.d.active[a])
        b, banner2 = self.post("Alice", "hi")
        c, _ = self.post("alice", " hi ")
        self.assertEqual((a, a), (b, c))
        self.assertTrue(banner1)
        self.assertFalse(banner2)
        n = self.d.active[a]
        self.assertEqual(len(self.d.active), 1)
        self.assertEqual(n["repeats"], 2)
        self.assertEqual((n["updated"], n["time"]), (first["updated"], first["time"]))
        d, _ = self.post("Alice", "hi again")
        self.assertNotEqual(a, d)
        self.assertEqual(self.d.active[d]["thread"], "alice")

    def test_tagged_senders_only_in_the_burst(self):
        a, _ = self.post("Build", "done", hints={"x-dunst-stack-tag": "b1"})
        self.d.active[a]["seen"] = self.d.active[a]["updated"] = notifyd.now_ms() - notifyd.DUP_BURST_MS - 1000
        b, banner = self.post("Build", "done", hints={"x-dunst-stack-tag": "b2"})
        self.assertNotEqual(a, b)
        self.assertTrue(banner)

    def test_untagged_repeat_with_actions_merges_at_any_age(self):
        # #310: the Waydroid updater, an action "default", no tag, the same words every 17 min
        e, title, body = "waydroid.org.lineageos.waydroidupdater", "System update available", "A new android update is available."
        a, banner1 = self.post(title, body, entry=e, app="Waydroid Updater", actions=("default", "Open"))
        n = self.d.active[a]
        self.assertEqual(n["dup"], notifyd.dup_key(n["appId"], None, title, body))     # not the action key "default"
        self.assertTrue(n["hasDefault"])
        n["seen"] = n["updated"] = notifyd.now_ms() - 3 * 3600 * 1000
        n["read"] = True
        for _ in range(3):
            b, banner = self.post(title, body, entry=e, app="Waydroid Updater", actions=("default", "Open"))
            self.assertEqual(a, b)
            self.assertFalse(banner)
        self.assertTrue(banner1)
        self.assertEqual(len(self.d.active), 1)
        self.assertEqual(self.d.active[a]["repeats"], 3)
        self.assertTrue(self.d.active[a]["read"])
        self.assertTrue(self.events[-1]["replaced"])
        c, banner = self.post(title, "Another text", entry=e, app="Waydroid Updater", actions=("default", "Open"))
        self.assertNotEqual(a, c)                                                  # other words: a new one
        self.assertTrue(banner)

    def test_web_replay_merges_a_day_later_and_keeps_read(self):
        a, _ = self.post("Alice", "example.com\nhi", entry="phone-browser", app="Chromium")
        n = self.d.active[a]
        self.assertEqual((n["appId"], n["site"], n["app"]), ("phone-browser", "example.com", "Browser"))
        n["seen"] = n["updated"] = notifyd.now_ms() - 24 * 3600 * 1000
        n["read"] = True
        old = n["updated"]
        b, banner = self.post("Alice", "example.com\nhi", entry="phone-browser", app="Chromium")
        self.assertEqual(a, b)
        self.assertFalse(banner)
        self.assertTrue(self.d.active[a]["read"])
        self.assertEqual(self.d.active[a]["updated"], old)
        c, _ = self.post("Alice", "other.org\nhi", entry="phone-browser", app="Chromium")      # another site: its own
        self.assertNotEqual(a, c)

    def test_dismissed_one_does_not_swallow_a_repeat(self):
        a, _ = self.post("Alice", "hi")
        self.d.close(a, notifyd.REASON_DISMISSED)
        b, banner = self.post("Alice", "hi")
        self.assertNotEqual(a, b)
        self.assertTrue(banner)

    def test_nodup_and_progress(self):
        a, _ = self.post("Count", "1", hints={"x-phone-nodup": True})
        b, _ = self.post("Count", "1", hints={"x-phone-nodup": True})
        self.assertNotEqual(a, b)
        c, _ = self.post("Copy", "file", hints={"value": 10})
        d, _ = self.post("Copy", "file", hints={"value": 10})
        self.assertNotEqual(c, d)

    def test_clear_by_thread_and_ids(self):
        ids = [self.post("Alice", "a")[0], self.post("Alice", "b")[0], self.post("Bob", "c")[0], self.post("Bob", "d")[0]]
        self.assertEqual(self.d.command("clear", {"appId": "test", "thread": "alice"})["closed"], 2)
        self.assertEqual(sorted(self.d.active), ids[2:])
        self.assertEqual(self.d.command("clear", {"ids": [ids[2], 99999]})["closed"], 1)
        self.assertEqual(sorted(self.d.active), ids[3:])
        self.assertEqual(self.d.command("clear", {})["closed"], 1)

    def test_api_thread_and_restart(self):
        r = self.d.command("notify", {"app": "Chat", "title": "New message", "body": "x", "thread": "room-7"})
        self.assertEqual(self.d.active[r["id"]]["thread"], "room-7")
        self.d.save_now()
        again = notifyd.Notifyd(None)
        self.assertEqual(sorted(again.active), [r["id"]])
        self.assertEqual(again.active[r["id"]]["dup"], self.d.active[r["id"]]["dup"])


if __name__ == "__main__":
    unittest.main()
