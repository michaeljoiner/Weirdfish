#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Decode the colour tuning in Qualcomm Chromatix "tuned" files (com.qti.tuned.*.bin).

Standard library only. Run with python3 -I. Our own code, written from the file layout
(see README.md, "File format"); no vendor code or headers were used.

    python3 -I decode_tuned.py dump FILE.bin            # summary of what we use
    python3 -I decode_tuned.py json FILE.bin OUT.json   # everything we use, as JSON
    python3 -I decode_tuned.py tree FILE.bin SECTION    # raw trigger tree of one section

Container (same as the sensormodule files, "Parameter Parser V3.4.0"):
  0x0ac u32 symbol table offset, 0x0b0 its size, 0x0b8 data blob offset, 0x0bc size.
  Symbols are 56 bytes: u32 index, char name[32], i32 flags, i32 0, i32 parent,
  u32 offset in blob, u32 size. Top-level sections (one per ISP module, e.g.
  "cc13_bps_v2") have flags != 0; the first copy of a section (lowest index) is the
  default, later copies with other parents are per-usecase overrides.
  Pointer members are stored inline as (u32 count, u32 symbol index). FLOAT is f32 here
  (the sensormodule files use f64).

Tuning modules are trigger trees. A section header holds the control variable types,
one per tree level, and a (count, sym) pair to "mod_<module>_trigger_data". Each tree
node is an array of 24-byte entries: f32 start, f32 end, (count, sym), (count, sym); one
of the two pairs (count > 0) points either at the next level ("trigger") or, at the
last level, at the data ("region"). Control variable types seen:
  0 lux index, 1 real gain, 2 unknown (first entry 1..1.2 kept), 5 DRC gain,
  6 colour temperature (K), 8 unknown (single entry), 100 HDR mode (0 = off),
  1000 and 1004 unknown (IPE gamma; first entry kept).
