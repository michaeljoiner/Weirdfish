// SPDX-License-Identifier: MIT
// phone-pocketd: streaming Pocket TTS (Kyutai, 100M, CC BY 4.0 weights) on onnxruntime, for the
// assistant. Same line protocol as `phone-voxd tts` (assistant.mjs talks to both):
//
//   phone-pocketd DIR VOICE THREADS
//     DIR: the sherpa-onnx Pocket TTS export (lm_main, lm_flow, encoder, decoder,
//     text_conditioner .onnx, int8 where present) plus tokens.tsv (made from vocab.json and
//     token_scores.json by tools/pocket-tokens.py). VOICE: either a .wav (24 kHz mono 16-bit,
//     up to 10 s, run through the encoder and one lm_main prefill at load) or a .state file:
//     the lm_main state after that prefill, saved ready to use (tools/pocket-export-2610.py
//     writes one from Kyutai's own voice embeddings). A .state voice needs no encoder.onnx.
//   stdin:  S <id> <sid> <speed> <text>   speak (sid and speed are ignored: Pocket has neither)
//           C <id>                        cancel that request and every earlier one
//           Q                             quit
//   stdout: {"ready":1,"rate":24000,...} once, then per audio chunk "A <id> <nbytes>\n" + s16le
//           PCM, and per request {"done":<id>,"first_ms":..,"gen_ms":..,"audio_ms":..,"cpu_ms":..}
//
// Why not sherpa-onnx's own Pocket support: it makes every frame of a sentence before decoding
// any audio, and it conditions on the voice again for every sentence. Here the voice prefill is
// done once and kept, and audio is decoded and written after the first 2 frames (160 ms), so the
// first sound comes in about the time of the text prefill plus two frames.
// The inference steps follow sherpa-onnx (Apache-2.0, sherpa-onnx/csrc/offline-tts-pocket-*) and
// Kyutai's reference (pocket-tts, MIT); the tokenizer is the same unigram search as sherpa-onnx's
// SentencePieceTokenizer. License of this file: MIT like the rest of port/.
//
// Env: POCKET_TEMP (0.7), POCKET_STEPS (flow steps, 1), POCKET_GAIN (1.0), POCKET_FIRST (frames
// before the first audio, 2), POCKET_CHUNK (frames per later chunk, 4), POCKET_DEBUG=1.
#include <ctype.h>
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

#include <random>
#include <string>
#include <unordered_map>
#include <vector>

#include "onnxruntime_cxx_api.h"

