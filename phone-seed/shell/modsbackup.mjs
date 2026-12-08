// Personal backup & restore for Mods and User Apps (outside ~/phone).
//
// Unlike .phonemod sharing (which strips owner option values, store.json, enabled state, history and request text,
// and caps at 8 MB), a personal backup is a compressed .tar.gz archive of:
//   - mods/   (~/.local/share/phone/mods, excluding .built/ cache and .tmp files)
//   - apps/   (~/.local/share/phone/apps, excluding node_modules and .tmp files)
//   - backup-manifest.json  ({format: "weirdfish-backup", version: 1, created, os, mods: [...], apps: [...]})
//
// Restore verifies the archive listing first (no absolute paths, no "..", no symlinks or device nodes), extracts into
// a temp dir, restores mods and/or user apps (never overwriting stock apps), reloads mods, and runs afterUpdate so
// restored patch mods are checked/rebased against the current OS.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { HOME, USER_APPS_DIR, ROOT, readJSON, broadcast } from "./util.mjs";

export const BACKUP_FORMAT = "weirdfish-backup";
export const BACKUP_VERSION = 1;
export const BACKUP_MAX_BYTES = 256 * 1024 * 1024;   // 256 MB safety cap on restore

function runTar(args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile("tar", args, { encoding: "utf8", maxBuffer: 16 << 20, timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || "tar failed").trim().split("\n")[0]));
      else resolve({ out: stdout, err: stderr });
    });
  });
}

function copyFiltered(src, dst, skipNames) {
  let ents = [];
  try { ents = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const e of ents) {
    if (skipNames.has(e.name) || e.name.endsWith(".tmp") || e.name.startsWith(".tmp-")) continue;
    const from = path.join(src, e.name), to = path.join(dst, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) copyFiltered(from, to, skipNames);
    else if (e.isFile()) fs.copyFileSync(from, to);
  }
}

