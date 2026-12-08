#!/bin/bash
# SPDX-License-Identifier: MIT
# Minimal Arch Linux ARM root filesystem for the OnePlus 10T mainline port.
# Runs inside a privileged arm64 container (native under colima, no qemu):
#   docker run --rm --privileged -v ovaltine-rootfs:/work -v $PORT:/port \
#     ovaltine-build bash /port/rootfs/build-rootfs.sh
# Output: /port/rootfs/out/ovaltine-root.img (btrfs, label ovaltine-root,
# subvolumes @ = /, @home = /home, @snapshots = /.snapshots for snapper).
#
# RELEASE=1 builds an image for someone else's phone (rootfs/release.sh runs the checks first and passes these):
#   - output in rootfs/out-release/ instead of rootfs/out/, from its own tree (/work/target-release)
#   - also installs rootfs/manifest/packages-native.txt (captured from the phone by tools/rootfs-drift)
#   - no development SSH key: authorized_keys from $OWNER_SSH_PUBKEY (a path under /port), or none
#   - PHONE_USER=name: the account, its home and every path, unit, rule and sudoers line get that name (default: the
#     tree's account, TREE_USER below)
#   - no per-device data: sensors/registry (this phone's persist calibration) is left out of qcom-share
#   - no development-phone firmware: every firmware file comes from tools/firmware/stage-firmware.sh, i.e. the new
#     owner's own extraction ($OWNER_FIRMWARE, a path under /port, default /port/firmware-owner, made by
#     tools/firmware/extract-firmware.sh) plus the redistributable and port-built files of tools/firmware/manifest.tsv.
#     OWNER_FIRMWARE=none: no oem firmware at all (the published image, #322); the phone fetches it on first boot.
set -euo pipefail
PORT=/port
RELEASE=${RELEASE:-0}
# The account name (board #241, #332). The port's own files (rootfs/overlay, phone-seed's .desktop files) name the
# account "phoneuser"; the tree in /work is built with TREE_USER: the name in port/private/phone-user (the development
# phone's account, a file that is never published), else "phoneuser". It stays the same from run to run, so a rerun
# finds what it left. retoken below writes TREE_USER over "phoneuser" in the copied files. A release image with another
# PHONE_USER is renamed in the staged copy just before the image is made (section 5, tools/release/rename-user), and the
# build stops if the old name is left anywhere in it.
TREE_USER=$(head -1 "$PORT/private/phone-user" 2>/dev/null || true); TREE_USER=${TREE_USER:-phoneuser}
[[ "$TREE_USER" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || { echo "private/phone-user '$TREE_USER' is not a usable account name"; exit 1; }
PHONE_USER=${PHONE_USER:-$TREE_USER}
[[ "$PHONE_USER" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || { echo "PHONE_USER '$PHONE_USER' is not a usable account name"; exit 1; }
# retoken DIR [LIST]: "phoneuser" becomes TREE_USER in the text files under DIR (only those named in LIST, NUL-separated
# paths relative to DIR, when given).
retoken() {
  [ "$TREE_USER" = phoneuser ] && return 0
  if [ $# -ge 2 ]; then (cd "$1" && xargs -0 grep -lIw --null phoneuser < "$2" 2>/dev/null || true)
  else (cd "$1" && grep -rlIw --null phoneuser . 2>/dev/null || true); fi \
    | (cd "$1" && xargs -0 -r perl -pi -e "s/\\bphoneuser\\b/$TREE_USER/g")
}
[ "$PHONE_USER" = "$TREE_USER" ] || [ "$RELEASE" = 1 ] || { echo "PHONE_USER is for release images (RELEASE=1); the development image stays $TREE_USER"; exit 1; }
if [ "$RELEASE" = 1 ]; then T=/work/target-release; OUT=$PORT/rootfs/out-release; else T=/work/target; OUT=$PORT/rootfs/out; fi
SIZE=${SIZE:-8G}
# Packages built for the phone that pacman must not replace (release images; IgnorePkg)
RELEASE_HOLD="libcamera libcamera-ipa libcamera-tools gst-plugin-libcamera"
# Packages built for the phone that come from the image's own repo [ovaltine] (/var/lib/ovaltine-repo, listed before
# [core]). pacman takes a package from the first repo that has it, so a full update keeps our patched hyprland instead of
# extra's newer one, while its libraries (aquamarine, hyprgraphics, hyprtoolkit, guiutils, the portal) update from the
# repo as usual. #262, 2026-11-21: hyprland 0.56.2-8 is rebuilt against aquamarine 0.16 / hyprgraphics 0.6; before that
# those five were held too (IgnorePkg) and a full -Syu could not resolve.
OVALTINE_REPO_PKGS="hyprland"
# Packages the development phone has that release images leave out: papers (GNOME Document Viewer), replaced by our
# own Documents app (apps/documents, board #352, owner 2026-11-25). poppler (pdftoppm, pdftotext: the PDF pages of Files
# and Documents) is in the base package list for itself, since before it came only as a dependency of papers.
# imagemagick: shell/iconplate.mjs plates every third-party icon with it (web apps, desktop and Android apps) and
# webapps.mjs draws the letter icon of a site with none; without it those icons are served raw (board #354).
RELEASE_DROP="papers"
SSH_PUB=$PORT/keys/ovaltine_ed25519.pub
# keys/ is never published: a development build from the public tree gets no authorized_keys (sshd then lets nobody in)
[ -s "$SSH_PUB" ] || SSH_PUB=""
if [ "$RELEASE" = 1 ]; then
  SSH_PUB=${OWNER_SSH_PUBKEY:-}
  [ -z "$SSH_PUB" ] || [ -s "$SSH_PUB" ] || { echo "OWNER_SSH_PUBKEY $SSH_PUB missing"; exit 1; }
  if [ -n "$SSH_PUB" ] && cmp -s "$SSH_PUB" "$PORT/keys/ovaltine_ed25519.pub"; then echo "OWNER_SSH_PUBKEY is the development key"; exit 1; fi
fi
mkdir -p "$OUT"
cleanup() { umount "$T/var/cache/pacman/pkg" 2>/dev/null || true; for d in dev proc sys; do umount -R "$T/$d" 2>/dev/null || true; done; umount "$T" 2>/dev/null || true; }

# 1. Fresh tree from the official tarball (checksum checked by the caller),
# unless a previous run already has one (FRESH=1 forces a new tree).
if [ "${FRESH:-0}" = 1 ] || [ ! -f "$T/.ovaltine-pkgs" ]; then
  rm -rf "$T"; mkdir -p "$T"
  tar -xpf "$PORT/rootfs/ArchLinuxARM-aarch64-latest.tar.gz" -C "$T" --numeric-owner
fi

# 2. Packages, on every run (--needed makes a rerun cheap and picks up
# additions to the list). The target must be a mount point for pacman's
# free-space check.
mount --bind "$T" "$T"
for d in dev proc sys; do mount --rbind /$d "$T/$d"; done
rm -f "$T/etc/resolv.conf"; cp /etc/resolv.conf "$T/etc/resolv.conf"
# ALARM_MIRROR=http://host (optional): build from that one mirror instead of mirror.archlinuxarm.org, whose redirector
# can serve a sync database whose files no mirror has yet (#348). mirror.archlinuxarm.org follows it as a fallback for
# the files only (the databases come from the first server that answers): a mirror that resets connections on big
# downloads no longer ends the build (release 8.2, board #6). The image gets its default mirrorlist back in step 5.
ML=$T/etc/pacman.d/mirrorlist
if [ -n "${ALARM_MIRROR:-}" ]; then
  [ -f "$ML.ovaltine-orig" ] || cp -a "$ML" "$ML.ovaltine-orig"
  printf 'Server = %s/$arch/$repo\nServer = http://mirror.archlinuxarm.org/$arch/$repo\n' "${ALARM_MIRROR%/}" > "$ML"
  echo "build mirror: ${ALARM_MIRROR%/}, fallback mirror.archlinuxarm.org"
fi
# Build-only pacman options, between "# ovaltine-build-only" and "# ovaltine-build-only-end" in [options]; step 5 deletes
# the block and puts the stock ParallelDownloads line back, and release.sh checks the finished image (release 8.2, #6):
# - ParallelDownloads = 1 (always): mirrors reset connections when five big packages come at once.
# - DisableSandbox (emulated only): pacman 7 sandboxes downloads with Landlock and seccomp; under qemu-user, which is how
#   an x86 host runs this aarch64 chroot, neither works and every download fails ("Landlock is not supported by the
#   kernel"; 8.1 was built on an arm64 VM).
# - DisableDownloadTimeout (emulated only): emulated downloads stall now and then for over 10 s on the big
#   linux-firmware-* packages (the host gets them at 14 MB/s), which pacman's low-speed cut-off makes a failed transaction.
# Emulated: an x86 build container, or an arm64 container image run by qemu-user on an x86 host, where qemu answers
# uname -m with aarch64 and fakes /proc/cpuinfo with "CPU implementer : 0x00" (no real arm64 core has implementer 0).
PC=$T/etc/pacman.conf
EMU=0; { [ "$(uname -m)" != aarch64 ] || grep -qE '^CPU implementer[[:space:]]*:[[:space:]]*0x00$' /proc/cpuinfo; } && EMU=1
if ! grep -q '^# ovaltine-build-only$' "$PC"; then
  BO='# ovaltine-build-only\nParallelDownloads = 1'
  [ "$EMU" = 0 ] || BO="$BO\nDisableSandbox\nDisableDownloadTimeout"
  sed -i 's/^ParallelDownloads/#ovaltine-build-only-pd ParallelDownloads/' "$PC"
  sed -i "/^\[options\]/a $BO\n# ovaltine-build-only-end" "$PC"
  echo "build-only pacman options: one download at a time$([ "$EMU" = 0 ] || echo ", sandbox and download timeout off (emulated, uname -m $(uname -m))")"
fi
# PKGCACHE (release.sh PACMAN_CACHE_VOL): downloaded packages kept in a Docker volume mounted outside /work and /port, so
# a rerun after a failed download does not fetch 2 GB again. Bind-mounted over the tree's cache for the build only (the
# pacman -Scc calls below skip while it is there); cleanup unmounts it and step 5 checks the tree's own cache is empty.
PCD=$T/var/cache/pacman/pkg
if [ -n "${PKGCACHE:-}" ]; then
  [ -d "$PKGCACHE" ] || { echo "build-rootfs: PKGCACHE $PKGCACHE is not a directory" >&2; exit 1; }
  mkdir -p "$PCD"; mount --bind "$PKGCACHE" "$PCD"; touch "$PCD/.ovaltine-cache-volume"
  echo "pacman cache volume: $(find "$PKGCACHE" -name '*.pkg.tar.*' | wc -l) packages already there"
fi
trap cleanup EXIT
# hyprland and xdg-desktop-portal-hyprland are not in this list: they are held at the phone's versions and come from
# rootfs/pkgs below (naming them here made a rerun on an existing tree try to move them to the repo's, 2026-11-20).
FIRST=0; [ -f "$T/.ovaltine-pkgs" ] || FIRST=1
# Fail fast (#21, #22): our prebuilt packages (rootfs/pkgs) are checked against the freshly synced repos right after
# pacman -Syu, before the big install below. A pinned package whose library moved on (hyprland 0.56.2-8 against
# hyprgraphics 0.7 in 8.2) then stops the build in a minute instead of after 18 (pacman -U --print installs nothing).
rm -rf "$T/tmp/pkgcheck"; mkdir -p "$T/tmp/pkgcheck"
compgen -G "$PORT/rootfs/pkgs/*/*.pkg.tar.*" >/dev/null && cp "$PORT"/rootfs/pkgs/*/*.pkg.tar.* "$T/tmp/pkgcheck/"
chroot "$T" /bin/bash -euxc '
  if [ '"$FIRST"' = 1 ]; then
    pacman-key --init
    pacman-key --populate archlinuxarm
    # Our kernel and firmware replace the distro ones.
    pacman -Rdd --noconfirm linux-aarch64 linux-firmware 2>/dev/null || true
  fi
  pacman -Syu --noconfirm
  if compgen -G "/tmp/pkgcheck/*.pkg.tar.*" >/dev/null; then
    pacman -U --print --print-format "%n %v" --noconfirm /tmp/pkgcheck/*.pkg.tar.* >/dev/null \
      || { echo "build-rootfs: rootfs/pkgs no longer installs against todays repos (above); rebuild that package" >&2; exit 1; }
    echo "rootfs/pkgs: every package resolves against todays repos"
  fi
  rm -rf /tmp/pkgcheck
  pacman -S --noconfirm --needed \
    openssh sudo iw wpa_supplicant networkmanager wireless-regdb \
    vim nano less htop tmux git curl wget rsync \
    usbutils pciutils e2fsprogs dosfstools \
    python nodejs npm base-devel \
    mesa vulkan-freedreno mesa-utils vulkan-tools \
    bluez bluez-utils upower avahi nss-mdns inetutils \
    uwsm foot fuzzel squeekboard \
    pipewire pipewire-pulse wireplumber brightnessctl wtype wl-clipboard grim slurp jq \
    ttf-jetbrains-mono-nerd noto-fonts noto-fonts-emoji polkit libinput-tools \
    webkitgtk-6.0 python-gobject gtk4 gtk4-layer-shell greetd xdg-utils \
    xdg-desktop-portal-gtk qt5-wayland qt6-wayland \
    flatpak bazaar bubblewrap \
    android-tools erofs-utils \
    btrfs-progs snapper snap-pac zram-generator gnome-keyring libsecret \
    m4 cmake alsa-utils alsa-ucm-conf psmisc yazi libnotify playerctl python-cairo python-evdev libgpiod chromium otf-geist-mono-nerd \
    python-dbus python-cryptography poppler imagemagick librsvg
  npm_try() { npm i -g --allow-scripts=@anthropic-ai/claude-code,opencode-ai \
    @anthropic-ai/claude-code @openai/codex opencode-ai && [ -d /usr/lib/node_modules/opencode-ai/node_modules/opencode-linux-arm64 ]; }
  for i in 1 2 3; do
    npm_try && break
    [ "$i" = 3 ] && { echo "npm i -g failed 3 times" >&2; exit 1; }
    echo "npm i -g failed (try $i of 3), trying again"; sleep 5
  done
  # npm_try, three tries: under qemu-user (an x86 build host) npm now and then loses the download of the native
  # opencode-linux-arm64 package; the opencode-ai postinstall then falls back to the musl one, which cannot install on
  # glibc, and the build stopped. The arm64 package must be there afterwards (release 8.2, board #6).
  [ -e /var/cache/pacman/pkg/.ovaltine-cache-volume ] || pacman -Scc --noconfirm
'
# Packages built from the AUR on the phone (sensor stack: hexagonrpcd,
# libssc, iio-sensor-proxy with SSC; modem: qrtr, rmtfs, tqftpserv), kept in
# rootfs/pkgs; patches in rootfs/pkgs-patches.
if compgen -G "$PORT/rootfs/pkgs/*/*.pkg.tar.*" >/dev/null; then
  mkdir -p "$T/tmp/pkgs"; cp "$PORT"/rootfs/pkgs/*/*.pkg.tar.* "$T/tmp/pkgs/"
  chroot "$T" /bin/bash -c 'pacman -S --noconfirm --needed libqmi protobuf-c libgudev modemmanager libyaml libbsd && pacman -U --noconfirm --needed /tmp/pkgs/*.pkg.tar.*'
  rm -rf "$T/tmp/pkgs"
fi
# The image's own repo [ovaltine] (see OVALTINE_REPO_PKGS above), on every image, release or not.
mkdir -p "$T/var/lib/ovaltine-repo"; rm -f "$T"/var/lib/ovaltine-repo/*
for n in $OVALTINE_REPO_PKGS; do
  compgen -G "$PORT/rootfs/pkgs/$n/*.pkg.tar.*" >/dev/null || { echo "build-rootfs: rootfs/pkgs/$n has no built package. rootfs/pkgs is not in the public repo: build it from packages/$n (docs/INSTALL.md, prebuilt packages) or fetch the release's packages"; exit 1; }
  cp "$PORT"/rootfs/pkgs/$n/*.pkg.tar.* "$T/var/lib/ovaltine-repo/"
done
chroot "$T" /bin/bash -c 'cd /var/lib/ovaltine-repo && repo-add -q ovaltine.db.tar.gz *.pkg.tar.*'
# The sync database of [ovaltine], as pacman -Sy would fetch it (only this repo: core and extra stay as synced above).
# Without it every later pacman -S fails with "could not find database" on a fresh volume (#322).
install -m 0644 "$T/var/lib/ovaltine-repo/ovaltine.db.tar.gz" "$T/var/lib/pacman/sync/ovaltine.db"
grep -q '^\[ovaltine\]' "$T/etc/pacman.conf" || sed -i 's|^\[core\]$|# Packages built for the phone (patched hyprland, #262). Listed first: pacman takes a package from the first\n# repo that has it, so these win over newer versions in [extra].\n[ovaltine]\nSigLevel = Optional TrustAll\nServer = file:///var/lib/ovaltine-repo\n\n[core]|' "$T/etc/pacman.conf"
# Release: every repo package the phone has explicitly installed today (tools/rootfs-drift).
if [ "$RELEASE" = 1 ] && [ -s "$PORT/rootfs/manifest/packages-native.txt" ]; then
  cp "$PORT/rootfs/manifest/packages-native.txt" "$T/tmp/packages-native.txt"
  # Not the held or [ovaltine] packages: rootfs/pkgs has them, and -S would move them to [extra]'s.
  chroot "$T" /bin/bash -c "grep -v -x -E 'linux-aarch64|linux-firmware|${RELEASE_HOLD// /|}|${OVALTINE_REPO_PKGS// /|}|${RELEASE_DROP// /|}' /tmp/packages-native.txt | pacman -S --noconfirm --needed - && { [ -e /var/cache/pacman/pkg/.ovaltine-cache-volume ] || pacman -Scc --noconfirm; }"
fi
if [ "$RELEASE" = 1 ]; then
  chroot "$T" pacman -S --noconfirm --needed pacman-contrib
  rm -f "$T/tmp/packages-native.txt"
fi
touch "$T/.ovaltine-pkgs"
cleanup; trap - EXIT

# 3. Our firmware (WCN6855 Wi-Fi/BT, Adreno 730 sqe/gmu/zap). Development image: the port's trees (the development
# phone's files). Release image: a stage made by the manifest from the new owner's own extraction (issue #846).
# OWNER_FIRMWARE=none (the published image, #322): only the redistributable files; the phone installs the rest itself
# on its first boot (ovaltine-firmware.service) or fetch-firmware --into-image adds them before flashing.
FW=$PORT
if [ "$RELEASE" = 1 ]; then
  FW=/work/firmware-stage
  bash "$PORT/tools/firmware/stage-firmware.sh" "${OWNER_FIRMWARE:-$PORT/firmware-owner}" "$FW" \
    || { echo "release: no verified firmware from the owner's phone (tools/firmware/fetch-firmware, docs/INSTALL.md), or set OWNER_FIRMWARE=none for a firmware-free image"; exit 1; }
fi
mkdir -p "$T/usr/lib/firmware"
rsync -a --force "$FW/initramfs/firmware/" "$T/usr/lib/firmware/"
# DSP firmware that only the root filesystem needs (modules load it late).
[ -d "$FW/rootfs/firmware" ] && rsync -a --force "$FW/rootfs/firmware/" "$T/usr/lib/firmware/"
# Files the sensor DSP reads through hexagonrpcd (stock dsp partition,
# vendor sensor configs, persist calibration registry): see tools notes.
if [ -d "$FW/rootfs/qcom-share" ]; then
  mkdir -p "$T/usr/share/qcom"
  if [ "$RELEASE" = 1 ]; then
    # sensors/registry is generated from this phone's persist partition (factory calibration): per device.
    rsync -a --force --exclude 'sm8475/OnePlus/ovaltine/sensors/registry/' "$FW/rootfs/qcom-share/" "$T/usr/share/qcom/"
    mkdir -p "$T/usr/share/qcom/sm8475/OnePlus/ovaltine/sensors/registry"
  else
    rsync -a --force "$FW/rootfs/qcom-share/" "$T/usr/share/qcom/"
  fi
  printf "hexagonrpcd_fw_dir=/usr/share/qcom/sm8475/OnePlus/ovaltine\n" > "$T/etc/conf.d/hexagonrpcd-sdsp"
  chroot "$T" chown -R fastrpc:fastrpc /usr/share/qcom/sm8475/OnePlus/ovaltine/sensors/registry 2>/dev/null || true
fi
# Stock inputs read at run time (hapticd's waveforms, the TFA amp modules for audio-protect; media, bf2fbb41).
# Development image: rootfs/phone-stock (the development phone's odm files). Release: the owner's stage (#19).
[ -d "$FW/rootfs/phone-stock" ] && { mkdir -p "$T/var/lib/phone-stock"; rsync -a --force "$FW/rootfs/phone-stock/" "$T/var/lib/phone-stock/"; chmod -R a+rX "$T/var/lib/phone-stock"; }
# The fingerprint TA (uff_jv, uff_spi) from those odm files: root-only copies where fpjv-backend loads them (as
# install-firmware does on a firmware-free image's first boot).
if ls "$FW/rootfs/phone-stock/odm/vendor/firmware/"uff_*.mdt >/dev/null 2>&1; then
  install -d -m 0700 "$T/usr/local/lib/fpjv/ta"
  for f in "$FW/rootfs/phone-stock/odm/vendor/firmware/"uff_*; do install -m 0600 "$f" "$T/usr/local/lib/fpjv/ta/"; done
fi
# Modem firmware, deliberately outside the kernel's firmware search path:
# phone-modem exposes it under /run only while the modem is started.
if [ -d "$FW/rootfs/firmware-modem" ]; then
  mkdir -p "$T/usr/lib/firmware-modem"; rsync -a --force "$FW/rootfs/firmware-modem/" "$T/usr/lib/firmware-modem/"
fi
# The installer for firmware-free images (ovaltine-firmware.service runs it on the first boot), on every image so the
# firmware can be reinstalled. An image built with the firmware is marked installed, so the unit never runs there.
mkdir -p "$T/usr/lib/ovaltine-firmware"
install -m 0755 "$PORT/tools/firmware/install-firmware" "$PORT/tools/firmware/fw-helper.sh" "$T/usr/lib/ovaltine-firmware/"
install -m 0644 "$PORT/tools/firmware/manifest.tsv" "$T/usr/lib/ovaltine-firmware/"
rm -rf "$T/var/lib/ovaltine-firmware"
if [ "$RELEASE" != 1 ] || [ "${OWNER_FIRMWARE:-}" != none ]; then
  mkdir -p "$T/var/lib/ovaltine-firmware"; echo "built into the image $(date -u +%F)" > "$T/var/lib/ovaltine-firmware/installed"
fi
# The port's Wi-Fi and Bluetooth firmware replaces files that linux-firmware-atheros owns (ath11k WCN6855 board data,
# the qca BT patch and NV files): without NoUpgrade every pacman -Syu, the phone's own update screen included, would put
# upstream's back (2026-11-01, kernel lane). pacman then keeps ours and writes .pacnew files.
grep -q "^NoUpgrade.*hpbtfw21" "$T/etc/pacman.conf" || sed -i "/^\[options\]/a NoUpgrade   = usr/lib/firmware/ath11k/WCN6855/hw2.0/board-2.bin usr/lib/firmware/qca/hpbtfw21.tlv usr/lib/firmware/qca/hpnv21*" "$T/etc/pacman.conf"
# Kernel modules from the last kernel build (tools/push-modules updates them
# on a running phone). A release image without them boots with no dm-mod (the firmware installer can't map vendor/odm),
# zram, fastrpc or camera modules: 8.2's first build skipped this silently (#27), so RELEASE=1 stops instead.
if [ -f "$PORT/out/modules.tar.gz" ]; then
  KREL=$(cat "$PORT/out/modules.release" 2>/dev/null)
  tops=$(tar -tzf "$PORT/out/modules.tar.gz" | cut -d/ -f1 | sort -u)
  [ -n "$KREL" ] && [ "$tops" = "$KREL" ] || { echo "out/modules.tar.gz holds '$(echo $tops)', out/modules.release says '$KREL'"; exit 1; }
  mkdir -p "$T/usr/lib/modules"; rm -rf "$T/usr/lib/modules/$KREL"
  tar -xzf "$PORT/out/modules.tar.gz" -C "$T/usr/lib/modules"
  depmod -b "$T/usr" "$KREL" 2>/dev/null || chroot "$T" depmod "$KREL"
  nko=$(find "$T/usr/lib/modules/$KREL" -name '*.ko*' | wc -l)
  [ "$nko" -gt 0 ] && [ -s "$T/usr/lib/modules/$KREL/modules.dep" ] || { echo "modules $KREL: $nko .ko files, modules.dep missing or empty"; exit 1; }
  echo "kernel modules $KREL: $nko .ko files"
elif [ "$RELEASE" = 1 ]; then
  echo "RELEASE=1 needs out/modules.tar.gz and out/modules.release (the kernel build's modules, same kernel as boot.img)"; exit 1
fi
# Files kept in the port (systemd units, modprobe.d, ...).
[ -d "$PORT/rootfs/overlay" ] && rsync -a --force --no-owner --no-group "$PORT/rootfs/overlay/" "$T/"
if [ -d "$PORT/rootfs/overlay" ]; then (cd "$PORT/rootfs/overlay" && find . -type f -print0) > /tmp/overlay-files.0; retoken "$T" /tmp/overlay-files.0; rm -f /tmp/overlay-files.0; fi
# Our own programs that are built from source and were only ever installed on the phone by hand (found by
# tools/rootfs-drift, 2026-11-20): the keyboard (keyboard/install.sh), the boot and shutdown screens
# (initramfs/src/build-splash-rootfs) and the camera's phase reader (camera-pdaf). Their units and callers are in the
# overlay and the seed, so an image without them has no keyboard and no boot screen. Not here: the fingerprint
# TA files (OnePlus's, the phone's own odm copy; install-firmware puts them in place) and the camera's
# pd-calib-main.txt (one phone's EEPROM). The fingerprint backend is built below, after these.
rm -rf "$T/tmp/own"; mkdir -p "$T/tmp/own/splash" "$T/usr/local/lib/phone-osk"
(cd "$PORT/keyboard" && tar -cf - --exclude '__pycache__' --exclude '*.dylib' --exclude '*.so' --exclude '*.dSYM' --exclude fuzz \
    osk engine/kbengine.c engine/kbengine.h engine/Makefile data switch.sh tools/osk-drive.py) |
  tar -xf - -C "$T/usr/local/lib/phone-osk" --no-same-owner
rm -f "$T/usr/local/lib/phone-osk/data/en.bigrams" "$T/usr/local/lib/phone-osk/data/en.trigrams"
(cd "$PORT/initramfs/src" && tar -cf - splash.c splash-wl.c splashbar.h protocols/wlr-layer-shell-unstable-v1.xml) | tar -xf - -C "$T/tmp/own/splash"
cp "$PORT/camera-pdaf/pdaf_phase.c" "$T/tmp/own/"
# Chromium's GPU sandbox shim (docs/BROWSER.md "Sandbox"): built here from tools/sandbox, because the public tree drops
# every *.so (tools/release/public-allow.txt), so the prebuilt overlay copy never reached a release image and 8.1's
# browser ran its GPU process unsandboxed (webapps.mjs only passes the flag when the shim exists). Found 2026-11-25.
cp "$PORT/tools/sandbox/phone-gpu-preinit.c" "$T/tmp/own/"
chroot "$T" /bin/bash -euc '
make -s -C /usr/local/lib/phone-osk/engine
cd /tmp/own/splash
wayland-scanner client-header protocols/wlr-layer-shell-unstable-v1.xml wlr-layer-shell.h
wayland-scanner private-code protocols/wlr-layer-shell-unstable-v1.xml wlr-layer-shell.c
VP=/usr/share/wayland-protocols/stable/viewporter/viewporter.xml
wayland-scanner client-header $VP viewporter.h
wayland-scanner private-code $VP viewporter.c
wayland-scanner private-code /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml xdg-shell.c
gcc -O2 -Wall -Wextra -o ovaltine-splash splash.c -lm
gcc -O2 -Wall -Wextra -o ovaltine-splash-wl splash-wl.c wlr-layer-shell.c viewporter.c xdg-shell.c -lwayland-client -lm
install -m 0755 ovaltine-splash ovaltine-splash-wl /usr/local/bin/
cd /tmp/own && gcc -O2 -o pdaf_phase pdaf_phase.c -lm && install -m 0755 pdaf_phase /usr/local/bin/
gcc -O2 -fPIC -shared -o phone-gpu-preinit.so phone-gpu-preinit.c && install -m 0755 phone-gpu-preinit.so /usr/local/lib/
test -s /usr/local/lib/phone-gpu-preinit.so
test -s /usr/local/lib/phone-osk/engine/libkbengine.so'
rm -rf "$T/tmp/own"
# Mobile call sound (docs/MODEM.md "Call audio", 2026-11-26): the voice graph generator, run on the phone by
# phone-voice-image (overlay; phone-cellular calls it at boot) against that phone's own ACDB. The image it makes holds
# vendor calibration and is never built here. The four generator files are on tools/release/public-allow.txt (owner
# 2026-11-27), so public builds have it too; without them mobile calls would have no sound, as in 8.1.
VG=/usr/local/lib/phone-voice
if [ -s "$PORT/kernel/drafts/calls/gen_stage2b_image.py" ] && [ -s "$PORT/research/calls-acdb/parse_acdb.py" ]; then
  install -D -m 0644 "$PORT/kernel/drafts/calls/gen_stage2b_image.py" "$T$VG/kernel/drafts/calls/gen_stage2b_image.py"
  for f in parse_acdb.py gen_voice_image.py ids.json; do install -D -m 0644 "$PORT/research/calls-acdb/$f" "$T$VG/research/calls-acdb/$f"; done
else
  echo "build-rootfs: no voice graph generator in this tree: mobile calls will have no sound" >&2
fi
# The fingerprint backend (owner 2026-11-25: every image sets the reader up by itself). fpjvd and its unit are in the
# overlay; the backend is our C program (fingerprint/fpjv-backend, MIT; public since 2026-11-27, owner's decision),
# built here against Qualcomm's quic-teec (pinned commit) and QCBOR v1.6, exactly as research/fingerprint.md built it
# on the phone. It carries no OnePlus code: the TA it loads (uff_jv, uff_spi) comes from each phone's own odm partition
# on its first boot (tools/firmware/manifest.tsv rows rootfs/phone-stock/odm/vendor/firmware/uff_*, install-firmware).
# 8.1 was built before the source was public, so it had no backend and Settings said the reader was not available.
FPSRC=$PORT/fingerprint/fpjv-backend
if [ -f "$FPSRC/fpjv-backend.c" ]; then
  rm -rf "$T/tmp/fpbuild"; mkdir -p "$T/tmp/fpbuild/src"
  cp "$FPSRC/fpjv-backend.c" "$FPSRC/fpfs.h" "$FPSRC/gpfs.h" "$FPSRC/fsmsg.h" "$T/tmp/fpbuild/src/"
  chroot "$T" /bin/bash -euc '
B=/tmp/fpbuild; cd $B
git clone -q --depth 1 --branch v1.6 https://github.com/laurencelundblade/QCBOR
cmake -S QCBOR -B QCBOR/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=$B/prefix -DBUILD_QCBOR_TEST=OFF >/dev/null
cmake --build QCBOR/build -j4 >/dev/null; cmake --install QCBOR/build >/dev/null
git clone -q https://github.com/qualcomm/quic-teec qt; git -C qt checkout -q 736419e
cmake -S qt -B qt/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=$B/prefix -DQCBOR_DIR=$B/prefix >/dev/null
cmake --build qt/build -j4 >/dev/null
cp src/* qt/tests/; cd qt/tests
cc -O1 -Wall -Wextra -I../libqcomtee/include -I. -I$B/prefix/include -o $B/fpjv-backend fpjv-backend.c common.c \
  ../build/libqcomtee/libqcomtee.a $B/prefix/lib/libqcbor.a -lpthread -lcrypto
install -m 0700 -o root -g root $B/fpjv-backend /usr/local/libexec/fpjv-backend
install -d -m 0755 /usr/local/lib/fpjv; install -d -m 0700 /usr/local/lib/fpjv/ta' \
    && echo "fingerprint backend built" || echo "WARNING: fingerprint backend build failed: the reader will say not available"
  rm -rf "$T/tmp/fpbuild"
else
  echo "WARNING: no fingerprint/fpjv-backend source: the image has no fingerprint backend" >&2
fi

# 4. Configuration (chroot plumbing for systemctl/chpasswd)
for d in dev proc sys; do mount --rbind /$d "$T/$d"; done
trap cleanup EXIT
echo ovaltine > "$T/etc/hostname"
# No interactive first boot: systemd-firstboot would block the boot asking
# on the panel (no keyboard) for timezone, locale and keymap.
# A release image starts in UTC: the owner picks a zone on the setup's time zone page, and a builder's own zone
# would be preselected there for everyone (#322). The development phone keeps Los Angeles.
if [ "$RELEASE" = 1 ]; then TZ_DEFAULT=UTC; else TZ_DEFAULT=America/Los_Angeles; fi
ln -sf "/usr/share/zoneinfo/$TZ_DEFAULT" "$T/etc/localtime"
echo "LANG=en_US.UTF-8" > "$T/etc/locale.conf"
sed -i "s/^#en_US.UTF-8/en_US.UTF-8/" "$T/etc/locale.gen"
chroot "$T" locale-gen >/dev/null
echo "KEYMAP=us" > "$T/etc/vconsole.conf"
ln -sf /dev/null "$T/etc/systemd/system/systemd-firstboot.service"
# ABL appends "ro" to the kernel command line; mount / read-write via fstab.
# The initramfs mounts subvol @ itself (and handles boot rollback).
cat > "$T/etc/fstab" <<'FSTAB'
LABEL=ovaltine-root  /            btrfs  rw,noatime,compress=zstd:1,subvol=/@           0 0
LABEL=ovaltine-root  /home        btrfs  rw,noatime,compress=zstd:1,subvol=/@home       0 0
LABEL=ovaltine-root  /.snapshots  btrfs  rw,noatime,compress=zstd:1,subvol=/@snapshots  0 0
FSTAB
if [ "$RELEASE" = 1 ]; then
  printf "LABEL=ovaltine-root  /var/log     btrfs  rw,noatime,compress=zstd:1,subvol=/@log         0 0\nLABEL=ovaltine-root  /var/cache   btrfs  rw,noatime,compress=zstd:1,subvol=/@cache       0 0\nLABEL=ovaltine-root  /var/tmp     btrfs  rw,noatime,compress=zstd:1,subvol=/@var_tmp,nofail  0 0\n" >> "$T/etc/fstab"
fi
# Compressed swap in RAM: /etc/systemd/zram-generator.conf comes from rootfs/overlay (zstd, size = RAM).
printf "uninitialized\n" > "$T/etc/machine-id"
rm -f "$T"/etc/ssh/ssh_host_*

# Remove the stock alarm user; root gets an initial password the owner
# changes on first login (USB serial and SSH over the USB link only).
chroot "$T" /bin/bash -c 'userdel -r alarm 2>/dev/null || true; echo "root:ovaltine" | chpasswd'

# The phone owner's account: autologin into the phone shell (greetd), agents
# run as this user with passwordless sudo so they can manage the system.
chroot "$T" env TU="$TREE_USER" /bin/bash -c 'id $TU >/dev/null 2>&1 || useradd -m -G wheel,video,input,audio,render -s /bin/bash $TU; echo "$TU:ovaltine" | chpasswd'
# Agent guardrails (rootfs-plan/GUARDRAILS.md): agents get root only through
# phone-sudo's policy, and every turn is a snapper pre/post pair (phone-snap).
rm -f "$T/etc/sudoers.d/20-$TREE_USER-agents"
# The agents' wide rule (phone-sudo, phone-snap without a password): every image keeps a copy, and a
# release image gets the rule itself only when the owner turns Agents on (phone-setup op "agents-root", board task #242).
# The phone's own features use the narrow 15-phone-system (phone-core) on every image.
install -m 0644 "$T/etc/sudoers.d/20-phone-agents" "$T/usr/local/lib/phone-agent/sudoers-agents"
if [ "$RELEASE" = 1 ]; then rm -f "$T/etc/sudoers.d/20-phone-agents"; fi
chown -R root:root "$T/usr/local/bin" "$T/usr/local/lib/phone-agent" "$T/etc/sudoers.d" "$T/etc/phone" "$T/etc/snapper"
chmod 0755 "$T"/usr/local/bin/phone-* "$T"/usr/local/lib/phone-agent/bin/* "$T"/usr/local/lib/phone-agent/*.sh
chmod 0440 "$T"/etc/sudoers.d/*
chmod 0644 "$T/etc/phone/guard.conf" "$T"/etc/systemd/system/phone-*.service "$T/etc/systemd/zram-generator.conf" "$T"/etc/sysctl.d/90-phone-memory.conf "$T"/etc/tmpfiles.d/phone-memory.conf
find "$T/etc/snapper" -type f -exec chmod 0644 {} +
chroot "$T" visudo -c >/dev/null
# Phone shell (home screen, agents) from port/phone-seed, as a git repo.
rm -rf "$T/home/$TREE_USER/phone"; cp -a "$PORT/phone-seed" "$T/home/$TREE_USER/phone"
retoken "$T/home/$TREE_USER/phone"
# Release: the development owner's own web apps (made with Add to Home Screen) are not part of the product. Google
# Voice (apps/voice) is not preinstalled either (board #343); the call framework picks it up if the owner adds it.
# Our MapLibre app (apps/maps) stays in the source but not on the image (board #356). Since 8.2 (owner 2026-11-25) a
# fresh image preinstalls no web apps at all, not even Gmail or Google Maps: the first-run welcome offers them, with
# other popular sites, from phone-seed/sites (all unticked).
if [ "$RELEASE" = 1 ]; then
  for a in instagram x youtube yt-music yt-music-2 voice paddle-duel maps gmail google-maps; do rm -rf "$T/home/$TREE_USER/phone/apps/$a"; done
fi
# Editor and patch leftovers and Python caches from the development tree stay out of the image.
find "$T/home/$TREE_USER/phone" \( -name '*.orig' -o -name '*.rej' -o -name '__pycache__' -o -name '.pytest_cache' -o -name '.ruff_cache' \) -prune -exec rm -rf {} +
H=$T/home/$TREE_USER
mkdir -p "$H/.config/hypr" "$H/.config/systemd/user" "$H/.ssh"
ln -sf /home/$TREE_USER/phone/hypr/hyprland.lua "$H/.config/hypr/hyprland.lua"
# Every user unit of the phone repo is linked (hyprland.lua starts phone-locker, phone-idled, phone-thermald and the
# rest by name; before 2026-11-01 only 8 were linked, so a fresh image had no lock, screen timeout or thermal policy).
for f in "$PORT"/phone-seed/systemd/*.service "$PORT"/phone-seed/systemd/*.socket "$PORT"/phone-seed/systemd/*.timer "$PORT"/phone-seed/systemd/*.path; do
  [ -e "$f" ] || continue; u=$(basename "$f"); ln -sf "/home/$TREE_USER/phone/systemd/$u" "$H/.config/systemd/user/$u"
done
# Release: enable (WantedBy= links) the user units the development phone has enabled (tools/rootfs-drift), or else
# every socket, path and timer of the repo.
enable_user_unit() { # $1 = unit name in phone-seed/systemd
  local f="$PORT/phone-seed/systemd/$1" w
  [ -f "$f" ] || return 0
  for w in $(sed -n 's/^WantedBy=//p' "$f" | tr ' ' '\n'); do
    mkdir -p "$H/.config/systemd/user/$w.wants"; ln -sf "/home/$TREE_USER/phone/systemd/$1" "$H/.config/systemd/user/$w.wants/$1"
  done
}
if [ "$RELEASE" = 1 ]; then
  if [ -s "$PORT/rootfs/manifest/user-units-enabled.txt" ]; then
    while read -r u; do enable_user_unit "$u"; done < "$PORT/rootfs/manifest/user-units-enabled.txt"
  else
    for f in "$PORT"/phone-seed/systemd/*.socket "$PORT"/phone-seed/systemd/*.path "$PORT"/phone-seed/systemd/*.timer; do
      [ -e "$f" ] && enable_user_unit "$(basename "$f")"
    done
  fi
fi
# Release: phone-server refuses /api/* without the per-boot token (docs/API.md "Token"); the development phone stays on
# "log". phone-shell.py keeps retrying for the token, so the shell's own pages always get it.
if [ "$RELEASE" = 1 ]; then
  mkdir -p "$H/.config/systemd/user/phone-server.service.d"
  printf '[Service]\nEnvironment=PHONE_API_AUTH=enforce\n' > "$H/.config/systemd/user/phone-server.service.d/10-release-auth.conf"
fi
# App memory (docs/MEMORY.md): drop-ins for the user manager's app.slice, where bin/app-run puts every app.
ln -sfn /home/$TREE_USER/phone/systemd/app.slice.d "$H/.config/systemd/user/app.slice.d"
ln -sfn /home/$TREE_USER/phone/systemd/app-.scope.d "$H/.config/systemd/user/app-.scope.d"   # 5 s stop for app scopes (2026-11-08)
ln -sfn "/home/$TREE_USER/phone/systemd/app-desktop:steam-bigpicture-.scope.d" "$H/.config/systemd/user/app-desktop:steam-bigpicture-.scope.d"   # Steam: 20 s
ln -sfn "/home/$TREE_USER/phone/systemd/phone-.service.d" "$H/.config/systemd/user/phone-.service.d"   # oomd never kills the phone's own units (#143)
ln -sfn /home/$TREE_USER/phone/systemd/phone-ocserve.service.d "$H/.config/systemd/user/phone-ocserve.service.d"   # oomd: avoid, not omit
# Patch mods (#275, #287): the units bin/phone-launch starts get its drop-in, linked by file into a real directory so a
# release drop-in (phone-server.service.d above) can sit beside it.
for f in "$PORT"/phone-seed/systemd/*.service.d/launch.conf; do
  [ -e "$f" ] || continue; d=$(basename "$(dirname "$f")")
  mkdir -p "$H/.config/systemd/user/$d"; ln -sf "/home/$TREE_USER/phone/systemd/$d/launch.conf" "$H/.config/systemd/user/$d/launch.conf"
done
# Notifications: D-Bus activation for phone-notifyd (no mako: it would claim the same name), and the notify CLI on PATH.
mkdir -p "$H/.local/share/dbus-1/services" "$H/.local/bin"
ln -sf /home/$TREE_USER/phone/dbus/org.freedesktop.Notifications.service "$H/.local/share/dbus-1/services/org.freedesktop.Notifications.service"
ln -sf /home/$TREE_USER/phone/bin/notify "$H/.local/bin/notify"
# The phone's own file handlers (Files, Photos, Player, Documents, Share, Mods: phone-seed/share/applications) and the
# defaults that make them open folders, pictures, video, music and PDFs (board #352: release 8 had neither, so a PDF
# opened in Papers and nothing opened in Photos or Player). Settings > Default apps changes them later (shell/defaults.mjs).
mkdir -p "$H/.local/share/applications" "$H/.config"
for f in "$PORT"/phone-seed/share/applications/*.desktop; do
  [ -e "$f" ] || continue; ln -sf "/home/$TREE_USER/phone/share/applications/$(basename "$f")" "$H/.local/share/applications/$(basename "$f")"
done
if [ ! -s "$H/.config/mimeapps.list" ]; then
  {
    echo "[Default Applications]"
    echo "inode/directory=phone-files.desktop"
    echo "application/pdf=phone-documents.desktop"
    echo "application/x-phone-mod=phone-mods.desktop"
    for m in image/jpeg image/png image/webp image/gif image/avif image/heif image/heic; do echo "$m=phone-photos.desktop"; done
    sed -n 's/^MimeType=//p' "$PORT/phone-seed/share/applications/phone-player.desktop" | tr ';' '\n' | grep -E '^(video|audio)/' | sed 's/$/=phone-player.desktop/'
  } > "$H/.config/mimeapps.list"
fi
# Keyboard haptics: feedbackd theme "phone" (phone-hapticd selects it and sets its strength).
mkdir -p "$H/.config/feedbackd/themes"
ln -sf /home/$TREE_USER/phone/feedbackd/phone.json "$H/.config/feedbackd/themes/phone.json"
# Chromium flags live in the phone repo.
ln -sf /home/$TREE_USER/phone/config/chromium-flags.conf "$H/.config/chromium-flags.conf"
# An unencrypted default keyring: the session autologins, so there is no password to
# unlock a real one and every app (Chromium, agent CLIs) would prompt. Files are mode 600.
mkdir -p "$H/.local/share/keyrings"
printf "[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n" > "$H/.local/share/keyrings/Default_keyring.keyring"
printf Default_keyring > "$H/.local/share/keyrings/default"
chmod 700 "$H/.local/share/keyrings"; chmod 600 "$H/.local/share/keyrings/Default_keyring.keyring"
if [ -n "$SSH_PUB" ]; then install -m 600 "$SSH_PUB" "$H/.ssh/authorized_keys"; else rm -f "$H/.ssh/authorized_keys"; fi
grep -q local/bin "$H/.bashrc" 2>/dev/null || echo 'export PATH=$HOME/.local/bin:$PATH' >> "$H/.bashrc"
# User-level agent CLIs: Antigravity CLI (`agy`). Use the local bootstrapper if present; in the public tree
# (where rootfs/installers is excluded because the bootstrapper carries no redistribution licence), fetch the
# official linux_arm64 release manifest directly from Google, verify its sha512, and install ~/.local/bin/agy.
chroot "$T" env TU="$TREE_USER" /bin/bash -c 'chown -R $TU:$TU /home/$TU; cd /home/$TU/phone && su $TU -c "git init -q -b main && git config user.name Phone && git config user.email phone@ovaltine.local && git config core.fsync all && git add -A && git commit -qm \"Initial phone shell\""'
if [ -f "$PORT/rootfs/installers/antigravity-install.sh" ]; then
  install -m 755 "$PORT/rootfs/installers/antigravity-install.sh" "$T/tmp/"
  chroot "$T" su - "$TREE_USER" -c 'bash /tmp/antigravity-install.sh >/dev/null; ls ~/.local/bin'
  rm -f "$T/tmp/antigravity-install.sh"
else
  chroot "$T" su - "$TREE_USER" -c 'python3 - <<'\''PY'\''
import hashlib, json, os, tarfile, tempfile, urllib.request
m = json.loads(urllib.request.urlopen("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json", timeout=30).read())
with tempfile.TemporaryDirectory() as td:
    arc = os.path.join(td, "agy.tar.gz")
    urllib.request.urlretrieve(m["url"], arc)
    got = hashlib.sha512(open(arc, "rb").read()).hexdigest()
    assert got == m["sha512"], "agy sha512 mismatch: " + got   # no quotes inside an f-string here: 8.1 died on that (SyntaxError) and shipped without agy
    with tarfile.open(arc, "r:gz") as tf:
        name = next(x for x in tf.getnames() if os.path.basename(x) in ("antigravity", "agy"))
        tf.extract(name, td)
        src = os.path.join(td, name)
    dst = os.path.expanduser("~/.local/bin/agy")
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    os.replace(src, dst)
    os.chmod(dst, 0o755)
PY
ls ~/.local/bin'
fi
# Voice assistant (#347): sherpa-onnx v1.13.8 (aarch64), the wake word model (sherpa-onnx-kws-zipformer-gigaspeech-3.3M),
# the streaming recognizer, the Pocket and Piper voices, and phone-voxd/phone-pocketd built here, so "Hey <name>" works
# on first boot with nothing to download. assistant/build.sh does it in the chroot exactly as on the phone, and every
# download must match assistant/pins.sha256 (ASSISTANT_REQUIRE_PINS=1). Downloads stay in $PORT/tmp/assistant-dl
# between builds and never go in the image. Licences: assistant/README.md and docs/SOURCE.md (espeak-ng, GPL-3.0, is
# linked into libsherpa-onnx-c-api.so; tools/gpl-source ships its source). A release image stops when this fails; a
# development image warns (assistant/build.sh can be run on the phone later).
if [ -f "$PORT/assistant/build.sh" ]; then
  AD=/home/$TREE_USER/.local/share/phone/assistant
  ADL=$PORT/tmp/assistant-dl; mkdir -p "$ADL"
  rm -rf "$T/tmp/assistant-src"; mkdir -p "$T/tmp/assistant-src/tools" "$T/tmp/assistant-dl"
  cp -a "$PORT/assistant/build.sh" "$PORT/assistant/pins.sha256" "$PORT/assistant/helper" "$PORT/assistant/ortinc" "$T/tmp/assistant-src/"
  cp -a "$PORT/assistant/tools/pocket-tokens.py" "$T/tmp/assistant-src/tools/"
  aok=1
  # ffmpeg cuts the voice clips (a release image already has it through mpv)
  chroot "$T" /bin/bash -c 'pacman -Q ffmpeg >/dev/null 2>&1 || pacman -S --noconfirm --needed ffmpeg >/dev/null' || aok=0
  umount "$T/tmp/assistant-dl" 2>/dev/null || true; mount --bind "$ADL" "$T/tmp/assistant-dl"
  trap 'umount "$T/tmp/assistant-dl" 2>/dev/null; cleanup' EXIT
  [ "$aok" = 0 ] || chroot "$T" env ASSISTANT_DIR="$AD" ASSISTANT_DL=/tmp/assistant-dl ASSISTANT_REQUIRE_PINS=1 \
    bash /tmp/assistant-src/build.sh || aok=0
  umount "$T/tmp/assistant-dl"; trap cleanup EXIT; rmdir "$T/tmp/assistant-dl"; rm -rf "$T/tmp/assistant-src" "$T$AD/dl"
  # espeak-ng's language definitions and voice variants that the English voices never load carry people's names
  # (variants named after a person, maintainer lines), which can match an account name that a public build cannot
  # know (#348). Drop all of them: every lang/ file outside gmw/en* and every voices/!v variant. The *_dict files and
  # the English language files stay, so English phonemes are unchanged; a name in those still stops the release check.
  if [ -d "$T$AD/models" ]; then
    find "$T$AD/models" -path '*/espeak-ng-data/*' -type f \
      \( \( -path '*/espeak-ng-data/lang/*' ! -path '*/espeak-ng-data/lang/gmw/en*' \) -o -path '*/espeak-ng-data/voices/!v/*' \) \
      -delete || true
  fi
  chroot "$T" chown -R "$TREE_USER:$TREE_USER" "/home/$TREE_USER/.local"
  if [ "$aok" = 1 ] && [ -x "$T$AD/bin/phone-voxd" ] && [ -x "$T$AD/bin/phone-pocketd" ] \
     && [ -s "$T$AD/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model" ]; then
    echo "assistant: $(du -sh "$T$AD" | cut -f1) in ~/.local/share/phone/assistant (wake word model, recognizer, voices, phone-voxd)"
  elif [ "$RELEASE" = 1 ]; then
    echo "assistant: install failed (above); a release image must ship the wake word listener (#347)"; exit 1
  else
    echo "WARNING: assistant not installed; run assistant/build.sh on the phone"
  fi
fi
# BlueZ: retry a classic device's failed name request after 30 s, not the default 300 (#46: a pad found while a
# Settings scan ends keeps "no name" for five minutes of rescans). Edits only that key in [General],
# leaving other keys alone (active key kept
# if already set, the commented default replaced, else added under [General]).
python3 - "$T/etc/bluetooth/main.conf" <<'EOF' || echo "WARNING: BlueZ RemoteNameRequestRetryDelay not set"
import re, sys
path = sys.argv[1]
text = open(path).read()
line = "RemoteNameRequestRetryDelay = 30"
if re.search(r"^\s*RemoteNameRequestRetryDelay\s*=\s*30\s*$", text, re.M):
    sys.exit()
if re.search(r"^\s*RemoteNameRequestRetryDelay\s*=.*$", text, re.M):
    text = re.sub(r"^\s*RemoteNameRequestRetryDelay\s*=.*$", line, text, count=1, flags=re.M)
elif re.search(r"^\s*#\s*RemoteNameRequestRetryDelay\s*=.*$", text, re.M):
    text = re.sub(r"^\s*#\s*RemoteNameRequestRetryDelay\s*=.*$", line, text, count=1, flags=re.M)
elif re.search(r"^\[General\]\s*$", text, re.M):
    text = re.sub(r"^\[General\]\s*$", "[General]\n" + line, text, count=1, flags=re.M)
else:
    text = "[General]\n" + line + "\n\n" + text
open(path, "w").write(text)
EOF

# SSH: key login for root (the port's key), passwords off.
install -d -m 700 "$T/root/.ssh"
if [ -n "$SSH_PUB" ]; then install -m 600 "$SSH_PUB" "$T/root/.ssh/authorized_keys"; else rm -f "$T/root/.ssh/authorized_keys"; fi
mkdir -p "$T/etc/ssh/sshd_config.d"
printf "PermitRootLogin prohibit-password\nPasswordAuthentication no\n" > "$T/etc/ssh/sshd_config.d/10-ovaltine.conf"

# USB serial console (the initramfs set up the gadget; ttyGS0 is its ACM
# port): root shell for the host tooling, physical USB access only.
mkdir -p "$T/etc/systemd/system/serial-getty@ttyGS0.service.d"
cat > "$T/etc/systemd/system/serial-getty@ttyGS0.service.d/autologin.conf" <<'EOF'
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin root --noclear --keep-baud 115200 %I $TERM
EOF
ln -sf /usr/lib/systemd/system/serial-getty@.service \
  "$T/etc/systemd/system/getty.target.wants/serial-getty@ttyGS0.service"

# USB network: the phone is 172.16.42.1, and hands the host an address.
mkdir -p "$T/etc/systemd/network"
cat > "$T/etc/systemd/network/10-usb0.network" <<'EOF'
[Match]
Name=usb0

[Network]
Address=172.16.42.1/24
DHCPServer=yes
LinkLocalAddressing=ipv6
IPv6AcceptRA=no

[DHCPServer]
PoolOffset=1
PoolSize=1
EmitDNS=no
EOF
chroot "$T" systemctl enable systemd-networkd sshd NetworkManager bluetooth ovaltine-bdaddr upower avahi-daemon greetd ovaltine-pwrkey systemd-oomd
chroot "$T" systemctl disable getty@tty1 2>/dev/null || true
# Release: system units the development phone has enabled (tools/rootfs-drift) that the overlay and packages
# provide; sshd and consoles are left to release-credentials.sh below.
if [ "$RELEASE" = 1 ] && [ -s "$PORT/rootfs/manifest/units-enabled.txt" ]; then
  while read -r u; do
    case "$u" in *@*|sshd.service|getty*|serial-getty*|systemd-*) continue;; esac
    # Development diagnostics stay off in owners' images (#143): the flight recorder fdatasyncs about once a second
    # while events flow, and netconsole sends the kernel log to a LAN address.
    case "$u" in phone-flightd.service|phone-netconsole.service) continue;; esac
    [ -e "$T/etc/systemd/system/$u" ] || [ -e "$T/usr/lib/systemd/system/$u" ] || { echo "release: unit $u not in the image"; continue; }
    chroot "$T" systemctl enable "$u" >/dev/null 2>&1 || echo "release: could not enable $u"
  done < "$PORT/rootfs/manifest/units-enabled.txt"
fi
if [ "$RELEASE" = 1 ]; then
  mkdir -p "$T/etc/phone"; echo "release $(date -u +%Y-%m-%d)" > "$T/etc/phone/release"   # read by firstboot.sh and boot-ok.sh
  # #242: no passwordless root for agents in a release tree, and the copy phone-setup installs from is there.
  if [ -e "$T/etc/sudoers.d/20-phone-agents" ] || [ ! -s "$T/usr/local/lib/phone-agent/sudoers-agents" ] || [ ! -s "$T/etc/sudoers.d/15-phone-system" ] || [ ! -x "$T/usr/local/sbin/phone-core" ]; then
    echo "release tree: /etc/sudoers.d/20-phone-agents must be absent, and sudoers-agents, 15-phone-system and phone-core present"; exit 1
  fi
  # Packages built for the phone (patched) must not be replaced by the repo's on an update.
  sed -i "/^#\?IgnorePkg/d; /^\[options\]/a IgnorePkg = $RELEASE_HOLD" "$T/etc/pacman.conf"
  # Package cache: keep the last 2 versions (pacman-contrib), weekly.
  chroot "$T" systemctl enable paccache.timer >/dev/null 2>&1 || echo "release: paccache.timer missing (pacman-contrib)"
  # Journal: capped, and the 5 s sync of the reset hunt (50-resets-sync.conf) is not shipped.
  rm -f "$T/etc/systemd/journald.conf.d/50-resets-sync.conf"
  mkdir -p "$T/etc/systemd/journald.conf.d"
  printf "[Journal]\nSystemMaxUse=200M\n" > "$T/etc/systemd/journald.conf.d/60-release.conf"
  # Build caches root left behind (npm i -g above, uv, opencode's first run): about 650 MB nobody on the phone uses.
  rm -rf "$T/root/.npm" "$T/root/.cache/uv" "$T/root/.cache/opencode"
fi
# Release: no default passwords, no root autologin on the USB console, sshd only with an owner key; the owner sets
# the password on the first-boot screen (board task #18, shell lane: rootfs/release-credentials.sh).
if [ "$RELEASE" = 1 ]; then
  [ -f "$PORT/rootfs/release-credentials.sh" ] || { echo "RELEASE=1 needs rootfs/release-credentials.sh (#18)"; exit 1; }
  bash "$PORT/rootfs/release-credentials.sh" "$T" "$SSH_PUB"
fi
# systemd-networkd-wait-online is masked by the overlay (a /dev/null link): networkd only runs usb0, so it
# failed after 2 minutes on every boot without the USB cable; NetworkManager-wait-online stands for
# network-online.target (archlinux-keyring-wkd-sync).
# NetworkManager handles wlan0; networkd owns usb0 only.
mkdir -p "$T/etc/NetworkManager/conf.d"
printf "[keyfile]\nunmanaged-devices=interface-name:usb0\n" > "$T/etc/NetworkManager/conf.d/10-usb0.conf"
# ath11k on this board drops the PCIe link around NM's MAC randomization.
printf "[device]\nwifi.scan-rand-mac-address=no\n" > "$T/etc/NetworkManager/conf.d/20-ath11k.conf"

# Pet the Gunyah hypervisor watchdog (32 s maximum).
mkdir -p "$T/etc/systemd/system.conf.d"
printf "[Manager]\nRuntimeWatchdogSec=20s\nRebootWatchdogSec=30s\n" > "$T/etc/systemd/system.conf.d/10-watchdog.conf"

# 5. btrfs image, made with the target's own btrfs-progs (the build
# container's are too old for --subvol): stage @, @home and @snapshots,
# then mkfs --rootdir from inside the chroot.
rm -f "$OUT/ovaltine-root.img"
if [ -f "$ML.ovaltine-orig" ]; then  # ALARM_MIRROR above: the image keeps the distro's mirrorlist (a newer .pacnew wins)
  if [ -f "$ML.pacnew" ]; then mv -f "$ML.pacnew" "$ML"; rm -f "$ML.ovaltine-orig"; else mv -f "$ML.ovaltine-orig" "$ML"; fi
  echo "mirrorlist restored: $(grep -c '^Server' "$ML") servers"
fi
if grep -q '^# ovaltine-build-only$' "$PC"; then   # the build-only pacman options above
  sed -i '/^# ovaltine-build-only$/,/^# ovaltine-build-only-end$/d; s/^#ovaltine-build-only-pd //' "$PC"
  grep -qE '^(DisableSandbox|DisableDownloadTimeout)|ovaltine-build-only' "$PC" && { echo "build-rootfs: build-only pacman options still in pacman.conf" >&2; exit 1; }
  echo "build-only pacman options removed; image: $(grep -E '^ParallelDownloads' "$PC")"
fi
cleanup; trap - EXIT
if [ -n "${PKGCACHE:-}" ]; then   # the cache volume stays out of the image
  grep -q " $PCD " /proc/mounts && { echo "build-rootfs: pacman cache volume still mounted on the tree" >&2; exit 1; }
  [ -z "$(ls -A "$PCD" 2>/dev/null)" ] || { echo "build-rootfs: the tree's own pacman cache is not empty: $(ls -A "$PCD" | head -3)" >&2; exit 1; }
  echo "pacman cache volume unmounted; the tree's own cache is empty"
fi
du -sh "$T"
ST=/work/stage
rm -rf "$ST"; mkdir -p "$ST/@" "$ST/@home" "$ST/@snapshots"
rsync -aHAX --exclude='/home/*' --exclude='/mnt/*' "$T/" "$ST/@/"
rsync -aHAX "$T/home/" "$ST/@home/"
mkdir -p "$ST/@/.snapshots" "$ST/@/var/lib/phone-boot"
# Release: logs, caches and /var/tmp are their own top-level subvolumes (@log, @cache, @var_tmp, mounted by fstab), so root snapshots
# and boot rollbacks (which rename @) neither hold nor rewind them; the owner's cache and media folders are nested
# subvolumes in @home, outside the home snapshots.
if [ "$PHONE_USER" != "$TREE_USER" ]; then
  (cd "$PORT/rootfs/overlay" && find . -type f | sed 's|^\./||') > "$T/tmp/overlay-files.txt"
  install -m 755 "$PORT/tools/release/rename-user" "$T/tmp/rename-user"
  # Files of repo packages (not our own phone-* packages) are third party: a name there is an author, not the account.
  chroot "$T" /bin/bash -c 'pacman -Qlq $(pacman -Qq | grep -v "^phone-") | grep -v "/$" | sed "s|^/||" | sort -u > /tmp/packaged-files.txt'
  # and the Antigravity CLI the installer put in the home (a vendor binary; paths relative to @home, before and after)
  # and udev's compiled hardware database (made from the packages' hwdb.d files by a pacman hook)
  printf '%s\n' "$TREE_USER/.local/bin/agy" "$PHONE_USER/.local/bin/agy" usr/lib/udev/hwdb.bin >> "$T/tmp/packaged-files.txt"
  # and the voice assistant's downloads (#347: sherpa-onnx, the models, espeak-ng's data), not its own bin/ and config
  if [ -d "$ST/@home/$TREE_USER/.local/share/phone/assistant" ]; then
    (cd "$ST/@home" && find "$TREE_USER/.local/share/phone/assistant" -mindepth 1 \( -path '*/assistant/bin' -prune \) -o \
      ! -type d ! -name config.json -print) | while IFS= read -r f; do printf '%s\n%s\n' "$f" "$PHONE_USER/${f#*/}"; done \
      >> "$T/tmp/packaged-files.txt"
  fi
  mkdir -p "$T/mnt/stage"; mount --bind "$ST" "$T/mnt/stage"
  # /dev, /proc, /sys: pacman reads its list on stdin and git opens /dev/null
  for d in dev proc sys; do mount --rbind /$d "$T/$d"; done
  trap 'umount "$T/mnt/stage" 2>/dev/null; cleanup' EXIT
  # with the target's python: the build container may have none
  chroot "$T" python3 -I /tmp/rename-user --always /tmp/overlay-files.txt --packaged /tmp/packaged-files.txt $TREE_USER "$PHONE_USER" /mnt/stage/@ /mnt/stage/@home
  # the shell's git history was committed with the old paths in its files: start it again from the renamed ones
  # (as TREE_USER, the tree's name for the same uid)
  chroot "$T" /bin/bash -c "cd /mnt/stage/@home/$PHONE_USER/phone && rm -rf .git && su $TREE_USER -c 'git init -q -b main && git config user.name Phone && git config user.email phone@ovaltine.local && git config core.fsync all && git add -A && git commit -qm \"Initial phone shell\"'"
  chroot "$T" python3 -I /tmp/rename-user --always /tmp/overlay-files.txt --packaged /tmp/packaged-files.txt --check $TREE_USER /mnt/stage/@ /mnt/stage/@home \
    || { echo "PHONE_USER=$PHONE_USER: the old account name is still in the image tree (list above); not building the image"; exit 1; }
  umount "$T/mnt/stage"; cleanup; trap - EXIT
  rm -f "$T/tmp/rename-user" "$T/tmp/overlay-files.txt" "$T/tmp/packaged-files.txt"
fi
SUBVOLS=""
if [ "$RELEASE" = 1 ]; then
  mv "$ST/@/var/log" "$ST/@log"; mkdir -p "$ST/@/var/log"
  mv "$ST/@/var/cache" "$ST/@cache"; mkdir -p "$ST/@/var/cache"
  # /var/tmp too (as on the development phone since 2026-11-03, storage task #34): nofail, so a missing @var_tmp
  # falls back to the empty /var/tmp in @ (1777) instead of stopping the boot.
  mv "$ST/@/var/tmp" "$ST/@var_tmp"; mkdir -p "$ST/@/var/tmp"; chmod 1777 "$ST/@var_tmp" "$ST/@/var/tmp"
  SUBVOLS="--subvol rw:@log --subvol rw:@cache --subvol rw:@var_tmp"
  muid=$(awk -F: -v u="$TREE_USER" '$1==u{print $3":"$4}' "$T/etc/passwd")
  for d in "@home/$PHONE_USER/.cache" "@home/$PHONE_USER/Pictures" "@home/$PHONE_USER/Videos" "@home/$PHONE_USER/Downloads"; do
    mkdir -p "$ST/$d"; chown "$muid" "$ST/$d"
    SUBVOLS="$SUBVOLS --subvol rw:$d"
  done
fi
# Clock floor (#342): the phone's rtc0 counts from 1970 and a fresh image has no saved RTC offset
# (ovaltine-rtc-offset), so until timesyncd's first sync the clock is systemd's built-in epoch, months old. TLS
# then fails (Flathub's certificate is newer than that), and the store opened at the end of setup on "Can't Reach
# Flathub". systemd starts the clock at no earlier than the mtime of /usr/lib/clock-epoch: make that the build time.
touch "$ST/@/usr/lib/clock-epoch"
truncate -s "$SIZE" "$OUT/ovaltine-root.img"
mkdir -p "$T/mnt/stage" "$T/mnt/out"
mount --bind "$ST" "$T/mnt/stage"; mount --bind "$OUT" "$T/mnt/out"
for d in dev proc sys; do mount --rbind /$d "$T/$d"; done
trap 'umount "$T/mnt/stage" "$T/mnt/out" 2>/dev/null; cleanup' EXIT
chroot "$T" mkfs.btrfs -q -f -L ovaltine-root --rootdir /mnt/stage \
  --subvol rw:@ --subvol rw:@home --subvol rw:@snapshots $SUBVOLS --compress zstd:3 \
  /mnt/out/ovaltine-root.img
chroot "$T" btrfs check --readonly /mnt/out/ovaltine-root.img >/dev/null
umount "$T/mnt/stage" "$T/mnt/out"; cleanup; trap - EXIT
rm -rf "$ST"
(cd "$OUT" && sha256sum ovaltine-root.img > SHA256SUMS)   # a bare name, so sha256sum -c works wherever the folder is
echo "ROOTFS_OK $(du -h --apparent-size "$OUT/ovaltine-root.img" | cut -f1) ($(du -h "$OUT/ovaltine-root.img" | cut -f1) used)"
