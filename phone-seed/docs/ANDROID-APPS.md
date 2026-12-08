# Android apps (Waydroid)

Waydroid runs a LineageOS 20 (Android 13) userspace in an LXC container on the phone's own kernel
and shows each Android app as a normal Wayland window. Status: works on this phone (arm64 image,
`MAINLINE` vendor image) with GPU acceleration (Mesa) and network. Marked UNVERIFIED where a claim
comes from other devices or has not been checked on this phone.

Files: `bin/phone-waydroid-setup` (root, once), `bin/phone-waydroid` (user helper),
`systemd/phone-waydroid-session.service`, `phone-waydroid-idle.{service,timer}`.

## Kernel options

Kernel #57 (`kernel/ovaltine.config`) already carries everything Waydroid needs: binder with binderfs
(`CONFIG_ANDROID_BINDERFS=y`, `CONFIG_ANDROID_BINDER_DEVICES=""`), `CONFIG_NF_CT_NETLINK`, policy routing
(`CONFIG_IP_MULTIPLE_TABLES`, `CONFIG_IPV6_MULTIPLE_TABLES`), the legacy iptables and xtables modules that
Android's `netd` needs (without them Android shows "connected, no internet"), the NAT and mark targets
and matches, `CONFIG_NET_CLS_ACT` and the BPF classifier modules, and `CONFIG_USERFAULTFD=y` (Android's
garbage collector uses it). Do not add these again; check the file when a Waydroid error names an option.
Keep the C binder: Arch's 6.18.1 switch to the Rust binder broke Waydroid 1.6.0. If a `*_IPTABLES_LEGACY`
option goes missing after a kernel bump, check `Kconfig` under `net/ipv4/netfilter/`.

No kernel command line change is needed (PSI is on by default here; `ibt=off` is x86 only).

AArch32: the Snapdragon 8+ Gen 1 has Cortex-X2 and A710 cores that cannot run 32-bit code; only the
four A510 cores can. The arm64 Waydroid image has 32-bit libraries, so an app that ships only 32-bit
libraries needs `allow_mismatched_32bit_el0` on the kernel command line (COMPAT=y is already set).
Almost every app from the last years has arm64 libraries; add the parameter only when one fails to
start with an "ABI" error. UNVERIFIED on this SoC.

## Install (as root)

    sudo ~/phone/bin/phone-waydroid-setup --check     # kernel report only
    sudo ~/phone/bin/phone-waydroid-setup             # VANILLA image, 0.9 GB
    sudo ~/phone/bin/phone-waydroid-setup --gapps     # GAPPS image, 1.3 GB (Play Store, Google services)

What it does, in order: pacman `waydroid` (1.6.3, nftables build, in the Arch Linux ARM `extra` repo,
no AUR), `lxc dnsmasq nftables wl-clipboard android-tools`, `python-pyclip` from the AUR (optional
clipboard bridge, built as the phone user); a btrfs subvolume `@waydroid` mounted at `/var/lib/waydroid`
(keeps 3 GB of images out of snapper snapshots and boot rollbacks); `fuse` module at boot; NetworkManager
ignores `waydroid0`; `waydroid-container.service` drop-in (`OOMScoreAdjust=300`, `MemoryHigh=3G`,
`MemoryMax=4G`); `waydroid init -s VANILLA|GAPPS` from `https://ota.waydro.id/system` and
`.../vendor`; image properties.

Downloads: system image 912 MB (VANILLA) or 1.33 GB (GAPPS), vendor image 148 MB (`MAINLINE`, build
2026-09-27); about 2.5 to 3.5 GB unpacked. The script refuses to start below 7 GB free.

Then, as the phone user:

    ~/phone/bin/phone-waydroid start            # container, session, multi-window; first boot 1 to 3 min
    ~/phone/bin/phone-waydroid install-fdroid   # F-Droid (12 MB)
    waydroid app list

`phone-waydroid start` and `stop` start and stop the container through `sudo -n /usr/local/bin/phone-sudo`
(plain `sudo` asked for a password). After the session reports RUNNING, `start` watches the screen for 15 s
and goes back to the home screen if it is left on an empty workspace (the container's first surface opens
and closes by itself at start). The other verbs are `status`, `density N`, `install-apk FILE`,
`install-fdroid` and `idle-check`.

