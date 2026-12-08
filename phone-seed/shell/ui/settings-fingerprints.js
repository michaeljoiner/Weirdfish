// Settings > Security > Fingerprints (fingerprint lane, 2026-11-04). Called by settings.js's loadSecurity with its
// builders. Docs: docs/SECURITY.md (Fingerprints, threat model), docs/FINGERPRINT-BACKEND.md.
//
// - The list: each print with its name and finger, Rename and Delete (both ask for the passcode).
// - Add fingerprint: a full-screen sheet like Touch ID's. Pick the finger, then touch the glowing ring at the bottom
//   again and again; the glyph lights up ridge by ridge as the sensor's stages pass, with coaching for a retry, a second
//   phase for the edges of the finger, and a check when it is stored. Then the print gets a name.
// - Try it: the same sheet without enrolling: every touch says recognized or not (never unlocks anything), with a tally.
// The passcode is asked once per sheet and sent with each request; the server opens a grant in phone-pin that fpjvd
// checks as root before it enrols or deletes.

import { glyph, ring, bindRing, endCapture, retryCapture, FINGERS, FINGER_LABEL } from "./fp-ui.js";

export function fingerprintsCard(h) {
  const { fp, hasPin, verify, raw, row, btn, el, note, toast, haptic, reload } = h;
  return (async () => {
    let fps = null;
    try { fps = await h.api("/api/fingerprints"); } catch (e) { /* old server */ }
    if (h.stale && h.stale()) return;	// a newer reload owns the card (else the list showed every print twice)
    fp.textContent = "";
    const grp = fp.closest && fp.closest(".st-group");
    if (!fps || (!fps.available && !(fps.fingers && fps.fingers.length))) {
      if (grp) grp.hidden = true;
      return;
    }
    if (grp) grp.hidden = false;
    const fingers = fps.fingers || [];
    for (const f of fingers) {
      const r = row(f.name, null, FINGER_LABEL[f.finger] || f.finger);
      const icon = el("img", "fp-row-icon");
      icon.src = "/fp/icon.png"; icon.alt = "";
      r.prepend(icon);
      const acts = el("div");
      acts.style.cssText = "display:flex;gap:8px;align-items:center";
      acts.append(btn("Rename", "", () => {
        const input = el("input", "st-input");
        input.value = f.name;
        input.maxLength = 24;
        acts.textContent = "";
        const ok = btn("Save", "primary", () => {
          const nm = input.value.trim();
          if (!nm || nm === f.name) return reload();
          verify("Current passcode", async (code) => {
            const x = await raw("/api/fingerprints/rename", { finger: f.finger, name: nm, pin: code });
            if (!x.ok) toast(x.data.error || "Could not rename");
            reload();
          });
        });
        acts.append(input, ok);
        input.focus();
      }), btn("Delete", "danger", () => verify("Delete “" + f.name + "”", async (code) => {
        const x = await raw("/api/fingerprints/delete", { finger: f.finger, pin: code });
        if (x.ok) haptic("success");
        toast(x.ok ? "Fingerprint deleted" : x.data.error || "Could not delete");
        reload();
      })));
      r.append(acts);
      fp.append(r);
    }
    const max = fps.max || 5, n = fingers.length;
    // #73: the first tap on Add must always do something. A reader that was not ready when the page loaded (fpjvd and
    // the server's helper start cold, and an answer that is not "available" is not cached) used to leave the button
    // disabled until the page loaded again, so a tap did nothing and a later one worked. Now the button stays live: a
    // tap asks the reader again, with "Checking the reader…" on the button, then opens the passcode pad or says why not.
    let checking = false;
    const add = btn("Add fingerprint", "primary", async () => {
      if (!hasPin) { toast("Set up a passcode first"); return; }
      if (checking) return;
      let ready = fps.available;
      if (!ready) {
        checking = true;
        add.disabled = true;
        add.textContent = "Checking the reader…";
        let again = null;
        try { again = await h.api("/api/fingerprints?fresh=1"); } catch (e) { /* server down */ }
        checking = false;
        add.disabled = false;
        add.textContent = "Add fingerprint";
        ready = !!(again && again.available);
        if (!ready) { toast("The fingerprint reader is not answering" + (again && again.reason ? ": " + again.reason : "") + ". Try again in a moment"); return; }
        if ((again.fingers || []).length >= (again.max || max)) { toast("Up to " + (again.max || max) + " fingerprints"); return; }
      }
      verify("Current passcode", (code) => enrollSheet(code, fingers, h));
    });
    add.disabled = n >= max || !hasPin;
    fp.append(row("Add fingerprint", add, !fps.available ? "The reader is starting: a tap checks it again" :!hasPin ? "Set up a passcode first: it is the backup" : n >= max ? "Up to " + max + " fingerprints" : n + " of " + max + " used"));
    if (n && fps.available) fp.append(row("Try your fingerprint", btn("Try it", "", () => testSheet(h, fps.session)), fps.session ? "Measured session: guided touches" : "Checks a touch without unlocking"));
  })();
}

