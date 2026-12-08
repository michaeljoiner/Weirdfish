# camera-hdrplus: burst photography for the phone camera

`phone-hdrplus` takes a burst of frames from one camera, aligns them, merges them into one
low-noise image and finishes it to a JPEG with EXIF. It is our own implementation of the method
in the HDR+ paper (below), written from the papers, not from Google code. The Camera app
(`phone-seed/shell/camera.mjs`, `phone-seed/apps/camera`) uses it for every photo when
`/usr/local/bin/phone-hdrplus` exists, and falls back to the single-frame still when it does not.
Since 2026-10-18 main, ultrawide and front shoot raw bursts (`hdr.mode: "raw"`, see "The Camera app"); the RGB path below is the fallback.

## Design

Sources: Hasinoff et al., "Burst photography for high dynamic range and low-light imaging on
mobile cameras", SIGGRAPH Asia 2016 (sections 4 to 6); Monod, Delon and Veit, "An Analysis and
Implementation of the HDR+ Burst Denoising Method", IPOL 2022 (noise model, window, merge
details); Liba et al., "Handheld mobile photography in very low light", SIGGRAPH Asia 2019 (night
mode: more frames, motion-aware merge); Malvar, He and Cutler, ICASSP 2004 (demosaic); Mertens,
Kautz and Van Reeth 2007 (exposure fusion). No code was copied from any implementation.

Pipeline (`src/`):

