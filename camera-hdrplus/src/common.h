// phone-hdrplus: shared types and helpers.
// Clean-room implementation of burst align + merge after Hasinoff et al. 2016 (see README.md).
#pragma once
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <thread>
#include <vector>

// Four floats in one register (NEON on aarch64). Lane i = one Bayer position of the 2x2 cell
// (or one colour channel in RGB mode), so every per-pixel loop works on all four at once.
typedef float v4f __attribute__((vector_size(16)));
static inline v4f v4(float x) { return v4f{x, x, x, x}; }

int num_threads();
// Calls f(i) for i in [0, n) on all threads (dynamic scheduling, one index at a time).
void parallel_for(int n, const std::function<void(int)>& f);

double now_s();
extern bool g_verbose;
#define LOG(...) do { if (g_verbose) { std::fprintf(stderr, __VA_ARGS__); std::fputc('\n', stderr); } } while (0)

// One raw Bayer frame as read from disk.
struct RawFrame {
  int w = 0, h = 0;                 // mosaic size (even)
  std::vector<uint16_t> data;       // w*h samples
  int cfa[4] = {0, 1, 1, 2};        // colour at (0,0),(0,1),(1,0),(1,1): 0=R 1=G 2=B
  float black[4] = {64, 64, 64, 64};
  float white = 1023;
  float wb[3] = {0, 0, 0};          // white balance gains if known (DNG AsShotNeutral), else 0
  float ccm[9] = {0};               // camera RGB (white balanced) -> linear sRGB, if has_ccm
  bool has_ccm = false;
  float exposure_s = 0, iso = 0;
  std::string make, model;
};

// The burst in "cell" layout: w2 x h2 cells of 4 uint16 (one 2x2 Bayer quad, or R,G,B,0).
struct Burst {
  int w2 = 0, h2 = 0;
  int lanes = 4;                    // 4 for Bayer, 3 for RGB
  bool bayer = true;
  std::vector<std::vector<uint16_t>> f;  // frames, each w2*h2*4
  v4f black{0, 0, 0, 0}, scale{1, 1, 1, 1};  // value = (u16 - black) * scale, about 0..1
  RawFrame meta;                    // metadata of the first frame (cfa, wb, ccm, exposure)
  // Bracketed bursts (--bracket, 2026-10-30): every frame is in the units of the short frames;
  // fw = merge weight per frame (empty = all 1), fv = noise variance per frame relative to a short
  // frame, clip = per cell a 4-bit mask of lanes that were clipped in that (long) frame (empty = none).
  std::vector<float> fw, fv;
  std::vector<std::vector<uint8_t>> clip;
  float bracket_ratio = 1;          // long / short exposure, 1 = no bracket
  float unit = 1;                   // stored values per input DN (16 for a bracket)
};

// Parts of a libcamera tuning file (tuning.cpp)
struct Tuning {
  std::vector<float> locus, fluo, cct;   // (R/G, B/G) grey points, cold to warm; true K per locus point
  float strength = 0.92f;                // how much of the illuminant colour white balance removes
  struct Ccm { float k; float m[9]; };
  std::vector<Ccm> ccms;                 // sorted by k
  std::vector<float> lsc[3];             // 17 x 13 gains for R, G, B
  bool has_lsc = false;
  // lux-keyed tables (make_tuning.py --lux): lens shading by lux index and true kelvin, CCM sets
  // by lux band, black level by gain, the stock noise model by gain
  struct LscT { float lux0, lux1, k0, k1; std::vector<float> c[3]; };
  std::vector<LscT> lsc_t;
  struct CcmSet { float lux0, lux1; std::vector<Ccm> ccms; };   // ccms sorted by k
  std::vector<CcmSet> ccm_lux;
  std::vector<float> bl_gain, bl_level;  // gains; R Gr Gb B per gain (10-bit codes)
  std::vector<float> nz_gain, nz_sigma;  // gains; 64 sigma (12-bit) per gain
  // stock output curve (Adjust: luts, gamma15_ipe_v2): 257 points of linear input 0..1 -> output 0..1, by lux band
  struct CurveT { float lux0, lux1; std::vector<float> y; };
  std::vector<CurveT> luts;
};
// The stock output curve for a lux index (-1 = unknown: the band around lux index 270), blended between bands;
// empty without tables.
std::vector<float> curve_for(const Tuning& t, float lux);
bool read_tuning(const std::string& path, Tuning& t);
// Lens shading gains (17 x 13 per R, G, B) for a lux index and illuminant (true K) from the
// lux-keyed tables, blended like the stock trigger trees; false without tables.
bool lsc_for(const Tuning& t, float lux, float K, std::vector<float> out[3]);
// The CCM list (by k) for a lux index: the nearest band's, or a blend of the two around it.
std::vector<Tuning::Ccm> ccms_for_lux(const Tuning& t, float lux);

