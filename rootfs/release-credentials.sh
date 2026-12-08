#!/bin/bash
# SPDX-License-Identifier: MIT
# release-credentials.sh TARGET [OWNER_SSH_PUB] (board task #18): first-boot credentials of a release image.
# Called by rootfs/build-rootfs.sh with RELEASE=1 only, inside the build container, after the users, sshd, the USB
# serial console and the service enables are set up for the development phone. Development images (RELEASE=0) never
# run it. It undoes what a release must not ship:
#   - the passwords: root and the phone user are both "ovaltine" in a development image. Here both are locked (no password
#     works); greetd's autologin needs none, so the session still starts. The owner chooses the phone user's password on the
#     first-boot screen (phone-setup, /run/phone-setup.sock, docs/SECURITY.md "First boot"); root stays locked (the
#     owner uses sudo).
#   - the root autologin on the USB serial console (ttyGS0): a root shell for anyone with a cable. The console stays,
#     with a login prompt (no password works until the owner sets one, and root never).
#   - sshd: enabled only when the build was given the owner's key (OWNER_SSH_PUBKEY, key only, already in
#     authorized_keys); without a key it is disabled (nothing could log in anyway) until the owner turns it on.
#   - the flag /var/lib/phone-setup/pending and phone-setup.socket, which the home page's first-boot screen uses.
# The phone server's API token (#840) is made per boot on the phone ($XDG_RUNTIME_DIR, shell/util.mjs): nothing to
# strip; checked below that no token file is in the tree.
set -euo pipefail
# The account here is the build tree's (uid 1000, TREE_USER in build-rootfs.sh), also for an image built with
# PHONE_USER=name (board #241): it runs on the build tree, and build-rootfs.sh renames the staged copy afterwards
# (tools/release/rename-user), passwd, shadow and the home with it.
T=${1:?usage: release-credentials.sh TARGET [OWNER_SSH_PUB]}
SSH_PUB=${2:-}
[ -d "$T/etc" ] && [ -x "$T/usr/bin/passwd" ] || { echo "release-credentials: $T is not a root tree"; exit 1; }
say() { echo "release-credentials: $*"; }
PU=$(awk -F: '$3==1000{print $1; exit}' "$T/etc/passwd")
[ -n "$PU" ] || { say "no uid 1000 account in $T"; exit 1; }

# 1. No password works for root or the phone user (a "!" before the hash locks it; chpasswd on first boot replaces it)
chroot "$T" passwd -l root >/dev/null
chroot "$T" passwd -l "$PU" >/dev/null
for u in root "$PU"; do
  f=$(chroot "$T" getent shadow "$u" | cut -d: -f2)
  case "$f" in '!'*|'*'*) ;; *) say "$u still has a usable password"; exit 1;; esac
done
say "root and $PU passwords locked"

# 2. No root autologin on the USB serial console
rm -f "$T/etc/systemd/system/serial-getty@ttyGS0.service.d/autologin.conf"
if grep -rqs -- '--autologin' "$T/etc/systemd/system/serial-getty@ttyGS0.service.d" "$T/etc/systemd/system/getty@.service.d" 2>/dev/null; then
  say "an autologin is still configured on a console"; exit 1
fi
say "USB serial console: login prompt, no autologin"

# 3. SSH: key only (10-ovaltine.conf), and on only with the owner's key
if [ -n "$SSH_PUB" ] && [ -s "$T/home/$PU/.ssh/authorized_keys" ]; then
  chroot "$T" systemctl enable sshd >/dev/null 2>&1
  say "sshd on, key only, owner key $(ssh-keygen -lf "$SSH_PUB" 2>/dev/null | awk '{print $2}' || echo '(fingerprint unavailable)')"
else
  rm -f "$T/home/$PU/.ssh/authorized_keys" "$T/root/.ssh/authorized_keys"
  chroot "$T" systemctl disable sshd >/dev/null 2>&1 || true
  say "sshd off (no owner key given); the owner can turn it on after adding a key"
fi
grep -qs '^PasswordAuthentication no' "$T/etc/ssh/sshd_config.d/10-ovaltine.conf" || { say "sshd allows passwords"; exit 1; }
if [ -e "$T/home/$PU/.ssh/authorized_keys" ] && grep -qsF "$(cut -d' ' -f2 /port/keys/ovaltine_ed25519.pub 2>/dev/null || echo none)" "$T/home/$PU/.ssh/authorized_keys" "$T/root/.ssh/authorized_keys"; then
  say "the development key is in an authorized_keys"; exit 1
fi

# 4. The first-boot screen: the flag the home page and phone-setup read, and the helper's socket
install -d -m 755 "$T/var/lib/phone-setup"
: > "$T/var/lib/phone-setup/pending"
chmod 644 "$T/var/lib/phone-setup/pending"
chroot "$T" systemctl enable phone-setup.socket >/dev/null 2>&1
say "first-boot password screen armed (/var/lib/phone-setup/pending, phone-setup.socket)"

# 4b. Location starts off (#323). With it on, the server places the phone by its IP address (wttr.in weather, the
# setup's time zone guess, weather alerts) from the first minute, before the owner has reached the Location page,
# and "Not now" there would not stop it. The setup's Allow turns it on (POST /api/location); phone-locd owns the flag.
install -d -m 755 "$T/var/lib/phone-locd"
: > "$T/var/lib/phone-locd/disabled"
chmod 644 "$T/var/lib/phone-locd/disabled"
say "Location off until the owner allows it (/var/lib/phone-locd/disabled)"

# 5. No per-device API token or session secrets in the tree
left=$(find "$T/run" "$T/home/$PU" "$T/root" \( -name 'phone-api-token' -o -name 'phone-api-header' \) 2>/dev/null || true)
[ -z "$left" ] || { say "API token files in the image: $left"; exit 1; }
say "done"
