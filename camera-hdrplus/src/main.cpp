// phone-hdrplus: merge a burst of raw frames into one JPEG (HDR+ style), plus test helpers.
//
//   phone-hdrplus [options] -o OUT.jpg FRAME...
//   phone-hdrplus synth --in REF.dng --out DIR [--n 8] [--scale 0.125] [--epd 2] [--read 1.5]
//                       [--shift 8] [--motion] [--seed 1]
// See README.md for the options.
#include "common.h"
#include <cstring>
#include <fstream>
#include <random>
#include <sstream>

bool g_verbose = false;
static int g_threads = 0;

int num_threads() {
  if (!g_threads) {
    const char* e = std::getenv("HDRPLUS_THREADS");
    g_threads = e ? std::atoi(e) : (int)std::thread::hardware_concurrency();
    if (g_threads < 1) g_threads = 1;
  }
  return g_threads;
}

void parallel_for(int n, const std::function<void(int)>& f) {
  int nt = std::min(num_threads(), n);
  if (nt <= 1) { for (int i = 0; i < n; i++) f(i); return; }
  std::atomic<int> next{0};
  auto work = [&] { for (int i; (i = next.fetch_add(1)) < n;) f(i); };
  std::vector<std::thread> ts;
  for (int t = 1; t < nt; t++) ts.emplace_back(work);
  work();
  for (auto& t : ts) t.join();
}

