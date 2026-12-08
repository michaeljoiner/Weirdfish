# libcamera (patched build)

Arch's libcamera 0.7.2-4 rebuilt on the phone with our patches. Installed: `0.7.2-4.7` (patches 0001-0011,
built 2026-10-18 09:47 in `/var/tmp/libcamera-47` with `nice -n 19 makepkg -fC`, about 4 minutes, installed 10:03; its
packages stay there for a rollback). The PKGBUILD is at `0.7.2-5` (4.9 plus isp's 0016/0017, hardware ISP path off unless a `capture_entity` is configured; before that `0.7.2-4.9`, patches 0001-0015: lux-keyed tuning, cheaper
statistics on big frames, packed raw caps in GStreamer for zero shutter lag, no libcamerasrc spin next to a raw
stream); 4.8 (0001-0014) was built in `/var/tmp/libcamera-48`, 4.9 builds in `/var/tmp/libcamera-49`; neither is
installed yet. The dev tree for quick shader and IPA tests is `/var/tmp/camlab` (it
carries 0012-0015). Docs: `phone-seed/docs/CAMERA.md`.

## 0.7.2-6 (2026-10-27, packaging lane): hardware ISP colour fix, built on the Mac, not installed

PKGBUILD `pkgrel=6`: the 0.7.2-5 set plus **0017 v2** (the IFE applies white balance before the black level, so each channel
reaches the BLS with black x gain; v2 subtracts the smallest pedestal in the BLS and the rest through the CCM offsets,
clamped to -255..255, CCM always sent: fixes the magenta cast of #453) and **0018** (the IPA's tone curve as the IFE gamma
LUT, kernel 0124, plus an "IFE params" debug line). The hardware path is still off unless `capture_entity` or
`LIBCAMERA_SIMPLE_CAPTURE` is set. The v1 of 0017 is kept in `isp-drafts/superseded/`. Isp's kernel 0008 (CCM offsets fit the
register) is a kernel patch: `kernel/drafts/isp/0008-*`, applies to the last built camss tree, rides the next kernel.

Built in an arm64 Arch container on the Mac (`build-in-arch-container.sh [test]`, run through `tools/mac-heavy`): the phone's
`ovaltine-rootfs` volume as a read-only lower layer, makedepends in a scratch overlay, `makepkg -fC`. About 4 minutes, scratch
under 3 GB (volume `camb-work`, removed afterwards). Packages: `port/out/libcamera-0.7.2-6/` (four `.pkg.tar.xz`,
`SHA256SUMS`), built against gcc 16.1.1, the repo's libpisp 1.5.0 and libyuv r2921. All four must be installed together (the
IPA is signed per build).

Unit tests (`-D test=true`, no devices, in the container): 43 pass, 1 expected fail, 34 skip (need vimc or a media device),
and 4 fail for reasons of the container, not the patches: `process_test`, `unixsocket_ipc`, `log_process` (`fork: Operation not
permitted`) and `v4l2_compat_test` (python `packaging` missing). The tests do not cover the simple pipeline handler or the
hardware ISP path; those were tested on the phone.

Tuning: `tuning/simple-lux/` now holds the stock-derived v2 files (illuminant labels fixed, derived from
the stock camera tuning); the previous set is `tuning/simple-lux-v1/`. They are not in the pacman packages
(install to `/etc/libcamera/ipa/simple/`).

