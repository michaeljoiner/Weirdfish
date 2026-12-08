"""Emoji for a word and emoji search, from data/emoji-kw.txt (Unicode CLDR annotations,
Unicode License v3; tools/build-emoji-kw.py). Pure Python, loaded on first use (about 2k lines).

  kw = EmojiKw(path)
  kw.for_word("pizza")        -> ["🍕"]          emoji to offer next to a typed word
  kw.search("red heart")      -> ["❤️", ...]     emoji search: every query word is a prefix of a
                                                 word in the emoji's name or keywords"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT = os.path.join(os.path.dirname(HERE), "data", "emoji-kw.txt")

STOP = frozenset("""the and you for are but not all any can had her was one our out has him his how
its may new now old see two way who did get let put say she too use with this that from have they
will your what when then them than been were into just some also very much more most only over
such here there their about would could should which while where each other these those does
made make many like back well even want need know""".split())


# Words where the keyword ranking picks a less common emoji first.
PREFER = {"love": "❤️", "heart": "❤️", "hearts": "❤️", "car": "🚗", "smile": "😊", "smiling": "😊",
          "laugh": "😂", "laughing": "😂", "lol": "😂", "happy": "😊", "cake": "🎂", "sad": "😢",
          "cat": "🐱", "dog": "🐶", "music": "🎵", "kiss": "😘", "cool": "😎", "ok": "👌", "okay": "👌"}


def stems(word):
    """The word and its likely base forms: cats -> cat, dancing -> dance, dance."""
    out = [word]
    if word.endswith("ies") and len(word) > 4:
        out.append(word[:-3] + "y")
    if word.endswith("es") and len(word) > 4:
        out.append(word[:-2])
    if word.endswith("s") and not word.endswith("ss") and len(word) > 3:
        out.append(word[:-1])
    if word.endswith("ing") and len(word) > 5:
        base = word[:-3]
        out += [base, base + "e"]
        if len(base) > 2 and base[-1] == base[-2]:
            out.append(base[:-1])            # running -> run
    if word.endswith("ed") and len(word) > 4:
        out += [word[:-2], word[:-1]]
    return out


class EmojiKw:
    def __init__(self, path=DEFAULT):
        self.path = path
        self._items = None       # [(emoji, name, "keyword|keyword")]
        self._index = None       # word -> [(rank, name length, order, emoji)]
        self._tokens = None      # per item: words of the name and keywords (search, built on use)

    def _load(self):
        if self._items is not None:
            return
        items, index = [], {}
        try:
            with open(self.path, encoding="utf-8") as f:
                lines = f.read().splitlines()
        except OSError:
            lines = []
        for order, line in enumerate(lines):
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            em, name, kws = parts[0], parts[1], parts[2]
            items.append((em, name, kws))
            name_words = name.replace(":", " ").replace("-", " ").split()
            nn = len(name_words)
            best = {}
            if nn == 1:
                best[name_words[0]] = 0                          # the name is the word
            kwl = kws.split("|")
            for k in kwl:
                if k and " " not in k:                           # a keyword is the word
                    best[k] = min(best.get(k, 9), 1 if k in name_words else 2)
            for w in name_words:                                 # a word of the name
                best[w] = min(best.get(w, 9), 3)
            for k in kwl:                                        # a word inside a keyword
                if " " in k:
                    for w in k.split():
                        best[w] = min(best.get(w, 9), 4)
            for w, r in best.items():
                index.setdefault(w, []).append((r, nn, order, em))
        for v in index.values():
            v.sort()
        self._items, self._index = items, index

    def for_word(self, word, n=2):
        """Emoji whose keywords or name hold the whole word (or its base form)."""
        w = (word or "").lower().strip("'")
        if len(w) < 3 or w in STOP or not w.replace("'", "").isalpha():
            return []
        self._load()
        hits = []
        for i, s in enumerate(stems(w)):
            for r, nk, order, em in self._index.get(s, ()):
                hits.append((r + (0.5 if i else 0), nk, order, em))
        hits.sort()
        out = [PREFER[w]] if w in PREFER else []
        for *_x, em in hits:
            if em not in out:
                out.append(em)
                if len(out) >= n:
                    break
        return out

    def search(self, query, n=40):
        """Emoji where every query word is a prefix of a name or keyword word."""
        qs = [q for q in (query or "").lower().split() if q]
        if not qs:
            return []
        self._load()
        if self._tokens is None:
            self._tokens = [tuple(set(name.replace(":", " ").replace("-", " ").split()) |
                                  set(kws.replace("|", " ").split())) for _em, name, kws in self._items]
        hits = []
        for order, (em, name, _kws) in enumerate(self._items):
            tokens = self._tokens[order]
            score = 0
            for q in qs:
                exact = q in tokens
                if not exact and not any(t.startswith(q) for t in tokens):
                    break
                score += 0 if exact else 1
            else:
                in_name = all(any(t.startswith(q) for t in name.split()) for q in qs)
                hits.append((score, 0 if in_name else 1, order, em))
        hits.sort()
        return [h[3] for h in hits[:n]]
