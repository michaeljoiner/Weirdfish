#!/bin/bash
# SPDX-License-Identifier: MIT
# release.sh: a root image for someone else's 10T, built only from what is in the port (default deny: nothing is
# copied from the development phone, backup/ or private/).
#
#   rootfs/release.sh [--dry-run]                      list what would go in and run the checks (no Docker, no phone)
#   OWNER_SSH_PUBKEY=path rootfs/release.sh --build    checks, then RELEASE=1 build-rootfs.sh through tools/mac-heavy
#   PHONE_USER=name ...                                the account name in the image (default: private/phone-user, else phoneuser)
#   OWNER_FIRMWARE=dir|none ...                        firmware from tools/firmware/fetch-firmware (default firmware-owner/);
#                                                      none = firmware-free image, as published (#322)
#   ROOTFS_VOL=name ...                                Docker work volume (default ovaltine-rootfs; a new name = clean build)
#   DOCKER_IMAGE=name ...                              the build image (default ovaltine-build)
#   ALARM_MIRROR=http://host ...                       build from one Arch Linux ARM mirror (default: the redirector)
#   PACMAN_CACHE_VOL=name ...                          keep downloaded packages in that Docker volume across builds
#                                                      (build-only, never in the image; checked after the build)
#
# Before a release build, refresh the package lists from the phone with tools/rootfs-drift (read-only) and act on its
# report (built foreign packages into rootfs/pkgs/, our config files into rootfs/overlay/).
# Output of --build: rootfs/out-release/ovaltine-root.img + SHA256SUMS; flash it with RELEASE=1 tools/flash-all
# (RELEASE=1 also picks vendor_boot-release.img; ROOTFS= alone would flash the development vendor_boot with its root shells).
# Publish with every image, in the same release: the source tarball from tools/gpl-source --build (docs/SOURCE.md;
# GPL-2.0 section 3(a), the source accompanies the image and no written offer is made). Never an image without it.
# Exit: 0 clean, 1 a blocking check failed (the report says which), 2 usage.
set -uo pipefail
PORT=$(cd "$(dirname "$0")/.." && pwd)
MODE=${1:---dry-run}
case "$MODE" in --dry-run|--build) ;; *) sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2;; esac
TS=$(date +%Y%m%d-%H%M%S)
REP=$PORT/tmp/release/$TS; mkdir -p "$REP"
OUTF=$REP/manifest.txt
block=0; warn=0
say() { echo "$*" | tee -a "$OUTF"; }
BLOCK() { say "BLOCK  $*"; block=$((block + 1)); }
WARN() { say "WARN   $*"; warn=$((warn + 1)); }
OK() { say "ok     $*"; }
sz() { du -sh "$1" 2>/dev/null | cut -f1; }
outlinks() { # symlinks under $1 that point into backup/, private/ or an absolute Mac path
  find "$1" -type l 2>/dev/null | while read -r f; do
    t=$(readlink "$f")
    case "$t" in
      *backup/*|*private/*|/Users/*) echo "$f -> $t" ;;
    esac
  done
}
nf() { find "$1" -type f 2>/dev/null | wc -l | tr -d ' '; }

say "release manifest $TS (mode $MODE)"
say ""
say "== 1. Sources copied into the image (from rootfs/build-rootfs.sh with RELEASE=1)"
for d in rootfs/ArchLinuxARM-aarch64-latest.tar.gz initramfs/firmware rootfs/firmware rootfs/qcom-share rootfs/phone-stock rootfs/firmware-modem \
         rootfs/overlay phone-seed rootfs/installers rootfs/pkgs; do
  if [ -e "$PORT/$d" ]; then say "  $d: $(sz "$PORT/$d"), $(nf "$PORT/$d") files"; else WARN "$d missing"; fi
done
if [ -f "$PORT/out/modules.tar.gz" ] && [ -s "$PORT/out/modules.release" ]; then
  say "  out/modules.tar.gz: kernel modules $(cat "$PORT/out/modules.release") (must match the boot image that gets flashed; image-scan checks)"
elif [ "$MODE" = --build ]; then
  BLOCK "out/modules.tar.gz or out/modules.release missing: the image would have no kernel modules (#27)"
else
  WARN "out/modules.tar.gz or out/modules.release missing: --build refuses until they are there"
fi
say "  left out in release: phone-seed/apps/{instagram,x,youtube,yt-music,yt-music-2} (the development owner's own web apps; Gmail ships, #355)"
say "  left out in release: rootfs/qcom-share/sm8475/OnePlus/ovaltine/sensors/registry ($(nf "$PORT/rootfs/qcom-share/sm8475/OnePlus/ovaltine/sensors/registry") files, this phone's persist calibration)"
( cd "$PORT" && for d in initramfs/firmware rootfs/firmware rootfs/qcom-share rootfs/phone-stock rootfs/firmware-modem rootfs/overlay phone-seed \
    rootfs/installers rootfs/pkgs; do find "$d" -type f; done ) \
  | grep -v -E '^rootfs/qcom-share/sm8475/OnePlus/ovaltine/sensors/registry/|^phone-seed/apps/(instagram|x|youtube|yt-music|yt-music-2|voice|paddle-duel|maps|gmail|google-maps)/|/\.git/|/\.venv/|/__pycache__/|/\.pytest_cache/|/\.ruff_cache/|/\.build/' \
  | sort > "$REP/files.txt"
say "  every local rootfs build input (NOT the public repo; use tools/release/public-tree --list for the public repo): $(wc -l < "$REP/files.txt" | tr -d ' ') files, listed in $REP/files.txt"
md5 -q "$PORT/rootfs/ArchLinuxARM-aarch64-latest.tar.gz" 2>/dev/null | cmp -s - <(awk '{print $1}' "$PORT/rootfs/ArchLinuxARM-aarch64-latest.tar.gz.md5" 2>/dev/null) \
  && OK "Arch tarball md5 matches its .md5" || WARN "Arch tarball md5 does not match (or no .md5)"

say ""
say "== 2. Never in the image: backup/ and private/"
# Comments are skipped (after grep -n, so the line number prefix is allowed for). One read is allowed: TREE_USER from
# private/phone-user (#332), an account name only, absent from the public tree; a release with PHONE_USER set renames
# it away and rename-user --check stops the build if any of it is left (section 5).
refs=$(grep -n -E '(\.\./)*(backup|private)/' "$PORT/rootfs/build-rootfs.sh" | grep -v -E '^[0-9]+:[[:space:]]*#' \
  | sed 's|private/phone-user||g' | grep -E '(backup|private)/' || true)
[ -z "$refs" ] && OK "build-rootfs.sh does not reference backup/ or private/" || BLOCK "build-rootfs.sh references backup/ or private/: $refs"
for d in rootfs/overlay phone-seed rootfs/qcom-share rootfs/phone-stock rootfs/firmware rootfs/firmware-modem initramfs/firmware; do
  l=$(outlinks "$PORT/$d")
  [ -z "$l" ] && OK "$d: no symlinks into backup/, private/ or the Mac" || BLOCK "$d: symlink out of the port: $l"
done

say ""
say "== 3. Keys and per-device secrets"
if [ "$MODE" = --build ]; then
  if [ -z "${OWNER_SSH_PUBKEY:-}" ]; then WARN "no OWNER_SSH_PUBKEY: the image will have no SSH key (USB serial console only)"
  elif [ ! -s "$OWNER_SSH_PUBKEY" ]; then BLOCK "OWNER_SSH_PUBKEY $OWNER_SSH_PUBKEY missing"
  elif cmp -s "$OWNER_SSH_PUBKEY" "$PORT/keys/ovaltine_ed25519.pub"; then BLOCK "OWNER_SSH_PUBKEY is the development key"
  else OK "owner SSH key $(ssh-keygen -lf "$OWNER_SSH_PUBKEY" 2>/dev/null | awk '{print $2}')"; fi
else
  say "  SSH: release images get \$OWNER_SSH_PUBKEY or no key; keys/ovaltine_ed25519.pub (development) is refused"
fi
pat='BEGIN [A-Z ]*PRIVATE KEY|sk-ant-[A-Za-z0-9_-]{20}|ghp_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{30}|xox[abp]-[0-9A-Za-z-]{10}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|^psk=|"refresh_token" *: *"[^"]'
hits=$(grep -rIl -E "$pat" "$PORT/rootfs/overlay" "$PORT/phone-seed" "$PORT/rootfs/installers" "$PORT/rootfs/qcom-share" 2>/dev/null | grep -v -E '/node_modules/' || true)
[ -z "$hits" ] && OK "no private keys or tokens in overlay, phone-seed, installers, qcom-share" || BLOCK "secret-looking content: $(echo $hits)"
files=$(find "$PORT/rootfs/overlay" "$PORT/phone-seed" \( -name 'id_rsa*' -o -name 'id_ed25519*' -o -name '*.pem' -o -name '*.key' \
  -o -name authorized_keys -o -name known_hosts -o -name '.credentials*' -o -name '*.nmconnection' -o -path '*/system-connections/*' \
  -o -path '*/var/lib/bluetooth/*' -o -name 'ssh_host_*' -o -name machine-id \) 2>/dev/null | grep -v '/node_modules/' || true)
[ -z "$files" ] && OK "no key, credential, Wi-Fi, Bluetooth pairing or host-id files in overlay or phone-seed" || BLOCK "per-device files: $(echo $files)"
git_in_seed=$(find "$PORT/phone-seed" -maxdepth 2 -name .git 2>/dev/null)
[ -z "$git_in_seed" ] && OK "phone-seed has no .git (history of the owner's phone is not copied)" || WARN "phone-seed contains .git: $git_in_seed"

say ""
say "== 4. Packages"
base=$(sed -n '/pacman -S --noconfirm --needed \\/,/^  npm/p' "$PORT/rootfs/build-rootfs.sh" | grep -v -E 'pacman -S|npm' | tr -s ' \\\n' '\n' | grep -c .)
say "  base list in build-rootfs.sh: $base packages; npm: claude-code, codex, opencode"
if [ -s "$PORT/rootfs/manifest/packages-native.txt" ]; then
  OK "phone package list: $(wc -l < "$PORT/rootfs/manifest/packages-native.txt") native packages, captured $(stat -f %Sm -t %Y-%m-%d "$PORT/rootfs/manifest/packages-native.txt")"
else
  WARN "no rootfs/manifest/packages-native.txt yet: run tools/rootfs-drift (read-only on the phone) so the image matches the phone"
fi
for p in "$PORT"/rootfs/pkgs/*/; do
  n=$(ls "$p"*.pkg.tar.* 2>/dev/null | wc -l | tr -d ' ')
  case $n in 1) say "  foreign: $(basename "$(ls "$p"*.pkg.tar.*)")";; 0) WARN "$(basename "$p"): no built package";; *) BLOCK "$(basename "$p"): $n built packages (one per name, or pacman -U conflicts)";; esac
