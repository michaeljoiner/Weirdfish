#!/usr/bin/env python3
"""camwatch: say when a camera device is opened or closed (ui lane, board #54; shell/privacy.mjs runs it).

inotify IN_OPEN / IN_CLOSE on /dev/video* and /dev/media* (the camera's V4L2 and media controller nodes). Prints one
line "change" on stdout 150 ms after the last event of a burst, so privacy.mjs looks at who holds the devices only when
that can have changed. Blocks in read() between events: no polling, no timer at rest. Exits when stdout closes."""
import ctypes
import glob
import os
import select
import sys
import time

IN_OPEN, IN_CLOSE_WRITE, IN_CLOSE_NOWRITE = 0x20, 0x08, 0x10
libc = ctypes.CDLL("libc.so.6", use_errno=True)


def main():
    ifd = libc.inotify_init1(os.O_CLOEXEC)
    if ifd < 0:
        sys.exit("camwatch: inotify_init1 failed")
    n = 0
    for path in sorted(glob.glob("/dev/video*") + glob.glob("/dev/media*")):
        if libc.inotify_add_watch(ifd, path.encode(), IN_OPEN | IN_CLOSE_WRITE | IN_CLOSE_NOWRITE) >= 0:
            n += 1
    print("camwatch: watching %d nodes" % n, file=sys.stderr, flush=True)
    if not n:
        sys.exit(0)
    pending = 0.0
    while True:
        timeout = None if not pending else max(0.0, pending - time.monotonic())
        r, _, _ = select.select([ifd], [], [], timeout)
        if r:
            os.read(ifd, 65536)            # the events themselves do not matter, only that something changed
            pending = time.monotonic() + 0.15
            continue
        pending = 0.0
        try:
            sys.stdout.write("change\n")
            sys.stdout.flush()
        except BrokenPipeError:
            return


if __name__ == "__main__":
    main()
