#!/usr/bin/python3
# SPDX-License-Identifier: MIT
"""Tests for phone-pin's passcode logic (usr/local/sbin/phone-pin, docs/SECURITY.md "Passcode").

Runs on the phone as root (it needs libpam and libcrypt to load the module) but touches nothing real: every path
points into a temporary directory, /etc/shadow is a fake file, PAM is replaced by crypt() against that file, and
the boot clock and boot id are fakes the test moves. Run: sudo python3 ~/phone/shell/test/passcode_test.py
"""
import ctypes
import ctypes.util
import importlib.machinery
import importlib.util
import json
import os
import shutil
import sys
import tempfile

SRC = os.environ.get("PHONE_PIN", "/usr/local/sbin/phone-pin")
loader = importlib.machinery.SourceFileLoader("phone_pin", SRC)
spec = importlib.util.spec_from_loader("phone_pin", loader)
pp = importlib.util.module_from_spec(spec)
loader.exec_module(pp)

T = tempfile.mkdtemp(prefix="passcode-test-")
pp.DIR = T + "/var-lib-phone-lock"
pp.LEGACY = pp.DIR + "/state.json"
pp.FLAG = pp.DIR + "/pin-set"
pp.SDIR = T + "/home-phone-lock"
pp.STATE = pp.SDIR + "/state.json"
pp.SHADOW = T + "/shadow"
pp.YESCRYPT_COST = 5                      # fast for tests
os.makedirs(pp.DIR)
with open(pp.SHADOW, "w") as f:
    f.write("root:!*:1::::::\nphonepin:!*:20000::::::\n")

clock = {"boot": 1_000_000, "id": "boot-a", "wall": 1_800_000_000_000}
pp.boot_ms = lambda: clock["boot"]
pp.boot_id = lambda: clock["id"]
pp.wall_ms = lambda: clock["wall"]
_c = ctypes.CDLL(ctypes.util.find_library("crypt") or "libcrypt.so.2")   # the same lookup as phone-pin (Ubuntu ships .so.1)
_c.crypt.restype = ctypes.c_char_p
_c.crypt.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
pam_calls = {"n": 0}


def fake_pam(pin):
    pam_calls["n"] += 1
    h = pp.shadow_hash()
    return bool(pp.usable(h)) and _c.crypt(pin.encode(), h.encode()).decode() == h


def set_shadow(h):
    lines = open(pp.SHADOW).read().splitlines()
    out = []
    for ln in lines:
        p = ln.split(":")
        if p[0] == "phonepin":
            p[1] = h
        out.append(":".join(p))
    open(pp.SHADOW, "w").write("\n".join(out) + "\n")
    return True


pp.pam_check = fake_pam
pp.chpasswd_e = set_shadow
pp.lock_account = lambda: set_shadow("!" + (pp.shadow_hash() or "").lstrip("!"))
real_ensure = pp.ensure_sdir


def ensure_sdir():                        # no btrfs subvolume in the test dir
    if os.path.isdir(pp.SDIR):
        return False
    os.makedirs(pp.SDIR, mode=0o700)
    return True


pp.ensure_sdir = ensure_sdir

ok = fail = 0


def check(name, cond, extra=""):
    global ok, fail
    if cond:
        ok += 1
        print("ok  ", name)
    else:
        fail += 1
        print("FAIL", name, extra)


def h(req, uid=1000):
    return pp.handle({**req, "_uid": uid})


# ---- first start: migration from nothing ----
r = h({"op": "status"})
check("first status: no passcode", r["ok"] and r["pinSet"] is False and r["kind"] == "")
check("state dir made", os.path.isdir(pp.SDIR))

