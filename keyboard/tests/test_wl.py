"""The Wayland wire client against a fake compositor on a socketpair."""
import array
import os
import socket
import struct
import sys
import threading
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(R, "osk"))
import wl  # noqa: E402

GLOBALS = [("wl_seat", 7), ("zwp_input_method_manager_v2", 1), ("zwp_virtual_keyboard_manager_v1", 1),
           ("zwlr_data_control_manager_v1", 2)]


class FakeCompositor(threading.Thread):
    def __init__(self, sock):
        super().__init__(daemon=True)
        self.sock = sock
        self.kinds = {1: "wl_display"}
        self.log = []
        self.keymap = None
        self.im = self.vk = None
        self.stop = False

    def send(self, oid, op, sig, *args):
        body, fds = wl.encode(args, sig)
        anc = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
        self.sock.sendmsg([struct.pack("=II", oid, ((8 + len(body)) << 16) | op) + body], anc)

    def run(self):
        buf, fds = b"", []
        while not self.stop:
            try:
                data, anc, _, _ = self.sock.recvmsg(65536, socket.CMSG_SPACE(16 * 4))
            except OSError:
                return
            if not data:
                return
            for lvl, typ, cdata in anc:
                a = array.array("i")
                a.frombytes(cdata[:len(cdata) - len(cdata) % 4])
                fds.extend(a)
            buf += data
            while len(buf) >= 8:
                oid, w = struct.unpack_from("=II", buf)
                size, op = w >> 16, w & 0xFFFF
                if len(buf) < size:
                    break
                body, buf = buf[8:size], buf[size:]
                self.handle(oid, op, body, fds)

    def handle(self, oid, op, body, fds):
        kind = self.kinds.get(oid)
        if kind == "wl_display" and op == 1:          # get_registry
            (rid,) = wl.decode(body, "n", fds)
            self.kinds[rid] = "wl_registry"
            for i, (name, ver) in enumerate(GLOBALS):
                self.send(rid, 0, "usu", i + 1, name, ver)
        elif kind == "wl_display" and op == 0:        # sync
            (cb,) = wl.decode(body, "n", fds)
            self.send(cb, 0, "u", 0)
            self.send(1, 1, "u", cb)
        elif kind == "wl_registry" and op == 0:
            name, iface, ver, new = wl.decode(body, "usun", fds)
            self.kinds[new] = iface
            self.log.append(("bind", iface, ver))
        elif kind == "zwp_input_method_manager_v2" and op == 0:
            seat, new = wl.decode(body, "on", fds)
            self.kinds[new] = "im"
            self.im = new
        elif kind == "zwp_virtual_keyboard_manager_v1" and op == 0:
            seat, new = wl.decode(body, "on", fds)
            self.kinds[new] = "vk"
            self.vk = new
        elif kind == "zwlr_data_control_manager_v1" and op == 1:
            new, seat = wl.decode(body, "no", fds)
            self.kinds[new] = "dd"
            self.dd = new
        elif kind == "vk" and op == 0:
            fmt, fd, size = wl.decode(body, "uhu", fds)
            self.keymap = os.pread(fd, size, 0).decode()
            os.close(fd)
        elif kind == "vk" and op == 1:
            self.log.append(("key",) + tuple(wl.decode(body, "uuu", fds))[1:])
        elif kind == "im":
            names = {0: ("commit_string", "s"), 1: ("preedit", "sii"), 2: ("delete", "uu"), 3: ("commit", "u")}
            n, sig = names.get(op, ("?", ""))
            self.log.append((n,) + tuple(wl.decode(body, sig, fds)))
        elif kind == "zwlr_data_control_manager_v1" and op == 0:     # create_data_source
            (new,) = wl.decode(body, "n", fds)
            self.kinds[new] = "src"
            self.src_mimes = []
        elif kind == "src" and op == 0:
            self.src_mimes.append(wl.decode(body, "s", fds)[0])
        elif kind == "dd" and op == 0:                               # set_selection
            (src,) = wl.decode(body, "o", fds)
            self.log.append(("set_selection", src))
            self.sel_src = src
        elif kind == "offer" and op == 0:
            mime, fd = wl.decode(body, "sh", fds)
            os.write(fd, b"copied text")
            os.close(fd)