static double now_ms() {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static double cpu_ms() {
  struct rusage u;
  getrusage(RUSAGE_SELF, &u);
  return u.ru_utime.tv_sec * 1e3 + u.ru_utime.tv_usec / 1e3 + u.ru_stime.tv_sec * 1e3 + u.ru_stime.tv_usec / 1e3;
}
static bool exists(const std::string &p) { return access(p.c_str(), R_OK) == 0; }
static bool debug = false;
#define DBG(...) do { if (debug) fprintf(stderr, __VA_ARGS__); } while (0)

// ---------------------------------------------------------------- tokenizer (unigram, byte fallback)

struct Tokenizer {
  struct Node { std::unordered_map<unsigned char, int> next; int id = -1; float score = 0; };
  std::vector<Node> trie{Node()};
  int byte_id[256];
  float byte_score[256];

  static std::string unhex(const char *h) {
    std::string s;
    for (; h[0] && h[1]; h += 2) { unsigned v; sscanf(h, "%2x", &v); s.push_back((char)v); }
    return s;
  }
  bool load(const std::string &path) {
    FILE *f = fopen(path.c_str(), "r");
    if (!f) return false;
    for (int i = 0; i < 256; i++) { byte_id[i] = -1; byte_score[i] = -1e30f; }
    char hex[4096];
    int id;
    float score;
    while (fscanf(f, "%4095s %d %f", hex, &id, &score) == 3) {
      std::string tok = unhex(hex);
      int node = 0;
      for (unsigned char c : tok) {
        auto it = trie[node].next.find(c);
        if (it == trie[node].next.end()) { trie[node].next[c] = trie.size(); trie.push_back(Node()); node = trie.size() - 1; }
        else node = it->second;
      }
      trie[node].id = id;
      trie[node].score = score;
      unsigned b;
      if (tok.size() == 6 && sscanf(tok.c_str(), "<0x%2X>", &b) == 1) { byte_id[b] = id; byte_score[b] = score; }
    }
    fclose(f);
    return trie.size() > 1;
  }
  std::vector<int64_t> encode(const std::string &in) const {
    std::string t;
    for (char c : in) { if (c == ' ') t += "\xE2\x96\x81"; else t.push_back(c); }
    if (t.rfind("\xE2\x96\x81", 0) != 0) t.insert(0, "\xE2\x96\x81");
    int n = t.size();
    std::vector<float> dp(n + 1, -1e30f);
    std::vector<int> back(n + 1, -1), bid(n + 1, -1);
    dp[n] = 0;
    for (int i = n - 1; i >= 0; --i) {
      int node = 0;
      for (int j = i; j < n; ++j) {
        auto it = trie[node].next.find((unsigned char)t[j]);
        if (it == trie[node].next.end()) break;
        node = it->second;
        if (trie[node].id >= 0 && trie[node].score + dp[j + 1] > dp[i]) { dp[i] = trie[node].score + dp[j + 1]; back[i] = j + 1; bid[i] = trie[node].id; }
      }
      if (back[i] < 0) { unsigned char b = t[i]; dp[i] = byte_score[b] + dp[i + 1]; back[i] = i + 1; bid[i] = byte_id[b]; }
    }
    std::vector<int64_t> ids;
    for (int i = 0; i < n;) { if (back[i] <= i || bid[i] < 0) break; ids.push_back(bid[i]); i = back[i]; }
    return ids;
  }
};

// ---------------------------------------------------------------- onnx helpers

static Ort::Env *env;
static Ort::SessionOptions opts;
static Ort::AllocatorWithDefaultOptions alloc;
static Ort::MemoryInfo mem = Ort::MemoryInfo::CreateCpu(OrtDeviceAllocator, OrtMemTypeDefault);

struct Model {
  Ort::Session *s = nullptr;
  std::vector<std::string> in, out;
  std::vector<const char *> inp, outp;
  void load(const std::string &path) {
    s = new Ort::Session(*env, path.c_str(), opts);
    for (size_t i = 0; i < s->GetInputCount(); i++) in.push_back(s->GetInputNameAllocated(i, alloc).get());
    for (size_t i = 0; i < s->GetOutputCount(); i++) out.push_back(s->GetOutputNameAllocated(i, alloc).get());
    for (auto &x : in) inp.push_back(x.c_str());
    for (auto &x : out) outp.push_back(x.c_str());
    if (debug) {
      fprintf(stderr, "%s:", path.c_str());
      for (size_t i = 0; i < in.size(); i++) {
        auto tinfo = s->GetInputTypeInfo(i);
        auto sh = tinfo.GetTensorTypeAndShapeInfo().GetShape();
        fprintf(stderr, " in %s[", in[i].c_str());
        for (auto d : sh) fprintf(stderr, "%lld,", (long long)d);
        fprintf(stderr, "]");
      }
      fprintf(stderr, " | out");
      for (auto &o : out) fprintf(stderr, " %s", o.c_str());
      fprintf(stderr, "\n");
    }
  }
  std::vector<Ort::Value> run(std::vector<Ort::Value> &inputs) {
    return s->Run(Ort::RunOptions{nullptr}, inp.data(), inputs.data(), inputs.size(), outp.data(), outp.size());
  }
  // Zero tensors shaped like inputs [from, end) with dynamic dims set to 1 (as sherpa-onnx does).
  std::vector<Ort::Value> zero_states(size_t from) {
    std::vector<Ort::Value> v;
    for (size_t i = from; i < in.size(); i++) {
      auto tinfo = s->GetInputTypeInfo(i);   // keep alive: the shape info below points into it
      auto ti = tinfo.GetTensorTypeAndShapeInfo();
      auto sh = ti.GetShape();
      for (auto &d : sh) if (d < 0) d = 1;
      Ort::Value t = Ort::Value::CreateTensor(alloc, sh.data(), sh.size(), ti.GetElementType());
      size_t bytes = ti.GetElementType() == ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64 ? 8 : ti.GetElementType() == ONNX_TENSOR_ELEMENT_DATA_TYPE_BOOL ? 1 : 4;
      size_t count = 1;
      for (auto d : sh) count *= d;
      memset(t.GetTensorMutableRawData(), 0, count * bytes);
      v.push_back(std::move(t));
    }
    return v;
  }
};

// A tensor that shares the data of another (onnxruntime never writes to inputs).
static Ort::Value view(Ort::Value &v) {
  auto ti = v.GetTensorTypeAndShapeInfo();
  auto sh = ti.GetShape();
  auto et = ti.GetElementType();
  size_t bytes = et == ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64 ? 8 : et == ONNX_TENSOR_ELEMENT_DATA_TYPE_BOOL ? 1 : 4;
  return Ort::Value::CreateTensor(mem, v.GetTensorMutableRawData(), ti.GetElementCount() * bytes, sh.data(), sh.size(), et);
}

static Model lm_main, lm_flow, encoder, decoder, conditioner;
static Tokenizer tok;
static std::vector<Ort::Value> voice_state;   // lm_main state after the voice prefill
static int latent_dim = 32, cond_dim = 1024;
static float temp = 0.7f, gain = 1.0f;
static int steps = 1, first_frames = 2, chunk_frames = 4;

static std::vector<Ort::Value> run_lm_main(Ort::Value seq, Ort::Value emb, std::vector<Ort::Value> &state, bool view_state) {
  std::vector<Ort::Value> in;
  in.push_back(std::move(seq));
  in.push_back(std::move(emb));
  for (auto &s : state) in.push_back(view_state ? view(s) : std::move(s));
  return lm_main.run(in);
}

// .state voice: "PKST", u32 count, then per tensor u32 onnx element type (1 float, 7 int64),
// u32 ndim, i64 dims[ndim], raw little-endian data. Tensors are in lm_main state input order. A tensor
// shorter than lm_main's fixed input shape along one axis (the KV caches: only the filled positions are
// saved) is zero-padded to that shape here.
static bool read_state(const char *path, std::vector<Ort::Value> &out) {
  FILE *f = fopen(path, "rb");
  if (!f) return false;
  char magic[4];
  uint32_t n = 0;
  bool ok = fread(magic, 1, 4, f) == 4 && !memcmp(magic, "PKST", 4) && fread(&n, 4, 1, f) == 1 && n < 1000;
  for (uint32_t i = 0; ok && i < n; i++) {
    uint32_t et = 0, nd = 0;
    ok = fread(&et, 4, 1, f) == 1 && fread(&nd, 4, 1, f) == 1 && nd <= 8 && (et == 1 || et == 7);
    if (!ok) break;
    std::vector<int64_t> sh(nd);
    ok = nd == 0 || fread(sh.data(), 8, nd, f) == nd;
    if (!ok) break;
    size_t count = 1;
    for (auto d : sh) count *= (size_t)d;
    auto type = et == 7 ? ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64 : ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT;
    Ort::Value t = Ort::Value::CreateTensor(alloc, sh.data(), sh.size(), type);
    ok = count == 0 || fread(t.GetTensorMutableRawData(), et == 7 ? 8 : 4, count, f) == count;
    out.push_back(std::move(t));
  }
  fclose(f);
  return ok;
}

static bool read_wav24k(const char *path, std::vector<float> &out) {
  FILE *f = fopen(path, "rb");
  if (!f) return false;
  std::vector<unsigned char> b;
  unsigned char buf[65536];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) b.insert(b.end(), buf, buf + n);
  fclose(f);
  if (b.size() < 44 || memcmp(b.data(), "RIFF", 4)) return false;
  size_t p = 12;
  int ch = 1, bits = 16, rate = 0;
  while (p + 8 <= b.size()) {
    uint32_t sz = b[p + 4] | b[p + 5] << 8 | b[p + 6] << 16 | (uint32_t)b[p + 7] << 24;
    if (!memcmp(&b[p], "fmt ", 4)) { ch = b[p + 10] | b[p + 11] << 8; rate = b[p + 12] | b[p + 13] << 8 | b[p + 14] << 16; bits = b[p + 22] | b[p + 23] << 8; }
    if (!memcmp(&b[p], "data", 4)) {
      if (bits != 16 || rate != 24000) { fprintf(stderr, "voice must be 24 kHz 16-bit (got %d Hz %d bit)\n", rate, bits); return false; }
      size_t frames = std::min<size_t>(sz, b.size() - p - 8) / (2 * ch);
      if (frames > 240000) frames = 240000;   // 10 s
      for (size_t i = 0; i < frames; i++) { int16_t v = b[p + 8 + i * 2 * ch] | b[p + 9 + i * 2 * ch] << 8; out.push_back(v / 32768.f); }
      return true;
    }
    p += 8 + sz + (sz & 1);
  }
  return false;
}