done
if [ -s "$PORT/rootfs/manifest/packages-foreign.txt" ]; then
  while read -r name ver; do
    [ -n "$name" ] || continue
    compgen -G "$PORT/rootfs/pkgs/$name/$name-$ver-*.pkg.tar.*" >/dev/null && continue
    # Same version, a later pkgrel built on purpose (steam pkgrel 2: the release downloader, packages/steam/README.md).
    built=$(ls "$PORT/rootfs/pkgs/$name/" 2>/dev/null | sed -n "s/^$name-\(${ver%-*}-[0-9.]*\)-[a-z0-9_]*\.pkg\.tar\..*/\1/p" | head -1)
    if [ -n "$built" ] && [ "${built##*-}" != "${ver##*-}" ] && \
       [ "$(printf '%s\n%s\n' "${built##*-}" "${ver##*-}" | sort -V | tail -1)" = "${built##*-}" ]; then
      OK "foreign $name: phone has $ver, rootfs/pkgs has the later release build $built"
    else
      WARN "phone has foreign $name $ver, not built in rootfs/pkgs (image would lack it or carry an older one)"
    fi
  done < "$PORT/rootfs/manifest/packages-foreign.txt"
else
  WARN "no rootfs/manifest/packages-foreign.txt: the phone's own builds (libcamera, hyprland, ...) are not checked"
fi

say ""
say "== 4b. Release system settings (board task #22)"
B=$PORT/rootfs/build-rootfs.sh; OV=$PORT/rootfs/overlay; SEED=$PORT/phone-seed
has() { grep -q -E "$2" "$1" 2>/dev/null; }
chk() { if has "$1" "$2"; then OK "$3"; else BLOCK "$3: not found (${1#"$PORT"/})"; fi; }
# user units: everything hyprland.lua starts by name must exist in phone-seed/systemd, and the build links them all
miss=""
for u in $(grep -o -E 'systemctl --user (start|restart|enable)[^"'"'"';]*' "$SEED/hypr/hyprland.lua" | sed -E 's/systemctl --user (start|restart|enable)//; s/--[a-z-]+//g' | tr ' ' '\n' | grep -E '^[a-z]' | sort -u); do
  case "$u" in *.*) f=$u;; *) f=$u.service;; esac
  [ -f "$SEED/systemd/$f" ] || miss="$miss $f"