// ---------- the sheet frame ----------
function sheet(h, onClose) {
  const { el } = h;
  const root = el("div", "fp-sheet");
  const top = el("div", "fp-top");
  const x = el("button", "fp-x", "Cancel");
  top.append(x, el("span"));
  const title = el("h2", "", "");
  const msg = el("div", "fp-msg", "");
  const art = el("div", "fp-art");
  const body = el("div", "fp-body");
  // the content scrolls inside a box that ends above the keep-out: at a large text size (150 to 200%) it is taller than the
  // room there, and a sheet that overflowed put the chips and Continue over the sensor and off the screen (#207)
  const scroll = el("div", "fp-scroll");
  scroll.append(title, msg, art, body);
  root.append(top, scroll);
  document.body.append(root);
  requestAnimationFrame(() => root.classList.add("on"));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    root.classList.remove("on");
    setTimeout(() => root.remove(), 260);
    onClose && onClose();
  };
  x.onclick = () => close();
  return { root, title, msg, art, body, x, close, get closed() { return closed; } };
}
const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).catch(() => {});

// ---------- add a fingerprint ----------
// Also first-boot setup's Fingerprint step (setup.js, #346), with its own h.
export function enrollSheet(code, fingers, h) {
  const { el, raw, haptic, toast, reload } = h;
  const taken = new Set(fingers.map((f) => f.finger));
  let finger = (FINGERS.find(([k]) => !taken.has(k)) || [])[0];
  let r = null, unbind = null, idle = 0, onEv = null;
  const cleanup = () => {
    window.removeEventListener("phone-event", onEv);
    clearTimeout(idle);
    if (unbind) unbind();
    if (r) r.remove();
    endCapture();
  };
  const s = sheet(h, () => { cleanup(); post("/api/fingerprints/cancel"); reload(); });

  // 1. which finger
  s.title.textContent = "Which finger?";
  s.msg.textContent = "Pick the finger you will use. You can add up to five.";
  const g = glyph(Math.round(window.innerWidth * 0.42));
  g.set(0);
  s.art.append(el("div", "fp-halo"), g.el, el("div", "fp-check"));
  const chips = el("div", "fp-chips");
  for (const [k, label] of FINGERS.slice(0, 6)) {
    const c = el("button", "fp-chip" + (k === finger ? " sel" : ""), label);
    c.disabled = taken.has(k);
    c.onclick = () => { finger = k; chips.querySelectorAll(".fp-chip").forEach((b) => b.classList.toggle("sel", b === c)); };
    chips.append(c);
  }
  const acts = el("div", "fp-actions");
  const go = el("button", "fp-btn primary", "Continue");
  go.onclick = () => start();
  acts.append(go);
  s.body.append(chips, acts);

  // 2. the touches
  let stage = 0, of = 0, edges = false, retries = 0;
  const bar = el("div", "fp-bar"), fill = el("i");
  bar.append(fill);
  const count = el("div", "fp-count", "");
  const say = (title, text, warn) => { if (title != null) s.title.textContent = title; s.msg.textContent = text; s.msg.classList.toggle("warn", !!warn); };
  const LIFT = ["Lift your finger, then touch again.", "Again. Move it a little each time.", "Keep going: lift and touch.", "Good. Lift and touch again."];
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => fail("The sensor stopped answering."), 70000); };
  async function start() {
    s.body.textContent = "";
    s.body.append(bar, count);
    stage = 0; of = 0; edges = false; retries = 0;
    g.set(0);
    s.art.classList.remove("done");
    fill.style.width = "0";
    count.textContent = "";
    say("Place your finger", "Rest your finger on the ring at the bottom of the screen until you feel a tap.");
    if (!r) {
      r = ring({ parent: document.body });
      unbind = bindRing(s.root, r, post, () => !s.closed);
    }
    r.show();
    if (r.fx.progress) r.fx.progress(0);                  // v3: the progress ring around the sensor
    onEv = (e) => handle(e.detail);
    window.addEventListener("phone-event", onEv);
    arm();
    // a request that fails outright (the server restarting) says so at once, not after the 70 s idle timer (#73)
    let x;
    try { x = await raw("/api/fingerprints/enroll", { finger, pin: code }); }
    catch (e) { x = { ok: false, data: { error: "Could not reach the phone's server" } }; }
    if (!x.ok) fail((x.data && x.data.error) || "Could not start");
  }
  function handle(ev) {
    if (!ev || s.closed) return;
    if (ev.type === "fingerprint-captured") { endCapture(); if (r) r.captured(); return; }
    if (ev.type !== "fingerprint-enroll") return;
    endCapture();
    arm();
    if (ev.ok === false) return fail(/PIN/.test(ev.error || "") ? "The passcode check ran out. Try again." : ev.error || "Could not start");
    if (ev.of) of = ev.of;
    const res = ev.result;
    if (res === "enroll-stage-passed" || res === "enroll-completed") {
      stage = res === "enroll-completed" ? of : Math.min(ev.stage || stage + 1, of || Infinity);
      const p = of ? Math.min(1, stage / of) : 0;
      g.set(p, { animate: true });
      if (r) { r.pulse("stage"); r.release(); if (r.fx.progress) r.fx.progress(p); }   // bloom, ring fills, print returns
      fill.style.width = (p * 100).toFixed(1) + "%";
      count.textContent = of ? stage + " of " + of : "";
      s.art.classList.remove("bump"); void s.art.offsetWidth; s.art.classList.add("bump");
      if (res === "enroll-completed") return done();
      retries = 0;
      if (!edges && p >= 0.6) {
        edges = true;
        say("Now the edges", "Adjust your grip: touch with the sides and the tip of your finger.");
      } else say(null, edges ? "Lift, then touch with another edge." : LIFT[stage % LIFT.length]);
      return;
    }
    if (res === "enroll-retry-scan" || res === "enroll-remove-and-retry" || res === "enroll-finger-not-centered" || res === "enroll-swipe-too-short") {
      retries++;
      if (r) r.pulse("miss");                             // red ring and shake at the sensor (the server buzzes)
      s.art.classList.remove("nudge"); void s.art.offsetWidth; s.art.classList.add("nudge");
      // remove-and-retry: the sensor already has that part of the finger (TA code 5200/5201, "enroll duplicate")
      say(null, res === "enroll-remove-and-retry"
        ? (edges ? "That part is already added. Tilt your finger so its side or tip touches the ring." : "Move your finger a little between touches.")
        : retries >= 3 ? "Cover the whole ring and press a little firmer." : "Hold still until you feel the tap.", true);
      return;
    }
    if (res === "enroll-data-full") return fail("The sensor is full: delete a fingerprint first.");
    if (ev.done) return fail(res === "enroll-failed" ? "The fingerprint could not be finished. Try again." : "The sensor stopped.");
  }
  function done() {
    cleanup();
    if (h.onSaved) h.onSaved(finger);                    // the welcome flow's "Fingerprint saved" (#17); Settings has none

    s.art.classList.add("done");
    say("Fingerprint added", "Use it to unlock the phone. After a restart, and every few hours, the passcode is still asked.");
    s.x.textContent = "";
    s.body.textContent = "";
    const name = el("input", "fp-name");
    name.maxLength = 24;
    name.value = FINGER_LABEL[finger] || "Fingerprint";
    name.setAttribute("aria-label", "Name");
    const a = el("div", "fp-actions"), ok = el("button", "fp-btn primary", "Done");
    ok.onclick = async () => {
      const nm = name.value.trim();
      if (nm) {
        const x = await raw("/api/fingerprints/rename", { finger, name: nm, pin: code });
        if (!x.ok) toast(x.data.error || "Saved without the name");
      }
      s.close();
    };
    a.append(ok);
    s.body.append(name, a);
  }
  function fail(text) {
    cleanup();
    r = null; unbind = null;
    s.art.classList.remove("done");
    say("Couldn’t add the fingerprint", text, true);
    s.body.textContent = "";
    const a = el("div", "fp-actions"), again = el("button", "fp-btn primary", "Try again"), no = el("button", "fp-btn", "Cancel");
    again.onclick = () => { post("/api/fingerprints/cancel"); setTimeout(start, 400); };
    no.onclick = () => s.close();
    a.append(again, no);
    s.body.append(a);
  }
}

