# SPDX-License-Identifier: MIT
"""Player's start screen: Videos (Continue watching + every video), Music, Recent. Bottom tab bar, large titles,
theme colours (libadwaita variables from ~/.config/gtk-4.0/gtk.css). Thumbnails come from the Files app's cached
route (GET /api/files/thumb), fetched one at a time on a worker thread."""
import os
import queue
import threading
import time
import urllib.parse
import urllib.request

from gi.repository import Adw, Gdk, GLib, Gtk, Pango

HOME = os.path.expanduser("~")
API = os.environ.get("PHONE_API", "http://127.0.0.1:7777")


class _PhoneToken(urllib.request.BaseHandler):
    # phone-server's per-boot token (docs/API.md "Token") on every request to the local API, read at each request
    # (a server restart keeps the file, a reboot makes a new one).
    def http_request(self, req):
        if req.host in ("127.0.0.1:7777", "localhost:7777"):
            try:
                with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-token")) as f:
                    req.add_unredirected_header("X-Phone-Token", f.read().strip())
            except OSError:
                pass
        return req


urllib.request.install_opener(urllib.request.build_opener(_PhoneToken()))
VIDEO_EXT = {"mp4", "m4v", "mkv", "webm", "mov", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "mts", "3gp", "ogv",
             "vob", "divx", "rmvb", "asf"}
AUDIO_EXT = {"mp3", "flac", "ogg", "oga", "opus", "m4a", "aac", "wav", "wma", "alac", "aiff", "aif", "ape", "mka", "amr"}
VIDEO_DIRS = ["Videos", "Downloads", "Movies"]
MUSIC_DIRS = ["Music", "Downloads"]


def ext(p):
    return os.path.splitext(p)[1][1:].lower()


def scan(dirs, exts, depth=4):
    out = []

    def walk(d, n):
        try:
            it = list(os.scandir(d))
        except OSError:
            return
        for e in it:
            if e.name.startswith("."):
                continue
            try:
                if e.is_dir(follow_symlinks=False):
                    if n < depth:
                        walk(e.path, n + 1)
                elif ext(e.name) in exts:
                    st = e.stat()
                    out.append((e.path, st.st_size, st.st_mtime))
            except OSError:
                pass
    for d in dirs:
        walk(os.path.join(HOME, d), 0)
    return out


def human_size(n):
    for u in ("B", "KB", "MB", "GB"):
        if n < 1024 or u == "GB":
            return ("%d %s" % (n, u)) if u == "B" else ("%.1f %s" % (n, u))
        n /= 1024.0


def fmt_time(s):
    s = int(max(0, s or 0))
    h, m = divmod(s, 3600)
    m, s = divmod(m, 60)
    return "%d:%02d:%02d" % (h, m, s) if h else "%d:%02d" % (m, s)


def nice_name(p):
    b = os.path.splitext(os.path.basename(p))[0]
    return b.replace("_", " ")


class Thumbs:
    """One worker thread; requests are dropped when the library is rebuilt (generation counter)."""

    def __init__(self):
        self.q = queue.Queue()
        self.cache = {}
        self.gen = 0
        threading.Thread(target=self._run, daemon=True).start()

    def want(self, path, pic, size=256):
        key = (path, size)
        if key in self.cache:
            if self.cache[key]:
                pic.set_paintable(self.cache[key])
            return
        self.q.put((self.gen, key, pic))

    def _run(self):
        while True:
            gen, key, pic = self.q.get()
            if gen != self.gen:
                continue
            data = None
            if key not in self.cache:
                url = "%s/api/files/thumb?path=%s&size=%d" % (API, urllib.parse.quote(key[0]), key[1])
                try:
                    with urllib.request.urlopen(url, timeout=20) as r:
                        data = r.read() if r.status == 200 else None
                except Exception:  # noqa: BLE001  no thumbnail: the placeholder stays
                    data = None
            GLib.idle_add(self._done, key, data, pic)

    def _done(self, key, data, pic):
        if key not in self.cache:
            tex = None
            if data:
                try:
                    tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(data))
                except GLib.Error:
                    tex = None
            self.cache[key] = tex
        if self.cache[key]:
            pic.set_paintable(self.cache[key])
        return False


