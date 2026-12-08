"""ctypes wrapper for engine/libkbengine (prediction, autocorrect, glide)."""
import ctypes
import os
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

EXACT, COMPLETION, CORRECTION, AUTOCORRECT, UNKNOWN, PREDICTION = 1, 2, 4, 8, 16, 32
WORD_MAX = 48


class Result(ctypes.Structure):
    _fields_ = [("word", ctypes.c_char * WORD_MAX), ("score", ctypes.c_float), ("flags", ctypes.c_int)]


def _find_lib():
    names = ["libkbengine.dylib"] if sys.platform == "darwin" else ["libkbengine.so"]
    env = os.environ.get("KBENGINE_LIB")
    cands = ([env] if env else []) + [os.path.join(ROOT, "engine", n) for n in names]
    for c in cands:
        if c and os.path.exists(c):
            return c
    return None


def _locked(fn):
    """The engine is not thread-safe: a save runs on a thread after each hide (main.py) while the main thread can
    learn a word, which may grow the arrays kb_save is walking. One lock around every native call (#151)."""
    def wrap(self, *a, **k):
        with self.lock:
            return fn(self, *a, **k)
    wrap.__name__ = fn.__name__
    wrap.__doc__ = fn.__doc__
    return wrap


class Engine:
    # prev may hold the last three words of the sentence ("going to be", "<s> I am" near its start)
    two_word_prev = True
    prev_words = 3

    def __init__(self, words=None, bigrams=None, user=None, lib=None, image=None, lm=None):
        self.lock = threading.RLock()
        # image: a cache file for the parsed base data (kbengine.c "Base data image"); the engine maps it
        # instead of parsing the text files and writes it when it is missing or stale. None: parse every time.
        if image:
            os.makedirs(os.path.dirname(image), exist_ok=True)
            os.environ["KBENGINE_IMAGE"] = image
        path = lib or _find_lib()
        if not path:
            raise OSError("libkbengine not built (make -C engine)")
        L = self.L = ctypes.CDLL(path)
        L.kb_open.restype = ctypes.c_void_p
        L.kb_open.argtypes = [ctypes.c_char_p] * 3
        L.kb_close.argtypes = [ctypes.c_void_p]
        L.kb_word_count.argtypes = [ctypes.c_void_p]
        L.kb_set_layout.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_float),
                                    ctypes.c_int, ctypes.c_float, ctypes.c_float]
        L.kb_suggest.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p,
                                 ctypes.POINTER(ctypes.c_float), ctypes.POINTER(Result), ctypes.c_int]
        L.kb_glide.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_float),
                               ctypes.c_int, ctypes.POINTER(Result), ctypes.c_int]
        L.kb_known.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        L.kb_display.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        L.kb_display.restype = ctypes.c_char_p
        L.kb_learn.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
        L.kb_forget.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        L.kb_save.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        data = os.path.join(ROOT, "data")
        words = words or os.path.join(data, "en.words")
        # the language model (data/en.lm); `bigrams` is its old name
        bigrams = lm or bigrams or os.path.join(data, "en.lm")
        self.user_path = user
        self.h = L.kb_open(words.encode(), bigrams.encode() if bigrams else None,
                           user.encode() if user else None)
        if not self.h:
            raise OSError(f"kb_open failed for {words}")
        self.out = (Result * 12)()

    @_locked
    def close(self):
        if self.h:
            self.L.kb_close(self.h)
            self.h = None

    @_locked
    def __len__(self):
        return self.L.kb_word_count(self.h)

    @_locked
    def set_layout(self, keys, key_w, key_h):
        """keys: {char: (cx, cy)} for the letter keys."""
        chars = "".join(keys)
        xy = (ctypes.c_float * (2 * len(keys)))(*[v for c in chars for v in keys[c]])
        self.L.kb_set_layout(self.h, chars.encode(), xy, len(keys), key_w, key_h)

    def _results(self, n):
        return [(self.out[i].word.decode("utf-8", "replace"), self.out[i].score, self.out[i].flags)
                for i in range(n)]

    @_locked
    def suggest(self, prev, typed, touches=None, n=6):
        """touches: list of (x, y) or None per character of typed (UTF-8 bytes are matched,
        so non-ASCII characters get no touch point)."""
        tb = typed.encode()
        arr = None
        if touches and len(touches) == len(typed) and len(tb) == len(typed):
            nan = float("nan")
            flat = []
            for t in touches:
                flat += list(t) if t else [nan, nan]
            arr = (ctypes.c_float * len(flat))(*flat)
        k = self.L.kb_suggest(self.h, (prev or "").encode(), tb, arr, self.out, min(n, 12))
        return self._results(k)

    @_locked
    def glide(self, prev, points, n=5):
        flat = [v for p in points for v in p]
        arr = (ctypes.c_float * len(flat))(*flat)
        k = self.L.kb_glide(self.h, (prev or "").encode(), arr, len(points), self.out, min(n, 12))
        return self._results(k)

    @_locked
    def known(self, word):
        return bool(self.L.kb_known(self.h, word.encode()))

    @_locked
    def display(self, word):
        r = self.L.kb_display(self.h, word.encode())
        return r.decode() if r else None

    @_locked
    def learn(self, prev, word, strong=False):
        self.L.kb_learn(self.h, (prev or "").encode(), word.encode(), 1 if strong else 0)

    @_locked
    def forget(self, word):
        self.L.kb_forget(self.h, word.encode())

    @_locked
    def save(self, path=None):
        path = path or self.user_path
        if not path:
            return False
        os.makedirs(os.path.dirname(path), exist_ok=True)
        return self.L.kb_save(self.h, path.encode()) == 0
