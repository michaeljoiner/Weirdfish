// SPDX-License-Identifier: MIT
// phone-voxd: small resident helper around the sherpa-onnx C API for the assistant.
// Two modes, one process each:
//
//   phone-voxd tts KIND DIR THREADS
//     KIND: piper | matcha | kitten | kokoro | pocket | supertonic. DIR: model folder (matcha
//     also needs DIR/../vocos-22khz-univ.onnx; pocket takes its voice from DIR/voice.wav or
//     $VOXD_REF; supertonic uses $VOXD_STEPS flow steps, default 5, and sid picks the style).
//     Reads commands on stdin, one per line:
//       S <id> <sid> <speed> <text>   speak (sentences come out one by one)
//       C <id>                        cancel that request and every earlier one (ids only grow)
//       Q                             quit
//     Writes on stdout: one JSON line {"ready":1,...} after load and warm-up, then per sentence
//     "A <id> <nbytes>\n" followed by nbytes of s16le mono PCM at the model rate, and per request
//     {"done":<id>,"first_ms":..,"gen_ms":..,"audio_ms":..,"cpu_ms":..,"cancelled":0|1}.
//
//   phone-voxd kws DIR KEYWORDS THREADS [GATE]
//     Reads raw s16le 16 kHz mono on stdin (pw-record --raw), prints {"ready":1} then {"wake":"..."} per hit.
//     GATE 1 (default): a cheap energy gate in front of the model; the model only runs while there
//     is sound (with 0.8 s of pre-roll), so a quiet room costs almost nothing. GATE 0 feeds all.
//     Every 60 s it prints {"stats":1,"fed_s":..,"total_s":..,"cpu_ms":..}.
//
//   phone-voxd asr DIR THREADS
//     Streaming speech to text (a sherpa-onnx online transducer: zipformer or NeMo fast
//     conformer). Reads raw s16le 16 kHz mono on stdin, prints {"ready":1,"load_ms":..}, then
//     {"partial":"text","t":<audio s>} each time the text changes, {"at":<audio s>} every 0.2 s of
//     audio decoded. At end of input it prints
//     {"final":"text","ms":<flush ms>,"cpu_ms":..} and exits.
//
// Build: port/assistant/build.sh (on the phone). License: ours, MIT like the rest of port/.
#define _GNU_SOURCE
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

#include "c-api.h"

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static double cpu_ms(void) {
  struct rusage u;
  getrusage(RUSAGE_SELF, &u);
  return u.ru_utime.tv_sec * 1e3 + u.ru_utime.tv_usec / 1e3 + u.ru_stime.tv_sec * 1e3 +
         u.ru_stime.tv_usec / 1e3;
}

static char *join(const char *a, const char *b) {
  char *s = malloc(strlen(a) + strlen(b) + 2);
  sprintf(s, "%s/%s", a, b);
  return s;
}

static int file_exists(const char *p) { return access(p, R_OK) == 0; }

// First file in dir whose name ends with suffix (for piper's <voice>.onnx).
static char *find_onnx(const char *dir) {
  char cmd[4096];
  snprintf(cmd, sizeof cmd, "ls '%s' 2>/dev/null", dir);
  FILE *f = popen(cmd, "r");
  if (!f) return NULL;
  char line[1024];
  char *out = NULL;
  while (fgets(line, sizeof line, f)) {
    line[strcspn(line, "\n")] = 0;
    size_t n = strlen(line);
    if (n > 5 && !strcmp(line + n - 5, ".onnx")) { out = join(dir, line); break; }
  }
  pclose(f);
  return out;
}

// ---------------------------------------------------------------- TTS

typedef struct Req { int id, sid; float speed; char *text; struct Req *next; } Req;

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static Req *head = NULL, *tail = NULL;
static volatile int cancel_id = -1, quitting = 0, cur_id = -1;
static pthread_mutex_t out_mu = PTHREAD_MUTEX_INITIALIZER;

