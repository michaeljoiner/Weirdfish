#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""rpayload.py URL|ZIP [--list] [--part NAME ... --outdir DIR] [--resolve HOST:IP]
Reads an Android A/B OTA zip's payload.bin over HTTP range requests (or from a local file) and extracts single
partitions without downloading the whole package. Read only. Full OTAs only (REPLACE / REPLACE_XZ / REPLACE_BZ /
ZSTD / ZERO / DISCARD); a delta op stops it.
Used for the #226 audit of other 10T models (phone-seed/docs/MODEM.md "Other 10T models"). The partitions it writes
are OnePlus and Qualcomm files: keep them out of git and never publish them."""
import sys, struct, lzma, bz2, subprocess, hashlib, os, argparse

ap = argparse.ArgumentParser()
ap.add_argument("src"); ap.add_argument("--list", action="store_true")
ap.add_argument("--part", action="append", default=[]); ap.add_argument("--outdir", default=".")
ap.add_argument("--resolve", default="")
a = ap.parse_args()

class Src:
    def __init__(self, s):
        self.url = s if s.startswith("http") else None
        if self.url:
            self.size = self._len()
        else:
            self.f = open(s, "rb"); self.size = os.path.getsize(s)
    def _base(self):
        c = ["curl", "-sfL", "--retry", "5", "--retry-all-errors"]
        if a.resolve: c += ["--resolve", a.resolve]
        return c
    def _len(self):
        out = subprocess.run(self._base() + ["-I", self.url], capture_output=True, text=True).stdout.lower()
        for l in out.splitlines():
            if l.startswith("content-length:"): n = int(l.split(":")[1])
        return n
    def read(self, off, n):
        if n <= 0: return b""
        if not self.url:
            self.f.seek(off); return self.f.read(n)
        r = subprocess.run(self._base() + ["-r", f"{off}-{off + n - 1}", self.url], capture_output=True).stdout
        if len(r) != n: raise IOError(f"short read {len(r)} != {n} at {off}")
        return r

def pb(buf):
    """minimal protobuf: yields (field, wiretype, value)"""
    i = 0
    def varint():
        nonlocal i
        v = s = 0
        while True:
            b = buf[i]; i += 1; v |= (b & 0x7f) << s; s += 7
            if b < 0x80: return v
    while i < len(buf):
        k = varint(); f, w = k >> 3, k & 7
        if w == 0: yield f, w, varint()
        elif w == 2:
            n = varint(); yield f, w, buf[i:i + n]; i += n
        elif w == 1: yield f, w, buf[i:i + 8]; i += 8
        elif w == 5: yield f, w, buf[i:i + 4]; i += 4
        else: raise ValueError(w)

S = Src(a.src)
# zip: end of central directory (maybe zip64)
tail = S.read(S.size - 65558, 65558) if S.size > 65558 else S.read(0, S.size)
e = tail.rfind(b"PK\x05\x06")
cd_size, cd_off = struct.unpack("<II", tail[e + 12:e + 20])
if cd_off == 0xffffffff:
    l = tail.rfind(b"PK\x06\x07"); z64 = struct.unpack("<Q", tail[l + 8:l + 16])[0]
    r = S.read(z64, 56); cd_size, cd_off = struct.unpack("<QQ", r[40:56])
cd = S.read(cd_off, cd_size); p = 0; ent = {}
while cd[p:p + 4] == b"PK\x01\x02":
    meth, = struct.unpack("<H", cd[p + 10:p + 12]); csz, usz = struct.unpack("<II", cd[p + 20:p + 28])
    nl, el, cl = struct.unpack("<HHH", cd[p + 28:p + 34]); lho, = struct.unpack("<I", cd[p + 42:p + 46])
    name = cd[p + 46:p + 46 + nl].decode(); ex = cd[p + 46 + nl:p + 46 + nl + el]
    q = 0
    while q < len(ex):
        hid, hl = struct.unpack("<HH", ex[q:q + 4]); d = ex[q + 4:q + 4 + hl]
        if hid == 1:
            vals = list(struct.unpack("<%dQ" % (hl // 8), d)); it = iter(vals)
            if usz == 0xffffffff: usz = next(it)
            if csz == 0xffffffff: csz = next(it)
            if lho == 0xffffffff: lho = next(it)
        q += 4 + hl
    ent[name] = (meth, csz, usz, lho); p += 46 + nl + el + cl
meth, csz, usz, lho = ent["payload.bin"]
assert meth == 0, "payload.bin is compressed in the zip"
lh = S.read(lho, 30); nl, el = struct.unpack("<HH", lh[26:30]); base = lho + 30 + nl + el
h = S.read(base, 24); assert h[:4] == b"CrAU", h[:4]
ver, msz = struct.unpack(">QQ", h[4:20]); sigsz = struct.unpack(">I", h[20:24])[0] if ver >= 2 else 0
hdr = 24 if ver >= 2 else 20
man = S.read(base + hdr, msz); data0 = base + hdr + msz + sigsz
bs = 4096; parts = []
for f, w, v in pb(man):
    if f == 3: bs = v
    if f == 13:
        name = None; ops = []; size = None; phash = None
        for f2, w2, v2 in pb(v):
            if f2 == 1: name = v2.decode()
            elif f2 == 7:
                for f3, w3, v3 in pb(v2):
                    if f3 == 1: size = v3
                    if f3 == 2: phash = v3.hex()
            elif f2 == 8:
                op = {"type": 0, "off": 0, "len": 0, "dst": []}
                for f3, w3, v3 in pb(v2):
                    if f3 == 1: op["type"] = v3
                    elif f3 == 2: op["off"] = v3
                    elif f3 == 3: op["len"] = v3
                    elif f3 == 6:
                        ext = dict((g, x) for g, _, x in pb(v3)); op["dst"].append((ext.get(1, 0), ext.get(2, 0)))
                ops.append(op)
        parts.append((name, size, phash, ops))
if a.list:
    for n, sz, hh, ops in parts:
        print(f"{n}\t{sz}\t{sum(o['len'] for o in ops)}\t{sorted(set(o['type'] for o in ops))}")
for want in a.part:
    n, sz, hh, ops = next(x for x in parts if x[0] == want)
    out = os.path.join(a.outdir, want + ".img")
    with open(out, "wb") as o:
        o.truncate(sz)
        # merge adjacent op data into big range reads
        i = 0
        while i < len(ops):
            j = i; start = ops[i]["off"]; end = start + ops[i]["len"]
            while j + 1 < len(ops) and ops[j + 1]["off"] == end and end - start < 64 << 20:
                j += 1; end += ops[j]["len"]
            blob = S.read(data0 + start, end - start)
            for op in ops[i:j + 1]:
                d = blob[op["off"] - start:op["off"] - start + op["len"]]; t = op["type"]
                if t == 0: raw = d
                elif t == 8: raw = lzma.decompress(d)
                elif t == 1: raw = bz2.decompress(d)
                elif t == 14: raw = subprocess.run(["zstd", "-dc"], input=d, capture_output=True, check=True).stdout
                elif t in (6, 7): raw = None
                else: raise SystemExit(f"{want}: op type {t} is a delta op; need a full OTA")
                pos = 0
                for sb, nb in op["dst"]:
                    o.seek(sb * bs)
                    if raw is None: o.write(b"\0" * nb * bs)
                    else: o.write(raw[pos:pos + nb * bs]); pos += nb * bs
            i = j + 1
    hq = hashlib.sha256()
    with open(out, "rb") as fh:
        for ch in iter(lambda: fh.read(1 << 24), b""): hq.update(ch)
    hv = hq.hexdigest()
    print(f"{want}: {sz} bytes -> {out} sha256 {'OK' if hv == hh else 'MISMATCH ' + hv}")
