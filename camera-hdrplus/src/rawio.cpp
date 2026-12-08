// Raw frame input: a small DNG/TIFF reader (uncompressed CFA only), MIPI CSI-2 packed 10-bit,
// 16-bit little endian, and 8-bit RGB (PPM or headerless RGB24) for the fallback mode.
#include "common.h"
#include <cstring>
#include <fstream>
#include <map>

static bool slurp(const std::string& path, std::vector<uint8_t>& buf) {
  std::ifstream f(path, std::ios::binary);
  if (!f) return false;
  f.seekg(0, std::ios::end);
  size_t n = (size_t)f.tellg();
  f.seekg(0);
  buf.resize(n);
  f.read((char*)buf.data(), n);
  return (bool)f;
}

bool parse_cfa(const std::string& s, int cfa[4]) {
  if (s.size() != 4) return false;
  for (int i = 0; i < 4; i++) {
    char c = s[i] | 0x20;
    cfa[i] = c == 'r' ? 0 : c == 'g' ? 1 : c == 'b' ? 2 : -1;
    if (cfa[i] < 0) return false;
  }
  return true;
}

namespace {
struct Tiff {
  const std::vector<uint8_t>& b;
  bool le = true;
  explicit Tiff(const std::vector<uint8_t>& buf) : b(buf) {}
  uint16_t u16(size_t o) const {
    if (o + 2 > b.size()) return 0;
    return le ? b[o] | b[o + 1] << 8 : b[o] << 8 | b[o + 1];
  }
  uint32_t u32(size_t o) const {
    if (o + 4 > b.size()) return 0;
    return le ? b[o] | b[o + 1] << 8 | b[o + 2] << 16 | (uint32_t)b[o + 3] << 24
              : (uint32_t)b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3];
  }
};
struct Entry { uint16_t type = 0; uint32_t count = 0; size_t off = 0; };  // off = where the value lives
using Ifd = std::map<uint16_t, Entry>;

int type_size(int t) {
  switch (t) { case 1: case 2: case 6: case 7: return 1; case 3: case 8: return 2;
    case 4: case 9: case 11: case 13: return 4; case 5: case 10: case 12: return 8; }
  return 1;
}

Ifd read_ifd(const Tiff& t, size_t off, size_t* next) {
  Ifd m;
  int n = t.u16(off);
  for (int i = 0; i < n; i++) {
    size_t e = off + 2 + 12 * i;
    Entry en;
    uint16_t tag = t.u16(e);
    en.type = t.u16(e + 2);
    en.count = t.u32(e + 4);
    size_t sz = (size_t)type_size(en.type) * en.count;
    en.off = sz <= 4 ? e + 8 : t.u32(e + 8);
    m[tag] = en;
  }
  if (next) *next = t.u32(off + 2 + 12 * n);
  return m;
}

double num(const Tiff& t, const Entry& e, int i = 0) {
  size_t o = e.off + (size_t)i * type_size(e.type);
  switch (e.type) {
    case 1: case 7: return t.b[o];
    case 3: return t.u16(o);
    case 8: return (int16_t)t.u16(o);
    case 4: return t.u32(o);
    case 9: return (int32_t)t.u32(o);
    case 5: { double d = t.u32(o + 4); return d ? t.u32(o) / d : 0; }
    case 10: { double d = (int32_t)t.u32(o + 4); return d ? (int32_t)t.u32(o) / d : 0; }
    case 11: { float f; uint32_t u = t.u32(o); std::memcpy(&f, &u, 4); return f; }
  }
  return 0;
}
std::string str(const Tiff& t, const Entry& e) {
  std::string s;
  for (uint32_t i = 0; i < e.count && e.off + i < t.b.size(); i++) { char c = t.b[e.off + i]; if (!c) break; s += c; }
  return s;
}
}  // namespace

