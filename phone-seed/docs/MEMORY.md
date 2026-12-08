# Memory management

The phone has 8 GB of RAM (about 7 GB usable) and compressed swap (zram). The goal is that the
app in front never stutters and the phone never freezes, however many apps were opened.
Policy: `shell/memd_policy.py` (pure functions, tests in `shell/test/`), daemon: `shell/memd.py`
(`phone-memd`), server bridge: `shell/memory.mjs`, UI: Settings > Memory and the app switcher.

## How apps are launched

`bin/hypr exec [--id NAME] CMD` (used by the server for every app) starts the app through
`bin/app-run`, which runs it in its own systemd scope `app-NAME-PID.scope` under the user
manager's `app.slice`. `systemd-run --scope` execs the program in the same process, so the PID
Hyprland tracks for its workspace rule is unchanged. The command line is saved in
`$XDG_RUNTIME_DIR/phone-apps/app-NAME-PID.cmd` so a closed app can be started again. D-Bus
activated apps already run as `dbus-*.service` units in `app.slice`. Only cgroups under
`app.slice` that own a window are ever frozen or killed. If scopes do not work (probe cached in
`$XDG_RUNTIME_DIR/phone-apps/.scope-ok`) apps simply start in the caller's cgroup, unmanaged.
Your own programs: a service you want running in the background belongs in a user unit, not in
a window; a program started with `hypr exec` is an app and is frozen when you leave it.

## phone-memd

Event driven: it reads Hyprland's event socket (focus, workspace, window open and close) and two
PSI triggers on `/proc/pressure/memory` (some 150 ms and full 60 ms stalled per 2 s window), plus
a 5 s heartbeat that is 30 s when no app runs.

- States: `foreground` (a window on a visible workspace), `background`, `frozen`.
- Freeze: no window on a visible workspace for 15 s: `cgroup.freeze = 1`, then 3 s later
  `memory.reclaim` pushes about 75% of its memory into zram (when swap is under 75% full).
- Screen off: memd watches `$XDG_RUNTIME_DIR/phone-screen` (inotify). While it says `off` no app
  counts as visible and the freeze delay is 3 s (`screen_off_freeze_s`), as iOS suspends apps at
  lock. The heartbeat is 30 s while the screen is off.
