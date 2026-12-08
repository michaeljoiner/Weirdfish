/* kbengine: word prediction, autocorrect and glide (swipe) decoding for the phone keyboard.
 * Plain C99, no dependencies. Loaded from Python with ctypes (osk/engine.py).
 * Strings are UTF-8. Coordinates are in surface pixels; the engine divides by the key width. */
#ifndef KBENGINE_H
#define KBENGINE_H

#define KB_WORD_MAX 48

/* result flags */
#define KB_EXACT       1   /* the typed word itself, a known word */
#define KB_COMPLETION  2   /* longer than what was typed */
#define KB_CORRECTION  4   /* differs from what was typed */
#define KB_AUTOCORRECT 8   /* set on result 0 when the engine would replace the typed word on space */
#define KB_UNKNOWN    16   /* the typed word itself, not in the dictionary */
#define KB_PREDICTION 32   /* next-word prediction (nothing typed yet) */

typedef struct {
    char word[KB_WORD_MAX];   /* dictionary display form (I, Monday, don't); the caller applies typed case */
    float score;              /* higher is better (log probability minus costs) */
    int flags;
} kb_result;

typedef struct kb_engine kb_engine;

/* words: "word<TAB>count" lines (data/en.words); lm: the language model built for exactly that word
 * list (data/en.lm, tools/build-lm.py; NULL, missing or not matching: unigram only); user: the learned
 * dictionary (may be NULL or missing). Returns NULL on failure. */
kb_engine *kb_open(const char *words, const char *lm, const char *user);
void kb_close(kb_engine *e);
int kb_word_count(const kb_engine *e);

/* Key geometry for the letter keys: chars is n bytes ('a'..'z', '\''), xy holds n (x, y)
 * centers, key_w and key_h the size of one letter key. Needed for glide and touch correction. */
void kb_set_layout(kb_engine *e, const char *chars, const float *xy, int n, float key_w, float key_h);

/* Suggestions for the word being typed. prev: up to the last three words of the sentence ("going to
 * be"), "<s>" first when they start it ("<s> I am"); "" or NULL at the start of a sentence; "\x01" when
 * the text before is unknown. typed: the letters so far ("" for next-word prediction). touch: 2 floats
 * per byte of typed (where each letter was touched), or NULL. Returns the number of results. */
int kb_suggest(kb_engine *e, const char *prev, const char *typed, const float *touch,
               kb_result *out, int max);

/* Glide typing: pts holds n (x, y) samples of the finger path. Returns the number of results. */
int kb_glide(kb_engine *e, const char *prev, const float *pts, int n, kb_result *out, int max);

/* 1 if the word is in the dictionary or learned (count >= 2 or added), else 0. */
int kb_known(kb_engine *e, const char *word);
/* The dictionary's display form of a word, or NULL. */
const char *kb_display(kb_engine *e, const char *word);

/* Learning: the owner committed `word` after `prev` (prev may be ""). strong=1 when the owner
 * made it on purpose (undid an autocorrect, picked it), which makes a new word known at once. */
void kb_learn(kb_engine *e, const char *prev, const char *word, int strong);
/* Remove a learned word (the long-press "forget" on a suggestion). */
void kb_forget(kb_engine *e, const char *word);
/* Write the learned dictionary (atomic rename). 0 on success. */
int kb_save(kb_engine *e, const char *path);

#endif
