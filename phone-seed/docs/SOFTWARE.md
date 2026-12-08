# Software stack

Arch Linux ARM (aarch64), systemd, mainline kernel, Hyprland (0.56, Lua config), a WebKitGTK
home screen, and Node for the local server. Verified against `rootfs/build-rootfs.sh`,
`rootfs/overlay/**`, `systemd/*`, `hypr/hyprland.lua`. Marked UNVERIFIED where the build
script cannot tell you what the running phone looks like.

## Session startup

1. `greetd` (`/etc/greetd/config.toml`) starts `start-hyprland --path /usr/local/bin/phone-hyprland` as
   the phone user straight away (initial session, no login screen). If the session exits, a text login appears on
   tty1. `phone-hyprland` execs `/usr/bin/Hyprland`; after a crash it drops start-hyprland's `--safe-mode`, so
   the normal session comes back (up to 3 crashes in 10 minutes, then safe mode; `journalctl -t phone-hyprland`).
2. Hyprland loads `~/.config/hypr/hyprland.lua`, a symlink to `~/phone/hypr/hyprland.lua`.
3. Its `hyprland.start` hook runs `dbus-update-activation-environment --systemd --all`, then
   `systemctl --user restart phone-server phone-shell phone-rotate phone-autobright phone-memd`, then starts
   the keyboard (phone-osk through `/usr/local/lib/phone-osk/switch.sh login`, squeekboard as the fallback),
   `systemctl --user restart phone-hapticd phone-notifyd` (notifications, docs/SHELL.md)
   and a `gnome-keyring-daemon` with an empty password (secret store for agent logins).
4. The user units are symlinks in `~/.config/systemd/user/` pointing to
   `~/phone/systemd/*.service`, wanted by `graphical-session.target`.
5. Units that need the display (`phone-shell`, `phone-osk`, `xdg-desktop-portal-gtk` through the drop-in
   `/etc/systemd/user/xdg-desktop-portal-gtk.service.d/10-wayland.conf`) run
   `/usr/local/bin/phone-wayland-wait` first. It waits (60 s for the shell and keyboard, 20 s for the portal)
   until the `WAYLAND_DISPLAY` in the user manager's environment accepts a connection and the Hyprland
   instance named by `HYPRLAND_INSTANCE_SIGNATURE` is alive. The user manager outlives the compositor, so
   after a Hyprland crash, a greetd restart or a logout it still names the dead socket, and units restarted
   in that window used to crash with no display (Gdk.Display None) or log "cannot open display: :0"
   (2026-10-21). systemd hands ExecStart the manager environment as it is when ExecStart runs, so values
   imported while the wait runs reach the program. These three units have no start limit; phone-shell and
   phone-osk back off to 30 s between restarts, and both exit with "no Wayland display" instead of a
   traceback when started without one. Seen in the journal at a session end, harmless: xdg-desktop-portal
   "Failed to close session implementation" for apps that died with the compositor.

## Services

System units (`systemctl status <unit>`, logs with `journalctl -u <unit>`):

| Unit | Purpose |
|---|---|
| `greetd` | Autologin into the session |
| `NetworkManager` | Wi-Fi (`wlp1s0`); `usb0` is unmanaged |
| `systemd-networkd` | Only `usb0` (static 172.16.42.1/24 with a DHCP server for the host). `systemd-networkd-wait-online` is masked (overlay link to /dev/null): it waited for usb0 and failed after 2 min on every boot without the cable; `NetworkManager-wait-online` stands for `network-online.target` |
| `sshd` | Key login for root and the phone user, passwords off |
| `bluetooth` | bluez, with `ovaltine-bdaddr.service` setting the address first |
| `upower`, `avahi-daemon` | Battery info; mDNS name `ovaltine.local` |
| `iio-sensor-proxy`, `hexagonrpcd-sdsp` | Sensors (docs/HARDWARE.md) |
| `phone-firstboot` | One-time btrfs grow, snapper configs, factory snapshots |
| `phone-boot-ok` | 20 s after graphical.target marks the boot healthy |
| `snapper-cleanup.timer` | Prunes old snapshots (timeline snapshots are off) |
| `ovaltine-bdaddr`, `ovaltine-pwrkey` | Board quirks (Bluetooth address, power key in console mode) |
| `serial-getty@ttyGS0` | Root console on the USB cable |

