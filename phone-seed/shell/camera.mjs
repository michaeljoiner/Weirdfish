// Camera app backend (apps/camera, docs/CAMERA.md).
//
// One GStreamer pipeline at a time, owned by this module:
// - preview: libcamerasrc with the software ISP on the GPU (LIBCAMERA_SOFTISP_MODE=gpu for this
//   process only), which debayers and scales the whole sensor frame straight to 720x540; turned
//   to portrait, JPEG, read from stdout and sent to every page as multipart/x-mixed-replace. The
//   pipeline runs in shell/camera-pipe.py, which takes commands on stdin, so exposure changes
//   (tap to expose) reach the running camera without a restart. If the GPU preview fails, the CPU
//   ISP takes over (it crops instead of scaling, so it asks for a large frame and videoscale
//   shrinks it).
// - still: the preview stops, a full-resolution pipeline starts at the preview's exposure (read
//   from the sensor), runs a few frames, the last one is saved to ~/Pictures/IMG_*.jpg, then the
//   preview starts again if a page still watches.
// - burst (HDR+, port/camera-hdrplus): when /usr/local/bin/phone-hdrplus exists, the shutter takes
//   a burst at a fixed exposure instead to a RAM directory, the preview starts again at once, and
//   phone-hdrplus aligns, merges and finishes it in the background (niced, one at a time). Until
//   the JPEG is written, the photo URL serves the last preview frame.
// - recording: the preview pipeline is replaced by one that also encodes H.264 (iris v4l2h264enc) and
//   AAC from the microphone to ~/Videos/VID_*.mp4; the preview keeps running from it.
// The preview stops a few seconds after the last page disconnects, so the camera powers down.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { HOME, PHONE_DIR, ENV, sendFile } from "./util.mjs";
import * as location from "./location.mjs";
import { geotagFile } from "./geotag.mjs";

const PICS = path.join(HOME, "Pictures");
const VIDS = path.join(HOME, "Videos");
const TMP = path.join(PICS, ".camera-tmp");          // same filesystem as PICS, so rename works
const THUMBS = path.join(HOME, ".cache/phone-camera/thumbs");
const GST = "gst-launch-1.0";
const PIPE = path.join(PHONE_DIR, "shell/camera-pipe.py");
const QR_HELPER = path.join(PHONE_DIR, "shell/qr-helper.py");
// `rotate` follows the DT rotation (90: clockwise, 270: counterclockwise). The main, macro and
// front drivers stream without the flips stock uses, so their DT values include that 180.
// Per camera: libcamera id (libcamerasrc camera-name), `entity` (the sensor driver's name: the
// camera is offered only while a V4L2 subdev of that name exists, so the macro appears once its
// DT node is live), `label` (the lens button), `facing`, sizes, and `rotate`, the videoflip
// method that turns the sensor's landscape frame into portrait. If a camera's pictures are upside
// down, swap its `rotate` between "clockwise" and "counterclockwise". `mirror` is sent to the
// page: the front preview is mirrored on screen, the saved photo is not (iOS default). `sensor`
// pins the sensor mode for the preview (libcamerasrc sensor-config); without it libcamera picks
// one. `zoom`: the most digital zoom offered on this lens (crop of the full frame); `mm`: the
// lens's zoom factor relative to the main camera (for the zoom dial; 0 = not on the dial).
// `video`: the recording size (16:9, cropped from the 4:3 sensor by the GPU ISP).
const CAMERAS = {
  main: {   // Sony IMX766 (C-PHY). Modes: 2048x1536 binned 4x4 at 30 fps (link 588 MHz) and
            // 4096x3072 binned 2x2 at 15 fps (half link rate); DT rotation 270
    id: "/base/soc@0/cci@ac15000/i2c-bus@0/camera@10", entity: "imx766", label: "1x", facing: "back",
    rotate: "counterclockwise", mirror: false, zoom: 4, mm: 1, lens: "ak7375",
    // factory AF calibration of this module (EEPROM 0x94 infinity, 0x92 macro, 12-bit DAC codes =
    // focus_absolute; stock persist dump, kernel/drafts/camera/more-sensors/MODULES-EEPROM-AF.md 3.3)
    // pd: phase detection (2026-11-07, board #92): lens codes per unit of phase and the phase at best focus, from a
    // 13-point lens sweep on a lit room (phase linear in the lens code, R2 0.9998) and a contrast check (peak 742,
    // phase zero 782). Kept in the 4096x3072 mode only: the binned 2048x1536 mode sends no PD data.
    af: { inf: 487, macro: 3455, pd: { slope: 366, zero: -0.109 } },
    preview: { gpu: { w: 720, h: 540 }, cpu: { w: 2040, h: 1536 }, outW: 720, outH: 540, fps: 30,
               sensor: "sensor/config,width=2048,height=1536,depth=10",
               pdSensor: "sensor/config,width=4096,height=3072,depth=10" },
    // 4080x3060 from the 4096x3072 mode: GStreamer negotiates a 32-bit format whose widest
    // output is 4088, so 4096x3072 fails with "Internal data stream error" (tested 2026-10-16)
    still: { w: 4080, h: 3060, frames: 8, quality: 92, timeoutMs: 40000 },
    hdr: { mode: "raw", w: 4080, h: 3060, frames: 6, settle: 6,
           night: { w: 2040, h: 1536, frames: 12, settle: 8, raw: { w: 2048, h: 1536 } },
           raw: { w: 4096, h: 3072, cfa: "RGGB", black: 64, white: 1023 },
           // zero shutter lag: the preview runs on the full mode with a raw stream next to it
           zsl: { sensor: "sensor/config,width=4096,height=3072,depth=10", frames: 8 } },
    video: { w: 1920, h: 1080, sensor: "sensor/config,width=2048,height=1536,depth=10", kbps: 12000 },
    // 4K30: the 4096x2304 mode (30 fps, kernel #117+) cropped to 3840x2160, iris encoder only (measured
    // 2026-10-18: 30 fps, 141% of a core, level 5.1)
    video4k: { w: 3840, h: 2160, sensor: "sensor/config,width=4096,height=2304,depth=10", kbps: 40000 },
  },
  ultrawide: {   // OmniVision OV08D10, fixed focus
    id: "/base/soc@0/cci@ac15000/i2c-bus@1/camera@36", entity: "ov08d10", label: "0.6", facing: "back",
    rotate: "clockwise", mirror: false, zoom: 1.6, mm: 0.6,
    // gpu: the size the GPU ISP scales to; cpu: the fallback (1600x1200 from the 1632x1224
    // binned mode, the CPU ISP crops)
    preview: { gpu: { w: 720, h: 540 }, cpu: { w: 1600, h: 1200 }, outW: 720, outH: 540, fps: 30 },
    still: { w: 3264, h: 2448, frames: 12, quality: 92, timeoutMs: 20000 },
    // HDR+ burst. mode "raw" (since 2026-10-18, libcamera 4.7 and the tuning file needed, else the
    // ISP burst below runs): 10-bit Bayer through `cam`, merged in linear light by phone-hdrplus.
    // mode "rgb": frames from the software ISP (8-bit RGB). Night: the binned mode, more frames.
    hdr: { mode: "raw", w: 3264, h: 2448, frames: 8, settle: 8,
           night: { w: 1600, h: 1200, frames: 15, settle: 10, raw: { w: 1632, h: 1224 } },
           // fpn: static column pattern that shows only at analogue gain above about 10x (1.6 DN rms
           // at 15.6x, none at 8x; map from dark frames, tools/fpn.py). Passed for every burst:
           // phone-hdrplus fits its strength per frame (0 when absent), since the preview's gain
           // says nothing about the burst's (a full map on a clean frame striped photos, #136)
           raw: { w: 3264, h: 2448, cfa: "BGGR", black: 64, white: 1023,
                  fpn: { file: "/usr/local/share/phone-hdrplus/ov08d10-3264.fpn" } },
           zsl: { sensor: "sensor/config,width=3264,height=2448,depth=10", frames: 8 } },
    video: { w: 1280, h: 720, kbps: 8000 },
  },
  macro: {   // OmniVision OV02B10, 1600x1200, fixed focus at about 4 cm; DT rotation 270
    id: "/base/soc@0/cci@ac16000/i2c-bus@0/camera@3d", entity: "ov02b10", label: "macro", facing: "back",
    rotate: "counterclockwise", mirror: false, zoom: 2, mm: 0,
    preview: { gpu: { w: 720, h: 540 }, cpu: { w: 1592, h: 1200 }, outW: 720, outH: 540, fps: 30 },
    still: { w: 1592, h: 1200, frames: 10, quality: 92, timeoutMs: 20000 },
    hdr: { mode: "raw", w: 1600, h: 1200, frames: 6, settle: 6,
           raw: { w: 1600, h: 1200, cfa: "BGGR", black: 64, white: 1023 } },
    video: { w: 1280, h: 720, kbps: 6000 },
  },
  front: {  // Samsung S5K3P9, modes 4608x3456 and 2304x1728 (binned); DT rotation 90
    id: "/base/soc@0/cci@ac16000/i2c-bus@1/camera@10", entity: "s5k3p9", label: "front", facing: "front",
    rotate: "clockwise", mirror: true, zoom: 2, mm: 0,
    // cpu: libcamera picks the 4608x3456 mode for this too, so the CPU fallback shows a 2x centre
    // crop; the GPU preview shows the whole frame
    preview: { gpu: { w: 720, h: 540 }, cpu: { w: 2304, h: 1728 }, outW: 720, outH: 540, fps: 30 },
    // 4608x3456 is refused by the software ISP ("not-negotiated", tested 2026-10-16); 4096x3072 works
    // (probably a center crop of the full mode, UNVERIFIED).
    still: { w: 4096, h: 3072, frames: 8, quality: 92, timeoutMs: 40000 },
    // calibrated: binned and full modes equally bright at the same exposure (2026-10-17, calib.sh)
    hdr: { mode: "raw", w: 4096, h: 3072, frames: 6, settle: 6, calibrated: true, sens: 1,
           night: { w: 2304, h: 1728, frames: 12, settle: 8, raw: { w: 2304, h: 1728 } },
           raw: { w: 4608, h: 3456, cfa: "GRBG", black: 64, white: 1023 },
           zsl: { sensor: "sensor/config,width=4608,height=3456,depth=10", frames: 6 } },
    video: { w: 1920, h: 1080, kbps: 10000 },
  },
};
// Per-unit calibration (board #116, opt-in with PHONE_CAMERA_UNITCAL=1): camera-cal/apply_unit_cal.py folds the
// module's factory lens shading and white points (persist EEPROM copy, against the golden module) into the model
// tuning and writes UNITCAL_DIR/simple/<entity>.yaml. libcamera finds it first through LIBCAMERA_IPA_CONFIG_PATH
// (preview, video, raw bursts) and phone-hdrplus gets it as --tuning; a sensor without a unit file keeps the model.
const UNITCAL_DIR = "/var/lib/phone/camera/ipa";
const unitCal = () => process.env.PHONE_CAMERA_UNITCAL === "1" && fs.existsSync(`${UNITCAL_DIR}/simple`);
const tuningFile = (c) => {
  const u = `${UNITCAL_DIR}/simple/${c.entity}.yaml`;
  return unitCal() && fs.existsSync(u) ? u : `/etc/libcamera/ipa/simple/${c.entity}.yaml`;
};
const UNIT_ENV = () => (unitCal() ? { LIBCAMERA_IPA_CONFIG_PATH: UNITCAL_DIR } : {});
const ALIAS = { back: "main" };                       // old name of the back camera (was the ultrawide)
const DEFAULT_CAM = "main";

// Analogue gain code -> gain, as in libcamera's sensor helpers (port/packages/libcamera 0001-0005)
const GAIN = {
  imx766: (c) => 16384 / Math.max(256, 16384 - c),
  ov08d10: (c) => c / 128,
  ov02b10: (c) => c / 16,
  s5k3p9: (c) => c / 32,
};

// Which cameras are wired up now: a V4L2 subdev named after the sensor (`entity N-00xx`) exists
// only when the sensor probed and the DT links it to CAMSS. Cached for 30 s.
let availCache = null, availAt = 0;
function available() {
  if (availCache && Date.now() - availAt < 30000) return availCache;
  const names = new Set();
  try {
    for (const d of fs.readdirSync("/sys/class/video4linux")) {
      if (!d.startsWith("v4l-subdev")) continue;
      try { names.add(fs.readFileSync(`/sys/class/video4linux/${d}/name`, "utf8").trim().split(" ")[0]); } catch {}
    }
  } catch {}
  // no sysfs (tests on the Mac): offer everything but the macro
  availCache = Object.keys(CAMERAS).filter((k) => names.size ? names.has(CAMERAS[k].entity) : k !== "macro");
  availAt = Date.now();
  return availCache;
}
const STATE_FILE = path.join(HOME, ".local/state/phone-camera.json");
let cam = DEFAULT_CAM;                                // the camera in use, remembered across restarts
let lastBack = DEFAULT_CAM;                           // the back lens the flip button returns to
try {
  const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  const c = ALIAS[st.camera] || st.camera, b = ALIAS[st.back] || st.back;
  if (CAMERAS[c]) cam = c;
  if (CAMERAS[b]?.facing === "back") lastBack = b; else if (CAMERAS[cam].facing === "back") lastBack = cam;
} catch {}
const GRACE_MS = 5000;                                // stop this long after the last page leaves
const NAME_RE = /^(IMG_\d{8}_\d{6}(_\d+)?\.jpg|VID_\d{8}_\d{6}(_\d+)?\.mp4)$/;
// Screenshots (bin/screenshot, ~/Pictures/Screenshots) are in the camera roll too, as on iOS. Their
// gallery names keep the folder: "Screenshots/Screenshot_20261019-201530.png".
const SHOT_RE = /^Screenshots\/[\w .,()+-]{1,160}\.(png|jpe?g|webp)$/i;
const okName = (n) => NAME_RE.test(n || "") || SHOT_RE.test(n || "");
const thumbName = (n) => n.replace("/", "_").replace(/\.(mp4|png|jpe?g|webp)$/i, ".jpg");
// Newest first by the date in the name: IMG_/VID_20261019_201530, Screenshot_20261019-201530.
const sortKey = (n) => { const m = /(\d{8})[_-](\d{6})/.exec(n); return m ? m[1] + "_" + m[2] + n.slice(m.index + 15) : "0"; };
const HDRPLUS = process.env.PHONE_HDRPLUS || "/usr/local/bin/phone-hdrplus";   // env: tests
const SHM = fs.existsSync("/dev/shm") ? "/dev/shm" : TMP;   // burst frames live in RAM
const MAX_PENDING = 3;                                // bursts waiting for the merge
const pending = new Map();                            // name -> { jpg: preview frame, night }
let processChain = Promise.resolve();                 // merges run one after another
// phone-hdrplus with --lux (2026-10-18 evening): lens shading and colour matrices from the stock
// tables for the scene's light level, black level and noise model for the gain
let hdrplusLux = false;
let hdrplusKelvin = false;
let hdrplusBracket = false;
let hdrplusUhdr = false;
let hdrplusCct = false;
runProc(HDRPLUS, ["--help"], 5000).then((r) => { const t = r.out + r.err; hdrplusLux = /--lux/.test(t); hdrplusKelvin = /--kelvin/.test(t); hdrplusBracket = /--bracket/.test(t); hdrplusUhdr = /--ultrahdr/.test(t); hdrplusCct = /--cct/.test(t); });

// Rear TCS3408 hardware CCT/RGB sensor on Qualcomm SLPI (phone-camera-cct): runs only while a back
// camera preview is active, giving phone-hdrplus --cct zero-latency physical ambient CCT without
// adding shutter delay. Ignored when covered (lux < 1.5) or stale (> 8 s) or on manual WB.
// The preview's white balance uses it too (libcamera 0.7.2-19, patch 0034, board #51): every reading is also written
// to AMBIENT_FILE, which libcamera's IPA reads through LIBCAMERA_SIMPLE_AWB_AMBIENT (set in ispEnv) as a prior on the
// light's colour temperature. It trusts a reading for 3 s; the file is gone when no back camera runs, so the front
// camera (the sensor is on the back) never sees one.
const CCTBIN = "/usr/local/bin/phone-cct";
const AMBIENT_FILE = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-camera-ambient.json");
let cctProc = null, hwCct = null;
function ambientWrite(line) {
  try { fs.writeFileSync(AMBIENT_FILE + ".tmp", line + "\n"); fs.renameSync(AMBIENT_FILE + ".tmp", AMBIENT_FILE); } catch {}
}
function ambientClear() { try { fs.unlinkSync(AMBIENT_FILE); } catch {} }
ambientClear();
function cctStop() {
  ambientClear();
  if (!cctProc) return;
  const p = cctProc; cctProc = null;
  try { p.kill("SIGTERM"); } catch {}
}
function cctStart() {
  if (CAMERAS[cam]?.facing !== "back" || !fs.existsSync(CCTBIN)) { cctStop(); return; }
  if (cctProc) return;
  let buf = "";
  const p = spawn(CCTBIN, ["--watch"], { stdio: ["ignore", "pipe", "ignore"] });
  cctProc = p;
  p.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    for (let nl; (nl = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const j = JSON.parse(line);
        if (j && typeof j.cct === "number" && typeof j.lux === "number") {
          hwCct = { cct: j.cct, lux: j.lux, ts: Date.now() };
          if (cctProc === p) ambientWrite(JSON.stringify({ cct: j.cct, lux: j.lux }));
        }
      } catch {}
    }
  });
  p.on("exit", () => { if (cctProc === p) { cctProc = null; ambientClear(); } });
  p.on("error", () => { if (cctProc === p) { cctProc = null; ambientClear(); } });
}
function cctArg() {
  if (!hdrplusCct || wbNow() || CAMERAS[cam]?.facing !== "back" || !hwCct) return [];
  if (Date.now() - hwCct.ts > 8000 || hwCct.lux < 1.5 || hwCct.cct < 1800 || hwCct.cct > 12000) return [];
  return ["--cct", String(Math.round(hwCct.cct))];
}
// Lux index as the stock tuning tables are keyed (and libcamera 0.7.2-4.8 computes it): 1.03x steps
// of exposure time (us) times analogue gain above 20. Office light is about 245, 5 lux about 385.
const luxIndex = (seed) => Math.max(0, Math.round(Math.log(Math.max(seed.us * Math.max(seed.gain, 1), 1) / 20) / Math.log(1.03)));
let lastHdr = null;                                   // timings of the last merge, for status
let streamAt = 0, firstFrameMs = 0;                   // preview start time: page connects -> first frame sent (status.startMs)

