// JPEG output through libjpeg(-turbo) with a small EXIF block (APP1) written by hand.
#include "common.h"
#include <cstring>
#include <ctime>
#include <jpeglib.h>

namespace {
struct ExifWriter {
  // Little-endian TIFF inside APP1. Entries are written per IFD; values over 4 bytes go to a
  // data area after the IFDs.
  struct E { uint16_t tag, type; uint32_t count; std::vector<uint8_t> val; };
  static void p16(std::vector<uint8_t>& v, uint16_t x) { v.push_back(x & 255); v.push_back(x >> 8); }
  static void p32(std::vector<uint8_t>& v, uint32_t x) { for (int i = 0; i < 4; i++) v.push_back(x >> (8 * i) & 255); }
  static E ascii(uint16_t tag, const std::string& s) { E e{tag, 2, (uint32_t)s.size() + 1, {}}; e.val.assign(s.begin(), s.end()); e.val.push_back(0); return e; }
  static E short1(uint16_t tag, uint16_t x) { E e{tag, 3, 1, {}}; p16(e.val, x); return e; }
  static E long1(uint16_t tag, uint32_t x) { E e{tag, 4, 1, {}}; p32(e.val, x); return e; }
  static E rational(uint16_t tag, uint32_t n, uint32_t d) { E e{tag, 5, 1, {}}; p32(e.val, n); p32(e.val, d); return e; }

  // Serialize one IFD at offset `at` (from the TIFF header); returns bytes. `ptr_fix` gets the
  // offset of a LONG value to patch later (sub-IFD pointer), if tag matches.
  static std::vector<uint8_t> ifd(std::vector<E> es, uint32_t at, uint16_t ptr_tag, size_t* ptr_pos) {
    std::sort(es.begin(), es.end(), [](const E& a, const E& b) { return a.tag < b.tag; });
    std::vector<uint8_t> out, data;
    uint32_t data_at = at + 2 + 12 * (uint32_t)es.size() + 4;
    p16(out, (uint16_t)es.size());
    for (auto& e : es) {
      p16(out, e.tag); p16(out, e.type); p32(out, e.count);
      if (e.tag == ptr_tag && ptr_pos) *ptr_pos = out.size();
      if (e.val.size() <= 4) { auto v = e.val; v.resize(4, 0); out.insert(out.end(), v.begin(), v.end()); }
      else { p32(out, data_at + (uint32_t)data.size()); data.insert(data.end(), e.val.begin(), e.val.end()); if (data.size() & 1) data.push_back(0); }
    }
    p32(out, 0);
    out.insert(out.end(), data.begin(), data.end());
    return out;
  }
};

std::vector<uint8_t> build_exif(const ExifInfo& ex, int w, int h) {
  using X = ExifWriter;
  std::string dt = ex.datetime;
  if (dt.empty()) {
    char b[32]; std::time_t t = std::time(nullptr); std::tm tm; localtime_r(&t, &tm);
    std::strftime(b, sizeof b, "%Y:%m:%d %H:%M:%S", &tm); dt = b;
  }
  std::string sw = ex.software + (ex.frames ? " (" + std::to_string(ex.frames) + " frames)" : "");
  std::vector<X::E> ifd0 = {X::ascii(0x010F, ex.make), X::ascii(0x0110, ex.model), X::short1(0x0112, 1),
                            X::ascii(0x0131, sw), X::ascii(0x0132, dt), X::long1(0x8769, 0)};
  std::vector<X::E> exif = {X::ascii(0x9003, dt), X::ascii(0x9004, dt), X::long1(0xA002, w), X::long1(0xA003, h),
                            X::short1(0xA001, 1)};
  if (ex.exposure_s > 0) {
    if (ex.exposure_s < 1) exif.push_back(X::rational(0x829A, 1, (uint32_t)std::lround(1 / ex.exposure_s)));
    else exif.push_back(X::rational(0x829A, (uint32_t)std::lround(ex.exposure_s * 1000), 1000));
  }
  if (ex.iso > 0) exif.push_back(X::short1(0x8827, (uint16_t)std::min(65535.f, ex.iso)));
  std::vector<uint8_t> tiff = {'I', 'I', 42, 0, 8, 0, 0, 0};
  size_t ptr = 0;
  auto a = X::ifd(ifd0, 8, 0x8769, &ptr);
  uint32_t exif_at = 8 + (uint32_t)a.size();
  // patch the Exif IFD pointer (value field is 4 bytes after the count)
  size_t vpos = ptr;   // ptr is already the value field (2026-10-30: was +4, which wrote the next-IFD link instead)
  for (int i = 0; i < 4; i++) a[vpos + i] = exif_at >> (8 * i) & 255;
  auto b = X::ifd(exif, exif_at, 0, nullptr);
  tiff.insert(tiff.end(), a.begin(), a.end());
  tiff.insert(tiff.end(), b.begin(), b.end());
  std::vector<uint8_t> app1 = {'E', 'x', 'i', 'f', 0, 0};
  app1.insert(app1.end(), tiff.begin(), tiff.end());
  return app1;
}
}  // namespace