static void *reader(void *arg) {
  (void)arg;
  char *line = NULL;
  size_t cap = 0;
  ssize_t n;
  while ((n = getline(&line, &cap, stdin)) > 0) {
    line[strcspn(line, "\n")] = 0;
    if (line[0] == 'Q') break;
    if (line[0] == 'C') { cancel_id = atoi(line + 2); continue; }
    if (line[0] != 'S') continue;
    Req *r = calloc(1, sizeof *r);
    char *p = line + 2, *e;
    r->id = strtol(p, &e, 10); p = e;
    r->sid = strtol(p, &e, 10); p = e;
    r->speed = strtof(p, &e); p = e;
    while (*p == ' ') p++;
    r->text = strdup(p);
    if (r->speed <= 0.2f || r->speed > 3.0f) r->speed = 1.0f;
    pthread_mutex_lock(&mu);
    if (tail) tail->next = r; else head = r;
    tail = r;
    pthread_cond_signal(&cv);
    pthread_mutex_unlock(&mu);
  }
  pthread_mutex_lock(&mu);
  quitting = 1;
  cancel_id = cur_id;
  pthread_cond_signal(&cv);
  pthread_mutex_unlock(&mu);
  return NULL;
}

typedef struct { int id; double t0, first; long samples; int quiet; } Job;
static float out_gain = 1.0f;   // VOXD_GAIN: evens out the loudness of cloned voices

static int on_audio(const float *s, int32_t n, float progress, void *arg) {
  (void)progress;
  Job *j = arg;
  if (j->id <= cancel_id || quitting) return 0;
  if (j->first < 0) j->first = now_ms() - j->t0;
  j->samples += n;
  if (j->quiet) return 1;
  int16_t *pcm = malloc(n * 2);
  for (int i = 0; i < n; i++) {
    float v = s[i] * out_gain * 32767.f;
    pcm[i] = v > 32767.f ? 32767 : v < -32768.f ? -32768 : (int16_t)v;
  }
  pthread_mutex_lock(&out_mu);
  printf("A %d %d\n", j->id, n * 2);
  fwrite(pcm, 2, n, stdout);
  fflush(stdout);
  pthread_mutex_unlock(&out_mu);
  free(pcm);
  return j->id <= cancel_id ? 0 : 1;
}

static const SherpaOnnxWave *ref_wave = NULL;   // pocket: the voice to speak with
static int steps = 0;                            // supertonic: flow-matching steps

static const SherpaOnnxGeneratedAudio *gen(const SherpaOnnxOfflineTts *tts, const char *text,
                                           int sid, float speed, Job *j) {
  SherpaOnnxGenerationConfig g;
  memset(&g, 0, sizeof g);
  g.sid = sid;
  g.speed = speed;
  g.silence_scale = 0.2f;
  if (ref_wave) {
    g.reference_audio = ref_wave->samples;
    g.reference_audio_len = ref_wave->num_samples;
    g.reference_sample_rate = ref_wave->sample_rate;
    const char *x = getenv("VOXD_EXTRA");
    // Pocket's own splitter merges sentences under 30 characters; one short sentence per piece
    // starts the audio sooner.
    g.extra = x && *x ? x : "{\"max_reference_audio_len\": 10.0, \"seed\": 42, \"min_char_in_sentence\": 0}";
  }
  if (steps > 0) g.num_steps = steps;
  return SherpaOnnxOfflineTtsGenerateWithConfig(tts, text, &g, on_audio, j);
}

static int split_sentences = 0;   // supertonic: one sentence per call (see below)

