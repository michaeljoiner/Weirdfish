"""A small Wayland client written against the wire protocol, for the three protocols the
keyboard needs on its own connection (GTK draws the window on another one):

  zwp_input_method_v2        receive the focused text field's state, commit text
  zwp_virtual_keyboard_v1    send keys (Return, BackSpace, arrows; typing when an app has no
                             text-input support)
  ext/zwlr data control      watch the clipboard and read it for the clipboard strip

No dependencies beyond the standard library, so it runs the same on the phone and in tests.
Wire format: https://wayland.freedesktop.org/docs/html/ch04.html (Wire Format). Protocol
definitions: input-method-unstable-v2.xml and virtual-keyboard-unstable-v1.xml (Purism, MIT,
shipped with wlroots and squeekboard), wlr-data-control-unstable-v1.xml and
ext-data-control-v1.xml (wayland-protocols)."""
import array
import os
import socket
import struct
import time

# Argument codes: i int, u uint, f fixed, s string, o object, n new_id, a array, h fd
EVENTS = {
    "wl_display": {0: ("error", "ous"), 1: ("delete_id", "u")},
    "wl_registry": {0: ("global", "usu"), 1: ("global_remove", "u")},
    "wl_callback": {0: ("done", "u")},
    "wl_seat": {0: ("capabilities", "u"), 1: ("name", "s")},
    "zwp_input_method_v2": {0: ("activate", ""), 1: ("deactivate", ""),
                            2: ("surrounding_text", "suu"), 3: ("text_change_cause", "u"),
                            4: ("content_type", "uu"), 5: ("done", ""), 6: ("unavailable", "")},
    "data_device": {0: ("data_offer", "n"), 1: ("selection", "o"), 2: ("finished", ""),
                    3: ("primary_selection", "o")},
    "data_offer": {0: ("offer", "s")},
    "data_source": {0: ("send", "sh"), 1: ("cancelled", "")},
}

