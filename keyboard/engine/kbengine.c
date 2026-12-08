/* kbengine: word prediction, autocorrect and glide decoding. See kbengine.h and ../README.md.
 *
 * Language model (2026-10-27): a pruned 4-gram with interpolated modified Kneser-Ney smoothing,
 * built on the Mac by tools/build-lm.py into data/en.lm and mapped read-only here (MAP_SHARED, any
 * address: the file holds offsets, no pointers). P(w | z a b) is the stored probability of the
 * longest context that has w, times the backoff weights of the longer contexts that do not.
 * Learned use mixes in on top: the owner's own successor counts after the last one and two words
 * (weighted by how much and how varied that use is), their word counts, and a cache of the words
 * typed in this session. Typing correction: a weighted edit distance computed down a trie of the
 * words, where a substitution costs by how far the touch point was from the other key (a Gaussian
 * touch model), so "tge" becomes "the" (g is next to h) but "tze" does not; a doubled or dropped
 * letter, a missing apostrophe and a swap are cheap. Glide decoding follows the template matching
 * idea of SHARK2 (Kristensson and Zhai, UIST 2004): candidate words are picked by the keys near the
 * start and end of the path, then scored by how close the path passes to each letter in order (a
 * small alignment DP) and by the distance between the path and the word's ideal path through the
 * key centers, plus the language model.
 * Base data image (issue #256): with KBENGINE_IMAGE set, kb_open maps the parsed word list (words, strings, trie,
 * hash) from that file, MAP_PRIVATE at the fixed address IMG_ADDR, so its pointers work without fix-ups and its pages
 * stay clean file pages until something writes them (learned counts). The engine writes the image itself when it is
 * missing or older than the data files. Growth from learning copies the array that must grow out of the image into
 * malloc (xgrow); image memory is never freed or realloc'd (xfree, xgrow).
 * Written for this project; no code copied from other keyboards. */
#define _POSIX_C_SOURCE 200809L
#include "kbengine.h"

#include <ctype.h>
#include <float.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define USER_P 2e-5          /* probability mass one learned use adds to the no-context unigram */
#define USER_CAP 60.0f
#define UNK_LOGP (-16.0f)    /* score of an unknown typed word */
#ifndef GN
#define GN 48                /* glide resample points */
#endif
#ifndef G_LM                 /* glide score weights (tuned with tests/glide_eval.py) */
#define G_LM 0.45f
#endif
#ifndef G_ALIGN
#define G_ALIGN 7.0f
#endif
#ifndef G_LOC
#define G_LOC 8.0f
#endif
#ifndef GCANDS               /* glide keeps this many candidates (a short list lets the bound in glide_shape cut early) */
#define GCANDS 16
#endif
#ifndef G_OUT                /* give a word up once its letters average this squared distance (key widths) from the path */
#define G_OUT 0.9f
#endif
#ifndef G_NEAR               /* a word's letters must all have their key this close (key widths) to the path */
#define G_NEAR 1.5f
#endif
#ifndef G_END                /* keys this close (key widths) to the start or end of a glide are candidates */
#define G_END 1.25f
#endif
#define RECENT 256           /* session cache: the last words committed */

/* learned use (tuned with tests/predict_eval.py --adapt) */
#ifndef U_K                  /* context weight: l = T / (T + U_K * (1 + distinct successors)), at most U_MAX */
#define U_K 8.0
#endif
#ifndef U_MAX
#define U_MAX 0.7
#endif
#ifndef U1_MAX               /* the owner's word counts: weight U1_MAX * N / (N + U1_K) */
#define U1_MAX 0.08
#endif
#ifndef U1_K
#define U1_K 300.0
#endif
#ifndef C_MU                 /* session cache weight */
#define C_MU 0.03
#endif

typedef struct { int32_t b; float user; } succ_t;        /* a learned successor and its count */

typedef struct {
    char *disp, *low;
    float base, user;        /* base count (en.words), learned use count */
    uint8_t strong, glide;   /* added on purpose; usable for glide (a-z only) */
    succ_t *succ;            /* learned successors */
    int32_t nsucc, capsucc;
    float tuser;             /* their total */
} word_t;

typedef struct {
    uint8_t ch;
    int32_t child, sib, word;
    float best;              /* max log unigram in the subtree */
} node_t;

/* glide index list: per word its id, ideal path length (key widths) and letter signature (up to 12 letters, 5 bits
 * each, repeats and apostrophes dropped, count in the top 4 bits; 15 = more), kept together so the filters in
 * kb_glide read one array instead of the word table */
typedef struct { int32_t id; float plen; uint64_t sig; } gent_t;
typedef struct { gent_t *ids; int n, cap; } idlist_t;

/* learned successors of a two-word context (a, b) */
typedef struct { uint64_t key; succ_t *s; int n, cap; float tuser; } tctx_t;

/* ---------- the mapped language model (tools/build-lm.py writes it) ---------- */

#define LM_MAGIC 0x313030304D4C424BULL      /* "KBLM0001" */
#define LM_VERSION 2u
#define LM_ORDER 4
#define LM_PARTS 21

typedef struct { uint16_t r, q; } lment_t;  /* alphabetical rank of the word, -1000 ln P */

/* Contexts of order n (2: the last word, 3: the last two, 4: the last three) are numbered; context i owns
 * the entries e[n][off[i] .. off[i+1]), sorted by rank. Contexts with more than topk entries list their
 * topk best ranks in top[n] (row j for the j-th such context in big[n]). */
typedef struct {
    const uint8_t *map; size_t size;
    int nv, unk, topk;       /* ids 0 (<s>) .. nv-1 (<unk>) */
    const uint16_t *q1, *rank, *byrank;
    const uint32_t *off[LM_ORDER + 1]; uint32_t nc[LM_ORDER + 1];
    const float *c2bow;
    const uint32_t *c3key; const int16_t *c3bow;
    const uint32_t *c4lo; const uint16_t *c4hi; const int16_t *c4bow;
    const lment_t *e[LM_ORDER + 1]; uint32_t ne[LM_ORDER + 1];
    const uint32_t *big[LM_ORDER + 1]; uint32_t nbig[LM_ORDER + 1];
    const uint16_t *top[LM_ORDER + 1];
} lm_t;

/* The previous words of a request. */
typedef struct {
    int none;                /* nothing is known about the text before: no-context unigram */
    int mid;                 /* mid-sentence (the last word is a word, not <s>) */
    int a, b;                /* engine ids of the last two words (-1: none or unknown), for learned use */
    int tc;                  /* learned context (a, b) or -1 */
    int ci[LM_ORDER + 1];    /* model contexts: ci[2] last word, ci[3] last two, ci[4] last three (-1: none) */
    struct { int32_t id; float v; } memo[512];   /* lm() results of this request */
} lmctx_t;

struct kb_engine {
    word_t *w; int nw, capw;
    uint32_t *hash; uint32_t hcap;
    node_t *nodes; int nn, capn;
    double total;            /* base count normaliser */
    uint64_t vhash; int nbase;   /* hash and number (with <s>) of the en.words words, checked against en.lm */
    /* layout */
    int have_layout;
    float kx[128], ky[128];  /* key centers by ASCII char, NAN when absent */
    float kw, kh;
    idlist_t gidx[27][27];   /* glide index by first and last letter (26 = apostrophe, unused) */
    int dirty;
    /* learned two-word contexts (malloc only) */
    tctx_t *tc; int ntc, captc;
    uint32_t *thash; uint32_t thcap;
    double utot;             /* learned use counts, each capped at USER_CAP */
    int32_t recent[RECENT]; int nrecent, rpos;
    /* glide path lengths by word id (kept out of word_t, so kb_set_layout does not write every image page) */
    float *plen; int capplen;
    lm_t lm;
    uint64_t img_size;       /* this engine maps the base image of that size at IMG_ADDR (0: all malloc) */
};

/* ---------- small helpers ---------- */

static void *xrealloc(void *p, size_t n) {
    void *q = realloc(p, n ? n : 1);
    if (!q) { fprintf(stderr, "kbengine: out of memory\n"); abort(); }
    return q;
}

/* ---------- base image ---------- */

#define IMG_MAGIC 0x31474d4942424b4bULL      /* "KKBBIMG1" */
#define IMG_VERSION 2u
#define IMG_ADDR ((uintptr_t)0x10000000000ULL) /* 1 TB: free on 48/52-bit arm64 Linux (PIE and heap at 0xaaaa.., mmap at
                                                  0xffff..) and on macOS (hints below 0x7000000000 are moved);
                                                  where it is taken the engine parses the text files as before */

static uintptr_t img_lo, img_hi;            /* the mapped image, one per process */

static int in_img(const void *p) { uintptr_t a = (uintptr_t)p; return a >= img_lo && a < img_hi; }
static void xfree(void *p) { if (!in_img(p)) free(p); }

/* realloc that moves an array out of the image instead of resizing it there. old = bytes in use. */
static void *xgrow(void *p, size_t old, size_t n) {
    if (!in_img(p)) return xrealloc(p, n);
    void *q = xrealloc(NULL, n);
    memcpy(q, p, old < n ? old : n);
    return q;
}

static char *fold(const char *s, char *buf, size_t cap) {
    size_t i = 0;
    for (; s[i] && i + 1 < cap; i++) buf[i] = (char)tolower((unsigned char)s[i]);
    buf[i] = 0;
    return buf;
}

static uint32_t hstr(const char *s) {
    uint32_t h = 2166136261u;
    for (; *s; s++) { h ^= (uint8_t)*s; h *= 16777619u; }
    return h;
}

static uint64_t fnv64(uint64_t h, const void *p, size_t n) {
    const uint8_t *b = p;
    for (size_t i = 0; i < n; i++) { h ^= b[i]; h *= 1099511628211ULL; }
    return h;
}

static int find(const kb_engine *e, const char *low) {
    if (!e->hcap) return -1;
    uint32_t m = e->hcap - 1, i = hstr(low) & m;
    for (;;) {
        uint32_t v = e->hash[i];
        if (!v) return -1;
        if (strcmp(e->w[v - 1].low, low) == 0) return (int)v - 1;
        i = (i + 1) & m;
    }
}

static void hput(kb_engine *e, int id);

