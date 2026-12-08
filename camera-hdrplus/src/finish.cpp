// Finishing: white balance, demosaic (Malvar-He-Cutler 2004 linear 5x5), colour matrix, local
// tone mapping by exposure fusion of two synthetic exposures of the luminance (as HDR+ does,
// Mertens et al. 2007 weights and Laplacian pyramid blend), sRGB gamma with a mild S-curve,
// chroma noise reduction, unsharp mask on luma, rotation, 8-bit output.
#include "common.h"
#include "awb_core.h"

#include <cstdlib>
#include <cstring>

#define STAGE(n) LOG("stage %-14s %.3f s", n, now_s() - t0)
namespace {
inline int refl(int i, int n) { return i < 0 ? -i : i >= n ? 2 * (n - 1) - i : i; }
inline float clampf(float v, float lo, float hi) { return v < lo ? lo : v > hi ? hi : v; }

// --- demosaic -------------------------------------------------------------------------------
void demosaic(const std::vector<float>& m, int w, int h, const int cfa[4], std::vector<float>& rgb) {
  rgb.resize((size_t)w * h * 3);
  parallel_for(h, [&](int y) {
    bool edge_y = y < 2 || y >= h - 2;
    auto do_edge = [&](int x) {
      auto P = [&](int dx, int dy) -> float { return m[(size_t)refl(y + dy, h) * w + refl(x + dx, w)]; };
      int c = cfa[(y & 1) * 2 + (x & 1)];
      float c0 = P(0, 0);
      float cross1 = P(-1, 0) + P(1, 0) + P(0, -1) + P(0, 1);
      float cross2 = P(-2, 0) + P(2, 0) + P(0, -2) + P(0, 2);
      float diag = P(-1, -1) + P(1, -1) + P(-1, 1) + P(1, 1);
      float out[3];
      if (c == 1) {
        float h1 = P(-1, 0) + P(1, 0), v1 = P(0, -1) + P(0, 1);
        float h2 = P(-2, 0) + P(2, 0), v2 = P(0, -2) + P(0, 2);
        float horiz = (5 * c0 + 4 * h1 - diag - h2 + 0.5f * v2) * 0.125f;
        float vert = (5 * c0 + 4 * v1 - diag - v2 + 0.5f * h2) * 0.125f;
        int hc = cfa[(y & 1) * 2 + ((x + 1) & 1)];
        out[1] = c0; out[hc] = horiz; out[2 - hc] = vert;
      } else {
        out[1] = (4 * c0 + 2 * cross1 - cross2) * 0.125f;
        out[c] = c0;
        out[2 - c] = (6 * c0 + 2 * diag - 1.5f * cross2) * 0.125f;
      }
      float* d = rgb.data() + ((size_t)y * w + x) * 3;
      d[0] = out[0]; d[1] = out[1]; d[2] = out[2];
    };
    if (edge_y || w < 5) {
      for (int x = 0; x < w; x++) do_edge(x);
      return;
    }
    do_edge(0); do_edge(1);
    const float* rm2 = m.data() + (size_t)(y - 2) * w;
    const float* rm1 = m.data() + (size_t)(y - 1) * w;
    const float* r0  = m.data() + (size_t)y * w;
    const float* rp1 = m.data() + (size_t)(y + 1) * w;
    const float* rp2 = m.data() + (size_t)(y + 2) * w;
    int c_even = cfa[(y & 1) * 2], c_odd = cfa[(y & 1) * 2 + 1];
    float* d = rgb.data() + ((size_t)y * w + 2) * 3;
    for (int x = 2; x < w - 2; x++, d += 3) {
      int c = (x & 1) ? c_odd : c_even;
      float c0 = r0[x];
      float h1 = r0[x - 1] + r0[x + 1], v1 = rm1[x] + rp1[x];
      float h2 = r0[x - 2] + r0[x + 2], v2 = rm2[x] + rp2[x];
      float diag = rm1[x - 1] + rm1[x + 1] + rp1[x - 1] + rp1[x + 1];
      if (c == 1) {
        int hc = (x & 1) ? c_even : c_odd;
        d[1] = c0;
        d[hc] = (5 * c0 + 4 * h1 - diag - h2 + 0.5f * v2) * 0.125f;
        d[2 - hc] = (5 * c0 + 4 * v1 - diag - v2 + 0.5f * h2) * 0.125f;
      } else {
        float cross2 = h2 + v2;
        d[1] = (4 * c0 + 2 * (h1 + v1) - cross2) * 0.125f;
        d[c] = c0;
        d[2 - c] = (6 * c0 + 2 * diag - 1.5f * cross2) * 0.125f;
      }
    }
    do_edge(w - 2); do_edge(w - 1);
  });
}

// --- separable blurs ------------------------------------------------------------------------
// [1 4 6 4 1]/16, reflecting borders.
void blur5(const std::vector<float>& in, int w, int h, std::vector<float>& out, std::vector<float>* scratch = nullptr) {
  std::vector<float> local;
  std::vector<float>& t = scratch ? *scratch : local;
  if (t.size() < (size_t)w * h) t.resize((size_t)w * h);
  parallel_for(h, [&](int y) {
    const float* r = in.data() + (size_t)y * w;
    float* d = t.data() + (size_t)y * w;
    for (int x = 0; x < w; x++)
      d[x] = (r[refl(x - 2, w)] + 4 * r[refl(x - 1, w)] + 6 * r[x] + 4 * r[refl(x + 1, w)] + r[refl(x + 2, w)]) * (1.f / 16);
  });
  out.resize((size_t)w * h);
  parallel_for(h, [&](int y) {
    const float* a = t.data() + (size_t)refl(y - 2, h) * w; const float* b = t.data() + (size_t)refl(y - 1, h) * w;
    const float* c = t.data() + (size_t)y * w;
    const float* d = t.data() + (size_t)refl(y + 1, h) * w; const float* e = t.data() + (size_t)refl(y + 2, h) * w;
    float* o = out.data() + (size_t)y * w;
    for (int x = 0; x < w; x++) o[x] = (a[x] + 4 * b[x] + 6 * c[x] + 4 * d[x] + e[x]) * (1.f / 16);
  });
}

// Box blur of radius r (running sums), reflecting borders.
void box(std::vector<float>& img, int w, int h, int r, std::vector<float>* scratch = nullptr) {
  if (r <= 0) return;
  std::vector<float> local;
  std::vector<float>& t = scratch ? *scratch : local;
  if (t.size() < (size_t)w * h) t.resize((size_t)w * h);
  float inv = 1.f / (2 * r + 1);
  parallel_for(h, [&](int y) {
    const float* s = img.data() + (size_t)y * w;
    float* d = t.data() + (size_t)y * w;
    float acc = 0;
    for (int k = -r; k <= r; k++) acc += s[refl(k, w)];
    for (int x = 0; x < w; x++) { d[x] = acc * inv; acc += s[refl(x + r + 1, w)] - s[refl(x - r, w)]; }
  });
  int nb = (w + 63) / 64;
  parallel_for(nb, [&](int bi) {
    int x0 = bi * 64, x1 = std::min(w, x0 + 64), n = x1 - x0;
    float acc[64] = {};
    for (int k = -r; k <= r; k++) { const float* s = t.data() + (size_t)refl(k, h) * w + x0; for (int i = 0; i < n; i++) acc[i] += s[i]; }
    for (int y = 0; y < h; y++) {
      float* d = img.data() + (size_t)y * w + x0;
      const float* a = t.data() + (size_t)refl(y + r + 1, h) * w + x0;
      const float* b = t.data() + (size_t)refl(y - r, h) * w + x0;
      for (int i = 0; i < n; i++) { d[i] = acc[i] * inv; acc[i] += a[i] - b[i]; }
    }
  });
}

// --- pyramids for exposure fusion -----------------------------------------------------------
struct Plane { int w = 0, h = 0; std::vector<float> p; };

// Downsample by 2 with [1 4 6 4 1]/16 separable blur: computes only the kept even columns and even rows
// (4x less work and half the scratch buffer vs full blur5 + decimate, same arithmetic per kept pixel).
Plane pdown(const Plane& a, std::vector<float>* scratch = nullptr) {
  int ow = (a.w + 1) / 2, oh = (a.h + 1) / 2;
  std::vector<float> local;
  std::vector<float>& t = scratch ? *scratch : local;
  if (t.size() < (size_t)a.h * ow) t.resize((size_t)a.h * ow);
  parallel_for(a.h, [&](int y) {
    const float* r = a.p.data() + (size_t)y * a.w;
    float* d = t.data() + (size_t)y * ow;
    if (a.w < 5) {
      for (int x = 0; x < ow; x++) {
        int sx = 2 * x;
        d[x] = (r[refl(sx - 2, a.w)] + 4 * r[refl(sx - 1, a.w)] + 6 * r[sx] + 4 * r[refl(sx + 1, a.w)] + r[refl(sx + 2, a.w)]) * (1.f / 16);
      }
      return;
    }
    d[0] = (r[2] + 4 * r[1] + 6 * r[0] + 4 * r[1] + r[2]) * (1.f / 16);
    int x = 1;
    for (; 2 * x + 2 < a.w; x++) {
      int sx = 2 * x;
      d[x] = (r[sx - 2] + 4 * r[sx - 1] + 6 * r[sx] + 4 * r[sx + 1] + r[sx + 2]) * (1.f / 16);
    }
    for (; x < ow; x++) {
      int sx = 2 * x;
      d[x] = (r[refl(sx - 2, a.w)] + 4 * r[refl(sx - 1, a.w)] + 6 * r[sx] + 4 * r[refl(sx + 1, a.w)] + r[refl(sx + 2, a.w)]) * (1.f / 16);
    }
  });
  Plane o; o.w = ow; o.h = oh; o.p.resize((size_t)ow * oh);
  parallel_for(oh, [&](int y) {
    int sy = 2 * y;
    const float* r0 = t.data() + (size_t)refl(sy - 2, a.h) * ow;
    const float* r1 = t.data() + (size_t)refl(sy - 1, a.h) * ow;
    const float* r2 = t.data() + (size_t)sy * ow;
    const float* r3 = t.data() + (size_t)refl(sy + 1, a.h) * ow;
    const float* r4 = t.data() + (size_t)refl(sy + 2, a.h) * ow;
    float* out = o.p.data() + (size_t)y * ow;
    for (int x = 0; x < ow; x++) out[x] = (r0[x] + 4 * r1[x] + 6 * r2[x] + 4 * r3[x] + r4[x]) * (1.f / 16);
  });
  return o;
}

// Fused bilinear upsample + accumulate (sign = -1 for subtract, +1 for add): avoids full-size temporary planes.
template <int SIGN>
void accum_up(Plane& dst, const Plane& src) {
  int w = dst.w, h = dst.h, sw = src.w, sh = src.h;
  parallel_for(h, [&](int y) {
    int y0 = std::min(y >> 1, sh - 1), y1 = std::min(y0 + 1, sh - 1);
    bool odd_y = (y & 1) && y0 != y1;
    const float* r0 = src.p.data() + (size_t)y0 * sw;
    const float* r1 = src.p.data() + (size_t)y1 * sw;
    float* out = dst.p.data() + (size_t)y * w;
    int pairs = std::min(w / 2, sw - 1);
    if (!odd_y) {
      for (int k = 0; k < pairs; k++) {
        float v0 = r0[k], v1 = 0.5f * (v0 + r0[k + 1]);
        if constexpr (SIGN < 0) { out[2 * k] -= v0; out[2 * k + 1] -= v1; }
        else                    { out[2 * k] += v0; out[2 * k + 1] += v1; }
      }
      for (int x = 2 * pairs; x < w; x++) {
        int x0 = std::min(x >> 1, sw - 1), x1 = std::min(x0 + 1, sw - 1);
        float v = ((x & 1) && x0 != x1) ? 0.5f * (r0[x0] + r0[x1]) : r0[x0];
        if constexpr (SIGN < 0) out[x] -= v; else out[x] += v;
      }
    } else {
      for (int k = 0; k < pairs; k++) {
        float a0 = 0.5f * (r0[k] + r1[k]);
        float a1 = 0.25f * (r0[k] + r0[k + 1] + r1[k] + r1[k + 1]);
        if constexpr (SIGN < 0) { out[2 * k] -= a0; out[2 * k + 1] -= a1; }
        else                    { out[2 * k] += a0; out[2 * k + 1] += a1; }
      }
      for (int x = 2 * pairs; x < w; x++) {
        int x0 = std::min(x >> 1, sw - 1), x1 = std::min(x0 + 1, sw - 1);
        float v = ((x & 1) && x0 != x1) ? 0.25f * (r0[x0] + r0[x1] + r1[x0] + r1[x1]) : 0.5f * (r0[x0] + r1[x0]);
        if constexpr (SIGN < 0) out[x] -= v; else out[x] += v;
      }
    }
  });
}

// Blend two images with normalized weights through Laplacian pyramids.
// Element-wise passes over full planes in parallel (blocks of 64k): the same arithmetic per element, so the same
// result as one loop (2026-11-18: the fusion's full-size subtract, blend and add ran on one core).
template <class F> static void pfor_elems(size_t n, F f) {
  const size_t B = 65536;
  parallel_for((int)((n + B - 1) / B), [&](int k) { size_t a = (size_t)k * B, e = std::min(n, a + B); for (size_t i = a; i < e; i++) f(i); });
}

Plane fuse(Plane e1, Plane e2, Plane w1, int levels) {
  std::vector<Plane> L1, L2, W;
  std::vector<float> scratch;
  for (int l = 0; l < levels; l++) {
    W.push_back(w1);
    if (l == levels - 1) { L1.push_back(e1); L2.push_back(e2); break; }
    Plane d1 = pdown(e1, &scratch), d2 = pdown(e2, &scratch);
    accum_up<-1>(e1, d1);
    accum_up<-1>(e2, d2);
    L1.push_back(std::move(e1)); L2.push_back(std::move(e2));
    e1 = std::move(d1); e2 = std::move(d2);
    w1 = pdown(w1, &scratch);
  }
  std::vector<float>().swap(scratch);
  Plane acc;
  for (int l = levels - 1; l >= 0; l--) {
    Plane cur; cur.w = L1[l].w; cur.h = L1[l].h; cur.p.resize(L1[l].p.size());
    pfor_elems(cur.p.size(), [&](size_t i) { float a = W[l].p[i]; cur.p[i] = a * L1[l].p[i] + (1 - a) * L2[l].p[i]; });
    if (l < levels - 1) accum_up<1>(cur, acc);
    acc = std::move(cur);
  }
  return acc;
}

// Curves on [0, 1] as 64k-entry tables with linear interpolation (pow and exp per pixel were
// most of the finishing time).
struct Lut {
  static constexpr int N = 65536;
  std::vector<float> t;
  template <class F> explicit Lut(F f) : t(N + 1) { for (int i = 0; i <= N; i++) t[i] = (float)f((double)i / N); }
  inline float operator()(float x) const {
    x = clampf(x, 0, 1) * N;
    int i = std::min((int)x, N - 1);
    float f = x - i;
    return t[i] + (t[i + 1] - t[i]) * f;
  }
};
const Lut& srgb_lut() { static Lut l([](double x) { return x <= 0.0031308 ? 12.92 * x : 1.055 * std::pow(x, 1 / 2.4) - 0.055; }); return l; }
const Lut& gam_lut() { static Lut l([](double x) { return std::pow(x, 1 / 2.2); }); return l; }
const Lut& lin_lut() { static Lut l([](double x) { return std::pow(x, 2.2); }); return l; }
const Lut& wexp_lut() { static Lut l([](double e) { return std::exp(-(e - 0.5) * (e - 0.5) / (2 * 0.2 * 0.2)) + 1e-4; }); return l; }
inline float srgb(float x) { return srgb_lut()(x); }
inline float gam(float x) { return gam_lut()(x); }

// --- lens shading, illuminant estimate, colour matrix by illuminant -----------------------------
// Bilinear gain from a 17 x 13 table at mosaic position (px, py) of a w x h mosaic.
// win: the frame's part of the field (Params::lsc_win).
inline float lsc_gain(const std::vector<float>& t, int w, int h, float px, float py, const float* win) {
  float gx = clampf(win[0] + win[2] * (px + 0.5f) / w, 0, 1) * 16, gy = clampf(win[1] + win[3] * (py + 0.5f) / h, 0, 1) * 12;
  int x0 = std::min((int)gx, 15), y0 = std::min((int)gy, 11);
  float fx = gx - x0, fy = gy - y0;
  const float* r0 = &t[y0 * 17 + x0]; const float* r1 = r0 + 17;
  return (r0[0] * (1 - fx) + r0[1] * fx) * (1 - fy) + (r1[0] * (1 - fx) + r1[1] * fx) * fy;
}

// Monotone cubic Hermite (Fritsch-Carlson) spline along the sensor's calibrated Planckian locus,
// parameterized by mired (1e6 / K). Smoothly captures the true curve across wide gaps (such as
// 6513 K -> 2850 K in the stock tuning) without overshoot between closely spaced knots.
struct LocusSpline {
  std::vector<float> m, u, v, du, dv;
  bool valid = false;
  bool have_k = false;

