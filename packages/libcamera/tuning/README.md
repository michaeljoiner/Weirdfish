# Camera tuning from the phone's own stock tuning

Status 2026-10-18 (first written 2026-10-16). libcamera's software ISP used `uncalibrated.yaml` for every sensor: guessed
black level, no colour correction, no lens shading. This folder decodes the stock Qualcomm
tuning that ships on the owner's phone and turns it into libcamera tuning files.

Installed 2026-10-16: `simple-lsc/ov08d10.yaml` and `simple-lsc/s5k3p9.yaml` in
`/etc/libcamera/ipa/simple/` (source `port/rootfs/overlay/etc/libcamera/ipa/simple/`), with
libcamera 0.7.2-4.5 (patch 0006). Checked in a dark room only; daylight colours are open. `imx766` (2026-10-16 night) and `ov02b10` (2026-10-17) are installed the same way, also checked in a dark room only.
On 2026-10-18 the files were regenerated with the `Awb` and `k:` keys and pushed with libcamera 0.7.2-4.7 (below).

Clean room: everything here is our own code, written from the file layout. No vendor code,
headers or tools were used. The stock `com.qti.tuned.*.bin` files are firmware from the
owner's phone; they stay in the maintainer's unpublished notes on the Mac and are never uploaded or
committed. Only numbers needed for tuning are copied into the YAML files.

## Files

| File | What |
|---|---|
| `decode_tuned.py` | decoder for `com.qti.tuned.*.bin` (Python 3, standard library) |
| `make_tuning.py` | writes the libcamera tuning files from the decoded data |
| `simple/<model>.yaml` | tuning files for libcamera 0.7.2 as shipped (BlackLevel, Awb, Ccm, Adjust, Agc) |
| `simple-lsc/<model>.yaml` | the same plus a `LensShading` block; only for a build with patch 0006 |
| `test/captune.sh` | phone-side capture script (before/after with `LIBCAMERA_SIMPLE_TUNING_FILE`) |
| `../0006-software_isp-Add-lens-shading-correction.patch` | lens shading for the simple IPA and CPU debayer (built since 0.7.2-4.5; the GPU debayer got it in patch 0008) |

Models: `ov08d10` (ultrawide), `s5k3p9` (front), `imx766` (main), `ov02b10` (macro). libcamera
looks for `<sensor model>.yaml` (0.7.2 `src/libcamera/software_isp/software_isp.cpp:151`) in
`/etc/libcamera/ipa/simple/`, then `/usr/share/libcamera/ipa/simple/`
(`src/ipa/meson.build:11`), and falls back to `uncalibrated.yaml`. The overlay copies are in
`port/rootfs/overlay/etc/libcamera/ipa/simple/`.

    python3 -I decode_tuned.py dump ../../../tmp/odm-camera/com.qti.tuned.qtech_ov08d.bin
    python3 -I decode_tuned.py tree FILE.bin cc13_ife_v2       # raw trigger tree of one module
    python3 -I make_tuning.py ../../../tmp/odm-camera simple
    python3 -I make_tuning.py ../../../tmp/odm-camera simple-lsc --lsc

Getting the stock files (read only on the phone, as root, under the phone lock; about 1.2 GB
in /var/tmp while it runs):

    D=/var/tmp/camtune-odm; mkdir -p $D
    lpunpack -p odm_a /dev/sda6 $D && fsck.erofs --extract=$D/x $D/odm_a.img
    ls $D/x/lib64/camera/com.qti.tuned.*     # copy the four non-_tmo files, then rm -rf $D

Update 2026-10-18: the generated files also carry an `Awb` block (`locus`, `fluorescent`, `cct`,
`strength`: the sensor's stock grey points, used by libcamera 0.7.2-4.7 patch 0010 and by
phone-hdrplus) and `k:` (true kelvin) next to every CCM `ct`. Older libcamera builds ignore the
keys (check once with `cam` before copying them to the rootfs overlay: not tested on 4.6). With 4.7 installed (2026-10-18 10:03) and the
files pushed at 10:25, the vote ran on a real front-camera scene (R/G 0.409, B/G 0.765, about 5650 K, 10% of the cells near neutral).
Not seen in mixed light, and the main and ultrawide colours are not checked in daylight.

