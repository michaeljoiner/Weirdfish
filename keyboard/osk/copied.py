"""Tell phone-server a copy was made while the keyboard was hidden (#197), so the overlay shows its Copied chip with a
short preview (Android 13's clipboard overlay). POST /api/clipboard/copied {preview, sensitive}; a password manager's
copy goes out as sensitive with no text, and the chip shows dots.

A plain socket on a short-lived thread, not urllib: urllib pulls in ssl and libcrypto (about 6 MB, see dictation.py),
and this runs on every copy. Fire and forget: the keyboard never waits for the answer."""
import json
import socket
import threading
from urllib.parse import urlsplit

import phonetoken

PREVIEW_MAX = 80


def preview_of(text):
    one = " ".join((text or "").split())
    return one[:PREVIEW_MAX]


def request_bytes(api, text, sensitive, headers):
    return post_bytes(api, "/api/clipboard/copied",
                      {"preview": "" if sensitive else preview_of(text), "sensitive": bool(sensitive)}, headers)


def post_bytes(api, path, obj, headers):
    u = urlsplit(api)
    body = json.dumps(obj).encode()
    lines = ["POST %s HTTP/1.1" % path, "Host: %s" % (u.netloc or "127.0.0.1"),
             "Content-Type: application/json", "Content-Length: %d" % len(body), "Connection: close"]
    lines += ["%s: %s" % kv for kv in headers.items()]
    return (u.hostname or "127.0.0.1", u.port or 80), ("\r\n".join(lines) + "\r\n\r\n").encode() + body


def _send(addr, data):
    try:
        with socket.create_connection(addr, timeout=2) as s:
            s.sendall(data)
            s.recv(64)              # the status line; the reply itself is not needed
    except OSError:
        pass


def post(api, path, obj):
    """Fire and forget POST of a JSON body (the settings panel's Vibration switch uses it too)."""
    addr, data = post_bytes(api, path, obj, phonetoken.headers())
    threading.Thread(target=_send, args=(addr, data), daemon=True).start()


def notify(api, text, sensitive=False):
    addr, data = request_bytes(api, text, sensitive, phonetoken.headers())
    threading.Thread(target=_send, args=(addr, data), daemon=True).start()
