#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Offline parser for Qualcomm AudioReach acdb_cal.acdb files: dumps the graphs behind a set
of graph key values (default: the voice call keys) with subgraphs, containers, modules,
instance ids, links, tags, calibration and the VCPM calibration table.

Usage:
  python3 -I parse_acdb.py ACDB [--keys 0xA1000010,0xB1000007,0xB3000001]
                                [--txt OUT.txt] [--json OUT.json] [--blobs DIR] [--list]

  --list   only list every graph key vector in the file
  --blobs  write each calibration payload of the selected subgraphs as a .bin file (this is
           vendor tuning data: keep it under port/private/, never next to this script)

Names come from ids.json beside this script (gen_ids.py, public AudioReach headers) and from
the file's own AMDB registration chunk (MODM: module id -> library name).

File layout (little endian, checked against audioreach-graphservices acdb/src, BSD-3):
  'ACDB' u32 0 u32 size, then chunks: 4-char tag, u32 size, data.
  GKVT  n tables; table: num_keys, num_entries, entries (key ids[num_keys], offset in GKVL)
  GKVL  at offset: num_keys, num_entries, entries (values[num_keys], POOL offset of the
        subgraph list, POOL offset of the subgraph property data)
  POOL  subgraph list: size, n, n x (sg id, num_dst, dst sg ids)
        subgraph property data: size, n, n x (sg id, size, driver props, SPF props)
          driver props: size, sg id, n, n x (prop id, size, data)
          SPF props:    size, repeated (iid=1 APM, param id, size, payload, pad to 8)
        blobs: u32 size, bytes (calibration payloads, connection payloads, ...)
  SGIT  n; sg id, num_proc, size, per proc: proc domain, n, n x (module id, instance id)
  SCLU  n, n x (src sg, dst sg, SCDE offset, SCDO offset); SCDE: n, n x (iid, pid);
        SCDO: n, n x POOL offset
  CSLU  n; sg id, n, n x (CAKT offset, CDLU offset); CAKT: n, key ids;
        CDLU: num_keys, n, n x (values[num_keys], CDDE offset, CDDO offset, POOL offset 2)
        CDDE: n, n x (iid, pid); CDDO: n, n x POOL offset
  TMLU  n, n x (sg id, tag id, TMDE offset); TMDE: n, n x (module id, instance id)
  MTKT  n, n x (sg id, tag id, MTLU offset); MTLU: num_keys, n, n x (values, MTDE offset,
        MTDO offset); MTDE/MTDO like CDDE/CDDO; MTKL: n, n x (tag id, POOL offset of key list)
  VCCD  iid (4 = VCPM), pid (VCPM_PARAM_ID_CAL_TABLE), n subgraphs; per subgraph: sg id,
        table size, major, minor, VCMK offset, n ckv tables; per ckv table: size, VCKT offset,
        dot size, n objects; per object: VCLU offset, VCDE offset, n, n x POOL offset
  VCMK  n, n x (key id, is_dynamic); VCKT: n, key ids; VCLU: num_keys, 1, values;
        VCDE: n, n x (iid, pid)
  MODM  AMDB registration: module id + library file name + CAPI tag strings