User units (`systemctl --user ...`, logs with `journalctl --user -u <unit>`):

| Unit | Runs | Restart after editing |
|---|---|---|
| `phone-server` | `node ~/phone/shell/server.mjs`, port 7777 | `server.mjs` or any `shell/*.mjs` |
| `phone-shell` | `python3 ~/phone/shell/phone-shell.py` (home window, status bar, nav pill, edge strips and the overlay: top strip, banners, notification and control center, HUDs; one WebKit web process), with `LD_PRELOAD=libgtk4-layer-shell.so` | `phone-shell.py` |
| `phone-rotate` | `python3 ~/phone/shell/rotate.py` | `rotate.py` |
| `phone-notifyd` | `python3 ~/phone/shell/notifyd.py`, owns `org.freedesktop.Notifications` (`Type=dbus`) | `notifyd.py` |
| `phone-memd` | `python3 ~/phone/shell/memd.py`: freezes background apps (cgroup freezer), closes the least recently used one when memory runs low; apps run in scopes under `app.slice` (docs/MEMORY.md) | `memd.py`, `memd_policy.py` |
| `phone-hapticd` | `python3 ~/phone/shell/hapticd.py`: plays vibration patterns (docs/SHELL.md, Haptics) | `hapticd.py` |
| `phone-autobright` | `python3 ~/phone/shell/autobright.py`: auto-brightness from the light sensor, opt-in in Settings | `autobright.py` |
| `phone-idled` | `python3 ~/phone/shell/idled.py`: screen timeout (60 s, dim at 52 s), doze when autoSleep is on, automatic battery saver at 20 percent (docs/POWER.md) | `idled.py` |
| `phone-keyboard-theme` (+ `.path`) | `bin/keyboard-theme`: restyles the keyboard when `settings.json` changes (phone-osk reads the theme itself; squeekboard, the fallback, is restarted only if it runs) | `bin/keyboard-theme` |
| `phone-waydroid-session`, `phone-waydroid-idle` (+ `.timer`) | Waydroid session; the timer runs `bin/phone-waydroid idle-check` every 2 min and stops the session after 10 min with no Android window (docs/ANDROID-APPS.md) | `bin/phone-waydroid` |
| `phone-overlay` | Retired: a oneshot stub that exits at once because `phone-shell` hosts the overlay. Disable it: `systemctl --user disable phone-overlay` | nothing |

The long-running ones have `Restart=always`. `phone-autobright` and `phone-rotate` are event driven (D-Bus signals, file monitors) and hold the light and accelerometer sensors only while needed. Your own user services go in `~/.config/systemd/user/`
(docs/RECIPES.md). `phone-*` system units are protected from edits by the guard.

## Filesystem layout

- One btrfs filesystem, label `ovaltine-root`, on the `userdata` partition, zstd compressed:
  `@` at `/`, `@home` at `/home`, `@snapshots` at `/.snapshots`. Snapper keeps two configs,
  `root` and `home`; `/home/.snapshots` is nested in `@home`.
- zram swap (`zram0`, size of RAM, zstd; policy and tuning in docs/MEMORY.md). `df -h /` and `free -h` for headroom.
- `~/phone`: the git repo (branch `main`, committer `Phone <phone@ovaltine.local>`).
- `~/.local/share/phone`: server state (`settings.json`, `history.json`), not snapshotted.
- `~/.local/bin`: first on PATH (after the sudo shims); put your own commands here.
- `/usr/share/qcom/sm8475/OnePlus/ovaltine`: DSP files for the sensors.
- `/usr/local/bin`: `phone-sudo`, `phone-snap`, `phone-open-url`.
  `/usr/local/lib/phone-agent`: sudo shims, first-boot and boot-ok scripts. Read-only for you.

## Agent environment

