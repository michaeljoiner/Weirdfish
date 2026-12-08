// node --test shell/test/applinks.test.mjs: app links in the browser (config/chromium-webapp/applinks.js, docs/BROWSER.md
// "App store links"): every app link has a web version, an Android app's package, or is an iPhone link.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { appLink, samePage, storePage } = require("../../config/chromium-webapp/applinks.js");

test("ordinary links and other schemes are not app links", () => {
  assert.equal(appLink("https://www.reddit.com/r/linux/"), null);
  assert.equal(appLink("/relative"), null);
  assert.equal(appLink("mailto:a@b.c"), null);
  assert.equal(appLink("geo:0,0?q=Paris"), null);
  assert.equal(appLink("https://play.google.com/store/search?q=x"), null);
  assert.equal(appLink(""), null);
});

test("intent: links go to their web fallback, else the web page they stand for, else the app", () => {
  assert.deepEqual(appLink("intent://x#Intent;package=com.x;S.browser_fallback_url=https%3A%2F%2Fexample.com%2Fa;end"),
    { kind: "web", url: "https://example.com/a" });
  assert.deepEqual(appLink("intent://www.example.com/p?q=1#Intent;scheme=https;package=com.example;end"),
    { kind: "web", url: "https://www.example.com/p?q=1" });
  assert.deepEqual(appLink("intent://open#Intent;scheme=reddit;package=com.reddit.frontpage;end"),
    { kind: "android", pkg: "com.reddit.frontpage" });
  // a fallback that is the Play Store is the app, not a web version
  assert.deepEqual(appLink("intent://x#Intent;scheme=foo;package=com.foo;S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dcom.foo;end"),
    { kind: "android", pkg: "com.foo", page: true });
  assert.equal(appLink("intent:#Intent;scheme=geo;end"), null);         // phone-open-scheme's (Google Maps)
});

test("market: and Play Store pages name the package", () => {
  assert.deepEqual(appLink("market://details?id=com.instagram.android&referrer=x"), { kind: "android", pkg: "com.instagram.android" });
  assert.deepEqual(appLink("market://search?q=x"), { kind: "android", pkg: "" });
  assert.deepEqual(appLink("https://play.google.com/store/apps/details?id=com.zhiliaoapp.musically&hl=en"),
    { kind: "android", pkg: "com.zhiliaoapp.musically", page: true });
  assert.deepEqual(appLink("https://play.google.com/store/apps/details?id=bad id"), { kind: "android", pkg: "", page: true });
});

test("iPhone App Store links", () => {
  assert.deepEqual(appLink("itms-apps://itunes.apple.com/app/id284882215"), { kind: "ios" });
  assert.deepEqual(appLink("https://apps.apple.com/us/app/reddit/id1064216828"), { kind: "ios", page: true });
});

test("attribution hops give their web address, never another store", () => {
  assert.deepEqual(appLink("https://reddit.onelink.me/MRHZ?af_xp=custom&deep_link_value=https%3A%2F%2Fwww.reddit.com%2Fr%2Flinux%2F"),
    { kind: "web", url: "https://www.reddit.com/r/linux/" });
  assert.deepEqual(appLink("https://x.app.link/abc?%24fallback_url=https%3A%2F%2Fexample.com%2F"), { kind: "web", url: "https://example.com/" });
  assert.deepEqual(appLink("https://x.page.link/?link=https%3A%2F%2Fexample.com%2Fq&apn=com.x"), { kind: "web", url: "https://example.com/q" });
  assert.deepEqual(appLink("https://app.adj.st/x?adj_redirect=https%3A%2F%2Fapps.apple.com%2Fapp%2Fid1"), { kind: "hop" });
  assert.deepEqual(appLink("https://abc.onelink.me/x"), { kind: "hop" });
});

test("samePage and storePage", () => {
  assert.equal(samePage("https://www.reddit.com/r/linux/", "https://www.reddit.com/r/linux?x=1"), true);
  assert.equal(samePage("https://www.reddit.com/r/linux/", "https://www.reddit.com/r/rust/"), false);
  assert.deepEqual(storePage("https://play.google.com/store/apps/details?id=com.a.b"), { kind: "android", pkg: "com.a.b", page: true });
  assert.equal(storePage("https://example.com/"), null);
});
