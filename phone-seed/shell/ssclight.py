#!/usr/bin/python3
# Tell the sensor DSP (SLPI) the panel brightness, so the under-display light sensor can take the
# panel's own light out of its reading. Used by shell/autobright.py; also a small CLI for tests.
#
# The front light sensor (TCS3701 behind the OLED) is published by the SLPI as the "wise_light" data
# type (5 floats per event: lux, sample period in ms, clear channel, a counter, 0). Its driver picks a low
# or high brightness algorithm and subtracts the panel's light from the brightness it was last told.
# Stock Android sends it with every backlight change (sensors.ssc.so,
# wise_light::send_lcd_info_request): a request with message id 1808 (SNS_OPLUS_IFACE_MSGID_LIGHT_LEVEL)
# to the wise_light sensor, payload sns_light_level_data {1: float brightness}, raw DBV.
# shell/autobright.py sends only 0, once per screen-on, rate-limited: told true levels the DSP's high brightness algorithm over-reads badly, and test rounds of many such
# messages ended in an SLPI crash (2026-10-19 21:29). The value is global and lasts until the SLPI
# restarts. Untold, the reading follows the screen (140 lux at DBV 281, 1147 at 2500, same room).
# Hardware facts decoded from the phone's own stock files (allowed, port/logs/night/brightness-1019e.md);
# no stock code is used.
#
# Transport: QMI over QRTR (AF_QIPCRTR) to the SSC service (400) on the SLPI, the same framing libssc
# uses. PanelLight opens a socket per message and closes it after the reply.
import os
import socket
import struct
import sys

SSC_SERVICE = 400
QRTR_PORT_CTRL = 0xFFFFFFFE
QRTR_TYPE_NEW_SERVER = 4
QRTR_TYPE_NEW_LOOKUP = 10
SUID_LOOKUP = (0xABABABABABABABAB, 0xABABABABABABABAB)   # the SUID of the SUID lookup sensor
MSG_SUID_REQ = 512
MSG_SUID_EVENT = 768
MSG_LIGHT_LEVEL = 1808
MSG_ON_CHANGE = 514
MSG_SENSOR_EVENT = 1025


# ---- protobuf, the few wire types needed ----------------------------------------------------
def _varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _key(field, wtype):
    return _varint(field << 3 | wtype)


def _len(field, data):
    return _key(field, 2) + _varint(len(data)) + data


def _fixed32(field, v):
    return _key(field, 5) + struct.pack("<I", v)


def _fixed64(field, v):
    return _key(field, 1) + struct.pack("<Q", v)


def _float(field, v):
    return _key(field, 5) + struct.pack("<f", v)


def _vint(field, v):
    return _key(field, 0) + _varint(v)


def _fields(b):
    """Yield (field, wire type, value) of one protobuf message."""
    i = 0
    while i < len(b):
        k, i = _rvarint(b, i)
        f, t = k >> 3, k & 7
        if t == 0:
            v, i = _rvarint(b, i)
        elif t == 1:
            v, i = b[i:i + 8], i + 8
        elif t == 5:
            v, i = b[i:i + 4], i + 4
        elif t == 2:
            n, i = _rvarint(b, i)
            v, i = b[i:i + n], i + n
        else:
            return
        yield f, t, v


def _rvarint(b, i):
    v = s = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7F) << s
        s += 7
        if not c & 0x80:
            return v, i


def _request(suid, msg_id, payload=b"", stream=False):
    """sns_client_request_msg: suid, msg_id, suspend config (APSS, no wakeup), sns_std_request."""
    req = _len(1, _vint(1, 0) + _vint(2, 0)) if not stream else b""   # batch spec 0, 0 like stock
    if payload:
        req += _len(2, payload)
    return (_len(1, _fixed64(1, suid[0]) + _fixed64(2, suid[1])) + _fixed32(2, msg_id)
            + _len(3, _vint(1, 1) + _vint(2, 1)) + _len(4, req))