// libcamera 0.7.2-4.6 (port/packages/libcamera 0007, 0008) adds lens shading to the GPU ISP and
// the ExposureValue, AeEnable, ExposureTime and AnalogueGain controls. With it, photos run on the
// GPU ISP (a full frame in about 10 ms instead of 60 to 100 ms) and start at the preview's
// exposure; without it, the CPU ISP and auto exposure from scratch, as before.
// PHONE_CAMERA_STILL_ISP=cpu|gpu overrides the choice.
let lcRel = 0;
runProc("pacman", ["-Q", "libcamera"], 5000).then((r) => {
  const m = /libcamera \S+-(\d+(?:\.\d+)?)/.exec(r.out);
  lcRel = m ? +m[1] : 0;
});
const lc46 = () => lcRel >= 4.6;
const stillIsp = () => process.env.PHONE_CAMERA_STILL_ISP || (lc46() ? "gpu" : "cpu");

let proc = null;            // running preview (or recording) pipeline
let stopping = null;        // promise while a stop is in progress
let capturing = false;
let error = null;           // last start failure text
let frames = 0, startedAt = 0, lastFrame = null;
let graceTimer = null;
let preUntil = 0;           // POST /api/camera/prestart: the preview runs for a Camera page on its way
let lastExit = 0;           // when the previous pipeline ended
let ev = 0;                 // exposure compensation in stops (tap to expose, the slider)
let aeLocked = false;       // exposure held by a long press (POST /api/camera/lock); a new pipeline starts on auto again
let rec = null;             // recording: { name, file, part, audio, t0, done }
const FIRST_FOCUS_MS = 1000;   // first autofocus sweep this long after the pipeline starts (was the 30th frame, about 1 s at 30 fps)
const SETTLE_MS = Number(process.env.PHONE_CAMERA_SETTLE_MS || 150);
                            // gap between pipelines: an instant restart once failed to reset the
                            // sensor over CCI and hung gst-launch (2026-10-16, dmesg "failed to reset
                            // sensor"); 600 ms then. Kernel #67+ keeps the sensor powered 1 s after a
                            // stop; 150 ms passed 8 switches and 4 captures over all four cameras
                            // with no CCI error (2026-10-17, kernel #103)
const FIRST_FRAME_MS = 8000; // a preview with no frame by then is killed and reported
const settle = () => new Promise((r) => setTimeout(r, Math.max(0, lastExit + SETTLE_MS - Date.now())));
const clients = new Set();  // open multipart responses

const pipeArgs = (s) => s.split(" ").filter(Boolean);
const rotDeg = (r) => (r === "clockwise" ? 90 : r === "counterclockwise" ? 270 : r === "rotate-180" ? 180 : 0);
const evProp = (v) => (v && lc46() ? ` exposure-value=${v.toFixed(2)}` : "") + wbProp() + satProp();
// Saturation of everything the libcamera ISP renders (preview, video, ISP-burst stills), applied by the simple IPA's
// Adjust step to the combined colour matrix, so the GPU ISP and the IFE get it alike. 1.15 is the HDR+ stills' value
// in good light (finish.cpp tone_map: 1.15 up to lux index 250, rising to 1.3 at 350 where a merged burst has less
// chroma noise than one frame): before #56 the preview and video stayed at 1.0 and photos came out more saturated than
// the viewfinder. PHONE_CAMERA_SATURATION overrides it (1 = the stock matrices unchanged).
const SATURATION = (() => { const s = +process.env.PHONE_CAMERA_SATURATION; return s >= 0.5 && s <= 2 ? s : 1.15; })();
const satProp = () => (SATURATION !== 1 && lc46() ? ` saturation=${SATURATION.toFixed(2)}` : "");

// --- White balance (2026-10-29) --------------------------------------------------------------------
// The software ISP's own white balance (Awb in the simple IPA: a chromaticity vote among the stock
// illuminants) runs by default. With libcamera 0.7.2-5.1 (patch 0019: AwbEnable and ColourGains in the
// IPA, before that libcamerasrc listed the properties and the IPA ignored them) the page can pick a
// preset or a grey spot. A preset names a colour temperature; the red and blue gains for it are read
// from the sensor's own tuning file (Awb: locus and cct, the stock grey points), so each lens gets
// its own numbers. Stills pass the same gains to phone-hdrplus (--wb, --kelvin picks the matrix).
const WB_PRESETS = { daylight: 5500, cloudy: 6500, incandescent: 2850, fluorescent: 4200 };
let awbCtl = false;
try { awbCtl = fs.readFileSync("/usr/lib/libcamera/ipa/ipa_soft_simple.so").includes("Manual gains R/B"); } catch {}
let wb = { mode: "auto", r: 1, b: 1 };            // custom: the grey spot's gains, reset on a camera switch
const awbTables = new Map();
function awbLocus(c) {
  const f = tuningFile(c);
  if (!awbTables.has(f)) {
    let out = null;
    try {
      const t = fs.readFileSync(f, "utf8");
      const nums = (k) => { const m = new RegExp(`^\\s*${k}:\\s*\\[([^\\]]*)\\]`, "m").exec(t); return m ? m[1].split(",").map(Number) : []; };
      const locus = nums("locus"), cct = nums("cct");
      if (locus.length >= 4 && cct.length === locus.length / 2) out = { locus, cct };
    } catch {}
    awbTables.set(f, out);
  }
  return awbTables.get(f);
}
// Gains that remove the colour of light at `k` kelvin: R/G and B/G of the locus point (mired
// interpolation between the stock grey points, log2 chroma), inverted.
function gainsForKelvin(c, k) {
  const t = awbLocus(c);
  if (!t) return null;
  const n = t.cct.length, m = 1e6 / k;
  let i = 0;
  while (i < n - 2 && 1e6 / t.cct[i + 1] < m) i++;
  const m0 = 1e6 / t.cct[i], m1 = 1e6 / t.cct[i + 1];
  const f = Math.min(Math.max(m1 === m0 ? 0 : (m - m0) / (m1 - m0), 0), 1);
  const lerp = (a, b) => Math.pow(2, Math.log2(a) + f * (Math.log2(b) - Math.log2(a)));
  const rg = lerp(t.locus[2 * i], t.locus[2 * i + 2]), bg = lerp(t.locus[2 * i + 1], t.locus[2 * i + 3]);
  return { r: Math.min(Math.max(1 / rg, 0.5), 6), b: Math.min(Math.max(1 / bg, 0.5), 6) };
}
// The colour temperature of the light a pair of gains removes (nearest point of the locus, as in
// phone-hdrplus's illuminant_kelvin).
function kelvinForGains(c, r, b) {
  const t = awbLocus(c);
  if (!t) return 5000;
  const u = -Math.log2(r), v = -Math.log2(b), n = t.cct.length;
  let bestD = 1e9, bestM = 1e6 / 5000;
  for (let i = 0; i + 1 < n; i++) {
    const u0 = Math.log2(t.locus[2 * i]), v0 = Math.log2(t.locus[2 * i + 1]), u1 = Math.log2(t.locus[2 * i + 2]), v1 = Math.log2(t.locus[2 * i + 3]);
    const du = u1 - u0, dv = v1 - v0, l2 = du * du + dv * dv;
    const f = l2 > 0 ? Math.min(Math.max(((u - u0) * du + (v - v0) * dv) / l2, 0), 1) : 0;
    const d = (u - u0 - f * du) ** 2 + (v - v0 - f * dv) ** 2;
    if (d < bestD) { bestD = d; bestM = 1e6 / t.cct[i] + f * (1e6 / t.cct[i + 1] - 1e6 / t.cct[i]); }
  }
  return Math.round(1e6 / bestM);
}
// The gains in force now: null on auto (or without the IPA patch).
function wbNow() {
  if (!awbCtl || wb.mode === "auto") return null;
  if (wb.mode === "custom") return { r: wb.r, b: wb.b, k: kelvinForGains(CAMERAS[cam], wb.r, wb.b) };
  const g = gainsForKelvin(CAMERAS[cam], WB_PRESETS[wb.mode]);
  return g && { ...g, k: WB_PRESETS[wb.mode] };
}
function wbProp() {
  const g = wbNow();
  return g ? ` awb-enable=false colour-gains=<${g.r.toFixed(3)},${g.b.toFixed(3)}>` : "";
}
function setWb(b) {
  const mode = b?.mode;
  if (!awbCtl || !(mode === "auto" || mode === "custom" || WB_PRESETS[mode])) return { ok: false, error: "not supported" };
  if (mode === "custom") {
    const r = Number(b.r), bl = Number(b.b);
    if (!(r >= 0.5 && r <= 6 && bl >= 0.5 && bl <= 6)) return { ok: false, error: "bad gains" };
    wb = { mode, r, b: bl };
  } else wb = { mode, r: 1, b: 1 };
  const g = wbNow();
  const live = command({ set: g ? { "awb-enable": false, "colour-gains": [g.r, g.b] } : { "awb-enable": true } });
  return { ok: true, live, wb: wbStatus() };
}
const wbStatus = () => { const g = wbNow(); return { mode: wb.mode, r: g ? +g.r.toFixed(3) : null, b: g ? +g.b.toFixed(3) : null, k: g ? g.k : null }; };

// GPU preview (2026-10-16, kernel #80): back 44% of a core instead of 155% on the CPU ISP.
// Before kernel #80 the GPU ISP gave black frames (CONFIG_DMABUF_DEBUG).
let previewIsp = ["cpu", "ife"].includes(process.env.PHONE_CAMERA_PREVIEW_ISP) ? process.env.PHONE_CAMERA_PREVIEW_ISP : "gpu";
// Hardware ISP preview (#97, opt-in while it is tested: PHONE_CAMERA_PREVIEW_ISP=ife). The Spectra IFE's pixel path
// (kernel patches 0107-0147, in #177) demosaics, white balances, colour corrects, applies gamma and scales to 720x540
// in hardware and writes NV12; the simple IPA runs its 3A on the IFE's statistics (libcamera 0017/0018) and 0022 sets
// the IFE's scaler, so the CPU only converts, turns and JPEG-codes a small frame: 22% of a core against 58% for the GPU
// preview (camisp lane, 2026-10-30). Not yet: lens shading on the IFE (its register map is unknown, so the corners are
// darker), phase detection autofocus (contrast sweep instead), recording. Main and front only: the isp lane tested
// those two. Falls back to the GPU preview if the IFE pipeline fails before its first frame.
const IFE_CAMS = new Set(["main", "front"]);
const ifeOk = () => lcRel >= 16 && IFE_CAMS.has(cam);
// Recording on the IFE (#107, opt-in while it is tested: PHONE_CAMERA_VIDEO_ISP=ife): the IFE scales and crops the
// sensor frame to the video size and writes NV12, which goes straight into the iris encoder; nothing converts the
// full-size frames. Measured 2026-11-07 (main, 1080p30): the IFE capture costs 4% of a core against 20% for the GPU
// ISP at the same size. libcamera 0.7.2-17 (0031) labels the IFE's output full range, so the file says so too.
// Same gaps as the IFE preview (no lens shading, contrast autofocus). A failure before the first frame retries the
// recording once on the GPU ISP.
const videoIfe = (r) => process.env.PHONE_CAMERA_VIDEO_ISP === "ife" && lcRel >= 17 && ifeOk() && hwEncoder() && !r.sw && !r.gpu;
// Zero shutter lag (#186, #318; libcamera 0.7.2-4.8+ for the raw caps in GStreamer): in photo mode
// the preview pipeline also carries the sensor's full-size raw stream into an appsink in
// camera-pipe.py. The shutter then takes the burst from the running stream (the page arms a ring
// of frames on touch down, so frames from before the tap count) and the preview never stops.
// Night bursts, digital zoom and recordings still use their own pipelines. Off by default for now:
// the phone reset during the first merge with the ZSL preview streaming (2026-10-18 20:07, kernel
// #135, logs/night/camapp-1019.md); PHONE_CAMERA_ZSL=1 turns it on. Needs libcamera 0.7.2-4.9 (patch
// 0015) for its CPU cost: 4.8 spins in the GStreamer source while the raw buffers are downstream.
const zslWanted = (isp) => {
  const h = CAMERAS[cam].hdr;
  return isp === "gpu" && !!h?.zsl && h.mode === "raw" && lcRel >= 4.9 && fs.existsSync(PIPE) &&
    fs.existsSync(tuningFile(CAMERAS[cam])) && process.env.PHONE_CAMERA_ZSL === "1";
};
// Hardware zero shutter lag (#107, issue #1058; opt-in while it is tested: PHONE_CAMERA_ZSL=hw, main camera,
// libcamera 0.7.2-17). The preview runs on the IFE (4096x3072 sensor mode scaled to 720x540 in hardware) while the same
// CSID also sends the raw frames to RDI0 (msm_csid0 pad 1 -> msm_vfe0_rdi0), where `zslring` keeps the newest frames
// in camera memory: a photo writes the ring to RAM and merges it like a burst, and the preview never stops. Measured
// 2026-11-07 (camera1107/hwzsl2.sh): preview 30 fps at 4% of a core, ring 7%, 6 frames written in about 100 ms. The
// CSID programs the RDI output only when the image starts, so the link and its format are set before the preview
// starts and libcamera keeps the link because it is named in LIBCAMERA_SIMPLE_PAD_FORMAT (0026, 0032). Photos only:
// night, zoom and recordings keep their own pipelines. The viewfinder has no lens shading (IFE); the photo has.
const ZSLRING = process.env.PHONE_CAMERA_ZSLRING || "/usr/local/bin/zslring";
const RING_LINK = '"msm_csid0":1->"msm_vfe0_rdi0":0', RING_PAD = "msm_csid0:1=msm_vfe0_rdi0:0";
const RING = { proc: null, ready: false, node: null, waiters: [], linked: false };
let hwzFailed = false;
// Zero-copy viewfinder (#1059, opt-in while it is tested: PHONE_CAMERA_VIEW=1; camera-view/DESIGN.md in the port tree).
// The preview also feeds an appsink "view" at 768x576 (IFE: NV12; GPU ISP: its RGB output, ABGR8888); camera-pipe.py
// hands its
// dmabufs to the shell's viewer over $XDG_RUNTIME_DIR/phone-camera-view.sock and the GPU draws them. The CPU branch
// (convert, turn, JPEG: the MJPEG stream, lastFrame, thumbnails) drops to 2 fps ("pvr"), back to the full rate only
// during a contrast autofocus sweep, which scores JPEG crops. Measured headless 2026-11-08: camera-pipe 10% of a core
// with the view at 30 fps, against 59% for the full-rate JPEG chain.
// IFE scales in hardware for free (1440x1080 = sharp on the 1080-px-wide finder, #138 item 2); GPU ISP stays 768x576.
const VIEW = { w: 768, h: 576, ifeW: 1440, ifeH: 1080, idleFps: 2 };
let viewOff = false;                          // the page asked for the MJPEG picture (its viewer failed)
const viewWanted = (isp) => process.env.PHONE_CAMERA_VIEW === "1" && !viewOff && (isp === "ife" || isp === "gpu") && fs.existsSync(PIPE);
const hwzWanted = () => process.env.PHONE_CAMERA_ZSL === "hw" && !hwzFailed && cam === "main" && lcRel >= 17 &&
  ifeOk() && CAMERAS[cam].hdr?.mode === "raw" && fs.existsSync(ZSLRING) && fs.existsSync(tuningFile(CAMERAS[cam]));
async function ringLink(on) {
  const c = CAMERAS[cam], mc = (args) => runProc("media-ctl", ["-d", "/dev/media0", ...args], 2000);
  if (on) await mc(["-V", `"msm_vfe0_rdi0":0 [fmt:SRGGB10_1X10/${c.hdr.raw.w}x${c.hdr.raw.h}]`]);
  const r = await mc(["-l", `${RING_LINK}[${on ? 1 : 0}]`]);
  if (r.code === 0) RING.linked = on;
  if (on && !RING.node) { const e = await mc(["-e", "msm_vfe0_video0"]); RING.node = e.out.trim() || null; }
  return r.code === 0 && (!on || !!RING.node);
}
function ringStart() {
  if (RING.proc || !RING.node) return;
  const c = CAMERAS[cam];
  const p = spawn(ZSLRING, ["--dev", RING.node, "--width", String(c.hdr.raw.w), "--height", String(c.hdr.raw.h),
                            "--bufs", "9", "--keep", String(c.hdr.frames)], { env: ENV, stdio: ["pipe", "pipe", "pipe"] });
  RING.proc = p; RING.ready = false;
  let buf = "", err = "";
  p.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) {
      if (l === "ready") { RING.ready = true; continue; }
      if (/^(grabbed|error)/.test(l)) { const w = RING.waiters.shift(); if (w) w(l); }
    }
  });
  p.stderr.on("data", (d) => { err = (err + d).slice(-500); });
  p.stdin.on("error", () => {});
  p.on("exit", (code) => {
    if (code) console.error(`camera: zslring exited ${code}: ${err.trim()}`);
    if (RING.proc === p) { RING.proc = null; RING.ready = false; for (const w of RING.waiters.splice(0)) w(null); }
  });
  p.on("error", () => {});
}
function ringStop() {
  const p = RING.proc;
  if (!p) return Promise.resolve();
  RING.proc = null; RING.ready = false;
  for (const w of RING.waiters.splice(0)) w(null);
  return new Promise((resolve) => {
    if (p.exitCode !== null) { resolve(); return; }
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 1000);
    p.once("exit", () => { clearTimeout(t); resolve(); });
    try { p.stdin.write("quit\n"); } catch {}
  });
}
function ringGrab(n, dir) {
  return new Promise((resolve) => {
    if (!RING.proc || !RING.ready) { resolve(null); return; }
    const t = setTimeout(() => { const i = RING.waiters.indexOf(w); if (i >= 0) RING.waiters.splice(i, 1); resolve(null); }, 3000);
    const w = (l) => { clearTimeout(t); resolve(l); };
    RING.waiters.push(w);
    try { RING.proc.stdin.write(`grab ${n} ${dir}\n`); } catch { clearTimeout(t); resolve(null); }
  });
}

// Caps in front of every jpegenc. JPEG (JFIF) is always decoded as full-range YCbCr, but videoconvert's default
// I420 is BT.601 limited range (16..235), so without this the preview, stills and grabs showed black as 16 and
// white as 235: a grey veil over every picture (owner report "washed out", board #92; measured 2026-11-07 with
// videotestsrc black/white through djpeg: 16/235 before, 0/255 with these caps).
const JPEG_I420 = "video/x-raw,format=I420,colorimetry=1:4:0:0";