static int tts_main(const char *kind, const char *dir, int threads) {
  SherpaOnnxOfflineTtsConfig c;
  memset(&c, 0, sizeof c);
  c.model.num_threads = threads;
  c.model.provider = "cpu";
  c.max_num_sentences = 1;  // one callback per sentence, so speech starts early
  c.silence_scale = 0.2f;
  char *data = join(dir, "espeak-ng-data");
  char *tokens = join(dir, "tokens.txt");
  if (!strcmp(kind, "piper")) {
    c.model.vits.model = find_onnx(dir);
    c.model.vits.tokens = tokens;
    c.model.vits.data_dir = data;
    c.model.vits.noise_scale = 0.667f;
    c.model.vits.noise_scale_w = 0.8f;
    c.model.vits.length_scale = 1.0f;
  } else if (!strcmp(kind, "matcha")) {
    c.model.matcha.acoustic_model = join(dir, "model-steps-3.onnx");
    c.model.matcha.vocoder = join(dir, "../vocos-22khz-univ.onnx");
    c.model.matcha.tokens = tokens;
    c.model.matcha.data_dir = data;
    c.model.matcha.noise_scale = 0.667f;
    c.model.matcha.length_scale = 1.0f;
  } else if (!strcmp(kind, "kitten") || !strcmp(kind, "kokoro")) {
    char *m = join(dir, "model.int8.onnx");
    if (!file_exists(m)) m = join(dir, "model.onnx");
    if (!strcmp(kind, "kitten")) {
      c.model.kitten.model = m; c.model.kitten.voices = join(dir, "voices.bin");
      c.model.kitten.tokens = tokens; c.model.kitten.data_dir = data; c.model.kitten.length_scale = 1.0f;
    } else {
      c.model.kokoro.model = m; c.model.kokoro.voices = join(dir, "voices.bin");
      c.model.kokoro.tokens = tokens; c.model.kokoro.data_dir = data; c.model.kokoro.length_scale = 1.0f;
      // v1.0 (multi-lang) packages: US English lexicon first, espeak for the rest.
      char *lex = join(dir, "lexicon-us-en.txt");
      if (file_exists(lex)) { c.model.kokoro.lexicon = lex; c.model.kokoro.lang = "en-us"; }
    }
  } else if (!strcmp(kind, "pocket")) {
    // int8 files when present (smaller, and faster on these cores), else fp32.
    const char *names[5] = {"lm_flow", "lm_main", "decoder", "encoder", "text_conditioner"};
    char *paths[5];
    for (int i = 0; i < 5; i++) {
      char b[256];
      snprintf(b, sizeof b, "%s.int8.onnx", names[i]);
      paths[i] = join(dir, b);
      if (!file_exists(paths[i])) { snprintf(b, sizeof b, "%s.onnx", names[i]); paths[i] = join(dir, b); }
    }
    c.model.pocket.lm_flow = paths[0]; c.model.pocket.lm_main = paths[1];
    c.model.pocket.decoder = paths[2]; c.model.pocket.encoder = paths[3];
    c.model.pocket.text_conditioner = paths[4];
    c.model.pocket.vocab_json = join(dir, "vocab.json");
    c.model.pocket.token_scores_json = join(dir, "token_scores.json");
    c.model.pocket.voice_embedding_cache_capacity = 4;
    const char *ref = getenv("VOXD_REF");
    ref_wave = SherpaOnnxReadWave(ref && *ref ? ref : join(dir, "voice.wav"));
    if (!ref_wave) { printf("{\"error\":\"no voice.wav\"}\n"); fflush(stdout); return 1; }
  } else if (!strcmp(kind, "supertonic")) {
    c.model.supertonic.duration_predictor = join(dir, "duration_predictor.int8.onnx");
    c.model.supertonic.text_encoder = join(dir, "text_encoder.int8.onnx");
    c.model.supertonic.vector_estimator = join(dir, "vector_estimator.int8.onnx");
    c.model.supertonic.vocoder = join(dir, "vocoder.int8.onnx");
    c.model.supertonic.tts_json = join(dir, "tts.json");
    c.model.supertonic.unicode_indexer = join(dir, "unicode_indexer.bin");
    c.model.supertonic.voice_style = join(dir, "voice.bin");
    // Through sherpa-onnx, Supertonic reads a period between two sentences as "dot", so each
    // sentence goes in alone (whisper heard "dot" at every sentence break on 2026-10-17).
    split_sentences = 1;
  } else {
    printf("{\"error\":\"unknown kind\"}\n");
    return 2;
  }
  // Flow steps (pocket, supertonic): VOXD_STEPS, else the library default.
  const char *st = getenv("VOXD_STEPS");
  if (st) steps = atoi(st);
  double t0 = now_ms();
  const SherpaOnnxOfflineTts *tts = SherpaOnnxCreateOfflineTts(&c);
  if (!tts) { printf("{\"error\":\"model load failed\"}\n"); fflush(stdout); return 1; }
  double load = now_ms() - t0;
  float gain = getenv("VOXD_GAIN") ? atof(getenv("VOXD_GAIN")) : 1.0f;
  if (gain > 0.1f && gain < 8.f) out_gain = gain;
  // Warm-up: the first inference allocates and is 2 to 3 times slower than the rest.
  Job w = {0, now_ms(), -1, 0, 1};   // id 0: never cancelled (cancel_id starts at -1)
  const SherpaOnnxGeneratedAudio *a = gen(tts, "Okay.", 0, 1.0f, &w);
  if (a) SherpaOnnxDestroyOfflineTtsGeneratedAudio(a);
  printf("{\"ready\":1,\"rate\":%d,\"speakers\":%d,\"load_ms\":%.0f,\"warm_ms\":%.0f}\n",
         SherpaOnnxOfflineTtsSampleRate(tts), SherpaOnnxOfflineTtsNumSpeakers(tts), load,
         now_ms() - w.t0);
  fflush(stdout);

  pthread_t th;
  pthread_create(&th, NULL, reader, NULL);
  int rate = SherpaOnnxOfflineTtsSampleRate(tts);
  for (;;) {
    pthread_mutex_lock(&mu);
    while (!head && !quitting) pthread_cond_wait(&cv, &mu);
    if (quitting) { pthread_mutex_unlock(&mu); break; }
    Req *r = head;
    head = r->next;
    if (!head) tail = NULL;
    cur_id = r->id;
    pthread_mutex_unlock(&mu);
    Job j = {r->id, now_ms(), -1, 0, 0};
    double c0 = cpu_ms();
    if (r->id > cancel_id) {
      if (split_sentences) {
        char *p = r->text;
        while (*p && r->id > cancel_id) {
          while (*p == ' ') p++;
          char *q = p;
          while (*q && !((*q == '.' || *q == '!' || *q == '?') && (q[1] == ' ' || q[1] == 0))) q++;
          char save = 0;
          if (*q) { q++; save = *q; *q = 0; }
          if (*p) { a = gen(tts, p, r->sid, r->speed, &j); if (a) SherpaOnnxDestroyOfflineTtsGeneratedAudio(a); }
          if (!save && !*q) break;
          *q = save;
          p = q;
        }
      } else {
        a = gen(tts, r->text, r->sid, r->speed, &j);
        if (a) SherpaOnnxDestroyOfflineTtsGeneratedAudio(a);
      }
    }
    pthread_mutex_lock(&out_mu);
    printf("{\"done\":%d,\"first_ms\":%.0f,\"gen_ms\":%.0f,\"audio_ms\":%.0f,\"cpu_ms\":%.0f,"
           "\"cancelled\":%d}\n",
           r->id, j.first, now_ms() - j.t0, j.samples * 1000.0 / rate, cpu_ms() - c0,
           r->id <= cancel_id);
    fflush(stdout);
    pthread_mutex_unlock(&out_mu);
    cur_id = -1;
    free(r->text);
    free(r);
  }
  SherpaOnnxDestroyOfflineTts(tts);
  return 0;
}