static void hgrow(kb_engine *e) {
    uint32_t old = e->hcap;
    uint32_t *oh = e->hash;
    e->hcap = old ? old * 2 : 1024;
    e->hash = calloc(e->hcap, sizeof(uint32_t));
    if (!e->hash) abort();
    for (uint32_t i = 0; i < old; i++) if (oh[i]) hput(e, (int)oh[i] - 1);
    xfree(oh);
}

static void hput(kb_engine *e, int id) {
    if ((uint32_t)(e->nw * 2) >= e->hcap) hgrow(e);
    uint32_t m = e->hcap - 1, i = hstr(e->w[id].low) & m;
    while (e->hash[i]) i = (i + 1) & m;
    e->hash[i] = (uint32_t)id + 1;
}

static float ucap(float u) { return u < USER_CAP ? u : USER_CAP; }

static double uni_p(const kb_engine *e, int id) {
    const word_t *w = &e->w[id];
    return w->base / e->total + USER_P * ucap(w->user);
}

static float uni_logp(const kb_engine *e, int id) { return (float)log(uni_p(e, id) + 1e-12); }

static int new_node(kb_engine *e, uint8_t ch) {
    if (e->nn == e->capn) {
        e->capn = e->capn ? e->capn * 2 : 4096;
        e->nodes = xgrow(e->nodes, (size_t)e->nn * sizeof(node_t), (size_t)e->capn * sizeof(node_t));
    }
    node_t *n = &e->nodes[e->nn];
    n->ch = ch; n->child = n->sib = n->word = -1; n->best = -FLT_MAX;
    return e->nn++;
}

static void trie_insert(kb_engine *e, int id) {
    float lp = uni_logp(e, id);
    int cur = 0;
    if (e->nodes[cur].best < lp) e->nodes[cur].best = lp;
    for (const uint8_t *p = (const uint8_t *)e->w[id].low; *p; p++) {
        int c = e->nodes[cur].child, found = -1;
        for (; c >= 0; c = e->nodes[c].sib) if (e->nodes[c].ch == *p) { found = c; break; }
        if (found < 0) {
            found = new_node(e, *p);
            e->nodes[found].sib = e->nodes[cur].child;
            e->nodes[cur].child = found;
        }
        cur = found;
        if (e->nodes[cur].best < lp) e->nodes[cur].best = lp;
    }
    e->nodes[cur].word = id;
}

static int glideable(const char *low) {
    int letters = 0;
    for (const char *p = low; *p; p++) {
        if (*p >= 'a' && *p <= 'z') letters++;
        else if (*p != '\'') return 0;
    }
    return letters >= 2;
}

static int add_word(kb_engine *e, const char *disp, float base) {
    char low[KB_WORD_MAX];
    if (!*disp || strlen(disp) >= KB_WORD_MAX) return -1;
    fold(disp, low, sizeof low);
    int id = find(e, low);
    if (id >= 0) { e->w[id].base += base; return id; }
    if (e->nw == e->capw) {
        e->capw = e->capw ? e->capw * 2 : 1024;
        e->w = xgrow(e->w, (size_t)e->nw * sizeof(word_t), (size_t)e->capw * sizeof(word_t));
    }
    id = e->nw++;
    word_t *w = &e->w[id];
    memset(w, 0, sizeof *w);
    w->disp = strdup(disp);
    w->low = strdup(low);
    w->base = base;
    w->glide = (uint8_t)glideable(low);
    hput(e, id);
    return id;
}

/* ---------- learned successors ---------- */

static succ_t *slist_find(succ_t *s, int n, int b) {
    for (int i = 0; i < n; i++) if (s[i].b == b) return &s[i];
    return NULL;
}

static succ_t *succ_add(word_t *a, int b) {
    succ_t *s = slist_find(a->succ, a->nsucc, b);
    if (s) return s;
    if (a->nsucc == a->capsucc) {
        a->capsucc = a->capsucc ? a->capsucc * 2 : 4;
        a->succ = xgrow(a->succ, (size_t)a->nsucc * sizeof(succ_t), (size_t)a->capsucc * sizeof(succ_t));
    }
    s = &a->succ[a->nsucc++];
    s->b = b; s->user = 0;
    return s;
}

static uint64_t tkey(int a, int b) { return ((uint64_t)(uint32_t)a << 32) | (uint32_t)b; }

static uint32_t hkey(uint64_t k) {
    k ^= k >> 33; k *= 0xff51afd7ed558ccdULL; k ^= k >> 33;
    return (uint32_t)k;
}

static int tc_find(const kb_engine *e, int a, int b) {
    if (!e->thcap || a < 0 || b < 0) return -1;
    uint64_t k = tkey(a, b);
    uint32_t m = e->thcap - 1, i = hkey(k) & m;
    for (;;) {
        uint32_t v = e->thash[i];
        if (!v) return -1;
        if (e->tc[v - 1].key == k) return (int)v - 1;
        i = (i + 1) & m;
    }
}

static void tc_hput(kb_engine *e, int idx) {
    uint32_t m = e->thcap - 1, i = hkey(e->tc[idx].key) & m;
    while (e->thash[i]) i = (i + 1) & m;
    e->thash[i] = (uint32_t)idx + 1;
}

/* The learned context (a, b), created empty when missing. */
static int tc_get(kb_engine *e, int a, int b) {
    int i = tc_find(e, a, b);
    if (i >= 0) return i;
    if ((uint32_t)(e->ntc + 1) * 2 >= e->thcap) {
        uint32_t old = e->thcap;
        free(e->thash);
        e->thcap = old ? old * 2 : 1024;
        while ((uint32_t)(e->ntc + 1) * 2 >= e->thcap) e->thcap *= 2;
        e->thash = calloc(e->thcap, sizeof(uint32_t));
        if (!e->thash) abort();
        for (int j = 0; j < e->ntc; j++) tc_hput(e, j);
    }
    if (e->ntc == e->captc) {
        e->captc = e->captc ? e->captc * 2 : 1024;
        e->tc = xrealloc(e->tc, (size_t)e->captc * sizeof(tctx_t));
    }
    i = e->ntc++;
    e->tc[i] = (tctx_t){tkey(a, b), NULL, 0, 0, 0};
    tc_hput(e, i);
    return i;
}

static succ_t *tc_add(tctx_t *c, int b) {
    succ_t *s = slist_find(c->s, c->n, b);
    if (s) return s;
    if (c->n == c->cap) {
        c->cap = c->cap ? c->cap * 2 : 4;
        c->s = xrealloc(c->s, (size_t)c->cap * sizeof(succ_t));
    }
    s = &c->s[c->n++];
    s->b = b; s->user = 0;
    return s;
}

/* ---------- the mapped model ---------- */

static void lm_close(lm_t *m) {
    if (m->map) munmap((void *)m->map, m->size);
    memset(m, 0, sizeof *m);
}

static uint64_t rd64(const uint8_t *p) { uint64_t v; memcpy(&v, p, 8); return v; }
static uint32_t rd32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }

/* Map en.lm when it was built for exactly these words. 0 on success. */
static int lm_open(kb_engine *e, const char *path) {
    lm_t *m = &e->lm;
    memset(m, 0, sizeof *m);
    if (!path) return -1;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_size < 512) { close(fd); return -1; }
    void *p = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED) return -1;
    const uint8_t *b = p;
    m->map = b; m->size = (size_t)st.st_size;
    /* header: magic u64, version, nv, unk, order, topk (u32), vhash u64, n ctx3, n ctx4, parts (u32), then
     * (offset, size) u64 pairs: q1 rank byrank, c2off c2bow, c3key c3off c3bow, c4lo c4hi c4off c4bow,
     * e2 e3 e4, b2 t2 b3 t3 b4 t4 */
    uint64_t magic = rd64(b), vhash = rd64(b + 28);
    uint32_t ver = rd32(b + 8), nv = rd32(b + 12), unk = rd32(b + 16), order = rd32(b + 20), topk = rd32(b + 24);
    uint32_t n3 = rd32(b + 36), n4 = rd32(b + 40), np = rd32(b + 44);
    if (magic != LM_MAGIC || ver != LM_VERSION || order != LM_ORDER || np != LM_PARTS || vhash != e->vhash ||
        (int)nv != e->nbase + 1 || unk != nv - 1 || nv > 65536 || topk == 0 || topk > 64) {
        fprintf(stderr, "kbengine: %s is not a model for this word list, not used\n", path);
        lm_close(m);
        return -1;
    }
    const uint8_t *h = b + 48;
    uint64_t off[LM_PARTS], sz[LM_PARTS];
    for (int i = 0; i < LM_PARTS; i++) {
        off[i] = rd64(h + 16 * i); sz[i] = rd64(h + 16 * i + 8);
        if (off[i] > m->size || sz[i] > m->size - off[i] || off[i] % 8) { lm_close(m); return -1; }
    }
    m->nv = (int)nv; m->unk = (int)unk; m->topk = (int)topk;
    uint32_t nc[LM_ORDER + 1] = {0, 0, nv, n3, n4};
    for (int n = 2; n <= LM_ORDER; n++) m->nc[n] = nc[n];
    /* expected sizes */
    uint64_t want[LM_PARTS] = {2u * nv, 2u * nv, 2u * nv, 4u * (nv + 1), 4u * nv, 4u * n3, 4u * (n3 + 1), 2u * n3,
                               4u * n4, 2u * n4, 4u * (n4 + 1), 2u * n4};
    for (int i = 0; i < 12; i++) if (sz[i] != want[i]) { lm_close(m); return -1; }
    m->q1 = (const uint16_t *)(b + off[0]);
    m->rank = (const uint16_t *)(b + off[1]);
    m->byrank = (const uint16_t *)(b + off[2]);
    m->off[2] = (const uint32_t *)(b + off[3]); m->c2bow = (const float *)(b + off[4]);
    m->c3key = (const uint32_t *)(b + off[5]); m->off[3] = (const uint32_t *)(b + off[6]);
    m->c3bow = (const int16_t *)(b + off[7]);
    m->c4lo = (const uint32_t *)(b + off[8]); m->c4hi = (const uint16_t *)(b + off[9]);
    m->off[4] = (const uint32_t *)(b + off[10]); m->c4bow = (const int16_t *)(b + off[11]);
    for (int n = 2; n <= LM_ORDER; n++) {
        m->e[n] = (const lment_t *)(b + off[10 + n]); m->ne[n] = (uint32_t)(sz[10 + n] / sizeof(lment_t));
        int bi = 15 + 2 * (n - 2);
        m->big[n] = (const uint32_t *)(b + off[bi]); m->nbig[n] = (uint32_t)(sz[bi] / 4);
        m->top[n] = (const uint16_t *)(b + off[bi + 1]);
        if (sz[bi + 1] != (uint64_t)m->nbig[n] * topk * 2) { lm_close(m); return -1; }
    }
    for (int i = 0; i < (int)nv; i++) {
        /* ranks and ids index the word array: check them once (two small arrays) */
        if (m->rank[i] >= nv || m->byrank[i] >= nv) { lm_close(m); return -1; }
    }
    return 0;
}