# Clipboard text types, best first, and the marker type on our own kept copy.
TEXT_MIMES = ("text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "TEXT", "STRING")
KEEP_MIME = "application/x-phone-osk-kept"

# text-input-v3 / input-method-v2 content types
HINT_COMPLETION, HINT_SPELLCHECK, HINT_AUTO_CAP, HINT_LOWERCASE = 1, 2, 4, 8
HINT_UPPERCASE, HINT_TITLECASE, HINT_HIDDEN, HINT_SENSITIVE = 0x10, 0x20, 0x40, 0x80
HINT_LATIN, HINT_MULTILINE = 0x100, 0x200
(PURPOSE_NORMAL, PURPOSE_ALPHA, PURPOSE_DIGITS, PURPOSE_NUMBER, PURPOSE_PHONE, PURPOSE_URL,
 PURPOSE_EMAIL, PURPOSE_NAME, PURPOSE_PASSWORD, PURPOSE_PIN, PURPOSE_DATE, PURPOSE_TIME,
 PURPOSE_DATETIME, PURPOSE_TERMINAL) = range(14)


def _pad(n):
    return (n + 3) & ~3


def encode(args, sig):
    out = b""
    fds = []
    for a, c in zip(args, sig):
        if c in "un":
            out += struct.pack("=I", a & 0xFFFFFFFF)
        elif c == "o":
            out += struct.pack("=I", a or 0)
        elif c == "i":
            out += struct.pack("=i", a)
        elif c == "f":
            out += struct.pack("=i", int(round(a * 256)))
        elif c == "s":
            if a is None:
                out += struct.pack("=I", 0)
            else:
                b = a.encode() + b"\0"
                out += struct.pack("=I", len(b)) + b + b"\0" * (_pad(len(b)) - len(b))
        elif c == "a":
            out += struct.pack("=I", len(a)) + a + b"\0" * (_pad(len(a)) - len(a))
        elif c == "h":
            fds.append(a)
        else:
            raise ValueError(c)
    return out, fds


def decode(data, sig, fds):
    args = []
    p = 0
    for c in sig:
        if c in "uon":
            args.append(struct.unpack_from("=I", data, p)[0])
            p += 4
        elif c == "i":
            args.append(struct.unpack_from("=i", data, p)[0])
            p += 4
        elif c == "f":
            args.append(struct.unpack_from("=i", data, p)[0] / 256.0)
            p += 4
        elif c == "s":
            n = struct.unpack_from("=I", data, p)[0]
            p += 4
            args.append(data[p:p + n - 1].decode("utf-8", "replace") if n else None)
            p += _pad(n)
        elif c == "a":
            n = struct.unpack_from("=I", data, p)[0]
            p += 4
            args.append(data[p:p + n])
            p += _pad(n)
        elif c == "h":
            args.append(fds.pop(0) if fds else -1)
    return args


class Conn:
    """One Wayland connection. Objects are kept as {id: (kind, handler)}; handler(name, args)."""

    def __init__(self, sock=None):
        if sock is None:
            path = os.environ.get("WAYLAND_DISPLAY", "wayland-0")
            if not path.startswith("/"):
                path = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), path)
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(path)
        self.sock = sock
        self.sock.setblocking(False)
        self.objs = {1: ("wl_display", self._on_display)}
        self.next_id = 2
        self.buf = b""
        self.fds = []
        self.globals = {}        # interface -> (name, version)
        self.error = None

    def fileno(self):
        return self.sock.fileno()

    def new(self, kind, handler=None):
        oid = self.next_id
        self.next_id += 1
        self.objs[oid] = (kind, handler)
        return oid

    def send(self, oid, opcode, sig="", *args):
        body, fds = encode(args, sig)
        msg = struct.pack("=II", oid, ((8 + len(body)) << 16) | opcode) + body
        anc = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
        self.sock.setblocking(True)
        try:
            self.sock.sendmsg([msg], anc)
        finally:
            self.sock.setblocking(False)

    def _on_display(self, name, args):
        if name == "error":
            self.error = args
            raise ConnectionError(f"wayland error on object {args[0]}: {args[1]} {args[2]}")
        if name == "delete_id":
            self.objs.pop(args[0], None)

    def dispatch(self):
        """Read what is available and run handlers. Returns False when the server hung up."""
        while True:
            try:
                data, anc, _flags, _ = self.sock.recvmsg(65536, socket.CMSG_SPACE(28 * 4))
            except BlockingIOError:
                break
            if not data:
                return False
            for level, typ, cdata in anc:
                if level == socket.SOL_SOCKET and typ == socket.SCM_RIGHTS:
                    a = array.array("i")
                    a.frombytes(cdata[:len(cdata) - len(cdata) % a.itemsize])
                    self.fds.extend(a)
            self.buf += data
        while len(self.buf) >= 8:
            oid, word = struct.unpack_from("=II", self.buf)
            size, op = word >> 16, word & 0xFFFF
            if size < 8 or len(self.buf) < size:
                break
            body, self.buf = self.buf[8:size], self.buf[size:]
            kind, handler = self.objs.get(oid, (None, None))
            ev = EVENTS.get(kind, {}).get(op)
            if ev is None:
                continue
            name, sig = ev
            args = decode(body, sig, self.fds)
            if kind == "data_device" and name == "data_offer":
                self.objs[args[0]] = ("data_offer", None)
            if handler:
                handler(name, args)
        return True

    def roundtrip(self, timeout=2.0):
        done = []
        cb = self.new("wl_callback", lambda n, a: done.append(1))
        self.send(1, 0, "n", cb)
        end = time.monotonic() + timeout
        import select
        while not done and time.monotonic() < end:
            select.select([self.sock], [], [], 0.05)
            if not self.dispatch():
                raise ConnectionError("wayland: server hung up")
        return bool(done)

    def registry(self):
        def on_reg(name, args):
            if name == "global":
                gname, iface, ver = args
                self.globals[iface] = (gname, ver)
        self.reg = self.new("wl_registry", on_reg)
        self.send(1, 1, "n", self.reg)
        self.roundtrip()
        return self.globals

    def bind(self, iface, version, kind=None, handler=None):
        gname, ver = self.globals[iface]
        oid = self.new(kind or iface, handler)
        self.send(self.reg, 0, "usun", gname, iface, min(version, ver), oid)
        return oid