- Background CPU limits: an app off screen that keeps running (audio, allow list, inhibitor, or
  waiting for its freeze) gets `CPUWeight=25`, `cpu.uclamp.max` 40% (kernel #94+, uclamp) and the
  A510 cores `AllowedCPUs=0-3` (cpuset, delegated by `user@.service.d/10-phone-memory.conf`), like
  Android's background cgroup and cpuset. The app in front gets everything back. `ctl status` shows
  `limited` per app and `limits` (uclamp, cpuset available). Settings: `bg_cpu_weight`,
  `bg_uclamp_max`, `bg_cpus`.
- Silent audio: a playback stream only counts as audio while the output is audible. A web page with
  an idle AudioContext plays zeros forever; memd samples the default sink's monitor
  (`shell/audio_probe.py`, 0.3 s) and stops counting playback once two probes 20 s apart heard
  digital silence. Apps kept running by audio are checked again every 30 s. Capture streams
  (recording, the wake word) always count, and phone-idled does not suspend while one runs.
- Windowless apps: every `app-*.scope` under app.slice is tracked, windows or not (one app = every
  scope with the same `-<PID>.scope` suffix). An app whose last window closed is stopped
  (`cgroup.kill`, all its scopes) after 20 s (`headless_grace_s`), one that never showed a window
  after 3 min (`headless_new_s`), unless it plays audible sound or is on the allow list (inhibitors
  do not protect it: Steam holds one all the time). Before this, Steam kept running after its window
  was swiped away, and memd no longer saw it at all. `ctl status` lists them under `headless`.
- Leak guard: once the screen has been off for 10 min, memd restarts `phone-server` if its node process holds more than
  512 MB of private memory (RssAnon + VmSwap; normally 40 to 60 MB, JS heap about 13 MB), at most once an hour, with a
  journal line ("leak guard: ..."). Until 2026-10-18 it used the cgroup's memory.current and also ended the shell's web
  process past 800 MB RSS. memory.current counts the page cache of the model files that phone-server's voice and
  translate helpers read (3 GB of models; one 253 MB model read moved it from 217 to 470 MB with anon unchanged), so
  both real restarts in the journal (2026-10-17, 632 and 681 MB) were cache, not a leak. The web process is now limited
  by WebKit itself ("WebKit" below). Settings `leak_guard`, `leak_server_mb`, `leak_screen_off_s`, `leak_every_s`;
  current sizes in `ctl status` under `leak` (`serverBytes`, `webkitBytes` = private memory; the web process is only reported).
- Event streams: phone-server drops an `/api/events` client that has more than 1 MB unsent (a page that stopped
  reading); EventSource reconnects by itself. Before, a stalled client kept every event in node's memory.
- Stop: `{"cmd":"stop","target":...}` (window address, class, unit, cgroup or an `app-NAME` prefix)
  force stops an app like Android's swipe away: all its scopes are killed and no "closed" card is
  kept. The app switcher uses it (shell/background.mjs).
- Companion scopes: Chromium moves its zygotes, GPU, network and renderer processes out of the
  browser's `app-org.chromium.Chromium-<PID>.scope` into `app-chrome-<app id>-<PID>.scope`. memd
  treats every scope under `app.slice` with the same `-<PID>.scope` suffix as part of the app: frozen
  (workers first), thawed, reclaimed, killed and counted with it (`extra` in `ctl status`). Before
  this a background YouTube web app kept its renderers running with the screen off (2.7% of a core)
  and memd counted 67 MB of its 487 MB.
- Thaw: the moment one of its windows is focused or visible, or the server asks
  (`/api/windows` and `/api/switcher` thaw the 3 most recent frozen apps, a card tap thaws that
  app, `ctl thaw X`). A thawed background app gets a fresh 15 s.
- Never frozen, but closed under memory pressure like any app: Nautilus (`NO_FREEZE_CLASSES`). It is the
  file picker of every app (docs/BROWSER.md "Uploads"); frozen in the background it could not answer, and
  a file picker request waited until Nautilus was shown again (2026-10-21).
- Never frozen while a calling web app's window is open, but closed under memory pressure like any app: the app that owns a
  window of a class in `no_freeze` (default `chrome-voice.google.com__-default`, Google Voice). Every window of the app is
  checked, not only the last one used, because Voice lives in the shared browser's process tree: while the Voice window
  is open the whole browser keeps running in the background (with the background CPU limits), so an incoming call can
  ring. From thermal level 2 on it is frozen like the rest. `ctl status` shows `noFreeze`. Cost and details:
  docs/CALLS.md.
- No background CPU limits for an app with a capture stream (a call, a recording): `wants_limits` is false
  while `capture` is set (`ctl status` shows it), so a call's audio and WebRTC work runs on every core with no uclamp.
  memd rescans the streams when phone-server's call framework asks (`ctl scan` at a call's start).
- Never frozen and never killed: the foreground app; apps with a running PipeWire stream (play or
  capture, matched by `application.process.id`); terminals (foot, kgx, console and others in
  `TERMINAL_CLASSES`); classes on the allow list (Settings > Memory > Allow in background);
  apps holding a logind sleep or idle inhibitor; anything not under `app.slice` (Hyprland, the
  shell, phone-server, pipewire, portals, the agent turn scopes `phone-turn-*`).