# ---- formats ----
check("3 digits refused", h({"op": "set", "pin": "123", "kind": "digits"})["code"] == "format")
check("7 digits as digits refused", h({"op": "set", "pin": "1234567", "kind": "digits"})["code"] == "format")
check("text with a newline refused", h({"op": "set", "pin": "abc\ndef", "kind": "text"})["code"] == "format")
check("text with a leading space refused", h({"op": "set", "pin": " abcd", "kind": "text"})["code"] == "format")
check("non-ASCII refused", h({"op": "set", "pin": "pässwort", "kind": "text"})["code"] == "format")
check("65 characters refused", h({"op": "set", "pin": "a" * 65, "kind": "text"})["code"] == "format")
check("unknown kind refused", h({"op": "set", "pin": "1234", "kind": "emoji"})["code"] == "format")

# ---- set 6 digits ----
r = h({"op": "set", "pin": "482916", "kind": "digits"})
check("set 6 digits", r["ok"] and r["pinSet"] and r["kind"] == "digits" and r["len"] == 6, r)
st = json.load(open(pp.STATE))
check("hash in the /home state equals shadow", st["hash"] == pp.shadow_hash() and st["hash"].startswith("$y$"))
check("pin-set flag present", os.path.exists(pp.FLAG))
check("no hash in the legacy mirror", "hash" not in json.load(open(pp.LEGACY)))
check("second set without old refused", h({"op": "set", "pin": "111111"}).get("code") == "pin")

# ---- verify, counting, waits ----
r = h({"op": "verify", "pin": "482916"})
check("right passcode", r["ok"] and r["fails"] == 0)
h({"op": "verify"}); h({"op": "verify", "pin": ""})
check("an empty try is not counted", h({"op": "status"})["fails"] == 0)
for i in range(1, 5):
    r = h({"op": "verify", "pin": "000000"})
check("4 wrong: no wait yet", r["code"] == "pin" and r["fails"] == 4 and r["retryMs"] == 0, r)
r = h({"op": "verify", "pin": "000000"})
check("5th wrong: 30 s wait", r["code"] == "pin" and r["fails"] == 5 and r["retryMs"] == 30000, r)
n = pam_calls["n"]
r = h({"op": "verify", "pin": "482916"})
check("during the wait even the right one is refused, PAM not run", r["code"] == "wait" and pam_calls["n"] == n, r)
clock["wall"] += 10 * 3600 * 1000          # a clock set forward does not end a wait
r = h({"op": "verify", "pin": "482916"})
check("wall clock forward: still waiting", r["code"] == "wait" and r["retryMs"] == 30000, r)
clock["boot"] += 30001
r = h({"op": "verify", "pin": "000000"})
check("6th wrong after the wait: 1 min", r["code"] == "pin" and r["retryMs"] == 60000, r)

# ---- a reboot restarts the wait in full ----
clock["boot"] += 50000                       # 10 s left
clock["id"], clock["boot"] = "boot-b", 5000  # reboot: new id, boot clock from zero
r = h({"op": "status"})
check("after a reboot the wait starts again in full", r["retryMs"] == 60000, r)
check("after a reboot the passcode is strong", r["strong"] == "boot")
clock["boot"] += 60001

# ---- a failure is counted before PAM runs (a check killed in PAM still counts) ----
def boom(_pin):
    raise SystemExit("killed during PAM")


pp.pam_check = boom
try:
    h({"op": "verify", "pin": "482916"})
except SystemExit:
    pass
pp.pam_check = fake_pam
st = json.load(open(pp.STATE))
check("killed during PAM: the failure was saved", st["fails"] == 7, st["fails"])
clock["boot"] += 3600 * 1000
r = h({"op": "verify", "pin": "482916"})
check("right passcode resets the count", r["ok"] and r["fails"] == 0, r)

# ---- the rollback: an old /etc/shadow and an old legacy state come back ----
good_hash = pp.shadow_hash()
set_shadow("!*")
os.unlink(pp.FLAG)
json.dump({"pinSet": False, "len": 0, "fails": 0}, open(pp.LEGACY, "w"))
r = h({"op": "status"})
check("rollback: passcode still set", r["pinSet"] and r["kind"] == "digits")
check("rollback: shadow restored", pp.shadow_hash() == good_hash)
check("rollback: flag restored", os.path.exists(pp.FLAG))
for i in range(5):
    h({"op": "verify", "pin": "999999"})