  static void monotone_tangents(const std::vector<float>& x, const std::vector<float>& y, std::vector<float>& d) {
    size_t n = x.size();
    d.assign(n, 0.f);
    if (n < 2) return;
    std::vector<float> h(n - 1), s(n - 1);
    for (size_t i = 0; i + 1 < n; i++) {
      h[i] = std::max(x[i + 1] - x[i], 1e-4f);
      s[i] = (y[i + 1] - y[i]) / h[i];
    }
    d[0] = s[0];
    d[n - 1] = s[n - 2];
    for (size_t i = 1; i + 1 < n; i++) {
      if (s[i - 1] * s[i] <= 0.f) d[i] = 0.f;
      else {
        float w1 = 2.f * h[i] + h[i - 1], w2 = h[i] + 2.f * h[i - 1];
        d[i] = (w1 + w2) / (w1 / s[i - 1] + w2 / s[i]);
      }
    }
    // Endpoint slope clamping (prevents overshoot at ends)
    if (n > 2) {
      if (d[0] * s[0] <= 0.f) d[0] = 0.f;
      else if (std::abs(d[0]) > 3.f * std::abs(s[0])) d[0] = 3.f * s[0];
      if (d[n - 1] * s[n - 2] <= 0.f) d[n - 1] = 0.f;
      else if (std::abs(d[n - 1]) > 3.f * std::abs(s[n - 2])) d[n - 1] = 3.f * s[n - 2];
    }
  }

  void build(const Tuning& t) {
    size_t n = t.locus.size() / 2;
    if (n < 2) return;
    have_k = (t.cct.size() == n);
    struct Knot { float m, u, v; };
    std::vector<Knot> ks;
    ks.reserve(n);
    for (size_t i = 0; i < n; i++) {
      float rg = t.locus[2 * i], bg = t.locus[2 * i + 1];
      if (rg <= 0.f || bg <= 0.f) continue;
      float mk = have_k ? (1e6f / std::max(t.cct[i], 500.f)) : (float)i * 60.f;
      ks.push_back({mk, std::log2(rg), std::log2(bg)});
    }
    if (ks.size() < 2) return;
    std::sort(ks.begin(), ks.end(), [](const Knot& a, const Knot& b) { return a.m < b.m; });
    // Deduplicate knots that are practically identical in mired
    m.clear(); u.clear(); v.clear();
    for (const auto& k : ks) {
      if (!m.empty() && k.m - m.back() < 0.5f) continue;
      m.push_back(k.m); u.push_back(k.u); v.push_back(k.v);
    }
    if (m.size() < 2) return;
    monotone_tangents(m, u, du);
    monotone_tangents(m, v, dv);
    valid = true;
  }

