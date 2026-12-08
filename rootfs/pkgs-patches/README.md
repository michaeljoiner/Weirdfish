# Patches for packages built on the phone (rootfs/pkgs)

The Angelfish browser patches and PKGBUILD are not here: they live in `port/packages/angelfish/` (see its README.md).

- `libssc-light-data-type.patch`: `SSC_LIGHT_DATA_TYPE` picks the SSC data type
  for libssc's light sensor (default "ambient_light"). The OnePlus 10T publishes
  its under-display light sensor as "lux_aod". Applied in the AUR libssc-git
  PKGBUILD's prepare(); the built package is in pkgs/libssc-git/.
- `libssc-max-sample-rate.patch`: retired 2026-10-18, kept for history. It added `SSC_MAX_SAMPLE_RATE`, one
  cap for every libssc client (5 Hz in the iio-sensor-proxy drop-in; 940 to 440 ms CPU and 1,486 to 296 wakeups
  a minute with the accelerometer claimed, 2026-10-17). Replaced by per-client rates, both in `port/packages/`:
  `libssc/libssc-sample-rate.patch` (pkgrel 4: writable `requested-sample-rate`, floor 1 Hz, capped at the top
  advertised rate, `ssccli --rate`) and `iio-sensor-proxy/` (asks 5 Hz for the accelerometer and compass).
  Measured 2026-10-18 on #131: iio-sensor-proxy with the accelerometer claimed 5 wakeups a second and 540 ms CPU a
  minute (same as the cap); a direct client at `--rate 100` gets 98 Hz. Do not clamp up to the lowest advertised
  rate: the accelerometer advertises 25 to 400 Hz but runs at 5 Hz when asked (pkgrel 3 did, 26 wakeups a second).
- `rmtfs-oplus-nvbk.patch`: serve the OnePlus modem NV backup partitions
  (`/oem/nvbk/static` = oplusstanvbk_a, `/oem/nvbk/dynamic` = oplusdycnvbk).
  Without them the modem's watchdog fires 40 s after boot ("DOG detects
  stalled initialization"). Applied in the AUR rmtfs PKGBUILD's prepare().
