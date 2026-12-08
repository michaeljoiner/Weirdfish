# Video: hardware decode and encode

The SoC has a video codec block (Qualcomm "iris", VPU 2.0 with 4 pipes). Mainline drives it
with `qcom-iris`, a V4L2 stateful mem2mem driver. Without it every video decodes on the CPU: a
1080p YouTube video in the browser takes 110 to 139% of a core, and the Camera app encodes
H.264 with openh264 in software.

Status (2026-11-01, kernel #167): GStreamer and WebKitGTK decode H.264, HEVC and VP9 on iris with working seeks (see
"GStreamer and seeking"); Player decodes on iris too since 2026-11-07 (its GStreamer engine, see "Players"). Status (2026-10-18, kernel #122): the codec works and the apps use it. The browser and web apps decode H.264 and VP9
on it, also with the GPU process sandboxed (flag in `shell/webapps.mjs` and `config/chromium-flags.conf`, AV1 hidden by `config/chromium-webapp/codecs.js`; applies at the browser's next start), the
Camera app encodes H.264 on it (1080p30 and 4K30). Still software: AV1
(no hardware), HEVC in web pages, video encode in web pages (MediaRecorder, WebRTC) and Player. GStreamer players were
in software from 2026-10-21 until kernel #167 fixed the flushing-seek stall (see "GStreamer and seeking").

## The hardware

| Item | Value |
|---|---|
| Block | `video-codec@aa00000`, compatible `qcom,sm8450-iris` (sm8450.dtsi; SM8475 has the same block) |
| Driver | `qcom-iris` module (`CONFIG_VIDEO_QCOM_IRIS=m`, from arm64 defconfig), `drivers/media/platform/qcom/iris` |
| Decode | H.264, HEVC (Main, Main 10), VP9 (profile 0 and 2). No AV1: this firmware has no AV1 decoder |
| Encode | H.264, HEVC, landscape frames only, width a multiple of 128 (measured 2026-11-09 on #185 with GStreamer `v4l2h264enc`: 1280x720, 1280x576, 1536x688, 1792x800, 1920x1080, 2304x1032, 2304x1080 encode; every portrait size (1080x1920, 720x1280, 1088x2304) and 1600x720, 2400x1080 fail with firmware "session error 0x1000005"). Portrait content is turned a quarter for the encoder and tagged back (bin/screenrec) |
| Firmware | `/usr/lib/firmware/qcom/sm8475/oneplus/ovaltine/vpu20_4v.mbn`: this phone's own signed stock file (`/vendor/firmware/vpu20_4v.mbn`, `video-firmware.2.4`, one ELF, not split). Private: never upload or copy it off the Mac or the phone |
| Memory | `video_mem` at 0x9fd00000, 7 MiB (stock `video_region`); the firmware needs 0x6ff020 bytes |
| Nodes | `/dev/video-dec0` and `/dev/video-enc0` (udev symlinks, `/etc/udev/rules.d/88-phone-video-codec.rules`); the `/dev/videoN` numbers move with probe order. `v4l2-ctl -d /dev/video-dec0 --all` |
| Power | Firmware loads on the first open of a node. Runtime PM turns the core off 1.5 s after the last use; nothing runs while idle |

Kernel: the `&iris` node in `port/kernel/dts/sm8475-oneplus-ovaltine.dts` (the same two lines
`sm8475-realme-senna-b.dts` has: `firmware-name` and `status = "okay"`), since kernel #112. The firmware source copy
on the Mac is `port/rootfs/firmware/qcom/sm8475/oneplus/ovaltine/vpu20_4v.mbn` (build-rootfs.sh
installs it).

## Who uses it

| User | Path | Needs |
|---|---|---|
| Any GStreamer app (WebKitGTK pages, playbin/decodebin; Showtime was removed by the owner 2026-10-29) | iris: `decodebin` picks the `v4l2h264dec`, `v4l2h265dec`, `v4l2vp9dec` elements (rank 257) since kernel #167 fixed the flushing-seek stall; `GST_PLUGIN_FEATURE_RANK` in `hypr/hyprland.lua` only orders the VP9 software fallback | see "GStreamer and seeking" |
| FFmpeg 9 | `-c:v h264_v4l2m2m` / `hevc_v4l2m2m` / `vp9_v4l2m2m` (decode). Encode does NOT work (2026-11-09, FFmpeg 9.0.2 on #185): `h264_v4l2m2m` and `hevc_v4l2m2m` end in EINVAL ("Task finished with error code -22") or a segfault at every size, with "session error 0x1000005" in dmesg; GStreamer `v4l2h264enc` encodes on the same kernel. Encode with GStreamer | nothing (decode) |
| Player (default for video and audio, apps/player) | GStreamer engine (default since 2026-11-07): iris for H.264, HEVC, VP9; libmpv (software) with `"engine": "mpv"` | see "Players" |
| Browser (Chromium) | `V4L2VideoDecoder` in the GPU process (sandboxed, node opened by a helper) | `--enable-features=AcceleratedVideoDecoder` (already in the flags), the GPU sandbox shim (docs/BROWSER.md "Sandbox"), AV1 hidden from sites; see "Browser" |
| Camera recording | `v4l2h264enc` (`shell/camera.mjs` `recordDesc`), openh264 only as a fallback | see "Camera recording" |
| mpv 0.41 (installed for Player) | `--hwdec=v4l2m2m-copy` (FFmpeg's wrapper; `drm` and `vaapi` do not apply: those are stateless or VA-API) ran at 289% of a core at 1080p60 (software: 131%) on 2026-10-17 and at 520% in Player on 2026-10-29 | do not use (see "Players") |

## Browser

Seeking re-checked 2026-10-31 (test profile): H.264 and VP9 1080p on `V4L2VideoDecoder`,
seven seeks each land within 0.4 s and keep playing, pause and play work, no iris error. Chromium drains or reopens the
decoder on a seek, so it never meets the GStreamer flush bug. HEVC with `--enable-features=PlatformHEVCDecoderSupport`:
V4L2 is selected, the first decode fails and this build has no software HEVC to fall back to, so HEVC stays hidden.
Testing on the phone with the screen off needs memd's freezer out of the way (it freezes app scopes 3 s after screen off):
`memd.py ctl set 'allow=["chromium-browser"]'` for the test, `allow=[]` after.

Verified 2026-10-18 on a real Wayland window (test profile, `tools/video/play.html`, DevTools Media domain = the data of
chrome://media-internals): with `--enable-features=AcceleratedVideoDecoder` the decoder is `V4L2VideoDecoder`,
`kIsPlatformVideoDecoder = true`, log "Selected V4L2VideoDecoder", for H.264 and VP9 (HEVC and AV1 are not offered to
pages). `chrome://gpu` style `SystemInfo.videoDecoding` stays empty here; do not use it as the check.

The GPU sandbox. On a stock run the GPU process was not sandboxed at all (`SystemInfo` `sandboxed: false`, `Seccomp: 0`): Mesa
starts threads before Chromium starts its sandbox, Chromium logs "InitializeSandbox() called with multiple threads in process
gpu-process" and carries on (`sandbox/policy/linux/sandbox_linux.cc`), so the V4L2 opens (`/dev/video0..255`,
`media/gpu/v4l2/v4l2_device.cc`) just worked. That gap is closed now (the browser needs one restart to pick it up). With the sandbox on,
Chromium's hook grants V4L2 nodes only on ChromeOS and Chromecast (`content/common/gpu_pre_sandbox_hook_linux.cc`), so the decoder
failed ("Cannot select V4L2VideoDecoder ... kUnsupportedConfig", FFmpeg software decode, renderer 85% + GPU 22%). The fix is in the
sandbox shim, not in Chromium: a small helper process forked before seccomp opens only the iris decoder node (found by driver name
in `/sys/class/video4linux`) and hands the descriptor to the GPU process (docs/BROWSER.md "Sandbox"). The out-of-process decoder
route (`UseOutOfProcessVideoDecoding`, whose utility sandbox allows `/dev/video-dec0..4`) offered no V4L2 decoder on this build in
one test (weak negative) and was not used. A patched Chromium allowlist would be the proper fix
(open; building Chromium on the phone costs days: about 7 GB RAM, one-hour-plus links, 60 GB of tree and objects).

AV1: YouTube picks AV1 whenever the browser offers it, and Chromium's built-in dav1d decodes it on the CPU (480p: renderer 75%,
about 112% of a core in all). No switch turns it off (compile time, `media/base/supported_types.cc`), so `codecs.js` (static
content script, page world, every frame) reports AV1 as not playable in `MediaSource.isTypeSupported`, `canPlayType`,
`MediaCapabilities.decodingInfo` and WebCodecs. YouTube then serves VP9 and the decoder is iris. Only AV1 is hidden. It is the
same thing the h264ify extensions do and touches no ads, accounts or requests. To drop it, remove the second entry in
`config/chromium-webapp/manifest.json`.

Measured (10 s windows, % of one core, screen off, the same 1080p60 H.264 Big Buck Bunny page):

| | decoder | renderer | GPU process | browser | total |
|---|---|---|---|---|---|
| default flags | FFmpegVideoDecoder | 122 | 40 | 13 | 175 |
| AcceleratedVideoDecoder | V4L2VideoDecoder | 16 | 58 | 16 | 90 |
| VP9 1080p30 file, iris | V4L2VideoDecoder | 10 | 29 | 13 | 52 |
| YouTube 480p, AV1 (before codecs.js) | Dav1dVideoDecoder | 75 | 17 | 12 | 112 |
| YouTube 480p, VP9 (with codecs.js) | V4L2VideoDecoder | 25 | 14 | 10 | 58 (incl. network 6, audio 3) |
| VP9 1080p30, GPU process sandboxed | V4L2VideoDecoder | 10 | 24 | not listed | not listed (sandbox lane, 2026-10-18) |
| H.264 1080p60, GPU process sandboxed | V4L2VideoDecoder | 16 | 46 | not listed | not listed (same) |

The two sandboxed rows come from the sandbox lane's run (the maintainer's unpublished notes gives the decoder and the fact, the percentages
were passed on by main); the browser process and total were not recorded. The GPU process still draws every frame and copies the decoder's output, so the browser total stays far above FFmpeg's 10%.
Dropped frames: 3 of 886 (hardware) against 2 of 884 (software) on the H.264 clip; 14 of 447 on the VP9 clip (the first seconds).
Idle: the flagged browser on a blank page holds no V4L2 or camera node, no power domain is on, 0 to 1% CPU; the codec's power
domain is on only while a video plays (`video_cc_mvs0_gdsc`). Not measured: a lit screen with a fullscreen 1080p YouTube (the
phone was locked and the shell would not open the browser).

## Camera recording

`shell/camera.mjs` `recordDesc`: `v4l2h264enc` (NV12 in, High profile, level 4.1, or 5.1 for 4K, variable bitrate with the
camera entry's `kbps` as target and 1.5x peak, a key frame every 2 s), `openh264enc` when `/dev/video-enc0` is missing,
`PHONE_CAMERA_SWENC=1` is set, or a hardware recording dies before its first frame (retried once in software). Sizes: 1080p30
at 12 Mbit/s (main), 4K30 at 40 Mbit/s (main camera, the app's HD/4K chip; mode 4096x2304 cropped to 3840x2160). Measured on
the real main camera, 8 s windows, whole gst-launch process, no preview branch: 1080p30 iris 122% against openh264 111% (the
GPU ISP and the ABGR to NV12 conversion dominate, so the CPU does not drop), but the file is High profile (openh264 gives
Constrained Baseline) and 4K30 becomes possible: 4K30 with preview and AAC audio, 30 fps, 151% of a core, 49.5 Mbit/s, plays in
software and on iris. On high-motion content (the decoded 1080p30 sample, preview branch included) iris encode saves 71 points of
a core (106% against 177%). Files: rotation tag kept, plays in ffmpeg software, `h264_v4l2m2m` and GStreamer. The app's API was not
driven (the phone was locked).

## Players

Player (`apps/player`, docs/APPS.md "Player app") is the default for video and audio since 2026-10-29. Since 2026-11-07 it plays through its GStreamer engine (`apps/player/gstengine.py`: playbin3, the iris `v4l2*dec` decoders,
gtk4paintablesink into a Gtk.Picture). Measured on the phone:
headless, CPU of the process for H.264 1080p30, H.264 1080p60, HEVC and VP9 1080p30: 29, 38, 29, 33% of a core on iris
against 94, 170, 91, 167% in GStreamer's software decoders; every exact seek lands on its target (90 to 765 ms) and frames
keep coming at full rate after it. In the app on a lit screen: 12.5, 22, 14, 15% (libmpv on the same H.264 1080p30 clip:
60%), seeks both ways over MPRIS, the cached close drops the audio stream, the reopen is warm (232 ms). Power A/B
(2026-11-21: unlocked, lit, charging paused, USB in + battery, 30 s windows,
GStreamer engine against `PLAYER_ENGINE=mpv` on the same BBB 1080p30 clip): H.264 2315 against 2696 mW, Player 9.7
against 117% of a core; HEVC 2331 against 2832 mW, 9.5 against 155%; lit idle home 2111 to 2207 mW, paused 1890 to
1990 mW. So hardware decode saves about 380 mW on H.264 and 500 mW on HEVC (sample sd ~230 mW over 30 one-second
reads). Three absolute MPRIS seeks per run (7, 2, 5 s) landed at +0.05 to +0.6 s on both engines. A first try
deadlocked: reading playbin3's `volume` on the GTK thread (MPRIS asks for it) waits for the audio sink's lock, which a
streaming thread holds while gtk4paintablesink waits for the GTK thread; the engine now keeps the volume itself and
applies it from a worker thread. Carried over the same night: the 16:9, 4:3 and
21:9 overrides (a Gdk.Paintable that reports the chosen ratio, so the picture letterboxes to it and the frame stretches
inside) and subtitles moving up while the controls show (playbin3's textoverlay at a clamped position, its own bottom
placement back after). Subtitle size needs nothing: playbin3 draws them into the picture, so they scale with the video,
where mpv sized them to the window. Player has no chapter UI; mpv's stats were debug logging only. `"engine": "mpv"` in `~/.local/share/phone/player.json` (or `PLAYER_ENGINE=mpv`) brings libmpv back; a GStreamer
engine that fails to start falls back to it by itself. libmpv measured on 2026-10-29, lit screen, controls hidden, 10 s
windows, % of one core:

| Clip | Player (software) | Hyprland | Notes |
|---|---|---|---|
| H.264 1080p30 (BBB) | 85% | 12% | RSS 299 MB, PSS 233 MB |
| H.264 1080p60 (BBB) | 159% | 16% | 23 dropped frames in the first pass, then none |
| HEVC 1080p30 (BBB) | 118% | 10% | no drops after the first pass |
| VP9 1080p30 (BBB) | 114% | 11% | no drops |
| H.264 720x1608 screen recording + AAC | 86% | 10% | |
| the same, app off screen (home) | 3% | 0% | sound only: Player stops decoding pictures |
| H.264 1080p30, `hwdec=v4l2m2m-copy` | 518 to 522% | 0% | RSS 643 to 752 MB and climbing, picture frozen, "Too many events queued" |

mpv's hardware path, `v4l2m2m-copy`, also seeks badly here: with `vo=null` it decoded at 5 to 7% of a core, but absolute seeks
on H.264 and HEVC landed at the wrong place (a seek to 3.0 s played from 0.6 s, a seek to 1.0 s from 0.5 s), VP9 mostly right. Software seeks land within 0.6 s (exact seeks). That is why libmpv keeps `hwdec=no`
(`PLAYER_HWDEC=v4l2m2m-copy` tries it) and Player's hardware decode goes through its GStreamer engine instead (above).
The seek error is FFmpeg's, not the kernel's: FFmpeg's `*_v4l2m2m` decoders have no flush callback at all, so a seek never
stops the queues and frames from before the seek come out after it (checked in the FFmpeg source and in an ioctl trace,
2026-10-31: no STREAMOFF until close). Reopening the decoder on every seek (flipping mpv's `hwdec` option text) fixed the
first seek and hung mpv on the second. Player took the GStreamer path; an FFmpeg
flush would need an FFmpeg build on the phone, which the owner has not allowed.

Showtime (the old default for video/*) plays through GStreamer `playbin3` (GstPlay) into
`gtk4paintablesink` inside `glsinkbin`. Until 2026-10-21 `decodebin3` picked `v4l2h264dec`, `v4l2h265dec` or `v4l2vp9dec` by
rank (257), and the 2026-10-18 check only looked at that choice in the debug log, not at playback past the first frames. Showtime
seeks once right after it opens a file, and that seek broke every hardware playback (next section), so GStreamer apps decoded in
software until kernel #167. A plain `playbin3` with `waylandsink` costs 81 to 103% of a core at 1080p because that sink copies frames.

## GStreamer and seeking (kernel bug)

Seen 2026-10-21 (kernel #152): Showtime played about a second of a screen recording, then stopped with "Could not get/set
settings from/on resource. Failed to allocate required memory ... gst_v4l2_video_dec_negotiate (): Buffer pool activation
failed", and the kernel logged `WARNING ... videobuf2-core.c:1821 at vb2_start_streaming` twice per failure.

What happens (ioctl trace with `dev_debug`, GStreamer `v4l2*:6` log):

1. On a flushing seek `v4l2videodec` does STREAMOFF on both queues, STREAMON CAPTURE, then STREAMON OUTPUT with the new key frame.
2. The iris firmware reports the stream settings again (`HFI_CMD_SETTINGS_CHANGE` on the bitstream port), the same size as
   before. CAPTURE is already streaming, so `qcom-iris` treats it as a resolution change: it pauses the input, sends
   `V4L2_EVENT_SOURCE_CHANGE` and waits. GStreamer waits for a CAPTURE buffer flagged `V4L2_BUF_FLAG_LAST`, which never comes:
   after the event there is no DQBUF on either queue. The picture freezes.
3. The next flush (scrubbing, "Play again", or a second seek) stops both queues and leaves the instance in `IRIS_INST_ERROR`
   without a log line. Every STREAMON then returns -EBUSY: "Buffer pool activation failed". The WARN is the same path: in the error
   state `iris_vb2_buf_queue()` completes the buffers vb2 hands it during STREAMON as `VB2_BUF_STATE_ERROR`, and vb2 expects
   them back as `QUEUED`.

Not memory: CMA has 256 MiB with about 90 MiB free and no allocation failed; -16 is the iris error state. All three codecs fail the
same way (`port/tools/video/seektest.py URI`, playbin3 to fakesink: 10 to 12 frames, nothing after "seek 0", the error on the
next seek). Playback with no seek at all runs fine on iris. FFmpeg and the browser flush differently and were not retested.
Kernel fixes so far: 0135 (drafts/video/0002, resume the input when the settings did not change) and 0136 (0003, the vb2 WARN)
are in since #155. 0136 works; 0135 did not fix the stall (2026-10-31): the firmware still runs its
sequence change and flags PSC_LAST, which without the DRC sub state sends the instance to `IRIS_INST_ERROR` 0.2 ms after the
resume. The fix took four steps, all from packet logs (dynamic debug patch 0152, `module qcom_iris +p`):
0148 enters the DRC sub state and finishes the change in the driver without telling the client; 0153 accepts
the CAPTURE buffer the firmware flushes right after the unchanged settings (flagged `HFI_BUF_FW_FLAG_LAST` for H.264 and
HEVC) and resumes both ports in place, which fixed H.264 and HEVC; 0154 stops comparing the firmware's minimum with
the split-mode CAPTURE count, so VP9 takes that path too; 0155 ends the change on the first CAPTURE return,
because the VP9 firmware returns it without a flag. Check: `port/tools/video/seektest.py` frames keep rising after every
seek: H.264 and HEVC pass since #164, VP9 since #167 (about 205 frames in 7 s each).

Two more iris bugs found the same night, fixed in #162: the vb2 buffer was not first in `struct iris_buffer` (KFENCE
out-of-bounds read on every QBUF, 0149, upstream bug), and `rmmod qcom_iris` deadlocked (core lock held while
`disable_irq()` waits for the IRQ thread, hung-task panic, 0150; the same path runs on firmware-crash recovery). Do not
`rmmod qcom_iris` on kernels before #162. Nor on #177 (2026-11-07, camera lane): rmmod and modprobe return 0, but the
driver never binds again (no /dev/video*) until a reboot. iris_secure_arp_init() creates its child with
of_platform_device_create(), the devm teardown calls platform_device_unregister(), which leaves OF_POPULATED set, so the
next probe's create returns NULL and the probe fails silently (fix for #106: of_platform_device_destroy()). Also from
that night: a SIGTERM mid-encode left the encoder at STREAMON EIO ("firmware release/close not acknowledged"); stop an
encode with EOS. With iris gone, Player's GStreamer engine falls back to software decoders by itself.

Session ranks: from 2026-10-21 `hypr/hyprland.lua` set `v4l2h264dec:NONE,v4l2h265dec:NONE,v4l2vp9dec:NONE,avdec_vp9:257`
(everything in software); on 2026-11-01 `v4l2vp9dec:NONE,avdec_vp9:257` (H.264 and HEVC on iris). Since #167 it is
`avdec_vp9:256,vp9dec:128`: the `v4l2*dec` elements keep their own rank 257 and win; it only orders the software fallback
for VP9 (FFmpeg `avdec_vp9` above libvpx `vp9dec`, which costs 187% at 1080p30). Each step passed a visible WebKitGTK seek
check first (in-page pixel probe, six seeks, pause and play). Rollback values are in the comment above the line.
Measured 2026-11-01 (decode to fakesink, screen off, system power from USB plus battery):
H.264 1080p30 2417 mW software against 2186 mW iris (CPU 90% against 32%), H.264 1080p60 2598 against 2311 (166% against
46%), HEVC 2561 against 2151 (109% against 34%), VP9 2360 against 2188 (102% against 35%); idle about 2080 mW. Hyprland
reads it at login; a running session needs `hyprctl reload` plus `dbus-update-activation-environment --systemd
GST_PLUGIN_FEATURE_RANK`, and apps pick it up at their next start (the shell's own WebKit pages at the next session).
Pipelines that name an element (camera recording with `v4l2h264enc`, the test commands below) are not affected.

Cost, `port/tools/video/playtest.py URI 8` (playbin3 to fakesink, real time, % of one core for the whole process):

| Clip | iris (no seek) | software |
|---|---|---|
| H.264 1080p30 | 38% | 108% (`avdec_h264`) |
| H.264 1080p60 | 56% | 198% |
| HEVC 1080p30 | 39% | 127% (`avdec_h265`) |
| VP9 1080p30 | 39% | 127% (`avdec_vp9`), 187% (`vp9dec`) |

Showtime itself, software, lit screen: the owner's 720x1608 30 fps screen recording ran at 93% of a core (Hyprland 10%), 670
frames in 22.3 s, none late, seek at start fine, kernel log clean; H.264 1080p60 at 186%.

## WebKitGTK

WebKitGTK (the shell's pages, GNOME Web) plays through GStreamer in its sandboxed web process, so it follows the session's
`GST_PLUGIN_FEATURE_RANK`. Measured 2026-11-01 on #162 (H.264 1080p30 looping, no seeks, 10 s, decode path only):
software 96% of a core in the web process, iris 9% (the bwrap sandbox passes `/dev/video*`, the web process held the iris
node). Seeks on iris hit the bug above. Test pages need an HTTP server with Range support (WebKit refuses a 200 reply to a
range request), because the sandbox cannot read `/var/tmp`.

## Test

Samples (Big Buck Bunny, CC BY 3.0, 10 s each) in `/var/tmp/video-samples`: H.264 1080p60,
H.264 1080p30, HEVC 1080p30, VP9 1080p30. Bench: `port/tools/video/video-bench.sh sw|hw|gst|all`
(copy to `/var/tmp`, run as the phone user; log `/var/tmp/video-bench.log`).
Browser and camera tests: `tools/video/measure.py SECONDS REGEX` (CPU per process, USB input power, kernel energy model CPU power; the
USB number is only valid with charging paused, `chg-pause.sh`, which the kernel allows only above 55% charge), `play.html`,
`media-props.mjs PORT URLSUBSTR` (decoder name over DevTools), `enc-bench.sh` (encoder against encoder).

    v4l2-ctl --list-devices
    gst-inspect-1.0 video4linux2 | grep -E "v4l2.*(dec|enc)"
    ffmpeg -c:v h264_v4l2m2m -i /var/tmp/video-samples/h264-30-bbb-1080p.mp4 -f null -
    gst-launch-1.0 filesrc location=/var/tmp/video-samples/vp9-30-bbb-1080p.webm ! matroskademux ! vp9parse ! v4l2vp9dec ! fakesink
    gst-launch-1.0 videotestsrc num-buffers=300 ! video/x-raw,format=NV12,width=1920,height=1080,framerate=30/1 ! v4l2h264enc ! h264parse ! mp4mux ! filesink location=/tmp/enc.mp4
    cat /sys/kernel/debug/pm_genpd/pm_genpd_summary | grep video_cc_mvs0    # off when idle

## Numbers

Real-time decode to nothing (no display), FFmpeg 9.0.2, Big Buck Bunny 1080p, 2026-10-17.
CPU in % of one core. Software on kernel #111 (battery current is the mean while it ran, + =
discharge; phone on the Mac's 500 mA USB, which is pinned at its limit, so extra load comes from
the battery; idle baseline 8% system, 44 mA). Hardware on kernel #113 (`video-bench.sh hw`, FFmpeg
`*_v4l2m2m`; the battery current during decode was the same as idle, within a few mA).

| Clip | Software (CPU, system, battery, max fps) | Hardware, FFmpeg (CPU, system, max fps) | Hardware, GStreamer (CPU, system) |
|---|---|---|---|
| H.264 1080p60 | 184%, 189%, 111 mA, 332 fps | 9 to 11%, 21 to 28%, 268 to 275 fps | 50%, 58% |
| H.264 1080p30 | 93%, 104%, 113 mA, 282 fps | 7%, 14 to 24%, 274 to 282 fps | 36%, 52% |
| HEVC 1080p30 | 143%, 146%, 113 mA, 144 fps | 6%, 14 to 17%, 187 to 191 fps | 35%, 45% |
| VP9 1080p30 | 119%, 130%, 96 mA, 186 fps | 7%, 12 to 13%, 212 fps | 37%, 44% |

Software decoding costs 52 to 69 mA over idle at the pack (2S, roughly 0.45 to 0.55 W); the
hardware costs nothing measurable here. FFmpeg's VP9 run prints one "capture: driver decode error"
and still decodes all 301 frames (kernel log clean). GStreamer's numbers include its conversion to
system memory for `fakesink`. Encode (GStreamer `v4l2h264enc`, 300 frames 1080p30 NV12 from
`videotestsrc`, High profile, 12 Mbit/s): 4.2 s, 80% of a core, almost all of it `videotestsrc`
drawing the frames. Chromium's
own software decode of a 1080p YouTube video: 110 to 139% (docs/BROWSER.md).