class SSC:
    """A QMI client of the SSC service over QRTR."""

    def __init__(self, timeout=2.0):
        self.timeout = timeout
        self.sock = socket.socket(socket.AF_QIPCRTR, socket.SOCK_DGRAM)
        self.sock.settimeout(timeout)
        self.txn = 0
        self.addr = self._lookup()

    def fileno(self):
        return self.sock.fileno()

    def close(self):
        self.sock.close()

    def _lookup(self):
        node = self.sock.getsockname()[0]
        self.sock.sendto(struct.pack("<5I", QRTR_TYPE_NEW_LOOKUP, SSC_SERVICE, 0, 0, 0),
                         (node, QRTR_PORT_CTRL))
        found = None
        while True:
            data, _ = self.sock.recvfrom(64)
            cmd, svc, inst, n, port = struct.unpack("<5I", data[:20])
            if cmd != QRTR_TYPE_NEW_SERVER or (svc, inst, n, port) == (0, 0, 0, 0):
                break
            if svc == SSC_SERVICE and found is None:
                found = (n, port)
        if found is None:
            raise OSError("no SSC service on QRTR")
        return found

    def send(self, client_msg):
        """QMI request 0x20 (Control): TLV 0x01 = u16 length + sns_client_request_msg, TLV 0x10 = large."""
        self.txn = (self.txn + 1) & 0xFFFF or 1
        data = struct.pack("<H", len(client_msg)) + client_msg
        tlvs = struct.pack("<BHB", 0x10, 1, 1) + struct.pack("<BH", 0x01, len(data)) + data
        self.sock.sendto(struct.pack("<BHHH", 0, self.txn, 0x20, len(tlvs)) + tlvs, self.addr)

    def recv(self):
        """One QMI message: (type, msg id, {tlv type: bytes})."""
        data, _ = self.sock.recvfrom(65536)
        mtype, _txn, mid, tlen = struct.unpack("<BHHH", data[:7])
        tlvs, i = {}, 7
        while i + 3 <= 7 + tlen and i + 3 <= len(data):
            t, n = struct.unpack("<BH", data[i:i + 3])
            tlvs[t] = data[i + 3:i + 3 + n]
            i += 3 + n
        return mtype, mid, tlvs

    def drain(self):
        """Read and drop whatever is queued (replies to fire and forget requests)."""
        self.sock.setblocking(False)
        try:
            while True:
                self.sock.recv(65536)
        except (BlockingIOError, InterruptedError):
            pass
        finally:
            self.sock.settimeout(self.timeout)

    def events(self, mtype, _mid, tlvs):
        """(suid, [(msg id, payload)]) of an indication, or None."""
        if mtype != 4 or 0x02 not in tlvs:
            return None
        body = tlvs[0x02][2:]
        suid, evs = None, []
        for f, t, v in _fields(body):
            if f == 1 and t == 2:
                d = {ff: vv for ff, _, vv in _fields(v)}
                suid = (struct.unpack("<Q", d.get(1, b"\0" * 8))[0], struct.unpack("<Q", d.get(2, b"\0" * 8))[0])
            elif f == 2 and t == 2:
                d = {ff: vv for ff, _, vv in _fields(v)}
                evs.append((struct.unpack("<I", d.get(1, b"\0" * 4))[0], d.get(3, b"")))
        return suid, evs

    def find(self, data_type):
        """SUID of the first sensor of this data type."""
        self.send(_request(SUID_LOOKUP, MSG_SUID_REQ, _len(1, data_type.encode()) + _vint(2, 0) + _vint(3, 1),
                           stream=True))
        for _ in range(8):
            got = self.events(*self.recv())
            if not got:
                continue
            for mid, payload in got[1]:
                if mid != MSG_SUID_EVENT:
                    continue
                for f, t, v in _fields(payload):
                    if f == 2 and t == 2:
                        d = {ff: vv for ff, _, vv in _fields(v)}
                        return struct.unpack("<Q", d[1])[0], struct.unpack("<Q", d[2])[0]
                return None
        return None


def slpi_running():
    """True when remoteproc reports the SLPI running (not crashed or recovering)."""
    import glob
    for d in glob.glob("/sys/class/remoteproc/remoteproc*"):
        try:
            with open(d + "/name") as f:
                if f.read().strip() != "slpi":
                    continue
            with open(d + "/state") as f:
                return f.read().strip() == "running"
        except OSError:
            pass
    return False


class PanelLight:
    """One light-level hint to the SLPI at a time: open, (look up the SUID once), send one message,
    wait at most TIMEOUT for the reply, close. Never raises, never loops; the caller rate-limits."""

    TIMEOUT = 0.5

    def __init__(self):
        self.suid = None          # cached for the life of the process; looked up again after a failure

    def send(self, dbv):
        if not slpi_running():
            return False
        ssc = None
        try:
            ssc = SSC(timeout=self.TIMEOUT)
            if self.suid is None:
                self.suid = ssc.find("wise_light")
                if self.suid is None:
                    raise OSError("no wise_light sensor")
            ssc.send(_request(self.suid, MSG_LIGHT_LEVEL, _float(1, float(dbv))))
            mtype, mid, tlvs = ssc.recv()
            ok = mtype == 2 and mid == 0x20 and tlvs.get(0x02, b"\xff")[:2] == b"\0\0"
            if not ok:
                self.suid = None
            return ok
        except (OSError, ValueError, struct.error) as e:
            print("<7>ssclight: %s" % e, flush=True)
            self.suid = None
            return False
        finally:
            if ssc is not None:
                ssc.close()


def _watch(seconds, dbv=None):
    """CLI: stream wise_light for SECONDS and print its floats; send DBV first if given."""
    import time
    s = SSC()
    suid = s.find("wise_light")
    if dbv is not None:
        s.send(_request(suid, MSG_LIGHT_LEVEL, _float(1, float(dbv))))
    s.send(_request(suid, MSG_ON_CHANGE, stream=True))
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            got = s.events(*s.recv())
        except socket.timeout:
            continue
        for mid, payload in (got[1] if got else []):
            if mid == MSG_SENSOR_EVENT:
                fl = []
                for f, t, v in _fields(payload):
                    if f == 1 and t == 2:
                        fl += struct.unpack("<%df" % (len(v) // 4), v)
                    elif f == 1 and t == 5:
                        fl.append(struct.unpack("<f", v)[0])
                print("%.3f %s" % (time.monotonic(), " ".join("%.1f" % x for x in fl)), flush=True)
    s.close()   # closing the client ends its stream


if __name__ == "__main__":
    # ssclight.py send DBV            tell the SLPI the panel brightness (one message)
    # ssclight.py watch SECONDS [DBV] print wise_light events (lux period clear count brightness)
    if len(sys.argv) >= 3 and sys.argv[1] == "send":
        p = PanelLight()
        sys.exit(0 if p.send(int(sys.argv[2])) else 1)
    if len(sys.argv) >= 3 and sys.argv[1] == "watch":
        _watch(float(sys.argv[2]), int(sys.argv[3]) if len(sys.argv) > 3 else None)
        sys.exit(0)
    print("usage: ssclight.py send DBV | watch SECONDS [DBV]", file=sys.stderr)
    sys.exit(2)