json.dump({"pinSet": True, "len": 6, "fails": 0}, open(pp.LEGACY, "w"))
r = h({"op": "status"})
check("rollback of the legacy file does not reset the count", r["fails"] == 5 and r["retryMs"] > 0, r)
clock["boot"] += 3600 * 1000
h({"op": "verify", "pin": "482916"})
set_shadow(pp.make_hash("111111"))   # an older passcode comes back
r = h({"op": "verify", "pin": "111111"})
check("an older passcode in a rolled back shadow does not work", r.get("code") == "pin", r)
check("and shadow is put back to the current one", pp.shadow_hash() == good_hash)
clock["boot"] += 3600 * 1000
h({"op": "verify", "pin": "482916"})

# ---- state file missing or broken (not first start): nothing weakened ----
os.unlink(pp.STATE)
r = h({"op": "status"})
check("state missing: passcode kept (from shadow)", r["pinSet"] and pp.shadow_hash() == good_hash, r)
check("state missing: a wait is armed", r["retryMs"] > 0, r)
open(pp.STATE, "w").write("{broken")
r = h({"op": "status"})
check("state broken: passcode kept", r["pinSet"], r)
clock["boot"] += 7200 * 1000
r = h({"op": "verify", "pin": "482916"})
check("after the armed wait the passcode works", r["ok"], r)
check("rebuilt state has the kind text (unknown length)", r["kind"] == "text", r)
r = h({"op": "set", "pin": "482916", "old": "482916", "kind": "digits"})
check("set again to digits", r["ok"] and r["kind"] == "digits" and r["len"] == 6, r)

# ---- policy windows on the boot clock ----
r = h({"op": "status"})
check("just entered: not strong", r["strong"] is None, r)
clock["wall"] -= 30 * 24 * 3600 * 1000      # a clock set back a month changes nothing
check("wall clock back: still not strong", h({"op": "status"})["strong"] is None)
clock["boot"] += 4 * 3600 * 1000 + 1
check("4 h on the boot clock: strong 4h", h({"op": "status"})["strong"] == "4h")
clock["boot"] += 72 * 3600 * 1000
check("72 h: strong 72h", h({"op": "status"})["strong"] == "72h")
h({"op": "verify", "pin": "482916"})

# ---- fingerprint ticket and grants ----
check("unlock with method pin refused", h({"op": "unlock", "method": "pin"})["code"] == "method")
check("unlock without a ticket refused", h({"op": "unlock", "method": "fingerprint"})["code"] == "ticket")
check("bio from the session refused", h({"op": "bio", "result": "match"})["code"] == "denied")
h({"op": "bio", "result": "match"}, uid=0)
r = h({"op": "unlock", "method": "fingerprint"})
check("unlock with a fresh ticket", r["ok"], r)
check("the ticket is single use", h({"op": "unlock", "method": "fingerprint"})["code"] == "ticket")
h({"op": "bio", "result": "match"}, uid=0)
clock["boot"] += 10001
check("a ticket older than 10 s is refused", h({"op": "unlock", "method": "fingerprint"})["code"] == "ticket")
h({"op": "bio", "result": "match"}, uid=0)
clock["id"] = "boot-c"
check("a ticket from another boot is refused (and strong boot)", h({"op": "unlock", "method": "fingerprint"})["code"] == "strong")
h({"op": "verify", "pin": "482916"})
before = h({"op": "status"})["bioFails"]
h({"op": "biofail"})
check("biofail from the session does nothing", h({"op": "status"})["bioFails"] == before)
for i in range(5):
    h({"op": "bio", "result": "nomatch"}, uid=0)