function previewDesc(isp, zsl = false, hwz = false, view = false) {
  const c = CAMERAS[cam], { outW, outH, fps } = c.preview;
  const sensor = zsl || hwz ? c.hdr.zsl.sensor : ((isp === "gpu" || isp === "ife") && pdafWanted() ? c.preview.pdSensor : c.preview.sensor);
  // the viewer takes 768x576 from either ISP: 64-byte lines for the GPU import, and the GPU ISP's own line pitch
  // (at 720 wide libcamerasrc copied every frame into system memory to repack its lines); ife otherwise scales to the
  // GPU preview's size
  const { w, h } = view ? (isp === "ife" ? { w: VIEW.ifeW, h: VIEW.ifeH } : VIEW) : (c.preview[isp] || c.preview.gpu);
  const fmt = isp === "ife" ? "format=NV12," : "";
  const mode = sensor ? ` sensor-config=${sensor}` : "";
  const roles = zsl ? " src::stream-role=view-finder src_0::stream-role=raw" : "";
  const raw = zsl ? ` src.src_0 ! video/x-bayer,format=${c.hdr.raw.cfa.toLowerCase()}10p,width=${c.hdr.raw.w},height=${c.hdr.raw.h} ! ` +
    `queue leaky=downstream max-size-buffers=1 ! appsink name=raw max-buffers=1 drop=true sync=false` : "";
  // I420 before the turn: fewer bytes to move than RGBx
  const scale = w === outW && h === outH ? "" :
    `videoscale method=bilinear ! video/x-raw,width=${outW},height=${outH} ! `;
  // Autofocus branch (cameras with a lens driver): a crop around the focus point, JPEG-coded to
  // fd 3; its size is the sharpness score. The valve drops it except during a focus sweep.
  const af = afAvailable() ? ` t. ! valve name=afv drop=true drop-mode=forward-sticky-events ! ` +
    `queue leaky=downstream max-size-buffers=1 ! videocrop name=afc ${afCropProps()} ! jpegenc quality=90 ! fdsink fd=3 async=false sync=false` : "";
  const viewTee = view ? `tee name=vt vt. ! queue leaky=downstream max-size-buffers=2 ! appsink name=view sync=false max-buffers=2 drop=true ` +
    `vt. ! queue leaky=downstream max-size-buffers=1 ! ` : "";
  return `libcamerasrc name=src camera-name=${c.id}${mode}${roles}${evProp(ev)} ! video/x-raw,${fmt}width=${w},height=${h} ! ` +
    viewTee + (zsl ? "queue leaky=downstream max-size-buffers=2 ! " : "") +
    `videorate name=pvr drop-only=true max-rate=${view ? VIEW.idleFps : fps} ! ${scale}videoconvert ! ${JPEG_I420} ! ` +
    `videoflip method=${c.rotate} ! ` + (af ? `tee name=t t. ! queue leaky=downstream max-size-buffers=2 ! ` : "") +
    `jpegenc quality=70 ! fdsink fd=1` + af + raw;
}

// --- Phase detection autofocus (2026-11-07, board #92) ---------------------------------------------------
// The IMX766 sends its phase detection data (CSI-2 VC0 DT 0x30, 4096x768 RAW10) next to the image in the 4096x3072
// mode. qcom_camss takes it on CSID0's RDI1 (module option meta_dt=0x30, /etc/modprobe.d/ovaltine-cameras.conf; CSID2
// to VFE2 delivers nothing on kernel #177). The CSID programs that output only when the image starts and the kernel
// refuses link changes while it streams, so the link is set before the preview starts (libcamera 0.7.2-11 keeps it,
// patch 0021) and `pdaf_phase --serve` keeps the PD node streaming while the preview runs (stopping and restarting it
// in between gets no more frames). A focus asks it for the phase over the focus square and moves the lens to
// pos - (phase - zero) * slope in one step, confirms with a second reading, and falls back to the contrast sweep when
// the confidence is low (dark or flat scenes). PHONE_CAMERA_PDAF=0 turns it off.
const PDAF_BIN = "/usr/local/bin/pdaf_phase", PD_CALIB = "/usr/local/share/phone-camera/pd-calib-main.txt";
// Confidence (1 - best cost / mean cost) of a usable reading: 0.13 to 0.38 on the lit room sweep, lowest far from focus;
// flat or dark regions come out 0 (the tool's energy test).
const PD_MIN_CONF = 0.08;
// The AK7377 coil settles within 4 frames even after the largest move (3455 -> 782: still 5.94 two frames later, -0.08 to
// -0.14 from four on); readings near focus repeat within +-0.03 (+-11 codes), but far from focus they are rough (5.0 to
// 7.9 at the macro end, confidence 0.08 to 0.12), and the coil has some hysteresis: so it reads, moves, and reads again.
const PD_SETTLE_FRAMES = 4;
const PD = { proc: null, ready: false, waiters: [], node: null, last: null };
// The CSID copies its sink format to every source pad when libcamera configures it; LIBCAMERA_SIMPLE_PAD_FORMAT
// (libcamera 0.7.2-13, patch 0026, set in ispEnv) gives the PD port RDI1's 4096x768 again before the image starts
// (with the two ends of the link different the image does not start; with 4096x3072 on both, no PD frame completes).
const PD_LINK = '"msm_csid0":2->"msm_vfe0_rdi1":0', PD_FMT = "SRGGB10_1X10/4096x768", PD_BUFH = 768;
function metaDt() { try { return parseInt(fs.readFileSync("/sys/module/qcom_camss/parameters/meta_dt", "utf8"), 10); } catch { return 0; } }
function pdafWanted() {
  const c = CAMERAS[cam];
  return !!c.af?.pd && process.env.PHONE_CAMERA_PDAF !== "0" && fs.existsSync(PDAF_BIN) && fs.existsSync(PD_CALIB) &&
    metaDt() === 0x30 && !!lensDev();
}
async function pdLink(on) {
  const mc = (args) => runProc("media-ctl", ["-d", "/dev/media0", ...args], 2000);
  if (on) {
    await mc(["-V", `"msm_csid0":2 [fmt:${PD_FMT}]`]);
    await mc(["-V", `"msm_vfe0_rdi1":0 [fmt:${PD_FMT}]`]);
  }
  const r = await mc(["-l", `${PD_LINK}[${on ? 1 : 0}]`]);
  if (on && !PD.node) { const e = await mc(["-e", "msm_vfe0_video1"]); PD.node = e.out.trim() || null; }
  if (on && PD.node) await runProc("v4l2-ctl", ["-d", PD.node, `--set-fmt-video=width=4096,height=${PD_BUFH},pixelformat=pRAA`], 2000);
  return r.code === 0;
}
function pdStart() {
  if (PD.proc || !PD.node) return;
  const p = spawn(PDAF_BIN, ["--dev", PD.node, "--serve", "--buf-height", String(PD_BUFH), "--calib", PD_CALIB, "--dcc-scale", "4"],
                  { env: ENV, stdio: ["pipe", "pipe", "ignore"] });
  PD.proc = p; PD.ready = false;
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) {
      if (l === "ready") { PD.ready = true; continue; }
      const m = /^phase (-?[\d.]+) conf (-?[\d.]+)/.exec(l);
      if (m) { PD.last = { phase: +m[1], conf: +m[2], at: Date.now() }; const w = PD.waiters.shift(); if (w) w(PD.last); }
      else if (l.startsWith("error")) { const w = PD.waiters.shift(); if (w) w(null); }
    }
  });
  p.stdin.on("error", () => {});
  p.on("exit", () => { if (PD.proc === p) { PD.proc = null; PD.ready = false; for (const w of PD.waiters.splice(0)) w(null); } });
  p.on("error", () => {});
}
// Resolves once the helper has gone (its STREAMOFF done), so the link can be changed.
function pdStop() {
  const p = PD.proc;
  if (!p) return Promise.resolve();
  PD.proc = null; PD.ready = false;
  for (const w of PD.waiters.splice(0)) w(null);
  return new Promise((resolve) => {
    if (p.exitCode !== null) { resolve(); return; }
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 500);
    p.once("exit", () => { clearTimeout(t); resolve(); });
    try { p.stdin.write("quit\n"); } catch {}
  });
}
// The focus square in PD frame coordinates (4096 x 768: x is the sensor column, one PD row per four sensor rows).
function pdRoi() {
  const c = CAMERAS[cam];
  const fx = c.rotate === "counterclockwise" ? 1 - AF.y : AF.y, fy = c.rotate === "counterclockwise" ? AF.x : 1 - AF.x;
  // 1.5x the contrast square: more rows, a steadier phase
  const hx = Math.round((1.5 * AF_WIN * 3072) / 2), hy = Math.round((1.5 * AF_WIN * 768) / 2);
  const cx = Math.min(Math.max(Math.round(fx * 4096), hx), 4096 - hx), cy = Math.min(Math.max(Math.round(fy * 768), hy), 768 - hy);
  return [cx - hx, cy - hy, cx + hx, cy + hy];
}
function pdPhase(skip, n) {
  if (!PD.ready || !PD.proc?.stdin?.writable) return Promise.resolve(null);
  return new Promise((resolve) => {
    const w = (v) => { clearTimeout(t); resolve(v); };
    const t = setTimeout(() => { const i = PD.waiters.indexOf(w); if (i >= 0) PD.waiters.splice(i, 1); resolve(null); }, 600);
    PD.waiters.push(w);
    PD.proc.stdin.write(`phase ${pdRoi().join(" ")} ${skip} ${n}\n`);
  });
}
// true when phase detection placed the lens; false: use the contrast sweep
async function pdafFocus(p) {
  const { inf, macro, pd } = CAMERAS[cam].af;
  let pos = AF.pos;
  AF.pd = null;
  // a jump from the first reading, then up to two corrections from readings of the settled lens
  for (let i = 0; i < 3 && proc === p; i++) {
    const m = await pdPhase(i ? PD_SETTLE_FRAMES : 1, i ? 1 : 2);
    if (!m || m.conf < PD_MIN_CONF) return i > 0;
    const err = m.phase - pd.zero;
    AF.pd = { phase: m.phase, conf: m.conf, steps: i };
    if (Math.abs(err) < 0.06) return true;     // about 22 codes; settled re-reads land within +-0.045
    const target = Math.min(macro, Math.max(inf, Math.round(pos - err * pd.slope)));
    if (Math.abs(target - pos) < 4) return true;
    pos = target;
    await setFocus(pos);
  }
  return true;
}

// --- Autofocus (contrast) --------------------------------------------------------------------------
// The main lens has an AK7377 voice coil (kernel #105, ak7375 driver, subdev "ak7375 N-000c",
// focus_absolute 0..4095). libcamera's simple pipeline has no lens control, so the server does it:
// since kernel #132 the IMX766 driver powers the coil while the sensor is powered (opening the subdev
// no longer does; a focus value written while the sensor is off is kept and applied at the next stream
// start). The server still opens the subdev from the first preview frame until the camera closes,
// which costs nothing now and keeps older kernels (lens on only while open) working. A sweep sets
// positions with v4l2-ctl and scores each with the JPEG size of a crop around the focus point
// (sharper = more detail = bigger), coarse then fine. Continuous mode only watches the preview's
// JPEG size (free): when the scene changes and then holds still, it sweeps again. Nothing runs
// while the scene is static.
const AF_WIN = 0.3;                                   // crop: this share of the frame width, square
const AF = { fd: null, dev: null, pos: 0, busy: false, x: 0.5, y: 0.5, ref: 0, lastMs: 0, sweeps: 0,
             changing: false, changeAt: 0, hist: [], waiters: [], lastSweep: 0, tapped: false };
function lensDev() {
  const want = CAMERAS[cam].lens;
  if (!want) return null;
  try {
    for (const d of fs.readdirSync("/sys/class/video4linux")) {
      if (!d.startsWith("v4l-subdev")) continue;
      if (fs.readFileSync(`/sys/class/video4linux/${d}/name`, "utf8").startsWith(want)) return `/dev/${d}`;
    }
  } catch {}
  return null;
}
function afAvailable() { return !!CAMERAS[cam].lens && fs.existsSync(PIPE) && !!lensDev(); }
function afCropProps() {
  const { outW, outH } = CAMERAS[cam].preview;
  const W = outH, H = outW;                           // portrait after the turn
  const side = Math.round((W * AF_WIN) / 2) * 2;
  const l = Math.round(Math.min(Math.max(AF.x * W - side / 2, 0), W - side) / 2) * 2;
  const t = Math.round(Math.min(Math.max(AF.y * H - side / 2, 0), H - side) / 2) * 2;
  return `left=${l} right=${W - side - l} top=${t} bottom=${H - side - t}`;
}
function lensOpen() {
  if (AF.fd !== null) return;
  AF.dev = lensDev();
  if (!AF.dev) return;
  try { AF.fd = fs.openSync(AF.dev, "r"); } catch (e) { AF.fd = null; console.error(`camera: lens: ${e.message}`); }
  // until the first sweep: the module's infinity code (far scenes sharp) rather than the coil's rest
  if (AF.fd !== null && CAMERAS[cam].af) setFocus(CAMERAS[cam].af.inf);
}
// The Camera page is gone (its stream's grace ran out, its stop beacon, or a prestart nobody took): the next open
// starts like a fresh one, as on iOS: exposure compensation back to 0 (a -1.3 EV tap gave a dark preview the next
// day) and a first focus sweep again (#137 items 5 and 7). A lens switch keeps its own reset (switchCamera).
function sessionEnd() {
  lensClose();
  qrStop();
  ev = 0; AF.sweeps = 0; AF.first = false;
}
function lensClose() {
  if (AF.fd === null) return;
  try { fs.closeSync(AF.fd); } catch {}
  AF.fd = null; AF.ref = 0; AF.tapped = false; AF.locked = false; AF.x = 0.5; AF.y = 0.5;
}
// A camera-pipe.py pipeline moves the lens itself (one ioctl, {"focus"} command); gst-launch or no pipeline: v4l2-ctl.
const setFocus = (pos) => {
  AF.pos = pos;
  if (proc?.stdin?.writable && fs.existsSync(PIPE) && command({ focus: { dev: AF.dev, pos } })) return Promise.resolve();
  return runProc("v4l2-ctl", ["-d", AF.dev, "-c", `focus_absolute=${pos}`], 2000);
};
// The next autofocus frame that started after `after` (ms): its size, or 0 after a timeout.
function afScore(after) {
  return new Promise((resolve) => {
    const w = { after, resolve };
    AF.waiters.push(w);
    setTimeout(() => { const i = AF.waiters.indexOf(w); if (i >= 0) { AF.waiters.splice(i, 1); resolve(0); } }, 1000);
  });
}
function afFrame(size) {
  const now = Date.now();
  AF.waiters = AF.waiters.filter((w) => { if (now >= w.after) { w.resolve(size); return false; } return true; });
}
// One frame at 30 fps is 33 ms; the coil settles in about 10 ms; the ISP adds a frame of latency.
const AF_WAIT_MS = 75;
// Hill climb (2026-11-01, issue #450 follow-up: the full sweep took 1-2 s): start where the lens is, look one
// coarse step each way, climb while the score rises and stop at the first clear drop, then put the lens at the top of
// a parabola through the best position and its two neighbours (no fine sweep). Usually 3 to 5 positions. A flat or
// noisy answer (all scores within 8%) falls back to the full sweep below, which reuses the climb's probes (they are on
// its grid). OFF by default (PHONE_CAMERA_AF=climb turns it on): on synthetic focus curves it visits fewer positions on
// average (8.5 against 10.6) but is slower than the sweep in 35 of 432 cases and less exact on narrow peaks (0.52 against
// 0.19 of a peak width), and it is unverified in a lit scene (issue #847). The default is the sweep below.
const AF_RISE = 1.08;   // the best score must be this much above the lowest one seen, or the scene is flat
async function climb(p, score, inf, macro, step) {
  const seen = new Map();
  const clamp = (pos) => Math.min(macro, Math.max(inf, Math.round(pos)));
  const at = async (pos) => {
    pos = clamp(pos);
    if (!seen.has(pos)) seen.set(pos, await score(pos));
    return seen.get(pos);
  };
  // on the sweep's grid (inf + k * step), so a fallback sweep reuses every probe (shared cache in sweep())
  let best = clamp(inf + Math.round(((AF.pos || inf) - inf) / step) * step);
  let sb = await at(best);
  // one step each way (clamped to the range ends, so a peak at an end is reached too)
  const up = clamp(best + step) !== best ? await at(best + step) : -1;
  const down = up <= sb && clamp(best - step) !== best ? await at(best - step) : -1;
  {   // the first look is flat (dark, no contrast): to the sweep now; its probes are cached, so this costs nothing extra
    const v = [...seen.values()];
    if (v.length >= 3 && Math.max(...v) < Math.min(...v) * AF_RISE) return null;
  }
  let dir = up > sb ? 1 : down > sb ? -1 : 0;
  if (dir) { best = clamp(best + dir * step); sb = seen.get(best); }
  while (dir && proc === p) {
    const next = clamp(best + dir * step);
    if (next === best) break;
    const sn = await at(next);
    if (sn > sb) { best = next; sb = sn; } else break;
  }
  if (proc !== p) return null;
  const xl = clamp(best - step), xr = clamp(best + step);
  const sl = xl !== best ? await at(xl) : null;
  const sr = xr !== best ? await at(xr) : null;
  const vals = [...seen.values()];
  if (vals.length < 3 || Math.max(...vals) < Math.min(...vals) * AF_RISE) return null;   // flat: let the sweep decide
  if (sl === null || sr === null) return best;                                 // at a range end
  // top of the parabola through the three points (the spacing can be uneven at the range ends)
  const a = (best - xl) * (sb - sr), b = (best - xr) * (sb - sl);
  const den = a - b;
  if (den === 0) return best;
  const x = best - 0.5 * ((best - xl) * a - (best - xr) * b) / den;
  return clamp(Math.min(xr, Math.max(xl, x)));
}
// One focus run at a time; a call while one runs gets that run's promise (sweep() is the only way in).
function sweep() {
  if (AF.busy) return AF.running;
  AF.running = sweepNow();
  return AF.running;
}
async function sweepNow() {
  const p = proc;
  if (AF.busy || !p || p.rec || AF.fd === null || !afAvailable()) return;
  AF.busy = true;
  const t0 = Date.now();
  command({ el: "afc", set: Object.fromEntries(afCropProps().split(" ").map((kv) => { const [k, v] = kv.split("="); return [k, +v]; })) });
  command({ el: "afv", set: { drop: false } });
  if (p.view) command({ el: "pvr", set: { "max-rate": CAMERAS[cam].preview.fps } });   // every frame for the scores
  const cache = new Map();             // one score per lens position per focus run, shared by the climb and the sweep
  const score = async (pos) => {
    if (!cache.has(pos)) { await setFocus(pos); cache.set(pos, await afScore(Date.now() + AF_WAIT_MS)); }
    return cache.get(pos);
  };
  let best = -1, bestPos = AF.pos, drops = 0;
  // Only the module's calibrated range: below its infinity code nothing is sharper, above its macro
  // code the lens is past its closest focus. 8 coarse positions span it (424 codes apart), then
  // +-1/2 step in quarter steps around the best.
  const { inf, macro } = CAMERAS[cam].af || { inf: 0, macro: 4095 };
  const step = Math.round((macro - inf) / 7);
  try {
    if (p.pd && PD.ready && await pdafFocus(p)) { AF.mode = "pdaf"; return; }
    if (process.env.PHONE_CAMERA_AF === "climb") {
      const target = await climb(p, score, inf, macro, step);
      if (target !== null) { if (proc === p) await setFocus(target); AF.mode = "climb"; return; }
    }
    AF.mode = "sweep";
    // coarse, from infinity toward close up; stop two steps past a clear peak
    for (let pos = inf; pos <= macro && proc === p; pos += step) {
      const sc = await score(pos);
      if (sc > best) { best = sc; bestPos = pos; drops = 0; }
      else if (sc < best * 0.9 && ++drops >= 2) break;
    }
    // fine, around the coarse peak
    const fine = Math.round(step / 4);
    const lo = Math.max(inf, bestPos - 2 * fine), hi = Math.min(macro, bestPos + 2 * fine);
    for (let pos = lo; pos <= hi && proc === p; pos += fine) {
      if (pos === bestPos) continue;
      const sc = await score(pos);
      if (sc > best) { best = sc; bestPos = pos; }
    }
    if (proc === p) await setFocus(bestPos);
  } finally {
    if (proc === p) command({ el: "afv", set: { drop: true } });
    if (proc === p && p.view) command({ el: "pvr", set: { "max-rate": VIEW.idleFps } });
    AF.busy = false;
    AF.lastMs = Date.now() - t0; AF.sweeps++; AF.lastSweep = Date.now();
    AF.ref = 0;                                       // the next preview frames set the new reference
    AF.hist = [];
  }
}
// Called for every preview frame (its JPEG size): scene-change detection for continuous focus.
function afWatch(size) {
  if (AF.busy || AF.fd === null || AF.locked) return;      // locked: a long press held the focus
  const now = Date.now();
  AF.hist.push([now, size]);
  while (AF.hist.length && now - AF.hist[0][0] > 600) AF.hist.shift();
  if (!AF.ref) { if (now - AF.lastSweep > 300) AF.ref = size; return; }
  if (!AF.changing && Math.abs(size - AF.ref) / AF.ref > 0.25) { AF.changing = true; AF.changeAt = now; }
  if (AF.changing && now - AF.changeAt > 600) {
    const sizes = AF.hist.map((h) => h[1]);
    const mn = Math.min(...sizes), mx = Math.max(...sizes);
    if ((mx - mn) / mx < 0.08) {                      // held still for 0.6 s: refocus on the middle
      AF.changing = false;
      if (AF.tapped) { AF.tapped = false; AF.x = 0.5; AF.y = 0.5; }
      sweep();
    }
  }
}

