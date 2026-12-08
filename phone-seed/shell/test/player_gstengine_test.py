#!/usr/bin/env python3
# Tests for apps/player/gstengine.py (Player's GStreamer engine). Runs anywhere: the engine is driven against a small
# fake of the GStreamer and GTK bits it touches, so this checks the mpv-compatible behaviour, not GStreamer itself
# (that is the phone test: port/tmp/player/gstcheck.py).   python3 -I shell/test/player_gstengine_test.py
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "apps", "player"))


# ---- a fake of the GStreamer/GTK API surface the engine uses ---------------------------------------------------
class Flag(int):
    def __or__(self, o):
        return Flag(int(self) | int(o))


class FakeGst:
    class State:
        NULL, READY, PAUSED, PLAYING = "NULL", "READY", "PAUSED", "PLAYING"

    class Format:
        TIME = "TIME"

    class SeekType:
        SET, NONE = "SET", "NONE"

    class SeekFlags:
        FLUSH, ACCURATE, KEY_UNIT, SNAP_NEAREST = Flag(1), Flag(2), Flag(4), Flag(8)

    class StreamType:
        AUDIO, VIDEO, TEXT = 2, 4, 8

    class MessageType:
        EOS, ERROR, DURATION_CHANGED, STREAM_COLLECTION, STREAMS_SELECTED, TAG, ASYNC_DONE = range(7)

    class IteratorResult:
        OK, DONE = 0, 1

    class Event:
        @staticmethod
        def new_select_streams(ids):
            return ("select", list(ids))

    @staticmethod
    def init(_):
        pass

    @staticmethod
    def tag_get_type(_k):
        return "string"

    class ElementFactory:
        @staticmethod
        def make(kind, name):
            return FakeElement(kind)


class FakeBus:
    def add_signal_watch(self):
        pass

    def remove_signal_watch(self):
        pass

    def connect(self, _sig, cb):
        self.cb = cb


class FakeElement:
    def __init__(self, kind):
        self.kind, self.props, self.states, self.seeks, self.events = kind, {"volume": 1.0}, [], [], []
        self.bus, self.pos, self.dur = FakeBus(), 0, 60 * 10**9

    def set_property(self, k, v):
        self.props[k] = v

    def connect(self, sig, cb):
        self.props.setdefault("_signals", {})[sig] = cb

    def get_factory(self):
        return types.SimpleNamespace(get_name=lambda: self.kind)

    def get_property(self, k):
        return self.props.get(k, "paintable" if k == "paintable" else None)

    def get_bus(self):
        return self.bus

    def set_state(self, s):
        self.states.append(s)

    def seek(self, rate, fmt, flags, st, pos, st2, stop):
        self.seeks.append((rate, int(flags), pos))
        self.pos = pos
        return True

    def send_event(self, e):
        self.events.append(e)
        return True

    def query_position(self, _f):
        return True, self.pos

    def query_duration(self, _f):
        return True, self.dur

    def iterate_recurse(self):
        return types.SimpleNamespace(next=lambda: (FakeGst.IteratorResult.DONE, None))


class FakeStream:
    def __init__(self, sid, t, caps="video/x-h264", lang=None):
        self.sid, self.t, self.caps, self.lang = sid, t, caps, lang

    def get_stream_type(self):
        return self.t

    def get_stream_id(self):
        return self.sid

    def get_tags(self):
        return None

    def get_caps(self):
        return types.SimpleNamespace(to_string=lambda: self.caps)


class Msg:
    def __init__(self, t, **kw):
        self.type = t
        self.__dict__.update(kw)

    def parse_stream_collection(self):
        streams = self.streams
        return types.SimpleNamespace(get_size=lambda: len(streams), get_stream=lambda i: streams[i])

    def streams_selected_get_size(self):
        return len(self.sel)

    def streams_selected_get_stream(self, i):
        return self.sel[i]


class FakePicture:
    def __init__(self):
        self.fit, self.paintable = None, None

    def set_paintable(self, p):
        self.paintable = p

    def get_paintable(self):
        return self.paintable

    def set_content_fit(self, f):
        self.fit = f


