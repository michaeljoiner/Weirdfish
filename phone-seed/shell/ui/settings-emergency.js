// Settings > Emergency (passcode lane, board #66; server shell/medical.mjs, the screen ui/emergency.js). The Medical
// ID, emergency contacts, "Show on the lock screen" and Emergency SOS (the power key 5 times), with the plain fact on
// top: this phone cannot call 911 or any emergency number (no SIM). Called once by settings.js with its builders.
// No SVG; values picked as docs/APP-DESIGN.md "Picking a value" says (segmented up to four options, else choiceRow).

import { choiceRow } from "./choice.js";
import { openEmergency } from "./emergency.js";

const CSS = `
.emg-field { display: flex; flex-direction: column; gap: 6px; padding: calc(10px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); }
.emg-field:first-child { border-top: 0; }
.emg-field > span { font-size: calc(13.5px * var(--t)); color: var(--text-dim); }
.emg-field .st-input { flex: none; width: 100%; box-sizing: border-box; padding: 0 calc(12px * var(--u)); }
.emg-field textarea.st-input { height: auto; min-height: calc(64px * var(--u)); padding: calc(10px * var(--u)) calc(12px * var(--u)); resize: none; font: inherit; line-height: 1.35; }
.emg-two { display: flex; gap: 10px; }
.emg-two .st-input { flex: 1; min-width: 0; }
.emg-contact { display: flex; flex-direction: column; gap: 8px; padding: calc(10px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); }
.emg-contact:first-child { border-top: 0; }
.emg-contact .st-input { flex: none; width: 100%; box-sizing: border-box; padding: 0 calc(12px * var(--u)); }
.emg-contact .st-btn { align-self: flex-start; }
.emg-warn { padding: calc(12px * var(--u)) calc(16px * var(--u)); color: var(--text); line-height: 1.45; }
.emg-warn b { color: var(--danger); }
.emg-save { display: flex; gap: 10px; padding: calc(12px * var(--u)) calc(16px * var(--u)); }
.emg-save .st-btn { flex: 1; height: 46px; }
`;
const BLOOD = [["", "Not set"], ["A+", "A+"], ["A-", "A-"], ["B+", "B+"], ["B-", "B-"], ["AB+", "AB+"], ["AB-", "AB-"], ["O+", "O+"], ["O-", "O-"]];