"""
import json
import struct
import sys

T_LUX, T_GAIN, T_CCT = 0, 1, 6


class Tuned:
    def __init__(self, path):
        self.d = open(path, "rb").read()
        if not self.d.startswith(b"QTI Chromatix Header"):
            raise ValueError("not a Chromatix file: %s" % path)
        self.name = self.d[0x58:0x98].split(b"\0")[0].decode()
        tab, tabsz, self.base = self.u32(0xac), self.u32(0xb0), self.u32(0xb8)
        self.syms = {}
        for off in range(tab, tab + tabsz - 55, 56):
            idx = self.u32(off)
            name = self.d[off + 4:off + 36].split(b"\0")[0].decode("latin1")
            flags, _z, parent, doff, size = struct.unpack_from("<iiiII", self.d, off + 36)
            self.syms[idx] = (name, flags, parent, doff, size)

    def u32(self, off):
        return struct.unpack_from("<I", self.d, off)[0]

    def raw(self, idx):
        _, _, _, o, s = self.syms[idx]
        return self.d[self.base + o:self.base + o + s]

    def words(self, idx):
        b = self.raw(idx)
        return struct.unpack("<%dI" % (len(b) // 4), b[:len(b) // 4 * 4])

    def floats(self, idx):
        b = self.raw(idx)
        return list(struct.unpack("<%df" % (len(b) // 4), b[:len(b) // 4 * 4]))

    def section(self, name):
        """Default (first) copy of a top-level section."""
        for i in sorted(self.syms):
            n, flags = self.syms[i][:2]
            if n == name and flags != 0:
                return i
        raise KeyError(name)

    def first_leaf(self, name):
        for i in sorted(self.syms):
            if self.syms[i][0] == name and self.syms[i][1] == 0:
                return i
        raise KeyError(name)

    def _pairs(self, idx):
        w = self.words(idx)
        out = []
        for k in range(len(w) - 1):
            cnt, s = w[k], w[k + 1]
            if 0 < cnt < 4096 and s in self.syms and s > idx and self.syms[s][1] == 0:
                out.append((k, cnt, s))
        return out

    def tree(self, section):
        """Return (control types, [(path, region floats)]) for a module section.
        path is a list of (type, start, end) from the root to the leaf."""
        sec = self.section(section)
        types, root = None, None
        for _k, cnt, s in self._pairs(sec):
            n = self.syms[s][0]
            if n == "control_var_type":
                types = list(self.words(s))[:cnt]
            elif n.startswith("mod_") and n.endswith("_trigger_data"):
                root = s
        if root is None:
            raise ValueError("no trigger tree in " + section)
        leaves = []

        def walk(node, level, path):
            b = self.raw(node)
            for e in range(len(b) // 24):
                st, en, c1, s1, c2, s2 = struct.unpack_from("<ffIIII", b, e * 24)
                child = s1 if c1 > 0 else s2 if c2 > 0 else None
                if child is None:
                    continue
                t = types[level] if types and level < len(types) else None
                p = path + [(t, round(st, 4), round(en, 4))]
                if self.syms[child][0] == "region":
                    leaves.append((p, self.floats(child)))
                else:
                    walk(child, level + 1, p)

        walk(root, 0, [])
        return types, leaves


def pick(leaves, lux=None, gain=None):
    """Keep leaves whose path matches: every level other than lux/gain/CCT takes its
    first entry; lux and gain levels take the entry containing (or nearest) the target."""
    def first_keys(level):
        seen = []
        for p, _ in leaves:
            if len(p) > level and p[level][1:] not in seen:
                seen.append(p[level][1:])
        return seen

    def nearest(cands, v):
        for st, en in cands:
            if st <= v <= en:
                return (st, en)
        return min(cands, key=lambda r: min(abs(r[0] - v), abs(r[1] - v)))

    sel = leaves
    depth = max(len(p) for p, _ in leaves)
    for level in range(depth):
        cand = []
        for p, _ in sel:
            if p[level][1:] not in cand:
                cand.append(p[level][1:])
        t = sel[0][0][level][0]
        if t == T_CCT:
            continue
        if t == T_LUX and lux is not None:
            want = nearest(cand, lux)
        elif t == T_GAIN and gain is not None:
            want = nearest(cand, gain)
        else:
            want = cand[0]
        sel = [(p, r) for p, r in sel if p[level][1:] == want]
    return sel


def ref_points(t):
    """AWB reference gray points: refPtV1 = 6 header words, 10 (R/G, B/G) pairs."""
    f = t.floats(t.section("refPtV1"))
    pairs = [(round(f[6 + 2 * i], 6), round(f[7 + 2 * i], 6)) for i in range(10)]
    return pairs


def first_used(t, names, n):
    """Tree of the first section in names whose leaves are not all identity
    (CCM) or all ones (LSC). Preview runs on the IFE, snapshots on the BPS; the
    front camera keeps its CCM in the IPE copy instead."""
    for name in names:
        try:
            types, leaves = t.tree(name)
        except KeyError:
            continue
        for _p, r in leaves:
            if n == 9 and [round(x, 4) for x in r[:9]] != [1, 0, 0, 0, 1, 0, 0, 0, 1]:
                return name, types, leaves
            if n != 9 and any(abs(x - 1) > 1e-3 for x in r[:n]):
                return name, types, leaves
    return None, None, []


def decode(path, lux=250, bright_lux=100):
    t = Tuned(path)
    out = {"module": t.name}
    # CCM: cc13 region = c[9] row-major (rows = output R, G, B) + k[3] offsets.
    name, types, leaves = first_used(t, ("cc13_ife_v2", "cc13_bps_v2", "cc13_ipe_v2"), 9)
    out["ccm_section"], out["ccm_control_types"] = name, types
    for key, lx in (("ccm", lux), ("ccm_bright", bright_lux)):
        out[key] = [{"cct": [p[-1][1], p[-1][2]], "lux": p[-2][1:],
                     "m": [round(x, 5) for x in r[:9]], "k": r[9:12]}
                    for p, r in pick(leaves, lux=lx)]
    # Black level per channel at 10 bits (demuxblklevel14), by real gain.
    _types, leaves = t.tree("demuxblklevel14_bps_v2")
    bl = []
    gains = sorted({p[-2][1:] for p, _ in leaves if p[-2][0] == T_GAIN})
    for g in gains:
        sel = pick(leaves, gain=g[0])
        bl.append({"gain": g, "level": [round(x, 2) for x in sel[0][1][:4]]})
    out["black_level_10bit"] = bl
    # Lens shading: lsc41 region = 4 x (17 x 13) gains, R Gr Gb B, then a few words.
    name, types, leaves = first_used(t, ("lsc41_ife_v2", "lsc41_bps_v2"), 884)
    out["lsc_section"], out["lsc_control_types"] = name, types
    for key, lx in (("lsc", lux), ("lsc_bright", bright_lux)):
        tabs = []
        for p, r in pick(leaves, lux=lx):
            tabs.append({"cct": [p[-1][1], p[-1][2]], "lux": p[-2][1:],
                         "grid": [17, 13],
                         "r": [round(x, 4) for x in r[0:221]],
                         "gr": [round(x, 4) for x in r[221:442]],
                         "gb": [round(x, 4) for x in r[442:663]],
                         "b": [round(x, 4) for x in r[663:884]]})
        out[key] = tabs
    # Gamma: gamma15 region = 3 x 257 entries, 10-bit output. IPE copy is the display one.
    _types, leaves = t.tree("gamma15_ipe_v2")
    g = pick(leaves, lux=lux)
    r = g[0][1]
    out["gamma"] = {"lux": g[0][0][-2][1:] if len(g[0][0]) > 1 else None,
                    "entries": 257, "max": 1023,
                    "ch0": [round(x, 1) for x in r[0:257]]}
    out["awb_ref_points"] = ref_points(t)
    return out


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    cmd, path = argv[1], argv[2]
    if cmd == "tree":
        t = Tuned(path)
        types, leaves = t.tree(argv[3])
        print("control types", types)
        for p, r in leaves:
            print(p, len(r), [round(x, 4) for x in r[:12]])
        return 0
    out = decode(path)
    if cmd == "json":
        with open(argv[3], "w") as f:
            json.dump(out, f, indent=1)
        return 0
    print(out["module"], "ccm from", out["ccm_section"], "lsc from", out["lsc_section"])
    print(" black level (10 bit):", [(b["gain"], b["level"]) for b in out["black_level_10bit"]])
    for c in out["ccm"]:
        print(" ccm lux %s cct %s:" % (c["lux"], c["cct"]), c["m"])
    for c in out["ccm_bright"]:
        print(" ccm bright lux %s cct %s:" % (c["lux"], c["cct"]), c["m"])
    for l in out["lsc"]:
        print(" lsc lux %s cct %s: R corner %.2f centre %.2f, B corner %.2f" % (
            l["lux"], l["cct"], l["r"][0], l["r"][6 * 17 + 8], l["b"][0]))
    print(" gamma lux %s:" % (out["gamma"]["lux"],), out["gamma"]["ch0"][::32])
    print(" awb ref points (R/G, B/G):", out["awb_ref_points"])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
