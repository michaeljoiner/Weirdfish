# SPDX-License-Identifier: MIT
"""GStreamer engine for Player (issue #16 / #809): hardware decode on iris with seeks that land.

Player was written against python-mpv; this engine offers the part of that API Player uses, so player.py changes only
where the picture is drawn. It is the default engine since 2026-11-07 (board #99); PLAYER_ENGINE=mpv brings libmpv
back. Why: FFmpeg's v4l2m2m decoders cannot flush on a seek and the FFmpeg fix needs a build on the phone the owner
has not allowed; GStreamer's v4l2 decoders seek correctly on iris since kernel #167 (docs/VIDEO.md "GStreamer and
seeking").

Pipeline: playbin3 (decodebin3 picks v4l2h264dec / v4l2h265dec / v4l2vp9dec by rank, software for the rest), video
into gtk4paintablesink (a GdkPaintable for a Gtk.Picture; DMABuf frames become GdkDmabufTextures, no copy, where the
GStreamer and GTK versions allow it: checked on the phone, not assumed), audio through scaletempo so speed keeps the
pitch, subtitles drawn by playbin3. The PipeWire stream carries the process id (PIPEWIRE_PROPS, set by player.py)
so phone-memd sees a playing app.

The mpv API surface (python-mpv names): attributes pause, eof_reached, duration, time_pos, speed, volume (0-100),
metadata, media_title, track_list, vid / aid / sid; item options ["loop-file"], ["vid"], ["panscan"], ["keepaspect"],
["video-aspect-override"] (fit, fill and stretch on the Gtk.Picture; 16:9, 4:3, 21:9 through RatioPaintable),
["sub-pos"] (the subtitle overlay moves up above the controls), ["sub-scale"] (kept, not needed: playbin3 draws the
subtitles into the picture, so they scale with it, where mpv sized them to the window);
loadfile(path_or_url), seek(value, "absolute|relative[+exact|+keyframes]"), command("stop"),
command("sub-add", path, "select"), observe_property(name, cb(name, value)), event_callback(name)(fn) for
"file-loaded" and "seek", terminate(). Stats mpv has and this has not (frame_drop_count ...) read as None.
"""
import os
import shutil
import subprocess
import threading

SECOND = 1_000_000_000

# ---------------------------------------------------------------- pure logic (tested on any machine)


def parse_seek_mode(mode):
    """mpv seek mode text -> (relative, accurate). "absolute+exact" -> (False, True), "relative" -> (True, False)."""
    parts = set((mode or "relative").split("+"))
    return "absolute" not in parts, "exact" in parts


def seek_target(value, mode, pos, dur):
    """Where a seek lands, in seconds, clamped to the clip."""
    rel, _ = parse_seek_mode(mode)
    t = (pos or 0.0) + value if rel else float(value)
    if dur:
        t = min(t, max(0.0, dur - 0.05))
    return max(0.0, t)


def to_uri(p):
    if "://" in p:
        return p
    return "file://" + _quote(os.path.abspath(p))


def _quote(path):
    from urllib.parse import quote
    return quote(path, safe="/")


PAGE_HOSTS = ("youtube.com", "youtu.be", "vimeo.com", "twitch.tv", "dailymotion.com", "soundcloud.com")


def needs_resolver(url):
    """A web page (not a media file) that mpv's ytdl hook would have resolved."""
    u = url.lower()
    return u.startswith(("http://", "https://")) and any(h in u.split("/")[2] for h in PAGE_HOSTS)


def tracks_from_streams(streams, selected_ids):
    """streams: [{"id": stream_id, "type": "video|audio|sub", "lang", "title", "caps"}] in collection order ->
    mpv-style track_list: per type numbered from 1, with "selected", "albumart" (a still image as the only picture),
    "external" (a subtitle file we added) and our own "sid_gst" (the GstStream id)."""
    out, n = [], {"video": 0, "audio": 0, "sub": 0}
    for s in streams:
        k = s.get("type")
        if k not in n:
            continue
        n[k] += 1
        caps = s.get("caps") or ""
        out.append({"id": n[k], "type": k, "lang": s.get("lang"), "title": s.get("title"),
                    "selected": s.get("id") in selected_ids, "albumart": k == "video" and caps.startswith("image/"),
                    "external": bool(s.get("external")), "sid_gst": s.get("id")})
    return out


