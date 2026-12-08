// Settings > Security > App lock. Called by settings.js's loadSecurity with its builders (the same helper object as
// settings-fingerprints.js). Opening a locked app asks for the fingerprint or passcode ("Confirm it's you" sheet).
//
// Flipping a toggle first asks the sheet (POST /api/auth/confirm, reason "Change app lock"), then sends the single-use
// token with POST /api/security/applock. If the owner does not confirm, the toggle goes back and a short toast says why.

const WHY = {
  cancel: "Cancelled",
  timeout: "Timed out, try again",
  "no-passcode": "Set up a passcode first",
  rate: "Too many requests, try again in a minute",
  unavailable: "The confirm sheet is not available",
};

export function appLockCard(h) {
  const { al, row, el, note, toast, haptic, api, raw } = h;
  return (async () => {
    let apps = null, locked = null;
    try { apps = await api("/api/apps"); } catch (e) { /* old server */ }
    try { const r = await api("/api/security/applock"); locked = new Set(r.apps || []); } catch (e) { /* old server */ }
    if (h.stale && h.stale()) return;	// a newer reload owns the card
    al.textContent = "";
    if (!Array.isArray(apps) || !locked) { note(al, "App lock is unavailable"); return; }
    al.append(row("", null, "Opening these apps asks for your fingerprint or passcode, until the phone locks again"));
    // built-in targets (browser, terminal, files, settings) open by "target", which app lock does not guard: not listed
    const list = apps.filter((a) => a && a.id && a.name && !a.target).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (!list.length) { note(al, "No apps"); return; }
    for (const a of list) {
      const key = a.desktop ? a.id : "app:" + a.id;
      const r = row(a.name, switchFor(key, a), null);
      r.prepend(badge(a));
      al.append(r);
    }

    function switchFor(key, a) {
      const t = el("button", "switch" + (locked.has(key) ? " on" : ""));
      t.setAttribute("aria-pressed", String(locked.has(key)));
      t.setAttribute("aria-label", "Lock " + a.name);
      let busy = false;
      const show = (on) => { t.classList.toggle("on", on); t.setAttribute("aria-pressed", String(on)); };
      t.onclick = async () => {
        if (busy) return;
        busy = true;
        const was = locked.has(key), next = !was;
        show(next);
        haptic("click");
        try {
          const c = await raw("/api/auth/confirm", { reason: "Change app lock" });
          if (!c.data.confirmed) { toast(why(c)); show(was); return; }
          const body = a.desktop ? { desktop: a.id.slice(8) } : { app: a.id };
          const x = await raw("/api/security/applock", { ...body, on: next, token: c.data.token });
          if (!x.ok) { toast(x.data.error === "confirm first" ? "Could not confirm, try again" : x.data.error || "Could not change app lock"); show(was); return; }
          if (next) locked.add(key); else locked.delete(key);
          haptic("success");
        } catch (e) {
          toast(WHY.unavailable);
          show(was);
        } finally {
          busy = false;
        }
      };
      return t;
    }

    function why(c) {
      const code = c.data.reason || (c.status === 429 ? "rate" : "");
      return WHY[code] || (c.ok ? WHY.cancel : c.data.error || WHY.unavailable);
    }
  })();
}

// The app's icon as on the home grid (GET /api/appicon), a letter tile when there is none.
function badge(a) {
  const b = document.createElement("span");
  b.className = "st-appicon";
  const letter = () => { b.textContent = (a.name || "?").trim().charAt(0).toUpperCase() || "?"; };
  const img = new Image();
  img.alt = "";
  img.onerror = () => { img.remove(); letter(); };
  img.src = "/api/appicon?app=" + encodeURIComponent(a.id) + "&size=96";
  b.append(img);
  return b;
}
