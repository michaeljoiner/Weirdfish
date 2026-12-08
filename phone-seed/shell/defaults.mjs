// Default apps: which app opens videos, music, images, PDFs and folders. The browser has its own
// route (/api/browser in webapps.mjs, which also sets the web link handlers). Reads the
// MimeType= lines of the installed .desktop files and writes the choice with `xdg-mime default`
// (~/.config/mimeapps.list), so every app that opens files follows it. Nothing runs while idle.
//   GET  /api/defaults               -> {ok, kinds:[{id, name, current, options:[{id, name}]}]}
//   POST /api/defaults {kind, app}   app is a desktop id from options (without .desktop)

import fs from "node:fs";
import path from "node:path";
import { HOME, run } from "./util.mjs";

const KINDS = [
  { id: "video", name: "Videos", mimes: ["video/mp4", "video/webm", "video/x-matroska", "video/quicktime", "video/x-msvideo", "video/mpeg"] },
  { id: "music", name: "Music", mimes: ["audio/mpeg", "audio/flac", "audio/ogg", "audio/x-wav", "audio/mp4", "audio/x-vorbis+ogg", "audio/x-opus+ogg"] },
  { id: "image", name: "Images", mimes: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/heif", "image/svg+xml"] },
  { id: "pdf", name: "PDF documents", mimes: ["application/pdf"] },
  { id: "folder", name: "Folders", mimes: ["inode/directory"] },
  { id: "text", name: "Text files", mimes: ["text/plain", "text/markdown"] },
];
const DIRS = ["/usr/share/applications", "/usr/local/share/applications",
  path.join(HOME, ".local/share/flatpak/exports/share/applications"), path.join(HOME, ".local/share/applications")];

const isBrowser = (id) => /firefox|chromium|chrome|epiphany|angelfish|falkon|librewolf/i.test(id);

function apps() {
  const byId = new Map();
  for (const dir of DIRS) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".desktop") || f === "phone-share.desktop") continue;   // Share is an Open With entry, never a default
      let txt = "";
      try { txt = fs.readFileSync(path.join(dir, f), "utf8"); } catch { continue; }
      const main = txt.split(/^\[/m).find((s) => s.startsWith("Desktop Entry]")) || "";
      const get = (k) => (main.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1] || "";
      if (get("Type") !== "Application" || get("Hidden") === "true") continue;
      const mimes = get("MimeType").split(";").filter(Boolean);
      if (!mimes.length) continue;
      byId.set(f.slice(0, -8), { id: f.slice(0, -8), name: get("Name") || f, mimes, hidden: get("NoDisplay") === "true" });
    }
  }
  return [...byId.values()];
}

async function current(mime) {
  const r = await run("xdg-mime", ["query", "default", mime], { timeout: 4000 });
  return r.out.replace(/\.desktop$/, "") || null;
}

async function list() {
  const all = apps();
  const kinds = await Promise.all(KINDS.map(async (k) => {
    const options = all.filter((a) => a.mimes.some((m) => k.mimes.includes(m)))
      // most specific first: apps that handle more of this kind's types
      .map((a) => ({ id: a.id, name: a.name, hidden: a.hidden, score: a.mimes.filter((m) => k.mimes.includes(m)).length }))
      // browsers open almost anything, so the dedicated apps come first
      .sort((a, b) => (b.id === "phone-photos") - (a.id === "phone-photos") || (b.id === "phone-files") - (a.id === "phone-files") || (b.id === "phone-documents") - (a.id === "phone-documents") || a.hidden - b.hidden || isBrowser(a.id) - isBrowser(b.id) || b.score - a.score || a.name.localeCompare(b.name))
      .map(({ id, name }) => ({ id, name }));
    return { id: k.id, name: k.name, current: await current(k.mimes[0]), options };
  }));
  return { ok: true, kinds: kinds.filter((k) => k.options.length) };
}

export async function handle(p, method, b) {
  if (p !== "/api/defaults") return undefined;
  if (method !== "POST") return list();
  const k = KINDS.find((x) => x.id === b.kind);
  if (!k) return { ok: false, error: "unknown kind" };
  const a = apps().find((x) => x.id === b.app);
  if (!a) return { ok: false, error: "unknown app" };
  // Only the types this app says it opens, so a video player is not made the PDF viewer.
  const mimes = k.mimes.filter((m) => a.mimes.includes(m));
  const r = await run("xdg-mime", ["default", `${a.id}.desktop`, ...mimes], { timeout: 6000 });
  if (!r.ok) return { ok: false, error: (r.err || "xdg-mime failed").slice(0, 200) };
  return list();
}
