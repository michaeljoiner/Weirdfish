/* Memory-safety smoke test: random input through every entry point, built with ASan/UBSan.
 * make fuzz && ./fuzz ../data/en.words ../data/en.lm */
#include "kbengine.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc < 3) return 2;
    kb_engine *e = kb_open(argv[1], argv[2], NULL);
    if (!e) return 1;
    const char *row[3] = {"qwertyuiop", "asdfghjkl", "zxcvbnm"};
    char chars[32]; float xy[64]; int n = 0;
    for (int r = 0; r < 3; r++)
        for (int i = 0; row[r][i]; i++) { chars[n] = row[r][i]; xy[2*n] = 22.5f + 45*i + 22.5f*r; xy[2*n+1] = 77 + 58*r; n++; }
    kb_set_layout(e, chars, xy, n, 45, 58);
    kb_result out[12];
    srand(1);
    char buf[80], prev[80] = "";
    for (int it = 0; it < 20000; it++) {
        int len = rand() % 40;
        for (int i = 0; i < len; i++) buf[i] = (char)(rand() % 3 ? 'a' + rand() % 26 : 1 + rand() % 255);
        buf[len] = 0;
        float touch[80];
        for (int i = 0; i < 80; i++) touch[i] = (float)(rand() % 600) - 50;
        int k = kb_suggest(e, prev, buf, rand() % 2 ? touch : NULL, out, 1 + rand() % 12);
        if (k && rand() % 4 == 0) kb_learn(e, prev, out[0].word, rand() % 2);
        if (rand() % 50 == 0) kb_learn(e, prev, buf, 1);
        if (rand() % 200 == 0) kb_forget(e, buf);
        int np = 2 + rand() % 198;
        float pts[400];
        for (int i = 0; i < 2 * np; i++) pts[i] = (float)(rand() % 500);
        kb_glide(e, prev, pts, np, out, 1 + rand() % 12);
        kb_known(e, buf); kb_display(e, buf);
        /* prev: "", one word, two or three words ("a b", "<s> a", "<s> a b", "a b c"), unknown text, or junk */
        switch (rand() % 7) {
        case 5: snprintf(prev, sizeof prev, "\x01"); break;
        case 6: { char a[KB_WORD_MAX], b[KB_WORD_MAX];
                  snprintf(a, sizeof a, "%s", k ? out[0].word : "i"); snprintf(b, sizeof b, "%s", k > 1 ? out[1].word : "am");
                  snprintf(prev, sizeof prev, "%s %s %s", rand() % 2 ? "<s>" : "so", a, b); break; }
        case 0: prev[0] = 0; break;
        case 1: snprintf(prev, sizeof prev, "%s", k ? out[0].word : ""); break;
        case 2: { char last[KB_WORD_MAX]; snprintf(last, sizeof last, "%s", k ? out[0].word : "the");
                  snprintf(prev, sizeof prev, "<s> %s", last); break; }
        case 3: { char a[KB_WORD_MAX], b[KB_WORD_MAX];
                  snprintf(a, sizeof a, "%s", k ? out[0].word : "i"); snprintf(b, sizeof b, "%s", k > 1 ? out[1].word : "am");
                  snprintf(prev, sizeof prev, "%s %s", a, b); break; }
        default: snprintf(prev, sizeof prev, " %.20s  %.20s ", buf, buf); break;
        }
    }
    if (kb_save(e, "/tmp/kbfuzz-user.tsv") != 0) return 1;
    kb_close(e);
    e = kb_open(argv[1], argv[2], "/tmp/kbfuzz-user.tsv");
    if (!e) return 1;
    kb_close(e);
    remove("/tmp/kbfuzz-user.tsv");
    puts("fuzz ok");
    return 0;
}