// ---------------------------------------------------------------- KWS

#define RATE 16000
#define FRAME 160            // 10 ms
#define PREROLL (RATE * 8 / 10)
#define HANG_FRAMES 150      // stay open 1.5 s after the last loud frame
#define CLIP (RATE * 25 / 10)   // KWS_CLIP: the last 2.5 s of audio, written at each wake for a second check (board #37)

static int kws_main(const char *dir, const char *keywords, int threads, int gate) {
  SherpaOnnxKeywordSpotterConfig c;
  memset(&c, 0, sizeof c);
  c.feat_config.sample_rate = RATE;
  c.feat_config.feature_dim = 80;
  c.model_config.transducer.encoder = join(dir, "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx");
  c.model_config.transducer.decoder = join(dir, "decoder-epoch-12-avg-2-chunk-16-left-64.onnx");
  c.model_config.transducer.joiner = join(dir, "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx");
  c.model_config.tokens = join(dir, "tokens.txt");
  // KWS_ENCODER / KWS_DECODER / KWS_JOINER: file names inside DIR for another transducer (a bigger streaming model
  // as the spotter, board #37 bench); the keywords file must then use that model's tokens.
  { const char *x;
    if ((x = getenv("KWS_ENCODER"))) c.model_config.transducer.encoder = join(dir, x);
    if ((x = getenv("KWS_DECODER"))) c.model_config.transducer.decoder = join(dir, x);
    if ((x = getenv("KWS_JOINER"))) c.model_config.transducer.joiner = join(dir, x); }
  c.model_config.num_threads = threads;
  c.model_config.provider = "cpu";
  c.max_active_paths = 4;
  c.num_trailing_blanks = 1;
  c.keywords_score = 1.0f;
  c.keywords_threshold = 0.25f;
  c.keywords_file = keywords;
  const char *e;
  if ((e = getenv("KWS_SCORE"))) c.keywords_score = atof(e);
  if ((e = getenv("KWS_THRESHOLD"))) c.keywords_threshold = atof(e);
  const SherpaOnnxKeywordSpotter *kws = SherpaOnnxCreateKeywordSpotter(&c);
  if (!kws) { printf("{\"error\":\"model load failed\"}\n"); fflush(stdout); return 1; }
  const SherpaOnnxOnlineStream *st = SherpaOnnxCreateKeywordStream(kws);
  printf("{\"ready\":1}\n");
  fflush(stdout);

  static float ring[PREROLL];
  int ring_pos = 0, ring_fill = 0;
  // KWS_CLIP=PATH (tmpfs, e.g. $XDG_RUNTIME_DIR/phone-wake-clip.raw): every frame also goes into a 2.5 s history, and
  // at a wake it is written to PATH as s16le 16 kHz mono (temp file + rename), named in the wake line as "clip".
  const char *clip_path = getenv("KWS_CLIP");
  static float hist[CLIP];
  int hist_pos = 0;
  int16_t in[FRAME];
  float f[FRAME];
  double noise = 0.002, fed = 0, total = 0, c0 = cpu_ms(), last_stat = now_ms();
  // KWS_GAIN: digital gain for a quiet microphone (1 = none). KWS_FLOOR: the gate's lowest
  // threshold in RMS (full scale 1), above an adaptive 3x the noise floor.
  float gain = (e = getenv("KWS_GAIN")) ? atof(e) : 1.0f;
  double floor_rms = (e = getenv("KWS_FLOOR")) ? atof(e) : 0.004;
  int open = !gate, hang = 0, run = 0, opens = 0;
  for (;;) {
    size_t got = fread(in, 2, FRAME, stdin);
    if (got < FRAME) break;
    double s2 = 0;
    for (int i = 0; i < FRAME; i++) {
      float v = in[i] / 32768.f * gain;
      f[i] = v > 1.f ? 1.f : v < -1.f ? -1.f : v;
      s2 += (double)f[i] * f[i];
    }
    double rms = sqrt(s2 / FRAME);
    total += FRAME / (double)RATE;
    if (clip_path) { memcpy(hist + hist_pos, f, sizeof f); hist_pos = (hist_pos + FRAME) % CLIP; }
    if (gate) {
      // Gate: open on 30 ms above 3.5x the average background (room hiss at mic gain 16 is
      // rms 0.0018 median, 0.0053 at the 99th percentile), or above KWS_FLOOR.
      int loud_now = rms > fmax(noise * 3.5, floor_rms);
      if (!loud_now) noise = noise * 0.99 + rms * 0.01;      // average of the background, ~1 s
      else noise = fmin(noise * 1.0005, 0.05);              // a steady louder room is absorbed in tens of s
      run = loud_now ? run + 1 : 0;
      int loud = run >= 3;  // 30 ms of sound opens it; one click does not
      if (loud) {
        hang = HANG_FRAMES;
        if (!open) {  // speech starts: replay the pre-roll so the first syllable is not lost
          opens++;
          open = 1;
          int n = ring_fill, start = (ring_pos - ring_fill + PREROLL) % PREROLL;
          int first = n < PREROLL - start ? n : PREROLL - start;
          SherpaOnnxOnlineStreamAcceptWaveform(st, RATE, ring + start, first);
          if (n > first) SherpaOnnxOnlineStreamAcceptWaveform(st, RATE, ring, n - first);
          fed += n / (double)RATE;
        }
      } else if (open && --hang <= 0) {  // quiet again: drop the model state, stop computing
        open = 0;
        SherpaOnnxDestroyOnlineStream(st);
        st = SherpaOnnxCreateKeywordStream(kws);
        ring_fill = 0;
      }
      if (!open) {
        for (int i = 0; i < FRAME; i++) { ring[ring_pos] = f[i]; ring_pos = (ring_pos + 1) % PREROLL; }
        if ((ring_fill += FRAME) > PREROLL) ring_fill = PREROLL;
      }
    }
    if (open) {
      SherpaOnnxOnlineStreamAcceptWaveform(st, RATE, f, FRAME);
      fed += FRAME / (double)RATE;
      while (SherpaOnnxIsKeywordStreamReady(kws, st)) {
        SherpaOnnxDecodeKeywordStream(kws, st);
        const SherpaOnnxKeywordResult *r = SherpaOnnxGetKeywordResult(kws, st);
        if (r && r->keyword && r->keyword[0]) {
          int wrote = 0;
          if (clip_path) {
            char tmp[512];
            snprintf(tmp, sizeof tmp, "%s.tmp", clip_path);
            FILE *cf = fopen(tmp, "wb");
            if (cf) {
              static int16_t out[CLIP];
              for (int i = 0; i < CLIP; i++) { float v = hist[(hist_pos + i) % CLIP] * 32767.f; out[i] = v > 32767.f ? 32767 : v < -32768.f ? -32768 : (int16_t)v; }
              wrote = fwrite(out, 2, CLIP, cf) == CLIP;
              fclose(cf);
              wrote = wrote && rename(tmp, clip_path) == 0;
            }
          }
          if (wrote) printf("{\"wake\":\"%s\",\"t\":%.2f,\"clip\":\"%s\"}\n", r->keyword, total, clip_path);
          else printf("{\"wake\":\"%s\",\"t\":%.2f}\n", r->keyword, total);
          fflush(stdout);
          SherpaOnnxResetKeywordStream(kws, st);
        }
        if (r) SherpaOnnxDestroyKeywordResult(r);
      }
    }
    if (now_ms() - last_stat > 60000) {
      last_stat = now_ms();
      printf("{\"stats\":1,\"fed_s\":%.1f,\"total_s\":%.1f,\"cpu_ms\":%.0f,\"opens\":%d,\"noise\":%.5f}\n", fed, total, cpu_ms() - c0, opens, noise);
      fflush(stdout);
    }
  }
  printf("{\"stats\":1,\"fed_s\":%.1f,\"total_s\":%.1f,\"cpu_ms\":%.0f,\"eof\":1}\n", fed, total, cpu_ms() - c0);
  fflush(stdout);
  SherpaOnnxDestroyOnlineStream(st);
  SherpaOnnxDestroyKeywordSpotter(kws);
  return 0;
}