// Recording: H.264 from the GPU ISP at the camera's video size, stereo AAC from the default microphone
// (the raw Mic source: left AMIC1 at the top of the phone, right AMIC5 at the bottom; with the phone held
// landscape, top to the left, that matches the picture; a mono source is copied to both channels),
// MP4 with the turn as an orientation tag (players rotate; no CPU spent turning frames). The
// preview branch scales the same frames down for the page. The encoder is the iris hardware
// codec (v4l2h264enc on /dev/video-enc0, NV12 in, docs/VIDEO.md); openh264enc (software) only when
// that node is missing, PHONE_CAMERA_SWENC=1, or a hardware recording failed before its first frame.
const hwEncoder = () => !process.env.PHONE_CAMERA_SWENC && fs.existsSync("/dev/video-enc0");
function recordDesc(r) {
  const c = CAMERAS[cam], v = r.size === "4k" && c.video4k && hwEncoder() && !r.sw ? c.video4k : c.video;
  const mode = v.sensor ? ` sensor-config=${v.sensor}` : "";
  const pw = 720, ph = Math.round((720 * v.h) / v.w / 2) * 2;
  // provide-clock=false: the pipeline runs on the system clock, which libcamerasrc's sensor timestamps are taken
  // against; with PipeWire's clock as the pipeline clock about one clip in four (seen on every lens, #56) began its
  // sound late against the picture, mp4mux then held the sound back, the full queue blocked pipewiresrc and PipeWire
  // dropped the live audio: 3 packets in every 0.3 to 0.4 s, 80% of the sound gone. Queues by time only (3 s).
  const aq = "queue max-size-time=3000000000 max-size-bytes=0 max-size-buffers=0";
  const audio = r.audio ? `pipewiresrc do-timestamp=true provide-clock=false ! ${aq} ! audioconvert ! audioresample ! ` +
    `audio/x-raw,rate=48000,channels=2 ! avenc_aac bitrate=192000 ! ${aq} ! mux. ` : "";
  r.hw = hwEncoder() && !r.sw;
  // iris: High profile level 4.1 (set from the caps; a control alone left level 1.0 in the stream), CABAC,
  // a key frame every 2 s, variable bitrate around the target with a 1.5x peak (the hardware's default
  // is 20 Mbit/s VBR)
  const enc = r.hw
    ? `v4l2h264enc extra-controls="controls,video_bitrate=${v.kbps * 1000},video_peak_bitrate=${Math.round(v.kbps * 1500)},` +
      `video_bitrate_mode=0,video_gop_size=60" ! video/x-h264,profile=high,level=(string)${v.w > 1920 ? "5.1" : "4.1"} ! h264parse`
    : `openh264enc bitrate=${v.kbps * 1000} complexity=low gop-size=60 ! h264parse`;
  r.ife = videoIfe(r);
  const head = r.ife ? `video/x-raw,width=${v.w},height=${v.h},format=NV12 ! ` :
    `video/x-raw,width=${v.w},height=${v.h} ! videoconvert ! video/x-raw,format=${r.hw ? "NV12" : "I420"} ! `;
  return `libcamerasrc name=src camera-name=${c.id}${mode}${evProp(ev)} ! ${head}tee name=t ` +
    `t. ! queue leaky=downstream max-size-buffers=2 ! videorate drop-only=true max-rate=30 ! ` +
    `videoscale method=bilinear ! video/x-raw,width=${pw},height=${ph} ! videoflip method=${c.rotate} ! ` +
    `videoconvert ! ${JPEG_I420} ! jpegenc quality=65 ! fdsink fd=1 ` +
    `t. ! queue max-size-buffers=60 max-size-bytes=0 max-size-time=0 ! identity name=vskip ! videorate drop-only=true ! video/x-raw,framerate=${r.fps || 30}/1 ! ` +
    `${enc} ! ` +
    `taginject tags="image-orientation=rotate-${(rotDeg(c.rotate) + (r.turn || 0)) % 360}" ! queue ! mux. ` +
    audio + `mp4mux name=mux faststart=true ! filesink location=${r.part}`;
}
// LIBCAMERA_SKIP_LENS (libcamera 0.7.2-4.7, patch 0011): libcamera opens the lens subdev of every
// camera it enumerates, which powers the voice coil for the life of the process; the server does
// its own autofocus and holds the lens only while a preview runs.
const ispEnv = (isp) => isp === "ife" ?
  // the IFE pixel output (msm_vfeN_video3) instead of the raw dump, libcamera 0016
  { ...ENV, ...UNIT_ENV(), LIBCAMERA_SKIP_LENS: "1", LIBCAMERA_SIMPLE_CAPTURE: "_video3$", LIBCAMERA_SIMPLE_AWB_AMBIENT: AMBIENT_FILE } :
  { ...ENV, ...UNIT_ENV(), LIBCAMERA_SOFTISP_MODE: isp, LIBCAMERA_SKIP_LENS: "1", LIBCAMERA_SIMPLE_AWB_AMBIENT: AMBIENT_FILE,
    LIBCAMERA_SIMPLE_PAD_FORMAT: "msm_csid0:2=msm_vfe0_rdi1:0" };

function subdevOf(entity) {
  try {
    for (const d of fs.readdirSync("/sys/class/video4linux")) {
      if (!d.startsWith("v4l-subdev")) continue;
      const n = fs.readFileSync(`/sys/class/video4linux/${d}/name`, "utf8").trim();
      if (n.split(" ")[0] === entity) return `/dev/${d}`;
    }
  } catch {}
  return null;
}

