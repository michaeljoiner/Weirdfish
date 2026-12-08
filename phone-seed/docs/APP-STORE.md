# App store (Bazaar, Flatpak, Flathub)

Pick (2026-11-18, store1 lane): **Bazaar with Flatpak and a user-level Flathub remote.** It replaced GNOME Software,
the store from 2026-10 to 2026-11-18. Files: `rootfs/build-rootfs.sh` (packages), `rootfs/overlay/usr/local/lib/phone-agent/firstboot.sh`
(Flathub remote and the Flatpak subvolume on a new phone), `rootfs/overlay/usr/share/phone/flathub.flatpakrepo`,
`bin/phone-store-setup` (older installs and repairs), `shell/welcome.mjs` (catalog warm-up), `shell/ui/app.js` (`STORE_KEYS`).

## What a new phone gets

- `flatpak`, `bazaar` and `bubblewrap` are in the image (base package list and `rootfs/manifest/packages-native.txt`).
  Never install `packagekit` (see "Why not PackageKit" below).
- `phone-firstboot.service` makes `~/.local/share/flatpak` a btrfs subvolume and adds Flathub for the user from the
  repo file in the image (`flatpak remote-add --user ... /usr/share/phone/flathub.flatpakrepo`), so it works offline.
- Bazaar sits on Apps 1 of a fresh Home screen: `loadApps` in app.js puts the store first after the built-ins
  (`STORE_KEYS`: Bazaar, then GNOME Software), so it lands in the second cell next to Terminal. A saved layout keeps its
  own places; the order only places apps the layout does not have yet.
- The welcome (docs/ONBOARDING.md) has a "Get apps" page that opens it, and after the Wi-Fi step it asks the server to
  fill Bazaar's catalog in the background (`POST /api/welcome {warm:true}` runs `bazaar-daemon --no-window-refresh` once
  while `~/.cache/io.github.kolunmi.Bazaar` is missing), so the first open shows apps instead of "Refreshing". The
  warm waits until the internet is reachable and timesyncd has set the clock (or a minute online, for networks that
  block NTP), checking every 5 s for 10 minutes: run the moment Wi-Fi joined, its Flathub fetch failed on DNS or TLS
  and the store opened on "Can't Reach Flathub". Offline, the Get apps page says the apps load once the phone
  is online and offers Retry instead of opening the store. Release images also set `/usr/lib/clock-epoch` to the
  build time, so a fresh phone's clock (rtc0 counts from 1970) starts near today, not at systemd's built-in epoch.
- Bazaar's automatic updates are off by default (`io.github.kolunmi.Bazaar auto-update false`): nothing downloads unasked.

## Why Bazaar (measured on the phone, 2026-11-18)

Candidates: Bazaar 0.9.9 (Arch Linux ARM `extra`, aarch64, 1 MB), GNOME Software 51.1 (the old pick), KDE Discover,
the Flathub site, LinuxPhoneApps.org.

| | Bazaar 0.9.9 | GNOME Software 51.1 |
|---|---|---|
| Window after `POST /api/open` (cold, caches dropped) | 1.38 s, 1.27 s | 1.34 s, 1.82 s |
| Apps on screen | first ever open: about 25 s ("Refreshing", 68 MB catalog cache); later opens refresh again for several seconds | under 6 s |
| Resident memory 25 to 50 s after the open | 133 to 152 MB (plus `bazaar-daemon` 3 MB) | 147 to 150 MB |
| Fits 540 px at scale 2, touch | yes (libadwaita breakpoints down to 360 px; LinuxPhoneApps rates it 5/5, "mobile friendly since 0.5.7") | yes (5/5) |
| Shows which apps fit a phone | an "On the Go" section ("Apps for your Linux phones and tablets", Flathub's mobile collection) with "More Mobile Apps", and an "Adaptive" badge on each app page | an "Adaptive" tile on the app page only; no list or filter (a filter was proposed in May 2026, not merged) |
| Installs without a password prompt | yes: Calculator from its page went to the user installation (`flatpak list --user`), about 100 s with the GNOME runtime | yes (user remote) |
| Quits with its window | yes (nothing left running after the window closed) | no, keeps a background daemon (about 100 MB) |
| Maintained | GNOME Circle, moved to gitlab.gnome.org/World/bazaar on 2026-08-18, releases every few weeks | GNOME core |

Screenshots (not published): cold opens, Bazaar's Explore page scrolled down to On the Go, an install.

Why not the others: KDE Discover pulls Qt, Kirigami and PackageKit into a GTK phone shell, and on postmarketOS its
Flathub listing has shown no apps (lemmy.kde.social thread). The Flathub site (flathub.org/apps/collection/mobile/1) and
LinuxPhoneApps.org are good catalogs but do not install anything.

What Bazaar lacks here: the On the Go section is the sixth block of Explore, not the first. Bazaar can show a
distributor "Curated" tab (a YAML list, `start-on-curated: true`), but only when built with the meson option
`hardcoded_main_config_path`; Arch's package is built without it, so a "Works on Weirdfish" tab needs our own Bazaar
build (tracker follow-up). Sources: https://gitlab.gnome.org/World/bazaar (docs/overview.md),
https://linuxphoneapps.org/apps/io.github.kolunmi.bazaar/, https://discourse.gnome.org/t/feature-proposal-filter-to-show-only-adaptive-apps-in-gnome-software/35105,
https://itsfoss.com/news/flathub-mobile-apps-feature/.

On the development phone (2026-11-18) GNOME Software was removed and Bazaar took its place in the owner's Utilities
folder (same slot). `tools/rootfs-drift` captures the phone's package list, so it no longer lists gnome-software.

## Install by hand (older installs, as root)

    sudo ~/phone/bin/phone-store-setup

Equivalent commands:

    sudo pacman -S --needed flatpak bazaar xdg-desktop-portal xdg-desktop-portal-gtk bubblewrap   # about 10 MB
    flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
    flatpak update --user --appstream

Design choices:

- User-level remote only. No polkit agent runs on the phone, so a system-wide install from the GUI would
  wait for a password prompt that never shows. User installs need none and live in
  `~/.local/share/flatpak`.
- That directory is made a btrfs subvolume inside `@home` (setup script, `--no-subvol` to skip): snapper
  snapshots skip nested subvolumes, so "Undo last change" does not delete apps and snapshots do not
  carry gigabytes. The first GNOME app also pulls the `org.gnome.Platform` runtime (400 to 800 MB,
  shared by all GNOME apps).
- No PackageKit. Arch's PackageKit alpm backend is not recommended (partial upgrades, no AUR, risk to the system
  packages), and Bazaar does not need it: it lists Flatpak apps only and never touches pacman. pacman stays the
  command-line job of the owner and the agent.
