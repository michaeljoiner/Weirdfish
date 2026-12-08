// Which wallpapers the welcome flow's Wallpaper page shows before "More" (board #18). Pure, for
// shell/test/welcome-wall.test.mjs. The owner wanted the live wallpapers up front, next to the still ones.
//   items: GET /api/wallpapers items ({file, name, mode}); liveIds: livewall.js LIVE_LOOKS ids, in order;
//   curFile / curLive: what is set now (an image's file, a live look's id), always shown so it can be seen as picked.
export const FIRST_STILLS = 8;     // two rows of four (no "Theme" tile since the 8.2 walk: the page opens on a real wallpaper)
export const FIRST_LIVE = 4;       // one row of four

export function wallpaperFirstView(items, liveIds, curFile, curLive) {
  const list = Array.isArray(items) ? items : [];
  const darks = list.filter((x) => x.mode !== "light"), lights = list.filter((x) => x.mode === "light");
  const stills = [...darks.slice(0, 6), ...lights.slice(0, 2)].slice(0, FIRST_STILLS);
  const cur = curFile ? list.find((x) => x.file === curFile) : null;
  if (cur && !stills.includes(cur)) { if (stills.length >= FIRST_STILLS) stills[stills.length - 1] = cur; else stills.push(cur); }
  const ids = Array.isArray(liveIds) ? liveIds : [];
  const lives = ids.slice(0, FIRST_LIVE);
  if (curLive && ids.includes(curLive) && !lives.includes(curLive)) lives[lives.length - 1] = curLive;
  return { stills, lives };
}