export function emergencyPage(h) {
  const { makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums } = h;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);
  const p = makePage("emergency", "Emergency", load);
  group("emgWarn", "", p.body);
  group("emgLock", "", p.body);
  group("emgId", "Medical ID", p.body);
  group("emgContacts", "Emergency contacts", p.body);
  group("emgSave", "", p.body);
  let st = null, card = null;

  const field = (label, control) => { const f = el("div", "emg-field"); f.append(el("span", "", label), control); return f; };
  const input = (value, onInput, attrs = {}, tag = "input") => {
    const i = el(tag, "st-input");
    if (tag === "input") i.type = attrs.type || "text";
    i.value = value || "";
    for (const [k, v] of Object.entries(attrs)) if (k !== "type") i.setAttribute(k, v);
    i.oninput = () => onInput(i.value);
    return i;
  };
  function seg(options, current, onPick) {
    const box = el("div", "seg");
    for (const [v, label] of options) {
      const b = el("button", String(v) === String(current) ? "on" : "", label);
      b.type = "button";
      b.onclick = () => { haptic("tick"); box.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); onPick(v); };
      box.append(b);
    }
    return box;
  }

  function render() {
    if (sums.emergency) sums.emergency.textContent = st && st.set ? (st.showWhenLocked ? "On lock screen" : "Set") : "";
    const w = cards.emgWarn; w.textContent = "";
    const t = el("div", "emg-warn");
    t.append(el("b", "", "This phone cannot call 911 or any emergency number"), document.createTextNode(" (it has no SIM card). The Emergency screen on the lock screen says so, then shows what you allow here: your Medical ID, your emergency contacts' numbers for a helper to dial on their own phone, where the phone is, and the flashlight."));
    w.append(t);

    const lk = cards.emgLock; lk.textContent = "";
    lk.append(row("Show on the lock screen", toggle(!!st.showWhenLocked, async (on) => { await put({ showWhenLocked: on }); }), "Anyone holding the phone can read it from Emergency on the passcode screen"));
    lk.append(row("Emergency SOS", toggle(st.sos !== false, async (on) => { await put({ sos: on }); }), "Press the power key 5 times to open the Emergency screen. It cannot call anyone yet"));
    lk.append(row("See the Emergency screen", btn("Open", "", () => openEmergency({ haptic, toast })), "As someone holding your phone would see it (here, unlocked, it always shows the Medical ID)"));

    const id = cards.emgId; id.textContent = "";
    const c = card;
    id.append(field("Name", input(c.name, (v) => { c.name = v; }, { maxlength: "80", autocomplete: "name" })));
    id.append(field("Date of birth", input(c.birth, (v) => { c.birth = v; }, { type: "date" })));
    id.append(field("Medical conditions", input(c.conditions, (v) => { c.conditions = v; }, { maxlength: "600", rows: "2" }, "textarea")));
    id.append(field("Allergies and reactions", input(c.allergies, (v) => { c.allergies = v; }, { maxlength: "600", rows: "2" }, "textarea")));
    id.append(field("Medications", input(c.medications, (v) => { c.medications = v; }, { maxlength: "600", rows: "2" }, "textarea")));
    id.append(choiceRow({ label: "Blood type", items: BLOOD, cur: c.blood || "", title: "Blood type", haptic, onPick: (v) => { c.blood = v; render(); } }));
    const donor = el("div", "st-pad");
    donor.append(el("span", "", "Organ donor"), seg([["", "Not set"], ["yes", "Yes"], ["no", "No"]], c.donor || "", (v) => { c.donor = v; }));
    id.append(donor);
    const hw = el("div", "emg-two");
    hw.append(input(c.height, (v) => { c.height = v; }, { maxlength: "20", placeholder: "Height" }), input(c.weight, (v) => { c.weight = v; }, { maxlength: "20", placeholder: "Weight" }));
    id.append(field("Height and weight", hw));
    id.append(field("Language", input(c.language, (v) => { c.language = v; }, { maxlength: "60", placeholder: "English" })));
    id.append(field("Notes", input(c.notes, (v) => { c.notes = v; }, { maxlength: "1000", rows: "3" }, "textarea")));

    const ct = cards.emgContacts; ct.textContent = "";
    c.contacts = c.contacts || [];
    c.contacts.forEach((x, i) => {
      const b = el("div", "emg-contact");
      b.append(input(x.name, (v) => { x.name = v; }, { maxlength: "60", placeholder: "Name" }), input(x.relation, (v) => { x.relation = v; }, { maxlength: "30", placeholder: "Relation (optional)" }),
        input(x.phone, (v) => { x.phone = v; }, { type: "tel", maxlength: "24", placeholder: "Phone number", inputmode: "tel" }), btn("Remove", "", () => { c.contacts.splice(i, 1); render(); }));
      ct.append(b);
    });
    if (c.contacts.length < 5) ct.append(row(c.contacts.length ? "Add another" : "Add a contact", btn("Add", "", () => { c.contacts.push({ name: "", relation: "", phone: "" }); render(); })));

    const sv = cards.emgSave; sv.textContent = "";
    const bar = el("div", "emg-save");
    bar.append(btn("Clear Medical ID", "", async () => { await put({ card: null }); toast("Medical ID cleared"); }), btn("Save", "primary", save));
    sv.append(bar);
  }
  async function put(body) {
    let r;
    try { r = await api("/api/medical", body); } catch (e) { r = { ok: false, error: String(e.message || e) }; }
    if (!r.ok) { toast(r.error ? String(r.error).slice(0, 80) : "Could not save"); return false; }
    st = r; card = JSON.parse(JSON.stringify(r.card || { contacts: [] })); delete card.age;
    render();
    return true;
  }
  async function save() {
    const out = JSON.parse(JSON.stringify(card));
    out.contacts = (out.contacts || []).filter((x) => (x.name || "").trim() || (x.phone || "").trim());
    if (await put({ card: out })) { haptic("success"); toast("Medical ID saved"); }
  }
  async function load() {
    try { st = await api("/api/medical"); } catch (e) { st = null; }
    if (!st || st.ok === false) { cards.emgWarn.textContent = ""; cards.emgWarn.append(row("Emergency settings are not available")); return; }
    card = JSON.parse(JSON.stringify(st.card || { contacts: [] }));
    delete card.age;
    render();
  }
  return { load };
}