// --- Special sensor modes (board #115; kernel patches 0141, 0180 and the 1267.2 MHz DT entry) ---------------
// 50 MP: the IMX766 offers 8192x6144 (1x1, remosaiced on chip, 24 fps) once the DT lists its link frequency.
// 2x zoom: the same sensor reads the centre 4096x3072 1x1 (stock mode 13, the binned mode's size), chosen with the
// subdev CROP selection, not the format; the selection stays set until changed, so every user resets it.
// Both are found at run time: a kernel without them leaves the camera exactly as before.
const SENSOR_MODES = {};          // entity -> { full: bool, crop2x: bool | null (null = not probed yet) }
const CROP_FULL = "pad=0,target=crop,left=0,top=0,width=8192,height=6144";
const CROP_2X = "pad=0,target=crop,left=2048,top=1536,width=4096,height=3072";
async function sensorModes(c) {
  if (SENSOR_MODES[c.entity]) return SENSOR_MODES[c.entity];
  const modes = { full: false, crop2x: null };
  const dev = c.entity === "imx766" ? subdevOf(c.entity) : null;
  if (dev) {
    const codes = await runProc("v4l2-ctl", ["-d", dev, "--list-subdev-mbus-codes", "pad=0"], 2000);
    const code = /0x(3[0-9a-f]{3})/i.exec(codes.out)?.[1];
    if (code) {
      const sizes = await runProc("v4l2-ctl", ["-d", dev, "--list-subdev-framesizes", `pad=0,code=0x${code}`], 2000);
      modes.full = /8192x6144/.test(sizes.out);
    }
  }
  if (!modes.full) modes.crop2x = false;   // the crop mode came with the same kernel
  SENSOR_MODES[c.entity] = modes;
  return modes;
}
// Set the sensor's crop (only while nothing streams). The first call also tells whether the driver has the 2x
// crop: an older driver refuses the selection.
async function setSensorCrop(c, twoX) {
  const modes = await sensorModes(c);
  if (!modes.full || modes.crop2x === false) return false;
  const dev = subdevOf(c.entity);
  const r = dev ? await runProc("v4l2-ctl", ["-d", dev, "--set-subdev-selection", twoX ? CROP_2X : CROP_FULL], 2000) : { code: 1 };
  if (modes.crop2x === null) modes.crop2x = r.code === 0;
  if (r.code !== 0 && twoX) console.error(`camera: 2x sensor crop refused (${(r.err || "").trim().slice(-120)})`);
  return r.code === 0;
}
// The crop is reset at the first preview after a server start (a capture cut off mid-way left it set) and again after
// any reset that failed: a 2x shot whose restore failed left 4096x3072 previews cropped with no phase data (#137 item 8).
let cropChecked = false;
async function resetSensorCrop(c) {
  if (cropChecked || c.entity !== "imx766") return;
  const modes = await sensorModes(c);
  if (!modes.full || modes.crop2x === false) { cropChecked = true; return; }   // no crop on this driver: nothing to reset
  cropChecked = await setSensorCrop(c, false);
  if (!cropChecked) console.error("camera: sensor crop reset failed, trying again at the next start");
}
function memAvailableMB() {
  try { return +(/MemAvailable:\s*(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"))?.[1] || 0) / 1024; } catch { return 0; }
}
// phone-hdrplus at 50 MP, 3 frames, --ltm curve: 2.4 GB peak measured on the Mac (2026-11-08, synthetic frames);
// below this much free memory the photo is taken at 12 MP instead
const FULL_MIN_MB = 3200;

// The exposure the preview's auto exposure settled on, from the sensor: exposure lines times the
// line time ((width + horizontal blanking) / pixel rate, as libcamera computes it) and the gain.
async function readExposure() {
  const c = CAMERAS[cam], dev = subdevOf(c.entity);
  if (!dev || !GAIN[c.entity] || !proc || !frames) return null;
  const r = await runProc("v4l2-ctl", ["-d", dev, "-C", "exposure,analogue_gain,horizontal_blanking,pixel_rate",
    "--get-subdev-fmt", "pad=0"], 2000);
  const num = (k) => +(new RegExp(`${k}:\\s*(\\d+)`).exec(r.out)?.[1] || 0);
  const width = +(/Width\/Height\s*:\s*(\d+)\//.exec(r.out)?.[1] || 0);
  const exp = num("exposure"), code = num("analogue_gain"), hb = num("horizontal_blanking"), rate = num("pixel_rate");
  if (!exp || !width || !rate) return null;
  return { us: Math.round((exp * (width + hb) * 1e6) / rate), gain: Math.round(GAIN[c.entity](code) * 100) / 100 };
}

// A page that stops reading (its WebKit process frozen or stopped, a dead socket) must not keep
// the camera running: after STALL_MS with its buffer full it is dropped like a closed page.
const STALL_MS = 5000;
function sendFrame(res, jpg) {
  if (res.writableLength > 512 * 1024) {          // slow reader: drop this frame for it
    res.stallSince ||= Date.now();
    if (Date.now() - res.stallSince > STALL_MS) {
      console.error("camera: a preview client stopped reading, dropping it");
      res.destroy();
      dropClient(res);
    }
    return;
  }
  res.stallSince = 0;
  res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
  res.write(jpg);
  res.write("\r\n");
}

// Warm pipeline host (2026-11-01, issue #450): one "camera-pipe.py --warm" process waits with GStreamer, the
// plugins and libcamera's camera manager started (no camera acquired, no sensor powered), so a GPU-ISP start only
// parses and plays its pipeline: first frame 648 ms instead of 902 ms (median of 5, front camera, #170). A new host
// is started a few seconds after one is used, and 20 s after the server starts; three early exits in a row stop it.
// PHONE_CAMERA_WARM=0 turns it off.
let warmHost = null, warmFails = 0, warmTimer = null;
function spawnWarm(delay = 0) {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    if (warmHost || warmFails >= 3 || process.env.PHONE_CAMERA_WARM === "0" || !fs.existsSync(PIPE) || !available().length) return;
    const p = spawn("python3", [PIPE, "--warm"], { env: ispEnv("gpu"), stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const w = { p, ready: false, at: Date.now() };
    warmHost = w;
    p.stdin.on("error", () => {});
    p.stderr.on("data", (d) => { if (!w.ready && d.toString().includes("camera-pipe: warm")) { w.ready = true; warmFails = 0; } });
    p.on("exit", () => {
      if (warmHost !== w) return;      // handed out: its exit is the pipeline's
      warmHost = null;
      warmFails++;
      spawnWarm(10000 * warmFails);
    });
  }, delay);
}
spawnWarm(20000);

// Start a pipeline in camera-pipe.py (stdin commands) or, without it, gst-launch.
function spawnPipe(desc, isp, extraEnv = null) {
  if (isp === "gpu" && !extraEnv && warmHost?.ready && warmHost.p.exitCode === null && warmHost.p.stdin.writable) {
    const p = warmHost.p;
    warmHost = null;
    p.stdin.write(JSON.stringify({ pipeline: desc }) + "\n");
    spawnWarm(5000);
    return p;
  }
  if (fs.existsSync(PIPE)) {
    const p = spawn("python3", [PIPE, desc], { env: { ...ispEnv(isp), ...extraEnv }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    p.stdin.on("error", () => {});
    return p;
  }
  return spawn(GST, ["-q", "-e", ...pipeArgs(desc)], { env: { ...ispEnv(isp), ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
}
function command(cmd) {
  if (!proc?.stdin?.writable) return false;
  proc.stdin.write(JSON.stringify(cmd) + "\n");
  return true;
}

let starting = false;
let zslFailed = false;
// `starting` holds until the pipeline is spawned (or the start gives up), not just through settle(): a prestart and
// the page's stream request could both run the pdLink/ringLink media-ctl calls while the first one configured (#137 item 4)
async function startPreview() {
  if (proc || capturing || starting) return;
  starting = true;
  try { await startPreviewNow(); } finally { starting = false; }
}
async function startPreviewNow() {
  current();
  await settle();
  if (proc || capturing || (!clients.size && !rec && Date.now() > preUntil)) return;
  await resetSensorCrop(CAMERAS[cam]);
  if (proc || capturing) return;
  error = null; frames = 0; startedAt = Date.now(); aeLocked = false; AF.locked = false;
  cctStart();
  const r = rec && !rec.done ? rec : null;
  const hwz = !r && hwzWanted();
  const base = ispOnce || previewIsp;
  const isp = hwz ? "ife" : base === "ife" && (r || !ifeOk()) ? "gpu" : base;
  const zsl = !r && !hwz && !zslFailed && zslWanted(isp);
  // phase detection: main camera preview in the 4096x3072 mode (GPU ISP, or the IFE with hardware zero shutter lag);
  // every other start takes the link down
  const pdOn = !r && !zsl && (isp === "gpu" || isp === "ife") && pdafWanted();
  try { await pdLink(pdOn); } catch {}
  let ringOn = false;
  try { ringOn = hwz && await ringLink(true); } catch {}
  if (!hwz && RING.linked) { try { await ringLink(false); } catch {} }
  if (proc || capturing) return;
  const view = !r && viewWanted(isp);
  const desc = r ? recordDesc(r) : previewDesc(isp, zsl, ringOn, view);
  const pads = [pdOn ? "msm_csid0:2=msm_vfe0_rdi1:0" : "", ringOn ? RING_PAD : ""].filter(Boolean).join(",");
  // the IFE environment names no kept links by itself (the GPU one names the PD link): name the PD and ring links here
  const p = spawnPipe(desc, r ? (r.ife ? "ife" : "gpu") : isp, !r && isp === "ife" && pads ? { LIBCAMERA_SIMPLE_PAD_FORMAT: pads } : null);
  ispOnce = null;
  proc = p; p.isp = r ? (r.ife ? "ife" : "gpu") : isp; p.hwz = ringOn; p.view = view; p.rec = r; p.af = !r && afAvailable(); p.zsl = zsl; p.pd = pdOn;
  if (p.af && p.stdio[3]) {
    let abuf = Buffer.alloc(0);
    p.stdio[3].on("data", (d) => {
      abuf = abuf.length ? Buffer.concat([abuf, d]) : d;
      for (;;) {
        const s = abuf.indexOf(Buffer.from([0xff, 0xd8]));
        if (s < 0) { abuf = Buffer.alloc(0); break; }
        const e = abuf.indexOf(Buffer.from([0xff, 0xd9]), s + 2);
        if (e < 0) { if (s > 0) abuf = abuf.subarray(s); break; }
        afFrame(e + 2 - s);
        abuf = abuf.subarray(e + 2);
      }
    });
    p.stdio[3].on("error", () => {});
  }
  let buf = Buffer.alloc(0), errText = "";
  p.stdout.on("data", (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    // JPEG frames: FF D8 ... FF D9 (FF in the entropy data is stuffed, so FF D9 only ends a frame)
    for (;;) {
      const s = buf.indexOf(Buffer.from([0xff, 0xd8]));
      if (s < 0) { buf = Buffer.alloc(0); break; }
      const e = buf.indexOf(Buffer.from([0xff, 0xd9]), s + 2);
      if (e < 0) { if (s > 0) buf = buf.subarray(s); break; }
      const jpg = Buffer.from(buf.subarray(s, e + 2));
      buf = buf.subarray(e + 2);
      frames++; lastFrame = jpg;
      if (frames === 1 && streamAt) { firstFrameMs = Date.now() - streamAt; streamAt = 0; }
      if (frames === 1 && p.isp in ispFails) ispFails[p.isp] = 0;
      if (frames === 1 && r) { r.t0 = Date.now(); saveThumb(r.name, jpg); }
      // the first frames of a start can be green or dark (the encoder branch drops 4, camera-pipe.py "vskip"): the
      // clip's thumbnail is taken again from a settled frame (#56)
      if (frames === 8 && r) saveThumb(r.name, jpg);
      if (frames === 1 && p.hwz) ringStart();     // the image runs, so the CSID's RDI output is programmed
      if (p.af) {
        if (frames === 1) { lensOpen(); if (p.pd) pdStart(); }
        // first focus once auto exposure has settled: by time, not by the 30th frame (with the viewfinder on, the
        // JPEG frames come at 2 fps, so that was 15 s after open with the lens at infinity, #137 item 5)
        if (!AF.sweeps && !AF.first && Date.now() - startedAt >= FIRST_FOCUS_MS) { AF.first = true; sweep(); }
        else afWatch(jpg.length);
      }
      for (const res of clients) sendFrame(res, jpg);
    }
  });
  p.stderr.on("data", (d) => {
    errText = (errText + d).slice(-4000);
    if (p.zslWait && /camera-pipe: zsl-done/.test(String(d))) { const w = p.zslWait; p.zslWait = null; w(true); }
  });
  const watchdog = setTimeout(() => {
    if (proc !== p || frames) return;
    proc = null; p.killedByUs = true;
    try { p.kill("SIGKILL"); } catch {}
    if (!r && gpuFallback(p, "no frame")) return;
    error = "The camera did not send a picture.";
    console.error("camera: no frame, killing the preview");
    if (r) endRecording(r, false);
    for (const c of clients) c.end();
    clients.clear();
  }, FIRST_FRAME_MS);
  p.on("exit", (code, sig) => {
    clearTimeout(watchdog);
    // the link comes down after the preview: another libcamera user (PipeWire) without LIBCAMERA_SIMPLE_PAD_FORMAT
    // would fail to start the main camera while it is up; the next preview start sets it again
    if (p.pd) pdStop().then(() => { if (!proc || !proc.pd) pdLink(false).catch(() => {}); });
    if (p.hwz) ringStop().then(() => { if (!proc || !proc.hwz) ringLink(false).catch(() => {}); });
    lastExit = Date.now();
    if (proc === p) proc = null;
    if (r) {
      // every recording that did not end with a clean EOS says why in the journal (a clip lost with no trace, #56)
      if (code || sig || !frames) {
        const why = errText.split("\n").filter((l) => /ERROR|WARN|camera-pipe/.test(l)).slice(-3).join(" | ");
        console.error(`camera: recording ${r.name} on ${cam} (${r.ife ? "ife" : "gpu"}, ${r.hw ? "hw" : "sw"}${r.audio ? "" : ", no sound"}) ` +
          `exited code ${code} sig ${sig} after ${frames} frames${r.done ? " (stopped)" : ""}: ${why || "no error text"}`);
      }
      // an IFE recording that failed before its first frame: once more on the GPU ISP
      if (code && !frames && r.ife && !r.done) {
        console.error(`camera: IFE recording failed, trying the GPU ISP: ${errText.split("\n").filter((l) => /ERROR/.test(l)).pop() || code}`);
        r.gpu = true;
        startPreview();
        return;
      }
      // a hardware-encoded recording that failed before its first frame: try once in software
      if (code && !frames && r.hw && !r.sw && !r.done) {
        console.error(`camera: hardware recording failed, trying openh264: ${errText.split("\n").filter((l) => /ERROR/.test(l)).pop() || code}`);
        r.sw = true;
        startPreview();
        return;
      }
      // a recording that failed before its first frame with sound: try once more without it
      if (code && !frames && r.audio && !r.done) {
        console.error(`camera: recording with sound failed, trying without: ${errText.split("\n").filter((l) => /ERROR/.test(l)).pop() || code}`);
        r.audio = false;
        startPreview();
        return;
      }
      if (code && !frames) error = (errText.split("\n").filter((l) => /ERROR/.test(l)).pop() || `recording failed (${code})`).slice(0, 300);
      endRecording(r, frames > 0);
      if (clients.size) startPreview();
      return;
    }
    if (p.restart) { if (clients.size) startPreview(); return; }
    if (p.zsl && code && !sig && !p.killedByUs && !frames) {
      // the two-stream pipeline failed before its first frame: plain preview until the server restarts
      console.error(`camera: zero shutter lag preview failed (${errText.split("\n").filter((l) => /ERROR/.test(l)).pop() || code}), plain preview`);
      zslFailed = true;
      if (clients.size) startPreview();
      return;
    }
    if (code && !sig && !p.killedByUs && !frames && gpuFallback(p, `exit ${code}`)) { startPreview(); return; }
    if (code && !sig && !p.killedByUs) {
      const lines = errText.split("\n").filter((l) => /ERROR|in use|not found|No camera/i.test(l) && !/rectangle/.test(l));
      error = (lines.pop() || `pipeline exited ${code}`).replace(/^\[[^\]]*\]\s*\[\d+\]\s*/, "").slice(0, 300);
      console.error(`camera: preview failed: ${error}`);
    }
  });
  p.on("error", (e) => { error = e.message; if (proc === p) proc = null; });
}

// The GPU preview failed before its first frame: start again on the next ISP down (IFE -> GPU -> CPU) for this
// start only, and from now on (until the server restarts) only after ISP_STICKY failures in a row. One failed start
// (a "camera in use" from another app, a timeout) used to leave the CPU ISP for good: about 155% of a core, no phase
// detection, no zero-copy view (#137 item 3). A first frame on an ISP clears its count.
const ISP_STICKY = 3;
const ispFails = { ife: 0, gpu: 0 };
let ispOnce = null;           // the next start's ISP, after a failure that did not make the fall back stick
function gpuFallback(p, why) {
  if (p.isp !== "gpu" && p.isp !== "ife") return false;
  if (p.hwz) {                                  // hardware zero shutter lag off until the server restarts
    console.error(`camera: hardware zero shutter lag preview failed (${why}), plain preview`);
    hwzFailed = true;
    p.restart = true;
    return true;
  }
  const next = p.isp === "ife" ? "gpu" : "cpu";
  const n = ++ispFails[p.isp];
  const sticky = n >= ISP_STICKY;
  console.error(`camera: ${p.isp === "ife" ? "IFE" : "GPU"} preview failed (${why}, ${n} in a row), using the ${next.toUpperCase()} ISP` +
                (sticky ? " until the server restarts" : " for this start"));
  if (sticky) previewIsp = next; else ispOnce = next;
  p.restart = true;           // the exit handler starts the CPU preview once this one is gone
  return true;
}

// Stop the running pipeline: SIGINT (camera-pipe.py and gst-launch -e answer with EOS, so a
// recording gets its index), then SIGKILL if it hangs.
function stopPreview() {
  const p = proc;
  if (!p) return stopping || Promise.resolve();
  proc = null;
  if (p.rec && !p.rec.stopping) {                  // a recording stopped by something other than its stop button (#56)
    const at = (new Error().stack || "").split("\n").slice(2, 5).map((l) => l.trim().replace(/^at /, "")).join(" < ");
    console.error(`camera: recording ${p.rec.name} stopped by the preview: ${at}`);
  }
  if (p.pd) pdStop();                              // the PD node stops before the image
  if (p.hwz) ringStop();                           // so does the raw ring
  cctStop();
  p.killedByUs = true;
  stopping = new Promise((resolve) => {
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, p.rec ? 8000 : 3000);
    p.once("exit", () => { clearTimeout(t); stopping = null; lastExit = Date.now(); resolve(); });
    try { p.kill("SIGINT"); } catch { resolve(); }
  });
  return stopping;
}

function dropClient(res) {
  clients.delete(res);
  if (clients.size) return;
  armGrace();
}
// No page for GRACE_MS: stop. A recording restarts the window when it starts (startRecording): a timer armed by a
// lens switch (which ends every stream until the page reconnects) used to fire during the recording's restart and
// end the new clip with an EOS before its first frame (code 0, no file; #56).
function armGrace() {
  clearTimeout(graceTimer);
  graceTimer = setTimeout(() => {
    if (clients.size) return;
    stopPreview();                                 // a recording ends too (EOS, the file is kept)
    sessionEnd();
    location.cameraHold(false);
  }, GRACE_MS);
}

// The home page's tap on Camera (media lane 2026-11-03, issue #15ed9c8e): the page asked for the stream only once
// its view had opened under the launch motion's grow (about 500 ms after the tap), and the preview then took about
// 550 ms more to its first frame, on every open (the page stops the camera when it closes). Started at the tap, the
// preview has its first frame, or nearly, when the page connects. No page within PRESTART_MS (a launch taken back,
// issue #590): the camera stops again.
const PRESTART_MS = 2500;
function prestart() {
  if (rec || capturing) return;
  preUntil = Date.now() + PRESTART_MS;
  if (!proc) streamAt = Date.now();
  clearTimeout(graceTimer);
  startPreview();
  if (clients.size) return;
  graceTimer = setTimeout(() => {
    if (clients.size) return;
    stopPreview();
    sessionEnd();
  }, PRESTART_MS);
}

function stream(req, res) {
  res.writeHead(200, {
    "Content-Type": "multipart/x-mixed-replace; boundary=frame",
    "Cache-Control": "no-store", Connection: "close",
  });
  clearTimeout(graceTimer);
  if (!proc) streamAt = Date.now();
  res.camId = new URL(req.url, "http://x").searchParams.get("t") || "";   // which page instance owns this stream
  clients.add(res);
  location.cameraHold(true);   // Settings > Location > Geotag photos: GPS runs only while the camera is open
  if (lastFrame && proc && frames) sendFrame(res, lastFrame);   // never the last session's frame (prestart)
  startPreview();
  req.on("close", () => dropClient(res));
}

const pad = (n) => String(n).padStart(2, "0");
const mediaPath = (name) => path.join(name.startsWith("VID_") ? VIDS : PICS, name);   // Screenshots/... lands in PICS too
function mediaName(prefix, ext) {
  const d = new Date();
  const base = `${prefix}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let name = base + ext;
  for (let i = 1; fs.existsSync(mediaPath(name)) || pending.has(name); i++) name = `${base}_${i}${ext}`;
  return name;
}
const photoName = () => mediaName("IMG", ".jpg");

// Digital zoom of a raw burst: phone-hdrplus --crop with the centred part of the mosaic (multiples of 4: even offsets
// keep the Bayer phase). Nothing at 1x.
function rawCrop(rs, zoom) {
  const z = Math.min(Math.max(+zoom || 1, 1), CAMERAS[cam].zoom || 1);
  if (z <= 1.05) return [];
  const w = Math.round(rs.w / z / 4) * 4, h = Math.round(rs.h / z / 4) * 4;
  const x = Math.round((rs.w - w) / 4) * 2, y = Math.round((rs.h - h) / 4) * 2;
  return ["--crop", `${x},${y},${w},${h}`];
}
// Digital zoom: a centred crop of the sensor frame (before the turn), even sizes.
function crop(w, h, zoom) {
  const z = Math.min(Math.max(+zoom || 1, 1), CAMERAS[cam].zoom || 1);
  if (z < 1.05) return { w, h, el: "" };
  const cw = Math.round(w / z / 4) * 4, ch = Math.round(h / z / 2) * 2;
  const l = Math.round((w - cw) / 4) * 2, t = Math.round((h - ch) / 4) * 2;
  return { w: cw, h: ch, el: `videocrop left=${l} right=${w - cw - l} top=${t} bottom=${h - ch - t} ! ` };
}

// Exposure for the still and burst pipelines: start where the preview was (`seed`, read from the
// sensor before it stops). Bursts keep it fixed (every frame alike for the merge), stills let
// auto exposure go on from there.
// `sens`: how much brighter the photo's sensor mode is than the preview's at the same exposure
// (binning), measured per camera (tmp/cam1017/calib.sh); the seed is divided by it. `stops`:
// darker than the preview by this much (HDR+ shoots one stop under and tone maps back).
function seedValues(seed, sens = 1, stops = 0) {
  let us = seed.us, gain = seed.gain;
  let k = 1 / (sens * Math.pow(2, stops));        // total exposure factor
  if (k < 1 && gain > 1) { const g = Math.max(1, gain * k); k *= gain / g; gain = g; }   // less gain first (less noise)
  us = Math.max(1, Math.round(us * k));
  return { us, gain };
}
function seedProps(seed, fixed, sens = 1, stops = 0) {
  if (!seed || !lc46()) return evProp(ev);
  const { us, gain } = seedValues(seed, sens, stops);
  return ` exposure-time=${us} analogue-gain=${gain.toFixed(2)}${fixed ? " ae-enable=false" + satProp() : evProp(ev)}`;
}

function runStill(dir, seed, zoom) {
  const c = CAMERAS[cam], { w, h, frames: n0, quality, timeoutMs } = c.still;
  const n = seed && lc46() ? Math.min(n0, 5) : n0;     // started at the right exposure: fewer frames
  const cr = crop(w, h, zoom);
  const args = pipeArgs(`-q libcamerasrc camera-name=${c.id}${seedProps(seed, false, c.still.sens)} ! video/x-raw,width=${w},height=${h} ! identity eos-after=${n} ! ` +
    `queue leaky=downstream max-size-buffers=1 ! ${cr.el}videoconvert ! ${JPEG_I420} ! videoflip method=${c.rotate} ! ` +
    `jpegenc quality=${quality} ! multifilesink location=${dir}/f-%03d.jpg max-files=1`);
  return new Promise((resolve) => {
    const p = spawn(GST, args, { env: ispEnv(stillIsp()), stdio: ["ignore", "ignore", "pipe"] });
    let errText = "";
    p.stderr.on("data", (d) => { errText = (errText + d).slice(-4000); });
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, timeoutMs);
    p.on("exit", (code) => {
      clearTimeout(t);
      lastExit = Date.now();
      const lines = errText.split("\n").filter((l) => /ERROR/i.test(l) && !/rectangle/.test(l));
      resolve(code === 0 ? { ok: true } : { ok: false, error: (lines.pop() || `exit ${code}`).slice(0, 300) });
    });
    p.on("error", (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
  });
}


// --- Aspect ratio and front mirror (the page's settings sheet) ---------------------------------------
// The sensor frame is 4:3 (3:4 turned to portrait). 16:9 and 1:1 are centre crops, the front mirror
// option flips the saved picture left to right; both are lossless jpegtran steps on the finished JPEG
// (EXIF kept), so they cost a few tenths of a second and no quality.
const ASPECTS = { "4:3": 3 / 4, "16:9": 9 / 16, "1:1": 1 };
export function jpegSize(buf) {
  let pos = 2;
  while (pos + 9 < buf.length && buf[pos] === 0xff) {
    const m = buf[pos + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(pos + 5), w: buf.readUInt16BE(pos + 7) };
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { pos += 2; continue; }
    pos += 2 + buf.readUInt16BE(pos + 2);
  }
  return null;
}
// The centre crop of a w x h picture to ratio r (width / height); offsets on 16 px (the iMCU).
export function cropBox(w, h, r) {
  let cw = w, ch = h;
  if (w / h > r) cw = Math.floor(h * r); else ch = Math.floor(w / r);
  cw = Math.min(w, cw & ~1); ch = Math.min(h, ch & ~1);
  return { w: cw, h: ch, x: ((w - cw) >> 1) & ~15, y: ((h - ch) >> 1) & ~15 };
}
function postOpts(b) {
  const aspect = ASPECTS[b?.aspect] && b.aspect !== "4:3" ? b.aspect : "";
  const mirror = !!b?.mirror && !!CAMERAS[cam].mirror;
  const rotate = [90, 180, 270].includes(+b?.rotate) ? +b.rotate : 0;   // phone held sideways: the pixels are turned to match
  return aspect || mirror || rotate ? { aspect, mirror, rotate } : null;
}
async function finishJpeg(file, post) {
  if (!post) return;
  try {
    const buf = await fsp.readFile(file);
    const sz = jpegSize(buf);
    if (!sz) return;
    const steps = [];
    const first = ["-copy", "all"];
    if (post.mirror) first.push("-flip", "horizontal", "-trim");
    // zoom left after the sensor's 2x crop: a centred crop (the photo keeps its full pixels, it is just smaller),
    // then the aspect crop inside it
    let zw = sz.w, zh = sz.h, zx = 0, zy = 0;
    if (post.zoom > 1.02) {
      zw = Math.round(sz.w / post.zoom / 16) * 16; zh = Math.round(sz.h / post.zoom / 16) * 16;
      zx = Math.round((sz.w - zw) / 32) * 16; zy = Math.round((sz.h - zh) / 32) * 16;
    }
    if (post.aspect) {
      const c = cropBox(zw, zh, ASPECTS[post.aspect]);
      first.push("-crop", `${c.w}x${c.h}+${c.x + zx}+${c.y + zy}`);
    } else if (post.zoom > 1.02) first.push("-crop", `${zw}x${zh}+${zx}+${zy}`);
    if (first.length > 2) steps.push(first);
    if (post.rotate) steps.push(["-copy", "all", "-rotate", String(post.rotate), "-trim"]);   // after the crop: jpegtran crops in output coordinates
    for (const args of steps) {
      const out = file + ".post";
      const r = await runProc("jpegtran", [...args, "-outfile", out, file], 20000);
      if (r.code === 0 && fs.existsSync(out) && fs.statSync(out).size > 1024) await fsp.rename(out, file);
      else { console.error(`camera: jpegtran failed (${r.code}): ${r.err.slice(-200)}`); await fsp.rm(out, { force: true }); }
    }
  } catch (e) { console.error(`camera: post-process: ${e.message}`); }
}

// --- HDR+ burst ------------------------------------------------------------------------------
export function runProc(cmd, args, timeoutMs, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: ENV, stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out = (out + d).slice(-8000); });
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, timeoutMs);
    p.on("exit", (code) => { clearTimeout(t); resolve({ code, out, err }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
  });
}

// Capture the burst into dir. Returns { ok, args } where args are phone-hdrplus input options.
// Night frames (#92/#97/#107, libcamera 0.7.2-16 patch 0029, 0.7.2-17 patch 0030): the simple pipeline used to keep
// the sensor's default frame length, so night bursts stopped at 33 ms per frame (2048x1536; before 0030 libcamera
// misread it as 70 ms and exposed 1.1 stops short) and made up the rest with 64x gain. With LIBCAMERA_SIMPLE_MAX_FRAME_US
// the sensor runs longer frames and auto exposure fills them before it raises the gain. How long: what the hand
// allows, metered on the gyroscope (phone-gyrod) for 0.4 s before the burst, as Night Sight does. Blur within one
// frame cannot be aligned away, so a frame may smear at most NIGHT_BLUR_PX pixels at the night frames' focal length
// (2048 px wide, about 1420 px for the 24 mm equivalent lens): on a stand or a table about 324 ms (the most the
// 2048x1536 mode's 65535 lines allow), handheld about 40 to 140 ms. No gyroscope: NIGHT_FALLBACK_US.
// PHONE_CAMERA_NIGHT_FRAME_US fixes the frame time instead.
const NIGHT_MAX_US = 324000, NIGHT_MIN_US = 33000, NIGHT_FALLBACK_US = 66000;
const NIGHT_BLUR_PX = 2, NIGHT_FOCAL_PX = 1420;
const nightLong = () => lcRel >= 17;          // 0030: the exposure time is converted with the right line time
function gyroRate(ms = 400) {
  // RMS angular rate (rad/s) over ms, or null when the gyroscope is not there
  return new Promise((resolve) => {
    const sock = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-gyro.sock");
    let buf = "", sum = 0, n = 0, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { c.destroy(); } catch {}
      resolve(n >= 10 ? Math.sqrt(sum / n) : null);
    };
    const c = net.createConnection(sock, () => c.write("rate=200\n"));
    c.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const f = buf.slice(0, i).trim().split(/\s+/).map(Number);
        buf = buf.slice(i + 1);
        if (f.length === 4 && f.every(Number.isFinite)) { sum += f[1] * f[1] + f[2] * f[2] + f[3] * f[3]; n++; }
      }
    });
    c.on("error", finish);
    setTimeout(finish, ms);
  });
}
let lastNight = null;                          // { rate, us } of the last night burst, for the status
async function nightFrameUs() {
  if (+process.env.PHONE_CAMERA_NIGHT_FRAME_US) return +process.env.PHONE_CAMERA_NIGHT_FRAME_US;
  const rate = await gyroRate();
  const us = rate == null ? NIGHT_FALLBACK_US :
    Math.round(Math.min(NIGHT_MAX_US, Math.max(NIGHT_MIN_US, (NIGHT_BLUR_PX / (Math.max(rate, 1e-4) * NIGHT_FOCAL_PX)) * 1e6)));
  lastNight = { rate: rate == null ? null : Math.round(rate * 10000) / 10000, us };
  console.error(`camera: night frames ${us} us (gyro ${rate == null ? "missing" : rate.toFixed(4) + " rad/s"})`);
  return us;
}
// The sensor's 2x crop (and 50 MP) modes remosaic on the chip, which needs the module's QSC table (quad sensitivity
// calibration, EEPROM 0x1e30, 3072 bytes, sensor registers 0xc800) written before streaming. Without it the 2x photos
// had blotches of wrong colour (owner, 2026-11-18: "the 2x camera has weird colors"; a flat raw frame in that mode varied
// from R/G 0.28 to 0.87 and B/G 0.6 to 1.98 between 512-pixel blocks; with the table written over i2c inside the
// sensor's power-on window the same frame was smooth). The kernel loads it once kernel/drafts/camera/qsc is in and
// says so in /sys/module/imx766/parameters/qsc_loaded; until then 2x is a raw digital crop (correct colour, 3 MP).
// PHONE_CAMERA_SENSOR_2X=1 forces the sensor crop, 0 turns it off.
function qscLoaded() {
  const env = process.env.PHONE_CAMERA_SENSOR_2X;
  if (env === "1" || env === "0") return env === "1";
  try { return /^[Y1]/.test(fs.readFileSync("/sys/module/imx766/parameters/qsc_loaded", "utf8")); } catch { return false; }
}
async function captureBurst(dir, night, seed, zoom, full = false) {
  const c = CAMERAS[cam], h = c.hdr;
  // 2x and beyond on the main camera: the sensor's own centre crop (1x1 pixels, a lossless 2x) instead of a digital
  // crop of the binned frame; good light only, the 1x1 readout is noisier than 2x2 binning (stock does the same)
  const twoX = !full && !night && +zoom >= 1.95 && qscLoaded() && (await sensorModes(c)).full && (await setSensorCrop(c, true));
  try {
    return await captureBurstMode(dir, night, seed, zoom, full, twoX);
  } finally {
    if (twoX && !(await setSensorCrop(c, false))) cropChecked = false;   // the next preview start resets it
  }
}

async function captureBurstMode(dir, night, seed, zoom, full50, twoX) {
  const c = CAMERAS[cam], h = c.hdr;
  let m = night ? { ...h, ...h.night } : h;
  // 50 MP: three frames at the preview's exposure (fixed, no settling), 8192x6144 raw
  if (full50) m = { ...m, frames: 3 };
  // digital zoom on raw bursts (2026-11-18): phone-hdrplus --crop merges only the kept centre, with the lens shading of
  // that part of the field (it used to be the software ISP's RGB burst, a different colour pipeline from 1x)
  const wantRaw = (process.env.PHONE_CAMERA_HDR_MODE || h.mode) === "raw" && lcRel >= 4.7 && fs.existsSync(tuningFile(c));
  if (wantRaw) {
    // 10-bit Bayer from the sensor (libcamera `cam`, a raw stream next to a small processed one so
    // the software ISP's auto exposure runs and the exposure controls work). Merged in linear
    // light by phone-hdrplus, which also does the demosaic, lens shading, white balance, colour
    // matrix by illuminant and tone mapping from the tuning file. Day: fixed exposure one stop
    // under the preview (highlights keep detail, the tone mapper lifts it back).
    const rs = full50 ? { ...h.raw, w: 8192, h: 6144 } : night ? h.night.raw : h.raw;
    // `calibrated` cameras (photo mode brightness against the preview's is known, `sens`) shoot at a
    // fixed exposure; the others start from the preview's exposure and let auto exposure settle,
    // aiming one stop lower (ExposureValue -1) in the day.
    const fixed = !night && !!seed && (!!h.calibrated || full50);
    let script = "";
    // Bracketed HDR (2026-10-30, setting hdrBracket or PHONE_CAMERA_BRACKET=1): after the short frames
    // the last requests ask for two stops more (time first, then gain). The sensor applies it two or
    // three frames later, so BR_TAIL extra frames are kept and phone-hdrplus --bracket tells short and
    // long frames apart by their brightness. Long frames fill the shadows, short ones keep the highlights.
    let bracket = !night && !full50 && !!seed && hdrplusBracket && (process.env.PHONE_CAMERA_BRACKET === "1" || loadSettings().hdrBracket);
    const BR_TAIL = 5;
    const settleN = fixed ? 3 : m.settle;
    let burstGain = seed?.gain;   // the gain the frames are taken at, for phone-hdrplus's noise model
    const frameUs = night && nightLong() ? await nightFrameUs() : 0;
    if (seed) {
      let { us, gain } = seedValues(seed, h.sens || 1, night || !fixed ? 0 : 1);
      if (night && nightLong()) {
        // the same total exposure, moved from gain into time: auto exposure starts where it would end up
        const tot = us * gain;
        us = Math.round(Math.min(frameUs, Math.max(us, tot)));
        gain = Math.max(1, tot / us);
        burstGain = Math.round(gain * 100) / 100;
      }
      script = path.join(dir, "ctl.yaml");
      let y = `frames:\n  - 0:\n      ${fixed ? "AeEnable: false\n      " : (night ? "" : "ExposureValue: -1\n      ")}ExposureTime: ${us}\n      AnalogueGain: ${gain.toFixed(3)}\n`;
      if (bracket) {
        // two stops over the short frames (fixed: us/gain; AE at -1 EV: about the preview's exposure)
        const tot = (fixed ? us * gain : seed.us * seed.gain / 2) * 4;
        const lus = Math.min(tot / Math.max(gain, 1), 30000), lg = tot / lus;
        // at the exposure limit (dark scene) there is nothing longer to take: night mode is the tool there
        if (lg > 16) bracket = false;
        else y += `  - ${settleN + m.frames}:\n      AeEnable: false\n      ExposureTime: ${Math.round(lus)}\n      AnalogueGain: ${Math.max(lg, 1).toFixed(3)}\n`;
      }
      await fsp.writeFile(script, y);
    }
    const nCap = settleN + m.frames + (bracket && script ? BR_TAIL : 0);
    const r = await runProc("cam", ["-c", c.id, `--capture=${nCap}`, "--metadata",
      ...(script ? [`--script=${script}`] : []),
      "-s", "role=viewfinder,width=640,height=480", "-s", `role=raw,width=${rs.w},height=${rs.h}`,
      `--file=${dir}/f-#.bin`], 30000,
      { env: frameUs ? { ...ispEnv("gpu"), LIBCAMERA_SIMPLE_MAX_FRAME_US: String(frameUs) } : ispEnv("gpu") });
    lastExit = Date.now();
    // Parse actual per-frame AnalogueGain and ExposureTime from cam --metadata (#138):
    // gives phone-hdrplus true burst gain/exposure for EXIF ISO, ExposureTime, noise model and lux tables.
    const metaGains = [...r.out.matchAll(/AnalogueGain\s*=\s*([0-9.]+)/g)].map((m) => +m[1]).filter((v) => v > 0);
    const metaExps = [...r.out.matchAll(/ExposureTime\s*=\s*(\d+)/g)].map((m) => +m[1]).filter((v) => v > 0);
    const keptGains = metaGains.slice(-(nCap - settleN));
    const keptExps = metaExps.slice(-(nCap - settleN));
    const metaGain = keptGains.length ? keptGains[Math.floor(keptGains.length / 2)] : null;
    const metaUs = keptExps.length ? keptExps[Math.floor(keptExps.length / 2)] : null;
    if (metaGain) burstGain = Math.round(metaGain * 100) / 100;
    const burstSeed = metaGain && metaUs ? { us: metaUs, gain: metaGain } : seed;
    const bins = (await fsp.readdir(dir)).filter((f) => /stream1/.test(f) && f.endsWith(".bin")).sort();
    const keep = bins.slice(-(nCap - settleN));
    if (keep.length >= Math.min(m.frames, 3)) {
      const size = (await fsp.stat(path.join(dir, keep[0]))).size;
      const stride = Math.floor(size / rs.h);
      return { ok: true, twoX, full: full50, files: keep.map((f) => path.join(dir, f)),
               args: ["--format", "raw10", "--size", `${rs.w}x${rs.h}`, "--stride", String(stride),
                      "--cfa", h.raw.cfa, "--black", String(h.raw.black), "--white", String(h.raw.white),
                      "--tuning", tuningFile(c),
                      // the sensor's 2x crop shows the centre half of the field: the lens shading of that part
                      ...(twoX ? ["--lsc-window", "0.25,0.25,0.5,0.5"] : rawCrop(rs, full50 ? 1 : zoom)),
                      // --bracket also when no long frames were asked for: cameras without a fixed exposure (main,
                      // ultrawide) are still settling at -1 EV during the burst (2026-10-30, main in a dark room: the
                      // first 6 of 11 kept frames 3.2 to 5.3x brighter), and phone-hdrplus scales such frames instead
                      // of letting the robust merge reject them
                      ...(hdrplusBracket ? ["--bracket"] : []),
                      // 50 MP: the local curve tone map (2.4 GB peak against 3.2 GB for the exposure fusion)
                      ...(full50 ? ["--ltm", "curve"] : []),
                      "--chroma", "1.5",   // 2026-10-29: colour noise of a flat wall 1.45 to 1.21 grey levels (front, gain 4), edges and luma noise unchanged
                      ...(wbNow() && hdrplusKelvin ? ["--wb", `${wbNow().r.toFixed(3)},1,${wbNow().b.toFixed(3)}`, "--kelvin", String(wbNow().k)] : []),
                      ...(hdrplusLux && burstSeed ? ["--lux", String(luxIndex(burstSeed)), "--gain", String(burstGain)] : []),
                      ...(metaUs ? ["--exposure-us", String(metaUs)] : []),
                      ...cctArg(),
                      ...(h.raw.fpn && fs.existsSync(h.raw.fpn.file) ?
                        ["--fpn", h.raw.fpn.file] : [])] };
    }
    // raw capture failed: say so and fall through to the ISP burst below
    console.error(`camera: raw burst failed (${(r.err.split("\n").filter((l) => /ERROR|fail/i.test(l) && !/rectangle/.test(l)).pop() || "no raw frames").slice(0, 200)}), using the ISP burst`);
    for (const f of await fsp.readdir(dir)) await fsp.rm(path.join(dir, f), { force: true });
    await settle();
  }
  // RGB frames from the software ISP; multifilesink keeps only the last `frames` files. With the
  // preview's exposure fixed (libcamera 4.6), three frames are enough for it to reach the sensor.
  // Night mode keeps auto exposure (brighter than the preview allows) from the preview's start.
  // Day bursts at a fixed exposure one stop under the preview, tone mapped back by phone-hdrplus
  // (--tone): highlights keep detail, the merge cleans the lifted shadows.
  // `calibrated`: the photo mode's brightness against the preview's is measured (`sens`), so the
  // exposure can be fixed; otherwise auto exposure runs on from the seed, aiming one stop lower.
  const tone = !!(seed && lc46() && !night);
  const fixed = tone && !!h.calibrated;
  const settleN = fixed ? 3 : m.settle;
  const cr = crop(m.w, m.h, twoX ? +zoom / 2 : zoom);   // in the sensor's 2x crop mode the frame is already 2x
  const lower = tone && !fixed ? ` exposure-value=${(ev - 1).toFixed(2)}` : "";
  const args = pipeArgs(`-q libcamerasrc camera-name=${c.id}${seedProps(seed, fixed, m.sens, tone ? 1 : 0).replace(/ exposure-value=\S+/, "")}${lower} ! video/x-raw,width=${m.w},height=${m.h} ! ` +
    `identity eos-after=${settleN + m.frames} ! ${cr.el}videoconvert ! video/x-raw,format=RGB ! ` +
    `multifilesink location=${dir}/f-%03d.rgb max-files=${m.frames}`);
  const r = await runProc(GST, args, 30000, { env: ispEnv(stillIsp()) });
  lastExit = Date.now();
  const files = (await fsp.readdir(dir)).filter((f) => f.endsWith(".rgb")).sort();
  if (!files.length) {
    const lines = r.err.split("\n").filter((l) => /ERROR/i.test(l) && !/rectangle/.test(l));
    return { ok: false, error: (lines.pop() || `exit ${r.code}`).slice(0, 300) };
  }
  // a short last file means the pipeline was cut off mid-frame
  const full = cr.w * cr.h * 3, ok = [];
  for (const f of files) if ((await fsp.stat(path.join(dir, f))).size >= full) ok.push(path.join(dir, f));
  return { ok: ok.length > 0, error: "short frames", files: ok,
           args: ["--format", "rgb", "--size", `${cr.w}x${cr.h}`, ...(night ? ["--ev", "0.8"] : []), ...(tone ? ["--tone"] : [])] };
}

// phone-hdrplus runs with a positive OOM score: it inherits the server's -800 otherwise, and at up to 2.4 GB it is
// the process to lose under memory pressure, not the server or the shell (#137 item 6). choom raises it unprivileged.
const CHOOM = fs.existsSync("/usr/bin/choom");
const runMerge = (args) => runProc(CHOOM ? "choom" : "nice", [...(CHOOM ? ["-n", "500", "--", "nice"] : []), "-n", "10", HDRPLUS, ...args], 120000);
const FAILED_KEEP = 2;
async function keepFailedBurst(name, dir, args) {
  const root = path.join(TMP, "failed"), to = path.join(root, name.replace(/\.jpg$/i, ""));
  try {
    await fsp.mkdir(root, { recursive: true });
    await fsp.cp(dir, to, { recursive: true });          // /dev/shm to disk: rename cannot cross filesystems
    await fsp.writeFile(path.join(to, "args.json"), JSON.stringify(args.map((a) => a.split(dir).join(to))));
    const old = (await fsp.readdir(root)).sort().reverse().slice(FAILED_KEEP);   // names are dates: newest first
    for (const o of old) await fsp.rm(path.join(root, o), { recursive: true, force: true });
    console.error(`camera: raw burst kept in ${to}`);
  } catch (e) { console.error(`camera: could not keep the raw burst: ${e.message}`); }
}

// Live QR codes (apps/camera/qr.js, #70): the last preview frame through one long-lived qr-helper.py (zbar), not a
// zbarimg per frame on a JPEG the page re-encoded and uploaded every 0.7 s (#137 item 11). The helper stops after
// QR_IDLE_MS without a request. Same answer as POST /api/shots/codes: {ok, codes: [{type, data}], ms} or {busy}.
const QR = { p: null, buf: "", wait: null, idle: null, dead: false };
const QR_IDLE_MS = 60000;
function qrStop() { clearTimeout(QR.idle); if (QR.p) { try { QR.p.stdin.end(); QR.p.kill(); } catch {} } QR.p = null; }
function qrStart() {
  if (QR.p || QR.dead || !fs.existsSync(QR_HELPER)) return QR.p;
  const p = spawn("nice", ["-n", "5", "python3", QR_HELPER], { env: ENV, stdio: ["pipe", "pipe", "pipe"] });
  QR.p = p; QR.buf = "";
  let err = "";
  p.stdout.on("data", (d) => {
    QR.buf += d;
    for (let i; (i = QR.buf.indexOf("\n")) >= 0;) {
      const line = QR.buf.slice(0, i); QR.buf = QR.buf.slice(i + 1);
      const w = QR.wait; QR.wait = null;
      if (w) { try { w(JSON.parse(line)); } catch { w({ error: "bad answer" }); } }
    }
  });
  p.stderr.on("data", (d) => { err = (err + d).slice(-500); });
  p.stdin.on("error", () => {});
  p.on("exit", (code) => {
    if (QR.p === p) QR.p = null;
    if (QR.wait) { QR.wait({ error: "helper exited" }); QR.wait = null; }
    if (code && /ModuleNotFoundError|ImportError/.test(err)) { QR.dead = true; console.error(`camera: qr helper: ${err.trim().split("\n").pop()}`); }
  });
  return p;
}
async function liveCodes() {
  if (QR.dead) return { ok: false, error: "the QR helper is not installed (zbar's python module)" };
  if (QR.wait) return { ok: true, busy: true, codes: [] };
  const jpg = proc && frames ? lastFrame : null;
  if (!jpg) return { ok: true, codes: [], ms: 0 };
  const p = qrStart();
  if (!p) return { ok: false, error: "the QR helper is not installed" };
  clearTimeout(QR.idle);
  QR.idle = setTimeout(qrStop, QR_IDLE_MS);
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const t = setTimeout(() => { QR.wait = null; resolve({ error: "timeout" }); qrStop(); }, 4000);
    QR.wait = (m) => { clearTimeout(t); resolve(m); };
    const head = Buffer.alloc(4); head.writeUInt32BE(jpg.length);
    p.stdin.write(Buffer.concat([head, jpg]));
  });
  if (r.error) return { ok: false, error: r.error };
  return { ok: true, codes: (r.codes || []).map((c) => ({ type: String(c.type), data: String(c.data).slice(0, 4000) })), ms: Date.now() - t0 };
}

// At server start: burst folders a restart left in /dev/shm (80 to 300 MB of RAM each). One with a job file is
// merged again (it was waiting or merging when the old server stopped); one without was a capture cut off mid-way.
async function resumeBursts() {
  let names = [];
  try { names = (await fsp.readdir(SHM)).filter((n) => n.startsWith("phone-camera-")); } catch { return; }
  for (const n of names) {
    const dir = path.join(SHM, n);
    let job = null;
    try { job = JSON.parse(await fsp.readFile(path.join(dir, JOB_FILE), "utf8")); } catch {}
    if (!job?.name || !Array.isArray(job.args) || !job.args.includes("-o") || fs.existsSync(path.join(PICS, job.name))) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      console.error(`camera: removed a stale burst folder ${n}`);
      continue;
    }
    let jpg = Buffer.alloc(0);
    try { jpg = await fsp.readFile(path.join(dir, "preview.jpg")); } catch {}
    pending.set(job.name, { jpg, night: !!job.night });
    console.error(`camera: merging ${job.name} again (the server stopped during it)`);
    runBurstJob(dir, job);
  }
}
setTimeout(() => { resumeBursts().catch((e) => console.error(`camera: resume: ${e.message}`)); }, 3000);   // after the HDRPLUS probe

// At server start: recordings the old server never renamed (~/Videos/.VID_*.part). camera-pipe.py ends with EOS when
// the server stops, so mp4mux finishes the file, but the rename was the old server's job: a file with its index
// (a top-level moov box) becomes the video; one without (a crash, a SIGKILL) cannot be played and is removed (#137 item 1).
function mp4Complete(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size, h = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= size;) {
      if (fs.readSync(fd, h, 0, 16, pos) < 8) return false;
      let len = h.readUInt32BE(0);
      const type = h.toString("latin1", 4, 8);
      if (len === 1) len = Number(h.readBigUInt64BE(8));
      if (type === "moov") return true;
      if (len < 8) return false;            // 0 (to the end of the file) or broken
      pos += len;
    }
    return false;
  } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
function sweepRecordings() {
  let names = [];
  try { names = fs.readdirSync(VIDS).filter((n) => /^\.VID_.*\.mp4\.part$/.test(n)); } catch { return; }
  for (const n of names) {
    const part = path.join(VIDS, n), file = path.join(VIDS, n.slice(1, -5));
    if (rec && rec.part === part) continue;
    let size = 0;
    try { size = fs.statSync(part).size; } catch {}
    if (size > 4096 && mp4Complete(part) && !fs.existsSync(file)) {
      try { fs.renameSync(part, file); console.error(`camera: recovered the recording ${path.basename(file)}`); continue; } catch {}
    }
    try { fs.rmSync(part, { force: true }); console.error(`camera: removed an unfinished recording ${n}`); } catch {}
  }
}
setTimeout(sweepRecordings, 3000);

// Merge in the background; the photo appears under `name` when done.
function processBurst(name, dir, burst, night, t0, post = null) {
  const gps = location.geotagFix();
  const out = path.join(TMP, name + ".part");
  // Ultra HDR (2026-10-30): a gain map after the SDR photo for HDR screens. Raw bursts only, and only when finishJpeg
  // leaves the file alone (jpegtran would keep the stale MPF index and drop the gain map after the first image).
  const uhdr = hdrplusUhdr && burst.args.includes("raw10") &&
    !(post && (post.mirror || post.aspect || post.rotate || (post.zoom && post.zoom > 1.05))) &&
    process.env.PHONE_CAMERA_ULTRAHDR !== "0";
  const args = [...burst.args, ...(uhdr ? ["--ultrahdr"] : []), "--rotate", String(rotDeg(CAMERAS[cam].rotate)), "--quality", "92",
                ...(night ? ["--night"] : []), "-o", out, ...burst.files];
  // the job file: a server restart mid-merge (a push, a crash) kills phone-hdrplus with the service's control group;
  // the next server start finds this and merges again (resumeBursts), so the photo is not lost (#137 item 2)
  const job = { name, args, night, t0, post, gps };
  try {
    const jpg = pending.get(name)?.jpg;
    if (jpg?.length) fs.writeFileSync(path.join(dir, "preview.jpg"), jpg);
    fs.writeFileSync(path.join(dir, JOB_FILE), JSON.stringify(job));
  } catch (e) { console.error(`camera: no job file for ${name}: ${e.message}`); }
  runBurstJob(dir, job);
}
const JOB_FILE = "job.json";
function runBurstJob(dir, { name, args, t0, post, gps }) {
  const out = args[args.indexOf("-o") + 1];
  processChain = processChain.catch(() => {}).then(async () => {
    let r = await runMerge(args);
    if (r.code !== 0) {
      // once more on fewer cores (less memory at once: a 50 MP merge peaks near 2.4 GB) before giving up (#137 item 6)
      console.error(`camera: phone-hdrplus failed (${r.code}): ${r.err.slice(-300)}; again on 2 threads`);
      r = await runMerge(["--threads", "2", ...args]);
    }
    try {
      if (r.code === 0) {
        await finishJpeg(out, post);
        if (gps) await geotagFile(out, gps);
        await fsp.rename(out, path.join(PICS, name));
        try { lastHdr = { name, ...JSON.parse(r.out.trim().split("\n").pop()), wallMs: Date.now() - t0 }; } catch { lastHdr = { name }; }
      } else {
        // the merge failed twice: keep the preview frame rather than lose the shot, and the raw burst on disk so
        // the photo can still be made (the last FAILED_KEEP bursts, in ~/Pictures/.camera-tmp/failed)
        console.error(`camera: phone-hdrplus failed again (${r.code}): ${r.err.slice(-300)}`);
        const jpg = pending.get(name)?.jpg;
        if (jpg?.length) await fsp.writeFile(path.join(PICS, name), jpg);
        lastHdr = { name, error: r.err.slice(-200) };
        await keepFailedBurst(name, dir, args);
      }
    } catch (e) { console.error(`camera: ${e.message}`); }
    pending.delete(name);
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rm(out, { force: true });
  });
}

const ZSL_BR_TAIL = 6;   // frames after the tap in a ZSL bracket: 2 to 3 for the new exposure to land, then short ones
// The burst from the running preview (zero shutter lag): the ring armed on touch down plus the next
// frames, written by camera-pipe.py to dir. Returns the burst like captureBurst, or null when the
// preview cannot (no raw stream, night, zoom), and the caller falls back to a new pipeline.
async function captureZsl(dir, night, zoom, seed = null) {
  const p = proc, c = CAMERAS[cam], h = c.hdr;
  if (p?.hwz && !p.rec && !night && !(+zoom > 1.05) && frames) {
    // hardware ring: the newest frames are already in camera memory
    const l = await ringGrab(h.frames, dir);
    const bins = (await fsp.readdir(dir)).filter((f) => f.endsWith(".bin")).sort();
    if (!l || !l.startsWith("grabbed") || bins.length < Math.min(h.frames, 3)) {
      console.error(`camera: hardware zero shutter lag grab failed (${l || "no answer"}, ${bins.length} frames)`);
      for (const f of bins) await fsp.rm(path.join(dir, f), { force: true });
      return null;
    }
    const size = (await fsp.stat(path.join(dir, bins[0]))).size;
    return { ok: true, zsl: true, hwz: true, files: bins.map((f) => path.join(dir, f)),
             args: [...(hdrplusBracket ? ["--bracket"] : []), "--format", "raw10", "--size", `${h.raw.w}x${h.raw.h}`,
                    "--stride", String(Math.floor(size / h.raw.h)), "--cfa", h.raw.cfa, "--black", String(h.raw.black),
                    "--white", String(h.raw.white), "--tuning", tuningFile(c), "--chroma", "1.5"] };
  }
  if (!p?.zsl || p.rec || night || +zoom > 1.05 || !frames) return null;
  // ZSL bracket (2026-10-30): the ring holds frames at the preview's exposure; right after the tap the sensor is
  // asked for two stops less, so the frames after the transition keep the highlights. phone-hdrplus --bracket takes
  // the short ones as the reference and the ring frames as long frames for the shadows. The preview dips for about
  // 0.2 s; auto exposure is back on as soon as the burst is written.
  const zbr = !!seed && hdrplusBracket && seed.us >= 400 && !aeLocked;   // a locked exposure stays as the owner set it
  const n = h.zsl.frames + (zbr ? ZSL_BR_TAIL : 0);
  if (zbr) command({ set: { "ae-enable": false, "exposure-time": Math.round(seed.us / 4), "analogue-gain": seed.gain } });
  const ok = await new Promise((resolve) => {
    const t = setTimeout(() => { p.zslWait = null; resolve(false); }, 4000);
    p.zslWait = (v) => { clearTimeout(t); resolve(v); };
    if (!command({ zsl: { dir, n } })) { clearTimeout(t); p.zslWait = null; resolve(false); }
  });
  if (zbr) command({ set: { "ae-enable": true } });
  const bins = (await fsp.readdir(dir)).filter((f) => f.endsWith(".bin")).sort();
  if (!ok || bins.length < Math.min(n, 3)) {
    console.error(`camera: zero shutter lag burst failed (${bins.length} frames)`);
    for (const f of bins) await fsp.rm(path.join(dir, f), { force: true });
    return null;
  }
  const size = (await fsp.stat(path.join(dir, bins[0]))).size;
  return { ok: true, zsl: true, files: bins.map((f) => path.join(dir, f)),
           args: [...(hdrplusBracket ? ["--bracket"] : []), "--format", "raw10", "--size", `${h.raw.w}x${h.raw.h}`, "--stride", String(Math.floor(size / h.raw.h)),
                  "--cfa", h.raw.cfa, "--black", String(h.raw.black), "--white", String(h.raw.white), "--tuning", tuningFile(c), "--chroma", "1.5"] };
}

async function captureHdr(night, zoom, post = null, full = false) {
  if (pending.size >= MAX_PENDING) return { ok: false, error: "busy" };
  if (full && memAvailableMB() < FULL_MIN_MB) {
    console.error(`camera: 50 MP needs ${FULL_MIN_MB} MB free, ${Math.round(memAvailableMB())} MB available: taking 12 MP`);
    full = false;
  }
  if ((proc?.zsl || proc?.hwz) && !night && !full && !(+zoom > 1.05)) {
    // zero shutter lag: the preview keeps running
    const t0 = Date.now(), preview = lastFrame;
    const seed = await readExposure();
    await fsp.mkdir(TMP, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(SHM, "phone-camera-"));
    const b = await captureZsl(dir, night, zoom, seed);
    if (b) {
      const h = CAMERAS[cam].hdr;
      if (seed) {
        b.args.push(...(hdrplusLux ? ["--lux", String(luxIndex(seed))] : []), "--gain", String(seed.gain), "--exposure-us", String(seed.us));
      }
      b.args.push(...cctArg());
      if (h.raw.fpn && fs.existsSync(h.raw.fpn.file)) b.args.push("--fpn", h.raw.fpn.file);
      const name = photoName();
      pending.set(name, { jpg: preview || Buffer.alloc(0), night });
      if (preview) saveThumb(name, preview);
      processBurst(name, dir, b, night, t0, post);
      return { ok: true, name, ms: Date.now() - t0, pending: true, frames: b.files.length, night, seed, zsl: b.hwz ? "hw" : true };
    }
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  capturing = true;
  const t0 = Date.now();
  const preview = lastFrame;
  let dir = null;
  try {
    const seed = await readExposure();
    await stopPreview();
    await settle();
    await fsp.mkdir(TMP, { recursive: true });
    dir = await fsp.mkdtemp(path.join(SHM, "phone-camera-"));
    const b = await captureBurst(dir, night, seed, zoom, full);
    if (!b.ok) { await fsp.rm(dir, { recursive: true, force: true }); return { ok: false, error: b.error }; }
    // the sensor did the first 2x: the rest of the zoom is a crop of the finished photo
    if (b.twoX && +zoom / 2 > 1.02) post = { ...(post || {}), zoom: +zoom / 2 };
    const name = photoName();
    pending.set(name, { jpg: preview || Buffer.alloc(0), night });
    if (preview) saveThumb(name, preview);
    processBurst(name, dir, b, night, t0, post);
    return { ok: true, name, ms: Date.now() - t0, pending: true, frames: b.files.length, night, seed,
             ...(b.twoX ? { sensorZoom: 2 } : {}), ...(b.full ? { mp: 50 } : {}) };
  } catch (e) {
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: e.message };
  } finally {
    capturing = false;
    if (clients.size) startPreview();
  }
}

async function capture({ night = false, single = false, zoom = 1, aspect = "", mirror = false, rotate = 0, mp = 12 } = {}) {
  if (capturing || rec) return { ok: false, error: "busy" };
  const post = postOpts({ aspect, mirror, rotate });
  // 50 MP (the page's "50 MP" choice): main camera, no night mode, no zoom, when the sensor offers the full mode
  const full = +mp === 50 && !night && !(+zoom > 1.05) && qscLoaded() && (await sensorModes(CAMERAS[cam])).full;
  if (!single && CAMERAS[cam].hdr && fs.existsSync(HDRPLUS)) {
    const r = await captureHdr(!!night, zoom, post, full);
    if (r.ok || r.error === "busy") return r;
    console.error(`camera: burst failed (${r.error}), taking a single frame`);
  }
  capturing = true;
  const t0 = Date.now();
  const preview = lastFrame;
  try {
    const seed = await readExposure();
    await stopPreview();
    await settle();
    await fsp.mkdir(TMP, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(TMP, "s-"));
    const r = await runStill(dir, seed, zoom);
    const shots = (await fsp.readdir(dir)).filter((f) => f.endsWith(".jpg")).sort();
    if (!shots.length) { await fsp.rm(dir, { recursive: true, force: true }); return { ok: false, error: r.error || "no frame" }; }
    const name = photoName();
    const gps = location.geotagFix();
    await finishJpeg(path.join(dir, shots[shots.length - 1]), post);
    if (gps) await geotagFile(path.join(dir, shots[shots.length - 1]), gps);
    await fsp.rename(path.join(dir, shots[shots.length - 1]), path.join(PICS, name));
    await fsp.rm(dir, { recursive: true, force: true });
    if (preview) saveThumb(name, preview);
    return { ok: true, name, ms: Date.now() - t0, seed };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    capturing = false;
    if (clients.size) startPreview();
  }
}

// --- Recording ---------------------------------------------------------------------------------
async function startRecording(size, fps, rotate) {
  if (rec || capturing) return { ok: false, error: "busy" };
  if (!fs.existsSync(PIPE)) return { ok: false, error: "no pipeline host" };
  await fsp.mkdir(VIDS, { recursive: true });
  const name = mediaName("VID", ".mp4");
  rec = { name, file: path.join(VIDS, name), part: path.join(VIDS, `.${name}.part`), audio: true, t0: 0, done: false, size: size === "4k" ? "4k" : "hd", fps: +fps === 24 ? 24 : 30,
          turn: [90, 180, 270].includes(+rotate) ? +rotate : 0 };   // phone held sideways: added to the orientation tag
  if (clients.size) clearTimeout(graceTimer); else armGrace();      // the grace window counts from the record tap
  await stopPreview();
  startPreview();
  return { ok: true, name };
}
function endRecording(r, ok) {
  if (r.done) return;
  r.done = true;
  if (rec === r) rec = null;
  r.ms = r.t0 ? Date.now() - r.t0 : 0;
  try {
    if (ok && fs.statSync(r.part).size > 1024) fs.renameSync(r.part, r.file);
    else fs.rmSync(r.part, { force: true });
  } catch { try { fs.rmSync(r.part, { force: true }); } catch {} }
}
async function stopRecording() {
  const r = rec;
  if (!r) return { ok: false, error: "not recording" };
  r.stopping = true;
  const p = proc;
  if (p?.rec === r) {
    command({ eos: true });                         // EOS: mp4mux writes the index, then it exits
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { p.kill("SIGINT"); } catch {} }, 6000);
      p.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }
  endRecording(r, false);                           // no-op when the exit handler kept the file
  return { ok: fs.existsSync(r.file), name: r.name, ms: r.ms };
}