function listDirsWithManifest(root) {
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return ents
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(root, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort();
}

function resolveBackupPath(p, allowedRoots) {
  if (typeof p !== "string" || !p.trim()) return { error: "backup file path is required" };
  let f;
  try { f = fs.realpathSync(path.resolve(HOME, p)); } catch { return { error: "no such backup file" }; }
  const roots = (allowedRoots && allowedRoots.length ? allowedRoots : [HOME]).map((r) => {
    try { return fs.realpathSync(r); } catch { return path.resolve(r); }
  });
  if (!roots.some((r) => f.startsWith(r + path.sep))) return { error: "backup file must be inside your home folder" };
  if (!/\.(tar\.gz|tgz|phonebackup)$/i.test(f)) return { error: "a backup file ends in .tar.gz, .tgz or .phonebackup" };
  let st;
  try { st = fs.statSync(f); } catch { return { error: "no such backup file" }; }
  if (!st.isFile()) return { error: "no such backup file" };
  if (st.size === 0 || st.size > BACKUP_MAX_BYTES) return { error: `backup file is empty or over ${BACKUP_MAX_BYTES / 1048576} MB` };
  return { file: f, bytes: st.size };
}

// Verify every entry in the tar archive is a safe relative regular file or directory (no .., no /abs, no symlinks).
// Uses -tvzf for entry types (first char) and -tzf for exact paths so it works identically on BSD tar (macOS) and GNU tar (Linux).
async function checkArchiveSafety(file) {
  const [{ out: verbose }, { out: names }] = await Promise.all([runTar(["-tvzf", file]), runTar(["-tzf", file])]);
  const vLines = verbose.split("\n").filter(Boolean);
  const nLines = names.split("\n").filter(Boolean);
  if (!nLines.length || nLines.length > 20000) throw new Error("backup archive is empty or has too many files");
  for (const line of vLines) {
    const type = line[0];
    if (type !== "-" && type !== "d") throw new Error("backup archive contains unsupported entry type (links/devices are refused)");
  }
  let hasManifest = false;
  for (const raw of nLines) {
    const norm = raw.replace(/^\.\//, "").replace(/\/$/, "");
    if (!norm || norm === ".") continue;
    if (norm.startsWith("/") || norm.split("/").includes("..")) throw new Error(`unsafe path in backup: ${norm.slice(0, 80)}`);
    if (norm === "backup-manifest.json") hasManifest = true;
  }
  if (!hasManifest) throw new Error("not a WeirdFish backup (missing backup-manifest.json)");
}

export async function createBackup({ modsDir, appsDir = USER_APPS_DIR, outPath, includeApps = true, osVersion = "" } = {}) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "phone-backup-"));
  try {
    const modIds = listDirsWithManifest(modsDir);
    const appIds = includeApps ? listDirsWithManifest(appsDir) : [];
    if (fs.existsSync(modsDir)) copyFiltered(modsDir, path.join(stage, "mods"), new Set([".built", ".built.new", "pending-check.json"]));
    if (includeApps && fs.existsSync(appsDir)) copyFiltered(appsDir, path.join(stage, "apps"), new Set(["node_modules"]));
    const created = new Date().toISOString();
    const manifest = { format: BACKUP_FORMAT, version: BACKUP_VERSION, created, ...(osVersion ? { os: osVersion } : {}), mods: modIds, apps: appIds };
    fs.writeFileSync(path.join(stage, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const day = created.slice(0, 10);
    const dest = outPath ? path.resolve(HOME, outPath) : path.join(HOME, "Downloads", `weirdfish-backup-${day}.tar.gz`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmpOut = `${dest}.${process.pid}.tmp`;
    await runTar(["-czf", tmpOut, "-C", stage, "."]);
    fs.renameSync(tmpOut, dest);
    const buf = fs.readFileSync(dest);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return { ok: true, path: dest, bytes: buf.length, sha256, created, mods: modIds, apps: appIds };
  } catch (e) {
    return { ok: false, error: e.message || "backup failed" };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export async function inspectBackup(filePath, opts = {}) {
  const loc = resolveBackupPath(filePath, opts.allowedRoots);
  if (loc.error) return { ok: false, error: loc.error };
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "phone-backup-in-"));
  try {
    await checkArchiveSafety(loc.file);
    await runTar(["-xzf", loc.file, "-C", stage, "--no-same-owner", "./backup-manifest.json"]).catch(() =>
      runTar(["-xzf", loc.file, "-C", stage, "--no-same-owner", "backup-manifest.json"]));
    const m = readJSON(path.join(stage, "backup-manifest.json"), null);
    if (!m || m.format !== BACKUP_FORMAT || m.version !== BACKUP_VERSION) {
      return { ok: false, error: "not a WeirdFish backup file (format weirdfish-backup v1)" };
    }
    return { ok: true, path: loc.file, bytes: loc.bytes, format: m.format, version: m.version, created: m.created || null,
      os: m.os || null, mods: Array.isArray(m.mods) ? m.mods : [], apps: Array.isArray(m.apps) ? m.apps : [] };
  } catch (e) {
    return { ok: false, error: e.message || "could not read backup" };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export async function restoreBackup(filePath, { modsDir, appsDir = USER_APPS_DIR, stockAppsDir = path.join(ROOT, "apps"),
  restoreMods = true, restoreApps = true, reloadMods, afterUpdate, allowedRoots } = {}) {
  const loc = resolveBackupPath(filePath, allowedRoots);
  if (loc.error) return { ok: false, error: loc.error };
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "phone-backup-res-"));
  try {
    await checkArchiveSafety(loc.file);
    await runTar(["-xzf", loc.file, "-C", stage, "--no-same-owner"]);
    const m = readJSON(path.join(stage, "backup-manifest.json"), null);
    if (!m || m.format !== BACKUP_FORMAT || m.version !== BACKUP_VERSION) {
      return { ok: false, error: "not a WeirdFish backup file (format weirdfish-backup v1)" };
    }
    const restoredMods = [], restoredApps = [], skippedApps = [];
    const stageMods = path.join(stage, "mods");
    if (restoreMods && fs.existsSync(stageMods)) {
      fs.mkdirSync(modsDir, { recursive: true, mode: 0o700 });
      for (const id of listDirsWithManifest(stageMods)) {
        const dst = path.join(modsDir, id);
        fs.rmSync(dst, { recursive: true, force: true });
        copyFiltered(path.join(stageMods, id), dst, new Set([".built", ".built.new"]));
        restoredMods.push(id);
      }
      const stFile = path.join(stageMods, "state.json");
      if (fs.existsSync(stFile)) fs.copyFileSync(stFile, path.join(modsDir, "state.json"));
    }
    const stageApps = path.join(stage, "apps");
    if (restoreApps && fs.existsSync(stageApps)) {
      fs.mkdirSync(appsDir, { recursive: true });
      for (const id of listDirsWithManifest(stageApps)) {
        if (fs.existsSync(path.join(stockAppsDir, id, "manifest.json"))) { skippedApps.push(id); continue; }
        const dst = path.join(appsDir, id);
        fs.rmSync(dst, { recursive: true, force: true });
        copyFiltered(path.join(stageApps, id), dst, new Set(["node_modules"]));
        restoredApps.push(id);
      }
    }
    if (restoredMods.length && typeof reloadMods === "function") reloadMods();
    let updateCheck = null;
    if (restoredMods.length && typeof afterUpdate === "function") {
      updateCheck = await afterUpdate({ kind: "shell", from: m.os || "backup" }).catch(() => null);
    }
    if (restoredApps.length) broadcast({ type: "reload", path: "apps/" });
    if (restoredMods.length) broadcast({ type: "mods" });
    return { ok: true, restored: { mods: restoredMods, apps: restoredApps, ...(skippedApps.length ? { skippedApps } : {}) },
      ...(updateCheck ? { updateCheck } : {}) };
  } catch (e) {
    return { ok: false, error: e.message || "restore failed" };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
