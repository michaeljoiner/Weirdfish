// ui/chat.js streaming render (board #141 item 11): the settled part (settledCut) renders the same alone as within the
// whole text, so keeping its DOM and re-rendering only the rest shows exactly what a whole render shows.
// The markdown code is taken from chat.js's own source (the module needs a DOM to import).
// Run: node phone-seed/shell/test/chatstream.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../ui/chat.js"), "utf8");
const a = src.indexOf("// ---------- markdown-lite"), b = src.indexOf("const SVG = {");
assert.ok(a > 0 && b > a, "markdown section found");
const { makeMarkdown, settledCut } = new Function(src.slice(a, b).replace(/^export /gm, "") + "\nreturn { makeMarkdown, settledCut };")();
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const markdown = makeMarkdown(esc);

const SAMPLES = [
  "Hello **there**.\n\nA second paragraph\nwith a break.\n\n- one\n- two\n\n1. a\n2. b\n\nDone.",
  "# Title\n\nText `code` and ```js\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter the code.\n\n> quote\n> more\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnd",
  "Before\n\n```\nunterminated\n\nfence with blank lines\n\n",
  "Line\n\n\n\nMany blanks\n\n---\n\n* star\n+ plus\n\n~~gone~~ [link](https://example.com) https://x.y/z",
  "``` \n\n```\n\n```py\nx\n```\n\n\n",
];

let checks = 0;
for (const text of SAMPLES) {
  // as buildMdLive does it: settled pieces appended once, in order, then the open rest
  let cut = 0, kept = "";
  for (let k = 0; k <= text.length; k++) {
    const t = text.slice(0, k);
    const c = settledCut(t, cut);
    assert.ok(c >= cut, "the cut only moves forward");
    kept += markdown(t.slice(cut, c));
    assert.equal(kept + markdown(t.slice(c)), markdown(t), `split at ${c} of ${JSON.stringify(t)}`);
    assert.equal(markdown(t.slice(0, c)) + markdown(t.slice(c)), markdown(t));
    cut = c;
    checks++;
  }
}
assert.equal(settledCut("no blank line yet"), 0);
assert.equal(settledCut("a\n\nb"), 3);
assert.equal(settledCut("a\n\n```\nx\n\ny"), 3, "a blank line inside an open fence is not a cut");
console.log(`ok   streaming render: settled part plus the rest equals the whole render (${checks} prefixes)`);
