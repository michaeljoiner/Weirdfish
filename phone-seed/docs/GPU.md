# GPU: Adreno 730, what is tuned and how to measure it

State on 2026-10-18 20:05: kernel #133 on the phone (GPU ring preemption on, GMU bandwidth word mode 1, IFPC behind
`msm.a730_ifpc` and off by default, stock's 13-level OPP table with ACD and CX votes since #131, 900 MHz cleared by a
10-minute soak on #133). Mesa 26.2.4,
Hyprland 0.56.2, WebKitGTK 2.54.1, Chromium 153, gamescope 3.16.31. Short version: a still screen costs the GPU
nothing, the clock governor is already the right one, and the levers left are the number of frames drawn (refresh
rate, frame caps) and the stock-parity work in "Kernel requests". The measurements below were taken on 2026-10-17 on
#111 (before preemption and the bandwidth default changed); they are in the maintainer's unpublished notes. Work in
progress from the gpu2 lane is in the maintainer's unpublished notes.

## The parts

| Item | Value |
|---|---|
| GPU | Adreno 730 (chip id 0x07030002 on stock), `adreno 3d00000.gpu`, GMU at `3d6a000.gmu` |
| Drivers | kernel `msm` (drm/msm, a6xx code); Mesa freedreno (OpenGL ES 3.2 / GL 4.6) and Turnip (Vulkan 1.4) |
| Clocks | devfreq `/sys/class/devfreq/3d00000.gpu`: 220, 285, 317, 350, 421, 492, 545, 599, 640, 734, 791, 818 MHz (the SM8450 table from `sm8450.dtsi`; stock runs 220 to 900 MHz, see "Kernel requests") |
| Governor | `simple_ondemand`, 50 ms polls while the GPU is powered. msm sets upthreshold 50 and downdifferential 10 (`/sys/kernel/debug/dri/1/devfreq/`): over 50% busy in a poll it jumps to `max_freq`, under 40% it scales down in proportion. On a wake after 50 ms idle msm doubles the clock for 50 ms |
| Power off | runtime PM, `autosuspend_delay_ms` 66: the GPU powers off 66 ms after its last job (GX and CX GDSC off, `/sys/kernel/debug/pm_genpd/pm_genpd_summary`). No IFPC by default: stock collapses GX between frames. IFPC is behind `msm.a730_ifpc` (default 0) since #128; with it on the CP still faults now and then (see "IFPC"), so leave it off |
| DDR | each OPP asks the top DDR level while the GPU is powered (experiment E1, `kernel/dts`) and `msm.a730_bw_mode` defaults to 1 (the GMU bandwidth word sends "no change"; patch 0055). Since #114 the kernel releases the interconnect boot votes itself, so DDR idles at 547 MHz (docs/POWER.md) |
| Caps | Battery saver: GPU max 50% (`bin/power-profile`); phone-thermald levels 1 to 3: 75, 50, 30% of the top clock (placeholder percentages; the thermal2 lane is replacing them, docs/POWER.md "Thermal") |
| Kernel cmdline | `msm.enable_preemption=1` (4 rings) and `msm.a7xx_preempt_timeout_ms=2000`, since #120. Ring preemption hung the GPU on this board before; patch 0057 adds a watchdog dump, a lost-IRQ rescue and live knobs (`msm.a7xx_preempt_*`). Soak on #120 with WebGL n=90 and 250 plus tray animations: 0 watchdog, 0 GMU lines. The benefit A/B against a preemption=0 boot (shell frame times under a heavy GPU app) is not run yet |
| Clocks kept | `gpu_cc_gx_gfx3d_clk` and `gpu_cc_pll0` carry CLK_IGNORE_UNUSED in gpucc-sm8450 (patch 0127, since #149; no cmdline list any more). The GMU starts about 1 ms before the unused-clock sweep, and sweeping them made the GMU time out on HFI PREPARE_SLUMBER right after boot. Both read off while the GPU is suspended, so the flag costs nothing idle |

## How to measure

Tools in `port/tools/perf` (copy to `/var/tmp/gpu` on the phone; run as root; anything that lights the
screen goes under `port/tools/phone-lock` with the owner idle):

* `gpustat.py SECONDS [LABEL]`: reads only. GPU powered time (runtime PM), the clock and load of every
  devfreq poll (tracepoint `devfreq:devfreq_monitor` in its own trace instance), display commits
  (`dpu:dpu_enc_kickoff`) and underruns, GPU and display IRQs, battery current every second, CPU busy,
  temperatures. `devfreq state` is what trans_stat says (it keeps counting at the last clock while the
  GPU is off); `powered residency` is the real one.
* `gpuload.html#n=N[,k=2][,s=1]`: a WebGL page with a set shader cost per pixel; `k=2` draws every second
  frame (60 fps), `s=1` draws once. Its title reports fps, p95 frame time and drops.
* `gpuab.sh STEP`: `idle`, `calib`, `load N SEC up/down...` (governor A/B), `fixed N SEC MHZ...` (pinned
  clocks), `fps N SEC` (120 vs 60 fps), `cm|ds N MHZ` (Hyprland colour management, direct scanout),
  `hz SEC` (still screen at 120 and 60 Hz), `ui up/down...` (tray springs), `ifpc N SEC` (same-boot IFPC A/B,
  needs `msm.a730_ifpc=1`). It lights the screen through
  the owner's user manager (`systemd-run --user --machine=<user>@.host`, so brightness is the owner's),
  holds an idle inhibitor, and restores every knob, the screen and the app it opened.

