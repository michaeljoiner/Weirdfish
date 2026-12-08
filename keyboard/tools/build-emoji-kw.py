#!/usr/bin/env python3
"""Make data/emoji-kw.txt from Unicode CLDR annotations (Unicode License v3):
emoji<TAB>name<TAB>keyword|keyword|..., only the emoji in data/emoji.txt (same order).

Inputs: common/annotations/en.xml and common/annotationsDerived/en.xml of a CLDR release
(github.com/unicode-org/cldr, tag release-48-2 was used on 2026-10-17).
Usage: build-emoji-kw.py en.xml en-derived.xml data/emoji.txt data/emoji-kw.txt"""
import html
import re
import sys

ANN = re.compile(r'<annotation cp="([^"]+)"( type="tts")?>([^<]*)</annotation>')


def key(s):
    return s.replace("️", "")


def main():
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    kw, tts = {}, {}
    for path in sys.argv[1:3]:
        with open(path, encoding="utf-8") as f:
            for cp, is_tts, text in ANN.findall(f.read()):
                cp, text = key(html.unescape(cp)), html.unescape(text).strip()
                if is_tts:
                    tts.setdefault(cp, text)
                else:
                    kw.setdefault(cp, [k.strip().lower() for k in text.split("|") if k.strip()])
    out, missing = [], 0
    with open(sys.argv[3], encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 3:
                continue
            em, name = parts[1], parts[2]
            words = kw.get(key(em))
            if words is None:
                missing += 1
                words = []
            name = name.lower() or tts.get(key(em), "").lower()
            words = [w for w in words if w != name and "|" not in w and "\t" not in w]
            out.append(f"{em}\t{name}\t{'|'.join(words)}")
    with open(sys.argv[4], "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")
    print(f"{len(out)} emoji, {missing} without keywords")


if __name__ == "__main__":
    main()
