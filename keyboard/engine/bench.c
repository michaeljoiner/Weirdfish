/* Engine timing without Python: replays typing (every prefix of every word, with the three words before it as
 * context, a typo in one word of five) and finger-like glides over a text file, and prints percentiles.
 *   make bench && ./bench ../data/en.words ../data/en.lm TEXT [LINES]
 * On the phone pin it to an A510 core: taskset -c 0 ./bench ... */
#define _POSIX_C_SOURCE 200809L
#include "kbengine.h"
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static int cmpd(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return x < y ? -1 : x > y;
}

static void report(const char *what, double *v, int n) {
    if (!n) return;
    qsort(v, (size_t)n, sizeof *v, cmpd);
    double s = 0;
    for (int i = 0; i < n; i++) s += v[i];
    printf("%-8s n=%d avg %.3f median %.3f p99 %.3f p99.9 %.3f max %.3f ms\n", what, n, s / n, v[n / 2],
           v[(int)(n * 0.99)], v[(int)(n * 0.999)], v[n - 1]);
}

static float kx[128], ky[128];
static const float KW = 36.0f, KH = 54.0f;

static double gauss(void) {
    double u = (rand() + 1.0) / (RAND_MAX + 2.0), v = (rand() + 1.0) / (RAND_MAX + 2.0);
    return sqrt(-2 * log(u)) * cos(6.283185307 * v);
}

/* a finger-like path: aim error 0.25 key at each letter, corners cut, samples every 3 px */
static int path(const char *w, float *pts, int cap) {
    float vx[64], vy[64];
    int m = 0;
    char last = 0;
    for (const char *p = w; *p && m < 64; p++) {
        int c = tolower((unsigned char)*p);
        if (c < 'a' || c > 'z' || c == last) continue;
        vx[m] = kx[c] + (float)(gauss() * 0.25 * KW); vy[m] = ky[c] + (float)(gauss() * 0.25 * KW);
        m++; last = (char)c;
    }
    if (m < 2) return 0;
    int n = 0;
    for (int i = 0; i + 1 < m && n < cap - 1; i++) {
        float dx = vx[i + 1] - vx[i], dy = vy[i + 1] - vy[i];
        int k = (int)(hypotf(dx, dy) / 3) + 1;
        for (int j = 0; j < k && n < cap - 1; j++) {
            float f = (float)j / k;
            /* cut the corner: start and end each segment a little inside */
            float g = 0.15f + 0.7f * f;
            pts[2 * n] = vx[i] + dx * g; pts[2 * n + 1] = vy[i] + dy * g;
            n++;
        }
    }
    pts[2 * n] = vx[m - 1]; pts[2 * n + 1] = vy[m - 1];
    return n + 1;
}

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "bench WORDS LM TEXT [LINES]\n"); return 2; }
    int maxl = argc > 4 ? atoi(argv[4]) : 300;
    double t0 = now();
    kb_engine *e = kb_open(argv[1], argv[2], NULL);
    if (!e) return 1;
    printf("open %.1f ms\n", now() - t0);
    const char *row[3] = {"qwertyuiop", "asdfghjkl", "zxcvbnm"};
    char chars[32]; float xy[64]; int nk = 0;
    for (int r = 0; r < 3; r++)
        for (int i = 0; row[r][i]; i++) {
            chars[nk] = row[r][i];
            xy[2 * nk] = kx[(int)row[r][i]] = KW / 2 + KW * i + KW / 2 * r;
            xy[2 * nk + 1] = ky[(int)row[r][i]] = KH / 2 + KH * r;
            nk++;
        }
    kb_set_layout(e, chars, xy, nk, KW, KH);
    FILE *f = fopen(argv[3], "r");
    if (!f) return 1;
    static double ts[400000], tg[20000], tp[400000];
    int ns = 0, ng = 0, np = 0, gok = 0;
    kb_result out[12];
    char line[4096];
    srand(1);
    for (int l = 0; l < maxl && fgets(line, sizeof line, f); l++) {
        char words[128][KB_WORD_MAX];
        int nw = 0;
        for (char *p = line; *p && nw < 128;) {
            if (*p == '.' || *p == '!' || *p == '?') { nw = 0; p++; continue; }   /* a new sentence */
            if (!isalpha((unsigned char)*p)) { p++; continue; }
            int k = 0;
            while ((isalpha((unsigned char)*p) || *p == '\'') && k < KB_WORD_MAX - 1) words[nw][k++] = *p++;
            words[nw][k] = 0;
            char prev[200] = "";
            int a = nw - 3 < 0 ? 0 : nw - 3;
            if (nw > 0 && nw < 3) strcat(prev, "<s>");
            for (int i = a; i < nw; i++) { if (*prev) strcat(prev, " "); strcat(prev, words[i]); }
            char typed[KB_WORD_MAX];
            snprintf(typed, sizeof typed, "%s", words[nw]);
            size_t tl = strlen(typed);
            if (tl > 3 && rand() % 5 == 0) {
                size_t j = (size_t)rand() % tl;
                if (rand() % 2) memmove(typed + j, typed + j + 1, tl - j); else typed[j] = 'q';
            }
            tl = strlen(typed);
            for (size_t k2 = 0; k2 <= tl && ns < 400000; k2++) {
                char t[KB_WORD_MAX];
                memcpy(t, typed, k2); t[k2] = 0;
                double s = now();
                kb_suggest(e, prev, t, NULL, out, 6);
                ts[ns++] = now() - s;
            }
            if (ng < 20000 && strlen(words[nw]) > 1 && kb_known(e, words[nw])) {
                float pts[2 * 2048];
                int n = path(words[nw], pts, 2048);
                if (n >= 2) {
                    double s = now();
                    int r = kb_glide(e, prev, pts, n, out, 4);
                    tg[ng++] = now() - s;
                    char low[KB_WORD_MAX];
                    for (int i = 0; words[nw][i] || (low[i] = 0); i++) low[i] = (char)tolower((unsigned char)words[nw][i]);
                    if (r) {
                        char o[KB_WORD_MAX];
                        for (int i = 0; out[0].word[i] || (o[i] = 0); i++) o[i] = (char)tolower((unsigned char)out[0].word[i]);
                        gok += strcmp(o, low) == 0;
                    }
                    for (int k3 = 6; k3 < n && np < 400000; k3 += 6) {
                        s = now();
                        kb_glide(e, prev, pts, k3, out, 1);
                        tp[np++] = now() - s;
                    }
                }
            }
            nw++;
        }
    }
    fclose(f);
    report("suggest", ts, ns);
    report("glide", tg, ng);
    report("partial", tp, np);
    printf("glide top-1 %.3f\n", ng ? (double)gok / ng : 0);
    kb_close(e);
    return 0;
}