/* The index of the context of order n for key (its words packed 16 bits each, the last one lowest), or -1. */
static int lm_ctx(const lm_t *m, int n, uint64_t key) {
    if (!m->map) return -1;
    if (n == 2) return key < (uint64_t)m->nv ? (int)key : -1;
    uint32_t lo = 0, hi = m->nc[n];
    if (n == 3) {
        while (lo < hi) { uint32_t mid = (lo + hi) / 2; if (m->c3key[mid] < key) lo = mid + 1; else hi = mid; }
        return lo < m->nc[3] && m->c3key[lo] == key ? (int)lo : -1;
    }
    while (lo < hi) {
        uint32_t mid = (lo + hi) / 2;
        uint64_t k = ((uint64_t)m->c4hi[mid] << 32) | m->c4lo[mid];
        if (k < key) lo = mid + 1; else hi = mid;
    }
    return lo < m->nc[4] && (((uint64_t)m->c4hi[lo] << 32) | m->c4lo[lo]) == key ? (int)lo : -1;
}

/* Entries of a context, bounded by the file. */
static uint32_t lm_span(const lm_t *m, int n, int ci, const lment_t **es) {
    uint32_t a = m->off[n][ci], z = m->off[n][ci + 1];
    if (a > z || z > m->ne[n]) return 0;
    *es = m->e[n] + a;
    return z - a;
}

static double lm_bow(const lm_t *m, int n, int ci) {
    if (n == 2) return m->c2bow[ci];
    return exp((n == 3 ? m->c3bow[ci] : m->c4bow[ci]) / 1000.0);
}

/* The topk best ranks of a context with more than topk entries, or NULL. */
static const uint16_t *lm_top(const lm_t *m, int n, int ci) {
    uint32_t lo = 0, hi = m->nbig[n];
    while (lo < hi) { uint32_t mid = (lo + hi) / 2; if (m->big[n][mid] < (uint32_t)ci) lo = mid + 1; else hi = mid; }
    return lo < m->nbig[n] && m->big[n][lo] == (uint32_t)ci ? m->top[n] + (size_t)lo * m->topk : NULL;
}

/* First entry with rank >= r. */
static uint32_t lm_lower(const lment_t *es, uint32_t n, uint32_t r) {
    uint32_t lo = 0, hi = n;
    while (lo < hi) {
        uint32_t mid = (lo + hi) / 2;
        if (es[mid].r < r) lo = mid + 1; else hi = mid;
    }
    return lo;
}

static int lm_id(const kb_engine *e, int id) {
    /* model id of an engine word: words learned on the phone and unknown words are <unk> */
    return id >= 0 && id < e->nbase ? id : e->lm.unk;
}

/* P(id | context) from the model, before learned use. */
static double kn_p(const kb_engine *e, const lmctx_t *x, int id) {
    const lm_t *m = &e->lm;
    if (!m->map || id <= 0) return uni_p(e, id);
    if (id >= e->nbase) return 0.5 * uni_p(e, id);    /* a learned word: its learned counts carry it */
    uint16_t r = m->rank[id];
    double bow = 1.0;
    for (int n = LM_ORDER; n >= 2; n--) {
        int ci = x->ci[n];
        if (ci < 0) continue;
        const lment_t *es;
        uint32_t k = lm_span(m, n, ci, &es);
        if (k) {
            uint32_t i = lm_lower(es, k, r);
            if (i < k && es[i].r == r) return bow * exp(-es[i].q / 1000.0);
        }
        bow *= lm_bow(m, n, ci);
    }
    return bow * exp(-m->q1[id] / 1000.0);
}

/* Learned use of a context: T uses with `types` distinct successors, s of them id. */
static double user_mix(double pb, double s, double T, int types) {
    if (T <= 0) return pb;
    double l = T / (T + U_K * (1 + types));
    if (l > U_MAX) l = U_MAX;
    return (1 - l) * pb + l * s / T;
}

static double cache_p(const kb_engine *e, int id) {
    if (!e->nrecent) return 0;
    int k = 0;
    for (int i = 0; i < e->nrecent; i++) k += e->recent[i] == id;
    return (double)k / e->nrecent;
}

static double lm_raw(const kb_engine *e, const lmctx_t *x, int id) {
    if (x->none) return uni_p(e, id);
    double p = kn_p(e, x, id);
    /* the owner's word counts and this session's words */
    double mu = 0, mc = e->nrecent ? C_MU * e->nrecent / (e->nrecent + 20.0) : 0;
    if (e->utot > 0) mu = U1_MAX * e->utot / (e->utot + U1_K);
    if (mu > 0 || mc > 0)
        p = (1 - mu - mc) * p + (mu > 0 ? mu * ucap(e->w[id].user) / e->utot : 0) + (mc > 0 ? mc * cache_p(e, id) : 0);
    /* what the owner wrote after the last word, then after the last two */
    if (x->b >= 0) {
        const word_t *a = &e->w[x->b];
        if (a->tuser > 0) {
            const succ_t *s = slist_find(a->succ, a->nsucc, id);
            p = user_mix(p, s ? s->user : 0, a->tuser, a->nsucc);
        }
    }
    if (x->tc >= 0) {
        const tctx_t *c = &e->tc[x->tc];
        if (c->tuser > 0) {
            const succ_t *s = slist_find(c->s, c->n, id);
            p = user_mix(p, s ? s->user : 0, c->tuser, c->n);
        }
    }
    return p;
}

/* log P(id | context), memoised per request */
static float lm(const kb_engine *e, lmctx_t *x, int id) {
    unsigned h = ((unsigned)id * 2654435761u) >> 23;      /* 9 bits */
    for (int i = 0; i < 8; i++) {
        unsigned j = (h + (unsigned)i) & 511;
        if (x->memo[j].id == id) return x->memo[j].v;
        if (x->memo[j].id < 0) {
            float v = (float)log(lm_raw(e, x, id) + 1e-12);
            x->memo[j].id = id; x->memo[j].v = v;
            return v;
        }
    }
    return (float)log(lm_raw(e, x, id) + 1e-12);
}

static int word_id(kb_engine *e, const char *s, size_t n) {
    char low[KB_WORD_MAX];
    if (n == 0 || n >= KB_WORD_MAX) return -1;
    if (n == 3 && memcmp(s, "<s>", 3) == 0) return 0;
    for (size_t i = 0; i < n; i++) low[i] = (char)tolower((unsigned char)s[i]);
    low[n] = 0;
    return find(e, low);
}

/* prev: "" or NULL at the start of a sentence; "\x01" when the text before is unknown; else up to
 * the last three words of the sentence, "<s>" first when they start it ("<s> how are"). */
static void make_ctx(kb_engine *e, const char *prev, lmctx_t *x) {
    memset(x->memo, 0xff, sizeof x->memo);
    x->none = 0; x->mid = 0; x->a = x->b = x->tc = -1;
    for (int n = 0; n <= LM_ORDER; n++) x->ci[n] = -1;
    int ids[3], m = 0;                 /* engine ids, last word first; -2 = an unknown word */
    if (prev && prev[0] == '\x01') { x->none = 1; return; }
    if (!prev || !*prev) { ids[m++] = 0; }
    else {
        size_t n = strlen(prev);
        while (m < 3) {
            while (n && prev[n - 1] == ' ') n--;
            if (!n) break;
            size_t sp = n;
            while (sp && prev[sp - 1] != ' ') sp--;
            int id = word_id(e, prev + sp, n - sp);
            ids[m++] = id >= 0 ? id : -2;
            if (id == 0) break;            /* nothing before <s> */
            n = sp;
        }
        if (!m) ids[m++] = 0;
    }
    x->b = ids[0] >= 0 ? ids[0] : -1;
    x->mid = ids[0] != 0;
    x->a = m > 1 && ids[1] >= 0 ? ids[1] : -1;
    if (x->a >= 0 && x->b > 0) x->tc = tc_find(e, x->a, x->b);
    if (x->b == 0) x->a = -1;
    const lm_t *lmm = &e->lm;
    if (!lmm->map) return;
    uint64_t key = 0;
    for (int k = 0; k < m && k < LM_ORDER - 1; k++) {
        int lid = ids[k] >= 0 ? lm_id(e, ids[k]) : lmm->unk;
        key |= (uint64_t)lid << (16 * k);
        x->ci[k + 2] = lm_ctx(lmm, k + 2, key);
        if (ids[k] == 0) break;
    }
}

/* ---------- loading ---------- */

static char *next_field(char **p) {
    char *s = *p, *t = strchr(s, '\t');
    if (t) { *t = 0; *p = t + 1; } else *p = s + strlen(s);
    return s;
}

static void chomp(char *s) {
    size_t n = strlen(s);
    while (n && (s[n - 1] == '\n' || s[n - 1] == '\r')) s[--n] = 0;
}

static int load_user(kb_engine *e, const char *path) {
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char line[512];
    while (fgets(line, sizeof line, f)) {
        chomp(line);
        char *p = line, *k = next_field(&p);
        if (strcmp(k, "w") == 0) {
            char *word = next_field(&p);
            float n = (float)atof(next_field(&p));
            int strong = atoi(next_field(&p));
            int id = add_word(e, word, 0);
            if (id <= 0) continue;
            e->utot += ucap(n) - ucap(e->w[id].user);
            e->w[id].user = n;
            e->w[id].strong = (uint8_t)(strong != 0);
        } else if (strcmp(k, "b") == 0) {
            char *a = next_field(&p), *b = next_field(&p);
            float n = (float)atof(next_field(&p));
            int ia = strcmp(a, "<s>") == 0 ? 0 : add_word(e, a, 0);
            int ib = add_word(e, b, 0);
            if (ia < 0 || ib <= 0 || n <= 0) continue;
            succ_t *s = succ_add(&e->w[ia], ib);
            s->user += n;
            e->w[ia].tuser += n;
        } else if (strcmp(k, "t") == 0) {
            char *a = next_field(&p), *b = next_field(&p), *c = next_field(&p);
            float n = (float)atof(next_field(&p));
            int ia = strcmp(a, "<s>") == 0 ? 0 : add_word(e, a, 0);
            int ib = add_word(e, b, 0), ic = add_word(e, c, 0);
            if (ia < 0 || ib <= 0 || ic <= 0 || n <= 0) continue;
            int ti = tc_get(e, ia, ib);           /* may move e->tc */
            tctx_t *t = &e->tc[ti];
            succ_t *s = tc_add(t, ic);
            s->user += n;
            t->tuser += n;
        }
    }
    fclose(f);
    return 0;
}

