// One way to pick a value in Settings (ui lane, 2026-11-06, issue #991; docs/APP-DESIGN.md "Picking a value").
// Up to four short options sit in a segmented control on the page (settings.js segmented()). Anything else is a row
// with the current value and a chevron; a tap opens this sheet: the options as rows, a checkmark on the current one, a
// tap picks it and closes the sheet (iOS's pushed list, Android's choice dialog). It replaces the pill grids and the
// bare <select>s the pages had. The sheet is the home page's #confirm sheet, which sits above Settings.
//
//   choiceRow({label, sub, items, cur, onPick, title, haptic, none}) -> button.st-row: the row for a card (none: the
//     value shown when cur is not one of the items, "Not set")
//   choiceSheet({title, items, cur, onPick, haptic, note, preview})     opens the sheet. With preview(id) a tap moves
//     the check and plays the option (a tone, a vibration) and Done picks it, as iOS's sound lists; without, a tap picks.
// items: [[id, label, detail?], ...]; ids are compared as strings, so null, "" and 0 work as values.

const CHEVRON = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7"/></svg>';
const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const same = (a, b) => String(a == null ? "" : a) === String(b == null ? "" : b);

export function labelOf(items, cur) { const it = items.find((x) => same(x[0], cur)); return it ? it[1] : ""; }

export function choiceSheet({ title, items, cur, onPick, haptic, note, preview }) {
  const wrap = document.getElementById("confirm"), sheet = document.getElementById("confirm-sheet");
  if (!wrap || !sheet) return;
  if (haptic) haptic("tap");
  sheet.textContent = "";
  sheet.className = "ch-sheet";
  sheet.append(mk("div", "c-title", title));
  if (note) sheet.append(mk("div", "c-text", note));
  const list = mk("div", "ch-list");
  list.setAttribute("role", "listbox");
  const close = () => { wrap.hidden = true; sheet.className = ""; };
  let chosen = cur;
  const CHECK_HTML = CHECK;
  const mark = (row) => { for (const r of list.children) { const on = r === row; r.classList.toggle("on", on); r.setAttribute("aria-selected", on ? "true" : "false"); r.lastChild.innerHTML = on ? CHECK_HTML : ""; } };
  for (const [id, label, detail] of items) {
    const on = same(id, cur);
    const r = mk("button", "ch-row" + (on ? " on" : ""));
    r.type = "button";
    r.setAttribute("role", "option");
    r.setAttribute("aria-selected", on ? "true" : "false");
    const g = mk("div", "grow");
    g.append(mk("span", "", label));
    if (detail) g.append(mk("span", "dim", detail));
    const ck = mk("span", "ch-check");
    if (on) ck.innerHTML = CHECK;
    r.append(g, ck);
    r.onclick = preview ? () => { chosen = id; mark(r); preview(id); }
      : () => { if (haptic) haptic("tick"); close(); if (!on) onPick(id); };
    list.append(r);
  }
  sheet.append(list);
  if (preview) {
    const done = mk("button", "st-btn primary big", "Done");
    done.type = "button";
    done.onclick = () => { if (haptic) haptic("tick"); close(); if (!same(chosen, cur)) onPick(chosen); };
    sheet.append(done);
  }
  const cancel = mk("button", "st-btn link big", "Cancel");
  cancel.type = "button";
  cancel.onclick = () => { if (haptic) haptic("tick"); close(); };
  sheet.append(cancel);
  wrap.hidden = false;
  const sel = list.querySelector(".ch-row.on");
  if (sel && list.scrollHeight > list.clientHeight) list.scrollTop = Math.max(0, sel.offsetTop - list.clientHeight / 2 + sel.offsetHeight / 2);
}

export function choiceRow({ label, sub, items, cur, onPick, title, haptic, note, none = "Not set", preview }) {
  const r = mk("button", "st-row st-nav-row st-choice");
  r.type = "button";
  const g = mk("div", "grow");
  g.append(mk("span", "", label));
  if (sub) g.append(mk("span", "dim", sub));
  const v = mk("span", "mono-v", labelOf(items, cur) || none);
  const chev = mk("span", "st-chev");
  chev.innerHTML = CHEVRON;
  r.append(g, v, chev);
  r.onclick = () => choiceSheet({ title: title || label, items, cur, haptic, note, preview, onPick: (id) => { v.textContent = labelOf(items, id); cur = id; onPick(id); } });
  return r;
}