# ---------- keymap for the virtual keyboard ----------

SPECIAL = {  # name -> evdev code
    "Escape": 1, "BackSpace": 14, "Tab": 15, "Return": 28, "space": 57, "Home": 102, "Up": 103,
    "Prior": 104, "Left": 105, "Right": 106, "End": 107, "Down": 108, "Next": 109, "Delete": 111,
}


class Keymap:
    """A keymap where every key has one keysym and no modifiers. Special keys sit on their
    real evdev codes; characters are added on free codes as they are needed (like wtype)."""

    def __init__(self):
        self.chars = {}          # char -> evdev code
        self.free = [c for c in range(2, 248) if c not in SPECIAL.values()]
        self.version = 0

    def code_for(self, ch):
        """(code, changed): changed is True when the keymap must be uploaded again."""
        if ch in self.chars:
            return self.chars[ch], False
        if not self.free:
            self.chars.clear()
            self.free = [c for c in range(2, 248) if c not in SPECIAL.values()]
        code = self.free.pop(0)
        self.chars[ch] = code
        self.version += 1
        return code, True

    @staticmethod
    def keysym(ch):
        cp = ord(ch)
        if ch == "\n":
            return "Return"
        if ch == "\t":
            return "Tab"
        if 0x20 <= cp <= 0x7E or 0xA0 <= cp <= 0xFF:
            return f"0x{cp:x}"
        return f"0x{0x1000000 + cp:x}"

    def text(self):
        keys = [(n, c) for n, c in SPECIAL.items()] + [(self.keysym(ch), c) for ch, c in self.chars.items()]
        codes = "\n".join(f"  <K{c}> = {c + 8};" for _, c in keys)
        syms = "\n".join(f"  key <K{c}> {{ [ {n} ] }};" for n, c in keys)
        return ("xkb_keymap {\n"
                "xkb_keycodes \"phone-osk\" {\n  minimum = 8;\n  maximum = 255;\n" + codes + "\n};\n"
                "xkb_types \"phone-osk\" { include \"complete\" };\n"
                "xkb_compat \"phone-osk\" { include \"complete\" };\n"
                "xkb_symbols \"phone-osk\" {\n" + syms + "\n};\n};\n")


def memfd_with(data):
    fd = os.memfd_create("phone-osk-keymap", os.MFD_CLOEXEC) if hasattr(os, "memfd_create") else None
    if fd is None:
        import tempfile
        f = tempfile.TemporaryFile()
        fd = os.dup(f.fileno())
        f.close()
    os.write(fd, data)
    os.lseek(fd, 0, os.SEEK_SET)
    return fd