def install_fakes():
    gi = types.ModuleType("gi")
    gi.require_version = lambda *a: None
    repo = types.ModuleType("gi.repository")
    repo.Gst = FakeGst
    repo.GLib = types.SimpleNamespace(idle_add=lambda f, *a: f(*a))
    repo.GObject = types.SimpleNamespace(TYPE_STRING="string")
    repo.Gtk = types.SimpleNamespace(ContentFit=types.SimpleNamespace(CONTAIN="contain", COVER="cover", FILL="fill"))
    gi.repository = repo
    sys.modules["gi"] = gi
    sys.modules["gi.repository"] = repo


install_fakes()
import gstengine as G  # noqa: E402
S = 10**9
T = FakeGst.MessageType


class Pure(unittest.TestCase):
    def test_seek_modes(self):
        self.assertEqual(G.parse_seek_mode("absolute+exact"), (False, True))
        self.assertEqual(G.parse_seek_mode("absolute+keyframes"), (False, False))
        self.assertEqual(G.parse_seek_mode("relative+exact"), (True, True))
        self.assertEqual(G.parse_seek_mode("absolute"), (False, False))
        self.assertEqual(G.seek_target(10, "relative", 55, 60), 59.95)
        self.assertEqual(G.seek_target(-10, "relative", 3, 60), 0.0)
        self.assertEqual(G.seek_target(12.5, "absolute+exact", 40, 60), 12.5)

    def test_uri_and_resolver(self):
        self.assertEqual(G.to_uri("/home/m/My Videos/a b.mp4"), "file:///home/m/My%20Videos/a%20b.mp4")
        self.assertEqual(G.to_uri("https://x.org/v.mp4"), "https://x.org/v.mp4")
        self.assertTrue(G.needs_resolver("https://www.youtube.com/watch?v=abc"))
        self.assertFalse(G.needs_resolver("https://cdn.example.com/youtube.com.mp4"))
        self.assertFalse(G.needs_resolver("/tmp/a.mp4"))

    def test_tracks_and_selection(self):
        streams = [{"id": "v0", "type": "video", "caps": "video/x-h264"}, {"id": "v1", "type": "video", "caps": "image/jpeg"},
                   {"id": "a0", "type": "audio", "lang": "en"}, {"id": "a1", "type": "audio", "lang": "fr"},
                   {"id": "t0", "type": "sub", "lang": "en"}, {"id": "x", "type": None}]
        tl = G.tracks_from_streams(streams, {"v0", "a1"})
        self.assertEqual([(t["type"], t["id"], t["selected"]) for t in tl],
                         [("video", 1, True), ("video", 2, False), ("audio", 1, False), ("audio", 2, True), ("sub", 1, False)])
        self.assertTrue(tl[1]["albumart"])
        self.assertEqual(G.selection(tl, {"video": "auto", "audio": "auto", "sub": "auto"}), ["v0", "a1"])
        self.assertEqual(G.selection(tl, {"video": "no", "audio": "auto", "sub": "auto"}), ["a1"])
        self.assertEqual(G.selection(tl, {"video": "auto", "audio": 1, "sub": 1}), ["v0", "a0", "t0"])
        self.assertEqual(G.selection(tl, {"video": "auto", "audio": "auto", "sub": "no"}), ["v0", "a1"])

    def test_tags(self):
        self.assertEqual(G.merge_tags({"title": "a"}, {"artist": "B", "album": "", "foo": 1}), {"title": "a", "artist": "B"})


