#!/usr/bin/python3
"""End-to-end checks for fpjvd with the fake backend, on a private D-Bus (nothing on the real buses, no sensor).
Run on the phone as root:  python3 phone-seed/shell/test/fpjvd_test.py
Needs the installed /usr/local/sbin/fpjvd and /usr/local/libexec/fpjv-backend-fake (port/rootfs/overlay), or
FPJVD=... and FAKE=... pointing at copies. Also drives shell/fprint-helper.py against the same daemon.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import socket
import tempfile
import threading
import time


def skip(why):
    """A missing dependency is a skip with a reason, not a failure (CI runners have no sensor, fprintd or phone user)."""
    print("SKIP fpjvd_test: " + why)
    sys.exit(0)


try:
    import gi
    from gi.repository import Gio, GLib
except (ImportError, ValueError) as e:
    skip("PyGObject (python3-gi, gir1.2-glib-2.0) is not installed: " + str(e))

here = os.path.dirname(os.path.abspath(__file__))
FPJVD = os.environ.get("FPJVD", "/usr/local/sbin/fpjvd")
FAKE = os.environ.get("FAKE", "/usr/local/libexec/fpjv-backend-fake")
HELPER = os.path.join(here, "..", "fprint-helper.py")
BUS = "net.reactivated.Fprint"
DEV = "/net/reactivated/Fprint/Device/0"
DI = "net.reactivated.Fprint.Device"
OWN = ("/org/phone/Fpjvd", "org.phone.Fpjvd")
passed = failed = 0
if not shutil.which("dbus-daemon"):
    skip("dbus-daemon is not installed (it hosts the test's private bus)")
for _what, _path in (("fpjvd", FPJVD), ("the fake backend", FAKE)):
    if not os.path.exists(_path):
        skip(_what + " is not at " + _path + " (set FPJVD and FAKE to the overlay copies)")


def _phone_user():
    # The phone's account; on a PC or CI (no phoneuser) the user running the test plays it, so the daemon lets it in.
    import pwd
    try:
        pwd.getpwnam("phoneuser")
        return "phoneuser"
    except KeyError:
        return pwd.getpwuid(os.getuid()).pw_name


PHONE_USER = os.environ.get("FPJVD_TEST_USER") or _phone_user()
UID = str(__import__("pwd").getpwnam(PHONE_USER).pw_uid)     # the daemon keys prints by the user's uid (1000 on the phone, 1001 on a runner)


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("ok   " + name)
    else:
        failed += 1
        print("FAIL " + name + (" " + str(extra) if extra else ""))


def pump(secs=0.0):
    end = time.time() + secs
    ctx = GLib.MainContext.default()
    while ctx.iteration(False):
        pass
    while time.time() < end:
        ctx.iteration(False)
        time.sleep(0.01)


def wait(pred, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        pump()
        if pred():
            return True
        time.sleep(0.02)
    pump()
    return pred()


class Client:
    def __init__(self, addr):
        self.conn = Gio.DBusConnection.new_for_address_sync(
            addr, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
        self.sig = []        # (name, args)
        self.props = {}
        self.conn.signal_subscribe(BUS, DI, None, DEV, None, Gio.DBusSignalFlags.NONE,
                                   lambda c, s, p, i, n, a: self.sig.append((n, a.unpack())))
        self.conn.signal_subscribe(BUS, "org.freedesktop.DBus.Properties", "PropertiesChanged", DEV, None,
                                   Gio.DBusSignalFlags.NONE, lambda c, s, p, i, n, a: self.props.update(a.unpack()[1]))

    def call(self, path, iface, method, args=None, sig=None, timeout=15000):
        r = self.conn.call_sync(BUS, path, iface, method, GLib.Variant(sig, args) if sig else None, None,
                                Gio.DBusCallFlags.NONE, timeout, None)
        return r.unpack() if r else None

    def dev(self, method, args=None, sig=None):
        return self.call(DEV, DI, method, args, sig)

    def err(self, fn):
        try:
            fn()
        except GLib.Error as e:
            m = e.message
            return m.split("Error.")[-1].split(":")[0].strip() if "net.reactivated" in m else m
        return None

    def getprop(self, name, iface=DI, path=DEV):
        r = self.conn.call_sync(BUS, path, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (iface, name)),
                                None, Gio.DBusCallFlags.NONE, 5000, None)
        return r.unpack()[0]

    def results(self, name):
        return [a for n, a in self.sig if n == name]

    def close(self):
        self.conn.close_sync(None)


def start_bus(tmp):
    conf = os.path.join(tmp, "bus.conf")
    open(conf, "w").write("""<busconfig><type>session</type><listen>unix:path=%s/bus</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/><allow user="*"/></policy></busconfig>""" % tmp)
    p = subprocess.Popen(["dbus-daemon", "--config-file", conf, "--nofork"], stderr=subprocess.DEVNULL)
    for _ in range(100):
        if os.path.exists(tmp + "/bus"):
            break
        time.sleep(0.05)
    os.chmod(tmp, 0o755)
    os.chmod(tmp + "/bus", 0o777)
    return p, "unix:path=" + tmp + "/bus"


def start_daemon(addr, tmp, backend=FAKE, user=PHONE_USER, idle="2", pin_sock=None):
    pol = {"FPJVD_POLICY": "phone-pin", "FPJVD_PIN_SOCK": pin_sock} if pin_sock else {"FPJVD_POLICY": "none"}
    pol["FPJVD_HW"] = "0"         # never the real sensor supply or persist
    env = dict(os.environ, **pol, FPJVD_BUS="session", DBUS_SESSION_BUS_ADDRESS=addr, FPJVD_BACKEND=backend, FPJVD_DIR=tmp + "/state",
               FPJV_FAKE_DIR=tmp + "/fake", FPJVD_USER=user, FPJVD_IDLE=idle, FPJVD_EXIT_IDLE="60",
               FPJV_FAKE_OPEN_DELAY="0.2", FPJV_FAKE_CAPTURE_DELAY="0.1")
    p = subprocess.Popen([FPJVD], env=env, stderr=open(tmp + "/fpjvd.err", "a"))
    c = None
    for _ in range(100):
        try:
            c = Client(addr)
            c.call("/net/reactivated/Fprint/Manager", "net.reactivated.Fprint.Manager", "GetDevices", None, None)
            break
        except GLib.Error:
            time.sleep(0.1)
    return p, c


def children(pid):
    try:
        return subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout.split()
    except OSError:
        return []


def set_file(tmp, name, text):
    os.makedirs(tmp + "/fake", exist_ok=True)
    open(os.path.join(tmp, "fake", name), "w").write(text)


def enroll(c, tmp, finger, finger_early=False):
    """Run a whole enroll, touching after each event; returns the EnrollStatus list."""
    n0 = len(c.results("EnrollStatus"))
    c.dev("EnrollStart", (finger,), "(s)")
    if finger_early:
        c.call(OWN[0], OWN[1], "Finger")
    touched = 0
    for _ in range(40):
        if not finger_early or touched:
            if wait(lambda: c.props.get("finger-needed") is not None and c.getprop("finger-needed")):
                c.call(OWN[0], OWN[1], "Finger")
        evs = c.results("EnrollStatus")[n0:]
        wait(lambda: len(c.results("EnrollStatus")[n0:]) > touched, 5)
        touched = len(c.results("EnrollStatus")[n0:])
        evs = c.results("EnrollStatus")[n0:]
        if evs and evs[-1][1]:
            break
    return c.results("EnrollStatus")[n0:]


class FakePin:
    """A stand-in for phone-pin's socket: pinSet, one grant, and a log of what fpjvd asked (docs/SECURITY.md)."""

    def __init__(self, path):
        self.path, self.pin_set, self.grants, self.asked, self.down = path, True, 0, [], False
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(path)
        self.srv.listen(8)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            with c:
                buf = b""
                while b"\n" not in buf:
                    d = c.recv(4096)
                    if not d:
                        break
                    buf += d
                if self.down:
                    continue
                req = json.loads(buf.split(b"\n")[0])
                self.asked.append(req)
                op = req.get("op")
                if op == "status":
                    rep = {"ok": True, "pinSet": self.pin_set}
                elif op == "granted":
                    g = self.grants > 0
                    if g and req.get("consume"):
                        self.grants -= 1
                    rep = {"ok": True, "granted": g}
                elif op == "bio":
                    rep = {"ok": True}
                else:
                    rep = {"ok": False, "code": "op"}
                c.sendall((json.dumps(rep) + "\n").encode())

    def bios(self):
        return [a["result"] for a in self.asked if a.get("op") == "bio"]