done
[ -z "$miss" ] && OK "every user unit hyprland.lua starts exists in phone-seed/systemd ($(grep -o -E 'systemctl --user (start|restart)[^"'"'"';]*' "$SEED/hypr/hyprland.lua" | wc -l | tr -d ' ') start lines)" || BLOCK "hyprland.lua starts units that do not exist:$miss"
chk "$B" 'phone-seed/systemd/\*\.service' "all $(ls "$SEED"/systemd/*.service "$SEED"/systemd/*.socket "$SEED"/systemd/*.timer "$SEED"/systemd/*.path 2>/dev/null | wc -l | tr -d ' ') phone-seed user units linked (was 8)"
[ -s "$PORT/rootfs/manifest/user-units-enabled.txt" ] && OK "user units enabled as on the phone ($(wc -l < "$PORT/rootfs/manifest/user-units-enabled.txt" | tr -d ' '))" || WARN "no user-units-enabled.txt: every repo socket/path/timer gets enabled instead"
if [ -s "$PORT/rootfs/manifest/units-enabled.txt" ]; then
  OK "system units enabled as on the phone ($(wc -l < "$PORT/rootfs/manifest/units-enabled.txt" | tr -d ' '))"
  for u in phone-accel-evdev.service phone-te-watch.path phone-usb-replug.service fpjvd.service ovaltine-sync-state.service phone-lowbatt.service phone-doze-wake.timer; do
    grep -qx "$u" "$PORT/rootfs/manifest/units-enabled.txt" && say "  will enable $u (enabled on the phone)" || say "  stays disabled: $u (not enabled on the phone)"
  done