// ---------------------------------------------------------------- requests (same as phone-voxd)

struct Req { int id; std::string text; Req *next; };
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER, out_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static Req *head = nullptr, *tail = nullptr;
static volatile int cancel_id = -1, quitting = 0;

static void *reader(void *) {
  char *line = nullptr;
  size_t cap = 0;
  while (getline(&line, &cap, stdin) > 0) {
    line[strcspn(line, "\n")] = 0;
    if (line[0] == 'Q') break;
    if (line[0] == 'C') { cancel_id = atoi(line + 2); continue; }
    if (line[0] != 'S') continue;
    char *p = line + 2, *e;
    Req *r = new Req();
    r->id = strtol(p, &e, 10); p = e;
    strtol(p, &e, 10); p = e;      // sid
    strtof(p, &e); p = e;          // speed
    while (*p == ' ') p++;
    r->text = p;
    r->next = nullptr;
    pthread_mutex_lock(&mu);
    if (tail) tail->next = r; else head = r;
    tail = r;
    pthread_cond_signal(&cv);
    pthread_mutex_unlock(&mu);
  }
  pthread_mutex_lock(&mu);
  quitting = 1;
  cancel_id = 1 << 30;
  pthread_cond_signal(&cv);
  pthread_mutex_unlock(&mu);
  return nullptr;
}

