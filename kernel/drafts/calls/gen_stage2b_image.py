#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Build Stage 2b voice graph image (voice4.bin, or voice5.bin with --digital), a diagnostic for the silent Stage 2a run:
Keep the complete, proven Stage 1 proxy graphs (all RX and TX subgraphs, proxy RAT timing and every control link
untouched) and only tap real audio through data links:
  TX: 0x45EE:1 (proxy RAT, zeros) -> 0x45ED:2  ==>  0x6091:3 (our TX_CODEC_DMA_TX_3 splitter) -> 0x45ED:2
  RX: proxy splitter 0x461B gets a second output (PORT_INFO 1 in / 2 out) and a new link 0x461B:3 -> 0x60A0:8
      (our TERTIARY_MI2S_RX SAL). The proxy RAT keeps consuming the original output, so timing stays stock.
If this loops back audibly, the Stage 2a failure is in the rewritten control links / dropped endpoint timers.
"""
import json
import os
import struct
import sys

PORT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../.."))
sys.path.insert(0, os.path.join(PORT, "research/calls-acdb"))
import parse_acdb as pa  # noqa: E402
import gen_voice_image as gvi  # noqa: E402

SEC_OPEN, SEC_SET_CFG, SEC_VCPM_CAL = 1, 2, 3
DATA_LINK, CTRL_LINK = 0x08001004, 0x08001061
DIGITAL = "--digital" in sys.argv


def opt(name, default):
    """--name VALUE from the command line (phone-voice-image runs this on the phone against its own ACDB)."""
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return default
# --digital (needs SM8475-ovaltine-tplg-voicedbg): TX from the TERT RX splitter 0x60A3:3 (MM1 playback content, no mic),
# RX into the SAL 0x6092 added after the TX_CODEC_DMA_TX_3 splitter, port 4, so the mic capture stream carries the
# decoded loopback digitally. Run with both amps off: nothing acoustic, only the loopback can show up in the capture.
TX_SRC = (0x60A3, 3) if DIGITAL else (0x6091, 3)
RX_DST = (0x6092, 4) if DIGITAL else (0x60A0, 8)
EXTERNAL_KEEP = {TX_SRC[0], RX_DST[0]}
MODULE_PROPS, PORT_INFO = 0x08001003, 0x08001015


def remap_link(pid, rec):
    w = list(struct.unpack_from("<4I", rec, 0))
    if pid == DATA_LINK and w[:4] == [0x45EE, 1, 0x45ED, 2]:
        w[0], w[1] = TX_SRC
    return struct.pack("<4I", *w) + rec[16:], w[0], w[1], w[2], w[3]


def patch_port_info(payload, iid, n_in, n_out, log):
    """APM_PARAM_ID_MODULE_PROP: u32 n; per module: u32 iid, u32 nprops; per prop: u32 id, u32 size, payload."""
    b = bytearray(payload)
    n = struct.unpack_from("<I", b, 0)[0]
    o = 4
    for _ in range(n):
        mid, nprops = struct.unpack_from("<2I", b, o)
        o += 8
        for _ in range(nprops):
            prop, size = struct.unpack_from("<2I", b, o)
            if mid == iid and prop == PORT_INFO:
                old = struct.unpack_from("<2I", b, o + 8)
                struct.pack_into("<2I", b, o + 8, n_in, n_out)
                log("    PORT_INFO 0x%X %s -> (%d, %d)" % (iid, old, n_in, n_out))
            o += 8 + size
    assert o == len(b), (o, len(b))
    return bytes(b)


def build_graph(a, values, drop_sgs, vcpm, log, all_image_iids):
    want = set(values)
    g = [x for x in a.graphs() if set(x["values"]) == want][0]
    all_sgs = [sg for sg, _ in a.sg_list(g["sg_list_off"])]
    sgs = [sg for sg in all_sgs if sg not in drop_sgs]
    data = a.sg_data(g["sg_data_off"])
    sgit = a.sgit()
    iids = {iid for sg in sgs for _, iid, _ in sgit.get(sg, [])}
    valid_ends = all_image_iids | EXTERNAL_KEEP
    is_tx = any((v >> 24) == 0xB1 for v in values)
    log("%s graph (kept %d/%d sgs, dropped %s)" % (
        "TX" if is_tx else "RX", len(sgs), len(all_sgs), [hex(x) for x in drop_sgs]))

    seen, open_params = set(), []

    def add_links(src, pid, payload):
        keep = []
        for rec in gvi.links(pid, payload):
            rec2, x, xp, y, yp = remap_link(pid, rec)
            if rec2 in seen:
                continue
            if x not in valid_ends or y not in valid_ends:
                continue
            if x in EXTERNAL_KEEP or y in EXTERNAL_KEEP:
                log("    EXT %s: 0x%X:%#x -> 0x%X:%#x (%s)" % (
                    "CTRL" if pid == CTRL_LINK else "DATA", x, xp, y, yp, src))
            seen.add(rec2)
            keep.append(rec2)
        if keep:
            open_params.append(gvi.param(1, pid, struct.pack("<I", len(keep)) + b"".join(keep)))

    for sg in sgs:
        log("  sg 0x%08X: %d modules" % (sg, len(sgit.get(sg, []))))
        for iid, pid, payload in data[sg]["spf"]:
            if pid in (DATA_LINK, CTRL_LINK):
                add_links("sg 0x%08X" % sg, pid, payload)
            elif pid == MODULE_PROPS:
                open_params.append(gvi.param(iid, pid, patch_port_info(payload, 0x461B, 1, 2, log)))
            else:
                open_params.append(gvi.param(iid, pid, payload))

    conns = a.sg_conns()
    for s in all_sgs:
        for d in all_sgs:
            if s in drop_sgs and d in drop_sgs:
                continue
            for iid, pid, payload in conns.get((s, d), []):
                add_links("edge 0x%08X->0x%08X" % (s, d), pid, payload)

    if not is_tx:
        tap = struct.pack("<4I", 0x461B, 3, *RX_DST)
        log("    EXT DATA: 0x461B:0x3 -> 0x%X:%#x (added tap)" % RX_DST)
        open_params.append(gvi.param(1, DATA_LINK, struct.pack("<I", 1) + tap))
    else:
        # Keep a data path from TX RAT 0x45EE to TX_MAILBOX 0x41B0 via unused 0x458B MFC -> 0x458C:4 -> 0x458D:4
        # so VCPM's APM_PARAM_ID_PATH_DELAY(0x45EE -> 0x41B0) succeeds during PREPARE instead of silently deferring.
        rat_path = struct.pack("<4I", 0x45EE, 1, 0x458B, 2)
        log("    INT DATA: 0x45EE:0x1 -> 0x458B:0x2 (preserve VCPM TX path-delay query)")
        open_params.append(gvi.param(1, DATA_LINK, struct.pack("<I", 1) + rat_path))

    sections = [(SEC_OPEN, b"".join(open_params))]
    cal, cur, n = a.cal(), b"", 0
    for sg in sgs:
        for keys, ents in cal.get(sg, []):
            if keys:
                continue
            for vals, de, do, _ in ents:
                for iid, pid, po in a.cal_params(de, do):
                    if iid not in iids:
                        continue
                    p = gvi.param(iid, pid, a.blob(po))
                    if cur and len(cur) + len(p) > gvi.MAX_SET_CFG:
                        sections.append((SEC_SET_CFG, cur))
                        cur = b""
                    cur += p
                    n += 1
    if not is_tx:
        # TAG_DEVICE_PP_MFC (0x462E) has no PARAM_ID_MFC_OUTPUT_MEDIA_FORMAT in ACDB/VCPM_CAL; set 48 kHz 16-bit 2ch [L, R]
        # to match 0x4630 RAT and the tapped 48 kHz stereo SAL (0x60A0 / 0x6092).
        mfc_fmt = struct.pack("<IHHHH", 48000, 16, 2, 1, 2)
        p = gvi.param(0x462E, 0x08001024, mfc_fmt)
        if cur and len(cur) + len(p) > gvi.MAX_SET_CFG:
            sections.append((SEC_SET_CFG, cur))
            cur = b""
        cur += p
        log("    SET_CFG 0x462E PARAM_ID_MFC_OUTPUT_MEDIA_FORMAT: 48000 Hz 16-bit 2ch [L, R]")
    if cur:
        sections.append((SEC_SET_CFG, cur))

    for sg in sgs:
        r = vcpm.build(sg)
        if r is None:
            continue
        blob, st = r
        sections.append((SEC_VCPM_CAL, blob))

    out = struct.pack("<4I", 1 if is_tx else 0, len(sgs), len(sections), 0)
    out += struct.pack("<%dI" % len(sgs), *sgs)
    for typ, blob in sections:
        out += struct.pack("<2I", typ, len(blob)) + blob + b"\0" * (-len(blob) % 4)
    return out


def main():
    acdb = opt("--acdb", os.path.join(PORT, "private/phone-vartmp-2026-11-18/stock/odm/etc/acdbdata/acdb_cal.acdb"))
    ids = json.load(open(opt("--ids", os.path.join(PORT, "research/calls-acdb/ids.json"))))
    a = pa.Acdb(acdb, ids)
    lines = []
    log = lambda s: (lines.append(s), print(s))

    rx_vals = [0xA1000010, 0xA2000008, 0xAC000005, 0xAF000001, 0xB3000001]  # PROXY_RX_VOICE
    tx_vals = [0xA3000008, 0xB1000007, 0xB3000001]                          # PROXY_TX
    drop_rx = set()
    drop_tx = set()

    sgit = a.sgit()
    all_image_iids = set()
    for vals, drop in ((rx_vals, drop_rx), (tx_vals, drop_tx)):
        g = [x for x in a.graphs() if set(x["values"]) == set(vals)][0]
        for sg, _ in a.sg_list(g["sg_list_off"]):
            if sg not in drop:
                for _, iid, _ in sgit.get(sg, []):
                    all_image_iids.add(iid)

    vcpm = gvi.VcpmBuilder(a, log)
    graphs = [
        build_graph(a, rx_vals, drop_rx, vcpm, log, all_image_iids),
        build_graph(a, tx_vals, drop_tx, vcpm, log, all_image_iids),
    ]
    img = b"QVGI" + struct.pack("<3I", 1, len(graphs), 0) + b"".join(graphs)
    for d, nsg, sizes, vs in gvi.check_image(img, log):
        log("  %s: %d sgs, OPEN %d, SET_CFG %d, VCPM_CAL %d" % ("TX" if d else "RX", nsg, sizes[1], sizes[2], sizes[3]))
    out_path = opt("--out", os.path.join(PORT, "private/calls-acdb/fw/SM8475-ovaltine-voice%d.bin" % (5 if DIGITAL else 4)))
    with open(out_path, "wb") as f:
        f.write(img)
    with open(out_path + ".txt", "w") as f:
        f.write("\n".join(lines) + "\n")
    log("Wrote %s (%d bytes)" % (out_path, len(img)))


if __name__ == "__main__":
    main()