def policy_tests():
    """fpjvd asks phone-pin as root: grants for enrol and delete, bio reports, no PIN means no fingerprints."""
    tmp = tempfile.mkdtemp(prefix="fpjvd-test-")
    os.makedirs(tmp + "/fake")
    bus, addr = start_bus(tmp)
    pin = FakePin(tmp + "/pin.sock")
    d, c = start_daemon(addr, tmp, pin_sock=tmp + "/pin.sock")
    try:
        c.dev("Claim", ("",), "(s)")
        check("policy: enrol without a grant is refused", c.err(lambda: c.dev("EnrollStart", ("right-thumb",), "(s)")) == "PermissionDenied")
        pin.grants = 1
        evs = enroll(c, tmp, "right-thumb")
        check("policy: enrol with a grant completes", evs and evs[-1][0] == "enroll-completed", evs)
        check("policy: the grant was used up", pin.grants == 0 and any(a.get("consume") for a in pin.asked if a.get("op") == "granted"))
        check("policy: a second enrol needs a new grant", c.err(lambda: c.dev("EnrollStart", ("right-index-finger",), "(s)")) == "PermissionDenied")
        # verify: a match and a miss are both reported to phone-pin before the signal
        set_file(tmp, "verify", "match\nnomatch\n")
        for want in ("verify-match", "verify-no-match"):
            n0 = len(c.results("VerifyStatus"))
            c.dev("VerifyStart", ("any",), "(s)")
            wait(lambda: c.getprop("finger-needed"))
            c.call(OWN[0], OWN[1], "FingerAt", (540, 2182), "(qq)")
            wait(lambda: len(c.results("VerifyStatus")) > n0)
            got = c.results("VerifyStatus")[n0:]
            check("policy: %s reaches the client" % want, got and got[-1][0] == want, got)
            c.dev("VerifyStop")
        check("policy: phone-pin heard match then miss", pin.bios()[-2:] == ["match", "nomatch"], pin.bios())
        # delete needs a grant (not used up)
        check("policy: delete without a grant is refused", c.err(lambda: c.dev("DeleteEnrolledFinger", ("right-thumb",), "(s)")) == "PermissionDenied")
        # no PIN set: no verify, and delete works without a grant
        pin.pin_set = False
        check("policy: no PIN, no verify", c.err(lambda: c.dev("VerifyStart", ("any",), "(s)")) == "PermissionDenied")
        pin.pin_set = True
        # phone-pin down: fail closed
        pin.down = True
        pin.grants = 1
        check("policy: phone-pin down refuses enrol", c.err(lambda: c.dev("EnrollStart", ("left-thumb",), "(s)")) == "PermissionDenied")
        check("policy: phone-pin down refuses verify", c.err(lambda: c.dev("VerifyStart", ("any",), "(s)")) == "PermissionDenied")
        pin.down = False
        c.dev("Release")
        # PIN removed while a print is stored: the next open wipes it
        pin.pin_set = False
        time.sleep(3.5)          # FPJVD_IDLE 2: the backend closes
        c.dev("Claim", ("",), "(s)")
        try:
            c.dev("DeleteEnrolledFinger", ("right-thumb",), "(s)")     # allowed with no PIN; opens the backend
        except GLib.Error:
            pass
        wait(lambda: not any(json.load(open(tmp + "/state/fingers.json"))["users"].values()), 6)
        st = json.load(open(tmp + "/state/fingers.json"))
        check("policy: no PIN wipes stored prints at open", not any(st["users"].values()), st["users"])
        c.dev("Release")
    finally:
        try:
            c and c.close()
        except Exception:
            pass
        d.send_signal(signal.SIGTERM)
        try:
            d.wait(timeout=20)
        except subprocess.TimeoutExpired:
            d.kill()
        bus.terminate()
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    tmp = tempfile.mkdtemp(prefix="fpjvd-test-")
    os.makedirs(tmp + "/fake")
    bus, addr = start_bus(tmp)
    d, c = start_daemon(addr, tmp)
    other = None
    try:
        up = d.poll() is None and c is not None and c.err(lambda: c.call("/net/reactivated/Fprint/Manager", "net.reactivated.Fprint.Manager", "GetDevices")) is None
        check("daemon owns the name", up, open(tmp + "/fpjvd.err").read()[-600:])
        if not up:
            sys.exit(1)       # the cleanup below still runs; nothing else can be checked without the daemon
        M = "/net/reactivated/Fprint/Manager"
        MI = "net.reactivated.Fprint.Manager"
        check("GetDefaultDevice", c.call(M, MI, "GetDefaultDevice") == (DEV,))
        check("GetDevices", c.call(M, MI, "GetDevices") == ([DEV],))
        check("name property", "JV0301" in c.getprop("name"))
        check("scan-type press", c.getprop("scan-type") == "press")
        check("stages default before the first open", c.getprop("num-enroll-stages") == 6)
        check("finger-needed false", c.getprop("finger-needed") is False and c.getprop("finger-present") is False)
        check("no children before use", children(d.pid) == [])
        check("list empty is NoEnrolledPrints", c.err(lambda: c.dev("ListEnrolledFingers", ("",), "(s)")) == "NoEnrolledPrints")
        check("Finger with nothing running is false", c.call(OWN[0], OWN[1], "Finger") == (False,))
        check("MaxPrints", c.getprop("MaxPrints", OWN[1], OWN[0]) == 5)

        # claims
        check("EnrollStart needs a claim", c.err(lambda: c.dev("EnrollStart", ("left-thumb",), "(s)")) == "ClaimDevice")
        c.dev("Claim", ("",), "(s)")
        other = Client(addr)
        check("second claimant gets AlreadyInUse", other.err(lambda: other.dev("Claim", ("",), "(s)")) == "AlreadyInUse")
        check("other cannot release", other.err(lambda: other.dev("Release")) == "ClaimDevice")
        check("bad finger name", c.err(lambda: c.dev("EnrollStart", ("left-toe",), "(s)")) == "InvalidFingername")
        check("another user's prints refused", c.err(lambda: c.dev("ListEnrolledFingers", ("root",), "(s)")) == "PermissionDenied")

        # enroll with the touch trigger sent only after need-finger
        evs = enroll(c, tmp, "left-index-finger")
        names = [e[0] for e in evs]
        check("enroll sequence", names == ["enroll-stage-passed", "enroll-retry-scan", "enroll-stage-passed", "enroll-stage-passed",
                                           "enroll-remove-and-retry", "enroll-stage-passed", "enroll-completed"], names)
        check("only the last status is done", [e[1] for e in evs] == [False] * 6 + [True])
        check("stages learned from the backend", c.getprop("num-enroll-stages") == 5)
        check("print listed", c.dev("ListEnrolledFingers", ("",), "(s)") == (["left-index-finger"],))
        st = json.load(open(tmp + "/state/fingers.json"))
        check("fingers.json maps the name", st["users"][UID].get("left-index-finger") == 1 and st["stages"] == 5, st)
        check("fingers.json is 0600", oct(os.stat(tmp + "/state/fingers.json").st_mode & 0o777) == "0o600")
        c.dev("EnrollStop")
        check("EnrollStop again is NoActionInProgress", c.err(lambda: c.dev("EnrollStop")) == "NoActionInProgress")

        # enroll with the finger arriving before the backend asked for it (queued), and a scripted failure
        c.sig.clear()
        c.dev("EnrollStart", ("right-thumb",), "(s)")
        check("Finger queued while opening", c.call(OWN[0], OWN[1], "Finger") == (True,))
        check("first status without waiting for need-finger", wait(lambda: len(c.results("EnrollStatus")) >= 1) and c.results("EnrollStatus")[0][0] == "enroll-stage-passed")
        c.dev("EnrollStop")
        check("cancelled enroll leaves no name", "right-thumb" not in json.load(open(tmp + "/state/fingers.json"))["users"][UID])
        set_file(tmp, "enroll", "fail\n")
        c.sig.clear()
        c.dev("EnrollStart", ("right-thumb",), "(s)")
        wait(lambda: c.getprop("finger-needed"))
        c.call(OWN[0], OWN[1], "Finger")
        check("scripted failure", wait(lambda: c.results("EnrollStatus") == [("enroll-failed", True)]), c.results("EnrollStatus"))
        c.dev("EnrollStop")
        starts = open(tmp + "/fpjvd.err").read().count("backend started")
        c.dev("EnrollStart", ("right-thumb",), "(s)")
        wait(lambda: c.getprop("finger-needed"))
        check("after a failed enrol the next operation gets a fresh backend", open(tmp + "/fpjvd.err").read().count("backend started") > starts)
        c.dev("EnrollStop")

        # a second finger, then verify
        evs = enroll(c, tmp, "right-index-finger", finger_early=False)
        check("second finger enrolled", evs[-1] == ("enroll-completed", True))
        check("two prints", sorted(c.dev("ListEnrolledFingers", ("",), "(s)")[0]) == ["left-index-finger", "right-index-finger"])
        c.dev("EnrollStop")

        def verify(finger, script=None):
            c.sig.clear()
            if script is not None:
                set_file(tmp, "verify", script)
            c.dev("VerifyStart", (finger,), "(s)")
            got = []
            for _ in range(10):
                wait(lambda: c.props.get("finger-needed") is not None and c.getprop("finger-needed"), 5)
                c.call(OWN[0], OWN[1], "Finger")
                n = len(got)
                wait(lambda: len(c.results("VerifyStatus")) > n, 5)
                got = c.results("VerifyStatus")
                if got and got[-1][1]:
                    break
            c.dev("VerifyStop")
            return got
        check("verify match", verify("any", "match\n") == [("verify-match", True)])
        check("VerifyFingerSelected any", c.results("VerifyFingerSelected") == [("any",)])
        check("verify no-match", verify("any", "nomatch\n") == [("verify-no-match", True)])
        check("retry then match", verify("any", "retry\nremove\nmatch\n") == [("verify-retry-scan", False), ("verify-remove-and-retry", False), ("verify-match", True)])
        check("backend error", verify("any", "error\n") == [("verify-unknown-error", True)])
        check("a different finger's match is no-match for a named finger", verify("left-index-finger", "match:2\n") == [("verify-no-match", True)])
        check("named finger match", verify("left-index-finger", "match:1\n") == [("verify-match", True)])
        check("verify of an unenrolled finger", c.err(lambda: c.dev("VerifyStart", ("left-thumb",), "(s)")) == "NoEnrolledPrints")
        check("a template without a name is no-match", verify("any", "match:99\n") == [("verify-no-match", True)])

        # delete
        c.dev("DeleteEnrolledFinger", ("left-index-finger",), "(s)")
        check("per-finger delete", c.dev("ListEnrolledFingers", ("",), "(s)") == (["right-index-finger"],))
        check("backend template gone", json.load(open(tmp + "/fake/templates.json"))["groups"][UID] == [2])
        check("delete a missing finger", c.err(lambda: c.dev("DeleteEnrolledFinger", ("left-index-finger",), "(s)")) == "NoEnrolledPrints")
        c.dev("DeleteEnrolledFingers2")
        check("delete all", c.err(lambda: c.dev("ListEnrolledFingers", ("",), "(s)")) == "NoEnrolledPrints")
        check("backend empty", json.load(open(tmp + "/fake/templates.json"))["groups"][UID] == [])

        # idle close: the backend stops and the sensor would be off
        c.dev("Release")
        check("backend running before the idle timeout", len(children(d.pid)) == 1)
        time.sleep(3.5)
        check("backend closed after the idle timeout", children(d.pid) == [])
        check("daemon still up", d.poll() is None)

        # open failure surfaces as an error status, not a hang
        set_file(tmp, "open", "fail\n")
        # no prints now: enroll first, so open "fail" only after a successful enroll
        set_file(tmp, "open", "")
        c.dev("Claim", ("",), "(s)")
        evs = enroll(c, tmp, "left-thumb")
        c.dev("EnrollStop")
        c.dev("Release")
        time.sleep(3.5)
        set_file(tmp, "open", "fail\n")
        c.dev("Claim", ("",), "(s)")
        c.sig.clear()
        c.dev("VerifyStart", ("any",), "(s)")
        check("open failure gives verify-unknown-error", wait(lambda: c.results("VerifyStatus") == [("verify-unknown-error", True)]), c.results("VerifyStatus"))
        c.dev("VerifyStop")
        set_file(tmp, "open", "")
        # the backend dies by itself in the middle of an operation
        set_file(tmp, "open", "fatal\n")
        c.sig.clear()
        c.dev("VerifyStart", ("any",), "(s)")
        check("fatal backend error ends the op", wait(lambda: len(c.results("VerifyStatus")) == 1 and c.results("VerifyStatus")[0][1]), c.results("VerifyStatus"))
        c.dev("VerifyStop")
        set_file(tmp, "open", "")

        # claimant vanishes
        c.dev("Release")
        gone = Client(addr)
        gone.dev("Claim", ("",), "(s)")
        gone.dev("VerifyStart", ("any",), "(s)")
        check("claimed by the other client", c.err(lambda: c.dev("Claim", ("",), "(s)")) == "AlreadyInUse")
        gone.close()
        check("claim released when the client leaves the bus", wait(lambda: c.err(lambda: (c.dev("Claim", ("",), "(s)"), c.dev("Release"))) is None, 6))
        other.close()

        # callers that are not root or the phone user
        if shutil.which("setpriv") and os.geteuid() == 0:     # switching to another uid needs root
            code = ("import gi\nfrom gi.repository import Gio, GLib\nc=Gio.DBusConnection.new_for_address_sync(%r, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT|Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)\n"
                    "try:\n c.call_sync('net.reactivated.Fprint','/net/reactivated/Fprint/Manager','net.reactivated.Fprint.Manager','GetDefaultDevice',None,None,0,5000,None); print('allowed')\n"
                    "except GLib.Error as e: print(e.message)\n") % addr
            r = subprocess.run(["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "python3", "-c", code], capture_output=True, text=True)
            check("an unrelated uid is refused", "PermissionDenied" in r.stdout, r.stdout + r.stderr)

        # fprint-helper against the same daemon (the real client of this API)
        henv = dict(os.environ, DBUS_SYSTEM_BUS_ADDRESS=addr, USER=PHONE_USER)

        def helper(*a):
            return subprocess.Popen(["python3", HELPER, *a], env=henv, stdout=subprocess.PIPE, text=True)

        def helper_json(*a):
            r = subprocess.run(["python3", HELPER, *a], env=henv, capture_output=True, text=True, timeout=30)
            return json.loads(r.stdout.strip().splitlines()[-1])

        s = helper_json("status")
        check("helper status: available, no prints", s.get("available") is True and s.get("enrolled") == [] or s.get("enrolled") == ["left-thumb"], s)
        c.dev("Claim", ("",), "(s)")
        c.dev("DeleteEnrolledFingers2")
        c.dev("Release")
        s = helper_json("status")
        check("helper status fields", s.get("available") and s["stages"] == 5 and s["scanType"] == "press" and s["enrolled"] == [], s)
        p = helper("enroll", "left-middle-finger")
        lines = []
        time.sleep(1.0)
        # the page's job: touch after every step until done
        end = time.time() + 30
        sent = 0
        import select
        while time.time() < end:
            if select.select([p.stdout], [], [], 0.0)[0]:
                ln = p.stdout.readline()
                if not ln:
                    break
                o = json.loads(ln)
                lines.append(o)
                if o.get("done"):
                    break
                sent = 0
            elif sent == 0 or time.time() - sent > 2.0:
                c.call(OWN[0], OWN[1], "Finger")
                sent = time.time()
            time.sleep(0.05)
        p.wait(timeout=10)
        check("helper enroll finishes", lines and lines[-1]["result"] == "enroll-completed" and lines[-1]["done"], lines[-3:])
        check("helper counted stages", lines and lines[-1]["stage"] == 5 and lines[-1]["of"] == 5, lines[-1:])
        s = helper_json("status")
        check("helper sees the print", s["enrolled"] == ["left-middle-finger"], s)
        set_file(tmp, "verify", "retry\nmatch\n")
        p = helper("verify")
        lines = []
        end = time.time() + 20
        sent = 0
        while time.time() < end:
            if select.select([p.stdout], [], [], 0.0)[0]:
                ln = p.stdout.readline()
                if not ln:
                    break
                o = json.loads(ln)
                lines.append(o)
                if o.get("done"):
                    break
                sent = 0
            elif sent == 0 or time.time() - sent > 1.5:
                c.call(OWN[0], OWN[1], "Finger")
                sent = time.time()
            time.sleep(0.05)
        p.wait(timeout=10)
        check("helper verify retry then match", [l["result"] for l in lines] == ["verify-retry-scan", "verify-match"], lines)
        d1 = helper_json("delete", "left-middle-finger")
        check("helper per-finger delete", d1 == {"ok": True}, d1)
        check("helper delete when nothing is left", helper_json("delete", "all").get("ok") is False)
        # a helper killed mid-enroll releases the claim
        p = helper("enroll", "left-thumb")
        time.sleep(1.2)
        p.send_signal(signal.SIGTERM)
        p.wait(timeout=10)
        check("SIGTERM to the helper frees the device", c.err(lambda: (c.dev("Claim", ("",), "(s)"), c.dev("Release"))) is None)
    finally:
        for x in (c, other):
            try:
                x and x.close()
            except Exception:
                pass
        d.send_signal(signal.SIGTERM)
        try:
            d.wait(timeout=20)
        except subprocess.TimeoutExpired:
            d.kill()
        bus.terminate()
        shutil.rmtree(tmp, ignore_errors=True)

    # no backend installed: no device
    tmp = tempfile.mkdtemp(prefix="fpjvd-test-")
    bus, addr = start_bus(tmp)
    d, c = start_daemon(addr, tmp, backend=tmp + "/missing")
    try:
        check("no backend means NoSuchDevice", c.err(lambda: c.call("/net/reactivated/Fprint/Manager", "net.reactivated.Fprint.Manager", "GetDefaultDevice")) == "NoSuchDevice")
    finally:
        c.close()
        d.send_signal(signal.SIGTERM)
        d.wait(timeout=20)
        bus.terminate()
        shutil.rmtree(tmp, ignore_errors=True)
    policy_tests()
    print("%d passed, %d failed" % (passed, failed))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