// --- Thumbnails and the gallery ----------------------------------------------------------------
// The preview frame at the shutter is the thumbnail (free); older photos get one from
// vipsthumbnail on first request.
function saveThumb(name, jpg) {
  fsp.mkdir(THUMBS, { recursive: true }).then(() => fsp.writeFile(path.join(THUMBS, thumbName(name)), jpg)).catch(() => {});
}
export async function serveThumb(res, name) {
  if (!okName(name)) { res.writeHead(404); return res.end(); }
  const t = path.join(THUMBS, thumbName(name));
  // a screenshot edited in place (Screenshots app, Done > Save) needs a new thumbnail
  if (SHOT_RE.test(name)) try { if (fs.statSync(t).mtimeMs < fs.statSync(mediaPath(name)).mtimeMs) fs.rmSync(t); } catch {}
  if (!fs.existsSync(t) && !name.endsWith(".mp4") && !pending.has(name) && fs.existsSync(mediaPath(name))) {
    await fsp.mkdir(THUMBS, { recursive: true });
    await runProc("nice", ["-n", "10", "vipsthumbnail", mediaPath(name), "--size", "360x360", "-o", `${t}[Q=80]`], 15000);
  }
  fs.readFile(t, (err, data) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400", "Content-Length": data.length });
    res.end(data);
  });
}