  void eval(float mq, float& uo, float& vo, float* tu = nullptr, float* tv = nullptr) const {
    size_t n = m.size();
    mq = clampf(mq, m.front(), m.back());
    size_t i = 0;
    while (i + 2 < n && m[i + 1] < mq) i++;
    float h = std::max(m[i + 1] - m[i], 1e-4f);
    float s = clampf((mq - m[i]) / h, 0.f, 1.f);
    float s2 = s * s, s3 = s2 * s;
    float h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    uo = h00 * u[i] + h10 * h * du[i] + h01 * u[i + 1] + h11 * h * du[i + 1];
    vo = h00 * v[i] + h10 * h * dv[i] + h01 * v[i + 1] + h11 * h * dv[i + 1];
    if (tu && tv) {
      float dh00 = 6 * s2 - 6 * s, dh10 = 3 * s2 - 4 * s + 1, dh01 = -6 * s2 + 6 * s, dh11 = 3 * s2 - 2 * s;
      float gu = (dh00 * u[i] + dh10 * h * du[i] + dh01 * u[i + 1] + dh11 * h * du[i + 1]) / h;
      float gv = (dh00 * v[i] + dh10 * h * dv[i] + dh01 * v[i + 1] + dh11 * h * dv[i + 1]) / h;
      float len = std::hypot(gu, gv);
      if (len > 1e-6f) { *tu = gu / len; *tv = gv / len; }
      else { *tu = 0.7071f; *tv = -0.7071f; }
    }
  }
};

// Dual-illuminant mixed-light spatial WB grid (32x24). Active only when the scene contains two
// distinct illuminants separated by >= 100 mireds (e.g., 3000 K room + 6500 K window/monitor).
struct SpatialWb {
  static constexpr int W = 32, H = 24;
  bool active = false;
  float r[W * H], b[W * H];
  inline void sample(float fx, float fy, float& ro, float& bo) const {
    float gx = clampf(fx * W - 0.5f, 0.f, (float)(W - 1));
    float gy = clampf(fy * H - 0.5f, 0.f, (float)(H - 1));
    int x0 = std::min((int)gx, W - 2), y0 = std::min((int)gy, H - 2);
    float tx = gx - x0, ty = gy - y0;
    int i0 = y0 * W + x0, i1 = i0 + W;
    ro = (r[i0] * (1 - tx) + r[i0 + 1] * tx) * (1 - ty) + (r[i1] * (1 - tx) + r[i1 + 1] * tx) * ty;
    bo = (b[i0] * (1 - tx) + b[i0 + 1] * tx) * (1 - ty) + (b[i1] * (1 - tx) + b[i1 + 1] * tx) * ty;
  }
};

// The white balance core the preview uses too (camera-isp/awb, AWB-DESIGN.md; src/awb_core.* is a copy, kept equal
// by `make check-copies` there). HDRPLUS_AWB=legacy in the environment brings back the vote of 2026-11 on the cells
// before lens shading, for a side by side comparison of the same burst.
bool awb_legacy() { const char* e = std::getenv("HDRPLUS_AWB"); return e && !std::strcmp(e, "legacy"); }
bool awb_model(const Tuning& t, awbcore::Model& m) {
  awbcore::Tuning ct;
  ct.locus = t.locus; ct.fluorescent = t.fluo; ct.cct = t.cct; ct.strength = t.strength;
  return m.init(ct);
}

// Illuminant of the merged frame from its 32x24 zones. The core (awb_core) scores every illuminant on the sensor's
// calibrated locus, and a little off it towards green and magenta, by how much of the picture it makes neutral,
// with the lux index and the hardware CCT sensor as priors; the legacy path is the vote it replaced. Also detects
// mixed lighting (dual-illuminant) and optionally fills swb.
bool estimate_illuminant(const std::vector<v4f>& cells, int w2, int h2, const int cfa[4], const Tuning& t,
                         float lux, float hw_cct, float& u_out, float& v_out, float& k_out,
                         SpatialWb* swb = nullptr) {
  LocusSpline sp;
  sp.build(t);
  if (!sp.valid) return false;

  // Lux-index prior in mireds (matching stock trigger bands: <=170 bright outdoor, 190..280
  // overcast/office, 300..370 dim indoor/evening, >=380 very dark).
  float m_prior = 215.f, m_sig = 155.f, fluo_w = 0.65f;
  if (lux >= 0.f) {
    if (lux <= 170.f) {
      m_prior = 179.f; m_sig = 70.f; fluo_w = 0.25f;          // ~5600 K outdoor daylight
    } else if (lux < 280.f) {
      float f = (lux - 170.f) / 110.f;
      m_prior = 179.f + f * (238.f - 179.f);                   // 5600 K -> 4200 K
      m_sig = 70.f + f * (115.f - 70.f);
      fluo_w = 0.25f + f * (0.78f - 0.25f);
    } else {
      float f = clampf((lux - 280.f) / 100.f, 0.f, 1.f);
      m_prior = 238.f + f * (325.f - 238.f);                   // 4200 K -> 3080 K
      m_sig = 115.f + f * (120.f - 115.f);
      fluo_w = 0.78f - f * (0.78f - 0.45f);
    }
  }
  const bool have_hw_cct = (hw_cct > 1500.f && hw_cct < 15000.f);
  const float m_hw = have_hw_cct ? (1e6f / hw_cct) : m_prior;

  struct Cand { float u, v, tu, tv, m, w; bool fluo; };
  std::vector<Cand> cand;
  const float m_lo = sp.m.front(), m_hi = sp.m.back();
  const int nsteps = std::max(16, (int)std::ceil((m_hi - m_lo) / 8.f));
  cand.reserve((size_t)nsteps + 1 + t.fluo.size() / 2);
  for (int i = 0; i <= nsteps; i++) {
    float mq = m_lo + (m_hi - m_lo) * (float)i / (float)nsteps;
    float cu, cv, tu, tv;
    sp.eval(mq, cu, cv, &tu, &tv);
    float w = 1.f;
    if (sp.have_k) {
      float dm = (mq - m_prior) / m_sig;
      w = 0.15f + 0.85f * std::exp(-0.5f * dm * dm);
      if (have_hw_cct) {
        float dh = (mq - m_hw) / 55.f;
        w *= (0.25f + 0.75f * std::exp(-0.5f * dh * dh));
      }
    }
    cand.push_back({cu, cv, tu, tv, mq, w, false});
  }
  // Fluorescent points off the daylight locus (around ~3500..4200 K)
  for (size_t i = 0; i + 1 < t.fluo.size(); i += 2) {
    float rg = t.fluo[i], bg = t.fluo[i + 1];
    if (rg <= 0.f || bg <= 0.f) continue;
    float fu = std::log2(rg), fv = std::log2(bg);
    // Find closest mired on the Planckian spline for tangent & CCT
    float best_d = 1e9f, fm = 250.f, ftu = 0.7071f, ftv = -0.7071f;
    for (const Cand& c : cand) {
      if (c.fluo) continue;
      float d = (fu - c.u) * (fu - c.u) + (fv - c.v) * (fv - c.v);
      if (d < best_d) { best_d = d; fm = c.m; ftu = c.tu; ftv = c.tv; }
    }
    float w = fluo_w;
    if (have_hw_cct) {
      float dh = (fm - m_hw) / 65.f;
      w *= (0.35f + 0.65f * std::exp(-0.5f * dh * dh));
    }
    cand.push_back({fu, fv, ftu, ftv, fm, w, true});
  }

  // 64x64 log2 chromaticity histogram (STEP = 0.0625, covering [-2.5, +1.5])
  // Built from a 32x24 spatial zone grid (matching the Spectra 680 IFE's 768-zone layout) so
  // bright localized self-luminous regions (monitors, TVs, light bulbs, windows) cannot outvote
  // the diffuse room-lit surfaces across the rest of the frame.
  constexpr int NB = 64; constexpr float MIN = -2.5f, STEP = 0.0625f;
  constexpr int ZX = SpatialWb::W, ZY = SpatialWb::H;
  std::vector<float> hist(NB * NB, 0.f);
  float zone_u[ZX * ZY], zone_v[ZX * ZY];
  bool zone_ok[ZX * ZY] = {};
  uint64_t total = 0; double wtotal = 0;
  std::vector<awbcore::Sample> samples;   // one per zone: log2 R/G, log2 B/G, weight, green level
  samples.reserve(ZX * ZY);
  const bool indoor = (lux >= 250.f);
  const bool outdoor_bright = (lux >= 0.f && lux < 210.f);
  // Indoors, exclude self-luminous displays/bulbs (mx > 0.65) which emit 6500 K light in a 3000 K room
  const float max_luma = indoor ? 0.65f : 0.90f;

  for (int zy = 0; zy < ZY; zy++) {
    int y0 = zy * h2 / ZY, y1 = std::max(y0 + 1, (zy + 1) * h2 / ZY);
    for (int zx = 0; zx < ZX; zx++) {
      int x0 = zx * w2 / ZX, x1 = std::max(x0 + 1, (zx + 1) * w2 / ZX);
      double sr = 0, sg = 0, sb = 0; int cnt = 0;
      for (int y = y0; y < y1; y += 3) {
        for (int x = x0; x < x1; x += 3) {
          v4f v = cells[(size_t)y * w2 + x];
          float c[3] = {0, 0, 0}; int ng = 0;
          for (int l = 0; l < 4; l++) { c[cfa[l]] += v[l]; if (cfa[l] == 1) ng++; }
          float r = c[0], g = c[1] / (float)ng, bl = c[2];
          float mx = std::max(r, std::max(g, bl));
          if (mx >= max_luma || g < 0.025f || r < 0.005f || bl < 0.005f) continue;
          sr += r; sg += g; sb += bl; cnt++;
        }
      }
      if (cnt < 8) continue;
      float r = (float)(sr / cnt), g = (float)(sg / cnt), bl = (float)(sb / cnt);
      float u = std::log2(r / g), v = std::log2(bl / g);
      zone_u[zy * ZX + zx] = u; zone_v[zy * ZX + zx] = v; zone_ok[zy * ZX + zx] = true;
      // Bounded sublinear brightness weight: bright neutral objects slightly outvote dark shadows,
      // but a bright screen/highlight is capped at 0.35 so it can never dominate the whole frame.
      float wgt = std::sqrt(clampf(g, 0.025f, 0.35f));
      samples.push_back({u, v, wgt, g});
      // Memory-color protection: down-weight upper-frame bright blue sky and strong green foliage
      if (outdoor_bright && zy < (int)(ZY * 0.33f) && v > u + 0.35f) wgt *= 0.25f;
      if (u < -0.55f && v < -0.55f) wgt *= 0.25f;

      int xi = (int)clampf((u - MIN) / STEP, 0.f, (float)(NB - 1));
      int yi = (int)clampf((v - MIN) / STEP, 0.f, (float)(NB - 1));
      hist[yi * NB + xi] += wgt;
      total += (uint64_t)cnt; wtotal += wgt;
    }
  }
  LOG("illuminant vote: %llu usable cells across 32x24 zones (lux %.0f, hw_cct %.0f, max_luma %.2f)",
      (unsigned long long)total, lux, hw_cct, max_luma);

  auto use_fallback = [&](const char* why) {
    float mf = have_hw_cct ? m_hw : m_prior;
    sp.eval(mf, u_out, v_out);
    k_out = sp.have_k ? (1e6f / clampf(mf, m_lo, m_hi)) : 5000.f;
    LOG("illuminant fallback (%s): %.0f K, R/G %.3f B/G %.3f", why, k_out, std::exp2(u_out), std::exp2(v_out));
    return true;
  };
  if (total < 400 || wtotal <= 0.0) return use_fallback("too few cells");

  // Tighter Gaussian kernel (sigma = 0.14 log2) prevents adjacent saturated colours from pulling the peak
  const float sigma = 0.14f, inv2s2 = 1.f / (2.f * sigma * sigma), cutoff = 5.f * sigma * sigma;
  struct Bin { float u, v, n; };
  std::vector<Bin> bins;
  bins.reserve(256);
  for (int y = 0; y < NB; y++) for (int x = 0; x < NB; x++)
    if (hist[y * NB + x] > 0.f) bins.push_back({MIN + (x + 0.5f) * STEP, MIN + (y + 0.5f) * STEP, hist[y * NB + x]});

  // The primary illuminant: where it is (prim_u, prim_v), its mired, and the weight near it (ws)
  float prim_u = 0.f, prim_v = 0.f, prim_m = 0.f, ws = 0.f;
  bool have_prim = false;
  awbcore::Model model;
  if (!awb_legacy() && awb_model(t, model)) {
    awbcore::Scene scene;
    scene.luxValid = lux >= 0.f;
    scene.luxIndex = lux;
    // camera.mjs passes --cct only while the sensor is uncovered and fresh; its lux reading does not come along
    scene.ambientValid = hw_cct >= 1800.f && hw_cct <= 12000.f;
    scene.ambientKelvin = hw_cct;
    scene.ambientLux = 100.f;
    const awbcore::Estimate e = model.estimate(samples, scene);
    if (!e.valid) {
      const float mp = model.priorMired(scene);
      model.point(mp, 0.f, u_out, v_out);
      k_out = 1e6f / mp;
      LOG("illuminant: nothing neutral in the picture, the likely light for this scene instead: %.0f K, R/G %.3f B/G %.3f",
          k_out, std::exp2(u_out), std::exp2(v_out));
      return true;
    }
    prim_u = u_out = e.u; prim_v = v_out = e.v; prim_m = e.mired;
    k_out = 1e6f / e.mired;
    for (const Bin& b : bins) {
      float du = b.u - prim_u, dv = b.v - prim_v, d2 = du * du + dv * dv;
      if (d2 < cutoff) ws += b.n * std::exp(-d2 * inv2s2);
    }
    have_prim = true;
    LOG("illuminant: %.0f K, tint %+.3f, R/G %.3f B/G %.3f; neutral share %.2f, confidence %.2f, runner-up %.2f",
        k_out, e.tint, std::exp2(u_out), std::exp2(v_out), e.share, e.confidence, e.runnerUp);
  }
  if (!have_prim) {
    float best_s = -1.f; const Cand* best = nullptr;
    for (const Cand& c : cand) {
      float sc = 0.f;
      for (const Bin& b : bins) {
        float du = b.u - c.u, dv = b.v - c.v, d2 = du * du + dv * dv;
        if (d2 < cutoff) sc += b.n * std::exp(-d2 * inv2s2);
      }
      sc *= c.w;
      if (sc > best_s) { best_s = sc; best = &c; }
    }
    if (!best) return use_fallback("no candidate");

    float cu = 0.f, cv = 0.f;
    for (const Bin& b : bins) {
      float du = b.u - best->u, dv = b.v - best->v, d2 = du * du + dv * dv;
      if (d2 < cutoff) { float wgt = b.n * std::exp(-d2 * inv2s2); ws += wgt; cu += wgt * b.u; cv += wgt * b.v; }
    }
    float share = (float)(ws / wtotal);
    LOG("illuminant vote: best candidate %.0f K%s R/G %.3f B/G %.3f, neutral share %.3f",
        sp.have_k ? (1e6f / best->m) : 0.f, best->fluo ? " (fluo)" : "",
        std::exp2(best->u), std::exp2(best->v), share);
    if (share < 0.03f) return use_fallback("low neutral share");

    cu /= ws; cv /= ws;
    // Decompose centroid offset into along-locus (Kelvin) and perpendicular-to-locus (Duv tint).
    // Allow modest along-locus refinement, but tightly clamp off-locus Duv to prevent green/magenta casts.
    float du = cu - best->u, dv = cv - best->v;
    float along = clampf(0.5f * (du * best->tu + dv * best->tv), -0.15f, 0.15f);
    float perp  = clampf(0.35f * (-du * best->tv + dv * best->tu), -0.06f, 0.06f);
    u_out = best->u + along * best->tu - perp * best->tv;
    v_out = best->v + along * best->tv + perp * best->tu;
    k_out = sp.have_k ? (1e6f / best->m) : 0.f;
    prim_u = best->u; prim_v = best->v; prim_m = best->m;
    LOG("illuminant vote: %.0f%% near-neutral (multi-cue), R/G %.3f B/G %.3f (~%.0f K)",
        100.0 * share, std::exp2(u_out), std::exp2(v_out), k_out);
  }

  // Dual-illuminant mixed-light detection: look for a strong secondary Planckian mode >= 100 mireds
  // away from the primary illuminant (e.g., 3000 K indoor room + 6000 K window/display). If present,
  // build a heavily smoothed 32x24 spatial WB offset field (max 30% local blend, zero halos).
  if (swb && sp.have_k) {
    float sec_s = -1.f; const Cand* sec = nullptr;
    for (const Cand& c : cand) {
      if (c.fluo || std::abs(c.m - prim_m) < 100.f) continue;
      float sc = 0.f;
      for (const Bin& b : bins) {
        float du = b.u - c.u, dv = b.v - c.v, d2 = du * du + dv * dv;
        if (d2 < cutoff) sc += b.n * std::exp(-d2 * inv2s2);
      }
      if (sc > sec_s) { sec_s = sc; sec = &c; }
    }
    if (sec && sec_s > 0.15f * (float)ws && sec_s / wtotal >= 0.06f) {
      float z_du[ZX * ZY] = {}, z_dv[ZX * ZY] = {};
      float d_u = sec->u - prim_u, d_v = sec->v - prim_v;
      int n_sec = 0;
      for (int i = 0; i < ZX * ZY; i++) {
        if (!zone_ok[i]) continue;
        float d1 = (zone_u[i] - prim_u) * (zone_u[i] - prim_u) + (zone_v[i] - prim_v) * (zone_v[i] - prim_v);
        float d2 = (zone_u[i] - sec->u) * (zone_u[i] - sec->u) + (zone_v[i] - sec->v) * (zone_v[i] - sec->v);
        if (d2 < cutoff && d2 < d1) {
          float w2 = std::exp(-d2 * inv2s2) * 0.30f;   // gentle max 30% local shift
          z_du[i] = w2 * d_u; z_dv[i] = w2 * d_v;
          n_sec++;
        }
      }
      if (n_sec >= 24) {
        // 4 passes of 3x3 box blur on the 32x24 grid -> ultra-smooth, halo-free spatial transition
        float tmp_u[ZX * ZY], tmp_v[ZX * ZY];
        for (int pass = 0; pass < 4; pass++) {
          for (int zy = 0; zy < ZY; zy++) {
            for (int zx = 0; zx < ZX; zx++) {
              float su = 0, sv = 0; int cn = 0;
              for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
                int nx = std::clamp(zx + dx, 0, ZX - 1), ny = std::clamp(zy + dy, 0, ZY - 1);
                su += z_du[ny * ZX + nx]; sv += z_dv[ny * ZX + nx]; cn++;
              }
              tmp_u[zy * ZX + zx] = su / cn; tmp_v[zy * ZX + zx] = sv / cn;
            }
          }
          std::copy(tmp_u, tmp_u + ZX * ZY, z_du);
          std::copy(tmp_v, tmp_v + ZX * ZY, z_dv);
        }
        for (int i = 0; i < ZX * ZY; i++) {
          swb->r[i] = std::exp2(-z_du[i]);
          swb->b[i] = std::exp2(-z_dv[i]);
        }
        swb->active = true;
        LOG("mixed light detected: primary %.0f K + secondary %.0f K (%d zones), spatial WB active",
            1e6f / prim_m, 1e6f / sec->m, n_sec);
      }
    }
  }
  return true;
}

