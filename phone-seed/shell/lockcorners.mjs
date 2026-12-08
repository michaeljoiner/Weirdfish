// Lock screen corner shortcuts (board #42): what the bottom-left and bottom-right circles do, kept in
// settings.appearance.lockCorners as {left, right}, each one of CORNER_ACTIONS or null (empty: no circle drawn).
// An empty corner draws nothing; touch and hold where it would be and the lock offers the actions (shell/ui/lock.js).
// Both start empty: nothing shows on the lock until the owner adds a shortcut there.

export const CORNER_ACTIONS = ["flashlight", "camera", "voice"];
export const CORNER_SIDES = ["left", "right"];

const one = (v) => (CORNER_ACTIONS.includes(v) ? v : null);

// The stored value, read for the page: anything unknown reads as empty.
export function cornersOf(v) {
  const o = v && typeof v === "object" ? v : {};
  return { left: one(o.left), right: one(o.right) };
}

// A change from POST /api/appearance {lockCorners: {left?, right?}}: a side left out keeps its action, null or ""
// empties it. Returns {value} with the whole new pair, or {error}.
export function mergeCorners(cur, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "lockCorners is {left, right}" };
  const next = cornersOf(cur);
  for (const k of Object.keys(body)) {
    if (!CORNER_SIDES.includes(k)) return { error: "lockCorners sides are left and right" };
    const v = body[k];
    if (v === null || v === "") next[k] = null;
    else if (CORNER_ACTIONS.includes(v)) next[k] = v;
    else return { error: "lockCorners." + k + " is one of " + CORNER_ACTIONS.join(", ") + ", or null" };
  }
  return { value: next };
}
