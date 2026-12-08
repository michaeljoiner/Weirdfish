// Robust temporal merge in the frequency domain (Hasinoff et al. 2016, section 5).
// Every 16x16 tile (stride 8, raised-cosine window, all four Bayer planes at once in one v4f)
// is transformed with a 2D DFT. For each alternate frame z and frequency w:
//   D = T0 - Tz,  A = |D|^2 / (|D|^2 + c * sigma^2),  merged += Tz + A * D
// then divided by N: where the alternate agrees with the reference (up to noise) it is averaged
// in, where it differs (motion, misalignment) the reference value is kept. sigma^2 comes from a
// per-plane noise model var = a*mu + b at the tile's mean. A pointwise Wiener shrinkage with the
// merged noise level follows (the paper's spatial denoising step), then the inverse DFT and
// overlap-add (the window pairs sum to one).
#include "common.h"

namespace {
struct C { v4f r, i; };

float WIN[TILE];
float TW_C[TILE / 2], TW_S[TILE / 2];
int BITREV[TILE];
float WIN2_SUM = 0;   // sum over the tile of window^2 (noise power scale in the DFT domain)

void init_tables() {
  static bool done = false;
  if (done) return;
  done = true;
  for (int i = 0; i < TILE; i++) WIN[i] = 0.5f - 0.5f * std::cos(2 * M_PI * (i + 0.5) / TILE);
  for (int k = 0; k < TILE / 2; k++) { TW_C[k] = std::cos(2 * M_PI * k / TILE); TW_S[k] = -std::sin(2 * M_PI * k / TILE); }
  for (int i = 0; i < TILE; i++) { int r = 0; for (int b = 0; b < 4; b++) if (i >> b & 1) r |= 1 << (3 - b); BITREV[i] = r; }
  double s = 0; for (int y = 0; y < TILE; y++) for (int x = 0; x < TILE; x++) s += (double)WIN[x] * WIN[x] * WIN[y] * WIN[y];
  WIN2_SUM = (float)s;
}

// In-place radix-2 FFT of 16 complex v4f values at a[0], a[st], ... (inv: conjugate twiddles).
inline void fft16(C* a, int st, bool inv) {
  C t[TILE];
  for (int i = 0; i < TILE; i++) t[BITREV[i]] = a[i * st];
  for (int len = 2; len <= TILE; len <<= 1) {
    int half = len / 2, step = TILE / len;
    for (int i = 0; i < TILE; i += len)
      for (int k = 0; k < half; k++) {
        float wc = TW_C[k * step], ws = inv ? -TW_S[k * step] : TW_S[k * step];
        C& u = t[i + k]; C& v = t[i + k + half];
        v4f vr = v.r * wc - v.i * ws, vi = v.r * ws + v.i * wc;
        v.r = u.r - vr; v.i = u.i - vi;
        u.r = u.r + vr; u.i = u.i + vi;
      }
  }
  for (int i = 0; i < TILE; i++) a[i * st] = t[i];
}


// Real-input 2D DFT keeping only the half spectrum u = 0..8 (the rest is the conjugate mirror).
// Rows go two at a time through one complex FFT (row a + i*row b), then 9 column FFTs:
// 17 FFTs instead of 32. Layout: out[v * HU + u].
constexpr int HU = TILE / 2 + 1;
inline C cconj(C a) { return C{a.r, -a.i}; }
inline void rfft2d(const C* in, C* out) {
  C z[TILE];
  for (int y = 0; y < TILE; y += 2) {
    for (int x = 0; x < TILE; x++) z[x] = C{in[y * TILE + x].r, in[(y + 1) * TILE + x].r};
    fft16(z, 1, false);
    for (int u = 0; u < HU; u++) {
      C a = z[u], bm = cconj(z[(TILE - u) & (TILE - 1)]);
      out[y * HU + u] = C{(a.r + bm.r) * 0.5f, (a.i + bm.i) * 0.5f};          // row y
      out[(y + 1) * HU + u] = C{(a.i - bm.i) * 0.5f, (bm.r - a.r) * 0.5f};    // row y+1: (a-bm)/(2i)
    }
  }
  for (int u = 0; u < HU; u++) fft16(out + u, HU, false);
}
// Inverse of rfft2d (unnormalized); real result in out[y * TILE + x].r. Clobbers in.
inline void irfft2d(C* in, C* out) {
  for (int u = 0; u < HU; u++) fft16(in + u, HU, true);
  C z[TILE];
  for (int y = 0; y < TILE; y += 2) {
    for (int u = 0; u < TILE; u++) {
      C a, bb;
      if (u < HU) { a = in[y * HU + u]; bb = in[(y + 1) * HU + u]; }
      else { a = cconj(in[y * HU + TILE - u]); bb = cconj(in[(y + 1) * HU + TILE - u]); }
      z[u] = C{a.r - bb.i, a.i + bb.r};   // a + i*b
    }
    fft16(z, 1, true);
    for (int x = 0; x < TILE; x++) { out[y * TILE + x].r = z[x].r; out[(y + 1) * TILE + x].r = z[x].i; }
  }
}

inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

inline v4f load_cell(const Burst& b, const uint16_t* f, int x, int y) {
  const uint16_t* p = f + ((size_t)clampi(y, 0, b.h2 - 1) * b.w2 + clampi(x, 0, b.w2 - 1)) * 4;
  v4f v = {(float)p[0], (float)p[1], (float)p[2], (float)p[3]};
  return (v - b.black) * b.scale;
}

// Unwindowed tile values (for the mean) and the windowed tile as complex input. With raw0 the
// unwindowed values are kept there; with clip and ref (a long frame of a bracket) the lanes that
// were clipped in this frame take the reference tile's value, so they merge as full agreement
// and the reference's highlight stays.
inline v4f load_tile(const Burst& b, int fi, int ox, int oy, C* out, v4f* raw0 = nullptr,
                     const uint8_t* clip = nullptr, const v4f* ref = nullptr) {
  const uint16_t* f = b.f[fi].data();
  v4f sum = v4(0);
  for (int y = 0; y < TILE; y++)
    for (int x = 0; x < TILE; x++) {
      v4f v = load_cell(b, f, ox + x, oy + y);
      if (clip) {
        uint8_t m = clip[(size_t)clampi(oy + y, 0, b.h2 - 1) * b.w2 + clampi(ox + x, 0, b.w2 - 1)];
        if (m) for (int l = 0; l < 4; l++) if (m >> l & 1) v[l] = ref[y * TILE + x][l];
      }
      if (raw0) raw0[y * TILE + x] = v;
      sum += v;
      out[y * TILE + x].r = v * (WIN[x] * WIN[y]);
      out[y * TILE + x].i = v4(0);
    }
  return sum * (1.f / (TILE * TILE));
}

inline v4f vmax(v4f a, v4f b) { return a > b ? a : b; }
}  // namespace