// The sorted names, cached by the three folders' mtimes and the pending set: every status poll (up to twice a second
// from the page) listed and sorted Pictures, Videos and Screenshots (#137 item 10). A file added, removed or renamed
// changes its folder's mtime.
const MEDIA = { key: "", names: [] };
function mediaNames() {
  const mt = (d) => { try { return fs.statSync(d).mtimeMs; } catch { return 0; } };
  const key = [mt(PICS), mt(VIDS), mt(path.join(PICS, "Screenshots")), ...pending.keys()].join("|");
  if (key !== MEDIA.key) { MEDIA.names = scanMedia(); MEDIA.key = key; }
  return MEDIA.names;
}
function listMedia(limit = 200) {
  return mediaNames().slice(0, limit).map((n) => ({ name: n, video: n.startsWith("VID_"), pending: pending.has(n), path: mediaPath(n), shot: n.startsWith("Screenshots/") }));
}
function scanMedia() {
  const out = [];
  for (const dir of [PICS, VIDS]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const n of names) if (NAME_RE.test(n)) out.push(n);
  }
  let shots = [];
  try { shots = fs.readdirSync(path.join(PICS, "Screenshots")); } catch {}
  for (const n of shots) if (SHOT_RE.test("Screenshots/" + n)) out.push("Screenshots/" + n);
  for (const n of pending.keys()) if (!out.includes(n)) out.push(n);
  // newest first: the names are dates (IMG_ and VID_ sort by the part after the prefix)
  const k = new Map(out.map((n) => [n, sortKey(n)]));
  out.sort((a, b) => (k.get(b) > k.get(a) ? 1 : k.get(b) < k.get(a) ? -1 : 0));
  return out;
}
// Bursts still being merged (shell/photos.mjs lists them with their preview frame).
export const pendingNames = () => [...pending.keys()];
const lastPhoto = () => listMedia(1)[0]?.name || null;

