// Reads the parts of a libcamera simple-IPA tuning file that phone-hdrplus uses: grey points of
// the illuminants (Awb), colour matrices with their colour temperature, lens shading tables.
// A small text scanner, not a YAML parser: the files come from packages/libcamera/tuning/
// make_tuning.py and have a fixed layout.
#include "common.h"
#include <algorithm>
#include <fstream>

namespace {
// numbers inside the first [ ... ] after `pos`
bool list_after(const std::string& s, size_t pos, size_t limit, std::vector<float>& out) {
  size_t a = s.find('[', pos);
  if (a == std::string::npos || a >= limit) return false;
  size_t b = s.find(']', a);
  if (b == std::string::npos) return false;
  out.clear();
  const char* c = s.c_str() + a + 1;
  const char* end = s.c_str() + b;
  while (c < end) {
    if ((*c >= '0' && *c <= '9') || *c == '-' || *c == '.') { char* e; out.push_back(std::strtof(c, &e)); c = e; }
    else c++;
  }
  return true;
}
// text range of a "  - Name:" section
bool section(const std::string& s, const char* name, size_t& a, size_t& b) {
  std::string key = std::string("\n  - ") + name + ":";
  a = s.find(key);
  if (a == std::string::npos) return false;
  b = s.find("\n  - ", a + 5);
  if (b == std::string::npos) b = s.size();
  return true;
}
}  // namespace