// ---------------------------------------------------------------- ASR (streaming)

// First file in dir starting with prefix and ending with .int8.onnx, else .onnx.
static char *find_model(const char *dir, const char *prefix) {
  char cmd[4096], line[1024];
  char *fp32 = NULL, *q8 = NULL;
  snprintf(cmd, sizeof cmd, "ls '%s' 2>/dev/null", dir);
  FILE *f = popen(cmd, "r");
  if (!f) return NULL;
  while (fgets(line, sizeof line, f)) {
    line[strcspn(line, "\n")] = 0;
    size_t n = strlen(line);
    if (strncmp(line, prefix, strlen(prefix)) || n < 6 || strcmp(line + n - 5, ".onnx")) continue;
    if (n > 10 && !strcmp(line + n - 10, ".int8.onnx")) { if (!q8) q8 = join(dir, line); }
    else if (!fp32) fp32 = join(dir, line);
  }
  pclose(f);
  // The decoder is tiny and int8 decoders lose accuracy, so it stays fp32 when there is one.
  if (!strcmp(prefix, "decoder") && fp32) return fp32;
  return q8 ? q8 : fp32;
}

static void put_text(const char *key, const char *t, const char *tail) {
  // Lower case (zipformer prints capitals) and JSON-escape.
  printf("{\"%s\":\"", key);
  for (const char *p = t; *p; p++) {
    unsigned char ch = *p;
    if (ch == '"' || ch == '\\') printf("\\%c", ch);
    else if (ch < 0x20) putchar(' ');
    else putchar(ch >= 'A' && ch <= 'Z' ? ch + 32 : ch);
  }
  printf("\"%s}\n", tail);
  fflush(stdout);
}

