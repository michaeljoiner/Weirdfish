// One small copy of each wallpaper image, shared by every sample of it (#147). The label colours, the blurred
// backdrops, the harmony grid, the lock glass and the search frost each drew the full photo (1810x2412) into a
// small canvas, 6 or 7 times per load and per wallpaper change; one such draw took most of an 84 ms frame. Now the
// photo is decoded and shrunk once (createImageBitmap with a resize where the engine has it), and every sample is
// drawn from this copy. It keeps the photo's aspect, so each caller's cover crop is the same as before; its
// screen-shaped crop is about one viewport wide (at least 400 px), which is more than any sample reads.
//
// The copy is a canvas with naturalWidth, naturalHeight and complete set, so callers written for an <img> take it.
const copies = new Map();      // url -> Promise<canvas>, the last few wallpapers
const ready = new Map();       // url -> canvas, once made

export function wallCopy(url) {
  let p = copies.get(url);
  if (!p) {
    p = make(url);
    copies.set(url, p);
    p.then((c) => { ready.set(url, c); trim(); }, () => copies.delete(url));
  }
  return p;
}

// The copy if it is already made, else null (for a frame that cannot wait).
export const wallCopyNow = (url) => ready.get(url) || null;

function trim() {
  while (copies.size > 3) { const k = copies.keys().next().value; copies.delete(k); ready.delete(k); }
}

async function make(url) {
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  await img.decode();
  const nw = img.naturalWidth, nh = img.naturalHeight;
  if (!nw || !nh) throw new Error("empty image");
  const a = window.innerWidth / Math.max(1, window.innerHeight);
  const k = Math.min(1, Math.max(400, window.innerWidth) / Math.max(1, Math.min(nw, nh * a)));
  const w = Math.max(1, Math.round(nw * k)), h = Math.max(1, Math.round(nh * k));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  let bmp = null;
  if (k < 1 && window.createImageBitmap) {
    try { bmp = await createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" }); } catch (e) { bmp = null; }
  }
  if (g) {
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp || img, 0, 0, w, h);
  }
  if (bmp && bmp.close) bmp.close();
  c.naturalWidth = w; c.naturalHeight = h; c.complete = true;
  return c;
}