Vendor manifest overlay: the LineageOS vendor image declares the `android.hardware.media.omx` HAL but
ships no OMX service, so Android init logged a failed lazy start every second. The phone has
`/var/lib/waydroid/overlay/vendor/etc/vintf/manifest.xml`, the vendor manifest without that entry (it
lives on the phone, in the `@waydroid` subvolume, not in this repo). Codec2 software codecs do not need OMX.
Tested with the overlay moved away: the session starts the same (18.9 s) and `hwservicemanager` goes back to
trying to lazy-start `android.hardware.media.omx@1.0::IOmxStore` and failing, repeatedly. So the overlay only
removes log noise and wakeups. Audio playback without the overlay was not tested (UNVERIFIED). Keep the overlay
unless a newer vendor image fixes the manifest. `waydroid upgrade` does not touch it.

## Apps

Owner rule: no Google account, so no Play Store, microG or Aurora Store. Options and their risks:

- F-Droid (installed, `phone-waydroid install-fdroid`): FOSS apps, no account. Safe choice.
- Aurora Store: logs into Google Play with an anonymous or real account; Google may rate-limit or ban the
  account or the device. Not installed.
- Google Play (needs the `--gapps` image and device registration): needs a Google login, Play Integrity still
  fails for banking apps. Not installed.
- Plain APKs: `phone-waydroid install-apk FILE.apk`. Check the source yourself.

Installed for testing (all from F-Droid, no account): Markor (notes), Breezy Weather, Fossify File Manager,
Fossify Music Player, Privacy Friendly 2048. F-Droid's own client is installed too. To fetch another app
without the F-Droid UI: `curl -O https://f-droid.org/repo/PACKAGE_VERSIONCODE.apk`
(`https://f-droid.org/api/v1/packages/PACKAGE` lists version codes), then `phone-waydroid install-apk`.
The install shows up in the grid a few seconds later.

Storage: apps that ask for "all files" access show a dialog that cannot be answered here (Android's settings
page for it is missing). Run `phone-waydroid grant PACKAGE`, then reopen the app. Open a host file in Android with
`phone-waydroid open ~/Downloads/file.pdf` (streams it into /sdcard/Download and sends a VIEW intent). The host
cannot read /sdcard directly (it is root only).

Removing an app: `phone-waydroid remove PACKAGE` (same as `waydroid app remove PACKAGE`; the grid entry goes with
it). The long-press menu on the home grid shows Remove for Android apps, but it only deletes the launcher file
(`webapps.mjs` `removeApp`, `desktop:` branch). The app stays installed and Waydroid writes the launcher again at the
next session start. Until `removeApp` calls `waydroid app remove` for `waydroid.*` entries, use the command.

## Display, input, audio

- Window mode: `persist.waydroid.multi_windows true` (set by `phone-waydroid start`). Each Android app
  is its own Wayland window with app id `waydroid.<package>`, opened on its own workspace. The plain
  "Waydroid" entry (the whole Android UI in one window, class `Waydroid`) is hidden from the grid on
  purpose; use the Android Settings tile instead.
- Size (tested): the window is 360x736 logical px under the shell's status bar, nav bar visible below it, no
  letterboxing. Android sees 1080x2208 at 320 dpi (about 405x828 dp), which looks right. `phone-waydroid density N`
  changes it (it runs `waydroid shell` through phone-sudo; plain `waydroid shell` needs root).
- Touch works as real touch (Waydroid forwards wl_touch). `persist.waydroid.fake_touch` is only for games
  that ignore touch and want a mouse. Landscape: apps rotate with the window; the auto-rotate service
  rotates the panel for any non-home workspace.
- Keyboard (tested): Android's own keyboard (LatinIME) appears inside the app window when a text field is
  tapped, the app resizes and typing works. Squeekboard is not needed and not used for Android.
- Back (tested): the left-edge gesture sends Escape; Android treats it as Back. It hides the keyboard first, then
  leaves search or dialogs. At an app's root screen it does nothing; close the app from the switcher.