// Colour temperature of an illuminant (R/G, B/G): closest point on the curved mired spline.
float illuminant_kelvin(const Tuning& t, float u, float v) {
  LocusSpline sp;
  sp.build(t);
  if (!sp.valid || !sp.have_k) return 0.f;
  float best_d = 1e9f, best_m = 200.f;
  const float m_lo = sp.m.front(), m_hi = sp.m.back();
  const int nsteps = 80;
  for (int i = 0; i <= nsteps; i++) {
    float mq = m_lo + (m_hi - m_lo) * (float)i / (float)nsteps;
    float pu, pv;
    sp.eval(mq, pu, pv);
    float d = (u - pu) * (u - pu) + (v - pv) * (v - pv);
    if (d < best_d) { best_d = d; best_m = mq; }
  }
  return 1e6f / best_m;
}

// CCM for an illuminant temperature: linear in mired between the tuning's matrices.
bool ccm_for_kelvin(const Tuning& t, float K, float out[9]) {
  if (t.ccms.empty() || K <= 0) return false;
  const auto& c = t.ccms;
  if (K <= c.front().k) { std::copy(c.front().m, c.front().m + 9, out); return true; }
  if (K >= c.back().k) { std::copy(c.back().m, c.back().m + 9, out); return true; }
  for (size_t i = 0; i + 1 < c.size(); i++) {
    if (K <= c[i + 1].k) {
      float m0 = 1e6f / c[i].k, m1 = 1e6f / c[i + 1].k, m = 1e6f / K;
      float f = m1 != m0 ? clampf((m - m0) / (m1 - m0), 0, 1) : 0;
      for (int j = 0; j < 9; j++) out[j] = c[i].m[j] + f * (c[i + 1].m[j] - c[i].m[j]);
      return true;
    }
  }
  return false;
}
}  // namespace

