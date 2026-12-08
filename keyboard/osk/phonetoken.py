"""phone-server's per-boot API token as a request header (phone-seed docs/API.md "Token").

Every /api/* request needs X-Phone-Token since 2026-11-03 (401 otherwise): the keyboard's dictation and translate
calls were refused from then until board #90 (2026-11-07). The file is read at each call, as the docs ask (a reboot
makes a new token); without it the request goes out bare and the server answers 401, which the callers report."""
import os


def headers():
    path = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-token")
    try:
        with open(path) as f:
            tok = f.read().strip()
    except OSError:
        return {}
    return {"X-Phone-Token": tok} if tok else {}