Power on the Mac's USB: the input is fixed (about 500 mA), so the battery current shows the load.
`current_now` is positive while the battery discharges. Compare runs A B A B inside one lock hold;
single 30 s runs spread by about 15 mA. The gauge voltage is per cell (2S pack, docs/POWER.md), so
pack power is about current x 2 x voltage (1 mA is about 8 mW).

Quick checks without tools:
```
cat /sys/bus/platform/devices/3d00000.gpu/power/runtime_status   # suspended = GPU off
cat /sys/class/devfreq/3d00000.gpu/{cur_freq,min_freq,max_freq}
grep . /sys/kernel/debug/dri/1/devfreq/*                          # upthreshold 50, downdifferential 10
grep -E "gpu-irq|msm|dsi_isr" /proc/interrupts                    # still screen: these do not move
```

## Measured (2026-10-17)

Still screen: home screen still for 20 s: 1 display commit, GPU powered 0.5% of the time, `dsi_isr` 1.
A static page in Chromium: 1 commit in 20 s, GPU powered 0.8%. Hyprland sends no frames without damage,
WebKit and Chromium stay quiet, and the GPU powers off. Nothing to fix.

Steady animation (gpuload size 90, 120 fps, A B A B, max capped at 599 MHz by thermal level 1):

| upthreshold/down | mean clock | GPU load | fps | p95 frame | drops | battery mA |
|---|---|---|---|---|---|---|
| 50/10 (msm default) | 360 MHz | 42% | 116 to 120 | 8.4 ms | 1, 7 | 197, 194 |
| 90/10 | 220 MHz | 61% | 109 to 114 | 15.6 to 16.7 ms | 12, 23 | 187, 210 |

The default does not race to the top: it settles at 317 to 350 MHz. Holding 220 MHz drops frames
and saves nothing measurable. upthreshold stays 50.

Same work at pinned clocks (gpuload size 8, 120 fps): 220 MHz 211 mA, 350 MHz 193, 492 MHz 214,
599 MHz 195, 818 MHz 219. For UI-sized work the GPU clock is inside the noise; the whole phone draws
about 4 W in this test. The clock matters for heavy work (games), the frame count matters for all.

Showing any full-screen animation at 120 Hz costs about 35% of the GPU at 220 MHz (2.9 ms a frame)
before the page does any work: Chromium's compositor plus Hyprland's composite of a 1080x2412 surface.

Hyprland options at a pinned 220 MHz: `render:cm_enabled` true or false: GPU load 34% either way (kept
on, the default). `render:direct_scanout` 1 with a fullscreen Chromium window: never engaged
(`directScanoutTo` 0), kept at 0. Landscape games cannot use it: the game buffer is not in the panel's
rotation, and mainline DPU has no 90 degree scanout rotation on this SoC.