// Local tone mapping on luminance (linear RGB in, display RGB out, in place): two synthetic
// exposures, one that keeps the 99.7th percentile below white and one brighter for the shadows,
// blended with Mertens weights on a Laplacian pyramid. isp: the input came from the camera ISP's
// 8-bit frames (already coloured), so the finishing curve is lighter.
// Piecewise linear lookup of the stock output curve (257 points over linear 0..1).
static inline float curve_at(const std::vector<float>& c, float x) {
  x = clampf(x, 0.f, 1.f) * 256.f;
  int i = std::min(255, (int)x);
  return c[i] + (x - i) * (c[i + 1] - c[i]);
}

// Local gain in stops for a local brightness L (display-encoded, 0..1), the shape of a stock-style
// local tone map curve (board #116): shadows lifted up to +2 EV, fading out by a third of white;
// mid-tones untouched up to 0.72; highlights pulled down up to -1.15 EV at white. Our own smooth
// parametric form; the numbers are the curve's end points and knees, not a copied table.
static inline float ltm_curve_ev(float L) {
  const float L0 = 0.34f, L1 = 0.72f;
  if (L < L0) { float t = 1.f - L / L0; return 2.f * t * t; }
  if (L > L1) { float t = (L - L1) / (1.f - L1); return -1.15f * t * t; }
  return 0.f;
}

// Edge-aware base layer of a plane: the fast guided filter (He and Sun 2015) of the plane by
// itself, computed at 1/s scale (radius r there) and applied at full scale, so edges stay sharp
// in the base (no halos at the scale of the gain changes).
static std::vector<float> guided_base(const std::vector<float>& I, int w, int h, int s, int r, float eps) {
  int ws = (w + s - 1) / s, hs = (h + s - 1) / s;
  std::vector<float> Is((size_t)ws * hs);
  parallel_for(hs, [&](int y) {
    for (int x = 0; x < ws; x++) {
      float acc = 0; int n = 0;
      for (int j = y * s; j < std::min(h, (y + 1) * s); j++)
        for (int i = x * s; i < std::min(w, (x + 1) * s); i++) { acc += I[(size_t)j * w + i]; n++; }
      Is[(size_t)y * ws + x] = acc / n;
    }
  });
  std::vector<float> mI = Is, mII((size_t)ws * hs);
  for (size_t i = 0; i < Is.size(); i++) mII[i] = Is[i] * Is[i];
  box(mI, ws, hs, r); box(mII, ws, hs, r);
  std::vector<float> A((size_t)ws * hs), B((size_t)ws * hs);
  for (size_t i = 0; i < Is.size(); i++) {
    float var = std::max(0.f, mII[i] - mI[i] * mI[i]);
    A[i] = var / (var + eps); B[i] = mI[i] - A[i] * mI[i];
  }
  box(A, ws, hs, r); box(B, ws, hs, r);
  std::vector<float> q((size_t)w * h);
  parallel_for(h, [&](int y) {
    float fy = clampf((y + 0.5f) / s - 0.5f, 0, hs - 1);
    int y0 = (int)fy, y1 = std::min(y0 + 1, hs - 1); float ty = fy - y0;
    for (int x = 0; x < w; x++) {
      float fx = clampf((x + 0.5f) / s - 0.5f, 0, ws - 1);
      int x0 = (int)fx, x1 = std::min(x0 + 1, ws - 1); float tx = fx - x0;
      size_t a = (size_t)y0 * ws, b = (size_t)y1 * ws;
      float av = (A[a + x0] * (1 - tx) + A[a + x1] * tx) * (1 - ty) + (A[b + x0] * (1 - tx) + A[b + x1] * tx) * ty;
      float bv = (B[a + x0] * (1 - tx) + B[a + x1] * tx) * (1 - ty) + (B[b + x0] * (1 - tx) + B[b + x1] * tx) * ty;
      q[(size_t)y * w + x] = av * I[(size_t)y * w + x] + bv;
    }
  });
  return q;
}

static void tone_map(std::vector<float>& rgb, int w, int h, const Params& p, bool isp, double t0,
                     std::vector<float>* hr = nullptr) {
  // The stock output curve (IPE gamma15 of the lux band) replaces the sRGB encoding and the S-curve: stock builds
  // its contrast into this table (darker toe, lifted mid-tones, soft shoulder). Raw path only; ISP frames are
  // already encoded.
  std::vector<float> stock;
  if (!isp && p.stock_curve && p.has_tun) stock = curve_for(p.tun, p.lux);
  if (!stock.empty()) LOG("output curve: stock IPE gamma, lux %.0f", p.lux);
  // Saturation after the curve. The stock colour matrices desaturate in dim light to hide single-frame chroma noise;
  // a merged burst has less noise, so dim light gets more saturation back: 1.15 up to lux index 250, 1.3 from 350.
  // Against an iPhone 18 Pro shot of a lamp-lit room (lux index 338): wall 0.31 -> 0.35 (iPhone 0.38), tile 0.25 ->
  // 0.28 (0.28), whole frame 0.224 -> 0.248 (0.242); board #92, 2026-11-07. Daylight not compared yet.
  const float sat = p.sat >= 0 ? p.sat : 1.15f + 0.15f * clampf((p.lux - 250.f) / 100.f, 0.f, 1.f);
  if (!isp) LOG("saturation %.2f", sat);
  // --- local tone mapping on luminance ---
  Plane Y; Y.w = w; Y.h = h; Y.p.resize((size_t)w * h);
  parallel_for(h, [&](int y) {
    const float* s = rgb.data() + (size_t)y * w * 3;
    for (int x = 0; x < w; x++, s += 3) Y.p[(size_t)y * w + x] = 0.2126f * s[0] + 0.7152f * s[1] + 0.0722f * s[2];
  });
  std::vector<float> sub; double lsum = 0;
  for (size_t i = 0; i < Y.p.size(); i += 61) { sub.push_back(Y.p[i]); lsum += std::log(Y.p[i] + 1e-4); }
  LOG("stage tm luma    %.3f s", now_s() - t0);
  std::sort(sub.begin(), sub.end());
  float p997 = sub[(size_t)(sub.size() * 0.997)];
  // ISP frames: the burst was shot one stop under the preview's exposure, so give back at most
  // a little over that stop (the camera's auto exposure already chose the brightness)
  float gs = clampf(0.92f / std::max(p997, 1e-4f), 1.f, isp ? 2.4f : 64.f) * std::pow(2.f, p.ev);
  float key = (float)std::exp(lsum / sub.size()) * gs;
  float rmax = p.night ? 10.f : isp ? 4.f : 5.f;
  float ratio = clampf((p.night ? 0.16f : 0.14f) / std::max(key, 1e-5f), 1.f, rmax);
  float gl = gs * ratio;
  LOG("tone: p99.7 %.4f gain %.2f key %.4f long x%.2f", p997, gs, key, ratio);
  int levels = 1; for (int s = std::min(w, h); s > 24 && levels < 9; s /= 2) levels++;
  Plane F;
  if (p.ltm == 1 && !isp) {
    // Local gain curve (--ltm curve): the base layer of log2 luminance (after the global gain) sets each pixel's
    // local brightness; the curve gives the stops to add there. Detail rides on the base unchanged. Strength by
    // light level as the stock module's: a little over full in good light, full in normal light, fading out in
    // the dark (lux index 400 to 510), where lifting the shadows only shows noise; night mode keeps half.
    float st = p.ltm_strength >= 0 ? p.ltm_strength
             : p.lux < 0 ? 1.f : p.lux <= 180 ? 1.1f : p.lux <= 400 ? 1.f : clampf((510.f - p.lux) / 110.f, 0.f, 1.f);
    if (p.night && p.ltm_strength < 0) st = std::max(st, 0.5f);
    std::vector<float> L((size_t)w * h);
    parallel_for(h, [&](int y) {
      for (int x = 0; x < w; x++) { size_t i = (size_t)y * w + x; L[i] = std::log2(std::max(Y.p[i] * gs, 1e-5f)); }
    });
    int s = std::max(2, std::min(w, h) / 384), r = std::max(4, std::min(w, h) / (24 * s));
    std::vector<float> base = guided_base(L, w, h, s, r, 0.25f);   // eps: half a stop squared
    F.w = w; F.h = h; F.p.resize((size_t)w * h);
    parallel_for(h, [&](int y) {
      for (int x = 0; x < w; x++) {
        size_t i = (size_t)y * w + x;
        float lb = gam(clampf(std::exp2(base[i]), 0.f, 1.f));
        float ev = st * ltm_curve_ev(lb);
        // detail above the base, in stops, scaled by --ltm-detail (1 = as shot); only where the signal is
        // above the noise floor, so flat dark areas are not sharpened into grain
        float det = (p.ltm_detail - 1.f) * (L[i] - base[i]) * clampf((base[i] + 9.f) / 3.f, 0.f, 1.f);
        F.p[i] = gam(Y.p[i] * gs * std::exp2(ev + det));
      }
    });
    gl = gs * 4.f;                 // the gain cap below: +2 EV is the most the curve gives
    LOG("ltm curve: strength %.2f, base scale 1/%d radius %d", st, s, r);
  } else {
    Plane e1 = Y, e2 = Y, w1 = Y;
    parallel_for(h, [&](int y) {
      for (int x = 0; x < w; x++) {
        size_t i = (size_t)y * w + x;
        float a = gam(Y.p[i] * gs), c = gam(Y.p[i] * gl);
        e1.p[i] = a; e2.p[i] = c;
        float wa = wexp_lut()(a), wc = wexp_lut()(c);
        w1.p[i] = wa / (wa + wc);
      }
    });
    LOG("stage tm exps    %.3f s", now_s() - t0);
    F = fuse(std::move(e1), std::move(e2), std::move(w1), levels);
  }
  LOG("stage tm fused   %.3f s", now_s() - t0);
  parallel_for(h, [&](int y) {
    float* d = rgb.data() + (size_t)y * w * 3;
    for (int x = 0; x < w; x++, d += 3) {
      size_t i = (size_t)y * w + x;
      float lin = lin_lut()(F.p[i]);
      float gain = lin / std::max(Y.p[i], 1e-6f);
      gain = std::min(gain, gl * 1.2f);
      float r = d[0] * gain, gg = d[1] * gain, bb = d[2] * gain;
      float lpre = 0.2126f * r + 0.7152f * gg + 0.0722f * bb;   // display-linear, 1 = SDR white (Ultra HDR)
      float mx = std::max(r, std::max(gg, bb));
      if (mx > 1) {   // soft highlight roll-off toward white, keeps hue from shifting hard
        float l = 0.2126f * r + 0.7152f * gg + 0.0722f * bb, t = std::min(1.f, (mx - 1) / mx);
        r += (l - r) * t; gg += (l - gg) * t; bb += (l - bb) * t;
      }
      // sRGB, then a mild S-curve for contrast
      float o[3];
      if (!stock.empty()) {
        o[0] = curve_at(stock, r); o[1] = curve_at(stock, gg); o[2] = curve_at(stock, bb);
      } else {
        o[0] = srgb(r); o[1] = srgb(gg); o[2] = srgb(bb);
        // the ISP's frames already have their contrast and colour: a lighter curve, no extra saturation
        for (float& v : o) { v = std::max(0.f, (v - 0.012f) / 0.988f); float s = v * v * (3 - 2 * v); v = v + (isp ? 0.15f : 0.35f) * (s - v); }
      }
      if (!isp) {
        float l = 0.299f * o[0] + 0.587f * o[1] + 0.114f * o[2];
        for (float& v : o) v = l + sat * (v - l);
      }
      d[0] = o[0]; d[1] = o[1]; d[2] = o[2];
      if (hr && gs <= 4.f) {   // a scene lifted more than 2 stops has no highlights to show, only noise
        // how much brighter the scene is than what the SDR curve shows: highlights the curve's shoulder and the
        // roll-off compressed. Only boosts (the HDR rendition keeps the SDR shadows and mid-tones).
        float sl = 0.2126f * lin_lut()(clampf(o[0], 0, 1)) + 0.7152f * lin_lut()(clampf(o[1], 0, 1)) + 0.0722f * lin_lut()(clampf(o[2], 0, 1));
        (*hr)[i] = clampf((lpre + 0.015625f) / (sl + 0.015625f), 1.f, 8.f);
      }
    }
  });
  LOG("tone map %.3f s (levels %d)", now_s() - t0, levels);
}

