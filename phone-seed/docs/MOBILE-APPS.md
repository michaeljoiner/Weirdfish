# Mobile friendly apps

Apps that adapt to a 450 px wide touch screen (GTK4 + libadwaita, or Kirigami). All packages below
exist in the Arch Linux ARM `extra` repo for aarch64 (checked on archlinuxarm.org/packages/aarch64/<pkg>).
Sizes are "Installed Size" from those pages; they do not include shared libraries (GTK, Qt, WebKit)
that other packages already pull in. RAM was not measured (no device access); GTK4 apps are
typically a few tens of MB when idle, Qt/Kirigami apps load Qt and QML (more), UNVERIFIED here.
Ratings come from LinuxPhoneApps (https://linuxphoneapps.org, "Mobile Fit" 1 to 5), which lists
Files and Web as 5/5.

## Picks (install these first)

```sh
sudo pacman -S --needed nautilus gnome-console gnome-text-editor loupe amberol showtime \
  gnome-calculator gnome-clocks gnome-maps gnome-calendar gnome-contacts papers \
  iotas gnome-podcasts newsflash decibels
```

| Job | Package (app) | Size | Why |
|---|---|---|---|
| Files | `nautilus` (Files) | 15 MiB | Adaptive since 43, 5/5 on LinuxPhoneApps; some dialogs are still desktop sized. Replaces yazi in foot for touch |
| Terminal | `gnome-console` (Console) | 1.2 MiB | Small libadwaita terminal with a touch friendly tab view. Keep `foot` for the Terminal tile if it feels faster |
| Text editor | `gnome-text-editor` | 2.7 MiB | Adaptive, tabs collapse on narrow windows |
| Image viewer | `loupe` | 7.7 MiB | Touch gestures, pinch zoom |
| Music | `amberol` | 6.7 MiB | Plays local files, single column UI (no library manager). Alternative: `kasts` for podcasts and Qt |
| Video | `showtime` (Video Player) | 0.8 MiB | GTK4 + GStreamer; alternative `celluloid` (1.4 MiB, mpv, less adaptive) |
| Calculator | `gnome-calculator` | 12 MiB | Adaptive. Qt option: `kalk` (1.1 MiB) |
| Clocks, alarms, timers | `gnome-clocks` | 3.6 MiB | Adaptive. Qt option: `kclock` (3.3 MiB) |
| Maps | `gnome-maps` | 6.1 MiB | Adaptive, needs network for tiles; GPS fix not confirmed on this phone |
| Calendar | `gnome-calendar` | 2.9 MiB | Adaptive month and week views |
| Contacts | `gnome-contacts` | 2.4 MiB | Adaptive, local address book through evolution-data-server |
| PDF and documents | `papers` | 19 MiB | GNOME's document viewer (successor of Evince), adaptive; `foliate` (12 MiB) for e-books |
| Notes | `iotas` | 4.6 MiB | Markdown notes, adaptive. Our own `apps/notes` stays too |
| Podcasts | `gnome-podcasts` | 11 MiB | Adaptive. Qt option: `kasts` (6.7 MiB), also does RSS |
| RSS | `newsflash` | 49 MiB | Adaptive feed reader, large because of its web view stack |
| Audio files (voice) | `decibels` | 0.5 MiB | Small audio player |

Also available: `gnome-weather` (we have our own Weather app), `kweather` (2.6 MiB), `snapshot` (camera,
not needed: use our Camera app). Browsers: see docs/BROWSER.md.

Avoid on the phone: `dolphin`, `kate`, `okular`, `gwenview`, `elisa`, `kmymoney`, `kontact`
(desktop layouts, tiny targets), and GNOME Settings (the shell has its own).

## How they appear in the grid

Nothing to configure. The Apps page lists every launchable `.desktop` file from
`/usr/share/applications`, `~/.local/share/applications` and the Flatpak export dirs, refreshed about every
20 seconds and when the page loads, and each tile draws the app's own icon (`Icon=` from the
`.desktop` file, found in the icon themes through `GET /api/appicon`). Hidden: `NoDisplay=true`,
`Terminal=true` entries, helper tools (foot, nmtui, htop and similar; list `HIDE_IDS` in
`shell/webapps.mjs`), and anything that duplicates a manifest app or the Browser tile.

Tapping a tile runs the `Exec=` line (field codes removed) through `bin/hypr exec`, or focuses the
window if one is open: the window class comes from `StartupWMClass`, else the desktop file id.
GTK4 apps use their application id as Wayland app id, which equals the desktop file id, so
this works for the picks above. If an app opens twice instead of focusing, check
`hyprctl clients | grep class` and add `StartupWMClass=<class>` to a copy of the `.desktop` file in
`~/.local/share/applications`.

Long press: Open, App info (shows the window class) and Remove (only for launchers in
`~/.local/share/applications`, such as web apps installed from the browser; system packages are removed
with `sudo pacman -Rns <pkg>`).

## Making a desktop app feel better

- Hyprland runs every window fullscreen between the status bar and the pill (monocle), so adaptive apps see 450 px and
  switch to their phone layout by themselves.
- libadwaita apps follow the dark style from `gsettings set org.gnome.desktop.interface color-scheme prefer-dark`.
- Text size for GTK apps follows the owner's text size setting (docs/APPS.md).
- Flatpak is not needed; every pick above is a pacman package.
