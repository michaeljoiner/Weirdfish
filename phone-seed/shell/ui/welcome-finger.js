// What the welcome flow's Fingerprint page says and offers (board #17). Pure, so shell/test/welcome-finger.test.mjs
// can check it without a DOM. The owner could not tell a print had saved, and the page then looked like a fresh ask:
// after an enrolment it now says "Fingerprint saved" with the count, Continue is the main button and "Add another
// finger" is only an option. Nothing here ever starts an enrolment; only a tap on that button does.

// The list the server gave, plus prints this run saw complete that a stale list may not show yet (no duplicates).
export function mergeFingers(fingers, saved) {
  const out = [...(fingers || [])];
  const have = new Set(out.map((f) => f.finger));
  for (const f of saved || []) if (f && f.finger && !have.has(f.finger)) { have.add(f.finger); out.push(f); }
  return out;
}

export const savedCount = (n) => (n === 1 ? "1 fingerprint saved" : n + " fingerprints saved");

// fingers: the merged list; max: the sensor's limit; justSaved: a print finished on this visit of the page.
export function fingerView(fingers, max, justSaved) {
  const n = (fingers || []).length;
  const lim = max || 5;
  if (!n) return {
    title: "Fingerprint", status: null, lead: "Unlock with a touch.",
    primary: "add", addLabel: "Add a fingerprint", addDisabled: false, skipLabel: "Not now",
  };
  const full = n >= lim;
  return {
    title: justSaved ? "Fingerprint saved" : "Fingerprint",
    status: savedCount(n),
    lead: justSaved ? "You can unlock with a touch now. Add another finger if you like, or continue."
      : "Already set up. Add another finger if you like, or continue.",
    primary: "continue",
    addLabel: full ? "Sensor full (" + lim + " max)" : "Add another finger",
    addDisabled: full, skipLabel: null,
  };
}
