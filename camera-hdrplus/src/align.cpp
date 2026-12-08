// Coarse-to-fine tile alignment (Hasinoff et al. 2016, section 4) on a grayscale image made by
// summing each 2x2 Bayer cell. Four pyramid levels, downsampled by 1, 2, 8, 32. At each level a
// tile takes the best of three guesses from the coarser level (its own coarse tile and the two
// nearest neighbours), then searches +-radius around it: L2 distance on the coarse levels, L1 on
// the finest. The finest grid is the merge grid (16x16 tiles every 8 cells), so every merge
// tile gets its own integer shift in cells (two raw pixels, which keeps the Bayer phase).
#include "common.h"
#if defined(__ARM_NEON)
#include <arm_neon.h>
#endif

namespace {
struct Level { int w = 0, h = 0; std::vector<float> px; };

Level gray_of(const Burst& b, int fi) {
  Level l; l.w = b.w2; l.h = b.h2; l.px.resize((size_t)l.w * l.h);
  const uint16_t* s = b.f[fi].data();
  bool rgb = !b.bayer;
  parallel_for(l.h, [&](int y) {
    const uint16_t* r = s + (size_t)y * l.w * 4;
    float* d = l.px.data() + (size_t)y * l.w;
    for (int x = 0; x < l.w; x++) d[x] = (float)r[4 * x] + r[4 * x + 1] + r[4 * x + 2] + (rgb ? 0 : r[4 * x + 3]);
  });
  return l;
}

Level down2(const Level& a) {
  Level l; l.w = a.w / 2; l.h = a.h / 2; l.px.resize((size_t)l.w * l.h);
  parallel_for(l.h, [&](int y) {
    const float* r0 = a.px.data() + (size_t)(2 * y) * a.w;
    const float* r1 = r0 + a.w;
    float* d = l.px.data() + (size_t)y * l.w;
    for (int x = 0; x < l.w; x++) d[x] = 0.25f * (r0[2 * x] + r0[2 * x + 1] + r1[2 * x] + r1[2 * x + 1]);
  });
  return l;
}

const int FACTOR[4] = {1, 2, 4, 4};   // relative to the level below
const int TSIZE[4] = {16, 16, 16, 8};
const int RADIUS[4] = {1, 4, 4, 4};

std::vector<Level> pyramid(const Burst& b, int fi) {
  std::vector<Level> p;
  p.push_back(gray_of(b, fi));
  for (int l = 1; l < 4; l++) {
    Level x = down2(p.back());
    if (FACTOR[l] == 4) x = down2(x);
    p.push_back(std::move(x));
  }
  return p;
}

inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

// Distance between the ref tile at (ox, oy) and the alt image shifted by (dx, dy).
float tile_l1_16(const Level& r, const Level& a, int ox, int oy, int dx, int dy);
float tile_dist(const Level& r, const Level& a, int ox, int oy, int T, int dx, int dy, bool l1) {
  float acc = 0;
  bool inside = ox >= 0 && oy >= 0 && ox + T <= r.w && oy + T <= r.h &&
                ox + dx >= 0 && oy + dy >= 0 && ox + dx + T <= a.w && oy + dy + T <= a.h;
#if defined(__ARM_NEON)
  if (inside && l1 && T == 16) return tile_l1_16(r, a, ox, oy, dx, dy);
#endif
  for (int y = 0; y < T; y++) {
    int ry = clampi(oy + y, 0, r.h - 1), ay = clampi(oy + y + dy, 0, a.h - 1);
    const float* rp = r.px.data() + (size_t)ry * r.w;
    const float* ap = a.px.data() + (size_t)ay * a.w;
    if (inside) {
      rp += ox; ap += ox + dx;
      if (l1) for (int x = 0; x < T; x++) acc += std::fabs(rp[x] - ap[x]);
      else for (int x = 0; x < T; x++) { float d = rp[x] - ap[x]; acc += d * d; }
    } else {
      for (int x = 0; x < T; x++) {
        float d = rp[clampi(ox + x, 0, r.w - 1)] - ap[clampi(ox + x + dx, 0, a.w - 1)];
        acc += l1 ? std::fabs(d) : d * d;
      }
    }
  }
  return acc;
}

#if defined(__ARM_NEON)
// The finest level's L1 distance (16 x 16 tile, both tiles inside), four lanes at a time: about 85% of the alignment
// time is here (2026-11-18). The finest level holds sums of four 10-bit samples (whole numbers up to 4092), so every
// difference and every partial sum of the 256 is a whole number below 2^24: exact in float in any order, the same
// result as the scalar loop.
inline float tile_l1_16(const Level& r, const Level& a, int ox, int oy, int dx, int dy) {
  float32x4_t s0 = vdupq_n_f32(0), s1 = vdupq_n_f32(0), s2 = vdupq_n_f32(0), s3 = vdupq_n_f32(0);
  const float* rp = r.px.data() + (size_t)oy * r.w + ox;
  const float* ap = a.px.data() + (size_t)(oy + dy) * a.w + ox + dx;
  for (int y = 0; y < 16; y++, rp += r.w, ap += a.w) {
    s0 = vaddq_f32(s0, vabdq_f32(vld1q_f32(rp), vld1q_f32(ap)));
    s1 = vaddq_f32(s1, vabdq_f32(vld1q_f32(rp + 4), vld1q_f32(ap + 4)));
    s2 = vaddq_f32(s2, vabdq_f32(vld1q_f32(rp + 8), vld1q_f32(ap + 8)));
    s3 = vaddq_f32(s3, vabdq_f32(vld1q_f32(rp + 12), vld1q_f32(ap + 12)));
  }
  return vaddvq_f32(vaddq_f32(vaddq_f32(s0, s1), vaddq_f32(s2, s3)));
}
#endif

struct Grid { int nx = 0, ny = 0, S = 0; std::vector<int> dx, dy; };
}  // namespace

