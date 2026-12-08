#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Build a voice graph image for q6apm-voice from a stock AudioReach ACDB.

Usage (run with -I, keep the output under port/private: it holds vendor calibration):

  python3 -I gen_voice_image.py ACDB --rx A1000010,A2000008,AC000005,AF000001,B3000001 \
      --tx A3000008,B1000007,B3000001 --out ../../private/calls-acdb/fw/SM8475-ovaltine-voice0.bin

The image is what the stock stack (GSL) sends for these graph key vectors: for every
subgraph its SPF property data (subgraph, container, module list, module props, data and
control links, VCPM voice config), then the links between the subgraphs, as one parameter
list for APM_CMD_GRAPH_OPEN; then the calibration with no cal keys as APM_CMD_SET_CFG lists.

Format (little endian), see phase2-design.md:
  'QVGI', u32 version=1, u32 num_graphs, u32 0
  per graph: u32 dir (0 RX, 1 TX), u32 num_sgs, u32 num_sections, u32 0, u32 sg_id[num_sgs],
             sections: u32 type (1 OPEN, 2 SET_CFG, 3 VCPM_CAL), u32 size, data, pad to 4
Each parameter in a section is apm_module_param_data (iid, param id, size, error 0), the
payload, and padding to 8 bytes.

--vcpm-cal appends one type 3 section per voice subgraph that has an entry in the ACDB's VCPM
calibration table (VCCD). Each holds one complete parameter, VCPM_PARAM_ID_CAL_TABLE (0x08001163)
for static module instance 4, built the way graphservices BuildVcpmBlob builds it (see
README.md, "VCPM calibration table"). The stock stack registers one such blob per subgraph with
APM_CMD_REGISTER_CFG. The image is checked by parsing it back before it is written.
"""
import argparse
import json
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import parse_acdb as pa  # noqa: E402

SEC_OPEN, SEC_SET_CFG, SEC_VCPM_CAL = 1, 2, 3
VCPM_IID, VCPM_CAL_TABLE = 4, 0x08001163
DATA_LINK, CTRL_LINK = 0x08001004, 0x08001061
MAX_SET_CFG = 3072  # split calibration so every SET_CFG packet stays small (sent in band)


def param(iid, pid, payload):
    return struct.pack("<4I", iid, pid, len(payload), 0) + payload + b"\0" * (-len(payload) % 8)


def links(pid, payload):
    """Split a data or control link payload into its link records."""
    n = struct.unpack_from("<I", payload, 0)[0]
    o, out = 4, []
    for _ in range(n):
        start = o
        o += 16
        if pid == CTRL_LINK:
            nprops = struct.unpack_from("<I", payload, o)[0]
            o += 4
            for _ in range(nprops):
                o += 8 + struct.unpack_from("<I", payload, o + 4)[0]
        out.append(payload[start:o])
    assert o == len(payload), (hex(pid), o, len(payload))
    return out


def link_ends(pid, rec):
    w = struct.unpack_from("<4I", rec, 0)
    return w[0], w[2]


class VcpmBuilder:
    """Builds VCPM_PARAM_ID_CAL_TABLE per subgraph the way graphservices BuildVcpmBlob does
    (acdb/src/acdb_command.c: BuildVcpmBlob 7933, GetVcpmSubgraphChunkInfo 7829,
    GetVcpmSubgraphChunkData 7690, GetVcpmCalibrationDataTable 7554, GetVcpmCalDataObject 7322,
    GetVcpmModuleParamPair 6771, GetVcpmOffloadedData 7200, GetVcpmMasterKeyTable 6372).

    Blob (all u32 little endian), after the apm_module_param_data header (iid 4, pid 0x08001163):
      vcpm_param_cal_table_payload_t: num_sub_graphs (always 1 per blob)
      vcpm_sgid_cal_table_t: sub_graph_id, cal_table_size
      cal table: major, minor, master key offset (0), n ckv tables, then per table:
        table_size, key table offset, cal_dot_size, n objects, per object:
        lut offset, n params, n x (data pool offset, is_persistent)
      master key chunk: size, n, n x (key id, is_dynamic)
      key table chunk:  size, per ckv table: n, n x key id
      key value chunk:  size, per object: n, n x value
      data pool chunk:  size, per param: apm_module_param_data + payload padded to 8
    Offsets are relative to the start of the chunk body (after its size word).
    cal_table_size covers only the cal table; the four chunks follow it inside the parameter.
    """

    def __init__(self, a, log):
        self.a, self.log = a, log
        self.v = a.vcpm()
        self.by_sg = {s["sg"]: s for s in self.v["subgraphs"]} if self.v else {}
        self.sgit = a.sgit()
        o, n = a.ch["PPTC"][0], a.u(a.ch["PPTC"][0])
        self.persist = set(a.us(o + 4, n))
        self.offloaded = set()
        o, size = a.ch["GPRO"]
        for i in range(a.u(o)):
            pid, off = a.us(o + 4 + 8 * i, 2)
            if pid == 0x133B7:  # ACDB_GPROP_OFFLOADED_PARAM_INFO
                b = a.blob(off)
                self.offloaded = set(struct.unpack_from("<%dI" % struct.unpack_from("<I", b, 0)[0], b, 4))
        self.hasi = {}
        if "HASI" in a.ch:
            o = a.ch["HASI"][0]
            for i in range(a.u(o)):
                sg, mem, off = a.us(o + 4 + 12 * i, 3)
                b = a.blob(off)
                n = struct.unpack_from("<I", b, 0)[0]
                self.hasi[sg] = (mem, {struct.unpack_from("<2I", b, 4 + 8 * k) for k in range(n)})

    def build(self, sg):
        """-> (complete parameter bytes, stats dict), or None if the ACDB has no VCPM table for sg."""
        ent = self.by_sg.get(sg)
        if ent is None:
            return None
        a, log = self.a, self.log
        tabs = ent["tables"]
        hw = self.hasi.get(sg, (0, set()))[1]
        if sg in self.hasi:
            log("    subgraph 0x%08X: hardware accelerated parameters (%d) left out of the default "
                "memory blob; stock registers them in a second CMA blob, not built here" % (sg, len(hw)))
        if tabs and tabs[0]["keys"]:
            sys.exit("subgraph 0x%08X: first VCPM table is not the default (empty key) table" % sg)
        referenced = set()

        def process(tab, default):
            objs, first = [], True
            for ob in tab["objects"]:
                ps = []
                for iid, pid, po in ob["params"]:
                    if (iid, pid) in hw:
                        continue
                    if not default:
                        if first:
                            referenced.add(iid)
                    elif iid in referenced:  # a module that has keyed tables drops its default entry
                        continue
                    ps.append((iid, pid, po))
                first = False
                if ps:
                    objs.append((ob, ps))
            return objs

        # stock order: keyed tables in file order, the default table last
        order = tabs[1:] + tabs[:1]
        selected = []
        for t in tabs[1:]:
            process(t, False)  # the size pass of the stock code: collects the modules with keyed tables
        for t in order:
            objs = process(t, not t["keys"])
            if objs:
                selected.append((t, objs))

        keyc = lutc = pool = b""
        off_list = []  # offloaded parameters: (iid, pid, pool offset in ACDB, persist, record to patch)
        records = []
        for t, objs in selected:
            key_off = len(keyc)
            keyc += struct.pack("<I%dI" % len(t["keys"]), len(t["keys"]), *t["keys"])
            orecs = []
            for ob, ps in objs:
                lut_off = len(lutc)
                lutc += struct.pack("<I%dI" % len(ob["values"]), len(ob["values"]), *ob["values"])
                infos = []
                for iid, pid, po in ps:
                    pers = 1 if pid in self.persist else 0
                    if pid in self.offloaded:
                        rec = [None, pers]
                        off_list.append((iid, pid, po, pers, rec))
                        infos.append(rec)
                    else:
                        infos.append([len(pool), pers])
                        pool += param(iid, pid, a.blob(po))
                orecs.append((lut_off, infos))
            records.append((key_off, orecs))
        seen = {}
        for iid, pid, po, pers, rec in off_list:  # appended after the other parameters, once per payload
            if po not in seen:
                hdr = bytearray(a.blob(po)[:12])  # alignment, data_offset, data_size
                struct.pack_into("<I", hdr, 8, 0)  # the model file is not available here: size 0
                seen[po] = len(pool)
                pool += param(iid, pid, bytes(hdr))
                log("    subgraph 0x%08X: offloaded parameter 0x%X for 0x%X has no data (model file "
                    "not in the image)" % (sg, pid, iid))
            rec[0] = seen[po]

        used = {k for t, _ in selected for k in t["keys"]}
        master = [(k, d) for k, d in ent["master_keys"] if k in used]
        mk = struct.pack("<I", len(master)) + b"".join(struct.pack("<2I", *m) for m in master)

        tables = b""
        for (t, objs), (key_off, orecs) in zip(selected, records):
            body = b""
            for lut_off, infos in orecs:
                body += struct.pack("<2I", lut_off, len(infos))
                body += b"".join(struct.pack("<2I", *i) for i in infos)
            tables += struct.pack("<4I", 12 + len(body), key_off, len(body), len(orecs)) + body
        cal = struct.pack("<4I", ent["major"], ent["minor"], 0, len(selected)) + tables
        payload = struct.pack("<3I", 1, sg, len(cal)) + cal
        for c in (mk, keyc, lutc, pool):
            payload += struct.pack("<I", len(c)) + c
        stats = dict(tables=len(selected), objects=sum(len(o) for _, o in selected),
                     params=sum(len(i) for _, o in records for _, i in o), pool=len(pool),
                     offloaded=len(seen), size=len(payload))
        return param(VCPM_IID, VCPM_CAL_TABLE, payload), stats


def check_vcpm_param(blob, sg):
    """Parse a type 3 section's parameter back and check every offset, count and size.
    Returns a one line summary; raises AssertionError with the first inconsistency."""
    iid, pid, size, err = struct.unpack_from("<4I", blob, 0)
    assert (iid, pid, err) == (VCPM_IID, VCPM_CAL_TABLE, 0), (iid, pid, err)
    assert len(blob) == 16 + size + (-size % 8), "padding or size"
    p = blob[16:16 + size]
    u = lambda o: struct.unpack_from("<I", p, o)[0]
    assert (u(0), u(4)) == (1, sg), "num_sub_graphs / sub_graph_id"
    tsize = u(8)
    major, minor, mko, ntab = struct.unpack_from("<4I", p, 12)
    assert mko == 0
    cal_end = 12 + tsize
    # chunks follow the cal table
    o, chunks = cal_end, []
    for _ in range(4):
        n = u(o)
        chunks.append((o + 4, n))
        o += 4 + n
    assert o == size, "chunk sizes do not add up to the parameter size (%d != %d)" % (o, size)
    (mb, mn), (kb, kn), (lb, ln), (pb, pn) = chunks
    nmk = u(mb)
    assert mn == 4 + 8 * nmk, "master key chunk"
    master = {u(mb + 4 + 8 * i) for i in range(nmk)}
    # key table chunk: a sequence of (n, keys)
    keytabs, q = {}, 0
    while q < kn:
        n = u(kb + q)
        keytabs[q] = [u(kb + q + 4 + 4 * i) for i in range(n)]
        q += 4 + 4 * n
    assert q == kn, "key table chunk"
    luts, q = {}, 0
    while q < ln:
        n = u(lb + q)
        luts[q] = n
        q += 4 + 4 * n
    assert q == ln, "key value chunk"
    # data pool: sequence of complete parameters
    entries, q = {}, 0
    while q < pn:
        i2, p2, s2, e2 = struct.unpack_from("<4I", p, pb + q)
        assert e2 == 0
        entries[q] = (i2, p2, s2)
        q += 16 + s2 + (-s2 % 8)
    assert q == pn, "data pool chunk"
    o, used_pool, used_keys = 28, set(), set()
    ntab_seen = nobj_seen = nparam_seen = 0
    for _ in range(ntab):
        ts, ko, dot, nobj = struct.unpack_from("<4I", p, o)
        assert ts == 12 + dot, "ckv table size"
        assert ko in keytabs, "key table offset outside the chunk"
        keys = keytabs[ko]
        used_keys.add(ko)
        assert set(keys) <= master, "key missing from the master key table"
        r = o + 16
        for _ in range(nobj):
            lo, n = struct.unpack_from("<2I", p, r)
            assert lo in luts and luts[lo] == len(keys), "key value offset or key count"
            for k in range(n):
                po, pers = struct.unpack_from("<2I", p, r + 8 + 8 * k)
                assert po in entries, "data pool offset not at a parameter"
                assert pers in (0, 1)
                used_pool.add(po)
            r += 8 + 8 * n
            nparam_seen += n
            nobj_seen += 1
        assert r - (o + 16) == dot, "cal dot size"
        o = r
        ntab_seen += 1
    assert o == cal_end, "cal table size (%d != %d)" % (o, cal_end)
    assert used_keys == set(keytabs), "unused key table"
    assert used_pool <= set(entries)
    return "sg 0x%08X: %d tables, %d objects, %d params, pool %d entries, %d bytes" % (
        sg, ntab_seen, nobj_seen, nparam_seen, len(entries), len(blob))


def check_image(img, log):
    """Parse the whole image back: structure, padding, section sizes, VCPM sections."""
    assert img[:4] == b"QVGI"
    ver, ng, _ = struct.unpack_from("<3I", img, 4)
    assert ver == 1
    o, report = 16, []
    for g in range(ng):
        d, nsg, nsec, _ = struct.unpack_from("<4I", img, o)
        o += 16
        sgs = list(struct.unpack_from("<%dI" % nsg, img, o))
        o += 4 * nsg
        sizes = {1: 0, 2: 0, 3: 0}
        vcpm_sgs = []
        for _ in range(nsec):
            typ, size = struct.unpack_from("<2I", img, o)
            assert typ in sizes and o + 8 + size <= len(img), "section"
            data = img[o + 8:o + 8 + size]
            # walk the parameter list
            q = 0
            while q < size:
                i2, p2, s2, e2 = struct.unpack_from("<4I", data, q)
                q += 16 + s2 + (-s2 % 8)
            assert q == size, "parameter list does not end at the section end"
            if typ == SEC_VCPM_CAL:
                (sgid,) = struct.unpack_from("<I", data, 20)
                assert sgid in sgs, "VCPM table for a subgraph that is not in the graph"
                assert sgid not in vcpm_sgs
                vcpm_sgs.append(sgid)
                log("    check: " + check_vcpm_param(data, sgid))
            sizes[typ] += size
            o += 8 + size + (-size % 4)
        report.append((d, nsg, sizes, vcpm_sgs))
    assert o == len(img), "trailing bytes"
    return report


def build_graph(a, values, prune, ckv, log, vcpm=None):
    want = set(values)
    g = [x for x in a.graphs() if set(x["values"]) == want]
    if len(g) != 1:
        sys.exit("graph key vector %s: %d matches" % (" ".join("%08X" % v for v in values), len(g)))
    g = g[0]
    sgs = [sg for sg, _ in a.sg_list(g["sg_list_off"])]
    data = a.sg_data(g["sg_data_off"])
    sgit = a.sgit()
    iids = {iid for sg in sgs for _, iid, _ in sgit.get(sg, [])}
    is_tx = any((v >> 24) == 0xB1 for v in values)
    log("%s graph %s" % ("TX" if is_tx else "RX", " ".join("%08X" % v for v in values)))

    seen, open_params = set(), []

    def add_links(src, pid, payload):
        keep = []
        for rec in links(pid, payload):
            x, y = link_ends(pid, rec)
            inside = x in iids and y in iids
            if rec in seen:
                log("    duplicate link dropped: 0x%X -> 0x%X (%s)" % (x, y, src))
                continue
            if not inside:
                log("    link to a module outside the image: 0x%X -> 0x%X (%s)%s"
                    % (x, y, src, ", pruned" if prune else ", kept"))
                if prune:
                    continue
            seen.add(rec)
            keep.append(rec)
        if keep:
            open_params.append(param(1, pid, struct.pack("<I", len(keep)) + b"".join(keep)))

    for sg in sgs:
        log("  subgraph 0x%08X: %d modules" % (sg, len(sgit.get(sg, []))))
        for iid, pid, payload in data[sg]["spf"]:
            if pid in (DATA_LINK, CTRL_LINK):
                add_links("subgraph 0x%08X" % sg, pid, payload)
            else:
                open_params.append(param(iid, pid, payload))
    conns = a.sg_conns()
    for s in sgs:
        for d in sgs:
            for iid, pid, payload in conns.get((s, d), []):
                assert pid in (DATA_LINK, CTRL_LINK), hex(pid)
                add_links("edge 0x%08X to 0x%08X" % (s, d), pid, payload)
    sections = [(SEC_OPEN, b"".join(open_params))]
    log("  OPEN: %d parameters, %d bytes" % (len(open_params), len(sections[0][1])))

    cal, cur, n = a.cal(), b"", 0
    for sg in sgs:
        for keys, ents in cal.get(sg, []):
            for vals, de, do, _ in ents:
                if keys and any(ckv.get(k) != v for k, v in zip(keys, vals)):
                    continue
                for iid, pid, po in a.cal_params(de, do):
                    blob = a.blob(po)
                    if iid not in iids:
                        log("    calibration for 0x%X outside the image skipped" % iid)
                        continue
                    p = param(iid, pid, blob)
                    if cur and len(cur) + len(p) > MAX_SET_CFG:
                        sections.append((SEC_SET_CFG, cur))
                        cur = b""
                    cur += p
                    n += 1
            if keys and not any(all(ckv.get(k) == v for k, v in zip(keys, e[0])) for e in ents):
                log("    subgraph 0x%08X: calibration keyed by %s not included (no --ckv match)"
                    % (sg, ", ".join(a.nm(k) for k in keys)))
    if cur:
        sections.append((SEC_SET_CFG, cur))
    log("  SET_CFG: %d parameters in %d sections, largest %d bytes"
        % (n, len(sections) - 1, max([len(s[1]) for s in sections[1:]] or [0])))

    if vcpm:
        total = 0
        for sg in sgs:
            r = vcpm.build(sg)
            if r is None:
                continue
            blob, st = r
            sections.append((SEC_VCPM_CAL, blob))
            total += len(blob)
            log("  VCPM_CAL sg 0x%08X: %d bytes (%d tables, %d objects, %d params, pool %d bytes)"
                % (sg, len(blob), st["tables"], st["objects"], st["params"], st["pool"]))
        log("  VCPM_CAL: %d sections, %d bytes in all, largest %d"
            % (sum(1 for t, _ in sections if t == SEC_VCPM_CAL), total,
               max([len(b) for t, b in sections if t == SEC_VCPM_CAL] or [0])))

    out = struct.pack("<4I", 1 if is_tx else 0, len(sgs), len(sections), 0)
    out += struct.pack("<%dI" % len(sgs), *sgs)
    for typ, blob in sections:
        out += struct.pack("<2I", typ, len(blob)) + blob + b"\0" * (-len(blob) % 4)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("acdb")
    ap.add_argument("--rx", required=True, help="RX graph key values, hex, comma separated")
    ap.add_argument("--tx", required=True, help="TX graph key values")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prune-links", action="store_true",
                    help="drop links whose other end is not in the image")
    ap.add_argument("--vcpm-cal", action="store_true",
                    help="append VCPM_PARAM_ID_CAL_TABLE sections (type 3), one per voice subgraph")
    ap.add_argument("--ckv", default="", help="cal keys KEY=VALUE,... (hex) for keyed calibration")
    args = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    a = pa.Acdb(args.acdb, json.load(open(os.path.join(here, "ids.json"))))
    ckv = {int(k, 16): int(v, 16) for k, v in (kv.split("=") for kv in args.ckv.split(",") if kv)}
    lines = []

    def log(s):
        lines.append(s)
        print(s)

    vcpm = VcpmBuilder(a, log) if args.vcpm_cal else None
    graphs = [build_graph(a, [int(v, 16) for v in spec.split(",")], args.prune_links, ckv, log, vcpm)
              for spec in (args.rx, args.tx)]
    img = b"QVGI" + struct.pack("<3I", 1, len(graphs), 0) + b"".join(graphs)
    if args.vcpm_cal:
        log("self check")
        for d, nsg, sizes, vs in check_image(img, log):
            log("  %s graph: %d subgraphs, OPEN %d, SET_CFG %d, VCPM_CAL %d bytes in %d sections"
                % ("TX" if d else "RX", nsg, sizes[1], sizes[2], sizes[3], len(vs)))
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "wb") as f:
        f.write(img)
    log("%s: %d bytes" % (os.path.basename(args.out), len(img)))
    with open(args.out + ".txt", "w") as f:
        f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
