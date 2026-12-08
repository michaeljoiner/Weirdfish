# packages

Arch Linux ARM packages rebuilt or patched for the phone, as PKGBUILDs and patches. The image build installs the
built packages; the binaries are not in this repository. Build each with `makepkg` on aarch64 Arch Linux
(`libcamera/build-in-arch-container.sh` shows how in a container).

| Package | Why it is here |
|---|---|
| `hyprland` | The compositor, with the phone's patches |
| `libcamera` | Camera support and tuning for the 10T's four cameras |
| `libssc`, `hexagonrpcd`, `iio-sensor-proxy` | Sensors through Qualcomm's sensor hub on the sensor DSP |
| `libfastrpc` | Calls to the DSPs |
| `rmtfs`, `qrtr`, `tqftpserv` | The modem's file and message services |
| `mmsd` | MMS |
| `voltd` | VoLTE |
| `steam` | The Steam launcher for arm64 |
| `gtk2`, `libjxl0.12-compat` | Rebuilt for aarch64 for apps that need them |

Each package retains its upstream licence; project modifications carry the same licence ([NOTICE](../NOTICE)).
10T-specific versus generic packages are categorised in [docs/PORTING.md](../docs/PORTING.md).
