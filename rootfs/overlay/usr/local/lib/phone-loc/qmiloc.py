# qmiloc: QMI LOC (location service 16) over QRTR, no libqmi or ModemManager.
# Used by phone-locd. Message ids from location_service_v02.h.
import os
import socket
import struct
import time
import urllib.request

LOC_SERVICE = 16
QRTR_PORT_CTRL = 0xFFFFFFFE
QRTR_TYPE_NEW_SERVER, QRTR_TYPE_NEW_LOOKUP = 4, 10
REQ, RESP, IND = 0, 2, 4

REG_EVENTS, START, STOP = 0x21, 0x22, 0x23
EV_POSITION, EV_SV_INFO, EV_NMEA = 0x24, 0x25, 0x26
EV_ENGINE_STATE, EV_FIX_SESSION = 0x2B, 0x2C
INJECT_PREDICTED_ORBITS = 0x35
INJECT_XTRA_DATA = 0xA7  # newer modems; 0x35 answers "not supported" (94)
INJECT_UTC_TIME, SET_ENGINE_LOCK = 0x38, 0x3A
INJECT_POSITION = 0x39  # TLV ids as libqmi's qmi-service-loc.json "Inject Position"
SET_NMEA_TYPES, SET_OPERATION_MODE = 0x3E, 0x4A

SESSION = {0: "success", 1: "in progress", 2: "general failure", 3: "timeout",
           4: "ended", 5: "bad parameter", 6: "phone offline", 7: "engine locked",
           8: "background engage error"}
SYSTEMS = {1: "gps", 2: "galileo", 3: "sbas", 4: "beidou", 5: "glonass",
           6: "beidou", 7: "qzss", 8: "navic"}
# Qualcomm's public XTRA servers (what the CAF/AOSP gps.conf points at). No account,
# no device data sent: a plain GET of a predicted-orbit file.
XTRA_URLS = ["https://path1.xtracloud.net/xtra3Mgrbeji.bin",
             "https://xtrapath1.izatcloud.net/xtra3grcej.bin",
             "https://xtrapath1.izatcloud.net/xtra3grc.bin"]
XTRA_MAX_AGE = 24 * 3600
XTRA_DIR = "/var/cache/phone-gnss"


def tlv(t, data):
    return struct.pack("<BH", t, len(data)) + data


def u8(v):
    return struct.pack("<B", v)


def u32(v):
    return struct.pack("<I", v)


def u64(v):
    return struct.pack("<Q", v)


def parse(b):
    res = {}
    while len(b) >= 3:
        t, n = struct.unpack("<BH", b[:3])
        res[t] = b[3:3 + n]
        b = b[3 + n:]
    return res


def lookup(service=LOC_SERVICE):
    s = socket.socket(socket.AF_QIPCRTR, socket.SOCK_DGRAM)
    s.settimeout(2)
    node = s.getsockname()[0] or 1
    s.sendto(struct.pack("<5I", QRTR_TYPE_NEW_LOOKUP, service, 0, 0, 0), (node, QRTR_PORT_CTRL))
    try:
        while True:
            data, _ = s.recvfrom(4096)
            cmd, svc, inst, n, p = struct.unpack("<5I", data[:20])
            if cmd != QRTR_TYPE_NEW_SERVER:
                continue
            if not (svc or inst or n or p):
                return None
            if svc == service:
                return n, p
    except socket.timeout:
        return None
    finally:
        s.close()


