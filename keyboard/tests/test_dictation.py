"""Mic key against a fake phone server with the voice lane's routes and event stream."""
import json
import os
import queue
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]
from dictation import Dictation  # noqa: E402
from test_keyboard import setup  # noqa: E402


# The fake server asks for the per-boot token like phone-server does since 2026-11-03 (401 without it; board #90:
# the keyboard's mic key was refused on the phone until it sent one). The token file lives in a temporary runtime dir.
import tempfile  # noqa: E402
_RUN = tempfile.mkdtemp(prefix="osk-run-")
TOKEN = "test-token-0123"
with open(os.path.join(_RUN, "phone-api-token"), "w") as _f:
    _f.write(TOKEN + "\n")
os.environ["XDG_RUNTIME_DIR"] = _RUN


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, auto_final=False):
        super().__init__(("127.0.0.1", 0), Handler)
        self.events = queue.Queue()
        self.posts = []
        self.auto_final = auto_final


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _authed(self):
        if self.headers.get("X-Phone-Token") == TOKEN:
            return True
        self.send_error(401)
        return False

    def do_GET(self):
        if not self._authed():
            return
        if self.path != "/api/events":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b": hello\n\n")
        self.wfile.flush()
        while True:
            ev = self.server.events.get()
            if ev is None:
                return
            try:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                self.wfile.flush()
            except OSError:
                return

    def do_POST(self):
        if not self._authed():
            return
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        self.server.posts.append((self.path, body, self.headers.get("Origin")))
        if self.path == "/api/dictation/start":
            out = {"ok": True}
            ev = self.server.events
            def later():
                time.sleep(0.15)
                ev.put({"type": "dictation", "state": "listening", "text": "hello", "final": False, "client": "keyboard"})
                ev.put({"type": "dictation", "state": "listening", "text": "other app", "final": False, "client": "shell"})
                if self.server.auto_final:
                    time.sleep(0.5)
                    ev.put({"type": "dictation", "state": "idle", "text": "hello there", "final": True, "client": "keyboard"})
            threading.Thread(target=later, daemon=True).start()
        elif self.path == "/api/dictation/stop":
            out = {"ok": True, "text": "" if body.get("cancel") else "hello there"}
        else:
            self.send_error(404)
            return
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class App:
    def __init__(self):
        self.f, self.s, self.kb, _ = setup()
        self.haptic = lambda n: None
        self.q = queue.Queue()

    def pump(self, secs):
        end = time.time() + secs
        while time.time() < end:
            try:
                self.q.get(timeout=0.02)()
            except queue.Empty:
                pass


class DictationTest(unittest.TestCase):
    def run_case(self, auto_final, tap_stop):
        srv = Server(auto_final)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        app = App()
        d = Dictation(app, f"http://127.0.0.1:{srv.server_address[1]}", app.q.put)
        d.toggle()
        app.pump(0.2)
        self.assertEqual(app.kb.view.mic, "listening")
        app.pump(0.2)
        self.assertEqual(app.kb.view.toast, "hello")        # partial from our client only
        if tap_stop and auto_final:
            app.pump(0.6)       # the silence end arrives first, then the late tap
        if tap_stop:
            d.toggle()
        app.pump(0.8)
        srv.events.put(None)
        srv.shutdown()
        return app, srv

    def test_stop_by_tap(self):
        app, srv = self.run_case(False, True)
        self.assertEqual(app.f.text, "Hello there")   # field start: capital
        self.assertEqual(app.kb.view.mic, "idle")
        self.assertEqual(srv.posts[0][:2], ("/api/dictation/start", {"client": "keyboard", "stream": True, "silenceMs": 1800}))
        self.assertIsNone(srv.posts[0][2])                   # no Origin header

    def test_service_ends_on_silence(self):
        app, srv = self.run_case(True, False)
        self.assertEqual(app.f.text, "Hello there")   # field start: capital
        self.assertEqual(app.kb.view.mic, "idle")

    def test_final_event_then_late_tap_commits_once(self):
        app, srv = self.run_case(True, True)
        self.assertEqual(app.f.text, "Hello there")   # field start: capital

    def test_not_set_up(self):
        app = App()
        d = Dictation(app, "http://127.0.0.1:9", app.q.put)
        d.toggle()
        app.pump(0.5)
        self.assertEqual(app.kb.view.mic, "idle")
        self.assertEqual(app.kb.view.toast, "Voice typing is not set up")


class TokenTest(unittest.TestCase):
    def test_header_from_the_runtime_file(self):
        import phonetoken
        self.assertEqual(phonetoken.headers(), {"X-Phone-Token": TOKEN})
        old = os.environ["XDG_RUNTIME_DIR"]
        os.environ["XDG_RUNTIME_DIR"] = tempfile.mkdtemp(prefix="osk-empty-")
        try:
            self.assertEqual(phonetoken.headers(), {})      # no file: the request goes bare and the server says 401
        finally:
            os.environ["XDG_RUNTIME_DIR"] = old


if __name__ == "__main__":
    unittest.main()