bool write_jpeg(const std::string& path, const Image8& img, int quality, const ExifInfo& ex, std::string& err) {
  FILE* fp = std::fopen(path.c_str(), "wb");
  if (!fp) { err = "cannot write " + path; return false; }
  jpeg_compress_struct c;
  jpeg_error_mgr jerr;
  c.err = jpeg_std_error(&jerr);
  jpeg_create_compress(&c);
  jpeg_stdio_dest(&c, fp);
  c.image_width = img.w; c.image_height = img.h;
  c.input_components = 3; c.in_color_space = JCS_RGB;
  jpeg_set_defaults(&c);
  jpeg_set_quality(&c, quality, TRUE);
  c.optimize_coding = FALSE;
  c.write_JFIF_header = FALSE;   // APP1 (EXIF) right after SOI, as EXIF wants
  c.dct_method = JDCT_ISLOW;
  jpeg_start_compress(&c, TRUE);
  auto exif = build_exif(ex, img.w, img.h);
  jpeg_write_marker(&c, JPEG_APP0 + 1, exif.data(), (unsigned)exif.size());
  while (c.next_scanline < c.image_height) {
    JSAMPROW row = (JSAMPROW)&img.rgb[(size_t)c.next_scanline * img.w * 3];
    jpeg_write_scanlines(&c, &row, 1);
  }
  jpeg_finish_compress(&c);
  jpeg_destroy_compress(&c);
  return std::fclose(fp) == 0;
}

// ---- Ultra HDR (2026-10-30) -----------------------------------------------------------------
// A JPEG with a gain map (Ultra HDR v1 / Adobe gain map XMP): the SDR photo first, with an XMP
// container directory and an MPF index, then a greyscale JPEG gain map with the hdrgm metadata.
// HDR displays show SDR * 2^(map * GainMapMax); others show the SDR photo. Written from the
// public Ultra HDR format description (developer.android.com/media/platform/hdr-image-format).
namespace {
std::vector<uint8_t> encode(const uint8_t* px, int w, int h, int comps, int quality,
                            const std::vector<std::pair<int, std::vector<uint8_t>>>& markers) {
  jpeg_compress_struct c; jpeg_error_mgr jerr;
  c.err = jpeg_std_error(&jerr);
  jpeg_create_compress(&c);
  unsigned char* buf = nullptr; unsigned long len = 0;
  jpeg_mem_dest(&c, &buf, &len);
  c.image_width = w; c.image_height = h;
  c.input_components = comps; c.in_color_space = comps == 1 ? JCS_GRAYSCALE : JCS_RGB;
  jpeg_set_defaults(&c);
  jpeg_set_quality(&c, quality, TRUE);
  c.write_JFIF_header = FALSE;
  c.dct_method = JDCT_ISLOW;
  jpeg_start_compress(&c, TRUE);
  for (auto& m : markers) jpeg_write_marker(&c, m.first, m.second.data(), (unsigned)m.second.size());
  while (c.next_scanline < c.image_height) {
    JSAMPROW row = (JSAMPROW)&px[(size_t)c.next_scanline * w * comps];
    jpeg_write_scanlines(&c, &row, 1);
  }
  jpeg_finish_compress(&c);
  std::vector<uint8_t> out(buf, buf + len);
  jpeg_destroy_compress(&c);
  std::free(buf);
  return out;
}
std::vector<uint8_t> xmp(const std::string& body) {
  static const char hdr[] = "http://ns.adobe.com/xap/1.0/";
  std::vector<uint8_t> v(hdr, hdr + sizeof hdr);   // with the NUL
  std::string x = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">" +
                  body + "</rdf:RDF></x:xmpmeta>";
  v.insert(v.end(), x.begin(), x.end());
  return v;
}
void be32(std::vector<uint8_t>& v, uint32_t x) { for (int i = 3; i >= 0; i--) v.push_back(x >> (8 * i) & 255); }
void be16(std::vector<uint8_t>& v, uint16_t x) { v.push_back(x >> 8); v.push_back(x & 255); }
void put32(uint8_t* p, uint32_t x) { for (int i = 0; i < 4; i++) p[i] = x >> (8 * (3 - i)) & 255; }
}  // namespace