"""
import argparse
import hashlib
import json
import os
import re
import struct
import sys

VOICE_KEYS = (0xA1000010, 0xB1000007, 0xB3000001)
APM = {
    0x08001000: "container", 0x08001001: "subgraph", 0x08001002: "modules",
    0x08001003: "module_props", 0x08001004: "data_links", 0x08001005: "ctrl_links",
    0x08001061: "ctrl_links", 0x08001162: "voice_config",
}
# ids with two public names: the one that fits how the ACDB uses it
OVERRIDE = {
    0x08001011: "APM_CONTAINER_PROP_ID_CAPABILITY_LIST",
    0x08001015: "APM_MODULE_PROP_ID_PORT_INFO",
    0x08001006: "PARAM_ID_GAIN",
    0xC0000004: "DEVICE_HW_ENDPOINT_RX",
}


class Acdb:
    def __init__(self, path, ids):
        self.d = open(path, "rb").read()
        if self.d[:4] != b"ACDB":
            sys.exit("not an ACDB file: " + path)
        self.ids = dict(ids)
        self.ids.update(("%08X" % k, v) for k, v in OVERRIDE.items())
        self.ch = {}
        off = 12
        while off + 8 <= len(self.d):
            tag = self.d[off:off + 4]
            if not all(32 <= c < 127 for c in tag):
                break
            size = self.u(off + 4)
            self.ch[tag.decode()] = (off + 8, size)
            off += 8 + size
        self.P = self.ch["POOL"][0]
        self._modm()

    def u(self, o):
        return struct.unpack_from("<I", self.d, o)[0]

    def us(self, o, n):
        return list(struct.unpack_from("<%dI" % n, self.d, o))

    def blob(self, pool_off):
        o = self.P + pool_off
        n = self.u(o)
        return self.d[o + 4:o + 4 + n]

    def name(self, v):
        return self.ids.get("%08X" % v, "")

    def nm(self, v):
        n = self.name(v)
        return "0x%08X %s" % (v, n) if n else "0x%08X" % v

    # -- AMDB registration: module id -> library name ----------------------------------
    def _modm(self):
        self.libs = {}
        if "MODM" not in self.ch:
            return
        o, size = self.ch["MODM"]
        raw = self.d[o:o + size]
        for m in re.finditer(rb"[A-Za-z0-9_.\-]{6,}\.so(\.[0-9]+)?", raw):
            s = m.start()
            # entry: ..., u32 module id, u16 file name len, u16 tag len, u32 0, file name, tag
            flen, tlen = struct.unpack_from("<HH", raw, s - 8)
            if flen != m.end() - s:
                continue
            mid = struct.unpack_from("<I", raw, s - 12)[0]
            tag = raw[m.end():m.end() + tlen].decode("ascii", "replace")
            self.libs[mid] = (m.group(0).decode(), tag)
            self.ids.setdefault("%08X" % mid, "[amdb] " + tag)

    # -- graph key vectors ------------------------------------------------------------
    def graphs(self):
        out = []
        o = self.ch["GKVT"][0]
        nt = self.u(o)
        o += 4
        for _ in range(nt):
            nk, ne = self.us(o, 2)
            o += 8
            for _ in range(ne):
                keys = self.us(o, nk)
                q = self.ch["GKVL"][0] + self.u(o + 4 * nk)
                o += 4 * nk + 4
                nk2, ne2 = self.us(q, 2)
                assert nk2 == nk
                q += 8
                for _ in range(ne2):
                    vals = self.us(q, nk)
                    sl, sd = self.us(q + 4 * nk, 2)
                    q += 4 * nk + 8
                    out.append({"keys": keys, "values": vals, "sg_list_off": sl, "sg_data_off": sd})
        return out

    def sg_list(self, off):
        o = self.P + off
        size, n = self.us(o, 2)
        o += 8
        out = []
        for _ in range(n):
            sg, nd = self.us(o, 2)
            out.append((sg, self.us(o + 8, nd)))
            o += 8 + 4 * nd
        return out

    def sg_data(self, off):
        """-> {sg: {"driver": [(prop, bytes)], "spf": [(iid, pid, bytes)]}}"""
        o = self.P + off
        size, n = self.us(o, 2)
        o += 8
        out = {}
        for _ in range(n):
            sg, sgsize = self.us(o, 2)
            end = o + 8 + sgsize
            q = o + 8
            dsize = self.u(q)
            q += 4
            drv = []
            if dsize:
                _sg, np_ = self.us(q, 2)
                r = q + 8
                for _ in range(np_):
                    pid, psz = self.us(r, 2)
                    drv.append((pid, self.d[r + 8:r + 8 + psz]))
                    r += 8 + psz
            q += dsize
            ssize = self.u(q)
            q += 4
            send = q + ssize
            spf = []
            while q + 12 <= send:
                iid, pid, psz = self.us(q, 3)
                spf.append((iid, pid, self.d[q + 12:q + 12 + psz]))
                q += 12 + psz + (-psz % 8)
            out[sg] = {"driver": drv, "spf": spf}
            o = end
        return out

    def sgit(self):
        out = {}
        o, size = self.ch["SGIT"]
        n = self.u(o)
        o += 4
        for _ in range(n):
            sg, nproc, sz = self.us(o, 3)
            q, end = o + 12, o + 12 + sz
            mods = []
            while q < end:
                proc, nm = self.us(q, 2)
                for k in range(nm):
                    mid, iid = self.us(q + 8 + 8 * k, 2)
                    mods.append((mid, iid, proc))
                q += 8 + 8 * nm
            out[sg] = mods
            o = end
        return out

    def _pairs(self, chunk, off):
        o = self.ch[chunk][0] + off
        n = self.u(o)
        return [tuple(self.us(o + 4 + 8 * k, 2)) for k in range(n)]

    def _offs(self, chunk, off):
        o = self.ch[chunk][0] + off
        n = self.u(o)
        return self.us(o + 4, n)

    def sg_conns(self):
        out = {}
        o, size = self.ch["SCLU"]
        n = self.u(o)
        for k in range(n):
            src, dst, de, do = self.us(o + 4 + 16 * k, 4)
            pairs = self._pairs("SCDE", de)
            offs = self._offs("SCDO", do)
            out[(src, dst)] = [(iid, pid, self.blob(po)) for (iid, pid), po in zip(pairs, offs)]
        return out

    def tags(self):
        out = {}
        o, size = self.ch["TMLU"]
        n = self.u(o)
        for k in range(n):
            sg, tag, de = self.us(o + 4 + 12 * k, 3)
            out.setdefault(sg, []).append((tag, self._pairs("TMDE", de)))
        return out

    def tag_keys(self):
        out = {}
        if "MTKL" not in self.ch:
            return out
        o, size = self.ch["MTKL"]
        n = self.u(o)
        for k in range(n):
            tag, po = self.us(o + 4 + 8 * k, 2)
            b = self.blob(po)
            cnt = struct.unpack_from("<I", b, 0)[0] if len(b) >= 4 else 0
            out[tag] = list(struct.unpack_from("<%dI" % cnt, b, 4)) if 4 + 4 * cnt <= len(b) else []
        return out

    def tag_data(self):
        """-> {sg: [(tag, [(values, [(iid, pid, pool_off)])])]}"""
        out = {}
        o, size = self.ch["MTKT"]
        n = self.u(o)
        for k in range(n):
            sg, tag, lo = self.us(o + 4 + 12 * k, 3)
            q = self.ch["MTLU"][0] + lo
            nk, ne = self.us(q, 2)
            q += 8
            ents = []
            for _ in range(ne):
                vals = self.us(q, nk)
                de, do = self.us(q + 4 * nk, 2)
                q += 4 * nk + 8
                pairs = self._pairs("MTDE", de)
                offs = self._offs("MTDO", do)
                ents.append((vals, [(i, p, po) for (i, p), po in zip(pairs, offs)]))
            out.setdefault(sg, []).append((tag, ents))
        return out

    def cal(self):
        """-> {sg: [(key ids, [(values, def_off, dot_off, off2)])]}"""
        out = {}
        o, size = self.ch["CSLU"]
        n = self.u(o)
        o += 4
        for _ in range(n):
            sg, ne = self.us(o, 2)
            o += 8
            tabs = []
            for _ in range(ne):
                ko, lo = self.us(o, 2)
                o += 8
                q = self.ch["CAKT"][0] + ko
                keys = self.us(q + 4, self.u(q))
                q = self.ch["CDLU"][0] + lo
                nk, nl = self.us(q, 2)
                assert nk == len(keys), (hex(sg), nk, keys)
                q += 8
                ents = []
                for _ in range(nl):
                    vals = self.us(q, nk)
                    de, do, o2 = self.us(q + 4 * nk, 3)
                    q += 4 * nk + 12
                    ents.append((vals, de, do, o2))
                tabs.append((keys, ents))
            out[sg] = tabs
        return out

    def cal_params(self, de, do):
        pairs = self._pairs("CDDE", de)
        offs = self._offs("CDDO", do)
        assert len(pairs) == len(offs)
        return [(i, p, po) for (i, p), po in zip(pairs, offs)]

    def vcpm(self):
        if "VCCD" not in self.ch:
            return None
        o, size = self.ch["VCCD"]
        iid, pid, nsg = self.us(o, 3)
        o += 12
        sgs = []
        for _ in range(nsg):
            sg, tsize, major, minor, mko, ntab = self.us(o, 6)
            end = o + 8 + tsize
            q = self.ch["VCMK"][0] + mko
            master = [tuple(self.us(q + 4 + 8 * k, 2)) for k in range(self.u(q))]
            q = o + 24
            tabs = []
            for _ in range(ntab):
                tsz, kto, dotsz, nobj = self.us(q, 4)
                tend = q + 4 + tsz
                r = self.ch["VCKT"][0] + kto
                keys = self.us(r + 4, self.u(r))
                r = q + 16
                objs = []
                for _ in range(nobj):
                    lo, de, nd = self.us(r, 3)
                    offs = self.us(r + 12, nd)
                    r += 12 + 4 * nd
                    s = self.ch["VCLU"][0] + lo
                    nk, ne = self.us(s, 2)
                    vals = self.us(s + 8, nk)
                    pairs = self._pairs("VCDE", de)
                    assert len(pairs) == nd, (hex(sg), len(pairs), nd)
                    objs.append({"values": vals, "params": [(i, p, po) for (i, p), po in zip(pairs, offs)]})
                tabs.append({"keys": keys, "objects": objs})
                q = tend
            sgs.append({"sg": sg, "major": major, "minor": minor, "master_keys": master, "tables": tabs})
            o = end
        return {"iid": iid, "pid": pid, "subgraphs": sgs}


# -- decoding of APM payloads --------------------------------------------------------------
def words(b):
    return list(struct.unpack_from("<%dI" % (len(b) // 4), b, 0))


def props(w, i):
    """n x (prop id, size, data) starting at word index i -> ([(id, [words])], next index)"""
    n = w[i]
    i += 1
    out = []
    for _ in range(n):
        pid, sz = w[i], w[i + 1]
        nw = (sz + 3) // 4
        out.append((pid, w[i + 2:i + 2 + nw]))
        i += 2 + nw
    return out, i


def decode_spf(pid, payload):
    w = words(payload)
    kind = APM.get(pid)
    out = []
    try:
        if kind in ("subgraph", "container", "module_props"):
            i = 1
            for _ in range(w[0]):
                ident = w[i]
                pr, i = props(w, i + 1)
                out.append({"id": ident, "props": pr})
        elif kind == "modules":
            i = 1
            for _ in range(w[0]):
                sg, cont, n = w[i:i + 3]
                i += 3
                out.append({"sg": sg, "container": cont,
                            "modules": [(w[i + 2 * k], w[i + 2 * k + 1]) for k in range(n)]})
                i += 2 * n
        elif kind == "data_links":
            out = [tuple(w[1 + 4 * k:5 + 4 * k]) for k in range(w[0])]
        elif kind == "ctrl_links":
            i = 1
            for _ in range(w[0]):
                link = tuple(w[i:i + 4])
                pr, i = props(w, i + 4)
                out.append({"link": link, "props": pr})
        elif kind == "voice_config":
            # vcpm_param_voice_config_payload_t: n x (sg id, n props); VCPM_PROPERTY_ID_TAG_INFO
            # (0x080011B2) is n x (voice module tag, module instance id)
            i = 1
            for _ in range(w[0]):
                sg = w[i]
                pr, i = props(w, i + 1)
                e = {"sg": sg, "tags": [], "other": []}
                for pid_, v in pr:
                    if pid_ == 0x080011B2:
                        e["tags"] += [(v[1 + 2 * k], v[2 + 2 * k]) for k in range(v[0])]
                    else:
                        e["other"].append((pid_, v))
                out.append(e)
        else:
            return None, None
    except IndexError:
        return kind, None
    return kind, out


def hexs(b, limit=48):
    if len(b) <= limit:
        return b.hex(" ", 4)
    return b[:16].hex(" ", 4) + " ... md5 " + hashlib.md5(b).hexdigest()[:12]


class Dump:
    def __init__(self, a, keys, blobs=None):
        self.a = a
        self.keys = set(keys)
        self.blobs = blobs
        self.lines = []
        self.js = {"graphs": [], "subgraphs": {}, "vcpm": None}
        self.sgit = a.sgit()
        self.tags = a.tags()
        self.tagdata = a.tag_data()
        self.tagkeys = a.tag_keys()
        self.cal = a.cal()
        self.conns = a.sg_conns()
        self.inst = {}          # iid -> module id, over the whole file
        for sg, mods in self.sgit.items():
            for mid, iid, _ in mods:
                self.inst[iid] = mid

    def p(self, s=""):
        self.lines.append(s)

    def inst_name(self, iid):
        if iid == 1:
            return "0x1 APM"
        if iid == 4:
            return "0x4 VCPM"
        mid = self.inst.get(iid)
        if mid is None:
            return "0x%X ?" % iid
        return "0x%X %s" % (iid, self.a.name(mid) or "0x%08X" % mid)

    def prop_str(self, pr):
        return ", ".join("%s=[%s]" % (self.a.name(p) or "0x%08X" % p, " ".join("0x%X" % x for x in v)) for p, v in pr)

    def param_line(self, iid, pid, blob, tagstr=""):
        return "    %-44s %-52s %5d  %s%s" % (self.inst_name(iid), self.a.nm(pid), len(blob), hexs(blob), tagstr)

    def save(self, sg, what, iid, pid, blob):
        if not self.blobs:
            return
        os.makedirs(self.blobs, exist_ok=True)
        name = "%08X_%s_%04X_%08X_%s.bin" % (sg, what, iid, pid, hashlib.md5(blob).hexdigest()[:8])
        open(os.path.join(self.blobs, name), "wb").write(blob)

    # -- one subgraph -------------------------------------------------------------------
    def subgraph(self, sg, data):
        a, p = self.a, self.p
        j = {"id": "0x%08X" % sg, "driver_props": [], "containers": [], "modules": [], "data_links": [],
             "ctrl_links": [], "module_props": [], "vcpm_tags": [], "tags": [], "tag_data": [], "cal": []}
        p("-" * 110)
        p("SUBGRAPH 0x%08X" % sg)
        for pid, b in data["driver"]:
            p("  driver prop %s = %s" % (a.nm(pid), b.hex(" ", 4)))
            j["driver_props"].append({"id": "0x%08X" % pid, "name": a.name(pid), "hex": b.hex()})
        for iid, pid, payload in data["spf"]:
            kind, dec = decode_spf(pid, payload)
            if dec is None:
                p("  graph-open param to %s: %s (%d bytes, not decoded): %s" % (self.inst_name(iid), a.nm(pid), len(payload), hexs(payload)))
                continue
            if kind == "voice_config":
                p("  graph-open param to %s: %s (voice module tag -> instance):" % (self.inst_name(iid), a.nm(pid)))
                for e in dec:
                    for tag, tiid in e["tags"]:
                        p("    %-50s %s" % (a.nm(tag), self.inst_name(tiid)))
                        j["vcpm_tags"].append({"tag": "0x%08X" % tag, "name": a.name(tag), "iid": "0x%X" % tiid})
                    if e["other"]:
                        p("    other VCPM properties: " + self.prop_str(e["other"]))
                j["vcpm_voice_config_hex"] = payload.hex()
                continue
            if kind == "subgraph":
                for e in dec:
                    p("  subgraph props: " + self.prop_str(e["props"]))
                    j["props"] = [{"id": "0x%08X" % x, "name": a.name(x), "value": v} for x, v in e["props"]]
            elif kind == "container":
                for e in dec:
                    p("  container 0x%08X: %s" % (e["id"], self.prop_str(e["props"])))
                    j["containers"].append({"id": "0x%08X" % e["id"], "props": [
                        {"id": "0x%08X" % x, "name": a.name(x), "value": v} for x, v in e["props"]]})
            elif kind == "modules":
                for e in dec:
                    p("  modules in container 0x%08X:" % e["container"])
                    for mid, iid2 in e["modules"]:
                        lib = a.libs.get(mid)
                        p("    iid 0x%04X  module %s%s" % (iid2, a.nm(mid), "  lib " + lib[0] if lib else ""))
                        j["modules"].append({"iid": "0x%X" % iid2, "module_id": "0x%08X" % mid, "name": a.name(mid),
                                             "container": "0x%08X" % e["container"], "lib": lib[0] if lib else None})
            elif kind == "module_props":
                p("  module props:")
                for e in dec:
                    p("    %-44s %s" % (self.inst_name(e["id"]), self.prop_str(e["props"])))
                    j["module_props"].append({"iid": "0x%X" % e["id"], "props": [
                        {"id": "0x%08X" % x, "name": a.name(x), "value": v} for x, v in e["props"]]})
            elif kind == "data_links":
                p("  data links (src iid:port -> dst iid:port):")
                for s, sp, d, dp in dec:
                    p("    %s : %d  ->  %s : %d" % (self.inst_name(s), sp, self.inst_name(d), dp))
                    j["data_links"].append(["0x%X" % s, sp, "0x%X" % d, dp])
            elif kind == "ctrl_links":
                p("  control links (iid:port <-> iid:port):")
                for e in dec:
                    s, sp, d, dp = e["link"]
                    p("    %s : 0x%X  <->  %s : 0x%X   %s" % (self.inst_name(s), sp, self.inst_name(d), dp, self.prop_str(e["props"])))
                    j["ctrl_links"].append({"link": ["0x%X" % s, sp, "0x%X" % d, dp], "props": [
                        {"id": "0x%08X" % x, "name": a.name(x), "value": v} for x, v in e["props"]]})
        listed = {int(m["iid"], 16) for m in j["modules"]}
        extra = [(mid, iid) for mid, iid, _ in self.sgit.get(sg, []) if iid not in listed]
        if extra:
            p("  SGIT lists instances missing from the module list: " + ", ".join("0x%X/%08X" % (i, m) for m, i in extra))
        if sg in self.tags:
            p("  tags (module tag -> instances):")
            for tag, mods in self.tags[sg]:
                p("    %-50s %s" % (a.nm(tag), ", ".join(self.inst_name(i) for _, i in mods)))
                j["tags"].append({"tag": "0x%08X" % tag, "name": a.name(tag), "iids": ["0x%X" % i for _, i in mods]})
        if sg in self.tagdata:
            p("  tag data (tag, tag key values -> params):")
            for tag, ents in self.tagdata[sg]:
                tk = self.tagkeys.get(tag, [])
                for vals, params in ents:
                    kv = ", ".join("%s=0x%X" % (a.name(k) or "0x%08X" % k, v) for k, v in zip(tk, vals)) if len(tk) == len(vals) \
                        else " ".join("0x%X" % v for v in vals)
                    p("   %s [%s]" % (a.nm(tag), kv))
                    for iid, pid, po in params:
                        b = a.blob(po)
                        p(self.param_line(iid, pid, b))
                        self.save(sg, "tag", iid, pid, b)
                        j["tag_data"].append({"tag": "0x%08X" % tag, "values": vals, "iid": "0x%X" % iid,
                                              "pid": "0x%08X" % pid, "pid_name": a.name(pid), "size": len(b),
                                              "md5": hashlib.md5(b).hexdigest(), "hex": b.hex() if len(b) <= 256 else None})
        if sg in self.cal:
            p("  calibration (cal key vector -> params; columns: instance, param, size, payload):")
            seen = {}
            for keys, ents in self.cal[sg]:
                for vals, de, do, o2 in ents:
                    kv = ", ".join("%s=0x%X" % (a.name(k) or "0x%08X" % k, v) for k, v in zip(keys, vals)) or "default"
                    if (de, do) in seen:
                        p("   CKV [%s]: same params as [%s]" % (kv, seen[(de, do)]))
                        continue
                    seen[(de, do)] = kv
                    p("   CKV [%s]" % kv)
                    for iid, pid, po in a.cal_params(de, do):
                        b = a.blob(po)
                        p(self.param_line(iid, pid, b))
                        self.save(sg, "cal", iid, pid, b)
                        j["cal"].append({"ckv": dict(("0x%08X" % k, v) for k, v in zip(keys, vals)), "iid": "0x%X" % iid,
                                         "pid": "0x%08X" % pid, "pid_name": a.name(pid), "size": len(b),
                                         "md5": hashlib.md5(b).hexdigest(), "hex": b.hex() if len(b) <= 256 else None})
        self.js["subgraphs"]["0x%08X" % sg] = j

    # -- everything -----------------------------------------------------------------------
    def run(self, path):
        a, p = self.a, self.p
        sel = [g for g in a.graphs() if self.keys & set(g["values"])]
        p("ACDB voice graph dump")
        p("file: %s  (%d bytes, sha1 %s)" % (os.path.basename(path), len(a.d), hashlib.sha1(a.d).hexdigest()))
        p("chunks: " + " ".join("%s:%d" % (k, v[1]) for k, v in a.ch.items()))
        p("selected graph key values: " + ", ".join(a.nm(k) for k in sorted(self.keys)))
        p("%d graphs match" % len(sel))
        p()
        p("=" * 110)
        p("GRAPHS (graph key vector -> subgraphs, subgraph edges and the links between subgraphs)")
        p("=" * 110)
        sgdata = {}
        for g in sel:
            kv = ", ".join("%s=%s" % (a.name(k) or "0x%08X" % k, a.name(v) or "0x%08X" % v) for k, v in zip(g["keys"], g["values"]))
            p()
            p("GRAPH [%s]" % kv)
            p("  raw: " + " ".join("%08X" % v for v in g["values"]))
            lst = a.sg_list(g["sg_list_off"])
            data = a.sg_data(g["sg_data_off"])
            jg = {"gkv": dict(("0x%08X" % k, "0x%08X" % v) for k, v in zip(g["keys"], g["values"])), "gkv_names": kv,
                  "subgraphs": [], "edges": []}
            for sg, dsts in lst:
                mods = self.sgit.get(sg, [])
                p("  SG 0x%08X  (%d modules)%s" % (sg, len(mods), "  -> " + ", ".join("0x%08X" % x for x in dsts) if dsts else ""))
                jg["subgraphs"].append("0x%08X" % sg)
                for dst in dsts:
                    links = self.conns.get((sg, dst), [])
                    je = {"src": "0x%08X" % sg, "dst": "0x%08X" % dst, "data_links": [], "ctrl_links": []}
                    for iid, pid, payload in links:
                        kind, dec = decode_spf(pid, payload)
                        if kind == "data_links":
                            for s, sp, d, dp in dec:
                                p("      data  %s : %d  ->  %s : %d" % (self.inst_name(s), sp, self.inst_name(d), dp))
                                je["data_links"].append(["0x%X" % s, sp, "0x%X" % d, dp])
                        elif kind == "ctrl_links":
                            for e in dec:
                                s, sp, d, dp = e["link"]
                                p("      ctrl  %s : 0x%X  <->  %s : 0x%X   %s" % (self.inst_name(s), sp, self.inst_name(d), dp, self.prop_str(e["props"])))
                                je["ctrl_links"].append({"link": ["0x%X" % s, sp, "0x%X" % d, dp], "props": [
                                    {"id": "0x%08X" % x, "name": a.name(x), "value": v} for x, v in e["props"]]})
                        else:
                            p("      param %s: %s" % (a.nm(pid), hexs(payload)))
                    if not links:
                        p("      (no SCLU entry for 0x%08X -> 0x%08X)" % (sg, dst))
                    jg["edges"].append(je)
            for sg, dd in data.items():
                prev = sgdata.get(sg)
                if prev is not None and prev != dd:
                    p("  NOTE: SG 0x%08X has different property data in this graph than in an earlier one" % sg)
                sgdata.setdefault(sg, dd)
            self.js["graphs"].append(jg)
        p()
        p("=" * 110)
        p("SUBGRAPHS (each one once)")
        p("=" * 110)
        for sg in sorted(sgdata):
            self.subgraph(sg, sgdata[sg])
        v = a.vcpm()
        p()
        p("=" * 110)
        p("VCPM CALIBRATION TABLE (chunk VCCD)")
        p("=" * 110)
        if v:
            p("sent to instance %s as %s; %d voice subgraphs in the file" % (self.inst_name(v["iid"]), a.nm(v["pid"]), len(v["subgraphs"])))
            jv = {"iid": v["iid"], "pid": "0x%08X" % v["pid"], "subgraphs": []}
            for s in v["subgraphs"]:
                used = "0x%08X" % s["sg"] in self.js["subgraphs"]
                p()
                p("VCPM SG 0x%08X  version %d.%d%s" % (s["sg"], s["major"], s["minor"], "" if used else "  (not in a selected graph)"))
                p("  master keys: " + ", ".join("%s%s" % (a.name(k) or "0x%08X" % k, " (dynamic)" if dyn else "") for k, dyn in s["master_keys"]))
                js_ = {"sg": "0x%08X" % s["sg"], "master_keys": [{"id": "0x%08X" % k, "name": a.name(k), "dynamic": dyn} for k, dyn in s["master_keys"]], "tables": []}
                for t in s["tables"]:
                    short = lambda n: n.replace("VCPM_CAL_KEY_ID_", "").replace("VCPM_CAL_KEY_", "")
                    kn = [short(a.name(k)) or "0x%08X" % k for k in t["keys"]]
                    p("  table keyed by [%s]: %d objects" % (", ".join(kn), len(t["objects"])))
                    jt = {"keys": ["0x%08X" % k for k in t["keys"]], "key_names": kn, "objects": []}
                    seen = {}
                    for ob in t["objects"]:
                        kv = ", ".join("%s=%s" % (k, short(a.name(val)) or ("%d" % val if val < 0x10000 else "0x%08X" % val)) for k, val in zip(kn, ob["values"])) or "default"
                        sig = tuple(ob["params"])
                        jt["objects"].append({"values": ob["values"], "params": [
                            {"iid": "0x%X" % i, "pid": "0x%08X" % q, "pid_name": a.name(q), "size": len(a.blob(po)),
                             "md5": hashlib.md5(a.blob(po)).hexdigest()} for i, q, po in ob["params"]]})
                        if not used:
                            continue
                        if sig in seen:
                            p("   [%s]: same params as [%s]" % (kv, seen[sig]))
                            continue
                        seen[sig] = kv
                        p("   [%s]" % kv)
                        for iid, pid, po in ob["params"]:
                            b = a.blob(po)
                            p(self.param_line(iid, pid, b))
                            self.save(s["sg"], "vcpm", iid, pid, b)
                    js_["tables"].append(jt)
                jv["subgraphs"].append(js_)
            self.js["vcpm"] = jv
        else:
            p("no VCCD chunk")
        p()
        p("=" * 110)
        p("MODULE IDS SEEN IN THE SELECTED SUBGRAPHS")
        p("=" * 110)
        mods = {}
        for sg in self.js["subgraphs"]:
            for mid, iid, _ in self.sgit.get(int(sg, 16), []):
                mods.setdefault(mid, []).append(iid)
        for mid in sorted(mods):
            lib = a.libs.get(mid)
            p("  0x%08X  %-44s %2d instances%s" % (mid, a.name(mid) or "(no public name)", len(mods[mid]), "  lib " + lib[0] if lib else ""))
        self.js["modules"] = {"0x%08X" % m: {"name": a.name(m), "lib": a.libs.get(m, [None])[0], "iids": ["0x%X" % i for i in sorted(set(v))]} for m, v in sorted(mods.items())}
        self.js["file"] = {"name": os.path.basename(path), "size": len(a.d), "sha1": hashlib.sha1(a.d).hexdigest()}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("acdb")
    ap.add_argument("--keys", default=",".join("0x%08X" % k for k in VOICE_KEYS))
    ap.add_argument("--txt")
    ap.add_argument("--json")
    ap.add_argument("--blobs")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()
    here = os.path.dirname(os.path.abspath(__file__))
    try:
        ids = json.load(open(os.path.join(here, "ids.json")))
    except OSError:
        ids = {}
    a = Acdb(args.acdb, ids)
    if args.list:
        for g in a.graphs():
            print(", ".join("%s=%s" % (a.name(k) or "0x%08X" % k, a.name(v) or "0x%08X" % v) for k, v in zip(g["keys"], g["values"])),
                  " [%s]" % " ".join("0x%08X" % sg for sg, _ in a.sg_list(g["sg_list_off"])))
        return
    dump = Dump(a, [int(k, 16) for k in args.keys.split(",")], args.blobs)
    dump.run(args.acdb)
    text = "\n".join(dump.lines) + "\n"
    if args.txt:
        open(args.txt, "w").write(text)
    else:
        sys.stdout.write(text)
    if args.json:
        json.dump(dump.js, open(args.json, "w"), indent=1)


if __name__ == "__main__":
    main()
