#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Make tokens.tsv for phone-pocketd from the Pocket TTS export's vocab.json and token_scores.json:
# one line per piece: <piece as hex bytes> <id> <score>.  Usage: pocket-tokens.py MODEL_DIR
import json, sys, os
d = sys.argv[1]
vocab = json.load(open(os.path.join(d, "vocab.json"), encoding="utf-8"))
scores = json.load(open(os.path.join(d, "token_scores.json"), encoding="utf-8"))
with open(os.path.join(d, "tokens.tsv"), "w") as f:
    for tok, i in vocab.items():
        f.write("%s %d %r\n" % (tok.encode("utf-8").hex(), i, float(scores.get(tok, 0.0))))
print("wrote", len(vocab), "pieces")