struct Params {
  int ref = -1;                     // reference frame, -1 = sharpest of the first 3
  float merge_c = 8.f;              // robustness: higher keeps more of the alternates
  float spatial = 1.f;              // post-merge Wiener shrinkage strength (0 = off)
  float noise_a = -1, noise_b = -1; // sigma^2 = a*mu + b (normalized units), -1 = estimate
  bool night = false;
  bool simple_merge = false;        // spatial-domain robust average instead of the DFT merge
  // finishing
  float wb[3] = {0, 0, 0};          // override gains
  float kelvin = 0;                 // with wb: the illuminant's colour temperature, picks the CCM and lens shading (manual white balance, 2026-10-29)
  float ccm[9] = {0}; bool has_ccm = false;
  float sharpen = 1.0f;             // old unsharp mask amount (used when asf = 0)
  float sat = -1.f;                 // raw path saturation after the curve (1 = none); < 0: auto by light level
  float asf = 0.5f;                 // stock ASF 7x7 high-pass kernel scale (1 = stock strength), 0 = old unsharp mask
  bool stock_curve = true;          // use the stock output curve when the tuning has one (--curve srgb: off)
  float chroma_nr = 1.f;
  int ltm = 0;                      // local tone map: 0 = exposure fusion (two synthetic exposures), 1 = local gain curve
  float ltm_strength = -1.f;        // --ltm curve strength (1 = full curve), < 0: by light level
  float ltm_detail = 1.f;           // --ltm curve: detail (log luminance above the base) times this
  float lnr = 1.f;                  // luma noise reduction (guided filter) strength, 0 = off (2026-10-30: 1 = flat noise -63%, edges -1% on the front cam4 burst)
  float lnr_coarse = 0.f;           // second luma NR level at 1/4 scale (low-frequency blotches in dim light), 0 = off
  float ev = 0.f;                   // extra brightness, stops
  float lux = -1.f;                 // lux index of the burst (camera.mjs), -1 = unknown
  float cct = 0.f;                  // ambient hardware CCT sensor reading (K), 0 = unknown
  Tuning tun; bool has_tun = false;
  bool tone = false;                // rgb mode: local tone mapping (the burst was shot darker to keep highlights)
  int rotate = 0;                   // 0, 90, 180, 270 clockwise
  int quality = 92;
  bool ultrahdr = false;            // write an Ultra HDR JPEG (gain map with the highlights the SDR curve rolled off)
  bool bracket = false;             // frames of two exposures: find the long ones and merge them in (main.cpp bracket_prepare)
  // The part of the lens's field the frame shows, as fractions x, y, w, h (2026-11-18): lens shading tables cover the
  // whole field, so a cropped frame (--crop, or the sensor's own 2x crop mode) takes the matching part of them.
  float lsc_win[4] = {0, 0, 1, 1};
};

// Per-lane noise model in normalized units: var = a*mu + b.
struct Noise { v4f a, b; };

// align.cpp
struct Offsets {                   // one integer shift (in cells) per merge tile
  int tw = 0, th = 0;
  std::vector<int16_t> dx, dy;
};
constexpr int TILE = 16, STEP = 8;  // merge tile size and stride, in cells
int pick_reference(const Burst& b);
std::vector<Offsets> align_burst(const Burst& b, int ref);

// merge.cpp: returns a w2*h2 image of v4f in normalized units
Noise estimate_noise(const Burst& b, int ref);
std::vector<v4f> merge_burst(const Burst& b, int ref, const std::vector<Offsets>& off,
                             const Noise& nz, const Params& p);

// finish.cpp: 8-bit RGB, rotated
struct Image8 { int w = 0, h = 0; std::vector<uint8_t> rgb;
  std::vector<uint8_t> gm; int gw = 0, gh = 0; float gmax_log2 = 0; };   // gm: Ultra HDR gain map (--ultrahdr), rotated like rgb
// merged is released once the raw path has made its mosaic (memory: 16 bytes a cell)
Image8 finish(const Burst& b, std::vector<v4f>& merged, const Noise& nz, const Params& p, int nframes);

// rawio.cpp
bool read_dng(const std::string& path, RawFrame& out, std::string& err);
bool read_packed10(const std::string& path, int w, int h, int stride, RawFrame& out, std::string& err);
bool read_raw16(const std::string& path, int w, int h, int stride, RawFrame& out, std::string& err);
bool read_rgb(const std::string& path, int w, int h, std::vector<uint8_t>& out, std::string& err); // .ppm or raw RGB24
bool write_raw16(const std::string& path, const RawFrame& f);
bool parse_cfa(const std::string& s, int cfa[4]);

// jpeg.cpp
struct ExifInfo {
  std::string make = "OnePlus", model = "10T", software = "phone-hdrplus";
  std::string datetime;             // "YYYY:MM:DD HH:MM:SS", empty = now
  float exposure_s = 0, iso = 0;
  int frames = 0;
};
bool write_jpeg(const std::string& path, const Image8& img, int quality, const ExifInfo& ex, std::string& err);
// Ultra HDR: img plus a greyscale gain map (gm.rgb one byte per pixel), map 1.0 = 2^gmax_log2
bool write_ultrahdr(const std::string& path, const Image8& img, const Image8& gm, float gmax_log2, int quality,
                    const ExifInfo& ex, std::string& err);
