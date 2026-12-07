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
  /* Measured: an 800-weight line at 62px renders ~0.63em per char, so a 0.58
     estimate let long headlines spill past the card margins. Bias high — a
     slightly early wrap is invisible, an overflow is not. */
  const perChar = fontSize * (weight >= 700 ? 0.66 : 0.58);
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
      subtitle: c.description || `${fmtCount(subs)} subscriber${subs === 1 ? "" : "s"}`,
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

  if (kind === "post") {
    /* Token is "<channelId>_<postId>". Firestore auto-ids are [A-Za-z0-9]{20}
       with no underscore, so the FIRST underscore is always the separator and
       the ids can never contain one themselves. */
    const token = String(id || "");
    const cut = token.indexOf("_");
    if (cut <= 0) return null;
    const channelId = token.slice(0, cut);
    const postId = token.slice(cut + 1);
    if (!channelId || !postId) return null;
    if (!/^[A-Za-z0-9]+$/.test(channelId) || !/^[A-Za-z0-9]+$/.test(postId)) return null;

    const chSnap = await db.collection("channels").doc(channelId).get();
    if (!chSnap.exists) return null;
    const c = chSnap.data() || {};
    // A post inside a non-public channel must not get a public card just
    // because someone pasted its ids into a share URL (same rule as videos).
    if (c.isPublic === false) return null;

    const postSnap = await db.collection("channels").doc(channelId).collection("posts").doc(postId).get();
    if (!postSnap.exists) return null;
    const p = postSnap.data() || {};

    const artKind = postArtKind(p);
    const headline = postHeadline(p);
    const artMeta = postArtMeta(p, artKind);
    const subs = c.subscribersCount || (c.subscriberUids || []).length || 0;
    const subtitleBits = [];
    if (artMeta) subtitleBits.push(artMeta);
    subtitleBits.push(
      subs ? `${fmtCount(subs)} subscriber${subs === 1 ? "" : "s"}` : "Nexa channel"
    );
    return {
      title: clip(headline, 90),
      subtitle: subtitleBits.join(" · "),
      imageUrl: postArtUrl(p, artKind),
      badge: "Post",
      channelName: c.name || "Nexa channel",
      channelHandle: c.handle || "",
      channelAvatar: c.avatarUrl || "",
      subscriberCount: subs,
      headline,
      artKind,
      artUrl: postArtUrl(p, artKind),
      artMeta,
      pollOptions: p.pollOptions || null,
      // The card renders from the post doc itself (caption, duration, file size,
      // engagement, author), so it needs the raw record rather than only the
      // handful of fields the og: tags use.
      raw: p,
      authorName: p.authorName || "",
      createdAt: postTsMs(p.createdAt),
      duration: Number(p.duration) || 0,
      fileName: p.fileName || "",
      fileSize: Number(p.fileSize) || 0,
      seed: `${channelId}:${postId}`,
      deepLink: `${APP_ORIGIN}/dashboard.html?post=${encodeURIComponent(channelId + "_" + postId)}`,
    };
  }

  return null;
}

// ── channel post helpers (used by the resolver AND the card) ───────────────
// ── channel post cards ─────────────────────────────────────────────────────
/* A post card is deliberately NOT the same shape as a profile/channel/video
   card. Those are entities, and "square avatar above a name" reads correctly
   for an entity. A post is a piece of CONTENT, so the content is the hero and
   the channel becomes the byline.

   The card is built to answer three questions at a glance in a chat list,
   before anyone taps:
     what is this?        -> the media, or the post's own words, set large
     who posted it?       -> channel avatar + name + handle
     is it worth opening? -> when, plus views / comments / reactions
   That is what a real social card carries, and what makes a shared post read
   as a post rather than a faceless "follow this channel" tile. */
const POST_PAD = 100;
const POST_W = CARD_SIZE - POST_PAD * 2;   // 1000
const POST_ART_Y = 214;
const POST_ART_H = 560;
const POST_CHIP = 92;                      // channel avatar size
const POST_META_Y = 1074;

/** createdAt may be a number, a Firestore Timestamp, or a {seconds} shape. */
function postTsMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v.seconds === "number") return v.seconds * 1000;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function postAgo(ts) {
  const ms = postTsMs(ts);
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 0) return "just now";
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + "m ago";
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + "h ago";
  const days = Math.floor(hrs / 24);
  if (days < 7) return days + "d ago";
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return weeks + "w ago";
  return Math.floor(days / 30) + "mo ago";
}