double now_s() {
  return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

static void usage() {
  std::fprintf(stderr,
    "usage: phone-hdrplus [options] -o OUT.jpg FRAME...\n"
    "  --format dng|raw10|raw16|rgb   input format (default from the extension: .dng, .ppm=rgb, else raw10)\n"
    "  --size WxH --stride BYTES      geometry for raw10/raw16/rgb\n"
    "  --cfa BGGR --black 64 --white 1023   Bayer order and levels for raw10/raw16\n"
    "  --exposure-us N --gain G       capture settings (EXIF, noise)\n"
    "  --night                        night mode tone and denoise settings\n"
    "  --ref N | --c 8 | --spatial 1 | --noise A,B | --simple   merge settings\n"
    "  --ultrahdr                     Ultra HDR JPEG: a gain map with the highlights the SDR curve compressed (raw input)\n"
    "  --bracket                      frames of two exposures (short and long): long frames fill the shadows\n"
    "  --wb R,G,B [--kelvin K] --ccm 9 numbers --tuning FILE.yaml   colour (tuning: libcamera simple-IPA yaml: grey points,\n"
    "                                 ccms with k, lens shading; --no-lsc leaves the shading out)\n"
    "  --lux N                        lux index of the burst: lens shading, CCMs and AWB prior\n"
    "  --cct K                        ambient hardware CCT sensor reading (K) as AWB prior\n"
    "  --crop X,Y,W,H                 raw input: use only this part of each frame (mosaic pixels, even numbers); lens\n"
    "                                 shading follows (digital zoom: the merge only does the part that is kept)\n"
    "  --lsc-window X,Y,W,H           the part of the lens's field the frame shows, as fractions (sensor crop modes)\n"
    "  --fpn FILE --fpn-scale S       column offsets in DN (float32 per mosaic column, tools/fpn.py) times S, removed from every frame\n"
    "  --saturation S                 raw path saturation after the tone curve (default: 1.15 in good light,\n"
    "                                 rising to 1.3 in dim light (lux index 250 to 350), 1 = none)\n"
    "  --asf S                        stock ASF 7x7 sharpening kernel at strength S (default 0.5, 0 = old unsharp mask)\n"
    "  --curve stock|srgb             output curve: the tuning's stock IPE gamma (default) or sRGB with the S-curve\n"
    "  --lnr S                        luma noise reduction (guided filter, eps = (S x measured noise)^2, default 1), 0 = off\n"
    "  --lnr-coarse S                 a second luma NR level at 1/4 scale for low-frequency noise (default 0 = off)\n"
    "  --ltm fusion|curve [--ltm-strength S --ltm-detail D]   local tone map: exposure fusion (default) or an edge-aware local gain\n"
    "                                 curve (shadows up to +2 EV, highlights down to -1.15 EV by local brightness)\n"
    "  --ev STOPS --sharpen 0.6 --chroma 1 --rotate 0|90|180|270 --quality 92\n"
    "  --truth FILE.f32               PSNR of the merge against a synthetic truth (with --ref 0)\n"
    "  --dump-merged FILE.f32         merged mosaic, float32, DN above black\n"
    "  --threads N -v\n"
    "  synth --in REF.dng --out DIR [--n 8 --scale 0.125 --epd 2 --read 1.5 --shift 8 --motion --seed 1]\n");
}

static bool parse_floats(const std::string& s, float* out, int n) {
  std::stringstream ss(s); std::string tok; int i = 0;
  while (i < n && std::getline(ss, tok, ',')) out[i++] = std::stof(tok);
  return i == n;
}

static bool read_tuning_ccm(const std::string& path, float ccm[9]) {
  std::ifstream f(path);
  if (!f) return false;
  std::string s((std::istreambuf_iterator<char>(f)), {});
  size_t p = s.find("ccm:");
  if (p == std::string::npos) return false;
  int n = 0;
  const char* c = s.c_str() + p + 4;
  while (*c && n < 9) {
    if ((*c >= '0' && *c <= '9') || *c == '-' || *c == '.') { char* e; ccm[n++] = std::strtof(c, &e); c = e; }
    else c++;
  }
  return n == 9;
}

static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

static void cells_from_raw(const RawFrame& r, std::vector<uint16_t>& cells) {
  int w2 = r.w / 2, h2 = r.h / 2;
  cells.resize((size_t)w2 * h2 * 4);
  parallel_for(h2, [&](int y) {
    const uint16_t* a = r.data.data() + (size_t)(2 * y) * r.w;
    const uint16_t* b = a + r.w;
    uint16_t* d = cells.data() + (size_t)y * w2 * 4;
    for (int x = 0; x < w2; x++) { d[4 * x] = a[2 * x]; d[4 * x + 1] = a[2 * x + 1]; d[4 * x + 2] = b[2 * x]; d[4 * x + 3] = b[2 * x + 1]; }
  });
}

// ---- column fixed pattern ----------------------------------------------------------------
// The map (tools/fpn.py) is one DN offset per mosaic column at full width, high-passed per Bayer
// phase over 33 columns. Its strength changes with the real analogue gain (none at 8x, full at
// about 15x on the OV08D10), and the caller only knows the preview's gain, not the burst's. So
// every frame gets its own scale: the frame's high-passed column means are regressed on the map
// in 16 row strips, and the median strip slope (0 to 1.5) is what is subtracted. Subtracting a
// full map from a frame without the pattern printed its inverse into the photo (board #136).
// A half-width frame (the binned night mode) uses the map averaged over the two sensor columns
// that fold into each binned column; the fit decides whether the pattern is there at all.
static std::vector<float> fpn_for_width(const std::vector<float>& map, int w) {
  if ((int)map.size() == w) return map;
  if ((int)map.size() != 2 * w || w % 2) return {};
  std::vector<float> m(w);
  for (int c = 0; c < w; c++) { int x = c / 2, p = c & 1; m[c] = 0.5f * (map[4 * x + p] + map[4 * x + 2 + p]); }
  return m;
}

static void highpass_phase(const std::vector<double>& in, std::vector<double>& out) {
  int w = (int)in.size(), n = w / 2, r = 16;
  out.assign(w, 0);
  for (int ph = 0; ph < 2; ph++) {
    std::vector<double> pre(n + 1, 0);
    for (int i = 0; i < n; i++) pre[i + 1] = pre[i] + in[2 * i + ph];
    for (int i = 0; i < n; i++) {
      // edge padding as in fpn.py: the window keeps 33 taps, repeating the end values
      int a = i - r, b = i + r;
      double s = pre[std::min(b, n - 1) + 1] - pre[std::max(a, 0)];
      if (a < 0) s += -a * in[ph];
      if (b > n - 1) s += (b - (n - 1)) * in[2 * (n - 1) + ph];
      out[2 * i + ph] = in[2 * i + ph] - s / (2 * r + 1);
    }
  }
}

// Fit and subtract; returns the scale used (0 when nothing was subtracted).
static float fpn_correct(std::vector<uint16_t>& c, int w2, int h2, const std::vector<float>& m, float user_scale,
                         float clip, int frame) {
  const int W = 2 * w2, S = 16;
  if ((int)m.size() != W || h2 < S) return 0;
  double mm = 0;
  for (float v : m) mm += (double)v * v;
  if (mm <= 0) return 0;
  std::vector<float> slopes(S, 0.f);
  std::vector<char> ok(S, 0);
  parallel_for(S, [&](int s) {
    int y0 = s * h2 / S, y1 = (s + 1) * h2 / S;
    std::vector<double> sum(W, 0), hp;
    std::vector<int> clipped(W, 0);
    for (int y = y0; y < y1; y++)
      for (int x = 0; x < w2; x++)
        for (int l = 0; l < 4; l++) {
          int col = 2 * x + (l & 1);
          float v = c[((size_t)y * w2 + x) * 4 + l];
          if (v >= clip) { v = clip; clipped[col]++; }
          sum[col] += v;
        }
    int rows = 2 * (y1 - y0);
    for (auto& v : sum) v /= rows;
    highpass_phase(sum, hp);
    // a vertical edge or texture in the scene can be tens of DN; the pattern is under 6. Columns
    // whose residual is large are left out of the fit (left out, not clipped: a clipped column
    // still adds m^2 to the denominator and pulls the scale toward 0, measured 0.55 for 1.0),
    // and the cut is redone around the current fit
    double k = 0, den = 0;
    for (int it = 0; it < 4; it++) {
      double num = 0;
      den = 0;
      for (int col = 0; col < W; col++) {
        if (clipped[col] * 10 > rows) continue;
        if (std::fabs(hp[col] - k * m[col]) > (it ? 4.0 : 8.0)) continue;
        num += hp[col] * m[col]; den += (double)m[col] * m[col];
      }
      if (den <= 0) break;
      k = num / den;
    }
    if (den > 0.25 * mm) { slopes[s] = (float)k; ok[s] = 1; }
  });
  std::vector<float> good;
  for (int s = 0; s < S; s++) if (ok[s]) good.push_back(slopes[s]);
  if (good.size() < S / 2) { LOG("fpn frame %d: too few usable strips (%zu), not corrected", frame, good.size()); return 0; }
  std::nth_element(good.begin(), good.begin() + good.size() / 2, good.end());
  float k = std::min(1.5f, std::max(0.f, good[good.size() / 2])) * user_scale;
  LOG("fpn frame %d: fitted scale %.2f", frame, k);
  if (k < 0.05f) return 0;
  // subtract in float with a dither of one DN, so the sub-DN part of the map is not lost to the
  // same rounding in every frame (it would survive the merge as a 0.3 DN rms pattern)
  parallel_for(h2, [&](int y) {
    uint32_t st = 0x9e3779b9u * (uint32_t)(y + 1) ^ 0x85ebca6bu * (uint32_t)(frame + 1);
    uint16_t* row = c.data() + (size_t)y * w2 * 4;
    for (int x = 0; x < w2; x++)
      for (int l = 0; l < 4; l++) {
        st ^= st << 13; st ^= st >> 17; st ^= st << 5;
        float d = (st >> 8) * (1.f / 16777216.f) - 0.5f;
        float v = row[4 * x + l] - m[2 * x + (l & 1)] * k + d;
        row[4 * x + l] = (uint16_t)clampi((int)std::lround(v), 0, 65535);
      }
  });
  return k;
}

// ---- synthetic bursts ---------------------------------------------------------------------
// The scene is the reference DNG reduced to one RGB pixel per Bayer cell (cleaner than the raw),
// scaled down by --scale (a darker capture). Every frame shifts it by a random sub-pixel amount
// (Lanczos-3), samples it through the same Bayer pattern and adds Poisson-Gaussian noise
// (--epd electrons per DN, --read DN). Frame 0 is unshifted; truth.f32 is frame 0 without noise.
static float lanczos3(float x) {
  x = std::fabs(x);
  if (x < 1e-6f) return 1;
  if (x >= 3) return 0;
  float px = (float)M_PI * x;
  return 3 * std::sin(px) * std::sin(px / 3) / (px * px);
}

static int synth(int argc, char** argv) {
  std::string in, dir; int n = 8, seed = 1; bool motion = false;
  float scale = 0.125f, epd = 2.f, readn = 1.5f, shift = 8.f;
  for (int i = 2; i < argc; i++) {
    std::string a = argv[i];
    auto next = [&] { return i + 1 < argc ? std::string(argv[++i]) : std::string(); };
    if (a == "--in") in = next(); else if (a == "--out") dir = next();
    else if (a == "--n") n = std::stoi(next()); else if (a == "--scale") scale = std::stof(next());
    else if (a == "--epd") epd = std::stof(next()); else if (a == "--read") readn = std::stof(next());
    else if (a == "--shift") shift = std::stof(next()); else if (a == "--motion") motion = true;
    else if (a == "--seed") seed = std::stoi(next());
  }
  RawFrame r; std::string err;
  if (in.empty() || dir.empty() || !read_dng(in, r, err)) { std::fprintf(stderr, "synth: %s\n", err.c_str()); return 2; }
  int w2 = r.w / 2, h2 = r.h / 2;
  std::vector<float> scene((size_t)w2 * h2 * 3, 0);   // R, G, B in DN above black, scaled
  for (int y = 0; y < h2; y++)
    for (int x = 0; x < w2; x++)
      for (int l = 0; l < 4; l++) {
        int c = r.cfa[l];
        float v = (r.data[(size_t)(2 * y + (l >> 1)) * r.w + 2 * x + (l & 1)] - r.black[l]) * scale;
        scene[((size_t)y * w2 + x) * 3 + c] += c == 1 ? 0.5f * v : v;
      }
  int m = (int)std::ceil(shift) + 4;
  int W = (w2 - 2 * m) & ~1, H = (h2 - 2 * m) & ~1;
  std::mt19937 rng(seed);
  std::uniform_real_distribution<float> sh(-shift, shift);
  std::normal_distribution<float> gauss(0.f, 1.f);
  std::vector<float> truth;
  for (int k = 0; k < n; k++) {
    float fx = k ? sh(rng) : 0, fy = k ? sh(rng) : 0;
    int ix = (int)std::floor(fx), iy = (int)std::floor(fy);
    float wx[6], wy[6];
    for (int t = 0; t < 6; t++) { wx[t] = lanczos3(fx - (ix - 2 + t)); wy[t] = lanczos3(fy - (iy - 2 + t)); }
    std::vector<float> clean((size_t)W * H);
    int mx0 = W / 2 - 128 + k * 40, my0 = H / 2 - 128;
    parallel_for(H, [&](int y) {
      for (int x = 0; x < W; x++) {
        int c = r.cfa[(y & 1) * 2 + (x & 1)];
        int bx = m + x + ix - 2, by = m + y + iy - 2;
        if (motion && k && x >= mx0 && x < mx0 + 256 && y >= my0 && y < my0 + 256) { bx = m + (x - mx0) - 2; by = m + (y - my0) - 2; }
        float acc = 0;
        for (int j = 0; j < 6; j++) {
          const float* row = scene.data() + ((size_t)(by + j) * w2 + bx) * 3 + c;
          float s = 0; for (int t = 0; t < 6; t++) s += wx[t] * row[t * 3];
          acc += wy[j] * s;
        }
        clean[(size_t)y * W + x] = std::max(0.f, acc);
      }
    });
    if (!k) { truth = clean; std::ofstream f(dir + "/truth.f32", std::ios::binary); f.write((const char*)truth.data(), truth.size() * 4); }
    RawFrame o; o.w = W; o.h = H; o.data.resize((size_t)W * H);
    for (size_t i = 0; i < clean.size(); i++) {
      std::poisson_distribution<int> pd(std::max(1e-6f, clean[i] * epd));
      float v = pd(rng) / epd + readn * gauss(rng);
      int l = (int)((i / W) & 1) * 2 + (int)(i % W & 1);
      o.data[i] = (uint16_t)std::clamp(std::lround(v + r.black[l]), 0L, (long)r.white);
    }
    char name[64]; std::snprintf(name, sizeof name, "/f-%02d.raw16", k);
    write_raw16(dir + name, o);
  }
  const char* cn = "RGB";
  std::printf("--format raw16 --size %dx%d --cfa %c%c%c%c --black %g --white %g\n", W, H,
              cn[r.cfa[0]], cn[r.cfa[1]], cn[r.cfa[2]], cn[r.cfa[3]], r.black[0], r.white);
  std::printf("true noise (DN): var = %.4f * mu + %.4f\n", 1 / epd, readn * readn);
  return 0;
}

static double psnr(const std::vector<float>& a, const std::vector<float>& b, int w, int h, int crop, float peak) {
  double se = 0; size_t n = 0;
  for (int y = crop; y < h - crop; y++)
    for (int x = crop; x < w - crop; x++) { double d = a[(size_t)y * w + x] - b[(size_t)y * w + x]; se += d * d; n++; }
  return 10 * std::log10((double)peak * peak / (se / n));
}


// ---- bracketed bursts ----------------------------------------------------------------------
// --bracket (2026-10-30): the burst holds frames of two exposures (camera.mjs asks for a longer
// exposure on the last frames; the sensor applies it a few frames later, so the frames are told
// apart by their brightness, not by their index). Each frame's exposure ratio to the darkest is
// measured on mid-tone cells (unclipped in both). Frames within 1.25x are "short"; the others are
// "long" and are brought to the short frames' units (divided by their ratio). Everything is kept
// at 16x the 10-bit scale so the long frames lose no precision. Lanes at 92% of white or more in a
// long frame are marked clipped; the merge takes the reference there. Long frames get weight
// min(ratio, 4) (their noise variance is about 1/ratio of a short frame's), shorts come first so
// the reference is a short frame and highlights keep the short exposure.
static void bracket_prepare(Burst& b) {
  int N = (int)b.f.size();
  if (N < 2 || !b.bayer) return;
  const int S = 8;   // sample every 8th cell in both directions
  auto val = [&](int z, size_t c, int l) { return ((float)b.f[z][c * 4 + l] - b.black[l]) * b.scale[l]; };
  std::vector<double> mean(N, 0);
  for (int z = 0; z < N; z++) {
    double s = 0; size_t n = 0;
    for (int y = 0; y < b.h2; y += S) for (int x = 0; x < b.w2; x += S) { size_t c = (size_t)y * b.w2 + x; s += val(z, c, 1) + val(z, c, 2); n += 2; }
    mean[z] = s / std::max<size_t>(n, 1);
  }
  int d = (int)(std::min_element(mean.begin(), mean.end()) - mean.begin());
  std::vector<float> ratio(N, 1);
  // 8x8-cell block means (noise averaged out, so choosing blocks on them does not bias the ratio). They do not change
  // between the iterations below, so they are taken once per frame, in parallel (2026-11-18: the three single-threaded
  // passes over every frame took about 0.4 s of a 6-frame 12 MP merge on the phone). Each block's sums run in the same
  // order as before and the iterations add the blocks in the same order, so the ratios are bit for bit the same.
  const int Bk = 8, nbx = b.w2 / Bk, nby = b.h2 / Bk;
  auto block_stats = [&](int z, std::vector<double>* mg, std::vector<float>* mxs) {
    parallel_for(nby, [&](int j) {
      for (int i = 0; i < nbx; i++) {
        double m = 0; float mx = 0;
        for (int y = j * Bk; y < j * Bk + Bk; y++) for (int x = i * Bk; x < i * Bk + Bk; x++) {
          size_t c = (size_t)y * b.w2 + x;
          for (int l = 0; l < 4; l++) { float v = val(z, c, l); mx = std::max(mx, v); if (l == 1 || l == 2) m += v; }
        }
        (*mg)[(size_t)j * nbx + i] = m / (2 * Bk * Bk);
        if (mxs) (*mxs)[(size_t)j * nbx + i] = mx;
      }
    });
  };
  std::vector<double> mdb((size_t)nbx * nby), mzb((size_t)nbx * nby);
  std::vector<float> mxb((size_t)nbx * nby);
  if (N > 1) block_stats(d, &mdb, nullptr);
  for (int z = 0; z < N; z++) {
    if (z == d) continue;
    // cells chosen on the darkest frame only (choosing on this frame too would bias the ratio low
    // through its noise): mid-tones that stay under 75% of white at the ratio found so far
    float r = std::max(1.f, (float)(mean[z] / std::max(mean[d], 1e-6)));
    block_stats(z, &mzb, &mxb);
    for (int it = 0; it < 3; it++) {
      double sz = 0, sd = 0;
      float hi = std::min(0.8f, 0.7f / r);
      for (size_t k = 0; k < mdb.size(); k++) {
        double md = mdb[k], mz = mzb[k];
        if (md > 0.005 && md < hi && mxb[k] < 0.9f) { sz += mz; sd += md; }
      }
      if (sd <= 0) break;
      r = (float)(sz / sd);
    }
    ratio[z] = r;
  }
  std::vector<int> shorts, longs;
  for (int z = 0; z < N; z++) (ratio[z] < 1.25f ? shorts : longs).push_back(z);
  for (int z = 0; z < N; z++) LOG("bracket: frame %d mean %.4f ratio %.2f %s", z, mean[z], ratio[z], ratio[z] < 1.25f ? "short" : "long");
  if (longs.empty() || shorts.empty()) { LOG("bracket: one exposure only, plain merge"); return; }
  // short frames keep their scale (their small ratio differences are left to the merge)
  std::vector<int> order = shorts; order.insert(order.end(), longs.begin(), longs.end());
  std::vector<std::vector<uint16_t>> f2(N);
  std::vector<float> fw(N, 1), fv(N, 1);
  std::vector<std::vector<uint8_t>> clip(N);
  float rsum = 0;
  for (int i = 0; i < N; i++) {
    int z = order[i];
    bool lg = ratio[z] >= 1.25f;
    float m = lg ? 1.f / ratio[z] : 1.f;
    if (lg) { fw[i] = std::min(ratio[z], 4.f); /* weight sweep 1,4,8,16,64 on a synthetic burst: 4 best */ fv[i] = 1.f / ratio[z]; rsum += ratio[z]; clip[i].assign((size_t)b.w2 * b.h2, 0); }
    std::vector<uint16_t> out(b.f[z].size());
    std::vector<uint8_t>* cm = lg ? &clip[i] : nullptr;
    const auto& src = b.f[z];
    parallel_for(b.h2, [&](int y) {
      for (int x = 0; x < b.w2; x++) {
        size_t c = (size_t)y * b.w2 + x;
        uint8_t mk = 0;
        for (int l = 0; l < 4; l++) {
          float raw = src[c * 4 + l], v = (raw - b.black[l]) * b.scale[l];
          if (lg && v >= 0.92f) mk |= 1 << l;
          float o = 16.f * b.black[l] + (raw - b.black[l]) * 16.f * m;
          out[c * 4 + l] = (uint16_t)std::clamp(std::lround(o), 0L, 65535L);
        }
        if (cm) (*cm)[c] = mk;
      }
    });
    f2[i] = std::move(out);
  }
  b.f = std::move(f2); b.fw = fw; b.fv = fv; b.clip = std::move(clip);
  for (int l = 0; l < 4; l++) { b.black[l] *= 16.f; b.scale[l] /= 16.f; }
  b.bracket_ratio = rsum / longs.size(); b.unit = 16;
  LOG("bracket: %zu short, %zu long frames, mean ratio %.2f", shorts.size(), longs.size(), b.bracket_ratio);
}

int main(int argc, char** argv) {
  if (argc > 1 && !std::strcmp(argv[1], "synth")) return synth(argc, argv);
  Params p;
  std::string out, fmt, cfa_s, tuning, truth, dump;
  bool no_lsc = false;
  int crop[4] = {0, 0, 0, 0}, crop_x = 0, crop_fullw = 0;
  std::string fpn_file; float fpn_scale = 1.f;
  int W = 0, H = 0, stride = 0;
  float black = -1, white = -1, exposure_us = 0, gain = 0;
  std::vector<std::string> files;
  for (int i = 1; i < argc; i++) {
    std::string a = argv[i];
    auto next = [&] { if (i + 1 >= argc) { usage(); std::exit(2); } return std::string(argv[++i]); };
    if (a == "-o") out = next();
    else if (a == "--format") fmt = next();
    else if (a == "--size") { std::string s = next(); std::sscanf(s.c_str(), "%dx%d", &W, &H); }
    else if (a == "--stride") stride = std::stoi(next());
    else if (a == "--cfa") cfa_s = next();
    else if (a == "--black") black = std::stof(next());
    else if (a == "--white") white = std::stof(next());
    else if (a == "--exposure-us") exposure_us = std::stof(next());
    else if (a == "--gain") gain = std::stof(next());
    else if (a == "--night") p.night = true;
    else if (a == "--tone") p.tone = true;
    else if (a == "--ref") p.ref = std::stoi(next());
    else if (a == "--c") p.merge_c = std::stof(next());
    else if (a == "--spatial") p.spatial = std::stof(next());
    else if (a == "--noise") { float v[2]; if (parse_floats(next(), v, 2)) { p.noise_a = v[0]; p.noise_b = v[1]; } }
    else if (a == "--simple") p.simple_merge = true;
    else if (a == "--bracket") p.bracket = true;
    else if (a == "--ultrahdr") p.ultrahdr = true;
    else if (a == "--wb") parse_floats(next(), p.wb, 3);
    else if (a == "--kelvin") p.kelvin = std::stof(next());
    else if (a == "--ccm") p.has_ccm = parse_floats(next(), p.ccm, 9);
    else if (a == "--tuning") tuning = next();
    else if (a == "--no-lsc") no_lsc = true;
    else if (a == "--fpn") fpn_file = next();
    else if (a == "--fpn-scale") fpn_scale = std::stof(next());
    else if (a == "--ev") p.ev = std::stof(next());
    else if (a == "--lux") p.lux = std::stof(next());
    else if (a == "--cct") p.cct = std::stof(next());
    else if (a == "--crop") { if (std::sscanf(next().c_str(), "%d,%d,%d,%d", &crop[0], &crop[1], &crop[2], &crop[3]) != 4) { std::fprintf(stderr, "bad --crop\n"); return 2; } }
    else if (a == "--lsc-window") { if (std::sscanf(next().c_str(), "%f,%f,%f,%f", &p.lsc_win[0], &p.lsc_win[1], &p.lsc_win[2], &p.lsc_win[3]) != 4) { std::fprintf(stderr, "bad --lsc-window\n"); return 2; } }
    else if (a == "--sharpen") p.sharpen = std::stof(next());
    else if (a == "--saturation") p.sat = std::stof(next());
    else if (a == "--asf") p.asf = std::stof(next());
    else if (a == "--curve") p.stock_curve = next() != "srgb";
    else if (a == "--chroma") p.chroma_nr = std::stof(next());
    else if (a == "--lnr") p.lnr = std::stof(next());
    else if (a == "--lnr-coarse") p.lnr_coarse = std::stof(next());
    else if (a == "--ltm") p.ltm = next() == "curve" ? 1 : 0;
    else if (a == "--ltm-strength") p.ltm_strength = std::stof(next());
    else if (a == "--ltm-detail") p.ltm_detail = std::stof(next());
    else if (a == "--rotate") p.rotate = std::stoi(next());
    else if (a == "--quality") p.quality = std::stoi(next());
    else if (a == "--truth") truth = next();
    else if (a == "--dump-merged") dump = next();
    else if (a == "--threads") g_threads = std::stoi(next());
    else if (a == "-v") g_verbose = true;
    else if (a == "-h" || a == "--help") { usage(); return 0; }
    else if (!a.empty() && a[0] == '-') { std::fprintf(stderr, "unknown option %s\n", a.c_str()); usage(); return 2; }
    else files.push_back(a);
  }
  if (files.empty() || (out.empty() && truth.empty() && dump.empty())) { usage(); return 2; }
  if (!tuning.empty()) {
    p.has_tun = read_tuning(tuning, p.tun);
    if (!p.has_tun && !p.has_ccm) p.has_ccm = read_tuning_ccm(tuning, p.ccm);
    if (p.has_tun && no_lsc) { p.tun.has_lsc = false; p.tun.lsc_t.clear(); }
    LOG("tuning %s: locus %zu pts, %zu ccms, lsc %d", tuning.c_str(), p.tun.locus.size() / 2, p.tun.ccms.size(), (int)p.tun.has_lsc);
  }
  if (p.rotate % 90 || p.rotate < 0 || p.rotate > 270) p.rotate = 0;

  double t0 = now_s();
  Burst b;
  std::string err;
  std::vector<float> fpn;
  if (!fpn_file.empty()) {
    std::ifstream f(fpn_file, std::ios::binary);
    if (f) { f.seekg(0, std::ios::end); size_t n = f.tellg() / 4; f.seekg(0); fpn.resize(n); f.read((char*)fpn.data(), n * 4); }
    LOG("fpn %s: %zu columns, scale %.2f (used only when the frame is that wide)", fpn_file.c_str(), fpn.size(), fpn_scale);
  }
  auto ends = [](const std::string& s, const char* e) { size_t n = std::strlen(e); return s.size() >= n && !strcasecmp(s.c_str() + s.size() - n, e); };
  if (fmt.empty()) fmt = ends(files[0], ".dng") ? "dng" : (ends(files[0], ".ppm") || ends(files[0], ".rgb")) ? "rgb" : ends(files[0], ".raw16") ? "raw16" : "raw10";
  b.bayer = fmt != "rgb";
  b.lanes = b.bayer ? 4 : 3;
  for (auto& fn : files) {
    if (b.bayer) {
      RawFrame r;
      bool ok = fmt == "dng" ? read_dng(fn, r, err)
              : fmt == "raw16" ? read_raw16(fn, W, H, stride, r, err)
              : read_packed10(fn, W, H, stride, r, err);
      if (!ok) { std::fprintf(stderr, "%s: %s\n", fn.c_str(), err.c_str()); return 1; }
      if (crop[2] > 0 && crop[3] > 0) {
        // even offsets and sizes keep the Bayer phase; the lens shading window follows the crop within the window
        // the frame already had
        int cx = crop[0] & ~1, cy = crop[1] & ~1, cw = crop[2] & ~1, ch = crop[3] & ~1;
        if (cx < 0 || cy < 0 || cw < 2 || ch < 2 || cx + cw > r.w || cy + ch > r.h) { std::fprintf(stderr, "--crop outside the %dx%d frame\n", r.w, r.h); return 2; }
        std::vector<uint16_t> c((size_t)cw * ch);
        for (int y = 0; y < ch; y++) std::copy_n(r.data.begin() + (size_t)(cy + y) * r.w + cx, cw, c.begin() + (size_t)y * cw);
        if (b.f.empty()) {
          float* lw = p.lsc_win;
          float nx = lw[0] + lw[2] * cx / r.w, ny = lw[1] + lw[3] * cy / r.h, nw = lw[2] * cw / r.w, nh = lw[3] * ch / r.h;
          lw[0] = nx; lw[1] = ny; lw[2] = nw; lw[3] = nh;
          LOG("crop %d,%d %dx%d of %dx%d, lens shading window %.3f,%.3f %.3fx%.3f", cx, cy, cw, ch, r.w, r.h, nx, ny, nw, nh);
        }
        r.data.swap(c); crop_x = cx; crop_fullw = r.w; r.w = cw; r.h = ch;
      }
      if (fmt != "dng") {
        if (black >= 0) for (float& x : r.black) x = black;
        if (white > 0) r.white = white;
        if (!cfa_s.empty() && !parse_cfa(cfa_s, r.cfa)) { std::fprintf(stderr, "bad --cfa\n"); return 2; }
      }
      if (b.f.empty()) {
        b.w2 = r.w / 2; b.h2 = r.h / 2;
        for (int l = 0; l < 4; l++) { b.black[l] = r.black[l]; b.scale[l] = 1.f / (r.white - r.black[l]); }
      } else if (r.w / 2 != b.w2 || r.h / 2 != b.h2) { std::fprintf(stderr, "%s: size differs\n", fn.c_str()); return 1; }
      b.f.emplace_back();
      cells_from_raw(r, b.f.back());
      if (!fpn.empty()) {
        // a fixed column pattern of the sensor (OV08D10: up to 5 DN, equal for column pairs),
        // scaled per frame (fpn_correct)
        std::vector<float> m = fpn_for_width(fpn, crop_fullw ? crop_fullw : r.w);
        if (crop_fullw && !m.empty()) m = std::vector<float>(m.begin() + crop_x, m.begin() + crop_x + r.w);   // the kept columns
        if (!m.empty()) fpn_correct(b.f.back(), b.w2, b.h2, m, fpn_scale, 0.95f * r.white, (int)b.f.size() - 1);
        else LOG("fpn: map is %zu wide, frame %d, skipped", fpn.size(), r.w);
      }
      if (b.f.size() == 1) { r.data.clear(); r.data.shrink_to_fit(); b.meta = r; }
    } else {
      std::vector<uint8_t> px;
      if (!W || !H) { std::fprintf(stderr, "rgb input needs --size\n"); return 2; }
      if (!read_rgb(fn, W, H, px, err)) { std::fprintf(stderr, "%s: %s\n", fn.c_str(), err.c_str()); return 1; }
      b.w2 = W; b.h2 = H;
      b.black = v4(0); b.scale = v4(1.f / 255);
      b.f.emplace_back((size_t)W * H * 4, 0);
      auto& c = b.f.back();
      for (size_t i = 0; i < (size_t)W * H; i++) { c[4 * i] = px[3 * i]; c[4 * i + 1] = px[3 * i + 1]; c[4 * i + 2] = px[3 * i + 2]; }
    }
  }
  // Black level by analogue gain from the tuning (stock: 64 up to 16x, rising to about 76 at 128x)
  if (b.bayer && p.has_tun && gain > 0 && !p.tun.bl_gain.empty()) {
    const auto& G = p.tun.bl_gain; const auto& L = p.tun.bl_level;
    size_t i = 0; while (i + 1 < G.size() && gain > G[i + 1]) i++;
    float w = (i + 1 < G.size() && gain > G[i]) ? (gain - G[i]) / (G[i + 1] - G[i]) : 0.f;
    const int* cfa = b.meta.cfa;
    for (int l = 0; l < 4; l++) {
      // stock order R Gr Gb B; Gr is the green in the red row
      int row = l >> 1, col = cfa[l];
      bool red_row = cfa[row * 2] == 0 || cfa[row * 2 + 1] == 0;
      int k = col == 0 ? 0 : col == 2 ? 3 : red_row ? 1 : 2;
      float lv = L[4 * i + k] + w * (i + 1 < G.size() ? L[4 * (i + 1) + k] - L[4 * i + k] : 0.f);
      float white = b.black[l] + 1.f / b.scale[l];
      b.black[l] = lv; b.scale[l] = 1.f / (white - lv);
    }
    LOG("black level for gain %.1f: %.1f %.1f %.1f %.1f", gain, b.black[0], b.black[1], b.black[2], b.black[3]);
  }
  if (exposure_us > 0) b.meta.exposure_s = exposure_us * 1e-6f;
  if (gain > 0) b.meta.iso = gain * 100;
  double t_read = now_s();
  if (p.bracket) bracket_prepare(b);
  LOG("time bracket %.3f s", now_s() - t_read);
  int N = (int)b.f.size();
  int ref = p.ref >= 0 && p.ref < N ? p.ref : pick_reference(b);
  LOG("time reference %.3f s", now_s() - t_read);
  auto off = align_burst(b, ref);
  double t_align = now_s();
  if (g_verbose) for (int z = 0; z < N; z++) {
    std::vector<int> xs(off[z].dx.begin(), off[z].dx.end()), ys(off[z].dy.begin(), off[z].dy.end());
    std::sort(xs.begin(), xs.end()); std::sort(ys.begin(), ys.end());
    size_t m = xs.size();
    LOG("frame %d offsets dx p10/50/90 %d %d %d  dy %d %d %d", z, xs[m / 10], xs[m / 2], xs[m * 9 / 10], ys[m / 10], ys[m / 2], ys[m * 9 / 10]);
  }
  Noise nz = estimate_noise(b, ref);
  if (p.noise_a >= 0) { for (int l = 0; l < 4; l++) { nz.a[l] = p.noise_a; nz.b[l] = p.noise_b; } }
  LOG("noise a %.3g %.3g %.3g %.3g  b %.3g %.3g %.3g %.3g", nz.a[0], nz.a[1], nz.a[2], nz.a[3], nz.b[0], nz.b[1], nz.b[2], nz.b[3]);
  if (b.bayer && p.has_tun && gain > 0 && !p.tun.nz_gain.empty()) {
    // The stock noise model (bpcabf41: sigma in 12-bit units against luma / 64) at this gain, as
    // var = a*mu + b in our normalized units, for comparison with the estimate from the frame
    const auto& G = p.tun.nz_gain; const auto& S = p.tun.nz_sigma;
    size_t i = 0; while (i + 1 < G.size() && gain > G[i + 1]) i++;
    float w = (i + 1 < G.size() && gain > G[i]) ? (gain - G[i]) / (G[i + 1] - G[i]) : 0.f;
    float range = 1.f / b.scale[1];
    double sx = 0, sy = 0, sxx = 0, sxy = 0; int n = 0;
    for (int k = 0; k < 52; k++) {
      float sg = S[64 * i + k] + w * (i + 1 < G.size() ? S[64 * (i + 1) + k] - S[64 * i + k] : 0.f);
      double x = (k * 64 + 32) / 4.0 / range, y = (sg / 4.0 / range) * (sg / 4.0 / range);
      sx += x; sy += y; sxx += x * x; sxy += x * y; n++;
    }
    double a = (n * sxy - sx * sy) / (n * sxx - sx * sx), c = (sy - a * sx) / n;
    LOG("stock noise model at gain %.1f: a %.3g b %.3g (estimate from the frame above)", gain, a, c);
  }
  auto merged = merge_burst(b, ref, off, nz, p);
  double t_merge = now_s();

  if (!truth.empty() || !dump.empty()) {
    int w = b.w2 * 2, h = b.h2 * 2;
    auto mosaic = [&](const std::vector<v4f>& cells) {
      std::vector<float> m((size_t)w * h);
      for (int y = 0; y < b.h2; y++) for (int x = 0; x < b.w2; x++)
        for (int l = 0; l < 4; l++) m[(size_t)(2 * y + (l >> 1)) * w + 2 * x + (l & 1)] = cells[(size_t)y * b.w2 + x][l] / b.scale[l] / b.unit;
      return m;
    };
    auto mm = mosaic(merged);
    if (!dump.empty()) { std::ofstream f(dump, std::ios::binary); f.write((const char*)mm.data(), mm.size() * 4); }
    if (!truth.empty()) {
      std::vector<float> t((size_t)w * h);
      std::ifstream f(truth, std::ios::binary); f.read((char*)t.data(), t.size() * 4);
      std::vector<v4f> rc((size_t)b.w2 * b.h2);
      for (size_t i = 0; i < rc.size(); i++) {
        const uint16_t* s = &b.f[ref][4 * i];
        rc[i] = (v4f{(float)s[0], (float)s[1], (float)s[2], (float)s[3]} - b.black) * b.scale;
      }
      auto rm = mosaic(rc);
      std::vector<float> ts = t; std::sort(ts.begin(), ts.end());
      float peak = ts[(size_t)(ts.size() * 0.999)];
      std::printf("{\"psnr_single\":%.2f,\"psnr_merged\":%.2f,\"peak\":%.1f}\n",
                  psnr(rm, t, w, h, 32, peak), psnr(mm, t, w, h, 32, peak), peak);
    }
  }
  if (out.empty()) return 0;
  // the frames are merged: give their memory back before the finishing stage needs its own (50 MP: 100 MB a frame)
  for (auto& f : b.f) std::vector<uint16_t>().swap(f);
  for (auto& c : b.clip) std::vector<uint8_t>().swap(c);
  Image8 img = finish(b, merged, nz, p, N);
  double t_finish = now_s();
  ExifInfo ex;
  ex.exposure_s = b.meta.exposure_s; ex.iso = b.meta.iso; ex.frames = N;
  if (b.meta.make.size() && fmt == "dng") { ex.make = b.meta.make; ex.model = b.meta.model; }
  bool uhdr = !img.gm.empty();
  if (uhdr) {
    Image8 gm; gm.w = img.gw; gm.h = img.gh; gm.rgb = img.gm;
    if (!write_ultrahdr(out, img, gm, img.gmax_log2, p.quality, ex, err)) { std::fprintf(stderr, "%s\n", err.c_str()); return 1; }
  } else if (!write_jpeg(out, img, p.quality, ex, err)) { std::fprintf(stderr, "%s\n", err.c_str()); return 1; }
  double t_end = now_s();
  std::printf("{\"ok\":true,\"ultrahdr\":%s,\"out\":\"%s\",\"frames\":%d,\"ref\":%d,\"width\":%d,\"height\":%d,"
              "\"ms\":{\"read\":%.0f,\"align\":%.0f,\"merge\":%.0f,\"finish\":%.0f,\"jpeg\":%.0f,\"total\":%.0f}}\n",
              uhdr ? "true" : "false", out.c_str(), N, ref, img.w, img.h, (t_read - t0) * 1e3, (t_align - t_read) * 1e3, (t_merge - t_align) * 1e3,
              (t_finish - t_merge) * 1e3, (t_end - t_finish) * 1e3, (t_end - t0) * 1e3);
  return 0;
}
