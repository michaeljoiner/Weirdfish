// Board #50: the media cards' backend. Every player that is not stopped, the playing one first; a player that never
// answers (a frozen web app's MPRIS name) is skipped instead of hiding every card; dismiss is refused while playing and
// keeps a paused card away until it plays again; seek and the actions go to the player named; the cover route serves
// only what a player names, typed by its bytes. Fake playerctl and busctl on PATH.
// node --test shell/test/controls-media.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "controls-m-"));
const BIN = path.join(TMP, "home", ".local", "bin"), LOG = path.join(TMP, "calls"), ST = path.join(TMP, "st");
fs.mkdirSync(BIN, { recursive: true });
fs.mkdirSync(ST);
const ART = path.join(TMP, "cover");              // no extension, as Chromium writes them
fs.writeFileSync(ART, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]));
const NOT_IMG = path.join(TMP, "secret.txt");
fs.writeFileSync(NOT_IMG, "not a picture");
// status per player in $ST/<name>; "hang" never answers
const status = (n, s) => fs.writeFileSync(path.join(ST, n), s);
const fakes = {
  playerctl: `echo "$*" >> "${LOG}"
if [ "$1" = -l ]; then ls "${ST}"; exit 0; fi
[ "$1" = -p ] || exit 1
n=$2; s=$(cat "${ST}/$n" 2>/dev/null) || exit 1
[ "$s" = hang ] && exec sleep 5
case "$3" in
  metadata) art=""; [ "$n" = chromium.instance42 ] && art="file://${ART}"
    printf '%s\\tArtist %s\\tSong %s\\t%s\\t%s\\t%s\\tAlbum\\n' "$s" "$n" "$n" "$art" 61000000 240000000 ;;
  play-pause) [ "$s" = Playing ] && echo Paused > "${ST}/$n" || echo Playing > "${ST}/$n" ;;
  stop) echo Stopped > "${ST}/$n" ;;
esac
exit 0`,
  busctl: `case "$*" in *GetConnectionUnixProcessID*) echo "u ${process.pid}";; *phone_player*Player*) printf 'b true\\nb true\\nb false\\n';; *Player*) printf 'b false\\nb true\\nb true\\n';; *) exit 1;; esac`,
};
for (const [n, body] of Object.entries(fakes)) fs.writeFileSync(path.join(BIN, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
// a frozen player: this process stands in for it, its cgroup under a fake cgroup root
const CG = path.join(TMP, "cg"), MYCG = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::")).slice(3);
fs.mkdirSync(path.join(CG, MYCG), { recursive: true });
const freeze = (on) => fs.writeFileSync(path.join(CG, MYCG, "cgroup.events"), "populated 1\nfrozen " + (on ? 1 : 0) + "\n");
freeze(false);
process.env.PHONE_CGROUP_ROOT = CG;
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const C = await import("../controls.mjs");
test.after(() => setTimeout(() => process.exit(), 50));
const calls = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n"); } catch { return []; } };
const reset = () => { try { fs.unlinkSync(LOG); } catch { /* none */ } };
const get = () => C.handle("/api/controls/media", "GET", {});
const post = (b) => C.handle("/api/controls/media", "POST", b);
function serveArt(player) {
  const res = { code: 0, headers: {}, body: null, writeHead(c, h) { this.code = c; this.headers = h || {}; }, end(b) { this.body = b; } };
  C.mediaArt(res, new URL("http://x/api/controls/media-art?player=" + encodeURIComponent(player)));
  return res;
}

test("every player that is not stopped, the playing one first; one that hangs is skipped", async () => {
  status("chromium.instance42", "Paused");
  status("phone_player", "Playing");
  status("chromium.instance7", "hang");
  status("vlc", "Stopped");
  const t0 = Date.now();
  const r = await get();
  assert.ok(Date.now() - t0 < 2500, "the hung player costs one short timeout, not the whole read");
  assert.deepEqual(r.players.map((m) => m.player), ["phone_player", "chromium.instance42"]);
  const p = r.media;
  assert.equal(p.player, "phone_player");
  assert.equal(p.app, "Player");
  assert.deepEqual(p.open, { app: "player" });
  assert.equal(p.playing, true);
  assert.equal(p.title, "Song phone_player");
  assert.equal(p.position, 61000);
  assert.equal(p.length, 240000);
  assert.equal(p.canSeek, true);
  assert.equal(p.canPrev, false);
  const b = r.players[1];
  assert.equal(b.app, "Browser");
  assert.deepEqual(b.open, { target: "browser" });
  assert.equal(b.canSeek, false);
  // skipped for a while: the next read does not ask it again
  reset();
  await get();
  assert.ok(!calls().some((l) => l.includes("chromium.instance7")), calls().join("|"));
});

test("controls() carries the first card and the list", async () => {
  const c = await C.controls();
  assert.equal(c.media.player, "phone_player");
  assert.equal(c.players.length, 2);
});

test("actions and seek go to the player named", async () => {
  reset();
  assert.equal((await post({ action: "next", player: "chromium.instance42" })).ok, true);
  assert.ok(calls().includes("-p chromium.instance42 next"), calls().join("|"));
  reset();
  assert.equal((await post({ action: "seek", player: "phone_player", position: 90500 })).ok, true);
  assert.ok(calls().includes("-p phone_player position 90.500"), calls().join("|"));
  assert.equal((await post({ action: "seek", player: "phone_player" })).ok, false);
  assert.equal((await post({ action: "rm -rf" })).ok, false);
  reset();
  await post({ action: "play-pause" });                 // no player: the first card's
  assert.ok(calls().includes("-p phone_player play-pause"), calls().join("|"));
  status("phone_player", "Playing");
});

test("dismiss: refused while playing, a paused card goes until it plays again", async () => {
  await get();
  const r = await post({ action: "dismiss", player: "phone_player" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "playing");
  assert.equal((await get()).players.length, 2);
  status("phone_player", "Paused");
  await get();
  assert.equal((await post({ action: "dismiss", player: "phone_player" })).ok, true);
  assert.ok(calls().includes("-p phone_player stop"));
  status("phone_player", "Paused");                    // a player that ignores stop still stays away
  assert.deepEqual((await get()).players.map((m) => m.player), ["chromium.instance42"]);
  status("phone_player", "Playing");                   // the next play brings it back
  assert.deepEqual((await get()).players.map((m) => m.player), ["phone_player", "chromium.instance42"]);
});

test("the cover route: only a cover a player names, typed by its bytes", async () => {
  await get();
  const ok = serveArt("chromium.instance42");
  assert.equal(ok.code, 200);
  assert.equal(ok.headers["Content-Type"], "image/jpeg");
  assert.equal(serveArt("phone_player").code, 404);   // names none
  assert.equal(serveArt("nobody").code, 404);
  // a player that names a file that is not a picture gets nothing
  fs.copyFileSync(NOT_IMG, ART);
  assert.equal(serveArt("chromium.instance42").code, 404);
});

test("a frozen player keeps its card, paused; an action thaws it first", async () => {
  for (const f of fs.readdirSync(ST)) fs.unlinkSync(path.join(ST, f));
  status("phone_player", "Paused");
  assert.equal((await get()).players.length, 1);
  freeze(true);
  status("phone_player", "hang");                     // frozen: it answers nothing
  const t0 = Date.now();
  const r = await get();
  assert.ok(Date.now() - t0 < 600, "no playerctl wait for a frozen player");
  assert.equal(r.players.length, 1);
  assert.equal(r.players[0].title, "Song phone_player");
  assert.equal(r.players[0].playing, false);
  setTimeout(() => { freeze(false); status("phone_player", "Paused"); }, 150);   // what memd's thaw does
  reset();
  assert.equal((await post({ action: "play-pause", player: "phone_player" })).ok, true);
  assert.ok(calls().includes("-p phone_player play-pause"), calls().join("|"));
});
