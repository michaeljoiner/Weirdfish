# Hardware

OnePlus 10T 5G, North American model CPH2417, codename `ovaltine`, hostname `ovaltine`.
Mainline Linux (7.3-rc series) with a device tree written for this port. Sources: the port's
`kernel/dts/*`, `kernel/cmdline`, `kernel/drafts/*/PLAN.md`, `rootfs/overlay/**`, and the
phone-seed code. Items marked UNVERIFIED could not be confirmed from the files and need a
check on the phone before you rely on them.

## Summary

| Part | Detail |
|---|---|
| SoC | Snapdragon 8+ Gen 1 (SM8475), compatible `oneplus,ovaltine`, `qcom,sm8475` |
| RAM | 8 GB, plus zram swap sized like the RAM (zstd, priority 100, at most 4 GiB of real RAM; docs/MEMORY.md) |
| Storage | 128 GB UFS, Arch lives on the `userdata` partition (btrfs, label `ovaltine-root`) |
| Panel | BOE panel on a Raydium RM692E5, DSC command mode, DSI-1, 1080x2412, 70x155 mm |
| Touch | Synaptics S3910 (`syna,s3910`, mainline TouchComm driver) on SPI |
| GPU | Adreno 730: Mesa freedreno (OpenGL 4.6), Turnip (Vulkan 1.4); zap firmware `a730_zap.mdt` |
| Wi-Fi, Bluetooth | Qualcomm WCN6855 (ath11k Wi-Fi, interface `wlp1s0`; BT `hci0`) |
| Audio | Two TFA9874 speaker amps, WCD9385 codec with analog mics AMIC1 (top) and AMIC5 (bottom) as one stereo Mic |
| Battery | Gauge and charger on the ADSP via pmic_glink, driver `qcom_battmgr`; the firmware reports 4000 mAh design and 1445 mAh learned full (stock's DT says 4800); powers off at 3300 mV per cell (`phone-lowbatt`) |
| USB | USB-C, USB 2.0 only (dwc3 `a600000.usb`); role from the Type-C controller (UCSI on the ADSP); gadget: networking (`usb0`) and serial (`ttyGS0`) |
| DSPs | ADSP (audio, battery), CDSP, SLPI (sensors) as remoteprocs |
| Sensors | Accelerometer, compass, light and proximity through the SLPI |
| Modem | Snapdragon X65 modem (MPSS remoteproc), off by default and low priority (no SIM; calls and SMS are not a goal while the modem costs no power or speed); QMI over QRTR; GPS through its location service |
| NFC | NXP SN110T on I2C (`nxp-nci-i2c`, adapter `nfc0`), off until powered up; `sudo phone-nfc read` reads NDEF tags |
| Vibration | PM8350B haptics (170 Hz LRA), input device `qcom-hv-haptics-mini`, driven by `phone-hapticd` |
| Camera | Main IMX766 (with autofocus), ultrawide OV08D10, macro OV02B10 and front S5K3P9 work through libcamera (software ISP) and the Camera app; daylight colour check pending (docs/CAMERA.md). PipeWire lists all four since 2026-10-28 (WirePlumber restarts after `ovaltine-cameras.service`), but a PipeWire stream does not link yet ("target not found"), so browsers and PipeWire apps still get no frames (docs/CAMERA.md) |
| Flashlight | PM8350C flash LED on all four channels, `/sys/class/leds/white:flash-0` (0 to 255 = 0 to 1000 mA torch, split evenly; working since 2026-11-17) |
| Video codec | Qualcomm iris (VPU 2.0, `qcom-iris`): H.264, HEVC, VP9 decode and H.264, HEVC encode through V4L2 (`/dev/video-dec0`, `/dev/video-enc0`); used by Chromium (H.264, VP9), GStreamer and WebKitGTK (H.264, HEVC, VP9, kernel #167+) and Camera recording; Player (libmpv) decodes in software (FFmpeg's V4L2 decoders cannot seek). docs/VIDEO.md |

## Display

- Panel 1080x2412 at 120 Hz. `hypr/hyprland.lua` configures `DSI-1` from `~/.local/share/phone/display.lua` (the owner's choice; `hypr/display.lua` is the default)
  (written by Settings > Display), falling back to 60 Hz and scale 2.4 when that file is
  missing. `GET /api/display` lists the refresh rates the compositor reports. Since kernel
  #66 the panel offers 120, 90 and 60 Hz (patch 0020, the stock `bd` refresh register); a
  mode change is a full modeset, about 0.3 s black. Measured vblanks: 121.0, 90.7, 60.6 Hz.
  Content-driven switching without a modeset (stock does it) is in since kernel #128 (patches 0071 and 0072 are in
  every current kernel; the phone drops to 60 Hz on a still screen and back to 120 Hz on touch). #128 adds a
  `refresh` sysfs attribute on the panel (patch 0071, stock's `fe 40; bd` timing switch, ceiling `refresh_max`
  = the DRM mode, the DSI link stays at 1.1 Gbps) and a tear check height change (0072). The policy
  (`shell/refreshgov.py` in phone-idled: touch gives the ceiling, 2 s after the last touch 60 Hz, games capped
  at 60) drives it. Design and test plan: the maintainer's unpublished notes.
  Battery saver switches to 60 Hz at runtime (`$XDG_RUNTIME_DIR/phone-refresh`, see
  docs/POWER.md); display.lua keeps the owner's choice.
- Scales offered in Settings > Display size (`appearance.mjs`, since 2026-11-18): small 2.0, default 2.4, large 2.7, larger 3.0,
  largest 3.375 (docs/THEMES.md "Display size and Text size").
  Default gives a 450x1005 logical screen, which UI code targets; 3.0 gives 360x804 (the owner's
  setup used it at times, and Steam takes the scale from `hyprctl monitors`). Check the live scale
  with `hyprctl monitors`, not this file.
- Brightness: `brightnessctl -m -c backlight` (read), `brightnessctl -c backlight set 1406` (raw DBV).
  max_brightness is 4095 since kernel #142 (panel patch 0113): 0 to 3515 is the normal range (stock's
  normal max), 3516 to 4095 is the panel's high brightness mode. Percent in the shell (`/api/brightness`,
  `bin/bright`, Battery saver, thermald) means percent of 3515, so 100 percent is 3515, never HBM; only
  autobright goes above it outdoors. Do not use `brightnessctl set N%` for this device (percent of 4095).
  Never set 0, the screen goes black and touch is useless; the API clamps to 1.
