# Power and battery

Goal: battery life at least as good as a mid-range Android phone. Almost all of a normal day is
screen off, so the order of work is: sleep properly when the screen is off, stop the screen
staying on by itself, then trim the screen-on floor, then radios, then kernel flags.

State on 2026-10-18 16:45 (kernel #127, patches 0002 to 0067): the phone suspends a few seconds after the screen
goes off (on by default since kernel #94) and the SoC reaches its deep sleep states in suspend (AOSS sleep, CX
collapse, DDR self-refresh for about 90% of a suspend). EAS is active, the screen timeout, Battery saver, Wi-Fi power
save, USB autosuspend and the 15 s writeback are in place, Hyprland blur is off, background apps are frozen
3 s after the screen goes off and the ones that keep running get background CPU limits (docs/MEMORY.md),
and a charge limit (kernel #96) is in Settings > Battery. Since #114 the kernel releases the interconnect boot
votes itself about a minute after boot (no timer, no userspace step), so DDR idles at 547 MHz instead of its
top OPP. #113 added PCIe ASPM L1 on the Wi-Fi link and a deferrable ath11k timer; with them the CPU cluster reaches
its deepest idle state (LLCC off) while awake. Measured on the battery itself (2026-10-18, gauge x2, kernel #120,
"Battery truth" below): screen off and awake 1.28 W at the quiet floor, a lit still home screen 1.80 W at 20%
backlight and 2.20 W at 100%, suspend 40 to 60 mW best estimate (not pinned down). The awake floor is still the
largest item left. Not on the phone yet, in #128 and pending verification: the seamless 60/90/120 Hz refresh switch
(0071, 0072; "Refresh rate" below) and GPU IFPC behind a default-off knob (0068 to 0070, docs/GPU.md).

Everything below is either implemented in this repo (marked DONE, with the install commands in
"Install") or a kernel draft in `kernel/drafts/power/` (marked DRAFT). Numbers are estimates from
the captured state (`scratchpad/power/state.txt`) and from how similar SoCs behave; they are
guesses until measured with the procedure at the bottom. Compare runs against each other, not
against the absolute watts: the gauge reports a per-cell voltage (`qcom,vbatt_num = 2`), so
`current_now x voltage_now` may be half the real battery power. Ratios still hold.

## Where the power goes today

* Screen on, home screen idle, on the battery: 1.80 W at backlight 20%, 1.87 W at 50%, 2.20 W at 100% (what
  auto-brightness picked in daylight). Earlier USB-side figures were 2.1 to 2.35 W.
  Kernel #152, 2026-10-19 evening, same method: 2.41 to 2.43 W at 95% (3358) against 1.82 to 1.86 W at the auto
  level for a dark room (287), 580 mW for brightness alone. Auto-brightness had not run since it went event driven
  (`shell/autobright.py` never kept its instance, so its file monitors and sensor proxy were freed at start; fixed
  2026-10-19), so the panel stayed at whatever level was last set. Check that it runs: its process
  holds inotify watches (`grep -c ^inotify /proc/PID/fdinfo/*` sums to 2) and a lit screen's level follows the room.
* Screen off but awake (on the charger, or before idled suspends): 1.28 W at the quiet floor on the battery side
  (1.72 to 1.77 W at the USB input, the same state through a 0.88 converter; 2.0 to 2.1 W at the USB input while the
  boot votes were still held). ASPM L1 (kernel #113) is about 120 mW of that gap. CPU active power is 1 to 8 mW.
* Suspend: works and reaches AOSS sleep through phone-idled, which is on by default (kernel #94+; the sleep mode is
  s2idle, see below). 40 to 60 mW best estimate; the overnight run gave 20 to 40 mW, a 1000 s run about 130 mW.

## Measured idle, screen off (2026-10-16)

Tools in `port/tools/perf` (README there): `idlerun.sh SECONDS NAME` turns the screen off like the power
key, waits 20 s and runs `idlesample.py`, which prints per process and per thread CPU and wakeups
(context switches; this kernel has no schedstat), interrupts and softirqs over the window.

Clean baseline, 5 min, screen off, awake (autoSleep off), USB plugged: 0.55% of all CPUs busy, 88
context switches/s. Per minute:

| Process | CPU ms | Wakeups |
|---|---|---|
| systemd-oomd (before the fix below) | 168 | 242 |
| phone-shell (UI process; WebKit PressureMonitor thread is 60 ms of it) | 152 | 263 |
| phone-server | 112 | 119 |
| WebKitWebProcess (home page) | 82 | 182 |
| avahi-daemon | 62 | 169 |
| NetworkManager | 46 | 157 |
| dbus-broker | 32 | 456 |
| idled, memd, thermald, rotate, autobright | under 30 each | |

Interrupts per minute: arch_timer 4384, arch_mem_timer 4365, IPI broadcast 4173, pm-adc5 243 (the USB
port thermistors, read every 500 ms only while plugged in). With the screen on and the home screen idle,
`msm`, `dsi_isr` and `gpu-irq` do not move over 5 s and `/api/ui-text` lists no animations: nothing renders.
Agent ssh sessions add systemd, logind and journald load that the owner never sees; read samples
taken while other agents work with that in mind.

Fixed:
* systemd-oomd polled swap several times a second because `app.slice` had `ManagedOOMSwap=kill`.
  Removed (`systemd/app.slice.d/10-phone.conf`): 288 wakeups and 160 ms CPU a minute before, 77 and
  60 ms after. phone-memd still kills on low swap; oomd keeps the memory pressure backstop.
* phone-server blocked on battery sysfs reads. Every `qcom_battmgr` read is a synchronous ADSP round
  trip of 5 to 40 ms and the driver serializes them (6 reads: 132 ms serial, 127 ms parallel).
  `GET /api/battery/details` (every 3 s while Settings > Battery is open) blocked the whole server for
  246 ms, `/api/battery` 140 ms, `/api/status` 30 ms. Now async with the constant fields cached 10 min:
  2 ms. Check: start a `/api/battery/details` request and time a `/api/threads` request during it.

* A Chromium web app in the background (YouTube) kept 2.7% of a core busy with the screen off: memd
  froze the browser's scope, but Chromium runs its renderers, GPU and network processes in a second
  scope (`app-chrome-<app id>-<PID>.scope`). memd now freezes that scope with the app (docs/MEMORY.md):
  0 CPU over 20 s after the freeze.
* A phone-shell started with the panel off rendered at 60 Hz for its whole life (WebKit's vblank probe
  fails while dark). It now waits for the panel before it builds its views (docs/SHELL.md).

Seen, not ours:
* An app left running is by far the largest drain. Clicker Heroes under Steam (gamescope, wine) with
  the screen off: 18% of all CPUs busy and 8266 context switches/s, the game alone 36 s CPU per
  minute. It is never frozen because it holds an audio stream and Steam holds an inhibitor. Steam in
  the background also drives udisksd (1.5 s CPU a minute here, 82% of a core at one point). Close games
  and Steam when done.
* The WebKit UI process polls memory pressure itself (PressureMonitor, about 15 to 27 wakeups and
  60 ms a minute); not set by `set_poll_interval`, left alone.
* Left for the kernel: a 1 s property cache in `qcom_battmgr` would also help upowerd.

## Ranked wins

| # | Win | Expected saving | Risk | State |
|---|---|---|---|---|
| 1 | Screen timeout (dim at 52 s, off at 60 s) | 2 W for every minute the owner walks away with the screen lit | low | DONE (`shell/idled.py`) |
| 2 | Suspend when the screen is off (autoSleep default on, doze policy) | 300 to 500 mW across all screen-off time, about 20 to 50 mW remain in deep sleep | medium until wake sources are verified | DONE, on by default since 2026-10-17 (deep sleep verified, power key and double tap wake from suspend still to be tried by the owner) |
| 3 | Release interconnect votes without hanging the GMU | 330 to 380 mW, screen off and awake (2101 mW held, 1724 to 1772 mW released, paused-charging meter, 2026-10-17 21:25) | medium to high | DONE in the kernel since #114: IPA loads at boot, the unusable crypto node is off, `a730_bw_mode` defaults to 1, and all four providers reach `state_synced` about a minute after boot (ebi votes 2086000 kBps instead of INT_MAX). `phone-ddr-release` was the stopgap until then; its units are removed from the phone and the overlay. A forced sync_state for all providers broke GMU votes and stays wrong |
| 4 | 60 Hz mode (and 90 Hz) | 30 to 150 mW while animating, 10 to 40 mW static | medium | Modes 60/90/120 are in (kernel patch 0020, a switch through Hyprland is a modeset). Seamless content-driven rate: patches 0071 and 0072 are in #128, pending verification (see "Refresh rate" below); `shell/refreshgov.py` is already on the phone and does nothing until the sysfs file exists |
| 5 | Battery saver: cap big and prime cores and GPU, dim, 30 s timeout | 100 to 400 mW under load, about 0 at idle | low | DONE |
| 6 | Verify EAS (energy model and capacities in the DT) | 20 to 100 mW under mixed load | low | DONE, EAS is active (D3 stays a draft) |
| 7 | Drop `clk_ignore_unused` then `pd_ignore_unused` | 0 to 5 mW first, then 10 to 60 mW | low then medium | DONE: `pd_ignore_unused` dropped in #114, `clk_ignore_unused` replaced by `clk_keep_unused=` in #115 (see "Kernel flags"); the saving was not measured on its own |
| 8 | Hyprland blur off and shorter animations | 20 to 80 mW while the screen is changing | low | DONE for blur (`decoration.blur.enabled = false` in `hypr/hyprland.lua`); animations unchanged |
| 9 | Wi-Fi: power save pinned on, WoW wake in suspend, ASPM | power save 10 to 30 mW; ASPM L1 about 120 mW screen off and awake (kernel #113) | low to medium | DONE (power save, ASPM L1 without substates, deferrable ath11k timer), DRAFT D6 (WoW) |
| 10 | Fewer wakeups: dirty writeback 15 s, shell polling timers, avahi, vmstat | 5 to 30 mW awake | low | DONE (sysctl); the rest listed below |
| 11 | Charge limit 80 percent | battery health, no runtime saving | low | DONE (kernel #96, patch 0046: FCC held at 0 between the thresholds) |
| 12 | Runtime PM for USB devices | few mW when a dongle is attached | low | DONE (udev) |

## Screen off: suspend like iOS and Android

### What it does today
`bin/power-key`, `bin/aod` and the screen timeout only turn the screen off and write `off` to
`$XDG_RUNTIME_DIR/phone-screen` (`bin/hypr dpms on|off` writes it too, so a panel lit by a script
also gets the screen timeout). `shell/idled.py` is the one place that suspends: 5 s after the
screen goes off (`dozeGrace`) it runs `systemctl suspend` unless something holds it, and logs why
(`journalctl --user -u phone-idled`: `doze held (charger)`, `(inhibitor)`, `(ssh)`, `(audio)`,
`(screen recording)`, then `suspending`). Holds: a connected charger (`holdWhileCharging`,
default true: charger power is free, the USB port temperature watch keeps running and the Mac's
USB link stays up), a logind sleep inhibitor (an agent turn holds one), an open ssh session
(`holdWhileSsh`), a running screen recording, and audible playback. A playback stream that only
plays digital silence (a web page's idle AudioContext) does not hold it once two probes 20 s apart
heard nothing (`shell/audio_probe.py` samples the default sink's monitor for 0.3 s). Wake sources
armed (`power/wakeup` enabled): the PMIC power key, the RTC (alarms), the touch controller (double
tap), the volume keys and the charger (plug and unplug). The sleep mode is `s2idle` (see "Sleep mode is s2idle" below).

### What is added (DONE)
`shell/idled.py`, user service `phone-idled`:

* Screen timeout, default 60 s, set in Settings > Battery (15 s to 5 min, or 0 in
  settings.json for never). It reads the touch screen and key events (no grab, so Hyprland still
  gets them). At timeout minus 8 s the backlight drops to a quarter, any touch restores it. At
  the timeout it runs `bin/power-key sleep`, which locks, goes home and turns the panel off, and
  never wakes a dark phone. An app that holds an `idle` inhibitor (a video player, a game) postpones both
  the dim and the off: the inhibitor is checked at timeout minus 8 s too, so a game does not dim every minute; the agent-turn inhibitor (`who=phone-shell`) does not postpone it, because a turn runs fine with
  the screen off. An agent driving the screen does: a phone-use run (taps, typing, the browser, any app) holds its own
  idle inhibitor (`who=phone-agent`, shell/agentuse.mjs) from its first step until its chat turn or voice session ends,
  also while the model thinks between steps, so the screen neither dims nor goes to the always-on view under it. The
  timeout applies again the moment the run ends. If the owner locks with the power key mid-run, the run pauses and
  drops the hold, and after the unlock it goes on in the app it was using (docs/AGENT-USE.md).
* Doze: with autoSleep on, 10 s after the screen is off the phone suspends, unless a `sleep`
  inhibitor exists (agent turn, anything run under `systemd-inhibit --what=sleep`), audio is
  playing (a PipeWire sink input that is not corked, so music keeps playing), or an ssh session
  is open (so a development session is not cut off). When held it retries every 30 s. After a
  wake that leaves the screen off (RTC, network) it suspends again after 20 s.
* Sleep stats: idled keeps `$XDG_RUNTIME_DIR/phone-doze.json` (since boot: `screenOffNowS`,
  `asleepS` from CLOCK_BOOTTIME minus CLOCK_MONOTONIC, `held` seconds per hold reason, the current
  `hold`, and `battOff` {pct, s}: battery percent lost with the screen off and no charger, from the
  level read at each screen off and on). `GET /api/battery/details` returns it as `sleep`, and
  Settings > Battery shows "Asleep with the screen off: N%" with what kept the phone awake and, after
  30 min on battery with the screen off, "Screen off on battery: N% per hour" (compare with the
  5%/h measured before 2026-10-17, screen off without suspend). A low asleep percent on battery means
  something holds the phone awake: check `journalctl --user -u phone-idled`.
* Periodic maintenance wake (off by default): `phone-doze-wake.timer` (system unit) wakes the
  phone every 30 min through the RTC and holds a 45 s sleep inhibitor so Wi-Fi can reconnect and
  sync jobs can run, then idled suspends again. Needed only until Wi-Fi wake works (below).

Settings keys (all in `~/.local/share/phone/settings.json`): `screenTimeout` (s), `autoSleep`,
`dozeGrace` (s, 10), `dozeAwake` (s, 20), `holdWhileSsh` (true), `autoSaver` (true),
`batterySaver`, `chargeLimit`.

### What iOS and Android do that this does not yet
They keep Wi-Fi associated in suspend (WoW and DTIM wake), so pushes arrive while asleep. Here
the Wi-Fi card (`ath11k` on PCIe) probably loses its link in deep suspend and NetworkManager
reconnects on resume (2 to 6 s). Until that is verified, notifications arrive on the next wake
(power key, double tap, the maintenance timer). Check:
```
iw phy phy0 info | grep -A8 -i wowlan          # what the firmware supports
nmcli -f 802-11-wireless.wake-on-wlan connection show "<ssid>"
ls /sys/bus/pci/devices/0000:01:00.0/power/wakeup && cat /sys/bus/pci/devices/0000:01:00.0/power/wakeup
```
If WoW is supported, add `wifi.wake-on-wlan=magic,pattern` to
`/etc/NetworkManager/conf.d/31-wifi-powersave.conf` and check the PCIe PME wake arrives (item
below). Without it, keep the maintenance timer for the "check mail every 30 min" case.

### Suspend results (2026-10-16, kernel #83)
* The SoC now really sleeps in suspend: `aosd`, `cxsd` and `ddr` in `qcom_stats` each counted 4
  entries and 41.6 s of a 45 s suspend (Accumulated Duration is in 19.2 MHz ticks), against 0 on
  every earlier kernel. Cause: the interconnects never reach sync_state, so every bus kept its
  boot vote (INT_MAX) in the RPMh sleep set and DDR and the NoCs stayed at their top level while
  the CPUs slept. Kernel patch 0043 leaves the boot votes out of the sleep set from suspend_late
  to resume_early only, when the GPU and every other driver are suspended; an awake phone is
  unchanged (releasing the votes while awake hangs the GMU, `kernel/drafts/gpu-power`). After the
  resume: no GMU or SMMU errors, Wi-Fi back, USB gadget configured.
* RTC wake works: a `CLOCK_REALTIME_ALARM` timer (what `phone-alarmd` arms) woke the phone 1 to 3 s
  after it was due (the PMIC RTC has 1 s steps, plus resume time).
* Resume took 5.3 s before user space ran: the sleep hook `/usr/lib/systemd/system-sleep/phone-resume`
  called `runuser` and `hyprctl` while systemd still had user.slice frozen, waited for its timeout,
  and its queued "dpms on" then lit the panel after every timed wake. The hook now reads which IRQ
  ended the suspend (`/sys/power/pm_wakeup_irq`, named through /proc/interrupts), turns the panel on
  only for `pmic_pwrkey` and `synaptics-tcm`, and does it from a transient unit; user space runs 25 ms
  after the kernel resumes. `journalctl -k | grep phone-resume` says which kind of wake it was.
  Since 2026-11-08 the transient unit runs `bin/power-key wake` (lock screen view first, so the clock is
  redrawn, then the panel), not a bare `hypr dpms on`. Until then the hook compared the two IRQs' counts in
  /proc/interrupts across the suspend, but on kernel #177 those counts stay 0 however often the key or the
  panel fires, so every wake read as a timed one and the panel stayed off; the counts are now only the
  fallback when pm_wakeup_irq has no data. A dry test exists but is not published.
* Still to check by hand (needs the owner): power key wake, double tap wake, a USB plug and
  unplug while suspended, and the power drawn in suspend off USB (capacity drop over a 1 h
  screen-off soak with autoSleep on).

### Suspend results (2026-10-17, kernel #94)
* idled suspended by itself 5 s after the screen went off (holds lifted for the test), the RTC woke
  it 60 s later (`PM: Triggering wakeup from IRQ 246`, pm8xxx_rtc_alarm) and the panel stayed off.
* Deep sleep: on #94 one 60 s suspend with the microphone closed gave about 54 s of `aosd`, `cxsd` and
  `ddr` sleep (the ADSP slept through it). The counters update some 30 s after the resume, so read
  them later, never right after `rtcwake` (the evening's 0 readings on #84 to #93 were read too early
  and say nothing either way).
* An open microphone capture (the wake word listens while a charger is in or the screen is on) ends
  a suspend after about 3 s with no wake IRQ, and that suspend reaches no deep sleep. That was every
  "early wake" seen on 2026-10-16/17. idled now holds suspend while any capture runs (as Android's
  audio server holds a wakelock for a recording); on battery with the screen off `auto` does not
  listen, so the phone sleeps.
* Two traps found 2026-10-17 01:00 to 01:45 (kernels #96 to #100, none of them at fault):
  - Suspending within about 3 s of an audio stream closing leaves the LPASS SoundWire masters
    runtime-active, their MCLKs (`lpass-tx-mclk`, `lpass-rx-mclk`) stay on through the suspend and the
    SoC reaches no deep sleep at all. 15 s later the same suspend gave 40.25 s of 40 s in AOSS sleep.
    phone-idled now waits (3 s steps, at most 30 s) until no `/sys/bus/platform/devices/*.soundwire`
    is `active` before it suspends. The real flow (screen on with the wake word listening, power key,
    idled suspends by itself) then gave 60.8 s of deep sleep in a 65 s suspend.
  - A bare `rtcwake -m mem` from a root shell suspended right after the test closed the microphone,
    so it hit the trap above every time. Use `port/tools/power/deepsleep-check.sh` (SETTLE=15) or let
    idled suspend.
  The kernel-side fix (force the SoundWire masters and LPASS macros into runtime suspend in their
  system suspend callbacks) is open in the tracker.

### Sleep mode is s2idle (2026-10-17 09:10)
The first unplugged night on deep suspend: two suspends worked (one woken by the power key), then the
phone entered a deep suspend at 08:49 and never came back; the owner had to force a restart (ABL
`startupmode=hard_reset`, nothing in the log after "PM: suspend entry (deep)", no pstore record because a
hard reset clears RAM). `deep` is PSCI SYSTEM_SUSPEND through the Gunyah hypervisor, which we cannot see
into. `s2idle` keeps the kernel in control and reaches the same SoC deep sleep (40.1 s of AOSS/CX/DDR in a
40 s suspend), so systemd now uses it: `/etc/systemd/sleep.conf.d/10-phone.conf` `MemorySleepMode=s2idle`
(port/rootfs/overlay). `journalctl -k | grep "suspend entry"` shows the mode used.

### No Wi-Fi sleep hook (removed 2026-10-18)
From 2026-10-17 to 2026-10-18 a sleep hook (`/usr/lib/systemd/system-sleep/phone-wifi`) set `wlp1s0` down
before every suspend, after a suspend had failed with "failed to flush transmit queue, data pkts pending 499".
That failure was a WoW test suspend on firmware that had already stopped answering 8 minutes earlier: without
WoWLAN, mac80211 stops the device in suspend and nothing waits for the queue. NetworkManager also
disconnects before every suspend, so no traffic is in flight either way. Without the hook, three suspends
during a 33 Mbps UDP upload (kernels #128 and #129) all succeeded, Wi-Fi back in 8 to 15 s. The one firmware
crash seen in those tests (11 s after a resume, recovered by ath11k in 2.5 s) follows an association, not a
suspend: the same SMMU fault from the Wi-Fi chip shows 2 to 4 s after an association on 9 boots since
2026-10-17, with the hook, without it and on cold boots (wifi lane log 2026-10-18).

### The modem is parked, never shut down (2026-10-17)
On a fresh boot a 90 s suspend gets 89 s of AOSS/CX/DDR sleep. Shutting the modem's remote processor
down (the old `phone-modem stop`, after every GPS session) left 0 ms in every later suspend until a
reboot, although the modem was offline and its devices suspended. A modem left booted in low-power
(airplane) mode sleeps by itself and the SoC gets 85 to 89 s, as on Android. So `phone-modem stop` now
parks it (low-power mode, still booted), phone-locd parks it 20 s after the last GPS client, and the
Cellular tile turns off by parking. State: `/run/phone-modem.state` (online, parked, off). A start and
park also recovers from an earlier shutdown without a reboot. `phone-modem off` still shuts it down,
for debugging only. Never unload the `ipa` module to test this: the next modem start crash-loops (IPA
HWP assert) until a reboot.

### An RTC alarm can expire before the suspend starts
`rtcwake -m no -s N; systemctl suspend` arms the alarm first; if the sleep hooks or the task freeze take
longer than N seconds, the alarm fires while the phone is still awake and nothing wakes it (seen twice on
2026-10-17: a 30 s Wi-Fi hook, then a 65 s freeze during a modem crash loop; both looked like hangs).
Real alarms (phone-alarmd, `CLOCK_REALTIME_ALARM`) are armed by the kernel inside the suspend and do not
have this problem. `port/tools/power/deepsleep-check.sh` prints how long the suspend took to start.

### Faster wake and Wi-Fi reconnect (2026-10-17, kernel #111)
The Wi-Fi chip no longer holds the system resume. ath11k used to power the WCN6855 up in resume_early
(1.1 s, waiting for its MHI boot loader) and then wait 0.3 s for the firmware in resume; the screen came
on only after both. Kernel patch 0050 does both in a work item after the resume (bringing wlp1s0 up
waits for it), and patch 0051 lets the qrtr MHI client start
its channels once the chip reaches mission mode (its resume_early used to need the chip up, and deferring
the power up without it broke Wi-Fi for a minute per wake on kernel #107). From the PCIe resume to user
space running now takes 0.18 s (was about 1.3 s). The fixed Wi-Fi MAC is set once by
`/etc/systemd/network/10-phone-wifi.link` and NetworkManager preserves it, so it no longer bounces the link
on every activation after a resume (that threw away the scan results and cost a second full scan). Wi-Fi
is back 7 to 9.5 s after a wake (was 10 to 14 s). Deep sleep is unchanged.

### Wi-Fi removal before suspend was tried and backed out (2026-10-17)
Taking the WCN6855 off the PCI bus before a suspend (rescan after) made the wake about 2 s faster, but the
background rescan raced the next suspend (8 s freeze, 30 s of WMI timeouts removing a half-probed device).
The hook went back to `ip link set wlp1s0 down/up` and was removed on 2026-10-18 (above).

### Old default vs new, measured (2026-10-17, kernel #100)
On the Mac's USB the input is fixed (~500 mA), so what the phone does not use goes into the battery
(`port/tools/power/charge-ab.sh`). Screen off for 10 min held awake (the old default): battery
`charge_counter` +15. Screen off for 10 min with phone-idled suspending (594 of 605 s asleep): +61.
The phone's own screen-off draw is a small fraction of what it was. The on-battery rate shows in
Settings > Battery ("Screen off on battery") once the phone has spent 30 min unplugged with the
screen off.

### Owner checks for autoSleep (default on since 2026-10-17)
Never use `rtcwake -m mem` or write `mem` to `/sys/power/state`: those bypass systemd's sleep.conf and,
while the kernel default is still `deep` (`cat /sys/power/mem_sleep` reads `s2idle [deep]` on #150), they
enter the deep suspend that hung on battery. Suspend with `systemctl suspend` and wake with a
`WakeSystem=yes` timer (`port/tools/power/deepsleep-check.sh`, or
`systemd-run --on-active=60s --timer-property=WakeSystem=yes --timer-property=AccuracySec=1s true`).

Checked without hands (2026-10-19, kernel #150, wakeusb lane):
* RTC/alarm wake on battery with the Type-C port cut: 60 s timer, woke after 62 s, wake IRQ = PMIC RTC,
  57.6 s AOSS, 60.0 s CX and DDR sleep of 60 s; the eUSB2 repeater came back clean; panel stayed off.
* Wake sources armed (`power/wakeup` enabled): PMIC power key, volume keys (gpio-keys), the touch
  controller (spi0.0, double tap), the RTC and alarmtimer, battmgr usb/battery and the UCSI supply (plug
  and unplug), the remoteprocs, IPA, the Wi-Fi MHI device, the thermal sensors.
* Lock screen after a power-key wake unlocks with a bottom-edge swipe (55 ms after the touch ends).
* s2idle record: 64 suspends since 2026-10-17, every one resumed, among them 8 h 48 min on battery.

Needs the owner's hands (unplugged, screen off, wait 15 s so the phone suspends; `journalctl -k | grep
phone-resume` afterwards names the wake kind):
1. Power key: press once. Expect the lock screen within 2 s, a swipe up unlocks.
2. Double tap on the dark panel: expect the screen on; a single tap must not wake from suspend. Awake (on a charger, or
   in the seconds before the suspend) a single tap wakes since 2026-10-29 (`tapToWakeTaps`, docs/SHELL.md).
3. Plug the cable in while asleep (Mac, then the wall charger): expect a wake or at least the right
   charging state after the next wake; on the Mac the USB link comes back by itself in about 2 s.
4. Unplug while asleep: same check.
5. One hour with the screen off on battery: Settings > Battery, "Screen off on battery" should read
   about 0.2 % per hour (measured 2026-10-18 overnight on #115).
If a noisy source wakes the phone again and again: `cat /sys/power/pm_wakeup_irq` after the wake, and
disable only that one (`echo disabled | sudo tee /sys/.../power/wakeup`).

The default flipped on 2026-10-17: `autoSleep` is read as on unless it is `false` (`shell/idled.py`,
`shell/system.mjs`, `ui/settings.js`, `bin/aod`), and `bin/power-key` no longer suspends by itself.

## Battery truth: running on the battery with the cable in (2026-10-18, power2)

Until 2026-10-18 every number here came from the Mac's USB (paused-charging meter) and nobody had read the
battery while it really discharged. The battery gauge is fine: `current_now` x `voltage_now` x 2 (voltage is per
cell, the two cells are in series) gave 1.42 to 1.55 W with the screen off and awake, against 1.72 to 1.77 W
at the USB input in the same state (ratio 0.88, a buck converter). `charge_counter` moves in 1 mAh steps and is worth 5.2 to 5.4 Wh per Ah (not 8 V), so 1 mAh is about 5 mWh; the level percent is
only good over 5 percent or more.

Method (tools/power/hwp-onbatt.sh, onbatt-wd.sh, onbatt-run.sh; Mac side: `tools/phone-lock run power2 --max 20 --
tools/power/onbatt-run.sh cal:90 screen:150 aod:120 audio:120 suspend:900`):
* The cut. Input suspend through `qcom_battmgr`. Since #117 (patch 0060) the module parameter `oplus_input_suspend`
  (seconds) does it with the cable link kept, a kernel-side restore at the deadline, under 30 percent, on a connector
  trip or on a write of 0; every plug and boot starts unsuspended; the runner uses it when it exists (validated on
  #120: `online` stays 1, ssh over USB stays up). Before that no sysfs file could do it
  (`input_current_limit` never goes under 500 mA because the AICL ladder writes 500 mA first), so the runner forced the
  connector protection's trip with `usbtemp_test_add` (+36 C): input suspended, Type-C port off, VBUS discharge on, Wi-Fi
  ssh stays. Side effects of the trip fallback: the firmware keeps saying "Charging" (notifications.mjs never sees an unplug, so the wake word stays in
  its charger mode: the runner sets wake "screen", which is what "auto" does on battery), the shell would raise
  a critical "USB port too hot" alert (the runner mutes the Battery app's banner and haptic for the run and restores
  them), one trip per run (a second within 10 min latches; the runner clears it).
* Safety. Start at 40 percent or more, never under 30. A transient unit `onbatt-wd` (started before the cut)
  restores at its deadline (run length + 180 s), at 32 percent, or when `/var/tmp/onbatt.stop` exists; the script
  restores on every exit path; an alarm timer (`WakeSystem=yes`) is armed at the deadline so an unexpected suspend ends in
  time; a sleep+idle inhibitor holds for the whole run except the deliberate suspend phase. Log:
  `/var/tmp/onbatt.log` (PHASE lines, the restore), results `/var/tmp/onbatt.res`.
* What went wrong once (2026-10-17 23:50): a phase that blinked the panel with `hypr dpms off` let phone-idled
  suspend the phone with the port cut and no wake armed; it stayed asleep until the owner pressed a key.
  Anything that cuts the input or suspends must hold the lock until ssh answers again.

Numbers, kernel #120, battery side (gauge x2), 1 to 14 min windows, nothing else building (2026-10-18; the wake word is closed
with the screen off and listening with it on, as "auto" does on battery):

| State | Power | Note |
|---|---|---|
| Suspend (s2idle, screen off, Wi-Fi down) | 20 to 130 mW | overnight 8 h 48 min on #115: level 63 to 61 percent (20 to 40 mW); 1000 s on #120: 8 mAh counter (about 130 mW, includes the first minute and 17 s awake). Best estimate 40 to 60 mW, not pinned down |
| Screen off, awake (idled holds, build or ssh) | 1.28 W (62 s, 94 s), 1.84 W (844 s with other lanes busy 8.5%) | the 1.3 W is the quiet floor |
| Lit home, still, backlight 20% | 1.80 W | +0.53 W over screen off |
| Lit home, still, backlight 50% | 1.87 W | |
| Lit home, still, backlight 100% | 2.20 W (2195, 2235) | what auto-brightness picked in daylight |
| AOD (panel lp1, backlight 70/3515) | 1.58 W | +0.30 W over screen off, one minute per press |
| AOD (normal mode, backlight 400-3515, 2026-11-15) | 2.09-2.20 W on the charger | +0.22 W over off-awake (1.87 W); level makes no measurable difference |
| Screen off, tone playing (pw-play, volume 0.3) | 1.45 W | +0.17 W |
| MDP clock pinned to 200 MHz while lit (mmcx 192 to 64) | 2174, 2255 mW vs 2195, 2235 mW | no change: #280 is not worth fixing for the MDP clock |

Capacity. By the phone's own percent a full battery holds about 8.6 Wh, not the nominal 18.5 Wh (4800 mAh): 40 to 35 percent took
0.43 Wh of gauge energy (844 s at 1.84 W), and sessions 1, 2, 5 and 6 give 0.07 to 0.085 Wh per percent too. A factor 2 in the power
is ruled out two ways: the gauge energy per `charge_counter` mAh is 5.19 Wh/Ah on a discharge (1840 mW x 844 s / 83 mAh) and 5.4 Wh/Ah
on a charge (10 min suspended on USB at 2.43 W input x 0.85 minus 0.1 W load = 0.33 Wh for +61 mAh, `charge-ab.sh` 2026-10-17), and
the paused-charging USB input (1.72 W) matches the gauge (1.3 to 1.55 W) through a 0.88 converter. So the pack is about 1660 counter
mAh per 100 percent, the energy per percent is 0.086 Wh, and the 18.5 Wh figure does not hold for this phone (or the percent is
compressed: it was measured between 70 and 35 percent only).

Day projection (8.6 Wh, 100 percent; assumptions in brackets, none of it measured over a real day):
* Typical day: 2 h screen on at 2.4 W average (a still screen is 1.8 to 1.9 W, interaction adds), 60 power-key presses with a
  1 min AOD tail each (1 h at 1.6 W), 1 h music screen off (1.6 W), the other 19.9 h suspended at 40 to 130 mW = 4.8 + 1.6 + 1.6 +
  0.8 to 2.6 = 8.8 to 10.6 Wh: 100 to 120 percent, so about one day, 20 h of that pattern.
* Light day (1 h screen on, 30 presses, no music): 2.4 + 0.8 + 0.8 to 2.7 = 4 to 6 Wh, 1.4 to 2 days.
* Heavy day (5 h screen on at 2.6 W): 13 Wh, 8 h of screen.
* Screen off and awake all the time (something holds the phone awake): 1.3 W, 6.6 h, so a stuck wakelock is the worst thing.
What moves it most: screen-on time (each hour lit costs 2 to 2.4 Wh, 25 to 28 percent), then the suspend floor (40 against
130 mW is 0.8 against 2.6 Wh a day), then AOD tails. Wi-Fi is off in suspend, so there are no push notifications to pay for.

Gauge note (2026-10-18, gauge lane): the 8.6 Wh is the firmware gauge's
own window (model QCOMMBATT01, design 4000 mAh, learned full 1445 mAh), not a measured pack capacity. Stock's AP never shows
those numbers (it reports the DT's 4800 mAh and reads the gauge through a different OEM message, opcode 0x10000). Treat the
percent as compressed (about 2.2 times too fast against the energy, by the gauge lane's reading: OCV 3.98 V per cell at a reported
34 percent) and do not size a day from it without the 8.6 Wh figure. Two explanations are open and neither is verified: the ADSP
gauge learned a full charge that is too small and the pack is fine, or the pack is aged (the reversing lane reads the 1445 mAh as
the pack gauge's own per-cell value against a 2400 mAh cell, about 60 percent). A full charge on a wall charger plus a measured
discharge settles it (not done). Stock's gauge handshake (kernel patch 0065, `oplus_gauge_handshake=1`) was tried
on the charger on 2026-10-18 (about 16:00): `ADSP_GAUGE_INIT` and `SEND_CHG_STATUS 1` were sent and a 10 minute watch showed no
change (model, full 1445 mAh, design 4000 mAh, soh 36), so that handshake alone does not re-profile the battery; the parameter is
runtime-only. A low-battery power-off now exists (`phone-lowbatt`, 3300 mV per cell, docs/CHARGING.md) and UPower's critical
action is off, because its percent-based power-off could cut the phone with charge left.

### Awake floor leads checked from source and stock's DT (power2)

* #281 (pcie0 Gen3 CX vote not reaching CX): not a loss. Stock's own pcie0 node asks CX for level 256 (nom) too; here the
  vote ends at the GDSC (`pcie_0_gdsc ... 256`) and CX stays at the display's 192, so fixing it would raise CX. Leave it.
* #291 (L1 substates, open): lspci on #114 showed `T_PwrOn=0us` at both ends of the link (and T_CommonMode 70 us on the root
  port against 0 us at the endpoint), so a substate exit is promised no time for refclk and PHY. Mainline qcom-pcie
  programs the port's T_POWER_ON only from the DT property `t-power-on-us`; pcie0 uses the legacy binding, so the DT line
  alone was ignored and patch 0062 reads it from the Root Port child: the root port now shows T_PwrOn=150us. L1
  substates are still off (`pcie_aspm.policy=powersave`) and the staged test (L1.1 first, then L1.2, watching AER; draft
  `kernel/drafts/hwpower/0005`, README-power2-1018.md) was not run. Stock sets its own L1.2 threshold and a 5 ms DRV
  timeout in its PCIe driver.
* #280 (display clocks): the MDP core clock follows `vtotal x hdisplay x refresh x 1.05` (dpu_core_perf), which is
  why it sits at 375 MHz at 120 Hz and holds MMCX at svs_l1 while lit; at 60 Hz it falls to the 200 MHz step. The
  debugfs knob `/sys/kernel/debug/dri/1/debug/core_perf/{perf_mode,fix_core_clk_rate}` (mode 2 fixed, applied by the
  next commit or modeset; 0 restores) pins it. Measured on #120 (hwp-onbatt.sh phase `screen-mdp`, lit home at backlight 100%):
  pinned at 200 MHz (mmcx 192 to 64) 2174 and 2255 mW against 2195 and 2235 mW unpinned, a difference under 10 mW with
  80 mW spread, so the MDP clock alone is not worth fixing. The gpu lane's 15 to 27 mA from 60 Hz when still is therefore
  the panel scanning its own RAM, not the MDP clock. The 60 Hz mode through a modeset stays off (owner decision); the seamless
  switch is in #128.

## Screen on, idle

**CPU frequency and EAS.** schedutil is the governor. Energy-aware scheduling needs capacities
and power coefficients in the DT plus an energy model. `CONFIG_ENERGY_MODEL=y` is set,
`CONFIG_UCLAMP_TASK` is set since #94 (phone-memd and the touch boost below use it; `cpu_capacity` reads 277, 832
and 1024 for A510, A710 and X2), and the stock DT does carry the numbers (A510 1024/100, A710
2253/257, X2 2386/509). Run the checks in `kernel/drafts/power/README.md` (D3): three different
`cpu_capacity` values and entries in `/sys/kernel/debug/energy_model` mean EAS is live. If not,
D3 supplies the values. At true idle (screen on, nothing running) every cluster should sit at
its minimum: `grep . /sys/devices/system/cpu/cpufreq/policy*/scaling_cur_freq` over 30 s. If a
cluster stays high, find the task: `top -H -d 1`, and `cat /proc/pressure/cpu`.
The saver profile (`bin/power-profile saver`) caps policy4 at 60 percent of max (1.5552 GHz) and policy7 at
40 percent (1.1712 GHz), and the GPU at 350 MHz, which keeps
bursts on the efficient cores without touching animation smoothness on the A510s. It also drops
the panel to 60 Hz (kernel #66+) when the saved rate is higher: it writes
`$XDG_RUNTIME_DIR/phone-refresh`, which `shell/rotate.py` honours on every rotation, and
`power-profile normal` removes it and restores the rate from `~/.local/share/phone/display.lua` (else the default `hypr/display.lua`).
uclamp (config draft D2) would let `phone-memd` or systemd cap background cgroups
(`cpu.uclamp.max`) instead of hard caps; leave it for later.

**cpuidle.** Per cluster there is WFI plus one CPU power-collapse state (`cpu-sleep-0-0` little,
`cpu-sleep-1-0` big). The capture shows the big cores in `cpu-sleep-1-0` 14k to 27k times,
the little core 84k times, so deep CPU idle works. The cluster and domain states (stock: `l3-off`
and `llcc-off` behind the PSCI OSI domains) show up in genpd, not in cpuidle:
`sudo cat /sys/kernel/debug/pm_genpd/power-domain-cpu-cluster0/idle_states`. If usage is zero for
the second state, the DT lacks it or the entry latencies stop it. Governor A/B (menu vs teo) is
in D2.

**GPU.** devfreq sits at the 220 MHz floor with `simple_ondemand`, and the genpd summary shows
`gpu_gx_gdsc` and `gpu_cx_gdsc` off, so the GPU is power-collapsed at idle already. Further GPU
gains need IFPC (D7) and are small. Battery saver caps `max_freq` at half. Hyprland blur is the
main thing that woke the GPU for a still scene; it is off now (Hyprland note below).

**DDR and LLCC.** The bandwidth votes were the one big item (180 mW measured 2026-10-15; the 2026-10-17 02:27 A/B is not
valid). They are released now: since #114 all four pending interconnect providers reach `state_synced` by themselves
(see "Kernel flags"), ebi votes sit at 2086000 kBps from bwmon instead of INT_MAX, and DDR sits at 547 MHz 99.5% of a 30 s
idle window. Both bandwidth monitors probe and scale (`icc_bwmon` loaded, 19091000.pmu LLCC to DDR moves between 2086000 and
2929000 kBps within a second, 190b6400.pmu CPU to LLCC votes 4577000 kBps). UFS is fine as it is: `rpm_lvl` 3, `spm_lvl` 3,
auto-hibern8 150 ms, clock gating and scaling on. The staged plan in `kernel/drafts/power/interconnect-staged-release.md`
(D1) is superseded.

**Display.** The panel is DSI command mode with DSC and holds its own frame, so when nothing
changes there is no DSI traffic and the SoC can idle; the driver offers 120, 90 and 60 Hz (a mode change is a
modeset). The cheapest display saving after the refresh rate (below) is brightness:
AMOLED power follows brightness and pixel content, so a dark theme and a lower default
brightness (Battery saver uses 40 percent) matter more than any refresh trick. Auto-brightness
(`autobright.py`) is event driven and already costs nothing while the panel is off.
While lit, the display path keeps the DSI PLL (1.1 GHz), pixel (146.7 MHz since #129's stock porches, 183 MHz
before), byte (137.5 MHz) and MDP core (375 MHz) clocks running even when nothing changes; the 375 MHz MDP level
is what holds MMCX, and CX with it, at svs_l1 (checked on #131 with clk_summary). Mainline msm has no idle power
collapse for command-mode panels; downstream gates these after about 64 ms idle. The first half
is in since #129, behind a knob that is off by default: `echo 1 > /sys/module/msm/parameters/dsi_link_idle`
(patch 0078) stops the DSI link (PLL, pixel and byte clocks off, DSI OPP vote 0, lanes in LP-11) about 60 ms
after the last frame and restarts it at the next kickoff. Checked with the knob on: refresh
writes, AOD entry and exit, brightness writes and 10 sleep/wake cycles work with the link stopped, no DSI error
lines, and a 60 Hz Settings scroll keeps its frame times (kickoff to transfer done p50 16.3 ms off, 16.2 ms on).
Open: one 120 Hz scroll pass with the knob on showed kickoff to transfer done p50 13.8 ms against 8.2 ms off and
the compositor at 60 frames per second; the two passes drew different amounts, so it needs the alternating
re-run (1 0 0 1) before the default can change. Its power is not measured (see "Measurement procedure", the
50 percent floor). The DPU itself stays powered (MMCX 192) until the second half, draft
`kernel/drafts/dsi/0005` behind `msm.dpu_idle_pc`; pinning the MDP clock at 200 MHz while lit saved nothing
measurable on battery (table in "Battery truth").

**Refresh rate (refresh lane, 2026-10-18).** Stock switches the panel's scan rate with content and does it without a
modeset: `fe 40; bd 05|06|00; fe 00` (120, 90, 60 Hz) in LP mode, the DSI link stays at 1.1 Gbps for all three
(live.dts timing nodes sdc_fhd_120/90/60, `dynamic-mode-switch-immediate`); the policy is SurfaceFlinger's. Here: kernel
patch 0071 (`kernel/drafts/refresh/0001`, on the phone since #128) adds `/sys/bus/mipi-dsi/devices/ae94000.dsi.0/refresh` (60, 90, 120; the same
command, no modeset) and `refresh_max` (the DRM mode's rate, the ceiling; a write above it is refused). The DRM mode
stays what the owner chose (Settings > Display, or Battery saver's 60), so the DSI link, the DPU and WebKit's vblank
monitor keep a truthful picture; frames and vblank events follow the panel's TE. `shell/refreshgov.py` (run by
phone-idled) is the policy: the ceiling on touch, 60 Hz `refreshHold` seconds (default 2) after the last touch and
after the screen comes on, games (class `steam_app_*`, `gamescope`) capped at 60 (`refreshCaps` in settings.json maps
a class prefix to Hz), `adaptiveRefresh: false` keeps the mode's rate (Settings > Display > "Adaptive refresh rate"), `refreshLog: true` logs every switch. A modeset on a still screen (rotation, Battery saver's rate) puts the panel back at the mode's rate, so `shell/rotate.py` and `bin/power-profile` write `$XDG_RUNTIME_DIR/phone-modeset` and phone-idled watches it: the drop timer starts again (tested: without the file the panel stayed at 90, with it dropped to 60 after the 2 s hold). Busy hint (2026-10-21): WebKit paces the home page by the mode's 120 Hz, so at a 60 Hz scan it draws at 30 fps (33 ms frames) while a plain client draws 60 (es2gears). A page motion that outlasts the hold therefore asks for the full rate: `livewall.js` posts `{op: "refresh-busy", secs}` when a moment starts (and 0 when it ends), and since 2026-10-22 the overlay page does for banners, the HUD, tray springs and the assistant's fade (overlay.js `fastHz`); phone-shell (`refresh_busy`) writes the seconds left to the latest end of both pages' hints to `$XDG_RUNTIME_DIR/phone-refresh-busy`, and phone-idled (`Governor.busy`, capped at 8 s) keeps the ceiling until then. Tested: a page swipe held 120 Hz for about 3.5 s, until its wallpaper moment ended, then dropped to 60. Soon hint (frame-wake lane, 2026-10-22): the switch itself is slow. A write of 120 to `refresh` blocks the writer for 2 to 9 ms, the next vblank comes 9 to 27 ms after it (median 18) and the one after that about 16.7 ms later again; only then do 8.3 ms periods start (`tools/perf/hzswitch.py`, 16 trials). So a hint sent with a motion's first frame request does not speed up its first frames: they still run at the 60 Hz pace, and the first one can wait longer than it would have at 60. Motions that the server starts get the hint earlier: `shell/util.mjs` writes 0.6 s to `$XDG_RUNTIME_DIR/phone-refresh-soon` whenever it broadcasts a `tray`, `hud`, `notification` with a banner, `charger` (plugged) or assistant start or end event, 10 to 30 ms before the overlay page asks for its first frame, and phone-idled raises the panel on it (`Governor.soon`: extends a running busy hint, never shortens it). Timed exits in the overlay (a banner's, the HUD's and the toast's) post their hint 80 ms ahead (`preHz`), and the overlay asks for a spring's first frame before it posts its host messages, so WebKit's display link starts about 4 ms sooner (the UI process handles them in order). Before and after, 3 rounds each from a still screen at 60 Hz, ms between the first frames (`tools/perf/fwprobe.sh tray:3`): HUD in 14 18, 17 17, 16 18 to 5 9, 8 8, 8 9; banner in 30 8, 32 14, 16 16 to 19 6, 13 8, 18 4; HUD out 16 14, 16 17, 15 7 to 6 14, 10 17, 6 15; a tray spring's second frame 14 to 17 to 7 to 8. The first frame of `POST /api/tray` springs did not change (first 6 to 22 ms): the server is less ahead of the page there than the switch takes. A finger raises the panel at touch-down, long before its spring starts. No timer
runs while the screen is off or still. Measured on the old modeset path: a still screen drew 12 to 27 mA less at 60 Hz;
full-screen drawing at 60 instead of 120 frames per second saved 112 mA (gpu-1017.md). A companion patch, 0072
(`msm.tearcheck_height_frames`, 4 frames; 2 is the old value), lets the DPU tear check counter outlast a 60 Hz TE under a
120 Hz mode; what the hardware does on a counter wrap without a TE is undocumented, so the A/B of 2 against 4 is part of
the test. Measured on #130 and #131 (2026-10-18, display lane): writes of
120, 90 and 60 take effect at once with no modeset (vblank p50 8.3, 11.1 and 16.7 ms right after the write), also with
the DSI link stopped; while the panel is in AOD a write is refused with EBUSY. Scrolling Settings at 120 Hz moves a
frame over the link in 8.2 ms (kickoff to transfer done p50, p95 8.7 ms, 488 frames), the same as #125 with the old
228-pixel porch, so stock porches with the 1.1 Gbps link (patches 0075, 0076) keep a frame inside one 8.3 ms TE
period. At 90 and 60 Hz a frame waits for the next TE, so kickoff to done is about one period (p50 11.0 and 16.3 ms).
No pp_done or frame-done timeout, underrun or DSI error in any pass, at tear check height 4 (90, 120 Hz) and 2 (60 Hz);
a same-rate 2 against 4 comparison is still open. Not measured yet: the power of 120 against 60 Hz on this path (the
meter needs the battery above 50 percent, see "Measurement procedure"), and the switch on a real touch (phone-touch
taps never reach phone-idled; refreshgov's 15 unit tests cover the policy). The policy file is inert on a kernel
without the sysfs file.

**Touch boost (input-boost lane, 2026-10-22).** The first drag after the screen was off (or
the page still for a while) used to start with 30 to 55 ms frames. Not the clocks: a trace of the first 200 ms
(`tools/perf/ibprobe.sh` with `TRACE=1`, `ibtrace.py`) shows the CPU floors raised within 4 ms of the touch and every GPU
job at 0.1 to 2.4 ms even at 220 MHz (the GPU resumes about 40 ms after the touch, on the first job, and msm starts it
at 515 MHz). What the first frames wait on is WebKit allocating and freeing GPU buffers: its GL driver thread
(`gdrv0`) takes about 3100 fresh pages (a full-screen buffer, mostly kernel time) and its compositor thread frees about
27 MB of stale buffers, and because both threads were idle (util near 0) EAS runs them on an A510: one 30 to 44 ms
slice. A/B on the unlock drag after a wake (worst frame): CPU floors only (the #193 boost) 25 to 67 ms; every CPU and the
GPU floor pinned at the top 39 to 47; `cpu.uclamp.min` 60 percent on phone-shell's cgroup 25 to 31 (the slice drops
to 7 to 11 ms on an A710); 100 percent 19 to 48. So the boost is placement, not clock. `phone-boostd` (root,
`rootfs/overlay/usr/local/bin/phone-boostd`, system unit) does it: on any touch event while `phone-screen` says on,
and for 1 s after the screen comes on, it sets phone-shell.service's `cpu.uclamp.min` to 60 (a cgroup's value is capped
by its parents', so it opens `user.slice`, `user-1000.slice`, `user@1000.service` and `app.slice` to max; their other
children keep their own 0, so that alone changes nothing) and raises the A510 and A710 floors to 1440 and 1766 MHz,
until 0.5 to 0.75 s after the last touch event; then exactly the old values come back (a value someone else changed
meanwhile is left alone). No boost while the screen is off or in AOD, or from thermal gear 10. Thermal caps still win:
floors are capped by `scaling_max_freq`, and uclamp only asks schedutil for a clock under the cap. The GPU floor is not
touched (no gain). Cost: no wakeup with the screen off and none with the screen on and still (60 s each, 0 context
switches, 0 CPU ticks); while boosted it drains the touch devices every 0.25 s instead of waking on each of the 120
events a second (the old version used 5 to 8 ms of an A510 per gesture). While boosted, `/run/phone-boostd.json` holds
what to restore; `phone-boostd reset` (ExecStopPost, and at every start) puts it back after a crash (tested with SIGKILL).
Before and after (4 rounds each, 30 s screen off before each wake round; worst frame of the drag, median): unlock drag
after a wake 42 to 28 ms, pager drag after a wake 23 to 18 ms (one round had a 77 ms stall, not explained yet), warm
pager drag 20 to 16 ms with 0 to 8 frames over 12 ms becoming 1 to 2, warm unlock drag 26 to 25. What is left in the
first frames (about 25 ms, two frames over 12 ms) was the buffer work itself on a big core.

**Buffers after idle (frame-wake lane, 2026-10-22).** The buffers were not dropped by the swap chain (WebKit
frees its spare targets only 10 s after a view is hidden, and those are shared DMA-BUFs Mesa never caches) but by WebKit's
own memory policy: at a conservative threshold of 0.5 of the 600 MB limit, every 10 s poll that found the home page's web
process at 300 MB RSS or more (it sits right there) ran `purgeUnlockedResources` on both Skia GPU contexts. RSS does not
count GPU buffers, so the purge never brought the process under the threshold and repeated every 10 s. The purged textures
went into Mesa freedreno's buffer cache, whose cleanup frees everything older than a second at the next buffer free: in the
first frame of the next gesture. There the compositor thread freed about 100 buffers (30 MB of shmem, 7000 to 7700 pages,
`task_work` after `GEM_CLOSE`) and the frame then made 100 to 170 new ones, which `gdrv0` faulted in (`msm_gem_fault`,
3000 fresh pages). Traced with `tools/perf/fwprobe.sh offtrace:20` (`fwtrace.py`: GEM ioctls, page allocations and frees per
thread, kernel stacks). A/B on the unlock after 20 s off, 4 unlocks each over two fresh web processes: with the purge running
(limit 400, so conservative at 200 MB) worst frame 39, 45, 41, 40 ms and the buffer churn every time; without it (300 MB RSS
under the 300 MB threshold) 16, 17, 19, 13 ms and no buffer freed. `phone-shell.py` now sets the web process's conservative
threshold to 0.7 (420 MB); strict (480 MB) and kill (800 MB) are unchanged, and WebKit's UI process still frees GPU memory in
every page at 90 percent of RAM used. Cost: the web process keeps about 105 MB more GPU memory (fdinfo `drm-total-memory` 327
against 220 MB). A Mesa change that keeps the cache over an idle gap (built against
the #552 debug tree) was not needed: without the purge there was nothing stale left to free.

**Touch boost for apps and touchless motion (motion2 lane, 2026-10-22).** The boost above covered only
phone-shell's cgroup: the app in front got the CPU floors but not the placement, and a spring that starts without a
finger got nothing. `phone-boostd` now also raises, with the same uclamp.min of 60 and the same exact restore:
(1) during a touch, the focused app: the cgroup of the focused window's process (Hyprland's `j/activewindow`, asked
over its request socket at the first touch event and once per 0.25 s tick while boosted, so an app that comes in front
during the hold gets it too) plus the sibling scopes with the same `-<PID>.scope` suffix (a Chromium web app's
renderers and GPU process live in `app-chrome-<id>-<PID>.scope` next to the browser's `app-org.chromium.Chromium-<PID>.scope`,
as phone-memd's `companions()` finds them); slices between `app.slice` and the scope are opened to max like the
parents. Background apps are never raised (phone-memd's `cpu.uclamp.max` 40 would cap them anyway); Waydroid (outside
`app.slice`) is left alone. The shared browser's scope holds every web app's renderers, so hidden ones are in the
raised cgroup too, but they sleep. (2) the shell for 0.6 s (`HINT_S`, at most the hint's own length) when
`$XDG_RUNTIME_DIR/phone-refresh-busy` (banners, tray springs from `POST /api/tray`, the assistant, live wallpaper
moments) or `$XDG_RUNTIME_DIR/phone-boost-hint` (written by the motion layer, `shell/motion.py` `boost_hint`, at each
open or close from rest) is written: inotify watches on the two files, so nothing wakes while nothing moves.
Thermal gear 10 still blocks every boost. Cost: 0 context switches and 0 CPU ticks in 30 s with the screen on and
still and in 30 s of AOD; while touching, one activewindow request (about 1 ms) per tick.
Checked: both Chromium scopes and the shell at 60.00 during a swipe in YouTube, all back to 0.00 and the floors to
307/634 MHz 1.1 s after the lift; a hint raises only the shell; SIGKILL while a swipe held the shell, both Chromium scopes and the floors raised: all back 3 s later (the unit's reset). A/B (the old daemon run in
the unit's place, 3 rounds each, 20 s of a lit still screen before each gesture, panel commits from ftrace): a scroll
in YouTube, first commit 72 to 88 ms after the finger (old) against 66 to 78 (new), commit gaps over 12 ms in the
first 300 ms 2 to 3 against 0 to 1, longest 14 to 16 against 10.5 to 15.6; an app open from the Files icon (Nautilus
running), longest commit gap in the first 300 ms 70 to 78 ms against 49 to 64 (one long gap right after the tap is
left in both), the motion layer's own frames the same (max 25 ms). Small samples: a real but modest gain.

**Touch boost for the compositor (compositor lane, 2026-10-22 night).** Hyprland (in the login
session's scope, `user-1000.slice/session-N.scope`, with Xwayland) was never raised: its main thread ran on an A510 at
1440 MHz through every touch, which is fine for its usual 1 to 2 ms per frame but not for a heavy turn: a screencopy read
back for motiond's icon copy, or the buffers of a layer that maps, took 40 to 70 ms there and no frame went to the panel
meanwhile. `phone-boostd` now gives Hyprland's cgroup (found from the pid in `hyprland.lock` of the newest instance) the
same `cpu.uclamp.min` 60 whenever it boosts the shell, with the same exact restore (checked: 60.00 during a swipe, in
`/run/phone-boostd.json`, 0.00 again 4 s after a SIGKILL; still screen: 1 tick and 1 context switch in 30 s). A/B
(`tools/perf/compprobe.sh`, the old daemon in the unit's place, 4 rounds each, 20 s still before each gesture): an icon
open with the icon copy (`COLD=1`), tap to the first panel commit 58, 39, 68, 32 ms against 12, 15, 12, 18, longest commit
gap 50 to 76 ms against 27 to 32; an open without the copy 23, 10, 22, 29 against 21, 25, 10, 7 ms; pager swipes without a
copy are 8 ms frames either way (longest gap 12.6 to 16.9 against 11.2 to 15.4), with Hyprland's run time in the first
400 ms down from about 90 to under 50 ms. The pre-change daemon is kept in the port repo as the maintainer's unpublished notes.

**Always-on display (measured 2026-10-17, hwpower).** `bin/aod` keeps the panel lit at backlight 70
(of 3515) and the phone awake for `aodMinutes` (1 since 2026-10-17 evening), then turns the screen off
and idled suspends. It also switches the panel to its low-power idle mode (stock lp1: DCS 0x39 plus the
AOD gamma registers, kernel patch 0014, `/sys/bus/mipi-dsi/devices/ae94000.dsi.0/aod`); that never
happened before 2026-10-17 because the file was root-only. `etc/udev/rules.d/84-phone-power.rules` now
makes it group input 0664. In idle mode the panel scans at half the rate it ran before: 60 Hz (TE 16.7 ms) when AOD
starts from 120 Hz (2026-10-17, before the seamless switch existed), 30 Hz (33.4 ms) when it starts
from 60 Hz. Stock's lp1 is the same in all three timings (no rate register) apart from its last wait (17, 23, 34 ms,
one idle-mode frame), so stock behaves the same way. Since refreshgov drops a still screen to 60 Hz after 2 s and
stops on screen off, AOD usually runs at 30 Hz and at 60 Hz only when the power key comes within 2 s of a touch.
Draw in AOD with the paused-charging meter: panel normal mode 2.44 to 2.46 W (at the meter's limit, so
at least that), idle mode 2.17 to 2.24 W, so lp1 saves at least 200 to 280 mW. AOD still costs about
2.2 W because the SoC stays awake with DDR and the buses at their boot votes; a suspended phone with
the screen off costs a small fraction of that. Lane scripts must run `power-key`/`aod` from the user
manager (`systemd-run --user --machine=<user>@.host --wait --pipe -q ...`): through `su - <user>` in
a root ssh session logind refuses brightnessctl and AOD stays at full brightness.

**AOD brightness steps (measured 2026-11-15, kernel #185, `tools/power/hwp-aodlvl.sh`).** Since 2026-11-08 the AOD
stays in the panel's normal mode, because in lp1 the backlight level does nothing (the panel's LOW preset sets the light),
and the light sensor picks the level. Draw on the charger with charging paused, 30 s windows, USB input plus anything the
battery added (under 40 mW in every window): AOD at backlight 400 2.10 W, 1000 2.17 W, 2000 2.20 W, 3515 2.09 W, 400
again 2.10 W; lp1 2.05 W; screen off with the phone awake 1.87 W. The level is lost in the noise: the clock lights a few
percent of the panel, so brightness costs almost nothing. AOD costs about 0.22 W over a dark awake screen at any level, for
`aodMinutes` (1) per lock. So the automatic steps were raised (400 dark, 1500 dim room, 2600 lit room, 3515 daylight), and
Settings > Display > Always-on display > Brightness offers Auto, Dim (400), Normal (1500) and Bright (3515). The earlier
2.44 W normal-mode figure above was at the USB meter's limit; this run adds the battery's share, and it was under 40 mW.

**AOD on a charger stays (aodfix, 2026-11-18).** The owner: "a lot of times the AOD isnt showing it is just black". The
journal for 11-17 and 11-18 had 137 AODs; 44 of them ended in the one-minute timeout (screen off) before the next wake, so
a glance after that minute found a black screen, and 37 of those 44 were on a charger, where phone-idled never suspends
(`doze held (charger)`). There the timeout saved only the panel's 0.22 W from the wall. Now `bin/aod`'s timer looks again
every `aodMinutes` and ends the AOD only once no charger is in (the same test as idled's `charger_online`, and only while
`holdWhileCharging` is on), so an unplug ends it within a minute. On the battery the minute stays: AOD keeps the SoC awake
at about 1.6 to 2.1 W, and a longer AOD on the battery needs the doze suspend. Also in `bin/aod relevel`:
it reads the light every 20 s (was 60), a brighter step applies on one reading (a darker one still needs two in a row),
and each step change logs `phone-aod: relevel: N lux, level A -> B`. Before, an AOD that began in a pocket sat at the dark
step (400, grey text at about 7 nits, black to the eye in a lit room) for one to two minutes.

**Always-on display through suspend (aod2, 2026-11-18).** The owner: "make AOD actually be AOD like
pixel or samsung or iphone". The kernel had the pieces since #173/#174 (patch 0163 `doze_suspend`: in s2idle the panel
stays powered in lp1 and keeps showing its last frame from its own RAM while the DSI host, PHY, DPU and MDSS go down;
0164 `msm.dsi_suspend_ulps`: lanes in ULPS first) and the lp1 presets since #183 (0183: `aod` 1 low, 2 high), but
nothing turned them on. Now:
* `bin/aod on` on the battery: the first `aodMinutes` (1) stay in the panel's normal mode at the light sensor's step (the
  bright glance after a lock, as before), then the panel goes to lp1 (the dark step uses the low preset, every other the
  high one) with `doze_suspend` 1 and the AOD has no end. On a charger it stays in the normal mode and awake, as before.
  On by default since 2026-11-18 (owner: "work all the time, no limit, like Pixel or iPhone"); `"aodDoze": false` in settings.json turns it off, and then the AOD is the old
  one-minute one. In lp1 the backlight level does nothing, so
  bin/aod writes no level there; the preset is the brightness.
* `shell/idled.py`: in "aod" it dozes like a screen off when `aod_dozes()` (doze_suspend 1 and aod 1 or 2). Before each
  such suspend it arms `/sys/class/rtc/rtc0/wakealarm` at the next minute plus 1 s; after the wake it runs `bin/aod tick`
  and suspends again `aodAwake` (1) seconds after the tick returns. A key, a double tap or a charger wake works as for
  a screen off.
* `bin/aod tick`: proximity, the accelerometer's tilt and the light, read side by side (one short `monitor-sensor` claim
  each, 1.2 to 1.6 s), then `POST /api/aod/tick {hide}`. The lock page (`lock.js`, event `aod-tick`) redraws the clock
  (its minute timer runs on the monotonic clock, which stops in suspend) and blanks the view while the phone is in a
  pocket or face down (a black lp1 frame); a later tick shows it again. The light picks the preset. It returns when the
  locker's frame went out (`phone-locker-drawn`, at most 1.5 s).
* Permissions (overlay): `etc/udev/rules.d/84-phone-power.rules` makes `doze_suspend` and rtc0's `wakealarm` group
  input 0664; `etc/tmpfiles.d/phone-power.conf` sets `dsi_suspend_ulps` Y.

Measured on USB at 19 to 21 percent (no on-battery run was possible: the input cut needs 30 percent or more):
* lp1 high preset is about a tenth of the normal mode at 3515 (light sensor behind the panel in a lit room: 4060 lux
  normal at 3515, 480 to 580 high preset, 218 to 236 low preset, about 190 ambient), so roughly the normal mode's dark
  step. Hence the bright first minute. Whether the high preset reads well in daylight is for the owner's eyes.
* Two 60 s s2idle cycles in lp1 high with both knobs on: RTC wake at 62 s, `aod` still 2 after the resume, no
  DSI error, the redraw put a frame out (36 to 67 msm interrupts).
* The charge-rate method (USB input at its limit) gave a gap of only 0.5 W between AOD awake and a deep-sleep screen
  off, where the on-battery table above says about 1.8 W: the charge is capped below the input, so it hides load. Not
  used for numbers.
* Estimate, not measured: suspend floor 40 to 130 mW, plus the awake share of each minute (resume, tick, 1 s, suspend:
  about 3 to 4 s at 1.3 to 1.9 W, so 65 to 125 mW), plus the panel in lp1 alone (unknown, likely tens of mW): about
  150 to 300 mW against 1.6 to 2.1 W for the awake AOD. At 0.086 Wh per percent that is about 3.5 to 1.7 percent an
  hour, against about 20 percent an hour awake. To measure: `tools/power/onbatt-run.sh` above 40 percent with a doze
  phase (tracker item).
* 15:18 a 300 s run of the real loop (USB, holdWhileCharging off for the run) lost the phone's USB
  link; the result is not known yet. Treat the doze as unproven until that is understood.

**Shell and compositor (items owned by other files, listed so their owners can fix them).**
* `ui/overlay.js` has `setInterval(heartbeat, 500)` (`startBeat`) and `setInterval(refreshCC, 4000)`;
  `ui/app.js` has a 1 s timer tick, and a 2 s `maybeReload` live-reload poll that should stop when
  `screenOff` or `document.hidden` is true. At 120 wakeups per minute each, these are the largest
  userspace timer load while the screen is on. Use `requestAnimationFrame` or visibility
  events, and stop all of them when the page is hidden.
* `hypr/hyprland.lua`: `decoration.blur.enabled = false` (done). Blur re-rendered blurred layers
  on every frame while anything animated (20 to 80 mW); the shell draws its own translucency. `misc.vfr` defaults to true in Hyprland (frames only on
  damage); do not set it to false. Keep `animations` short (speed 3 is fine).
* `phone-memd` heartbeat is 5 s while apps run, 30 s when none do: acceptable; raising it to 15 s is
  a free wakeup cut.
* Services that look idle but wake: `avahi-daemon` (mDNS multicast, keeps Wi-Fi from sleeping
  between beacons), `bluetooth` while nothing is paired, `waydroid-container`. Candidates, one at
  a time with power-sample: `sudo systemctl disable --now avahi-daemon.socket avahi-daemon.service`.
  `NetworkManager`, `systemd-networkd`, `sshd`, `greetd` stay (guard rule 6).

## Radios

* **Wi-Fi power save**: the capture shows `Power save: on`. `31-wifi-powersave.conf` pins
  `wifi.powersave=3` so NetworkManager never turns it off. Do not run background scans:
  `nmcli --rescan auto` in the Settings Wi-Fi page scans only when that page is opened.
* **PCIe ASPM** (kernel #113): the Wi-Fi link runs ASPM L1 without L1 substates and without L0s
  (`pcie_aspm.policy=powersave` in `kernel/cmdline`, `aspm-no-l0s` in the DT). Until #111 it ran
  `pcie_aspm=off` and sat in L0 at Gen3 whenever Wi-Fi was up. Kernel #112 enabled L1, L1.1 and L1.2:
  after 475 L1.2 entries, 20 s after boot, the root port logged "Recovering Root Port due to Link Down",
  its reset failed (-25) and ath11k was gone until a reboot. Do not turn the substates on
  (`link/l1_1_aspm`, `link/l1_2_aspm`) without a fix for that (stock uses them through its own PCIe
  driver, which handles CLKREQ# and the L1ss timeouts itself). Measured on #113: about 120 mW less
  screen off and awake (`hwp-ab.sh aspm 2 50`: L1 off 1893 and 1903 mW, L1 on 1800 and 1760 mW), no
  change in ping (15 vs 15 to 18 ms to the router) or download speed, 3 of 3 suspend cycles PASS with
  Wi-Fi back at once. Check: `cat /sys/kernel/debug/pcie@1c00000/link_transition_count` (L1 rises,
  L1.1 and L1.2 stay 0), `lspci -vv -s 01:00.0 | grep LnkCtl`. Kill switch without a reboot:
  `echo 0 > /sys/bus/pci/devices/0000:01:00.0/link/l1_aspm`. `CONFIG_PCIE_THERMAL` adds the link
  speed cooling device (`cooling_device4`, PCIe_Port_Link_Speed) for a Gen3 vs Gen2 A/B, not yet run.
* **ath11k timer** (kernel #113, patch 0053): the monitor status ring was reaped from a 10 ms timer,
  62 wakeups a second with the screen off. It is deferrable now: 2.3 a second, the time all eight CPUs
  are idle together in stretches of 16.7 ms or more went from almost none to about half of a quiet
  window (`tools/power/hwp-wakeups.py 10`), and the cluster's LLCC-off state went from 0 entries on
  #111 to 33 to 41 a second (53 to 61% of the time) with the screen off.
* **Bluetooth**: powered but idle costs a few mW; the Settings toggle exists. Turning it off when
  no device is paired is a small win that conflicts with quick pairing; left alone.
* **Modem, GPS, NFC**: off unless started (`phone-modem`, `phone-gnss`, `phone-nfc`). Nothing to do
  but check after use: `phone-modem status` should say parked (never shut down, see "The modem is parked" below), `lsmod | grep -E "ipa|nxp_nci"`.

## Kernel flags

Status after kernel #114 (2026-10-18). Evidence and drafts: the maintainer's unpublished notes.

* **Interconnect sync_state: done in the kernel.** The four providers that never synced
  (`1500000`, `1700000`, `19100000.interconnect`, `interconnect-1`) waited for two consumers: the
  modem's IPA (a module, loaded only at modem start) and the Qualcomm crypto engine (`1dfa000`, whose
  driver is `BROKEN` upstream). #114 disables the crypto node in the DT, loads `ipa` at boot (the
  bring-up blacklist in `modprobe.d/ovaltine-modem.conf` is gone; IPA probes in 40 ms with the modem off
  and holds no votes) and defaults `msm.a730_bw_mode` to 1 (the GMU bandwidth word the soak ran with).
  All four have `state_synced` 1 about a minute after boot with no userspace step (checked at 62 s on
  #114, before the old timer; again 1 on #142 at boot). The old `phone-ddr-release` timer, service and
  script are gone from the phone and the overlay. DDR sits at 547 MHz 99.5% of a 30 s idle window. Check:
  `cat /sys/bus/platform/devices/{1500000,1700000,19100000}.interconnect/state_synced`. A forced release
  of everything (`fw_devlink.sync_state=timeout`) is still wrong: gcc and gpucc wait for the GMU, which has
  no driver, and the 2026-10-15 GMU hang came from that mix without mode 1.
* `pd_ignore_unused`: dropped in #114. Kernel 7.3 keeps every domain that was on at boot (`stay_on`)
  until its provider's sync_state, so the flag only skipped a sweep that had nothing to do.
* `clk_ignore_unused`: dropped in #115 (2026-10-18), replaced by the named list `clk_keep_unused=`
  (patch 0058), which shrank to nothing by #149 and was removed with patch 0058 in #150 (history below).
  Now: no clock flag on the cmdline; the GMU's two GPU clocks are CLK_IGNORE_UNUSED in gpucc (0127), the
  eUSB2 PHY owns `gcc_eusb3_0_clkref_en` (0125, 0126), and the DSI clocks are swept (E2). `clk_summary`'s "hardware
  enable Y" is shown for any clock without an enable op, so most of the 145 "clocks on" were inert (LPASS,
  rpmh, dividers); the sweep could switch off 23 branches and one PLL.
  Kept on #120 (history): the four DSI handover clocks (`disp_cc_mdss_pclk0_clk`, `byte0_clk`, `byte0_intf_clk`,
  `esc0_clk`), `gpu_cc_gx_gfx3d_clk`, `gpu_cc_pll0`, `gcc_eusb3_0_clkref_en` and the three `gcc_usb3_prim_phy_*` clocks. Dropping the two GPU clocks made the GMU time out on HFI PREPARE_SLUMBER right after boot (50 GMU DIAG lines): the GMU
  needs the bootloader's gpucc PLL left on. The `qupv3_wrap0` core and s0/s5/s7 clocks were switched off in
  #119/#120 with sensors, touch, NFC, Wi-Fi and audio fine. The list is on the cmdline in `kernel/cmdline`;
  the kernel prints nothing for it, compare `clk_summary` before and after a change.
* `msm.enable_preemption`: test in progress, `kernel/drafts/hygiene/README-preemption.md`.

## Thermal (2026-10-18, thermal2)

Design and sources: the maintainer's unpublished notes. The kernel keeps the
silicon safe with stock's own trips; `phone-thermald` (`shell/thermald.py`) does what stock's userspace does
with the shell temperature.

* **Kernel (DT), #129 and later.** Stock's own kernel trips (T7, checked on the phone): xo 78 C jumps cpu4 and cpu7
  to 1113.6 and 1401.6 MHz and the GPU to 515 MHz (state 7 of 13 since #131), xo 80 C puts both big clusters at
  their lowest clock; the PMIC die zones (pm8350, pm8450) do the same at 95 C; DDR 90 C caps both big clusters; GPU
  junction 95 C (hot 100, critical 110). Board thermistors as zones: xo, skin-msm, hot-pocket, wide-rfc, sub-board, pa3 (stock's 125 C
  placeholders, readings for phone-thermald) and the two USB connector NTCs (charger). Ours, not stock's: CPU
  junction trips with cpufreq maps (T3), A510 and A710 zones at 85 and 90 C (udev rule, see CPU junction), X2 zones
  at 90 and 95 C, critical 110 C.
  The firmware limiter (`dcvsh-irq-*` in /proc/interrupts) is armed on the A710 and X2 clusters. Thermistor
  readings are real x 1.024 (the PMIC7 100k table is in 1/1024 C, the same on stock), so the trips copied from
  stock fire where stock's do. Zones: `for z in /sys/class/thermal/thermal_zone*; do echo "$(cat $z/type) $(cat $z/temp)"; done`.
* **Skin estimate.** No surface sensor exists. Stock fits one inside `horae` (config encrypted). Ours is a
  120 s low-pass of 0.60 battery + 0.30 hot-pocket + 0.05 skin-msm + 0.05 wide-rfc; the reading used is the
  higher of that and the battery temperature. The two board sensors next to the SoC run 10 to 15 C above the
  battery in a game and rise in seconds, so they get little weight. Weights are ours, not stock's.
* **Gears.** gear = floor(T - 35 C), inferred from four numbers in stock's files (preheat 40 C, heat 44 C,
  high-temp protect 46 and 49 C). Up at once, down one gear per 30 s once 2 C below the gear's mark. Per gear
  stock's table gives a cpu level 0..9, gpu level 1..4, background restriction and brightness level; ordinary
  apps use stock's default table, a focused game window (class gamescope, steam_app_*, hl_linux, *.exe) stock's
  PUBG table (no cap until 45 C). Applied with `bin/power-profile thermal L B P G` (percent of the maximum for
  A510, A710, X2, GPU; the lower of this and Battery saver wins), memd `hot` 0..3 from the restriction level, a
  brightness cap (3 percent per level) and one notification from gear 11 (46 C). Gear is in
  `$XDG_RUNTIME_DIR/phone-thermal-gear`. What a cpu or gpu level stands for in percent is ours.
* **Cost.** Screen off on battery at gear 0: one sysfs pass every 120 s. Screen on or charging: 20 s, with one
  `hyprctl` call for the focused window class. A gear is active: 10 s. No timer is added anywhere else.
* **Change it.** `~/.local/share/phone/thermal.json`: `{"offset": 0, "tau": 120, "hyst": 2, "weights": {...}}`;
  `"thermalPolicy": false` in settings.json turns it off. `python3 shell/thermald.py once` prints readings,
  estimate, gear, table and caps. Tests: `python3 -I shell/test/thermald_test.py`.
* **Load test.** `tools/perf/thermalrun.sh LABEL SECONDS [N] [CPUJOBS]` (root on the phone, owner idle, under the
  phone lock; battery at 40 percent, or 30 on the charger): GPU load page plus busy loops, one CSV row every 5 s
  (temperatures incl. sub board and USB connector, clocks, cooling states, dcvsh counts, gear, fps). Aborts at
  battery 47.5 C, hot-pocket or the instant skin blend 48 C (owner's skin limit), xo 76 C, CPU/GPU zone 98 C,
  battery under 25 percent, or a touch. `tools/perf/cpujunction-ab.sh LABEL SECONDS kernel|fw [JOBS]`: CPU-only
  load, `fw` raises the CPU passive trips to 105/108 C for the run (critical 110 C stays) to compare against
  stock's firmware-limiter-only arrangement.
* **Measured.** Before (placeholder levels, kernel #126 less T5): first throttle after 19 s, fps 80.8 at the start and
  an average of 40 over 13 minutes (27 to 43, flapping between level 2 and 3), battery peak 46.5 C.
  Stock gears, kernel #128, 2026-10-19: both runs stopped at hot-pocket 48 C, after 88 s
  (GPU plus 4 busy loops) and 131 s (GPU plus one loop, warm start); fps held 60 at 818 MHz in the second run with
  the gear 5-6 caps (A710 85, X2 82 percent). At the stop: battery 40.8, sub board 35.9, USB connector 35.4,
  skin-msm 55.4. hot-pocket is a board hot spot (7 C above the battery, 12 C above the sub board), so a 13 minute
  run under a 48 C hot-pocket limit is not possible; whether it counts as skin waits for a surface reading.
* **CPU junction.** The firmware limiter is armed on both big clusters (`dcvsh-irq-4` and `-7` count up under load);
  stock has no kernel CPU cap below its 110 C emergency stop. The X2 never runs below the A710 cluster's level: with
  its own cap at 787 MHz it still ran 2995 MHz while the A710s ran 2745.6 (2026-10-18). So
  `scaling_cur_freq` (the request) can be far from the real clock: read `cpuinfo_cur_freq` (root, the hardware's
  current level) or `cpuinfo_avg_freq` (A710 and X2). Under an 8-thread load with mainline's 90/95 C trips the X2
  zones reached 95 C in 25 s and only the firmware limiter slowed things down. Since 2026-10-18
  `/etc/udev/rules.d/60-ovaltine-cpu-trips.rules` moves the A510 and A710 zone trips to 85 and 90 C: the same load
  then held the X2 zones at 89-93 C for 60 s, the limiter never fired, battery draw about 12 percent lower, A710s at
  2227-2649 MHz. Kernel draft T9 puts the same trips in the device tree and lets the X2 zones cap the A710s too;
  T8 (no kernel CPU maps) is withdrawn.
* **Calibration.** What the owner can give: a contact or IR thermometer reading of the back glass (centre and
  near the camera) and the frame, every 2 minutes during a 13 minute game on the wall charger, with the
  `thermalrun.sh` log running; plus the moment it starts to feel too warm. That fits the skin weights, the 35 C gear
  base and the low pass (now 120 s, which lags the instant blend by about 3 gears under a game).
* **Charging.** The charger code is in kernel patches 0080 to 0089 (battery temperature bands from the stock
  DT, screen-on caps 1.5 A from 35 C and 1.2 A from 37 C, 0.5 A and 0.7 A charge from 45 C, none outside -10 to
  50 C). With the screen off, patch 0089 adds stock's input steps by adapter type on the battery temperature:
  PD and QC 1.5 A from 40 C and 1.0 A from 41 C, DCP 1.5 A from 39 C and 1.0 A from 41 C, CDP 1.0 A from 41 C,
  SDP 0.5 A from 40 C, 1 C hysteresis. Not yet seen on a wall charger.

## Charging

The OnePlus ADSP firmware charges at its 500 mA default (about 2.5 W) until the AP sets the
limits, which stock's `oplus_chg` does. Since 2026-10-16 our `qcom_battmgr` does the same
(kernel patch 0039, module installed on the #73 kernel, source and design in
`port/kernel/drafts/charging/README.md`). On every plug it reads the adapter type
(`USB_ADAP_TYPE`; a USB-C PD charger reports 6 even though `usb_type` still says SDP), steps the
input limit up to the stock value (SDP 500 mA, CDP 1.5 A, DCP/PD/QC 2 A, VBUS sag check at
4.5 V) and writes the battery charge current (1100 mA; without that write the battery got 0 mA
even with a 2 A input). Every 30 s it follows the battery temperature like stock: with the
screen on, input at most 1.5 A from 35 C and 1.2 A from 37 C (screen off: 2 A; phone-idled tells
the driver through `oplus_screen_on`, patch 0041); 500 mA and 700 mA charge from 45 C, 100 mA charge
from 50 C, stepping back down 2 C below a band. Measured on an Apple USB-C charger: 2.0 A at
4.82 V (9.6 W) at 34 C, 1.2 A at 38 C with the screen on. 9 V PD (about 18 W) is in the
module but off (`/sys/module/qcom_battmgr/parameters/oplus_pd_9v`, untested).
```
dmesg | grep 'charger:'                     # one line per policy run: type, band, ICL, FCC
tail /var/tmp/charge-log.txt                # 20 s log (time, %, mV, bat uA, usb V/A/ICL, temp)
```
9 V PD is on by default (`/etc/modprobe.d/ovaltine-charging.conf`, `oplus_pd_9v=1`): 8.8 V on
the Apple adapter, up to 2 A below 35 C (about 18 W). Set it to 0 for 5 V only.

USB port protection (patch 0040): two thermistors in the USB-C port are read every 500 ms while
plugged in (100 ms from 40 C). At 65 C, or 19 C above the battery and rising, the driver cuts the
input, turns the Type-C port off (USB networking drops too, Wi-Fi stays) and discharges VBUS;
below 55 C everything comes back. A second trip within 10 minutes stays off until
`echo 0 > /sys/module/qcom_battmgr/parameters/usb_overheat` or a reboot. At 17 C above the battery
the input is held to 1 A. The shell shows "USB port" in Settings > Battery and notifies on a trip.
```
cat /sys/module/qcom_battmgr/parameters/usbtemp        # 0.001 C, both sensors
cat /sys/module/qcom_battmgr/parameters/usb_overheat   # 0 ok, 1 tripped, 2 latched
dmesg | grep usbtemp
```
No VOOC/SuperVOOC (the 150 W charge pumps stay off).

`power_supply` shows `qcom-battmgr-bat` with status, capacity, voltage, current.

Charge limit (kernel #96+, patch 0046): `charge_control_end_threshold` and
`charge_control_start_threshold` on `qcom-battmgr-bat`. The OnePlus firmware has no limit of its own,
so `qcom_battmgr` holds the battery charge current (FCC) at 0 once the level reaches the end
threshold and gives it back at the start threshold; the input stays on and the charger runs the
phone. End 100 (the default) is off. Settings > Battery > "Limit charge to 80%"
(`/api/power {"chargeLimit":80}`, `bin/power-profile charge 80`: end 80, start 75); `phone-idled`
re-applies it at boot. Checked 2026-10-17 on the Mac's USB: limit on, FCC 0, battery 0 mA, USB input
497 to 356 mA; limit off, FCC 1100 mA and charging again.
```
cat /sys/class/power_supply/qcom-battmgr-bat/charge_control_{start,end}_threshold
dmesg | grep 'charger: level'              # "battery charging paused" / "resumed"
```
VOOC fast charging stays off (`kernel/drafts/battery`).

## Battery details

`GET /api/battery/details` (`shell/batterydetails.mjs`, tests in `tests/batterydetails.test.mjs`) feeds the
top of Settings > Battery (`shell/ui/battery-details.js`); the control center battery card and its
header percentage open that page. It reads sysfs on request only. The page refreshes every 3 s while it
is open and the screen shows it.

* Charging watts shown = charger input: `qcom-battmgr-usb` `voltage_now` x `current_now`, only while
  `online` is 1 (live, 400 to 500 mA at about 4.95 V on a weak charger, checked 2026-10-16). The
  battery's own fields are not trusted while charging: `power_now` is a constant -14.27 W (also
  -15.2 W in `kernel/drafts/thermal/device-snapshot.txt`), `current_now` reads 0 to 15 mA,
  `time_to_full_avg` / `time_to_empty_avg` are constants (1800 / 3600 s) and `charge_type` says
  "Fast" at 2 W. Capacity, voltage (per cell, shown times 2), temperature, cycle_count and health
  are live. `charge_full` is empty, so the pack is 4800 mAh (design, `qcom,batt_capacity_mah`). On
  battery `power_now` is used only when positive and between 0.05 and 20 W (UNVERIFIED: the phone
  was on the charger).
* Time to full and time left use the pack energy (4800 mAh x 2 x cell voltage) and the rate from
  the level history when it has one (two points 1 percent and 90 s apart), else input x 0.85
  (charging) or `power_now` (discharging). The last 20 percent count double.
* Health (since 2026-10-28): "About N%" from the pack gauge's Qmax (`oem_bcc`, read with the slow fields, one ADSP
  request every 10 min at most while the page is open), the weaker cell over 2400 mAh, labelled as an estimate. Before,
  it was `charge_full` over `charge_full_design`, which followed the gauge's moving learned full (14% on 2026-10-28). A "Percent shown: may read low" row appears while the learned full is under 80% of Qmax
  (docs/HARDWARE.md, "Battery and charging"). Tests: `node --test tests/batterydetails.test.mjs`.
* History: `~/.local/share/phone/battery-history.json`, one point per level or status change (at most
  one per 10 min otherwise), 24 h, 700 points. `notifications.mjs` writes it from its existing udev
  driven battery poll; opening the page adds a point. No new wakeups.
* UNVERIFIED: the `usb` current on a fast charger (only a 2 W source was available), the draw on
  battery. 

## Voice assistant (docs/ASSISTANT.md)

Idle cost per wake word mode (`GET /api/assistant` shows whether it listens):
* `off`: nothing runs, the microphone is closed. Check: `pgrep -af "phone-voxd kws"` is empty.
* `auto` (default): listens while the screen is on or the charger is in; screen off on battery costs nothing.
  With Battery saver on it listens only on the charger (about 2.2 s CPU a minute saved while the screen is on).
* Sensors: iio-sensor-proxy asks the SLPI for 5 Hz for the accelerometer and compass (patched
  iio-sensor-proxy and libssc from port/packages/; per client since 2026-10-18, other libssc clients such as
  `ssccli --rate N` ask for their own). With an app in front (auto-rotate claims the accelerometer)
  iio-sensor-proxy wakes 5 times a second and uses about 540 ms CPU a minute (unthrottled it was 1,486
  wakeups and 940 ms a minute). The sensor is released on the home screen and with the screen off.
* PipeWire's period ceiling is 8192 frames (`/etc/pipewire/pipewire.conf.d/20-phone-quantum.conf`, from
  port/rootfs/overlay), so the wake word's 200 ms request runs the mic graph at 4096 frames instead of 2048:
  its stack went from 1.66 to 1.13 s CPU and from 4,728 to 2,599 wakeups a minute (2026-10-17), no new xruns.
  Clients that ask for low latency still get it. Never `clock.force-quantum`: forcing 8192 stalled Chromium.
* `charging`: listens only on the charger.
* `screen`: listens while the panel is on, next to the 2.1 W screen-on floor.
* `always` (opt-in): measured screen off, mode always vs off (`tools/perf/idlerun.sh 120`, 2026-10-16):
  system busy 1.40% vs 0.30% of all CPUs, 162 vs 42 context switches/s. phone-voxd 3.7 s CPU a minute
  (the gate let sound through 48% of the time), pw-record 0.47 s and pipewire 0.29 s a minute with about
  1,400 wakeups a minute each (the graph quantum caps at 43 ms). Roughly 0.3 to 0.5 %/h, UNVERIFIED.
  The phone still suspends (idled only holds for playback), and a suspended phone hears no wake word.
* Answering: about 0.25 CPU-s per spoken second on the big cores, plus whisper for the question;
  the TTS helper (219 MB) exits 60 s after the last answer.

## Install

Everything is in `port/rootfs/overlay` and `port/phone-seed`. After syncing to the phone:
```
# system files (root)
sudo systemd-tmpfiles --create /etc/tmpfiles.d/phone-power.conf
sudo sysctl --system
sudo udevadm control --reload && sudo udevadm trigger --subsystem-match=devfreq --subsystem-match=power_supply --subsystem-match=usb
sudo systemctl restart NetworkManager        # picks up 31-wifi-powersave.conf (a reconnect, a few seconds)
# user files (as the phone user)
mkdir -p ~/.config/systemd/user && cp ~/phone/systemd/phone-idled.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now phone-idled
systemctl --user restart phone-server        # new /api/power route
# optional maintenance wake, only after the wake checks (system unit)
sudo systemctl enable --now phone-doze-wake.timer
# to test doze: set autoSleep true in Settings > Display > Sleep when screen is off
```
Check each piece:
```
~/phone/bin/power-profile status             # caps and charge knob state
curl -s localhost:7777/api/power
systemctl --user status phone-idled --no-pager
journalctl --user -u phone-idled -n 20 --no-pager
```
Rollback: `systemctl --user disable --now phone-idled`; remove the overlay files above;
`power-profile normal`.

## What changed in the repo

* `shell/idled.py`, `systemd/phone-idled.service`: screen timeout, doze, automatic saver.
* `bin/power-profile`: saver, normal, status, charge N. `bin/power-sample`: the 60 s measurement.
* `bin/power-key`: new `sleep` argument (idle path); suspend is skipped while audio plays.
  `bin/aod`: same audio check on its timeout path.
* `shell/system.mjs`: `GET/POST /api/power` (saver, autoSaver, screenTimeout, chargeLimit, apply).
* `shell/ui/settings.js` Battery page: Battery saver, Automatic saver, Screen timeout, Limit
  charge (shown only when supported).
* `rootfs/overlay/etc`: `tmpfiles.d/phone-power.conf` and `udev/rules.d/84-phone-power.rules`
  (sysfs write access for group input), `udev/rules.d/85-phone-runtime-pm.rules` (USB
  autosuspend; PCI rule included but commented out), `sysctl.d/92-phone-power.conf` (writeback
  15 s, no proactive compaction), `NetworkManager/conf.d/31-wifi-powersave.conf`,
  `systemd/system/phone-doze-wake.{timer,service}` (not enabled).
* `kernel/drafts/power/`: D1 to D7 with risk levels (README.md).

## Measurement procedure

0. On the Mac's USB (2026-10-17, hwpower): pause charging and read the input. The Mac's port gives at most
   500 mA (about 2.45 W). With the charge limit set below the current level the driver holds the battery
   charge current at 0, so the USB input current is the whole system draw, as long as that draw stays under
   the limit. `port/tools/power/hwp-ab.sh KNOB ROUNDS WIN` does this for a same-boot A/B (A B, then B A),
   samples `qcom-battmgr-usb` current x voltage every 0.5 s, and restores the thresholds and the knob on
   exit; `hwp-sample.py` flags windows where the input sat at the limit. Traps: the battery's own
   `current_now` reads about 0 mA while the battery is really discharging on USB and noise while charging,
   so never compute "USB power minus battery power" (that is what made the 2026-10-17 02:27 DDR A/B
   invalid). A lit screen, and AOD, draw more than 2.45 W, so only screen-off states can be metered this
   way; for screen-on A/Bs use `cpuEM` from hwp-sample.py (per-CPU busy time x the kernel energy model's
   power at the current OPP) and the frame numbers, or measure on battery (step 1).
   The pause needs the battery above 50 percent: `qcom_battmgr` floors `charge_control_start_threshold` at 50,
   so under 50 percent the scripts' "level minus 5" limit comes out 50-55, charging never pauses, the input sits
   at its limit and every window reads about 2476 mW whatever the state (display lane, 2026-10-18 at 33 percent:
   lit and AOD link idle A/Bs, all windows FLAG input-at-limit,battery-current). A possible way round it, not yet
   tried: with the input pinned at the limit, a change in the load can only move the battery's charge power, so
   `port/tools/panel/batsample.py` reports that (gauge `current_now` x `voltage_now` x 2) per window and uses only
   the deltas between windows; whether the gauge is steady enough while charging (the trap above) is what a first
   run has to show, with an A A B B order to see the noise.
1. Unplug USB (a Mac cable charges and wakes it). Use Wi-Fi ssh or run on the phone with
   `nohup`. Let the phone settle 2 min, battery above 30 percent, same brightness each run
   (`brightnessctl -c backlight set 40%`).
2. `~/phone/bin/power-sample 60 baseline` prints the average, min and max milliwatts from
   `voltage_now x current_now` at 1 s, the CPU idle entries and residency deltas, and the
   `qcom_stats` counters (`aosd`, `cxsd`, `ddr`) before and after, and appends a line to
   `~/power-log.txt`. Run it for each state: screen on idle, screen on with the saver, screen off
   awake (`hypr dpms off`, started over ssh), suspended (`port/tools/power/deepsleep-check.sh 120`,
   never `rtcwake -m mem`, which enters deep sleep; then read the counters; power while asleep cannot be sampled
   by the phone, use the capacity drop over a 1 hour screen-off soak, or an external meter).
3. Success markers: `aosd` and `cxsd` Count rises by one per suspend and Accumulated Duration
   tracks the sleep time; `ddr` Count rises too if DDR self-refresh is reached. If `cxsd` stays 0
   while `aosd` rises, something holds the CX rail (a clock or genpd): read
   `cat /sys/kernel/debug/pm_genpd/pm_genpd_summary` right before suspend.
4. Per-wakeup view (screen off, awake): `sudo powertop --auto-tune` is NOT recommended (it flips
   USB and PCI power control for everything); use `sudo powertop --time=30` or `cat
   /proc/interrupts` twice, 30 s apart, and diff. Timers: `cat /proc/timer_list` is long;
   `top -H -d 1` while the screen is off shows who runs.
5. One change per run, three runs each, report the median. Revert anything that is inside the noise
   (about 30 mW with the screen on).
