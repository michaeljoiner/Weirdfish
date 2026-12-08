#!/usr/bin/env python3
"""Make data/emoji.txt from Unicode's emoji-test.txt (Unicode License v3):
group<TAB>emoji<TAB>name, fully-qualified only, no skin-tone variants, Emoji <= MAX_VERSION so
the phone's emoji font has every glyph. Usage: build-emoji.py emoji-test.txt data/emoji.txt"""
import re
import sys

MAX_VERSION = 15.0
SKIP_GROUPS = {"Component"}
GROUPS = {"Smileys & Emotion": "smileys", "People & Body": "people", "Animals & Nature": "nature",
          "Food & Drink": "food", "Travel & Places": "travel", "Activities": "activities",
          "Objects": "objects", "Symbols": "symbols", "Flags": "flags"}
TONES = re.compile("[\U0001F3FB-\U0001F3FF]")

group = None
out = []
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("# group:"):
        group = line.split(":", 1)[1].strip()
        continue
    m = re.match(r"^([0-9A-F ]+);\s*fully-qualified\s*#\s*(\S+)\s+E([\d.]+)\s+(.*)$", line)
    if not m or group in SKIP_GROUPS:
        continue
    em, ver, name = m.group(2), float(m.group(3)), m.group(4).strip()
    if ver > MAX_VERSION or TONES.search(em):
        continue
    out.append(f"{GROUPS.get(group, group)}\t{em}\t{name}")
with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
print(len(out), "emoji")
