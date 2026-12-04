/**
 * Share pages + per-entity social preview cards.
 *
 * WHY THIS LIVES ON THE BACKEND
 * The app itself is served by a STATIC host, and link-preview crawlers
 * (WhatsApp, Facebook, Telegram, X, iMessage) do not execute JavaScript — they
 * fetch raw HTML once and stop. A static host therefore cannot show a different
 * preview per profile/channel/video: one file serves every visitor. Only a
 * server can inject per-entity og: tags and render a matching image.
 *
 * WHAT IT DOES
 * GET /s/:kind/:id  ->  an HTML landing page carrying og: tags for that entity
 *                       plus a generated 1200x1200 preview card.
 * GET /s/:kind/:id/image.png -> the rendered card.
 *
 * `sharp` is an OPTIONAL dependency: it is required lazily inside a try/catch,
 * so a failed native build degrades to "branded card + correct title" and can
 * never take down push notifications.
 */
const admin = require("firebase-admin");

const APP_ORIGIN = process.env.APP_ORIGIN || "https://nexa-qydr.onrender.com";
const ANDROID_PACKAGE = process.env.ANDROID_PACKAGE || "com.nexa.messenger";

/* Each entity kind has its own page on the app host, so a profile link looks
   like a profile link. The pages are static shells: they carry no og: tags
   (a static host cannot vary them), so this backend stays the source of the
   per-entity tags and preview card. */
const PAGE_FILES = {
  profile: "profile.html",
  channel: "channel.html",
  group: "group.html",
  video: "video.html",
};

function sharePageUrl(kind, id) {
  const file = PAGE_FILES[kind];
  if (!file) return APP_ORIGIN + "/";
  return APP_ORIGIN + "/" + file + "?id=" + encodeURIComponent(id);
}

function cardUrl(kind, id) {
  return APP_ORIGIN + "/s/" + kind + "/" + encodeURIComponent(id) + "/image.png";
}
const CARD_SIZE = 1200;
const CARD_TTL_MS = 6 * 60 * 60 * 1000;
const IMAGE_TIMEOUT_MS = 8000;

let sharp = null;
try {
  sharp = require("sharp");
} catch (e) {
  console.warn("⚠️  share-cards: 'sharp' unavailable, using branded fallback cards:", e.message);
}

// ── tiny helpers ───────────────────────────────────────────────────────────
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function clip(s, n) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}

function initials(name) {
  return String(name || "N").trim().split(/\s+/).slice(0, 2)
    .map((w) => (w[0] || "").toUpperCase()).join("") || "N";
}