| File | What |
|---|---|
| `PKGBUILD` | Arch's recipe trimmed for the phone: pipelines `simple,uvcvideo`, IPA `simple`, no docs, Python bindings, qcam, lc-compliance or tests, `-D werror=false` (GCC 16 trips `-Warray-bounds` in `log.cpp`); `pkgrel` 4.7 (was 4.1 when written) |
| `0001-ipa-libipa-camera_sensor_helper-Add-OV08D10-helper.patch` | camera sensor helper for the OV08D10 (analogue gain 128 = 1x, linear). Without it the software ISP's AGC works in raw gain codes, one code per step, and takes seconds to react |
| `0002-...debayer_egl-Invalidate-CPU-caches-of-the-output.patch` | the GPU debayer syncs the CPU caches of its output. Not the cause of the zero frames (that was the kernel's `CONFIG_DMABUF_DEBUG`, off since kernel #80), kept because a CPU reader needs it |
| `0003`, `0004`, `0005` | sensor helpers and properties for the S5K3P9 (front), IMX766 (main) and OV02B10 (macro) |
| `0006-software_isp-Add-lens-shading-correction.patch` | `LensShading` algorithm in the simple IPA and a post-gamma multiply in the CPU debayer (`tuning/`). 4.5 fixes a crash of 4.4: `DebayerCpu::configure` never sets the output pixel size |
| `0007-ipa-simple-Faster-AGC-...` | simple IPA auto exposure: up to one stop per statistics run (stats come every 4th frame), exposure time first then gain; controls `ExposureValue`, `AeEnable`, `ExposureTime`, `AnalogueGain` (a starting exposure for a new pipeline, or a fixed one) |
| `0008-software_isp-debayer_egl-Lens-shading-correction.patch` | the `LensShading` table in the GPU debayer (17x13 RGBA texture, gain = 1 + 7 x value, linear light before the CCM) |
| `0009-software_isp-debayer_egl-10-bit-MHC-quad-box-downscale.patch` | new fragment shader `bayer_10p_hq.frag` for CSI-2 packed 10 bit: all 10 bits, Malvar-He-Cutler demosaic at 1:1, an average of 2x2 Bayer quads when shrinking 1.5x or more, dither. `LIBCAMERA_SOFTISP_HQ=0` selects the old shader |
| `0010-ipa-simple-Chromaticity-vote-white-balance.patch` | `SwIspStats` gets a 32x32 log2(R/G), log2(B/G) histogram; `Awb` votes among the illuminants of the tuning's `locus`, `fluorescent`, `cct` (stock grey points), smoothed, warm light corrected by `strength` at 2800 K easing to full at 5000 K. Without a `locus` key it is the old grey world |
| `0011-sensor-LIBCAMERA_SKIP_LENS-keep-the-lens-closed.patch` | with `LIBCAMERA_SKIP_LENS` set, libcamera does not open the lens subdev of a camera (it powers the voice coil for the life of the process) |
| `0012-ipa-simple-Lux-keyed-tuning-tables.patch` | tables keyed on scene brightness as in the stock tuning: `Agc` computes a lux index (1.03x steps of exposure time x gain above `luxIndexBase` 20 us, plus the stops auto exposure is short when at its limits); lens shading by lux index and colour temperature (flat in the dark, so corner noise is not amplified), CCM sets by lux band, the stock output curve as a 257-point LUT in the GPU debayer (only while `Gamma` is the default 2.2), black level by analogue gain (`BlackLevel: gains, levels`). Linear blends between ranges. The GPU lens shading texture codes gain as 2^(3 v). Files without the new keys behave as in 4.7 |
| `0013-software_isp-swstats-Fewer-lines-on-big-frames.patch` | statistics read one line pair in four (not every other pair) on frames over 2000 lines: about 25 ms less CPU per stats run on 12 MP |
| `0014-gstreamer-CSI-2-packed-10-bit-Bayer-caps.patch` | `SxxxxX10_CSI2P` as `video/x-bayer,format=xxxx10p` in libcamerasrc, so a pipeline can carry the raw stream next to the processed one (the Camera app's zero shutter lag). The formats must be in both `format_map` (as encoded) and `bayer_map`: the first version had only `bayer_map`, and the raw pad then got empty caps and failed to negotiate |
| `0015-gstreamer-Do-not-spin-when-one-pool-is-empty.patch` | libcamerasrc checks every pad's pool before it takes a buffer for a request. Before, with the raw stream next to the processed one, the task took a processed buffer, found the raw pool empty (raw buffers sit in the queue and appsink), put the buffer back, and that refill woke the task again: a spin of about 30% of a core (task thread, 2026-10-18 19:48). With it, the ZSL preview costs 59% of a core against 124% (zsltest, full mode, 30 fps) |
| `0019-ipa-simple-Manual-white-balance-AwbEnable-ColourGains.patch` | `AwbEnable` and `ColourGains` in the simple IPA's Awb (camera4 lane, 2026-10-29). Built as `0.7.2-5.1` in `/var/tmp/libcamera-51` (the -5 set plus 0019, PKGBUILD pkgrel 5.1 there) and installed on the phone 21:06; the rollback is `/var/tmp/libcamera-49/*.pkg.tar.xz` (0.7.2-5). The repo PKGBUILD (pkgrel 6, with 0017 v2 and 0018) does not list 0019 yet: add it and bump to 7 when -6 is built |
| `0023-software_isp-ipa-simple-Meter-whole-frame-gamma-encoded-highlight-guard.patch` | camera lane, 2026-11-07, `0.7.2-9` (0001-0020 + 0023; 0021 and 0022 stay unpackaged). The GPU debayer's statistics window was the output size at (0, 0), so the downscaled preview metered 12% of the frame: now the whole input frame, with fewer sampled rows on big frames. The AGC bins the histogram on gamma 2.2 encoded values (the MSV target was 50% linear, 1.5 stops over middle grey). `SwIspStats::clipped` and a highlight guard (over 5% clipped lowers exposure, over 2% holds it). Built on the phone in `/var/tmp/libcamera-9`; rollback: the 0.7.2-8 packages in `/var/tmp/libcamera-7` |
| `0024-ipa-simple-awb-Start-from-the-locus-near-4500K.patch` | camera lane, 2026-11-07, `0.7.2-10` (installed 16:30): the AWB starts from the tuning's locus point nearest 4500 K instead of unity gains, so the first frames are not green (main, frame 1: G/B 4.26 before, 1.09 after) |
| `0021-camfocus-...keep-links-on-unused-source-pads.patch` | packaged 2026-11-07 as `0.7.2-11` (camera lane): links on source pads the pipeline does not use stay, so the PD link (`msm_csid0` pad 2 to `msm_vfe0_rdi1`) set before the main camera starts survives its configure |
| `0025-pipeline-simple-Honour-the-sensor-configuration.patch` | `0.7.2-12`: the simple pipeline ignored `sensorConfig` (libcamerasrc `sensor-config`) and always took the smallest sensor mode that covers the streams; it now takes the mode of the requested size when that mode can produce them (the main preview on the 4096x3072 mode, the only one with PD data) |
| `0026-pipeline-simple-LIBCAMERA_SIMPLE_PAD_FORMAT.patch` | `0.7.2-13`: `LIBCAMERA_SIMPLE_PAD_FORMAT="msm_csid0:2=msm_vfe0_rdi1:0"` gives a source pad the format of a sink pad after configure. Configuring CSID0's sink copied 4096x3072 onto pad 2; with RDI1 at 4096x768 the image then failed to start ("Failed to start media pipeline: -32") |
| `0027-ipa-simple-agc-Gentler-highlight-guard-with-a-floor.patch` | `0.7.2-14` (installed 2026-11-07 18:06): the 0023 guard holds at 4% clipped samples, lowers at 8%, and never more than 0.6 bins under the target |
| `0028-ipa-simple-awb-Weight-the-chromaticity-vote-by-brightness.patch` | `0.7.2-15`: each pixel votes for the white point with its brightness, so big yellow walls and wooden floors no longer pull the white balance warm (3965 K for a 5200 K room against an iPhone reference) |
| `0022-pipeline-simple-Scale-on-the-Qualcomm-CAMSS-IFE.patch` | `0.7.2-16` (isp lane's draft): on the IFE pixel path the stream size is set on the VFE pixel subdev (compose and crop), so the IFE writes 720x540 instead of the full frame; needs kernel 0147 (in #177) |
| `0029-pipeline-simple-LIBCAMERA_SIMPLE_MAX_FRAME_US-sets-the-sensor-frame-length.patch` | `0.7.2-16`: at configure the sensor's vertical blanking is set for LIBCAMERA_SIMPLE_MAX_FRAME_US (night bursts: 333 ms frames instead of the 33 ms default), or back to the driver default without it |
| `0030-ipa-simple-Take-the-line-duration-from-the-configured-sensor-mode.patch` | `0.7.2-17`: the soft IPA takes its line duration from the sensor mode at configure, not at camera creation (IMX766: a 2048x1536 capture after the 4096x3072 preview converted ExposureTime with 10.52 us lines instead of 4.94 us, 1.1 stops dark, and reported exposures 2.13 times too long) |
| `0031-pipeline-simple-Report-the-IFE-YUV-output-as-sYCC.patch` | `0.7.2-17`: IFE YUV streams are reported as sYCC (BT.601 full range, what the IFE's colour transform writes) instead of accepting GStreamer's SMPTE170M, so IFE recordings are no longer flagged TV range |
| `0032-pipeline-simple-Disable-leftover-links-on-unused-source-pads.patch` | `0.7.2-17`: setupLinks() disables leftover links on unused source pads except those named in LIBCAMERA_SIMPLE_PAD_FORMAT (the phase detection link); a leftover link failed the next capture through the same CSID at STREAMON with EPIPE (front after IFE: `msm_csid0:4 -> msm_vfe0_pix`; IFE after front: `msm_csid0:1 -> msm_vfe0_rdi0`) |
| `0033-ipa-simple-awb-Curved-mired-spline-lux-prior-D65-warm-adaptation.patch` | `0.7.2-18`: the white balance vote on a mired spline through the locus, lux index prior, tight tint clamp, warm partial adaptation towards 5500 K, bounded brightness weight in the CPU and IFE statistics |
| `0034-ipa-simple-awb-Illuminant-posterior-tint-lens-shading-ambient.patch` | `0.7.2-19`: white balance moves to `awb_core.{h,cpp}`: score over (mired, tint) candidates with brightness, ambient sensor and tint priors, confidence weighted tracking with a pan hold, true kelvin for `Ccm` and `LensShading`, no grey world fallback. Statistics: the colour shift of the lens shading correction is taken out per sample (`SwStatsCpu::setLensShading`, called by both debayers; `LIBCAMERA_SIMPLE_AWB_RAW_SHADING=1` switches it off), bins carry centroids and brightness, pixel values keep their fraction. `LIBCAMERA_SIMPLE_AWB_AMBIENT=<file>`: the ambient colour sensor's latest reading as `phone-cct` prints it, used while fresh (3 s). Built 2026-12-03 on a plain Arch Linux ARM base (`make-base-volume.sh`, `ROOTFS_VOL`), not on the phone's rootfs volume (its glibc, gcc-libs, gnutls, libpisp, libyaml, libunwind, libelf and systemd-libs versions equalled the phone's that day; the phone had libcamera 0.7.2-8): `out/libcamera-0.7.2-19/`. Built with `MAKEPKG_EXTRA=--skipchecksums`: the sha512 of 0020 and 0022 in the PKGBUILD do not match the files in the repository (both apply cleanly). Not installed, not tried on the phone |
| `make-base-volume.sh` | a plain Arch Linux ARM base in a docker volume for `build-in-arch-container.sh` on a build host without the `ovaltine-rootfs` volume (`ROOTFS_VOL=alarm-base`) |
| `tuning/` | tuning file generator and the files (README there) |
| `camtest*.sh` | the test scripts used on 2026-10-16 (run as root under the phone lock) |

The stock Arch build already has the `simple` pipeline handler and the software ISP (`pipelines=auto`
builds `simple` on every architecture, libcamera `meson.build:224`), so the stock packages work too,
only with slow auto exposure.

Build on the phone (as the phone user, about 4 minutes with `-j 4`, niced; the work dir is `/var/tmp/libcamera-49` for 4.9,
with the git clone copied from `/var/tmp/libcamera-47` so makepkg does not fetch it again). Use `-C` after changing a
patch: makepkg keeps the old checkout, and a patch that adds a file then fails with "already exists". The build can run
detached: the maintainer's unpublished notes in the port tree starts it as the transient unit `camapp-lc48` (Nice 19, idle IO).

    nice -n 19 makepkg -fC
    sudo pacman -U libcamera-0.7.2-4.9-aarch64.pkg.tar.xz libcamera-ipa-0.7.2-4.9-aarch64.pkg.tar.xz \
      libcamera-tools-0.7.2-4.9-aarch64.pkg.tar.xz gst-plugin-libcamera-0.7.2-4.9-aarch64.pkg.tar.xz

Rollback: the same `pacman -U` with the four 4.7 files in `/var/tmp/libcamera-47`. Lux-keyed tuning files
(`tuning/simple-lux`) have the same algorithm names as `simple-lsc` and keep the old keys, so 4.7 should read them
as before (UNVERIFIED on the phone); install the package first, then the tuning files.

`/etc/pacman.conf` has `IgnorePkg = angelfish libcamera libcamera-ipa libcamera-tools gst-plugin-libcamera`.
Before removing them from that line, check the new upstream release has an `ov08d10` entry in
`src/ipa/libipa/camera_sensor_helper.cpp`.