static int asr_main(const char *dir, int threads) {
  SherpaOnnxOnlineRecognizerConfig c;
  memset(&c, 0, sizeof c);
  c.feat_config.sample_rate = RATE;
  c.feat_config.feature_dim = 80;
  c.model_config.transducer.encoder = find_model(dir, "encoder");
  c.model_config.transducer.decoder = find_model(dir, "decoder");
  c.model_config.transducer.joiner = find_model(dir, "joiner");
  c.model_config.tokens = join(dir, "tokens.txt");
  c.model_config.num_threads = threads;
  c.model_config.provider = "cpu";
  c.decoding_method = "greedy_search";
  c.enable_endpoint = 0;   // the caller decides when speech ended
  // Optional decoding knobs (tests and tuning): VOXD_ASR_METHOD=modified_beam_search,
  // VOXD_ASR_PATHS, VOXD_ASR_HOTWORDS (file; needs modified_beam_search), VOXD_ASR_HOTSCORE,
  // VOXD_ASR_UNIT + VOXD_ASR_BPEVOCAB (how hotwords are split into tokens), VOXD_ASR_BLANK (blank penalty).
  const char *ev;
  if ((ev = getenv("VOXD_ASR_METHOD")) && *ev) c.decoding_method = ev;
  c.max_active_paths = (ev = getenv("VOXD_ASR_PATHS")) && *ev ? atoi(ev) : 4;
  if ((ev = getenv("VOXD_ASR_HOTWORDS")) && *ev) c.hotwords_file = ev;
  c.hotwords_score = (ev = getenv("VOXD_ASR_HOTSCORE")) && *ev ? (float)atof(ev) : 1.5f;
  if ((ev = getenv("VOXD_ASR_UNIT")) && *ev) c.model_config.modeling_unit = ev;
  if ((ev = getenv("VOXD_ASR_BPEVOCAB")) && *ev) c.model_config.bpe_vocab = ev;
  if ((ev = getenv("VOXD_ASR_BLANK")) && *ev) c.blank_penalty = (float)atof(ev);
  double t0 = now_ms();
  const SherpaOnnxOnlineRecognizer *rec = SherpaOnnxCreateOnlineRecognizer(&c);
  if (!rec) { printf("{\"error\":\"model load failed\"}\n"); fflush(stdout); return 1; }
  const SherpaOnnxOnlineStream *st = SherpaOnnxCreateOnlineStream(rec);
  printf("{\"ready\":1,\"load_ms\":%.0f}\n", now_ms() - t0);
  fflush(stdout);
  char last[4096] = "";
  int16_t in[1600];
  float f[1600];
  double total = 0, last_beat = 0;
  char carry = 0; int has_carry = 0;
  for (;;) {
    // Take whatever is in the pipe (20 ms frames from dictation.mjs), at most 100 ms.
    unsigned char *b = (unsigned char *)in;
    int off = 0;
    if (has_carry) { b[0] = carry; off = 1; has_carry = 0; }
    ssize_t got = read(0, b + off, sizeof in - off);
    if (got <= 0) break;
    got += off;
    if (got & 1) { carry = b[got - 1]; has_carry = 1; got--; }
    int n = got / 2;
    for (int i = 0; i < n; i++) f[i] = in[i] / 32768.f;
    total += n / (double)RATE;
    SherpaOnnxOnlineStreamAcceptWaveform(st, RATE, f, n);
    while (SherpaOnnxIsOnlineStreamReady(rec, st)) SherpaOnnxDecodeOnlineStream(rec, st);
    const SherpaOnnxOnlineRecognizerResult *r = SherpaOnnxGetOnlineStreamResult(rec, st);
    if (r && r->text && strcmp(r->text, last)) {
      snprintf(last, sizeof last, "%s", r->text);
      char tail[64];
      snprintf(tail, sizeof tail, ",\"t\":%.2f", total);
      put_text("partial", last, tail);
    }
    if (r) SherpaOnnxDestroyOnlineRecognizerResult(r);
    // Progress, so the caller knows the recognizer has caught up (silence with no words is noise).
    if (total - last_beat >= 0.2) { last_beat = total; printf("{\"at\":%.2f}\n", total); fflush(stdout); }
  }
  double t1 = now_ms();
  // Flush: a little silence so the last word leaves the model's right context, then decode. The
  // caller has usually sent a pause already (the silence that ended the turn), so 100 ms is enough.
  static float pad[RATE / 10];
  SherpaOnnxOnlineStreamAcceptWaveform(st, RATE, pad, RATE / 10);
  SherpaOnnxOnlineStreamInputFinished(st);
  while (SherpaOnnxIsOnlineStreamReady(rec, st)) SherpaOnnxDecodeOnlineStream(rec, st);
  const SherpaOnnxOnlineRecognizerResult *r = SherpaOnnxGetOnlineStreamResult(rec, st);
  char tail[96];
  snprintf(tail, sizeof tail, ",\"ms\":%.0f,\"audio_s\":%.2f,\"cpu_ms\":%.0f", now_ms() - t1, total, cpu_ms());
  put_text("final", r && r->text ? r->text : "", tail);
  if (r) SherpaOnnxDestroyOnlineRecognizerResult(r);
  SherpaOnnxDestroyOnlineStream(st);
  SherpaOnnxDestroyOnlineRecognizer(rec);
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOFBF, 1 << 16);
  if (argc >= 5 && !strcmp(argv[1], "tts")) return tts_main(argv[2], argv[3], atoi(argv[4]));
  if (argc >= 5 && !strcmp(argv[1], "kws"))
    return kws_main(argv[2], argv[3], atoi(argv[4]), argc > 5 ? atoi(argv[5]) : 1);
  if (argc >= 4 && !strcmp(argv[1], "asr")) return asr_main(argv[2], atoi(argv[3]));
  fprintf(stderr, "usage: phone-voxd tts KIND DIR THREADS | kws DIR KEYWORDS THREADS [GATE] | asr DIR THREADS\n");
  return 2;
}