h({"op": "bio", "result": "match"}, uid=0)
r = h({"op": "unlock", "method": "fingerprint"})
check("5 misses: the passcode is required", r.get("code") == "strong" and r.get("reason") == "biometric", r)
h({"op": "verify", "pin": "482916"})
check("granted from the session refused", h({"op": "granted", "purpose": "fingerprints"})["code"] == "denied")
check("no grant yet", h({"op": "granted", "purpose": "fingerprints"}, uid=0)["granted"] is False)
check("grant with a wrong passcode refused", h({"op": "grant", "pin": "000000", "purpose": "fingerprints"})["code"] == "pin")
check("grant with an unknown purpose refused", h({"op": "grant", "pin": "482916", "purpose": "root"})["code"] == "op")
r = h({"op": "grant", "pin": "482916", "purpose": "fingerprints"})
check("grant opens the window", r["ok"] and h({"op": "granted", "purpose": "fingerprints"}, uid=0)["granted"])
check("granted with consume answers once", h({"op": "granted", "purpose": "fingerprints", "consume": True}, uid=0)["granted"]
      and h({"op": "granted", "purpose": "fingerprints"}, uid=0)["granted"] is False)
h({"op": "grant", "pin": "482916", "purpose": "fingerprints"})
clock["boot"] += 5 * 60 * 1000 + 1
check("the grant ends after 5 min", h({"op": "granted", "purpose": "fingerprints"}, uid=0)["granted"] is False)

# ---- confirm ("Confirm it's you"): never an unlock, same counters ----
h({"op": "verify", "pin": "482916"})
st0 = json.load(open(pp.STATE))
flag0 = os.path.exists(pp.FLAG)
shadow0 = open(pp.SHADOW).read()
clock["boot"] += 60 * 1000
clock["wall"] += 60 * 1000
check("confirm with an unknown method refused", h({"op": "confirm", "method": "pin", "pin": "482916"})["code"] == "method")
check("confirm by fingerprint without a ticket refused", h({"op": "confirm", "method": "fingerprint"})["code"] == "ticket")
h({"op": "bio", "result": "match"}, uid=0)
r = h({"op": "confirm", "method": "fingerprint"})
check("confirm by fingerprint with a fresh ticket", r["ok"] and r.get("confirmed") is True and r.get("method") == "fingerprint", r)
check("the confirm used the ticket", h({"op": "unlock", "method": "fingerprint"})["code"] == "ticket")
r = h({"op": "confirm", "method": "passcode", "pin": "482916"})
check("confirm by passcode", r["ok"] and r.get("confirmed") is True and r.get("method") == "passcode", r)
st1 = json.load(open(pp.STATE))
check("confirm never writes unlockAt or lastUnlockAt", st1["unlockAt"] == st0["unlockAt"] and st1["lastUnlockAt"] == st0["lastUnlockAt"], (st0, st1))
check("confirm leaves the flag and the shadow alone", os.path.exists(pp.FLAG) == flag0 and open(pp.SHADOW).read() == shadow0)
f0 = h({"op": "status"})["fails"]
r = h({"op": "confirm", "method": "passcode", "pin": "000000"})
check("a wrong confirm passcode is refused and counted on the same counter", r["code"] == "pin" and h({"op": "status"})["fails"] == f0 + 1, r)
for i in range(4):
    h({"op": "confirm", "method": "passcode", "pin": "00000%d" % i})
r = h({"op": "confirm", "method": "passcode", "pin": "482916"})
check("confirm passcode tries share verify's waits", r.get("code") == "wait" and r.get("retryMs", 0) > 0, r)
check("and verify sees the same wait", h({"op": "verify", "pin": "482916"}).get("code") == "wait")
clock["boot"] += 3 * 3600 * 1000
for i in range(5):
    h({"op": "bio", "result": "nomatch"}, uid=0)
