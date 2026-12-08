#!/usr/bin/python3
# phone-overlay is retired as a separate process. The surfaces above every app (top
# strip, banners, notification center, control center, volume/brightness/charging pills)
# are hosted by phone-shell.py, class OverlayHost, so the home screen and the overlay
# share one WebKit web process. This stub stays so old startup lines and
# `systemctl --user restart phone-overlay` keep working: it checks that the shell hosts
# the overlay, logs one line and exits 0 at once. It starts no window.
import os
import sys
import time

FLAG = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-overlay.hosted")


def hosted():
    try:
        pid = int(open(FLAG).read().strip())
        os.kill(pid, 0)
        return True
    except (OSError, ValueError):
        return False


# phone-shell may still be starting: give it a few seconds to write the flag.
for _ in range(10):
    if hosted():
        break
    time.sleep(0.5)

if hosted():
    print("phone-overlay: the overlay is hosted by phone-shell, nothing to start", file=sys.stderr)
    sys.exit(0)
print("phone-overlay: phone-shell does not host the overlay (not running, or no layer shell); "
      "start phone-shell with LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so", file=sys.stderr)
sys.exit(1)