else
  WARN "no units-enabled.txt: overlay units without a .wants link (accel-evdev, te-watch.path, usb-replug, fpjvd, sync-state, lowbatt, doze-wake.timer) stay disabled"
fi
chk "$B" 'RELEASE_HOLD="libcamera' "IgnorePkg for libcamera (+ipa, tools, gst plugin)"
chk "$B" 'OVALTINE_REPO_PKGS="hyprland' "hyprland comes from the image's own repo [ovaltine] (#262)"
chk "$B" '\[ovaltine\]\\nSigLevel = Optional TrustAll\\nServer = file:///var/lib/ovaltine-repo' "[ovaltine] listed before [core] in pacman.conf"
chk "$B" 'repo-add -q ovaltine.db.tar.gz' "[ovaltine] repo database built in /var/lib/ovaltine-repo"
chk "$B" 'IgnorePkg = \$RELEASE_HOLD' "IgnorePkg written into pacman.conf [options]"
chk "$B" 'RELEASE_DROP="papers' "GNOME Papers left out; the Documents app opens PDFs (#352)"
chk "$B" 'application/pdf=phone-documents.desktop' "the phone's own file handlers linked and set as defaults (folders, pictures, video, music, PDFs; #352)"
chk "$B" 'python-cryptography poppler' "poppler installed for itself (pdftoppm, pdftotext for Files and Documents)"
chk "$B" 'for a in instagram x youtube yt-music yt-music-2 voice paddle-duel maps' "Gmail web app kept on fresh images; the other owner web apps, Voice and Paddle Duel dropped (#355)"
chk "$PORT/phone-seed/apps/google-maps/manifest.json" "\"url\"" "#356 the Google Maps web app ships in its place (apps/google-maps)"
for h in hyprland libcamera; do
  compgen -G "$PORT/rootfs/pkgs/$h/*.pkg.tar.*" >/dev/null && OK "patched package $h has a build in rootfs/pkgs" || WARN "patched package $h has no build in rootfs/pkgs: the image would get the repo's (unpatched) one"