class WireTest(unittest.TestCase):
    def setUp(self):
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv = FakeCompositor(b)
        self.srv.start()
        self.im = wl.InputMethod(wl.Conn(a))

    def pump(self):
        self.im.conn.roundtrip()

    def test_binds_and_keymap(self):
        ifaces = [x[1] for x in self.srv.log if x[0] == "bind"]
        self.assertIn("zwp_input_method_manager_v2", ifaces)
        self.assertIn(("bind", "wl_seat", 1), self.srv.log)
        self.assertIn("xkb_keymap", self.srv.keymap)
        self.assertIn("BackSpace", self.srv.keymap)

    def test_activation_state(self):
        got = []
        self.im.on_state = got.append
        s = self.srv
        s.send(s.im, 0, "")
        s.send(s.im, 2, "suu", "héllo wor", 10, 10)
        s.send(s.im, 4, "uu", wl.HINT_SENSITIVE, wl.PURPOSE_EMAIL)
        s.send(s.im, 5, "")
        self.pump()
        self.assertEqual(len(got), 1)
        st = got[0]
        self.assertTrue(st["active"])
        self.assertEqual(st["text"], "héllo wor")
        self.assertEqual(st["purpose"], wl.PURPOSE_EMAIL)
        s.send(s.im, 1, "")
        s.send(s.im, 5, "")
        self.pump()
        self.assertFalse(got[-1]["active"])

    def test_commit_and_keys(self):
        self.im.commit_string("the ", delete_before=4)
        self.im.key("BackSpace")
        self.im.key("é")
        self.pump()
        log = self.srv.log
        self.assertIn(("delete", 4, 0), log)
        self.assertIn(("commit_string", "the "), log)
        self.assertIn(("key", 14, 1), log)
        self.assertIn("0xe9", self.srv.keymap)        # é got its own key, keymap re-sent

    def test_clipboard(self):
        s = self.srv
        offer = 0xff000001
        s.kinds[offer] = "offer"
        s.send(s.dd, 0, "n", offer)
        s.send(offer, 0, "s", "text/plain;charset=utf-8")
        s.send(s.dd, 1, "o", offer)
        changed = []
        self.im.on_clipboard = lambda: changed.append(1)
        self.pump()
        self.assertTrue(changed)
        fd = self.im.clipboard_fd()
        self.pump()
        import select
        select.select([fd], [], [], 2)
        self.assertEqual(os.read(fd, 100), b"copied text")
        os.close(fd)

    def test_keep_after_owner_closes(self):
        s = self.srv
        self.im.keep_clipboard("kept text")      # taken over at once
        self.pump()
        self.assertEqual(len([x for x in s.log if x[0] == "set_selection"]), 1)
        s.send(s.dd, 1, "o", 0)                 # someone cleared it: offered again
        self.pump()
        self.pump()                             # the set_selection went out after the first sync
        sets = [x for x in s.log if x[0] == "set_selection"]
        self.assertEqual(len(sets), 2)
        self.assertIn(wl.KEEP_MIME, s.src_mimes)
        self.assertIn("text/plain;charset=utf-8", s.src_mimes)
        r, w = os.pipe()
        s.send(s.sel_src, 0, "sh", "text/plain;charset=utf-8", w)   # a paste asks our source
        self.pump()
        os.close(w)
        import select
        select.select([r], [], [], 2)
        data = b""
        while True:
            c = os.read(r, 100)
            if not c:
                break
            data += c
        self.assertEqual(data, b"kept text")
        # our own offer comes back as the selection: marked as ours, not read again
        offer = 0xff000002
        s.kinds[offer] = "offer"
        s.send(s.dd, 0, "n", offer)
        s.send(offer, 0, "s", wl.KEEP_MIME)
        s.send(s.dd, 1, "o", offer)
        changed = []
        self.im.on_clipboard = lambda: changed.append(1)
        self.pump()
        self.assertTrue(self.im.clip_ours)
        self.assertFalse(changed)
        self.im.keep_clipboard(None)
        s.send(s.dd, 1, "o", 0)
        self.pump()
        self.assertEqual(len([x for x in s.log if x[0] == "set_selection"]), 2)


if __name__ == "__main__":
    unittest.main()
