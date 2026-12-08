# Terminal

written 2026-11-20 on kernel #191. The image ships foot (`rootfs/build-rootfs.sh:76`). This note
covers what changed to make it usable on the phone, and which terminal the ship image should carry.

## What the Terminal is now

- **Font:** 11 pt x the Text size setting (14.3 pt at the default 1.3, was 9 x = 11.7). The phone server writes it into
  `~/.config/foot/foot.ini` (`phone-seed/shell/appearance.mjs`, `footIni`, `FOOT_PT`), on a Text size or theme
  change and once at server start. Font: GeistMono Nerd Font, JetBrainsMono Nerd Font as fallback.
- **Touch settings:** `/etc/xdg/foot/phone.ini` (overlay: `rootfs/overlay/etc/xdg/foot/phone.ini`). Padding 14x10
  centered, 10000 lines of scrollback, 3 lines per scroll step, a beam cursor, a 350 ms long press for selection,
  Ctrl+plus / minus / 0 for font size. foot reads only the first config it finds and the user's foot.ini wins over
  `/etc/xdg/foot/foot.ini` (which the package owns), so the server adds `include=/etc/xdg/foot/phone.ini` to the
  user file instead.
- **Colors:** unchanged, the theme's terminal palette in `~/.config/foot/colors.ini` (docs/THEMES.md).
- **Extra keys:** phone-osk shows a short row above the keys whenever the focused field says it is a terminal
  (text-input purpose `terminal`, which foot sends): Esc, Tab, Ctrl, Alt, the four arrows, `|`, `~`, `/`.
  Ctrl and Alt latch for the next key (tap Ctrl, then c, sends Ctrl+C; tap again to release; a latched key is
  drawn in the accent color). Esc, Tab, arrows and modified letters go out as real key presses through the
  keyboard's uinput device (`keyboard/osk/shortcuts.py`), so every program sees them as hardware keys. The row
  stays on the symbol pages. Code: `keyboard/osk/layouts.py` `terminal_row`, `keyboard.py` `_term_send`; tests:
  `keyboard/tests/test_terminal_row.py`.
- 

Not done: pinch to zoom and volume-key font size. foot has no pinch gesture, and Ctrl+plus / minus now covers font
size from the keyboard (type Ctrl on the row, then `=` or `-` from the symbol pages).

## Which terminal to ship

Measured on the phone for foot only (the others are not installed; installing them is a package change for the
image, so their numbers below are package facts and known design, not measurements here).

| | foot 1.28 | Ghostty | kitty 0.50 | Alacritty 0.17 | WezTerm (2024 snapshot) |
|---|---|---|---|---|---|
| Package on Arch Linux ARM | installed | not in the repo (build from source, Zig) | 82.6 MiB | 7.8 MiB | 99.1 MiB |
| Memory per window | 34 MB RSS, 14.7 MB anonymous (measured) | GTK4 app, several times foot | Python runtime plus GL, several times foot | small, GL context on top | the largest of the five |
| Start | process up 195 ms after `/api/open` (measured) | GTK4 start, slowest group | Python start | fast | slow |
| Rendering | CPU (pixman), damage tracked | OpenGL | OpenGL | OpenGL ES | OpenGL / WebGPU |
| Wayland native | only Wayland | yes (GTK4) | yes | yes | yes, historically the weakest backend |
| Input method (phone-osk, terminal row) | text-input v3: works today, measured | through GTK4, should work | Wayland IME supported | Wayland IME supported | supported |
| Touch | finger scroll, long press select (`[touch]`) | GTK4 gestures, kinetic scroll | minimal | finger scroll | minimal |
| Server mode (shared memory for many windows) | `foot --server` / footclient | single process | single process | no | mux server |

The GPU is not the deciding point: Hyprland already runs on the Adreno through Mesa (`msm_dri`, devfreq active), so
the GL terminals would render on the GPU. On a phone that cuts both ways: the GPU wakes for every redraw, where
foot's CPU path redraws only the changed cells and lets the GPU sleep, which suits the battery work in #156.

**Recommendation: keep foot for the ship image.** It is already installed and themed, it is the smallest and
quickest of the five, it is the only one measured working with the phone's keyboard and the new terminal row, and it
has the touch settings this phone needs. The one real gain on offer elsewhere is Ghostty's GTK4 touch handling
(kinetic scrolling), and it is not packaged for this architecture. Revisit if Ghostty lands in the Arch Linux ARM
repo; until then, a later step for foot is `foot --server` as a user service, so each new Terminal window starts as
a footclient and shares one process.
