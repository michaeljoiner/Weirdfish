# Camera

Current state, 2026-12-05: all four lenses take photos and record video (hardware H.264, stereo AAC, up to 4K and
24 fps; next section). The new white balance is on the development phone only, not in the 8.2 image (section "White
balance"). Daylight colour is not yet measured. The dated sections below are kept as the record; the newest is first.

Status 2026-10-18 (checked on kernel #120, libcamera 0.7.2-4.7; the phone runs #128; 2026-11-07: libcamera 0.7.2-10, see the next section): the main (with autofocus), ultrawide, macro and front cameras
work through libcamera and the Camera app (`apps/camera`, server `shell/camera.mjs`). The app opens
on the main camera, has lens buttons for the back cameras (macro, 0.6 and 1x) and a flip button for the front camera. Previews run on the GPU, photos are HDR+
bursts. Colour, exposure and orientation are only checked in a dark room; a daylight check is
left for the owner (see "Daylight check"). The macro (OV02B10) works since kernel #96 (camera 4
in `cam -l`). Every camera still uses libcamera's software ISP (GPU on the main camera's preview and stills);
the hardware ISP is in bring-up ("Hardware ISP" below) and the Camera app does not use it. GNOME Snapshot is installed but hidden from the
grid: its preview stays black (see Known problems).

## Video and preview fixes, 2026-12-04 (on the phone, phone commit 273b3dd)

Measured on the phone (libcamera 0.7.2-19, IFE preview and IFE recording on main and front, GPU ISP on ultrawide and
macro), test clips of a dark room only, all deleted:

- **Front preview upside down** (owner, 2026-12-04): the zero-copy viewfinder (`shell/cameraview.py`) mirrored the frame
  before turning it; flip-then-turn-90 is the page's picture turned 180. It now flips after the turn. Front and macro
  checked against the server's MJPEG frame; main and ultrawide draw as before (no mirror).
- **A recording started within 5 s of a lens switch was lost**: the switch ends every preview stream and arms the 5 s
  no-page timer, which fired during the recording's restart: EOS before the first frame, exit 0, no file, no log line.
  The window now restarts at the record tap (`armGrace`). Seen on macro and ultrawide; 0 of 16 lost after the fix.
- **Sound dropped out in about one clip in six** (every lens, GPU and IFE): 3 AAC packets, then 0.3 to 0.4 s missing,
  to the end of the clip (80% of the sound gone). In each bad clip the picture started 0.02 to 0.09 s after the sound
  instead of 0.2 to 0.4 s. The recording's `pipewiresrc` was the pipeline clock; it is now `provide-clock=false` (system
  clock, which libcamerasrc's sensor timestamps are taken against) with time-only 3 s audio queues. Server recordings
  showed it in 4 of 25 clips, hand-run pipelines once in about 24 (a speaker playback starting mid-clip that time; it
  did not repeat). After the fix: 12 of 12 clips clean (every lens, 1080p30, 24 fps, 4K; 2026-12-04 21:31), which
  is good evidence, not proof (12 clean in a row at the old rate is about 12% likely). Check a clip with `ffprobe -select_streams a -show_entries
  packet=pts_time` (gaps over 30 ms).
- Every recording that ends without frames, with an error or by the preview now says why in the journal
  (`camera: recording ... exited code ...`, `... stopped by the preview: <caller>`).
- Video thumbnails are taken again at preview frame 8 (frame 1 can be green or dark).
- The Camera app restarts its preview when its stream ends under it (a lens switch through the API by an agent), so the
  viewfinder's turn and the lens come from the server again.
- Colour: preview, video and ISP-burst stills get saturation 1.15 (`libcamerasrc saturation`, the simple IPA's Adjust
  on the combined matrix, so the GPU ISP and the IFE alike), the HDR+ stills' value in good light; HDR+ still goes to
  1.3 in dim light (merged frames, less chroma noise). Before, preview and video stayed at 1.0 and photos looked more
  saturated than the viewfinder. `PHONE_CAMERA_SATURATION=1` (phone-server environment) gives the stock matrices
  unchanged. The stock colour matrices of all four sensors keep white neutral (row sums 1.000, s5k3p9 1.010).
  Daylight accuracy is not measured (owner photo test, below).

Stills after the fixes (dark room, 5 per lens through `/api/camera/capture`): 20 of 20 saved, upright portrait files
(EXIF orientation 1): main 3072x4096 in about 0.5 s (zero shutter lag), ultrawide 2448x3264, macro 1200x1600 and front
3456x4608 in about 1.8 s, HDR+ merge in the background.

Recording results before the fixes (8 s clips, 30 fps): main 1080p 231 frames, 4K 164 of 6 s; ultrawide 720p 231;
macro 720p lost when started after a switch; front 1080p header 60/1 once (not seen again) with the sound broken.
Hardware H.264 High on every lens, no openh264 fallback, no iris error in `dmesg`. The 24 fps setting gives 24.7 fps
(drop-only `videorate`) with a 30/1 header. Rollback: push main's `shell/camera.mjs`, `shell/cameraview.py` and
`apps/camera/app.js` (`tools/phone-push`), or revert the #56 commits.

## White balance, 2026-12-03 (on the development phone since #52, not in the 8.2 image)

Where it runs (checked 2026-12-05): #52 installed libcamera 0.7.2-19, the macro `ov02b10.yaml` and
phone-hdrplus 2026.12.03-1 on the development phone on 2026-12-03 (preview opened on the main camera, no picture
taken). The 8.2 rebuild of 2026-12-04 still installs libcamera 0.7.2-8 and phone-hdrplus 2026.11.20-1 (only those
builds are in `port/rootfs/pkgs`), so a phone flashed with 8.2 has the older white balance. `pacman -Q libcamera
phone-hdrplus` tells which one a phone has. Real colour is unverified on any lens until the owner photo test below.

New auto white balance for all four cameras, written from the code and the stock tuning without taking a picture
(the owner's rule for this task). Design and offline numbers: `port/camera-isp/AWB-DESIGN.md`. In short: the light is
looked for among the sensor's calibrated illuminants plus a green/magenta tint axis (fluorescent, LED), with the
scene brightness and the rear ambient colour sensor as hints; the lens's colour shading is taken out of the
statistics; the estimate is followed quickly when it is sure and slowly when it is not, and a pan across a coloured
wall is held; the colour matrix is now picked by the true colour temperature (it was fed a wrong scale before).

What it needs on the phone, all of it or none (the server change does nothing with the old libcamera, and the new
libcamera works without the server change, only without the ambient sensor):

- libcamera 0.7.2-19 (four packages, `out/libcamera-0.7.2-19/` of the task's worktree; `port/packages/libcamera`, patch
  0034). The phone had 0.7.2-8 on 2026-12-03 (`pacman -Q`), so the update also brings everything from 0.7.2-9 to -18.
  The packages were built on a plain Arch Linux ARM base whose glibc, gcc-libs, gnutls, libpisp, libyaml, libunwind,
  libelf and systemd-libs versions were the phone's that day
- phone-hdrplus rebuilt (`camera-hdrplus`, 2026.12.03): photos use the same estimator
- `shell/camera.mjs`: writes the ambient sensor's readings to `$XDG_RUNTIME_DIR/phone-camera-ambient.json` while a rear
  camera previews and names the file to libcamera (`LIBCAMERA_SIMPLE_AWB_AMBIENT`); restart `phone-server`
- `/etc/libcamera/ipa/simple/ov02b10.yaml`: the macro's `cct` labels corrected (the other three files only changed a comment)

Looking at it without a picture: `LIBCAMERA_LOG_LEVELS=IPASoftAwb:DEBUG` prints per statistics run the gains, the colour
temperature, the tint, the neutral share and confidence of that run and how far it was followed; one `Ambient colour
sensor: ... K, ... lux` line at INFO says the sensor file is read. Comparing old and new on one scene:
`LIBCAMERA_SIMPLE_AWB_RAW_SHADING=1` leaves the lens tint in the preview's statistics, `HDRPLUS_AWB=legacy` gives a
photo the old vote.

Owner photo test (nothing below has been looked at yet). Each with the main camera first, then ultrawide, macro, front:

1. A white or grey thing in daylight, in shade, and under the room's lamps: neutral, no green or magenta, the same in
   the middle and in the corners of the frame (the corners were up to 9% redder or greener before).
2. The yellow wall with the white door and the wooden floor of start the camera pointing at the room, pan
   onto the wall (should hold), then start it pointing at the wall (the hardest case; rear cameras have the ambient
   sensor to help, the front has not). The photo should match the preview.
3. A face filling the frame, indoors by lamp and outdoors in shade: skin not grey or blue.
4. Grass and blue sky filling the frame: no magenta, no orange.
5. Under fluorescent tubes or a cheap LED: no green cast on white paper.
6. Tungsten or candle light: warm but not orange, whites slightly warm on purpose.
7. Walk from a lamp-lit room to a window: the picture follows within about half a second and does not flicker
   between two answers; video the same.
8. Main and ultrawide at the zoom handoff agree (within 2% before).
9. Next to a Pixel or iPhone on the same scenes.

## 2x colours, lens buttons, green video start, faster photos (2026-11-18, cam lane)

 Images and raw frames: the maintainer's unpublished notes (the owner's photos in `photos/`, the QSC
evidence in `qsc-evidence.png`).

