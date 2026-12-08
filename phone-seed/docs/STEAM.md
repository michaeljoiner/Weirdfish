# Steam on the phone (as of 2026-11-03)

Since 2026-11-03 (steam lane): the tile opens Big Picture with the library in about 15 s (was about
45 s), Source games with a Vulkan renderer run on it (Portal 60 fps, was 44 on OpenGL), games get a CPU and GPU boost while in front, a frame cap below the panel rate gets a panel rate it divides,
Settings > Bluetooth pairs controllers and shows their battery with a rumble test, and a pad's Home button opens
Big Picture from anywhere. Sections: "Lean-back start", "Performance", "Controllers".

Status: Steam runs and plays games with touch. The native arm64 client (built from the omarchy-pkgs PKGBUILDs by
`phone-steam-setup native`) starts from the "Steam" tile (`bin/phone-steam`). Release images ship no Valve files
(the Steam Subscriber Agreement does not allow redistributing the client): their `packages/steam` (pkgrel 2) installs
only a first-run `/usr/bin/steam` that tells you Steam is Valve software under the SSA, downloads Valve's launcher and
arm64 client from Valve's CDN (pinned sha256, stops with a message on a mismatch) into `~/.local/share/Steam`, plus
`steam.desktop` with our own `phone-steam` icon and the MIT `steam-devices` udev rules. `phone-steam-setup native`
(the omarchy build, client bundled) is for the dev phone only. Every game starts through
`bin/phone-steam-run` (its launch option): a gamescope window that fills the screen sideways, the game rendered at
1608x720 and scaled to the panel (linear filter), capped at 60 fps. While a game has the screen, `bin/phone-steam-touch`
turns touch into a mouse. Tested 2026-10-16: Half-Life (x86 Linux, FEX) full screen sideways, menus by touch;
Clicker Heroes (Windows, Proton 11.0 ARM64) plays by touch with the desktop client (in Big Picture it picks
controller mode and ignores touch, see Playing). Files: `bin/phone-steam` (launcher), `bin/phone-steam-run` (per
game), `bin/phone-steam-touch` (touch to mouse), `bin/phone-steam-games` (launch options), `bin/phone-steam-setup`
(setup), `/usr/share/guestos/fex-mesa` (x86 root), `rootfs/overlay/etc/sysctl.d/91-phone-compat.conf`,
`rootfs/overlay/etc/modules-load.d/phone-gaming.conf`.

## How games run here (tested 2026-10-16)

The arm64 client picks a route per game by itself; nothing needs to be chosen by hand:

| Game kind | What Steam runs | Status here |
|---|---|---|
| x86 Linux (Half-Life, most Linux builds) | Valve's FEX tool (app 3127680, `steamapps/common/FEX-Emu/fex-compat-tool`) around the Steam Linux Runtime (soldier, scout) | works: Half-Life, sound, touch in menus (100 fps uncapped, 60 with the default cap) |
| Windows | Proton. Steam picked x86 `Proton - Experimental` (1493710) inside FEX; Proton 11.0 (ARM64) (4628740) and Proton Experimental (ARM64) (4427310) are also offered | works: Clicker Heroes by touch (Proton 11.0 ARM64, desktop client) |
| native arm64 Linux | runs directly | none installed to test |