int pick_reference(const Burst& b) {
  // Lucky imaging: the sharpest of the first three frames (sum of squared gradients).
  int n = std::min<int>(3, (int)b.f.size()), best = 0;
  double bestv = -1;
  for (int i = 0; i < n; i++) {
    Level l = down2(gray_of(b, i));
    std::vector<double> rows(l.h, 0);
    parallel_for(l.h - 1, [&](int y) {
      const float* p = l.px.data() + (size_t)y * l.w;
      double s = 0;
      for (int x = 0; x + 1 < l.w; x++) { float gx = p[x + 1] - p[x], gy = p[x + l.w] - p[x]; s += gx * gx + gy * gy; }
      rows[y] = s;
    });
    double v = 0; for (double r : rows) v += r;
    LOG("frame %d sharpness %.4g", i, v);
    if (v > bestv) { bestv = v; best = i; }
  }
  return best;
}

std::vector<Offsets> align_burst(const Burst& b, int ref) {
  std::vector<Offsets> out(b.f.size());
  std::vector<Level> rp = pyramid(b, ref);
  for (size_t fi = 0; fi < b.f.size(); fi++) {
    Offsets& o = out[fi];
    o.tw = (b.w2 + STEP - 1) / STEP + 1;
    o.th = (b.h2 + STEP - 1) / STEP + 1;
    o.dx.assign((size_t)o.tw * o.th, 0);
    o.dy.assign((size_t)o.tw * o.th, 0);
    if ((int)fi == ref) continue;
    double t_l = now_s();
    std::vector<Level> ap = pyramid(b, fi);
    if (g_verbose && fi == 1) LOG("align frame 1 pyramid %.3f s", now_s() - t_l);
    t_l = now_s();
    Grid coarse;
    for (int L = 3; L >= 0; L--) {
      const Level &R = rp[L], &A = ap[L];
      int T = TSIZE[L], S = L ? T : T / 2, rad = RADIUS[L];   // tile centres every S (coarse levels: no overlap)
      Grid g; g.S = S;
      if (L == 0) { g.nx = o.tw; g.ny = o.th; }
      else { g.nx = (R.w + S - 1) / S + 1; g.ny = (R.h + S - 1) / S + 1; }
      g.dx.assign((size_t)g.nx * g.ny, 0);
      g.dy.assign((size_t)g.nx * g.ny, 0);
      int f = L < 3 ? FACTOR[L + 1] : 1;
      bool l1 = L == 0;
      parallel_for(g.ny, [&](int j) {
        for (int i = 0; i < g.nx; i++) {
          int ox = i * S - T / 2, oy = j * S - T / 2;
          int cx = 0, cy = 0;
          if (L < 3) {
            // candidates from the coarser grid: nearest tile and its nearest neighbours in x and y
            float fx = (float)(i * S) / f / coarse.S, fy = (float)(j * S) / f / coarse.S;
            int ci = clampi((int)std::lround(fx), 0, coarse.nx - 1), cj = clampi((int)std::lround(fy), 0, coarse.ny - 1);
            int ni = clampi(fx > ci ? ci + 1 : ci - 1, 0, coarse.nx - 1);
            int nj = clampi(fy > cj ? cj + 1 : cj - 1, 0, coarse.ny - 1);
            int cand[3][2] = {{ci, cj}, {ni, cj}, {ci, nj}};
            float best = 1e30f;
            for (auto& c : cand) {
              size_t k = (size_t)c[1] * coarse.nx + c[0];
              int gx = coarse.dx[k] * f, gy = coarse.dy[k] * f;
              float d = tile_dist(R, A, ox, oy, T, gx, gy, l1);
              if (d < best) { best = d; cx = gx; cy = gy; }
            }
          }
          float best = 1e30f; int bx = cx, by = cy;
          for (int sy = -rad; sy <= rad; sy++)
            for (int sx = -rad; sx <= rad; sx++) {
              float d = tile_dist(R, A, ox, oy, T, cx + sx, cy + sy, l1);
              if (d < best) { best = d; bx = cx + sx; by = cy + sy; }
            }
          g.dx[(size_t)j * g.nx + i] = bx;
          g.dy[(size_t)j * g.nx + i] = by;
        }
      });
      coarse = std::move(g);
      if (g_verbose && fi == 1) LOG("align frame 1 level %d %.3f s", L, now_s() - t_l);
      t_l = now_s();
    }
    for (size_t k = 0; k < o.dx.size(); k++) { o.dx[k] = (int16_t)coarse.dx[k]; o.dy[k] = (int16_t)coarse.dy[k]; }
  }
  return out;
}
