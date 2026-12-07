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
      subs ? `${subs} subscriber${subs === 1 ? "" : "s"}` : "Nexa channel"
    );
    return {
      title: clip(headline, 90),
      subtitle: subtitleBits.join(" · "),
      imageUrl: postArtUrl(p, artKind),
      badge: "Post",
      channelName: c.name || "Nexa channel",
      headline,
      artKind,
      artUrl: postArtUrl(p, artKind),
      artMeta,
      pollOptions: p.pollOptions || null,
      seed: `${channelId}:${postId}`,
      deepLink: `${APP_ORIGIN}/dashboard.html?post=${encodeURIComponent(channelId + "_" + postId)}`,
    };
  }

  return null;
}

// ── channel post cards ─────────────────────────────────────────────────────
/* A post card is deliberately NOT the same shape as a profile/channel/video
   card. Those are entities, and "square avatar above a name" reads correctly
   for an entity. A post is a piece of CONTENT, so the content is the hero: a
   wide art strip, the post's own words set large, and the channel reduced to a
   chip in the corner. That is what makes a shared post look like a post. */
const POST_ART = { x: 130, y: 176, w: 940, h: 470 };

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

function postHeadline(p) {
  if (p.type === "poll" && p.pollQuestion) return String(p.pollQuestion);
  const t = String(p.text || "").trim();
  return t || "Post on Nexa";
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

function postArtMeta(p, kind) {
  if (kind === "poll") {
    const n = postOptionCount(p);
    return n ? n + " option" + (n === 1 ? "" : "s") : "Poll";
  }
  if (kind === "voice") {
    const ms = Number(p.duration || 0);
    const secs = Math.max(1, Math.round(ms / 1000));
    return (Math.floor(secs / 60) ? Math.floor(secs / 60) + "m " : "") + (secs % 60) + "s voice note";
  }
  if (kind === "file") return String(p.fileName || "Attachment");
  if (kind === "video") return "Video";
  return "";
}

function postBgSvg(accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <defs>
      <linearGradient id="pbg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#0b1220"/>
        <stop offset="58%" stop-color="#070c16"/>
        <stop offset="100%" stop-color="#04070e"/>
      </linearGradient>
      <radialGradient id="pglow" cx="50%" cy="22%" r="58%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#pbg)"/>
    <rect width="${CARD_SIZE}" height="${CARD_SIZE}" fill="url(#pglow)"/>
    <text x="600" y="1128" text-anchor="middle" font-family="sans-serif"
          font-size="30" font-weight="700" fill="#ffffff" fill-opacity="0.34"
          letter-spacing="4">NEXA</text>
  </svg>`;
}

function postHeaderSvg(channelName, accent) {
  const name = clip(channelName, 34);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <circle cx="104" cy="104" r="26" fill="${accent}" fill-opacity="0.9"/>
    <text x="146" y="116" font-family="sans-serif" font-size="34" font-weight="700"
          fill="#e8eefb">${esc(name)}</text>
    <text x="1070" y="114" text-anchor="end" font-family="sans-serif" font-size="24"
          font-weight="700" fill="${accent}" letter-spacing="3">CHANNEL POST</text>
  </svg>`;
}

function postPlaySvg() {
  const cx = POST_ART.x + POST_ART.w / 2;
  const cy = POST_ART.y + POST_ART.h / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    <circle cx="${cx}" cy="${cy}" r="72" fill="#000000" fill-opacity="0.42"/>
    <circle cx="${cx}" cy="${cy}" r="72" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="3"/>
    <path d="M ${cx - 22} ${cy - 34} L ${cx + 38} ${cy} L ${cx - 22} ${cy + 34} Z" fill="#ffffff"/>
  </svg>`;
}

/** Poll / voice / file get a drawn panel instead of a photo. */
function postPanelSvg(kind, entity, accent) {
  const { x, y, w, h } = POST_ART;
  const inner = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="48"
        fill="${accent}" fill-opacity="0.10" stroke="${accent}" stroke-opacity="0.38" stroke-width="2"/>`;
  if (kind === "poll") {
    const opts = Object.keys(entity.pollOptions || {}).slice(0, 4);
    const rows = opts.map((k, i) => {
      const oy = y + 150 + i * 74;
      return `<rect x="${x + 74}" y="${oy}" width="${w - 148}" height="52" rx="26"
              fill="${accent}" fill-opacity="${0.30 - i * 0.05}"/>
              <text x="${x + 104}" y="${oy + 36}" font-family="sans-serif" font-size="28"
              font-weight="600" fill="#eef3fc">${esc(clip((entity.pollOptions[k] || {}).text || "", 40))}</text>`;
    }).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
      ${inner}
      <text x="${x + 74}" y="${y + 96}" font-family="sans-serif" font-size="26"
            font-weight="700" fill="${accent}" letter-spacing="3">POLL</text>
      ${rows}
    </svg>`;
  }
  if (kind === "voice") {
    const bars = [];
    let seed = 0;
    for (const ch of String(entity.seed || "v")) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const n = 26;
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const bh = 40 + (seed % 190);
      bars.push(`<rect x="${x + 90 + i * 30}" y="${y + h / 2 - bh / 2}" width="12"
                 height="${bh}" rx="6" fill="${accent}" fill-opacity="0.85"/>`);
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
      ${inner}${bars.join("")}
      <text x="${x + w / 2}" y="${y + h - 54}" text-anchor="middle" font-family="sans-serif"
            font-size="28" font-weight="600" fill="#c9d8ee">${esc(entity.artMeta || "Voice note")}</text>
    </svg>`;
  }
  // file
  const cx = x + w / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    ${inner}
    <rect x="${cx - 62}" y="${y + 92}" width="124" height="150" rx="16"
          fill="${accent}" fill-opacity="0.85"/>
    <path d="M ${cx + 16} ${y + 92} L ${cx + 62} ${y + 138} L ${cx + 62} ${y + 92} Z"
          fill="#0a1020" fill-opacity="0.35"/>
    <text x="${cx}" y="${y + h - 66}" text-anchor="middle" font-family="sans-serif"
          font-size="28" font-weight="600" fill="#c9d8ee">${esc(clip(entity.artMeta || "Attachment", 46))}</text>
  </svg>`;
}

function postTextSvg(headline, channelName, accent, hasArt) {
  const SAFE_W = 940;
  let size = 66;
  if (headline.length > 40) size = 56;
  if (headline.length > 70) size = 46;
  if (headline.length > 100) size = 40;
  const lines = wrapLines(headline, SAFE_W, size, 800, hasArt ? 3 : 4);

  /* With art the headline sits under the art strip. Without art it is the whole
     card, so centre the text block vertically instead of pinning it high and
     leaving half the canvas empty. */
  const blockH = (lines.length - 1) * (size + 10) + size + 62;
  let ty = hasArt ? 736 : Math.round(610 - blockH / 2 + size);

  const quote = hasArt
    ? ""
    : `<text x="600" y="${Math.round(ty - size * 1.35)}" text-anchor="middle"
             font-family="Georgia,serif" font-size="200"
             fill="${accent}" fill-opacity="0.4">&#8220;</text>`;

  const body = lines.map((line, i) => `<text x="600" y="${ty + i * (size + 10)}"
      text-anchor="middle" font-family="sans-serif" font-size="${size}"
      font-weight="800" fill="#ffffff">${esc(line)}</text>`).join("");

  const metaY = ty + (lines.length - 1) * (size + 10) + 62;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_SIZE}" height="${CARD_SIZE}">
    ${quote}${body}
    <text x="600" y="${metaY}" text-anchor="middle" font-family="sans-serif"
          font-size="32" font-weight="600" fill="#9fb0c8">${esc(clip(channelName, 52))}</text>
  </svg>`;
}

async function renderPostCard(entity) {
  const accent = accentFor(entity.seed || entity.title);
  const artKind = entity.artKind || "text";
  const hasArt = artKind !== "text";
  const headline = clip(entity.headline || entity.title, 200);

  if (!sharp) {
    return renderFallbackPng(clip(headline, 70), clip(entity.channelName || "", 60), accent);
  }

  const parts = [
    { input: Buffer.from(postBgSvg(accent)), top: 0, left: 0 },
    { input: Buffer.from(postHeaderSvg(entity.channelName || "Nexa channel", accent)), top: 0, left: 0 },
  ];

  if (artKind === "photo" || artKind === "video") {
    const raw = await fetchImage(entity.artUrl || "");
    let artLoaded = false;
    if (raw) {
      try {
        const rounded = await sharp(raw)
          .resize(POST_ART.w, POST_ART.h, { fit: "cover", position: "centre" })
          .composite([{
            input: Buffer.from(
              `<svg width="${POST_ART.w}" height="${POST_ART.h}">
                 <rect width="${POST_ART.w}" height="${POST_ART.h}" rx="44" ry="44" fill="#fff"/>
               </svg>`),
            blend: "dest-in",
          }])
          .png()
          .toBuffer();
        parts.push({ input: rounded, top: POST_ART.y, left: POST_ART.x });
        artLoaded = true;
      } catch (e) { /* fall through to the drawn panel */ }
    }
    if (!artLoaded) {
      // No usable image (a dead URL, or a video with no thumbnail): draw the
      // panel rather than leave an empty hole where the art should be.
      parts.push({ input: Buffer.from(postPanelSvg("file", entity, accent)), top: 0, left: 0 });
    } else if (artKind === "video") {
      parts.push({ input: Buffer.from(postPlaySvg()), top: 0, left: 0 });
    }
  } else if (hasArt) {
    parts.push({ input: Buffer.from(postPanelSvg(artKind, entity, accent)), top: 0, left: 0 });
  }

  parts.push({
    input: Buffer.from(postTextSvg(headline, entity.channelName || "", accent, hasArt)),
    top: 0, left: 0,
  });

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
</style></head><body>
<div class="c">
  ${isPost
    ? `<div class="k">${esc(entity.channelName || "Channel")} · Channel post</div>
       <div class="q">${esc(clip(entity.headline || entity.title, 420))}</div>
       ${entity.subtitle ? `<div class="s">${esc(entity.subtitle)}</div>` : ""}`
    : `<img class="a" src="${esc(safeImg(entity.imageUrl, APP_ORIGIN + "/icon-192.png"))}" alt=""
       onerror="this.onerror=null;this.src='${APP_ORIGIN}/icon-192.png'">
       <div class="k">${esc(entity.badge)} on Nexa</div>
       <div class="n">${esc(entity.title)}</div>
       <div class="s">${esc(desc)}</div>`}
  <a class="b" id="nxOpen" href="${esc(appHref)}" data-target="${esc(entity.deepLink)}"
     data-scheme="${esc(schemeHref)}">${isPost ? "Continue the conversation" : "Open in Nexa"}</a>
  <a class="g" href="${esc(isPost ? entity.deepLink : open)}">Open in browser</a>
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
  cloudThumbFor,
  shareHtml,
  androidIntentUrl,
  nexaSchemeUrl,
  rasterAvailable: () => !!sharp,
};
