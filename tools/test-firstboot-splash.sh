#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Static checks for the first-boot splash (board #44): ovaltine-firmware.service shows firstboot.pam while the phone
# copies its firmware. The PAM must read like boot.pam (same size, same bar, so the animator hands over without a
# jump), and the unit must point at files the image has. No phone, no framebuffer.   bash tools/test-firstboot-splash.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
OV=$HERE/rootfs/overlay
U=$OV/etc/systemd/system/ovaltine-firmware.service
FB=$OV/usr/local/share/ovaltine/firstboot.pam
BP=$OV/usr/local/share/ovaltine/boot.pam
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }
hdr() { head -c 200 "$1" | sed -n '1,/^ENDHDR$/p'; }

[ -f "$FB" ] && ok || no "no $FB (python3 initramfs/make-splash firstboot)"
[ "$(hdr "$FB")" = "$(hdr "$BP")" ] && ok || no "firstboot.pam header differs from boot.pam's: $(hdr "$FB" | tr '\n' ' ')"
[ "$(stat -c %s "$FB")" = "$(stat -c %s "$BP")" ] && ok || no "firstboot.pam size differs from boot.pam"
hdr "$FB" | grep -qx '# bar [0-9]* [0-9]* [0-9]* [0-9]*' && ok || no "no bar line"
# the text is below the bar: the rows above the bar match the boot screen, some rows below differ
python3 - "$FB" "$BP" <<'PY' && ok || no "firstboot.pam: not the boot screen with text below the bar"
import sys
def load(p):
    b = open(p, "rb").read()
    i = b.index(b"ENDHDR\n") + 7
    h = b[:i].decode()
    bar = [int(x) for x in h.split("# bar ")[1].split("\n")[0].split()]
    return b[i:], bar
f, bar = load(sys.argv[1]); b, _ = load(sys.argv[2])
row = 1080 * 4
y = bar[1]
assert f[:y * row] == b[:y * row], "differs above the bar"
assert f[(y + bar[3] + 40) * row:(y + 400) * row] != b[(y + bar[3] + 40) * row:(y + 400) * row], "no text below the bar"
PY

# The unit: shows it before the copy, best effort, honours ovaltine.nosplash; puts boot.pam back on failure only;
# $$ so systemd hands $SERVICE_RESULT to the shell instead of expanding it itself.
grep -qx "ExecStartPre=-/bin/sh -c 'grep -qw ovaltine.nosplash /proc/cmdline || exec /usr/local/bin/ovaltine-splash --anim 600 /usr/local/share/ovaltine/firstboot.pam'" "$U" && ok || no "ExecStartPre"
grep -q '^ExecStopPost=-/bin/sh -c .\[ "\$\$SERVICE_RESULT" = success \] || .*ovaltine-splash /usr/local/share/ovaltine/boot.pam' "$U" && ok || no "ExecStopPost"
grep -q '^ExecStartPost=/usr/bin/systemctl --no-block reboot' "$U" && ok || no "the reboot after a good copy is gone"
# one animator at a time: the sysinit one (ovaltine-splash-anim.service, 40 s) is stopped before ours starts
k=$(grep -n '^ExecStartPre=-/usr/bin/systemctl kill --signal=TERM ovaltine-splash-anim.service$' "$U" | cut -d: -f1)
a=$(grep -n '^ExecStartPre=.*--anim 600' "$U" | cut -d: -f1)
[ -n "$k" ] && [ -n "$a" ] && [ "$k" -lt "$a" ] && ok || no "sysinit animator not stopped first (kill line $k, anim line $a)"
# ovaltine-splash is built by the image build from initramfs/src/splash.c
grep -q 'install -m 0755 ovaltine-splash ovaltine-splash-wl /usr/local/bin/' "$HERE/rootfs/build-rootfs.sh" && ok || no "build-rootfs.sh no longer installs ovaltine-splash"
# the shell -c strings parse
for l in $(grep -n '^Exec.*sh -c' "$U" | cut -d: -f1); do
  cmd=$(sed -n "${l}p" "$U" | sed "s/^[^']*'//; s/'\$//; s/\\\$\\\$/\$/g")
  sh -n -c "$cmd" && ok || no "line $l does not parse: $cmd"
done

echo "firstboot-splash: $pass passed, $fail failed"
[ $fail = 0 ]