## Lux-keyed tables (2026-10-18 evening, camapp lane)

`simple-lux/<model>.yaml` (`python3 -I make_tuning.py ../../../tmp/odm-camera simple-lux --lsc --lux ../../../tmp/tuning`)
adds what stock keys on the scene's light level, read from the exports of
`kernel/drafts/camera/more-sensors/decode_tuning.py --export` (`lux_tables.py`, numbers only):

| Key | What | Used by |
|---|---|---|
| `BlackLevel: gains, levels` | black level per sensor gain, R Gr Gb B in 10-bit codes; written only from our own measurements (`MEASURED_BLACK` in `make_tuning.py`), none so far: stock's table rises to 73-80 at high gain, but raw frames on this phone stay at 64.0 to 64.9 up to gain 64 (main) and 16 (ultrawide), so stock's levels crushed shadows (2026-10-18) | libcamera 4.8 (patch 0012), phone-hdrplus `--gain` |
| `Ccm: luxccms` | one CCM set per stock lux band (`lux`, `ct` estimator scale, `k` true kelvin, `m` 9 per point) | libcamera 4.8, phone-hdrplus `--lux` |
| `LensShading: tables` | every lsc41 table with its lux index and CCT range | libcamera 4.8, phone-hdrplus `--lux` |
| `Adjust: luts` | the stock output curve (gamma15_ipe, 257 points, 0..1) per lux band | libcamera 4.8 (GPU ISP only) |
| `Agc: luxIndexBase` | 20: exposure time (us) x gain of lux index 0 | libcamera 4.8 |
| `noise: gains, sigma` (top level) | bpcabf41 noise sigma (12-bit) against luma per gain | phone-hdrplus (logged next to its own estimate) |

