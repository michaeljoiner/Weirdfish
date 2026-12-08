// Audio output picker (#191): the list of outputs (phone speaker, Bluetooth, USB, wired headphones) that the volume
// pill (hudpill.js, overlay and lock screen) and the control center's media card (overlay.js) open from their route
// button. GET /api/controls/output lists them, POST {id} switches and moves what is playing (shell/controls.mjs).
// This file only draws: rows(list, pick) returns the buttons, routeIcon(list) the glyph for the route button.

export const OUT_ICON = {
  speaker: '<svg viewBox="0 0 24 24"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><circle cx="12" cy="14.5" r="3.2"/><circle cx="12" cy="7" r=".9"/></svg>',
  headphones: '<svg viewBox="0 0 24 24"><path d="M4 16v-4a8 8 0 0 1 16 0v4"/><rect x="3.5" y="14" width="4.5" height="6.5" rx="1.8"/><rect x="16" y="14" width="4.5" height="6.5" rx="1.8"/></svg>',
  bluetooth: '<svg viewBox="0 0 24 24"><path d="M7 7.5l10 9-5 4.5v-18l5 4.5-10 9"/></svg>',
  usb: '<svg viewBox="0 0 24 24"><path d="M12 2.5v14M9.5 5L12 2.5 14.5 5M7 9v3l5 3M17 8v2.5l-5 3"/><circle cx="12" cy="19" r="2.2"/></svg>',
  route: '<svg viewBox="0 0 24 24"><path d="M6 17.5H4.5a1.5 1.5 0 0 1-1.5-1.5V5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5V16a1.5 1.5 0 0 1-1.5 1.5H18"/><path d="M12 14.5l5 6H7z"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

export const OUT_CSS = `
.out-row { display: flex; align-items: center; gap: calc(12px * var(--u)); width: 100%; min-height: calc(48px * var(--u)); padding: 0 calc(12px * var(--u));
  border-radius: calc(14px * var(--u)); color: var(--text); text-align: left; font: inherit; font-size: calc(14.5px * var(--t)); background: none; border: 0; }
.out-row:active { background: var(--surface-3, var(--border)); }
.out-row .out-ic, .out-row .out-ck { width: calc(22px * var(--u)); height: calc(22px * var(--u)); flex: none; }
.out-row .out-nm { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.out-row .out-ck { color: var(--accent); visibility: hidden; }
.out-row.on .out-ck { visibility: visible; }
.out-row.on .out-nm { font-weight: 600; }
.out-row svg, #hud-route svg { display: block; width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.out-note { padding: calc(10px * var(--u)) calc(12px * var(--u)); color: var(--text-dim-2); font-size: calc(13px * var(--t)); }
`;

export function outCss() {
  if (document.getElementById("out-css")) return;
  const st = document.createElement("style");
  st.id = "out-css";
  st.textContent = OUT_CSS;
  document.head.append(st);
}

// The route button's glyph: the active output's kind when it is not the phone's own speaker, else the route mark.
export function routeIcon(list) {
  const a = Array.isArray(list) && list.find((o) => o.active);
  return a && a.kind !== "speaker" && OUT_ICON[a.kind] ? OUT_ICON[a.kind] : OUT_ICON.route;
}

// One button per output; pick(id) on a tap. null (not read yet or a failed read) and [] get a line of text instead.
export function rows(list, pick) {
  const f = document.createDocumentFragment();
  if (!Array.isArray(list) || !list.length) {
    const n = document.createElement("div");
    n.className = "out-note";
    n.textContent = list === undefined ? "Looking for outputs" : "No audio outputs found";
    f.append(n);
    return f;
  }
  for (const o of list) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "out-row" + (o.active ? " on" : "");
    b.dataset.id = o.id;
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", o.active ? "true" : "false");
    b.innerHTML = '<span class="out-ic">' + (OUT_ICON[o.kind] || OUT_ICON.speaker) + '</span><span class="out-nm"></span><span class="out-ck">' + OUT_ICON.check + "</span>";
    b.querySelector(".out-nm").textContent = o.name;
    b.onclick = (e) => { e.stopPropagation(); if (!o.active) pick(o.id); else pick(null); };
    f.append(b);
  }
  return f;
}