h({"op": "bio", "result": "match"}, uid=0)
r = h({"op": "confirm", "method": "fingerprint"})
check("confirm by fingerprint honours strong (5 misses)", r.get("code") == "strong" and r.get("reason") == "biometric", r)
check("a failed confirm resets nothing", h({"op": "status"})["bioFails"] >= 5)
h({"op": "verify", "pin": "482916"})
h({"op": "remove", "pin": "482916"})
check("confirm with no passcode set refused", h({"op": "confirm", "method": "passcode", "pin": "482916"})["code"] == "nopin")
h({"op": "set", "pin": "482916", "kind": "digits"})

# ---- confirm mark: set with a counted passcode, never in status, gone with the passcode ----
f0 = h({"op": "status"})["fails"]
r = h({"op": "mark", "pin": "000000", "word": "otter"})
check("mark with a wrong passcode refused and counted", r["code"] == "pin" and h({"op": "status"})["fails"] == f0 + 1, r)
check("mark too long refused before the passcode check", h({"op": "mark", "pin": "482916", "word": "x" * 25})["code"] == "format")
st0 = json.load(open(pp.STATE))
r = h({"op": "mark", "pin": "482916", "word": "  blue\u202e otter\n "})
check("mark set (cleaned to plain text)", r["ok"] and h({"op": "mark-get"})["mark"] == "blue otter", r)
check("status says a mark is set but never the word", r.get("markSet") is True and "otter" not in json.dumps(h({"op": "status"})))
st1 = json.load(open(pp.STATE))
check("mark never unlocks (unlockAt, lastUnlockAt unchanged)", st1["unlockAt"] == st0["unlockAt"] and st1["lastUnlockAt"] == st0["lastUnlockAt"])
check("mark removed with an empty word", h({"op": "mark", "pin": "482916", "word": ""})["ok"] and h({"op": "mark-get"})["mark"] == "")
h({"op": "mark", "pin": "482916", "word": "otter"})
h({"op": "remove", "pin": "482916"})
check("removing the passcode removes the mark", h({"op": "mark-get"})["mark"] == "" and h({"op": "mark", "pin": "482916", "word": "x"})["code"] == "nopin")
h({"op": "set", "pin": "482916", "kind": "digits"})
check("a new passcode starts with no mark", h({"op": "mark-get"})["mark"] == "" and h({"op": "status"})["markSet"] is False)

# ---- alphanumeric ----
r = h({"op": "set", "pin": "Tr0mb0ne:Lake 9", "old": "482916", "kind": "text"})
check("set alphanumeric with colon and space", r["ok"] and r["kind"] == "text" and r["len"] == 0, r)
check("alphanumeric verifies", h({"op": "verify", "pin": "Tr0mb0ne:Lake 9"})["ok"])
check("case matters", h({"op": "verify", "pin": "tr0mb0ne:lake 9"})["code"] == "pin")
h({"op": "verify", "pin": "Tr0mb0ne:Lake 9"})
check("a too long guess counts as wrong", h({"op": "verify", "pin": "x" * 5000})["code"] == "pin")
h({"op": "verify", "pin": "Tr0mb0ne:Lake 9"})

# ---- remove and clear ----
check("remove with a wrong passcode refused", h({"op": "remove", "pin": "nope1"})["code"] == "pin")
r = h({"op": "remove", "pin": "Tr0mb0ne:Lake 9"})
check("remove", r["ok"] and r["pinSet"] is False and r.get("fingerprintsWipe"), r)
check("remove: shadow locked, flag gone", not pp.usable(pp.shadow_hash()) and not os.path.exists(pp.FLAG))
h({"op": "set", "pin": "1357", "kind": "digits"})
check("clear from the session refused", h({"op": "clear"})["code"] == "denied")
r = h({"op": "clear"}, uid=0)
check("clear as root", r["pinSet"] is False and not pp.usable(pp.shadow_hash()))
set_shadow(pp.make_hash("2468"))   # a rollback to a time with a passcode
r = h({"op": "status"})
check("rollback to an old passcode after clear: account locked again", r["pinSet"] is False and not pp.usable(pp.shadow_hash()), r)

shutil.rmtree(T)
print("%d ok, %d failed" % (ok, fail))
sys.exit(1 if fail else 0)