Noise estimate_noise(const Burst& b, int ref) {
  // Per plane: 8x8-cell blocks, mean mu and a noise estimate from d = x - mean(4 neighbours)
  // (var(d) = 1.25 sigma^2, linear gradients cancel). Blocks are binned by mu; the 20th percentile
  // of each bin stands for the flat blocks. A weighted line fit gives var = a*mu + b.
  const int B = 8, NB = 48;
  int bx = b.w2 / B, by = b.h2 / B;
  std::vector<float> mus((size_t)bx * by * 4), vars((size_t)bx * by * 4);
  const uint16_t* f = b.f[ref].data();
  parallel_for(by, [&](int j) {
    for (int i = 0; i < bx; i++) {
      v4f s = v4(0), s2 = v4(0);
      int n = 0;
      for (int y = 1; y < B - 1; y++)
        for (int x = 1; x < B - 1; x++) {
          int cx = i * B + x, cy = j * B + y;
          v4f c = load_cell(b, f, cx, cy);
          v4f d = c - 0.25f * (load_cell(b, f, cx - 1, cy) + load_cell(b, f, cx + 1, cy) +
                               load_cell(b, f, cx, cy - 1) + load_cell(b, f, cx, cy + 1));
          s += c; s2 += d * d; n++;
        }
      for (int l = 0; l < 4; l++) {
        size_t k = ((size_t)j * bx + i) * 4 + l;
        mus[k] = s[l] / n;
        vars[k] = s2[l] / n / 1.25f;
      }
    }
  });
  Noise nz{v4(0), v4(0)};
  for (int l = 0; l < b.lanes; l++) {
    std::vector<std::vector<float>> bins(NB);
    for (size_t k = l; k < mus.size(); k += 4) {
      float m = mus[k];
      if (m < 0.002f || m > 0.85f) continue;   // skip black and near-clipped blocks
      bins[std::min(NB - 1, (int)(m / 0.85f * NB))].push_back(vars[k]);
    }
    double sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (int k = 0; k < NB; k++) {
      auto& v = bins[k];
      if (v.size() < 20) continue;
      std::nth_element(v.begin(), v.begin() + v.size() / 5, v.end());
      double y = v[v.size() / 5] / 0.80, x = (k + 0.5) / NB * 0.85, w = std::sqrt((double)v.size());
      sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
    }
    double a = 0, bb = 1e-6;
    if (sw > 0) {
      double den = sw * sxx - sx * sx;
      if (den > 1e-12) { a = (sw * sxy - sx * sy) / den; bb = (sy - a * sx) / sw; }
      else bb = sy / sw;
      if (a < 0) { a = 0; bb = sy / sw; }
      if (bb < 1e-8) bb = 1e-8;
    }
    nz.a[l] = (float)a; nz.b[l] = (float)bb;
  }
  if (b.lanes == 3) { nz.a[3] = nz.a[1]; nz.b[3] = nz.b[1]; }
  return nz;
}