class EngineT(unittest.TestCase):
    def setUp(self):
        self.pic = FakePicture()
        self.e = G.Engine(picture=self.pic, log=lambda *a: None)
        self.pb = self.e.pb
        self.seen = []
        for n in ("pause", "eof-reached", "duration", "speed", "metadata"):
            self.e.observe_property(n, lambda k, v: self.seen.append((k, v)))
        self.ev = []
        self.e.event_callback("file-loaded")(lambda _x: self.ev.append("loaded"))
        self.e.event_callback("seek")(lambda _x: self.ev.append("seek"))

    def msg(self, t, **kw):
        self.pb.bus.cb(None, Msg(t, **kw))

    def test_volume_never_reads_playbin_on_this_thread(self):
        # 2026-11-07 on the phone: reading playbin3's volume on the GTK thread deadlocked Player (MPRIS Volume)
        import threading as _t
        def boom(*a):
            raise AssertionError("volume read from playbin3")
        self.e.pb.get_property = boom
        gate = _t.Event()
        seen = []
        def slow_set(name, value):
            gate.wait(2)                 # playbin3 busy (prerolling): the setter must not wait for it
            seen.append((name, value))
        self.e.pb.set_property = slow_set
        self.e.volume = 55
        self.assertEqual(self.e.volume, 55.0)
        self.assertEqual(seen, [])       # not applied yet, and the caller was not blocked
        gate.set()
        for _ in range(100):
            if seen:
                break
            _t.Event().wait(0.01)
        self.assertEqual(seen, [("volume", 0.55)])

    def test_aspect_override_and_sub_pos_helpers(self):
        self.assertEqual(G.aspect_ratio("16:9"), 16 / 9)
        self.assertEqual(G.aspect_ratio("4:3"), 4 / 3)
        self.assertEqual(G.aspect_ratio("2.33"), 2.33)
        for v in ("no", None, "", "0", "x:y", "4:0"):
            self.assertIsNone(G.aspect_ratio(v))
        self.assertIsNone(G.sub_pos_props(100))
        self.assertEqual(G.sub_pos_props(88), {"valignment": 3, "ypos": 0.83})
        self.assertIsNone(G.sub_pos_props("bad"))

    def test_aspect_override_swaps_the_paintable(self):
        made = []

        class FakeRatio:
            def __init__(self, inner, r):
                self.inner, self.r, self.released = inner, r, False
                made.append(self)

            def set_ratio(self, r):
                self.r = r

            def release(self):
                self.released = True
        old = G.make_ratio_paintable
        G.make_ratio_paintable = lambda inner, r: FakeRatio(inner, r)
        try:
            base = self.pic.paintable
            self.e["video-aspect-override"] = "4:3"
            self.assertIs(self.pic.paintable, made[0])
            self.assertEqual(made[0].r, 4 / 3)
            self.e["video-aspect-override"] = "16:9"
            self.assertEqual(len(made), 1)          # one wrapper, its ratio changed
            self.assertEqual(made[0].r, 16 / 9)
            self.e["video-aspect-override"] = "no"
            self.assertIs(self.pic.paintable, base)
            self.assertTrue(made[0].released)
        finally:
            G.make_ratio_paintable = old

    def test_sub_pos_moves_the_subtitle_overlay(self):
        import threading as _t
        self.assertIn("deep-element-added", self.pb.props.get("_signals", {}))
        ov, other = FakeElement("textoverlay"), FakeElement("queue")
        ov.props.update(valignment=1, ypos=0.5)      # playbin3's subtitle overlay: bottom
        self.e._element_added(None, None, other)
        self.e._element_added(None, None, ov)
        self.assertEqual(self.e._overlays, [ov])
        self.e["sub-pos"] = 88
        for _ in range(100):
            if ov.props.get("valignment") == 3:
                break
            _t.Event().wait(0.01)
        self.assertEqual((ov.props.get("valignment"), ov.props.get("ypos")), (3, 0.83))
        self.e["sub-pos"] = 100
        for _ in range(100):
            if ov.props.get("valignment") == 1:
                break
            _t.Event().wait(0.01)
        self.assertEqual((ov.props.get("valignment"), ov.props.get("ypos")), (1, 0.5))   # its own placement again

    def test_sink_scaletempo_and_paintable(self):
        self.assertEqual(self.pb.props["video-sink"].kind, "gtk4paintablesink")
        self.assertEqual(self.pb.props["audio-filter"].kind, "scaletempo")
        self.assertEqual(self.pic.paintable, "paintable")

    def test_load_play_pause_and_loaded_event(self):
        self.e.loadfile("/v/a.mp4")
        self.assertEqual(self.pb.props["uri"], "file:///v/a.mp4")
        self.assertEqual(self.pb.states[-1], "PLAYING")
        self.e.pause = True
        self.assertEqual(self.pb.states[-1], "PAUSED")
        self.assertIn(("pause", True), self.seen)
        self.msg(T.ASYNC_DONE)
        self.assertEqual(self.ev, ["loaded"])
        self.assertEqual(self.e.duration, 60.0)
        self.assertIn(("duration", 60.0), self.seen)

    def test_seek_flags_and_seek_event(self):
        self.e.loadfile("/v/a.mp4")
        self.msg(T.ASYNC_DONE)
        self.e.seek(12, "absolute+exact")
        rate, flags, pos = self.pb.seeks[-1]
        self.assertEqual((rate, flags, pos), (1.0, 1 | 2, 12 * S))
        self.e.seek(10, "absolute+keyframes")
        self.assertEqual(self.pb.seeks[-1][1], 1 | 4 | 8)
        self.e.seek(5, "relative+exact")
        self.assertEqual(self.pb.seeks[-1][2], 15 * S)
        self.msg(T.ASYNC_DONE)
        self.assertEqual(self.ev, ["loaded", "seek"])

    def test_eos_keeps_last_frame_and_loop(self):
        self.e.loadfile("/v/a.mp4")
        self.msg(T.EOS)
        self.assertTrue(self.e.eof_reached)
        self.assertEqual(self.pb.states[-1], "PAUSED")
        self.e.seek(0, "absolute")
        self.assertFalse(self.e.eof_reached)
        self.e["loop-file"] = "inf"
        n = len(self.pb.seeks)
        self.msg(T.EOS)
        self.assertEqual(len(self.pb.seeks), n + 1)
        self.assertFalse(self.e.eof_reached)

    def test_tracks_and_vid_no_before_and_after_streams(self):
        self.e.loadfile("/v/a.mkv")
        self.e["vid"] = "no"                        # set while off screen, before the streams are known
        self.assertEqual(self.pb.events, [])
        st = [FakeStream("v0", 4), FakeStream("a0", 2, "audio/x-opus", "en"), FakeStream("t0", 8, "text/x-raw", "en")]
        self.msg(T.STREAM_COLLECTION, streams=st)
        self.assertEqual(self.pb.events[-1], ("select", ["a0"]))
        self.msg(T.STREAMS_SELECTED, sel=[st[1]])
        self.e.vid = "auto"                         # python-mpv style attribute set
        self.assertEqual(self.pb.events[-1], ("select", ["v0", "a0"]))
        self.msg(T.STREAMS_SELECTED, sel=[st[0], st[1]])
        self.e.sid = 1
        self.assertEqual(self.pb.events[-1], ("select", ["v0", "a0", "t0"]))
        tl = self.e.track_list
        self.assertEqual([t["type"] for t in tl], ["video", "audio", "sub"])

    def test_speed_reseeks_at_the_new_rate_and_volume_units(self):
        self.e.loadfile("/v/a.mp4")
        self.pb.pos = 7 * S
        self.e.speed = 1.5
        self.assertEqual(self.pb.seeks[-1][:1], (1.5,))
        self.assertEqual(self.pb.seeks[-1][2], 7 * S)
        self.e.volume = 50
        self.assertEqual(self.pb.props["volume"], 0.5)
        self.assertEqual(self.e.volume, 50.0)

    def test_fit_fill_stretch(self):
        self.e["panscan"] = 1.0
        self.assertEqual(self.pic.fit, "cover")
        self.e["panscan"] = 0.0
        self.e["keepaspect"] = False
        self.assertEqual(self.pic.fit, "fill")
        self.e["keepaspect"] = True
        self.assertEqual(self.pic.fit, "contain")

    def test_sub_add_reopens_at_the_same_place(self):
        self.e.loadfile("/v/a.mkv")
        self.pb.pos = 30 * S
        self.e.command("sub-add", "/v/a.srt", "select")
        self.assertEqual(self.pb.props["suburi"], "file:///v/a.srt")
        self.assertEqual(self.pb.states[-1], "PAUSED")
        self.msg(T.ASYNC_DONE)
        self.assertEqual(self.pb.seeks[-1][2], 30 * S)
        self.assertEqual(self.pb.states[-1], "PLAYING")

    def test_stop_and_error(self):
        self.e.loadfile("/v/a.mp4")
        self.e.command("stop")
        self.assertEqual(self.pb.states[-1], "NULL")
        self.assertIsNone(self.e.time_pos)
        self.e.loadfile("/v/b.mp4")
        self.pb.bus.cb(None, types.SimpleNamespace(type=T.ERROR, parse_error=lambda: (types.SimpleNamespace(message="x"), "")))
        self.assertTrue(self.e.eof_reached)


if __name__ == "__main__":
    unittest.main(verbosity=1)
