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
  channels: {
    c1: { name: "Nexa Design Weekly", handle: "@nexadesign", subscribersCount: 12480,
      inviteCode: "chan_code", isPublic: true },
    cpriv: { name: "Secret Studio", subscribersCount: 4, isPublic: false },
  },
  posts: {
    // keyed "<channelId>/<postId>"
    "c1/ptext": { text: "Shipping the new design system today.", createdAt: 1 },
    "c1/pphoto": { caption: "Grid study", authorName: "Ada Obi", image: "https://res.cloudinary.com/doasf3d1u/image/upload/sample.jpg",
      createdAt: Date.now() - 3 * 3600e3, viewsUids: ["a", "b", "c"], commentsCount: 2,
      reactions: { "\u2764": ["a", "b"] } },
    "c1/pvideo": { text: "Motion test", video: "https://res.cloudinary.com/doasf3d1u/video/upload/clip.mp4", createdAt: 3 },
    "c1/ppoll": {
      type: "poll", pollQuestion: "Which palette?",
      pollOptions: { opt_0: { text: "Cobalt", voters: [] }, opt_1: { text: "Emerald", voters: [] } },
      text: "\ud83d\udcca Poll: Which palette?", createdAt: 4,
    },
    "c1/pvoice": { audio: "https://res.cloudinary.com/doasf3d1u/video/upload/vn.webm", duration: 4200, createdAt: 5 },
    "c1/pfile": { fileUrl: "https://res.cloudinary.com/doasf3d1u/raw/upload/brief.pdf", fileName: "brief.pdf", createdAt: 6 },
    "cpriv/phidden": { text: "internal draft", createdAt: 7 },
  },
  videos: { v1: { caption: "Sunset over Accra", authorName: "Ama" } },
};

