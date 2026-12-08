// The largest request body each route takes (board #132). server.mjs answers 413 before any module runs when
// Content-Length is over this, and its body() stops reading there. JSON bodies stop at 1 MB (a contact photo, the
// largest regular one, is under 600 KB as base64). The routes below read raw files with their own readBody limit,
// so each entry here is that module's limit: keep them equal (test/bodylimit.test.mjs checks the sources).
//   photos.mjs saveEdit and saveScan: an edited photo or a scanned PDF, 80 MB
//   shots.mjs save: an edited screenshot (PNG), 40 MB
//   notes.mjs /api/notes/attach: a picture in a note, 16 MB; every other notes POST: 4 MB (a 2 M character note)
//   server.mjs /api/contacts/import: an inline vCard file, 10 MB
//   passwords.mjs /api/passwords/import: a CSV of up to LIMITS.importMax (2e6) characters inside JSON, 6 MB (a character
//   is up to 3 bytes of UTF-8; bug audit 2026-11-18: the 1 MB default refused CSVs the module takes)
//   messages.mjs /api/messages/send: the pictures of an MMS as base64 inside JSON (mms.mjs LIMITS.total, 1 MB raw), 2 MB
//   mods.mjs /api/mods/<id>/assets: one asset as base64 inside JSON (LIMITS.asset, 2 MB raw), 3 MB; /api/mods/import and /import/preview: a
//   mods file (export format 2, up to 8 MB, #282; sent as a JSON string it can grow by escapes), 12 MB; /api/mods/patch: changed files or a diff (modpatch LIMITS.totalBytes, 2 MB)
//   as JSON strings, 4 MB
export const JSON_MAX = 1 << 20;
const EXACT = new Map([
  ["/api/photos/save", 80 << 20],
  ["/api/photos/scan", 80 << 20],
  ["/api/shots/save", 40 << 20],
  ["/api/notes/attach", 16 << 20],
  ["/api/passwords/import", 6e6],
  ["/api/messages/send", 2 << 20],
  ["/api/mods/import", 12 << 20],
  ["/api/mods/import/preview", 12 << 20],
  ["/api/mods/patch", 4 << 20],
]);
const PATTERN = [
  [/^\/api\/mods\/[a-z0-9-]+\/assets$/, 3 << 20],
];
const PREFIX = [
  ["/api/contacts/import", 10e6],
  ["/api/notes/", 4 << 20],
];

// p is the decoded path without the query string.
export function bodyMax(p) {
  if (typeof p !== "string") return JSON_MAX;
  const exact = EXACT.get(p);
  if (exact) return exact;
  for (const [pre, max] of PREFIX) if (p.startsWith(pre)) return max;
  for (const [re, max] of PATTERN) if (re.test(p)) return max;
  return JSON_MAX;
}