/* Identity of the data the image was built from: paths, sizes and mtimes of the files, the
 * format version and the struct sizes. 0 when the words file cannot be read. */
static uint64_t data_stamp(const char *words, const char *lmpath) {
    const char *files[2] = {words, lmpath};
    uint64_t h = 1469598103934665603ULL;
    uint32_t v[4] = {IMG_VERSION, (uint32_t)sizeof(word_t), (uint32_t)sizeof(node_t), (uint32_t)sizeof(kb_engine)};
    h = fnv64(h, v, sizeof v);
    for (int i = 0; i < 2; i++) {
        struct stat st;
        if (!files[i]) { h = fnv64(h, "-", 1); continue; }
        h = fnv64(h, files[i], strlen(files[i]) + 1);
        if (stat(files[i], &st) != 0) { if (i == 0) return 0; h = fnv64(h, "?", 1); continue; }
        int64_t m[2] = {(int64_t)st.st_size, (int64_t)st.st_mtime};
        h = fnv64(h, m, sizeof m);
    }
    return h ? h : 1;
}

typedef struct {
    uint64_t magic, stamp, size, addr;
    uint32_t version, esize;
    kb_engine snap;          /* the engine right after the base load, its pointers into the image */
} img_hdr_t;

static size_t al64(size_t x) { return (x + 63) & ~(size_t)63; }

/* Runtime state that never comes from the image. */
static void runtime_reset(kb_engine *e) {
    for (int i = 0; i < 128; i++) e->kx[i] = e->ky[i] = NAN;
    e->have_layout = 0; e->dirty = 0;
    memset(e->gidx, 0, sizeof e->gidx);
    e->tc = NULL; e->ntc = e->captc = 0; e->thash = NULL; e->thcap = 0;
    e->utot = 0; e->nrecent = e->rpos = 0;
    e->plen = NULL; e->capplen = 0;
    memset(&e->lm, 0, sizeof e->lm);
}