// Channels keep their posts in a subcollection, so the stub has to model
// channels/{id}/posts/{postId}. Everything else stays a flat collection.
const adminStub = {
  apps: [{}],
  firestore: () => ({
    collection: (coll) => ({
      doc: (id) => {
        const read = (bucket, key) => {
          const d = (DATA[bucket] || {})[key];
          return d
            ? { exists: true, id: key, data: () => d }
            : { exists: false, id: key, data: () => ({}) };
        };
        return {
          get: async () => read(coll, id),
          collection: (sub) => ({
            doc: (subId) => ({
              get: async () => read(sub, id + "/" + subId),
            }),
          }),
        };
      },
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

const {
  resolveEntity, shareHtml, renderCard, renderPostCard,
  postArtKind, postHeadline, postArtMeta, cloudThumbFor,
  postCaption, postEngagement, postAgo, fmtCount, fmtBytes, fmtClock,
  androidIntentUrl, nexaSchemeUrl,
} = require("./share-pages.js");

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
  // Counts land in og:description, so they are abbreviated ("12.5K"), never
  // the raw 12480 — a bare digit string reads as noise in a link preview.
  eq("channel subtitle counts subscribers", c.subtitle, "12.5K subscribers");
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

  console.log("\n5) channel post cards");
  const pt = await resolveEntity("post", "c1_ptext");
  ok("text post resolves", !!pt, JSON.stringify(pt));
  eq("post title is the post's own words", pt.title, "Shipping the new design system today.");
  eq("post badge is Post", pt.badge, "Post");
  eq("post carries the channel name", pt.channelName, "Nexa Design Weekly");
  ok("post subtitle mentions subscribers", /12\.5K subscribers/.test(pt.subtitle), pt.subtitle);
  ok("post deep link carries channelId_postId", /\?post=c1_ptext$/.test(pt.deepLink), pt.deepLink);
  eq("post art kind for text-only", pt.artKind, "text");

  // The token rule: ids never contain "_", so the FIRST underscore splits.
  const pp = await resolveEntity("post", "c1_pphoto");
  eq("photo post art kind", pp.artKind, "photo");
  eq("photo post art url is the image", pp.artUrl, "https://res.cloudinary.com/doasf3d1u/image/upload/sample.jpg");
  eq("photo post title uses the caption", pp.title, "Grid study");

  const pv = await resolveEntity("post", "c1_pvideo");
  eq("video post art kind", pv.artKind, "video");
  // A channel video post stores no thumbUrl, so the card derives a Cloudinary
  // poster frame exactly like the app does — otherwise the card has no art.
  ok("video post derives a Cloudinary poster",
    /\/video\/upload\/so_0,w_940\/clip\.jpg$/.test(pv.artUrl), pv.artUrl);

  const pl = await resolveEntity("post", "c1_ppoll");
  eq("poll post art kind", pl.artKind, "poll");
  eq("poll headline is the question", pl.title, "Which palette?");
  ok("poll subtitle counts options", /2 options/.test(pl.subtitle), pl.subtitle);

  const pvo = await resolveEntity("post", "c1_pvoice");
  eq("voice post art kind", pvo.artKind, "voice");
  ok("voice subtitle shows the duration", /4s voice note/.test(pvo.subtitle), pvo.subtitle);

  const pf = await resolveEntity("post", "c1_pfile");
  eq("file post art kind", pf.artKind, "file");
  ok("file subtitle names the attachment", /brief\.pdf/.test(pf.subtitle), pf.subtitle);

  console.log("\n5b) post card privacy + validation");
  // A post in a non-public channel must not be previewable — otherwise the
  // card leaks private content to anyone who guesses two ids.
  eq("post in a private channel resolves to null", await resolveEntity("post", "cpriv_phidden"), null);
  eq("missing post resolves to null", await resolveEntity("post", "c1_nope"), null);
  eq("missing channel resolves to null", await resolveEntity("post", "nope_ptext"), null);
  eq("token with no separator resolves to null", await resolveEntity("post", "c1ptext"), null);
  eq("token with an empty post id resolves to null", await resolveEntity("post", "c1_"), null);
  eq("token with an empty channel id resolves to null", await resolveEntity("post", "_ptext"), null);
  // Ids are alphanumeric only; anything else is not a real Firestore id.
  eq("token with punctuation is rejected", await resolveEntity("post", "c1_pt/../../x"), null);

  console.log("\n5c) post helpers");
  eq("cloudThumbFor converts a Cloudinary video to a poster",
    cloudThumbFor("https://res.cloudinary.com/x/video/upload/v1/clip.mp4"),
    "https://res.cloudinary.com/x/video/upload/so_0,w_940/v1/clip.jpg");
  eq("cloudThumbFor ignores non-Cloudinary urls", cloudThumbFor("https://cdn.test/clip.mp4"), "");
  eq("cloudThumbFor ignores non-video urls", cloudThumbFor("https://res.cloudinary.com/x/image/upload/a.jpg"), "");
  eq("postArtKind: poll wins over text", postArtKind({ type: "poll", pollOptions: {}, text: "x" }), "poll");
  eq("postArtKind: image", postArtKind({ image: "u" }), "photo");
  eq("postArtKind: video", postArtKind({ video: "u" }), "video");
  eq("postArtKind: file", postArtKind({ fileUrl: "u" }), "file");
  eq("postArtKind: audio", postArtKind({ audio: "u" }), "voice");
  eq("postArtKind: plain text", postArtKind({ text: "hello" }), "text");
  eq("postHeadline falls back to a generic line", postHeadline({}), "Post on Nexa");
  eq("postHeadline uses the poll question", postHeadline({ type: "poll", pollQuestion: "Q?", text: "ignored" }), "Q?");
  eq("postArtMeta formats a 90s voice note", postArtMeta({ duration: 90000 }, "voice"), "1m 30s voice note");
  eq("postArtMeta counts one option singularly",
    postArtMeta({ pollOptions: { a: {} } }, "poll"), "1 option");

  console.log("\n5c-2) post card content (what a recipient sees)");
  /* A channel MEDIA post keeps the author's words in `caption`, not `text` —
     the media composer writes it there. Reading only `text` is what shipped
     caption-less cards, so this is the regression that matters most. */
  eq("postCaption reads a media caption", postCaption({ caption: "Grid study" }), "Grid study");
  eq("postCaption reads a text post", postCaption({ text: "Hello" }), "Hello");
  eq("postCaption prefers caption over text", postCaption({ caption: "cap", text: "txt" }), "cap");
  eq("postCaption is empty when neither exists", postCaption({}), "");

  eq("fmtCount keeps a decimal below 100K", fmtCount(12480), "12.5K");
  eq("fmtCount drops a trailing .0", fmtCount(2000), "2K");
  eq("fmtCount rounds past 100K", fmtCount(184000), "184K");
  eq("fmtCount handles millions", fmtCount(2400000), "2.4M");
  eq("fmtCount leaves small numbers alone", fmtCount(642), "642");
  eq("fmtBytes renders MB", fmtBytes(4823421), "4.6 MB");
  eq("fmtBytes renders KB", fmtBytes(2048), "2 KB");
  eq("fmtBytes is blank for zero", fmtBytes(0), "");
  eq("fmtClock pads seconds", fmtClock(47000), "0:47");
  eq("fmtClock renders minutes", fmtClock(92000), "1:32");

  /* Engagement must read BOTH shapes the app writes: an array of uids
     (viewsUids) and a plain counter (viewsCount). */
  eq("engagement counts viewsUids",
    postEngagement({ viewsUids: ["a", "b", "c"], commentsCount: 2 }).views, 3);
  eq("engagement falls back to viewsCount",
    postEngagement({ viewsCount: 40 }).views, 40);
  eq("engagement sums reaction arrays",
    postEngagement({ reactions: { "\u2764": ["a", "b"], "\ud83d\udd25": ["c"] } }).reactions, 3);
  eq("engagement tolerates reaction numbers",
    postEngagement({ reactions: { "\u2764": 7 } }).reactions, 7);
  eq("engagement is zero for a bare post", postEngagement({}).views, 0);

  ok("postAgo says just now", postAgo(Date.now() - 5000) === "just now", postAgo(Date.now() - 5000));
  ok("postAgo says hours", /h ago$/.test(postAgo(Date.now() - 3 * 3600e3)));
  ok("postAgo says days", /d ago$/.test(postAgo(Date.now() - 3 * 86400e3)));
  eq("postAgo is blank without a timestamp", postAgo(null), "");
  // A Firestore Timestamp must be understood, not just a number.
  eq("postAgo accepts a Timestamp shape",
    postAgo({ toMillis: () => Date.now() - 3 * 3600e3 }), "3h ago");

  console.log("\n5d) post landing page");
  const postHtml = shareHtml("post", "c1_ptext", pt, "https://backend.test");
  ok("post page has og tags for the post", /property="og:title" content="Shipping the new design system today\."/.test(postHtml));
  ok("post page og:image is the generated card",
    /property="og:image" content="https:\/\/backend\.test\/s\/post\/c1_ptext\/image\.png"/.test(postHtml));
  ok("post page names the channel", /Nexa Design Weekly/.test(postHtml));
  ok("post page shows the post text, not a generic name", /Shipping the new design system today\./.test(postHtml));
  // The CTA must name the POST, not use the generic entity wording — the whole
  // point of the post card is that the recipient knows a specific post awaits.
  ok("post page CTA is post-specific", /Open this post in Nexa/.test(postHtml));
  ok("post page does not render the generic avatar block", !/<img class="a"/.test(postHtml));
  ok("post page still offers the browser escape hatch", /Open in browser/.test(postHtml));
  // The escape hatch must land on the POST, not the bare dashboard — otherwise
  // the desktop recipient arrives at an empty app with no idea what was shared.
  ok("the browser escape hatch keeps the post deep link",
    /<a class="g" href="https:\/\/nexa-qydr\.onrender\.com\/dashboard\.html\?post=c1_ptext"/.test(postHtml),
    (postHtml.match(/<a class="g"[^>]*>/) || [""])[0]);
  ok("post page keeps the app hand-off", /href="intent:\/\//.test(postHtml) && /data-scheme="nexa:\/\//.test(postHtml));
  ok("post intent targets dashboard.html with the post param",
    /intent:\/\/nexa-qydr\.onrender\.com\/dashboard\.html\?post=c1_ptext/.test(postHtml));
  // The page legitimately carries its own <script> block, so assert the
  // HEADLINE is escaped rather than that the document contains no script tag.
  const escapedPost = shareHtml("post", "x", {
    ...pt, headline: '<script>alert(1)</script>', title: '<script>alert(1)</script>',
  }, "https://b.test");
  ok("post headline is escaped", /&lt;script&gt;alert\(1\)/.test(escapedPost) && !/<script>alert/.test(escapedPost));

  console.log("\n5d-2) post landing page shows the post, not a name card");
  /* Each media kind must render its OWN preview element on the page. Before
     this, every post rendered as a bare headline and a "POST" label. */
  /* Resolve real post entities — the channel identity (name, handle, subscriber
     count, avatar) comes from the resolver, so a hand-built literal would not
     prove the page actually reads it. */
  const rPhoto = await resolveEntity("post", "c1_pphoto");
  const plPhoto = shareHtml("post", "c1_pphoto", rPhoto, "https://backend.test");
  ok("photo post page shows the image", /class="pc-hero"/.test(plPhoto));
  ok("photo post page shows the caption", /Grid study/.test(plPhoto));

  const plVideo = shareHtml("post", "c1_pvideo", {
    ...(await resolveEntity("post", "c1_pvideo")),
    artKind: "video", artUrl: "https://res.cloudinary.com/x/video/upload/a.jpg",
    raw: { caption: "Watch", duration: 92000 },
  }, "https://backend.test");
  ok("video post page shows a play affordance", /class="pc-play"/.test(plVideo));
  ok("video post page shows the duration", /1:32/.test(plVideo));

  const plPoll = shareHtml("post", "c1_ppoll", {
    ...(await resolveEntity("post", "c1_ppoll")), artKind: "poll",
    raw: { type: "poll", pollQuestion: "Q?", pollOptions: {
      a: { text: "Yes", voters: ["1", "2", "3"] }, b: { text: "No", voters: ["4"] } } },
  }, "https://backend.test");
  ok("poll post page renders option bars", /class="pc-ofill"/.test(plPoll));
  ok("poll post page renders the vote share", /75%/.test(plPoll));
  ok("poll post page renders the total votes", /4 votes/.test(plPoll));

  const plFile = shareHtml("post", "c1_pfile", {
    ...(await resolveEntity("post", "c1_pfile")), artKind: "file",
    raw: { fileUrl: "u", fileName: "brief.pdf", fileSize: 2048 },
  }, "https://backend.test");
  ok("file post page names the document", /brief\.pdf/.test(plFile));
  ok("file post page shows the size", /2 KB/.test(plFile));

  const plVoice = shareHtml("post", "c1_pvoice", {
    ...(await resolveEntity("post", "c1_pvoice")), artKind: "voice",
    raw: { audio: "u", duration: 47000 },
  }, "https://backend.test");
  ok("voice post page renders a waveform", /class="pc-wave"/.test(plVoice));
  ok("voice post page shows the duration", /0:47/.test(plVoice));

  ok("post page shows view counts", /views/.test(plPhoto));
  ok("post page shows the author", /Ada Obi/.test(plPhoto));
  ok("post page shows the subscriber count", /12\.5K subscribers/.test(plPhoto));
  ok("post page shows the channel handle", /@nexadesign/.test(plPhoto));

  /* The channel avatar must degrade to initials WITHOUT injecting HTML through
     an onerror attribute (that is how you get an XSS or a broken card). */
  const plAv = shareHtml("post", "c1_pav", {
    ...(await resolveEntity("post", "c1_ptext")),
    channelAvatar: "https://res.cloudinary.com/x/image/upload/av.jpg",
    raw: { text: "hi" },
  }, "https://backend.test");
  ok("avatar image is layered over the initials tile", /pc-av"><span>ND<\/span>/.test(plAv));
  ok("avatar fallback does not inject html via onerror", !/outerHTML=/.test(plAv));

  console.log("\n5e) post card rendering");
  const textCard = await renderPostCard(pt);
  ok("text post card renders", Buffer.isBuffer(textCard) && textCard.length > 1000, "bytes=" + (textCard && textCard.length));
  for (const [name, ent] of [
    ["photo", pp], ["video", pv], ["poll", pl], ["voice", pvo], ["file", pf],
  ]) {
    const buf = await renderPostCard(ent);
    ok(name + " post card renders", Buffer.isBuffer(buf) && buf.length > 1000, "bytes=" + (buf && buf.length));
  }
  // A video post whose thumbnail cannot be fetched must still produce art
  // (the drawn panel), never an empty hole.
  const deadArt = await renderPostCard({
    ...pv, artUrl: "https://127.0.0.1/nope.jpg", headline: "Motion test", channelName: "C", seed: "s",
  });
  ok("video post with a dead thumbnail still renders", Buffer.isBuffer(deadArt) && deadArt.length > 1000);
  const noArt = await renderPostCard({
    title: "A post with a very long headline that has to wrap across several lines to fit the card canvas properly",
    headline: "A post with a very long headline that has to wrap across several lines to fit the card canvas properly",
    channelName: "Nexa Design Weekly", artKind: "text", seed: "c:p",
  });
  ok("very long post headlines still render", Buffer.isBuffer(noArt) && noArt.length > 1000);

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " — " + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error("test crashed:", e);
  process.exit(1);
});