done
chk "$B" 'subvol rw:@log --subvol rw:@cache' "/var/log and /var/cache are top-level subvolumes @log and @cache (outside root snapshots and rollbacks)"
chk "$B" 'subvol=/@log' "fstab mounts @log and @cache"
chk "$B" 'subvol rw:@var_tmp' "/var/tmp is the top-level subvolume @var_tmp (outside root snapshots; nofail)"
chk "$B" 'var/lib/phone-stock' "stock haptics waveforms and TFA modules go to /var/lib/phone-stock (from the owner's stage in release)"
grep -q 'rootfs/phone-stock/odm/etc/vibrator/vibrator_effect.json' "$PORT/tools/firmware/manifest.tsv" \
  && OK "firmware manifest stages phone-stock/odm/etc/vibrator/vibrator_effect.json (hapticd needs it)" \
  || BLOCK "tools/firmware/manifest.tsv has no rootfs/phone-stock/odm/etc/vibrator/vibrator_effect.json: release haptics would fall back"
chk "$B" '@home/\$PHONE_USER/\.cache" "@home/\$PHONE_USER/Pictures" "@home/\$PHONE_USER/Videos" "@home/\$PHONE_USER/Downloads' "~/.cache, Pictures, Videos, Downloads are nested subvolumes (outside home snapshots)"
chk "$B" 'NoUpgrade   = usr/lib/firmware/ath11k/WCN6855/hw2.0/board-2.bin' "pacman NoUpgrade keeps the port's Wi-Fi/BT firmware over linux-firmware-atheros"
chk "$B" 'pacman -S --noconfirm --needed pacman-contrib' "pacman-contrib installed"
chk "$B" 'systemctl enable paccache.timer' "paccache.timer enabled"
chk "$OV/usr/local/lib/phone-agent/boot-ok.sh" 'boot=ok,important=yes' "boot-ok snapshot is important=yes (number cleanup cannot remove the rollback target)"
chk "$OV/usr/local/lib/phone-agent/boot-ok.sh" '@broken-\[0-9\]\{8\}' "old @broken-* roots pruned after a good boot (release only, newest kept 7 days)"
chk "$B" 'rm -f "\$T/etc/systemd/journald.conf.d/50-resets-sync.conf"' "journald 5 s sync (reset hunt) not shipped"
chk "$B" 'SystemMaxUse=200M' "journald capped at 200M"
chk "$OV/usr/local/lib/phone-agent/firstboot.sh" 'ovaltine-\$suffix' "per-phone hostname ovaltine-xxxx at first boot (release only)"
chk "$B" 'etc/phone/release' "release marker /etc/phone/release written"
# #242: the agents' passwordless root is not in a release image; the owner turns it on with Agents (phone-setup).
chk "$B" 'if \[ "\$RELEASE" = 1 \]; then rm -f "\$T/etc/sudoers.d/20-phone-agents"; fi' "#242 release tree ships without /etc/sudoers.d/20-phone-agents (agents' passwordless root)"
chk "$B" 'release tree: /etc/sudoers.d/20-phone-agents must be absent' "#242 the build stops if the release tree still has 20-phone-agents"
chk "$B" "python-dbus python-cryptography poppler imagemagick librsvg" "#354 imagemagick and librsvg in the base packages (icon plating, web app icons)"
chk "$OV/usr/local/sbin/phone-setup" '"agents-root"' "#242 phone-setup installs and removes the rule (op agents-root, owner's PIN or password)"
chk "$OV/etc/sudoers.d/15-phone-system" 'NOPASSWD: /usr/local/sbin/phone-core \*$' "#242 the phone's own features use the narrow phone-core rule"
if grep -rnE '^[^#]*NOPASSWD' "$OV/etc/sudoers.d" 2>/dev/null | grep -vE '/(15-phone-system|20-phone-agents):' | grep -q .; then
  BLOCK "#242 another NOPASSWD rule in rootfs/overlay/etc/sudoers.d: only 15-phone-system (phone-core) may ship in a release image"
else
  OK "#242 no other NOPASSWD rule in the overlay's sudoers.d"
fi
if has "$PORT/initramfs/init" 'ovaltine.release=1'; then
  OK "initramfs: no telnet/serial root shell and no Volume Down shell with ovaltine.release=1 (Volume Up rollback kept)"
else
  m="initramfs still starts the USB telnet and serial root shells on every boot: apply kernel/drafts/release/0001-release-boot-no-usb-root-shells.diff and rebuild the kernel"
  if [ "$MODE" = --build ]; then BLOCK "$m"; else WARN "$m"; fi
fi
[ -f "$PORT/out/vendor_boot-release.img" ] && OK "out/vendor_boot-release.img present" || WARN "out/vendor_boot-release.img missing (comes with the kernel build after the draft above)"