Still home screen, 120 vs 60 Hz (Hyprland mode switch, dim panel): 60 Hz drew 15 to 27 mA less
(about 0.1 to 0.2 W) with no frames sent either way. That is the panel scanning its own RAM, and it is
the largest GPU-side saving found. Today a rate change is a modeset (0.3 s black), so it is only used by
Battery saver; the seamless switch (patch 0071) is in #128, pending verification.

## What is set, and why

* Hyprland (`hypr/hyprland.lua`): blur off and shadows off (blur re-rendered blurred layers every frame);
  `misc.vfr` is Hyprland's default (frames only on damage); colour management and direct scanout left at
  their defaults (measured above). Animations stay on (they end; a still screen draws nothing).
* WebKit (home shell, `shell/phone-shell.py`): GPU compositing with the DMA-BUF renderer, renders at the
  panel rate (`PreferPageRenderingUpdatesNear60FPS` off). A still page draws nothing.
* Chromium (`config/chromium-flags.conf`): `--enable-gpu-rasterization`, `--ignore-gpu-blocklist`, GL
  through ANGLE (the default). No video decode on the GPU: the video lane's iris work moves decode to the
  video block (docs/VIDEO.md).
* Mesa: no environment overrides. `FD_MESA_DEBUG` and `TU_DEBUG` flags are debug switches, not power
  settings; the shader cache is on by default (`~/.cache/mesa_shader_cache`). Steam sets
  `MESA_SHADER_CACHE_MAX_SIZE=4G` for games (`bin/phone-steam`).
* Games (`bin/phone-steam-run`): gamescope renders at 1608x720, FSR to 2412x1080, capped at 60 fps,
  10 fps when unfocused. The cap is the biggest lever a game has.
* Governor: msm's defaults (50/10, no idle clamp). `idle_clamp` (drop to the lowest clock between frames)
  was not adopted: each clock change is a synchronous HFI round trip to the GMU, two per frame at 120 Hz,
  on a GMU that has stalled on HFI traffic before (`kernel/drafts/gpu-power/ANALYSIS.md`), for a saving
  the pinned-clock test says is below the noise.

## Kernel requests and what is built (drafts in `port/kernel/drafts/gpu2/` and `gpu/`)

Built into #127: preemption on (0057), `a730_bw_mode` 1 (0055). Everything below is not flashed unless it says so.

* IFPC, see "IFPC" below. In #128 and later: `0068` (A730 IFPC behind `msm.a730_ifpc`, default 0, read at each GMU
  boot, writable at runtime), `0069` (`ifpc_count` in debugfs), `0070` (`msm.a730_cp_quirks`).