struct Job { int id; double t0, first; long samples; bool quiet; };

static void emit_audio(Job &j, const float *s, size_t n) {
  if (j.first < 0) j.first = now_ms() - j.t0;
  j.samples += n;
  if (j.quiet) return;
  std::vector<int16_t> pcm(n);
  for (size_t i = 0; i < n; i++) {
    float v = s[i] * gain * 32767.f;
    pcm[i] = v > 32767.f ? 32767 : v < -32768.f ? -32768 : (int16_t)v;
  }
  pthread_mutex_lock(&out_mu);
  printf("A %d %zu\n", j.id, n * 2);
  fwrite(pcm.data(), 2, n, stdout);
  fflush(stdout);
  pthread_mutex_unlock(&out_mu);
}

// Split into sentences at . ! ? (followed by a space) so each piece starts its own prefill;
// Kyutai's reference splits the same way (at sentence ends, up to about 50 tokens).
static std::vector<std::string> sentences(const std::string &t) {
  std::vector<std::string> out;
  std::string cur;
  for (size_t i = 0; i < t.size(); i++) {
    cur.push_back(t[i]);
    bool end = (t[i] == '.' || t[i] == '!' || t[i] == '?') && (i + 1 == t.size() || t[i + 1] == ' ');
    if (end && cur.size() > 1) { out.push_back(cur); cur.clear(); }
  }
  out.push_back(cur);
  std::vector<std::string> clean;
  for (auto &s : out) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    if (a != std::string::npos) clean.push_back(s.substr(a, b - a + 1));
  }
  return clean;
}

