#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""phone-pin op "vault-kek" (Passwords, #996) on any machine: libpam and libcrypt are stubbed, PAM is a fixed passcode,
the state is in memory and the pepper in a temp dir. On the phone, passcode_test.py covers phone-pin with real PAM.
Run: PHONE_PIN=<path to phone-pin> python3 vaultkek_test.py"""
import base64, ctypes, ctypes.util, importlib.machinery, importlib.util, os, stat, sys, tempfile

real_cdll = ctypes.CDLL
class Fake:
    def __getattr__(self, n): return lambda *a, **k: 0
ctypes.CDLL = lambda name, *a, **k: Fake() if name and any(x in str(name) for x in ("pam", "crypt", "libc.so")) else real_cdll(name, *a, **k)
ctypes.util.find_library = lambda n: None
SRC = os.environ.get("PHONE_PIN", "/usr/local/sbin/phone-pin")
loader = importlib.machinery.SourceFileLoader("phone_pin", SRC)
spec = importlib.util.spec_from_loader("phone_pin", loader)
pp = importlib.util.module_from_spec(spec)
loader.exec_module(pp)
ctypes.CDLL = real_cdll

T = tempfile.mkdtemp(prefix="vaultkek-")
pp.SDIR = T + "/home-phone-lock"
pp.VAULT_PEPPER = pp.SDIR + "/vault-pepper"
pp.ensure_sdir = lambda: os.makedirs(pp.SDIR, exist_ok=True)
pp.fsync_dir = lambda d: None
PIN = "482915"
state = {"pinSet": True, "fails": 0, "waitMs": 0, "waitBoot": "", "waitFrom": 0, "bioFails": 0, "unlockAt": 111, "lastUnlockAt": 222, "kind": "digits", "len": 6}
pp.load = lambda: state
pp.save = lambda s, sync_shadow=True: None
pp.reconcile = lambda s: None
pp.pam_check = lambda pin: pin == PIN
pp.boot_id = lambda: "boot-a"
pp.boot_ms = lambda: 5_000_000
pp.wall_ms = lambda: 1_800_000_000_000
ok = 0
def check(cond, what):
    global ok
    if not cond: print("FAIL", what); sys.exit(1)
    ok += 1; print("ok  ", what)

salt = base64.b64encode(os.urandom(16)).decode()
r = pp.handle({"op": "vault-kek", "pin": "000000", "salt": salt})
check(r.get("ok") is False and r.get("code") == "pin" and state["fails"] == 1, "a wrong passcode is refused and counted")
check(not os.path.exists(pp.VAULT_PEPPER), "no pepper made for a wrong passcode")
state.update(waitMs=0)
r1 = pp.handle({"op": "vault-kek", "pin": PIN, "salt": salt})
k1 = base64.b64decode(r1["kek"])
check(r1["ok"] is True and len(k1) == 32, "the right passcode gives a 32-byte key")
check(state["fails"] == 0, "and resets the counter")
check(state["unlockAt"] == 111 and state["lastUnlockAt"] == 222, "and is never an unlock (unlockAt, lastUnlockAt kept)")
mode = stat.S_IMODE(os.stat(pp.VAULT_PEPPER).st_mode)
check(mode == 0o600 and os.path.getsize(pp.VAULT_PEPPER) == 32, "the pepper: 32 bytes, 0600")
r2 = pp.handle({"op": "vault-kek", "pin": PIN, "salt": salt})
check(base64.b64decode(r2["kek"]) == k1, "same passcode and salt: same key (the pepper is kept)")
r3 = pp.handle({"op": "vault-kek", "pin": PIN, "salt": base64.b64encode(os.urandom(16)).decode()})
check(base64.b64decode(r3["kek"]) != k1, "another salt: another key")
os.replace(pp.VAULT_PEPPER, pp.VAULT_PEPPER + ".old")
r4 = pp.handle({"op": "vault-kek", "pin": PIN, "salt": salt})
check(base64.b64decode(r4["kek"]) != k1, "another pepper (a factory reset): the old key is gone")
check(pp.handle({"op": "vault-kek", "pin": PIN, "salt": "c2hvcnQ="})["code"] == "salt", "a short salt is refused")
check(pp.handle({"op": "vault-kek", "pin": PIN, "salt": "not base64!"})["code"] == "salt", "a bad salt is refused")
with open(pp.VAULT_PEPPER, "wb") as f:
    f.write(b"short")
r5 = pp.handle({"op": "vault-kek", "pin": PIN, "salt": salt})
check(r5.get("code") == "pepper" and open(pp.VAULT_PEPPER, "rb").read() == b"short", "a damaged pepper is an error and is never replaced")
os.remove(pp.VAULT_PEPPER)
state["pinSet"] = False
check(pp.handle({"op": "vault-kek", "pin": PIN, "salt": salt})["code"] == "nopin", "no passcode set: refused")
print(ok, "of", ok, "ok")
