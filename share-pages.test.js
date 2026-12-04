/**
 * Regression tests for share-pages.js.
 *
 * firebase-admin is stubbed at the module-loader level so this runs with no
 * credentials and no network. The functions under test are the real shipped
 * ones. Run: node share-pages.test.js
 */
const Module = require("module");
const assert = require("assert");

const DATA = {
  users: {
    u1: {
      displayName: "Ada Lovelace",
      username: "ada",
      avatarUrl: "https://res.cloudinary.com/doasf3d1u/image/upload/w_400,h_400,c_fill/sample.jpg",
    },
  },
  groups: { g1: { name: "Weekend Football", membersCount: 24, inviteCode: "grp_code" } },
  channels: { c1: { name: "Nexa Design Weekly", subscribersCount: 128, inviteCode: "chan_code" } },
  videos: { v1: { caption: "Sunset over Accra", authorName: "Ama" } },
};

const adminStub = {
  apps: [{}],
  firestore: () => ({
    collection: (coll) => ({
      doc: (id) => ({
        get: async () => {
          const d = (DATA[coll] || {})[id];
          return d
            ? { exists: true, id, data: () => d }
            : { exists: false, id, data: () => ({}) };
        },
      }),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
  }),
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === "firebase-admin") return "stub-firebase-admin";
  return origResolve.call(this, req, ...rest);
};
require.cache["stub-firebase-admin"] = {
  id: "stub-firebase-admin",
  filename: "stub-firebase-admin",
  loaded: true,
  exports: adminStub,
};

const { resolveEntity, shareHtml, renderCard, androidIntentUrl, nexaSchemeUrl } = require("./share-pages.js");

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  \u2713 " + name); }
  else { fail++; console.log("  \u2717 " + name + (extra ? "  -> " + extra : "")); }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, "got " + JSON.stringify(actual) + ", want " + JSON.stringify(expected));
}