class Library(Gtk.Box):
    def __init__(self, win):
        super().__init__(orientation=Gtk.Orientation.VERTICAL)
        self.win = win
        self.thumbs = Thumbs()
        self.add_css_class("player-lib")
        self.stack = Adw.ViewStack(vexpand=True)
        self.pages = {}
        for name, title, icon in (("videos", "Videos", "video-x-generic-symbolic"),
                                  ("music", "Music", "audio-x-generic-symbolic"),
                                  ("recent", "Recent", "document-open-recent-symbolic")):
            sw = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, vexpand=True)
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
            box.add_css_class("lib-page")
            sw.set_child(box)
            self.pages[name] = box
            self.stack.add_titled_with_icon(sw, name, title, icon)
        self.append(self.stack)
        # now playing bar (audio playing while the library shows)
        self.np = Gtk.Revealer(transition_type=Gtk.RevealerTransitionType.SLIDE_UP)
        npb = Gtk.Box(spacing=12)
        npb.add_css_class("np-bar")
        self.np_pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER)
        npc = Gtk.Overlay(child=Gtk.Image(icon_name="audio-x-generic-symbolic", pixel_size=20), valign=Gtk.Align.CENTER)
        npc.set_size_request(44, 44)
        npc.add_overlay(self.np_pic)
        npc.set_overflow(Gtk.Overflow.HIDDEN)
        npc.add_css_class("np-cover")
        self.np_title = Gtk.Label(xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        self.np_title.add_css_class("np-title")
        self.np_play = Gtk.Button(icon_name="media-playback-pause-symbolic", valign=Gtk.Align.CENTER)
        self.np_play.add_css_class("flat")
        self.np_play.add_css_class("ctl")
        self.np_play.connect("clicked", lambda *_: win.play_pause())
        npb.append(npc)
        npb.append(self.np_title)
        npb.append(self.np_play)
        tap = Gtk.GestureClick()
        tap.connect("released", lambda *_: win.show_page("audio"))
        npb.add_controller(tap)
        self.np.set_child(npb)
        self.append(self.np)
        bar = Adw.ViewSwitcherBar(stack=self.stack, reveal=True)
        self.append(bar)
        self.stack.set_visible_child_name(win.store.get("tab", "videos"))
        self.stack.connect("notify::visible-child-name", self._tab)

    def _tab(self, *_):
        self.win.store["tab"] = self.stack.get_visible_child_name()
        self.win.save_store()

    def update_np(self, title, playing, art_tex):
        show = bool(title) and self.win.mode == "audio"
        self.np.set_reveal_child(show)
        if show:
            self.np_title.set_label(title)
            self.np_play.set_icon_name("media-playback-pause-symbolic" if playing else "media-playback-start-symbolic")
            self.np_pic.set_paintable(art_tex)

    # ---- building
    def refresh(self):
        self.thumbs.gen += 1

        def work():
            v = sorted(scan(VIDEO_DIRS, VIDEO_EXT), key=lambda t: -t[2])
            m = sorted(scan(MUSIC_DIRS, AUDIO_EXT), key=lambda t: (os.path.dirname(t[0]).lower(), t[0].lower()))
            GLib.idle_add(self._build, v, m)
        threading.Thread(target=work, daemon=True).start()

    def _clear(self, box):
        while box.get_first_child():
            box.remove(box.get_first_child())

    def _title(self, box, text):
        lb = Gtk.Label(label=text, xalign=0)
        lb.add_css_class("large-title")
        box.append(lb)

    def _section(self, box, text):
        lb = Gtk.Label(label=text, xalign=0)
        lb.add_css_class("section-h")
        box.append(lb)

    def _empty(self, box, icon, title, text):
        sp = Adw.StatusPage(icon_name=icon, title=title, description=text, vexpand=True)
        sp.add_css_class("compact")
        box.append(sp)

    def _list(self, box):
        lb = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        lb.add_css_class("boxed-list")
        lb.connect("row-activated", lambda _l, row: row.run())
        box.append(lb)
        return lb

    def _row(self, lb, path, sub, kind, run):
        row = Adw.ActionRow(title=GLib.markup_escape_text(nice_name(path)), subtitle=GLib.markup_escape_text(sub),
                            activatable=True)
        row.set_title_lines(2)
        row.set_subtitle_lines(1)
        if kind == "video":
            frame = Gtk.Overlay()
            ph = Gtk.Image(icon_name="video-x-generic-symbolic", pixel_size=24)
            frame.set_child(ph)
            pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER, width_request=96, height_request=54)
            frame.add_overlay(pic)
            frame.set_size_request(96, 54)
            frame.add_css_class("thumb")
            frame.set_overflow(Gtk.Overflow.HIDDEN)
            frame.set_valign(Gtk.Align.CENTER)
            self.thumbs.want(path, pic, 256)
        else:
            frame = Gtk.Overlay()
            frame.set_child(Gtk.Image(icon_name="audio-x-generic-symbolic", pixel_size=22))
            pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER, width_request=48, height_request=48)
            frame.add_overlay(pic)
            frame.set_size_request(48, 48)
            frame.add_css_class("thumb")
            frame.set_overflow(Gtk.Overflow.HIDDEN)
            frame.set_valign(Gtk.Align.CENTER)
            self.thumbs.want(path, pic, 128)
        row.add_prefix(frame)
        row.run = run
        lb.append(row)
        return row

    def _where(self, p):
        d = os.path.dirname(p)
        return os.path.relpath(d, HOME) if d.startswith(HOME) else d

    def _build(self, videos, music):
        win = self.win
        resume = win.store.get("resume", {})
        # Videos
        box = self.pages["videos"]
        self._clear(box)
        self._title(box, "Videos")
        cont = [(p, r) for p, r in sorted(resume.items(), key=lambda kv: -kv[1].get("at", 0))
                if ext(p) in VIDEO_EXT and os.path.exists(p)][:12]
        if cont:
            self._section(box, "Continue watching")
            hs = Gtk.ScrolledWindow(vscrollbar_policy=Gtk.PolicyType.NEVER, hscrollbar_policy=Gtk.PolicyType.AUTOMATIC)
            hs.set_propagate_natural_height(True)
            row = Gtk.Box(spacing=12)
            for p, r in cont:
                row.append(self._card(p, r))
            hs.set_child(row)
            box.append(hs)
        if videos:
            self._section(box, "All videos")
            lb = self._list(box)
            for p, size, mt in videos[:400]:
                sub = "%s · %s · %s" % (self._where(p), human_size(size), time.strftime("%-d %b %Y", time.localtime(mt)))
                self._row(lb, p, sub, "video", lambda p=p: win.open_paths([p], from_lib=True))
        elif not cont:
            self._empty(box, "video-x-generic-symbolic", "No videos",
                        "Videos in Videos, Downloads and Movies show up here.")
        # Music
        box = self.pages["music"]
        self._clear(box)
        self._title(box, "Music")
        if music:
            lb = self._list(box)
            for p, size, mt in music[:600]:
                self._row(lb, p, self._where(p), "audio", lambda p=p: win.open_paths([p], from_lib=True))
        else:
            self._empty(box, "audio-x-generic-symbolic", "No music",
                        "Songs in the Music folder show up here. Copy them over or download them.")
        # Recent
        box = self.pages["recent"]
        self._clear(box)
        self._title(box, "Recent")
        rec = [p for p in win.store.get("recent", []) if p.startswith(("http://", "https://")) or os.path.exists(p)]
        if rec:
            lb = self._list(box)
            for p in rec[:50]:
                r = resume.get(p)
                sub = self._where(p) if not p.startswith("http") else p
                if r and r.get("dur"):
                    sub = "%s of %s · %s" % (fmt_time(r["pos"]), fmt_time(r["dur"]), sub)
                kind = "audio" if ext(p) in AUDIO_EXT else "video"
                self._row(lb, p, sub, kind, lambda p=p: win.open_paths([p], from_lib=True))
        else:
            self._empty(box, "document-open-recent-symbolic", "Nothing played yet",
                        "What you watch and listen to shows up here.")
        return False

    def _card(self, p, r):
        b = Gtk.Button()
        b.add_css_class("flat")
        b.add_css_class("cw-card")
        v = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        ov = Gtk.Overlay()
        ov.set_child(Gtk.Image(icon_name="video-x-generic-symbolic", pixel_size=32))
        pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER)
        ov.add_overlay(pic)
        ov.set_size_request(176, 99)
        ov.set_overflow(Gtk.Overflow.HIDDEN)
        ov.add_css_class("thumb")
        bar = Gtk.ProgressBar(fraction=min(1.0, r.get("pos", 0) / max(1.0, r.get("dur", 1))), valign=Gtk.Align.END)
        bar.add_css_class("cw-progress")
        ov.add_overlay(bar)
        self.thumbs.want(p, pic, 256)
        v.append(ov)
        lb = Gtk.Label(label=nice_name(p), xalign=0, ellipsize=Pango.EllipsizeMode.END, max_width_chars=18)
        lb.add_css_class("cw-title")
        v.append(lb)
        left = Gtk.Label(label="%s left" % fmt_time(max(0, r.get("dur", 0) - r.get("pos", 0))), xalign=0)
        left.add_css_class("dim-label")
        left.add_css_class("caption")
        v.append(left)
        b.set_child(v)
        b.connect("clicked", lambda *_: self.win.open_paths([p], from_lib=True))
        return b