1. Input (`rawio.cpp`): uncompressed DNG (Bayer, 8 or 16 bit, strips or tiles), MIPI CSI-2
   packed 10-bit (`raw10`, what V4L2 and `cam` give for `SBGGR10_CSI2P`), 16-bit little endian
   (`raw16`), or 8-bit RGB (`rgb`: PPM or headerless RGB24, the software ISP's output). Bayer
   frames are stored as 2x2 cells, so each cell is one `v4f` (four floats, one NEON register)
   and every later loop works on the four Bayer planes at once.
2. Reference (`align.cpp`): the sharpest of the first three frames (sum of squared gradients).
3. Align (`align.cpp`): grayscale = sum of the cell, pyramid downsampled by 1, 2, 8, 32. Tiles
   of 16/16/16/8 pixels at half overlap, search radius 1/4/4/4, L2 distance on the coarse levels
   and L1 on the finest. Each tile tries three guesses from the coarser level (its tile and the
   two nearest neighbours) before its local search. Result: an integer shift in cells for every
   16x16 merge tile (8-cell stride), which keeps the Bayer phase.
4. Noise model (`merge.cpp`): per plane, `var = a*mu + b`, fitted from the reference frame
   (8x8 blocks, a 4-neighbour Laplacian residual, 20th percentile per brightness bin, weighted
   line fit). On synthetic bursts the fitted `a` is within 1% of the true value.
5. Merge (`merge.cpp`): raised-cosine windowed 16x16 tiles, 2D FFT (radix 2, on `v4f`), and per
   frequency `A = |D|^2 / (|D|^2 + c*sigma^2)`, `merged += Tz + A*(T0 - Tz)`, divided by N
   (c = 8 as in the paper). Then a Wiener shrinkage with the merged noise level (`--spatial`),
   inverse FFT and overlap-add. Tile rows run on all cores (even rows, then odd rows, so no
   locks). `--simple` swaps in a pixel-domain robust average for comparison.
6. Finish (`finish.cpp`): white balance (DNG as-shot, `--wb`, or grey world on mid-tone cells),
   clip at the lowest channel saturation, Malvar-He-Cutler demosaic, colour matrix (`--ccm`,
   `--tuning` file with a `ccm:` list, or a generic mild matrix), local tone mapping (two
   synthetic exposures of the luminance: one that keeps the 99.7th percentile below white, one
   brighter by up to 5x, 10x at night; Mertens weights; Laplacian pyramid blend; the gain is
   applied to RGB), sRGB, a mild S-curve and black point, +15% saturation, chroma noise
   reduction (box blurs of Cb/Cr, radius from the noise level), luma unsharp mask with a noise
   threshold plus a wide "clarity" mask, rotation, 8-bit.
7. Output (`jpeg.cpp`): libjpeg-turbo, EXIF APP1 written by hand (make, model, software with the
   frame count, date, exposure time, ISO, size).

RGB mode (frames from the software ISP; the Camera app's fallback since raw mode went live on 2026-10-18) runs steps
2 to 5 on R, G, B and skips the colour steps; `--ev` brightens in linear light with a soft
shoulder (night mode uses +0.8). `--tone` (2026-10-17): the burst was shot one stop under the
preview, so the merged frame goes back to linear light (gamma 2.2) and through the same local
tone mapping as the raw path, with the global gain capped at 2.4x, a lighter S-curve and no
extra saturation (the ISP already coloured it). Highlights keep detail, shadows are lifted from
the cleaner merge.

## Speed (2026-11-18, cam lane)

Main camera, 6 x 4096x3072 raw frames, on the phone (nice 10, all cores), two runs each, old package against the new
one: 5.5 and 4.9 s to 3.0 and 3.6 s in total; alignment 1.39 to 0.52 s, finishing 2.8 to 3.4 s to 1.8 to 2.4 s, merge
unchanged (0.49 s). The decoded output is the same (md5 of the djpeg output). What changed:

- The last step (sharpening, colour back to RGB, the turn to portrait, 8-bit) wrote the turned photo row by row, so it
  read six 50 MB source planes down their columns and missed the cache on every pixel: 1.7 s. It now works in 64 x 64
  tiles: 0.4 s.
- `bracket_prepare` went over every frame three times on one core to find the exposure ratios; the 8x8 block means
  are now taken once per frame on all cores (same block sums, same order of addition).
- The finest alignment level's L1 tile distance uses NEON (4 lanes, 4 accumulators). Its values are sums of four
  10-bit samples, so every partial sum is a whole number below 2^24 and the result is exact in any order.
- The exposure fusion's full-size subtract, blend and add run on all cores.
- `-v` prints the time of every finishing stage (`stage ...`) and of the alignment levels.

Digital zoom (`--crop X,Y,W,H`): only that part of each raw frame is read and merged, and the lens shading takes the
matching part of its tables; a 2x crop merges in about a quarter of the time. `--lsc-window X,Y,W,H` (fractions) says
which part of the field a frame from a sensor crop mode shows (the IMX766's 2x mode: `0.25,0.25,0.5,0.5`).

## Build

    make                      # Mac: needs Homebrew jpeg-turbo
    # phone (gcc, make, libjpeg-turbo): as a package, never `make install` (nothing goes into /usr
    # outside pacman, rule of 2026-10-18); tree copied to /var/tmp/camapp/hdrplus with pkg/ in it
    cd pkg && nice -n 19 makepkg -f
    sudo pacman -U --overwrite /usr/local/bin/phone-hdrplus phone-hdrplus-2026.10.18-2-aarch64.pkg.tar.*
    # --overwrite only the first time: the old binary there came from make install and has no owner.
    # Rollback: sudo pacman -R phone-hdrplus, then put back the saved old binary.

Flags: `-O3 -ffp-contract=fast`, `-mcpu=cortex-a710+nosve+nosve2+nobf16` on the phone (runs on the X2, A710
and A510 cores; the SoC has SVE turned off, so plain `cortex-a710` code dies with "Illegal
instruction"), `-mcpu=apple-m1` on the Mac. Threads: all cores, or `--threads N` /
`HDRPLUS_THREADS`.

## Use

    phone-hdrplus [options] -o OUT.jpg FRAME...
    # phone ultrawide raw (cam raw stream), 8 frames:
    phone-hdrplus --format raw10 --size 3280x2460 --stride 4100 --cfa BGGR --black 64 --white 1023 \
        --rotate 90 -o out.jpg raw-*.bin
    # software ISP frames (what shell/camera.mjs does now):
    phone-hdrplus --format rgb --size 3264x2448 --rotate 90 -o out.jpg f-*.rgb
    # synthetic burst for testing (sub-pixel shifts, Poisson-Gaussian noise):
    phone-hdrplus synth --in REF.dng --out DIR --n 8 --scale 0.25 --epd 1 --read 2 [--motion]
    phone-hdrplus --format raw16 --size WxH --cfa BGGR --black 64 --white 1023 --ref 0 \
        --truth DIR/truth.f32 DIR/f-*.raw16          # prints PSNR single vs merged

`-v` prints the noise model, white balance, offsets and per-stage times. stdout gets one JSON
line: `{"ok":true,"out":...,"frames":8,"ref":2,"width":...,"height":...,"ms":{read,align,merge,finish,jpeg,total}}`.

## Results (Mac mini M4, 2026-10-16)

HDR+ dataset burst `0039_20141009_180342_102` (4208x3120 BGGR, black 64, white 1023, 8 frames,
the dataset's `rgb2rgb.txt` as `--ccm`):

| threads | read | align | merge | finish | jpeg | total |
|---|---|---|---|---|---|---|
| 10 | 106 ms | 158 ms | 140 ms | 241 ms | 28 ms | 0.67 s |
| 1 | 123 ms | 639 ms | 632 ms | 634 ms | 26 ms | 2.05 s |

The result looks close to the dataset's own final JPEG in exposure and noise; it is a little
softer and cooler (no lens shading correction, a simpler sharpener, no learned white balance).

Synthetic bursts from that burst's frame 2 (8 frames, random shifts up to 8 px with sub-pixel
parts, raw PSNR against the noise-free frame 0, 32 px border excluded):

| case | single frame | merged (c=8, spatial 1) | merged, `--simple` (c=16) |
|---|---|---|---|
| dark: scale 0.25, 1 e-/DN, read 2 DN | 29.2 dB | 37.3 dB | 36.0 dB |
| bright: scale 1, 4 e-/DN, read 1 DN | 41.8 dB | 46.4 dB | 46.4 dB |
| dark plus a 256x256 moving square | 29.2 dB | 37.4 dB | 36.0 dB |

RGB mode (8-bit frames, 1600x1200, shifts up to 20 px, noise sigma 12/255): 26.6 dB single,
37.5 dB merged.

On the phone (camera2 lane, 2026-10-18): raw capture of 9 full-size frames takes 1.15 s and the
whole `phone-hdrplus` raw run 2.2 s (front camera) against 3.6 s for the ISP burst merge. Earlier RGB-mode timing (2026-10-16):
back 8 x 3264x2448 in 2.5 to 3.1 s. The Mac estimate of 1 to 1.5 s for 8 frames at 12 MP was not reached.

## The Camera app

`shell/camera.mjs`, per camera `hdr` in `CAMERAS`: on the shutter the preview stops, `gst-launch`
takes `settle + frames` frames at full size (RGB from the software ISP) into `/dev/shm`, keeping
the last 8 (night: 15 frames of the binned mode), the preview starts again, and `phone-hdrplus`
runs niced in the background, one burst at a time, at most 3 waiting. Until the JPEG is written,
`/api/camera/photo?name=` serves the last preview frame (no-store) and `status.processing` lists
the name. If the merge fails the preview frame is saved; if the burst capture fails the old
single-frame still runs. The page has a night toggle (top left, remembered) and a spinning ring
on the thumbnail while the merge runs. Camera power-down is unchanged: the burst is one
pipeline like the old still.

`mode: "raw"` (per camera, live for main, ultrawide and front since 2026-10-18; macro has no burst) runs `cam` with a small
viewfinder stream next to a full-size 10-bit raw stream (so the software ISP's auto exposure still runs) and the full raw
pipeline on the merged frames: 9 frames at 30 fps (1.1 s main, 0.8 s ultrawide, 1.2 s front). Same scene and light on the front
camera against the ISP burst: luma noise of a flat wall 3.83 against 2.79 grey levels, wall colour R/G/B 102/94/89 against 127/106/88
(no green cast), more contrast. Main and ultrawide only saw a dark desk,
so their colours are unchecked. If the raw capture fails, libcamera is older than 4.7, the tone file is missing or the shot is
digitally zoomed, the RGB burst runs. The main camera's 4096x3072 and 4096x2304 modes run at 30 fps since kernel #117.

## 2026-12-03: white balance from the shared core

`estimate_illuminant()` in `finish.cpp` now asks the white balance core the preview uses (`src/awb_core.{h,cpp}`, the same core as
the libcamera patch 0034 in `packages/libcamera/`): the 32 x 24 zone means of the merged frame after
lens shading are the samples, `--lux` and `--cct` the scene. The colour temperature for the CCM and the lens shading is
the true kelvin of the core's projection, and the partial adaptation in warm light is the core's. Mixed-light handling
is unchanged and hangs off the new primary illuminant. `HDRPLUS_AWB=legacy` in the environment gives the vote of
2026-11 (on the cells before lens shading) for the same burst. It was checked offline, on synthetic frames for all
four tuning files (core against legacy). Not tried on a real burst yet.

## 2026-10-18: tuning file, lens shading, illuminant, column pattern

`--tuning FILE.yaml` reads a libcamera simple-IPA tuning file (`port/packages/libcamera/tuning`,
installed as `/etc/libcamera/ipa/simple/<sensor>.yaml`): the `Awb` grey points (`locus`,
`fluorescent`, `cct`, `strength`), the `Ccm` entries with their `k` (kelvin) and the
`LensShading` tables. For raw input the lens shading is applied to the merged mosaic before the
white balance, the illuminant is found by a chromaticity vote (every locus point votes with the
pixels that look grey under it, same method as libcamera 0.7.2-4.7 patch 0010), the CCM is
interpolated in mired at the illuminant's temperature, and the correction eases from full at
5000 K to `strength` at 2800 K. `--no-lsc` leaves the shading out. `--fpn FILE [--fpn-scale S]`
subtracts a per-column offset map in DN from every frame (`tools/fpn.py W H STRIDE OUT.fpn
DARKFRAME...` makes it from dark raw10 frames); a map from 6 dark ultrawide frames took the column
pattern of 4 other frames from 1.49 to 0.17 DN rms. Since 2026-11-09 the map's strength
is fitted per frame: the high-passed column means of 16 row strips are regressed on the map
(residual capped at 8 DN so scene edges count little, mostly clipped columns left out), the median
slope is clamped to 0..1.5 and times `S` is what gets subtracted, in float with a 1 DN dither. The
pattern follows the real analogue gain, which the caller does not know (a full map on a frame
without it printed its inverse into the photo). A half-width frame (binned night mode) gets the map
averaged over the two sensor columns that fold into each column; `-v` logs the scale per frame. The grey-world fallback keeps the dark
channel of tinted light. Tested on the Mac with a synthetic burst (a photo turned into a raw
mosaic with tungsten and D65 grey points, inverse lens shading, shot noise, a grey card): vote
R/G 0.816 B/G 0.375 against 0.815 and 0.380. On the phone (2026-10-18): the vote ran on a real front-camera scene (10% of the
cells near neutral, R/G 0.409 B/G 0.765, about 5650 K); `--tuning` and `--fpn` are in the installed binary (the old one is kept as
`phone-hdrplus.old`). Main and ultrawide colour in daylight, and the vote in mixed light, are not checked.

## 2026-10-18 evening: lux-keyed tables, black level by gain

With a tuning file from `make_tuning.py --lux` (`port/packages/libcamera/tuning/simple-lux`):

- `--lux N`: the lux index of the burst (1.03x steps of exposure time in us x gain above 20; `shell/camera.mjs`
  computes it from the sensor's exposure and gain). Lens shading comes from the stock table for that light level
  and illuminant, blended between ranges like the stock trigger tree, and is redone for the voted illuminant; the
  CCM set is the lux band's. Without `--lux` the old single tables are used.
- `--gain G`: black level per channel from the tuning's `BlackLevel: gains, levels` when the file has them, and `-v`
  logs the stock noise model at that gain next to the one fitted from the frame. The generator writes per-gain levels
  only from our own measurements: stock's table rises to 69-70 at gain 64 on the main camera, but raw frames on this
  phone stay at 64.0 to 64.3 there (2026-10-18), so the files carry none and the black level stays 64.

The binary rejects unknown options, so `camera.mjs` passes `--lux` only when `phone-hdrplus --help` lists it.
Tested on the Mac on dark ultrawide raws (lens shading corner R 5.17 at lux index 150, 3.84 at 300, 1.28 at 460)
and built on the phone (2026-10-18 18:31, /var/tmp/camapp/hdrplus). Not installed yet.

## 2026-11-08: local gain curve tone map (`--ltm curve`, opt-in)

A second local tone map next to the exposure fusion. The base layer of log2 luminance (after the global gain) comes
from a fast guided filter (He and Sun 2015: computed at 1/8 to 1/9 scale, applied at full scale, so edges stay sharp
and there are no halos); its display-encoded value is each pixel's local brightness, and a curve gives the stops to
add there: shadows up to +2 EV fading out by a third of white, mid-tones untouched up to 0.72, highlights down to
-1.15 EV at white. That is the shape of the stock local tone map module's curve (decoded tuning, `ltm16`); the code
uses its own smooth parametric form, not the stock table. Strength by lux index as the stock regions do it: 1.1 up to
180, 1.0 to 400, fading to 0 at 510 (the stock module is off in the darkest band); `--ltm-strength` overrides.
`--ltm-detail D` scales the detail above the base (in stops, only above the noise floor).

Measured on two main-camera raw frames (output luma percentiles
2/10/50/90/98 and mean local contrast, |Y - blur8(Y)| at 864x1152):

| frame | fusion (default) | curve | curve, detail 1.35 |
|---|---|---|---|
| ab1 | 21 30 99 181 230, 11.4 | 25 33 88 170 216, 10.4 | 24 32 88 172 220, 11.6 |
| dark1 | 29 41 137 220 237, 5.7 | 34 45 137 210 218, 5.6 | 34 45 139 210 221, 6.6 |

So the curve opens the shadows and keeps more highlight room, and with detail 1.35 it has as much or more local
contrast than the fusion. No halos at hard edges at 1:1. Not the default yet: one daylight scene with a bright sky
and one night scene on the phone should decide (owner's look), then camera.mjs passes `--ltm curve --ltm-detail 1.3`.

## 2026-11-08: coarse luma noise reduction (`--lnr-coarse S`, opt-in)

The fine luma NR (radius 2 at full scale) leaves blotches a few pixels wide in dim light. `--lnr-coarse` adds a
second self-guided filter on the luma averaged down by 4 (radius 2 there, 9 to 20 full-scale pixels), with eps from
the noise measured at that scale, and adds only its change back, so the fine detail is untouched. On the dim desk
frame's flat wall (`dark1.bin`, 800x800 crop; luma noise per band, fine < 1.5 px < mid < 6 px < low < 24 px) and the
living room's shadows (`ab1-raw.bin`):

| `--lnr-coarse` | wall fine / mid / low | edge strength (p99) | shadow area fine / mid / low |
|---|---|---|---|
| 0 (today) | 8.68 / 2.26 / 1.18 | 161 | 8.06 / 9.09 / 13.86 |
| 1 | 8.65 / 1.74 / 1.02 | 161 | 8.04 / 9.05 / 13.84 |
| 2 | 8.63 / 1.51 / 0.93 | 161 | 8.04 / 9.00 / 13.82 |

Mid-band blotches drop by a quarter to a third, edges and real texture are unchanged. The fine band is left to the
existing NR and the ASF sharpening. Proposed default with the tone map change: `--lnr-coarse 1.5` (owner's look first).

## Licenses

All code here is ours (same license as the rest of the port). Libraries: libjpeg-turbo (IJG
and BSD-3-Clause, linked). Test data: the HDR+ Burst Photography Dataset
(https://hdrplusdata.org, files at `gs://hdrplusdata/20171106_subset`), CC BY-SA 4.0, used only
for testing on the Mac and not shipped. hdrplus-python (Monod et al., GPL-3.0) and the
Halide implementations were not used or copied; only the papers.

## Left to do

- Daylight check of raw mode on main and ultrawide; one real shutter tap in the app UI (the side server ran the same module).
- Preview freeze at the shutter: 1.7 to 2.6 s; needs a raw tap in the preview pipeline.
- The ultrawide column pattern map is applied only at gain 12 or more and 3264 wide frames.
- Sub-pixel alignment; Vulkan compute on Turnip if the phone is too slow.
- Night mode with longer exposures (needs frame duration control in the pipeline).