* Batch A, in the kernel since #131 (patches 0090 to 0094 and the DT drafts): the stock OPP table and ACD
  (`gpu2/0003`, `0004`), the CX corner per level (`0005` to `0007`), the 730v3 chip id (`0008`, `0009`), the TZ GPU
  register init (`0010` = 0093, dropped again in #133, see below), the IFPC wake wait (`0014` = 0094) and the thermal cap
  state for 13 levels (`0015`). After the #131 boot: 13 frequencies 220 to 900 MHz, compatible 730.2, xo map at
  state 7, no ACD, CX or HFI error lines.
  * OPP table: the 13 levels stock runs (220 to 900 MHz) in place of SM8450's 12 levels to 818 MHz, with stock's
    per-level ACD values. From SVS up it gives 4 to 11% more clock at the same voltage corner, the 220 MHz floor drops
    one corner, and the two points where mainline runs above stock's frequency for a corner (350 and 421 MHz) go
    away. The RPMh gfx corner list on this phone (cmd-db `gfx.lvl`) is exactly stock's 13 corners, so every level maps
    to its own corner. `optional-0004a` caps the table at 815 MHz without ACD (the fallback together with
    `msm.disable_acd=1`; mainline's ACD commit says some chips need ACD for the higher clocks). Soak on #133
    (`tools/perf/gpusoak.sh`): 10 minutes of WebGL at shader size 3000, 3.5 minutes at 815 MHz then 6.5 at 900,
    mean clock 838 MHz at 92% load, 0 GMU, HFI, OOB, ACD or GPU fault lines, GPU zones at most 77 C. The cap is off.
    Note: `bin/power-profile thermal` (thermald) writes the top OPP to `max_freq` at 100%, so a runtime cap set by
    hand only lasts until thermald changes gear.
  * CX corner: mainline votes no CX corner for A7xx GX levels; stock raises CX from 580 MHz up. The GMU takes it as an
    index into cmd-db `cx.lvl`, which has no NOM_L1, so the 815 MHz level's CX rounds up to TURBO, as kgsl does.
  * Chip id: 0x07030002 is what stock reports for SM8475 (the GMU then sees 0x07030200, as on stock). Mesa 26.2.4 on
    the phone already knows the id. `vulkaninfo` names it "Turnip Adreno (TM) 725": Mesa's entry for 0x07030002 is
    "Adreno730v3 or Adreno725v1", the A730 settings plus the blob's compute dispatch at the start of each command
    buffer (`cmdbuf_start_a725_quirk`). That is the right entry for this chip, only the name is shared.
  * TZ GPU register init (0093): it logs "SCM GPU register init failed: -5" once and changes nothing. kgsl makes
    this call only on kernels 6.1 and newer (a stub before), so stock (5.10) never made it, and the TZ on this phone
    does not implement it. Before 6.1, TZ programs the BCL broadcast register when the zap shader loads, which
    mainline does too. 0093 is out of #133.
  * Thermal: with 13 levels the T7 maps' GPU cap state 7 is 515 MHz again, stock's number (`0015`).
* Batch B, ready for one boot (checked on the #132 tree): the GMU votes DDR per level as stock does (`0012`, the
  A740's BCM list for the A730; `0013`, stock's per-level `opp-peak-kBps`, 1762742 kBps at 220 to 324 MHz up to
  13086961 kBps from 815 MHz). Runtime precheck on #132: `msm.a730_bw_mode=2` (the GMU votes its bus level 1 on every
  frequency step while the AP still votes the top level, `tools/perf/bwround.sh`): 359 steps, 0 HFI, OOB or GMU
  DIAG lines.
* `0014`: the preemption trigger waits (up to 2 ms) for the GMU to leave IFPC, as kgsl does; counters
  `msm.a7xx_preempt_ifpc_waits`, `_wait_max_us`, `_wait_timeouts`. Does nothing with IFPC off.
* Seamless panel refresh (60, 90 and 120 Hz by sysfs, no modeset), `0071`, with the DPU tear check height
  `0072` (`msm.tearcheck_height_frames`, 4 frames, 2 is the old value): in #128, pending verification. A still home
  screen drew 15 to 27 mA less at 60 Hz on the old modeset path; the policy is `shell/refreshgov.py`, already on the
  phone and inert until the sysfs file exists (docs/POWER.md "Refresh rate").
* `gpu/0001-drm-msm-dsi-log-raw-fifo-status-on-error.patch` (now patch 0054, in #127): diagnostics for the
  "dsi_err_worker: status=4" lines seen during a game.

## IFPC (2026-10-18)

Stock collapses GX between frames (IFPC). Mainline has the core code since the X1-85 work; the A730 lacked the quirk and
its restore list (taken from kgsl's gen7_0_0 list). Without it the GMU keeps GX up for the whole 66 ms autosuspend
and across every gap between frames. Saving: unmeasured (expected tens of mA under a 60 fps UI load, not a certainty).

* #126 (#125 plus IFPC always on, flashed 16:21): IFPC entered and left (`ifpc_count` 145 to 165 after swipes), GMU
  errors 0, but the CP faulted: "CP | opcode error | possible opcode=0x00000000", gpu fault status 00800005, 7 hangcheck
  recoveries. Rolled back to #127: 0 CP faults, 0 hangchecks, 0 GMU errors after swipes. So the GMU side of IFPC works
  on this board; the CP does not survive the collapse yet.
* Reading kgsl, the restore lists match except for entries that do not explain a fetch fault. Two real differences in
  the CP bring-up: `CP_ME_INIT` mask bit 11 (kgsl always sets it on gen7_4_0) and `CP_CHICKEN_DBG` and
  `CP_BV_CHICKEN_DBG` = 1. `msm.a730_cp_quirks` (bit 0 and bit 1, patch 0070 in #128) flips them at runtime to bisect
  the fault without a reflash.
* The fault, decoded from the #126 journal: the CP jumps to an IB2 whose address and size are the cntl, rptr and wptr
  words of a preemption record, with a ring 0 to ring 2 switch in flight. So the CP walks a preemption record as if it
  were a command buffer, around a wake from collapse during a ring switch.
* #128 (`a730_ifpc=1`, quirks 0, tray springs and WebGL): `ifpc_count` +4245, 0 errors. That was luck: the same round
  on #130 at 2.5 minutes uptime (`tools/perf/ifpcround.sh 0`, owner idle) gave `ifpc_count` +8443 with 3 opcode
  errors, 7 GPU faults, 6 hangcheck recoveries and 30 preemption watchdog lines, all in the tray-spring and video
  windows, with the same signature. The WebGL windows in that round were clean: 59.9 fps, p95 16.9 ms at 220 MHz for
  both n=90 and n=300, with 121 IFPC entries a second.
* The context switch registers are on neither restore list, so the CP is not restoring stale switch addresses. The
  remaining difference to kgsl on this path was the wait for the GMU to finish waking before a ring switch starts
  (`0014`, patch 0094 in #131). It is not the fix: quirk round 1 on #131 (19:12) faulted the same way (1 opcode
  error, 1 hangcheck, IB2 built from a record's cntl, rptr and wptr), WebGL windows clean again. Round 2 on #132
  faulted too (3 opcode errors, 5 recoveries); 0094's counters for that boot: 7 waits, the longest 3 us, no
  timeout. So the GMU was still waking at a few triggers, the wait covered it, and the fault came anyway. Neither CP
  quirk bit is the cause either. IFPC stays off. Next step: one boot with `msm.enable_preemption=0` and an IFPC round,
  to learn whether the fault needs a ring switch at all.
* If a stall shows up: `tools/perf/ifpc-hold.py` (`MSM_PARAM_SYSPROF=1`) keeps GX from collapsing while it lives; the
  real rollback is `msm.a730_ifpc=0` (effective at the next GPU power-up) or the previous kernel.
* The risk to watch: every submit after a gap now wakes GX through the OOB GPU_SET handshake that timed out on this
  board before (`kernel/drafts/gpu-power/ANALYSIS.md`). Proof needed: `ifpc_count` rising during a 60 fps load, 0 GMU
  and CP error lines (`gpustat.py` prints the GMU count; grep dmesg for "CP |" too), p95 frame time unchanged,
  battery current A B A B (`gpuab.sh ifpc N SEC`).

## Not done, and why

* BCL (battery current limit): stock has two PMIC BCL blocks (`qcom,bcl-v5` at 0x4700 on PM8350C and
  PM8350B) that raise a throttle level in hardware; zones on them cap the GPU at 815, 710 and 364 MHz and trip at
  9 and 10 A battery current. TZ wires the PMIC levels to the GPU throttle (on 5.10 stock, at zap shader load), and
  the GMU only reports. Mainline has no PMIC BCL driver; a posted hwmon series covers PM8350C but not PM8350B.
  Order: the PMIC driver first, then the thermal zones (thermal lane), then the GPU half (HFI gains the BCL
  feature). A GPU-only half would never trigger, so it is not drafted.
* CPU L3 vote while the GPU is busy (stock `L3_VOTE`): no mainline support; small.
* A shorter autosuspend than 66 ms: every GPU power-up is a GMU boot and HFI handshake; not touched.
* Shrinking the clock keep list: the clocks2 experiments (one per boot, cmdline only): E1 USB clocks, E3a
  `gpu_cc_pll0` alone, E3b `gpu_cc_gx_gfx3d_clk` alone, E2 display clocks. Not run. Never read
  `/sys/kernel/debug/regmap/3d90000.clock-controller/registers`: on 2026-10-18 15:41 a grep of it reset the phone
  at once with no log (`clk_summary` is safe). Whatever replaces the keep list must leave both GPU clocks to the
  GMU firmware (`kernel/drafts/hygiene/README-clocks2.md`).
* 900 MHz for games comes with the stock OPP table, ACD and the CX votes above; thermald's percentage caps scale with it.
