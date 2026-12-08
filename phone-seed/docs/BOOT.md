# Boot, splash and shutdown screen

Read this before touching the initramfs, the kernel cmdline, greetd or the boot splash. The goal: from
power-on to the home screen the panel shows the bootloader logo, one splash image, then the shell. No
console text, no black flash, no login prompt.

## What the screen shows, in order

Times are on the kernel clock (journal monotonic) from the boot of 2026-10-15 with the old cmdline.
Kernel #65 (2026-10-16) removed a bring-up patch that busy-waited 7 x 3 s in `start_kernel()`
(`0001-init-ovaltine-progress-marks`, now in `kernel/patches-rejected/`), which made the kernel
take about 24 s before `/init`. Times below are from that boot (kernel timestamps, real). For wall
clock times from power-on use `port/tools/time-boot` on the Mac. `port/tools/boot-stages` prints
this table for the running boot (use it soon after boot, the dmesg ring wraps; the journal keeps
the kernel log with `_SOURCE_MONOTONIC_TIMESTAMP`).

| Time (s) | Stage | Panel |
|---|---|---|
| 0 | ABL (Qualcomm bootloader, unlocked) has loaded boot.img and vendor_boot.img from slot B | ABL logo and the unlocked-bootloader warning (not ours to change, see below) |
| 0.09 | simpledrm adopts the buffer ABL scanned out (`b8000000`, DT `simple-framebuffer`) | the ABL image stays (no fbcon on VT 1, `fbcon=vc:2-6`, `logo.nologo`) |
| 1.73 | msm DRM and the DSI panel probe; fb0 becomes `msmdrmfb` | a short black gap is possible here |
| 3.11 | `/init` starts (initramfs) and draws the boot screen; USB gadget right after | boot screen, bar moving (`splash --anim`) |
| 3.74 | userdata (btrfs) mounted, boot attempt counter, `switch_root` | boot screen (bar pauses under a second) |
| 4.42 | systemd starts; `ovaltine-splash-anim.service` carries the bar on | boot screen, bar moving |
| about 5.5 | greetd runs `start-hyprland` as the phone user; `hyprland.start` runs `ovaltine-splash-wl` first | the same boot screen as a Wayland layer, bar moving |
| about 9 (14 on 2026-11-18) | the session lock is held (`phone-locker-ready`); `ovaltine-splash-wl` leaves | lock screen |

`systemd-analyze` reports about 4 s kernel and 36 s userspace, but the long units are not on the way
to the home screen: `phone-boot-ok` sleeps 20 s on purpose, `iio-sensor-proxy` waits in `ExecStartPre=` for the
SLPI sensors (`phone-ssc-wait`, up to 60 s: the sensors registered after 31 s on #117, so the old fixed 20 s sleep
was too short and left only the accelerometer), and NetworkManager-wait-online (about 11 s) only delays
graphical.target, which the shell does not wait for.

## The splash

One boot screen from the first moment `/init` runs until the lock screen: the Weirdfish mark (the owner's fish,
its black background cut away), the name "Weirdfish" under it, a thin progress bar, and the Arch Linux ARM logo
and name at the bottom (from the Arch `filesystem` package). Nothing is shown between the ABL logo and
`/init` except black (about 1.5 s at the msm handover, see "Limits").

## Name