def selection(tracks, want):
    """The GstStream ids to select. want: {"video": "auto"|"no"|n, "audio": ..., "sub": ...}. "auto" keeps the
    currently selected one of that type, else the first; "no" selects none of that type; a number picks that one."""
    ids = []
    for kind in ("video", "audio", "sub"):
        of = [t for t in tracks if t["type"] == kind]
        w = want.get(kind, "auto")
        if not of or w in ("no", False):
            continue
        if w == "auto":
            pick = next((t for t in of if t["selected"]), None)
            if pick is None and kind != "sub":
                pick = of[0]
        else:
            pick = next((t for t in of if t["id"] == int(w)), None)
        if pick is not None:
            ids.append(pick["sid_gst"])
    return ids


def merge_tags(meta, tags):
    """GstTagList items -> mpv-like metadata keys (title, artist, album, genre, date)."""
    keymap = {"title": "title", "artist": "artist", "album": "album", "genre": "genre", "datetime": "date",
              "album-artist": "album_artist", "track-number": "track"}
    out = dict(meta)
    for k, v in tags.items():
        if k in keymap and v not in (None, ""):
            out[keymap[k]] = str(v)
    return out


# ---------------------------------------------------------------- the engine

def aspect_ratio(v):
    """mpv's video-aspect-override value ("16:9", "4:3", "2.33", "no", ...) as a ratio, or None."""
    v = str(v or "no").strip()
    if v in ("no", "-1", "0", ""):
        return None
    try:
        if ":" in v:
            a, b = v.split(":", 1)
            return float(a) / float(b) if float(b) else None
        r = float(v)
        return r if r > 0 else None
    except ValueError:
        return None


def sub_pos_props(pos):
    """textoverlay properties for mpv's sub-pos: None for 100 (or more), the overlay's own placement (playbin3's
    subtitle overlay sets bottom); less moves the text up to that share of the frame height (valignment 3 = position,
    clamped to the frame; ypos is the text's middle, so a line sits just above it)."""
    try:
        p = float(pos)
    except (TypeError, ValueError):
        p = 100.0
    if p >= 100:
        return None
    return {"valignment": 3, "ypos": round(max(0.05, min(1.0, p / 100 - 0.05)), 3)}


_RatioPaintable = None


def make_ratio_paintable(inner, ratio):
    """A Gdk.Paintable showing `inner` (gtk4paintablesink's) with the intrinsic aspect `ratio`: a Gtk.Picture with
    CONTAIN then letterboxes to that ratio and the frame is drawn stretched to fill it. One GType, made on first use."""
    global _RatioPaintable
    if _RatioPaintable is None:
        from gi.repository import Gdk, GObject

        class RatioPaintable(GObject.Object, Gdk.Paintable):
            __gtype_name__ = "PhonePlayerRatioPaintable"

            def __init__(self, inner, ratio):
                super().__init__()
                self.inner, self.ratio = inner, ratio
                self._ids = [inner.connect("invalidate-contents", lambda *_a: self.invalidate_contents()),
                             inner.connect("invalidate-size", lambda *_a: self.invalidate_size())]

            def set_ratio(self, ratio):
                if ratio != self.ratio:
                    self.ratio = ratio
                    self.invalidate_size()

            def release(self):
                for i in self._ids:
                    self.inner.disconnect(i)
                self._ids = []

            def do_snapshot(self, snapshot, width, height):
                self.inner.snapshot(snapshot, width, height)

            def do_get_intrinsic_aspect_ratio(self):
                return self.ratio

            def do_get_intrinsic_height(self):
                return self.inner.get_intrinsic_height()

            def do_get_intrinsic_width(self):
                return int(round(self.inner.get_intrinsic_height() * self.ratio))

            def do_get_flags(self):
                return 0

        _RatioPaintable = RatioPaintable
    return _RatioPaintable(inner, ratio)