bool read_dng(const std::string& path, RawFrame& out, std::string& err) {
  std::vector<uint8_t> buf;
  if (!slurp(path, buf) || buf.size() < 8) { err = "cannot read " + path; return false; }
  Tiff t(buf);
  if (buf[0] == 'M') t.le = false;
  else if (buf[0] != 'I') { err = "not a TIFF/DNG file"; return false; }
  // Collect IFD0, its chain and SubIFDs; pick the CFA image.
  std::vector<Ifd> ifds;
  size_t off = t.u32(4);
  for (int guard = 0; off && off < buf.size() && guard < 8; guard++) {
    size_t next = 0;
    ifds.push_back(read_ifd(t, off, &next));
    off = next;
  }
  Ifd ifd0 = ifds.empty() ? Ifd() : ifds[0];
  for (size_t k = 0; k < ifds.size() && k < 8; k++) {
    auto it = ifds[k].find(330);
    if (it == ifds[k].end()) continue;
    for (uint32_t i = 0; i < it->second.count; i++)
      ifds.push_back(read_ifd(t, (size_t)num(t, it->second, i), nullptr));
  }
  const Ifd* raw = nullptr;
  for (auto& d : ifds) {
    auto p = d.find(262);
    if (p != d.end() && num(t, p->second) == 32803) { raw = &d; break; }
  }
  if (!raw) { err = "no CFA image in DNG"; return false; }
  const Ifd& r = *raw;
  auto get = [&](const Ifd& d, uint16_t tag, double def) {
    auto p = d.find(tag); return p == d.end() ? def : num(t, p->second);
  };
  if (get(r, 259, 1) != 1) { err = "compressed DNG is not supported"; return false; }
  int w = (int)get(r, 256, 0), h = (int)get(r, 257, 0), bps = (int)get(r, 258, 16);
  if (w <= 0 || h <= 0 || (bps != 16 && bps != 8)) { err = "unsupported DNG layout"; return false; }
  out.w = w & ~1; out.h = h & ~1;
  out.data.assign((size_t)out.w * out.h, 0);
  int bpp = bps / 8;
  auto put_rows = [&](size_t src, int y0, int rows, int x0, int cols, int src_w) {
    for (int y = 0; y < rows; y++) {
      int yy = y0 + y; if (yy >= out.h) break;
      for (int x = 0; x < cols; x++) {
        int xx = x0 + x; if (xx >= out.w) continue;
        size_t o = src + ((size_t)y * src_w + x) * bpp;
        out.data[(size_t)yy * out.w + xx] = bpp == 2 ? t.u16(o) : buf[o];
      }
    }
  };
  if (r.count(273)) {
    const Entry& so = r.at(273);
    int rps = (int)get(r, 278, h);
    for (uint32_t s = 0; s < so.count; s++) put_rows((size_t)num(t, so, s), s * rps, rps, 0, w, w);
  } else if (r.count(324)) {
    const Entry& to = r.at(324);
    int tw = (int)get(r, 322, 0), th = (int)get(r, 323, 0);
    int across = (w + tw - 1) / tw;
    for (uint32_t s = 0; s < to.count; s++)
      put_rows((size_t)num(t, to, s), (s / across) * th, th, (s % across) * tw, tw, tw);
  } else { err = "DNG without strips or tiles"; return false; }

  if (r.count(33422)) {
    const Entry& c = r.at(33422);
    for (int i = 0; i < 4 && i < (int)c.count; i++) out.cfa[i] = (int)num(t, c, i);
  }
  if (r.count(50714)) {
    const Entry& bl = r.at(50714);
    for (int i = 0; i < 4; i++) out.black[i] = (float)num(t, bl, bl.count >= 4 ? i : 0);
  } else for (float& b : out.black) b = 0;
  out.white = (float)get(r, 50717, (1 << bps) - 1);
  for (const Ifd* d : std::initializer_list<const Ifd*>{&r, &ifd0}) {
    if (d->count(50728)) {
      const Entry& n = d->at(50728);
      for (int i = 0; i < 3; i++) { double v = num(t, n, i); out.wb[i] = v > 0 ? (float)(1.0 / v) : 0; }
      break;
    }
  }
  if (ifd0.count(271)) out.make = str(t, ifd0.at(271));
  if (ifd0.count(272)) out.model = str(t, ifd0.at(272));
  Ifd exif;
  if (ifd0.count(34665)) exif = read_ifd(t, (size_t)num(t, ifd0.at(34665)), nullptr);
  for (const Ifd* d : std::initializer_list<const Ifd*>{&exif, &ifd0, &r}) {
    if (!out.exposure_s && d->count(33434)) out.exposure_s = (float)num(t, d->at(33434));
    if (!out.iso && d->count(34855)) out.iso = (float)num(t, d->at(34855));
  }
  return true;
}