bool read_tuning(const std::string& path, Tuning& t) {
  std::ifstream f(path);
  if (!f) return false;
  std::string s((std::istreambuf_iterator<char>(f)), {});
  size_t a, b;
  if (section(s, "Awb", a, b)) {
    std::vector<float> v;
    size_t p;
    if ((p = s.find("locus:", a)) != std::string::npos && p < b && list_after(s, p, b, v)) t.locus = v;
    if ((p = s.find("fluorescent:", a)) != std::string::npos && p < b && list_after(s, p, b, v)) t.fluo = v;
    if ((p = s.find("cct:", a)) != std::string::npos && p < b && list_after(s, p, b, v)) t.cct = v;
    if ((p = s.find("strength:", a)) != std::string::npos && p < b) t.strength = std::strtof(s.c_str() + p + 9, nullptr);
  }
  if (section(s, "Ccm", a, b)) {
    size_t p = a;
    while ((p = s.find("- ct:", p)) != std::string::npos && p < b) {
      size_t q = s.find("- ct:", p + 5);
      if (q == std::string::npos || q > b) q = b;
      size_t k = s.find(" k:", p);
      std::vector<float> m;
      size_t c = s.find("ccm:", p);
      if (k != std::string::npos && k < q && c != std::string::npos && c < q && list_after(s, c, q, m) && m.size() == 9) {
        Tuning::Ccm e; e.k = std::strtof(s.c_str() + k + 3, nullptr);
        std::copy(m.begin(), m.end(), e.m);
        t.ccms.push_back(e);
      }
      p = q;
    }
    std::sort(t.ccms.begin(), t.ccms.end(), [](const Tuning::Ccm& x, const Tuning::Ccm& y) { return x.k < y.k; });
  }
  if (section(s, "LensShading", a, b)) {
    const char* names[3] = {"\n      r:", "\n      g:", "\n      b:"};
    bool ok = true;
    for (int c = 0; c < 3; c++) {
      size_t p = s.find(names[c], a);
      if (p == std::string::npos || p >= b || !list_after(s, p, b, t.lsc[c])) ok = false;
    }
    t.has_lsc = ok && t.lsc[0].size() == 17 * 13 && t.lsc[1].size() == 17 * 13 && t.lsc[2].size() == 17 * 13;
  }
  if (section(s, "LensShading", a, b)) {
    // "        - lux: [ lo, hi ]" entries with ct, k, r, g, b (make_tuning.py --lux)
    size_t p = s.find("\n      tables:", a);
    while (p != std::string::npos && p < b) {
      size_t e = s.find("\n        - lux:", p);
      if (e == std::string::npos || e >= b) break;
      size_t q = s.find("\n        - lux:", e + 5);
      if (q == std::string::npos || q > b) q = b;
      Tuning::LscT L; std::vector<float> v;
      bool ok = list_after(s, e, q, v) && v.size() == 2;
      if (ok) { L.lux0 = v[0]; L.lux1 = v[1]; }
      size_t k = s.find("\n          k:", e);
      ok = ok && k < q && list_after(s, k, q, v) && v.size() == 2;
      if (ok) { L.k0 = v[0]; L.k1 = v[1]; }
      const char* names[3] = {"\n          r:", "\n          g:", "\n          b:"};
      for (int c = 0; ok && c < 3; c++) {
        size_t r = s.find(names[c], e);
        ok = r < q && list_after(s, r, q, L.c[c]) && L.c[c].size() == 17 * 13;
      }
      if (ok) t.lsc_t.push_back(L);
      p = q;
    }
  }
  if (section(s, "Ccm", a, b)) {
    size_t p = s.find("\n      luxccms:", a);
    while (p != std::string::npos && p < b) {
      size_t e = s.find("\n        - lux:", p);
      if (e == std::string::npos || e >= b) break;
      size_t q = s.find("\n        - lux:", e + 5);
      if (q == std::string::npos || q > b) q = b;
      std::vector<float> lux, ks, m;
      size_t kp = s.find("\n          k:", e), mp = s.find("\n          m:", e);
      if (list_after(s, e, q, lux) && lux.size() == 2 && kp < q && list_after(s, kp, q, ks) &&
          mp < q && list_after(s, mp, q, m) && m.size() == 9 * ks.size()) {
        Tuning::CcmSet cs; cs.lux0 = lux[0]; cs.lux1 = lux[1];
        for (size_t i = 0; i < ks.size(); i++) {
          Tuning::Ccm c; c.k = ks[i]; std::copy(m.begin() + 9 * i, m.begin() + 9 * i + 9, c.m);
          cs.ccms.push_back(c);
        }
        std::sort(cs.ccms.begin(), cs.ccms.end(), [](const Tuning::Ccm& x, const Tuning::Ccm& y) { return x.k < y.k; });
        t.ccm_lux.push_back(cs);
      }
      p = q;
    }
  }
  if (section(s, "Adjust", a, b)) {
    size_t p = s.find("\n      luts:", a);
    while (p != std::string::npos && p < b) {
      size_t e = s.find("\n        - lux:", p);
      if (e == std::string::npos || e >= b) break;
      size_t q = s.find("\n        - lux:", e + 5);
      if (q == std::string::npos || q > b) q = b;
      std::vector<float> lux, lut;
      size_t lp = s.find("\n          lut:", e);
      if (list_after(s, e, q, lux) && lux.size() == 2 && lp < q && list_after(s, lp, q, lut) && lut.size() == 257)
        t.luts.push_back({lux[0], lux[1], lut});
      p = q;
    }
    std::sort(t.luts.begin(), t.luts.end(), [](const Tuning::CurveT& x, const Tuning::CurveT& y) { return x.lux0 < y.lux0; });
  }
  if (section(s, "BlackLevel", a, b)) {
    size_t g = s.find("\n      gains:", a), l = s.find("\n      levels:", a);
    if (g < b && l < b && list_after(s, g, b, t.bl_gain) && list_after(s, l, b, t.bl_level) &&
        t.bl_level.size() != 4 * t.bl_gain.size()) { t.bl_gain.clear(); t.bl_level.clear(); }
  }
  {
    size_t n = s.find("\nnoise:");
    if (n != std::string::npos) {
      size_t g = s.find("\n  gains:", n), sg = s.find("\n  sigma:", n);
      if (g != std::string::npos && sg != std::string::npos && list_after(s, g, s.size(), t.nz_gain) &&
          list_after(s, sg, s.size(), t.nz_sigma) && t.nz_sigma.size() != 64 * t.nz_gain.size()) {
        t.nz_gain.clear(); t.nz_sigma.clear();
      }
    }
  }
  return !t.locus.empty() || !t.ccms.empty() || t.has_lsc || !t.luts.empty();
}

namespace {
// The one or two ranges around v (sorted by lo): result = (1 - w) * i0 + w * i1. Inside a range:
// that one; in a gap: linear; outside all: the nearest. As the stock trigger trees blend.
struct Rng { float lo, hi; };
void blend(const std::vector<Rng>& r, float v, size_t& i0, size_t& i1, float& w) {
  i0 = i1 = 0; w = 0;
  if (r.empty() || v <= r[0].hi) return;
  for (size_t i = 0; i + 1 < r.size(); i++) {
    if (v <= r[i + 1].lo) { i0 = i; i1 = i + 1; float s = r[i + 1].lo - r[i].hi; w = s > 0 ? (v - r[i].hi) / s : 1; return; }
    if (v <= r[i + 1].hi) { i0 = i1 = i + 1; return; }
  }
  i0 = i1 = r.size() - 1;
}
}  // namespace