// ---------- try it ----------
// guide {same, other}: the owner's measured session (owner-session.sh): `same` touches with the enrolled finger, then
// `other` with a finger that is not enrolled; the sheet says which and counts down. Decided touches only (a retry or an
// unclear frame does not use one up).
function testSheet(h, guide) {
  const { el, raw, haptic } = h;
  let onEv = null, unbind = null, r = null, flash = 0;
  const s = sheet(h, () => { window.removeEventListener("phone-event", onEv); if (unbind) unbind(); if (r) r.remove(); endCapture(); post("/api/fingerprints/test/stop"); });
  s.x.textContent = "Done";
  s.title.textContent = "Try your fingerprint";
  s.msg.textContent = "Touch the ring. Nothing is unlocked here; misses still count toward the passcode at the next unlock.";
  const g = glyph(Math.round(window.innerWidth * 0.42));
  g.set(0);
  s.art.append(el("div", "fp-halo"), g.el);
  const tally = el("div", "fp-tally"), last = el("div", "fp-count", "");
  const n = { yes: 0, no: 0, unclear: 0 };
  let decided = 0;
  const step = () => {
    if (!guide) return;
    if (decided < guide.same) { s.title.textContent = "Same finger: " + (decided + 1) + " of " + guide.same; return; }
    if (decided < guide.same + guide.other) { s.title.textContent = "Another finger: " + (decided - guide.same + 1) + " of " + guide.other; return; }
    s.title.textContent = "All done, thank you";
    s.msg.textContent = "Tap Done, then lock the phone. The next unlock asks for the passcode once (the wrong finger used up the 5 misses); after that the finger unlocks.";
  };
  if (guide) {
    s.msg.textContent = "Use the finger you just added. Lift fully between touches.";
    step();
  }
  const draw = () => { tally.innerHTML = ""; for (const [k, label] of [["yes", "Recognized"], ["no", "Not recognized"], ["unclear", "Unclear"]]) { const sp = el("span", "", label + " "); sp.append(el("b", "", String(n[k]))); tally.append(sp); } };
  draw();
  s.body.append(tally, last);
  r = ring({ parent: document.body });
  unbind = bindRing(s.root, r, post, () => !s.closed);
  r.show();
  onEv = (e) => {
    const ev = e.detail;
    if (!ev || s.closed) return;
    if (ev.type === "fingerprint-captured") { endCapture(); r.captured(); return; }
    if (ev.type !== "fingerprint-test") return;
    endCapture();
    clearTimeout(flash);
    if (ev.result === "verify-match" || ev.result === "verify-no-match") decided++;
    if (ev.result === "verify-match") {
      n.yes++;
      g.recolor(null); g.set(1, { animate: true });
      r.pulse("match");
      s.msg.textContent = "Recognized";
      flash = setTimeout(() => { g.set(0, { animate: true }); }, 900);
    } else if (ev.result === "verify-no-match") {
      n.no++;
      r.pulse("miss");
      s.art.classList.remove("nudge"); void s.art.offsetWidth; s.art.classList.add("nudge");
      s.msg.textContent = "Not recognized";
    } else if (ev.result === "verify-retry-scan" || ev.result === "verify-remove-and-retry") {
      if (retryCapture(post, r, { maxRetries: 2, delayMs: 60 })) return;
      n.unclear++;
      s.msg.textContent = "Touch again and hold still";
      r.release();
    } else if (ev.done) {
      r.release();
      s.msg.textContent = "The sensor stopped. Close and try again.";
    }
    if (ev.ms) last.textContent = "Last touch: " + ev.ms + " ms to the answer";
    draw();
    if (guide) {
      step();
      if (decided === guide.same) { haptic("success"); s.msg.textContent = "Now switch to a finger you did not add (another hand works)."; }
    }
  };
  window.addEventListener("phone-event", onEv);
  raw("/api/fingerprints/test", {}).then((x) => { if (!x.ok) s.msg.textContent = x.data.error || "Could not start"; });
}