- Low memory killer: memory is low when MemAvailable is under 10% of RAM, or PSI memory
  `full` is at least 5%, or `some` at least 20% (each as the smaller of avg10 and the stall over
  the last few seconds, so an old avg10 does not cause a second kill), or swap has under 10% free
  while MemAvailable is under 20%. Then it kills one app cgroup (`cgroup.kill`): frozen apps
  first, then the least recently used; apps under 40 MB go last. After a kill it waits 4 s, then
  looks again. The shared browser is asked to discard its hidden pages before it is killed ("Heavy
  apps" below). Every freeze, thaw, reclaim and kill is one journal line.
- Closed apps: a kill stores the app's class, title, launch command and a copy of its last
  snapshot (`thumbs/k-*.jpg`). `/api/windows` lists these as cards with `killed: true`; the
  switcher dims them with "Tap to reopen". A tap relaunches the app (saved command, else its
  .desktop Exec); swiping the card up drops it. Up to 8 are kept until reboot.
- Free up memory (Settings > Memory): kills every background app that is not exempt.
- All thresholds are in `DEFAULTS` of `memd_policy.py` and can be overridden in
  `~/.local/share/phone/memd.json` (written by `ctl set`).

Control and status (as the phone user):

    python3 ~/phone/shell/memd.py ctl status          # JSON: memory, zram, PSI, apps, closed apps
    python3 ~/phone/shell/memd.py ctl thaw <class|unit|window address>
    python3 ~/phone/shell/memd.py ctl thaw-recent 3
    python3 ~/phone/shell/memd.py ctl free
    python3 ~/phone/shell/memd.py ctl scan            # fresh audio and inhibitor flags, then status (Close all uses it)
    python3 ~/phone/shell/memd.py ctl kill-next       # closes the next victim now (testing)
    python3 ~/phone/shell/memd.py ctl check           # one low-memory round now, as a PSI trigger starts it (testing)
    python3 ~/phone/shell/memd.py ctl stop <class|unit|window address|app-NAME>   # force stop
    python3 ~/phone/shell/memd.py ctl set freeze=false kill_some_avg10=5
    journalctl --user -u phone-memd -f
    cat $XDG_RUNTIME_DIR/phone-memd.json

## Protecting the core

- OOM score: `user@.service` runs at -900 (system drop-in), so the user manager, every user
  service and the agent turn scopes inherit it; `greetd` (Hyprland and the session) -900, sshd -900,
  NetworkManager -800. Apps are raised to +300 by `app-run` and by phone-memd, so the kernel OOM
  killer takes an app first.
- `MemoryLow`: user slice and manager 768 MB, phone-shell 400 MB, phone-server 96 MB,
  phone-memd 32 MB: their pages are reclaimed last. phone-shell also has `MemoryHigh=1536M` and
  `MemoryMax=2560M` (a runaway web process is slowed, then ended, and the page reloads).
- systemd-oomd is enabled as a last resort only. `app.slice` is the one slice with
  `ManagedOOMMemoryPressure=kill` (90% for 30 s), so it can only kill an app, never the shell. It
  exists for the case that phone-memd itself cannot run; phone-memd normally acts first (a few
  percent stall, a few seconds). `ManagedOOMSwap=kill` is not set: it made oomd poll swap several
  times a second all day (288 wakeups a minute with the screen off, 77 without; docs/POWER.md), and
  phone-memd already kills on low swap.
- Hyprland's "application not responding" dialog is off (`misc.enable_anr_dialog`), so a frozen
  app is never offered for killing.

## Kernel and VM

- zram: `/etc/systemd/zram-generator.conf`, size = RAM, zstd, at most 4 GiB of real RAM.
  zstd compresses about 30% better than lz4 and a 4 KiB page decompresses in microseconds on
  the Snapdragon 8+ Gen 1. lz4 with zstd recompression needs `CONFIG_ZRAM_MEMORY_TRACKING` to
  mark idle pages and a timer; not worth the moving parts yet.
- `/etc/sysctl.d/90-phone-memory.conf`: swappiness 180, page-cluster 0, watermark_boost_factor 0,
  watermark_scale_factor 125, min_free_kbytes 32768, dirty_background_bytes 64 MiB,
  dirty_bytes 256 MiB, dirty_expire_centisecs 1500, stat_interval 5.
- `/etc/tmpfiles.d/phone-memory.conf`: MGLRU on (`lru_gen/enabled = y`) and
  `min_ttl_ms = 1000` (the kernel OOM-kills instead of thrashing).
- Kernel config: see `kernel/ovaltine.config` (MGLRU, zram zstd/lz4 and multi-comp, THP madvise).
- Transparent huge pages and malloc: glibc 2.43 on AArch64 asks for 2 MB huge pages on every malloc heap and thread
  arena (glibc NEWS 2.43; `hg` in `/proc/PID/smaps` VmFlags), so with THP in madvise mode most processes get them anyway.
  A thread arena that holds a few KB then costs a whole 2 MB: measured 2026-10-18, 4 min after boot, 206 such arenas in
  45 processes (412 MB, the home page's web process 53 of them), AnonHugePages 715 MB of 1.24 GB anonymous memory; a
  GTK 4 Python test with 8 threads used 40 MB anonymous against 19 MB with `GLIBC_TUNABLES=glibc.malloc.hugetlb=0`.
  khugepaged `max_ptes_none` is 511, which also leaves the kernel's split of underused huge pages off.
  Fix (since the 2026-10-18 19:14 boot): `GLIBC_TUNABLES=glibc.malloc.hugetlb=0` for every
  system service (`/etc/systemd/system.conf.d/90-phone-malloc.conf`), every user service (`user.conf.d/`, same name) and
  the greetd session, so Hyprland and every app it starts (`/etc/environment`, read by pam_env); and
  `max_ptes_none` 409 in `/etc/tmpfiles.d/phone-memory.conf` (khugepaged then needs a range at least a fifth used, and
  underused huge pages are split under memory pressure). 210 to 340 s after boot with no apps: AnonPages 1222 MB
  before (kernel #131), 683 to 709 MB after on three boots, AnonHugePages 780 MB to 0, arenas 238 to 0.
  phone-osk at boot: 61 MB anonymous before, 49 MB after. The browser barely moves (658 MB against 682 MB with four
  pages open): Chromium allocates through its own PartitionAlloc. Compare AnonPages, not MemAvailable: at boot
  MemAvailable moves more with GPU buffers and page cache than with this.
  Cost: malloc heaps no longer get huge pages, as with glibc 2.42. Worst case, measured with a random pointer chase over
  an 8 MB malloc heap on one A710 core (same boot, `port/tools/perf/tlbbench.c`): main heap 7.0 ns per step with huge
  pages, 10.5 ns without (+49%); malloc and free 65 against 75 ns (+16%); in a thread arena +6% and +3%. Real programs
  touch memory with far more locality than that.
  Since kernel #146 (2026-10-18) the middle way is on: 64 KB huge pages for malloc heaps, no 2 MB ones.
  `GLIBC_TUNABLES=glibc.malloc.hugetlb=1` again in the same three files (glibc madvises its heaps and arenas), and
  `/etc/tmpfiles.d/phone-memory.conf` sets `hugepages-2048kB/enabled` never and `hugepages-64kB/enabled` madvise, so
  madvised memory gets 64 KB folios, which arm64 maps with the contiguous bit (one TLB entry each). Measured: the 8 MB
  chase 9.7 to 10.1 ns per step (2 MB pages 8.4 to 8.6, none 11.8 to 13.4); a GTK 4 start with 8 threads +1 MB
  anonymous (2 MB pages: +19.5 MB); 248 s after boot AnonPages 726 MB (683 to 725 MB with hugetlb=0), 274 MB of it in
  64 KB folios, 0 fallbacks; home pager 60 to 63 fps, longest gap 18 to 19 ms, as before. GPU buffers (shmem), tmpfs
  and the page cache are not affected by these knobs.
  A program that sets its own GLIBC_TUNABLES replaces ours; setuid programs ignore it. Check:
  `cat /sys/kernel/mm/transparent_hugepage/hugepages-64kB/stats/nr_anon` (64 KB folios in use; AnonHugePages in
  /proc/meminfo counts only 2 MB pages, so it reads about 0), `tr '\0' '\n' </proc/$(pidof Hyprland)/environ | grep GLIBC`.
  Undo: hugetlb=0 in the three files and drop the two hugepages lines (back to no huge pages), or delete the three
  files and the hugepages and max_ptes_none lines (glibc's 2 MB default); reboot.
- CMA: `cma=256M` on the kernel cmdline sizes the default CMA area (the "reserved" dma-heap the camera's
  software ISP takes its frame buffers from; it was 45 MB with 2 MB free). Movable pages use CMA while the camera
  does not, so it is not lost to apps. Check: `grep -i cma /proc/meminfo`.

## WebKit

`phone-shell.py` sets WebKit's memory pressure handler before the first web process starts. The network
process: limit 350 MB (`PHONE_WEBKIT_MEMORY_MB`), conservative at 50% and strict at 80% of it, polled every
10 s, through `WebKit.NetworkSession.set_memory_pressure_settings` (6.0), falling back to the data manager or
context setter; a missing API only logs. Web processes take their settings from the WebKitWebContext that
creates them (construct only), so the home view and the overlay (which shares its process) get their own
context (`web_context_with_memory_limit`): limit 600 MB (`PHONE_WEBKIT_WEB_MEMORY_MB`), conservative 70% (420 MB,
since 2026-10-22; `PHONE_WEBKIT_WEB_CONSERVATIVE`), strict 80%, polled every 10 s, and since 2026-10-18 a kill
threshold of 1.33 (800 MB): WebKit frees what it can
first and only ends a web process still above it; the shell reloads the page. This replaced phone-memd's 800 MB
screen-off kill. Journal at shell start: "WebKit web process memory limit 600 MB (own WebContext)". With
WebKit's defaults (before 2026-10-16) the home page grew to PSS 298 MB 1 min after a start and 376 MB after
14 min. Conservative was 50% (300 MB) until 2026-10-22: the home page sits at about 300 MB, and each
poll at or above it purged the unused GPU textures of both Skia contexts, which RSS does not count, so it repeated every
10 s and the next gesture after a still screen or a wake rebuilt them in its first frames (worst frame of an unlock
39 to 45 ms against 13 to 19, docs/POWER.md "Buffers after idle"). At 70% the process keeps about 105 MB
more GPU memory (`drm-total-memory` in the DRM fdinfo, 327 against 220 MB). WebKit measures RSS (`/proc/self/statm`, WTF CurrentProcessMemoryStatus.cpp), and
about 170 MB of the home page's 390 MB RSS is mapped libraries and fonts. WebKit has no call to free memory on
demand, so after a minute with an app in front the shell sends the page a `phone-trim` event
(it drops the switcher's snapshot images). A web process that ends is reloaded.

## GPU buffers

GPU buffers (msm GEM objects) are shared memory: they count in `Shmem` in `/proc/meminfo`, not in any process's
RSS or anonymous memory, and zram can swap them like tmpfs pages. Per process: the `drm-resident-memory` line in
`/proc/PID/fdinfo/FD` of its DRM descriptor; every buffer with its size and owner: `/sys/kernel/debug/dri/1/gem`
(root; `port/tools/perf/gemsum.py` and `shmemwho.py` sum them). Measured 2026-10-18 on kernel #132, home screen only: Shmem 905 MB, nearly all of it GPU buffers. The home
page's web process held 510 to 660 MB (34 buffers of 5 MB, 16 of 4 MB, 6 of 20 MB, plus 2 of 20 MB shared with
Hyprland), Hyprland 189 MB, phone-shell's GTK renderer 137 MB, Xwayland 12 MB. The web process's buffers are more
than four times its anonymous memory (118 MB), and WebKit's limits above read RSS, so they never see them. What
those buffers are and how to cut them is open.
Found since: a fresh home page holds about 290 to 330 MB; each app-to-home round adds 80 to 200 MB (new surface and
tile set, old set kept in Skia's 256 MB per-context cache); 833 MB was seen after 3 h of use. Ending the web process
on a locked screen-off was tried on 2026-10-19 and reverted: the reloaded pages paint with the screen off and the
overlay gets its own process, 717 MB after against 572 before. A phone-shell restart gives about 294 MB. The real fix
is in WebKit.
Measured again 2026-10-31 (WebKitGTK 2.54.2, kernels #159 to #162): app round trips no
longer grow per round. Ten terminal round trips: 416 MB, +53 MB over the first two, then flat; ten in-page app round
trips (Clock, Notes, Weather, Photos, Files): 354 MB, +71 MB on the first visit of each app, then flat; six lock and
wake cycles: flat. The big step is the overlay page (it shares the home web process): the first pull of the shade adds
about 240 MB (it also warms the control center under it), the control center about 180 MB more, then 770 to 830 MB
flat whatever the number of pulls. WebKit's own critical release gives back about 120 MB of that; the rest stays until
the web process ends. Ruled out, each measured: MSAA (`WEBKIT_SKIA_MSAA_SAMPLE_COUNT=0`), the DMA-BUF atlas
(`WEBKIT_DISABLE_DMABUF_ATLAS=1`), DDL (`WEBKIT_SKIA_ENABLE_DDL=0`, worse), handing the surface back only after the
closed state was drawn, and `display: none` on the closed trays. In 2.54 each Skia GPU context caches up to 256 MB on
a phone with 4 GB or more (no setting); memory pressure purges the main and compositor threads' caches, which is the
120 MB above.

## Trade-offs

A frozen app does no work: no downloads, no chat connections, no timers. Put apps that must stay
alive on the allow list, or play audio / hold an inhibitor. Notifications from the phone's own
services are unaffected.

## Heavy apps

- The browser (Chromium with one shared profile for every tab and web app, docs/BROWSER.md) runs as one
  process tree: phone-memd freezes it as a whole when nothing of it is on screen. When memory is low and
  the browser is memd's victim, memd first thaws it and asks it (bar socket, `{"discard": true}`) to
  discard every tab and web app window that is not focused and not playing sound (`chrome.tabs.discard`
  in `config/chromium-webapp/bg.js`): their renderers end, the windows, addresses and history stay, and a
  page loads again when its window is shown. Only if memory is still low within 2 min
  (`browser_trim_s`) does memd kill the whole tree, every tab and web app at once. Tested 2026-10-18: 4 hidden tabs discarded, renderers 7 to 3, no kill; a tab shown again reloaded; a second
  low round killed the browser. Again on kernel #132 with three tabs and one web app: private memory 459 MB
  before, 331 MB after the discard (memd's cgroup figure 658 MB). Web apps with a profile of their own have no bar and are killed as before.
  The same three pages took 859 MB against 1569 MB with the old Angelfish plus one Chromium per web app.
- Waydroid runs outside `app.slice`, so phone-memd never freezes or kills it; it has its own limits and an idle
  stop after 10 minutes without an Android window (docs/ANDROID-APPS.md).
- Steam runs in an `app.slice` scope and is frozen like any app when it is off screen: memd ignores Steam's own always-on logind inhibitor (`INHIBIT_IGNORED_UNITS`, `app-steam`, since 2026-10-17 19:15); the allow list still overrides (docs/STEAM.md).
