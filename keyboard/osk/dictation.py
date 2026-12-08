"""Voice typing for the mic key, on the voice lane's dictation routes."""
import json
import threading
import time

LATE_TAP_S = 1.0      # a mic tap this soon after the service ended by itself is the stop tap
SILENCE_MS = 1800     # the service ends the utterance after this much silence (a tap ends it sooner)
START_BODY = {"client": "keyboard", "stream": True, "silenceMs": SILENCE_MS}

# urllib (and the ssl and libcrypto it pulls in, about 6 MB and 40 ms) loads on the first mic
# tap, not at keyboard start.


class Dictation:
    """The mic key, on the voice lane's routes (phone-seed/docs/VOICE.md):
      POST /api/dictation/start {"client":"keyboard"}   opens the mic
      POST /api/dictation/stop {}                        -> {ok, text} final text
      POST /api/dictation/stop {"cancel":true}           drops the recording
    Partials and the end arrive on /api/events as {type:"dictation", state, text, final, client}.
    The service also ends by itself after 1.1 s of silence, so the final text can come as an
    event before the owner taps stop. The event stream is open only while dictating.
    Native requests send no Origin header, which server.mjs accepts.

    With "stream": true the voice lane's streaming recognizer sends partial text as the words
    are heard (no punctuation); the final text (whisper, with punctuation and capitals) replaces
    it. Partials show in the strip and, when the field takes it, as preedit text in the field
    itself; level events drive the ring around the stop button."""

    def __init__(self, app, api, idle):
        """app: has .kb (Keyboard) and .haptic; idle(fn) runs fn on the main loop."""
        self.app = app
        self.api = api
        self.idle = idle
        self.state = "idle"
        self.session = 0
        self.committed = True
        self.stream = None
        self.ended_at = 0.0
        self.t_tap = self.t_first = self.t_stop = 0.0
        self.log = getattr(app, "log", None) or (lambda *a: None)

    def _post(self, path, body=None, timeout=3):
        import urllib.request
        import phonetoken
        req = urllib.request.Request(self.api + path, data=json.dumps(body or {}).encode(),
                                     headers={"Content-Type": "application/json", **phonetoken.headers()}, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")

    def toggle(self):
        if self.state == "idle" and time.monotonic() - self.ended_at < LATE_TAP_S:
            return
        if self.state == "idle":
            self.session += 1
            self.committed = False
            self.t_tap, self.t_first, self.t_stop = time.monotonic(), 0.0, 0.0
            self._set("listening")
            self._listen(self.session)
            self._bg(lambda: self._post("/api/dictation/start", dict(START_BODY)), self._started)
        elif self.state == "listening":
            self.t_stop = time.monotonic()
            self._set("busy")
            sid = self.session
            self._bg(lambda: self._post("/api/dictation/stop", {}, timeout=30),
                     lambda r, e: self._final(sid, (r or {}).get("text"), e))

    def cancel(self):
        if self.state != "idle":
            self.committed = True
            self._set("idle")
            self._close()
            threading.Thread(target=lambda: self._quiet(
                lambda: self._post("/api/dictation/stop", {"cancel": True})), daemon=True).start()

    @staticmethod
    def _quiet(fn):
        try:
            fn()
        except Exception:
            pass

    def _bg(self, fn, then):
        def run():
            try:
                r = fn()
                self.idle(lambda: then(r, None))
            except Exception as e:  # noqa: BLE001
                err = e
                self.idle(lambda: then(None, err))
        threading.Thread(target=run, daemon=True).start()

    def _set(self, s):
        self.state = s
        kb = self.app.kb
        kb.view.mic = s
        if s == "idle":
            kb.view.toast = None
            kb.view.dict_text = ""
            kb.view.mic_level = 0.0
            self._preedit("")
        kb.redraw()

    def _preedit(self, text):
        fn = getattr(self.app, "preedit", None)
        if fn:
            fn(self.app.kb.typist.phrase(text)[0] if text else "")

    def _started(self, r, err):
        if err is not None or not (r or {}).get("ok", True):
            self.committed = True
            self._set("idle")
            self._close()
            import urllib.error
            missing = isinstance(err, urllib.error.HTTPError) and err.code == 404
            refused = isinstance(err, urllib.error.URLError) and not isinstance(err, urllib.error.HTTPError)
            self.app.kb.toast("Voice typing is not set up" if missing or refused else
                              ((r or {}).get("error") or "Voice typing failed"))
            return
        self.app.haptic("tap")

    # ---- events ----
    def _listen(self, sid):
        def run():
            import urllib.request
            import phonetoken
            try:
                resp = urllib.request.urlopen(urllib.request.Request(self.api + "/api/events", headers=phonetoken.headers()), timeout=60)
            except Exception:  # noqa: BLE001
                return
            try:
                self.stream = resp.fp.raw._sock      # to unblock this reader from _close
            except AttributeError:
                self.stream = None
            try:
                for raw in resp:
                    if sid != self.session or self.committed:
                        break
                    line = raw.decode("utf-8", "replace").strip()
                    if not line.startswith("data:"):
                        continue
                    try:
                        ev = json.loads(line[5:])
                    except ValueError:
                        continue
                    if ev.get("type") == "dictation" and ev.get("client") == "keyboard":
                        self.idle(lambda ev=ev: self._event(sid, ev))
            except Exception:  # noqa: BLE001
                pass
            finally:
                self._quiet(resp.close)
        threading.Thread(target=run, daemon=True).start()

    def _close(self):
        # shut the socket down so the reader thread wakes up and ends (resp.close() from this
        # thread would wait for the reader's lock)
        s, self.stream = self.stream, None
        if s is not None:
            import socket
            self._quiet(lambda: s.shutdown(socket.SHUT_RDWR))

    def _event(self, sid, ev):
        if sid != self.session or self.committed:
            return
        if ev.get("final"):
            self.ended_at = time.monotonic()
            if ev.get("error"):
                self.app.kb.toast("Voice typing failed")
            self._final(sid, ev.get("text"), None)
            return
        st = ev.get("state")
        if st == "transcribing" and self.state == "listening":
            self._set("busy")
        kb = self.app.kb
        if "level" in ev and self.state == "listening":
            kb.view.mic_level = float(ev.get("level") or 0)
            kb.redraw()
        if ev.get("text"):
            if not self.t_first:
                self.t_first = time.monotonic()
            kb.view.toast = ev["text"]
            kb.view.dict_text = ev["text"]
            self._preedit(ev["text"])
            kb.redraw()

    def _final(self, sid, text, err):
        if sid != self.session or self.committed:
            return
        self.committed = True
        now = time.monotonic()
        if self.t_tap:
            first = f"{1000 * (self.t_first - self.t_tap):.0f} ms" if self.t_first else "none"
            after = f", final {1000 * (now - self.t_stop):.0f} ms after the stop tap" if self.t_stop else \
                f", final {1000 * (now - self.t_tap):.0f} ms after the mic tap (silence end)"
            self.log(f"dictation: first words {first} after the mic tap{after}")
        self._set("idle")
        self._close()
        text = (text or "").strip()
        if err is not None:
            self.app.kb.toast("Voice typing failed")
        elif text:
            self.app.kb.typist.commit_text(text, phrase=True)
            self.app.kb.sync()