"Weirdfish" is the name of this build: shell, launcher and boot screen (the owner named it on 2026-11-18;
the device codename stays ovaltine in file and unit names). The mark is `initramfs/splash/assets/weirdfish.png`
(the owner's art, black background cut away; `weirdfish.webp` and `weirdfish-512.png` are small copies). It is set once, `NAME` in `port/initramfs/make-splash`; changing it means
rerunning that script, the initramfs build and `tools/push-overlay usr/local/share/ovaltine`.

## The progress bar

Three programs draw the same bar in turn, all from `port/initramfs/src/splashbar.h`. The phase is
`CLOCK_MONOTONIC`, so each one picks up where the last stopped. The geometry is in the image's PAM header
(`# bar X Y W H`, written by make-splash).

| Stage | Program | Stops when |
|---|---|---|
| initramfs | `/bin/splash --anim 30` (forks, /init goes on) | `kill -TERM -1` before `switch_root`, text_mode (`killall splash`) |
| systemd | `ovaltine-splash-anim.service` runs `/usr/local/bin/ovaltine-splash --anim 40` | a Wayland socket appears, the VT leaves KD_GRAPHICS, 40 s |
| Hyprland | `/usr/local/bin/ovaltine-splash-wl` from `hyprland.start` (before session-start) | `phone-locker-ready`, 6 s without a passcode, 40 s, SIGTERM |
| first boot of a firmware-free image | `ovaltine-firmware.service` stops the 40 s sysinit animator (`systemctl kill ovaltine-splash-anim.service`, so one process draws the bar), then runs `ovaltine-splash --anim 600 firstboot.pam` before the copy | the unit ends (its animator is in the unit's cgroup); on success the phone reboots, on failure `ExecStopPost` draws `boot.pam` again before the session starts |

When the GPU's firmware is missing, greetd's `ExecCondition` (`greetd.service.d/10-gpu-firmware.conf`)
runs `/usr/local/sbin/ovaltine-gpu-check`, which stops the bar animators, draws `gpufw-missing.pam` ("The screen
can't start", the next step and the log command; no bar) and exits 1, so systemd skips greetd instead of letting
Hyprland abort in initEGL and start again for ever. It checks `qcom/a730_sqe.fw`, `qcom/gmu_gen70000.bin` and the
zap shader `qcom/sm8475/oneplus/ovaltine/a730_zap.{mdt,b00,b01,b02}` where the kernel looks (`updates/<release>`, `updates`, `<release>`, the folder itself, and the old unprefixed
microcode and GMU names); a `.zst` or `.xz` copy counts only when `/proc/config.gz` says the kernel loads it. It
exits 0 when they are there or when it can't decide, and the drop-in runs it as
`sh -c '...; [ $$? -ne 1 ]'`, so only its own "missing" (exit 1) skips greetd: a script that can't run starts the
session. `initramfs/make-splash gpufw` makes the screen. Test: `tools/test-gpu-check.sh`.
Not yet seen on a phone.

`firstboot.pam` is `boot.pam` with three lines under the bar: "Setting up this phone", "Copying firmware
from the phone's own storage.", "It takes a few minutes, then restarts once." `initramfs/make-splash firstboot`
makes it from the shipped `boot.pam`, so nothing above the bar changes when it replaces the plain screen. The words
are `FIRSTBOOT` in make-splash. Not seen on a phone yet: the first release image built with it is the test.

`ovaltine-splash-wl` is a full-screen layer-shell surface (overlay, namespace `ovaltine-splash`) with an
empty input region and no keyboard, so it never takes a touch; the lock surfaces cover it once the lock is
held. It keeps two shm buffers and damages only the bar each frame. Both rootfs
programs are built on the phone: `port/initramfs/src/build-splash-rootfs` (run on the Mac).

Pacing (2026-11-25). The bar used to stutter: the fbdev loop slept a fixed 33 ms after each draw and
write, so the period drifted with their cost, and `ovaltine-splash-wl` drew only when a frame callback had come
and 30 ms had passed, so its commits fell between refreshes and the frame times jumped between two values.
Now:

- `splash` (initramfs and systemd stages) draws 60 frames a second on absolute deadlines
  (`clock_nanosleep(TIMER_ABSTIME)` on `CLOCK_MONOTONIC`) and shows the bar at each deadline's time, so the
  segment moves the same distance every frame. A deadline that already passed is skipped, not drawn late. The
  stop checks (tty mode, Wayland socket) run every 0.25 s instead of in the frame path.
- `ovaltine-splash-wl` draws one frame per Wayland frame callback, at the panel's refresh rate, phase from the
  clock. The leave checks run ten times a second.

Measured on 2026-11-25:

| Stage | Old | New | How |
|---|---|---|---|
| fbdev `splash`, idle | 24.9 fps, frame gap 38.5 ms median, sd 17.5 ms, max 243 ms | 59.9 fps, 16.2 ms median, sd 3.4 ms, max 25 ms | the real old and new binaries on a fake framebuffer (LD_PRELOAD shim timestamps each `pwrite`), 6 s each, Docker on the Mac (`fbdev-timing.txt`) |
| fbdev `splash`, 6 busy loops | 30.0 fps, sd 0.6 ms | 60.0 fps, sd 0.9 ms, max 24 ms | same |
| `ovaltine-splash-wl`, ideal 120 Hz compositor | 30 fps, about 10 px jumps at peak bar speed | 120 fps, about 2.6 px per frame | a model of both loops (`wl-model.py`); the emulator cannot show it |
| `ovaltine-splash-wl` in the emulator | 23.8 fps, gaps 28 to 193 ms | 14 to 24 fps, set by the emulator's software-rendered Hyprland | WAYLAND_DEBUG commit timestamps (`splash-*.log`); the compositor's own frame rate is the limit there in both, so this row says only that the new loop runs and keeps up |

Not yet watched on the panel. Expect a 60 fps bar from `/init` to Hyprland and a 120 fps (60 on a still panel) bar
from Hyprland to the lock screen. The short pause at `switch_root` (the table at the top) and the hand-offs between
the three programs are unchanged.

## Cursor

The phone has no mouse, but Hyprland draws a pointer at the screen centre from its first frame. `cursor.hide_on_touch`
only hides it after a touch, so the arrow sat on the boot screen, the lock screen and home until the first tap. Now:

- `hypr/hyprland.lua` sets `cursor.invisible = true`, so no pointer is drawn from Hyprland's first frame.
- `bin/cursor-mouse` (started by `bin/session-start` at every compositor start, log `journalctl --user -t
  cursor-mouse`) sets `invisible = false` with `hyprctl eval` while a pointer device is plugged in, and back to
  true when it goes. A pointer is an input device with relative X and Y (mouse, trackball) or
  `INPUT_PROP_POINTER` without `INPUT_PROP_DIRECT` (touchpad, drawing tablet), read from `/sys/class/input`. The
  touchscreen, agentd's uinput touchscreen, the buttons and the emulator's absolute tablet are not pointers. It
  rechecks on input hotplug (`udevadm monitor`) and after a config reload (socket2 `configreloaded`, since the
  reload puts `invisible = true` back), and exits with the compositor. `cursor-mouse --check` lists what it counts.
- With a mouse plugged in, `hide_on_touch` still hides the arrow at a touch; moving the mouse brings it back.

Tried first: `cursor.inactive_timeout`. Hyprland starts its idle timer at its own start, so the arrow still showed
for the first seconds (1 of 45 emulator frames), and a mouse user's pointer would vanish when still. Hyprland 0.56's
Lua config has no event for a new pointer device, hence the watcher.

Checked in the emulator (screenshots every 1.5 s with no input, `cursor-check.txt` finds the arrow
at the centre): stock 40 of 45 frames show it (every frame from Hyprland's start); with this change 0 of 35. The
fbdev stages draw no cursor, and `vt.global_cursor_default=0` hides the text cursor on the VTs.

How it works:

- `port/initramfs/src/splash.c` is a tiny static C program. It reads a PAM image, centers it on a
  background (the image's pixel (0,0) fills the rest of the screen), writes it to `/dev/fb0` with
  `write(2)` and puts the console VT into `KD_GRAPHICS` so fbcon never draws over it. Exit code is
  nonzero on any problem and nothing is drawn.
- It uses fbdev and not KMS dumb buffers on purpose. A DRM client that exits makes the kernel restore the
  fbdev buffer, which would wipe a KMS-drawn image. With fbdev the image is also what comes back whenever
  the compositor lets go of the panel (crash, shutdown). `write(2)` is used because it queues the damage
  flush the command-mode DSI panel needs; a plain mmap store may never reach the screen (UNVERIFIED).
- `/init` calls `/bin/splash --anim 30 /etc/splash/boot.pam` right after mounting `/dev`. If the program or image is
  missing or fails, boot continues as before. `ovaltine.nosplash` on the cmdline skips it.
- Text is not lost. Kernel messages go to `console=ttyGS0` (USB serial) and `console=tty3` (a VT nobody
  looks at). `fbcon=vc:2-6` binds the framebuffer console to VT 2 to 6 only, so VT 1 (greetd, Hyprland)
  stays blank under the splash. To read the log on the panel: `chvt 3` or `ovaltine-splash --vt 3`.
- Error paths in `/init` (Volume Down rescue, root not found, no systemd) call `text_mode`, which turns
  KD_TEXT back on and switches to VT 3, so the failure text is visible.
- Hand-off: Hyprland takes DRM master through logind and does its first modeset with its own buffer. Its
  background is the splash color (0x0b0b10, `misc.background_color` in `hypr/hyprland.lua`), so the mark
  would disappear into flat dark; `ovaltine-splash-wl` puts the same screen back as a layer on Hyprland's
  first frames and holds it until the lock screen (see "The progress bar").
- Shutdown and reboot: `ovaltine-splash-shutdown.service` (ExecStop) waits until Hyprland has exited, then
  paints `off.pam` (same mark, dimmer) with `/usr/local/bin/ovaltine-splash`. Failure is ignored.

Why not plymouth: not installed, pulls a lot of libraries, and its DRM renderer wants the DRM master that
Hyprland needs a few seconds later, so it needs its own quit-and-hand-off dance and a second graphics stack
in the initramfs. The fbdev program is 150 lines and has no dependencies.

## Change the image

1. The current screens come from `python3 -I port/initramfs/make-splash` with no arguments (it writes both
   PAM copies, `off.pam` and the PNG previews). For another picture: a PNG up to 1080x2412, corners (pixel 0,0)
   the background color; `0x0b0b10` matches the shell. A hand-made PNG has no bar line, so no bar is drawn.
2. Convert: `python3 -I port/initramfs/make-splash IN.png port/initramfs/overlay/etc/splash/boot.pam`
   and for the shutdown screen `... OUT.pam port/rootfs/overlay/usr/local/share/ovaltine/off.pam`.
   With no arguments it regenerates the placeholders (PNG copies in `port/initramfs/splash/`).
3. Boot image: needs an initramfs build (main: `port/build.sh`, then `port/tools/deploy`). Rootfs copies
   (Wayland stage, systemd stage, shutdown): `port/tools/push-overlay usr/local/share/ovaltine/boot.pam
   usr/local/share/ovaltine/off.pam` (under the phone lock).

Full-screen images are about 10 MB raw but gzip small if they are smooth; noisy photos make the initramfs
big and slower to unpack, so prefer a mark on a flat background.

## Kernel cmdline

Exact proposal for `port/kernel/cmdline` (one item per line there):

    console=ttyGS0,115200
    console=tty3
    bootconfig
    rdinit=/init
    quiet
    logo.nologo
    fbcon=vc:2-6
    vt.global_cursor_default=0
    (the rest unchanged, with loglevel=7 removed)

| Item | Effect |
|---|---|
| `console=tty3` instead of `console=tty0` | The last `console=` becomes `/dev/console`. tty3 is never shown and never blocks (ttyGS0 would block systemd when the host is not reading). Kernel text still reaches ttyGS0. |
| `quiet` replacing `loglevel=7` | Console level 4: warnings and errors still reach the USB serial; the full log stays in dmesg and pstore. Put `loglevel=7` back (or drop `quiet`) while debugging a crash. |
| `logo.nologo` | No Tux at the top left when fbcon binds. |
| `fbcon=vc:2-6` | fbcon draws only on VT 2 to 6. VT 1 stays untouched, so the ABL logo stays up until msm takes over and the splash is never cleared by a console. |
| `vt.global_cursor_default=0` | No blinking text cursor on any VT. |

If the session dies, greetd falls back to agreety on VT 1, which is blank (dummy console). The panel then
keeps the splash; use SSH or USB serial, or `ovaltine-splash --vt 3`. If you prefer a visible login
fallback, drop `fbcon=vc:2-6`: the splash then survives only until fbcon binds (about 9 s) and the old
console flash returns.

### Bring-up flags and the unused-clock list

Status on kernel #127 (2026-10-18). The file with the comments is `port/kernel/cmdline`.

* `pd_ignore_unused`, `clk_ignore_unused` and the `clk_keep_unused=` list (patch 0058, gone in #150)
  are all gone. Since #149 the drivers mark what must survive the unused-clock sweep: patch 0127 (the two GMU clocks
  in gpucc), 0125/0126 (the eUSB2 PHY owns `gcc_eusb3_0_clkref_en`); the DSI clocks are swept (E2). History,
  the list as it stood on #127: kernel 7.3 keeps boot-on power domains until
  their provider syncs, so the first flag did nothing; `clk_keep_unused=` named the few clocks the
  unused-clock sweep had to leave on: `disp_cc_mdss_pclk0_clk`, `disp_cc_mdss_byte0_clk`, `disp_cc_mdss_byte0_intf_clk`,
  `disp_cc_mdss_esc0_clk` (the DSI clocks the splash handover uses), `gpu_cc_gx_gfx3d_clk`, `gpu_cc_pll0` (the GMU),
  `gcc_eusb3_0_clkref_en` and `gcc_usb3_prim_phy_{aux,com_aux,pipe}_clk` (USB, the ssh and flashing lifeline). Dropping
  the two GPU clocks made the GMU time out on HFI PREPARE_SLUMBER right after boot; reverted in #119.
  `qupv3_wrap0` core and s0/s5/s7 are off since #119 with sensors, touch, NFC, Wi-Fi and audio fine. The list
  was then emptied one boot at a time (`kernel/drafts/hygiene/BOOTLIST-144.md`): U2 USB3 PHY clocks #129, E2 display
  clocks #147, U1 #148, G1 #149; E3a/E3b skipped.
* A boot that dies after a clock change: add `clk_ignore_unused` back to the cmdline first (a mainline flag,
  no patch needed), then find the clock with `clk_summary` (docs/POWER.md, "Kernel flags"). The interconnect boot votes are released by the kernel itself (no flag, no
  userspace script; `phone-ddr-release` is removed from the phone). Do not add `fw_devlink.sync_state=timeout`: it
  releases the gcc and gpucc providers the GMU still needs.
* `msm.enable_preemption=1` and `msm.a7xx_preempt_timeout_ms=2000` select GPU ring preemption (on since #120; the
  soak showed no watchdog or GMU lines, docs/GPU.md).
* `pcie_aspm.policy=powersave`: ASPM L1 on the Wi-Fi link, no L1 substates. L1.1 and L1.2 killed Wi-Fi on #112 (root
  port "Link Down", reset -25, ath11k gone); still open. Kill switch without a reboot:
  `echo performance > /sys/module/pcie_aspm/parameters/policy`.
* `cma=256M`: the default CMA area for the camera's software ISP frame buffers (docs/MEMORY.md).
* `audit=0` (audit records flooded dmesg and the journal), `panic=10`, `softlockup_panic=1`, `hung_task_panic=1`
  (a wedged kernel reboots by itself after 10 s instead of hanging), `deferred_probe_timeout=30`.
* Debugfs trap: never read `/sys/kernel/debug/regmap/3d90000.clock-controller/registers` (gpucc). On 2026-10-18
  15:41 a grep of it reset the phone at once with no panic and no log; `clk_summary` is safe.

## Limits and options

- ABL logo and the unlocked warning are drawn by the bootloader from the `logo` partition (Android side).
  Replacing the logo means writing that partition, which also touches slot A's fallback and can brick the
  boot path if the image format is wrong. We do not touch it. The warning text comes from ABL itself and is
  not removable without patching ABL (re-locking the bootloader would remove it but also blocks our images).
- Between the ABL logo and `/init` the msm DRM takeover (10.8 s) re-initialises the panel and shows black for
  about 1.5 s (UNVERIFIED, not yet watched on the panel). Closing that gap needs the logo drawn by the
  kernel (`CONFIG_LOGO` with a custom `logo_linux_clut224.ppm`, 224 colors, top left) or `/init` running
  sooner; both are kernel-side.
- Smooth first frame: the shell window paints about 3 s after Hyprland starts; until then only the
  `0x0b0b10` background shows.

## Boot time

Cuts that are safe (none are applied; they need the owner or main):

- `NetworkManager-wait-online.service` (5.8 s) only delays `graphical.target`, not greetd or
  the shell. Disable it if the 20 s `graphical.target` time matters.
- `systemd-networkd-wait-online.service` (0.5 s): same story.
- `/init` waits 1 s after SIGTERM before `switch_root`; it now tries `sleep 0.3` first (falls back to 1 s).
- `systemd-boot-update`, `systemd-boot-clear-sysfail`, `systemd-tpm2-clear`, `systemd-homed` plus
  `systemd-homed-activate`: nothing on this phone uses them; a few ms and some RAM. homed is touched by PAM,
  so test with a console open.
- `phone-boot-ok` (`sleep 20`) and `iio-sensor-proxy` (`phone-ssc-wait`) are off the shell's path; leave them.
- The kernel before `/init` is now about 3 s. The next candidates: the touchscreen probe (about 1 s, possibly
  its reset delay; `driver_async_probe=` could hide it) and the PCIe probe retries (about 0.4 s).

## Test and roll back

Check on the panel after a flash: ABL logo, black for a moment, the ring mark (no text, no cursor), flat
dark, then the home screen. `reboot`: dimmed ring, then the ABL logo again. Logs: `ovaltine-splash` has no
log; look at `journalctl -b | grep -i ovaltine`.

Roll back: boot slot A (stable); or flash the previous `boot.img`/`vendor_boot.img`; or put the old cmdline
back. To keep the old text console with the new images, add `ovaltine.nosplash` and remove `fbcon=vc:2-6`.
Remove the shutdown screen with `systemctl disable --now ovaltine-splash-shutdown`.
