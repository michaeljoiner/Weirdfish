// Soft blur in plain JavaScript for the frosted search backdrop (search.js) and the blurred wallpaper copies
// (customize.js). WebKitGTK ignores the canvas 2D `filter` and scales canvases and backgrounds without
// smoothing on this phone, so every resampling step is done here on pixels:
//   1. draw the source at 4x the small size (one drawImage, any aliasing is averaged away next),
//   2. average each 4x4 block down to the small size,
//   3. three box blur passes (close to a Gaussian),
//   4. bilinear upscale to the output size, so what the page then stretches is only 2x or 3x of an
//      already smooth picture.
// Runs once per pull or wallpaper; a 60x134 blur with a 180x402 output takes about 1 ms.

// Blur `draw(ctx, w, h)`'s picture into a canvas of outW x outH. `sw` x `sh` is the small working size
// (smaller = softer), r the box radius in small pixels. `out` is reused when given.
export function frost(draw, sw, sh, outW, outH, r = 2, out = null) {
  const big = document.createElement("canvas");
  big.width = sw * 4; big.height = sh * 4;
  const bg = big.getContext("2d", { willReadFrequently: true });
  if (!bg) return null;
  draw(bg, big.width, big.height);
  const src = bg.getImageData(0, 0, big.width, big.height).data;
  let a = new Float32Array(sw * sh * 3);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let rr = 0, gg = 0, bb = 0;
      for (let dy = 0; dy < 4; dy++) {
        let p = ((y * 4 + dy) * big.width + x * 4) * 4;
        for (let dx = 0; dx < 4; dx++, p += 4) { rr += src[p]; gg += src[p + 1]; bb += src[p + 2]; }
      }
      const q = (y * sw + x) * 3;
      a[q] = rr / 16; a[q + 1] = gg / 16; a[q + 2] = bb / 16;
    }
  }
  let b = new Float32Array(a.length);
  for (let pass = 0; pass < 3; pass++) {
    boxH(a, b, sw, sh, r);
    boxV(b, a, sw, sh, r);
  }
  const c = out || document.createElement("canvas");
  if (c.width !== outW) c.width = outW;
  if (c.height !== outH) c.height = outH;
  const g = c.getContext("2d");
  const img = g.createImageData(outW, outH), d = img.data;
  const fx = (sw - 1) / Math.max(1, outW - 1), fy = (sh - 1) / Math.max(1, outH - 1);
  for (let y = 0; y < outH; y++) {
    const sy = y * fy, y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), ty = sy - y0;
    for (let x = 0; x < outW; x++) {
      const sx = x * fx, x0 = Math.floor(sx), x1 = Math.min(sw - 1, x0 + 1), tx = sx - x0;
      const p00 = (y0 * sw + x0) * 3, p10 = (y0 * sw + x1) * 3, p01 = (y1 * sw + x0) * 3, p11 = (y1 * sw + x1) * 3;
      const o = (y * outW + x) * 4;
      for (let k = 0; k < 3; k++) {
        const top = a[p00 + k] + (a[p10 + k] - a[p00 + k]) * tx;
        const bot = a[p01 + k] + (a[p11 + k] - a[p01 + k]) * tx;
        d[o + k] = top + (bot - top) * ty + (Math.random() - 0.5);     // +-0.5 dither: no banding in dark gradients
      }
      d[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

// One box blur pass along rows (boxH) or columns (boxV), edges clamped. RGB float buffers.
function boxH(s, t, w, h, r) {
  const n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    for (let k = 0; k < 3; k++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += s[(y * w + Math.min(w - 1, Math.max(0, i))) * 3 + k];
      for (let x = 0; x < w; x++) {
        t[(y * w + x) * 3 + k] = acc / n;
        acc += s[(y * w + Math.min(w - 1, x + r + 1)) * 3 + k] - s[(y * w + Math.max(0, x - r)) * 3 + k];
      }
    }
  }
}
function boxV(s, t, w, h, r) {
  const n = 2 * r + 1;
  for (let x = 0; x < w; x++) {
    for (let k = 0; k < 3; k++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += s[(Math.min(h - 1, Math.max(0, i)) * w + x) * 3 + k];
      for (let y = 0; y < h; y++) {
        t[(y * w + x) * 3 + k] = acc / n;
        acc += s[(Math.min(h - 1, y + r + 1) * w + x) * 3 + k] - s[(Math.max(0, y - r) * w + x) * 3 + k];
      }
    }
  }
}