(async () => {
  console.log("\n1) entity resolution");
  const p = await resolveEntity("profile", "u1");
  eq("profile title is the display name", p.title, "Ada Lovelace");
  eq("profile subtitle is the handle", p.subtitle, "@ada");
  eq("profile badge", p.badge, "Profile");
  ok("profile deep link carries the username", /profile=ada$/.test(p.deepLink));

  const g = await resolveEntity("group", "g1");
  eq("group title", g.title, "Weekend Football");
  eq("group subtitle counts members", g.subtitle, "24 members");
  ok("group deep link carries the invite code", /joinGroup=grp_code$/.test(g.deepLink));

  const c = await resolveEntity("channel", "c1");
  eq("channel title", c.title, "Nexa Design Weekly");
  eq("channel subtitle counts subscribers", c.subtitle, "128 subscribers");
  ok("channel deep link carries the invite code", /joinChannel=chan_code$/.test(c.deepLink));

  const v = await resolveEntity("video", "v1");
  eq("video title is the caption", v.title, "Sunset over Accra");
  eq("video subtitle credits the author", v.subtitle, "by Ama");
  ok("video deep link is the watch page", /watch\.html\?v=v1$/.test(v.deepLink));

  eq("unknown entity resolves to null", await resolveEntity("profile", "nope"), null);
  eq("unknown kind resolves to null", await resolveEntity("bogus", "u1"), null);

  // A private video must not get a public preview card.
  DATA.videos.vpriv = { caption: "Secret draft", authorName: "Ama", visibility: "private" };
  eq("private video resolves to null", await resolveEntity("video", "vpriv"), null);
  DATA.videos.vpub = { caption: "Public clip", authorName: "Ama", visibility: "public" };
  ok("public video still resolves", (await resolveEntity("video", "vpub")).title === "Public clip");

  console.log("\n2) og tags point at the host that served the page");
  const html = shareHtml("profile", "u1", p, "https://backend.test");
  ok("og:url uses the request origin", /property="og:url" content="https:\/\/backend\.test\/s\/profile\/u1"/.test(html));
  ok("og:image uses the request origin", /property="og:image" content="https:\/\/backend\.test\/s\/profile\/u1\/image\.png"/.test(html));
  ok("card declares 1200x1200", /og:image:width" content="1200"/.test(html) && /og:image:height" content="1200"/.test(html));
  ok("twitter card is a large image", /name="twitter:card" content="summary_large_image"/.test(html));
  ok("title is entity-specific", /property="og:title" content="Ada Lovelace"/.test(html));

  console.log("\n2b) \"Open in Nexa\" opens the APP, not the website");
  // The card is served by the backend host but the app lives on APP_ORIGIN, so
  // a plain href could only ever load the site. The primary button must carry
  // an intent:// URL (Android) that names the package, and a nexa:// fallback.
  const grpCard = shareHtml("group", "g1", g, "https://backend.test");
  const btn = (grpCard.match(/<a class="b"[^>]*>/s) || [""])[0];
  ok("primary button is an intent:// URL", /href="intent:\/\//.test(btn), btn);
  ok("intent names the Android package", /package=com\.nexa\.messenger/.test(btn), btn);
  ok("intent targets the app host, not the backend host",
    /intent:\/\/nexa-qydr\.onrender\.com\//.test(btn) && !/intent:\/\/backend\.test/.test(btn), btn);
  ok("intent carries the real destination as browser fallback",
    /S\.browser_fallback_url=https%3A%2F%2Fnexa-qydr\.onrender\.com%2Fdashboard\.html/.test(btn), btn);
  ok("intent ends with ;end", /;end"/.test(btn), btn);
  ok("button carries a nexa:// scheme fallback",
    /data-scheme="nexa:\/\/nexa-qydr\.onrender\.com\/dashboard\.html/.test(btn), btn);
  ok("button carries the plain target for the final fallback",
    /data-target="https:\/\/nexa-qydr\.onrender\.com\/dashboard\.html/.test(btn), btn);
  ok("the browser escape hatch is labelled plainly", />Open in browser</.test(grpCard));
  ok("the old ambiguous 'Go to Nexa' label is gone", !/>Go to Nexa</.test(grpCard));
  // The tap must try the custom scheme FIRST. The APK's https App Links only
  // cover /join.html and /watch.html, so an intent:// to dashboard.html matches
  // no filter and Android falls straight through to the browser.
  ok("the custom scheme is attempted before the intent",
    grpCard.indexOf('attempt(scheme, function () {') > -1 &&
    grpCard.indexOf('attempt(scheme, function () {') < grpCard.indexOf('attempt(intent, fallback'));
  ok("the intent is still tried as a second attempt", /attempt\(intent, fallback/.test(grpCard));
  ok("the site button points at the app host", /<a class="g" href="https:\/\/nexa-qydr\.onrender\.com\/dashboard\.html"/.test(grpCard));

  // The intent must hit a path the APK declares as an App Link, or Android
  // matches nothing and jumps to the browser (the reported "clicking Open in
  // Nexa opens the site" bug). Claimed paths: /join.html and /watch.html.
  const intentFor = (kind, deepLink) => {
    const html = shareHtml(kind, "x1", { title: "T", subtitle: "", badge: "B", deepLink, imageUrl: null }, "https://b.test");
    return (html.match(/href="(intent:[^"]*)"/) || [""])[1];
  };
  const grp = intentFor("group", "https://nexa-qydr.onrender.com/dashboard.html?joinGroup=grp_code");
  ok("group intent targets the claimed join.html path",
    /intent:\/\/nexa-qydr\.onrender\.com\/join\.html\?joinGroup=grp_code/.test(grp), grp);
  const chan = intentFor("channel", "https://nexa-qydr.onrender.com/dashboard.html?joinChannel=chan_code");
  ok("channel intent targets the claimed join.html path",
    /intent:\/\/nexa-qydr\.onrender\.com\/join\.html\?joinChannel=chan_code/.test(chan), chan);
  const vid = intentFor("video", "https://nexa-qydr.onrender.com/watch.html?v=v1");
  ok("video intent targets the claimed watch.html path",
    /intent:\/\/nexa-qydr\.onrender\.com\/watch\.html\?v=v1/.test(vid), vid);
  // Whatever the intent points at, the browser fallback stays the real page.
  ok("the browser fallback still points at the real destination",
    /browser_fallback_url=https%3A%2F%2Fnexa-qydr\.onrender\.com%2Fdashboard\.html%3FjoinGroup/.test(grp), grp);

  const intent = androidIntentUrl("https://nexa-qydr.onrender.com/watch.html?v=abc", "https://nexa-qydr.onrender.com/watch.html?v=abc");
  ok("androidIntentUrl keeps the query string", /intent:\/\/nexa-qydr\.onrender\.com\/watch\.html\?v=abc#Intent;/.test(intent), intent);
  const scheme = nexaSchemeUrl("https://nexa-qydr.onrender.com/dashboard.html?profile=ada");
  ok("nexaSchemeUrl rewrites the origin to the scheme",
    scheme === "nexa://nexa-qydr.onrender.com/dashboard.html?profile=ada", scheme);
  ok("a bare path still produces a valid intent",
    /intent:\/\/nexa-qydr\.onrender\.com\/dashboard\.html#Intent;/.test(androidIntentUrl("/dashboard.html")),
    androidIntentUrl("/dashboard.html"));

  console.log("\n3) escaping");
  const nasty = shareHtml("profile", "u1", {
    title: '<script>alert(1)</script>', subtitle: 'a"b', imageUrl: "javascript:alert(1)",
    badge: "Profile", deepLink: "https://x/?a=1&b=2",
  }, "https://backend.test");
  ok("angle brackets are escaped in og:title", !/<script>alert/.test(nasty));
  ok("quotes are escaped", /content="a&quot;b"/.test(nasty));
  ok("javascript: image url is not emitted raw", !/src="javascript:/.test(nasty));
  ok("ampersands in links are escaped", /b=2/.test(nasty) && !/href="https:\/\/x\/\?a=1&b=2"/.test(nasty));

  console.log("\n4) card rendering");
  const card = await renderCard({ title: "Ada Lovelace", subtitle: "@ada", imageUrl: "", badge: "Profile", seed: "p:1" });
  ok("card returns a buffer", Buffer.isBuffer(card) && card.length > 1000, "bytes=" + (card && card.length));
  const isJpeg = card[0] === 0xff && card[1] === 0xd8;
  const isSvg = card.slice(0, 5).toString() === "<svg ";
  ok("card is a real raster (or svg fallback)", isJpeg || isSvg, isJpeg ? "jpeg" : "svg");

  const long = await renderCard({
    title: "Bartholomew Featherstonehaugh-Winterbottom the Third of Canterbury",
    subtitle: "a very long subtitle that should be ellipsised rather than allowed to run off the canvas edge",
    imageUrl: "", badge: "Profile", seed: "p:2",
  });
  ok("very long names still render", Buffer.isBuffer(long) && long.length > 1000);

  // A video with no thumbnail should still produce a card (play glyph, not a hole).
  const noThumb = await renderCard({
    title: "Sunset over Accra", subtitle: "by Ama", imageUrl: "", badge: "Video", seed: "v:1",
  });
  ok("video without a thumbnail still renders", Buffer.isBuffer(noThumb) && noThumb.length > 1000);

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " — " + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error("test crashed:", e);
  process.exit(1);
});
