// The per-site page of Settings > Privacy > Website notifications (board #5), as plain data: what to show for one site
// or web app, from GET /api/web-notify/sites (one of .sites: {origin, host, name, access, app, appId}) and
// GET /api/notifications/apps (notifyd's per-app switches). No DOM here; settings-privacy.js draws it and
// shell/test/web-notify-model.test.mjs checks it.
//
// Two layers, as in Chromium and on Android: whether the site may notify at all (allow / deny / ask again, kept by
// shell/webnotify.mjs), and, for a site that is allowed, how its notifications arrive (banner, vibration, lock screen:
// notifyd's settings for the web app, the same switches as Settings > Notifications > <app>).

export const SWITCHES = [
  { key: "banner", label: "Pop on screen", hint: "Show a banner at the top" },
  { key: "haptic", label: "Vibrate" },
  { key: "lockscreen", label: "Show on lock screen" },
];

// The row on the Privacy card: the site's name, and under it the answer (and the host when the name is not the host).
export function siteHint(site) {
  const said = site.access === "allow" ? "Allowed" : "Not allowed";
  return site.name && site.host && site.name !== site.host ? `${said} · ${site.host}` : said;
}

// notifyd's entries for the site's web app: its own id ("phone-webapp-<id>"), and entries Chromium posted under
// another id with the web app's name (Settings > Notifications groups those by name too). Merged as that page does:
// a switch is on when it is on for any of them, and a change goes to every id.
export function notifEntryFor(site, apps) {
  if (!site || !site.appId || !Array.isArray(apps)) return null;
  const name = String(site.name || "").trim().toLowerCase();
  const hits = apps.filter((a) => a && (a.appId === site.appId || (name && String(a.name || "").trim().toLowerCase() === name)));
  if (!hits.length) return null;
  const e = { appId: site.appId, name: site.name, ids: [...new Set(hits.map((a) => a.appId))] };
  for (const k of ["allow", ...SWITCHES.map((s) => s.key)]) e[k] = hits.some((a) => !!a[k]);
  return e;
}

// Everything the page shows for one site.
export function sitePage(site, apps) {
  const allowed = site.access === "allow";
  const notif = allowed ? notifEntryFor(site, apps) : null;
  let about;
  if (!allowed) about = `${site.name || site.host} can't send notifications. Allow them here, or tap Ask again and the site asks the next time it wants to.`;
  else if (!site.appId) about = "A website in the Browser. Its notifications show like any app's.";
  else if (!notif) about = "How its notifications arrive (banner, vibration, lock screen) can be set here once it has sent one.";
  else about = notif.allow ? "" : "Notifications for this web app are off in Settings > Notifications.";
  return {
    title: site.name || site.host,
    sub: site.host,
    origin: site.origin,
    allowed,
    isApp: !!site.appId,
    notif,
    switches: notif ? SWITCHES.map((s) => ({ ...s, on: !!notif[s.key], disabled: !notif.allow })) : [],
    about,
  };
}