Valve's FEX tool needs an x86 root with Mesa (freedreno and Turnip built for x86_64 and i386) at
`/usr/share/guestos/fex-mesa`. SteamOS ships it; Arch Linux ARM does not. Without it every x86 game exits after a
second with no message, which is what the owner saw first ("hit play, nothing"). Source: the tool's own script
(`fex-compat-tool`, `g_fex_rootfs_with_mesa`) and https://github.com/omacom/omarchy-pkgs/issues/973 ("Gap 3").
FEX's own ArchLinux image is exactly that root: it builds Mesa with `-Dvulkan-drivers=...freedreno...` and ships
`graphics_provider.json` (https://github.com/FEX-Emu/RootFS , `Scripts/Arch/build_install_mesa.sh`). Install it once:

    sudo ~/phone/bin/phone-steam-setup fex     # 2.2 GB download (rootfs.fex-emu.gg ArchLinux 2026-08-11), 5 GB unpacked

`/usr/share/guestos` is its own btrfs subvolume, so the per-turn snapshots of `/` do not carry it, and the image
is downloaded into `/var/cache/phone-steam` (also a subvolume) and deleted after unpacking. Check:

    F=~/.local/share/Steam/steamapps/common/FEX-Emu/usr/bin
    FEX_PORTABLE=1 FEX_ROOTFS=/usr/share/guestos/fex-mesa $F/FEX /usr/bin/uname -m            # x86_64
    FEX_PORTABLE=1 FEX_ROOTFS=/usr/share/guestos/fex-mesa $F/FEX /usr/bin/vulkaninfo --summary  # Turnip Adreno (TM) 730

`bin/phone-steam` also makes the `~/.steam/sdk32`, `sdk64`, `bin32`, `bin64` links that Valve's x86 `steam.sh`
makes and the arm64 launcher does not (x86 games and x86 Proton load the Steam API from there; issue 973, "Gap 2").

Force a Windows game onto Proton 11.0 (ARM64) (Wine runs native, only the game code goes through FEX; it ran
cooler here): in Big Picture, the game > Properties > Compatibility > `Proton 11.0 (ARM64)`. Same thing from a
shell, with Steam closed: add `"<appid>" { "name" "proton_11-arm64" "config" "" "priority" "250" }` under
`"CompatToolMapping"` in `~/.local/share/Steam/config/config.vdf` (Clicker Heroes 363970 is set this way).

## Playing

- Launch: the Steam tile, then the game's Play button; from a shell `steam steam://rungameid/<appid>` while
  Steam runs. Turn the phone sideways: the game fills the screen (2412x1080). Upright it is letterboxed.
- Every game runs through `~/phone/bin/phone-steam-run %command%` (its launch option). `bin/phone-steam` sets it
  for every installed game that has no launch options yet, each time it starts Steam (Steam must be closed for
  that edit, so a game installed during a session gets it on the next Steam start). By hand, with Steam closed:

      ~/phone/bin/phone-steam-games list              # appid, name, launch options
      ~/phone/bin/phone-steam-games set 363970        # the wrapper for one game ("all" for every game)
      ~/phone/bin/phone-steam-games set 70 --options ''   # clear (back to Steam's default)

- What the wrapper does: `gamescope -f -W 2412 -H 1080 -w 1608 -h 720 -F linear -S fit -r 60 -- game`. The game
  sees a 1608x720 screen, gamescope scales it to the panel. GoldSrc and Source games (Half-Life, Portal)
  get `-w 1608 -h 720`, Unity games `-screen-fullscreen 1 -screen-width 1608 -screen-height 720`, so they do
  not open at 640x480. Source games that ship Valve's Vulkan renderer (`bin/shaderapivk.so` next to `hl2.sh`:
  Portal, and Half-Life 2 and its episodes since Valve's 2024 update) also get `-vulkan`: Portal then renders
  through its bundled DXVK on Turnip and holds 60 fps where OpenGL managed 44 ("Performance"). For OpenGL put
  `400 args=-w 1608 -h 720` in games.conf. Portal also gets `+mat_antialias 0`: MSAA off holds 60 fps for about
  14 min of sustained play where its own 4x held about 7 ("Performance"). It overrides Portal's own antialiasing
  menu choice; an `args=` line for 400 replaces it.
- XWayland apps (the Steam client and Big Picture) get the panel's real pixels: hyprland.lua sets
  `xwayland.force_zero_scaling`, so Big Picture draws at 2412x1080 with sharp text (before 2026-10-17 it drew
  at 804x360 and was upscaled 3x). XWayland reads the setting only when the session starts. The desktop client
  gets the display scale through `STEAM_FORCE_DESKTOPUI_SCALING` (bin/phone-steam), or it would be tiny.
- Per game settings, `~/.config/phone-steam/games.conf`, one line per game, `default` for all (args last):

      default fps=60
      70 res=2412x1080 fps=0
      363970 res=1206x540 fps=30
      12345 mode=direct
      12346 args=-novid -high

  `mode` gamescope or direct, `res` render size (1206x540 half, 1608x720 default, 2412x1080 native), `fps` cap (0
  none; `auto`, the default, is 60 on a charger, 40 on battery, 30 with Battery saver; the panel is held at a rate the
  cap divides, see "Performance"), `filter` fsr, linear, nearest, nis or pixel, `cpus` the game's CPU set (`4-7`
  adds the X2), `gpufloor` the game boost's GPU floor in MHz (lower only, 0 none; staged, not
  measured yet), `args` extra game arguments. Class lines (`class:source`, `class:goldsrc`, `class:unity`,
  `class:proton`, `class:emulator`, `class:native`) sit between a game's line and `default`. Environment for one game
  (Proton switches, logs): `~/.config/phone-steam/APPID.env`, shell lines like `export PROTON_LOG=1`.