- Burn-in: the stock panel node (`qcom,mdss_dsi_oplus_boe_rm692e5_1080_2412_dsc_cmd`) has no aging,
  demura, compensation or pixel refresh command; its sequences are init, off, backlight (`fe 00; 51`), HBM,
  AOD (lp1/nolp and two AOD levels), refresh rate (`fe 40; bd`), MIPI clock hopping (ffc) and ESD reads.
  Demura data, if any, stays inside the DDIC (no demura region in the stock DT). Software can only slow
  burn-in down or even out its look: docs/SHELL.md, "OLED burn-in" (checked 2026-10-16).
- Always-on display (Settings > Display; `bin/aod`, `docs/SHELL.md`): the panel is DSI command mode, it keeps
  showing the last frame from its own RAM, so one redraw a minute lets the SoC and GPU idle. Brightness drops to
  `AOD_LEVEL` (raw 70, about 2 percent of the normal max 3515; tune it). The stock device tree has a real AOD mode for this panel
  (`qcom,mdss-dsi-lp1-command`: page 0x74 registers 0xec/0xed/0xef/0xf0/0xf2/0xf3, page 0x40 `84 22` and `b3 50`,
  then DCS 0x39 enter idle mode; `nolp`: `84 24`, `b3 4f`, DCS 0x38) that the mainline driver does not use yet.
  Kernel patch `kernel/patches/0014-drm-panel-rm692e5-aod-sysfs.patch` (in kernel #57; its effect on the panel is
  UNVERIFIED here) adds a sysfs `aod` file that `bin/aod` writes if it exists. Without it AOD is the dim
  full-power panel. The power key is never touched by it: with `aod` off nothing
  changes. Measure: unplug USB, `cat /sys/class/power_supply/qcom-battmgr-bat/current_now` (uA, sign depends on the
  driver) after 60 s for each state: screen on, dpms off, AOD.
- Screen off: `~/phone/bin/hypr dpms off`, on: `~/phone/bin/hypr dpms on`. The power key
  script `bin/power-key` also locks the shell first.
- Panel TE watchdog (`/usr/local/bin/phone-te-watch`, started by `phone-te-watch.path` whenever the screen turns
  on): every 15 s while lit it checks that the DPU's TE (`rd_ptr`) interrupt count moves while a
  vblank waiter is registered (`/sys/kernel/debug/dri/1/debug/core_irq`). A stall that holds for about 3 s is
  logged to `/var/log/phone-te-stall.log` and the kernel log, then recovered once by a full modeset (Hyprland DPMS
  off and on, about 1 s black; `phone-screen` is not touched, so the phone does not lock). If TE still does not
  move, the owner gets a notification to restart. At most one try per screen-on and three per boot. Stalls were
  seen only on 2026-10-16 (kernel #86); the recovery path is tested with fakes (`port/tools/test-phone-te-watch.sh`),
  not yet on a real stall. Check: `grep -c 'TE stalled' /var/log/phone-te-stall.log`, `dmesg | grep phone-te-watch`.
- Auto-rotate: apps rotate, the home screen (workspace 1) always stays portrait. See Sensors.

## Touch

The controller is bound by `synaptics_tcm_spi` (input "Synaptics TouchComm Touchscreen", /dev/input/event2). It has
no panel-follower or blank hook: it keeps reporting touches with the panel off (dpms off or AOD) and only changes mode
in system suspend (deep sleep, or low-power wake gesture mode when the DT node has `wakeup-source`, which then reports
`KEY_WAKEUP` for a double tap). The ovaltine DTS sets `wakeup-source` on it (kernel #57), so its own double tap gesture
can wake a suspended phone (`phone-shell.py` handles the `KEY_WAKEUP`). Double tap to wake (`TapWake`, default on)
reads the touchscreen with python-evdev while the screen is off or in AOD. Pocket check: proximity from `iio-sensor-proxy`
(`net.hadess.SensorProxy`, `ClaimProximity`, `ProximityNear`), UNVERIFIED on the phone.

Touch maps to `DSI-1` (`input.touchdevice.output`). The rotation service sets
`input.touchdevice.transform` together with the panel transform. On-screen keyboard is
`squeekboard`, started by the session.

## GPU

Mesa with freedreno and Turnip. Kernel command line has `msm.enable_preemption=1` (4 rings, 2 s
preempt watchdog via `msm.a7xx_preempt_timeout_ms=2000`) since kernel #120; it was 0 before because ring
preemption once hung the GPU (GMU timeout) on this board. It held under WebGL and tray animations on #120 (0
watchdog hits, 0 GMU errors); patch 0057 adds the watchdog dump and knobs. Power collapse between frames (IFPC):
the try in kernel #126 hit CP faults and was rolled back; #128 carries it behind a default-off knob (patch 0068,
`msm.a730_ifpc`, default 0; in every kernel since, and left off because the CP still faults with it, docs/GPU.md). `mesa-utils` and
`vulkan-tools` are installed: `glxinfo -B`, `vulkaninfo --summary` (needs the Wayland
environment, see docs/RECIPES.md on screenshots for the variables).

Power: the bootloader leaves bandwidth votes on four interconnects. A forced release at a fixed time
made the GPU hang (GMU OOB timeouts), so `ovaltine-sync-state.service` stays disabled; do not enable it. Since
kernel #114 the kernel releases them by itself a few seconds after boot: IPA loads at boot (`ovaltine-modem.conf`
no longer blacklists it), the unusable QCE crypto node is disabled in the DT, and `a730_bw_mode` defaults to 1
(patch 0055, the combination that carried the 38 minute soak). Verified at 62 s on #114: four providers
`state_synced`, DDR at 547 MHz about 99% of an idle window, 0 GMU errors. The `phone-ddr-release` units are gone.
Evidence: `kernel/drafts/gpu-power/ANALYSIS.md`, the maintainer's unpublished notes.

## Wi-Fi and Bluetooth (WCN6855)

- Wi-Fi interface `wlp1s0`, managed by NetworkManager. The MAC is fixed by
  `/etc/NetworkManager/conf.d/30-wifi-mac.conf` (the chip has no MAC in OTP), so DHCP leases
  and the LAN name stay stable. MAC randomization on scan is off (`20-ath11k.conf`) because
  ath11k drops the PCIe link around it.