- 2x colours (the owner's "weird colors"). 2x on the main camera was the IMX766's own 2x crop (stock mode 13, kernel
  patch 0180): the centre of the array read 1x1 and remosaiced on the chip. The remosaic needs the module's QSC table
  (EEPROM 0x1e30, 3072 bytes, sensor registers 0xc800), and nothing loads it. A flat lit raw frame in that mode varied
  from R/G 0.28 to 0.87 and B/G 0.60 to 1.98 between 512-pixel blocks (the binned 1x frame of the same scene: smooth),
  the same pattern in every burst. With the table written over i2c before a stream the frame was smooth. Fix in two
  parts: (1) the kernel loads the table and says so (`kernel/drafts/camera/qsc/README.md`, main builds it);
  (2) `shell/camera.mjs` uses the sensor crop only when `/sys/module/imx766/parameters/qsc_loaded` says Y
  (`PHONE_CAMERA_SENSOR_2X=1|0` forces it), otherwise 2x and every other digital zoom is a raw burst cropped in
  phone-hdrplus (`--crop`): the same colour pipeline as 1x, 1536x2048 at 2x. The sensor crop also gets the lens
  shading of the centre half of the field now (`--lsc-window 0.25,0.25,0.5,0.5`); it used the whole table on the crop.
  The 50 MP mode remosaics the same way, so the "50 MP photos" setting is hidden until the table is loaded too
  (`status.modes.mp50`).
  The owner's 2x shots of a monitor also show moire from the screen's pixel grid: that part is the scene, not a bug.
- Lens buttons stopped working after a switch. `switchTo` in `apps/camera/app.js` disabled the lens buttons and only
  built them again when the switch failed, so after a good switch every lens button stayed dead until a failed switch
  or a recording (pinch and the flip button still worked, which made it look random). They are rebuilt after every
  switch. The server's switch also waits up to 10 s for a photo being taken instead of answering busy. Checked on the
  phone: .6, 1x, 2, .6, macro, 1x, .6, 1x by touch, every switch reached the server.
- Green start of videos. Each recording starts a new libcamera session; its first frame comes out before the software
  ISP's first white balance and exposure (frame 1 dark green, about RGB 31,40,34; frame 2 grey), and players show the
  first frame for the whole gap before the video's first timestamp (0.1 to 0.6 s, the audio starts earlier).
  `shell/camera-pipe.py` drops the first 4 frames (133 ms) of the encoder branch (`identity name=vskip` in
  `recordDesc`; `PHONE_CAMERA_VIDEO_SKIP` sets the count). The preview keeps them.
- Faster photos, same output (phone-hdrplus 2026.11.18, `camera-hdrplus/README.md` "Speed"): the merge of a 12 MP
  6-frame burst went from 4.9 to 5.5 s to 3.0 to 3.6 s, decoded pixels identical. Tap to saved photo with the app open: 1x
  7.1 s before, 4.6 s after; 2x 5.9 to 7.0 s before, 2.2 s after (a quarter of the pixels).

## Upside-down controls and washed-out pictures fixed (2026-11-07, camera lane)



- Controls and photos upside down (the owner's "text wrong way"). The page turns its controls with the phone from
  `GET /api/camera/tilt`. `ssccli` prints the sensor DSP's Android axes (upright y = +9.8), but `shell/camera.mjs`
  applied the udev `ACCEL_MOUNT_MATRIX` (x and y negated; that matrix exists only for iio-sensor-proxy, whose upright
  is -Y). An upright phone read y = -9.28, the page took it for upside down, turned every label and button 180
  degrees and sent `rotate: 180` with each capture, so photos taken upright were saved upside down. Fixed: the axes
  are used as printed (upright now reads y = +9.26). The lock screen camera uses the same route.
- Grey veil on every GStreamer JPEG. `videoconvert`'s I420 is BT.601 limited range (16 to 235) and JPEG is always
  decoded as full range, so the live preview, single stills (macro, fallback), recording grabs and the video preview
  showed black as 16 and white as 235. Every `jpegenc` now gets `colorimetry=1:4:0:0` (`JPEG_I420`): 0 and 255.
- Over-exposure (libcamera patch 0023, 0.7.2-9). (a) The GPU debayer gave the statistics a window of the output
  size at (0, 0): the 720x540 preview of a 2048x1536 frame metered the top-left 12% of the picture, a raw burst
  (640x480 next to 4096x3072) 2%. Statistics now cover the whole frame (one line pair in four above 1000 lines, one
  in eight above 2000, to keep the CPU cost down). (b) The simple AGC's target, a mean sample value of 2.5 on 5 bins,
  was taken on linear raw values: about 50% linear, 1.5 stops over middle grey. The bins are now on gamma 2.2
  encoded values (target about 22% linear). (c) Highlight guard: `SwIspStats::clipped` counts samples with a channel
  over 250/255; over 5% lowers the exposure, over 2% stops it rising (ExposureValue above 0 overrides it).
  Same dim room with a bright window, main camera: the app's day raw burst went from 64x gain, 48% of the photo
  clipped, saturation 0.095 to 13x gain, 7% clipped, saturation 0.20; the preview from 49% clipped to 5%.
- Green first frames: white balance started at gains of 1, so the first frames before the first estimate were green
  (main, frame 1: G/B 4.26). Patch 0024 starts from the tuning's locus point nearest 4500 K: frame 1 G/B 1.09.
- Installed: libcamera 0.7.2-10 (0001-0020, 0023, 0024; built on the phone in `/var/tmp/libcamera-9`, the 0.7.2-9
  packages in `keep9/` there; rollback to 0.7.2-8: `/var/tmp/libcamera-7`). Preview pipeline cost unchanged (50 to 51%
  of a core, main). Video was already right: H.264 tagged TV range BT.601, decoded frames span the full range, 30.0 fps.
- Not done: PDAF (the PD stream gives no frames on kernel #170), a side by side with stock OxygenOS
  shots of the same scenes, the turned controls seen on screen (the phone stayed PIN-locked).

## Phase detection autofocus, sideways photos and videos (2026-11-07 evening, camera lane)

- PDAF on the main camera. The IMX766 sends phase detection data (CSI-2 VC0, data type 0x30, 4096x768 RAW10) only in
  its 4096x3072 mode. qcom_camss takes it on CSID0's RDI1 (module option `meta_dt=0x30`, `/etc/modprobe.d/
  ovaltine-cameras.conf`); on kernel #177 the CSID2 to VFE2 route used by the old test scripts delivers nothing.
  `shell/camera.mjs` links `msm_csid0` pad 2 to `msm_vfe0_rdi1` before the main photo preview starts (and takes the
  link down after it), runs that preview on the 4096x3072 mode, and keeps `/usr/local/bin/pdaf_phase --serve` streaming
  the PD node while it runs (the CSID programs the PD output only at the image start; a stopped PD node gets no more
  frames: kernel draft `kernel/drafts/camera/0120` would fix that). A focus (tap or continuous) reads the phase over
  the focus square, jumps the lens to `pos - (phase - zero) x slope` and re-reads the settled lens up to twice (the
  coil settles in 4 frames and has some hysteresis); low confidence (dark, flat) falls back to the contrast sweep.
  Calibration (`CAMERAS.main.af.pd`): 366 codes per unit, phase -0.109 at best focus, from a 13-point lens sweep on a
  lit room (R2 0.9998) and a contrast check; factory shading from `/usr/local/share/phone-camera/pd-calib-main.txt`.
  Measured (side harness): 10 of 10 focuses by PD from anywhere in the lens range, 0.32 to 0.52 s against 0.75 to
  1.27 s for the sweep, and a re-read at rest afterwards within +-0.05 of the target (+-18 codes). Cost: the 4096x3072
  preview takes 62 to 64% of a core against 44 to 48% for the binned one. `PHONE_CAMERA_PDAF=0` turns it off.
  libcamera pieces: 0021 (keep the PD link), 0025 (honour `sensor-config`: the simple pipeline always took the
  smallest mode), 0026 (`LIBCAMERA_SIMPLE_PAD_FORMAT`, set by camera.mjs: configuring CSID0 copied 4096x3072 onto the
  PD pad, the link then failed validation and the image did not start).
- Sideways photos: the page sent the opposite turn (hidden until the tilt axes were fixed, since it was 180 off
  everywhere). Checked with the phone on its left edge: the rear camera needs the tilt angle (270), an unmirrored
  selfie the opposite (90), a mirrored selfie the tilt. Videos now carry the tilt in their orientation tag too.
- Exposure: the highlight guard of 0023 holds at 4% clipped samples, lowers at 8%, and never pulls the mean more than
  0.6 bins under the target (patch 0027): a window in the ultrawide's view had made it a stop darker than the main
  camera at the zoom handoff. White balance matches across the handoff within 2% (R/G, B/G).
- Installed: libcamera 0.7.2-14 (0001-0020, 0023, 0024, 0021, 0025, 0026, 0027; rollback packages in
  `/var/tmp/libcamera-9/keep*` and 0.7.2-8 in `/var/tmp/libcamera-7`).
- Not done: EIS (the GL warp path runs at 19.5 fps; the warp belongs in libcamera's GPU debayer pass), 4K60 (every
  sensor mode tops out at 30 fps), a real low-light check (the room was lamp-lit), the stock comparison set, PDAF in video and on the 2048x1536 video mode (no PD data there).

## Gap to stock OxygenOS camera (2026-10-29, camera4 lane)

Owner's question: "what is left to get to the same quality as the Android version of the OnePlus 10T camera?" The short
answer is that the port has the sensors, a raw burst merge and tuned colour tables, and lacks the hardware ISP, the vendor's
scene-adaptive 3A, OIS and the multi-frame products built on them. Most of what is left is blocked by closed firmware or
undocumented hardware, not by effort. Sources: the notes above, `camera-isp/STOCK-TUNING.md`, `kernel/drafts/camhw`.

| Stock OxygenOS (Camera HAL, CamX, Spectra 680) | This port today | What closing the gap takes | Blocked by closed firmware or blobs? |
|---|---|---|---|
| Hardware ISP: IFE, BPS and IPE behind the ICP firmware. Raw to finished YUV in dedicated silicon, 4K60 and 50 MP stills at almost no CPU or GPU cost | libcamera software ISP on the Adreno 730 GPU (preview 57% of a core at 720x540, 12 MP stills about 10 ms on the GPU plus a CPU statistics pass). The IFE pixel path runs on the bench (raw to NV12, no black level, gamma or lens shading yet) and is not used by the app | IFE: weeks (isp lane has it streaming). BPS and IPE (the quality stages: bayer processing, noise reduction, sharpening, tone mapping): months of reverse engineering of a register layout nobody has published, driven through the ICP | Yes. The ICP runs Qualcomm's signed firmware (we hold the phone's own copy, private) and the BPS and IPE command formats are not public. SFE register access hangs the SoC |
| Vendor tuned 3A (chromatix: AWB with scene and face priors, AE with face and backlight handling, per light-level tuning of noise reduction, sharpening, tone) | Stock tables decoded from the phone's own tuning binary: colour matrices by lux band and colour temperature, lens shading, output curve, black level, sharpening kernel (`camera-isp/STOCK-TUNING.md`). AWB is a chromaticity vote on the stock grey points, AE is a one-stop-per-run histogram loop, no face detection | Noise reduction and local tone fields of the stock tuning are undecoded (weeks, guesswork without the ISP that consumes them). AE and AWB scene logic is our own work: a face-aware AE and a scene prior are days each. Daylight, tungsten and mixed-light checks are still missing | Partly. The tables are readable; the algorithms that use them live in closed CamX libraries, so only our own equivalents are possible |
| Multi-frame: HDR (Ultra HDR), Night, Hasselblad-style processing; zero shutter lag | Own HDR+ style raw burst (6 frames, align, merge in linear light, tone map, stock curve) for main, ultrawide and front. Night mode with 12 to 15 frames. Zero shutter lag exists but is off (phone reset 2026-10-18) | ZSL on: days, plus finding the reset. Real HDR bracketing (short and long frames) and Ultra HDR gain-map JPEG output: about a week. Better alignment for handheld motion and a dedicated night pipeline with exposure stacking: weeks | No. All our code |
| Sony IMX766 tuning and modes: 50 MP quad-Bayer with remosaic, staggered DOL-HDR for video, PDAF with a phase-detect pipeline, 2x in-sensor crop zoom | Binned 4096x3072 (12 MP) for stills, 4096x2304 for 4K video, 2048x1536 preview. Full 8192x6144 mode is not offered (no register list). PD data proven to arrive on CSI-2 (VC0 DT 0x30) and not wired in. Autofocus is a contrast sweep (1 to 2 s, slow in the dark) | Remosaic 50 MP and a 2x lossless crop: needs the sensor's full-mode register list (from the stock kernel driver, the owner's own phone) plus an ISP-side remosaic: weeks, and the GPU cost is high. PDAF: days for the phase computation (`camera-pdaf/pdaf_phase.c`), then a real calibration sweep with a lit target | Partly. The register lists come from the stock driver binary; the PD calibration data is in the module EEPROM (readable) |
| OIS (ROHM BU63169) and EIS | None. The lens sits at its centre. Handheld shots rely on the burst alignment | OIS controller: its firmware download and register map are ROHM confidential and no firmware file exists on the stock partitions; the owner is extracting the per-module data separately. EIS for video: weeks (gyro is available through iio, a warp stage on the GPU) | Yes for OIS (closed controller firmware). EIS is open work |
| Ultrawide (8 MP OV08D10) and macro (2 MP OV02B10) with matching colour and lens switching | Both work as separate lenses with their own stock tuning and a column-noise map for the ultrawide. Colour match between the three lenses is not checked, lens switching restarts the pipeline (about 1 s black) | Colour and exposure matching across lenses: days with a grey card and a daylight scene. Seamless lens handover (two pipelines on one camera manager): days to weeks and a memory cost | No |
| Video: 4K60, 10-bit HDR10+, Dolby Vision, 8K, EIS, audio zoom | 4K30 on the Iris hardware encoder (141% of a core with the GPU ISP), 1080p30, 24 or 30 fps, no HDR, no stabilisation | 4K60 needs the hardware ISP (the GPU ISP cannot hold 60 fps at that size with the CPU statistics pass). 10-bit HDR needs a 10-bit path through the GPU ISP and the encoder: weeks | The ISP part, yes |
| Computational extras: portrait bokeh, face retouch, AI scene detection, super-resolution zoom, motion photos | None | Each is a model or algorithm project (segmentation on the NPU or CPU, burst super-resolution on the existing merge): weeks each | The Hexagon NPU needs the signed DSP firmware stack; CPU and GPU versions are possible |

What changed in this lane (2026-10-29): see "Mirroring, manual white balance and quality" below. What to expect after it: the colour of
a photo is already close to stock where the HDR+ finishing runs (it uses the same stock matrices and curve), so a remaining
difference in a daylight shot comes from (1) the lack of the stock noise reduction and local tone stages, (2) one stop less
exposure latitude because there is no sensor-side HDR, (3) softer detail from 12 MP binned output against stock's 50 MP
remosaic and sharpening, and (4) no OIS blur margin in dim light. Items 1 and 2 are the realistic next steps; 3 and 4 depend on
the blocked pieces above.

## Bracketed HDR, Ultra HDR, luma noise reduction (2026-10-30, camproc lane)



- Ultra HDR photos. `phone-hdrplus --ultrahdr` writes the normal photo plus a gain map (a quarter-size greyscale JPEG
  after the first image, Ultra HDR v1 XMP and an MPF index). An HDR screen shows the highlights that the SDR curve's
  shoulder compressed, up to 2^GainMapMax brighter; every other viewer shows the plain photo. The map is only written
  when at least 0.1% of the picture gains a tenth of a stop. `shell/camera.mjs` asks for it on raw bursts when no
  jpegtran step follows (4:3, back camera or front without the mirror, phone upright); `PHONE_CAMERA_ULTRAHDR=0` turns
  it off. Not yet seen on an HDR screen.
- Bracketed HDR (off by default: Camera setting `hdrBracket`, or `PHONE_CAMERA_BRACKET=1`). The burst asks for two stops
  more on its last frames; `phone-hdrplus --bracket` tells the short and long frames apart by brightness, scales the
  long ones down, merges them with weight min(ratio, 4) and keeps the short frames' merge wherever a long frame clipped.
  Synthetic test with the same number of frames: shadows and mid-tones 14% less noise than 6 equal frames on a dark
  scene; on a bright scene shadows 10% better and highlights 10% noisier (only the short frames carry them). It stays
  off until a real scene shows it is a win.
- Luma noise reduction (default on in phone-hdrplus, `--lnr 0` turns it off): a guided filter on the finished luma
  whose threshold is the noise measured on the photo itself. Front camera indoor burst: flat-wall noise 5.4 to 2.0
  grey levels, edge gradient 1% lower, text unchanged at 100%.
- EXIF fix: exposure time and ISO are readable now (the Exif IFD pointer was written into the wrong field).
- Zero shutter lag is still opt-in (`PHONE_CAMERA_ZSL=1`). Its retest runs alone through the maintainer's unpublished notes
  with the merge limited to the four small cores first.

## Mirroring, manual white balance and quality (2026-10-29, camera4 lane)



Mirroring. Nothing in the stack mirrors the picture: the sensors stream with both flips off (a pure 180 against stock, which
sets both), and every turn is a `videoflip` rotation or a jpegtran rotation. What the owner sees on the front camera is the
deliberate mirror: `status.mirror` makes the page flip `#live` with CSS (`scaleX(-1)`), as every selfie preview does, so text
reads backwards there. The saved front photo is not mirrored (the setting "Mirror front camera" is off by default): a front
shot of a monitor (2026-10-29 20:50, `shots/camera4/before-front.jpg`) reads correctly, and the raw preview frame and the merged
photo agree on left and right. Rear lenses go through the same code; the ultrawide looked right, the main camera could not be
tested (the phone lay face up, only black). Not verified: main with a text target.

White balance. In the preview, auto white balance is the simple IPA's vote and it runs (log: `IPASoftAwb gain R/B ... temperature`);
a daylight check is still open. Until libcamera 0.7.2-5.1 the IPA had no white balance controls at all, so nothing could be chosen:
libcamerasrc listed `awb-enable` and `colour-gains` and the IPA ignored them. Patch 0019 adds `AwbEnable` and `ColourGains`
(manual gains, and the colour temperature for the CCM follows from them). The server (`shell/camera.mjs`, `wb`, `setWb`,
`POST /api/camera/wb {mode: auto|daylight|cloudy|incandescent|fluorescent|custom, r, b}`) turns a preset's colour temperature
(5500, 6500, 2850, 4200 K) into red and blue gains from the lens's own tuning (`Awb: locus`, `cct`), sets them live through
camera-pipe.py (list values go through `Gst.util_set_object_arg`), and passes `--wb R,1,B --kelvin K` to phone-hdrplus for stills
(new `--kelvin` picks the CCM and lens shading for that temperature). The page has a chip under the top row (AWB, DAY, CLD, INC,
FLU, TAP) that opens a row of presets; "Tap grey" waits for a tap, reads the spot in the live frame and corrects the gains in up to
three steps until it is neutral. Measured on the front camera (indoor lamp, `shots/camera4/wb-preview-*.jpg`): wall R/G/B 187/196/191
on auto, 169/197/210 after switching to incandescent live (blue, as expected for a daylight scene). The chip hides when the IPA is
older (`status.awbCtl`). Tap to focus and tap to meter were already there (focus sweep on the main camera, brightness of the spot
against the middle sets the exposure compensation). The IPA statistics have no window, so a tap cannot move the AE or AWB
regions themselves; the exposure compensation and the grey spot do the job. Not tested on the screen: the chip's layout at 360 px and
Tap grey by hand (the owner was using the phone).

Quality. One change that measured: `--chroma 1.5` in the raw burst (colour noise of a flat wall 1.45 to 1.21 grey levels, front,
gain 4; edges and luma noise unchanged). Tried and not adopted: `--asf 0.9` (edge gradient +23%, luma noise +36%), `--ev 0.4`. The
resolution is already the sensor's binned 12 MP mode and the JPEG quality 92. The remaining quality gap is in the table above.

## Camera app: controls (2026-10-29, camera3 lane)

Top row: flash (photo: Off, Auto, On; the back flashlight LED comes on 650 ms before the shot so exposure settles, the front camera lights the screen white; video: torch toggle), night, timer (Off, 3 s, 10 s with a countdown, tap the shutter to cancel), aspect (4:3, 16:9, 1:1), settings sheet. Settings sheet: aspect, timer, flash, grid (thirds), level, mirror front camera, video size and frame rate (24 or 30, the encode branch drops frames), shutter sound (synthesised in the page), haptics, location tags (the existing Settings > Location geotag switch), Scan QR codes (below). Settings live in `~/.local/share/phone/camera-settings.json` (`GET|POST /api/camera/settings`).

The preview always shows the whole 3:4 sensor frame; a dimmed frame shows what 16:9 or 1:1 keeps. The crop, the front mirror and the rotation are lossless jpegtran steps on the finished JPEG (`finishJpeg` in `shell/camera.mjs`), also after an HDR+ merge. The page polls `/api/camera/tilt` at 6 Hz (server runs `ssccli --sensor accelerometer` only while polled, 4 s grace): the controls turn to stay upright when the phone is turned (the shell stays portrait), photos taken sideways are rotated to match, and the level draws a line that turns yellow within 1 degree (a cross when the phone is flat). The sign of the tilt is derived from the udev mount matrix and is UNVERIFIED with the phone in hand.

Zoom: pinch and lens buttons ease towards the target; a pinch, the zoom badge or a second tap on the active lens button shows a dial that scrubs the zoom on the current lens (lens changes still happen at the ends of a pinch or with the buttons). Tap to focus shows a square with an exposure slider (sun on a track; drag up or down); a long press (550 ms) locks exposure and focus ("AE/AF LOCK"), any tap unlocks. While recording a round button saves the current preview frame as a photo (540x720). Not done: burst on long press (each still stops the preview), pause while recording (mp4mux has no clean pause), 60 fps (sensor modes top out at 30).

QR codes (2026-11-07, ui lane, `apps/camera/qr.js`): while the preview runs in Photo mode the page sends a
720 px JPEG of it to `POST /api/shots/codes` (zbarimg on tmpfs, one frame at a time, a frame that comes while one is
read is dropped) every 0.7 s. A code in view shows a chip above the lens buttons: a Wi-Fi code joins (`/api/wifi/join`), a
link opens in the browser (`/api/open`), a vCard or MECARD goes to Contacts (`/api/contacts/import {vcf}`), anything
else is copied. A link's chip shows its whole domain with punycode decoded (`www.münchen.de`); a label that mixes
scripts or is made only of Cyrillic or Greek letters that look Latin (`аррӏе.com`), or a link with a name before its host
(`https://bank.com@evil.example`), turns the chip orange ("Lookalike letters: check before opening") and a tap asks
first, showing the `xn--` spelling. The chip goes 2.5 s after the code leaves the view. It stops while the page is hidden, the preview is
paused or not started, the viewer or a timer countdown is up, and in Video mode; "Scan QR codes" in the settings sheet
turns it off (kept in the page's localStorage, since the server's camera settings are a fixed list in camera.mjs).
Its CPU and battery cost on the phone are not measured yet (`ms` in each answer is the server's time per frame).

Scan (2026-11-07, ui lane, `apps/camera/scan.js`): a third mode next to Photo (and Video when the camera
records). The shutter takes a normal still (kept in Photos as any photo) and opens it in the scan editor: the page's
corners are found (Otsu threshold on a 240 px grey copy, the largest bright region, its extreme corners along the two
diagonals; the frame with a margin when nothing is found) and can be dragged; Keep cuts the page out flat (a homography,
bilinear sampling, 2000 px on the long side at most) and cleans it (Document: the paper evened out to white against
its own local brightness, ink darker; Gray; Color). Pages gather in a "2 pages · Save PDF" button over the viewfinder;
Save writes one PDF with every page (JPEG pages, DCTDecode, written in the page) to `~/Documents/Scans` through
`POST /api/photos/scan?name=&kind=pdf` (shell/photos.mjs). Not done: OCR of the scan into the PDF (searchable text), the
edge finder on a busy or light background (it looks for a bright page on a darker surface).

Start time: the page starts the stream before it fetches status and settings; `status.startMs` is the server's time from the stream request to the first frame, `window.camStartMs` the page's to the first decoded frame.

## What changed on 2026-10-18 evening (camapp lane; installed 22:2x)

 Installed by main at 22:2x: libcamera 0.7.2-5
(`port/packages/libcamera`: patches 0001-0015 plus the isp lane's 0016/0017, whose hardware ISP path stays off until a
`capture_entity` is configured), `phone-hdrplus` 2026.10.18-2 (`port/camera-hdrplus/pkg`) and the lux-keyed tuning
files in /etc/libcamera/ipa/simple. Zero shutter lag stays opt-in (PHONE_CAMERA_ZSL=1).

- Tuning by light level: the stock tuning trees key lens shading, colour matrices, the output curve and black
  level on a lux index (1.03x steps of exposure time in us x gain above 20 us; office about 245, 5 lux about 385, our
  base, UNVERIFIED against stock's). `make_tuning.py --lux` writes them into `tuning/simple-lux/*.yaml`, libcamera 4.8
  (patch 0012) applies them in the preview and stills, and `phone-hdrplus --lux N --gain G` in the merge. Until now the
  bright lens shading table (corner gain up to 4.9) ran at every light level and lifted corner noise in the dark.
  In a 1 lux room with auto exposure at its limit the main camera's preview comes out a little darker than before
  (mean 59 against 79 of 255) with less corner noise (9.0 against 10.4), the ultrawide much darker (9 against 31):
  stock's output curves have a flat toe (5% input gives 15% out, the plain 2.2 curve gives 26%) and meet the old
  curve at mid grey, so they change nothing once exposure reaches its target. Colour in daylight is not checked.
- Zero shutter lag: in photo mode the preview runs on the sensor's full mode with its raw stream next to
  the processed one (libcamera 4.8 patch 0014), into an appsink in `shell/camera-pipe.py`. Touch down on the shutter
  arms a ring of raw frames (`POST /api/camera/arm`), the tap takes the burst from the running stream and the preview
  never stops. Night, digital zoom and video keep their own pipelines; if the two-stream preview fails before its
  first frame, the server falls back to the plain preview until it restarts. `PHONE_CAMERA_ZSL=0` turns it off.
  Measured (main camera, 2026-10-18, side harness): the shutter answers in 128 ms with 8 raw frames and the preview
  gap is 66 ms, against 1.5 s and a 2.3 s freeze without it. The raw stream next to the preview costs next to
  nothing since patch 0015 (the GStreamer source spun while the raw buffers were downstream: 124% of a core before,
  59% after, on the same full mode at 30 fps); the full sensor mode itself costs more than the binned preview
  (side harness before 0015: 140% against 90%). Open: on 2026-10-18 20:07 the phone reset during the first merge
  run with the ZSL preview streaming (kernel #135); ZSL stays off until that is understood.
- Statistics: on frames over 2000 lines the software ISP reads one line pair in four (patch 0013).
- Autofocus: the sweep covers only the module's factory range, EEPROM infinity 487 to macro 3455 (12-bit DAC codes,
  `kernel/drafts/camera/more-sensors/MODULES-EEPROM-AF.md` 3.3), 8 coarse positions and quarter steps around the best;
  the lens starts at the infinity code. PDAF calibration sweep: `port/camera-pdaf/owner-sweep.sh [STEPS] [TORCH]`
  from the Mac, with the phone propped facing a lit textured target 30 cm away.

## What changed on 2026-10-18 (camera2 lane; read this first)



Hardware ISP: the camera2 lane's night-of-10-17 verdict was "not possible in weeks" (mainline CAMSS drives raw dump only on SM8450;
no SM8450 code for the IFE pixel path or for BPS and IPE behind the ICP firmware). The isp lane has since got the IFE pixel path to
write correct raw frames (see "Hardware ISP" below), using Linaro's public GPL work for the same Titan generation, so that verdict
is out of date for the IFE; BPS, IPE and the ICP are untouched. Quality work for the shipping path still goes into the software ISP
and our own HDR+ merge.

Photos are now raw HDR+ bursts (`hdr.mode: "raw"` in `CAMERAS`, main, ultrawide, front; macro has
no burst). `shell/camera.mjs` runs `cam` with a small viewfinder stream next to a full-size raw
stream (so the software ISP's auto exposure and the exposure controls work), 9 frames at 30 fps
(1.1 s main, 0.8 s ultrawide, 1.2 s front), and `phone-hdrplus` merges the raw frames in linear
light: lens shading, white balance by illuminant vote, colour matrix chosen by the illuminant's
kelvin, merge, local tone mapping, sharpening, from `/etc/libcamera/ipa/simple/<sensor>.yaml`.
If the raw capture fails (or libcamera is older than 4.7, or the tone file is missing, or the
shot is digitally zoomed) the old ISP burst runs. `PHONE_CAMERA_HDR_MODE=rgb` forces it.
Same scene, same light, front camera (`shots/camera2/front-isp-left-raw-right.png`): luma noise
of a flat wall 3.83 against 2.79 grey levels, no green cast, more contrast; the raw merge takes
2.2 s against 3.6 s. Main and ultrawide only saw a dark desk all night: the path runs there
(capture 0.9 s, merge 0.9 to 2.7 s) but their colours are unchecked: daylight test for the owner.
Cameras without a measured `sens` (main, ultrawide) start from the preview's exposure with auto
exposure on and `ExposureValue -1` (day); the front shoots at a fixed exposure one stop under.

Full-rate main camera (kernel #117+): `link-frequencies` 573.6/547.2/588 MHz.
`cam` raw 4096x3072 and 4096x2304 both run at 29 to 31 fps, no CSIPHY or CSID errors.

libcamera 0.7.2-4.7 (installed 10:03, patches 0009 to 0011 in `port/packages/libcamera`):
- 0009 `bayer_10p_hq.frag` (GPU ISP, CSI-2 packed 10 bit): all 10 bits; Malvar-He-Cutler demosaic
  when the output is about the input size (stills); average of whole 2x2 Bayer quads when it is
  shrunk 1.5x or more (preview); dither. Why: the old shader shrank by evaluating one bilinear
  demosaic per output pixel (aliasing, no noise averaging, a coarse grid of Bayer phases: the
  faint blocks of #187), read only the 8 high bits, and demosaiced bilinear for every photo so
  far. `LIBCAMERA_SOFTISP_HQ=0` brings the old shader back. A bug found on the phone: a
  `sin()` dither hash returns NaN on the Adreno 730 above an argument of 65504, which blanked
  the part of a 1600x1200 frame past a diagonal; the shader now uses interleaved gradient noise.
  Cost (benchmark log, HQ against old): 1600x1200 1:1 10.4 against 7.3 ms, preview 4.7 against
  1.9 to 3.8 ms; the app's preview pipeline is 57% of a core either way at 30 fps.
  On the test pattern the GPU (HQ and old) and the CPU ISP agree (system-wide means 117.9, 117.8
  and 117.6 of 255), so the old "GPU darker" report is gone since the lens shading patch.
- 0010 white balance by chromaticity vote instead of grey world (statistics now carry a
  log2(R/G) x log2(B/G) histogram of unclipped pixels; every illuminant on the sensor's stock grey
  point locus, tuning keys `Awb: locus, fluorescent, cct, strength`, gets a vote from pixels that
  look grey under it; smoothed; warm light is corrected up to 8% less at 2800 K, full from 5000
  K). With too few pixels near any illuminant it keeps the last estimate (grey world before the
  first). Seen on the phone: front camera at a wall, the vote runs; same gains as grey world
  where the scene is neutral. Not yet seen in a mixed scene.
- 0011 `LIBCAMERA_SKIP_LENS=1`: libcamera opens the lens subdev of every camera it enumerates
  and holds it for the life of the process (voice coil powered); `camera.mjs` sets it.

phone-hdrplus (installed in `/usr/local/bin`, old binary kept as `phone-hdrplus.old`): `--tuning`
reads lens shading, locus and CCMs with kelvin (`k:`); `--no-lsc`; `--fpn FILE`. Grey-world
fallback keeps the dark channel of tinted light.

Ultrawide column pattern: static, 1.58 DN rms (max 7.6) in dark frames at analogue gain
15.6x, none at 1x, 4x and 8x (0.01 to 0.03 DN); two maps from different boots correlate 0.9987.
So it appears only above about 10x gain (dark scenes). `camera.mjs` passes the map
`/usr/local/share/phone-hdrplus/ov08d10-3264.fpn` (`camera-hdrplus/tools/fpn.py` builds it) when
the burst gain is 12 or more and the frame is 3264 wide; on held-out frames it took the pattern
from 1.49 to 0.17 DN. The preview and ISP bursts have no such correction.

Autofocus: the VCM works (control writes acknowledged, position registers read back). The
`ak7375_vcm_resume I2C failure: -6` lines come when a libcamera process enumerates the cameras;
0 failures in 5 starts with and 5 without `LIBCAMERA_SKIP_LENS` on kernel #120, earlier boots
failed on most starts; cause open, see `kernel/drafts/camera/night3/`. Kernel patch 0061
(`ak7375: retry the first write of resume, undo power-up on failure`) retries the write that is sometimes not
acknowledged (up to five times, 5 ms apart, 20 ms power-up delay for the AK7377, supplies off again when it still fails); it is in
the kernel tree, and its effect on the phone is not measured yet (UNVERIFIED). AF accuracy is still not judged (no scene).

Preview freeze at the shutter, measured with the maintainer's unpublished notes on a side server:
the preview image stops for 1.7 to 2.0 s (ISP burst) and 1.7 to 2.6 s (raw burst, front 4608
wide with 12 frames in night mode); the capture call itself takes 1.1 to 1.9 s. A `cam` raw capture
of 9 frames with no ISP takes 1.1 to 1.3 s and `cam -l` alone 0.24 s: libcamera start, sensor
start and stop cost about 0.8 s per process, so a restart cannot get below about 1.5 s with
the restart of the preview. Real fixes: keep the sensor streaming (zero shutter lag with a raw
tap in the preview pipeline, now that 4096x3072 runs at 30 fps) or hide it in the page. Not done.

Not done: daylight colour of main and ultrawide, AWB in mixed light, AF accuracy, the
GPU statistics cost (the 12 MP GPU ISP spends most of its time in the CPU statistics pass).

## OIS and PDAF on the main camera (camhw lane, 2026-10-18)

 Short version:

- OIS: ROHM BU63169 on CCI0 (stock `qcom,ois@0`, supply `cam_vdig` = pm8350c_l9 2.8 V, gyro on the module).
  Blocked. Its DSP needs a program and coefficient download plus init and calibration register lists at every power up; the
  register map is ROHM confidential and no firmware file exists on the stock partitions. The per-module data lives in the CamX
  sensor module binary on the phone's /odm (`com.qti.sensormodule.qtech_imx766_main.bin`). The owner will extract it with a separate
  tool, following the spec in `kernel/drafts/reversing/OIS-BU63169.md`; we stay clean room and do not disassemble vendor binaries.
  Our DT does not describe the OIS supply (vreg_l9c, 2.8 V, is not in `regulators-5`), so the chip (expected at 0x0e) cannot answer
  today: a read at 0x0e returns ENXIO with the lens rails on, 0x0c (the AK7377) acks. Without OIS the lens rests at its centre.
- PDAF: the IMX766 already sends phase detection data with every frame (our register lists enable it): CSI-2
  virtual channel 0, data type 0x30, 4096 samples x 768 rows, 10 bit packed (5120 bytes per row), next to the
  image (data type 0x2b). CAMSS drops it because no RDI takes that data type. Proven on kernel #122 with a test
  module (`kernel/drafts/camhw/0001`, `0002`, `camera-pdaf/phone-pd.sh`): CSID2 pad 2 to VFE2 RDI1 on VC0 DT 0x30
  captured 6 PD frames next to 6 image frames (ten SMMU write faults followed when both streams stopped, the known stop race; no hang).
  Even samples look like left, odd like right pixels (a guess from a dark scene). `camera-pdaf/pdaf_phase.c` computes the phase
  between them (checked on synthetic shifts only: error under 0.07 pair). The pipeline is drafted, not wired into the camera
  server. Not measured on a real scene: the main camera has only seen a dark desk and the torch sweep (11 lens positions) was
  pitch black, so there is no phase against lens position curve and no focus time or accuracy figure. It needs the owner to prop the
  phone facing a lit, textured target about 30 cm away for a lens sweep.

## Hardware ISP (isp lane, 2026-10-18; work in progress)

The Spectra hardware ISP is being brought up in stages. Today every camera still uses libcamera's software ISP, and stock
camss is restored after each experiment. Everything is in `port/camera-isp/` (README, test tools, data) and the dated
results in the maintainer's unpublished notes; the kernel patches for main are in `port/kernel/drafts/isp/`.

State (round 6, kernel #135, 2026-10-18 20:17): the IFE (VFE 680) pixel path turns the front camera's raw Bayer into NV12
in hardware and delivers it into normal v4l2 buffers on `msm_vfe0_video3`: demosaic, BT.601 full range colour transform,
chroma 4:2:0, rounding to 8 bit. Colour bars come out within 1 code of BT.601 on every bar, a real scene streams too, both
at 30.2 fps for 200 frames with every frame done. CPU while it streams: 1.5 to 2.6% of all 8 cores (the capture program
plus the test script), against 57% of one core for the software ISP preview. Power not measured yet.

Not done: the patches are not in the kernel yet (they need the full 0xf000 IFE register window in the DT; the test build
maps it by hand), there is no black level subtraction (black sits at 16 of 255), no white balance (the WB gain block
corrupts green on clipped input; under test), no lens shading, colour correction, gamma or 3A statistics, and libcamera
does not drive the node, so the Camera app does not use it.

A test round: `port/camera-isp/tools/phone-round.sh` on the phone, started from the Mac under the phone lock (see
`port/kernel/drafts/isp/README.md`). It loads the module built for the running kernel from `/var/tmp/isp/kNNN/`,
streams, and always restores stock camss (`cam -l` must show 4 cameras). Never load the isp modules outside the lock and
never leave them loaded: they block libcamera. The runner refuses to start while anything holds /dev/media0 or a video node.

Known: the register map of all 64 pixel modules is verified on this phone (each has a version word); ICP firmware is the
phone's own CAMERA_ICP (private, `port/camera-isp/fw-private`); SFE register access hangs the SoC (do not touch); BPS/IPE
register layouts are not public.

## What changed on 2026-10-17 

Daylight findings: the owner's first main-camera photo (08:37) was upright (main `rotate` is
right) but about two stops over (70% of pixels clipped) with a green cast on greys. Cause: the
simple IPA ran auto exposure on every 4th frame in 10% steps (front camera trace: gain 1x to 4x
in 3 s, not settled), and the burst started from the preview's exposure in sensor lines, which
mean a different time in the 4096x3072 mode. Clipped green also skews the grey-world white
balance toward green.

libcamera 0.7.2-4.6 (`port/packages/libcamera`, patches 0007 and 0008):
- 0007, simple IPA: auto exposure corrects up to one stop per statistics run (a dark room to
  daylight in about 20 frames instead of seconds); new controls `ExposureValue` (-4..4 stops),
  `AeEnable`, `ExposureTime` (us) and `AnalogueGain`. A pipeline started with
  `exposure-time=` and `analogue-gain=` begins there (with `ae-enable=false` it stays there).
  libcamerasrc exposes them as properties: `exposure-value`, `ae-enable`, `exposure-time`,
  `analogue-gain`.
- 0008, GPU ISP: lens shading (the `LensShading` table as a 17x13 texture, applied in linear
  light before the colour matrix). The GPU picture now has the corners the CPU one has, so photos
  can run on the GPU (about 10 ms a full frame instead of 60 to 100 ms on the CPU).

`shell/camera.mjs` (checks `pacman -Q libcamera`; with 4.5 it behaves as before):
- Preview at 30 fps (was 15 fps after the first frame: `slowSensor` is gone), I420 before the
  turn. The pipeline runs in `shell/camera-pipe.py` (Python GStreamer host, takes JSON commands
  on stdin), so exposure changes reach the running camera without a restart.
- Photos and bursts on the GPU ISP (`PHONE_CAMERA_STILL_ISP=cpu|gpu` overrides), started at the
  preview's exposure, read from the sensor (`readExposure`: exposure lines x (width + hblank) /
  pixel rate, gain code through the helper formulas in `GAIN`). Day HDR+ bursts: fixed exposure
  one stop under the preview, 3 settle frames, and `phone-hdrplus --tone` (new: local tone
  mapping for ISP frames, gives back up to about 1.3 stops and lifts shadows) so highlights keep
  detail. Night bursts keep auto exposure. `sens` per camera (photo mode brightness / preview mode
  brightness at the same exposure) corrects the seed; measured with a calibration script that is not
  published; default 1.
- Tap to expose: the page compares the tapped spot with the middle of the frame (the GPU ISP
  meters the centre 35%) in the current preview frame and sets exposure compensation
  (`POST /api/camera/ev`); drag up or down after a tap to change it (yellow square with a sun).
- Zoom: lens buttons macro, .6, 1, 2 (2 is the main camera cropped); pinch zooms the preview
  (CSS) up to `zoom` per lens (main 4x) and the photo is cropped to match (`videocrop`); pinching
  in at 1x moves to the ultrawide, zooming the ultrawide to 1x moves to the main camera.
- Video: Photo / Video switch above the shutter; an HD/4K chip on the main camera. H.264 (hardware `v4l2h264enc` on the iris codec,
  High profile; openh264enc only as the fallback; 1080p on main and front, 720p on ultrawide and macro, 30 fps CFR; main also
  4K30, 3840x2160 level 5.1, 49.5 Mbit/s measured against a 40 Mbit/s target, 151% of a core with preview and audio; docs/VIDEO.md)
  plus AAC from the microphone to
  `~/Videos/VID_YYYYMMDD_HHMMSS.mp4`; the turn is an MP4 orientation tag, not CPU work; the preview
  keeps running from the same frames. Stop sends EOS so the file is finalized. Without sound if
  the microphone pipeline fails.
- Viewer: the thumbnail opens every IMG_ and VID_ file, newest first; swipe sideways; Share, All Photos
  (opens the Photos app on this photo: `POST /api/photos/open {name}`, docs/APPS.md "Photos app"), Delete (tap
  twice; to Photos' Recently Deleted, restorable for 30 days); double tap zooms a photo. Thumbnails: the preview frame at the shutter, else `vipsthumbnail`
  (cached in `~/.cache/phone-camera/thumbs`). The camera is off while the viewer shows.

Autofocus (main camera, kernel #105: AK7377 voice coil, ak7375 driver, subdev named
`ak7375 N-000c`, `focus_absolute` 0..4095, 0 = far). libcamera's simple pipeline has no lens
control (no LensPosition or AF in 0.7.2; it only opens the lens subdev, which powers the coil
while a pipeline runs), so `shell/camera.mjs` does contrast autofocus:
- The coil is powered only while its subdev is open (closing parks the lens), so the server holds
  it open from the first preview frame until the camera closes, across photo pipelines too
  (about 40 mA, measured by main). `status.af.held` shows it.
- The preview pipeline has a second branch: a 30% square crop around the focus point, JPEG at
  quality 90 to fd 3; its size is the sharpness score. A valve drops it except during a sweep.
- Sweep: positions set with `v4l2-ctl -c focus_absolute`, each scored on the first crop frame
  75 ms later; coarse every 640 from 0 (stops two steps past a clear peak), then +-256 in steps
  of 128. 1.6 to 1.8 s measured with the old 512/384 steps (dark scene, accuracy not judged yet).
- First sweep 30 frames after the preview starts. Continuous mode watches only the preview
  frames' JPEG size: a change over 25% that then holds still (within 8% for 0.6 s) triggers a
  sweep on the middle. Nothing runs while the scene is static.
- Tap: `POST /api/camera/focus {x, y}` (0..1 in the portrait preview) sweeps at that spot (the
  page sends it with tap to expose; the yellow square pulses meanwhile). The point holds until
  the scene changes, then focus returns to the middle.
Cost (side server, main, static scene): pipeline 46% of a core, node 3%. PDAF needs CAMSS RDI1;
the capture works on a test module and the phase code exists, see "OIS and PDAF".

## Front camera (Samsung S5K3P9)

Kernel #68 adds a driver (`s5k3p9`, patch 0022, D-PHY 4 lanes on CSIPHY4, CCI1 at 0x10). It
probes (`dmesg`: "S5K3P9 chip id 0x3109") and captures raw frames through CSIPHY4, CSID1 and VFE1
(2304x1728 binned and 4608x3456 full, 10 bit GRBG); the sensor's test pattern arrives intact,
and the camera powers down afterwards. libcamera already lists it as "Internal front camera"
(`cam -l`, camera 2) and captures at 30 fps; our build 0.7.2-4.5 (`port/packages/libcamera`,
patch 0003) adds its gain helper for proper auto exposure. Raw tests: `/var/tmp/frontcam-raw.sh`.

The front (`s5k3p9`) and main (`imx766`) drivers are not loaded by udev: loaded at 8 s into
boot the front sensor's first CCI1 transfer timed out. `ovaltine-cameras.service` loads both
about 10 s after boot (`/etc/modprobe.d/ovaltine-cameras.conf` blacklists the udev autoload);
they probe at about 23 s.

## Main camera (Sony IMX766, C-PHY)

Kernel #71 added C-PHY support for CAMSS (patches 0023-0036, ported from an upstream series under
review) and an IMX766 driver (0037); kernel #117 and later run the full-rate modes. libcamera lists it as "Internal back camera" (camera 3,
`/base/soc@0/cci@ac15000/i2c-bus@0/camera@10`) with our gain helper (patch 0004) and the tuning
file `/etc/libcamera/ipa/simple/imx766.yaml` (stock CCM, black level and lens shading). Sensor
modes (all 10-bit RGGB, 3 trios on CSIPHY1):

| Mode | Binning | fps | C-PHY link | Used for |
|---|---|---|---|---|
| 2048x1536 | 4x4 | 30 | 588 MHz (1176 Msym/s per trio, the stock rate) | preview, night bursts |
| 4096x3072 | 2x2 | 30 (kernel #117+, measured 29 to 31 fps) | 573.6 MHz in dmesg during the 2026-10-18 test (DT lists 573.6, 547.2 and 588 MHz) | photos, HDR+ bursts |
| 4096x2304 | 2x2 (UNVERIFIED) | 30 (measured 29 to 31 fps) | same | 4K video (cropped to 3840x2160) |

The first two rows were tested 2026-10-16 (4096x3072 at 15 fps then); on 2026-10-18 `cam` raw 4096x3072 and 4096x2304 ran at 29 to 31 fps with no CSIPHY or CSID errors (only the old "cpas qch quiesce ... camnoc not idle" after a stop). libcamera picks the
4096x3072 mode for any request above 2040x1536, and the CPU ISP crops rather than scales, so ask
for 2040x1536 to get the binned mode, or pin it with `libcamerasrc
sensor-config=sensor/config,width=2048,height=1536,depth=10` (the app does). The full 8192x6144
mode is not offered. Autofocus: the AK7377 voice coil works (contrast AF, see above). Exposure and gain:
the AGC moved the sensor to exposure 6695 lines and gain code 15064 (about 12x) in a dark room,
so both respond; levels in light are UNVERIFIED.

## Macro camera (OmniVision OV02B10)

Since kernel #96 the DT links it to CSIPHY0 (one lane, 330 MHz) and it streams through CSID lite 0
and VFE lite 0: libcamera camera 4, `/base/soc@0/cci@ac16000/i2c-bus@0/camera@3d`, 1600x1200
BGGR at 30 fps (the software ISP gives up to 1592x1200). Tested 2026-10-17 in a dark room: 20
frames at 30 fps with `cam`, the app preview at 14 fps (GPU ISP, 45% of a core), a 1200x1592
photo in 2.0 s. Fixed focus, about 4 cm. Tuning file `/etc/libcamera/ipa/simple/ov02b10.yaml`
(stock CCM and lens shading, not checked in light). No HDR+ burst (one still). Orientation
UNVERIFIED (DT rotation 270, app `rotate` counterclockwise).

## The Camera app

`apps/camera` (page) and `shell/camera.mjs` (server). The server runs one `gst-launch-1.0`
pipeline at a time, as the phone user, and the page only talks to it.

Preview: `libcamerasrc` with the software ISP on the GPU (`LIBCAMERA_SOFTISP_MODE=gpu` in the
gst-launch environment only), which debayers and scales the whole sensor frame straight to
720x540; `videorate` down to 15 fps, turned to portrait (`videoflip method=clockwise`),
`jpegenc quality=70` to stdout. The server cuts the JPEGs apart and sends them to the page as
`multipart/x-mixed-replace` (an `<img>` shows it). If the GPU preview fails before its first
frame (an error or nothing within 8 s), the server switches to the CPU ISP until it restarts:
that one crops instead of scaling, so it asks for 1600x1200 (back) or 2304x1728 (front) and
`videoscale` shrinks it. `status.isp` says which one runs; `PHONE_CAMERA_PREVIEW_ISP=cpu` in the
server environment forces the CPU. Hardware ISP (opt-in, main and front, libcamera 0.7.2-16+):
`PHONE_CAMERA_PREVIEW_ISP=ife` runs the preview on the IFE (NV12 straight from the hardware: the capture costs 4% of a
core at 720x540 or 1080p against 15 to 20% for the GPU ISP, measured 2026-11-07), `PHONE_CAMERA_VIDEO_ISP=ife` records
from it into the iris encoder (libcamera -17: labelled full range, 0031). Both fall back to the GPU ISP before the first
frame. Not the default yet: no lens shading on the IFE (corners darker), contrast autofocus only. libcamera -17 (0032)
also clears links left by one camera's capture that broke the next one through the same CSID (front after an IFE
capture: VIDIOC_STREAMON "Broken pipe"). The sensor keeps running at 30 fps (the simple pipeline
ignores a caps framerate and resets `vertical_blanking` at every start).

Cost of the preview pipeline (gst-launch, % of one core, 2026-10-16, kernel #80):

| | CPU ISP (before) | GPU ISP (now) |
|---|---|---|
| back, ultrawide | 155% | 44% |
| front | 192% | 48% |

Since 2026-10-16 night the server also halves the sensor's own frame rate once the preview
runs: libcamera has no frame duration control here and sets `vertical_blanking` only at
configure, so after the first frame the server doubles the frame length on the sensor subdev
(`slowSensor` in `shell/camera.mjs`). Main camera preview pipeline: 52% of a core with the sensor
at 30 fps, 38% at 15 fps. Photos and bursts start a new pipeline at 30 fps (faster auto exposure).
The GPU runs at its lowest clock (220 MHz) for this. Time from opening the app to the first
frame: about 0.4 to 0.6 s. The front preview on the CPU ISP was a 2x centre crop (libcamera
picks the 4608x3456 mode for a 2304x1728 request and the CPU ISP crops); the GPU preview shows
the whole frame. (Superseded 2026-10-18: the GPU ISP has lens shading since patch 0008 and the
`bayer_10p_hq.frag` shader of patch 0009 removed the faint 288-pixel colour blocks and the block grid; on the test pattern the GPU and
CPU ISP agree, see the top of this file. Raw HDR+ photos do not use either ISP.)

The page stops the camera while the home page's lock screen shows (it covers the app without
hiding it; checked 2026-10-16: an app opened by `/api/navigate` while locked used to stream
behind the lock screen) and starts again after the unlock.

Shutter: the preview stops, a second pipeline runs at 3264x2448 (full sensor mode) for 12
frames so auto exposure settles, the last frame is saved with `jpegenc quality=92` to
`~/Pictures/IMG_YYYYMMDD_HHMMSS.jpg` (`_1`, `_2` if the second is taken), then the preview
starts again. About 1 s from tap to file. Work files go to `~/Pictures/.camera-tmp/` (same
filesystem, so the final step is a rename). The JPEG has no EXIF.

HDR+ burst (2026-10-16, port tree `camera-hdrplus/`, installed on the phone; this describes the RGB burst, which is now only the
fallback for main, ultrawide and front: they take raw bursts, see the top of this file): when
`/usr/local/bin/phone-hdrplus` exists, the shutter takes a burst instead of one still. The
preview stops, `gst-launch` writes the last 8 RGB frames (front: 6) of the full-size mode to
`/dev/shm/phone-camera-*`, the preview starts again, and `nice -n 10 phone-hdrplus` aligns,
merges and finishes them in the background (one at a time, at most 3 waiting). Night mode (the
moon button, top left) takes 15 frames (front: 12) of the binned mode and brightens by 0.8 EV.
Night frame length (libcamera 0.7.2-17 patches 0029 and 0030, `nightFrameUs` in camera.mjs): before a night
burst the server reads the gyroscope (`phone-gyrod`, 0.4 s at 200 Hz) and picks the longest frame that keeps motion blur
within 2 pixels at the night frames' focal length (about 1420 px): on a stand or a table 324 ms (the most the IMX766's
2048x1536 mode allows), in the hand 40 to 140 ms, never under 33 ms; 66 ms when there is no gyroscope;
`PHONE_CAMERA_NIGHT_FRAME_US` fixes it. `LIBCAMERA_SIMPLE_MAX_FRAME_US` sets the sensor's frame length for that burst and
auto exposure fills it before it raises the gain. `status.lastNight` = `{rate (rad/s), us}` of the last night burst.
Until the JPEG is written the photo URL serves the last preview frame and `status.processing`
lists the name; the page shows a ring on the thumbnail. If the merge fails the preview frame is
saved; if the burst fails the single still runs. Settings: `hdr` in `CAMERAS`. Build and
options: `camera-hdrplus/README.md` (port tree). Install on the phone:
`cd camera-hdrplus && nice -n 19 make -j2 && sudo make install` (the Makefile builds NEON
only: this SoC has SVE turned off, and `-mcpu=cortex-a710` code with SVE2 died with "Illegal
instruction"). Tested on the phone 2026-10-16 (dark room): tap to preview back 3.3 to 3.8 s
(the preview freezes while the burst is captured), merged JPEG about 7 s after the tap.
phone-hdrplus alone: back 8 x 3264x2448 in 2.5 to 3.1 s, front 6 x 4096x3072 in 3.7 to 4.2 s,
night 15 x 1600x1200 in 1.2 s, niced, all cores. The JPEG is portrait (pixels turned, EXIF
orientation 1).

Power: the preview stops 5 s after the last page disconnects (a page that stops reading, for
example a frozen WebKit process, counts as gone after its send buffer stays full for 5 s), at once on `POST
/api/camera/stop` (the page sends it when it is hidden or closed), and the page pauses itself
after 2 min without a touch or when the screen locks ("Camera paused", tap Continue). Then the
CCI is `suspended` and `titan_top_gdsc` is `off-0` again (checked 2026-10-16).

Cost while previewing (top, 2026-10-16, dark room): `gst-launch-1.0` 75% to 145% of one core,
the home page's WebKit process about 50% (decoding the JPEGs) and Hyprland about 45%. The
source and CPU debayer alone at 30 fps take about 90% (pipeline to `fakesink`); `videorate`
keeps scaling, rotation and JPEG at 15 fps.

Page: full-screen black viewfinder (black in every theme, like the stock cameras), shutter at
the bottom, the last photo as a thumbnail on the left (tap: an in-app viewer with All Photos, which
opens the Photos app on that photo), a flashlight toggle on the right (the control center LED; the app
turns it off on close if it turned it on). Space, Enter or a volume key also takes a photo when
the page has the keys. States: "Starting camera", "Camera unavailable" with the gst error and
Try again, "Camera paused".

Cameras and lenses: the app opens on the main camera. Round lens buttons above the shutter pick
the back camera (iOS style, widest first: macro (a flower), 0.6 for the
ultrawide, 1x for the main); the round flip button right of the shutter switches to the front
camera and back to the last back lens. The flashlight is the round button at the top right. The
server picks the camera with `libcamerasrc camera-name=<libcamera id>` (`CAMERAS` in
`shell/camera.mjs`: `main` IMX766, `ultrawide` OV08D10, `macro` OV02B10, `front` S5K3P9). A camera
is offered only while a V4L2 subdev named after its sensor exists (`/sys/class/video4linux/*/name`).
Per camera: preview and still sizes, the preview sensor mode (`sensor`), `rotate`, `mirror`. The
old state value `back` (it meant the ultrawide) now means the main camera. Front preview: 2304x1728 (the binned mode, asked at full size because the debayer
crops) scaled to 720x540, 14.7 fps measured. The front preview is mirrored on screen by the page
(CSS `scaleX(-1)`); the saved photo is not mirrored. The front still is 4096x3072: the software
ISP refuses 4608x3456 ("not-negotiated"), 4096x3072 works (a center crop, UNVERIFIED), 8 frames
to settle, about 1.5 s per photo. The choice is saved in `~/.local/state/phone-camera.json`. A
switch closes the streams, stops the pipeline, and the page reconnects; the 600 ms gap between
pipelines still applies. After the app closes both CCI blocks are `suspended` and
`titan_top_gdsc` is `off-0` (checked 2026-10-16 after front and back photos).
`rotate` follows the DT rotation (90: `"clockwise"`, 270: `"counterclockwise"`), so the main and
macro turn the other way from the ultrawide and front. All four are UNVERIFIED (dark room only):
if one camera's photos are sideways or upside down, swap its `rotate`.

Main camera: preview from the binned 2048x1536 mode (GPU ISP, 720x540), photos and HDR+ bursts at
4096x3072 (6 frames), night bursts 12 frames of 2040x1536.

The software ISP needs a readable dma-heap: after the 2026-10-16 06:00 reboot `/dev/dma_heap/system`
was `root:root 0660`, so libcamera failed with "Could not open any dma-buf provider" and every
pipeline died with "not-negotiated". `chmod 666 /dev/dma_heap/system` fixes it until the next
reboot; a udev rule (86-phone-camera.rules) should set `KERNEL=="system", MODE="0666"`.

Routes (also in docs/API.md):

| Route | What |
|---|---|
| `GET /api/camera/stream` | the preview, `multipart/x-mixed-replace; boundary=frame`; starts the pipeline |
| `GET /api/camera/status` | `{running, capturing, clients, error, fps, frames, isp, last, camera, mirror, cameras, hdr, processing, lastHdr, ev, controls, stillIsp, video, recording}`; `cameras` lists the ones present as `{id, label, facing, zoom, mm}`; `last` is the newest `IMG_*.jpg` or `VID_*.mp4`; `controls`: libcamera 4.6 controls present; `recording`: `{name, ms, audio}` or null |
| `POST /api/camera/capture {night, single, zoom}` | burst (HDR+) or still -> `{ok, name, ms, pending, frames, night, seed}` or `{ok:false, error}` (`busy` while one runs, 3 merges wait, or a recording runs) |
| `POST /api/camera/focus {x, y}` | tap to focus on the main camera (sweep at that spot) -> `{ok, pos, ms}` |
| `POST /api/camera/ev {ev}` | exposure compensation, -2..2 stops, applied to the running preview -> `{ok, ev, live}` |
| `POST /api/camera/record {action}` | `start` or `stop` a video -> `{ok, name, ms}` |
| `POST /api/camera/switch {camera}` | `main`, `ultrawide`, `macro` or `front` (`back` = `main`; no body: front, or back to the last back lens) -> `{ok, camera, mirror}` |
| `POST /api/camera/stop` | close every preview stream, end a recording, stop the camera now; with `{id}` (the page's `streamId`, sent with its unload beacon since 2026-10-29) only that page's stream, and the camera keeps running while another page watches: a late beacon from a closed Camera page ended the reopened page's stream |
| `GET /api/camera/photos` | `{items: [{name, video, pending}]}`, newest first |
| `GET /api/camera/photo?name=` | the photo or video (videos with Range) |
| `GET /api/camera/thumb?name=` | a small JPEG |
| `POST /api/camera/delete {name}` | move it to the trash |
| `POST /api/camera/open {name}` | open it in Loupe (photo) or the default player (video) |

Settings in `shell/camera.mjs`: `CAMERAS` (per camera: id, `rotate`, `mirror`, `zoom`, `mm`, `preview`, `still`, `hdr`, `video`), `GRACE_MS`, `SETTLE_MS` (`PHONE_CAMERA_SETTLE_MS`).

## The pipeline

    OV08D10 (CCI bus 4, addr 0x36) -> CSIPHY2 -> CSID0 -> VFE0 RDI0 -> /dev/video0
    raw SBGGR10 packed, 3280x2460, 30 fps, 2 lanes at 360 MHz

The shipping path has no hardware ISP (mainline CAMSS has no VFE "pix" path on SM8450; ours is a test module, see "Hardware ISP"),
so the frames are raw Bayer. libcamera's `simple` pipeline handler finds the camera on its own
(`qcom-camss` is in its device list with the software ISP on, libcamera
`src/libcamera/pipeline/simple/simple.cpp:266`), configures the media links and formats, and
its software ISP does black level, demosaic, white balance, gamma and auto exposure.

Kernel side: `kernel/drafts/camera/STAGE1-NOTES.md` (patches 0011 to 0019, module parameters
`qcom_camss.clk_park=1 cpas_ops=6`, `camcc_sm8450.shared_rcg=1`, all defaults).

## Tuning (colour, black level, lens shading)

Status 2026-10-16: installed for `ov08d10` and `s5k3p9`, with lens shading (`tuning/simple-lsc`,
needs libcamera 0.7.2-4.5). Tested only in a dark room: true blacks, corners of the front camera
lifted from 11 to 20 against a centre of 30. `imx766` installed 2026-10-16 night (`simple-lsc`,
dark room only). `ov02b10` installed 2026-10-17 (same, dark room only).
`/etc/libcamera/ipa/simple/<model>.yaml` replaces `uncalibrated.yaml` for that sensor. They carry the stock black level (64 at 10 bits)
and the stock colour correction matrices, decoded from the phone's own odm tuning files.
Source and generator: `port/packages/libcamera/tuning/` (README there). Overlay copies:
`port/rootfs/overlay/etc/libcamera/ipa/simple/`.

Try one without installing (as the phone user):

    LIBCAMERA_SIMPLE_TUNING_FILE=/path/ov08d10.yaml cam -c 1 --capture=24 \
      -s width=1600,height=1200,pixelformat=BGR888 --file=/tmp/f-#.ppm

libcamera 0.7.2 has no lens shading in the software ISP; corners are 3 to 5 times darker
than the centre on these lenses. Patch `port/packages/libcamera/0006-...` adds it to the CPU ISP
(built in 0.7.2-4.5; 4.4 crashed in `applyLsc` because `DebayerCpu::configure` never sets the
output pixel size, fixed in 0006). Only install `simple-lsc` files with a libcamera built with
0006: an unknown algorithm name makes the IPA reject the whole file.

CPU ISP cost per frame (Benchmark log, ms, 2026-10-16):

| | uncalibrated | tuning | tuning + lens shading |
|---|---|---|---|
| ultrawide 1600x1200 | 18.5 | 20.0 | 22.3 |
| ultrawide 3264x2448 | 24.9 | 36.0 | 58.1 |
| front 2304x1728 | 26.1 | 32.0 | 36.9 |

The GPU ISP takes 7 to 9 ms for the front frame, but has no lens shading.

## Packages and config

| What | Where |
|---|---|
| libcamera 0.7.2 (+ libcamera-ipa, libcamera-tools, gst-plugin-libcamera) | our build from `port/packages/libcamera` (0.7.2-4.7 installed 2026-10-18, patches 0001-0011: sensor helpers for all four sensors, GPU output cache sync, lens shading in the CPU and GPU ISP, faster auto exposure and exposure controls, the 10 bit HQ shader, chromaticity vote white balance, `LIBCAMERA_SKIP_LENS`; 4.6 stays in `/var/tmp/libcamera-46` for rollback); pinned with IgnorePkg |
| `/etc/libcamera/ipa/simple/{imx766,ov02b10,ov08d10,s5k3p9}.yaml` | tuning files with lens shading (see Tuning) |
| `/usr/local/bin/phone-hdrplus` | the HDR+ merge (port tree `camera-hdrplus/`) |
| pipewire-libcamera | lets PipeWire (WirePlumber) offer the camera to apps |
| snapshot | GNOME Snapshot 51, hidden from the grid; preview not working (Known problems) |
| `/etc/libcamera/configuration.yaml` | `software_isp.mode: cpu`, the default for every app; the Camera app's preview picks the GPU itself |
| `/etc/wireplumber/wireplumber.conf.d/50-phone-camss.conf` | hides the 15 raw CAMSS `/dev/video*` nodes from PipeWire, so apps see one camera |
| `/etc/udev/rules.d/86-phone-camera.rules` | makes the `reserved` (CMA) dma-heap root-only, so the software ISP of the user session takes its buffers from the system heap |

Sources of the three config files: `port/rootfs/overlay/etc/...` (push with `tools/push-overlay`).

## Commands

    cam -l                                  # list cameras (as the phone user)
    cam -c 1 -I                             # formats and sizes the software ISP offers
    cam -c 1 --capture=30 -s width=1600,height=1200,pixelformat=XRGB8888 --file=/tmp/f-#.ppm
    wpctl status | sed -n '/Video/,/Settings/p'   # the PipeWire camera node ("ov08d10")
    gst-launch-1.0 libcamerasrc ! videoconvert ! autovideosink
    # frames through PipeWire (what apps use), 20 JPEGs:
    gst-launch-1.0 pipewiresrc num-buffers=20 ! videoconvert ! jpegenc ! multifilesink location=/tmp/pw-%02d.jpg
    # color bars from the sensor (check the path in the dark); set back to 0 afterwards:
    v4l2-ctl -d $(media-ctl -d /dev/media0 -e "ov08d10 4-0036") -c test_pattern=1

Sensor controls (the subdev is `media-ctl -d /dev/media0 -e "ov08d10 4-0036"`, `v4l2-ctl -d
<subdev> -L`): exposure 6 to 3730 lines, analogue_gain 128 to 2047 (128 = 1x), digital_gain
1024 = 1x, vertical_blanking 2512 to 31543, test_pattern (color bar). The software ISP drives
exposure and analogue gain.

## Power

`qcom-camss` loads at boot (the blacklist was dropped on 2026-10-16). When no app streams, the
camera block is off: `cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status` says
`suspended`, `/sys/kernel/debug/pm_genpd/titan_top_gdsc/current_state` says `off-0`, and the
camera clocks are parked at 19.2 MHz with no users. Closing the camera app stops the stream and
returns to that state within a second or two.

## Daylight check (left for the owner)

Everything above was tested in a dark room with the phone lying on the table. In daylight, with
the phone upright:

1. Open Camera, back camera: is up up? If the picture is turned, swap `rotate` of
   `CAMERAS.back` in `shell/camera.mjs` between `"clockwise"` and `"counterclockwise"` (the DT
   says rotation 90, which is `clockwise`). Same for the front (`CAMERAS.front`, DT 90 after the
   driver's flip, see the front camera section).
2. Take a photo with each camera and open it: upright, colours natural (white walls white, no
   green or magenta cast), corners not darker than the centre (lens shading), exposure right.
3. Compare the preview (GPU ISP) and the photo (CPU ISP): the preview may look flatter.
4. If colours are off, the tuning files are in `/etc/libcamera/ipa/simple/`; deleting one falls
   back to `uncalibrated.yaml` for that sensor.

## Known problems

- PipeWire (2026-10-28): WirePlumber's libcamera monitor starts at about 16 s and the sensor drivers
  bind at about 26 s (`ovaltine-cameras.service`), and libcamera does not rescan, so PipeWire listed no camera. The
  service now restarts each user's WirePlumber when the drivers are bound (`/usr/lib/ovaltine/ovaltine-cameras-ready`,
  `ExecStartPost`); `wpctl status` then lists ov08d10, imx766, ov02b10 and s5k3p9, the sensors stay runtime-suspended
  and `cam` still captures beside it. But a stream from any of the four nodes fails to link: `gst-launch-1.0
  pipewiresrc target-object=<node.name or object.serial> ! fakesink` ends with "target not found" (pipewire logs
  `error -32 ... target not found`), so the `pipewiresrc` command under "Commands" does not work today and the
  browser gets no frames (docs/BROWSER.md, "Camera"). Next: WirePlumber linking debug (`WIREPLUMBER_DEBUG=4` on a
  restart) to see why the camera nodes are not link targets.
- Snapshot: the stream runs (`pw-top` shows `org.gnome.Snapshot` linked to the `ov08d10` node,
  BGRx 1920x1080 at 30 fps, the CPU debayer at 15 ms a frame), the sink takes caps
  `video/x-raw(memory:SystemMemory) BGRx 1920x1080`, but no buffer ever reaches
  `gtk4paintablesink`, so the preview is black. The same node gives good frames to
  `gst-launch-1.0 pipewiresrc` (test pattern). `GDK_DISABLE=dmabuf` does not help. With
  `GST_DEBUG=2` Snapshot also logs `encodebasebin: Unknown factory: jifmux` although
  `gst-inspect-1.0 jifmux` finds it (gst-plugins-bad-libs), which is probably why taking a
  picture fails. Next steps: run Snapshot outside the portal path, or try another app.
- Night or a dark room: before libcamera 0.7.2-17 the main camera's night frames stopped at the sensor's default 33 ms
  (libcamera never lengthened the frame, and it misread the 2048x1536 mode's line time after the 4096x3072 preview, so
  night bursts got half the exposure they asked for). Since -17 night frames are as long as the hand allows (below).
- The GPU (EGL) debayer gave all-zero frames up to kernel #77: `CONFIG_DMABUF_DEBUG=y` stripped
  the page information that drm/msm needs to map a foreign dma-buf, so the GPU never saw the
  buffers (one import also logged about 1700 `__arm_lpae_unmap` warnings). Kernel #80 turns it
  off and the GPU debayer works. Test: `port/kernel/drafts/camera/gpu-dmabuf/` (egltest.c).
  Its picture differs from the CPU ISP's (see "The Camera app"), so only the preview uses it.
- Dark scenes: HDR+ photos show horizontal streaks (portrait), the sensor's column noise at high
  gain. A single frame has them too; the merge removes random noise but keeps fixed patterns, so
  they stand out. Not seen in a lit scene yet (UNVERIFIED). A column-offset correction in
  phone-hdrplus would help.
- The shutter freezes the preview for 1.7 to 2.6 s (measured 2026-10-18 on a side server; a new pipeline per burst,
  libcamera start and stop cost about 0.8 s). It was 3.3 to 3.8 s with the old CPU ISP burst.
- Stopping and starting the camera within a second used to fail ("cci timeout", "failed to reset
  sensor") because the sensor was powered off at every stop with no minimum off time. Kernel #67
  (patch 0021) keeps it powered for 1 s after a stop and enforces 500 ms off; ten back-to-back
  captures now pass.
- The ultrawide and macro are fixed focus; no flash sync. The main camera has contrast autofocus (PDAF and OIS: see above).
- libcamera warns that the ov08d10 driver lacks crop rectangles (`get_selection`). Harmless.
  Its location and rotation come from the DT since kernel #96 (patch 0047).