class Loc:
    def __init__(self, addr):
        self.addr = addr
        self.s = socket.socket(socket.AF_QIPCRTR, socket.SOCK_DGRAM)
        self.txn = 0
        self.backlog = []

    def fileno(self):
        return self.s.fileno()

    def close(self):
        self.s.close()

    def send(self, msgid, body=b""):
        self.txn = self.txn % 0xFFFF + 1
        self.s.sendto(struct.pack("<BHHH", REQ, self.txn, msgid, len(body)) + body, self.addr)
        return self.txn

    def recv(self, timeout):
        self.s.settimeout(max(0.01, timeout))
        try:
            data, _ = self.s.recvfrom(65536)
        except socket.timeout:
            return None
        typ, txn, msgid, n = struct.unpack("<BHHH", data[:7])
        return typ, txn, msgid, parse(data[7:7 + n])

    def request(self, msgid, body=b"", ind_wait=3.0):
        """Send a request. Return (ok, indication TLVs or error dict or None). LOC answers
        most requests twice: a response (accepted?) and an indication (done)."""
        txn = self.send(msgid, body)
        end = time.time() + 5
        accepted = False
        while time.time() < end:
            m = self.recv(end - time.time())
            if m is None:
                break
            typ, t, mid, tl = m
            if typ == RESP and t == txn:
                result, error = struct.unpack("<HH", tl.get(2, b"\0\0\0\0")[:4])
                if result != 0:
                    return False, {"error": error}
                accepted = True
                end = time.time() + ind_wait
            elif typ == IND and mid == msgid and accepted:
                status = struct.unpack("<I", tl[1][:4])[0] if 1 in tl else 0
                return status == 0, tl
            else:
                self.backlog.append(m)
        return accepted, None


def clear_engine_lock(loc):
    # lockType NONE (1), subType ALL_SUB (3), clientsConfig 0 (no client locked). The modem
    # boots with every client class locked (rmtfs serves NV read-only) and then answers
    # START with session status 7.
    ok, _ = loc.request(SET_ENGINE_LOCK, tlv(0x01, u32(1)) + tlv(0x10, u32(3)) + tlv(0x12, u64(0)))
    if not ok:
        ok, _ = loc.request(SET_ENGINE_LOCK, tlv(0x01, u32(1)))
    return ok


def delete_assist(loc):
    """Forget ephemeris, almanac, position and time (cold start), for TTFF tests only."""
    ok, _ = loc.request(0x44, tlv(0x01, u8(1)), ind_wait=2)
    return ok


def register(loc, nmea=True):
    mask = 0x01 | 0x02 | 0x80 | 0x100 | (0x04 if nmea else 0)
    body = tlv(0x01, u64(mask)) + tlv(0x10, b"HAL") + tlv(0x11, u32(1)) + tlv(0x12, u8(0))
    ok, _ = loc.request(REG_EVENTS, body, ind_wait=0.2)
    if not ok:
        loc.request(REG_EVENTS, tlv(0x01, u64(mask)), ind_wait=0.2)


def inject_time(loc):
    loc.request(INJECT_UTC_TIME, tlv(0x01, u64(int(time.time() * 1000))) + tlv(0x02, u32(2000)))


# Position sources (QmiLocPositionSource): 0 GNSS, 3 Wi-Fi, 6 other.
POS_SRC = {"gnss": 0, "wifi": 3, "other": 6}


def inject_position(loc, lat, lon, unc_m, src="other", reliability=2):
    """Tell the engine roughly where it is (a coarse position for a faster first fix). unc_m is the
    circular horizontal uncertainty at 68 % confidence. Returns True when the modem took it."""
    body = (tlv(0x10, struct.pack("<d", lat)) + tlv(0x11, struct.pack("<d", lon))
            + tlv(0x12, struct.pack("<f", float(unc_m))) + tlv(0x13, u8(68))
            + tlv(0x14, u32(reliability)) + tlv(0x1D, u32(POS_SRC.get(src, 6))))
    ok, _ = loc.request(INJECT_POSITION, body, ind_wait=2)
    return ok


def start_session(loc, interval_ms=1000):
    loc.request(SET_NMEA_TYPES, tlv(0x01, u32(0x1F)))  # GGA RMC GSV GSA VTG
    loc.request(SET_OPERATION_MODE, tlv(0x01, u32(4)))  # standalone
    body = (tlv(0x01, u8(1)) + tlv(0x10, u32(1)) + tlv(0x11, u32(3))
            + tlv(0x12, u32(1)) + tlv(0x13, u32(interval_ms)))
    ok, _ = loc.request(START, body, ind_wait=0.2)
    return ok