// MIPI CSI-2 RAW10 (V4L2 "pBAA"/SBGGR10P): 4 pixels in 5 bytes, high 8 bits first, then the
// four low 2-bit parts in the fifth byte. `stride` is the line length in bytes (0 = w*5/4).
bool read_packed10(const std::string& path, int w, int h, int stride, RawFrame& out, std::string& err) {
  std::vector<uint8_t> buf;
  if (!slurp(path, buf)) { err = "cannot read " + path; return false; }
  if (!stride) stride = w * 5 / 4;
  if (buf.size() < (size_t)stride * (h - 1) + w * 5 / 4) { err = "file too small for " + std::to_string(w) + "x" + std::to_string(h); return false; }
  out.w = w & ~1; out.h = h & ~1;
  out.data.resize((size_t)out.w * out.h);
  parallel_for(out.h, [&](int y) {
    const uint8_t* s = buf.data() + (size_t)y * stride;
    uint16_t* d = out.data.data() + (size_t)y * out.w;
    for (int x = 0; x + 3 < out.w; x += 4, s += 5) {
      uint8_t lo = s[4];
      d[x] = s[0] << 2 | (lo & 3);
      d[x + 1] = s[1] << 2 | (lo >> 2 & 3);
      d[x + 2] = s[2] << 2 | (lo >> 4 & 3);
      d[x + 3] = s[3] << 2 | (lo >> 6 & 3);
    }
  });
  return true;
}

bool read_raw16(const std::string& path, int w, int h, int stride, RawFrame& out, std::string& err) {
  std::vector<uint8_t> buf;
  if (!slurp(path, buf)) { err = "cannot read " + path; return false; }
  if (!stride) stride = w * 2;
  if (buf.size() < (size_t)stride * (h - 1) + w * 2) { err = "file too small"; return false; }
  out.w = w & ~1; out.h = h & ~1;
  out.data.resize((size_t)out.w * out.h);
  for (int y = 0; y < out.h; y++)
    for (int x = 0; x < out.w; x++) {
      const uint8_t* s = buf.data() + (size_t)y * stride + 2 * x;
      out.data[(size_t)y * out.w + x] = s[0] | s[1] << 8;
    }
  return true;
}

bool write_raw16(const std::string& path, const RawFrame& f) {
  FILE* fp = std::fopen(path.c_str(), "wb");
  if (!fp) return false;
  bool ok = std::fwrite(f.data.data(), 2, f.data.size(), fp) == f.data.size();
  return std::fclose(fp) == 0 && ok;
}

// 8-bit RGB: binary PPM (P6), or headerless RGB24 of w x h.
bool read_rgb(const std::string& path, int w, int h, std::vector<uint8_t>& out, std::string& err) {
  std::vector<uint8_t> buf;
  if (!slurp(path, buf)) { err = "cannot read " + path; return false; }
  size_t off = 0;
  if (buf.size() > 2 && buf[0] == 'P' && buf[1] == '6') {
    int vals[3], k = 0; size_t i = 2;
    while (k < 3 && i < buf.size()) {
      while (i < buf.size() && (isspace(buf[i]) || buf[i] == '#')) {
        if (buf[i] == '#') while (i < buf.size() && buf[i] != '\n') i++;
        else i++;
      }
      int v = 0; while (i < buf.size() && isdigit(buf[i])) v = v * 10 + (buf[i++] - '0');
      vals[k++] = v;
    }
    i++;
    if (vals[0] != w || vals[1] != h || vals[2] != 255) { err = "PPM size or depth mismatch"; return false; }
    off = i;
  }
  size_t need = (size_t)w * h * 3;
  if (buf.size() < off + need) { err = "file too small for RGB24"; return false; }
  out.assign(buf.begin() + off, buf.begin() + off + need);
  return true;
}
