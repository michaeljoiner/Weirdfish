#!/usr/bin/env python3
# qr-helper.py: QR codes and barcodes in camera preview frames, for the Camera app's live QR chip (apps/camera/qr.js).
# One long-lived process (shell/camera.mjs starts it on the first request and stops it after a minute idle) instead
# of a zbarimg per frame, every 0.7 s while Photo mode is open (#137 item 11). Frames come from the server's own last
# preview JPEG, so the page no longer re-encodes and uploads one.
#   stdin:  4-byte big-endian length, then that many bytes of JPEG, repeated
#   stdout: one JSON line per frame: {"codes": [{"type": "QR-Code", "data": "..."}], "ms": N} or {"error": "..."}
# Types use zbarimg's names (QR-Code, EAN-13, ...), as /api/shots/codes does.
import json
import struct
import sys
import time

import gi

gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf  # noqa: E402
import zbar  # noqa: E402

NAMES = {"QRCODE": "QR-Code", "EAN13": "EAN-13", "EAN8": "EAN-8", "UPCA": "UPC-A", "UPCE": "UPC-E", "ISBN10": "ISBN-10",
         "ISBN13": "ISBN-13", "I25": "I2/5", "CODE39": "CODE-39", "CODE93": "CODE-93", "CODE128": "CODE-128",
         "DATABAR": "DataBar", "DATABAR_EXP": "DataBar-Exp", "PDF417": "PDF417", "CODABAR": "Codabar", "SQCODE": "SQ-Code"}


def gray(jpeg):
    loader = GdkPixbuf.PixbufLoader.new_with_type("jpeg")
    loader.write(jpeg)
    loader.close()
    pb = loader.get_pixbuf()
    if pb.get_has_alpha():
        pb = pb.add_alpha(False, 0, 0, 0)
    w, h, stride, n = pb.get_width(), pb.get_height(), pb.get_rowstride(), pb.get_n_channels()
    px = pb.get_pixels()
    if n == 3 and stride == w * 3:
        img = zbar.Image(w, h, "RGB3", px)
    else:   # padded rows or alpha: pack to RGB3 row by row
        rows = bytearray()
        for y in range(h):
            row = px[y * stride:y * stride + w * n]
            rows += row if n == 3 else bytes(b for i, b in enumerate(row) if i % 4 != 3)
        img = zbar.Image(w, h, "RGB3", bytes(rows))
    return img.convert("Y800")


def main():
    scanner = zbar.ImageScanner()
    scanner.parse_config("enable")
    inp, out = sys.stdin.buffer, sys.stdout
    while True:
        head = inp.read(4)
        if len(head) < 4:
            return 0
        n = struct.unpack(">I", head)[0]
        data = inp.read(n) if 0 < n <= (4 << 20) else b""
        if len(data) != n or not n:
            return 1
        t0 = time.monotonic()
        try:
            img = gray(data)
            scanner.scan(img)
            codes = [{"type": NAMES.get(str(s.type), str(s.type)), "data": s.data} for s in img][:4]
            msg = {"codes": codes, "ms": round((time.monotonic() - t0) * 1000)}
        except Exception as e:   # one bad frame must not end the helper
            msg = {"error": str(e)[:200]}
        out.write(json.dumps(msg) + "\n")
        out.flush()


if __name__ == "__main__":
    sys.exit(main())
