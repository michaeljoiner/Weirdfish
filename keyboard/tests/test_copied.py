"""#197: the Copied notice the keyboard sends phone-server when a copy is made with the keyboard hidden."""
import json
import os
import socket
import sys
import threading
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk")]

import copied  # noqa: E402


def parse(data):
    head, body = data.split(b"\r\n\r\n", 1)
    lines = head.decode().split("\r\n")
    hdr = dict(line.split(": ", 1) for line in lines[1:])
    return lines[0], hdr, json.loads(body)


class TestCopied(unittest.TestCase):
    def test_preview_is_one_line_and_short(self):
        self.assertEqual(copied.preview_of("  a\n\tb  c "), "a b c")
        self.assertEqual(len(copied.preview_of("x" * 500)), copied.PREVIEW_MAX)

    def test_request_carries_token_and_preview(self):
        addr, data = copied.request_bytes("http://127.0.0.1:7777", "hello\nthere", False, {"X-Phone-Token": "t0k"})
        self.assertEqual(addr, ("127.0.0.1", 7777))
        line, hdr, body = parse(data)
        self.assertEqual(line, "POST /api/clipboard/copied HTTP/1.1")
        self.assertEqual(hdr["X-Phone-Token"], "t0k")
        self.assertEqual(int(hdr["Content-Length"]), len(json.dumps(body).encode()))
        self.assertEqual(body, {"preview": "hello there", "sensitive": False})

    def test_sensitive_sends_no_text(self):
        _, data = copied.request_bytes("http://127.0.0.1:7777", "hunter2", True, {})
        self.assertNotIn(b"hunter2", data)
        self.assertEqual(parse(data)[2], {"preview": "", "sensitive": True})

    def test_notify_reaches_a_server_and_never_raises(self):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        got = []

        def serve():
            c, _ = srv.accept()
            buf = b""
            while b"\r\n\r\n" not in buf or len(buf.split(b"\r\n\r\n", 1)[1]) < 10:
                buf += c.recv(4096)
            got.append(buf)
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
            c.close()
        t = threading.Thread(target=serve)
        t.start()
        copied.notify("http://127.0.0.1:%d" % srv.getsockname()[1], "abc")
        t.join(3)
        srv.close()
        self.assertEqual(parse(got[0])[2]["preview"], "abc")
        copied.notify("http://127.0.0.1:1", "nobody listens")   # refused: no exception


if __name__ == "__main__":
    unittest.main()