// Deterministic accent so the same entity always gets the same colour.
function accentFor(seed) {
  const palette = ["#1d6bf3", "#7c3aed", "#0891b2", "#db2777", "#059669", "#ea580c"];
  let h = 0;
  for (const ch of String(seed || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

/** Only http(s) images may be fetched — blocks file:// and SSRF to localhost. */
function isFetchableUrl(u) {
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") return false;
    if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

/* Only emit an image URL we would also agree to fetch. avatarUrl comes from a
   user-writable Firestore doc, so it must not be able to put a javascript: (or
   internal-host) URL into the landing page's src attribute. */
function safeImg(url, fallback) {
  return isFetchableUrl(url) ? url : fallback;
}

async function fetchImage(url) {
  if (!sharp || !url || !isFetchableUrl(url)) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), IMAGE_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const type = res.headers.get("content-type") || "";
    if (!/^image\//.test(type)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return null;
    return buf;
  } catch (e) {
    return null;
  }
}

// ── card rendering ─────────────────────────────────────────────────────────
/**
 * 1200x1200 card: dark gradient, big avatar or thumbnail on top, the name, a
 * subtitle and a Nexa wordmark. Square on purpose — these links get posted to
 * WhatsApp Status, which is a square/tall canvas (a 1.91:1 banner renders there
 * as a thin strip).
 */
/**
 * Greedy wrap with a rough glyph-advance estimate. SVG has no text metrics we
 * can read server-side, so we approximate and stay deliberately conservative —
 * under-filling the line is fine, overflowing the 1200px canvas is not (a long
 * display name used to run straight off the right edge).
 */
function wrapLines(text, maxWidth, fontSize, weight, maxLines) {
  const perChar = fontSize * (weight >= 700 ? 0.58 : 0.54);
  const maxChars = Math.max(8, Math.floor(maxWidth / perChar));
  const words = String(text == null ? "" : text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? cur + " " + w : w;
    if (next.length <= maxChars) {
      cur = next;
    } else {
      if (cur) lines.push(cur);
      cur = w.length > maxChars ? w.slice(0, maxChars) : w;
    }
    if (lines.length >= maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);

  // Anything that did not fit gets folded into an ellipsis on the last line.
  const shown = lines.join(" ");
  if (shown.length < String(text || "").length && lines.length) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] =
      (last.length > maxChars - 1 ? last.slice(0, maxChars - 1).trimEnd() : last) + "…";
  }
  return lines.length ? lines : [""];
}

async function renderCard({ title, subtitle, imageUrl, badge, seed }) {
  const accent = accentFor(seed || title);
  const label = clip(title, 70);
  const sub = clip(subtitle, 120);

  if (!sharp) return renderFallbackPng(label, sub, accent);

  const art = await fetchImage(imageUrl);
  const parts = [];
  parts.push(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0b1220"/>
          <stop offset="55%" stop-color="#070c16"/>
          <stop offset="100%" stop-color="#04070e"/>
        </linearGradient>
        <radialGradient id="glow" cx="50%" cy="38%" r="52%">
          <stop offset="0%" stop-color="${accent}" stop-opacity="0.42"/>
          <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#bg)"/>
      <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#glow)"/>
      <text x="600" y="1080" text-anchor="middle" font-family="sans-serif"
            font-size="34" font-weight="700" fill="#ffffff" fill-opacity="0.42"
            letter-spacing="3">NEXA</text>
    </svg>`));

  // Avatar / thumbnail: square with rounded corners, centred, above the text.
  const artSize = 470;
  const artX = (CARD_SIZE - artSize) / 2;
  const artY = 190;
  if (art) {
    try {
      const rounded = await sharp(art)
        .resize(artSize, artSize, { fit: "cover", position: "centre" })
        .composite([{
          input: Buffer.from(
            `<svg width="${artSize}" height="${artSize}">
               <rect width="${artSize}" height="${artSize}" rx="86" ry="86" fill="#fff"/>
             </svg>`),
          blend: "dest-in",
        }])
        .png()
        .toBuffer();
      parts.push(rounded);
    } catch (e) {
      // fall through to the initials tile
    }
  }
  if (parts.length === 1) {
    // No usable image. A video without a thumbnail gets a play glyph — caption
    // initials on a video card read as a bug, not a placeholder.
    const glyph = badge === "Video"
      ? `<path d="M ${artSize / 2 - 46} ${artSize / 2 - 76} L ${artSize / 2 + 84} ${artSize / 2}
                L ${artSize / 2 - 46} ${artSize / 2 + 76} Z" fill="#ffffff"/>`
      : `<text x="${artSize / 2}" y="${artSize / 2 + 62}" text-anchor="middle"
               font-family="sans-serif" font-size="180" font-weight="800"
               fill="#ffffff">${esc(initials(title))}</text>`;
    parts.push(Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${artSize}" height="${artSize}">
         <rect width="${artSize}" height="${artSize}" rx="86" ry="86" fill="${accent}"/>
         ${glyph}
       </svg>`));
  }

  const badgeSvg = badge
    ? `<text x="600" y="742" text-anchor="middle" font-family="sans-serif"
             font-size="30" font-weight="700" fill="${accent}"
             letter-spacing="2">${esc(badge.toUpperCase())}</text>`
    : "";

  // Title: shrink for long names, then wrap to at most 2 lines.
  const SAFE_W = 960;
  let titleSize = 66;
  if (label.length > 22) titleSize = 56;
  if (label.length > 34) titleSize = 46;
  if (label.length > 48) titleSize = 38;
  const titleLines = wrapLines(label, SAFE_W, titleSize, 800, 2);

  // Subtitle: one line, ellipsised.
  const subSize = 34;
  const subLines = wrapLines(sub, SAFE_W, subSize, 500, 1);

  let ty = badge ? 806 : 780;
  const titleSvg = titleLines
    .map((line, i) => `<text x="600" y="${ty + i * (titleSize + 8)}" text-anchor="middle"
        font-family="sans-serif" font-size="${titleSize}" font-weight="800"
        fill="#ffffff">${esc(line)}</text>`)
    .join("");
  ty += (titleLines.length - 1) * (titleSize + 8) + 46;
  const subSvg = `<text x="600" y="${ty}" text-anchor="middle"
        font-family="sans-serif" font-size="${subSize}" font-weight="500"
        fill="#9fb0c8">${esc(subLines[0])}</text>`;

  parts.push(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
       ${badgeSvg}${titleSvg}${subSvg}
     </svg>`));

  return sharp({
    create: {
      width: CARD_SIZE, height: CARD_SIZE, channels: 4,
      background: { r: 4, g: 7, b: 14, alpha: 1 },
    },
  })
    .composite(parts.map((input, i) => ({
      input,
      top: i === 1 ? Math.round(artY) : 0,
      left: i === 1 ? Math.round(artX) : 0,
    })))
    .jpeg({ quality: 88, progressive: true })
    .toBuffer();
}

/** Zero-dependency branded card, used when `sharp` is not installed. */
function renderFallbackPng(title, subtitle, accent) {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
       <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="#070c16"/>
       <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="${accent}" opacity="0.20"/>
       <text x="600" y="560" text-anchor="middle" font-family="sans-serif"
             font-size="150" font-weight="800" fill="#ffffff">${esc(initials(title))}</text>
       <text x="600" y="700" text-anchor="middle" font-family="sans-serif"
             font-size="58" font-weight="800" fill="#ffffff">${esc(title)}</text>
       <text x="600" y="766" text-anchor="middle" font-family="sans-serif"
             font-size="32" fill="#9fb0c8">${esc(subtitle)}</text>
     </svg>`);
}

// ── entity resolution ──────────────────────────────────────────────────────
async function resolveEntity(kind, id) {
  const db = admin.firestore();
  if (kind === "profile") {
    // Share links carry the @username, but a uid is also accepted. Try the doc
    // first (a miss is a cheap not-exists), then the username index. No length
    // heuristic — that silently rejected short-but-valid tokens.
    let snap = null;
    const direct = await db.collection("users").doc(id).get();
    if (direct.exists) snap = direct;
    if (!snap) {
      const q = await db.collection("users")
        .where("username", "==", String(id).replace(/^@/, "").toLowerCase())
        .limit(1).get();
      if (!q.empty) snap = q.docs[0];
    }
    if (!snap) return null;
    const u = snap.data() || {};
    return {
      title: u.displayName || (u.username ? "@" + u.username : "Nexa profile"),
      subtitle: u.username ? "@" + u.username : (u.bio || "On Nexa"),
      imageUrl: u.avatarUrl || u.photoURL || "",
      badge: "Profile",
      deepLink: `${APP_ORIGIN}/dashboard.html?profile=${encodeURIComponent(u.username || snap.id)}`,
    };
  }

  if (kind === "channel") {
    let d = await db.collection("channels").doc(id).get();
    if (!d.exists) {
      const q = await db.collection("channels").where("inviteCode", "==", id).limit(1).get();
      if (!q.empty) d = q.docs[0];
    }
    if (!d.exists) return null;
    const c = d.data() || {};
    const subs = c.subscribersCount || (c.subscriberUids || []).length || 0;
    return {
      title: c.name || "Nexa channel",
      subtitle: c.description || `${subs} subscriber${subs === 1 ? "" : "s"}`,
      imageUrl: c.avatarUrl || c.iconUrl || "",
      badge: "Channel",
      deepLink: `${APP_ORIGIN}/dashboard.html?joinChannel=${encodeURIComponent(c.inviteCode || d.id)}`,
    };
  }

  if (kind === "group") {
    let d = await db.collection("groups").doc(id).get();
    if (!d.exists) {
      const q = await db.collection("groups").where("inviteCode", "==", id).limit(1).get();
      if (!q.empty) d = q.docs[0];
    }
    if (!d.exists) return null;
    const g = d.data() || {};
    const n = g.membersCount || (g.memberUids || []).length || 0;
    return {
      title: g.name || "Nexa group",
      subtitle: g.description || `${n} member${n === 1 ? "" : "s"}`,
      imageUrl: g.avatarUrl || "",
      badge: "Group",
      deepLink: `${APP_ORIGIN}/dashboard.html?joinGroup=${encodeURIComponent(g.inviteCode || d.id)}`,
    };
  }

  if (kind === "video") {
    const d = await db.collection("videos").doc(id).get();
    if (!d.exists) return null;
    const v = d.data() || {};
    // Videos carry visibility; a private one must not get a public card just
    // because someone pasted its id into a share URL.
    if (v.visibility && v.visibility !== "public") return null;
    return {
      title: v.caption || v.title || "Watch on Nexa",
      subtitle: v.authorName ? "by " + v.authorName : "Nexa video",
      imageUrl: v.thumbUrl || "",
      badge: "Video",
      deepLink: `${APP_ORIGIN}/watch.html?v=${encodeURIComponent(d.id)}`,
    };
  }

  return null;
}

// ── routes ─────────────────────────────────────────────────────────────────
const cardCache = new Map(); // key -> { buf, at }

/* The page is served BY THE BACKEND, so og:url/og:image must point at the host
   that actually answered this request — using APP_ORIGIN (the static host)
   pointed crawlers at a /s/... URL that 404s there and no card ever rendered. */
/* ── "Open in Nexa" hand-off ────────────────────────────────────────────────
   The card is served by the BACKEND host, but the app lives on APP_ORIGIN, so
   a plain <a href> could only ever load the website. These builders produce a
   URL that asks the OS for the APP first:

   - androidIntentUrl: the intent:// form. Android hands the URL to
     com.nexa.messenger when it is installed (the APK claims APP_HOST), and
     follows browser_fallback_url when it is not.
   - nexaSchemeUrl: the custom scheme, for the installed PWA and as a second
     attempt on desktop.

   Both are generated server-side, so the card still works with JS disabled. */
function androidIntentUrl(target, fallbackHref) {
  const host = String(APP_ORIGIN).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  let path = String(target).replace(/^https?:\/\/[^/]+/, "");
  if (!path.startsWith("/")) path = "/" + path;
  const fb = encodeURIComponent(fallbackHref || target);
  return "intent://" + host + path + "#Intent;scheme=https;package=" + ANDROID_PACKAGE +
         ";S.browser_fallback_url=" + fb + ";end";
}

function nexaSchemeUrl(target) {
  const host = String(APP_ORIGIN).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  let path = String(target).replace(/^https?:\/\/[^/]+/, "");
  if (!path.startsWith("/")) path = "/" + path;
  return "nexa://" + host + path;
}

function shareHtml(kind, id, entity, selfOrigin) {
  const base = selfOrigin || APP_ORIGIN;
  /* og:url is the page people actually share (the entity's own page on the app
     host). og:image must stay on THIS host, because this backend is what
     renders the per-entity card — the app host is static and cannot. */
  const pageUrl = sharePageUrl(kind, id);
  const imgUrl = `${base}/s/${kind}/${encodeURIComponent(id)}/image.png`;
  const title = `${entity.title} · Nexa`;
  const desc = entity.subtitle || "Join the conversation on Nexa Messenger.";
  const open = `${APP_ORIGIN}/dashboard.html`;
  const appHref = androidIntentUrl(entity.deepLink, entity.deepLink);
  const schemeHref = nexaSchemeUrl(entity.deepLink);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>${esc(title)}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="Nexa Messenger">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="${esc(entity.title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(pageUrl)}">
<meta property="og:image" content="${esc(imgUrl)}">
<meta property="og:image:secure_url" content="${esc(imgUrl)}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="1200">
<meta property="og:image:alt" content="${esc(entity.title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(entity.title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(imgUrl)}">
<link rel="icon" type="image/png" sizes="32x32" href="${APP_ORIGIN}/icon-192.png">
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:radial-gradient(1000px 500px at 50% -10%,#13203a,#05080f 60%);
       font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
       color:#fff;padding:24px 18px}
  .c{width:100%;max-width:420px;text-align:center;
     background:rgba(16,24,38,.86);border:1px solid rgba(120,150,200,.22);
     border-radius:24px;padding:30px 26px;box-shadow:0 24px 70px -20px #000}
  .a{width:104px;height:104px;border-radius:26px;object-fit:cover;margin:0 auto 16px;
     display:block;background:#1d6bf3;font-size:40px;line-height:104px;font-weight:800}
  .k{font-size:11.5px;letter-spacing:2px;text-transform:uppercase;color:#6f8ab5;font-weight:700}
  .n{font-size:23px;font-weight:800;margin:8px 0 6px;line-height:1.25}
  .s{font-size:14px;color:#9fb0c8;line-height:1.5;margin-bottom:20px}
  .b{display:block;width:100%;padding:14px;border-radius:14px;border:none;cursor:pointer;
     background:linear-gradient(135deg,#1d6bf3,#0b4fd0);color:#fff;font-size:15.5px;
     font-weight:700;text-decoration:none;margin-bottom:10px}
  .g{display:block;width:100%;padding:13px;border-radius:14px;
     background:transparent;border:1px solid rgba(120,150,200,.28);color:#c9d8ee;
     font-size:14.5px;font-weight:600;text-decoration:none}
  .h{font-size:12px;color:#6f8ab5;margin-top:14px;line-height:1.5}
</style></head><body>
<div class="c">
  <img class="a" src="${esc(safeImg(entity.imageUrl, APP_ORIGIN + "/icon-192.png"))}" alt=""
       onerror="this.onerror=null;this.src='${APP_ORIGIN}/icon-192.png'">
  <div class="k">${esc(entity.badge)} on Nexa</div>
  <div class="n">${esc(entity.title)}</div>
  <div class="s">${esc(desc)}</div>
  <a class="b" id="nxOpen" href="${esc(appHref)}" data-target="${esc(entity.deepLink)}"
     data-scheme="${esc(schemeHref)}">Open in Nexa</a>
  <a class="g" href="${esc(open)}">Go to Nexa</a>
  <div class="h">Opens the Nexa app if you have it — otherwise continues in your browser.</div>
</div>
<script>
  // Inside the native app the WebView already has a session: continue straight
  // to the real destination instead of showing a landing card.
  try {
    if (/NexaMobileNative/.test(navigator.userAgent)) {
      location.replace(${JSON.stringify(entity.deepLink)});
    }
  } catch (e) {}

  // The primary button must actually OPEN THE APP, not just load the website.
  // The intent:// href does that with no JS on Android; this handler adds the
  // custom-scheme attempt for desktop/PWA and the browser fallback, using the
  // same visibilitychange detection join.html uses (a background timer can fire
  // while the app is foregrounded and pull the user back out).
  (function () {
    var btn = document.getElementById("nxOpen");
    if (!btn) return;
    var target = btn.getAttribute("data-target");
    var scheme = btn.getAttribute("data-scheme");
    var intent = btn.getAttribute("href");
    var isAndroid = /Android/i.test(navigator.userAgent || "");
    var busy = false;

    function attempt(url, onFail, delay) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        document.removeEventListener("visibilitychange", onHide);
        clearTimeout(timer);
        if (onFail) onFail();
      }
      function onHide() { if (document.visibilityState === "hidden") finish(); }
      document.addEventListener("visibilitychange", onHide);
      var timer = setTimeout(finish, delay || 1400);
      try { window.location.href = url; } catch (e) { finish(); }
    }

    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      if (busy) return;
      busy = true;
      var fallback = function () {
        busy = false;
        window.location.href = target;
      };
      if (isAndroid) {
        attempt(intent, function () {
          attempt(scheme, fallback, 900);
        }, 1400);
      } else {
        attempt(scheme, fallback, 900);
      }
    });
  })();
</script>
</body></html>`;
}

/* True when the request is a link-preview crawler rather than a person.
   Crawlers are the only clients that need the injected og: tags; everyone else
   gets the static shell, which keeps the fast path fast. Deliberately does NOT
   match a bare "Mozilla/5.0" -- that is every browser. */
const CRAWLER_UA = /(facebookexternalhit|facebot|whatsapp|telegrambot|twitterbot|slackbot|linkedinbot|discordbot|skypeuripreview|pinterest|embedly|redditbot|googlebot|bingbot|applebot|iframely|outbrain|vkshare|w3c_validator|quora link preview|mastodon|bluesky|cardyb|dingtalk|line\/|kakaotalk|viber)/i;

function wantsHtml(req) {
  const ua = String(req.get("user-agent") || "");
  if (!ua) return false;             // a bare curl is not a preview crawler
  if (CRAWLER_UA.test(ua)) return true;
  // Some clients send only a bot hint in the accept header.
  const accept = String(req.get("accept") || "");
  return /text\/html/.test(accept) && /bot|preview|crawler|spider/i.test(ua);
}

function mountShareRoutes(app) {
  /* The app host is STATIC: profile.html?channel.html/etc. are plain shells with
     no og: tags, because one static file cannot describe every profile. A
     crawler only ever fetches raw HTML, so the same URLs are ALSO answered here
     with the per-entity tags injected. Real browsers never see this route -- it
     only fires when a bot asks (see wantsHtml() below), so users get the fast
     static page and previews still work.

     This is why the links live under the entity's own name rather than /s/:
     the page a person shares and the page a crawler reads are the same URL. */
  const KIND_BY_FILE = {
    "profile.html": "profile",
    "channel.html": "channel",
    "group.html": "group",
    "video.html": "video",
  };

  app.get(["/profile.html", "/channel.html", "/group.html", "/video.html"], async (req, res, next) => {
    const kind = KIND_BY_FILE[String(req.path).replace(/^\//, "")];
    const id = req.query.id;
    // No id, or a human (not a bot) -> let the static host serve the shell.
    if (!kind || !id || !wantsHtml(req)) return next();
    try {
      const entity = await resolveEntity(kind, String(id));
      if (!entity) return res.status(404).send("This link is invalid or has expired.");
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=0, s-maxage=300");
      const proto = req.get("x-forwarded-proto") || req.protocol || "https";
      res.send(shareHtml(kind, String(id), entity, `${proto}://${req.get("host")}`));
    } catch (e) {
      console.error("share page error:", e.message);
      res.status(500).send("Could not load this link.");
    }
  });

  app.get("/s/:kind/:id", async (req, res) => {
    const { kind, id } = req.params;
    try {
      const entity = await resolveEntity(kind, id);
      if (!entity) return res.status(404).send("This link is invalid or has expired.");
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=0, s-maxage=300");
      const proto = req.get("x-forwarded-proto") || req.protocol || "https";
      const selfOrigin = `${proto}://${req.get("host")}`;
      res.send(shareHtml(kind, id, entity, selfOrigin));
    } catch (e) {
      console.error("share page error:", e.message);
      res.status(500).send("Could not load this link.");
    }
  });

  app.get("/s/:kind/:id/image.png", async (req, res) => {
    const { kind, id } = req.params;
    const key = `${kind}:${id}`;
    try {
      const hit = cardCache.get(key);
      if (hit && Date.now() - hit.at < CARD_TTL_MS) {
        res.set("Content-Type", "image/jpeg");
        res.set("Cache-Control", "public, max-age=3600, s-maxage=86400");
        return res.send(hit.buf);
      }
      const entity = await resolveEntity(kind, id);
      if (!entity) return res.status(404).end();
      const buf = await renderCard({
        title: entity.title,
        subtitle: entity.subtitle,
        imageUrl: entity.imageUrl,
        badge: entity.badge,
        seed: key,
      });
      cardCache.set(key, { buf, at: Date.now() });
      if (cardCache.size > 500) {
        const oldest = [...cardCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) cardCache.delete(oldest[0]);
      }
      res.set("Content-Type", sharp ? "image/jpeg" : "image/svg+xml");
      res.set("Cache-Control", "public, max-age=3600, s-maxage=86400");
      res.send(buf);
    } catch (e) {
      console.error("share card error:", e.message);
      res.status(500).end();
    }
  });
}

module.exports = {
  mountShareRoutes,
  resolveEntity,
  renderCard,
  shareHtml,
  sharePageUrl,
  cardUrl,
  wantsHtml,
  androidIntentUrl,
  nexaSchemeUrl,
  rasterAvailable: () => !!sharp,
};