- Flathub builds for aarch64 cover most free software; closed x86-only apps (Spotify, Discord, Steam, Chrome, Slack and
  similar) are not there. Count: `flatpak remote-ls --user --arch=aarch64 flathub --app | wc -l`.
- `fuse` is loaded at boot (`rootfs/overlay/etc/modules-load.d/phone-fuse.conf`), as flatpak's
  `revokefs-fuse` needs it and `CONFIG_FUSE_FS=m`.

## How it reaches the Apps grid

`shell/icons.mjs` already lists these directories (no edit needed; verified in `APP_DIRS`, `ICON_BASES`
and `FILE_ROOTS`):

    /var/lib/flatpak/exports/share/applications      ~/.local/share/flatpak/exports/share/applications
    /var/lib/flatpak/exports/share/icons              ~/.local/share/flatpak/exports/share/icons

`webapps.mjs` tags such entries `source: "flatpak"`. A Flatpak `.desktop` has
`Exec=/usr/bin/flatpak run --branch=stable --arch=aarch64 --command=app org.gnome.Calculator @@u %U @@`.
`cleanExec` drops `%U`; the leftover `@@u @@` markers are valid for `flatpak run` and mean "no files".
Window class equals the app id, so `desktopForClass` finds the icon and `openDesktop` focuses a running
window. Flatpak puts each app in its own `app-flatpak-<id>-*.scope` under `app.slice`, so phone-memd
freezes and kills Flatpak apps like any other. The grid updates within 20 s of an install (desktop index cache).

## Test on the phone

1. `sudo ~/phone/bin/phone-store-setup`, then `flatpak --user remote-list`.
2. `flatpak --user install flathub org.gnome.Calculator`, then `curl -s 127.0.0.1:7777/api/apps | jq '.[] | select(.source=="flatpak")'`.
3. Open it from the grid: window on its own workspace, correct icon, closes cleanly, memd freezes it when you leave.
4. Open Bazaar from the grid: Explore shows Flathub apps (On the Go further down), Library lists the Calculator, no
   distro packages. An app page's Install button installs to the user installation with no password prompt.
5. Install one desktop-only app (for example `org.gimp.GIMP`) to see what a non-adaptive app looks like at 450 px.

## Speed and the 2026-10-29 reset (GNOME Software, kept for the record)

Owner report 2026-10-29: opening Software "crashes/slows down" the phone. Findings:
- Flathub was registered twice, system wide (`/var/lib/flatpak`) and per user, so GNOME Software loaded and merged
  two 97 MB catalogs. The system remote had nothing installed and was deleted (`flatpak remote-delete --system
  flathub`); `phone-store-setup` now removes it when it is empty. Measured from a cold open (drop caches, launch
  through `/api/open`): resident memory 195 MB to 146 MB, CPU time in the first 33 s about 7.2 s to 4.1 s; the window
  still appears in about 2 s.
- Background downloads are off (`org.gnome.software download-updates false`, `download-updates-notify false`),
  as are the first-run and repos dialogs. Updates still show in the Updates tab; nothing downloads unasked.
- It opened with the keyboard up (type-to-search grabs focus). phone-osk now shows the keyboard only after a tap
  (docs/KEYBOARD.md), so it opens clean.
- The "crash" at 13:11:46 was a full PMIC hard reset about one second after `Started org.gnome.Software`
  (ovaltine-reset-reason: PON HARD_RESET, XBL "PSHOLD Hard ABL", pstore empty). That is the known silent reset, whose cause is still open; the serial logger was disconnected at the time, so no panic text was
  caught. Launching Software four more times afterwards (cold, from the API) did not reset the phone. Treat it as #412 evidence, not a
  Software bug, until a capture says otherwise.

## Risks

- Bazaar refreshes its catalog on every open (several seconds of "Refreshing" before Explore, about 25 s on the first
  open without the warm-up). Its cache is `~/.cache/io.github.kolunmi.Bazaar` (about 70 MB).
- Bazaar fetches Flathub's lists (trending, On the Go) over the network; offline it shows "Can't Reach Flathub" and
  still searches and manages installed apps.
- Flathub apps with x86-only binaries simply do not appear for aarch64.
- Flatpak apps use their own Mesa (org.freedesktop.Platform.GL.default, aarch64 build). It has freedreno but its
  Mesa version can lag or lead the host driver; the host kernel driver is shared, so mismatches show up as
  GPU errors in `dmesg`.