bool lsc_for(const Tuning& t, float lux, float K, std::vector<float> out[3]) {
  if (t.lsc_t.empty()) return false;
  // lux bands in file order (sorted by lux0), each with its tables sorted by k0
  std::vector<Rng> bands; std::vector<std::vector<size_t>> members;
  for (size_t i = 0; i < t.lsc_t.size(); i++) {
    const auto& L = t.lsc_t[i];
    size_t j = 0;
    for (; j < bands.size(); j++) if (bands[j].lo == L.lux0 && bands[j].hi == L.lux1) break;
    if (j == bands.size()) { bands.push_back({L.lux0, L.lux1}); members.emplace_back(); }
    members[j].push_back(i);
  }
  std::vector<size_t> order(bands.size());
  for (size_t i = 0; i < order.size(); i++) order[i] = i;
  std::sort(order.begin(), order.end(), [&](size_t x, size_t y) { return bands[x].lo < bands[y].lo; });
  std::vector<Rng> sb; for (size_t i : order) sb.push_back(bands[i]);
  for (int c = 0; c < 3; c++) out[c].assign(17 * 13, 0.f);
  auto add = [&](const std::vector<size_t>& mem, float wt) {
    std::vector<size_t> m = mem;
    std::sort(m.begin(), m.end(), [&](size_t x, size_t y) { return t.lsc_t[x].k0 < t.lsc_t[y].k0; });
    std::vector<Rng> ks; for (size_t i : m) ks.push_back({t.lsc_t[i].k0, t.lsc_t[i].k1});
    size_t a, b; float w;
    blend(ks, K, a, b, w);
    for (int c = 0; c < 3; c++)
      for (int i = 0; i < 17 * 13; i++)
        out[c][i] += wt * ((1 - w) * t.lsc_t[m[a]].c[c][i] + w * t.lsc_t[m[b]].c[c][i]);
  };
  size_t a, b; float w;
  blend(sb, lux, a, b, w);
  add(members[order[a]], 1 - w);
  if (b != a) add(members[order[b]], w);
  return true;
}

std::vector<float> curve_for(const Tuning& t, float lux) {
  if (t.luts.empty()) return {};
  if (lux < 0) lux = 270.f;
  std::vector<Rng> r; for (const auto& c : t.luts) r.push_back({c.lux0, c.lux1});
  size_t a, b; float w;
  blend(r, lux, a, b, w);
  std::vector<float> o = t.luts[a].y;
  if (a != b) for (size_t i = 0; i < o.size(); i++) o[i] = (1 - w) * o[i] + w * t.luts[b].y[i];
  return o;
}

std::vector<Tuning::Ccm> ccms_for_lux(const Tuning& t, float lux) {
  if (t.ccm_lux.empty() || lux < 0) return t.ccms;
  std::vector<Rng> r; for (const auto& c : t.ccm_lux) r.push_back({c.lux0, c.lux1});
  size_t a, b; float w;
  blend(r, lux, a, b, w);
  if (a == b) return t.ccm_lux[a].ccms;
  // a blend of the two bands at the union of their kelvin points (mired-linear inside each)
  auto at = [](const std::vector<Tuning::Ccm>& c, float K, float* o) {
    if (K <= c.front().k) { std::copy(c.front().m, c.front().m + 9, o); return; }
    if (K >= c.back().k) { std::copy(c.back().m, c.back().m + 9, o); return; }
    for (size_t i = 0; i + 1 < c.size(); i++)
      if (K <= c[i + 1].k) {
        float m0 = 1e6f / c[i].k, m1 = 1e6f / c[i + 1].k, f = m1 != m0 ? (1e6f / K - m0) / (m1 - m0) : 0;
        for (int j = 0; j < 9; j++) o[j] = c[i].m[j] + f * (c[i + 1].m[j] - c[i].m[j]);
        return;
      }
  };
  std::vector<float> ks;
  for (const auto& c : t.ccm_lux[a].ccms) ks.push_back(c.k);
  for (const auto& c : t.ccm_lux[b].ccms) ks.push_back(c.k);
  std::sort(ks.begin(), ks.end()); ks.erase(std::unique(ks.begin(), ks.end()), ks.end());
  std::vector<Tuning::Ccm> out;
  for (float K : ks) {
    Tuning::Ccm e; e.k = K; float m0[9], m1[9];
    at(t.ccm_lux[a].ccms, K, m0); at(t.ccm_lux[b].ccms, K, m1);
    for (int j = 0; j < 9; j++) e.m[j] = (1 - w) * m0[j] + w * m1[j];
    out.push_back(e);
  }
  return out;
}