The server starts agents with `PATH=/usr/local/lib/phone-agent/bin:~/.local/bin:/usr/local/bin:/usr/bin:/bin`,
`HOME`, `BROWSER=/usr/local/bin/phone-open-url` (hands the URL to `POST /api/open {url}`, so it opens in the default browser; falls back to `xdg-open`) and
`PHONE_API=http://127.0.0.1:7777`. The shim directory makes `sudo`, `su`, `doas` and `pkexec`
resolve to the guarded versions. Commands you run inherit the session's Wayland and D-Bus
variables because the server was started with them.

## Packages

- Install: `sudo pacman -S --needed <pkg>`; update: `sudo pacman -Syu`; query `pacman -Qi`,
  `pacman -Ss`. The repos are Arch Linux ARM, so some x86-only packages do not exist.
- AUR: `git clone https://aur.archlinux.org/<pkg>.git /tmp/<pkg> && cd /tmp/<pkg> && makepkg`,
  then `sudo pacman -U /tmp/<pkg>/*.pkg.tar.*`. `-U` accepts files only under
  `/var/cache/pacman/pkg`, `/home/<user>` and `/tmp`. Install build dependencies first
  with `sudo pacman -S --needed`; `makepkg -s` calls sudo itself and may or may not work
  through the shim (UNVERIFIED). `base-devel` is installed. Check the PKGBUILD supports aarch64.
- Not removable (guard): linux-firmware, systemd, glibc, pacman, sudo, btrfs-progs, snapper,
  openssh, networkmanager, greetd, bash, coreutils, util-linux, filesystem, base, nodejs, python.
- Agent CLIs: Claude Code, Codex and OpenCode were installed with `npm i -g` at image build.
  Antigravity (`agy`) lives in `~/.local/bin`. For a new global npm tool
  as the phone user: `npm i -g --prefix ~/.local <pkg>`.
- Already installed (build script): hyprland, foot, fuzzel, squeekboard, pipewire stack,
  brightnessctl, grim, slurp, wtype, wl-clipboard, jq, yazi, webkitgtk-6.0,
  gtk4, python-gobject, nodejs, npm, git, tmux, htop, vim, nano, cmake, m4, alsa-utils,
  android-tools, mesa and vulkan tools, libnotify (`notify-send`), playerctl (media tile). Notifications are `phone-notifyd`, see docs/SHELL.md and RECIPES.md.

## Updates

Settings > Software update (`shell/updates.mjs`, `/api/updates*` in docs/API.md) lists what `checkupdates` finds and
installs it with `pacman -Syu` through phone-sudo, in the user unit `phone-update`. Output: `~/.local/share/phone/update.log`.

Before anything is installed it checks, in this order: the phone is unlocked; the charger or 30% battery; 4 GB free on
`/` (1 GB for a few packages); a dry run (`pacman -Sup --dbpath ~/.local/share/phone/checkup-db`, the private copy
`checkupdates` keeps, run as the phone user, no root) resolves. Only then it takes a snapper snapshot ("Before system update",
its number is in the result) and starts pacman. snap-pac adds its own pre and post snapshots. Keyrings
(`*-keyring`) go first in a separate `pacman -Sy --needed` step. When openssl moves to a new major version, the
compat package `openssl-<old major>` is installed in the same transaction, because `/usr/local/libexec/fpjv-backend`
(not a pacman package) links `libcrypto.so.3`. A failure says why in plain words (`result.error`), with pacman's last
lines in `result.detail` (Show details on the page).

Held packages (`IgnorePkg` in `/etc/pacman.conf`, the same list as `RELEASE_HOLD` in `port/rootfs/build-rootfs.sh`):

| Package | Why |
|---|---|
| hyprland | our build of 0.56.2 with three patches (`port/packages/hyprland`) |
| aquamarine, hyprgraphics | our hyprland links them by soname (`libaquamarine.so.14`, `libhyprgraphics.so.4`); the repo's 0.16 and 0.6 bump those |
| hyprtoolkit, hyprland-guiutils, xdg-desktop-portal-hyprland | built against the new aquamarine and hyprgraphics, or part of the same Hyprland release |
| libcamera, libcamera-ipa, libcamera-tools, gst-plugin-libcamera | our camera build (docs/CAMERA.md) |