std::vector<v4f> merge_burst(const Burst& b, int ref, const std::vector<Offsets>& off,
                             const Noise& nz, const Params& p) {
  init_tables();
  const Offsets& o0 = off[ref];
  int tw = o0.tw, th = o0.th, N = (int)b.f.size();
  std::vector<v4f> out((size_t)b.w2 * b.h2, v4(0));
  float c = p.merge_c;
  float spatial = p.spatial;
  int nshort = 0;
  for (size_t z = 0; z < b.clip.size(); z++) if (b.clip[z].empty()) nshort++;
  // Two passes over tile rows (even, odd): rows in one pass never overlap, so the
  // overlap-add needs no locks.
  for (int pass = 0; pass < 2; pass++) {
    parallel_for((th - pass + 1) / 2, [&](int jj) {
      int ty = jj * 2 + pass;
      std::vector<C> T0(TILE * TILE), Tz(TILE * TILE), acc(TILE * HU), F0(TILE * HU), Fz(TILE * HU);
      std::vector<v4f> spat(TILE * TILE), raw0(TILE * TILE);
      const bool wtd = !b.fw.empty(), brk = !b.clip.empty();
      std::vector<C> accS(brk ? TILE * HU : 0);
      std::vector<uint8_t> cl(TILE * TILE, 0);   // lanes clipped in any long frame, per cell of the tile
      for (int tx = 0; tx < tw; tx++) {
        int ox = tx * STEP - STEP, oy = ty * STEP - STEP;
        size_t k = (size_t)ty * tw + tx;
        v4f mu = load_tile(b, ref, ox, oy, T0.data(), raw0.data());
        v4f var = vmax(nz.a * vmax(mu, v4(0)) + nz.b, v4(1e-9f));
        if (p.simple_merge) {
          // pixel-domain robust average (comparison baseline)
          for (int i = 0; i < TILE * TILE; i++) spat[i] = T0[i].r;
          for (int z = 0; z < N; z++) {
            if (z == ref) continue;
            load_tile(b, z, ox + off[z].dx[k], oy + off[z].dy[k], Tz.data());
            for (int i = 0; i < TILE * TILE; i++) {
              float w2 = WIN[i % TILE] * WIN[i / TILE]; w2 *= w2;
              v4f d = T0[i].r - Tz[i].r, d2 = d * d;
              v4f A = d2 / (d2 + c * var * w2 + v4(1e-20f));
              spat[i] += Tz[i].r + A * d;
            }
          }
          for (int y = 0; y < TILE; y++) {
            int yy = oy + y; if (yy < 0 || yy >= b.h2) continue;
            for (int x = 0; x < TILE; x++) {
              int xx = ox + x; if (xx < 0 || xx >= b.w2) continue;
              out[(size_t)yy * b.w2 + xx] += spat[y * TILE + x] * (1.f / N);
            }
          }
          continue;
        }
        rfft2d(T0.data(), F0.data());
        v4f sf = var * WIN2_SUM;          // noise power of one DFT coefficient of a frame
        v4f csf = sf * c;
        for (int i = 0; i < TILE * HU; i++) acc[i] = F0[i];
        if (brk) { for (int i = 0; i < TILE * HU; i++) accS[i] = F0[i]; std::fill(cl.begin(), cl.end(), 0); }
        v4f rejected = v4(0), rejS = v4(0);
        // weighted (bracket): the noise of the weighted mean as an effective frame count
        v4f W1 = v4(1), W2 = v4(1);
        float sw = 1;
        for (int z = 0; z < N; z++) {
          if (z == ref) continue;
          const uint8_t* cz = brk && !b.clip[z].empty() ? b.clip[z].data() : nullptr;
          int sx = ox + off[z].dx[k], sy = oy + off[z].dy[k];
          if (cz) {
            // the mask is in this frame's own coordinates, the substitute is the reference at the tile's place
            load_tile(b, z, sx, sy, Tz.data(), nullptr, cz, raw0.data());
            for (int y = 0; y < TILE; y++)
              for (int x = 0; x < TILE; x++)
                cl[y * TILE + x] |= cz[(size_t)clampi(sy + y, 0, b.h2 - 1) * b.w2 + clampi(sx + x, 0, b.w2 - 1)];
          } else load_tile(b, z, sx, sy, Tz.data());
          rfft2d(Tz.data(), Fz.data());
          float w = wtd ? b.fw[z] : 1.f;
          bool shortz = brk && !cz;
          v4f az = v4(0);
          for (int i = 0; i < TILE * HU; i++) {
            v4f dr = F0[i].r - Fz[i].r, di = F0[i].i - Fz[i].i;
            v4f d2 = dr * dr + di * di;
            v4f A = d2 / (d2 + csf);
            v4f mr = Fz[i].r + A * dr, mi = Fz[i].i + A * di;
            acc[i].r += w * mr;
            acc[i].i += w * mi;
            if (shortz) { accS[i].r += mr; accS[i].i += mi; }
            if (i == 1 || i == HU) az += A;   // low-frequency agreement, for N_eff
          }
          rejected += az;
          if (shortz) rejS += az;
          if (wtd) { v4f keep = v4(1) - az * 0.5f; W1 += w * keep; W2 += w * w * b.fv[z] * keep; sw += w; }
        }
        // Effective frame count: alternates that were mostly rejected do not lower the noise.
        auto finish_tile = [&](std::vector<C>& a, float inv, v4f neff, std::vector<C>& outT) {
          v4f shrink = sf * spatial / vmax(neff, v4(1));
          for (int i = 0; i < TILE * HU; i++) {
            v4f r = a[i].r * inv, im = a[i].i * inv;
            if (spatial > 0 && i) {
              v4f m2 = r * r + im * im;
              v4f g = m2 / (m2 + shrink + v4(1e-20f));
              r *= g; im *= g;
            }
            a[i].r = r; a[i].i = im;
          }
          irfft2d(a.data(), outT.data());
        };
        if (wtd) finish_tile(acc, 1.f / sw, W1 * W1 / W2, T0);
        else finish_tile(acc, 1.f / N, v4((float)N) - rejected * 0.5f, T0);
        if (brk) finish_tile(accS, 1.f / nshort, v4((float)nshort) - rejS * 0.5f, Tz);
        const float s = 1.f / (TILE * TILE);
        for (int y = 0; y < TILE; y++) {
          int yy = oy + y; if (yy < 0 || yy >= b.h2) continue;
          v4f* row = out.data() + (size_t)yy * b.w2;
          for (int x = 0; x < TILE; x++) {
            int xx = ox + x; if (xx < 0 || xx >= b.w2) continue;
            v4f v = T0[y * TILE + x].r;
            if (brk) {
              // cells where a long frame clipped (or a neighbour did) take the short frames' merge
              bool hit = false;
              for (int dy = -1; dy <= 1 && !hit; dy++)
                for (int dx = -1; dx <= 1; dx++) {
                  int u = clampi(x + dx, 0, TILE - 1), w2 = clampi(y + dy, 0, TILE - 1);
                  if (cl[w2 * TILE + u]) { hit = true; break; }
                }
              if (hit) v = Tz[y * TILE + x].r;
            }
            row[xx] += v * s;
          }
        }
      }
    });
  }
  return out;
}
