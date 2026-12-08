// Small iCalendar helpers for account sync (ui lane, issue #1028; docs/ACCOUNTS.md): unfolding and folding, text
// escapes, reading one component's properties, and rewriting the main component of a server's copy so that only the
// properties the phone changed are replaced. Used by shell/reminders.mjs (VTODO); calendar.mjs keeps its own VEVENT
// writer (toIcs), which does the same for events.
//   unfold(text) -> [line]            foldLine(line) -> folded at 75 octets, never inside a character
//   esc(s) / unesc(s)                 TEXT values
//   props(text, "VTODO") -> [{name, params, value, line}] of the first such component that is not a changed time of a
//                           series (no RECURRENCE-ID); nested components (VALARM) are left out
//   rewrite(raw, "VTODO", drop:Set<NAME>, add:[line]) -> the object with the main component's `drop` properties
//                           removed, `add` appended, DTSTAMP and LAST-MODIFIED renewed; everything else as it was

export const unfold = (t) => String(t || "").replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/).filter((l) => l !== "");
export function foldLine(l) {
  const out = [];
  let cur = "", n = 0;
  for (const ch of l) { const b = Buffer.byteLength(ch); if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; } cur += ch; n += b; }
  out.push(cur);
  return out.join("\r\n ");
}
export const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
export const unesc = (s) => String(s || "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
export const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const nameOf = (l) => (l.match(/^([A-Za-z0-9-]+)/) || ["", ""])[1].toUpperCase();

// the main component's own lines (no nested ones), as found
function mainBlock(lines, comp) {
  const BEGIN = "BEGIN:" + comp, END = "END:" + comp;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toUpperCase() !== BEGIN) continue;
    let d = 0, j = i + 1, own = [], isMain = true;
    for (; j < lines.length; j++) {
      const u = lines[j].toUpperCase();
      if (d === 0 && u === END) break;
      if (/^BEGIN:/.test(u)) d++;
      else if (/^END:/.test(u)) d--;
      else if (d === 0) { own.push(j); if (/^RECURRENCE-ID[;:]/.test(u)) isMain = false; }
    }
    if (isMain) return { start: i, end: j, own };
    i = j;
  }
  return null;
}
export function props(text, comp) {
  const lines = unfold(text), b = mainBlock(lines, comp);
  if (!b) return [];
  return b.own.map((k) => {
    const l = lines[k], i = l.indexOf(":");
    const head = i < 0 ? l : l.slice(0, i);
    return { name: nameOf(l), params: head.split(";").slice(1).join(";"), value: i < 0 ? "" : l.slice(i + 1), line: l };
  });
}
export function rewrite(raw, comp, drop, add) {
  const lines = unfold(raw), b = mainBlock(lines, comp);
  if (!b) return null;
  const now = stamp(Date.now());
  const gone = new Set(b.own.filter((k) => { const n = nameOf(lines[k]); return drop.has(n) || n === "DTSTAMP" || n === "LAST-MODIFIED"; }));
  const out = [];
  for (let k = 0; k < lines.length; k++) {
    if (k === b.end) out.push("DTSTAMP:" + now, "LAST-MODIFIED:" + now, ...add);
    if (!gone.has(k)) out.push(lines[k]);
  }
  return out.map(foldLine).join("\r\n") + "\r\n";
}