static void speak_sentence(std::string text, Job &j, std::mt19937 &rng) {
  int words = 1;
  for (char c : text) if (c == ' ') words++;
  int after_eos = (words <= 4 ? 3 : 1) + 2;   // reference: guess + 2
  if (text[0] >= 'a' && text[0] <= 'z') text[0] -= 32;
  char last = text.back();
  if (isalnum((unsigned char)last)) text += ".";
  std::vector<int64_t> ids = tok.encode(text);
  std::vector<int64_t> sh = {1, (int64_t)ids.size()};
  std::vector<Ort::Value> ci;
  ci.push_back(Ort::Value::CreateTensor<int64_t>(mem, ids.data(), ids.size(), sh.data(), sh.size()));
  Ort::Value temb = std::move(conditioner.run(ci)[0]);
  DBG("text %zu tokens\n", ids.size());

  // state = voice state (shared, read only) + this text
  std::vector<int64_t> es = {1, 0, latent_dim};
  float dummy = 0;
  auto out = run_lm_main(Ort::Value::CreateTensor<float>(mem, &dummy, 0, es.data(), es.size()), std::move(temb), voice_state, true);
  std::vector<Ort::Value> state;
  for (size_t i = 2; i < out.size(); i++) state.push_back(std::move(out[i]));

  std::vector<float> cur(latent_dim, NAN);
  std::vector<int64_t> cs = {1, 1, latent_dim}, ets = {1, 0, cond_dim}, ns = {1, latent_dim}, st = {1, 1};
  std::normal_distribution<float> nd(0.f, sqrtf(temp));
  std::vector<float> lat;          // frames not decoded yet
  int pending = 0, decoded = 0, eos_step = -1;
  auto dstate = decoder.zero_states(1);
  int max_frames = 40 + (int)ids.size() * 4;   // about 3 s per 10 tokens plus margin
  auto decode = [&](int nf) {
    std::vector<int64_t> ds = {1, nf, latent_dim};
    std::vector<Ort::Value> di;
    di.push_back(Ort::Value::CreateTensor<float>(mem, lat.data(), nf * latent_dim, ds.data(), ds.size()));
    for (auto &s : dstate) di.push_back(std::move(s));
    auto o = decoder.run(di);
    dstate.clear();
    for (size_t i = 1; i < o.size(); i++) dstate.push_back(std::move(o[i]));
    emit_audio(j, o[0].GetTensorData<float>(), o[0].GetTensorTypeAndShapeInfo().GetElementCount());
    lat.erase(lat.begin(), lat.begin() + nf * latent_dim);
    pending -= nf;
    decoded += nf;
  };
  for (int step = 0; step < max_frames; step++) {
    if (j.id <= cancel_id) return;
    auto o = run_lm_main(Ort::Value::CreateTensor<float>(mem, cur.data(), cur.size(), cs.data(), cs.size()),
                         Ort::Value::CreateTensor<float>(mem, &dummy, 0, ets.data(), ets.size()), state, false);
    state.clear();
    for (size_t i = 2; i < o.size(); i++) state.push_back(std::move(o[i]));
    float eos = o[1].GetTensorData<float>()[0];
    if (eos_step < 0 && eos > -4.f) eos_step = step;
    if (eos_step >= 0 && step >= eos_step + after_eos) break;
    std::vector<float> x(latent_dim);
    for (auto &v : x) v = temp > 0 ? nd(rng) : 0.f;
    for (int k = 0; k < steps; k++) {
      float s = (float)k / steps, t = s + 1.f / steps;
      std::vector<Ort::Value> fi;
      fi.push_back(view(o[0]));
      fi.push_back(Ort::Value::CreateTensor<float>(mem, &s, 1, st.data(), st.size()));
      fi.push_back(Ort::Value::CreateTensor<float>(mem, &t, 1, st.data(), st.size()));
      fi.push_back(Ort::Value::CreateTensor<float>(mem, x.data(), x.size(), ns.data(), ns.size()));
      auto f = lm_flow.run(fi);
      const float *fl = f[0].GetTensorData<float>();
      for (int i = 0; i < latent_dim; i++) x[i] += fl[i] / steps;
    }
    cur = x;
    lat.insert(lat.end(), x.begin(), x.end());
    pending++;
    if ((decoded == 0 && pending >= first_frames) || (decoded > 0 && pending >= chunk_frames)) decode(pending);
  }
  if (pending > 0 && j.id > cancel_id) decode(pending);
}