bool write_ultrahdr(const std::string& path, const Image8& img, const Image8& gm, float gmax_log2, int quality,
                    const ExifInfo& ex, std::string& err) {
  char num[64];
  std::snprintf(num, sizeof num, "%.4f", gmax_log2);
  std::string g = num;
  auto gm_xmp = xmp("<rdf:Description xmlns:hdrgm=\"http://ns.adobe.com/hdr-gain-map/1.0/\" hdrgm:Version=\"1.0\""
                    " hdrgm:GainMapMin=\"0\" hdrgm:GainMapMax=\"" + g + "\" hdrgm:Gamma=\"1\" hdrgm:OffsetSDR=\"0.015625\""
                    " hdrgm:OffsetHDR=\"0.015625\" hdrgm:HDRCapacityMin=\"0\" hdrgm:HDRCapacityMax=\"" + g + "\""
                    " hdrgm:BaseRenditionIsHDR=\"False\"/>");
  auto gmj = encode(gm.rgb.data(), gm.w, gm.h, 1, 85, {{JPEG_APP0 + 1, gm_xmp}});
  auto pxmp = xmp("<rdf:Description xmlns:Container=\"http://ns.google.com/photos/1.0/container/\""
                  " xmlns:Item=\"http://ns.google.com/photos/1.0/container/item/\""
                  " xmlns:hdrgm=\"http://ns.adobe.com/hdr-gain-map/1.0/\" hdrgm:Version=\"1.0\"><Container:Directory><rdf:Seq>"
                  "<rdf:li rdf:parseType=\"Resource\"><Container:Item Item:Semantic=\"Primary\" Item:Mime=\"image/jpeg\"/></rdf:li>"
                  "<rdf:li rdf:parseType=\"Resource\"><Container:Item Item:Semantic=\"GainMap\" Item:Mime=\"image/jpeg\" Item:Length=\"" +
                  std::to_string(gmj.size()) + "\"/></rdf:li></rdf:Seq></Container:Directory></rdf:Description>");
  // MPF (CIPA DC-007), big endian: IFD with version, image count, MP entry (2 x 16 bytes)
  std::vector<uint8_t> mpf = {'M', 'P', 'F', 0, 'M', 'M', 0, 42};
  be32(mpf, 8);
  be16(mpf, 3);
  be16(mpf, 0xB000); be16(mpf, 7); be32(mpf, 4); mpf.insert(mpf.end(), {'0', '1', '0', '0'});
  be16(mpf, 0xB001); be16(mpf, 4); be32(mpf, 1); be32(mpf, 2);
  be16(mpf, 0xB002); be16(mpf, 7); be32(mpf, 32); be32(mpf, 8 + 2 + 3 * 12 + 4);
  be32(mpf, 0);   // no next IFD
  size_t ent = mpf.size();
  be32(mpf, 0x20030000); be32(mpf, 0); be32(mpf, 0); be16(mpf, 0); be16(mpf, 0);   // primary: size patched below
  be32(mpf, 0); be32(mpf, (uint32_t)gmj.size()); be32(mpf, 0); be16(mpf, 0); be16(mpf, 0);   // gain map: offset patched
  auto exif = build_exif(ex, img.w, img.h);
  auto pj = encode(img.rgb.data(), img.w, img.h, 3, quality, {{JPEG_APP0 + 1, exif}, {JPEG_APP0 + 1, pxmp}, {JPEG_APP0 + 2, mpf}});
  // find our MPF segment and patch the sizes and the offset (relative to its endian field)
  size_t at = 0;
  for (size_t i = 2; i + 8 < pj.size(); ) {
    if (pj[i] != 0xFF) break;
    size_t len = (size_t)pj[i + 2] << 8 | pj[i + 3];
    if (pj[i + 1] == 0xE2 && !std::memcmp(&pj[i + 4], "MPF", 4)) { at = i + 4; break; }
    i += 2 + len;
  }
  if (!at) { err = "MPF segment not found"; return false; }
  size_t endian = at + 4;
  put32(&pj[at + ent + 4], (uint32_t)pj.size());
  put32(&pj[at + ent + 16 + 8], (uint32_t)(pj.size() - endian));
  FILE* fp = std::fopen(path.c_str(), "wb");
  if (!fp) { err = "cannot write " + path; return false; }
  bool ok = std::fwrite(pj.data(), 1, pj.size(), fp) == pj.size() && std::fwrite(gmj.data(), 1, gmj.size(), fp) == gmj.size();
  return std::fclose(fp) == 0 && ok;
}