say ""
say "== 5. Open items owned by other board tasks (not blocking this manifest)"
if [ -f "$PORT/rootfs/release-credentials.sh" ]; then
  OK "#18 first-boot credentials: rootfs/release-credentials.sh present (locks the default passwords, setup screen sets one)"
elif [ "$MODE" = --build ]; then
  BLOCK "#18 first-boot credentials: rootfs/release-credentials.sh missing; the image would ship root and phone-user password 'ovaltine'"
else
  say "  #18 first-boot credentials: rootfs/release-credentials.sh not there yet (shell lane); --build refuses without it"
fi
# The account name (#241): a release image is renamed at build time when PHONE_USER is set. Here, with no Docker, the
# same tool runs on a copy of the overlay and phone-seed under a probe name: any form of the old name it cannot
# replace (another letter case, part of a longer word, a file name, a binary) blocks, before a build finds it.
TU=$(head -1 "$PORT/private/phone-user" 2>/dev/null || true); TU=${TU:-phoneuser}   # the tree's account (build-rootfs.sh TREE_USER)
PU=${PHONE_USER:-$TU}
RU=$PORT/tools/release/rename-user
if [ -f "$RU" ] && has "$B" 'rename-user --always /tmp/overlay-files.txt --packaged /tmp/packaged-files.txt --check \$TREE_USER'; then
  RW=$(mktemp -d "${TMPDIR:-/tmp}/ovaltine-rename.XXXXXX")
  mkdir -p "$RW/root/home/phoneuser"
  rsync -a "$OV/" "$RW/root/" && rsync -a --exclude node_modules --exclude .git "$PORT/phone-seed/" "$RW/root/home/phoneuser/phone/"
  (cd "$OV" && find . -type f | sed 's|^\./||') > "$RW/always"
  python3 -I "$RU" --always "$RW/always" phoneuser renameprobe "$RW/root" >> "$OUTF" 2>&1
  if left=$(python3 -I "$RU" --always "$RW/always" --check phoneuser "$RW/root" 2>&1); then
    OK "#241 account name: a rename leaves no 'phoneuser' in the overlay or phone-seed (PHONE_USER=$PU for this run)"
  else
    echo "$left" >> "$OUTF"
    BLOCK "#241 account name: a rename would leave the old name in $(echo "$left" | grep -c '^left') places (listed in the report); fix the sources"
  fi
  rm -rf "$RW"
  [ "$PU" != "$TU" ] || say "  account name: $TU (the default). Set PHONE_USER=name for an image that goes to someone else"
else
  BLOCK "#241 account name: tools/release/rename-user or its step in build-rootfs.sh is missing"
