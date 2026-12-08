# phone-osk: the on-screen keyboard

Our own keyboard for the 10T, to replace squeekboard. QWERTY with numbers and symbols, emoji,
word prediction and autocorrect, glide (swipe) typing, long-press accents, a clipboard strip,
haptics and a mic key for the voice lane's dictation. Themed from `theme/themes/*.css`.

Status 2026-10-17: the login default (owner's choice, 11:17). hyprland.lua runs
`switch.sh login`; `switch.sh squeekboard` goes back and is remembered. Added that day: trigram
prediction, emoji suggestions and emoji search, autocorrect revert from the strip, live glide
preview, slide-left word delete on backspace, a toolbar (clipboard, text editing panel,
one-handed, emoji search, settings), number row, key height, pinned clipboard items, colors
from the applied theme (wallpaper theme included), streaming dictation with live preedit text.


2026-10-27: prediction rebuilt around a pruned 4-gram Kneser-Ney model trained on chat and
everyday text (Tatoeba, Topical-Chat, OpenAssistant prompts, some SODA), three words of context,
context-aware autocorrect with a better error model (doubled, dropped and apostrophe errors),
learned use weighted by how consistent it is, and glide ranked with the same context. Next-word
top-1 on held-out chat 0.156 to 0.260, keystroke savings 0.41 to 0.55, typo fixes 0.67 to 0.93;
on the phone's A510 cores suggest p99 went from 4.9 to 1.1 ms and glide p99 from 49 to 10 ms
(Numbers).

2026-11-17: Gboard size and look. Sizes are design px for a 360 x 804 phone, scaled to the compositor's
logical px by `layouts.zoom()` (the shell is at scale 2 now, where the old 1:1 drawing took 24% of the screen);
strip 48, rows 58, keys lighter than the background with accent-tinted function keys, height option XS to XL.
Details and sources: the maintainer's unpublished notes, docs/KEYBOARD.md "Size".

## Why this stack

| option | for | against |
|---|---|---|
| Extend squeekboard (GPL-3, Rust, GTK3) | already works here, layouts in YAML | no prediction path; adding a decoder, a strip and glide means large changes in a Rust GTK3 codebase we cannot build or run on the Mac; Rust builds on the phone are heavy |
| Phosh Stevia (GPL-3, C, GTK4) | has completion (presage, hunspell), haptics, emoji | no glide typing; Phosh styling; the owner had not chosen it (docs/GOOGLE-APPS.md) |
| Maliit / Lomiri keyboard | presage prediction | Qt and Maliit framework stack, heavy, poor fit for Hyprland |
| wvkbd (GPL-3, C) | tiny, Wayland native | no prediction, no glide, its own drawing and theming |
| **Ours: Python + GTK4 layer shell + C engine** | same toolkit as phone-shell.py (already on the phone, gtk4-layer-shell already LD_PRELOADed there); the engine is plain C with no dependencies, compiles in seconds on the phone and on the Mac; every part except the window is testable on the Mac | we own the code |

The parts that must be fast (prediction, autocorrect, glide decoding) are C. The window is
Python: a key press costs a redraw of one cached image plus a few shapes. The Wayland input
method protocols are spoken by a small wire-protocol client in pure Python (`osk/wl.py`), so
there is no pywayland dependency. WebKit was rejected for the UI: a second WebKit process costs
about 100 MB and adds input latency.

## Layout

```
osk/main.py       GTK4 layer-shell window, touch events, sm.puri.OSK0 D-Bus service, clipboard
                  reads, dictation client, haptics, theme reload
osk/keyboard.py   touch controller: taps, rolling two-thumb taps, long press, glide, space-bar
                  cursor, backspace repeat, pages (keys, emoji, clipboard)
osk/typist.py     text logic: composing word, autocorrect and its undo, auto capitals, double
                  space to ". ", spaces around glided words, suggestion strip order
osk/wl.py         Wayland wire client: zwp_input_method_v2, zwp_virtual_keyboard_v1,
                  ext/zwlr data control (clipboard)
osk/render.py     cairo drawing (keys, bubble, accent popup, glide trail, strip, clipboard panel)
osk/emoji.py      emoji page
osk/layouts.py    layers (letters, symbols, symbols2, digits, phone), the terminal row (#260, docs/TERMINAL.md) and geometry
osk/theme.py      colors from the active phone theme
osk/engine.py     ctypes wrapper for engine/libkbengine
osk/dictation.py  mic key client for the voice lane's /api/dictation routes and events
osk/prefs.py      the keyboard's options (prefs.json) and pinned clipboard items (pinned.json)
osk/shortcuts.py  uinput keyboard for the editing panel's combinations (Shift/Ctrl + keys)
osk/emojikw.py    emoji keywords (CLDR) for strip suggestions and emoji search
engine/           kbengine.c/.h (C99), Makefile, fuzz.c (ASan/UBSan smoke test)
data/             en.words (60k words), en.lm (4-gram model, 25 MB), emoji.txt (1870)
tools/            prep-corpora.py, build-lm.py, build-emoji.py (regenerate data/)
tests/            unit tests, predict_eval.py, glide_eval.py, render_png.py, swipegen.py
tools/osk-drive.py  phone test driver: one uinput finger, types, glides (straight or finger-like),
                  slides and taps keys, toolbar and panel cells (root)
tests/phone/osktest.py  GTK4 text view that mirrors its text to $XDG_RUNTIME_DIR/osktest.txt
install.sh        copy to the phone and build there; switch.sh: osk or squeekboard
```

## How it works

**Input method.** On the keyboard's own Wayland connection it binds `wl_seat`,
`zwp_input_method_manager_v2` and `zwp_virtual_keyboard_manager_v1`, the same pair squeekboard
uses on Hyprland (squeekboard works on this phone today, and the Hyprland 0.56 binary on the phone
contains both interface names). Text goes in with `commit_string`, and word
replacement uses `delete_surrounding_text` in the same commit. Return, BackSpace and the arrow
keys go through the virtual keyboard, which also types everything for apps without text-input
support. Its keymap gives each character its own keycode and keysym, with no modifiers (the way
wtype does it), so modifier handling in GTK apps does not matter.

**Show and hide.** The window is a layer-shell surface (`phone-osk` namespace, layer top,
anchored bottom, exclusive zone = its height, keyboard focus none). It maps on the input
method's `activate` and unmaps 120 ms after `deactivate`. It owns `sm.puri.OSK0` at
`/sm/puri/OSK0` with `SetVisible(b)` and the `Visible` property, the interface phone-shell.py
already uses for squeekboard, so the nav bar `kb` mode, the chevron and the hide-on-workspace or
focus change keep working. Hidden, the process sleeps in the GLib loop: no timers, no redraws.

**Prediction and autocorrect** (`engine/kbengine.c`). A 4-gram language model with interpolated
modified Kneser-Ney smoothing (Chen and Goodman 1998), built on the Mac by `tools/build-lm.py` and
pruned by the weighted difference criterion (Seymore and Rosenfeld 1996) to 1.0 M bigrams, 1.6 M
trigrams and 1.2 M 4-grams, with backoff weights recomputed after pruning so every context still
sums to 1. `data/en.lm` holds offsets, not pointers, and the engine maps it read-only
(MAP_SHARED), so it costs no parse time and its pages are clean, shared and reclaimable. The typist
passes the last three words of the sentence (`<s>` first near its start). Words outside the
vocabulary are `<unk>`, so a name before the cursor still gives a context ("Sami is", "Ziri was").
Next-word candidates come from each context's 12 best successors; while a word is typed, the
model's alphabetical ranks give each context's words with that prefix in one binary search.

Learned use mixes in on top of the model: the owner's counts after the last word and after the
last two (weight T / (T + 8 (1 + distinct successors)), at most 0.7, so a context the owner uses
often and the same way soon dominates and a varied one barely moves), the owner's word counts
(at most 8%) and a cache of the last 256 words of the session (3%).

Typing correction is a weighted edit distance walked down a trie of the words: a substitution
costs by how far the touch point was from the other key (a Gaussian touch model, sigma 0.55 key),
so `tge` becomes `the` but `tze` does not. A doubled letter (`helo`, `helllo`), a missing
apostrophe (`dont`) and a dropped last letter (`movi`) are cheap; a dropped letter elsewhere costs
2.2 and a swap 1.8. Autocorrect fires on space or punctuation only when the typed word is unknown
and a close word is likely enough in context, and never in password, PIN, URL, email or
terminal fields, never for a word typed in capitals (`SSD`, `GPT`), and a capitalised word
mid-sentence (a name) only becomes another capitalised word. A known word typed without its
apostrophe becomes the contraction when the context makes that at least 20 times likelier (`its
raining`, `I cant`, `Ill call`, `lets go`); possessives are never forced (`worlds` stays) and
`well`, `were`, `hell`, `shell`, `wed`, `shed`, `hed` are left alone. A possessive of a known
word (`Iowa's`) counts as known. Backspace right after an autocorrect puts the typed word back
and stops correcting it. `i`, `im`, `monday` get their dictionary case.

**Glide.** Template matching after SHARK2 (Kristensson and Zhai, "SHARK2: A Large Vocabulary
Shorthand Writing System for Pen-based Computers", UIST 2004): candidate words come from an
index by first and last letter, using the keys near the start and end of the path, then a
path-length filter. Each candidate gets an alignment cost (a small DP that matches its letters
in order to points on the path) and a location cost (mean distance between the path and the
word's ideal path through the key centers, both resampled to 48 points), plus the language
model given the words before (the same 4-gram context as typing). Weights were tuned on synthetic
paths (`tests/glide_eval.py`); a candidate whose shape score alone cannot reach the list is skipped
before the model is asked. No code from FlorisBoard,
HeliBoard or AOSP LatinIME was used; the design follows the published paper.

**User dictionary.** `~/.local/share/phone/keyboard/user.tsv`, written on hide (atomic rename).
Words and word pairs the owner typed, with counts. A new word counts as known after two uses,
or at once when the owner undid an autocorrect for it or picked it from the strip. Long press a
suggestion to forget it. Nothing is learned in password, PIN, sensitive or terminal fields.
The file never leaves the phone. `~/.local/share/phone` is excluded from snapshots.

**Voice typing.** The mic key calls `POST /api/dictation/start {"client":"keyboard"}`, reads
`/api/events` while dictating (partials in the strip; a final event commits the text, since the
service ends by itself after 1.1 s of silence), and a second tap sends
`POST /api/dictation/stop {}`, whose `text` is committed if no final event came first. Hiding
the keyboard sends `{"cancel":true}`. No Origin header is sent, which server.mjs accepts.

**Clipboard.** The data-control protocol tells the keyboard when the selection changes; it
reads the text only when the keyboard is visible, skips offers marked
`x-kde-passwordManagerHint`, keeps the last 10 items in memory only, and shows a paste chip for
text copied in the last 2 minutes.

## Numbers

### 2026-11-07 (passcode lane): corrections and real-word slips

The owner: "the keyboard predictive text isn't good enough". Measured first on the held-out test splits below, then
two engine changes, each chosen on the valid splits (the model, en.words and en.lm, is unchanged):
- the cost of a letter that was not typed, `C_INS`, 2.2 -> 1.6 (dropped-letter typos were the weakest kind);
- real-word slips (`form` for `from`): a known word becomes a word one cheap slip away when the context makes that
  7 nats likelier (`RW_R`, `RW_COST` 1.8, so a swap competes: `fro` becomes `for`, not `from`); a swap costs 1.6 (`C_TRANS`,
  was 1.8), or the cheaper dropped letter made some swaps read as a drop plus an extra letter; never for a word the owner has used or kept (backspace after an
  autocorrect makes it kept), never in capitals, 3+ letters only.
The keyboard's dictation (mic key) and translate calls had sent no API token since the server began requiring one
(2026-11-03, 401): osk/phonetoken.py now adds X-Phone-Token to both, read from the per-boot file at each call.
Tried and left out: twice the n-grams (no gain), faster learning (lower top-1 on these streams; the weights stay).
More training text was not added: Taskmaster would have helped everyday requests but is Google's data (left out by
the clean-room rule above). `tests/predict_eval.py` now also scores real-word typos (`realword`).

| test split, before -> after | Tatoeba | Topical-Chat | OpenAssistant |
|---|---|---|---|
| one typo per word, non-word, fixed | 0.917 -> 0.932 | 0.929 -> 0.944 | 0.867 -> 0.883 |
| dropped letter fixed / made wrong | 0.788 / 0.063 -> 0.876 / 0.057 | 0.817 / 0.054 -> 0.906 / 0.045 | 0.742 / 0.071 -> 0.820 / 0.067 |
| real-word slips fixed (to another word) | 0 -> 0.417 (0.009) | 0 -> 0.393 (0.009) | 0 -> 0.329 (0.009) |
| swapped letters fixed / made wrong | 0.928 / 0.012 -> 0.932 / 0.015 | 0.946 / 0.015 -> 0.947 / 0.018 | 0.861 / 0.018 -> 0.870 / 0.024 |
| correctly typed words changed | 0.03% -> 0.04% | 0.52% -> 0.56% | 0.25% -> 0.29% |
| next word top-1 / top-3 | unchanged 0.238 / 0.391 | unchanged 0.260 / 0.388 | unchanged 0.198 / 0.320 |
| keystroke savings | 0.548 -> 0.547 | 0.545 -> 0.543 | 0.495 -> 0.492 |

Suggest per key on the phone (A510, `taskset -c 0`, 300 lines of held-out Topical-Chat, engine/bench.c): median
0.11 -> 0.29 ms, p99 1.16 -> 2.49 ms, worst 1.9 -> 3.5 ms (the budget is 15). Glide unchanged (p99 3.7 ms, top-1
0.874). Next-word prediction did not move: the 4-gram model is at its ceiling on general text.

### 4-gram model, 2026-10-27

Held-out text, never seen in training (`tools/prep-corpora.py` splits): Tatoeba sentences whose id
is 7 mod 400 (the split used since 2026-10-17), Topical-Chat test conversations (human chat between
crowd workers) and OpenAssistant test prompts (requests people typed). 5000 sentences each (2376
for OpenAssistant). Before: the trigram engine of 2026-10-17 with its data rebuilt without the
held-out text, two words of context. After: this engine and the shipped `data/`, three words of
context. `tests/predict_eval.py`, Mac M4.

| | Tatoeba before | after | Topical-Chat before | after | OpenAssistant before | after |
|---|---|---|---|---|---|---|
| next word after a space, top-1 / top-3 | 0.213 / 0.341 | 0.239 / 0.391 | 0.156 / 0.255 | 0.260 / 0.388 | 0.133 / 0.225 | 0.198 / 0.320 |
| ... learning as it goes (`--adapt`) | 0.198 / 0.345 | 0.240 / 0.394 | 0.230 / 0.353 | 0.293 / 0.431 | 0.176 / 0.294 | 0.225 / 0.359 |
| keystroke savings, 3-slot strip | 0.467 | 0.549 | 0.413 | 0.545 | 0.382 | 0.495 |
| one typo per word, fixed on space (non-word typos) | 0.686 | 0.920 | 0.667 | 0.929 | 0.537 | 0.867 |
| ... changed to a wrong word | 0.045 | 0.022 | 0.051 | 0.024 | 0.049 | 0.030 |
| ... neighbour key | 0.917 | 0.951 | 0.910 | 0.957 | 0.822 | 0.909 |
| ... swapped letters | 0.871 | 0.935 | 0.852 | 0.946 | 0.697 | 0.861 |
| ... doubled letter | 0.513 | 0.948 | 0.484 | 0.955 | 0.330 | 0.916 |
| ... dropped letter | 0.332 | 0.798 | 0.306 | 0.817 | 0.236 | 0.742 |
| contraction without its apostrophe, non-word (`dont`) | 0.976 | 0.983 | 0.948 | 0.959 | 0.938 | 0.896 |
| ... a real word (`its`, `cant`, `ill`) | 0 | 0.615 | 0 | 0.383 | 0 | 0.373 |
| correctly typed words changed by autocorrect | 0.04% | 0.02% | 0.41% | 0.52% | 0.28% | 0.25% |
| glide in context, finger-like traces, top-1 / top-3 | 0.931 / 0.989 | 0.965 / 0.992 | 0.922 / 0.985 | 0.956 / 0.992 | 0.918 / 0.984 | 0.947 / 0.989 |
| words outside the dictionary | 1.6% | 1.1% | 1.6% | 1.2% | 2.7% | 2.2% |

How to read it:
- Topical-Chat's test conversations cover the same eight topics as its training conversations,
  so its "after" column is somewhat in-domain. Tatoeba and OpenAssistant are the fairer guides.
- `--adapt` learns each word after scoring it, as the keyboard does while the owner types.
  The old engine's learning lowered Tatoeba (a stream of unrelated sentences) from 0.213 to 0.198;
  the new weighting needs more evidence before a learned successor wins and never hurts there.
  The typo rows under `--adapt` are not comparable (the words were just learned) and are left out.
- Most "correctly typed words changed" on Topical-Chat and OpenAssistant are the text's own
  misspellings being fixed: of 704 changes in 142 000 valid-split words the most common were
  `dont` 80, `thats` 52, `didnt` 46, `Im` 43, `Thats` 39, then `resturant`, `occured`,
  `definetely`. The wrong ones were mostly names and acronyms (`Brees`, `Vikes`, `GPT`, `SSD`),
  which the capitals rules now leave alone.
- The fix rates assume one typo per word with touch points spread like a thumb (sigma 0.12 key);
  real typing has more than one error in some words.
- Glide words in context: each word of 1500 held-out sentences glided with swipegen.swipe_human
  (aim error 0.25 key, corners cut, overshoot, 120 Hz samples). The 3000 most common words glided
  alone at a sentence start fell from 0.887 to 0.843 top-1 (the sentence-start model is sharper);
  that case is rarer than gliding mid-sentence. Glide weights are unchanged (G_LM 0.55 gained 0.2
  points in context but lost more alone).

Comparison with published figures (not like for like): Hard et al., "Federated Learning for
Mobile Keyboard Prediction" (arXiv 1811.03604, 2018), report Gboard US English next-word recall
on logged typing (60% chat apps) of 13.0% top-1 and 22.1% top-3 for the production n-gram model
and 16.5% / 27.1% for their LSTM. Our 0.20 to 0.26 top-1 and 0.32 to 0.39 top-3 are on cleaner,
edited text (no URLs, numbers, emoji, other languages or half-finished messages), so they are not
evidence that this keyboard beats Gboard; real typing would score lower for both. Apple has
published no comparable numbers that we know of.

Phone (A510 = cpu0, `taskset -c 0`, niced; `engine/bench.c` replays 300 lines of Topical-Chat test
text: every prefix of every word, a typo in one word of five, a glide per word and its growing
partial paths; `tests/phone/bench.py` does the same through Python with swipegen's finger-like traces):

| | old (trigram engine) | new |
|---|---|---|
| suggest per key, engine only (bench.c), median / p99 / max | 0.10 / 4.72 / 6.79 ms (100 lines) | 0.09 / 1.06 / 1.85 ms |
| suggest per key through Python (bench.py), p99 / max | 4.86 / 8.27 ms | 1.11 / 1.67 ms |
| glide, finger-like traces in context (bench.py), avg / p99 / max | 6.6 / 48.9 / 95 ms (first run 214) | 1.07 / 9.8 / 15.6 ms; engine call alone 0.81 / 9.6 / 15.4 ms |
| glide, straighter traces (bench.c), avg / p99 / max | 4.19 / 31.8 / 48.2 ms (100 lines) | 0.44 / 3.6 / 10.6 ms |
| live preview on growing partial paths (bench.py), avg / p99 / max | 3.25 / 31.4 / 96.6 ms | 0.57 / 4.55 / 18.4 ms |
| glide top-1 on bench.py's traces | 0.912 | 0.955 |
| engine load: mapped image / first start after a data change | 4 / 568 ms | 3 / 114 to 144 ms |

On the X2 core (cpu7) the new engine's p99 is 0.17 ms for suggest and 0.46 ms for glide. The budgets
were 3 ms for suggest (met with room) and 10 ms for glide (met at p99; single worst glides of 15 to
18 ms remain on long words starting near s, a and d, whose first-and-last-letter lists are the
largest). The keyboard's log after the install: "engine: 60004 words in 2 ms" to "6 ms".

Memory: the model is 25 MB on disk (data/ 26 MB, was 7.4 MB); the image of the word list and trie
went from 18.3 MB to 8.7 MB because the bigram and trigram lists left it. In the bench process on the phone,
RSS after the 300-line replay is 33.6 MB with the old engine and 50.5 MB with the new one
(+16.9 MB, budget 30 MB). Nearly all of the difference is en.lm pages: file-backed and clean, so the
kernel can drop them under memory pressure and read them back; anonymous memory is 10.2 MB against
9.0 MB. The keyboard process itself measured 78.8 MB (31 MB anonymous) right after the restart,
against 79.9 MB for the old one after an hour of use.

Where the speed came from (Mac, `engine/bench.c`, suggest p99 / glide p99): the 4-gram engine as
first built 0.222 / 1.26 ms. A touch cost table per request, completions only where they can win
and the edit search capped at 4.8 for long words (autocorrect never accepts more than 4.6): 0.136.
The first letter must be the typed key, a key near the touch, or the typed second letter (or the
word must continue with the typed first, for a dropped first letter): 0.092, with every accuracy
figure unchanged. Glide: words whose letters the path does not pass near, in order, are dropped
with a 48-bit mask per key before the alignment DP; each word's path length and letters are kept
inline in the glide index so that test reads one array; the DP reads a per-request table of key
to path distances, gives up below the candidate list's floor, and skips words whose letters'
closest approaches alone already cost too much: 0.21 ms p99. Fewer resample points (32) or a
smaller start and end radius were faster but lost accuracy on sloppy traces, so they were not
taken.

### Trigram model and earlier (Mac M4, `tests/`)

- Suggest: 0.01 to 0.4 ms per key, worst seen 0.4 ms (`becuase`). Budget on the A510: 10 ms;
  expect roughly 10x slower there (UNVERIFIED until measured on the phone).
- Glide, synthetic paths, aim error sigma 0.25 key, 3000 most common words: top-1 0.889,
  top-3 0.981, 0.5 ms average, 3 to 4 ms worst. Top 1000 words: top-1 0.920, top-3 0.992.
- Load: 170 ms for the word and bigram files on 2026-10-16; with trigrams 60 ms on the Mac
  (2026-10-17; the phone figure is in the log line "engine: N words in N ms"), done in a
  background thread at start.
- 38 unit tests pass (engine, typing logic, touch controller, Wayland wire client against a
  fake compositor, dictation against a fake server); the engine survives 20 000 random rounds under ASan and UBSan.

Trigram model, 2026-10-17 (`tests/predict_eval.py`, data built with `--holdout`, 5000 held-out
Tatoeba sentences, 35 490 words; before = bigram engine with a one-word prev, after = trigram
engine with the last two words):

| | before | after |
|---|---|---|
| next word after a space, top-1 / top-3 (3 strip slots) | 0.161 / 0.274 | 0.212 / 0.341 |
| keystroke savings, 3-slot strip | 0.438 | 0.466 |
| one typo per word, fixed on space (non-word typos) | 0.668 | 0.687 |
| ... changed to a wrong word | 0.048 | 0.046 |
| correct words changed by autocorrect | 0.04% (15 of 540 unknown words) | 0.05% (17 of 540) |
| kb_suggest through ctypes, median / p99 / worst | 0.008 / 0.24 / 0.73 ms | 0.009 / 0.24 / 0.81 ms |
| load (words, bigrams, trigrams) | 41 ms | 60 ms |
| process peak RSS after loading the engine | 33 MB | 43 MB |

Fix rate by typo kind (after): neighbour key 0.91, swapped letters 0.87, doubled letter 0.51,
dropped letter 0.33. Glide (`tests/glide_eval.py 3000 0.25`): synthetic top-1 0.893, top-3 0.982;
finger-like traces (`--human`: corner cutting, overshoot, start and end off by up to 0.4 key,
120 Hz samples) top-1 0.879, top-3 0.977. On growing partial paths (`--partial`, the live
preview) kb_glide takes 0.13 ms on average, 1.3 ms p99, 3.7 ms worst. Quick sweeps of the glide
end radius and weights moved nothing beyond noise, so the glide weights are unchanged.

## Data and licences

| file | source | licence |
|---|---|---|
| data/en.words | 60 000 words. Word list filter and casing: SCOWL 2020.12.07 (wordlist.aspell.net), sizes up to 70, plus 211 words the corpora below use often that SCOWL lacks (haha, xbox, pokemon, reddit; never contractions typed without their apostrophe); counts: FrequencyWords 2018 English (OpenSubtitles, github.com/hermitdave/FrequencyWords) blended half and half with the training corpora | FrequencyWords content CC BY-SA 4.0, SCOWL's permissive notice (copyright Kevin Atkinson and others, "permission to use, copy, modify, distribute and sell"), plus the corpus licences below. The derived file is CC BY-SA 4.0. |
| data/en.lm | 4-gram model (`tools/prep-corpora.py`, `tools/build-lm.py`, 2026-10-27) from the train splits of: Tatoeba English sentences (downloads.tatoeba.org, half of them, 8.9 M words); Topical-Chat (github.com/alexa/Topical-Chat, human chat between pairs of crowd workers, train split, 3.7 M words); OpenAssistant oasst2 (huggingface.co/datasets/OpenAssistant/oasst2, the English prompts people typed, 0.5 M words); SODA (huggingface.co/datasets/allenai/soda, dialogues generated by a language model, 6% of the first 1.2 M dialogues, 8.8 M words) | Tatoeba CC BY 2.0 FR; Topical-Chat CDLA-Sharing-1.0 (n-gram statistics are "Results" under that agreement, free to share); oasst2 Apache-2.0; SODA CC BY 4.0. Attribution: Tatoeba contributors; Amazon (Gopalakrishnan et al., "Topical-Chat", 2019); LAION and the OpenAssistant contributors; Kim et al., "SODA", Allen Institute for AI, 2022. |
| data/emoji.txt | Unicode emoji-test.txt 18.0, filtered to Emoji 15.0 and earlier | Unicode License v3 |
| data/emoji-kw.txt | Unicode CLDR release-48-2 `common/annotations/en.xml` and `common/annotationsDerived/en.xml` (github.com/unicode-org/cldr), names and keywords for the emoji in emoji.txt: `tools/build-emoji-kw.py en.xml en-derived.xml data/emoji.txt data/emoji-kw.txt` | Unicode License v3 |
| protocols | input-method-unstable-v2, virtual-keyboard-unstable-v1 (Purism, MIT), wlr/ext data control (MIT) | MIT; only message layouts are used, no files copied |
| code | written for this project | the owner's; no GPL code copied |

No Google data, models, APKs or code are used (a clean-room rule). Google
Books Ngrams, Norvig's word counts and Google's dialogue sets (Taskmaster, Schema-Guided Dialogue)
were left out on purpose. Left out for their licences: DailyDialog, EmpatheticDialogues and CANDOR
(non-commercial), Cornell Movie-Dialogs and OPUS OpenSubtitles (no clear licence for the text).
SODA is generated text, so it is kept to a quarter of the training words and never used to score:
more of it lowered every human-written test set (Topical-Chat valid next-word top-1 0.262 with 6%
of SODA, 0.257 with 12%, 0.240 with 50%).

Rebuild the data (downloads about 800 MB into a scratch directory; keep the scripts outside it;
build-lm.py needs numpy, prep-corpora.py needs pyarrow for SODA; about two minutes on the Mac):

```
cd SRC
curl -LO https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/en/en_full.txt
curl -LO https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2 && bunzip2 eng_sentences.tsv.bz2
curl -L https://downloads.sourceforge.net/project/wordlist/SCOWL/2020.12.07/scowl-2020.12.07.tar.gz | tar xz
mkdir topical && for f in train valid_freq valid_rare test_freq test_rare; do
  curl -Lo topical/$f.json https://raw.githubusercontent.com/alexa/Topical-Chat/master/conversations/$f.json; done
mkdir oasst && curl -Lo oasst/prompts.jsonl.gz https://huggingface.co/datasets/OpenAssistant/oasst2/resolve/main/2023-11-05_oasst2_prompts.messages.jsonl.gz
mkdir soda && curl -Lo soda/train.parquet https://huggingface.co/datasets/allenai/soda/resolve/main/train.parquet
python3 -I tools/prep-corpora.py SRC CORP --soda 1200000      # train, valid and test text per corpus
python3 -I tools/build-lm.py SRC CORP data                    # en.words and en.lm (defaults = shipped)
curl -LO https://unicode.org/Public/emoji/latest/emoji-test.txt && python3 tools/build-emoji.py emoji-test.txt data/emoji.txt
# emoji keywords: CLDR release-48-2 common/annotations/en.xml and common/annotationsDerived/en.xml
# (github.com/unicode-org/cldr), then tools/build-emoji-kw.py (see its header for arguments)
```

The shipped model is the one the numbers above were measured with: it was built from the train
splits only, so the valid and test text never reached it.

## Build and test on the Mac

```
make -C engine                     # libkbengine.dylib
python3 -m venv /tmp/v && /tmp/v/bin/pip install pycairo
/tmp/v/bin/python -m unittest discover -s tests -p 'test_*.py'
python3 tests/predict_eval.py data --test CORP/topical.test.txt     # also tatoeba, oasst; --adapt
python3 tests/glide_eval.py --context CORP/topical.test.txt --human
python3 tests/glide_eval.py 3000 0.25
/tmp/v/bin/python tests/render_png.py /tmp/osk graphite 450   # PNGs of each state
make -C engine fuzz && engine/fuzz data/en.words data/en.lm
make -C engine bench && engine/bench data/en.words data/en.lm CORP/topical.test.txt 300
# on the phone (A510): copy engine/bench.c, kbengine.c/.h and a text file to /tmp, cc -O2 there,
# then taskset -c 0 ./bench ...; tests/phone/bench.py is the same through Python
```

## Install and test on the phone

Needs (checked read-only on the phone 2026-10-16): python-gobject 3.58.1, gtk4-layer-shell
1.3.0, gcc at /usr/bin/cc, noto-fonts-emoji 2.051. The Hyprland binary carries the names
zwp_input_method_manager_v2, zwp_virtual_keyboard_manager_v1, ext_data_control_manager_v1 and
zwlr_data_control_manager_v1 (`strings $(command -v Hyprland)`).

```
port/tools/phone-lock run keyboard --max 15 -- port/keyboard/install.sh
# on the phone, as the phone user, under the lock:
/usr/local/lib/phone-osk/switch.sh osk           # stops squeekboard, starts phone-osk
journalctl --user -u phone-osk -f                # "engine: 60000 words in N ms", "shown in N ms"
/usr/local/lib/phone-osk/switch.sh squeekboard   # back
```

Default at login (done 2026-10-17): `hypr/hyprland.lua` runs
`sh -c '[ -x /usr/local/lib/phone-osk/switch.sh ] && exec /usr/local/lib/phone-osk/switch.sh login; exec squeekboard'`,
`bin/keyboard-theme` restarts squeekboard only while it runs, and phone-shell.py's
`check_osk_stacking` matches the `phone-osk` namespace.

## Left to do

- Touch feel with a real finger: all phone tests used injected touches (tools/osk-drive.py,
  including the finger-like `glideh`); two-thumb rolling taps by hand.
- Dictation: once in a GTK view a stray "l" appeared before a second dictated sentence (not
  seen again with PHONE_OSK_TRACE=1). First words arrive about 1.6 s after the mic tap, mostly
  the streaming recognizer starting per session (voice lane: keep it warm).
- RSS 128 MB while hidden (76 MB anonymous, trigrams about 10 MB of it). Unloading the GSK
  renderer while hidden or a smaller toolkit would be the next step if memory gets tight.
- The Settings app has no keyboard page; the options live on the keyboard's own panel.
- Other languages and layouts, GIF and sticker search, a swipe-down-to-hide gesture: not started.
- Prediction follow-ups (2026-10-27, tracker): the osk-drive round with the 4-gram engine (the
  phone sat on its lock screen during the test window); glide's worst cases (15 to 18 ms on an
  A510) and its no-context accuracy; a tiny on-device reranker; ranking by field type; splitting
  run-together words; learned counts that fade with age; checking the learned-use weights
  against the owner's own phrases on the phone.
