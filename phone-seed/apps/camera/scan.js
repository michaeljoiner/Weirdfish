// Document scanning in the Camera (ui lane, board #81, parity C29; docs/CAMERA.md "Scan"). In Scan mode the shutter
// takes a normal still (it stays in Photos as any photo does); this file then opens it in an editor: the page's corners
// are found (the largest bright region, its four extreme corners; drag them to fix), the page is cut out and made flat
// (a perspective warp), and cleaned up: Document (the paper evened out to white, ink kept dark), Gray or Color. Keep adds
// the page; pages gather at the bottom ("2 pages, Save PDF"), and Save writes one PDF with every page to
// ~/Documents/Scans (POST /api/photos/scan, shell/photos.mjs). No library: the edges, the warp and the PDF are below.
(() => {
  const $ = (id) => document.getElementById(id);
  const { el, toast, haptic, api } = window.PK;
  const pages = [];             // {jpeg: Uint8Array, w, h}
  let ed = null;                // the open editor: {img, quad:[[x,y]x4] in image px, filter}

  // ---- finding the page ----
  // A small grey copy; Otsu's threshold; the largest bright region (the paper); its corners as the extreme points
  // along the two diagonals. Not found (under 15% of the frame): the frame with a margin.
  function findQuad(img) {
    const S = 240, k = S / Math.max(img.width, img.height), w = Math.max(8, Math.round(img.width * k)), h = Math.max(8, Math.round(img.height * k));
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true }); x.drawImage(img, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h), hist = new Array(256).fill(0);
    for (let i = 0; i < w * h; i++) { const v = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000 | 0; g[i] = v; hist[v]++; }
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, th = 128;
    for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = w * h - wB; if (!wF) break; sB += t * hist[t];
      const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF); if (v > best) { best = v; th = t; } }
    const seen = new Uint8Array(w * h); let bestPts = null;
    for (let s = 0; s < w * h; s++) {
      if (seen[s] || g[s] <= th) continue;
      const pts = [], q = [s]; seen[s] = 1;
      while (q.length) { const p = q.pop(); pts.push(p); const px = p % w, py = (p / w) | 0;
        for (const n of [px > 0 ? p - 1 : -1, px < w - 1 ? p + 1 : -1, py > 0 ? p - w : -1, py < h - 1 ? p + w : -1]) if (n >= 0 && !seen[n] && g[n] > th) { seen[n] = 1; q.push(n); } }
      if (!bestPts || pts.length > bestPts.length) bestPts = pts;
    }
    const fallback = () => { const m = 0.08; return [[m, m], [1 - m, m], [1 - m, 1 - m], [m, 1 - m]].map(([a, b]) => [a * img.width, b * img.height]); };
    if (!bestPts || bestPts.length < w * h * 0.15) return fallback();
    let tl = null, tr = null, br = null, bl = null;
    for (const p of bestPts) { const px = p % w, py = (p / w) | 0, s1 = px + py, s2 = px - py;
      if (!tl || s1 < tl[2]) tl = [px, py, s1]; if (!br || s1 > br[2]) br = [px, py, s1];
      if (!tr || s2 > tr[2]) tr = [px, py, s2]; if (!bl || s2 < bl[2]) bl = [px, py, s2]; }
    return [tl, tr, br, bl].map(([px, py]) => [(px + 0.5) / k, (py + 0.5) / k]);
  }

  // ---- making it flat ----
  // The homography taking the output rectangle to the four corners (solved as 8 linear equations), then every output pixel
  // sampled from the photo (bilinear).
  function homography(src, dst) {           // maps dst points to src points
    const A = [], b = [];
    for (let i = 0; i < 4; i++) { const [x, y] = dst[i], [u, v] = src[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u); A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v); }
    for (let c = 0; c < 8; c++) {          // Gaussian elimination with partial pivoting
      let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = 0; r < 8; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
    }
    return b.map((v, i) => v / A[i][i]);
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function warp(img, quad, maxSide = 2000) {
    let W = Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2])), H = Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2]));
    const k = Math.min(1, maxSide / Math.max(W, H)); W = Math.max(8, Math.round(W * k)); H = Math.max(8, Math.round(H * k));
    const sc = document.createElement("canvas"); sc.width = img.width; sc.height = img.height;
    const sx = sc.getContext("2d", { willReadFrequently: true }); sx.drawImage(img, 0, 0);
    const S = sx.getImageData(0, 0, img.width, img.height), sd = S.data, sw = img.width, sh = img.height;
    const m = homography(quad, [[0, 0], [W, 0], [W, H], [0, H]]);
    const out = new ImageData(W, H), od = out.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const z = m[6] * x + m[7] * y + 1, u = (m[0] * x + m[1] * y + m[2]) / z, v = (m[3] * x + m[4] * y + m[5]) / z;
      const x0 = Math.max(0, Math.min(sw - 2, u | 0)), y0 = Math.max(0, Math.min(sh - 2, v | 0)), fx = Math.min(1, Math.max(0, u - x0)), fy = Math.min(1, Math.max(0, v - y0));
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4, o = (y * W + x) * 4;
      for (let ch = 0; ch < 3; ch++) od[o + ch] = (sd[i00 + ch] * (1 - fx) + sd[i10 + ch] * fx) * (1 - fy) + (sd[i01 + ch] * (1 - fx) + sd[i11 + ch] * fx) * fy;
      od[o + 3] = 255;
    }
    return out;
  }
  // ---- cleaning it up ----
  // Document: each pixel divided by the paper's local brightness (a blurred small copy), so shadows and a yellow light
  // even out to white and the ink stays dark; then a little contrast. Gray: the same without the evening. Color: as is.
  function clean(im, filter) {
    if (filter === "color") return im;
    const { width: W, height: H, data: d } = im;
    const gray = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) gray[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
    let bg = null;
    if (filter === "document") {
      const s = 16, bw = Math.ceil(W / s), bh = Math.ceil(H / s), small = new Float32Array(bw * bh);
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {     // the brightest of each cell: the paper there
        let mx = 0; for (let y = by * s; y < Math.min(H, by * s + s); y += 2) for (let x = bx * s; x < Math.min(W, bx * s + s); x += 2) mx = Math.max(mx, gray[y * W + x]);
        small[by * bw + bx] = mx; }
      const blur = new Float32Array(bw * bh);
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) { let t = 0, n = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = by + dy, xx = bx + dx; if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) { t += small[yy * bw + xx]; n++; } }
        blur[by * bw + bx] = t / n; }
      bg = (x, y) => Math.max(40, blur[Math.min(bh - 1, (y / s) | 0) * bw + Math.min(bw - 1, (x / s) | 0)]);
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let v = gray[i];
      if (bg) { v = Math.min(255, v / bg(x, y) * 255); v = v > 235 ? 255 : Math.max(0, (v - 40) * 255 / 195); }     // paper to white, ink darker
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
    }
    return im;
  }

  // ---- the PDF: one page per scan, each a JPEG (DCTDecode), sized to a US letter width ----
  function pdf(list) {
    const enc = new TextEncoder(), parts = [], offs = [];
    let len = 0;
    const put = (x) => { const b = typeof x === "string" ? enc.encode(x) : x; parts.push(b); len += b.length; };
    const obj = (n, body) => { offs[n] = len; put(n + " 0 obj\n"); for (const b of [].concat(body)) put(b); put("\nendobj\n"); };
    put("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    const n = list.length, kids = list.map((_, i) => (3 + i * 3) + " 0 R").join(" ");
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, "<< /Type /Pages /Kids [" + kids + "] /Count " + n + " >>");
    list.forEach((p, i) => {
      const pg = 3 + i * 3, im = pg + 1, ct = pg + 2, W = 612, H = Math.round(612 * p.h / p.w);
      obj(pg, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /XObject << /Im0 " + im + " 0 R >> >> /Contents " + ct + " 0 R >>");
      obj(im, ["<< /Type /XObject /Subtype /Image /Width " + p.w + " /Height " + p.h + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + p.jpeg.length + " >>\nstream\n", p.jpeg, "\nendstream"]);
      const c = "q " + W + " 0 0 " + H + " 0 0 cm /Im0 Do Q";
      obj(ct, "<< /Length " + c.length + " >>\nstream\n" + c + "\nendstream");
    });
    const xref = len, count = 3 + n * 3;
    put("xref\n0 " + count + "\n0000000000 65535 f \n");
    for (let i = 1; i < count; i++) put(String(offs[i]).padStart(10, "0") + " 00000 n \n");
    put("trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
    const out = new Uint8Array(len); let o = 0; for (const b of parts) { out.set(b, o); o += b.length; }
    return out;
  }

  // ---- the editor ----
  const box = el("div", { id: "scan", class: "scan", hidden: true, role: "dialog", "aria-label": "Scan" });
  const stage = el("div", { class: "sc-stage" }), cv = el("canvas", { class: "sc-img" }), svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "sc-quad");
  const poly = document.createElementNS("http://www.w3.org/2000/svg", "polygon"); svg.append(poly);
  const handles = [0, 1, 2, 3].map((i) => el("div", { class: "sc-h", "aria-label": ["Top left", "Top right", "Bottom right", "Bottom left"][i] + " corner", role: "slider", tabindex: "0" }));
  stage.append(cv, svg, ...handles);
  const seg = el("div", { class: "pk-seg sc-filter", role: "tablist" });
  const FILTERS = [["document", "Document"], ["gray", "Gray"], ["color", "Color"]];
  const out = el("canvas", { class: "sc-out", hidden: true });
  const bar = el("div", { class: "sc-bar" });
  const retake = el("button", { class: "pk-btn", text: "Retake" }), keep = el("button", { class: "pk-btn pk-primary", text: "Keep scan" });
  bar.append(retake, keep);
  box.append(el("div", { class: "sc-top" }, el("b", { text: "Drag the corners to the page's edges" })), stage, out, seg, bar);
  document.body.append(box);
  // above the lens buttons in the viewfinder, where the QR chip sits in Photo mode (it does not run in Scan mode)
  const tray = el("button", { id: "scan-tray", class: "sc-tray", hidden: true });
  ($("finder") || document.body).append(tray);

  let fit = { k: 1, ox: 0, oy: 0 };
  function layout() {
    if (!ed) return;
    const r = stage.getBoundingClientRect(), k = Math.min(r.width / ed.img.width, r.height / ed.img.height);
    fit = { k, ox: (r.width - ed.img.width * k) / 2, oy: (r.height - ed.img.height * k) / 2 };
    cv.width = Math.round(ed.img.width * k); cv.height = Math.round(ed.img.height * k);
    cv.style.left = fit.ox + "px"; cv.style.top = fit.oy + "px";
    cv.getContext("2d").drawImage(ed.img, 0, 0, cv.width, cv.height);
    svg.setAttribute("width", r.width); svg.setAttribute("height", r.height);
    paintQuad();
  }
  function paintQuad() {
    const pts = ed.quad.map(([x, y]) => [fit.ox + x * fit.k, fit.oy + y * fit.k]);
    poly.setAttribute("points", pts.map((p) => p.join(",")).join(" "));
    handles.forEach((hd, i) => { hd.style.left = pts[i][0] + "px"; hd.style.top = pts[i][1] + "px"; });
  }
  handles.forEach((hd, i) => {
    hd.addEventListener("pointerdown", (e) => {
      e.preventDefault(); hd.setPointerCapture(e.pointerId); haptic("tick");
      const r = stage.getBoundingClientRect();
      const move = (ev) => { ed.quad[i] = [Math.max(0, Math.min(ed.img.width, (ev.clientX - r.left - fit.ox) / fit.k)), Math.max(0, Math.min(ed.img.height, (ev.clientY - r.top - fit.oy) / fit.k))]; paintQuad(); };
      const up = () => { hd.removeEventListener("pointermove", move); hd.removeEventListener("pointerup", up); hd.removeEventListener("pointercancel", up); };
      hd.addEventListener("pointermove", move); hd.addEventListener("pointerup", up); hd.addEventListener("pointercancel", up);
    });
  });
  function paintSeg() {
    seg.textContent = "";
    for (const [id, name] of FILTERS) seg.append(el("button", { class: ed.filter === id ? "pk-on" : "", text: name, onclick: () => { haptic("tick"); ed.filter = id; paintSeg(); } }));
  }
  async function open(src) {
    const img = new Image();
    img.src = src;
    try { await img.decode(); } catch { toast("Could not open the photo for scanning"); return false; }
    ed = { img, quad: findQuad(img), filter: "document" };
    box.hidden = false;
    paintSeg();
    requestAnimationFrame(layout);
    return true;
  }
  function close() { box.hidden = true; ed = null; }
  retake.onclick = () => { haptic("tick"); close(); };
  keep.onclick = async () => {
    if (!ed) return;
    haptic("click");
    keep.disabled = true; keep.textContent = "Working…";
    await new Promise((r) => setTimeout(r, 30));
    const im = clean(warp(ed.img, ed.quad), ed.filter);
    out.width = im.width; out.height = im.height;
    out.getContext("2d").putImageData(im, 0, 0);
    const blob = await new Promise((ok) => out.toBlob(ok, "image/jpeg", 0.85));
    pages.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), w: im.width, h: im.height });
    keep.disabled = false; keep.textContent = "Keep scan";
    close(); paintTray();
    toast(pages.length === 1 ? "Page kept. Scan another or Save" : pages.length + " pages");
  };
  function paintTray() {
    tray.hidden = !pages.length || !document.body.classList.contains("scanmode");
    tray.textContent = pages.length + (pages.length === 1 ? " page" : " pages") + " · Save PDF";
  }
  tray.onclick = async () => {
    if (!pages.length) return;
    haptic("click");
    const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
    const name = "Scan " + d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + "." + p2(d.getMinutes());
    tray.disabled = true;
    let r = null;
    try { r = await fetch("/api/photos/scan?name=" + encodeURIComponent(name) + "&kind=pdf", { method: "POST", headers: { "Content-Type": "application/pdf" }, body: pdf(pages) }).then((x) => x.json()); } catch { r = null; }
    tray.disabled = false;
    if (!r || !r.ok) { toast((r && r.error) || "Could not save the scan"); return; }
    haptic("success");
    pages.length = 0; paintTray();
    toast("Saved " + r.name + " in Documents, Scans");
  };
  window.addEventListener("resize", () => { if (ed) layout(); });
  window.cameraScan = { open, close, isOpen: () => !!ed, pages: () => pages.length, _test: { findQuad, homography, pdf, clean, warp, state: () => ed && { quad: ed.quad.map((p) => p.map(Math.round)), filter: ed.filter } } };
})();