fi
OF=${OWNER_FIRMWARE:-$PORT/firmware-owner}
if [ -x "$PORT/tools/firmware/stage-firmware.sh" ] || [ -f "$PORT/tools/firmware/stage-firmware.sh" ]; then
  OK "#19 firmware: release builds stage it from the owner's own extraction (tools/firmware/stage-firmware.sh, $(grep -c . "$PORT/tools/firmware/manifest.tsv" 2>/dev/null) manifest lines); the development phone's firmware trees are not used"
  if [ "$OF" = none ]; then OK "#322 OWNER_FIRMWARE=none: firmware-free image (redistributable files only); the phone installs its own on first boot (ovaltine-firmware.service) or tools/firmware/fetch-firmware --into-image adds it"
  elif [ -d "$OF" ]; then OK "owner firmware present: ${OF#"$PORT"/} ($(find "$OF" -type f | wc -l | tr -d ' ') files; private, never in gpl-source)"
    case $OF in "$PORT"/*) ;; *) BLOCK "OWNER_FIRMWARE must be under $PORT (the container sees /port)";; esac
  elif [ "$MODE" = --build ]; then BLOCK "no owner firmware at $OF: run tools/firmware/fetch-firmware first (your own phone over adb or ssh, a folder or a firmware repo), or set OWNER_FIRMWARE=none for a firmware-free image"
  else say "  owner firmware: none at ${OF#"$PORT"/} yet (tools/firmware/fetch-firmware, or OWNER_FIRMWARE=none); --build refuses without it"; fi
else
  if [ "$MODE" = --build ]; then BLOCK "#19: tools/firmware/stage-firmware.sh missing; the image would carry the development phone's firmware"
  else WARN "#19: tools/firmware/stage-firmware.sh missing"; fi
fi
# rootfs/pkgs (the packages built for the phone) is not in the public repo (56 MB of binaries, tools/release/public-allow.txt).
missing_pkgs=""
for n in hyprland; do compgen -G "$PORT/rootfs/pkgs/$n/*.pkg.tar.*" >/dev/null || missing_pkgs="$missing_pkgs $n"; done
if [ -n "$missing_pkgs" ]; then
  if [ "$MODE" = --build ]; then BLOCK "rootfs/pkgs has no built package for:$missing_pkgs. It is not in the public repo: build them from packages/ or unpack the release's packages archive into rootfs/pkgs (docs/INSTALL.md)"
  else say "  rootfs/pkgs: missing$missing_pkgs (not in the public repo; docs/INSTALL.md); --build refuses without them"; fi
elif ! compgen -G "$PORT/rootfs/pkgs/hexagonrpcd/*.pkg.tar.*" >/dev/null; then
  WARN "rootfs/pkgs has hyprland but not the sensor and modem packages (hexagonrpcd, rmtfs, ...): the image would build without them"
else OK "rootfs/pkgs: $(find "$PORT/rootfs/pkgs" -name '*.pkg.tar.*' | wc -l | tr -d ' ') built packages"; fi
say "  release boot image: needs INITRAMFS_FIRMWARE=<stage>/initramfs/firmware (kernel/drafts/release/0002) so boot.img carries no development-phone firmware either"
if [ -x "$PORT/rootfs/overlay/usr/local/sbin/ovaltine-sensor-registry" ] && [ -f "$PORT/rootfs/overlay/etc/systemd/system/hexagonrpcd-sdsp.service.d/05-registry.conf" ]; then
  say "  sensors/registry: not shipped; ovaltine-sensor-registry copies the phone's own from persist (read-only) at first boot (#174, UNTESTED on a phone)"
else
  BLOCK "sensors/registry is not shipped and rootfs/overlay has no ovaltine-sensor-registry to make the phone's own (#174)"
fi

say ""
say "== 6. Privacy audit: public tree and release image (board task #320)"
if [ -x "$PORT/tools/release/public-tree" ]; then
  if [ -s "$PORT/private/release-deny.txt" ]; then
    if "$PORT/tools/release/public-tree" --scan >> "$OUTF" 2>&1; then
      OK "#320 public-tree --scan: 0 blocking"
    else
      BLOCK "#320 public-tree --scan reported blocking privacy hits (see $OUTF)"
    fi
  else
    say "  #320 public-tree --scan skipped: no private/release-deny.txt in this tree"
  fi
fi
REL_IMG="$PORT/rootfs/out-release/ovaltine-root.img"
if [ -x "$PORT/tools/release/image-scan" ] && [ -f "$REL_IMG" ]; then
  if docker image inspect "${DOCKER_IMAGE:-ovaltine-build}" >/dev/null 2>&1; then
    BOOT_ARG=""
    [ -f "$PORT/out/vendor_boot-release.img" ] && BOOT_ARG="$PORT/out"
    if "$PORT/tools/release/image-scan" "$REL_IMG" "$BOOT_ARG" >> "$OUTF" 2>&1; then
      OK "#320 image-scan: 0 blocking on $(basename "$REL_IMG")"
    else
      BLOCK "#320 image-scan reported blocking privacy hits on $(basename "$REL_IMG") (see $OUTF)"
    fi
  elif [ "${IMAGE_SCAN:-0}" = 1 ]; then
    BLOCK "#320 IMAGE_SCAN=1 requested but Docker / ovaltine-build is not available"
  else
    say "  #320 image-scan skipped: Docker / ovaltine-build not running (run tools/release/image-scan with Docker up)"
  fi
fi

# #334: no written source offer; the source tarball goes out beside every image (docs/SOURCE.md)
if [ -f "$PORT/docs/SOURCE.md" ] && [ -f "$PORT/rootfs/overlay/usr/share/licenses/ovaltine/SOURCE.txt" ]; then
  OK "source notice present (docs/SOURCE.md, the image's SOURCE.txt)"
else
  BLOCK "source notice missing: docs/SOURCE.md or rootfs/overlay/usr/share/licenses/ovaltine/SOURCE.txt"
fi
say "  publish together: rootfs/out-release/ovaltine-root.img, its SHA256SUMS, the boot images, and the source tarball"
say "  from tools/gpl-source --build (tmp/gpl-source/ovaltine-source-<date>.tar). An image never goes out without it."
say ""
say "result: $block blocking, $warn warnings. Report: $OUTF"
[ $block = 0 ] || exit 1
[ "$MODE" = --build ] || exit 0

DI=${DOCKER_IMAGE:-ovaltine-build}
docker image inspect "$DI" >/dev/null 2>&1 || { echo "no $DI Docker image (docker build -t ovaltine-build docker/)"; exit 1; }
case "${OWNER_SSH_PUBKEY:-}" in ""|"$PORT"/*) ;; *) echo "OWNER_SSH_PUBKEY must be a file under $PORT (the container sees /port)"; exit 1;; esac
key=${OWNER_SSH_PUBKEY:+/port/${OWNER_SSH_PUBKEY#"$PORT"/}}
of=${OWNER_FIRMWARE:-}; case $of in ""|none) ;; *) of=/port/${of#"$PORT"/} ;; esac
# ROOTFS_VOL: the work volume (a fresh name gives a clean-room build; default ovaltine-rootfs)
# PACMAN_CACHE_VOL (optional): a Docker volume for downloaded packages, mounted at /pkgcache (outside /work and /port) and
# bind-mounted over the tree's pacman cache for the build only, so a rerun does not download everything again (8.2, #6).
cache=()
[ -z "${PACMAN_CACHE_VOL:-}" ] || cache=(-v "$PACMAN_CACHE_VOL":/pkgcache -e PKGCACHE=/pkgcache)
"$PORT/tools/mac-heavy" run rootfs-release -- docker run --rm --privileged \
  -v "${ROOTFS_VOL:-ovaltine-rootfs}":/work -v "$PORT":/port -e RELEASE=1 -e OWNER_SSH_PUBKEY="$key" -e PHONE_USER="${PHONE_USER:-}" \
  -e OWNER_FIRMWARE="$of" -e ALARM_MIRROR="${ALARM_MIRROR:-}" "${cache[@]}" \
  "$DI" bash /port/rootfs/build-rootfs.sh
rc=$?
[ $rc = 0 ] || exit $rc
# The build-only settings must not reach the image (8.2, #6): no build-only pacman.conf block or its options, the stock
# ParallelDownloads back, no saved build mirrorlist, and no downloaded packages in either pacman cache (@ and @cache).
# And the image must have its kernel modules, dm-mod among them, for the kernel in out/ (#44, from #27 and #7 item 8:
# 8.2's first upload had none and never left the splash). tools/release/check-modules does that part.
docker run --rm --privileged -v "$PORT/rootfs/out-release":/o:ro -v "$PORT/tools/release/check-modules":/check-modules:ro   -e KREL="$(cat "$PORT/out/modules.release" 2>/dev/null)" "$DI" sh -c '
L=$(losetup -f --show -r /o/ovaltine-root.img) || exit 1; mkdir -p /m /c; bad=0
mount -o ro,subvol=@ "$L" /m || exit 1; mount -o ro,subvol=@cache "$L" /c 2>/dev/null || true
grep -nE "ovaltine-build-only|^DisableSandbox|^DisableDownloadTimeout|^ParallelDownloads *= *1 *\$" /m/etc/pacman.conf && bad=1
grep -qE "^ParallelDownloads" /m/etc/pacman.conf || { echo "no ParallelDownloads line (stock one not restored)"; bad=1; }
[ -e /m/etc/pacman.d/mirrorlist.ovaltine-orig ] && { echo "mirrorlist.ovaltine-orig in the image"; bad=1; }
for d in /m/var/cache/pacman/pkg /c/pacman/pkg; do
  [ -d "$d" ] && [ -n "$(ls -A "$d")" ] && { echo "$d not empty: $(ls -A "$d" | head -3 | tr "\n" " ")"; bad=1; }
done
sh /check-modules /m "$KREL" || bad=1
umount /c 2>/dev/null; umount /m; losetup -d "$L"
[ $bad = 0 ] && echo "release.sh: image pacman.conf, mirrorlist and pacman caches have no build-only settings or packages; kernel modules OK"
exit $bad' || { echo "release.sh: the image failed its checks (build-only settings or packages, or kernel modules; above). Don't publish it." >&2; exit 1; }
