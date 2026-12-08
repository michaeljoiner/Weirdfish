#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for the "ssh" op of phone-setup (rootfs/overlay/usr/local/sbin/phone-setup, board #44): a release phone's SSH
# switch. Fake systemctl, temp files, no root.   bash tools/test-phone-setup-ssh.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
exec python3 -I - "$HERE/rootfs/overlay/usr/local/sbin/phone-setup" <<'PY'
import base64, importlib.machinery, importlib.util, os, shutil, sys, tempfile, unittest
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("phone_setup", sys.argv[1])
spec = importlib.util.spec_from_loader(loader.name, loader)
setup = importlib.util.module_from_spec(spec)
loader.exec_module(setup)


def key(kind="ssh-ed25519", body=b"\x00" * 32):
    raw = len(kind).to_bytes(4, "big") + kind.encode() + len(body).to_bytes(4, "big") + body
    return "%s %s me@laptop" % (kind, base64.b64encode(raw).decode())


class Ssh(unittest.TestCase):
    def setUp(self):
        self.tmp = t = tempfile.mkdtemp()
        os.makedirs(os.path.join(t, "home", ".ssh"))
        os.makedirs(os.path.join(t, "state"))
        setup.RELEASE_MARK = os.path.join(t, "release")
        setup.DIR = os.path.join(t, "state")
        setup.PENDING = os.path.join(t, "state", "pending")
        setup.SETUP_DONE = os.path.join(t, "state", "setup-done")
        setup.PIN_FLAG = os.path.join(t, "pin-set")
        setup.AGENTS_RULE = os.path.join(t, "agents-rule")
        setup.SSH_KEYS = os.path.join(t, "home", ".ssh", "authorized_keys")
        setup.log = lambda m: None
        setup.boot_now = lambda: ("boot-a", 1000.0)
        # the owner is whoever runs the test (ssh_keys checks the file's owner)
        import pwd
        setup.USER = pwd.getpwuid(os.getuid()).pw_name
        # a fake systemctl: state in a file, calls logged
        self.state = os.path.join(t, "sshd-enabled")
        self.calls = os.path.join(t, "calls")
        sc = os.path.join(t, "systemctl")
        with open(sc, "w") as f:
            f.write('#!/bin/sh\necho "$*" >> %s\ncase $1 in\n'
                    '  is-enabled) [ -f %s ] && echo enabled || echo disabled ;;\n'
                    '  enable) touch %s ;;\n  disable) rm -f %s ;;\nesac\n' % (self.calls, self.state, self.state, self.state))
        os.chmod(sc, 0o755)
        setup.SYSTEMCTL = sc
        self.asked = []
        setup.check_owner = lambda req: (self.asked.append(req), None if req.get("password") == "right" else
                                         {"ok": False, "code": "wrong", "error": "wrong password"})[1]

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def keys(self, *lines):
        with open(setup.SSH_KEYS, "w") as f:
            f.write("\n".join(lines) + "\n")

    def touch(self, p):
        open(p, "w").close()

    def calls_made(self):
        try:
            with open(self.calls) as f:
                return f.read().split("\n")
        except FileNotFoundError:
            return []

    def test_dev_image_is_fixed(self):
        st = setup.handle({"op": "status"})
        self.assertTrue(st["sshFixed"])
        self.assertIsNone(st["sshAuth"])
        self.assertEqual(setup.handle({"op": "ssh", "enable": False})["code"], "dev")
        self.assertNotIn("disable --now sshd.service", self.calls_made())

    def test_needs_a_key_then_the_owner(self):
        self.touch(setup.RELEASE_MARK)
        st = setup.handle({"op": "status"})
        self.assertEqual((st["ssh"], st["sshFixed"], st["sshKeys"], st["sshAuth"]), (False, False, 0, "password"))
        self.assertEqual(setup.handle({"op": "ssh", "enable": True, "password": "right"})["code"], "need-key")
        self.keys("# my laptop", key())
        self.assertEqual(setup.handle({"op": "status"})["sshKeys"], 1)
        self.assertEqual(setup.handle({"op": "ssh", "enable": True})["code"], "wrong")
        self.assertEqual(setup.handle({"op": "ssh", "enable": True, "password": "no"})["code"], "wrong")
        self.assertFalse(os.path.exists(self.state))
        self.assertEqual(setup.handle({"op": "ssh", "enable": True, "password": "right"}), {"ok": True, "enabled": True})
        self.assertIn("enable --now sshd.service", self.calls_made())
        self.assertTrue(setup.handle({"op": "status"})["ssh"])
        # off needs nothing
        n = len(self.asked)
        self.assertEqual(setup.handle({"op": "ssh", "enable": False}), {"ok": True, "enabled": False})
        self.assertEqual(len(self.asked), n)
        self.assertIn("disable --now sshd.service", self.calls_made())

    def test_first_boot_setup_still_needs_the_owner(self):
        self.touch(setup.RELEASE_MARK)
        self.touch(setup.PENDING)
        self.keys(key())
        self.assertEqual(setup.handle({"op": "status"})["sshAuth"], "password")
        self.assertEqual(setup.handle({"op": "ssh", "enable": True})["code"], "wrong")

    def test_pin_named_when_set(self):
        self.touch(setup.RELEASE_MARK)
        self.touch(setup.PIN_FLAG)
        self.assertEqual(setup.handle({"op": "status"})["sshAuth"], "pin")

    def test_key_shapes(self):
        ok = [key(), key("ecdsa-sha2-nistp256", b"\x01" * 70), key("ssh-rsa", b"\x02" * 270),
              'from="192.0.2.0/24",no-pty ' + key()]
        for k in ok:
            self.keys(k)
            self.assertEqual(setup.ssh_keys(), 1, k[:40])
        bad = ["ssh-ed25519 AAAA", "ssh-dss " + key().split()[1], "ssh-ed25519 " + key("ssh-rsa").split()[1],
               "ssh-ed25519 not*base64*" + "A" * 60, "-----BEGIN OPENSSH " + "PRIVATE KEY-----", "", "# " + key()]
        for k in bad:
            self.keys(k)
            self.assertEqual(setup.ssh_keys(), 0, k[:40])
        self.keys(key(), "junk", key("ssh-ed25519", b"\x05" * 32))
        self.assertEqual(setup.ssh_keys(), 2)
        # a word before the type that isn't an sshd option: sshd rejects the line, so it isn't a key (review of #44)
        for k in ["junk " + key(), "Public key: " + key(), 'no-pty,bogus ' + key()]:
            self.keys(k)
            self.assertEqual(setup.ssh_keys(), 0, k[:20])
        self.keys('restrict,command="uptime" ' + key())
        self.assertEqual(setup.ssh_keys(), 1)

    def test_a_link_counts_as_no_key(self):
        other = os.path.join(self.tmp, "elsewhere")
        with open(other, "w") as f:
            f.write(key() + "\n")
        os.symlink(other, setup.SSH_KEYS)
        self.assertEqual(setup.ssh_keys(), 0)

    def test_format_and_failure(self):
        self.touch(setup.RELEASE_MARK)
        self.assertEqual(setup.handle({"op": "ssh", "enable": "yes"})["code"], "format")
        self.keys(key())
        setup.SYSTEMCTL = "/bin/false"
        r = setup.handle({"op": "ssh", "enable": True, "password": "right"})
        self.assertEqual(r["code"], "system")

    def test_slow_systemctl_answers(self):
        # a first sshd start that outlasts the wait: an answer, not a dead helper (review of #44)
        self.touch(setup.RELEASE_MARK)
        self.keys(key())
        import subprocess
        real = setup.subprocess.run

        def slow(cmd, **kw):
            if "--now" in cmd:
                raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))
            return real(cmd, **kw)
        setup.subprocess.run = slow
        try:
            r = setup.handle({"op": "ssh", "enable": True, "password": "right"})
        finally:
            setup.subprocess.run = real
        self.assertEqual(r["code"], "system")
        self.assertIn("did not finish", r["error"])


unittest.main(argv=["test-phone-setup-ssh"], verbosity=1)
PY