- Bluetooth address is set at boot by `ovaltine-bdaddr.service` (`btmgmt public-addr`),
  since mainline has no NV address. `bluetoothd` runs with `--noplugin=battery`
  (drop-in `10-no-battery-plugin.conf`).
- Commands: `nmcli`, `bluetoothctl`. Recipes in docs/RECIPES.md.
- Firmware wedge (once on kernel #123: "wmi command N timeout" every second, no traffic while
  NetworkManager says connected): the driver resets the chip itself since #135 (patch 0101). If that does not bring
  it back, `ovaltine-wifi-watch.service` does: it follows the kernel log for WMI timeouts, waits 60 s, and only if
  there were 3 or more in the last minute and the gateway does not answer a ping over `wlp1s0` it unbinds and binds
  `ath11k_pci` (`/usr/lib/ovaltine/ovaltine-wifi-reset`). Never on a timer; at most once per 30 min and three times
  per boot. By hand: `sudo /usr/lib/ovaltine/ovaltine-wifi-reset status|check|reset` (reset refuses a healthy chip;
  docs/TROUBLESHOOTING.md). The rebind was proven on a healthy chip, not yet on a real wedge.

## Audio

- Speakers: two TFA9874 amps (I2C `0x34`, `0x35` on i2c13) on tertiary MI2S RX
  (`TERTIARY_MI2S_RX`, gpio121-124). `0x34` ("Speaker Left", TDM slot 0) is the bottom speaker; `0x35`
  ("Speaker Right", slot 1) is the top amp and the earpiece (measured 2026-10-30: alone it is 30 times louder than
  `0x34` at AMIC1, the mic next to the earpiece, and gives little below 400 Hz). `Speaker Right Profile` receiver
  (kernel #157+) puts `0x35` in the stock handset mode: no boost, attenuated input, about 14 dB under its speaker mode.
  Microphones: WCD9385 analog mics AMIC1 (top, next to the earpiece) and AMIC5 (bottom, next to the bottom
  speaker) over SoundWire (`TX_CODEC_DMA_TX_3`), one stereo `Mic` since 2026-11-01 (ch0 FL AMIC1, ch1 FR AMIC5). ADSP runs AudioReach. Topology firmware is
  `/usr/lib/firmware/qcom/sm8450/SM8475-ovaltine-tplg.bin`, built from linux-msm/audioreach-topology
  b4c1510 plus `kernel/drafts/audio/audioreach-topology-ovaltine-tertiary-mi2s-playback-mfc-and-sense.patch` (an MFC
  converter in the speaker device graph and a speaker sense capture graph, unused until the sense kernel; since
  2026-10-30, kernel #157; the plain speaker version, `audioreach-topology-ovaltine-tertiary-mi2s.patch`, is kept beside it).
- The speaker stream gain is capped at -6 dB by the UCM profile for both MultiMedia1 and 2:
  `stream0.vol_ctrl0 MultiMedia1 Playback Volu` and `stream1.vol_ctrl1 MultiMedia2 Playback Volu` = 4106 (owner's choice, 2026-10-18; until then it was 8192, unity, so no cap at all).
  The value goes unscaled to the ADSP volume module (MODULE_ID_VOL_CTRL 0x0700101B, PARAM_ID_VOL_CTRL_MASTER_GAIN) when the stream starts, and that module reads it as linear Q13
  (AudioReach soft_vol: 8192 = 1 << 13 = unity, 65535 = +18 dB, 4106 = -6 dB, 2590 = -10 dB; checked
  2026-10-18). 8192 is also the q6apm driver's default (`VOL_CTRL_DEFAULT_GAIN`). The control's dB scale in
  amixer is wrong (it shows 1 dB per step); PipeWire does not use it. Speaker protection does not run yet
  (see "Not working yet"), so this cap is the only safeguard and stays until it does. The volume you control is PipeWire's
  software volume on top. Keep it moderate and never play full-scale test tones.
- UCM profile: `/usr/share/alsa/ucm2/conf.d/sm8450/SM8475-ovaltine.conf` includes
  `/usr/share/alsa/ucm2/OnePlus/ovaltine/HiFi.conf` (devices `Speaker` and `Earpiece`, both PCM `hw:<card>,0` and
  mutually exclusive, and `Mic`, PCM `hw:<card>,2`). PipeWire makes two card profiles from it: "HiFi (Mic, Speaker)"
  (priority 8200, the default) and "HiFi (Earpiece, Mic)" (8150); the Earpiece sink only exists while its profile is
  active. Calls switch the amps directly instead (shell/calls.mjs, docs/CALLS.md). Source copies: `port/rootfs/overlay/usr/share/alsa/ucm2/`.
- Sound server: PipeWire with `pipewire-pulse` and WirePlumber. List sinks and sources with
  `wpctl status`; exact node names are UNVERIFIED, read them from that output.
- Microphone gain: the analog gain `ADC1 Volume` (0 to 20) defaults to 0, which left the mic
  about 12 times too quiet for the wake word and dictation. The UCM `Mic` device sets it to 16
  (2026-10-16); `TX_DEC0 Volume` stays 100. Check: `amixer -c 0 cget name='ADC1 Volume'`.
  Changing the gain clicks once in the capture.
- Status: playback works (speakers audible); the microphone records through PipeWire
  (`pw-record`), level tuned for speech at arm's length is UNVERIFIED with a real voice.
- Stereo Mic and echo cancel (2026-11-01, kernel #169): the UCM `Mic` enables ADC1 (AMIC1, DEC0, `SWR_MIC0`) and ADC4
  input INP5 (AMIC5, DEC1, `SWR_MIC1`) at the same gain; a tone on the bottom speaker reads 33 on AMIC1 and 184 on AMIC5.
  The raw stereo Mic stays the default source (the wake word hears both mics mixed; over-the-air wake tests matched the
  old AMIC1-only input). `/etc/pipewire/pipewire.conf.d/60-phone-voice.conf` adds "Voice (echo cancelled)"
  (`phone-voice`: WebRTC echo cancellation against what the speaker plays, noise suppression, high-pass; about 20 dB
  less speaker echo, 9% of a core while recording, nothing while idle), which dictation uses (docs/VOICE.md). Kernel
  #169 carries a guard for an upstream wcd938x bug (an interrupt from the RX SoundWire device read through a missing
  regmap and panicked the phone during an audio restart on 2026-11-01).
  Camera videos record this stereo Mic as 2-channel AAC at 192 kbit/s (shell/camera.mjs, 2026-11-01): left is the top
  mic, right the bottom one, which matches the picture with the phone held landscape, top to the left. Held the other
  way the sides are swapped; the camera does not know how the phone is held while it records.
- Microphones (stock `odm/etc/mixer_paths.xml`): AMIC1 on ADC1 and AMIC5 on ADC4 are the two
  internal mics stock pairs for calls and recording (handset-mic: AMIC5 primary, AMIC1 second),
  and AMIC2 on ADC2 is the USB-C headset mic (with MBHC), not a second internal mic. AMIC4 on ADC3 appears in the
  shared Oplus template (three-mic, tmic, qmic paths) but this phone has no mic there: stock's own policy and factory
  tests use only AMIC1 and AMIC5 (closed 2026-11-21, kernel/drafts/audio/amic4/PROPOSAL-171.md).
  On mainline the WCD's TX port 1 carries ADC1/ADC2 and port 2 ADC3/ADC4. With the HDK mapping both ports share one
  SoundWire master port, so AMIC1 and AMIC5 could not record together; kernel #157 gave port 2 its own master port,
  on data lane 2, which carries nothing on this phone, and kernel #159 (`dts-0005`, port 2 on lane 1) fixed it: they
  record together, see the stereo Mic above. AMIC4 gets bias and power but records only ADC noise: no mic fitted.
- SoundWire power: the LPASS masters (`3210000.soundwire` RX, `33b0000.soundwire` TX), their bus
  devices and the WCD938x slaves autosuspend 200 ms after the last stream (udev
  `85-phone-runtime-pm.rules`; the drivers default to 3 s; the WCD slaves are set again when the sound
  card appears, because their own bind event can come before the codec turns autosuspend on). A master still active when a system
  suspend starts keeps its MCLK on and the SoC gets no deep sleep; phone-idled waits for them
  until the kernel powers them down itself (`kernel/drafts/audio/0003`). The wake word
  listener keeps the TX master active whenever it runs (always while USB is plugged in).
- Shutdown: the sound card teardown took about 20 s (each q6apm memory unmap waited out a 5 s
  timeout although the DSP had answered) and tripped the hypervisor watchdog, so
  `ovaltine-audio-shutdown.service` used to quiesce audio first. Kernel #129 fixes the unmap
  (patch 0079) and the unit is gone; a plain `systemctl reboot` came back in 22 s.

## Battery and charging

Path: `/sys/class/power_supply/qcom-battmgr-bat/`. USB supply: `.../qcom-battmgr-usb/`.

| File | Unit | Note |
|---|---|---|
| `capacity` | percent | |
| `status` | text | Charging, Discharging, Full |
| `temp` | tenths of a degree C | 305 means 30.5 C |
| `voltage_now` | microvolts | the stack reports a per-cell value, about 3.9 V typical |
| `current_now` | microamps | sign depends on direction |
| `cycle_count`, `health` | count, text | may be missing on this driver (the API returns null) |
| `qcom-battmgr-usb/online` | 0 or 1 | charger present |

`capacity` comes from the ADSP gauge's own window: kernel #121 (patch 0063) reports `charge_full_design`
4000000 uAh and `charge_full` 1445000 uAh (learned; model string QCOMMBATT01, cycle_count 5, SOH 100), so the
percent moves about 2.2 times faster than the energy (about 0.086 Wh per percent, 8.6 Wh per 100). Probable cause:
the pack's own gauge learned a short full charge, or the pack has aged to about 60% of its 2400 mAh per cell; not
settled until a full wall-charger cycle. Patches 0064 to 0066 read the stock OEM gauge
package and add the stock handshake (`oplus_gauge_handshake`, `oplus_oem_gauge`, default off): on the 2026-10-18
handshake test ADSP_GAUGE_INIT and SEND_CHG_STATUS were sent and nothing changed in 10 minutes. Patch 0067:
no charging below -10 C or above 50 C, like stock. Low battery: `phone-lowbatt` powers the phone off at 3300 mV per cell (stock's `vbatt_power_off`),
judging the weaker cell with load sag added back (30 mohm x current, at most 120 mV), two reads 10 s apart.
`86-phone-lowbatt.rules` starts it on battery change events under 3.5 V per cell or 15 percent, and in that zone it
arms a 120 s wake timer while discharging; details in docs/CHARGING.md. UPower's `CriticalPowerAction=Ignore`
(`/etc/UPower/UPower.conf.d/50-phone.conf`) keeps the gauge percent from powering the phone off with charge left.
Check: `phone-lowbatt --check`; dry run `PHONE_LOWBATT_DRYRUN=1 phone-lowbatt`; unit tests `port/tools/test-phone-lowbatt.sh`.
The real power-off has not been exercised on the hardware.

Health shown in Settings > Battery (since 2026-10-28): an estimate from the pack gauge's Qmax, the
weaker cell's measured capacity over its 2400 mAh design (`oem_bcc` `qmax_1`/`qmax_2` on
`/sys/bus/auxiliary/devices/pmic_glink.power-supply.0/`, kernel patch 0109; 2256 of 2400 mAh = about 94% on #154),
labelled "About N%" as an estimate. The learned full charge (`charge_full`, 546 to 1445 mAh within days) is not used
for health any more; that is what showed 14%. While the learned full is under 80% of Qmax, Settings adds a "Percent
shown: may read low" row (the percent is remaining over learned full, and the phone powers off by cell voltage, not
by percent). The gauge itself is unchanged; the fix for the percent is the relearn cycle (`kernel/drafts/battmgr/gauge-361/CYCLE-PLAN-311.md`). API fields: `healthPct`, `healthBasis`, `qmaxMah`,
`learnedCellMah`, `percentLow` (docs/API.md).

`GET /api/battery` converts these (temp to C, voltage to V, current to mA absolute value).
`upower -d` also works. Fast charging protocols (SuperVOOC) are not supported; plain
charging is 9 V USB PD at up to 2 A (about 17 W) or 5 V, with the input and charge limits set by
our `qcom_battmgr` (docs/POWER.md, Charging). That is what stock gives every charger that is not
a OnePlus SUPERVOOC one: stock caps PD and QC at 9 V 2 A input and 2 A into the battery, and its
PPS mode runs only with OnePlus adapters through the SC8571 charge pumps (stock DT
`pps_support_third = 0`). The bundled OnePlus charger speaks USB PD, so it gives the same 9 V 2 A
here. Faster means SUPERVOOC through the charge pumps, which stays off (heat and safety, see
"Not working yet"). Not done: QC 2.0 9 V (stock asks QC bricks for 9 V; here they get 5 V 2 A).

USB port: the Type-C controller (UCSI over pmic_glink, `/sys/class/typec/port0`) sets the dwc3
role (`/sys/class/usb_role/a600000.usb-role-switch/role`, reads `device` also without a cable,
because the default is peripheral). On an unplug the VBUS signal to the controller drops, so the
gadget sees it and enumerates again by itself after a replug, in about 2 s (kernel #82, patch
0042: the ADSP firmware does not flag the partner as USB, the driver fills it in). Gadget state:
`/sys/class/udc/a600000.usb/state` (`configured` when a host has set it up, `not attached`
without one). Host mode (OTG): the stock firmware powers a USB device only when the AP asks
(USB property 14 at start, then property 21 on its notifications 0x50 and 0x51); that is the
patch `kernel/patches/0052`, in the kernel since #112 (module parameter `oplus_otg` read Y there). (The OTG booster line
gpio64 in stock's DT belongs to the external boost path; stock uses the PMIC boost on this phone.)
`cat /sys/module/qcom_battmgr/parameters/otg_vbus` is 1 while a device is
powered, and `dmesg | grep otg:` logs attach, detach and the battery check. Not tested with a real USB device
(low priority).

## DSPs

Remoteprocs under `/sys/class/remoteproc/remoteproc*/` (`name`, `state`). The ADSP
carries audio and the battery gauge, the SLPI carries sensors. The in-kernel pd-mapper must
load before `qcom_q6v5_pas` (`/etc/modprobe.d/ovaltine-dsp.conf`), otherwise the battery
shows up late or never. Never unload `qcom_q6v5_pas`, `qcom_battmgr` or `pmic_glink*`; the guard
refuses it. Firmware lives in `/usr/lib/firmware/qcom/sm8475/oneplus/ovaltine/`.

## Sensors

- Everything sits behind the SLPI. The userspace chain is `hexagonrpcd-sdsp.service`
  (FastRPC daemon on `/dev/fastrpc-sdsp`, files from
  `/usr/share/qcom/sm8475/OnePlus/ovaltine`, set in `/etc/conf.d/hexagonrpcd-sdsp`),
  then `libssc`, then `iio-sensor-proxy` (built with libssc, installed from local
  packages). `iio-sensor-proxy` probes once and never rescans, and the DSP registers its sensors late
  (31 s after boot on 2026-10-18), so its drop-in `10-ssc.conf` runs `/usr/local/sbin/phone-ssc-wait` (up to 60 s,
  polls `ssccli` for proximity, magnetometer and light) before it starts. A fixed 20 s sleep lost this race on #115
  and left only the accelerometer. All four sensors at every boot since #117. Sample rates are per client (2026-10-18): the patched
  `iio-sensor-proxy` asks 5 Hz for the accelerometer and compass, other libssc clients ask for their own
  (`requested-sample-rate`, `ssccli --rate N`; floor 1 Hz, at most the top advertised rate). The accelerometer
  advertises 25 to 400 Hz but runs at 5 Hz when asked; `ssccli --rate 100` gets 98 Hz. The old global
  `SSC_MAX_SAMPLE_RATE` cap is gone. `autobright.py` and `rotate.py` claim their sensors again when the
  proxy restarts.
- SLPI crash: remoteproc restarts the SLPI in about 0.3 s, and `/dev/fastrpc-sdsp` goes away and comes back.
  `hexagonrpcd-sdsp` is bound to that device and is started again when it reappears (udev `SYSTEMD_WANTS`), and
  `iio-sensor-proxy` is bound to `hexagonrpcd-sdsp` (stops with it) and upheld by it (`Upholds=`, started again
  whenever hexagonrpcd runs), so the proxy comes back and probes the sensors again
  (`/etc/systemd/system/hexagonrpcd-sdsp.service.d/10-recover.conf`). Before 2026-10-19 BindsTo alone only stopped
  the proxy: after a real SLPI crash (21:29) hexagonrpcd came back and the sensors stayed dead. Checked with
  `systemctl restart hexagonrpcd-sdsp`: proxy back in 4 s, all four sensors.
- Games and SDL: `phone-accel-evdev.service` (`shell/accel_evdev.py`, the phone user) creates an evdev device
  "Ovaltine Accelerometer" (INPUT_PROP_ACCELEROMETER, ABS_X/Y/Z in 1/1000 m/s2 with resolution 9807 units per g, Android axes, flat face up
  Z = +9.8). It starts `ssccli --rate 100` only while something has the event node open (inotify) and stops it on
  close, so nothing runs when idle. Measured 2026-10-30: 97 Hz, 24 MB RSS, 0 ssccli processes idle.
  The same device carries the gyroscope since 2026-11-14 (ABS_RX/RY/RZ, 1000 units per deg/s, range 2000 deg/s,
  Android axes: the layout of the kernel's hid-playstation and hid-nintendo motion devices). The samples come from
  `phone-gyrod` (below), connected only while the node is open; `GYRO_EVDEV_RATE` sets the rate (default 100 Hz, 0
  turns the gyro off). Measured 2026-11-14 on kernel #185 with the phone at rest: accel 90 to 96 events/s per axis,
  gyro 65 to 89 (evdev drops unchanged values), gyro noise under 1 deg/s; CPU while read 15.5% of a core in all
  (phone-gyrod 5.8, accel_evdev 5.7, ssccli 4.0; at 200 Hz 23%), nothing running 20 s after the close. No app is
  known to read the gyro axes yet, and no real game has been checked. The accelerometer resolution is in units per g since
  2026-11-14, as `linux/input.h` asks (it said 1000 per m/s2 before, which read 9.8 times too much).
  Browsers still see no motion sensors: the staged fix is `port/kernel/drafts/iiomotion`.
- Gyroscope (BMI260 behind the SLPI): `bin/phone-gyrod`, socket activated at `$XDG_RUNTIME_DIR/phone-gyro.sock`,
  25 to 400 Hz, rad/s with CLOCK_MONOTONIC stamps; protocol in the file's header. Users: `shell/eis.py`, the camera's
  night metering, and the evdev device above. There is no iio device for it, so iio-sensor-proxy and browsers
  (which read sensors from iio sysfs) do not see a gyroscope.
- udev rule `/etc/udev/rules.d/80-iio-sensor-proxy-ovaltine.rules` tags the accelerometer
  and sets `ACCEL_MOUNT_MATRIX="-1, 0, 0; 0, -1, 0; 0, 0, 1"` (the SSC reports Android axes).
- Works: accelerometer, compass, proximity (TCS3701, near/far) and ambient light. The rear color sensor
  (TCS3408, `ambient_light_rear`) also registers. Light and proximity need SMEM item 130, which the built-in
  `oplus_sensor_devinfo` driver publishes from the `oplus_sensor` DT node.
- Ambient light: the front sensor is a TCS3701 behind the OLED, the SLPI's `wise_light` data type
  (`SSC_LIGHT_DATA_TYPE=wise_light` in the proxy drop-in, patched libssc). Events are lux, sample period (ms),
  clear channel, a counter, 0, about 5 Hz. The DSP applies the factory calibration itself (registry
  `alsps_platform.als.fac_cal`, scale 868.879 from persist) and the DT coefficients (als-factor 110, ir coefs),
  so LightLevel is lux with nothing to scale. Do not use `lux_aod`: it is stock's always-on-display switch and
  reports a state (0 or 1), not lux (the proxy used it until 2026-10-19, so auto-brightness saw "1 lux" and sat
  at its floor). Plain `ambient_light` does not resolve on this firmware.
- The panel's own light reaches the sensor. The DSP has a low and a high brightness algorithm and picks one from
  the brightness the host tells it (stock sends every change: SSC message 1808, `shell/ssclight.py`). Told the
  true level it switches to the high one at DBV 1450 and over-reads in a dark room (216 to 458 lux against 10);
  told 0 it stays on the low one, flat within 10 percent up to DBV 1500 and +31 lux at 3515. Untold (after
  boot or an SLPI restart) the reading follows the screen. Rounds of many such messages ended in an SLPI crash
  (2026-10-19), so only autobright sends one, 0, per screen-on (rate-limited; `"alsBrightnessHint": false` in
  settings.json turns it off). Absolute lux is UNVERIFIED (no light meter), and the low algorithm reads low: in a
  daylit room on 2026-11-18 it gave 9 to 30 lux while a fresh stream without the hint read 136 to 157 in the same
  minute, about the same with the panel black (AOD at level 0). The untold reading has the screen in it only at high
  levels (589 at DBV 3131). Auto-brightness is fitted to the low algorithm's numbers as they come.
- The DSP also reads `/usr/share/qcom/sm8475/OnePlus/ovaltine/socinfo/` (SoC 530, QRD)
  to pick the `waipio_qrd_*` sensor configs.
- Read them: `monitor-sensor` (prints orientation, and compass heading if exposed). It
  talks to `net.hadess.SensorProxy` on the system bus. Do not run two things that claim the
  accelerometer at once without need; `rotate.py` already claims it.
- Auto-brightness (Settings > Display or the control center, `POST /api/display {"autoBrightness": true}`):
  `phone-autobright.service` runs `shell/autobright.py`. Curve: target luminance per lux mapped to DBV through the
  panel's own luminance curve (stock dim-layer table: DBV is far from linear, 50% DBV is about a quarter of the
  light). Since 2026-11-18 (owner: "the screen is often too dim") the base sits on the owner's own slider
  corrections: 0 lux 684, 1 lux 968, 3 lux 1311, 10 lux 2199, 30 lux 2400, 100 lux 2555, 300 lux 2747, 1000 lux
  3049, 3000 lux 3345 (DBV; 3515 is 100%). The first curve gave 807 at 10 lux and 1536 at 100. Fast up, slow down
  (light 15% up for 0.8 s or 25% down for 4 s; ramps of 3 and 0.4 stops a second). It learns: a slider move while
  auto is on (`/api/brightness` writes `$XDG_RUNTIME_DIR/phone-brightness-user`) holds at once (short term, until
  the light changes about 2.5x) and bends the curve around that light level, kept in
  `~/.local/share/phone/autobright.json` (version 2; the old curve's corrections are in `autobright.v1.json`,
  unused). `python3 ~/phone/shell/autobright.py curve` prints the curve, `... reset` clears what it learned
  (restart `phone-autobright` after). HBM outdoors as before (`hbmLux`, still needs outdoor readings).
- Manual brightness survives a reboot: the service also saves the slider level in
  `~/.local/share/phone/brightness-level` and, with auto off, puts it back once per boot (into the AOD or idle-dim
  slot when one holds the level to come back to). Before 2026-11-18 systemd-backlight restored whatever it saw at
  shutdown, usually the always-on display's dark step (400, about 7 nits), and the phone woke at that. Battery saver
  dims to 40% only when it turns on (not on every phone-idled start, which dimmed on each push and boot), never with
  auto on, and its 40% cap holds for the restored level too. phone-idled keeps "saver was turned on automatically" in
  `~/.local/share/phone/auto-saver`, so it still turns itself off at 25% or on the charger after a reboot.
- Auto-rotate: `phone-rotate.service` runs `shell/rotate.py`. It rotates the panel and the
  touchscreen together for `normal`, `left-up`, `right-up` (upside down is ignored). Workspace 1
  is always portrait by design. Disable with `POST /api/display {"autoRotate": false}` (the control center
  Rotation tile toggles the same flag: Auto or Locked, a portrait lock). Landscape apps work (confirmed with Steam).
  A window that opens on workspace 1 is moved to its own workspace by `evict_from_home` in `shell/phone-shell.py`,
  otherwise it would stay portrait (docs/SHELL.md).

## Modem, GPS and NFC

- Modem: off by default to save power (docs/MODEM.md). `sudo phone-modem start|stop|status` loads IPA (already loaded at boot),
  serves the modem's firmware and EFS (`tqftpserv`, `rmtfs` read-only), boots the
  remoteproc and sets it online. Nothing the modem writes to its NV survives a modem
  restart (read-only EFS on purpose). No SIM is fitted, so ModemManager drops the modem
  ("sim-missing"); talk to it over QMI instead (`qmicli -d qrtr://0 ...`).
- GPS: on demand through `phone-locd` (docs/GPS.md). Anything that wants a location (`phone-gnss`,
  Settings > Location, GeoClue clients such as browsers) starts the modem and the GNSS engine over
  QMI LOC (QRTR service 16) and they stop about 20 s after the last client leaves. The engine
  needs three things the modem does not do by itself: clear its engine lock (it boots with every
  client class locked and refuses sessions with status 7), the clock, and XTRA predicted orbits
  (Qualcomm's public files, cached a day in `/var/cache/phone-gnss`). `phone-gnss` prints JSON
  lines (`fix`, `progress`, `sv`, `status`, `nmea` with `--nmea`) and `phone-gnss test` is the
  outdoor test. Fixes seen indoors near a window; the outdoor time to first fix is not measured yet.
- NFC: the NXP SN110T (`/sys/class/nfc/nfc0`, module `nxp_nci_i2c`) answers the NCI
  handshake and polls. `sudo phone-nfc read [SECONDS]` waits for one tag (default 20 s) and
  prints a `tag` line and an `ndef` line with its records (URI, text, smart poster; MIME and
  external types as text when printable; Wi-Fi credentials and binary payloads as a size only).
  It reads NFC Forum Type 2 (NTAG, Ultralight stickers) and Type 4 (ISO-DEP) tags; FeliCa,
  Type 1, Type 5 and MIFARE Classic are detected, not read. A bank or transit card shows up as
  Type 4 with "no NDEF message". Exit 1 when no tag was seen. `poll` and `read` power the chip
  down again when they found it off. The reader logic has offline tests
  (`port/rootfs-plan/tests/test_phone_nfc.py`).
  `sudo phone-nfc info|up|down|poll [SECONDS]` uses the kernel NFC
  netlink API (no neard); `poll` prints `{"type":"tag","uid":...,"protocols":[...]}` for
  each tag held to the back of the phone, then powers down. Reading a real tag has not
  been confirmed yet (needs a real tag). Card emulation and payments are not supported.

## Vibration and flashlight

- Vibration: the PM8350B haptics block drives a 170 Hz linear motor. Kernel module
  `qcom_hv_haptics_mini` (an FF_RUMBLE input device named `qcom-hv-haptics-mini`) plays
  short direct pulses; every play is capped at 150 ms in the driver, and the drive voltage
  (`/sys/module/qcom_hv_haptics_mini/parameters/vmax_mv`, clamped to 3600 mV) follows the
  owner's intensity setting. Do not drive it yourself; ask `phone-hapticd`, which owns it:
  `curl -s -X POST $PHONE_API/api/haptic -H 'Content-Type: application/json' -d '{"pattern":"tap"}'`.
  Patterns: tick, tap, click, press, thud, success, warning, error, notify. Settings:
  `GET/POST /api/haptics {enabled, keyboard, intensity}`. Keyboard vibration comes from
  feedbackd (squeekboard uses it) with the theme `~/phone/feedbackd/phone.json`.
  Strength (2026-12-05; the owner could not feel keys or fingerprint touches): the short primitives are the
  stock FIFO waveforms at `fifo_vmax_mv` (0 = the DT's 9100 mV, the stock level). hapticd's `level_for` plays them at
  0.6 + 0.4 x intensity of that full scale (0.88 at the default 70; was 0.25 + 0.75 x, 0.775), `vmax_for` sets the
  DIRECT_PLAY voltage 1400 + 22 mV per % (2.94 V at 70, 3.6 V cap at 100; was 1000 + 26). The `tick` (keyboard keys,
  the dial pad, small buttons) is stock effect 1 (10 ms, full peak), as `tap` is: it was effect 7, which peaks at 64
  of 127, so it played at half the scale of every other primitive (doubling effect 7 was still too weak for the
  owner). Pop and texture keep effect 7. `success` is tap, click, thud. Fingerprint enrol touches play
  `click`, a stored print `success` (shell/fprint.mjs). Settings > Haptics > Try it has a Key button for the tick.
  Tests: `shell/test/hapticd_test.py`.
- Flashlight: one LED class device, `white:flash-0`, on all four channels of the PM8350C flash
  LED controller (brightness 0 to 255 is 0 to 1000 mA in torch mode, split evenly across the
  channels; group-writable). Stock switches the torch the same way (`led_switch_2`, led-mask
  0x0f). Until 2026-11-17 the device tree drove only channels 1 and 2: the PMIC said they were on
  but nothing lit and the battery current did not move. Now level 80 draws about 100 mA more and
  255 about 450 mA more. The control center has a Flashlight tile. Keep torch levels moderate
  (about 80); the flash (strobe) mode is not used.

## Buttons

The 10T has a power key and two volume keys. It has no alert slider (the ring/vibrate/silent
switch of other OnePlus phones): OnePlus left it out of this model, and the stock software has no
slider device or hall sensor either.

- Power key: bound in `hypr/hyprland.lua` to `bin/power-key`. Screen on: locks the shell,
  goes to workspace 1, turns the panel off. Screen off: turns it on. Held 0.5 s and let go
  before 1.2 s: the voice assistant. Held to 1.2 s: the power menu (Power off, Restart,
  Emergency; docs/SHELL.md). logind ignores long presses (`HandlePowerKeyLongPress=ignore`
  in /etc/systemd/logind.conf.d/10-phone.conf since 2026-11-07; before, its poweroff turned
  the phone off under a held key). With no shell to open the menu, the PMIC's own long-hold
  reset is what is left (set by the bootloader; its hold time is not measured on this phone).
  Without a graphical session, `ovaltine-pwrkey.service` toggles the panel through
  `/sys/class/graphics/fb0/blank`.
- Volume keys: speaker volume through PipeWire (`wpctl set-volume -l 1 @DEFAULT_AUDIO_SINK@ 5%+`
  and `5%-`, capped at 100%; the hardware stream gain is also capped in the UCM profile).
- At boot: Volume Down held = initramfs rescue shell, Volume Up held = rollback to the last
  healthy snapshot (docs/SYSTEM.md).

## Clock (RTC)

The PMIC RTC (`rtc0`, rtc-pm8xxx) keeps counting while the phone is off but from an arbitrary start (it read
1970-01-14 on 2026-10-28) and cannot be set (write-protected). So the clock keeps an offset in a file
(since 2026-10-28): `phone-rtc-offset-save.path` stores `wall - rtc` in `/var/lib/phone-rtc/offset`
after each NTP sync (when it changed by more than a second), `phone-rtc-offset.service` stores it again at shutdown,
and the same unit sets the clock to `rtc + offset` early at boot (`/usr/lib/ovaltine/ovaltine-rtc-offset`). Restore
only moves the clock forward, and refuses when the clock already synced, the RTC reads less than at the save (it was
reset), more than three years passed, or the result is outside 2026 to 2100; NTP corrects small errors later.
Before this the clock started at the last shutdown time until the first NTP sync. Check:
`/usr/lib/ovaltine/ovaltine-rtc-offset status`, `journalctl -b -u phone-rtc-offset`. Unit tests:
`port/tools/test-ovaltine-rtc-offset.sh`. Checked across the #155 reboot (2026-10-28 16:03: moved forward 40 s at
9 s into boot, about 0.7 s from NTP at 54 s). Not yet verified across a real power-off (needs one with Wi-Fi off at
the next boot; the 2026-10-28 note is in the repository's status archive).

## Suspend

Suspend works (systemd uses `s2idle` since 2026-10-17 09:10; a `deep` suspend hung once on battery), and the SoC reaches AOSS sleep, CX
collapse and DDR self-refresh in it since kernel #83 (`/sys/kernel/debug/qcom_stats/{aosd,cxsd,ddr}`
count up per suspend). RTC wake works (`CLOCK_REALTIME_ALARM` timers as phone-alarmd uses, or a
systemd timer with `WakeSystem=yes`; rechecked on battery on kernel #150). Never `rtcwake -m mem`: it
bypasses systemd's s2idle setting and enters `deep` (docs/POWER.md "Owner checks for autoSleep"). The
power key and the touch panel (double tap) are armed wake sources; the hand checks are in that section. `systemctl suspend` is
allowed by the guard. The shell wraps each agent turn in `systemd-inhibit --what=sleep:idle`, so
the phone stays awake while you work. Measurements and the resume hook: docs/POWER.md "Suspend
results".

Screen timeout, doze (suspend after screen off), Battery saver, the charge limit and the power
measurement procedure are in docs/POWER.md (`phone-idled`, `bin/power-profile`, `bin/power-sample`).
The device tree has `wakeup-source` on the touch controller (double tap to wake from suspend).

## Not working yet

| Item | Why |
|---|---|
| Cameras | All four work through libcamera 0.7.2 and its software ISP (`cam -l` lists four) and the Camera app. Open: daylight colour and exposure check, main full-rate modes, no hardware ISP. GNOME Snapshot shows a black preview and is hidden. Details and known problems: docs/CAMERA.md |
| Cellular service | The modem boots and answers QMI (the first start of a boot no longer crashes since patch 0059), but there is no SIM in the phone, so no calls, SMS or mobile data. Low priority by the owner's decision. ModemManager needs a SIM to accept the modem |
| Fingerprint | Works but new: the JIIOV JV0301 under-display sensor, through qcomtee and fpjvd (its capture and matching run in a TrustZone app). Enrol in first-boot setup or Settings > Security, unlock from the lock screen and the always-on view. The old reset on the first verify was closed on #188; calibration and tests are from one phone so far (HARDWARE-GAPS.md, Fingerprint). Enrolment confirmed by the owner in 8.2 first-boot setup on 2026-12-05; the finger then unlocked the lock screen; the per-touch haptic is too weak to feel. Not tried: a finger at sudo or polkit prompts. The PIN is always the backup |
| Fast charging | SUPERVOOC (150 W) runs through the ADSP and two SC8571 charge pumps under OnePlus's own driver; not pursued (heat and safety risk). Plain charging only, at stock's non-SUPERVOOC rates (Battery and charging). The charge limit works since kernel #96 (docs/POWER.md) |
| External display | Not possible: the USB-C port is USB 2.0 only (OnePlus spec sheet), so there are no SuperSpeed pairs to carry DisplayPort; OnePlus's own DT parks the USB 3 lane select pin. Wireless casting would be the way to a TV or monitor |
| Alert slider | Not on this model (Buttons) |
| Speaker protection | Not done; the UCM gain cap (4106 = -6 dB on both MultiMedia1 and 2, Q13 where 8192 is 0 dB) stays. Stock does not use the amps' CoolFlux DSP (the container has no DSP firmware): it runs NXP SpeakerBoost as two Hexagon modules on the ADSP (`libtfadsp_rx/tx.so`, AMDB ids 0x1700B911/12) with current sense from the amps on tertiary MI2S and Re (6.000 / 6.046 ohm) kept in each amp's MTP. Proven on kernel #125 (2026-10-18): AudioReach AMDB registers and loads both modules into the ADSP from mainline over the existing GPR link (probe module `audio-protect/kmod/amdbprobe`, register status 0, load error 0), once a FastRPC `adsprpcd audiopd adsp` daemon built from quic/fastrpc serves the stock `.so` files to the audio PD (a root-PD `hexagonrpcd` listener never got the request; an `LD_LIBRARY_PATH` fix for `libadsp_default_listener.so.1` cured the daemon's crash loop). The stock ACDB (decoded for numbers only, `audio-protect/acdb_nxp.py`, 2026-10-18) gives the rest: the control link (tx 0x425c port 0x80000000 to rx 0x425b port 0x80000000, intent 0x08001231) and the 15 rx parameters 0x1800B920 to 0x1800B93F, each an NXP DSP message, among them the loudspeaker model, the SpeakerBoost algorithm parameters, DRC and EQ in three use-case variants. Missing on the kernel side: control links in the topology and graph open, a set/get parameter kcontrol, AMDB load before graph open (`audio-protect/SUPERVISOR.md`). The sense capture series (32 bit TDM slots, `TERTIARY_MI2S_TX`, `kernel/drafts/audio/SENSE-TEST-PLAN.md`) is drafted and waits for a kernel. Logs: the maintainer's unpublished notes |
| USB host mode | Patch 0052 (qcom_battmgr USB host VBUS) is in the kernel but untested with a real device |