- Launch times (tested, tile to mapped window): session stopped 18.7 s for the session plus about 0.5 s for the
  window; session running, app not open 0.5 to 0.7 s; app already open (focus) 0.1 s. Content paints a little later.
- Landscape (tested by forcing the monitor transform): the app reconfigures to 2412x876 and redraws correctly.
- Audio (tested, works): Fossify Music Player plays ogg (Vorbis), m4a (AAC) and wav; logcat shows
  `c2.android.vorbis.decoder` and `c2.android.aac.decoder` created, and `pactl list sink-inputs short` on the host
  shows one "Waydroid" stream (s16le 2ch 48000Hz) on the speaker sink while a track plays. The cause of the old
  failure ("Failed to create audio/vorbis decoder"): `/var/lib/waydroid/waydroid_base.prop` had
  `debug.stagefright.ccodec=0`. Waydroid's `lxc.py` writes it at `init` and `upgrade` whenever the image has no
  gralloc HAL and the host has a DRI node (our gbm gralloc case). It turns Codec2 off for apps, and the old OMX
  decoders have no service, so every decoder creation failed even though `media.swcodec` (the Codec2 software
  service, `c2.android.*`) was running fine. The line is deleted now. `phone-waydroid start` deletes it again
  before the container starts (through phone-sudo) and the setup script deletes it after its `upgrade`. A
  `waydroid.cfg` property does not work as an override (Waydroid reads it with a host `getprop` that does not
  exist). Check with `waydroid shell getprop debug.stagefright.ccodec` (empty is right).
  Decoders need: `media.swcodec` running (it is, no seccomp problem on this kernel), `ccodec` not 0, and the vendor
  manifest overlay below to keep the log quiet.
  Audio server notes: PipeWire through `pipewire-pulse` (the package's `pulse-native-provider`). If Android freezes after a
  while, the audio server died on the low `kernel.pid_max`: `sysctl -w kernel.pid_max=65535`.
- Clipboard (tested both ways, needs `python-pyclip` and `wl-clipboard`, both installed): Android to host: copy in an
  Android text field, `wl-paste` prints it. Host to Android: `wl-copy TEXT`, paste in an Android field. Gotcha for
  scripts: `wl-copy` forks and keeps stdout open, so redirect it (`wl-copy TEXT >/dev/null 2>&1`) or an ssh
  command around it never returns.
- Notifications: Waydroid has a bridge (`INotifications`, host side `org.freedesktop.Notifications`, which is
  phone-notifyd here). Android's own "Configure physical keyboard" notification appears in the phone's notification
  list as app `waydroid.android`. `cmd notification post` from the Android shell did not show up on the host;
  notifications from real apps were not checked (UNVERIFIED).
- App switcher (tested): the Android window has a card with the app's icon; swiping it up closes the window and
  stops playback. The Android process stays cached and frozen inside the container, which is normal Android.
- Camera, GPS, sensors, Bluetooth and telephony are not exposed to Android.

## GPU

Mainline msm (freedreno, Adreno 730) is the host driver. The vendor image `MAINLINE` carries Mesa inside
Android with `minigbm_gbm_mesa` as gralloc, which is the arm64 default, so `ro.hardware.gralloc=gbm` and
`ro.hardware.egl=mesa` are written explicitly into `/var/lib/waydroid/waydroid.cfg`. Waydroid must render on
the same GPU as Hyprland (only one GPU here, nothing to pick). This works on the phone (Mesa inside Android on the
Adreno 730).

If the Android UI is black or crashes at start, flip to software rendering and keep going:

    sudo sed -i 's/^ro.hardware.gralloc.*/ro.hardware.gralloc=default/; s/^ro.hardware.egl.*/ro.hardware.egl=swiftshader/' /var/lib/waydroid/waydroid.cfg
    sudo waydroid upgrade --offline && sudo systemctl restart waydroid-container

A Librem 5 user got the UI up the same way (gralloc `gbm` to `default`), at lower speed. The kernel command
line already sets `msm.enable_preemption=0` because ring preemption hung the GPU: expect Android games
to be the first heavy GPU load this phone sees, so run `dmesg -w` while testing.

## Grid integration

Waydroid writes `~/.local/share/applications/waydroid.<package>.desktop` for every launcher app
(`Exec=waydroid app launch <package>`, `Icon=` the absolute path of a png under
`~/.local/share/waydroid/data/icons`, `StartupWMClass=waydroid.<package>`, category `X-WayDroid-App`).
`shell/icons.mjs` already scans `~/.local/share/applications` and serves absolute icon paths under
`~/.local/share`, so no icon change was needed. `shell/webapps.mjs` now:

- hides the `waydroid-*` helper entries, the apk installer, the market handler, the Android keyboard and the plain
  "Waydroid" entry (`HIDE_IDS` ends with `Waydroid$`; that entry is the whole LineageOS UI in one window and
  the owner got trapped in it). Android Settings stays as its own tile (`waydroid.com.android.settings`).
  To open the full UI anyway: `waydroid show-full-ui`; leave it by closing the window or `hypr` Super+Q,
- tags entries with `source: "android"` (Waydroid), `"flatpak"` or `""` in `GET /api/apps`, so the UI can
  badge them later.

Launching goes through the normal `openDesktop` path: focus a window of class `waydroid.<package>` if one
exists, else `hypr exec` runs `waydroid app launch <package>`. That command only asks the session to open
the app; the window belongs to the container, not to the process `hypr exec` started, so Hyprland's
"open on an empty workspace" rule (matched by process id) does not apply and the Android window opens on
the current workspace (the home screen). Two window rules in `hypr/hyprland.lua` fix that:
`waydroid-apps` (class `^waydroid\..*`) uses `workspace = "empty"` and tiles the window;
`waydroid-full` (class `^Waydroid$`) uses `workspace = "empty silent"`, because the session's first surface
opens and closes by itself at start and following it left the screen on an empty workspace. As a second
net, `evict_from_home` in `shell/phone-shell.py` moves any window that still lands on workspace 1.
Verify with `hyprctl clients -j | jq '.[] | {class, workspace}'` after opening an app.

## Memory (phone-memd)

phone-memd only manages cgroups under the user manager's `app.slice` (`managed_cgroup` in
`shell/memd_policy.py`). Waydroid is outside it in both parts:

- The container: `waydroid-container.service`, a system unit in `system.slice` (the LXC payload is below it).
  Android windows are Wayland clients whose process is inside that cgroup, so memd maps them to no managed
  app and never freezes or kills them. No allow-list entry is needed (and a class allow entry would do
  nothing for them).
- The session: `phone-waydroid-session.service` runs `waydroid session start` with `Slice=session.slice`.
  A plain user service lands in `app.slice` by default and would be frozen 15 s after you leave the
  Android app, stalling app launches and the clipboard. The `Slice=` line prevents that.

Consequences and limits:

- Android suspends itself when no app is visible (`persist.waydroid.suspend`, default on for kernels 4.9+,
  uses the cgroup freezer). That stops CPU use but the 1 to 1.5 GB of RAM stays resident, and it is swappable
  to zram only under pressure.
- phone-memd's low memory killer cannot kill Android (not in `app.slice`). The container drop-in sets
  `OOMScoreAdjust=300`, `MemoryHigh=3G` and `MemoryMax=4G`, so the kernel OOM killer takes Android before
  the shell and a leak is reclaimed through zram first.
- To give the RAM back after use, enable the idle stop: `systemctl --user enable --now phone-waydroid-idle.timer`
  (or `--idle-stop` in the setup script). It runs `phone-waydroid idle-check` every 2 minutes and stops the
  session after 10 minutes with no `waydroid.*` window. `phone-waydroid stop` does the same on demand.
- Possible later improvement (not done: needs a `memd.py` change): treat a cgroup outside `app.slice` that
  owns a `waydroid.*` window as an app, freeze it (the LXC cgroup supports `cgroup.freeze`) and run
  `memory.reclaim` on it, like a normal background app.

## Idle cost and known bugs