function fmtCount(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  // One decimal keeps 12,480 readable as 12.5K; only past 100K does the extra
  // digit stop being useful.
  if (v < 100000) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  if (v < 1000000) return Math.round(v / 1000) + "K";
  return (v / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (!v) return "";
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return Math.round(v / 1024) + " KB";
  return (v / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
}

function fmtClock(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ":" + String(s).padStart(2, "0");
}

/** Cloudinary renders a poster frame for a video; mirror the app's own rule. */
function cloudThumbFor(url) {
  const u = String(url || "");
  if (u.indexOf("res.cloudinary.com") === -1 || u.indexOf("/video/upload/") === -1) return "";
  return u.replace("/video/upload/", "/video/upload/so_0,w_940/")
    .replace(/\.(mp4|webm|mov|m4v|avi|ogv)(\?.*)?$/i, ".jpg$2");
}

function postArtKind(p) {
  if (p.type === "poll" && p.pollOptions) return "poll";
  if (p.image) return "photo";
  if (p.video) return "video";
  if (p.fileUrl) return "file";
  if (p.audio) return "voice";
  return "text";
}

/* A media post stores the author's caption in `caption` (the media composer
   writes it there, the same field 1:1 and group messages use); a text post
   stores it in `text`. Reading only `text` is why a shared photo arrived with
   no words on it at all. */
function postCaption(p) {
  return String(p.caption || p.text || "").trim();
}

function postHeadline(p) {
  if (p.type === "poll" && p.pollQuestion) return String(p.pollQuestion).trim();
  return postCaption(p) || "Post on Nexa";
}

function postOptionCount(p) {
  return Object.keys(p.pollOptions || {}).length;
}

/** A media descriptor for the card art — empty for a plain text post. */
function postArtUrl(p, kind) {
  if (kind === "photo") return String(p.image || "");
  if (kind === "video") return String(p.thumbUrl || cloudThumbFor(p.video) || "");
  return "";
}

function postEngagement(p) {
  let reactions = 0;
  const r = p.reactions || {};
  for (const k of Object.keys(r)) {
    const v = r[k];
    reactions += Array.isArray(v) ? v.length : (typeof v === "number" ? v : 0);
  }
  const views = Array.isArray(p.viewsUids) && p.viewsUids.length
    ? p.viewsUids.length
    : (Number(p.viewsCount) || 0);
  return { views, comments: Number(p.commentsCount) || 0, reactions };
}

function postArtMeta(p, kind) {
  if (kind === "poll") {
    const n = postOptionCount(p);
    const votes = Object.keys(p.pollOptions || {}).reduce(
      (a, k) => a + ((p.pollOptions[k] || {}).voters || []).length, 0);
    const bits = [n ? n + " option" + (n === 1 ? "" : "s") : "Poll"];
    if (votes) bits.push(fmtCount(votes) + " vote" + (votes === 1 ? "" : "s"));
    return bits.join(" · ");
  }
  if (kind === "voice") {
    const ms = Number(p.duration || 0);
    if (!(ms > 0)) return "Voice note";
    // Prose, not a timecode: this string lands in the og:description.
    const secs = Math.max(1, Math.round(ms / 1000));
    const mins = Math.floor(secs / 60);
    return (mins ? mins + "m " : "") + (secs % 60) + "s voice note";
  }
  if (kind === "file") return String(p.fileName || "Attachment");
  if (kind === "video") {
    const ms = Number(p.duration || 0);
    return ms > 0 ? "Video · " + fmtClock(ms) : "Video";
  }
  return "";
}

function postBgSvg(accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <defs>
      <linearGradient id="pbg" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0%" stop-color="#0d1526"/>
        <stop offset="52%" stop-color="#080e1a"/>
        <stop offset="100%" stop-color="#04070e"/>
      </linearGradient>
      <radialGradient id="pglow" cx="26%" cy="8%" r="62%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.30"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="pglow2" cx="88%" cy="96%" r="52%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#pbg)"/>
    <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#pglow)"/>
    <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#pglow2)"/>
  </svg>`;
}

/** Placeholder tile under the channel avatar, used when no avatar loads. */
function postChipSvg(entity, accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <rect x="${POST_PAD}" y="84" width="${POST_CHIP}" height="${POST_CHIP}" rx="26"
          fill="${accent}" fill-opacity="0.22" stroke="${accent}" stroke-opacity="0.5" stroke-width="2"/>
    <text x="${POST_PAD + POST_CHIP / 2}" y="${84 + POST_CHIP / 2 + 20}" text-anchor="middle"
          font-family="sans-serif" font-size="44" font-weight="800"
          fill="#ffffff">${esc(initials(entity.channelName || "N"))}</text>
  </svg>`;
}

function postHeaderSvg(entity, accent) {
  const name = clip(entity.channelName || "Nexa channel", 26);
  const subs = Number(entity.subscriberCount) || 0;
  const handle = entity.channelHandle ? String(entity.channelHandle) : "";
  const byBits = [];
  if (handle) byBits.push(handle.charAt(0) === "@" ? handle : "@" + handle);
  byBits.push(subs ? fmtCount(subs) + " subscriber" + (subs === 1 ? "" : "s") : "Nexa channel");
  const byline = byBits.join("  ·  ");

  // Verified tick sits just after the name; estimate the name width so the two
  // never collide (SVG has no text metrics without extra deps).
  const nameW = Math.min(name.length, 26) * 40 * 0.58;
  const tickX = POST_PAD + POST_CHIP + 24 + nameW + 22;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <text x="${POST_PAD + POST_CHIP + 24}" y="130" font-family="sans-serif"
          font-size="40" font-weight="800" fill="#f2f6fd">${esc(name)}</text>
    <circle cx="${tickX}" cy="116" r="15" fill="${accent}"/>
    <path d="M ${tickX - 6} 116 L ${tickX - 1.5} 121 L ${tickX + 7} 110"
          fill="none" stroke="#ffffff" stroke-width="3.4"
          stroke-linecap="round" stroke-linejoin="round"/>
    <text x="${POST_PAD + POST_CHIP + 24}" y="172" font-family="sans-serif"
          font-size="25" font-weight="600" fill="#8ea2c1">${esc(clip(byline, 52))}</text>
    <rect x="${CARD_SIZE - POST_PAD - 208}" y="92" width="208" height="50" rx="25"
          fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-opacity="0.42" stroke-width="2"/>
    <text x="${CARD_SIZE - POST_PAD - 104}" y="126" text-anchor="middle"
          font-family="sans-serif" font-size="20" font-weight="800"
          fill="${accent}" letter-spacing="2.4">CHANNEL POST</text>
  </svg>`;
}

function postPlaySvg(accent) {
  const cx = POST_PAD + POST_W / 2;
  const cy = POST_ART_Y + POST_ART_H / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <circle cx="${cx}" cy="${cy}" r="78" fill="#000000" fill-opacity="0.34"/>
    <circle cx="${cx}" cy="${cy}" r="78" fill="${accent}" fill-opacity="0.55"/>
    <circle cx="${cx}" cy="${cy}" r="78" fill="none" stroke="#ffffff" stroke-opacity="0.62" stroke-width="3"/>
    <path d="M ${cx - 20} ${cy - 34} L ${cx + 36} ${cy} L ${cx - 20} ${cy + 34} Z" fill="#ffffff"/>
  </svg>`;
}

/** Duration pill riding the bottom-right of a video's art. */
function postDurationSvg(ms) {
  if (!(Number(ms) > 0)) return "";
  const label = fmtClock(ms);
  const w = 34 + label.length * 19;
  const x = POST_PAD + POST_W - 28 - w;
  const y = POST_ART_Y + POST_ART_H - 28 - 52;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <rect x="${x}" y="${y}" width="${w}" height="52" rx="16" fill="#000000" fill-opacity="0.62"/>
    <text x="${x + w / 2}" y="${y + 35}" text-anchor="middle" font-family="sans-serif"
          font-size="26" font-weight="700" fill="#ffffff">${esc(label)}</text>
  </svg>`;
}

/** A rounded frame at an explicit y/height, for panels that size to content. */
function postFrameAt(accent, y, h) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <rect x="${POST_PAD}" y="${y}" width="${POST_W}" height="${h}" rx="40"
          fill="${accent}" fill-opacity="0.07"
          stroke="${accent}" stroke-opacity="0.32" stroke-width="2"/>
  </svg>`;
}

function postArtFrameSvg(accent, hasImage) {
  const inner = hasImage
    ? ""
    : `<rect x="${POST_PAD}" y="${POST_ART_Y}" width="${POST_W}" height="${POST_ART_H}" rx="40"
             fill="${accent}" fill-opacity="0.09"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    ${inner}
    <rect x="${POST_PAD}" y="${POST_ART_Y}" width="${POST_W}" height="${POST_ART_H}" rx="40"
          fill="none" stroke="${accent}" stroke-opacity="${hasImage ? 0.30 : 0.34}" stroke-width="2"/>
  </svg>`;
}

/** Poll gets a drawn ballot: real bars, real vote shares when anyone voted. */
function postPollPanelSvg(entity, accent, y0) {
  const opts = Object.keys(entity.pollOptions || {}).slice(0, 4)
    .map((k) => entity.pollOptions[k] || {});
  const counts = opts.map((o) => ((o.voters || []).length));
  const total = counts.reduce((a, b) => a + b, 0);
  const rowH = 84;
  const gap = 22;
  const rows = opts.map((o, i) => {
    const oy = y0 + 66 + i * (rowH + gap);
    // With votes the bar is the share; before anyone votes, full-width rails
    // keep the options reading as a ballot rather than empty lines.
    const frac = total ? counts[i] / total : 1;
    const barW = Math.max(60, Math.round((POST_W - 88) * frac));
    const pct = total ? Math.round((counts[i] / total) * 100) + "%" : "";
    return `<rect x="${POST_PAD + 44}" y="${oy}" width="${POST_W - 88}" height="${rowH}" rx="26"
                 fill="#ffffff" fill-opacity="0.05"/>
            <rect x="${POST_PAD + 44}" y="${oy}" width="${barW}" height="${rowH}" rx="26"
                 fill="${accent}" fill-opacity="${0.62 - i * 0.09}"/>
            <text x="${POST_PAD + 78}" y="${oy + 54}" font-family="sans-serif"
                 font-size="30" font-weight="700" fill="#ffffff">${esc(clip(o.text || "", 30))}</text>
            ${pct ? `<text x="${POST_PAD + POST_W - 78}" y="${oy + 54}" text-anchor="end"
                 font-family="sans-serif" font-size="28" font-weight="800"
                 fill="#dbe6f7">${esc(pct)}</text>` : ""}`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <text x="${POST_PAD + 44}" y="${y0 + 30}" font-family="sans-serif"
          font-size="23" font-weight="800" fill="${accent}" letter-spacing="3">POLL</text>
    ${rows}
  </svg>`;
}

/** Height the poll ballot needs for its option count. */
function postPollHeight(entity) {
  const n = Math.min(4, Math.max(1, Object.keys(entity.pollOptions || {}).length));
  return 66 + n * 84 + (n - 1) * 22 + 30;
}

function postVoicePanelSvg(entity, accent, y0, h) {
  const midY = y0 + h / 2;
  let seed = 0;
  for (const ch of String(entity.seed || "v")) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const bars = [];
  const n = 40;
  const step = (POST_W - 200) / n;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const bh = 40 + (seed % 150);
    const played = i < n * 0.34;
    bars.push(`<rect x="${Math.round(POST_PAD + 120 + i * step)}" y="${Math.round(midY - bh / 2)}"
      width="9" height="${bh}" rx="4.5" fill="${played ? accent : "#ffffff"}"
      fill-opacity="${played ? 0.95 : 0.22}"/>`);
  }
  const ms = Number(entity.duration || 0);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <text x="${POST_PAD + 56}" y="${y0 + 44}" font-family="sans-serif"
          font-size="22" font-weight="800" fill="${accent}" letter-spacing="3">VOICE NOTE</text>
    <circle cx="${POST_PAD + 90}" cy="${midY}" r="32" fill="${accent}"/>
    <path d="M ${POST_PAD + 82} ${midY - 14} L ${POST_PAD + 103} ${midY}
             L ${POST_PAD + 82} ${midY + 14} Z" fill="#ffffff"/>
    ${bars.join("")}
    <text x="${POST_PAD + POST_W - 56}" y="${midY + 10}" text-anchor="end"
          font-family="sans-serif" font-size="27" font-weight="700"
          fill="#dbe6f7">${esc(ms > 0 ? fmtClock(ms) : "Voice note")}</text>
  </svg>`;
}

function postFilePanelSvg(entity, accent, y0, h) {
  const name = clip(entity.fileName || "Attachment", 38);
  const size = fmtBytes(entity.fileSize);
  const ext = (String(entity.fileName || "").split(".").pop() || "").toUpperCase().slice(0, 5);
  const cardH = h - 72;
  const cardY = y0 + 36;
  const iconY = cardY + cardH / 2 - 54;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <text x="${POST_PAD + 56}" y="${y0 + 44}" font-family="sans-serif"
          font-size="22" font-weight="800" fill="${accent}" letter-spacing="3">DOCUMENT</text>
    <rect x="${POST_PAD + 56}" y="${cardY}" width="${POST_W - 112}" height="${cardH}" rx="26"
          fill="#ffffff" fill-opacity="0.055"/>
    <rect x="${POST_PAD + 92}" y="${iconY}" width="108" height="108" rx="20"
          fill="${accent}" fill-opacity="0.24"/>
    <path d="M ${POST_PAD + 146} ${iconY + 20} L ${POST_PAD + 176} ${iconY + 50}
             L ${POST_PAD + 176} ${iconY + 88} L ${POST_PAD + 116} ${iconY + 88}
             L ${POST_PAD + 116} ${iconY + 20} Z" fill="${accent}" fill-opacity="0.95"/>
    <path d="M ${POST_PAD + 146} ${iconY + 20} L ${POST_PAD + 176} ${iconY + 50}
             L ${POST_PAD + 146} ${iconY + 50} Z" fill="#0a1020" fill-opacity="0.45"/>
    <text x="${POST_PAD + 228}" y="${iconY + 44}" font-family="sans-serif"
          font-size="30" font-weight="700" fill="#f2f6fd">${esc(name)}</text>
    <text x="${POST_PAD + 228}" y="${iconY + 86}" font-family="sans-serif"
          font-size="24" font-weight="600" fill="#8ea2c1">${esc([ext, size].filter(Boolean).join("  ·  ") || "Document")}</text>
    <text x="${POST_PAD + POST_W - 92}" y="${iconY + 66}" text-anchor="end"
          font-family="sans-serif" font-size="23" font-weight="800"
          fill="${accent}">DOWNLOAD</text>
  </svg>`;
}

/** The post's own words. Centred for a text-only post (it is the whole card),
    left-aligned under art (it is a caption).

    Layout and rendering are separate so the caller can measure the block and
    then place it — picking a y AFTER knowing the height, rather than patching
    coordinates back into generated markup. */
function postCaptionLayout(text, opts) {
  const { width, align, maxLines, big } = opts;
  const body = clip(text || "", 240);
  let size = big ? 62 : 46;
  if (big) {
    // Scale to the amount of text so a one-liner is a statement, not a speck,
    // and a paragraph still fits. Thresholds are in characters.
    if (body.length <= 22) size = 118;
    else if (body.length <= 40) size = 96;
    else if (body.length <= 70) size = 82;
    else if (body.length <= 110) size = 68;
    else if (body.length <= 160) size = 56;
    else size = 46;
  } else {
    if (body.length > 46) size = 42;
    if (body.length > 90) size = 37;
    if (body.length > 150) size = 33;
  }
  const lines = wrapLines(body, width, size, 800, maxLines);
  const lh = Math.round(size * 1.28);
  return { lines, size, lh, align, width, height: (lines.length - 1) * lh + size };
}

function postCaptionSvg(layout, left, top) {
  const { lines, size, lh, align, width } = layout;
  const anchor = align === "centre" ? "middle" : "start";
  const x = align === "centre" ? left + width / 2 : left;
  const out = lines.map((line, i) =>
    `<text x="${x}" y="${top + i * lh}" text-anchor="${anchor}" font-family="sans-serif"
           font-size="${size}" font-weight="800" fill="#ffffff">${esc(line)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">${out}</svg>`;
}

/** Byline + engagement strip: when, views, comments, reactions. */
function postMetaSvg(entity, accent) {
  const eng = postEngagement(entity.raw || {});
  const ago = postAgo(entity.createdAt);
  const author = clip(entity.authorName || "", 24);
  const bits = [];
  if (author) bits.push("by " + author);
  if (ago) bits.push(ago);
  const left = bits.join("  ·  ");

  const stats = [];
  if (eng.views) stats.push("👁 " + fmtCount(eng.views));
  if (eng.comments) stats.push("💬 " + fmtCount(eng.comments));
  if (eng.reactions) stats.push("❤ " + fmtCount(eng.reactions));
  const right = stats.join("    ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <line x1="${POST_PAD}" y1="${POST_META_Y - 46}" x2="${CARD_SIZE - POST_PAD}" y2="${POST_META_Y - 46}"
          stroke="#ffffff" stroke-opacity="0.10" stroke-width="2"/>
    <text x="${POST_PAD}" y="${POST_META_Y}" font-family="sans-serif"
          font-size="26" font-weight="600" fill="#8ea2c1">${esc(left)}</text>
    <text x="${CARD_SIZE - POST_PAD}" y="${POST_META_Y}" text-anchor="end"
          font-family="sans-serif" font-size="26" font-weight="700"
          fill="${accent}">${esc(right)}</text>
  </svg>`;
}

function postFooterSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <circle cx="${POST_PAD + 13}" cy="1144" r="13" fill="#1d6bf3"/>
    <text x="${POST_PAD + 38}" y="1154" font-family="sans-serif" font-size="27"
          font-weight="800" fill="#ffffff" fill-opacity="0.55" letter-spacing="3">NEXA</text>
    <text x="${CARD_SIZE - POST_PAD}" y="1154" text-anchor="end" font-family="sans-serif"
          font-size="23" font-weight="600" fill="#ffffff" fill-opacity="0.30">nexa messenger</text>
  </svg>`;
}

async function renderPostCard(entity) {
  const accent = accentFor(entity.seed || entity.title);
  const artKind = entity.artKind || "text";
  const raw = entity.raw || {};
  const caption = clip(postCaption(raw) || entity.headline || "", 240);

  if (!sharp) {
    return renderFallbackPng(clip(caption || entity.title, 70), clip(entity.channelName || "", 60), accent);
  }

  const parts = [{ input: Buffer.from(postBgSvg(accent)), top: 0, left: 0 }];

  // Channel avatar (real identity) over an initials tile, so a dead avatar URL
  // still shows something deliberate instead of a blank square.
  parts.push({ input: Buffer.from(postChipSvg(entity, accent)), top: 0, left: 0 });
  const avatar = await fetchImage(entity.channelAvatar || "");
  if (avatar) {
    try {
      const tile = await sharp(avatar)
        .resize(POST_CHIP, POST_CHIP, { fit: "cover", position: "centre" })
        .composite([{
          input: Buffer.from(
            `<svg width="${POST_CHIP}" height="${POST_CHIP}">
               <rect width="${POST_CHIP}" height="${POST_CHIP}" rx="26" ry="26" fill="#fff"/>
             </svg>`),
          blend: "dest-in",
        }])
        .png()
        .toBuffer();
      parts.push({ input: tile, top: 84, left: POST_PAD });
    } catch (e) { /* keep the initials tile */ }
  }
  parts.push({ input: Buffer.from(postHeaderSvg(entity, accent)), top: 0, left: 0 });

  /* Vertical flow, top-down. Each block knows its own height, so the next one
     starts below it. Nothing is positioned by patching coordinates into
     already-generated markup — that is how the old card ended up top-heavy and
     how a long caption could collide with the meta strip. */
  let y = POST_ART_Y;
  const BOTTOM_LIMIT = POST_META_Y - 104;

  if (artKind === "poll") {
    // A poll reads question -> ballot, so the question sits above the bars.
    const q = postCaptionLayout(caption || entity.headline || "Poll", {
      width: POST_W, align: "start", maxLines: 2, big: false,
    });
    parts.push({ input: Buffer.from(postCaptionSvg(q, POST_PAD, y + 40)), top: 0, left: 0 });
    y = y + 40 + q.height + 48;

    const panelH = postPollHeight(entity);
    const frameH = Math.min(panelH, BOTTOM_LIMIT - y);
    parts.push({
      input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
        <rect x="${POST_PAD}" y="${y}" width="${POST_W}" height="${frameH}" rx="40"
              fill="${accent}" fill-opacity="0.07"
              stroke="${accent}" stroke-opacity="0.32" stroke-width="2"/>
      </svg>`),
      top: 0, left: 0,
    });
    parts.push({ input: Buffer.from(postPollPanelSvg(entity, accent, y)), top: 0, left: 0 });
    y += frameH + 44;
  } else if (artKind === "photo" || artKind === "video") {
    const img = await fetchImage(entity.artUrl || "");
    let placed = false;
    if (img) {
      try {
        const rounded = await sharp(img)
          .resize(POST_W, POST_ART_H, { fit: "cover", position: "centre" })
          .composite([{
            input: Buffer.from(
              `<svg width="${POST_W}" height="${POST_ART_H}">
                 <rect width="${POST_W}" height="${POST_ART_H}" rx="40" ry="40" fill="#fff"/>
               </svg>`),
            blend: "dest-in",
          }])
          .png()
          .toBuffer();
        parts.push({ input: rounded, top: POST_ART_Y, left: POST_PAD });
        placed = true;
      } catch (e) { /* fall through to the drawn frame */ }
    }
    // A dead image URL must not leave a hole: draw the frame so the card still
    // reads as a media post rather than a text card with a gap.
    parts.push({ input: Buffer.from(postArtFrameSvg(accent, placed)), top: 0, left: 0 });
    if (artKind === "video") {
      parts.push({ input: Buffer.from(postPlaySvg(accent)), top: 0, left: 0 });
      const dur = postDurationSvg(raw.duration);
      if (dur) parts.push({ input: Buffer.from(dur), top: 0, left: 0 });
    }
    y = POST_ART_Y + POST_ART_H + 76;
  } else if (artKind === "voice") {
    // Voice and file panels carry little content, so a 560px frame leaves a
    // void. Size the frame to the panel and centre it in the art band.
    const panelH = 300;
    const fy = POST_ART_Y + Math.round((POST_ART_H - panelH) / 2);
    parts.push({ input: Buffer.from(postFrameAt(accent, fy, panelH)), top: 0, left: 0 });
    parts.push({ input: Buffer.from(postVoicePanelSvg(entity, accent, fy, panelH)), top: 0, left: 0 });
    y = fy + panelH + 76;
  } else if (artKind === "file") {
    const panelH = 300;
    const fy = POST_ART_Y + Math.round((POST_ART_H - panelH) / 2);
    parts.push({ input: Buffer.from(postFrameAt(accent, fy, panelH)), top: 0, left: 0 });
    parts.push({ input: Buffer.from(postFilePanelSvg(entity, accent, fy, panelH)), top: 0, left: 0 });
    y = fy + panelH + 76;
  }

  if (artKind === "text") {
    // No art, so the words ARE the card: set them large and centre the block in
    // the band between the header and the meta strip.
    const cap = postCaptionLayout(caption || "Post on Nexa", {
      width: POST_W, align: "centre", maxLines: 6, big: true,
    });
    /* Centre the quote AND the words as one group. Centring the caption alone
       left a short post hugging the meta strip with a wide dead band above it. */
    const bandTop = 250;
    const QUOTE_SIZE = 170;
    const quoteH = Math.round(QUOTE_SIZE * 0.78);
    const gap = Math.round(cap.size * 0.1);
    const groupH = quoteH + gap + cap.height;
    const groupTop = bandTop + Math.max(0, Math.round(((BOTTOM_LIMIT - bandTop) - groupH) / 2));
    const quoteBase = groupTop + quoteH;
    const ty = groupTop + quoteH + gap + cap.size;
    parts.push({
      input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
        <text x="${CARD_SIZE / 2}" y="${quoteBase}" text-anchor="middle"
              font-family="Georgia,serif" font-size="${QUOTE_SIZE}"
              fill="${accent}" fill-opacity="0.72">&#8220;</text>
      </svg>`),
      top: 0, left: 0,
    });
    parts.push({ input: Buffer.from(postCaptionSvg(cap, POST_PAD, ty)), top: 0, left: 0 });
  } else if (caption) {
    // Under the art the caption is a caption: left-aligned, clamped to the room
    // that is actually left before the meta strip.
    const room = BOTTOM_LIMIT - y;
    const maxLines = room > 200 ? 3 : (room > 130 ? 2 : 1);
    if (room > 60) {
      const cap = postCaptionLayout(caption, {
        width: POST_W, align: "start", maxLines, big: false,
      });
      parts.push({ input: Buffer.from(postCaptionSvg(cap, POST_PAD, y + cap.size)), top: 0, left: 0 });
    }
  }

  parts.push({ input: Buffer.from(postMetaSvg(entity, accent)), top: 0, left: 0 });
  parts.push({ input: Buffer.from(postFooterSvg()), top: 0, left: 0 });

  return sharp({
    create: { width: CARD_SIZE, height: CARD_SIZE, channels: 4, background: { r: 4, g: 7, b: 14, alpha: 1 } },
  })
    .composite(parts)
    .jpeg({ quality: 88, progressive: true })
    .toBuffer();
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

/* Aim the intent at a path the installed APK actually claims. Android opens an
   app only when scheme+host+path match a filter; otherwise it falls through to
   browser_fallback_url and the tap lands on the website. The APK declares App
   Links for /join.html and /watch.html only, so:
     group / channel -> join.html?joinGroup|joinChannel=<code>  (claimed, and
                        exactly the page that performs the join)
     video           -> watch.html?v=<id>                        (claimed)
     profile         -> left alone; no claimed path exists for it, so the
                        nexa:// attempt (claimed for the whole host) is what
                        opens the app there.
   Query strings are preserved, so the app receives the real destination. */
function appLinkTarget(kind, deepLink) {
  const url = String(deepLink || "");
  if (kind === "group" || kind === "channel") {
    return url.replace("/dashboard.html", "/join.html");
  }
  return url;
}

/* ── post landing page ─────────────────────────────────────────────────────
   The card in a chat list is a thumbnail; this is the page a recipient lands on
   after tapping it. It mirrors the post itself — same header, same media, same
   caption, same stats — so the jump from preview to page has no surprises. */
function postLandingHtml(entity, appHref, schemeHref) {
  const accent = accentFor(entity.seed || entity.title);
  const raw = entity.raw || {};
  const kind = entity.artKind || "text";
  const caption = clip(postCaption(raw), 700);
  const eng = postEngagement(raw);
  const ago = postAgo(entity.createdAt);
  const handle = entity.channelHandle
    ? (String(entity.channelHandle).charAt(0) === "@" ? entity.channelHandle : "@" + entity.channelHandle)
    : "";
  const subs = Number(entity.subscriberCount) || 0;
  const byline = [handle, subs ? fmtCount(subs) + " subscriber" + (subs === 1 ? "" : "s") : ""]
    .filter(Boolean).join(" · ");
  const av = safeImg(entity.channelAvatar, "");

  const head = `<div class="pc-head">
    <div class="pc-av"><span>${esc(initials(entity.channelName || "N"))}</span>
      ${av ? `<img src="${esc(av)}" alt="" loading="lazy" onerror="this.remove()">` : ""}
    </div>
    <div class="pc-id">
      <div class="pc-nm">${esc(clip(entity.channelName || "Nexa channel", 42))}
        <span class="pc-vf"><svg viewBox="0 0 24 24" width="9" height="9" fill="none"
          stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 12.5 9 17.5 20 6.5"/></svg></span>
      </div>
      <div class="pc-by">${esc(byline || "Nexa channel")}</div>
    </div>
    <div class="pc-tag">POST</div>
  </div>`;

  let hero = "";
  if (kind === "photo" || kind === "video") {
    const src = safeImg(entity.artUrl, "");
    if (src) {
      const dur = Number(raw.duration) || 0;
      hero = `<div class="pc-hero-wrap">
        <img class="pc-hero" src="${esc(src)}" alt=""
             onerror="this.style.display='none'">
        ${kind === "video" ? `<div class="pc-play"><i></i></div>` : ""}
        ${kind === "video" && dur > 0 ? `<div class="pc-dur">${esc(fmtClock(dur))}</div>` : ""}
      </div>`;
    }
  }

  let body = "";
  if (kind === "poll") {
    const opts = Object.keys(raw.pollOptions || {}).slice(0, 6)
      .map((k) => raw.pollOptions[k] || {});
    const counts = opts.map((o) => ((o.voters || []).length));
    const total = counts.reduce((a, b) => a + b, 0);
    body = `<div class="pc-poll">
      <div class="pc-q">${esc(clip(raw.pollQuestion || entity.headline || "Poll", 200))}</div>
      ${opts.map((o, i) => {
        const pct = total ? Math.round((counts[i] / total) * 100) : 0;
        return `<div class="pc-opt"><div class="pc-obar">
          <div class="pc-ofill" style="width:${total ? pct : 100}%"></div>
          <div class="pc-otx"><span>${esc(clip(o.text || "", 44))}</span>
            ${total ? `<span>${pct}%</span>` : ""}</div>
        </div></div>`;
      }).join("")}
      <div class="pc-fmt" style="margin-top:6px">${total
        ? esc(fmtCount(total) + " vote" + (total === 1 ? "" : "s"))
        : "No votes yet"}</div>
    </div>`;
  } else if (kind === "file") {
    const ext = (String(raw.fileName || "").split(".").pop() || "FILE").toUpperCase().slice(0, 5);
    body = `<div class="pc-file">
      <div class="pc-fic">${esc(ext)}</div>
      <div>
        <div class="pc-fnm">${esc(clip(raw.fileName || "Attachment", 60))}</div>
        <div class="pc-fmt">${esc(fmtBytes(raw.fileSize) || "Document")}</div>
      </div>
    </div>`;
  } else if (kind === "voice") {
    const ms = Number(raw.duration) || 0;
    let seed = 0;
    for (const ch of String(entity.seed || "v")) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const bars = [];
    for (let i = 0; i < 34; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const h = 22 + (seed % 62);
      bars.push(`<span class="${i < 11 ? "p" : ""}" style="height:${h}%"></span>`);
    }
    body = `<div class="pc-voice">
      <div class="pc-fic" style="border-radius:50%">▶</div>
      <div class="pc-wave">${bars.join("")}</div>
      <div class="pc-fmt" style="margin:0">${esc(ms > 0 ? fmtClock(ms) : "Voice")}</div>
    </div>`;
  }

  if (caption && kind !== "poll") {
    body += `<div class="pc-body"><div class="pc-tx">${esc(caption)}</div></div>`;
  }

  const stats = [];
  if (eng.views) stats.push(`<span><b>${esc(fmtCount(eng.views))}</b> views</span>`);
  if (eng.comments) stats.push(`<span><b>${esc(fmtCount(eng.comments))}</b> comments</span>`);
  if (eng.reactions) stats.push(`<span><b>${esc(fmtCount(eng.reactions))}</b> reactions</span>`);
  const statsRow = `<div class="pc-stats">
    ${stats.join("")}
    <span class="sp">${esc(ago || "")}${entity.authorName ? " · by " + esc(clip(entity.authorName, 24)) : ""}</span>
  </div>`;

  return `<div class="pc" style="--ac:${esc(accent)}">
    ${head}
    ${hero}
    ${body}
    ${statsRow}
    <div class="pc-cta">
      <a class="b" id="nxOpen" href="${esc(appHref)}" data-target="${esc(entity.deepLink)}"
         data-scheme="${esc(schemeHref)}">Open this post in Nexa</a>
      <a class="g" href="${esc(entity.deepLink)}">Open in browser</a>
      <div class="h">Opens the Nexa app if you have it — otherwise continues in your browser.</div>
    </div>
  </div>`;
}

function shareHtml(kind, id, entity, selfOrigin) {
  const isPost = kind === "post";
  const base = selfOrigin || APP_ORIGIN;
  const pageUrl = `${base}/s/${kind}/${encodeURIComponent(id)}`;
  const imgUrl = `${pageUrl}/image.png`;
  const title = `${entity.title} · Nexa`;
  /* A post's subtitle is only its media kind + subscriber count ("2 options ·
     128 subscribers"). On its own that tells a chat app's link preview nothing
     about where the post lives, so name the channel in front of it. */
  const desc = isPost
    ? [entity.channelName, entity.subtitle].filter(Boolean).join(" · ")
    : (entity.subtitle || "Join the conversation on Nexa Messenger.");
  const open = `${APP_ORIGIN}/dashboard.html`;
  /* The intent must target a path the APK actually claims, or Android matches
     no filter and jumps straight to the browser. Its verified App Links cover
     /join.html and /watch.html, so aim there and carry the real destination in
     the query, which the app then loads. */
  const intentTarget = appLinkTarget(kind, entity.deepLink);
  const appHref = androidIntentUrl(intentTarget, entity.deepLink);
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
  .q{font-size:20px;font-weight:700;line-height:1.45;margin:10px 0 12px;color:#fff;
     display:-webkit-box;-webkit-line-clamp:8;-webkit-box-orient:vertical;overflow:hidden}
  .s{font-size:14px;color:#9fb0c8;line-height:1.5;margin-bottom:20px}
  .b{display:block;width:100%;padding:14px;border-radius:14px;border:none;cursor:pointer;
     background:linear-gradient(135deg,#1d6bf3,#0b4fd0);color:#fff;font-size:15.5px;
     font-weight:700;text-decoration:none;margin-bottom:10px}
  .g{display:block;width:100%;padding:13px;border-radius:14px;
     background:transparent;border:1px solid rgba(120,150,200,.28);color:#c9d8ee;
     font-size:14.5px;font-weight:600;text-decoration:none}
  .h{font-size:12px;color:#6f8ab5;margin-top:14px;line-height:1.5}

  /* ── post preview ─────────────────────────────────────────────────────── */
  .pc{width:100%;max-width:460px;text-align:left;
      background:rgba(16,24,38,.9);border:1px solid rgba(120,150,200,.22);
      border-radius:24px;overflow:hidden;box-shadow:0 24px 70px -20px #000}
  .pc-head{display:flex;align-items:center;gap:11px;padding:15px 17px 13px}
  .pc-av{position:relative;width:42px;height:42px;border-radius:13px;flex:none;
         overflow:hidden;background:var(--ac,#1d6bf3);display:flex;align-items:center;
         justify-content:center;font-weight:800;font-size:16px;color:#fff}
  .pc-av img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
  .pc-id{min-width:0;flex:1}
  .pc-nm{font-size:15px;font-weight:800;white-space:nowrap;overflow:hidden;
         text-overflow:ellipsis;display:flex;align-items:center;gap:5px}
  .pc-vf{width:14px;height:14px;border-radius:50%;background:var(--ac,#1d6bf3);
         display:inline-flex;align-items:center;justify-content:center;flex:none}
  .pc-by{font-size:11.5px;color:#8ea2c1;margin-top:2px;white-space:nowrap;
         overflow:hidden;text-overflow:ellipsis}
  .pc-tag{font-size:9.5px;letter-spacing:1.6px;font-weight:800;color:var(--ac,#1d6bf3);
          border:1px solid color-mix(in srgb,var(--ac,#1d6bf3) 45%,transparent);
          border-radius:99px;padding:4px 9px;flex:none}
  .pc-hero{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;background:#0a1120}
  .pc-hero-wrap{position:relative;background:#0a1120}
  .pc-play{position:absolute;inset:0;display:flex;align-items:center;
           justify-content:center;pointer-events:none}
  .pc-play i{width:60px;height:60px;border-radius:50%;
             background:rgba(0,0,0,.42);border:2px solid rgba(255,255,255,.62);
             display:flex;align-items:center;justify-content:center}
  .pc-play i::after{content:"";display:block;margin-left:5px;
                    border-left:20px solid #fff;border-top:12px solid transparent;
                    border-bottom:12px solid transparent}
  .pc-dur{position:absolute;right:11px;bottom:11px;background:rgba(0,0,0,.68);
          border-radius:8px;padding:3px 8px;font-size:12px;font-weight:700}
  .pc-body{padding:15px 17px 0}
  .pc-tx{font-size:16px;line-height:1.5;color:#eef3fc;white-space:pre-wrap;
         word-break:break-word}
  .pc-poll{padding:2px 17px 4px}
  .pc-q{font-size:15.5px;font-weight:800;margin-bottom:12px;line-height:1.4}
  .pc-opt{margin-bottom:9px}
  .pc-obar{position:relative;height:38px;border-radius:11px;overflow:hidden;
           background:rgba(255,255,255,.055)}
  .pc-ofill{position:absolute;inset:0 auto 0 0;background:var(--ac,#1d6bf3);
            opacity:.42;border-radius:11px}
  .pc-otx{position:relative;display:flex;align-items:center;justify-content:space-between;
          height:100%;padding:0 12px;font-size:13.5px;font-weight:700}
  .pc-file{display:flex;align-items:center;gap:12px;margin:0 17px;
           background:rgba(255,255,255,.055);border-radius:14px;padding:13px}
  .pc-fic{width:42px;height:42px;border-radius:11px;flex:none;
          background:var(--ac,#1d6bf3);opacity:.9;display:flex;align-items:center;
          justify-content:center;font-size:11px;font-weight:800;color:#fff}
  .pc-fnm{font-size:13.5px;font-weight:700;word-break:break-word}
  .pc-fmt{font-size:11.5px;color:#8ea2c1;margin-top:2px}
  .pc-voice{display:flex;align-items:center;gap:12px;margin:0 17px;
            background:rgba(255,255,255,.055);border-radius:14px;padding:13px 15px}
  .pc-wave{display:flex;align-items:center;gap:2.5px;height:32px;flex:1}
  .pc-wave span{width:2.5px;border-radius:2px;background:var(--ac,#1d6bf3);opacity:.55}
  .pc-wave span.p{opacity:1}
  .pc-stats{display:flex;align-items:center;gap:15px;padding:13px 17px;
            margin-top:13px;border-top:1px solid rgba(255,255,255,.08);
            font-size:12px;color:#8ea2c1;font-weight:600}
  .pc-stats b{color:#c9d8ee;font-weight:800}
  .pc-stats .sp{margin-left:auto}
  .pc-cta{padding:13px 17px 17px;display:flex;flex-direction:column;gap:9px}
  .pc-cta .b,.pc-cta .g{margin-bottom:0}
</style></head><body>
${isPost ? postLandingHtml(entity, appHref, schemeHref) : `<div class="c">
  <img class="a" src="${esc(safeImg(entity.imageUrl, APP_ORIGIN + "/icon-192.png"))}" alt=""
       onerror="this.onerror=null;this.src='${APP_ORIGIN}/icon-192.png'">
  <div class="k">${esc(entity.badge)} on Nexa</div>
  <div class="n">${esc(entity.title)}</div>
  <div class="s">${esc(desc)}</div>
  <a class="b" id="nxOpen" href="${esc(appHref)}" data-target="${esc(entity.deepLink)}"
     data-scheme="${esc(schemeHref)}">Open in Nexa</a>
  <a class="g" href="${esc(open)}">Open in browser</a>
  <div class="h">Opens the Nexa app if you have it — otherwise continues in your browser.</div>
</div>`}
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
      /* The custom scheme goes FIRST on Android. The APK claims the https App
         Links only for /join.html and /watch.html, so an intent:// aimed at
         dashboard.html?joinGroup=... matches NO filter and Android fires
         browser_fallback_url at once -- the tap landed on the website instead of
         opening the app. nexa:// is claimed for the whole host, so it does open
         the app. The intent is still tried after it, for a build that only
         answers https links. */
      if (isAndroid) {
        attempt(scheme, function () {
          attempt(intent, fallback, 1200);
        }, 1200);
      } else {
        attempt(scheme, fallback, 900);
      }
    });
  })();
</script>
</body></html>`;
}

function mountShareRoutes(app) {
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
      const buf = kind === "post"
        ? await renderPostCard(entity)
        : await renderCard({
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
  renderPostCard,
  postArtKind,
  postHeadline,
  postArtMeta,
  postCaption,
  postEngagement,
  postAgo,
  fmtCount,
  fmtBytes,
  fmtClock,
  cloudThumbFor,
  shareHtml,
  androidIntentUrl,
  nexaSchemeUrl,
  rasterAvailable: () => !!sharp,
};