def stop_session(loc):
    try:
        loc.send(STOP, tlv(0x01, u8(1)))
    except OSError:
        pass


def clock_synced():
    return os.path.exists("/run/systemd/timesync/synchronized")


def xtra_paths():
    return [(u, os.path.join(XTRA_DIR, u.rsplit("/", 1)[1])) for u in XTRA_URLS]


def xtra_fresh():
    """Path of a cached XTRA file younger than a day, or None."""
    for _u, p in xtra_paths():
        try:
            if time.time() - os.path.getmtime(p) < XTRA_MAX_AGE and os.path.getsize(p) > 1024:
                return p
        except OSError:
            pass
    return None


def xtra_download():
    """Download the first XTRA file that works into the cache (blocking, run in a thread)."""
    os.makedirs(XTRA_DIR, exist_ok=True)
    for url, path in xtra_paths():
        try:
            with urllib.request.urlopen(url, timeout=15) as r:
                data = r.read()
            if len(data) < 1024:
                continue
            tmp = path + ".part"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
            return path
        except OSError:
            continue
    return None


def inject_xtra(loc, path):
    data = open(path, "rb").read()
    parts = [data[i:i + 1024] for i in range(0, len(data), 1024)]
    for msgid in (INJECT_XTRA_DATA, INJECT_PREDICTED_ORBITS):
        ok, ind = True, None
        for i, part in enumerate(parts, 1):
            body = (tlv(0x01, u32(len(data))) + tlv(0x02, struct.pack("<H", len(parts)))
                    + tlv(0x03, struct.pack("<H", i))
                    + tlv(0x04, struct.pack("<H", len(part)) + part)
                    + tlv(0x10, u32(0)))
            ok, ind = loc.request(msgid, body, ind_wait=2)
            if not ok:
                break
        if ok:
            return True
        if isinstance(ind, dict) and ind.get("error") == 94:
            continue  # message not supported here: try the older one
        break
    return False


def f32(tl, k):
    return round(struct.unpack("<f", tl[k][:4])[0], 2) if k in tl else None


def parse_position(tl):
    """Return None, or ("progress"|"fix", dict), or ("error", text)."""
    status = struct.unpack("<I", tl[1][:4])[0] if 1 in tl else None
    if status not in (0, 1):
        return "error", SESSION.get(status, str(status)), status
    if 0x10 not in tl or 0x11 not in tl:
        return None
    rec = {"lat": round(struct.unpack("<d", tl[0x10])[0], 7),
           "lon": round(struct.unpack("<d", tl[0x11])[0], 7),
           "accuracy_m": f32(tl, 0x12)}
    if status == 1:
        return "progress", rec, status
    rec.update(alt=f32(tl, 0x1B), speed_mps=f32(tl, 0x18), heading=f32(tl, 0x20),
               satellites=tl[0x2C][0] if 0x2C in tl and tl[0x2C] else None,
               time=struct.unpack("<Q", tl[0x25])[0] / 1000 if 0x25 in tl else None)
    return "fix", rec, status


def parse_sv(tl):
    # TLV 0x11: count byte, then 29-byte entries: valid mask, system, sv id, health, status,
    # info mask, elevation, azimuth, SNR (floats), one trailing byte. TLV 0x10 is the older
    # 28-byte form without the trailing byte.
    b, size = tl.get(0x11), 29
    if b is None:
        b, size = tl.get(0x10, b""), 28
    n = b[0] if b else 0
    sats = []
    for i in range(n):
        e = b[1 + size * i:1 + size * i + 28]
        if len(e) < 28:
            break
        _valid, system, svid, _health, sv_status, _mask, el, az, snr = struct.unpack("<IIHBIBfff", e)
        sats.append({"system": SYSTEMS.get(system, system), "id": svid, "snr": round(snr, 1),
                     "elevation": round(el), "azimuth": round(az),
                     "state": {1: "idle", 2: "search", 3: "track"}.get(sv_status, sv_status)})
    return sats
