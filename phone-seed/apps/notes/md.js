"use strict";
// Notes: the small Markdown dialect the app reads and writes (plain text underneath, so any other app or agent can edit the files).
//   headings (# ## ###), **bold**, *italic*, ~~strike~~, `code`, fenced code, > quote, ---, [text](url), bare links, #tags,
//   - bullets, 1. numbers, - [ ] / - [x] checklists (indent two spaces per level), pictures as ![photo](.attachments/x.jpg) lines.
const NotesMD = (() => {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const IMG = /^!\[[^\]]*\]\((\.attachments\/[0-9a-f]{12}\.(?:jpg|png|webp|gif))\)\s*$/;
  const LI = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/;
  const TAG = /(^|[\s(>])#([A-Za-z][\w-]{0,30})(?=$|[\s.,;:!?)<])/g;

  // The picture lines move out of the text (the app shows them as a strip) and come back at the end on save.
  function split(text) {
    const atts = [], keep = [];
    for (const l of text.replace(/\r\n?/g, "\n").split("\n")) { const m = IMG.exec(l.trim()); if (m) atts.push(m[1]); else keep.push(l); }
    return { body: keep.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, atts.length ? "" : "$&"), atts };
  }
  const compose = (body, atts) => {
    const t = body.replace(/\s+$/, "");
    return atts.length ? (t ? t + "\n\n" : "") + atts.map((a) => `![photo](${a})`).join("\n\n") + "\n" : t ? t + "\n" : "";
  };

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
    s = esc(s);
    s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:|tel:)[^\s)]+)\)/g, (m, t, u) => `<a href="${u}" data-u="${u}">${t}</a>`);
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]*[^\s<).,;:!?])/g, (m, p, u) => `${p}<a href="${u}" data-u="${u}">${u}</a>`);
    s = s.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g, (m, a, b) => `<b>${a || b}</b>`);
    s = s.replace(/(^|[^*\w])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)/g, "$1<i>$2</i>");
    s = s.replace(/(^|[^_\w])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![_\w])/g, "$1<i>$2</i>");
    s = s.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<s>$1</s>");
    s = s.replace(TAG, (m, p, t) => `${p}<a class="tag" data-t="${t.toLowerCase()}">#${t}</a>`);
    return s.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${esc(codes[+i])}</code>`);
  }

  // Each block carries data-l, the source line it came from: a tap on it puts the caret on that line.
  function render(body) {
    const lines = body.split("\n"), out = [];
    let titled = false, fence = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (fence !== null) {
        if (/^\s*```/.test(l)) { out.push(`<pre data-l="${fence.at}">${esc(fence.t.join("\n"))}</pre>`); fence = null; } else fence.t.push(l);
        continue;
      }
      if (/^\s*```/.test(l)) { fence = { at: i, t: [] }; continue; }
      if (!l.trim()) { out.push(`<div class="sp" data-l="${i}"></div>`); continue; }
      let cls = "p", html, m;
      if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { cls = "h" + Math.min(3, m[1].length); html = inline(m[2]); }
      else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push(`<hr data-l="${i}">`); continue; }
      else if ((m = /^>\s?(.*)$/.exec(l))) { cls = "q"; html = inline(m[1]); }
      else if ((m = LI.exec(l))) {
        const lvl = Math.min(5, Math.floor(m[1].replace(/\t/g, "  ").length / 2));
        const done = m[3] && /[xX]/.test(m[3]);
        const mark = m[3] ? `<button class="cb${done ? " on" : ""}" data-l="${i}" aria-label="${done ? "Checked" : "Unchecked"}"></button>`
          : /^\d/.test(m[2]) ? `<span class="mk">${m[2]}</span>` : `<span class="mk">•</span>`;
        out.push(`<div class="li${done ? " done" : ""}" style="--lv:${lvl}" data-l="${i}">${mark}<span class="tx">${inline(m[4])}</span></div>`);
        titled = true;
        continue;
      } else html = inline(l);
      if (!titled) { titled = true; cls += " ttl"; }
      out.push(`<div class="${cls}" data-l="${i}">${html}</div>`);
    }
    if (fence) out.push(`<pre data-l="${fence.at}">${esc(fence.t.join("\n"))}</pre>`);
    return out.join("");
  }

  // ---- line edits for the toolbar: each takes (text, selStart, selEnd) and returns {text, s, e} ----
  function lineRange(t, s, e) {
    const a = t.lastIndexOf("\n", s - 1) + 1;
    let b = t.indexOf("\n", e > s ? e - 1 : e);
    if (b < 0) b = t.length;
    return [a, b];
  }
  function mapLines(t, s, e, fn) {
    const [a, b] = lineRange(t, s, e);
    const lines = t.slice(a, b).split("\n");
    const res = fn(lines);
    const nt = t.slice(0, a) + res.join("\n") + t.slice(b);
    const delta = res.join("\n").length - (b - a);
    return { text: nt, s: e > s ? a : Math.max(a, s + (res[0].length - lines[0].length)), e: e > s ? b + delta : Math.max(a, e + (res[0].length - lines[0].length)) };
  }
  const MARK = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/;
  function heading(t, s, e, level) {
    return mapLines(t, s, e, (ls) => ls.map((l) => { const x = l.replace(/^#{1,6}\s+/, ""); return level ? "#".repeat(level) + " " + x : x; }));
  }
  function list(t, s, e, kind) {   // kind: "-", "1", "[ ]"
    return mapLines(t, s, e, (ls) => {
      const has = ls.filter((l) => l.trim()).every((l) => { const m = MARK.exec(l); return m && (kind === "-" ? !m[3] && /^[-*+]/.test(m[2]) : kind === "1" ? /^\d/.test(m[2]) : !!m[3]); });
      let n = 0;
      return ls.map((l) => {
        if (!l.trim() && ls.length > 1) return l;
        const m = MARK.exec(l), ind = m ? m[1] : (/^\s*/.exec(l)[0]), rest = m ? l.slice(m[0].length) : l.slice(ind.length);
        if (has) return ind + rest;
        n++;
        return ind + (kind === "-" ? "- " : kind === "1" ? n + ". " : "- [ ] ") + rest;
      });
    });
  }
  function indent(t, s, e, dir) {
    return mapLines(t, s, e, (ls) => ls.map((l) => dir > 0 ? "  " + l : l.replace(/^(  |\t| )/, "")));
  }
  function wrap(t, s, e, mk) {
    const sel = t.slice(s, e);
    if (sel && sel.startsWith(mk) && sel.endsWith(mk) && sel.length >= 2 * mk.length) { const x = sel.slice(mk.length, -mk.length); return { text: t.slice(0, s) + x + t.slice(e), s, e: s + x.length }; }
    if (!sel && t.slice(s - mk.length, s) === mk && t.slice(e, e + mk.length) === mk) return { text: t.slice(0, s - mk.length) + t.slice(e + mk.length), s: s - mk.length, e: s - mk.length };
    if (!sel) return { text: t.slice(0, s) + mk + mk + t.slice(e), s: s + mk.length, e: s + mk.length };
    return { text: t.slice(0, s) + mk + sel + mk + t.slice(e), s: s + mk.length, e: e + mk.length };
  }
  // Enter inside a list line continues the list; Enter on an empty item ends it.
  function enter(t, s, e) {
    const a = t.lastIndexOf("\n", s - 1) + 1, line = t.slice(a, s);
    const m = MARK.exec(line);
    if (!m) { const ind = /^[ \t]*/.exec(line)[0]; return ind && line.trim() ? { text: t.slice(0, s) + "\n" + ind + t.slice(e), s: s + 1 + ind.length, e: s + 1 + ind.length } : null; }
    const rest = line.slice(m[0].length);
    if (!rest.trim() && e === s) return { text: t.slice(0, a) + t.slice(e), s: a, e: a, endList: true };
    let mark = m[2];
    if (/^\d/.test(mark)) mark = (parseInt(mark, 10) + 1) + mark.slice(-1);
    const ins = "\n" + m[1] + mark + " " + (m[3] ? "[ ] " : "");
    return { text: t.slice(0, s) + ins + t.slice(e), s: s + ins.length, e: s + ins.length };
  }
  const toggleCheck = (t, ln) => {
    const ls = t.split("\n");
    if (ls[ln] == null) return t;
    ls[ln] = ls[ln].replace(/\[([ xX])\]/, (x, c) => (c === " " ? "[x]" : "[ ]"));
    return ls.join("\n");
  };
  const lineEnd = (t, ln) => { let p = 0; for (let i = 0; i < ln; i++) { p = t.indexOf("\n", p); if (p < 0) return t.length; p++; } const q = t.indexOf("\n", p); return q < 0 ? t.length : q; };
  return { esc, split, compose, render, heading, list, indent, wrap, enter, toggleCheck, lineEnd, inline };
})();
if (typeof module !== "undefined") module.exports = NotesMD;
