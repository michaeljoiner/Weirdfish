// Calculator (ui lane, board #57, issue #984). A pocket calculator in the iOS manner: AC/C, +/−, %, the four operations
// with the usual precedence (2 + 3 × 4 = 14), = repeats the last operation, results rounded to 15 significant digits (as many as
// can be typed; 12 turned 1234567890123 + 1 into ...120, #149), which still shows 0.1 + 0.2 as 0.3. Swipe left or right on the number to delete its last digit; a long press on it copies it.

const { haptic, api, toast } = window.PK;
const post = (p, body) => api(p, { body });
const $ = (id) => document.getElementById(id);
const S = { tokens: [], cur: "0", fresh: true, lastOp: null, op: null };     // tokens: [num, op, num, op, ...]
const PREC = { "+": 1, "-": 1, "*": 2, "/": 2 };
const SYM = { "+": "+", "-": "−", "*": "×", "/": "÷" };
// whole numbers up to 15 digits stay exact (1234567890123 + 1); anything else is cut to 12 digits, which hides float noise (0.1 + 0.2)
const round = (x) => (!Number.isFinite(x) ? x : Number.isInteger(x) && Math.abs(x) < 1e15 ? x : parseFloat(x.toPrecision(12)));

function evaluate(tokens) {
  const out = [], ops = [];
  const apply = () => { const o = ops.pop(), b = out.pop(), a = out.pop(); out.push(o === "+" ? a + b : o === "-" ? a - b : o === "*" ? a * b : a / b); };
  for (const t of tokens) {
    if (typeof t === "number") out.push(t);
    else { while (ops.length && PREC[ops[ops.length - 1]] >= PREC[t]) apply(); ops.push(t); }
  }
  while (ops.length) apply();
  return round(out[0]);
}
function format(s) {
  if (s === "Error") return s;
  if (typeof s === "number") {
    if (!Number.isFinite(s)) return "Error";
    if (Math.abs(s) >= 1e15 || (s !== 0 && Math.abs(s) < 1e-9)) return s.toExponential(6).replace(/\.?0+e/, "e");
    s = String(s);
  }
  const neg = s.startsWith("-"), body = neg ? s.slice(1) : s;
  const [i, f] = body.split(".");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "−" : "") + grouped + (f !== undefined ? "." + f : "");
}
function render() {
  const out = $("out");
  out.textContent = format(S.cur);
  // shrink to fit the width
  out.style.transform = "";
  const w = out.parentNode.clientWidth - 16, sw = out.scrollWidth;
  if (sw > w) out.style.transform = "scale(" + (w / sw).toFixed(3) + ")";
  $("expr").textContent = S.tokens.map((t) => (typeof t === "number" ? format(t) : SYM[t])).join(" ");
  $("clear").textContent = S.cur !== "0" && !S.fresh ? "C" : "AC";
  for (const b of document.querySelectorAll(".op")) b.classList.toggle("on", S.op === b.dataset.k && S.fresh);
}
function digit(k) {
  if (S.cur === "Error") S.cur = "0";
  if (S.fresh) { S.cur = k === "." ? "0." : k; S.fresh = false; S.op = null; return; }
  if (k === "." && S.cur.includes(".")) return;
  if (S.cur.replace(/[-.]/g, "").length >= 15) return;
  S.cur = S.cur === "0" && k !== "." ? k : S.cur === "-0" && k !== "." ? "-" + k : S.cur + k;
}
function operator(o) {
  if (S.cur === "Error") return;
  if (S.fresh && S.op) { S.tokens[S.tokens.length - 1] = o; S.op = o; return; }      // change of mind: the last operator
  S.tokens.push(Number(S.cur), o);
  // show what is known so far (the higher precedence part only folds when the next operator allows)
  const lowOps = S.tokens.slice(0, -1);
  if (PREC[o] === 1) S.cur = String(evaluate(lowOps));
  S.op = o; S.fresh = true; S.lastOp = null;
}
function equals() {
  if (S.cur === "Error") return;
  if (S.tokens.length) {
    const b = Number(S.cur), o = S.tokens[S.tokens.length - 1];
    const r = evaluate([...S.tokens, b]);
    S.lastOp = [o, b];
    S.cur = Number.isFinite(r) ? String(r) : "Error";
    S.tokens = [];
  } else if (S.lastOp) {                                     // = again repeats the last operation
    const r = evaluate([Number(S.cur), S.lastOp[0], S.lastOp[1]]);
    S.cur = Number.isFinite(r) ? String(r) : "Error";
  }
  S.fresh = true; S.op = null;
}
function press(k) {
  if (/^[0-9.]$/.test(k)) digit(k);
  else if (k in PREC) operator(k);
  else if (k === "=") equals();
  else if (k === "clear") { if ($("clear").textContent === "C") { S.cur = "0"; S.fresh = true; } else { S.tokens = []; S.cur = "0"; S.fresh = true; S.op = null; S.lastOp = null; } }
  // ± right after an operator starts the next number as −0 (iOS); it negated the shown first operand and the next
  // digit was appended to it, so 5 + ± 3 = gave −48 (#149)
  else if (k === "neg" && S.fresh && S.op) { S.cur = "-0"; S.fresh = false; }
  else if (k === "neg") { if (S.cur !== "0" && S.cur !== "Error") { S.cur = S.cur.startsWith("-") ? S.cur.slice(1) : "-" + S.cur; if (S.fresh) S.fresh = false; } }
  else if (k === "%") {
    if (S.cur === "Error") return;
    const v = Number(S.cur), prev = S.tokens.length ? evaluate(S.tokens.slice(0, -1)) : null, o = S.tokens[S.tokens.length - 1];
    S.cur = String(round(prev != null && (o === "+" || o === "-") ? prev * v / 100 : v / 100));    // 200 + 10% = 220
    S.fresh = false;
  }
  render();
}
$("keys").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; haptic("tick"); press(b.dataset.k); });
// a sideways swipe on the number deletes its last digit; a long press copies it
(() => {
  const d = document.querySelector(".disp");
  let x0 = null;
  const lp = PK.longPress(d, async () => {
    const text = String(S.cur);
    try { const r = await post("/api/shots/clip", { text }); if (r && r.ok === false) toast("Could not copy"); } catch { toast("Could not copy"); }     // success: the system Copied chip (#198)
  }, { haptic: "press" });
  d.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  d.addEventListener("touchmove", (e) => { if (x0 != null && Math.abs(e.touches[0].clientX - x0) > 12) lp.cancel(); }, { passive: true });
  d.addEventListener("touchend", (e) => {
    lp.cancel();
    if (x0 == null || lp.held) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 40 && !S.fresh && S.cur !== "Error") { haptic("tick"); S.cur = S.cur.length > 1 && !(S.cur.length === 2 && S.cur.startsWith("-")) ? S.cur.slice(0, -1) : "0"; render(); }
  }, { passive: true });
})();
document.addEventListener("keydown", (e) => {
  const k = { Enter: "=", Escape: "clear", Backspace: null, x: "*", X: "*" }[e.key] ?? e.key;
  if (e.key === "Backspace") { if (!S.fresh) { S.cur = S.cur.length > 1 ? S.cur.slice(0, -1) : "0"; render(); } return; }
  if (/^[0-9.+\-*/=%]$/.test(k) || k === "clear") press(k);
});
window.__calc = { press, state: () => ({ ...S }) };     // for the harness
render();
