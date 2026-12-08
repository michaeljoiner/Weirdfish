"""Text logic of the keyboard: composing word, autocorrect, suggestions, shift and auto
capitals, glide commits, undo of an autocorrect. No GTK and no Wayland here; it talks to a
sink with three calls:

  sink.replace(deleted, text)   remove the string `deleted` just before the cursor, insert text
  sink.backspace()              one BackSpace key (deletes a selection too)
  sink.key(name)                Return, Left, Right ...

and to an Engine (osk/engine.py), which may be None (then there are no suggestions)."""
import collections
import re

from wl import (HINT_HIDDEN, HINT_LOWERCASE, HINT_SENSITIVE, HINT_UPPERCASE, PURPOSE_DIGITS,
                PURPOSE_EMAIL, PURPOSE_NAME, PURPOSE_NORMAL, PURPOSE_NUMBER, PURPOSE_PASSWORD,
                PURPOSE_PHONE, PURPOSE_PIN, PURPOSE_TERMINAL, PURPOSE_URL, PURPOSE_ALPHA)
import engine as E

SENT_END = re.compile(r"(^|[.!?]['\")\]]*)\s+$|^$|\n\s*$")
SENT_SPLIT = re.compile(r"[.!?\n]")
WORDS_BACK = re.compile(r"(?:[^\W_]+(?:'[^\W_]+)*[^\w\s]*|[^\w\s]+)\s*\Z")
WORD_TAIL = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)*'?\Z")
TOKEN = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)*")
ATTACH = ".,!?;:)]}"          # punctuation that sticks to the word before it


def is_word_char(ch):
    return ch.isalpha() or ch == "'"


class Suggestion:
    __slots__ = ("text", "kind", "learned")

    def __init__(self, text, kind, learned=False):
        self.text = text
        self.kind = kind          # verbatim | best | alt | predict | glide | revert | emoji
        self.learned = learned

    def __repr__(self):
        return f"<{self.kind}:{self.text}>"