Image8 finish(const Burst& b, std::vector<v4f>& merged, const Noise& nz, const Params& p, int nframes) {
  double t0 = now_s();
  int w = b.w2 * 2, h = b.h2 * 2;
  std::vector<float> rgb, hr;
  if (b.bayer) {
    const int* cfa = b.meta.cfa;
    if (g_verbose) { double a[4] = {0,0,0,0}; for (const v4f& v : merged) for (int l = 0; l < 4; l++) a[l] += v[l]; for (double& x : a) x /= merged.size(); LOG("merged lane means %.4f %.4f %.4f %.4f cfa %d%d%d%d", a[0], a[1], a[2], a[3], cfa[0], cfa[1], cfa[2], cfa[3]); }
    // lens shading from the tuning (raw frames have none): gains per colour at each pixel
    // With --lux and lux-keyed tables (make_tuning.py --lux): the stock table for this light
    // level, which flattens the corner gains in the dark instead of amplifying corner noise. The
    // tables also depend on the illuminant: the first pass uses 5000 K, and the shading is redone
    // once the illuminant is known.
    std::vector<v4f> lsc_cells;
    const std::vector<v4f>* mrg = &merged;
    std::vector<float> lux_tab[3];
    const bool lux_lsc = p.has_tun && p.lux >= 0 && lsc_for(p.tun, p.lux, 5000.f, lux_tab);
    auto apply_lsc = [&](const std::vector<float>* T) {
      lsc_cells = merged;
      parallel_for(b.h2, [&](int y) {
        for (int x = 0; x < b.w2; x++) {
          v4f& v = lsc_cells[(size_t)y * b.w2 + x];
          for (int l = 0; l < 4; l++) v[l] *= lsc_gain(T[cfa[l]], w, h, 2.f * x + (l & 1), 2.f * y + (l >> 1), p.lsc_win);
        }
      });
      mrg = &lsc_cells;
    };
    if (lux_lsc) {
      apply_lsc(lux_tab);
      LOG("lens shading for lux index %.0f: corner R %.2f G %.2f B %.2f", p.lux, lux_tab[0][0], lux_tab[1][0], lux_tab[2][0]);
    } else if (p.has_tun && p.tun.has_lsc) {
      apply_lsc(p.tun.lsc);
    }
    const std::vector<v4f>& merged_c = *mrg;
    STAGE("lsc");
    // white balance: explicit, else the tuning's illuminant vote, else DNG as-shot, else grey
    // world on mid-tone cells
    float wb[3];
    float ccm_t[9]; bool have_ccm_t = false;
    float ill_u = 0, ill_v = 0;
    float est_k = 0.f;
    SpatialWb swb;
    if (p.wb[0] > 0) {
      std::copy(p.wb, p.wb + 3, wb);
      // a manual preset names its colour temperature: the CCM (and the lens shading) follow it as they
      // do after the illuminant vote, instead of the tuning's default matrix
      if (p.kelvin > 0 && p.has_tun) {
        if (p.lux >= 0 && !p.tun.ccm_lux.empty()) { Tuning tl; tl.ccms = ccms_for_lux(p.tun, p.lux); have_ccm_t = ccm_for_kelvin(tl, p.kelvin, ccm_t); }
        else have_ccm_t = ccm_for_kelvin(p.tun, p.kelvin, ccm_t);
        LOG("manual white balance, %.0f K", p.kelvin);
        if (lux_lsc) {
          std::vector<float> tk[3];
          if (lsc_for(p.tun, p.lux, p.kelvin, tk) && (tk[0] != lux_tab[0] || tk[2] != lux_tab[2])) apply_lsc(tk);
        }
      }
    }
    // The illuminant is estimated on the cells after lens shading, the space the stock grey points are calibrated
    // in and the one the preview's statistics are in since libcamera 0.7.2-19 (board #51), so the photo takes the
    // white point the preview showed. History, and still what HDRPLUS_AWB=legacy does: the vote of 2026-11 ran on
    // the cells before lens shading, the space of the simple IPA's statistics then.
    // the white point the preview showed. On the corrected cells the stock tables' colour shading (red up to 13%
    // higher off centre) moved a yellow wall closer to the locus than the room's white things: 3521 K against the
    // preview's 4250 K, and a cyan blanket next to an iPhone reference (board #92, 2026-11-07).
    else if (p.has_tun && !p.tun.locus.empty() && estimate_illuminant(awb_legacy() ? merged : merged_c, b.w2, b.h2, cfa, p.tun, p.lux, p.cct, ill_u, ill_v, est_k, &swb)) {
      awbcore::Model wbm;
      const bool core = !awb_legacy() && awb_model(p.tun, wbm);
      // the core reports the true colour temperature; the legacy spline is keyed by the tuning's labels
      float K = core ? est_k : illuminant_kelvin(p.tun, ill_u, ill_v);
      if (K <= 0.f) K = est_k;
      // Perceptual partial adaptation: full correction from 4800 K up, easing to tun.strength at
      // 2600 K and below. Interpolate along the locus toward D65 (NOT toward raw sensor green 0,0)
      // so warm tungsten rooms retain clean golden warmth with zero greenish cast!
      float st = K > 0.f ? 1.f - (1.f - p.tun.strength) * clampf((4800.f - K) / 2200.f, 0.f, 1.f) : p.tun.strength;
      float eff_u = ill_u, eff_v = ill_v;
      if (core) {
        // the same partial adaptation as the preview: warm light keeps a little of its colour, along the locus only
        float gr, gb;
        wbm.gains(ill_u, ill_v, gr, gb);
        eff_u = -std::log2(gr); eff_v = -std::log2(gb);
      } else if (st < 0.999f) {
        LocusSpline sp; sp.build(p.tun);
        if (sp.valid && sp.have_k) {
          float u_ref, v_ref;
          sp.eval(1e6f / 5500.f, u_ref, v_ref);
          eff_u = u_ref + st * (ill_u - u_ref);
          eff_v = v_ref + st * (ill_v - v_ref);
        } else {
          eff_u = st * ill_u; eff_v = st * ill_v;
        }
      }
      wb[0] = clampf(std::exp2(-eff_u), 0.4f, 6.f); wb[1] = 1; wb[2] = clampf(std::exp2(-eff_v), 0.4f, 6.f);
      LOG("white balance strength %.2f (eff R/G %.3f B/G %.3f)", st, std::exp2(eff_u), std::exp2(eff_v));
      if (p.lux >= 0 && !p.tun.ccm_lux.empty()) {
        Tuning tl; tl.ccms = ccms_for_lux(p.tun, p.lux);
        have_ccm_t = ccm_for_kelvin(tl, K, ccm_t);
        LOG("ccm for lux index %.0f: diagonal %.2f %.2f %.2f", p.lux, ccm_t[0], ccm_t[4], ccm_t[8]);
      } else {
        have_ccm_t = ccm_for_kelvin(p.tun, K, ccm_t);
      }
      LOG("illuminant about %.0f K", K);
      if (lux_lsc && K > 0) {
        std::vector<float> tk[3];
        if (lsc_for(p.tun, p.lux, K, tk) && (tk[0] != lux_tab[0] || tk[2] != lux_tab[2])) {
          apply_lsc(tk);
          LOG("lens shading redone for %.0f K: corner R %.2f B %.2f", K, tk[0][0], tk[2][0]);
        }
      }
    }
    else if (b.meta.wb[0] > 0) std::copy(b.meta.wb, b.meta.wb + 3, wb);
    else {
      double s[3] = {0, 0, 0}; size_t n = 0;
      for (size_t i = 0; i < merged.size(); i += 7) {
        v4f v = merged[i];
        float mx = std::max(std::max(v[0], v[1]), std::max(v[2], v[3]));
        float mn = std::min(std::min(v[0], v[1]), std::min(v[2], v[3]));
        if (mx > 0.9f || mn < 0.002f) continue;   // (a 0.01 floor drops the dark channel of strongly tinted light)
        double c[3] = {0, 0, 0}; for (int l = 0; l < 4; l++) c[cfa[l]] += v[l] * (cfa[l] == 1 ? 0.5 : 1);
        for (int k = 0; k < 3; k++) s[k] += c[k];
        n++;
      }
      LOG("grey world: %zu cells, sums R %.1f G %.1f B %.1f", n, s[0], s[1], s[2]);
      if (n > 100) { wb[0] = clampf((float)(s[1] / s[0]), 0.5f, 4); wb[1] = 1; wb[2] = clampf((float)(s[1] / s[2]), 0.5f, 4); }
      else { wb[0] = 1.8f; wb[1] = 1; wb[2] = 1.6f; }
    }
    float g = wb[1]; for (float& x : wb) x /= g;
    STAGE("illuminant");
    LOG("wb %.3f %.3f %.3f", wb[0], wb[1], wb[2]);
    // Clip after white balance at the lowest channel saturation so highlights stay neutral.
    float clip = std::min(wb[0], std::min(wb[1], wb[2]));
    std::vector<float> m((size_t)w * h);
    parallel_for(b.h2, [&](int y) {
      float fy = (y + 0.5f) / (float)b.h2;
      for (int x = 0; x < b.w2; x++) {
        v4f v = merged_c[(size_t)y * b.w2 + x];
        float lw[3] = {wb[0], wb[1], wb[2]};
        if (swb.active) {
          float mr, mb;
          swb.sample((x + 0.5f) / (float)b.w2, fy, mr, mb);
          lw[0] = clampf(wb[0] * mr, 0.4f, 6.f);
          lw[2] = clampf(wb[2] * mb, 0.4f, 6.f);
        }
        for (int l = 0; l < 4; l++) {
          float val = std::min(v[l] * lw[cfa[l]], clip);
          m[(size_t)(2 * y + (l >> 1)) * w + 2 * x + (l & 1)] = val;
        }
      }
    });
    // the merged cells (and their shaded copy) are in the mosaic now: release them before the RGB planes
    std::vector<v4f>().swap(lsc_cells);
    STAGE("wb mosaic");
    std::vector<v4f>().swap(merged);
    demosaic(m, w, h, cfa, rgb);
    std::vector<float>().swap(m);
    // colour matrix
    const float* M = p.has_ccm ? p.ccm : have_ccm_t ? ccm_t : b.meta.has_ccm ? b.meta.ccm : nullptr;
    static const float DEFAULT_CCM[9] = {1.50f, -0.35f, -0.15f, -0.25f, 1.45f, -0.20f, -0.05f, -0.45f, 1.50f};
    if (!M) M = DEFAULT_CCM;   // untuned sensors: a generic mild saturation matrix (UNVERIFIED)
    float inv_clip = 1.f / clip;
    parallel_for(h, [&](int y) {
      float* d = rgb.data() + (size_t)y * w * 3;
      for (int x = 0; x < w; x++, d += 3) {
        float r = d[0] * inv_clip, gg = d[1] * inv_clip, bb = d[2] * inv_clip;
        float cr = M[0] * r + M[1] * gg + M[2] * bb;
        float cg = M[3] * r + M[4] * gg + M[5] * bb;
        float cb = M[6] * r + M[7] * gg + M[8] * bb;
        // Luminance-preserving desaturation clamp: per-channel max(0, c) rectifies
        // higher R/B shadow noise into a positive magenta bias in dim photos (#138).
        float cy = 0.299f * cr + 0.587f * cg + 0.114f * cb;
        if (cy <= 0.f) {
          d[0] = d[1] = d[2] = 0.f;
        } else {
          float mn = std::min(cr, std::min(cg, cb));
          if (mn < 0.f) {
            float t = cy / (cy - mn);
            cr = cy + t * (cr - cy);
            cg = cy + t * (cg - cy);
            cb = cy + t * (cb - cy);
          }
          d[0] = cr; d[1] = cg; d[2] = cb;
        }
      }
    });
    LOG("demosaic+ccm %.3f s", now_s() - t0);

    if (p.ultrahdr) hr.assign((size_t)w * h, 1.f);
    tone_map(rgb, w, h, p, false, t0, p.ultrahdr ? &hr : nullptr);
  } else {
    // RGB mode: frames were already processed by the camera ISP (8-bit, gamma encoded).
    w = b.w2; h = b.h2;
    rgb.resize((size_t)w * h * 3);
    if (p.tone) {
      // the burst was shot darker than the preview so highlights keep detail: back to linear
      // light (the ISP encodes with gamma 2.2) and tone map like the raw path
      parallel_for(h, [&](int y) {
        for (int x = 0; x < w; x++) {
          v4f v = merged[(size_t)y * w + x];
          for (int c = 0; c < 3; c++) rgb[((size_t)y * w + x) * 3 + c] = lin_lut()(clampf(v[c], 0, 1));
        }
      });
      tone_map(rgb, w, h, p, true, t0);
    } else {
    float lift = std::pow(2.f, std::max(0.f, p.ev));
    parallel_for(h, [&](int y) {
      for (int x = 0; x < w; x++) {
        v4f v = merged[(size_t)y * w + x];
        for (int c = 0; c < 3; c++) {
          float o = clampf(v[c], 0, 1);
          if (lift != 1) {   // brighten in linear light with a soft shoulder
            float l = lin_lut()(o) * lift;
            o = gam(l / (1 + l * (1 - 1 / lift)));
          }
          rgb[((size_t)y * w + x) * 3 + c] = o;
        }
      }
    });
    }
  }

  STAGE("tone map");
  // --- chroma noise reduction and luma sharpening in YCbCr ---
  std::vector<float> Yc((size_t)w * h), Cb((size_t)w * h), Cr((size_t)w * h);
  parallel_for(h, [&](int y) {
    for (int x = 0; x < w; x++) {
      size_t i = (size_t)y * w + x; const float* s = &rgb[i * 3];
      float yy = 0.299f * s[0] + 0.587f * s[1] + 0.114f * s[2];
      Yc[i] = yy; Cb[i] = s[2] - yy; Cr[i] = s[0] - yy;
    }
  });
  std::vector<float>().swap(rgb);   // 12 bytes a pixel, not needed from here on
    STAGE("ycbcr");
  // Luma noise reduction (--lnr S, 2026-10-30): a self-guided filter (He, Sun, Tang 2010) on the display luma, radius 2.
  // Flat areas (local variance near the noise) are averaged, edges (variance far above it) kept. The noise sigma is
  // measured on the output itself: median absolute 4-neighbour Laplacian residual over the image, as a Gaussian sigma.
  std::vector<float> scratch((size_t)w * h);
  if (p.lnr > 0) {
    std::vector<float> res; res.reserve((size_t)(w / 3) * (h / 3) + 1);
    for (int y = 2; y < h - 2; y += 3) for (int x = 2; x < w - 2; x += 3) {
      size_t i = (size_t)y * w + x;
      if (Yc[i] < 0.08f || Yc[i] > 0.92f) continue;
      res.push_back(std::fabs(Yc[i] - 0.25f * (Yc[i - 1] + Yc[i + 1] + Yc[i - w] + Yc[i + w])));
    }
    float sig = 0;
    if (!res.empty()) { std::nth_element(res.begin(), res.begin() + res.size() / 2, res.end()); sig = res[res.size() / 2] / 0.6745f / 1.118f; }
    float eps = (p.lnr * sig) * (p.lnr * sig);
    std::vector<float> mI = Yc, mII((size_t)w * h);
    parallel_for(h, [&](int y) { for (size_t i = (size_t)y * w; i < (size_t)(y + 1) * w; i++) mII[i] = Yc[i] * Yc[i]; });
    box(mI, w, h, 2, &scratch); box(mII, w, h, 2, &scratch);
    // A and B take the places of the two means (two full-size planes fewer: 50 MP is 200 MB each)
    std::vector<float>& A = mII;
    std::vector<float>& B = mI;
    parallel_for(h, [&](int y) {
      for (size_t i = (size_t)y * w; i < (size_t)(y + 1) * w; i++) { float v = std::max(0.f, mII[i] - mI[i] * mI[i]); float a = v / (v + eps + 1e-12f); B[i] = mI[i] * (1 - a); A[i] = a; }
    });
    box(A, w, h, 2, &scratch); box(B, w, h, 2, &scratch);
    parallel_for(h, [&](int y) { for (size_t i = (size_t)y * w; i < (size_t)(y + 1) * w; i++) Yc[i] = A[i] * Yc[i] + B[i]; });
    LOG("luma nr: sigma %.4f strength %.2f", sig, p.lnr);
  }
  STAGE("luma nr");
  // Coarse level (--lnr-coarse S, 2026-11-08): the fine filter leaves blotches a few pixels wide in dim light. Average
  // the luma down by 4, self-guided filter there (radius 2 = 9 to 20 full-scale pixels) with eps from the noise
  // measured at that scale, and add only the change back, so the fine detail stays as it was.
  if (p.lnr_coarse > 0 && w >= 64 && h >= 64) {
    const int s = 4;
    int ws = w / s, hs = h / s;
    std::vector<float> C((size_t)ws * hs);
    parallel_for(hs, [&](int y) {
      for (int x = 0; x < ws; x++) {
        float a = 0;
        for (int j = 0; j < s; j++) for (int i = 0; i < s; i++) a += Yc[(size_t)(y * s + j) * w + x * s + i];
        C[(size_t)y * ws + x] = a / (s * s);
      }
    });
    std::vector<float> res;
    for (int y = 2; y < hs - 2; y += 2) for (int x = 2; x < ws - 2; x += 2) {
      size_t i = (size_t)y * ws + x;
      if (C[i] < 0.08f || C[i] > 0.92f) continue;
      res.push_back(std::fabs(C[i] - 0.25f * (C[i - 1] + C[i + 1] + C[i - ws] + C[i + ws])));
    }
    float sig = 0;
    if (!res.empty()) { std::nth_element(res.begin(), res.begin() + res.size() / 2, res.end()); sig = res[res.size() / 2] / 0.6745f / 1.118f; }
    float eps = (p.lnr_coarse * sig) * (p.lnr_coarse * sig);
    std::vector<float> mI = C, mII((size_t)ws * hs);
    for (size_t i = 0; i < C.size(); i++) mII[i] = C[i] * C[i];
    box(mI, ws, hs, 2); box(mII, ws, hs, 2);
    std::vector<float> A((size_t)ws * hs), B((size_t)ws * hs);
    for (size_t i = 0; i < C.size(); i++) { float v = std::max(0.f, mII[i] - mI[i] * mI[i]); A[i] = v / (v + eps + 1e-12f); B[i] = mI[i] * (1 - A[i]); }
    box(A, ws, hs, 2); box(B, ws, hs, 2);
    std::vector<float> D((size_t)ws * hs);
    for (size_t i = 0; i < C.size(); i++) D[i] = A[i] * C[i] + B[i] - C[i];   // the change at the coarse scale
    parallel_for(h, [&](int y) {
      float fy = clampf((y + 0.5f) / s - 0.5f, 0, hs - 1);
      int y0 = (int)fy, y1 = std::min(y0 + 1, hs - 1); float ty = fy - y0;
      for (int x = 0; x < w; x++) {
        float fx = clampf((x + 0.5f) / s - 0.5f, 0, ws - 1);
        int x0 = (int)fx, x1 = std::min(x0 + 1, ws - 1); float tx = fx - x0;
        const float* r0 = D.data() + (size_t)y0 * ws; const float* r1 = D.data() + (size_t)y1 * ws;
        Yc[(size_t)y * w + x] += (r0[x0] * (1 - tx) + r0[x1] * tx) * (1 - ty) + (r1[x0] * (1 - tx) + r1[x1] * tx) * ty;
      }
    });
    LOG("luma nr coarse: sigma %.4f strength %.2f", sig, p.lnr_coarse);
  }
  // noise after merging, relative: decides how much chroma blur and how careful the sharpening is
  float nlev = std::sqrt(std::max(0.f, nz.a[1] * 0.1f + nz.b[1]) / std::max(1, nframes));
  int cr = (int)std::lround(p.chroma_nr * clampf(nlev * 400.f, 1.f, p.night ? 8.f : 5.f));
  box(Cb, w, h, cr, &scratch); box(Cb, w, h, cr, &scratch);
  box(Cr, w, h, cr, &scratch); box(Cr, w, h, cr, &scratch);
  // Fade shadow chroma smoothly toward neutral below the noise floor (#138)
  if (b.bayer && nlev > 0.f) {
    float sh_hi = clampf(nlev * 5.f, 0.015f, 0.07f), sh_lo = sh_hi * 0.25f;
    float inv = 1.f / (sh_hi - sh_lo);
    parallel_for(h, [&](int y) {
      size_t i = (size_t)y * w, end = i + w;
      for (; i < end; i++) {
        if (Yc[i] < sh_hi) {
          float k = clampf((Yc[i] - sh_lo) * inv, 0.f, 1.f);
          Cb[i] *= k; Cr[i] *= k;
        }
      }
    });
  }
  std::vector<float> Yb; blur5(Yc, w, h, Yb, &scratch);
    STAGE("chroma nr");
  // "clarity": a wide unsharp mask (two box passes, radius ~1/400 of the width) for local contrast
  std::vector<float> Yw = Yc;
  int wr = std::max(2, std::min(w, h) / 400);
  box(Yw, w, h, wr, &scratch); box(Yw, w, h, wr, &scratch);
  std::vector<float>().swap(scratch);
  float clarity = b.bayer ? 0.35f : 0.15f;
    STAGE("blur clarity");
  // Stock ASF (asf34_ipe_v2, main camera at low gain): a zero-sum 7x7 high-pass, 8-fold symmetric, Q10, centre
  // 1968/1024. Classes by distance from the centre, corner first: (3,3) (3,2) (3,1) (3,0) (2,2) (2,1) (2,0) (1,1)
  // (1,0) (0,0). The output adds its response (gain 1 + H: 1.67 at a quarter of the sampling rate, 3.25 at the
  // Nyquist rate at stock strength, so asf scales it). High gain tables of stock soften it (ISO 800: 2.3x
  // lower at Nyquist); a merged burst has the noise of a low gain frame, so the low gain kernel is used.
  std::vector<float> Yh;
  if (p.asf > 0 && b.bayer) {
    static const float K[10] = {0, 0, 0, -1, -2, -25, -86, -173, -180, 1968};
    static const int cls[10][2] = {{3,3},{3,2},{3,1},{3,0},{2,2},{2,1},{2,0},{1,1},{1,0},{0,0}};
    float k2[7][7];
    for (int c = 0; c < 10; c++) {
      int a = cls[c][0], bb = cls[c][1];
      int pts[8][2] = {{a,bb},{-a,bb},{a,-bb},{-a,-bb},{bb,a},{-bb,a},{bb,-a},{-bb,-a}};
      for (auto& q : pts) k2[q[1] + 3][q[0] + 3] = K[c] / 1024.f;
    }
    Yh.assign((size_t)w * h, 0.f);
    parallel_for(h, [&](int y) {
      const float* rows[7];
      for (int j = 0; j < 7; j++) rows[j] = &Yc[(size_t)refl(y + j - 3, h) * w];
      float* o = &Yh[(size_t)y * w];
      for (int x = 0; x < w; x++) {
        float acc = 0;
        if (x >= 3 && x < w - 3) {
          for (int j = 0; j < 7; j++) { const float* r = rows[j] + x - 3; for (int i = 0; i < 7; i++) acc += k2[j][i] * r[i]; }
        } else {
          for (int j = 0; j < 7; j++) for (int i = 0; i < 7; i++) acc += k2[j][i] * rows[j][refl(x + i - 3, w)];
        }
        o[x] = acc;
      }
    });
  }
  float amt = p.sharpen, thr = clampf(nlev * 2.f, 0.002f, 0.03f);
    STAGE("asf");
  LOG("noise %.4f chroma radius %d sharpen %.2f asf %.2f thr %.4f", nlev, cr, amt, p.asf, thr);

  Image8 img;
  bool swap = p.rotate == 90 || p.rotate == 270;
  img.w = swap ? h : w; img.h = swap ? w : h;
  img.rgb.resize((size_t)img.w * img.h * 3);
  // In 64 x 64 source tiles: iterating x sequentially streams all 6 float planes (24 B/px) linearly for the CPU
  // prefetcher, while the 12 KB uint8 RGB output tile stays resident in L1 cache for rotated writes.
  const int TL = 64, tx_n = (w + TL - 1) / TL, ty_n = (h + TL - 1) / TL;
  const float gain_s = Yh.empty() ? amt : p.asf;
  const bool use_asf = !Yh.empty();
  const float* pYc = Yc.data(), *pYh = Yh.data(), *pYb = Yb.data(), *pYw = Yw.data(), *pCb = Cb.data(), *pCr = Cr.data();
  auto emit_src_tiles = [&](auto dst_ptr, ptrdiff_t dst_step) {
    parallel_for(tx_n * ty_n, [&](int tile) {
      const int tx0 = (tile % tx_n) * TL, ty0 = (tile / tx_n) * TL;
      const int ex = std::min(w, tx0 + TL), ey = std::min(h, ty0 + TL);
      for (int y = ty0; y < ey; y++) {
        size_t i = (size_t)y * w + tx0;
        uint8_t* o = dst_ptr(tx0, y);
        for (int x = tx0; x < ex; x++, i++, o += dst_step) {
          float yc = pYc[i], yb = pYb[i];
          float d = use_asf ? pYh[i] : yc - yb;
          float ad = std::fabs(d);
          d = ad < thr ? d * (ad / thr) : d;   // soft threshold: do not sharpen noise
          float yy = yc + gain_s * d + clarity * (yb - pYw[i]);
          float r = yy + pCr[i], bb = yy + pCb[i];
          float g = (yy - 0.299f * r - 0.114f * bb) / 0.587f;
          o[0] = (uint8_t)(clampf(r, 0.f, 1.f) * 255.f + 0.5f);
          o[1] = (uint8_t)(clampf(g, 0.f, 1.f) * 255.f + 0.5f);
          o[2] = (uint8_t)(clampf(bb, 0.f, 1.f) * 255.f + 0.5f);
        }
      }
    });
  };
  uint8_t* rgb_out = img.rgb.data();
  int ow = img.w;
  if (p.rotate == 90)       emit_src_tiles([rgb_out, ow, h](int x, int y) { return rgb_out + ((size_t)x * ow + (h - 1 - y)) * 3; }, (ptrdiff_t)ow * 3);
  else if (p.rotate == 180) emit_src_tiles([rgb_out, ow, w, h](int x, int y) { return rgb_out + ((size_t)(h - 1 - y) * ow + (w - 1 - x)) * 3; }, -3);
  else if (p.rotate == 270) emit_src_tiles([rgb_out, ow, w](int x, int y) { return rgb_out + ((size_t)(w - 1 - x) * ow + y) * 3; }, -(ptrdiff_t)ow * 3);
  else                      emit_src_tiles([rgb_out, ow](int x, int y) { return rgb_out + ((size_t)y * ow + x) * 3; }, 3);
  STAGE("output 8bit");
  if (!hr.empty()) {
    // Ultra HDR gain map: a quarter of the size, log2 of the boost averaged over each 4x4 block, rotated like the photo
    auto src = [&](int ox, int oy, int& x, int& y) {
      switch (p.rotate) {
        case 90: x = oy; y = h - 1 - ox; break;
        case 180: x = w - 1 - ox; y = h - 1 - oy; break;
        case 270: x = w - 1 - oy; y = ox; break;
        default: x = ox; y = oy;
      }
    };
    int gw = (img.w + 3) / 4, gh = (img.h + 3) / 4;
    std::vector<float> lg((size_t)gw * gh);
    parallel_for(gh, [&](int gy) {
      for (int gx = 0; gx < gw; gx++) {
        float acc = 0; int n = 0;
        for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
          int ox = std::min(img.w - 1, gx * 4 + i), oy = std::min(img.h - 1, gy * 4 + j), x, y;
          src(ox, oy, x, y);
          acc += std::log2(hr[(size_t)y * w + x]); n++;
        }
        lg[(size_t)gy * gw + gx] = acc / n;
      }
    });
    float mx = 0; for (float v : lg) mx = std::max(mx, v);
    std::vector<float> srt(lg.begin(), lg.end());
    std::nth_element(srt.begin(), srt.begin() + srt.size() * 999 / 1000, srt.end());
    float p999 = srt[srt.size() * 999 / 1000];
    LOG("ultrahdr: boost log2 max %.2f p99.9 %.2f, map %dx%d", mx, p999, gw, gh);
    if (p999 >= 0.1f) {   // something to show: at least 7% brighter on 0.1% of the photo
      img.gw = gw; img.gh = gh; img.gmax_log2 = mx;
      img.gm.resize((size_t)gw * gh);
      for (size_t i = 0; i < lg.size(); i++) img.gm[i] = (uint8_t)std::lround(clampf(lg[i] / mx, 0, 1) * 255);
    }
  }
  LOG("finish %.3f s", now_s() - t0);
  return img;
}