class Engine:
    """python-mpv lookalike on playbin3. Bus messages arrive on the GLib main loop (bus signal watch); observers are
    called there, like python-mpv's from its event thread, so Player's own idle_add stays correct."""

    def __init__(self, picture=None, log=print, video_sink=None):
        import gi
        gi.require_version("Gst", "1.0")
        from gi.repository import GLib, GObject, Gst
        Gst.init(None)
        self.Gst, self.GLib, self.GObject, self.log = Gst, GLib, GObject, log
        self.pb = Gst.ElementFactory.make("playbin3", "player")
        if self.pb is None:
            raise RuntimeError("playbin3 is missing (gst-plugins-base)")
        # video_sink: a test sink (fakesink) for headless decode, seek and CPU checks (port/tmp/player/gstcheck.py)
        self.sink = video_sink or Gst.ElementFactory.make("gtk4paintablesink", "picture")
        if self.sink is None:
            raise RuntimeError("gtk4paintablesink is missing (gst-plugin-gtk4)")
        vs = self.sink
        if video_sink is None and os.environ.get("PLAYER_GST_GLSINK") == "1":      # GL upload path, for comparison
            vs = Gst.ElementFactory.make("glsinkbin", "glsink")
            vs.set_property("sink", self.sink)
        self.pb.set_property("video-sink", vs)
        st = Gst.ElementFactory.make("scaletempo", "tempo")
        if st is not None:
            self.pb.set_property("audio-filter", st)
        self.paintable = self.sink.get_property("paintable") if video_sink is None else None
        self._ratio = None                   # RatioPaintable while an aspect override is on
        self._overlays = []                  # playbin3's textoverlay elements (subtitles), for sub-pos
        try:
            self.pb.connect("deep-element-added", self._element_added)
        except Exception as e:  # noqa: BLE001  (old GStreamer, test fakes)
            log("gst: no deep-element-added:", e)
        self.picture = picture
        if picture is not None:
            picture.set_paintable(self.paintable)
        bus = self.pb.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._msg)
        self._obs, self._ev = {}, {}
        self._opts = {"loop-file": "no", "vid": "auto", "aid": "auto", "sid": "auto", "panscan": 0.0, "keepaspect": True,
                      "video-aspect-override": "no", "sub-scale": 1.0, "sub-pos": 100}
        self._state = dict(pause=False, eof_reached=False, duration=None, speed=1.0, metadata={}, media_title=None, volume=100.0)
        self._vol_lock = threading.Lock()
        self._streams, self._selected, self._ext_sub = [], set(), None
        self._uri, self._seeking, self._loaded_sent = None, False, False
        self.frame_drop_count = self.vo_delayed_frame_count = self.estimated_display_fps = None
        self.hwdec_current = None

    # -- observers -------------------------------------------------------------------------------
    def observe_property(self, name, cb):
        self._obs.setdefault(name, []).append(cb)

    def event_callback(self, name):
        def deco(fn):
            self._ev.setdefault(name, []).append(fn)
            return fn
        return deco

    def _set(self, key, value, name=None):
        if self._state.get(key) == value:
            return
        self._state[key] = value
        for cb in self._obs.get(name or key.replace("_", "-"), []):
            try:
                cb(name or key.replace("_", "-"), value)
            except Exception as e:  # noqa: BLE001
                self.log("gst observer", e)

    def _event(self, name):
        for fn in self._ev.get(name, []):
            try:
                fn(None)
            except Exception as e:  # noqa: BLE001
                self.log("gst event", e)

    # -- mpv-like attributes ---------------------------------------------------------------------
    @property
    def pause(self):
        return self._state["pause"]

    @pause.setter
    def pause(self, v):
        v = bool(v)
        if self._uri:
            self.pb.set_state(self.Gst.State.PAUSED if v else self.Gst.State.PLAYING)
        self._set("pause", v)

    @property
    def eof_reached(self):
        return self._state["eof_reached"]

    @property
    def duration(self):
        if self._state["duration"] is None and self._uri:
            ok, d = self.pb.query_duration(self.Gst.Format.TIME)
            if ok and d > 0:
                return d / SECOND           # stored by _set when announced, so observers hear the change
        return self._state["duration"]

    @property
    def time_pos(self):
        if not self._uri:
            return None
        ok, p = self.pb.query_position(self.Gst.Format.TIME)
        return p / SECOND if ok and p >= 0 else None

    @property
    def speed(self):
        return self._state["speed"]

    @speed.setter
    def speed(self, r):
        r = max(0.25, min(4.0, float(r)))
        self._set("speed", r)
        if self._uri:
            self._do_seek(self.time_pos or 0.0, accurate=True)

    # Volume is kept here and applied from a worker thread: playbin3's volume property takes the audio sink's lock, which
    # a streaming thread holds while it waits for gtk4paintablesink, which needs this (the GTK main) thread. Reading it
    # here (MPRIS "Volume" on every metadata update) deadlocked Player on the phone (2026-11-07, #99).
    @property
    def volume(self):
        return self._state["volume"]

    @volume.setter
    def volume(self, v):
        v = round(max(0.0, min(150.0, float(v))), 1)
        self._set("volume", v)

        def apply():
            with self._vol_lock:          # one at a time, the newest value last
                self.pb.set_property("volume", self._state["volume"] / 100)
        threading.Thread(target=apply, daemon=True).start()

    @property
    def metadata(self):
        return self._state["metadata"]

    @property
    def media_title(self):
        return self._state["metadata"].get("title") or self._state["media_title"]

    @property
    def track_list(self):
        return tracks_from_streams(self._streams, self._selected)

    # vid / aid / sid like mpv's: "auto", "no" or a track number
    def __setattr__(self, k, v):
        if k in ("vid", "aid", "sid"):
            self[k] = v
        else:
            object.__setattr__(self, k, v)

    def __setitem__(self, k, v):
        self._opts[k] = v
        if k in ("vid", "aid", "sid"):
            self._select()
        elif k in ("panscan", "keepaspect", "video-aspect-override"):
            self._fit()
        elif k == "sub-pos":
            self._sub_pos()

    def __getitem__(self, k):
        return self._opts.get(k)

    def _fit(self):
        if self.picture is None:
            return
        from gi.repository import Gtk
        fit = Gtk.ContentFit.COVER if float(self._opts.get("panscan") or 0) >= 1.0 else \
            Gtk.ContentFit.FILL if self._opts.get("keepaspect") is False else Gtk.ContentFit.CONTAIN
        # 16:9, 4:3, 21:9 (mpv's video-aspect-override): the picture shows the frames through a paintable that reports
        # that ratio, so CONTAIN letterboxes to it and the frame is stretched inside
        r = aspect_ratio(self._opts.get("video-aspect-override"))
        if r and self.paintable is not None:
            if self._ratio is None:
                self._ratio = make_ratio_paintable(self.paintable, r)
            else:
                self._ratio.set_ratio(r)
            want = self._ratio
        else:
            if self._ratio is not None:
                self._ratio.release()
                self._ratio = None
            want = self.paintable
        if self.picture.get_paintable() is not want:
            self.picture.set_paintable(want)
        self.picture.set_content_fit(fit)

    # -- subtitles -----------------------------------------------------------------------------------
    def _element_added(self, _bin, _sub, el):
        """Called on a streaming thread as playbin3 builds its pipeline: keep its subtitle overlays."""
        f = el.get_factory()
        if f is not None and f.get_name() == "textoverlay":
            self._overlays.append(el)
            self._sub_pos()

    def _sub_pos(self):
        """mpv's sub-pos (100 = at the bottom, 88 while the controls show): the overlay's text moves up. Set from a
        worker thread, never this one (the volume deadlock, 2026-11-07)."""
        props = sub_pos_props(self._opts.get("sub-pos"))
        els = list(self._overlays)
        if not els:
            return

        def apply():
            for el in els:
                try:
                    if props and not hasattr(el, "_phone_orig"):
                        # its own placement, taken when first moved (playbin3's subtitle bin sets "bottom" only after
                        # the overlay is added), put back at sub-pos 100
                        el._phone_orig = {"valignment": el.get_property("valignment"), "ypos": el.get_property("ypos")}
                    want = props or getattr(el, "_phone_orig", None)
                    for k, v in (want or {}).items():
                        el.set_property(k, v)
                except Exception as e:  # noqa: BLE001
                    self.log("gst: subtitle position:", e)
        threading.Thread(target=apply, daemon=True).start()

    def _select(self):
        if not self._streams:
            return
        want = {"video": self._opts["vid"], "audio": self._opts["aid"], "sub": self._opts["sid"]}
        ids = selection(self.track_list, want)
        self.pb.send_event(self.Gst.Event.new_select_streams(ids))

    # -- commands ----------------------------------------------------------------------------------
    def loadfile(self, p):
        if needs_resolver(p):
            threading.Thread(target=self._resolve_then_load, args=(p,), daemon=True).start()
            return
        self._load_uri(to_uri(p), title=os.path.basename(p) if "://" not in p else p)

    def _resolve_then_load(self, page):
        """A web page: ask yt-dlp for a direct stream (mpv's ytdl hook did this)."""
        exe = shutil.which("yt-dlp")
        url = None
        if exe:
            try:
                out = subprocess.run([exe, "-g", "-f", "best[height<=1080][vcodec!*=av01]/best", "--no-playlist", page],
                                     capture_output=True, text=True, timeout=30).stdout.split()
                url = out[0] if out else None
            except (subprocess.SubprocessError, OSError) as e:
                self.log("yt-dlp", e)
        self.GLib.idle_add(lambda: (self._load_uri(url, title=page) if url else self.log("cannot play", page), False)[1])

    def _load_uri(self, uri, title=None):
        Gst = self.Gst
        self.pb.set_state(Gst.State.NULL)
        self._uri = uri
        self._streams, self._selected, self._loaded_sent = [], set(), False
        self._state.update(duration=None, metadata={}, media_title=title)
        self._set("eof_reached", False, "eof-reached")
        self._ext_sub = None
        self.pb.set_property("suburi", None)
        self.pb.set_property("uri", uri)
        self.pb.set_state(Gst.State.PAUSED if self._state["pause"] else Gst.State.PLAYING)

    def seek(self, value, mode="relative"):
        _, accurate = parse_seek_mode(mode)
        t = seek_target(value, mode, self.time_pos, self.duration)
        self._do_seek(t, accurate)

    def _do_seek(self, t, accurate):
        Gst = self.Gst
        flags = Gst.SeekFlags.FLUSH | (Gst.SeekFlags.ACCURATE if accurate else Gst.SeekFlags.KEY_UNIT | Gst.SeekFlags.SNAP_NEAREST)
        self._seeking = True
        self._set("eof_reached", False, "eof-reached")
        self.pb.seek(self._state["speed"], Gst.Format.TIME, flags, Gst.SeekType.SET, int(t * SECOND), Gst.SeekType.NONE, -1)

    def command(self, name, *args):
        if name == "stop":
            self.pb.set_state(self.Gst.State.NULL)
            self._uri = None
            self._streams, self._selected = [], set()
        elif name == "sub-add" and args:
            # playbin3 takes one external subtitle file: set it and reopen at the same place
            pos = self.time_pos or 0.0
            self._ext_sub = to_uri(args[0])
            uri = self._uri
            self.pb.set_state(self.Gst.State.READY)
            self.pb.set_property("suburi", self._ext_sub)
            self.pb.set_property("uri", uri)
            self.pb.set_state(self.Gst.State.PAUSED)
            self._resume_at = (pos, not self._state["pause"])
        else:
            self.log("gst engine: no command", name)

    def terminate(self):
        self.pb.set_state(self.Gst.State.NULL)
        self.pb.get_bus().remove_signal_watch()

    # -- bus -----------------------------------------------------------------------------------------
    def _msg(self, _bus, m):
        Gst, T = self.Gst, self.Gst.MessageType
        t = m.type
        if t == T.EOS:
            if self._opts.get("loop-file") in ("inf", "yes", True):
                self._do_seek(0.0, True)
            else:
                self.pb.set_state(Gst.State.PAUSED)          # keep the last frame, like mpv's keep-open
                self._set("eof_reached", True, "eof-reached")
        elif t == T.ERROR:
            err, dbg = m.parse_error()
            self.log("gst error", err.message, (dbg or "")[:300])
            self._set("eof_reached", True, "eof-reached")
        elif t == T.DURATION_CHANGED:
            self._state["duration"] = None
            self._set("duration", self.duration)
        elif t == T.STREAM_COLLECTION:
            col = m.parse_stream_collection()
            self._streams = [self._stream_dict(col.get_stream(i)) for i in range(col.get_size())]
            if any(self._opts[k] != "auto" for k in ("vid", "aid", "sid")):
                self._select()          # a choice made before the streams were known (vid "no" while off screen)
        elif t == T.STREAMS_SELECTED:
            self._selected = {m.streams_selected_get_stream(i).get_stream_id() for i in range(m.streams_selected_get_size())}
            self._hwdec_check()
        elif t == T.TAG:
            tl = m.parse_tag()
            tags = {}
            for i in range(tl.n_tags()):
                k = tl.nth_tag_name(i)
                if Gst.tag_get_type(k) != self.GObject.TYPE_STRING:
                    continue
                ok, v = tl.get_string(k)
                if ok:
                    tags[k] = v
            if tags:
                self._set("metadata", merge_tags(self._state["metadata"], tags))
        elif t == T.ASYNC_DONE:
            if getattr(self, "_resume_at", None):
                pos, play = self._resume_at
                self._resume_at = None
                self._do_seek(pos, True)
                if play:
                    self.pb.set_state(Gst.State.PLAYING)
                return
            if not self._loaded_sent:
                self._loaded_sent = True
                self._set("duration", self.duration)
                self._event("file-loaded")
            elif self._seeking:
                self._seeking = False
                self._event("seek")

    def _stream_dict(self, s):
        Gst = self.Gst
        st = s.get_stream_type()
        kind = "video" if st & Gst.StreamType.VIDEO else "audio" if st & Gst.StreamType.AUDIO else \
            "sub" if st & Gst.StreamType.TEXT else None
        tags = s.get_tags()
        lang = title = None
        if tags:
            ok, lang = tags.get_string("language-code")
            lang = lang if ok else None
            ok, title = tags.get_string("title")
            title = title if ok else None
        caps = s.get_caps()
        return {"id": s.get_stream_id(), "type": kind, "lang": lang, "title": title,
                "caps": caps.to_string() if caps else "", "external": bool(self._ext_sub and kind == "sub")}

    def _hwdec_check(self):
        """Which video decoder decodebin3 picked (for Player's debug stats): v4l2* means iris."""
        it = self.pb.iterate_recurse()
        while True:
            ok, el = it.next()
            if ok != self.Gst.IteratorResult.OK:
                break
            f = el.get_factory()
            if f and "Decoder/Video" in (f.get_metadata("klass") or ""):
                self.hwdec_current = f.get_name()
                break