// Photos whole; videos with Range support (WebKit's <video> asks for byte ranges).
export function serveMedia(req, res, name) {
  if (!okName(name)) { res.writeHead(404); return res.end(); }
  const pend = pending.get(name);
  if (pend) {   // still merging: the preview frame stands in (not cached)
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": pend.jpg.length });
    return res.end(pend.jpg);
  }
  const file = mediaPath(name);
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end(); }
  const type = name.endsWith(".mp4") ? "video/mp4" : /\.png$/i.test(name) ? "image/png" : /\.webp$/i.test(name) ? "image/webp" : "image/jpeg";
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${st.size}`,
                         "Content-Length": end - start + 1, "Cache-Control": "private, max-age=86400" });
    return sendFile(res, file, { start, end });   // pipeline: a dropped connection closes the file (#132, #137)
  }
  res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400", "Content-Length": st.size });
  sendFile(res, file);
}

const json = (res, v, code = 200) => {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(v));
};
const readBody = (req) => new Promise((resolve) => {
  let s = "";
  req.on("data", (d) => { s += d; if (s.length > 4096) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
});

// The camera in use, or the default when it is gone (the macro without its DT node).
function current() {
  const av = available();
  if (!av.includes(cam)) cam = av.includes(lastBack) ? lastBack : av[0] || DEFAULT_CAM;
  return cam;
}


// --- Tilt (rotating controls, the level) ------------------------------------------------------------
// The page stays portrait, so it asks for the phone's tilt: raw accelerometer samples from libssc's
// ssccli (m/s2, the SSC's Android axes, which are the device axes: x right, y up the screen, z out of it, upright reads y = +9.8), 10 Hz, claimed only while the
// page polls GET /api/camera/tilt and for 4 s after. iio-sensor-proxy only has the four orientations.
let tiltProc = null, tiltStop = null, tiltLast = null, tiltAt = 0;
function tiltStart() {
  clearTimeout(tiltStop);
  tiltStop = setTimeout(() => { try { tiltProc?.kill("SIGTERM"); } catch {} tiltProc = null; tiltLast = null; }, 4000);
  if (tiltProc) return;
  let p;
  try { p = spawn("ssccli", ["--sensor", "accelerometer", "--rate", "10", "--timeout", "3600"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return; }
  tiltProc = p;
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) {
      const m = /X=(-?[\d.]+) Y=(-?[\d.]+) Z=(-?[\d.]+)/.exec(l);
      // ssccli prints the SSC's Android axes, already the device axes this API promises (upright y = +9.8, measured
      // 2026-11-07 with the phone upright on its stand: X -0.05 Y +9.27 Z +3.49). The udev ACCEL_MOUNT_MATRIX
      // (x and y flipped) is only for iio-sensor-proxy, whose convention is upright = -Y; applying it here made an
      // upright phone read as upside down, so the page turned every control 180 degrees and photos were saved
      // upside down (owner report "text wrong way", board #92).
      if (m) { tiltLast = { x: +m[1], y: +m[2], z: +m[3] }; tiltAt = Date.now(); }
    }
  });
  p.on("error", () => { if (tiltProc === p) tiltProc = null; });
  p.on("exit", () => { if (tiltProc === p) { tiltProc = null; tiltLast = null; } });
}
function tilt() {
  tiltStart();
  const t = tiltLast && Date.now() - tiltAt < 2000 ? tiltLast : null;
  if (!t) return { ok: !!tiltProc, x: 0, y: 0, z: 0, valid: false };
  return { ok: true, valid: true, x: t.x, y: t.y, z: t.z };
}

// --- Exposure lock (long press on the preview) ----------------------------------------------------
async function setAeLock(on) {
  AF.locked = !!on;                                  // the lens stays where it is (afWatch)
  if (!proc || proc.rec || !lc46()) { aeLocked = false; return { ok: !!on === AF.locked, locked: AF.locked, ae: false }; }
  if (on) {
    const s = await readExposure();
    if (s) {
      command({ set: { "ae-enable": false, "exposure-time": s.us, "analogue-gain": s.gain } });
      aeLocked = true;
    }
  } else {
    command({ set: { "ae-enable": true } });
    aeLocked = false;
  }
  return { ok: true, locked: AF.locked, ae: aeLocked };
}

// --- A still while recording --------------------------------------------------------------------
// The preview frame of the recording pipeline (540x720), saved as a photo: iOS does the same at a lower size.
async function grabFrame(b) {
  if (!lastFrame || !proc) return { ok: false, error: "no frame" };
  const name = photoName(), jpg = lastFrame, file = path.join(PICS, name);
  await fsp.writeFile(file + ".part", jpg);
  await finishJpeg(file + ".part", postOpts(b));
  const gps = location.geotagFix();
  if (gps) await geotagFile(file + ".part", gps);
  await fsp.rename(file + ".part", file);
  saveThumb(name, jpg);
  return { ok: true, name };
}

// --- Settings sheet -----------------------------------------------------------------------------
const SETTINGS_FILE = path.join(HOME, ".local/share/phone/camera-settings.json");
const SETTING_DEFS = {
  grid: (v) => typeof v === "boolean" ? v : undefined,
  level: (v) => typeof v === "boolean" ? v : undefined,
  aspect: (v) => ASPECTS[v] ? v : undefined,
  timer: (v) => [0, 3, 10].includes(v) ? v : undefined,
  flash: (v) => ["off", "auto", "on"].includes(v) ? v : undefined,
  mirror: (v) => typeof v === "boolean" ? v : undefined,
  sound: (v) => typeof v === "boolean" ? v : undefined,
  haptic: (v) => typeof v === "boolean" ? v : undefined,
  res4k: (v) => typeof v === "boolean" ? v : undefined,
  videoFps: (v) => [24, 30].includes(v) ? v : undefined,
  hdrBracket: (v) => typeof v === "boolean" ? v : undefined,
  mp50: (v) => typeof v === "boolean" ? v : undefined,
};
const SETTING_DEFAULTS = { grid: false, level: true, aspect: "4:3", timer: 0, flash: "off", mirror: false, sound: true, haptic: true, res4k: false, videoFps: 30, hdrBracket: false, mp50: false };
let settingsCache = null;
function loadSettings() {
  if (settingsCache) return settingsCache;
  let v = {};
  try { v = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch {}
  settingsCache = { ...SETTING_DEFAULTS };
  for (const k of Object.keys(SETTING_DEFS)) { const x = SETTING_DEFS[k](v[k]); if (x !== undefined) settingsCache[k] = x; }
  return settingsCache;
}
function saveSettings(b) {
  const cur = loadSettings();
  for (const k of Object.keys(SETTING_DEFS)) { const x = SETTING_DEFS[k](b?.[k]); if (x !== undefined) cur[k] = x; }
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const tmp = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cur));
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) { console.error(`camera: settings not saved: ${e.message}`); }
  return cur;
}
export const cameraSettings = () => ({ ...loadSettings(), geotag: location.geotagOn() });

export function status() {
  current();
  return {
    running: !!proc, capturing, clients: clients.size, error,
    fps: proc && frames ? Math.round((frames * 10000) / Math.max(1, Date.now() - startedAt)) / 10 : 0,
    frames, isp: proc?.isp || previewIsp, last: lastPhoto(), camera: cam, mirror: CAMERAS[cam].mirror,
    cameras: available().map((k) => ({ id: k, label: CAMERAS[k].label, facing: CAMERAS[k].facing, zoom: CAMERAS[k].zoom, mm: CAMERAS[k].mm })),
    // both 1x1 modes remosaic on the chip: offered only with the QSC table loaded (qscLoaded, 2026-11-18)
    modes: SENSOR_MODES[CAMERAS[cam].entity] ? { mp50: SENSOR_MODES[CAMERAS[cam].entity].full && qscLoaded(), crop2x: SENSOR_MODES[CAMERAS[cam].entity].crop2x !== false && SENSOR_MODES[CAMERAS[cam].entity].full && qscLoaded() } : null,
    hdr: fs.existsSync(HDRPLUS) && !!CAMERAS[cam].hdr, processing: [...pending.keys()], lastHdr, lastNight,
    lowLight: !!(proc && frames && CAMERAS[cam]?.hdr?.night && hwCct && Date.now() - hwCct.ts < 8000 && hwCct.lux >= 0 && hwCct.lux < 8),
    hwz: proc?.hwz ? { ready: RING.ready } : null, view: !!proc?.view, viewRotate: rotDeg(CAMERAS[cam].rotate),
    viewShading: proc?.view && proc.isp === "ife" && fs.existsSync(tuningFile(CAMERAS[cam])) ? tuningFile(CAMERAS[cam]) : null,
    startMs: firstFrameMs, wb: wbStatus(), awbCtl, aeLocked, afLocked: !!AF.locked, ev, controls: lc46(), stillIsp: stillIsp(), video: fs.existsSync(PIPE), video4k: !!CAMERAS[cam]?.video4k && hwEncoder(),
    af: afAvailable() ? { pos: AF.pos, busy: AF.busy, lastMs: AF.lastMs, sweeps: AF.sweeps, mode: AF.mode, held: AF.fd !== null, x: AF.x, y: AF.y,
          pdaf: proc?.pd ? { ready: PD.ready, last: AF.pd || null } : null } : null,
    recording: rec && !rec.done ? { name: rec.name, ms: rec.t0 ? Date.now() - rec.t0 : 0, audio: rec.audio } : null,
  };
}

// Change camera: close the streams, stop the pipeline, remember the choice. The page reconnects
// (the next start waits SETTLE_MS after the old pipeline exited).
async function switchCamera(to) {
  to = ALIAS[to] || to;
  if (!CAMERAS[to] || !available().includes(to)) return { ok: false, error: "unknown camera" };
  // a burst still being taken (about 2 s): wait for it instead of refusing the switch
  for (let i = 0; capturing && !rec && i < 40; i++) await new Promise((r) => setTimeout(r, 250));
  if (capturing || rec) return { ok: false, error: "busy" };
  for (const r of clients) r.end();
  clients.clear();
  await stopPreview();
  lensClose();
  AF.sweeps = 0; AF.first = false;
  cam = to; lastFrame = null; error = null; ev = 0; frames = 0;
  if (wb.mode === "custom") wb = { mode: "auto", r: 1, b: 1 };   // a grey spot belongs to one lens
  if (CAMERAS[cam].facing === "back") lastBack = cam;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ camera: cam, back: lastBack }));
  } catch {}
  return { ok: true, camera: cam, mirror: CAMERAS[cam].mirror };
}

// Routes under /api/camera. Returns true when it answered.
// The locked camera session ended (shell/lockcam.mjs onEnd, review #68): close every preview, stop a recording, power
// the camera down, as POST /api/camera/stop does without an id.
export async function stopAll() {
  for (const r of clients) r.end();
  clients.clear();
  if (rec) await stopRecording();
  await stopPreview();
  lensClose();
  qrStop();
}
export async function serve(req, res, url) {
  const p = url.pathname;
  if (p === "/api/camera/stream") { stream(req, res); return true; }
  if (p === "/api/camera/prestart" && req.method === "POST") { prestart(); json(res, { ok: true }); return true; }
  if (p === "/api/camera/status") { json(res, status()); return true; }
  if (p === "/api/camera/photo") { serveMedia(req, res, url.searchParams.get("name")); return true; }
  if (p === "/api/camera/thumb") { await serveThumb(res, url.searchParams.get("name")); return true; }
  if (p === "/api/camera/photos") { json(res, { items: listMedia(+url.searchParams.get("limit") || 200) }); return true; }
  if (p === "/api/camera/capture" && req.method === "POST") { json(res, await capture(await readBody(req))); return true; }
  if (p === "/api/camera/arm" && req.method === "POST") {   // touch down on the shutter: keep raw frames
    json(res, { ok: !!proc?.zsl && command({ zsl: { arm: 1.5 } }) });
    return true;
  }
  if (p === "/api/camera/ev" && req.method === "POST") {
    // exposure compensation, -2 to +2 stops; reaches the running camera through camera-pipe.py
    const b = await readBody(req);
    ev = Math.max(-2, Math.min(2, Number(b.ev) || 0));
    const live = lc46() && command({ set: { "exposure-value": ev } });
    json(res, { ok: true, ev, live });
    return true;
  }
  if (p === "/api/camera/wb" && req.method === "POST") { json(res, setWb(await readBody(req))); return true; }
  if (p === "/api/camera/tilt") { json(res, tilt()); return true; }
  if (p === "/api/camera/settings") {
    if (req.method === "POST") saveSettings(await readBody(req));
    json(res, cameraSettings());
    return true;
  }
  if (p === "/api/camera/lock" && req.method === "POST") {
    const b = await readBody(req);
    json(res, await setAeLock(!!b.on));
    return true;
  }
  if (p === "/api/camera/grab" && req.method === "POST") {
    json(res, await grabFrame(await readBody(req)).catch((e) => ({ ok: false, error: e.message })));
    return true;
  }
  if (p === "/api/camera/focus" && req.method === "POST") {
    // tap to focus: x, y 0..1 in the portrait preview; sweeps at that spot
    const b = await readBody(req);
    if (!afAvailable() || !proc || proc.rec) { json(res, { ok: false, error: "no autofocus" }); return true; }
    AF.x = Math.min(Math.max(Number(b.x) || 0.5, 0), 1); AF.y = Math.min(Math.max(Number(b.y) || 0.5, 0), 1);
    AF.tapped = true; AF.changing = false;
    // a tap during a running sweep (the first focus, a scene change, an earlier tap) was dropped while the page drew
    // the square at the new spot: let that run finish, then sweep at the new spot (#137 item 9)
    if (AF.busy) await AF.running;
    if (!proc || proc.rec) { json(res, { ok: false, error: "no autofocus" }); return true; }
    await sweep();
    json(res, { ok: true, pos: AF.pos, ms: AF.lastMs, mode: AF.mode, pd: AF.pd || null });
    return true;
  }
  if (p === "/api/camera/record" && req.method === "POST") {
    const { action, size, fps, rotate } = await readBody(req);
    json(res, action === "stop" ? await stopRecording() : await startRecording(size, fps, rotate));
    return true;
  }
  if (p === "/api/camera/codes" && req.method === "POST") { req.resume(); json(res, await liveCodes()); return true; }
  if (p === "/api/camera/stop" && req.method === "POST") {
    // The beacon of a page that is leaving can arrive after the next Camera page has connected (closed and
    // reopened within about 1.5 s, the old frame is only blanked then): it must not take the new stream down.
    const { id } = await readBody(req).catch(() => ({}));
    if (id) {
      for (const r of [...clients]) if (r.camId === String(id)) { r.end(); clients.delete(r); }
      if (clients.size) { json(res, { ok: true, kept: true }); return true; }
    } else {
      for (const r of clients) r.end();
      clients.clear();
    }
    if (rec) await stopRecording();
    await stopPreview();
    sessionEnd();
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/camera/switch" && req.method === "POST") {
    const { camera } = await readBody(req);   // no camera: flip between the front and the last back lens
    json(res, await switchCamera(camera || (CAMERAS[cam].facing === "front" ? lastBack : "front")));
    return true;
  }
  if (p === "/api/camera/delete" && req.method === "POST") {   // to Photos' Recently Deleted (30 days), not gone
    const { name } = await readBody(req);
    if (!okName(name) || pending.has(name) || !fs.existsSync(mediaPath(name))) { json(res, { ok: false, error: "no such photo" }, 404); return true; }
    const photos = await import("./photos.mjs");   // loaded here: photos.mjs imports this module
    const moved = await photos.trashIds([photos.cameraId(name)]);
    if (moved) fs.rm(path.join(THUMBS, thumbName(name)), { force: true }, () => {});
    json(res, moved ? { ok: true } : { ok: false, error: "could not move it to Recently Deleted" });
    return true;
  }
  if (p === "/api/camera/view" && req.method === "POST") {   // {on}: the zero-copy viewfinder on or off (#1059)
    const { on } = await readBody(req);
    viewOff = !on;
    if (proc && !proc.rec && !!proc.view !== viewWanted(proc.isp)) { proc.restart = true; stopPreview(); }
    json(res, { ok: true, view: !viewOff });
    return true;
  }
  if (p === "/api/camera/open" && req.method === "POST") {   // the photo in Loupe, a video in the default player
    const { name } = await readBody(req);
    if (!okName(name) || !fs.existsSync(mediaPath(name))) { json(res, { ok: false, error: "no such photo" }, 404); return true; }
    const cmd = name.endsWith(".mp4") ? `xdg-open ${mediaPath(name)}` : `loupe ${mediaPath(name)}`;
    const c = spawn(path.join(PHONE_DIR, "bin/hypr"), ["exec", cmd], { env: ENV, detached: true, stdio: "ignore" });
    c.unref();
    json(res, { ok: true });
    return true;
  }
  return false;
}
