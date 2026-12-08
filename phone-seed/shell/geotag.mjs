// Write GPS tags into a JPEG's EXIF (APP1) without re-encoding the picture. Used by camera.mjs when
// Settings > Location > "Geotag photos" is on. Keeps every existing EXIF tag: the old IFD0 entries are
// copied to a new IFD0 at the end of the TIFF block with one more entry (the GPS pointer), so all
// value offsets stay valid. Any existing GPS block is dropped.
import fsp from "node:fs/promises";

function rat(v) { return [Math.round(v * 1e6), 1000000]; }
function dms(deg) {
  const t = Math.round(deg * 3600 * 1e6), d = Math.floor(t / 3.6e9), m = Math.floor((t - d * 3.6e9) / 6e7);
  return [[d, 1], [m, 1], [t - d * 3.6e9 - m * 6e7, 1000000]];
}

// Little endian TIFF GPS IFD bytes, to sit at `base` within the TIFF block.
function gpsIfd(fix, base) {
  const lat = Math.abs(fix.lat), lon = Math.abs(fix.lon);
  const items = [];   // {tag, type, count, bytes}
  const b = (...a) => Buffer.from(a);
  const asc = (s) => Buffer.from(s + "\0", "latin1");
  const rats = (arr) => { const o = Buffer.alloc(arr.length * 8); arr.forEach(([n, d], i) => { o.writeUInt32LE(n >>> 0, i * 8); o.writeUInt32LE(d, i * 8 + 4); }); return o; };
  items.push({ tag: 0, type: 1, count: 4, bytes: b(2, 3, 0, 0) });
  items.push({ tag: 1, type: 2, count: 2, bytes: asc(fix.lat < 0 ? "S" : "N") });
  items.push({ tag: 2, type: 5, count: 3, bytes: rats(dms(lat)) });
  items.push({ tag: 3, type: 2, count: 2, bytes: asc(fix.lon < 0 ? "W" : "E") });
  items.push({ tag: 4, type: 5, count: 3, bytes: rats(dms(lon)) });
  if (Number.isFinite(fix.alt)) {
    items.push({ tag: 5, type: 1, count: 1, bytes: b(fix.alt < 0 ? 1 : 0) });
    items.push({ tag: 6, type: 5, count: 1, bytes: rats([rat(Math.abs(fix.alt))]) });
  }
  if (fix.time) {
    const t = new Date(fix.time * 1000), p2 = (n) => String(n).padStart(2, "0");
    items.push({ tag: 7, type: 5, count: 3, bytes: rats([[t.getUTCHours(), 1], [t.getUTCMinutes(), 1], [t.getUTCSeconds(), 1]]) });
    items.push({ tag: 29, type: 2, count: 11, bytes: asc(`${t.getUTCFullYear()}:${p2(t.getUTCMonth() + 1)}:${p2(t.getUTCDate())}`) });
  }
  if (Number.isFinite(fix.accuracy_m)) items.push({ tag: 31, type: 5, count: 1, bytes: rats([rat(fix.accuracy_m)]) });  // GPSHPositioningError
  items.sort((a, c) => a.tag - c.tag);
  const head = 2 + items.length * 12 + 4;
  let dataOff = base + head;
  const entries = Buffer.alloc(head), data = [];
  entries.writeUInt16LE(items.length, 0);
  items.forEach((it, i) => {
    const o = 2 + i * 12;
    entries.writeUInt16LE(it.tag, o); entries.writeUInt16LE(it.type, o + 2); entries.writeUInt32LE(it.count, o + 4);
    if (it.bytes.length <= 4) it.bytes.copy(entries, o + 8);
    else { entries.writeUInt32LE(dataOff, o + 8); data.push(it.bytes); dataOff += it.bytes.length; if (dataOff & 1) { data.push(Buffer.alloc(1)); dataOff++; } }
  });
  return Buffer.concat([entries, ...data]);
}