class InputMethod:
    """Input method v2 + virtual keyboard v1 (+ clipboard watch) on one connection.

    Callbacks (set as attributes): on_state(state) after each done; on_unavailable();
    on_clipboard() when the selection changes."""

    def __init__(self, conn=None):
        self.conn = conn or Conn()
        g = self.conn.registry()
        if "wl_seat" not in g:
            raise RuntimeError("no wl_seat")
        self.seat = self.conn.bind("wl_seat", 1)
        self.on_state = None
        self.on_unavailable = None
        self.on_clipboard = None
        self.serial = 0
        self.pending = {}
        self.state = {"active": False, "text": None, "cursor": 0, "anchor": 0, "hint": 0,
                      "purpose": 0, "cause": 0}
        self.im = None
        if "zwp_input_method_manager_v2" in g:
            mgr = self.conn.bind("zwp_input_method_manager_v2", 1)
            self.im = self.conn.new("zwp_input_method_v2", self._on_im)
            self.conn.send(mgr, 0, "on", self.seat, self.im)
        self.vk = None
        self.keymap = Keymap()
        if "zwp_virtual_keyboard_manager_v1" in g:
            mgr = self.conn.bind("zwp_virtual_keyboard_manager_v1", 1)
            self.vk = self.conn.new("zwp_virtual_keyboard_v1")
            self.conn.send(mgr, 0, "on", self.seat, self.vk)
            self._upload_keymap()
        self.clip_offer = None
        self.clip_mimes = {}
        self.clip_ours = False      # the current selection is our own kept copy (keep_clipboard)
        self.keep_text = None       # the copy the keyboard owns (keep_clipboard)
        self.keep_html = None
        self._keep_src = None
        self._dc_mgr = None
        for iface in ("ext_data_control_manager_v1", "zwlr_data_control_manager_v1"):
            if iface in g:
                self._dc_mgr = self.conn.bind(iface, 1)
                self.dc_dev = self.conn.new("data_device", self._on_dc)
                self.conn.send(self._dc_mgr, 1, "no", self.dc_dev, self.seat)
                self._dc_offer_iface = iface
                break
        self.conn.roundtrip()

    @property
    def has_im(self):
        return self.im is not None

    # ---- input method events ----
    def _on_im(self, name, args):
        p = self.pending
        if name == "activate":
            # activate resets the pending state (protocol: surrounding text etc. start empty)
            self.pending = {"active": True, "text": None, "cursor": 0, "anchor": 0, "hint": 0,
                            "purpose": 0, "cause": 0, "activated": True}
        elif name == "deactivate":
            p["active"] = False
        elif name == "surrounding_text":
            p["text"], p["cursor"], p["anchor"] = args
        elif name == "text_change_cause":
            p["cause"] = args[0]
        elif name == "content_type":
            p["hint"], p["purpose"] = args
        elif name == "done":
            self.serial += 1
            self.state["activated"] = False      # True only for the done that follows an activate
            self.state.update(self.pending)
            self.pending = {}
            if self.on_state:
                self.on_state(dict(self.state))
        elif name == "unavailable":
            self.im = None
            if self.on_unavailable:
                self.on_unavailable()

    # ---- requests ----
    def commit_string(self, text, delete_before=0, delete_after=0):
        """Delete delete_before bytes before the cursor, then insert text (one atomic commit)."""
        if not self.im:
            return False
        if delete_before or delete_after:
            self.conn.send(self.im, 2, "uu", delete_before, delete_after)
        if text:
            self.conn.send(self.im, 0, "s", text)
        self.conn.send(self.im, 3, "u", self.serial)
        return True

    def set_preedit(self, text, cursor=-1):
        if not self.im:
            return
        b = len(text.encode()) if cursor < 0 else cursor
        self.conn.send(self.im, 1, "sii", text, b, b)
        self.conn.send(self.im, 3, "u", self.serial)

    def _upload_keymap(self):
        data = self.keymap.text().encode() + b"\0"
        fd = memfd_with(data)
        try:
            self.conn.send(self.vk, 0, "uhu", 1, fd, len(data))   # format 1 = xkb_v1
        finally:
            os.close(fd)
        self._kmver = self.keymap.version

    def key(self, name_or_char, count=1):
        """Tap a key on the virtual keyboard: a SPECIAL name or a single character."""
        if not self.vk:
            return False
        if name_or_char in SPECIAL:
            code = SPECIAL[name_or_char]
        else:
            code, changed = self.keymap.code_for(name_or_char)
            if changed:
                self._upload_keymap()
        t = int(time.monotonic() * 1000) & 0xFFFFFFFF
        for _ in range(count):
            self.conn.send(self.vk, 1, "uuu", t, code, 1)
            self.conn.send(self.vk, 1, "uuu", t, code, 0)
        return True

    def type_text(self, text):
        for ch in text:
            self.key(ch)

    # ---- clipboard ----
    def _on_dc(self, name, args):
        if name == "data_offer":
            oid = args[0]
            self.clip_mimes[oid] = []
            self.conn.objs[oid] = ("data_offer", lambda n, a, oid=oid: self.clip_mimes.get(oid, []).append(a[0]))
        elif name == "selection":
            old = self.clip_offer
            self.clip_offer = args[0] or None
            if old and old != self.clip_offer:
                self.conn.send(old, 1)          # destroy
                self.clip_mimes.pop(old, None)
            self.clip_ours = bool(self.clip_offer) and KEEP_MIME in self.clip_mimes.get(self.clip_offer, [])
            if self.clip_offer is None and self.keep_text:
                # The app that owned the clipboard closed (or cleared it): offer its last text again,
                # the way Android and iOS keep a copy after the source app is gone (wl-clip-persist does
                # the same on desktops).
                self._offer_kept()
                return
            if self.on_clipboard and not self.clip_ours:
                self.on_clipboard()
        elif name == "primary_selection":
            if args[0]:
                self.conn.send(args[0], 1)
                self.clip_mimes.pop(args[0], None)
        elif name == "finished":
            self._dc_mgr = None

    def keep_clipboard(self, text, html=None):
        """Own the clipboard with this copy (its text, and its HTML when the app offered some), so it stays
        pasteable after the app it came from closes, as on Android and iOS. Hyprland does not tell data-control
        clients when the owning app goes away (checked 2026-10-19: no selection event after wl-copy exits, and
        a paste then gets nothing), so like wl-clip-persist the keyboard takes the copy over right after
        reading it. None forgets it (and leaves the clipboard to its app)."""
        self.keep_text = text or None
        self.keep_html = html if text else None
        if self.keep_text:
            self._offer_kept()

    def clear_clipboard(self):
        """Empty the clipboard (set_selection with no source), whoever owns it: the 1 h clear (#187, Android)."""
        self.keep_text = self.keep_html = None
        if self.dc_dev:
            self.conn.send(self.dc_dev, 0, "o", 0)           # set_selection(null)

    def _offer_kept(self):
        if not self._dc_mgr or not self.keep_text:
            return
        data = {m: self.keep_text.encode() for m in TEXT_MIMES}
        data[KEEP_MIME] = b"1"
        if self.keep_html:
            data["text/html"] = self.keep_html.encode()

        def on_src(name, args):
            if name == "send":
                mime, fd = args
                if fd < 0:
                    return
                blob = data.get(mime, b"")

                def write():
                    try:
                        os.set_blocking(fd, True)
                        view = memoryview(blob)
                        while view:
                            n = os.write(fd, view)
                            view = view[n:]
                    except OSError:
                        pass
                    finally:
                        os.close(fd)
                # a thread: a big text must not stall the keyboard while a slow reader drains the pipe
                import threading
                threading.Thread(target=write, daemon=True).start()
            elif name == "cancelled":
                if self._keep_src == src:
                    self._keep_src = None
                self.conn.send(src, 1)          # destroy
        src = self.conn.new("data_source", on_src)
        self.conn.send(self._dc_mgr, 0, "n", src)            # create_data_source
        for m in data:
            self.conn.send(src, 0, "s", m)                    # offer
        self.conn.send(self.dc_dev, 0, "o", src)             # set_selection
        self._keep_src = src

    def keepable(self):
        """True when the current selection is text the keyboard may take over: not a password manager's copy,
        not files, images or other media (those stay with their app)."""
        mimes = self.clip_mimes.get(self.clip_offer, []) if self.clip_offer else []
        if not mimes or KEEP_MIME in mimes or "x-kde-passwordManagerHint" in mimes:
            return False
        if not any(m in mimes for m in TEXT_MIMES):
            return False
        bad = ("image/", "audio/", "video/", "font/", "model/", "x-special/", "application/vnd.portal")
        return not any(m.startswith(bad) or m == "text/uri-list" for m in mimes)

    def clipboard_fd(self, want=None):
        """Ask the owner of the selection to write its text (or the type `want`) into a pipe; returns the
        read end (non-blocking) or None. The caller reads it from the main loop."""
        offer = self.clip_offer
        if not offer:
            return None
        mimes = self.clip_mimes.get(offer, [])
        mime = (want if want in mimes else None) if want else next((m for m in TEXT_MIMES if m in mimes), None)
        if mime is None:
            return None
        r, w = os.pipe()
        self.conn.send(offer, 0, "sh", mime, w)
        os.close(w)
        os.set_blocking(r, False)
        return r