int main(int argc, char **argv) {
  setvbuf(stdout, nullptr, _IOFBF, 1 << 16);
  if (argc < 4) { fprintf(stderr, "usage: phone-pocketd DIR VOICE.wav|VOICE.state THREADS\n"); return 2; }
  std::string dir = argv[1];
  int threads = atoi(argv[3]);
  const char *e;
  debug = (e = getenv("POCKET_DEBUG")) && *e == '1';
  if ((e = getenv("POCKET_TEMP"))) temp = atof(e);
  if ((e = getenv("POCKET_STEPS"))) steps = std::max(1, atoi(e));
  if ((e = getenv("POCKET_GAIN"))) gain = atof(e);
  if ((e = getenv("POCKET_FIRST"))) first_frames = std::max(1, atoi(e));
  if ((e = getenv("POCKET_CHUNK"))) chunk_frames = std::max(1, atoi(e));
  double t0 = now_ms();
  env = new Ort::Env(ORT_LOGGING_LEVEL_ERROR, "pocketd");
  opts.SetIntraOpNumThreads(threads);
  opts.SetInterOpNumThreads(1);
  opts.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
  std::string vp = argv[2];
  bool state_voice = vp.size() > 6 && vp.compare(vp.size() - 6, 6, ".state") == 0;
  auto pick = [&](const char *stem) {
    std::string q = dir + "/" + stem + ".int8.onnx";
    return exists(q) ? q : dir + "/" + stem + ".onnx";
  };
  try {
    lm_main.load(pick("lm_main"));
    lm_flow.load(pick("lm_flow"));
    decoder.load(pick("decoder"));
    conditioner.load(pick("text_conditioner"));
    if (!state_voice) encoder.load(pick("encoder"));
  } catch (const Ort::Exception &x) {
    printf("{\"error\":\"model load failed: %s\"}\n", x.what());
    fflush(stdout);
    return 1;
  }
  if (!tok.load(dir + "/tokens.tsv")) { printf("{\"error\":\"no tokens.tsv\"}\n"); fflush(stdout); return 1; }
  std::vector<float> ref;
  if (state_voice) {
    if (!read_state(argv[2], voice_state) || voice_state.size() + 2 != lm_main.in.size()) {
      printf("{\"error\":\"bad voice state file\"}\n"); fflush(stdout); return 1;
    }
    for (size_t i = 0; i < voice_state.size(); i++) {
      auto tinfo = lm_main.s->GetInputTypeInfo(i + 2);
      auto want = tinfo.GetTensorTypeAndShapeInfo().GetShape();
      auto ti = voice_state[i].GetTensorTypeAndShapeInfo();
      auto have = ti.GetShape();
      if (want.size() != have.size()) continue;
      int ax = -1;
      for (size_t d = 0; d < want.size(); d++)
        if (want[d] > 0 && want[d] != have[d]) { if (ax >= 0 || have[d] > want[d]) ax = -2; else ax = (int)d; }
      if (ax == -2) { printf("{\"error\":\"voice state does not fit the model\"}\n"); fflush(stdout); return 1; }
      if (ax < 0) continue;
      size_t outer = 1, inner = ti.GetElementType() == ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64 ? 8 : 4;
      for (int d = 0; d < ax; d++) outer *= (size_t)have[d];
      for (size_t d = ax + 1; d < have.size(); d++) inner *= (size_t)have[d];
      std::vector<int64_t> sh = have;
      sh[ax] = want[ax];
      Ort::Value t = Ort::Value::CreateTensor(alloc, sh.data(), sh.size(), ti.GetElementType());
      char *dst = (char *)t.GetTensorMutableRawData();
      const char *src = (const char *)voice_state[i].GetTensorMutableRawData();
      memset(dst, 0, outer * want[ax] * inner);
      for (size_t o = 0; o < outer; o++) memcpy(dst + o * want[ax] * inner, src + o * have[ax] * inner, have[ax] * inner);
      voice_state[i] = std::move(t);
    }
  } else if (!read_wav24k(argv[2], ref)) { printf("{\"error\":\"bad voice file\"}\n"); fflush(stdout); return 1; }
  double t1 = now_ms();
  DBG("reference: %zu samples\n", ref.size());
  // The voice: mimi encoder on the reference, then one lm_main prefill; that state is kept.
  if (!state_voice) {
    std::vector<int64_t> sh = {1, 1, (int64_t)ref.size()};
    std::vector<Ort::Value> ei;
    ei.push_back(Ort::Value::CreateTensor<float>(mem, ref.data(), ref.size(), sh.data(), sh.size()));
    Ort::Value vemb = std::move(encoder.run(ei)[0]);
    auto vs = vemb.GetTensorTypeAndShapeInfo().GetShape();
    DBG("voice embedding shape:"); for (auto d : vs) DBG(" %lld", (long long)d); DBG("\n");
    cond_dim = vs.back();
    auto z = lm_main.zero_states(2);
    DBG("zero states: %zu\n", z.size());
    std::vector<int64_t> es = {1, 0, latent_dim};
    float dummy = 0;
    auto o = run_lm_main(Ort::Value::CreateTensor<float>(mem, &dummy, 0, es.data(), es.size()), std::move(vemb), z, false);
    for (size_t i = 2; i < o.size(); i++) voice_state.push_back(std::move(o[i]));
    DBG("voice prefill done\n");
  }
  delete encoder.s;   // not needed again (null for a .state voice)
  encoder.s = nullptr;
  double t2 = now_ms();
  std::mt19937 rng(42);
  Job w = {0, now_ms(), -1, 0, true};
  speak_sentence("Okay.", w, rng);
  printf("{\"ready\":1,\"rate\":24000,\"speakers\":1,\"load_ms\":%.0f,\"voice_ms\":%.0f,\"warm_ms\":%.0f}\n", t1 - t0, t2 - t1, now_ms() - w.t0);
  fflush(stdout);

  pthread_t th;
  pthread_create(&th, nullptr, reader, nullptr);
  for (;;) {
    pthread_mutex_lock(&mu);
    while (!head && !quitting) pthread_cond_wait(&cv, &mu);
    if (quitting) { pthread_mutex_unlock(&mu); break; }
    Req *r = head;
    head = r->next;
    if (!head) tail = nullptr;
    pthread_mutex_unlock(&mu);
    Job j = {r->id, now_ms(), -1, 0, false};
    double c0 = cpu_ms();
    if (r->id > cancel_id) {
      rng.seed(42);   // same text, same audio
      try {
        for (auto &s : sentences(r->text)) { if (r->id <= cancel_id) break; speak_sentence(s, j, rng); }
      } catch (const Ort::Exception &x) { fprintf(stderr, "pocketd: %s\n", x.what()); }
    }
    pthread_mutex_lock(&out_mu);
    printf("{\"done\":%d,\"first_ms\":%.0f,\"gen_ms\":%.0f,\"audio_ms\":%.0f,\"cpu_ms\":%.0f,\"cancelled\":%d}\n",
           r->id, j.first, now_ms() - j.t0, j.samples * 1000.0 / 24000, cpu_ms() - c0, r->id <= cancel_id);
    fflush(stdout);
    pthread_mutex_unlock(&out_mu);
    delete r;
  }
  return 0;
}