// Returns the new JPEG bytes, or null when the file has an EXIF block this cannot extend.
export function addGps(jpeg, fix) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let pos = 2, exifAt = -1, exifLen = 0;
  while (pos + 4 <= jpeg.length && jpeg[pos] === 0xff) {
    const m = jpeg[pos + 1];
    if (m === 0xda || m === 0xd9) break;
    const len = jpeg.readUInt16BE(pos + 2);
    if (m === 0xe1 && jpeg.toString("latin1", pos + 4, pos + 10) === "Exif\0\0") { exifAt = pos; exifLen = len; break; }
    pos += 2 + len;
  }
  let tiff;
  if (exifAt < 0) {
    const g = gpsIfd(fix, 8 + 2 + 12 + 4);
    const ifd0 = Buffer.alloc(2 + 12 + 4);
    ifd0.writeUInt16LE(1, 0); ifd0.writeUInt16LE(0x8825, 2); ifd0.writeUInt16LE(4, 4); ifd0.writeUInt32LE(1, 6); ifd0.writeUInt32LE(8 + ifd0.length, 10);
    const hdr = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]);
    tiff = Buffer.concat([hdr, ifd0, g]);
  } else {
    tiff = Buffer.from(jpeg.subarray(exifAt + 10, exifAt + 2 + exifLen));
    if (tiff.toString("latin1", 0, 2) !== "II") return null;   // our writers are little endian
    if (tiff.length & 1) tiff = Buffer.concat([tiff, Buffer.alloc(1)]);
    const o0 = tiff.readUInt32LE(4), n = tiff.readUInt16LE(o0);
    const ents = [];
    for (let i = 0; i < n; i++) { const e = tiff.subarray(o0 + 2 + i * 12, o0 + 14 + i * 12); if (e.readUInt16LE(0) !== 0x8825) ents.push(Buffer.from(e)); }
    const next = tiff.readUInt32LE(o0 + 2 + n * 12);
    const newIfd = tiff.length, size = 2 + (ents.length + 1) * 12 + 4;
    const g = gpsIfd(fix, newIfd + size);
    const ptr = Buffer.alloc(12);
    ptr.writeUInt16LE(0x8825, 0); ptr.writeUInt16LE(4, 2); ptr.writeUInt32LE(1, 4); ptr.writeUInt32LE(newIfd + size, 8);
    ents.push(ptr);
    ents.sort((a, c) => a.readUInt16LE(0) - c.readUInt16LE(0));
    const cnt = Buffer.alloc(2); cnt.writeUInt16LE(ents.length);
    const nx = Buffer.alloc(4); nx.writeUInt32LE(next);
    tiff = Buffer.concat([tiff, cnt, ...ents, nx, g]);
    tiff.writeUInt32LE(newIfd, 4);
  }
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), Buffer.from("Exif\0\0", "latin1"), tiff]);
  if (app1.length - 2 > 0xffff) return null;
  app1.writeUInt16BE(app1.length - 2, 2);
  const rest = exifAt < 0 ? jpeg.subarray(2) : Buffer.concat([jpeg.subarray(2, exifAt), jpeg.subarray(exifAt + 2 + exifLen)]);
  // keep a JFIF APP0 first when there is one
  if (rest[0] === 0xff && rest[1] === 0xe0) { const l = rest.readUInt16BE(2); return Buffer.concat([jpeg.subarray(0, 2), rest.subarray(0, 2 + l), app1, rest.subarray(2 + l)]); }
  return Buffer.concat([jpeg.subarray(0, 2), app1, rest]);
}

// Tag the file in place (write to a temp name, then rename). Never throws: a photo without a tag
// beats a lost photo.
export async function geotagFile(file, fix) {
  try {
    const out = addGps(await fsp.readFile(file), fix);
    if (!out) return false;
    await fsp.writeFile(file + ".gt", out);
    await fsp.rename(file + ".gt", file);
    return true;
  } catch { return false; }
}