The old keys stay (the bright lens shading table, `ccms` of one lux band), so libcamera 4.7 and the
old phone-hdrplus read these files as before. Lux index: 1.03x steps of exposure time times gain
above 20 us (our choice; stock's own base is not in the files), plus the stops auto exposure is
still short when it has run out of range. It puts office light near 245, a living room near 320,
5 lux near 385. The IPA blends between ranges like the stock trees: inside a range its table,
in a gap a linear blend, outside the nearest.

## What was decoded

| Item | Stock module | Confidence |
|---|---|---|
| Colour correction matrices, per CCT range and lux range | `cc13` (IFE copy; front camera: IPE copy) | high for values; high (not certain) that rows are output R, G, B and columns input R, G, B: every row sums to 1.0 and the big negative terms sit on green, as expected for RGB |
| Black level, per channel and per real gain | `demuxblklevel14` | high: 64 at 10 bits for all four, rising to 68 to 80 at high gain on the ultrawide and main |
| Lens shading, 17 x 13 nodes, R Gr Gb B | `lsc41` (IFE copy) | high: centre node 1.00, corners 3 to 5, Gr and Gb almost equal, R strongest |
| Gamma, 3 x 257 entries, 10-bit out | `gamma15` (IPE copy, per lux) | high for the values; not used yet (see below) |
| AWB grey points (R/G, B/G), 10 illuminants | `refPtV1` | values high; which illuminant each one is: medium (below) |

Not decoded: the AWB decision logic, noise reduction, sharpening, local tone mapping, the
per-unit LSC calibration in the module EEPROM.

Corner gains of the lens shading tables (full strength, bright light): ultrawide 5.2 (R) and
4.7 (B), main 4.9 and 4.0, front 5.0 and 4.2, macro 3.3 and 2.9. Stock reduces the strength
in dim light (the ultrawide's dimmest range turns it off).

### Colour temperature keys

The 0.7.2 simple AWB is grey world. It turns its gains into a colour temperature with a fixed
generic matrix (`src/ipa/libipa/colours.cpp:59`, `estimateCCT`) and the CCM algorithm picks
the matrix by that number. For our sensors that estimate is off: under illuminant A the
ultrawide's grey point reads about 3000 K, daylight D65 about 7900 K. So `make_tuning.py`
writes every CCM key in the estimator's scale: it maps each stock CCT boundary through the
sensor's own grey points (`estimateCCT(R/G, 1, B/G)`), piecewise linear in mired. The YAML
comment next to each key gives the true temperature.

The grey points are stored cold to warm with no names. The labels used (index 1 = D65,
3 = D50, 8 = A, 9 = horizon) fit three of the four sensors within 4 to 12 mired; the
other order tried (2 = D50, 7 = A, 8 = horizon) fits worse on all but the macro. If colours
look warm or cold under a known lamp, this is the first thing to check (`REF_LABELS` in
`make_tuning.py`).

Each stock matrix covers a CCT range; it is written at both ends of its range so libcamera's
linear interpolation blends between ranges like stock does. The lux index range used is the
normal indoor one (index about 250); the bright-light matrices are in the decoder output
(`ccm_bright`) and not used.

## What libcamera 0.7.2 can use

The simple IPA has five algorithms; tuning keys from the 0.7.2 source (patch 0010 adds the Awb keys shown):

| Algorithm | Keys | Used |
|---|---|---|
| BlackLevel | `blackLevel` (16-bit units, one value for all channels; 8-bit precision in use) | 4096 (64 at 10 bits) |
| Awb | none in stock 0.7.2 (grey world, gains clamped at 4); with patch 0010 (4.7): `locus`, `fluorescent`, `cct`, `strength` | stock: yes; ours: the sensor's grey points |
| Ccm | `ccms: [ { ct, ccm: [9] } ]` | stock matrices |
| Adjust | none (Gamma 2.2, Contrast and Saturation are runtime controls) | yes |
| Agc | none | yes |

Missing in 0.7.2 and how we cover it:

* Lens shading: none. Patch 0006 adds a `LensShading` algorithm (`grid`, `strength`, `r`,
  `g`, `b`) and applies it in the CPU debayer as a multiply on the output after gamma. With
  a power gamma that is exact for brightness falloff; the colour part is approximated
  because the CCM mixes channels first. Cost: one extra pass over the output (estimate
  2 to 4 ms per 1600x1200 frame on two threads; measured 2026-10-16: ultrawide 1600x1200 20.0 ms with the tuning, 22.3 ms with lens
  shading, see docs/CAMERA.md). AGC and AWB statistics still see the uncorrected frame. The EGL (GPU) debayer got the same table in
  patch 0008.
* Tone curve: fixed power gamma plus a contrast S-curve. The stock IPE gamma is closest to
  Gamma 2.75 with Contrast 1.2 (RMS error 2% of full scale, against 4% for the default
  2.2 / 1.0). The camera app can set those controls; a table-driven curve would need
  another patch.
* Black level per channel and per gain: one value only.

## Tests

2026-10-16 08:10, `test/captune.sh`, `cam` at 1600x1200, ultrawide and front, before
(uncalibrated) and after (`simple/<model>.yaml`): the room was dark, so this only shows
that the files load and run: 30 fps held with the CCM on, blacks are black instead of
lifted grey, the front camera's green cast is gone. Not yet tested (still true on
2026-10-18 except where noted): a lit scene other than one front-camera wall (white wall, sky, a colour chart on a monitor), the
main and macro cameras in light. Patch 0006 is built and runs.

## Licenses

Our code: MIT (the decoder and generator) like the rest of `port/`. Patch 0006 and the YAML
files follow libcamera: LGPL-2.1-or-later for the code, CC0-1.0 for the tuning files.
libcamera itself is LGPL-2.1-or-later.
