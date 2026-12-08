# Corresponding source

The phone images of the OnePlus 10T Linux port contain software under the GNU General Public License (the Linux kernel,
BusyBox, and other packages) and the GNU Lesser General Public License (libcamera and others).

Every image release ships with its complete corresponding source, published in the same place and at the same time as
the image, as `ovaltine-source-<date>.tar` (GPL-2.0 section 3(a): the source accompanies the binaries, so no written
offer is made). If you got an image without its source tarball, take both from the project's release page instead.

What the source package contains (made by `port/tools/gpl-source --build`):

- The kernel tree the image is built on: `https://github.com/japq7s/linux-sm8450-mainline` branch `senna-7.3` at
  commit `568f67832bd412ad47d8da3e77be9a835aff9986` (Linux 7.3-rc7 with SM8450/SM8475 base support), plus every patch
  the build applies (`kernel/patches/`), the built-in drivers (`kernel/src/`), the device tree, the kernel
  configuration, the command line and the build scripts, so the same kernel can be rebuilt.
- The initramfs sources and the exact BusyBox version it uses, with where that version's source is.
- The build recipes and patches of the packages this port changes or builds itself: Hyprland, libcamera,
  iio-sensor-proxy, libssc, hexagonrpcd, qrtr, rmtfs, tqftpserv.
- Every other package in the image is unchanged from Arch Linux ARM; its source is the one Arch Linux ARM publishes for
  that package version (the phone lists versions with `pacman -Q`).
- The voice assistant's speech engine (`assistant/`): the prebuilt sherpa-onnx v1.13.8 the image ships links
  espeak-ng (GPL-3.0) into `libsherpa-onnx-c-api.so`, so the package holds the sherpa-onnx v1.13.8 source and the
  espeak-ng commit it builds (`ed530aa`), both checked against pinned sha256 sums.

Not included: the Qualcomm and OnePlus firmware (proprietary, see `NOTICE`).

Steps for the person publishing an image:
1. Build the image from a clean tree (`port/build.sh`, `port/rootfs/release.sh --build`).
2. Run `port/tools/gpl-source --build` from the same tree.
3. Upload its `.tar` in the same release as the image, every time. An image must never be published without it.

## Voice assistant files in the image

So the wake word ("Hey <name>") and the voice replies work on first boot with no download, `rootfs/build-rootfs.sh`
runs `assistant/build.sh` in the image tree. Everything goes to `~/.local/share/phone/assistant`, every download
is checked against `assistant/pins.sha256`, and the downloaded archives are not kept in the image. Sizes are the
download and the unpacked size; the image's btrfs compresses with zstd. Licences in detail: `assistant/README.md`.

| What | Download / unpacked | Licence |
|---|---|---|
| sherpa-onnx v1.13.8 linux-aarch64-shared-cpu (libraries, command-line tools; onnxruntime 1.28.2 inside) | 28 MB / 78 MB | Apache-2.0; onnxruntime MIT; espeak-ng GPL-3.0 (source above) |
| Wake word model sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01 | 18 MB / 20 MB | Apache-2.0 |
| Recognizer sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8 | 103 MB / 138 MB | CC BY 4.0 |
| Pocket TTS int8 (default voices) | 98 MB / 203 MB | CC BY 4.0 (Kyutai) |
| Piper voice vits-piper-en_US-kristin-medium (Kristin, and the wake check's near-miss samples) | 67 MB / 82 MB | public domain recordings (LibriVox), Piper MIT; espeak-ng-data GPL-3.0 |
| Pocket voice clips caro_davy, peter_yearsley, stuart_bell / alba-mackenna announcer (cut to 10 s) | 3 MB / 2 MB | CC0 / CC BY 4.0 (kyutai/tts-voices) |
| phone-voxd, phone-pocketd (built from `assistant/helper`) and the onnxruntime headers they use (`assistant/ortinc`) | | MIT (this port; headers MIT, Microsoft) |

About 520 MB unpacked in all. Not shipped: Alba's english_2026-10 voice model, which has no download (it is exported by
hand, `assistant/README.md`); until it is on the phone the assistant offers Caro instead of Alba.