/* Map the image at IMG_ADDR. NULL when it is missing, stale, of another layout, or the address is taken. */
static kb_engine *img_open(const char *path, uint64_t stamp) {
    if (img_lo) return NULL;                 /* one image per process */
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return NULL;
    img_hdr_t h;
    struct stat st;
    if (read(fd, &h, sizeof h) != (ssize_t)sizeof h || fstat(fd, &st) != 0 || h.magic != IMG_MAGIC ||
        h.version != IMG_VERSION || h.esize != sizeof(kb_engine) || h.stamp != stamp || h.addr != IMG_ADDR ||
        h.size != (uint64_t)st.st_size || h.size < sizeof h) { close(fd); return NULL; }
    void *p = mmap((void *)IMG_ADDR, (size_t)h.size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
    close(fd);
    if (p == MAP_FAILED) return NULL;
    if ((uintptr_t)p != IMG_ADDR) { munmap(p, (size_t)h.size); return NULL; }
    kb_engine *e = calloc(1, sizeof *e);
    if (!e) { munmap(p, (size_t)h.size); return NULL; }
    *e = ((const img_hdr_t *)p)->snap;
    runtime_reset(e);
    e->img_size = h.size;
    img_lo = IMG_ADDR; img_hi = IMG_ADDR + (uintptr_t)h.size;
    return e;
}

static int img_put(FILE *f, size_t off, const void *p, size_t n) {
    if (!n) return 0;
    return fseek(f, (long)off, SEEK_SET) != 0 || fwrite(p, 1, n, f) != n;
}

/* Write e (just parsed, no user data, no layout) as an image for IMG_ADDR. Room to grow without leaving the
 * image: 4096 words and 32768 trie nodes (file holes, no disk or memory until used). */
static int img_write(const kb_engine *e, const char *path, uint64_t stamp) {
    int capw = e->nw + 4096, capn = e->nn + 32768;
    size_t nstr = 0;
    for (int i = 0; i < e->nw; i++) nstr += strlen(e->w[i].disp) + strlen(e->w[i].low) + 2;
    size_t o_w = al64(sizeof(img_hdr_t)), o_str = al64(o_w + (size_t)capw * sizeof(word_t));
    size_t o_nodes = al64(o_str + nstr), o_hash = al64(o_nodes + (size_t)capn * sizeof(node_t));
    size_t size = al64(o_hash + (size_t)e->hcap * 4);
    word_t *w = calloc((size_t)e->nw, sizeof *w);
    char *str = malloc(nstr ? nstr : 1);
    img_hdr_t *h = calloc(1, sizeof *h);
    int bad = !w || !str || !h;
    size_t so = 0;
    for (int i = 0; !bad && i < e->nw; i++) {
        w[i] = e->w[i];
        size_t ld = strlen(e->w[i].disp) + 1, ll = strlen(e->w[i].low) + 1;
        memcpy(str + so, e->w[i].disp, ld); w[i].disp = (char *)(IMG_ADDR + o_str + so); so += ld;
        memcpy(str + so, e->w[i].low, ll); w[i].low = (char *)(IMG_ADDR + o_str + so); so += ll;
        w[i].succ = NULL; w[i].nsucc = w[i].capsucc = 0; w[i].tuser = 0;
    }
    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.%ld.tmp", path, (long)getpid());
    FILE *f = bad ? NULL : fopen(tmp, "wb");
    if (f) {
        h->magic = IMG_MAGIC; h->stamp = stamp; h->size = size; h->addr = IMG_ADDR;
        h->version = IMG_VERSION; h->esize = sizeof(kb_engine);
        kb_engine *z = &h->snap;
        *z = *e;
        z->w = (word_t *)(IMG_ADDR + o_w); z->capw = capw;
        z->nodes = (node_t *)(IMG_ADDR + o_nodes); z->capn = capn;
        z->hash = e->hcap ? (uint32_t *)(IMG_ADDR + o_hash) : NULL;
        runtime_reset(z);
        z->img_size = size;
        bad = img_put(f, 0, h, sizeof *h) || img_put(f, o_w, w, (size_t)e->nw * sizeof *w) ||
              img_put(f, o_str, str, nstr) ||
              img_put(f, o_nodes, e->nodes, (size_t)e->nn * sizeof(node_t)) ||
              img_put(f, o_hash, e->hash, (size_t)e->hcap * 4);
        bad = fflush(f) != 0 || bad || ftruncate(fileno(f), (off_t)size) != 0;
        bad = fclose(f) != 0 || bad;
        if (bad || rename(tmp, path) != 0) { remove(tmp); bad = 1; }
    } else bad = 1;
    free(w); free(str); free(h);
    return bad ? -1 : 0;
}

/* The word list and its trie. */
static kb_engine *parse_base(const char *words) {
    FILE *f = fopen(words, "r");
    if (!f) return NULL;
    kb_engine *e = calloc(1, sizeof *e);
    if (!e) { fclose(f); return NULL; }
    runtime_reset(e);
    add_word(e, "<s>", 0);
    char line[512];
    double total = 0;
    uint64_t vh = 14695981039346656037ULL;
    while (fgets(line, sizeof line, f)) {
        chomp(line);
        char *p = line, *word = next_field(&p);
        double n = atof(p);
        if (!*word || n <= 0) continue;
        int before = e->nw;
        int id = add_word(e, word, (float)n);
        if (id < 0) continue;
        total += n;
        if (e->nw > before) {           /* the model numbers words by their line in en.words */
            if (id > 1) vh = fnv64(vh, "\n", 1);
            vh = fnv64(vh, e->w[id].low, strlen(e->w[id].low));
        }
    }
    fclose(f);
    e->total = total > 0 ? total : 1;
    e->vhash = vh; e->nbase = e->nw;
    new_node(e, 0);
    for (int i = 1; i < e->nw; i++) trie_insert(e, i);
    return e;
}

kb_engine *kb_open(const char *words, const char *lmpath, const char *user) {
    const char *img = getenv("KBENGINE_IMAGE");
    uint64_t stamp = img && *img ? data_stamp(words, lmpath) : 0;
    kb_engine *e = stamp ? img_open(img, stamp) : NULL;
    if (!e) {
        e = parse_base(words);
        if (!e) return NULL;
        /* write the image, then use it at once (frees the parsed copy) */
        if (stamp && img_write(e, img, stamp) == 0) {
            kb_engine *m = img_open(img, stamp);
            if (m) { kb_close(e); e = m; }
        }
    }
    lm_open(e, lmpath);
    int nbase = e->nw;
    if (user) load_user(e, user);
    /* learned words into the trie; learned counts of base words raise their subtree maxima (the same trie as
     * building it after the user data) */
    for (int i = 1; i < e->nw; i++) if (i >= nbase || e->w[i].user > 0) trie_insert(e, i);
    return e;
}

void kb_close(kb_engine *e) {
    if (!e) return;
    for (int i = 0; i < e->nw; i++) { xfree(e->w[i].disp); xfree(e->w[i].low); xfree(e->w[i].succ); }
    for (int a = 0; a < 27; a++) for (int b = 0; b < 27; b++) free(e->gidx[a][b].ids);
    for (int i = 0; i < e->ntc; i++) free(e->tc[i].s);
    free(e->tc); free(e->thash); free(e->plen);
    xfree(e->w); xfree(e->hash); xfree(e->nodes);
    lm_close(&e->lm);
    if (e->img_size) { munmap((void *)img_lo, (size_t)e->img_size); img_lo = img_hi = 0; }
    free(e);
}

int kb_word_count(const kb_engine *e) { return e ? e->nw - 1 : 0; }

/* ---------- layout and glide index ---------- */

static float word_plen(const kb_engine *e, const char *low) {
    float len = 0, px = NAN, py = NAN;
    for (const char *p = low; *p; p++) {
        if (*p == '\'') continue;
        float x = e->kx[(int)*p], y = e->ky[(int)*p];
        if (isnan(x)) return -1;
        if (!isnan(px)) len += hypotf((x - px) / e->kw, (y - py) / e->kh * (e->kh / e->kw));
        px = x; py = y;
    }
    return len;
}

static void gidx_add(kb_engine *e, int id) {
    word_t *w = &e->w[id];
    if (!w->glide) return;
    if (id >= e->capplen) {
        int c = e->capplen ? e->capplen : 1024;
        while (c <= id) c *= 2;
        e->plen = xrealloc(e->plen, (size_t)c * sizeof(float));
        for (int i = e->capplen; i < c; i++) e->plen[i] = -1;
        e->capplen = c;
    }
    float pl = e->plen[id] = word_plen(e, w->low);
    if (pl < 0) return;
    const char *s = w->low;
    while (*s == '\'') s++;
    const char *t = w->low + strlen(w->low) - 1;
    while (t > s && *t == '\'') t--;
    idlist_t *l = &e->gidx[*s - 'a'][*t - 'a'];
    if (l->n == l->cap) {
        l->cap = l->cap ? l->cap * 2 : 16;
        l->ids = xrealloc(l->ids, (size_t)l->cap * sizeof(gent_t));
    }
    uint64_t sig = 0;
    int k = 0;
    char last = 0;
    for (const char *p = w->low; *p; p++) {
        if (*p < 'a' || *p > 'z' || *p == last) continue;
        last = *p;
        if (k < 12) sig |= (uint64_t)(*p - 'a') << (5 * k);
        k++;
    }
    sig |= (uint64_t)(k > 12 ? 15 : k) << 60;
    l->ids[l->n++] = (gent_t){id, pl, sig};
}

void kb_set_layout(kb_engine *e, const char *chars, const float *xy, int n, float key_w, float key_h) {
    if (!e || key_w <= 0 || key_h <= 0) return;
    for (int i = 0; i < 128; i++) e->kx[i] = e->ky[i] = NAN;
    for (int i = 0; i < n; i++) {
        unsigned char c = (unsigned char)chars[i];
        if (c < 128) { e->kx[c] = xy[2 * i]; e->ky[c] = xy[2 * i + 1]; }
    }
    e->kw = key_w; e->kh = key_h;
    for (int a = 0; a < 27; a++) for (int b = 0; b < 27; b++) e->gidx[a][b].n = 0;
    for (int i = 1; i < e->nw; i++) gidx_add(e, i);
    e->have_layout = 1;
}

/* ---------- results ---------- */

/* score: best score the word got (as a whole word or a completion), with its flags; wscore and wcost:
 * its best score and edit cost as a whole word (what autocorrect may replace the typed word with) */
typedef struct { int id; float score, cost; int flags; float wscore, wcost; } cand_t;
typedef struct { cand_t *c; int n, cap; float floor; } cands_t;   /* floor: see cand_floor */

static void floor_update(cands_t *cs) {
    if (cs->n < cs->cap) { cs->floor = -FLT_MAX; return; }
    float w = FLT_MAX;
    for (int i = 0; i < cs->n; i++) if (cs->c[i].score < w) w = cs->c[i].score;
    cs->floor = w;
}

static void cand_put(cands_t *cs, int id, float score, float cost, int flags) {
    int whole = !(flags & KB_COMPLETION);
    for (int i = 0; i < cs->n; i++)
        if (cs->c[i].id == id) {
            cand_t *c = &cs->c[i];
            if (whole && score > c->wscore) { c->wscore = score; c->wcost = cost; }
            if (score > c->score) {
                int was = c->score <= cs->floor;
                c->score = score; c->cost = cost; c->flags = flags;
                if (was) floor_update(cs);
            }
            return;
        }
    cand_t n = {id, score, cost, flags, whole ? score : -FLT_MAX, whole ? cost : FLT_MAX};
    if (cs->n < cs->cap) { cs->c[cs->n++] = n; if (cs->n == cs->cap) floor_update(cs); return; }
    int worst = 0;
    for (int i = 1; i < cs->n; i++) if (cs->c[i].score < cs->c[worst].score) worst = i;
    if (score > cs->c[worst].score) { cs->c[worst] = n; floor_update(cs); }
}

/* The lowest score that still gets into a full list (a cheap test before computing lm()); -FLT_MAX while
 * it has room. */
static float cand_floor(const cands_t *cs) { return cs->floor; }

static int cand_cmp(const void *a, const void *b) {
    float x = ((const cand_t *)a)->score, y = ((const cand_t *)b)->score;
    return x < y ? 1 : x > y ? -1 : 0;
}

/* ---------- top words in a subtree (best first by unigram) ---------- */

typedef struct { float pri; int32_t node, word; } hitem;

static void heap_push(hitem *h, int *n, int cap, hitem it) {
    if (*n >= cap) return;
    int i = (*n)++;
    while (i > 0) {
        int p = (i - 1) / 2;
        if (h[p].pri >= it.pri) break;
        h[i] = h[p]; i = p;
    }
    h[i] = it;
}

static hitem heap_pop(hitem *h, int *n) {
    hitem top = h[0], last = h[--(*n)];
    int i = 0;
    for (;;) {
        int c = 2 * i + 1;
        if (c >= *n) break;
        if (c + 1 < *n && h[c + 1].pri > h[c].pri) c++;
        if (h[c].pri <= last.pri) break;
        h[i] = h[c]; i = c;
    }
    if (*n) h[i] = last;
    return top;
}

static int subtree_top(const kb_engine *e, int node, int k, int *out) {
    hitem h[512];
    int hn = 0, got = 0;
    heap_push(h, &hn, 512, (hitem){e->nodes[node].best, node, -1});
    while (hn && got < k) {
        hitem it = heap_pop(h, &hn);
        if (it.word >= 0) { out[got++] = it.word; continue; }
        const node_t *nd = &e->nodes[it.node];
        if (nd->word >= 0) heap_push(h, &hn, 512, (hitem){uni_logp(e, nd->word), -1, nd->word});
        for (int c = nd->child; c >= 0; c = e->nodes[c].sib)
            heap_push(h, &hn, 512, (hitem){e->nodes[c].best, c, -1});
    }
    return got;
}

/* ---------- context successors from the model ---------- */

/* Ranks [lo, hi) of the words that start with t (the model's alphabetical order). */
static void rank_range(const kb_engine *e, const char *t, size_t tl, int *lo, int *hi) {
    const lm_t *m = &e->lm;
    int a = 0, b = m->nv - 2;
    while (a < b) {
        int mid = (a + b) / 2;
        if (strncmp(e->w[m->byrank[mid]].low, t, tl) < 0) a = mid + 1; else b = mid;
    }
    *lo = a;
    b = m->nv - 2;
    while (a < b) {
        int mid = (a + b) / 2;
        if (strncmp(e->w[m->byrank[mid]].low, t, tl) <= 0) a = mid + 1; else b = mid;
    }
    *hi = a;
}

#define CTX_BEST 6

/* The words the model's contexts like best that start with t (all words when tl is 0). */
static int ctx_words(const kb_engine *e, const lmctx_t *x, const char *t, size_t tl, int *out, int cap) {
    const lm_t *m = &e->lm;
    int k = 0;
    if (!m->map) return 0;
    int lo = 0, hi = m->nv - 2;
    if (tl) rank_range(e, t, tl, &lo, &hi);
    if (lo >= hi) return 0;
    for (int n = LM_ORDER; n >= 2; n--) {
        int ci = x->ci[n];
        if (ci < 0) continue;
        const lment_t *es;
        uint32_t ne = lm_span(m, n, ci, &es);
        if (!ne) continue;
        const uint16_t *top = !tl && ne > (uint32_t)m->topk ? lm_top(m, n, ci) : NULL;
        if (top) {                         /* next word: the context's best successors */
            for (int i = 0; i < m->topk && k < cap; i++)
                if (top[i] < hi) out[k++] = m->byrank[top[i]];
            continue;
        }
        uint32_t i = lm_lower(es, ne, (uint32_t)lo);
        lment_t best[64];
        int nb = 0, want = tl ? CTX_BEST : m->topk;
        for (uint32_t scanned = 0; i < ne && es[i].r < hi && scanned < 4096; i++, scanned++) {
            if (nb < want) { best[nb++] = es[i]; continue; }
            int wi = 0;
            for (int j = 1; j < nb; j++) if (best[j].q > best[wi].q) wi = j;
            if (es[i].q < best[wi].q) best[wi] = es[i];
        }
        for (int j = 0; j < nb && k < cap; j++) out[k++] = m->byrank[best[j].r];
    }
    return k;
}

/* ---------- typing correction ---------- */

#define TMAX 32
#ifndef C_INS
#define C_INS 1.6f     /* the word has a letter that was not typed (2.2 before board #90: dropped-letter fixes 0.78 -> 0.87, fewer wrong) */
#endif
#ifndef C_INS_END
#define C_INS_END 1.7f /* ... at its end (the last letter was not typed) */
#endif
#define C_DBL 0.6f     /* ... and it doubles the letter before it (helo -> hello) */
#define C_APOS 0.15f   /* ... and it is an apostrophe (dont -> don't) */
#define C_DEL 3.4f     /* a typed letter the word does not have */
#ifndef C_DEL_REP
#define C_DEL_REP 0.7f /* ... that repeats the typed letter before it (helllo -> hello) */
#endif
#define C_TRANS 1.6f   /* two letters swapped (1.8 before board #90: with C_INS at 1.6, a swap read as a drop plus an extra letter) */
#define C_OTHER 3.2f   /* substitution with no key geometry */
#define C_FAR 4.5f     /* most a substitution between two keys can cost */
#define C_COMPL 0.5f   /* showing a completion instead of a whole word */
#ifndef C_FIRST
#define C_FIRST 2.6f   /* most touch cost of a first letter other than the typed one */
#endif
#ifndef BAND
#define BAND 3         /* the edit DP keeps typed positions within this many letters of the word's */
#endif
#define BIGC 1e9f
#ifndef C_CMAX
#define C_CMAX 2.0f    /* most edit cost of a prefix one letter shorter or longer than typed, for completions */
#endif
#define SIGMA 0.55f    /* touch spread in key widths */
#ifndef AC_MIN
#define AC_MIN (-13.0f) /* autocorrect only to a word scoring above this (log P minus cost) */
#endif
#ifndef MAXC5
#define MAXC5 4.8f     /* most edit cost searched for five letters or more (autocorrect takes at most 4.6) */
#endif
#ifndef AP_R
#define AP_R 3.0f      /* a known word becomes its contraction (its -> it's) when that is this much likelier */
#define RW_R 7.0f      /* a known word becomes a word one cheap slip away when that is this much likelier (nats; board #90) */
#define RW_COST 1.8f   /* ... and the slip costs at most this (a near-neighbour key, a swap, a dropped or doubled letter; 1.8 so a swap competes: fro -> for, not from) */
#endif

typedef struct {
    kb_engine *e;
    const char *t; int n;
    float tx[TMAX], ty[TMAX];   /* touch points (px) or NAN */
    float tcost[TMAX][27];      /* touch_cost of each typed letter against a-z and the apostrophe */
    float maxc;
    lmctx_t *x;
    cands_t *cs;
} fz_t;

static float touch_cost0(const fz_t *z, int i, uint8_t ch) {
    const kb_engine *e = z->e;
    uint8_t tc = (uint8_t)z->t[i];
    if (ch == tc) return 0;
    if (ch >= 128 || tc >= 128 || !e->have_layout || isnan(e->kx[ch]) || isnan(e->kx[tc])) return C_OTHER;
    float x = z->tx[i], y = z->ty[i];
    if (isnan(x)) { x = e->kx[tc]; y = e->ky[tc]; }
    float dx = (x - e->kx[ch]) / e->kw, dy = (y - e->ky[ch]) / e->kw;
    float ox = (x - e->kx[tc]) / e->kw, oy = (y - e->ky[tc]) / e->kw;
    float c = ((dx * dx + dy * dy) - (ox * ox + oy * oy)) / (2 * SIGMA * SIGMA);
    if (c < 0.25f) c = 0.25f;
    return c < C_FAR ? c : C_FAR;
}

static int tslot(uint8_t ch) { return ch >= 'a' && ch <= 'z' ? ch - 'a' : ch == '\'' ? 26 : -1; }

static float touch_cost(const fz_t *z, int i, uint8_t ch) {
    int k = tslot(ch);
    return k >= 0 ? z->tcost[i][k] : touch_cost0(z, i, ch);
}

static void fz_emit(fz_t *z, int node, int depth, const float *row, float endc) {
    kb_engine *e = z->e;
    const node_t *nd = &e->nodes[node];
    float cost = row[z->n];
    if (nd->word >= 0 && endc <= z->maxc && -endc > cand_floor(z->cs)) {
        /* endc: the same as cost, except that letters added after the last typed one cost C_INS_END */
        int exact = endc == 0 && depth == z->n;
        int flags = exact ? KB_EXACT : KB_CORRECTION;
        cand_put(z->cs, nd->word, lm(e, z->x, nd->word) - endc, endc, flags);
    }
    /* completions from prefixes about as long as what was typed */
    /* (a prefix one letter shorter or longer only when it is cheap: they are rarely the best completion) */
    if (depth >= 1 && (depth == z->n ? cost <= z->maxc : (depth == z->n - 1 || depth == z->n + 1) && cost <= C_CMAX) &&
        -(cost + C_COMPL) > cand_floor(z->cs)) {
        int top[8], k = subtree_top(e, node, cost == 0 ? 8 : depth == z->n ? 3 : 2, top);
        for (int i = 0; i < k; i++) {
            int id = top[i];
            int extra = (int)strlen(e->w[id].low) - depth;
            if (extra <= 0) continue;
            float pen = cost + C_COMPL + 0.1f * extra;
            if (-pen <= cand_floor(z->cs)) continue;
            int flags = KB_COMPLETION | (cost > 0 ? KB_CORRECTION : 0);
            cand_put(z->cs, id, lm(e, z->x, id) - pen, cost, flags);
        }
    }
}

/* prow: the previous row; pend: its cost of ending here with the word's later letters added at the
 * end (C_INS_END each instead of C_INS) */
static void fz_walk(fz_t *z, int node, int depth, const float *prow, const float *pprow, uint8_t pch, float pend,
                    int need) {
    const kb_engine *e = z->e;
    float row[TMAX + 1];
    for (int c = e->nodes[node].child; c >= 0; c = e->nodes[c].sib) {
        uint8_t ch = e->nodes[c].ch;
        /* the first letter is the one typed or a key near where it was touched (or the typed second
         * letter, when the first was dropped): this keeps the search small enough for the A510 */
        if (need >= 0 && ch != need) continue;
        int far = depth == 0 && z->n >= 2 && ch != (uint8_t)z->t[1] && touch_cost(z, 0, ch) > C_FIRST;
        float ins = ch == '\'' ? C_APOS : (ch == pch ? C_DBL : C_INS);
        /* banded: only typed positions within BAND of this depth (a word BAND letters longer or shorter
         * than what was typed is no correction of it) */
        int dd = depth + 1, lo = dd - BAND < 1 ? 1 : dd - BAND, hi = dd + BAND > z->n ? z->n : dd + BAND;
        row[0] = dd <= BAND ? prow[0] + ins : BIGC;
        float mn = row[0];
        for (int i = 1; i < lo; i++) row[i] = BIGC;
        for (int i = hi + 1; i <= z->n; i++) row[i] = BIGC;
        for (int i = lo; i <= hi; i++) {
            float v = prow[i - 1] + touch_cost(z, i - 1, ch);
            float a = prow[i] + ins;
            if (a < v) v = a;
            /* a typed letter the word does not have; cheap when it repeats the one before it */
            a = row[i - 1] + (i >= 2 && z->t[i - 1] == z->t[i - 2] ? C_DEL_REP : C_DEL);
            if (a < v) v = a;
            if (pprow && i >= 2 && (uint8_t)z->t[i - 1] == pch && (uint8_t)z->t[i - 2] == ch && ch != pch) {
                a = pprow[i - 2] + C_TRANS;
                if (a < v) v = a;
            }
            row[i] = v;
            if (v < mn) mn = v;
        }
        /* the cheapest way to end at this letter with everything typed matched before it */
        float ie = ch == '\'' ? C_APOS : (ch == pch ? C_DBL : C_INS_END);
        float end = prow[z->n] + ie;
        if (pend + ie < end) end = pend + ie;
        if (row[z->n] < end) end = row[z->n];
        if (mn > z->maxc && end > z->maxc) continue;
        /* nothing below can score above -min(mn, end) (log P <= 0): skip it once the list is better */
        if (-(mn < end ? mn : end) <= z->cs->floor) continue;
        /* a far first letter goes on only as a dropped first letter: the next one is the typed first */
        if (!far) fz_emit(z, c, depth + 1, row, end);
        if (depth + 1 < z->n + 3) fz_walk(z, c, depth + 1, row, prow, ch, end, far ? (uint8_t)z->t[0] : -1);
    }
}

static int finish(kb_engine *e, cands_t *cs, kb_result *out, int max) {
    qsort(cs->c, (size_t)cs->n, sizeof(cand_t), cand_cmp);
    int k = 0;
    for (int i = 0; i < cs->n && k < max; i++) {
        const char *s = cs->c[i].id >= 0 ? e->w[cs->c[i].id].disp : NULL;
        if (!s) continue;
        snprintf(out[k].word, KB_WORD_MAX, "%s", s);
        out[k].score = cs->c[i].score;
        out[k].flags = cs->c[i].flags;
        k++;
    }
    return k;
}

static int usable(const kb_engine *e, int id) {
    return id > 0 && id < e->nw && (id < e->nbase || kb_known((kb_engine *)e, e->w[id].low));
}

int kb_suggest(kb_engine *e, const char *prev, const char *typed, const float *touch,
               kb_result *out, int max) {
    if (!e || !out || max <= 0) return 0;
    cand_t buf[64];
    cands_t cs = {buf, 0, 64, -FLT_MAX};
    lmctx_t x;
    make_ctx(e, prev, &x);
    char t[TMAX + 1];
    size_t tl = typed ? strlen(typed) : 0;
    int ids[64];
    if (tl == 0) {
        /* next-word prediction: the model's best successors, the owner's, the most common words */
        int k = ctx_words(e, &x, "", 0, ids, 64);
        for (int i = 0; i < k; i++) if (ids[i] > 0) cand_put(&cs, ids[i], lm(e, &x, ids[i]), 0, KB_PREDICTION);
        if (x.tc >= 0) {
            const tctx_t *c = &e->tc[x.tc];
            for (int i = 0; i < c->n; i++)
                if (usable(e, c->s[i].b)) cand_put(&cs, c->s[i].b, lm(e, &x, c->s[i].b), 0, KB_PREDICTION);
        }
        if (x.b >= 0) {
            const word_t *a = &e->w[x.b];
            for (int i = 0; i < a->nsucc; i++)
                if (usable(e, a->succ[i].b)) cand_put(&cs, a->succ[i].b, lm(e, &x, a->succ[i].b), 0, KB_PREDICTION);
        }
        if (cs.n < max + 4) {
            int top[16];
            k = subtree_top(e, 0, 16, top);
            for (int i = 0; i < k; i++) cand_put(&cs, top[i], lm(e, &x, top[i]) - (e->lm.map ? 0 : 2.0f), 0, KB_PREDICTION);
        }
        return finish(e, &cs, out, max);
    }
    if (tl > TMAX) {
        snprintf(out[0].word, KB_WORD_MAX, "%.*s", KB_WORD_MAX - 1, typed);
        out[0].score = UNK_LOGP; out[0].flags = KB_UNKNOWN;
        return 1;
    }
    fold(typed, t, sizeof t);
    fz_t z = {.e = e, .t = t, .n = (int)tl, .x = &x, .cs = &cs};
    for (int i = 0; i < z.n; i++) {
        z.tx[i] = touch ? touch[2 * i] : NAN;
        z.ty[i] = touch ? touch[2 * i + 1] : NAN;
    }
    for (int i = 0; i < z.n; i++) {
        for (int k = 0; k < 26; k++) z.tcost[i][k] = touch_cost0(&z, i, (uint8_t)('a' + k));
        z.tcost[i][26] = touch_cost0(&z, i, '\'');
    }
    z.maxc = z.n <= 1 ? 0.0f : z.n == 2 ? 2.0f : z.n <= 4 ? 3.6f : MAXC5;
    /* context completions first: they are likely, so the list's floor rises early */
    int k = ctx_words(e, &x, t, tl, ids, 64);
    for (int i = 0; i < k; i++) {
        size_t L = strlen(e->w[ids[i]].low);
        if (ids[i] > 0 && L > tl)
            cand_put(&cs, ids[i], lm(e, &x, ids[i]) - C_COMPL - 0.1f * (float)(L - tl), 0, KB_COMPLETION);
    }
    if (x.tc >= 0 || x.b >= 0) {          /* the owner's successors that start with what was typed */
        const succ_t *s[2] = {x.tc >= 0 ? e->tc[x.tc].s : NULL, x.b >= 0 ? e->w[x.b].succ : NULL};
        int n[2] = {x.tc >= 0 ? e->tc[x.tc].n : 0, x.b >= 0 ? e->w[x.b].nsucc : 0};
        for (int j = 0; j < 2; j++)
            for (int i = 0; i < n[j]; i++) {
                int id = s[j][i].b;
                const char *lw = e->w[id].low;
                size_t L = strlen(lw);
                if (L > tl && strncmp(lw, t, tl) == 0 && usable(e, id))
                    cand_put(&cs, id, lm(e, &x, id) - C_COMPL - 0.1f * (float)(L - tl), 0, KB_COMPLETION);
            }
    }
    float row0[TMAX + 1];
    for (int i = 0; i <= z.n; i++) row0[i] = i <= BAND ? i * C_DEL : BIGC;
    fz_walk(&z, 0, 0, row0, NULL, 0, FLT_MAX, -1);
    int known = kb_known(e, t);
    /* autocorrect: the typed word is unknown and a close whole word is likely enough. Not for a word typed
     * in capitals (GPT, SSD), and a capitalised word mid-sentence (a name: Brees, Vikes) only becomes a
     * capitalised word. */
    int upper = 0;
    for (size_t i = 0; i < tl; i++) upper += isupper((unsigned char)typed[i]) != 0;
    int allcaps = upper == (int)tl, midcap = !allcaps && upper && isupper((unsigned char)typed[0]) && x.mid;
    int ac = -1;
    if (!known && z.n >= 2 && !allcaps) {
        float best = -FLT_MAX;
        float lim = z.n == 2 ? 1.6f : z.n == 3 ? 2.2f : z.n == 4 ? 3.2f : 4.6f;
        for (int i = 0; i < cs.n; i++) {
            if (midcap && !isupper((unsigned char)e->w[cs.c[i].id].disp[0])) continue;
            if (cs.c[i].wcost <= lim && cs.c[i].wscore > best && cs.c[i].wscore > AC_MIN && usable(e, cs.c[i].id)) {
                best = cs.c[i].wscore; ac = i;
            }
        }
    }
    /* a real word typed without its apostrophe (its, ill, lets, cant): the contraction, when the context wants
     * it AP_R nats more than the word as typed */
    static const char *const common[] = {"well", "were", "hell", "shell", "wed", "shed", "hed"};   /* both readings are common */
    static const char *const s_ok[] = {"it", "he", "she", "that", "what", "where", "who", "there", "here", "let", "how"};
    int ap_ok = ac < 0 && known && !allcaps && z.n >= 2 && z.n < TMAX && !strchr(t, '\'');
    for (size_t i = 0; ap_ok && i < sizeof common / sizeof *common; i++)
        if (strcmp(t, common[i]) == 0) ap_ok = 0;
    if (ap_ok) {
        int self = find(e, t);
        float ls = self > 0 ? lm(e, &x, self) : UNK_LOGP, bl = -FLT_MAX;
        int best = -1;
        char v[TMAX + 2];
        for (int i = 1; i < z.n; i++) {
            memcpy(v, t, (size_t)i); v[i] = '\''; memcpy(v + i + 1, t + i, (size_t)(z.n - i) + 1);
            /* contractions only (can't, I'll, it's), not possessives (world's) */
            if (v[i + 1] == 's' && v[i + 2] == 0) {
                int ok = 0;
                for (size_t j = 0; j < sizeof s_ok / sizeof *s_ok; j++)
                    if (strlen(s_ok[j]) == (size_t)i && strncmp(v, s_ok[j], (size_t)i) == 0) ok = 1;
                if (!ok) continue;
            }
            int id = find(e, v);
            if (id <= 0 || id >= e->nbase || (midcap && !isupper((unsigned char)e->w[id].disp[0]))) continue;
            float l = lm(e, &x, id);
            if (l > bl) { bl = l; best = id; }
        }
        if (best > 0 && bl - ls > AP_R) {
            cand_put(&cs, best, bl - C_APOS, C_APOS, KB_CORRECTION);
            for (int i = 0; i < cs.n; i++) if (cs.c[i].id == best) { ac = i; cs.c[i].wscore = bl - C_APOS; cs.c[i].wcost = C_APOS; }
        }
    }
    /* a real word that is very unlikely here, one cheap slip away from a word that is RW_R nats likelier
     * (form -> from, than -> then; board #90). Only 3+ letters, never a word the owner has used or kept
     * (backspace after an autocorrect makes the typed word strong), never typed in capitals. Validation:
     * real-word slips fixed 0 -> 0.38 (0.009 to another word), correct words changed 0.28% -> 0.30%. */
    if (ac < 0 && known && !allcaps && z.n >= 3) {
        int self = find(e, t);
        if (self > 0 && e->w[self].user <= 0 && !e->w[self].strong) {
            float ls = lm(e, &x, self), best = -FLT_MAX;
            int bi = -1;
            for (int i = 0; i < cs.n; i++) {
                int id = cs.c[i].id;
                if (id == self || cs.c[i].wcost > RW_COST || id >= e->nbase || !usable(e, id)) continue;
                if (midcap && !isupper((unsigned char)e->w[id].disp[0])) continue;
                if (strlen(e->w[id].low) < 3) continue;
                if (cs.c[i].wscore > best) { best = cs.c[i].wscore; bi = i; }
            }
            if (bi >= 0 && best - ls > RW_R) ac = bi;
        }
    }
    if (ac >= 0) {
        cs.c[ac].flags = KB_CORRECTION | KB_AUTOCORRECT;
        cs.c[ac].score = cs.c[ac].wscore + 1000;      /* sort first */
        cs.c[ac].cost = cs.c[ac].wcost;
    }
    k = finish(e, &cs, out, max - (known ? 0 : 1));
    if (ac >= 0 && k) out[0].score -= 1000;
    if (!known) {
        /* the verbatim word, so the strip can offer "keep what I typed" */
        int at = k < max ? k : max - 1;
        snprintf(out[at].word, KB_WORD_MAX, "%s", typed);
        out[at].score = UNK_LOGP;
        out[at].flags = KB_UNKNOWN;
        if (at == k) k++;
    }
    return k;
}

/* ---------- glide ---------- */

static int resample(const float *pts, int n, float *out, int m, float sx, float sy) {
    /* resample the polyline (scaled by sx, sy) to m points evenly spaced along it */
    float total = 0;
    for (int i = 1; i < n; i++) total += hypotf((pts[2 * i] - pts[2 * i - 2]) * sx, (pts[2 * i + 1] - pts[2 * i - 1]) * sy);
    out[0] = pts[0] * sx; out[1] = pts[1] * sy;
    if (total <= 0 || n < 2) {
        for (int j = 1; j < m; j++) { out[2 * j] = out[0]; out[2 * j + 1] = out[1]; }
        return 0;
    }
    float step = total / (float)(m - 1), acc = 0;
    int j = 1;
    for (int i = 1; i < n && j < m; i++) {
        float ax = pts[2 * i - 2] * sx, ay = pts[2 * i - 1] * sy;
        float bx = pts[2 * i] * sx, by = pts[2 * i + 1] * sy;
        float seg = hypotf(bx - ax, by - ay), pos = 0;
        while (j < m && acc + seg - pos >= step) {
            pos += step - acc;
            float f = seg > 0 ? pos / seg : 0;
            out[2 * j] = ax + (bx - ax) * f; out[2 * j + 1] = ay + (by - ay) * f;
            j++; acc = 0;
        }
        acc += seg - pos;
    }
    for (; j < m; j++) { out[2 * j] = pts[2 * n - 2] * sx; out[2 * j + 1] = pts[2 * n - 1] * sy; }
    return 1;
}

/* Shape score of a word for a resampled path (alignment and location channels), -FLT_MAX when it cannot be the
 * word or cannot score above floor. dt: for each key a-z, the squared distance (key widths, at most 9) to each
 * path point. The caller has checked the path length and the letters' order (gent_t). */
static float glide_shape(const kb_engine *e, const gent_t *ge, const float *g, const float (*dt)[GN], const float *dmin,
                         float floor) {
    int let[40], m = 0, k = (int)(ge->sig >> 60);
    if (k <= 12) {
        for (int j = 0; j < k; j++) let[m++] = (int)((ge->sig >> (5 * j)) & 31);
    } else {
        char last = 0;
        for (const char *p = e->w[ge->id].low; *p && m < 40; p++) {
            if (*p < 'a' || *p > 'z' || *p == last) continue;
            let[m++] = *p - 'a'; last = *p;
        }
    }
    if (m < 2) return -FLT_MAX;
    /* a lower bound of the alignment cost: each letter at its key's closest point, the first and last at the ends */
    float lb = dt[let[0]][0] + dt[let[m - 1]][GN - 1];
    for (int j = 1; j < m - 1; j++) lb += dmin[let[j]];
    if (lb / (float)m > G_OUT || -G_ALIGN * lb / (float)m <= floor) return -FLT_MAX;
    /* alignment DP: letters in order to path points; the first letter at the start, the last at the end */
    float D[GN];
    const float *t0 = dt[let[0]];
    D[0] = t0[0];
    for (int i = 1; i < GN; i++) D[i] = BIGC;
    for (int j = 1; j < m; j++) {
        const float *tj = dt[let[j]];
        float run = BIGC, mn = BIGC;
        for (int i = 0; i < GN; i++) {
            if (D[i] < run) run = D[i];
            float v = run + tj[i];
            D[i] = v;
            if (v < mn) mn = v;
        }
        if (j < m - 1) {
            if (mn / (float)m > G_OUT) return -FLT_MAX;   /* early out: far from the letters */
            /* the alignment cost only grows and the rest of the score is <= 0: give up once below the list */
            if (-G_ALIGN * mn / (float)m <= floor) return -FLT_MAX;
        }
    }
    float align = D[GN - 1] / (float)m;
    if (-G_ALIGN * align <= floor) return -FLT_MAX;
    /* location channel: mean distance between the path and the word's ideal path through the key centers */
    float tmp[2 * 40], tpl[2 * GN];
    for (int j = 0; j < m; j++) { tmp[2 * j] = e->kx['a' + let[j]]; tmp[2 * j + 1] = e->ky['a' + let[j]]; }
    resample(tmp, m, tpl, GN, 1.0f / e->kw, 1.0f / e->kw);
    float loc = 0;
    for (int i = 0; i < GN; i++) {
        float dx = g[2 * i] - tpl[2 * i], dy = g[2 * i + 1] - tpl[2 * i + 1];
        loc += sqrtf(dx * dx + dy * dy);
    }
    loc /= GN;
    return -G_ALIGN * align - G_LOC * loc * loc;
}

int kb_glide(kb_engine *e, const char *prev, const float *pts, int n, kb_result *out, int max) {
    if (!e || !e->have_layout || n < 2 || max <= 0) return 0;
    float g[2 * GN];
    if (!resample(pts, n, g, GN, 1.0f / e->kw, 1.0f / e->kw)) return 0;
    float glen = 0;
    for (int i = 1; i < GN; i++) glen += hypotf(g[2 * i] - g[2 * i - 2], g[2 * i + 1] - g[2 * i - 1]);
    if (glen < 0.6f) return 0;
    /* keys near the start and the end of the path */
    int sk[26], ek[26], ns = 0, ne = 0;
    for (int c = 0; c < 26; c++) {
        float x = e->kx['a' + c] / e->kw, y = e->ky['a' + c] / e->kw;
        if (isnan(x)) continue;
        if (hypotf(g[0] - x, g[1] - y) < G_END) sk[ns++] = c;
        if (hypotf(g[2 * GN - 2] - x, g[2 * GN - 1] - y) < G_END) ek[ne++] = c;
    }
    uint64_t near[26];
    float dt[26][GN], dmin[26];
    for (int c = 0; c < 26; c++) {
        dmin[c] = 9;
        float x = e->kx['a' + c] / e->kw, y = e->ky['a' + c] / e->kw;
        near[c] = 0;
        for (int i = 0; i < GN; i++) {
            float d2 = 9;
            if (!isnan(x)) {
                float dx = g[2 * i] - x, dy = g[2 * i + 1] - y;
                d2 = dx * dx + dy * dy;
                if (d2 <= G_NEAR * G_NEAR) near[c] |= 1ULL << i;
                if (d2 > 9) d2 = 9;
            }
            dt[c][i] = d2;
            if (d2 < dmin[c]) dmin[c] = d2;
        }
    }
    lmctx_t x;
    make_ctx(e, prev, &x);
    cand_t buf[GCANDS];
    cands_t cs = {buf, 0, GCANDS, -FLT_MAX};
    for (int a = 0; a < ns; a++)
        for (int b = 0; b < ne; b++) {
            const idlist_t *l = &e->gidx[sk[a]][ek[b]];
            for (int i = 0; i < l->n; i++) {
                const gent_t *ge = &l->ids[i];
                /* path length, then the letters near the path in order, from the list alone */
                if (ge->plen > glen * 1.9f + 1.0f || ge->plen < glen * 0.5f - 1.0f) continue;
                int k = (int)(ge->sig >> 60), at = 0, ok = 1;
                for (int j = 0; j < (k > 12 ? 12 : k); j++) {
                    uint64_t m = near[(ge->sig >> (5 * j)) & 31] >> at;
                    if (!m) { ok = 0; break; }
                    at += __builtin_ctzll(m);
                }
                if (!ok) continue;
                int id = ge->id;
                float s = glide_shape(e, ge, g, (const float (*)[GN])dt, dmin, cs.floor);
                if (s == -FLT_MAX || s <= cand_floor(&cs)) continue;   /* the language model only lowers it */
                cand_put(&cs, id, s + G_LM * lm(e, &x, id), 0, KB_CORRECTION);
            }
        }
    return finish(e, &cs, out, max);
}

/* ---------- learning ---------- */

int kb_known(kb_engine *e, const char *word) {
    char low[KB_WORD_MAX];
    if (!e || !word) return 0;
    size_t n = strlen(word);
    if (n >= KB_WORD_MAX) return 0;
    fold(word, low, sizeof low);
    int id = find(e, low);
    if (id <= 0) {
        /* a possessive of a known word (iowa's, everyone's) */
        if (n > 2 && low[n - 2] == '\'' && low[n - 1] == 's') {
            low[n - 2] = 0;
            id = find(e, low);
            if (id <= 0) return 0;
        } else return 0;
    }
    const word_t *w = &e->w[id];
    return w->base > 0 || w->strong || w->user >= 2;
}

const char *kb_display(kb_engine *e, const char *word) {
    char low[KB_WORD_MAX];
    if (!e || !word || strlen(word) >= KB_WORD_MAX) return NULL;
    int id = find(e, fold(word, low, sizeof low));
    return id > 0 ? e->w[id].disp : NULL;
}

void kb_learn(kb_engine *e, const char *prev, const char *word, int strong) {
    if (!e || !word || !*word || strlen(word) >= KB_WORD_MAX || strcmp(word, "<s>") == 0) return;
    for (const char *p = word; *p; p++)
        if (isdigit((unsigned char)*p) || isspace((unsigned char)*p)) return;
    char low[KB_WORD_MAX];
    int id = find(e, fold(word, low, sizeof low));
    int fresh = id < 0;
    if (fresh) id = add_word(e, word, 0);
    if (id <= 0) return;
    word_t *w = &e->w[id];
    float old = ucap(w->user);
    if (w->user < 1000) w->user += 1;
    e->utot += ucap(w->user) - old;
    e->dirty = 1;                                 /* before any early return below */
    if (strong) w->strong = 1;
    if (fresh) {
        trie_insert(e, id);
        if (e->have_layout) gidx_add(e, id);
    } else {
        /* raise the subtree maxima along the path */
        float lp = uni_logp(e, id);
        int cur = 0;
        for (const uint8_t *p = (const uint8_t *)w->low; *p; p++) {
            int c = e->nodes[cur].child;
            while (c >= 0 && e->nodes[c].ch != *p) c = e->nodes[c].sib;
            if (c < 0) break;
            if (e->nodes[c].best < lp) e->nodes[c].best = lp;
            cur = c;
        }
    }
    e->recent[e->rpos] = id;
    e->rpos = (e->rpos + 1) % RECENT;
    if (e->nrecent < RECENT) e->nrecent++;
    lmctx_t *x = malloc(sizeof *x);
    if (!x) return;
    make_ctx(e, prev, x);
    if (x->b >= 0 && !x->none) {
        word_t *a = &e->w[x->b];
        if (a->nsucc < 4096) {
            succ_t *s = succ_add(a, id);
            s->user += 1;
            a->tuser += 1;
        }
    }
    if (x->a >= 0 && x->b > 0 && e->ntc < 200000) {
        int ti = tc_get(e, x->a, x->b);           /* may move e->tc */
        tctx_t *c = &e->tc[ti];
        if (slist_find(c->s, c->n, id) || c->n < 256) {
            succ_t *s = tc_add(c, id);
            s->user += 1;
            c->tuser += 1;
        }
    }
    free(x);
}

void kb_forget(kb_engine *e, const char *word) {
    char low[KB_WORD_MAX];
    if (!e || !word || strlen(word) >= KB_WORD_MAX) return;
    int id = find(e, fold(word, low, sizeof low));
    if (id <= 0) return;
    e->utot -= ucap(e->w[id].user);
    if (e->utot < 0) e->utot = 0;
    e->w[id].user = 0;
    e->w[id].strong = 0;
    for (int i = 0; i < e->nw; i++) {
        succ_t *s = slist_find(e->w[i].succ, e->w[i].nsucc, id);
        if (s && s->user > 0) { e->w[i].tuser -= s->user; s->user = 0; }
    }
    for (int i = 0; i < e->ntc; i++) {
        succ_t *s = slist_find(e->tc[i].s, e->tc[i].n, id);
        if (s && s->user > 0) { e->tc[i].tuser -= s->user; s->user = 0; }
    }
    for (int i = 0; i < e->nrecent; i++) if (e->recent[i] == id) e->recent[i] = -1;
    e->dirty = 1;
}

int kb_save(kb_engine *e, const char *path) {
    if (!e || !path) return -1;
    if (!e->dirty) return 0;          /* nothing learned or forgotten since the last save or load (#151) */
    char tmp[4096];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (!f) return -1;
    fprintf(f, "# phone keyboard: learned words, kept on this phone only\n");
    for (int i = 1; i < e->nw; i++)
        if (e->w[i].user > 0 || e->w[i].strong)
            fprintf(f, "w\t%s\t%g\t%d\n", e->w[i].disp, e->w[i].user, e->w[i].strong);
    for (int i = 0; i < e->nw; i++)
        for (int j = 0; j < e->w[i].nsucc; j++)
            if (e->w[i].succ[j].user > 0)
                fprintf(f, "b\t%s\t%s\t%g\n", e->w[i].low, e->w[e->w[i].succ[j].b].disp, e->w[i].succ[j].user);
    for (int i = 0; i < e->ntc; i++) {
        const tctx_t *c = &e->tc[i];
        int a = (int)(c->key >> 32), b = (int)(c->key & 0xffffffffu);
        for (int j = 0; j < c->n; j++)
            if (c->s[j].user > 0)
                fprintf(f, "t\t%s\t%s\t%s\t%g\n", e->w[a].low, e->w[b].low, e->w[c->s[j].b].disp, c->s[j].user);
    }
    if (fclose(f) != 0) { remove(tmp); return -1; }
    if (rename(tmp, path) != 0) { remove(tmp); return -1; }
    e->dirty = 0;
    return 0;
}