Lift the hypr holds only together with a hyprland rebuild against the new libraries. A held package that a new
library would break shows as "would break hyprland" before anything is installed (2026-11-18: the owner's 223 updates
failed on exactly this, at pacman's dependency step, with nothing installed).

A few packages only: `POST /api/updates/install {"packages":["nano","tzdata"]}`. Each must be in the list, and the dry
run must not pull in any other upgrade, so this stays a safe partial update of leaf packages.

Undo: each install is a snapper pair on `/`, "Before system update" and "After system update" (the second taken by
the install unit when pacman ends). Settings > Software update > "Undo this update" reverts the last one
(`POST /api/updates/undo`, `phone-core undo-update`, `phone-snap undo-update`): file level, `/` only, a backup
snapshot first, refused when files changed again after the update unless the owner confirms. It does not touch
`/home`, the kernel or firmware outside pacman; restart the phone afterwards. `snapper undochange` by hand is still
refused by the guard for agents. Boot rollback works as for agent turns (docs/SYSTEM.md).

Holds by the owner: Settings > Software update, Hold or Release on a package (`POST /api/updates/hold`). They live in
`/etc/pacman.d/phone-holds.conf` (`IgnorePkg` lines, included from pacman.conf's `[options]`), apart from the
image's own list below. A held package is left out of "Install all"; going back to an older version needs its file
in the package cache.

Mods after an update (docs/MODS-V2.md "What happens at update time"): every install that changed packages (also a
partial one), every undone update, every shell update and its undo end in the mods check (`mods.afterUpdate`). When
the update needs a restart, the check waits for the next start (`mods/pending-check.json`) and the page picks up its
answer then. Settings > Software update shows one line under the result: "All 7 mods still work", or "1 mod was turned
off: Compact shade, because the OS changed the same lines of the notification shade's code." with Open Mods
(`result.mods`, written by `shell/modscheck.mjs`). The same check runs after an agent turn that changed a file a patch
mod changes, and after an undone turn when any patch mod exists (server.mjs `modsAfterTurn`).

## Logs

| Piece | Command |
|---|---|
| Home server | `journalctl --user -u phone-server -n 100 --no-pager` |
| Home window | `journalctl --user -u phone-shell -n 100 --no-pager` |
| Auto-rotate | `journalctl --user -u phone-rotate -n 50 --no-pager` |
| Compositor | `ls /run/user/$(id -u)/hypr/` then `cat /run/user/$(id -u)/hypr/*/hyprland.log \| tail -100` |
| Wi-Fi | `journalctl -u NetworkManager -n 100 --no-pager` |
| Bluetooth | `journalctl -u bluetooth -n 100 --no-pager` |
| Sensors | `journalctl -u hexagonrpcd-sdsp -u iio-sensor-proxy -b --no-pager` |
| Kernel | `journalctl -k -b --no-pager \| tail -100` or `dmesg` |
| Boot health | `systemctl status phone-boot-ok`; `cat /var/lib/phone-boot/{attempts,good}` |
| Guard decisions | `tail -20 /var/log/phone-sudo.log` (one JSON object per line) |
| This boot's failed units | `systemctl --failed`, `systemctl --user --failed` |

## Networking

- Wi-Fi: `nmcli dev wifi list`, `nmcli dev wifi connect "<ssid>" password "<pw>"`,
  `nmcli con show`, `nmcli radio wifi off|on`. Interface `wlp1s0`.
- LAN name: `ovaltine.local` (avahi, needs mDNS on the other side). Hostname `ovaltine`.
- USB cable: the phone is `172.16.42.1` (IPv6 link-local `fe80::1`), it hands the host
  `172.16.42.2`. SSH over it: `ssh <user>@172.16.42.1` with the port's key. Root login is
  key-only.
- Firewall: none configured by the build script. `nft` and `iptables` are allowed by the guard.
- The home server binds to 127.0.0.1 only. A web app you want reachable from the LAN needs
  its own listener on another port, and the owner should know about it.