- `waydroid-container.service` is enabled at boot and costs 0.46 s of boot time and about 45 MB (the python
  supervisor; no LXC payload until a session starts). `phone-waydroid start` and the tile launch both start the
  container and session on demand (tested from a stopped session), so disabling the unit would save the 45 MB.
  Left enabled for now; to disable: `sudo systemctl disable waydroid-container` (main decides).
- `persist.waydroid.suspend` is unset (default) and `waydroid status` shows `Container: FROZEN` a few minutes
  after the last window closed, so Android does suspend. Measured (30 s windows, session running, no window): the container freezes within seconds
of the last window closing (`/sys/fs/cgroup/lxc.payload.waydroid/cgroup.freeze` is 1), the payload uses 0 ms of CPU per
second, and it holds about 2.0 GB (`memory.current`, no swap). Host interrupts were 446 to 453 per second with the
session stopped and 485 to 573 with it frozen; other jobs on the phone made that difference too noisy to call. The
python supervisors (`waydroid container start`, `waydroid session start`, 40 to 50 MB each) and `dnsmasq` stay
resident and idle. Session start from stopped: 18.7, 19.3 and 18.9 s.
- Idle stop: `phone-waydroid idle-check` used to start its 10 minute stamp at the first check and a long
  install killed the session mid-way. `start` now refreshes the stamp. The timer (every 2 min) is enabled.
- Bug: SurfaceFlinger inside Android crashed once (null pointer in `onComposerHalVsync`, 41 s after container
  start, while three apps were opened within seconds). After that the screen shows a looping boot animation and
  touch is dropped until `phone-waydroid stop` and `start`. Did not repeat in three later runs. Wait a few
  seconds between the first app launches after a cold start.
- Bug: `waydroid shell am force-stop PKG` leaves the app's window open and showing another app's content.
  Close apps from the switcher instead.

## Test on the phone

1. `sudo ~/phone/bin/phone-waydroid-setup --check`: every `CONFIG_` line should say ok.
2. `sudo ~/phone/bin/phone-waydroid-setup` then `sudo systemctl status waydroid-container` (active).
3. `~/phone/bin/phone-waydroid start`; `waydroid status` shows `Session: RUNNING`, `Container: RUNNING`.
4. `waydroid shell` then `getprop ro.hardware.egl` (mesa) and `ping -c1 1.1.1.1` (network inside Android).
5. `phone-waydroid install-fdroid`, open F-Droid from the grid (icon visible, window on its own workspace).
6. Check `journalctl -u waydroid-container -b` and `dmesg | grep -iE 'binder|msm|gpu|hang'` for errors.
7. Leave the app, wait 20 s: `python3 ~/phone/shell/memd.py ctl status` must not list the container; come back,
   the app is awake; `systemctl --user status phone-waydroid-session` still active.

## Risks

- The 32-bit core limit (above) is still UNVERIFIED for apps that ship only 32-bit libraries.
- Waydroid is heavy: expect 1 to 1.5 GB resident; with the Steam client (docs/STEAM.md) both do not fit at once.
- Google Play certification can take a day to apply and banking apps will not pass.
- Docker or ufw on the phone would break the NAT bridge (Arch wiki); neither is installed.

## Sources

- Arch Linux ARM package: https://archlinuxarm.org/packages/aarch64/waydroid (1.6.3-1, extra, nftables)
- Arch wiki, Waydroid (binderfs options, init, multi-window, properties, certification, firewall):
  https://wiki.archlinux.org/title/Waydroid (mirror: https://wikipedia.jakami.de/content/archlinux_en_all_maxi_2026-04/Waydroid)
- Waydroid property list: https://docs.waydro.id/usage/waydroid-prop-options
- Image listings: https://ota.waydro.id/system/lineage/waydroid_arm64/VANILLA.json,
  https://ota.waydro.id/system/lineage/waydroid_arm64/GAPPS.json,
  https://ota.waydro.id/vendor/waydroid_arm64/MAINLINE.json
- Rust binder regression: https://gitlab.archlinux.org/archlinux/packaging/packages/linux/-/work_items/173
- Gentoo ebuild kernel check list (binder, binderfs, memfd, PSI, loop, xt options):
  https://gpo.zugaina.org/AJAX/Ebuild/56252430/View