class Typist:
    def __init__(self, sink, engine=None):
        self.sink = sink
        self.engine = engine
        self.before = ""            # text before the cursor as far as we know; None = unknown
        self.word = ""
        self.touches = []
        self.shift = 0              # 0 off, 1 next letter, 2 caps lock
        self.shift_auto = False
        self.undo = None            # (original, inserted) after an autocorrect
        self.auto_space = False     # we added a space after a picked word
        self.glided = None          # (word, alternatives) right after a glide
        self.need_space = False     # the next letter or glide needs a space first
        self.last_space = False     # the last action was a typed space (double space -> ". ")
        self.rejected = set()       # words the owner un-corrected this session
        self.resync = False         # accept the app's next text report (after an editing key)
        self.recent = collections.deque(maxlen=12)
        self.purpose = PURPOSE_NORMAL
        self.hint = 0
        self.suggestions = []
        self.options = {"autocorrect": True, "predict": True, "emoji_suggest": True}
        self.emoji_kw = None        # emojikw.EmojiKw for emoji suggestions, or None
        self.configure(PURPOSE_NORMAL, 0)

    # ---------- context ----------
    def configure(self, purpose, hint):
        self.purpose, self.hint = purpose, hint
        secret = purpose in (PURPOSE_PASSWORD, PURPOSE_PIN) or bool(hint & HINT_HIDDEN)
        private = secret or bool(hint & HINT_SENSITIVE)
        plain = purpose in (PURPOSE_NORMAL, PURPOSE_ALPHA, PURPOSE_NAME)
        words = bool(self.engine) and plain and not private
        # Glide works in URL/search bars (e.g. browser address bar) and sensitive-hinted text fields
        # (e.g. autocomplete=off / incognito search), while learning and autocorrect still respect private/URL.
        self.glide_on = bool(self.engine) and (plain or purpose == PURPOSE_URL) and not secret
        self.suggest_on = words and self.options.get("predict", True)
        self.correct_on = words and self.options.get("autocorrect", True)
        self.learn_on = words
        self.autocap_on = plain and not private and not hint & HINT_LOWERCASE
        if purpose == PURPOSE_TERMINAL:
            # Terminals: no suggestions, autocorrect, learning or capitals (they would mangle commands), but glide
            # stays on (owner 2026-11-25: "why can i swipe type in the browser but not in Terminal"); a glided word
            # is lower case and its automatic spaces are plain spaces, which a shell line takes as typed.
            self.suggest_on = self.correct_on = self.learn_on = self.autocap_on = False
            self.glide_on = bool(self.engine) and not secret
        if hint & HINT_UPPERCASE:
            self.shift = 2

    def layer_for_purpose(self):
        return {PURPOSE_DIGITS: "digits", PURPOSE_NUMBER: "digits", PURPOSE_PIN: "digits",
                PURPOSE_PHONE: "phone"}.get(self.purpose, "letters")

    def reset(self, before=""):
        self.before = before
        self.word = WORD_TAIL.search(before).group(0) if before and WORD_TAIL.search(before) else ""
        self.touches = [None] * len(self.word)
        self.undo = None
        self.auto_space = self.need_space = self.last_space = False
        self.glided = None
        self.recent.clear()
        self._autocap()
        self.update()

    def app_state(self, before, purpose, hint, from_us=False):
        """The focused field reported its text before the cursor (None if it does not tell)."""
        if (purpose, hint) != (self.purpose, self.hint):
            self.configure(purpose, hint)
        if before is None:
            if self.before is not None and not from_us:
                self.before = None
            return
        if (from_us or self._ours(before)) and not self.resync:
            return
        # after an editing key (unknown()) the next report counts even inside the echo window;
        # otherwise a stale echo (Chromium reports "" right after a commit) would reset the
        # text and capitalize mid-sentence ("I Want")
        self.resync = False
        self.reset(before)

    def _ours(self, before):
        def tail(s):
            return s[-40:]
        if self.before is not None and tail(self.before) == tail(before):
            return True
        return any(tail(s) == tail(before) for s in self.recent)

    def prev_word(self):
        if self.before is None:
            return "\x01"                # unknown: unigram model only
        head = self.before[:len(self.before) - len(self.word)] if self.word else self.before
        if SENT_END.search(head):
            return ""
        tail = head[-80:]
        seg = SENT_SPLIT.split(tail)[-1]
        toks = TOKEN.findall(seg)
        if not toks:
            return ""
        last = toks[-1]
        # a comma or other mark between: still the previous words, but not across sentence ends.
        # The engine takes the last few words ("going to be"), "<s>" first near the start of a
        # sentence ("<s> I am")
        if getattr(self.engine, "two_word_prev", False):
            k = getattr(self.engine, "prev_words", 2)
            words = " ".join(toks[-k:])
            if len(toks) < k and (len(seg) < len(tail) or len(head) <= 80):
                return "<s> " + words          # the sentence start is in view
            return words
        return last

    def last_word(self):
        """The word just before the cursor when only spaces follow it (for emoji after a space)."""
        if not self.before:
            return ""
        m = re.search(r"([^\W\d_]+)\s\Z", self.before[-40:])
        return m.group(1) if m else ""

    # ---------- output ----------
    def _out(self, deleted, text):
        if self.before is not None:
            self.recent.append(self.before)
        self.sink.replace(deleted, text)
        if self.before is not None:
            if deleted:
                self.before = self.before[:len(self.before) - len(deleted)]
            self.before += text
            if len(self.before) > 4000:
                self.before = self.before[-2000:]

    def _autocap(self):
        if self.shift == 2:
            return
        cap = self.autocap_on and self.before is not None and bool(SENT_END.search(self.before))
        self.shift = 1 if cap else 0
        self.shift_auto = cap

    def _case(self, cand, typed):
        if not typed:
            return cand[:1].upper() + cand[1:] if self.shift == 1 else cand
        if len(typed) > 1 and typed.isupper():
            return cand.upper()
        if typed[0].isupper():
            return cand[:1].upper() + cand[1:]
        return cand

    # ---------- keys ----------
    def tap_shift(self):
        if self.shift == 0:
            self.shift = 1
        elif self.shift == 1 and not self.shift_auto:
            self.shift = 2
        else:
            self.shift = 0
        self.shift_auto = False
        self.update()

    def double_shift(self):
        self.shift = 2
        self.shift_auto = False
        self.update()

    def char(self, ch, x=None, y=None):
        """A tap on a character key (letters, digits, symbols)."""
        if ch.isalpha() and self.shift:
            ch = ch.upper()
            if self.shift == 1:
                self.shift = 0
        if len(ch) == 1 and ch in ATTACH:
            return self.punct(ch)
        self.last_space = False
        self.undo = None
        if is_word_char(ch) and ch != "'":
            lead = " " if self.need_space and self.before and not self.before[-1].isspace() else ""
            self.need_space = False
            if self.glided:
                self.glided = None
                self.word, self.touches = "", []
            if lead:
                self.word, self.touches = "", []
            self._out("", lead + ch)
            self.word += ch
            self.touches.append((x, y) if x is not None else None)
        elif ch == "'" and self.word:
            self._out("", ch)
            self.word += ch
            self.touches.append((x, y) if x is not None else None)
        else:
            self._finish_word(None)
            self.need_space = False
            self._out("", ch)
            self.word, self.touches = "", []
        self.auto_space = False
        self.update()

    def _finish_word(self, sep):
        """End the composing word (space, punctuation, enter). Returns the autocorrected text
        inserted (or None). sep is the text the caller will insert after the word."""
        w = self.word
        self.undo = None
        self.word, self.touches_done = "", self.touches
        self.touches = []
        self.glided = None
        if not w:
            return None
        prev = self.prev_word_for(w)
        final = w
        if self.correct_on and sep is not None and w not in self.rejected and self.engine:
            res = self.engine.suggest(prev, w, self.touches_done, n=4)
            if res and res[0][2] & E.AUTOCORRECT:
                final = self._case(res[0][0], w)
            elif res and res[0][2] & E.EXACT:
                disp = res[0][0]
                # proper case from the dictionary: i -> I, i'm -> I'm, monday -> Monday
                if disp != w and disp.lower() == w.lower() and w.islower() and (
                        disp[0] == "I" and (len(disp) == 1 or disp[1] == "'") or disp.istitle()):
                    final = disp
        if final != w:
            self._out(w, final)
            self.undo = (w, final + sep, final)
        if self.learn_on and self.engine:
            self.engine.learn(prev, final, strong=w in self.rejected)
        return final if final != w else None

    def prev_word_for(self, w):
        save = self.word
        self.word = w
        try:
            return self.prev_word()
        finally:
            self.word = save

    def space(self):
        if self.last_space and self.correct_on and self.before and re.search(r"[^\W_]  ?$", self.before[-3:]) \
                and self.before.endswith(" ") and not self.word:
            self._out(" ", ". ")
            self.last_space = False
            self.undo = None
            self._autocap()
            self.update()
            return
        if self.auto_space and not self.word:
            # a picked word already brought its space
            self.auto_space = False
            self.last_space = True
            self.update()
            return
        self.need_space = False
        self._finish_word(" ")
        self._out("", " ")
        self.last_space = True
        self.auto_space = False
        self._autocap()
        self.update()

    def punct(self, ch):
        self.last_space = False
        self.need_space = False
        if self.word:
            self._finish_word(ch)
            self._out("", ch)
        elif self.auto_space and self.before and self.before.endswith(" ") and ch in ".,!?;:":
            self._out(" ", ch + " ")
            self.undo = None
        else:
            self._out("", ch)
            self.undo = None
        self.auto_space = False
        self._autocap()
        self.update()

    def enter(self):
        self._finish_word(None)
        self.undo = None
        self.need_space = self.auto_space = self.last_space = False
        if self.before is not None:
            self.recent.append(self.before)
            self.before += "\n"
        self.sink.key("Return")
        self._autocap()
        self.update()

    def backspace(self):
        self.last_space = False
        self.need_space = False
        if self.undo and self.before is not None and self.before.endswith(self.undo[1]):
            original, inserted, _final = self.undo
            self.undo = None
            self.rejected.add(original)
            self._out(inserted, original)
            self.word = original
            self.touches = [None] * len(original)
            self.update()
            return
        self.undo = None
        self.auto_space = False
        if self.glided and self.word and self.before is not None and self.before.endswith(self.word):
            # Gboard: backspace right after a glide removes the whole word
            w = self.word
            self.glided = None
            self._out(w, "")
            self.word, self.touches = "", []
            self._after_delete()
            return
        if self.before is not None:
            self.recent.append(self.before)
            self.before = self.before[:-1]
        self.sink.backspace()
        if self.word:
            self.word = self.word[:-1]
            self.touches = self.touches[:-1]
        self._after_delete()

    def _after_delete(self):
        if self.before is not None and not self.word:
            m = WORD_TAIL.search(self.before)
            if m:
                self.word = m.group(0)
                self.touches = [None] * len(self.word)
        self._autocap()
        self.update()

    def pick(self, s):
        """The owner tapped a suggestion."""
        if s.kind == "revert":
            return self.revert()
        if s.kind == "emoji":
            return self.pick_emoji(s.text)
        self.last_space = False
        text = s.text
        prev = self.prev_word_for(self.word) if self.word else self.prev_word()
        if self.word:
            self._out(self.word, text + " ")
        else:
            lead = " " if self.before and not self.before[-1].isspace() else ""
            self._out("", lead + text + " ")
        if self.learn_on and self.engine:
            self.engine.learn(prev, text, strong=s.kind == "verbatim")
        self.word, self.touches = "", []
        self.glided = None
        self.undo = None
        self.need_space = False
        self.auto_space = True
        self._autocap()
        self.update()

    def revert(self):
        """Undo the last autocorrection from the strip: the typed word comes back, the space or
        mark after it stays, and the word is learned so it is not corrected again."""
        u = self.undo
        if not u or self.before is None or not self.before.endswith(u[1]):
            return
        original, inserted, final = u
        sep = inserted[len(final):]
        self.undo = None
        self.rejected.add(original)
        prev = self.prev_word()
        self._out(inserted, original + sep)
        if self.learn_on and self.engine:
            self.engine.learn(prev, original, strong=True)
        self._autocap()
        self.update()

    def pick_emoji(self, em):
        """An emoji from the strip: after the word being typed (which stays as typed)."""
        if self.word:
            w = self.word
            prev = self.prev_word()
            self.word, self.touches, self.glided, self.undo = "", [], None, None
            if self.learn_on and self.engine:
                self.engine.learn(prev, w)
            self._out("", " " + em + " ")
        else:
            lead = " " if self.before and not self.before[-1].isspace() else ""
            self._out("", lead + em + " ")
            self.undo = None
        self.need_space = self.last_space = False
        self.auto_space = True
        self.update()

    def glide_preview(self, points):
        """The word a glide would give so far (shown above the keys while the finger moves)."""
        if not self.engine or len(points) < 3:
            return None
        prev = self.prev_word() if not self.word or self.glided else self.prev_word_for(self.word)
        res = self.engine.glide(prev, points, n=1)
        if not res:
            return None
        w = self._case(res[0][0], "A" if self.shift else "")
        return w.upper() if self.shift == 2 else w

    def words_back(self, n):
        """The last n words before the cursor (with what follows each), or None if unknown."""
        if self.before is None or n <= 0:
            return None
        text, out = self.before, ""
        for _ in range(n):
            m = WORDS_BACK.search(text)
            if not m:
                m = re.search(r"\s+\Z", text)
                if not m:
                    break
            out = m.group(0) + out
            text = text[:m.start()]
            if not m.group(0).strip():
                # only spaces were left: take the word before them too
                m2 = WORDS_BACK.search(text)
                if m2:
                    out = m2.group(0) + out
                    text = text[:m2.start()]
        return out

    def delete_back(self, text):
        """Remove text (from words_back) before the cursor."""
        if not text or self.before is None or not self.before.endswith(text):
            return
        self.undo = None
        self.glided = None
        self.word, self.touches = "", []
        self.need_space = self.auto_space = self.last_space = False
        self._out(text, "")
        self._after_delete()

    def paragraph(self):
        """The text of the line before the cursor (what the translate button works on)."""
        if self.before is None:
            return None
        return self.before.rsplit("\n", 1)[-1]

    def replace_tail(self, old, new):
        """Swap the text just before the cursor (a translation came back). False when the text
        changed meanwhile."""
        if self.before is None or not old or not self.before.endswith(old):
            return False
        self.word, self.touches, self.undo, self.glided = "", [], None, None
        self.need_space = self.auto_space = self.last_space = False
        self._out(old, new)
        self._autocap()
        self.update()
        return True

    def unknown(self):
        """An editing key moved the cursor or the selection: what is before the cursor is
        unknown until the app reports it again."""
        self.recent.clear()
        self.before = None
        self.resync = True
        self.word, self.touches = "", []
        self.undo = None
        self.glided = None
        self.need_space = self.auto_space = self.last_space = False
        self.update()

    def glide(self, points):
        """A finished glide; points in the same coordinates as the engine's layout."""
        if not self.engine:
            return None
        prev = self.prev_word() if not self.word or self.glided else self.prev_word_for(self.word)
        res = self.engine.glide(prev, points, n=4)
        if not res:
            return None
        if self.word and not self.glided:
            self._finish_word(None)
        words = []
        for w, _s, _f in res:
            w = self._case(w, "A" if self.shift else "")
            if self.shift == 2:
                w = w.upper()
            if w not in words:
                words.append(w)
        best = words[0]
        lead = " " if self.before and not self.before[-1].isspace() and self.before[-1] not in "([{\"'" else ""
        if self.before is None and self.need_space:
            lead = " "
        self._out("", lead + best)
        if self.shift == 1:
            self.shift = 0
        self.word, self.touches = best, [None] * len(best)
        self.glided = (best, words[1:])
        self.undo = None
        self.need_space = True
        self.auto_space = self.last_space = False
        if self.learn_on:
            self.engine.learn(prev, best)
        self.update()
        return best

    def cursor(self, direction):
        """Space bar slide: move the cursor one character."""
        self.sink.key("Left" if direction < 0 else "Right")
        # the text before the cursor is unknown until the app reports it again
        self.recent.clear()
        self.before = None
        self.word, self.touches = "", []
        self.undo = None
        self.glided = None
        self.update()

    def phrase(self, text, phrase=True):
        """(lead + text, ...) as dictated words would go in here: a space after a word before
        them, a capital at a sentence start, none mid-sentence."""
        before = self.before
        if self.word and before is not None and not before.endswith(self.word):
            before = None
        joins = before and not before[-1].isspace() and text[:1].isalnum()
        lead = " " if (self.need_space or phrase) and joins else ""
        if phrase and text and before is not None and self.autocap_on:
            if SENT_END.search(before):
                text = text[0].upper() + text[1:]
            elif text[0].isupper() and text[1:2].islower() and text.split(" ", 1)[0] != "I":
                text = text[0].lower() + text[1:]   # mid-sentence: "Fine" -> "fine"
        return lead + text, lead

    def commit_text(self, text, phrase=False):
        """Paste, emoji, dictation: plain text at the cursor. phrase (dictation): words that
        need a space after a word before them and a capital at a sentence start."""
        self._finish_word(None)
        text, lead = self.phrase(text, phrase)
        text = text[len(lead):]
        self.need_space = self.auto_space = self.last_space = False
        self.undo = None
        self._out("", lead + text)
        self._autocap()
        self.update()

    # ---------- suggestions ----------
    def update(self):
        out = self.compute() if self.suggest_on else []
        if out and self.emoji_kw is not None and self.options.get("emoji_suggest", True):
            w = self.word or (self.last_word() if not self.glided else "")
            em = self.emoji_kw.for_word(w.lower(), n=1) if len(w) >= 3 else []
            if em:
                out = out[:2] + [Suggestion(em[0], "emoji")]
        self.suggestions = out

    def compute(self):
        eng = self.engine
        if self.glided:
            best, alts = self.glided
            out = [Suggestion(a, "alt") for a in alts[:2]]
            if out:
                out.insert(min(1, len(out)), Suggestion(best, "glide"))
            return out[:3]
        if not self.word:
            if self.before is None or (self.before and not self.before[-1].isspace()):
                return []
            res = eng.suggest(self.prev_word(), "", None, n=3)
            out = [Suggestion(self._case(w, ""), "predict") for w, _s, _f in res[:3]]
            u = self.undo
            if u and self.before.endswith(u[1]):
                # right after an autocorrection: the typed word first, a tap puts it back
                out = [Suggestion(u[0], "revert")] + out[:2]
            return out
        typed = self.word
        res = eng.suggest(self.prev_word(), typed, self.touches, n=6)
        ranked = []
        # mid-word, a completion of exactly what was typed beats a correction that drops a
        # letter (hel: help, hello before he); the autocorrect pick keeps its place
        res = sorted(res, key=lambda r: -(r[1] + (2.5 if r[2] == E.COMPLETION else 0)
                                          + (100 if r[2] & E.AUTOCORRECT else 0)))
        for w, _s, f in res:
            if f & E.UNKNOWN:
                continue
            c = self._case(w, typed)
            if c not in ranked:
                ranked.append(c)
        verbatim = Suggestion(typed, "verbatim")
        if not ranked:
            return [verbatim]
        center = Suggestion(ranked[0], "best")
        rest = [Suggestion(w, "alt") for w in ranked[1:]]
        if center.text == typed:
            return ([rest[0]] if rest else []) + [center] + rest[1:2]
        return [verbatim, center] + rest[:1]