- Touch: while a game window has the screen (class gamescope, `steam_app_*`, `hl_linux`, `*.exe`, or a window
  of Steam's cgroup that is not Steam), `bin/phone-steam-touch` grabs the touchscreen and replays it as a mouse:
  tap = left click, drag = drag, a second finger = right button. Touches that start on an edge strip (top 16,
  bottom 32, left and right 16 logical px) stay touch for the shell (next item). Big Picture and other
  windows get plain touch. It runs as the user unit
  `phone-steam-touch` (started by `bin/phone-steam`, ends with Steam; `PHONE_STEAM_TOUCH=0` turns it off;
  log: `journalctl --user -u phone-steam-touch`). Test input that goes through it (panel pixels, like
  `phone-touch`): `~/phone/bin/phone-steam-touch --send tap X Y` or `--send swipe X1 Y1 X2 Y2 MS`.
- No bars over Steam (iOS games style, 2026-10-17): Big Picture (class `steam`, title "Steam Big Picture Mode",
  fullscreen by itself) and every game window show no status bar, pill or nav bar. Swipe up from the bottom
  edge once: the pill and the status bar show for 4 s; swipe up again in that time: home (a slow drag opens
  the switcher). Same for the top edge (first pull shows the status bar, the second opens the shade) and the
  side edges (first swipe shows the bars, the second is Back). Details: docs/SHELL.md, "Full screen apps and
  games". Big Picture also turns the screen sideways like a game (shell/rotate.py `is_game`), whatever the
  auto-rotate setting.
- Big Picture or desktop client: the tile starts Big Picture (finger sized). Some games switch to controller mode
  when Steam is in Big Picture and then ignore the mouse, so touch does nothing: Clicker Heroes does (its
  Player.log says `[InputModeManager] Switched to Controller mode`; with the desktop client it says
  `Mouse/Keyboard mode` and plays by touch). For those, quit Steam and start the desktop client:
  `~/phone/bin/phone-steam --desktop`, or make it the default with `ui=desktop` in
  `~/.config/phone-steam/steam.conf`. A gamepad works in both.
- Quit: swipe the game away in the switcher. gamescope ends, `phone-steam-run` sends SIGTERM to what is left of
  the game and SIGKILL 3 s later (Half-Life under FEX ignores SIGTERM), and Steam logs the game as ended (tested:
  Half-Life gone in 1 s, Clicker Heroes in under 6 s). Swiping Steam away quits Steam and the touch bridge.
- Frame rate check: `sudo python3 port/tools/perf/gamelog.py SECONDS LABEL` (copy it to the phone) logs presented
  frames (display commits), frame times, GPU clock and load, CPU clocks, temperatures and power once a second
  while a game is in front ("Performance"). For GL games only: `GALLIUM_HUD=simple,fps
  GALLIUM_HUD_DUMP_DIR=/tmp/hud` in Steam's environment writes the game's own fps to `/tmp/hud/fps`.
- Heat (`/sys/class/thermal/thermal_zone*/temp`): Half-Life uncapped 63 to 76 C in game, loading up to 82 C;
  Clicker Heroes at the 60 fps cap 49 to 69 C. A Proton first start (Wine prefix creation, one time per game)
  peaked at 85 C on cores 4-7 and 78 C on 4-6, so `bin/phone-steam` pins Steam and games to 4-6 (the A710s) by
  default; `PHONE_STEAM_CPUS=4-7` adds the X2 (see "Performance"). Lower `fps` or `res` in games.conf to save battery.
- Whole client in gamescope (`PHONE_STEAM_GAMESCOPE=1 ~/phone/bin/phone-steam`): Steam in a 2412x1080 frame,
  only useful sideways, and then the bridge makes Big Picture a mouse too (no touch scrolling). Not the default.

## Known failures

- Games that pick controller mode in Big Picture (Clicker Heroes) ignore touch there: use the desktop client
  (above) or a pad. Before the touch bridge, touch in Proton games only hovered: Wine turns touch into
  WM_POINTER messages (`dlls/winex11.drv/mouse.c`, `X11DRV_RawTouchEvent`) that Unity does not click with; the
  bridge's mouse avoids that.
- nested gamescope takes no touch (its Wayland backend has no wl_touch handling, gamescope 3.16.31
  `src/Backends/WaylandBackend.cpp`) and Wine's Wayland driver has none either, which is why the bridge exists.
- Free games that are not marked free-to-play need a license first: `steam://install/1536610` (OpenTTD) fails with
  "No license" until it is added to the account from the store page (the owner's call).
- Games with kernel anti-cheat (EAC, BattlEye) will not run.
- Steam Input has no on-screen touch controls on Linux; games that need sticks need a pad.

## Verdict

It will run Steam, and a useful slice of older and lighter games. It will not be a Steam Deck.

- Works (expected): the Steam client in Big Picture, store, library, downloads, Remote Play streaming from a
  PC (no translation involved, the best use of this phone), native-arm64 and Source-engine era games, 2D and
  Unity indies, DX9 and light DX11 titles at 720p and 30 to 60 fps through Proton, FEX and Turnip.
- Does not work: games with kernel anti-cheat (EAC, BattlEye) and most multiplayer AAA, anything that
  needs x86 AVX2-heavy code at speed, DX12 titles that need VKD3D features Turnip lacks, VR.
- Performance: FEX JIT costs roughly a third to half of native speed on CPU-bound games; Adreno 730 is
  about 60% of the Adreno 750 in the Steam Frame (SM8650, 16 GB, Valve's own tuned stack). With 8 GB of RAM
  shared with the shell, a game plus the Steam client (about 1 GB with CEF) is the limit: close Waydroid first.
- Touch works as a mouse (bin/phone-steam-touch), so mouse driven games play by touch. Games that need sticks
  need a Bluetooth pad: Steam on Linux has no on-screen controls.

## State of the art (sources)

- No official Steam for Linux on Arm. On 2026-10-05 Valve closed an Arm bug report with "Steam for Linux is
  currently not supported on Arm-based hardware"; the reporter was using a native Arm64 beta client:
  https://xenospectrum.com/en/steam-linux-arm-support-boundary/
- A native arm64 client does exist (the one the Steam Frame runs). Bootstrap zip and updates come from Valve's
  `client-update.steamstatic.com` (`bins_linuxarm64_linuxarm64.zip.*`), runtime from
  `repo.steampowered.com/steamrt3c/images/latest-public-beta/steam-runtime-steamrt-arm64.tar.xz`:
  https://forums.factorio.com/viewtopic.php?p=703272 . Arch packaging merged 2026-10-07, tested only on an
  NVIDIA aarch64 machine, reached the sign-in window: https://github.com/omacom/omarchy-pkgs/pull/842
  (PKGBUILDs `pkgbuilds/steam` and `pkgbuilds/gtk2`). Needs host GTK 2 (not in Arch Linux ARM), `lsof` and
  `libibus`.
- Games: Valve ships Proton 11.0 (ARM64) as a beta with FEX built in (FEX 2605 in Beta 3) for the Steam Frame:
  https://www.digitalcitizen.life/steam-frame-listing-confirms-snapdragon-chip-as-proton-11-improves-arm64-game-support/ ,
  https://hwbusters.com/news/valve-ships-lepton-and-fex-on-steam-steam-frames-software-stack-goes-public/
  (FEX and the Lepton Android container, a Waydroid fork, went public on Steam on 2026-08-03).
  Whether the compatibility-tool list offers it to a non-Frame device is UNVERIFIED.
- Ubuntu's arm64 Steam snap (stable since 2026-06-02) bundles the x86 client plus FEX, supports DGX Spark,
  Snapdragon X laptops and Radxa Orion O6, thunking is opt-in via `Config.json` (`drm` and `Vulkan` fields to 1
  on Snapdragon laptops): https://discourse.ubuntu.com/t/canonical-s-steam-snap-is-now-stable-on-arm64/83664/1
- FEX releases: FEX-2610 (2026-10-07), https://github.com/FEX-Emu/FEX/releases . The FEX wiki has a Steam page
  with Arch instructions and workarounds: https://wiki.fex-emu.com/index.php/Steam
- Packages on Arch Linux ARM: `steam`, `fex-emu`, `box64` are NOT in the repo (checked
  https://archlinuxarm.org/packages/aarch64/steam , .../fex-emu , .../box64: 404). The AUR dropped `fex-emu`
  (the AUR requires x86_64 support): https://www.phoronix.com/news/Arch-Linux-AUR-Requires-x86_64 . The AUR has
  `box64` 0.4.4 (builds on aarch64, BOX32 on) and `fex-emu-wine-git` (an unrelated Wine DLL piece), `gamescope`
  is in the ALARM repo.
- Game reports on other hardware: Portal, Portal 2, RimWorld, Deadlock work; Dota 2 does not
  (https://discourse.ubuntu.com/t/tutorial-running-steam-games-on-arm64-with-fex/70215). On DGX Spark,
  DOOM Eternal, Soul Calibur VI, Granblue Fantasy Relink run; Path of Exile 2 runs badly. No published result
  for Snapdragon 8 Gen 1 or 8+ Gen 1 with Turnip on mainline Linux was found: UNVERIFIED, you will be first.

## Kernel and system requirements

Kernel: nothing is mandatory. Already in `out/config`: 4 KiB pages (FEX and Box64 need 4K, Asahi's 16K pages
are the known problem), COMPAT=y (unused by FEX: it JITs 32-bit x86 itself, which also means the
Cortex-X2 and A710 cores, which cannot run AArch32, are not a problem), BTI, PAC and MTE, BPF.
`CONFIG_ARM64_VA_BITS=52` with 4K pages needs LPA2 hardware (ARMv8.7); the Cortex-X2 core is ARMv9.0 without
it, so the kernel boots with 48-bit addresses. FEX and Box64 allocate below 48 bits (FEX needs the low 4 GB for
32-bit guests); user space only sees addresses above 48 bits when it passes a hint. No effect on either.

Already in `kernel/ovaltine.config` since kernel #57 (listed for reference; recommended, not required):

    CONFIG_NTSYNC=m            # Wine/Proton ntsync (Proton 10+ uses /dev/ntsync when present); Arch package `ntsync-autoload`
    CONFIG_HID_PLAYSTATION=m   # DualSense / DualShock 4 over Bluetooth and USB
    CONFIG_HID_NINTENDO=m      # Switch Pro controller, Joy-Cons
    CONFIG_HID_MICROSOFT=m     # Xbox One/Series controllers over Bluetooth (needs uhid, already =m)
    CONFIG_JOYSTICK_XPAD=m     # Xbox controllers over USB-C (NOT in kernel #77: needs CONFIG_INPUT_JOYSTICK=y too)
    CONFIG_HID_STEAM=m         # Steam Controller / Deck-style hid
    CONFIG_PLAYSTATION_FF=y    # rumble on DualSense (ignore if olddefconfig drops it)

`CONFIG_HID_SONY=m`, `HID_GENERIC=m`, `INPUT_JOYDEV=m`, `INPUT_UINPUT=m`, `UHID=m`, `BT_HIDP=m` are already
on. 8BitDo and generic gamepads work through HID_GENERIC. The GPU stays on `msm.enable_preemption=0` (GPU ring
preemption hung before): a long Vulkan game load is the first real test of that workaround.

System: `vm.max_map_count=2147483642` (Proton maps many small regions; default 65530 crashes it), set in
`rootfs/overlay/etc/sysctl.d/91-phone-compat.conf`. `uinput` (Steam Input) and, since 2026-11-03, `ntsync` (Wine's
`/dev/ntsync`, faster sync objects for Proton) are loaded at boot (`etc/modules-load.d/phone-gaming.conf`).

RAM and storage: 8 GB total, zram swap. Steam client plus runtime plus a game: 3 to 5 GB. Disk: client about
660 MB, runtime 300 to 600 MB, Proton about 1 GB, shader cache up to 4 GB (`MESA_SHADER_CACHE_MAX_SIZE`).
Put the Steam library on an external disk if possible. Steam's data lives in `~/.local/share/Steam`, inside
`@home` and therefore in the per-turn snapshots: make it a subvolume first
(`btrfs subvolume create ~/.local/share/Steam` before the first start), or the undo history carries game files.

## Older plans (not needed now)

Plan B (build FEX and run the x86 client under it) and Plan C (Box64) from the first research are not needed:
the arm64 client brings Valve's own FEX tool and Proton builds, and only the x86 root above was missing. The FEX
wiki Steam page (https://wiki.fex-emu.com/index.php/Steam) and the Ubuntu tutorial
(https://discourse.ubuntu.com/t/tutorial-running-steam-games-on-arm64-with-fex/70215) remain the references if the
arm64 client ever stops working. Launch option to pin a single game: `taskset -c 4-6 %command%`.

## Lean-back start (Big Picture)

The tile "Steam" (`steam-bigpicture.desktop`, written by `phone-steam-setup desktop`) runs `bin/phone-steam`, which
starts `steam -noverifyfiles -gamepadui` (Big Picture; `ui=desktop` in `~/.config/phone-steam/steam.conf` or
`--desktop` for the desktop client) or shows the running instance. Big Picture is one XWayland window, fullscreen
and sideways at the panel's 2412x1080 (1005x450 logical; `xwayland.force_zero_scaling`), on its own workspace. The
stock `steam.desktop` is hidden in the grid by `HIDE_IDS` in `shell/webapps.mjs` so there is one tile.

Measured 2026-11-03 on kernel #171 (`port/tools/perf/steamlaunch.py`: POST /api/open as the tile does, Hyprland
events, Steam's CPU, screenshots at fixed times):

| | Big Picture window | library on screen | Steam CPU during the start |
|---|---|---|---|
| before | 8.9 s | 30 to 50 s (a spinner until then) | about 380% from 10 to 50 s |
| now | 4.2 to 4.6 s | by 15 s (startup movie, then the library) | peak 313% at 7 s, about 120% while the home page animates, 5% at rest |

By phase, 2026-11-03 on #174: the launcher's own work is 0.33 s, the client process
is up at 0.9 s, steamwebhelper at 2.1 s, the window at 4.3 to 5.8 s, and Valve's startup movie (6.0 s, VP9
1920x1200, `steamui/sp.js` plays it whenever the library is expected to load) then holds the screen until about
12 s. Cold (empty page cache) the library is on screen at 12.6 s, warm at 11.7 s. Since 7911309 `bin/phone-steam`
puts a 0.1 s black clip (`share/steam/startup-blank.webm`, 551 bytes) at
`Steam/config/uioverrides/movies/bigpicture_startup.webm`, which Steam plays instead: warm start to library about
8.7 s, the rest is a "Loading user data" spinner. `movie=on` in `steam.conf` keeps Valve's movie,
and a movie the owner put there is left alone. Pinning Steam to 4-6, 4-7 or 0-7 changes nothing (10.1 to 10.2 s).
Opening a Steam that phone-memd froze in the background takes 1.6 s, so keeping it frozen is the fast path.

Two causes, both fixed in `bin/phone-steam`:
- The bootstrapper checksummed every client executable at each start (4 s): `-noverifyfiles` skips that. Updates are
  still checked and installed.
- Steam turns on CEF's V4L2 video decoder, and its decode of Big Picture's own VP9 clips (`steamui/movies`, the
  startup movie and the throbber) stalls on the iris decoder: the poller thread spins on POLLIN with nothing to
  dequeue (`VIDIOC_DQBUF` EAGAIN), two decoders at about 90% of a core per thread for 40 s, and the library waited
  behind the spinner. `bin/phone-steam` sets `H264HWAccel` to 0 in `~/.steam/registry.vdf` before each start
  (`phone-steam-games reg H264HWAccel 0`; it is Settings > Interface > "Enable hardware video decoding" in the
  desktop client), so CEF gets `--disable-accelerated-video-decode` and decodes those small clips in software.
  Games and Remote Play keep their own decoders. `PHONE_STEAM_CEF_V4L2=1` leaves the setting alone (to retest
  iris; issue #4c2329c8 tracks the iris side). A `--gpu-launcher` wrapper (`STEAM_CEF_GPU_CMD_PREFIX`) does not
  work for this: the GPU process forks from CEF's zygote and never goes through it.
CEF itself draws on the GPU: ANGLE on freedreno GL, GPU compositing and rasterization on.

With a pad connected Big Picture works as on a Steam Deck: the pad drives it (A select, B back, the Steam or Home
button opens the Steam menu), touch stays touch, and the pad's Home button opens Big Picture from any app or from a
dark screen ("Controllers"). With no pad, Big Picture is plain touch (scroll, tap) and games get touch as a mouse.

## Performance

- Vulkan is Turnip everywhere: the host (`vulkaninfo`: "Turnip Adreno (TM) 725", Mesa's name for this A730 chip id),
  gamescope (`libvulkan_freedreno.so` in its maps), and the FEX x86 root (Turnip from Mesa 26.2.0). The x86 root
  also lists llvmpipe (lavapipe) as a second Vulkan device; `bin/phone-steam` sets
  `VK_LOADER_DRIVERS_DISABLE=*lvp*` so no game picks it and no Vulkan start loads LLVM for it. GL games under FEX
  use freedreno GL from the same root.
- Game boost (`/usr/local/bin/phone-boostd`, root): while a game is the focused window with the screen on,
  `bin/phone-steam-touch` writes "PID CLASS" to `$XDG_RUNTIME_DIR/phone-game`; phone-boostd then sets
  `cpu.uclamp.min` 40 on Steam's app scope (the game, gamescope, FEX), a 1209.6 MHz floor on the A710 cluster and a
  439 MHz GPU floor (lower for one game with `gpufloor=` in games.conf, which bin/phone-steam-run writes to
  `$XDG_RUNTIME_DIR/phone-game-gpu`), and puts back exactly what it found when the game leaves the front, the screen goes off, the
  game process exits (pidfd) or phone-thermald reaches gear 10. While the game is up it also sets msm's GPU
  upthreshold to 80 (HL2 at 60 fps: 5.93 -> 5.09 W, same fps, below) and holds the GPU powered (`power/control`
  on): a game pause longer than msm's 66 ms autosuspend let the GPU suspend, and the resume hung the GPU and
  reset the phone 3 min later (2026-11-04, kernel fixes drafted). Cost at the lightest load (Clicker Heroes, 30
  fps): none measurable, 3.37 W against 3.49 W. `touch /run/phone-boostd-nogame` turns it off for
  A/B tests. phone-boostd starts at boot before logind mounts `/run/user/1000`; it follows mount changes
  (`/proc/self/mountinfo`) and watches the files again on the new mount (until 2026-11-03 it watched the covered
  directory, so after a reboot it saw no game, screen or shell hints at all). phone-thermald picks its game table from the same file. The governors stay schedutil and
  simple_ondemand.
- Pacing: a frame cap needs a panel rate it divides (40 fps on 60 Hz shows 17, 33, 17 ms frames). In a game the
  touches are grabbed, so the refresh governor never saw a touch and kept the panel at 60 Hz while the battery
  default cap was 40. `bin/phone-steam-run` now writes the rate its cap needs to `$XDG_RUNTIME_DIR/phone-game-hz`
  (60 for 60 or 30 fps, 120 for 40, 90 for 45) and `shell/refreshgov.py` holds that rate while the game is focused.
- Pinning: Steam and its games run on cores 4-6 (A710) by default.

Measured 2026-11-03, Half-Life tram ride (`+map c0a0`), 1608x720 to 2412x1080 linear, 60 fps cap, on the Mac's USB:

| | fps | frame time p50 / p95 / p99 | hitches per 60 s | GPU | power | hottest CPU / GPU |
|---|---|---|---|---|---|---|
| boost on | 59.5 | 16.7 / 17.7 / 18.9 ms | 5 | 463 MHz, 31% | 3.92 W | 57.0 / 49.1 C |
| boost off | 59.6 | 16.7 / 18.0 / 19.4 ms | 3 | 394 MHz, 40% | 3.84 W | 57.8 / 50.3 C |

Half-Life is one FEX thread at about half an A710 and a third of the GPU: the boost changes nothing there.

Portal (Source under FEX), first test chamber (`+map testchmb_a_00`), standing still with the chamber in view, 60 s,
60 fps cap, on the Mac's USB, kernel #172, boost on:

| | fps | frame time p50 / p95 / p99 | hitches per 60 s | GPU | power | hottest CPU / GPU |
|---|---|---|---|---|---|---|
| OpenGL (togl on freedreno), 1608x720 | 43.8 | 17.0 / 38.4 / 52.3 ms | 803 | 898 MHz, 91% | 6.91 W | 77.7 / 67.0 C |
| Vulkan (`-vulkan`), 1608x720 | 59.8 | 16.7 / 17.6 / 18.7 ms | 2 | 899 MHz, 66% | 7.73 W | 78.9 / 75.7 C |
| Vulkan, MSAA off | 59.9 | 16.7 / 17.6 / 19.5 ms | 1 | 872 MHz, 52% | 6.63 W | 72.5 / 68.9 C |
| Vulkan, 1206x540 with FSR | 59.9 | 16.7 / 17.5 / 18.2 ms | 3 | 900 MHz, 65% | 8.27 W (started hot) | 88.0 / 84.0 C |
| Vulkan, GPU capped at 710 MHz | 57.1 | 16.7 / 24.0 / 35.0 ms | 160 | 710 MHz, 83% | 7.16 W | 79.6 / 72.1 C |
| Vulkan, MSAA off, GPU capped at 645 MHz | 59.9 | 16.7 / 17.5 / 19.9 ms | 2 | 645 MHz, 74% | 6.11 W (started cold) | 70.9 / 62.6 C |
| Vulkan (picked by the wrapper), 40 fps cap, 120 Hz | 40.0 | 25.0 / 31.0 / 32.4 ms | 0 | 652 MHz, 41% | 5.30 W | 63.0 / 53.1 C |

- Vulkan is the default for these games now (above). Portal picks 4x MSAA, 16x anisotropic filtering and expensive
  water by itself (it sees an unknown GPU, vendor id 0x1): Options > Video > Antialiasing None saves about 1 W at the
  same 60 fps.
- A smaller render size does not help here: FSR's two passes at the panel's 2412x1080 cost what the smaller frame
  saves. Keep 1608x720 with the linear filter.
- The GPU governor (simple_ondemand) holds the top clock from about 50% busy, so the clock, not the work, sets most
  of the power. A cap below what the game needs costs frames (710 MHz with MSAA on); with MSAA off, 645 MHz still
  holds 60 fps for about 0.5 W less. The battery default, 40 fps on a 120 Hz panel, gives even 25 ms frames at 5.3 W.

Clicker Heroes at defaults (same conditions): 30.0 fps, the game's own cap, p50 33.3 ms, GPU at the 439 MHz boost
floor at 11% busy, 3.33 W. For a game this light the boost floor is what holds the GPU clock up.

Ceiling, 2026-11-03, Portal uncapped on a 120 Hz panel, 60 s each:

| | fps | frame time p50 / p99 | GPU | power | hottest CPU / GPU |
|---|---|---|---|---|---|
| 1206x540, MSAA off, cores 4-6 | 118.8 | 8.3 / 12.4 ms | 900 MHz, 70% | 8.26 W | 93.9 / 83.2 C |
| same, cores 4-7 (adds the X2) | 119.0 | 8.3 / 11.8 ms | 899 MHz, 71% | 8.46 W | 94.7 / 83.6 C |
| same, FEX TSO off (`STEAM_COMPAT_FEX_CONFIG=Multiblock:1`) | 119.0 | 8.3 / 11.8 ms | 900 MHz, 70% | 8.21 W | 94.3 / 82.0 C |
| 1608x720, MSAA 4x (Portal's default) | 80.3 to 82.9 | 10.6 to 11.2 / 22 to 23 ms | 900 MHz, 96 to 97% | 9.2 to 9.3 W | about 90 / 85.6 C |

- At 1206x540 Portal reaches the panel's 120 Hz with the GPU at 70%, so neither the X2 core nor TSO off has
  anything to gain; both stay as they are (cores 4-6, TSO as Valve's appinfo sets it).
- At 1608x720 with MSAA 4x the GPU is the limit: about 82 fps at the top OPP. The GPU is fully used when a game
  asks for it, and a 60 fps cap leaves about 25% headroom at this setting.
- The phone hard-reset once at the end of a 1608x720 MSAA run on kernel #174 (22:32, a silent hang and the secure
  watchdog). The same profile ran 3 times on #172 without a reset, and #174 also hung once nearly idle, so kernel
  tracks it as a #174 problem (steam-1103.md, kernel-1103.md).

Half-Life 2 (220, the 2024 build: `hl2.sh -game hl2_complete`, i386, ships `shaderapivk.so` like Portal),
`+map d1_trainstation_02`, 1608x720, 60 fps cap, Vulkan, 60 s, kernel #172, 2026-11-04:

| GPU max | fps | frame time p50 / p99 | hitches per 60 s | GPU | power | hottest CPU / GPU |
|---|---|---|---|---|---|---|
| 900 MHz (no cap) | 59.9 | 16.7 / 21.4 ms | 1 | 899 MHz, 48% | 5.93 W | 69.3 / 65.8 C |
| 645 MHz | 59.9 | 16.7 / 18.0 ms | 1 | 645 MHz, 60% | 5.15 W | 63.4 / 59.0 C |
| 580 MHz | 59.9 | 16.7 / 18.0 ms | 3 | 580 MHz, 64% | 5.13 W | 62.2 / 57.4 C |

Why the clock sits at the top at 48% busy: msm sets simple_ondemand's upthreshold to 50 and downdifferential to 10
(`drivers/gpu/drm/msm/msm_gpu_devfreq.c`), and simple_ondemand jumps straight to the top OPP whenever busy is over
the upthreshold. msm also doubles the clock when a fence with a deadline (the compositor's vblank) is late
(`msm_fence.c`, `deadline_work`). Both are kernel behaviour; the upthreshold can be changed at runtime in
`/sys/kernel/debug/dri/1/devfreq/upthreshold`. A per-game GPU cap saves 0.8 W in HL2, but one cap for every Source
game does not work: Portal with MSAA 4x needs about 82 fps worth of GPU at 900 MHz and drops under 60 at 645.

Sustained, Portal `testchmb_a_00` 20 min at 1608x720, 60 fps cap, Vulkan, on the Mac's USB (about 2.5 W in, so the
battery carries the rest), 2026-11-04 (port the maintainer's unpublished notes):

| Setting | mean fps | 60 held | p99 | W | highest gear |
|---|---|---|---|---|---|
| MSAA 4x (Portal's own) | 46.5 | about 7 min | 36.3 ms | 7.21 | 11 (old thermald table) |
| MSAA 2x | 46.6 | 6 min | 36.6 ms | 6.50 | 14 |
| MSAA off (the default now) | 57.7 | 14 min | 35.4 ms | 6.58 | 13 |

The thermal gear follows the battery temperature (about one gear per 0.9 C), not the SoC, which stays at 72 to 80 C.
With MSAA off the GPU holds 60 fps at 580 MHz (gear 12) and drops to 50 fps at gear 13's 439 MHz.

## Memory daemon (phone-memd)

`phone-steam` starts under `hypr exec`, so Steam lands in `app-steam-bigpicture-<pid>.scope` under `app.slice`, and
its games, gamescope and web helpers run in the same scope (Steam is their parent), one cgroup. Steam holds no
inhibitor of its own (since 2026-10-17): off screen it is frozen like any app and costs nothing; a game in front
is the foreground app, never frozen or killed while shown; `bin/phone-steam-touch` holds a logind "idle"
inhibitor only while a game (or Big Picture with a pad) is in front, so the screen does not time out mid-game.
`INHIBIT_IGNORED_UNITS` in `shell/memd_policy.py` keeps a Steam inhibitor from exempting it off screen. To let a
download run with Steam in the background: Settings > Memory > Allow in background (`POST /api/memory/settings
{"allowApp":{"class":"steam","on":true}}`), off again afterwards. Stop Waydroid before a game
(`phone-waydroid stop`): its 1 to 1.5 GB is not reclaimed otherwise.

## Controllers

A Bluetooth pad is the way to play here: Big Picture, Half-Life and Proton games all take it.

Pairing, no terminal: put the pad in pairing mode (Settings > Bluetooth lists how for each kind under "Pairing a
controller"), then Settings > Bluetooth > Other devices > Scan (12 s, the list updates every 2 s while it scans),
and tap Pair on the pad. That trusts, pairs and connects it (`shell/system.mjs` `btConnect`: `bluetoothctl trust`,
`pair`, `connect`; trusted first, so a DualSense or DualShock 4 that connects back the moment it is paired is let in
without an authorization prompt). Trusted pads reconnect by themselves when switched on, after sleep and after a
reboot (press the pad's Home button; Bluetooth can wake the phone, `84-phone-bt-wake.rules`). My devices has
Connect, Disconnect and Forget. If a pad that was paired before refuses to pair again: Forget, then pair again.
No Bluetooth agent runs here, so BlueZ keeps the adapter not pairable (not bondable); Pair turns Pairable on for the
pairing only and off again after. Without it a Bluetooth LE pad (Xbox, GameSir in Xbox mode) gets no keys and cannot
reconnect, or is refused when it asks to bond (kernel `net/bluetooth/smp.c`); classic pads (PlayStation, Nintendo)
pair either way. A pad paired before 2026-11-03 that does not reconnect: Forget it and pair again.

Settings > Bluetooth > Controllers (shown while a pad is connected) lists each pad with its kind (the button
glyphs Steam uses), Bluetooth or USB, its battery (the kernel's for PlayStation, Nintendo and Xbox One S pads,
BlueZ's GATT battery for Xbox BLE pads) and a Rumble button (400 ms at 75%). Under it: `GET /api/bluetooth`
(one D-Bus call: name, kind, paired, trusted, connected, battery, RSSI), `GET /api/bluetooth/controllers`,
`POST /api/bluetooth/rumble {id}`, `POST /api/bluetooth/disconnect {mac}`, `POST /api/bluetooth/scan {secs}`
(docs/API.md). From a shell: `~/phone/bin/phone-pad list` (event node, kind, bus, battery, rumble, name),
`phone-pad json`, `phone-pad rumble [eventN|MAC] [MS] [STRENGTH]`.

Home button: each pad's event node starts the user unit `phone-pad-home@eventN` (udev
`89-phone-pad-home.rules`); the pad's Home (Xbox, PS, Guide) button opens Big Picture from any app, wakes a dark
screen first, and does nothing with Steam or a game in front (Steam takes the button) or behind the lock screen (the
API refuses to open apps there). It blocks on the pad's events, with no timers, and ends when the pad goes.

| Pad | Shows up as | Kernel driver | Notes |
|---|---|---|---|
| Xbox Wireless (Series, One S/X with BLE firmware) | "Xbox Wireless Controller", 045e, Bluetooth LE through `uhid` | `hid-microsoft` | battery from BlueZ (GATT), rumble through the driver |
| DualSense, DualSense Edge, DualShock 4 | "DualSense Wireless Controller" / "Wireless Controller", 054c | `hid-playstation` (`hid-sony` for older DS4 firmware) | battery and rumble from the kernel; Steam reads gyro and touchpad through hidraw |
| Switch Pro, Joy-Con L/R | "Pro Controller", "Joy-Con (L)/(R)", 057e | `hid-nintendo` | A/B and X/Y as on a Switch; rumble (`NINTENDO_FF`); Steam combines two Joy-Cons itself |
| GameSir in Xbox (PC) mode | "Xbox Wireless Controller" or its own name, 045e or 3537 | `hid-microsoft` or `hid-generic` | pick this mode for Steam glyphs; the mode combo differs per model (see its manual) |
| GameSir in Switch mode | "Pro Controller", 057e | `hid-nintendo` | Nintendo layout |
| any pad over USB-C or a 2.4 GHz dongle (XInput) | "Xbox 360 Controller" etc. | `xpad` | USB host mode is built but untested with a device |

Kernel: `xpad` (FF, LEDs), `hid-microsoft`, `hid-playstation` (FF), `hid-sony` (FF), `hid-nintendo` (FF),
`hid-steam`, `uhid`, `hidraw`, `joydev`, `uinput`, `ff-memless`, `HID_BATTERY_STRENGTH`; #172 adds rumble for cheap
generic pads (DragonRise, GreenAsia, Logitech, BETOP, Stadia, SmartJoy). BlueZ 5.87 at its defaults.

Access: Steam Input reads pads through hidraw (gyro, touchpad, glyphs, rumble). `steam-devices`
(`60-steam-input.rules`) covers Valve's list; `72-phone-gamepads.rules` gives the session user the hidraw nodes of
Sony, Nintendo, Xbox pads (Microsoft product ids 02xx and 0Bxx only), Valve, GameSir and 8BitDo pads over Bluetooth
and USB (numbered before `73-seat-late.rules`, which turns the uaccess tag into an ACL). Event nodes of joysticks get
uaccess from systemd.

Touch while a pad is connected: `bin/phone-steam-touch` leaves the touchscreen alone (no mouse clicks from a palm,
the shell's gestures stay touch) and goes back to touch-as-mouse when the pad disconnects; it notices a pad coming
or going at once (inotify on /dev/input). `PHONE_STEAM_TOUCH_PAD=mouse` in Steam's environment keeps the mouse with
a pad too. A pad is a joystick with gamepad or joystick buttons: the virtual accelerometer ("Ovaltine
Accelerometer") also has a `js` node, and until 2026-11-03 it counted as a pad, so touch never became a mouse in a
game. `87-phone-steam-mouse.rules` locks the js nodes of the accelerometer and of the bridge's own mouse, so no
game takes either for the first joystick.

Check a connected pad: `~/phone/bin/phone-pad list`, `evtest` (installed), `fftest /dev/input/eventN` (rumble),
`upower -d | grep -A8 -i gamepad` (battery). Steam: Settings > Controller shows the pad and its type.

## Test on the phone, in order

1. `sudo ~/phone/bin/phone-steam-setup status`; `vulkaninfo --summary | grep -E 'deviceName|driverName'`
   (Turnip, Adreno 730); `vkcube` for a minute with `dmesg -w` open (no GPU hang).
2. `sudo ~/phone/bin/phone-steam-setup all`; start Steam; reach the login screen and sign in (Steam Guard code
   from your phone app).
3. Open the Steam tile again while Steam runs: it switches to Big Picture, no second client.
4. Install a small game (Portal), run it with a Bluetooth pad, watch `python3 ~/phone/shell/memd.py ctl status`
   (Steam is exempt) and `journalctl --user -u phone-memd -f`.
5. Leave to the home screen for 30 s with a game running: it must not freeze (inhibitor and allow list).
6. Remote Play from a PC on the same Wi-Fi, to see the best case for this phone.

## Risks

- Native Arm64 Steam is a beta with no support from Valve on this class of device; the package recipe was only
  tested on an NVIDIA aarch64 machine (reached login, nothing more).
- GPU hangs under load (the preemption workaround), thermal throttling after minutes of play.
- 8 GB RAM; the Steam client is heavy and the first-start login can wait forever on the network block (the
  omarchy `omarchy-launch-steam` patch exists for an Asahi case, see `pkgbuilds/omarchy-steam-fex` in the repo above).
- Plan B takes an hour to build and only exists as a hand-built install.
