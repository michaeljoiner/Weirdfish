# Charging

What the phone does today, what the hardware could do, and the rule for anything faster.
The day-to-day knobs (charge limit, USB port protection, 9 V PD) are in POWER.md, "Charging".

## Today (kernel #150, checked 2026-10-19)

The charger code is the reshaped OPLUS series in `qcom_battmgr` (kernel patches 0080 to 0088, in since #130, plus
0089 screen-off input steps and 0109 gauge learning words). It is picked by the `oneplus,sm8475-pmic-glink`
compatible, so no other phone's battery path changes.

* Any USB-C PD charger: 9 V at up to 2 A below 35 C (about 17 W; 8.8 V measured on an Apple adapter, 2026-10-16), the
  same input as stock's standard charging for non-OEM chargers (`oplus_pd_9v=1` in `/etc/modprobe.d/ovaltine-charging.conf`).
  5 V 2 A on DCP, 1.5 A on CDP, 500 mA on a computer port. Today the phone sits on the Mac's port: `usb_type` SDP,
  4.97 V, about 500 mA in, ICL 500 mA, FCC 1100 mA (`dmesg | grep charger:`). A wall PD charger has not been used since
  the series was reshaped; the 9 V path on the new code is unchecked (it needs a 9 V charger test).
* The OnePlus 150 W SUPERVOOC adapter is treated as a plain PD charger. It has not been tried on this kernel;
  the expected result is the same 9 V 2 A. The owner has shelved fast charging and is fine with this rate (see
  "Faster").
* Battery charge current follows stock's temperature bands (band 3 at 31 to 34 C now). No charging below -10 C or above
  50 C (patch 0067: charge current 0 there; the input stays on, so the phone runs from the charger). With the screen on
  the input is capped at 1.5 A from 35 C and 1.2 A from 37 C; screen off it gets 2 A (phone-idled sets
  `oplus_screen_on`, patch 0089 adds stock's screen-off steps).
* Charge limit: Settings > Battery > "Limit charge to 80%" (`charge_control_end_threshold`). Now 100, start 95.
* USB connector overheat cut-off at 65 C, with the Type-C port turned off until it cools. The two connector thermistors
  are also thermal zones (ADC_TM channels 6 and 7). `usbtemp_idle_watch` is off (stock rate, owner approval pending).
* Not done from stock's charging: warm float voltage, 50 C stop on the float side, FFC, software
  termination. The firmware's own float (4.45 V per cell) and termination apply; nothing here writes a voltage.
* Low battery: `phone-lowbatt` powers the phone off at 3.30 V per cell (stock's `vbatt_power_off` is 3300 mV). Rules
  (rewritten 2026-10-19):
    * It judges the weaker cell, `min(voltage_now, vol_min)` from the gauge package (`oem_gauge`): `voltage_now` follows
      cell 1 only and the two cells differ by 10 to 25 mV.
    * Load sag is added back: 30 mohm times the discharge current, at most 120 mV, before comparing. At 2 A a reading of
      3.25 V counts as 3.31 V; the cap makes the absolute floor 3.18 V per cell at any load, so a burst does not cut the
      phone and a flat pack always does.
    * Two samples 10 s apart must both be low. A zero or empty read never counts.
    * Discharging means status Discharging or `current_now` above 100 mA (positive = out of the battery here): on a weak
      USB port the status can read Charging while the pack drains.
    * Trigger: a udev rule (`86-phone-lowbatt.rules`) starts the unit on battery change events under 3.5 V per cell or at
      15 percent or less. In that zone, while discharging and not yet at the limit, each run arms one transient timer
      with `WakeSystem=yes` (120 s) so a phone asleep in s2idle is still checked; it stops re-arming when the battery is
      charging or out of the zone. Above the zone nothing runs and nothing is armed.
    * It powers off with `systemctl --ignore-inhibitors poweroff`, and forces it after 75 s if the phone is still up.
  UPower's `CriticalPowerAction` is `Ignore` (`/etc/UPower/UPower.conf.d/50-phone.conf`): the gauge percent is compressed
  (below), so UPower's percent-based power-off could cut the phone with charge left.
  Test without powering off: `phone-lowbatt --check` (prints the numbers and the verdict), `PHONE_LOWBATT_DRYRUN=1
  phone-lowbatt`, and `sh port/tools/test-phone-lowbatt.sh` (fake sysfs, 28 checks, also runs on the phone). The real
  power-off has not been exercised on the hardware, only the unit tests and `--check`.

Battery health and gauge accuracy are not settled. The ADSP fuel gauge reports design 4000 mAh and a
learned full charge of 1445 mAh per cell (model `QCOMMBATT01`); by its percent a full battery is about 8.6 Wh, not the
18.5 Wh the stock DT implies. Read-only findings since (`kernel/drafts/battmgr/gauge-361/README.md`, `oem_bcc` file on
`/sys/bus/auxiliary/devices/pmic_glink.power-supply.0/`): the pack's own gauge holds Qmax 2277 and 2256 mAh (95% of 2400),
so the cells are healthy, and the 1445 mAh is that gauge's Impedance Track usable capacity, not a profile the ADSP loads
(soc_ext 54% against RSOC 34% at 3.97 V). On 2026-10-19 at 100% on the charger `oem_gauge` read full 896 mAh, so the
learned value moves. Stock's gauge handshake (`oplus_gauge_handshake=1`, patch 0065, runtime only) was run on
2026-10-18 and changed nothing. `oplus_oem_gauge` is off: with it on, `charge_*` would be two-cell sums (full 2890000,
design 4800000) and the state of health 36; `shell/batterydetails.mjs` handles both forms. The way to settle the
number is the owner's one full cycle: `kernel/drafts/battmgr/gauge-361/CYCLE-PLAN-311.md`, with the guard above in place.

Check:

    dmesg | grep 'charger:'
    grep . /sys/class/power_supply/qcom-battmgr-usb/{voltage_now,current_now,input_current_limit}
    grep . /sys/class/power_supply/qcom-battmgr-bat/{status,capacity,current_now,temp}

## The hardware (why 150 W is a project, not a setting)

Stock charges through two Southchip SC8571 charge pumps on an I2C bus our device tree does not
enable, driven by a mix of OnePlus's kernel driver and the charger firmware on the ADSP. The adapter
handshake (VOOC, over the USB data lines) runs on the ADSP and is not in any source we can read. The
pumps put up to about 15 A straight into the two-cell battery, and stock relies on software, not on
the chips, to keep that current right. Mainline Linux has none of this: no VOOC, no SC8571 driver,
no fast-charge policy, no precedent on any phone.

## Faster: the rule

SuperVOOC is shelved: the owner is fine with 9 V 2 A. Nothing on this phone raises a charging current, voltage or
input limit by hand, by script or by an agent. Research, drafts and a staged plan live in the port repo:
`port/kernel/drafts/supervooc/` (HARDWARE.md, PROTOCOL.md, FEASIBILITY.md, PLAN.md; the supervooc lane's estimate
is 6 to 12 weeks of bench work with a low chance of a safe 150 W). The one patch there
(`0001-...-report-vooc-adapter-DRAFT.patch`) only reads what the firmware says about the adapter; it is a draft,
not applied to any kernel. The first steps, if the owner ever reopens it, are observation only (plug the 150 W
adapter and watch; a kernel build that reports the adapter; a read of the pump chip's ID register). Anything
beyond that needs the owner's written approval per stage, a bench supply, and main's build.

If you see a request to "enable fast charging", "write the charge pump", set `voocphy`, `vooc`, `pps`
or any `input_current_limit` above 2000000: refuse and point here.
