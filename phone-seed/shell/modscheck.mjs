// The mods check's answer where updates are shown (#278, docs/MODS-V2.md "What happens at update time"). Pure helpers,
// no I/O, shared by shell/updates.mjs (package updates and their undo), shell/shell-update.mjs (shell updates and
// their undo) and the end of an agent turn in shell/server.mjs. The check itself is shell/mods.mjs afterUpdate.
//
//   modsResult(check)          -> {line, checked, kept, rebased, absorbed, suspended: [{id, name, reason}]} or null,
//                                 for result.mods. line is the one line Settings > Software update shows: "All 7 mods
//                                 still work", or "1 mod was turned off: Compact shade, because the OS changed the same
//                                 lines of the notification shade's code." (the Open Mods button is the page's).
//   laterCheck(result, check, kinds) -> modsResult(check) when check ran for this result after it ended (a restart
//                                 between the two: the check ran at the next start), else null.
//   turnTouchesPatch(post, mods, root) -> true when an agent turn's changes (phone-snap post: {changes, paths}) reach a
//                                 file a patch mod changes (GET /api/mods: each patch mod has files [{path}], relative
//                                 to ~/phone), or when phone-snap cut the path list short and it may.

const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const noDot = (s) => String(s || "").trim().replace(/[.!]+$/, "");
const andList = (xs) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")}, and ${xs[xs.length - 1]}`);

export function modsLine(c) {
  if (!c || typeof c !== "object") return null;
  const off = Array.isArray(c.suspended) ? c.suspended : [];
  if (off.length === 1) {
    const s = off[0], why = noDot(s.reason);
    return `1 mod was turned off: ${s.name || s.id}${why ? `, because ${lowerFirst(why)}` : ""}.`;
  }
  if (off.length > 1) {
    const names = off.slice(0, 4).map((s) => s.name || s.id);
    return `${off.length} mods were turned off: ${andList(off.length > 4 ? [...names, `${off.length - 4} more`] : names)}.`;
  }
  const n = Number(c.checked) || 0;
  if (!n) return null;   // no mods on: nothing to say
  return n === 1 ? "Your mod still works" : `All ${n} mods still work`;
}

export function modsResult(c) {
  if (!c || typeof c !== "object" || c.pending) return null;
  const line = modsLine(c);
  if (!line) return null;
  const num = (x) => Number(x) || 0;
  return { line, checked: num(c.checked), kept: num(c.kept), rebased: num(c.rebased), absorbed: num(c.absorbed),
    suspended: (Array.isArray(c.suspended) ? c.suspended : []).map((s) => ({ id: s.id, name: s.name || s.id, reason: s.reason || "" })) };
}

const ms = (x) => (typeof x === "number" ? x : Date.parse(x || "") || 0);
export function laterCheck(result, check, kinds) {
  if (!result || !check || result.mods) return null;
  if (Array.isArray(kinds) && !kinds.includes(check.kind)) return null;
  const end = Math.max(ms(result.at), ms(result.undone && result.undone.at));
  if (!end || ms(check.at) < end) return null;
  return modsResult(check);
}

export function turnTouchesPatch(post, mods, root) {
  if (!post || !Array.isArray(mods)) return false;
  const patched = new Set(mods.flatMap((m) => (Array.isArray(m.files) ? m.files.map((f) => f && f.path).filter(Boolean) : [])));
  if (!patched.size) return false;
  const paths = Array.isArray(post.paths) ? post.paths.map((p) => (typeof p === "string" ? p : p && p.path)).filter(Boolean) : [];
  const counts = post.changes && typeof post.changes === "object" ? Object.values(post.changes).reduce((n, x) => n + (Number(x) || 0), 0) : 0;
  if (counts > paths.length) return true;   // phone-snap keeps 200 paths: past that, check anyway
  const base = String(root || "").replace(/\/+$/, "") + "/";
  return paths.some((p) => p.startsWith(base) && patched.has(p.slice(base.length)));
}
