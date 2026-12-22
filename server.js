require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const { rateLimitPush, rateLimitToken, rateLimitAdmin, take } = require("./rate-limit");
const { canNotify } = require("./push-authz");
const { Resend } = require("resend");
const reports = require("./reports");

// Bump when shipping a behavioural change worth confirming in production.
const RELEASE = "2026-11-post-cards";

const app = express();

/* Open CORS let ANY website call this API from a visitor's browser. Auth now
   rides on a Bearer token, so keep the allowed origins explicit. Share pages
   are opened cross-origin by crawlers, but those are plain GETs that need no
   CORS; the API itself is only called by the Nexa app. */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN ||
  "https://nexa-qydr.onrender.com,https://nexa-install.onrender.com")
  .split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    // No Origin = a server-to-server or native call, not a browser page.
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Secret"],
  maxAge: 86400
}));
app.use(express.json({ limit: "256kb" }));

/* Baseline security headers. This API returns JSON only, so the useful part is
   telling browsers not to sniff it as HTML/script and not to frame it. */
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

// Initialize Firebase Admin SDK
if (!admin.apps.length) {
  try {
    let credential;

    if (process.env.FIREBASE_PRIVATE_KEY && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PROJECT_ID) {
      console.log("🔒 Initializing Firebase Admin via Environment Variables...");
      const privateKey = process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n");
      credential = admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: privateKey
      });
    } else {
      console.log("📄 Initializing Firebase Admin via Service Account JSON file...");
      const serviceAccount = require("../mel-odix-firebase-adminsdk-fbsvc-73016779c2.json");
      credential = admin.credential.cert(serviceAccount);
    }

    admin.initializeApp({ credential });
    console.log("✅ Firebase Admin initialized successfully");
  } catch (err) {
    console.error("❌ Failed to initialize Firebase Admin:", err.message);
  }
}

const db = admin.firestore();

// ── Admin endpoints guard ───────────────────────────────────────────────────
/* Verifies the caller's Firebase ID token and pins the request to that account.
   Without this every push route trusted a uid sent in the request body, so
   anyone could register their own device onto someone else's account (and
   receive that person's messages) or send unlimited pushes to any user. */
async function requireUser(req, res, next) {
  try {
    const header = req.get("Authorization") || "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
      return res.status(401).json({ success: false, error: "Sign-in required" });
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (!decoded || !decoded.uid) {
      return res.status(401).json({ success: false, error: "Invalid session" });
    }
    req.authUid = decoded.uid;
    next();
  } catch (err) {
    // Never echo the verifier's message: it distinguishes expired from forged.
    console.warn("Auth rejected:", err && err.code ? err.code : "unknown");
    return res.status(401).json({ success: false, error: "Invalid or expired session" });
  }
}

/* Same check, but tolerates a MISSING header: used only for the legacy native
   token path (see ALLOW_LEGACY_NATIVE_TOKEN). A header that is present but
   invalid is still rejected, so a forged token can never downgrade itself to
   the legacy path. */
async function optionalUser(req, res, next) {
  const header = req.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    if (header.trim()) return res.status(401).json({ success: false, error: "Invalid session" });
    return next();
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (!decoded || !decoded.uid) {
      return res.status(401).json({ success: false, error: "Invalid session" });
    }
    req.authUid = decoded.uid;
    next();
  } catch (err) {
    console.warn("Auth rejected (legacy route):", err && err.code ? err.code : "unknown");
    return res.status(401).json({ success: false, error: "Invalid or expired session" });
  }
}

/* Migration shim for /api/save-token ONLY — every other route requires auth.
   The published APK's MainActivity posts its native FCM token from Java, which
   has no Firebase ID token to present.

   That shim was the last unauthenticated WRITE in the API, and it was a real
   privacy hole: anyone who knew (or guessed) a uid could POST their own FCM
   token to it and start receiving that person's notification previews. It is
   now CLOSED BY DEFAULT. The web app already sends a Bearer token, and the
   Android shell now receives one through NexaAndroid.setIdToken(...) and
   forwards it, so both paths prove the account they are registering for.

   A device on an APK older than the setIdToken build will fail to register
   until it updates (the in-app update prompt handles that). Set
   ALLOW_LEGACY_NATIVE_TOKEN=true only as a temporary, deliberate rollback. */
const ALLOW_LEGACY_NATIVE_TOKEN = process.env.ALLOW_LEGACY_NATIVE_TOKEN === "true";

/* The uid in the body must be the authenticated user's own. This is what stops
   an attacker attaching their FCM token to a victim's account. */
function requireSelf(req, res, uid) {
  if (!uid || String(uid) !== String(req.authUid)) {
    res.status(403).json({ success: false, error: "You can only act on your own account" });
    return false;
  }
  return true;
}

// /api/admin/* can edit/ban/delete ANY user, so every call must carry a
// verified Firebase ID token for an allowlisted admin identity.
//
// HISTORY: this used to be guarded by the shared ADMIN_SECRET header alone.
// That was a permanent, universal admin key with no identity behind it, and the
// comparison was a plain `!==` (a timing oracle on the secret). The identity
// check below replaced it, and the secret has since been demoted to guarding
// only the one-shot create-account bootstrap (the one route that cannot require
// a token, because the caller has no account yet).
//
// The secret is now OPTIONAL here: if a caller still sends X-Admin-Secret it must
// match (constant time), but admin.html no longer sends one at all — email +
// password sign-in plus this token check is the whole gate. Accepting a missing
// secret is what lets the backend deploy ahead of the frontend.
const crypto = require("crypto");

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  // timingSafeEqual throws on a length mismatch, which would itself be a
  // timing signal; hash both sides to a fixed length first.
  const ah = crypto.createHash("sha256").update(ab).digest();
  const bh = crypto.createHash("sha256").update(bb).digest();
  return crypto.timingSafeEqual(ah, bh) && ab.length === bb.length;
}

/* Admin identities. Two ways to authorise, checked AFTER the ID token verifies:
     1. ADMIN_UIDS  — comma-separated Firebase uids (tightest; preferred)
     2. ADMIN_EMAIL — the admin account's email, matched against the token's
        own verified email claim (works with no extra setup)
   ADMIN_EMAIL defaults to the account admin.html already pins, so the panel
   keeps working out of the box; set ADMIN_UIDS to move off the email check.
   Neither being usable refuses every call — a half-configured deploy must
   never fall open. */
const ADMIN_UIDS = String(process.env.ADMIN_UIDS || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || "neuro_stack@outlook.com")
  .trim().toLowerCase();

function isAdminIdentity(decoded) {
  if (!decoded || !decoded.uid) return false;
  if (ADMIN_UIDS.length) return ADMIN_UIDS.includes(String(decoded.uid));
  const email = String(decoded.email || "").trim().toLowerCase();
  return !!email && !!ADMIN_EMAIL && email === ADMIN_EMAIL;
}

async function requireAdminSecret(req, res, next) {
  // Optional legacy second lock. admin.html stopped sending it when the panel
  // moved to email + password sign-in; a caller that DOES send it must match.
  const configured = process.env.ADMIN_SECRET;
  const presented = req.get("X-Admin-Secret");
  if (presented !== undefined && presented !== null && presented !== "") {
    if (!configured) {
      return res.status(500).json({ success: false, error: "ADMIN_SECRET not configured on server" });
    }
    if (!safeEqual(presented, configured)) {
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
  }

  // Verify the caller's own Firebase identity. This is the real gate: a stolen
  // or guessed secret cannot help without a signed-in admin account behind it.
  try {
    const header = req.get("Authorization") || "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
      return res.status(401).json({ success: false, error: "Admin sign-in required" });
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (!isAdminIdentity(decoded)) {
      console.warn("Admin rejected: identity is not an admin");
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
    req.adminUid = decoded.uid;
    next();
  } catch (err) {
    console.warn("Admin auth rejected:", err && err.code ? err.code : "unknown");
    return res.status(401).json({ success: false, error: "Invalid or expired session" });
  }
}

// Health check endpoint
app.get("/", (req, res) => {
  res.json({ status: "online", app: "Nexa Backend with FCM Push Notifications" });
});

// Per-entity share pages + social preview cards (profile / group / channel /
// video). Mounted after the health check so a failure here can never stop the
// push endpoints from loading.
let sharePages = null;
try {
  sharePages = require("./share-pages");
  sharePages.mountShareRoutes(app);
  console.log("✅ Share pages mounted at /s/:kind/:id");
} catch (e) {
  console.error("⚠️  Share pages unavailable:", e.message);
}

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    firebase: admin.apps.length > 0,
    // `sharp` is optional: without it cards degrade to SVG, which WhatsApp and
    // most crawlers will NOT render. Surfacing it here makes that visible
    // instead of showing up as "previews are broken" with no signal.
    shareCards: sharePages ? (sharePages.rasterAvailable() ? "raster" : "svg-fallback") : "disabled",
    // Which build is actually serving. Render silently keeps the old instance
    // when a deploy fails, so without this a "fix" can look live while the
    // previous code is still answering.
    release: RELEASE,
  });
});

/**
 * Save / Update FCM Token for a User
 * POST /api/save-token
 * Body: { uid, token }
 */
app.post("/api/save-token", ALLOW_LEGACY_NATIVE_TOKEN ? optionalUser : requireUser, rateLimitToken, async (req, res) => {
  try {
    const { uid, token, ua, platform } = req.body;
    // Every caller must prove the account it is registering for.
    if (req.authUid) {
      if (!requireSelf(req, res, uid)) return;
    } else if (!ALLOW_LEGACY_NATIVE_TOKEN) {
      return res.status(401).json({ success: false, error: "Sign-in required" });
    } else {
      console.warn(`\u26a0\ufe0f  Unauthenticated save-token for ${uid} (legacy native path ENABLED)`);
    }
    if (!token) {
      return res.status(400).json({ error: "Missing uid or token" });
    }

    const userRef = db.collection("users").doc(uid);

    /* Only write when the token is genuinely new for this account.
     *
     * `users` is an UNBOUNDED listener in the dashboard, so every write to a
     * user doc is re-read by every open client. Devices re-POST on every
     * launch (deliberately - a token can be rotated server-side and must be
     * re-registered), so without this guard a routine launch costs one write
     * plus one read for every user in the app. Re-posting the same token is
     * a no-op. */
    const existingSnap = await userRef.get();
    const existing = existingSnap.exists ? existingSnap.data() : {};
    const existingTokens = Array.isArray(existing.fcmTokens) ? existing.fcmTokens : [];
    const alreadyRegistered =
      existingTokens.includes(token) ||
      (existing.fcmToken === token && existingTokens.length === 0);
    if (alreadyRegistered) {
      invalidateTokenCache(uid);
      return res.json({ success: true, alreadyRegistered: true, message: "Token already registered" });
    }

    // Record per-token metadata so /api/push-diagnostics can show WHICH devices
    // are actually registered and WHEN. A device whose token never shows up here
    // never registered (permission denied, or the token POST never ran).
    const tokenInfo = {};
    tokenInfo[token] = {
      addedAt: Date.now(),
      platform: String(platform || "").slice(0, 40),
      ua: String(ua || "").slice(0, 160)
    };
    await userRef.set(
      {
        fcmToken: token,
        fcmTokens: admin.firestore.FieldValue.arrayUnion(token),
        fcmTokenInfo: tokenInfo,
        lastTokenUpdate: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    invalidateTokenCache(uid);
    console.log(`📲 FCM Token saved for user: ${uid} (${String(platform || "unknown")})`);
    return res.json({ success: true, message: "Token saved successfully" });
  } catch (err) {
    console.error("Error saving FCM token:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Remove FCM Token for a User (Logout / Revoke)
 * POST /api/delete-token
 * Body: { uid, token }
 */
app.post("/api/delete-token", requireUser, async (req, res) => {
  try {
    const { uid, token } = req.body;
    if (!requireSelf(req, res, uid)) return;
    if (!token) {
      return res.status(400).json({ error: "Missing uid or token" });
    }

    const userRef = db.collection("users").doc(uid);
    await userRef.update({
      fcmTokens: admin.firestore.FieldValue.arrayRemove(token)
    });

    console.log(`🗑️ FCM Token deleted for user: ${uid}`);
    return res.json({ success: true, message: "Token deleted successfully" });
  } catch (err) {
    console.error("Error deleting FCM token:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Send a test push to the caller's OWN tokens.
 * POST /api/test-push  Body: { uid }
 * Lets a single device verify end-to-end delivery without a second account.
 */
app.post("/api/test-push", requireUser, rateLimitToken, async (req, res) => {
  try {
    const { uid } = req.body;
    // Only ever your own devices: this reveals device metadata otherwise.
    if (!requireSelf(req, res, uid)) return;
    const userDoc = await db.collection("users").doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ error: "User not found" });
    const ud = userDoc.data();
    const tokens = Array.isArray(ud.fcmTokens) ? ud.fcmTokens.filter(Boolean) : [];
    if (!tokens.length) {
      return res.json({ success: false, reason: "no-tokens", message: "No registered devices for this account.", total: 0 });
    }
    const payload = buildFCMPayload(
      "Nexa test",
      "If you can see this, push notifications work on this device.",
      "/icon-192.png",
      { isCall: "false", chatUid: uid },
      tokens,
      uid
    );
    const { response, staleTokens } = await sendAndCleanup(payload, tokens, uid);
    if (staleTokens.length) {
      await db.collection("users").doc(uid)
        .update({ fcmTokens: admin.firestore.FieldValue.arrayRemove(...staleTokens) })
        .catch(() => {});
    }
    return res.json({
      success: true,
      total: tokens.length,
      successCount: response.successCount,
      failureCount: response.failureCount,
      pruned: staleTokens.length
    });
  } catch (err) {
    console.error("test-push error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Sanitized push-registration info for a uid (NEVER returns full tokens).
 * GET /api/push-diagnostics?uid=...
 * Shows which devices registered, when, and from what platform/UA — so a
 * "no notifications" report can tell "never registered" apart from
 * "registered but not delivering".
 */
app.get("/api/push-diagnostics", requireUser, async (req, res) => {
  try {
    const uid = req.query.uid;
    // Own account only: this lists registered device user-agents.
    if (!requireSelf(req, res, uid)) return;
    const userDoc = await db.collection("users").doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ error: "User not found" });
    const ud = userDoc.data();
    const tokens = Array.isArray(ud.fcmTokens) ? ud.fcmTokens : [];
    const info = ud.fcmTokenInfo || {};
    const devices = tokens.map((t) => {
      const i = info[t] || {};
      return {
        preview: String(t).slice(0, 10) + "\u2026",
        addedAt: i.addedAt ? new Date(i.addedAt).toISOString() : null,
        platform: i.platform || null,
        ua: i.ua || null
      };
    });
    return res.json({ uid, count: tokens.length, devices });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Send a notification to MANY uids in one request (group message, channel post,
 * story). The client sends the recipient uid list it already has locally, so
 * the backend does not have to discover members.
 * POST /api/send-notification-bulk
 * Body: { targetUids: [], title, body, icon, data }
 */
app.post("/api/send-notification-bulk", requireUser, rateLimitPush, async (req, res) => {
  try {
    const { targetUids, title, body, icon, data } = req.body;
    if (!Array.isArray(targetUids) || !targetUids.length || !title) {
      return res.status(400).json({ error: "Missing targetUids or title" });
    }
    // Cap the fan-out so a malformed/abusive call can't melt the instance.
    const requested = [...new Set(targetUids.filter(u => typeof u === "string" && u))].slice(0, 500);

    // The recipient list is a FILTER, not a grant. Every entry is re-checked
    // against a real relationship, so a caller cannot fan a message out to
    // strangers by simply listing their uids.
    const uids = [];
    for (const uid of requested) {
      const allowed = await canNotify(db, req.authUid, uid, data);
      if (allowed.ok) uids.push(uid);
      else console.warn(`Bulk push skipped (${allowed.reason}): ${req.authUid} -> ${uid}`);
    }
    if (!uids.length) {
      return res.status(403).json({ success: false, error: "You cannot notify these users" });
    }

    let sent = 0, failed = 0, devices = 0, pruned = 0;
    for (const uid of uids) {
      let tokens = [];
      try {
        tokens = await getTokensForUid(uid);
      } catch (e) {
        continue;
      }
      if (!tokens.length) continue;
      const payload = buildFCMPayload(title, body, icon, data, tokens, uid);
      const { response, staleTokens } = await sendAndCleanup(payload, tokens, `bulk -> ${uid}`);
      devices += tokens.length;
      sent += response.successCount;
      failed += response.failureCount;
      if (staleTokens.length) {
        pruned += staleTokens.length;
        await db.collection("users").doc(uid)
          .update({ fcmTokens: admin.firestore.FieldValue.arrayRemove(...staleTokens) })
          .catch(() => {});
        invalidateTokenCache(uid);
      }
    }
    return res.json({ success: true, recipients: uids.length, devices, sent, failed, pruned });
  } catch (err) {
    console.error("bulk push error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Helper: Build a DATA-ONLY FCM payload.
 * ──────────────────────────────────────────────────────────────────
 * KEY DESIGN DECISION – We intentionally do NOT include a top-level
 * `notification` key. This means FCM will always treat the message
 * as a "data message" and hand it to the service worker's `push`
 * event (or Firebase SDK's `onBackgroundMessage`) regardless of
 * whether the browser / app is in the foreground, background, or
 * completely closed.
 *
 * If we used `notification`, FCM would auto-display it on Android
 * and the service worker would never get the chance to run when the
 * browser tab is closed — which breaks notifications for users who
 * haven't opened the app.
 *
 * The service worker is responsible for calling
 * `self.registration.showNotification(...)` manually.
 * ──────────────────────────────────────────────────────────────────
 */
/* Same-origin path only: rejects absolute URLs, protocol-relative `//host`,
   any scheme (javascript:, data:), and backslashes (which some browsers
   normalise into a host). Returns "" when the value is not safe. */
function sanitizeClickAction(value) {
  const s = String(value == null ? "" : value);
  if (!s.startsWith("/") || s.startsWith("//")) return "";
  if (s.includes(":") || /[\s\\]/.test(s)) return "";
  return s.slice(0, 512);
}

function buildFCMPayload(title, body, icon, data, tokens, recipientUid) {
  // FCM data values MUST all be strings
  const safeData = {};
  if (data && typeof data === "object") {
    Object.entries(data).forEach(([key, val]) => {
      safeData[key] = String(val ?? "");
    });
  }

  // A notification tap must never leave the app. `click_action` arrives in the
  // request body and the service worker passes it straight to
  // clients.openWindow(), so an unchecked value let any signed-in user push a
  // branded notification to another user that opened an attacker's URL
  // (credential phishing). Only same-origin paths survive.
  if (safeData.click_action !== undefined) {
    const action = sanitizeClickAction(safeData.click_action);
    if (action) safeData.click_action = action;
    else delete safeData.click_action;
  }

  const notifTitle = title || "Nexa Messenger";
  const notifBody = body || "You have received a new message";
  const notifIcon = icon || "/icon-192.png";

  const isCall = String(data?.isCall) === "true" || title.includes("Call");

  // ── DATA-ONLY, by design ──────────────────────────────────────────────
  // We deliberately send NO top-level `notification` and NO
  // `webpush.notification`. Those carry a DISPLAY_NOTIFICATION payload, which
  // makes the Firebase Messaging SDK auto-show a notification IN ADDITION to
  // the one our service worker renders from the `push` handler -> TWO
  // notifications per message. Data-only keeps exactly one: the SW's.
  //
  // The `tag` is NOT hardcoded here. A fixed tag (e.g. nexa-push-<Date.now()>)
  // would defeat the SW's stable per-message tag, so the same message sent to
  // several of a user's FCM tokens would stack instead of collapsing into one.
  // For messages we omit it entirely and let the SW derive `nexa-msg-<messageId>`;
  // only calls get the shared fixed tag so a new call replaces the old one.
  /* Low-priority events are history-only. On web the service worker already
     refuses to show; the android.notification block below would still buzz the
     phone, so it is withheld for those tiers. The data payload still ships, so
     the app records the event - it just does not interrupt anyone. */
  const tier = String(data?.tier || "").toLowerCase();
  const historyOnly = tier === "low";

  return {
    data: {
      title: notifTitle,
      body: notifBody,
      icon: notifIcon,
      badge: "/icon-192.png",
      click_action: "/dashboard.html",
      tag: isCall ? "nexa-incoming-call" : "",
      isCall: isCall ? "true" : "false",
      senderUid: data?.senderUid || "",
      // WHO this push is for. The receiver's service worker buffers pushes
      // that arrive while no page is open, and one browser profile can hold
      // several accounts - without this the queue is anonymous and the first
      // account to open drains everyone else's activity into its history.
      // Set per recipient, so the bulk fan-out stamps each uid correctly.
      recipientUid: String(recipientUid || data?.recipientUid || ""),
      // Explicit deep-link target for the native notification tap. Falls back to
      // the sender uid, which is what the web uses to open the 1:1 chat.
      chatUid: data?.chatUid || data?.senderUid || "",
      timestamp: String(Date.now()),
      ...safeData,
      /* Re-asserted AFTER the spread. `safeData` is caller-controlled, so a
         request could otherwise overwrite recipientUid and have its push filed
         under a different account's history - the same mis-attribution the
         uid-scoped queue exists to prevent. The server is the authority on who
         a push is for. */
      recipientUid: String(recipientUid || ""),
      chatUid: safeData.chatUid || ""
    },

    webpush: {
      headers: {
        Urgency: isCall ? "very-high" : "high",
        TTL: "86400"
      }
    },

    // Android-only display block. This has NO effect on web push (the web
    // branch of webpush stays header-only/data-only), but it makes the NATIVE
    // Android app reliably show a system notification when the app is
    // backgrounded or killed. chatUid lets the native notification deep-link
    // straight into the right conversation on tap.
    // A call always interrupts; a history-only event never does.
    android: (historyOnly && !isCall) ? {
      priority: "normal"
    } : {
      priority: "high",
      notification: {
        title: notifTitle,
        body: notifBody,
        sound: "default",
        channel_id: isCall ? "nexa_calls" : "nexa_default",
        click_action: isCall ? "OPEN_CALL" : "OPEN_CHAT"
      }
    },

    apns: {
      payload: {
        aps: {
          contentAvailable: true
        }
      }
    },

    tokens: tokens
  };
}

// uid -> { tokens, at }. Group/channel/story sends fan out to many uids; without
// a cache that is one Firestore read per recipient per message.
const _tokenCache = new Map();
const TOKEN_CACHE_TTL = 5 * 60 * 1000;
async function getTokensForUid(uid) {
  const hit = _tokenCache.get(uid);
  if (hit && Date.now() - hit.at < TOKEN_CACHE_TTL) return hit.tokens;
  const snap = await db.collection("users").doc(uid).get();
  if (!snap.exists) {
    _tokenCache.set(uid, { tokens: [], at: Date.now() });
    return [];
  }
  const d = snap.data();
  let tokens = [];
  if (Array.isArray(d.fcmTokens)) tokens = d.fcmTokens.filter(t => typeof t === "string" && t);
  else if (d.fcmToken) tokens = [d.fcmToken];
  _tokenCache.set(uid, { tokens, at: Date.now() });
  return tokens;
}
function invalidateTokenCache(uid) {
  _tokenCache.delete(uid);
}

/**
 * Helper: Send an FCM multicast and clean up stale tokens.
 */
async function sendAndCleanup(payload, tokens, targetLabel) {
  console.log(`📦 Payload tokens (${tokens.length}):`, tokens.map(t => t.substring(0, 30) + "..."));
  console.log(`📦 Data:`, { title: payload.data.title, body: payload.data.body });
  console.log(`🚀 Sending FCM data-only push to ${targetLabel} (${tokens.length} token(s))...`);

  const response = await admin.messaging().sendEachForMulticast(payload);
  console.log(`✅ FCM Result: ${response.successCount} succeeded, ${response.failureCount} failed.`);

  // Log detailed error for each failure
  response.responses.forEach((resp, idx) => {
    if (!resp.success && resp.error) {
      console.error(`❌ Token[${idx}] error: code=${resp.error.code}, message=${resp.error.message}`);
      console.error(`   Token value: ${tokens[idx].substring(0, 20)}...`);
    }
  });

  // Identify stale / invalid tokens
  const staleTokens = [];
  response.responses.forEach((resp, idx) => {
    if (!resp.success && resp.error) {
      const code = resp.error.code;
      if (
        code === "messaging/invalid-registration-token" ||
        code === "messaging/registration-token-not-registered" ||
        // Web-push auth key invalid/rotated (or the token belongs to another
        // project). The token can never deliver, so prune it instead of
        // retrying it on every send.
        code === "messaging/third-party-auth-error"
      ) {
        staleTokens.push(tokens[idx]);
      }
    }
  });

  return { response, staleTokens };
}

/**
 * Send Push Notification to User (by UID)
 * POST /api/send-notification
 * Body: { targetUid, title, body, icon, data }
 */
app.post("/api/send-notification", requireUser, rateLimitPush, async (req, res) => {
  try {
    const { targetUid, icon, data } = req.body;
    // `let`: the follow kind rewrites these with server-authored copy below.
    let { title, body } = req.body;
    if (!targetUid || !title) {
      return res.status(400).json({ error: "Missing targetUid or title" });
    }

    // The caller may only notify someone they actually have a relationship
    // with (connection / shared group / channel they administer). Without this
    // any signed-in user could push arbitrary text — e.g. a fake "your account
    // is suspended" — to any stranger.
    const allowed = await canNotify(db, req.authUid, targetUid, data);
    if (!allowed.ok) {
      console.warn(`Push refused (${allowed.reason}): ${req.authUid} -> ${targetUid}`);
      return res.status(403).json({ success: false, error: "You cannot notify this user" });
    }

    // A follow needs no connection, so it is the one kind whose text the
    // server authors itself. The follow doc proves the sender followed this
    // person; it must not also become a licence to deliver their own wording.
    if (String((data || {}).isFollow) === "true") {
      const senderDoc = await db.collection("users").doc(req.authUid).get().catch(() => null);
      const senderName = (senderDoc && senderDoc.exists && (senderDoc.data() || {}).displayName) || "Someone";
      title = "New follower";
      body = `${senderName} started following you`;
    }

    const userDoc = await db.collection("users").doc(targetUid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: "User not found" });
    }

    const userData = userDoc.data();
    let tokens = [];

    if (Array.isArray(userData.fcmTokens) && userData.fcmTokens.length > 0) {
      tokens = userData.fcmTokens.filter(t => typeof t === "string" && t.length > 0);
    } else if (userData.fcmToken) {
      tokens = [userData.fcmToken];
    }

    if (tokens.length === 0) {
      console.log(`⚠️ No FCM tokens found for target user ${targetUid}`);
      return res.json({ success: false, message: "No FCM tokens registered for user" });
    }

    // Deduplicate tokens
    tokens = [...new Set(tokens)];

    const payload = buildFCMPayload(title, body, icon, data, tokens, targetUid);
    const { response, staleTokens } = await sendAndCleanup(payload, tokens, `user ${targetUid}`);

    // Clean up stale tokens from Firestore
    if (staleTokens.length > 0) {
      console.log(`🧹 Removing ${staleTokens.length} invalid/stale token(s) for user ${targetUid}`);
      await db.collection("users").doc(targetUid).update({
        fcmTokens: admin.firestore.FieldValue.arrayRemove(...staleTokens)
      });
    }

    return res.json({
      success: true,
      successCount: response.successCount,
      failureCount: response.failureCount
    });
  } catch (err) {
    console.error("❌ Error sending push notification:", err);
    return res.status(500).json({ error: err.message });
  }
});


/* ── Admin account bootstrap ────────────────────────────────────────────────
   The admin panel used to require an account that had to be created by hand in
   the Firebase console — an impossible first step for someone who has never
   touched the project. admin.html now offers "Create admin account" instead.

   WHY THIS IS SERVER-SIDE: the browser cannot do it. Signing up a NEW email
   through the client SDK requires Email/Password to be enabled for public
   sign-up, which would let anyone mint accounts on this project, and the Admin
   SDK key must never be shipped to a browser. The server holds the credential,
   so the browser only ever asks "create this account" and never touches it.

   WHY IT IS SAFE TO EXPOSE: creating the admin account requires the ADMIN_SECRET
   env var, which exists only on the server and in the operator's head. It is
   also one-shot: once the account exists the route refuses, so it cannot be used
   to reset the password or take over later.

   This is now the ONLY place the secret is still used. Every other admin route
   authorizes on the verified Firebase ID token (see requireAdminSecret), because
   the panel signs in with email + password and never handles the secret.

   It deliberately does NOT require a Bearer token: by definition the caller has
   no account yet. That is why it is the ONLY admin route without
   requireAdminSecret, and why it must stay limited to account CREATION. */

async function adminAccountExists() {
  try {
    await admin.auth().getUserByEmail(ADMIN_EMAIL);
    return true;
  } catch (err) {
    if (err && err.code === "auth/user-not-found") return false;
    // A network/credential failure must never read as "no account yet" — that
    // would let the bootstrap run against an existing install.
    throw err;
  }
}

/**
 * Admin: is the admin account set up yet?
 * GET /api/admin/account-status
 * Public by design: it leaks only whether the single, publicly-known admin
 * email exists, which admin.html already prints in the login form.
 */
app.get("/api/admin/account-status", async (req, res) => {
  try {
    const exists = await adminAccountExists();
    return res.json({ success: true, exists: exists });
  } catch (err) {
    console.error("account-status failed:", err.message);
    return res.status(500).json({ success: false, error: "Unable to check account status" });
  }
});

/**
 * Admin: create the admin account (one time only)
 * POST /api/admin/create-account
 * Body: { email, password, secret }
 */
app.post("/api/admin/create-account", rateLimitAdmin, async (req, res) => {
  try {
    const configured = process.env.ADMIN_SECRET;
    if (!configured) {
      return res.status(500).json({ success: false, error: "ADMIN_SECRET not configured on server" });
    }
    const { email, password, secret } = req.body || {};
    if (!safeEqual(secret, configured)) {
      console.warn("Admin account creation rejected: bad secret");
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
    if (String(email || "").trim().toLowerCase() !== ADMIN_EMAIL) {
      return res.status(400).json({
        success: false,
        error: "This panel only creates " + ADMIN_EMAIL
      });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ success: false, error: "Password must be at least 8 characters" });
    }

    // One-shot: refuse if it already exists, whatever the caller sends.
    if (await adminAccountExists()) {
      return res.status(409).json({
        success: false,
        error: "Admin account already exists — sign in instead"
      });
    }

    const user = await admin.auth().createUser({
      email: ADMIN_EMAIL,
      password: password,
      emailVerified: true,
      displayName: "Nexa Admin"
    });
    console.log("Admin account created:", user.uid);
    return res.json({ success: true, uid: user.uid });
  } catch (err) {
    if (err && err.code === "auth/email-already-exists") {
      return res.status(409).json({ success: false, error: "Admin account already exists — sign in instead" });
    }
    console.error("create-account failed:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Admin: Edit User Profile
 * POST /api/admin/edit-user
 * Body: { uid, displayName, email? }
 */
app.post("/api/admin/edit-user", rateLimitAdmin, requireAdminSecret, async (req, res) => {
  try {
    const { uid, displayName, email } = req.body || {};
    if (!uid || typeof uid !== "string") {
      return res.status(400).json({ success: false, error: "uid required" });
    }
    if (!displayName || typeof displayName !== "string" || !displayName.trim()) {
      return res.status(400).json({ success: false, error: "displayName required" });
    }
    const name = displayName.trim().slice(0, 100);
    const update = {
      displayName: name,
      name,
      updatedAt: Date.now(),
      lastModifiedBy: "admin-backend"
    };
    if (email && typeof email === "string" && email.includes("@")) {
      update.email = email.trim().slice(0, 200);
    }
    await db.collection("users").doc(uid).update(update);
    console.log(`✏️ Admin edited user: ${uid}`);
    return res.json({ success: true });
  } catch (err) {
    console.error("❌ Error editing user:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Admin: Ban / Unban User
 * POST /api/admin/ban-user
 * Body: { uid, banned }
 */
app.post("/api/admin/ban-user", rateLimitAdmin, requireAdminSecret, async (req, res) => {
  try {
    const { uid, banned } = req.body;
    if (!uid) {
      return res.status(400).json({ error: "Missing uid" });
    }

    const isBanned = !!banned;

    // Update Firestore user document
    await db.collection("users").doc(uid).set({
      banned: isBanned,
      updatedAt: Date.now()
    }, { merge: true });

    // Update Firebase Auth user account (disable/enable) if admin auth is initialized
    try {
      if (admin.apps.length) {
        await admin.auth().updateUser(uid, { disabled: isBanned });
        console.log(`🔒 Auth account for user ${uid} ${isBanned ? 'disabled' : 'enabled'}`);
      }
    } catch (authErr) {
      console.warn(`⚠️ Could not update Auth state for user ${uid}:`, authErr.message);
    }

    // Set presence to offline if banned
    if (isBanned) {
      await db.collection("presence").doc(uid).set({ status: "offline", lastSeen: Date.now() }, { merge: true }).catch(() => {});
    }

    console.log(`🚫 Admin ${isBanned ? 'banned' : 'unbanned'} user: ${uid}`);
    return res.json({ success: true, banned: isBanned, message: `User ${isBanned ? 'banned' : 'unbanned'} successfully` });
  } catch (err) {
    console.error("❌ Error banning user:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Admin: Permanently Delete User
 * POST /api/admin/delete-user
 * Body: { uid }
 */
app.post("/api/admin/delete-user", rateLimitAdmin, requireAdminSecret, async (req, res) => {
  try {
    const { uid } = req.body;
    if (!uid) {
      return res.status(400).json({ error: "Missing uid" });
    }

    // 1. Delete Firestore user document
    await db.collection("users").doc(uid).delete();

    // 2. Delete presence document
    await db.collection("presence").doc(uid).delete().catch(() => {});

    // 3. Delete user's status/stories
    try {
      const statusDocs = await db.collection("status").where("uid", "==", uid).get();
      if (!statusDocs.empty) {
        const batch = db.batch();
        statusDocs.docs.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
      }
    } catch (statusErr) {
      console.warn(`⚠️ Error deleting status docs for user ${uid}:`, statusErr.message);
    }

    // 4. Delete user from Firebase Auth
    try {
      if (admin.apps.length) {
        await admin.auth().deleteUser(uid);
        console.log(`🗑️ Auth account deleted for user ${uid}`);
      }
    } catch (authErr) {
      console.warn(`⚠️ Could not delete Auth account for user ${uid}:`, authErr.message);
    }

    console.log(`❌ Admin permanently deleted user: ${uid}`);
    return res.json({ success: true, message: `User ${uid} deleted successfully` });
  } catch (err) {
    console.error("❌ Error deleting user:", err);
    return res.status(500).json({ error: err.message });
  }
});


/**
 * ⚡ Realtime Server-Side Firestore Message Listener (Instant FCM Push)
 * ──────────────────────────────────────────────────────────────────
 * Listens directly to Firestore `chats` collection for newly created
 * messages where `read === false` and sends instant FCM push notifications
 * to the recipient. This guarantees 100x faster delivery (< 100ms) and
 * ensures notifications drop EVEN IF the recipient has never opened the
 * app today, and EVEN IF the sender's web browser closes mid-send.
 * ──────────────────────────────────────────────────────────────────
 */
function startAutoPushListener() {
  if (!db) {
    console.warn("⚠️ Firestore DB not initialized, skipping auto push listener");
    return;
  }

  console.log("⚡ Starting Nexa Realtime Auto-Push Listener for Firestore...");
  const processedDocs = new Set();
  // Docs we've already handed to sendAndCleanup but haven't yet seen flip to
  // _pushed:true. The `_pushed` write happens AFTER the send, so without an
  // in-flight guard a rapid reconnect / redeploy could replay the same
  // snapshot and fire a duplicate notification.
  const inFlight = new Set();
  const userCache = new Map(); // Cache user data for 3 minutes to eliminate DB latency
  const USER_CACHE_TTL = 3 * 60 * 1000;

  async function getCachedUser(uid) {
    const cached = userCache.get(uid);
    if (cached && (Date.now() - cached.timestamp < USER_CACHE_TTL)) {
      return cached.data;
    }
    const docSnap = await db.collection("users").doc(uid).get();
    const data = docSnap.exists ? docSnap.data() : null;
    if (data) {
      userCache.set(uid, { data, timestamp: Date.now() });
    }
    return data;
  }

  db.collection("chats")
    .where("read", "==", false)
    .onSnapshot(snapshot => {
      snapshot.docChanges().forEach(async change => {
        if (change.type !== "added") return;

        const docId = change.doc.id;
        const msg = change.doc.data();

        // The sender already pushed this message directly (app-main.js
        // notifyPeerOfMessage stamps messageId). Skip it here: no duplicate
        // notification, and no Firestore write spent on the `_pushed` flag.
        if (msg && msg.messageId) return;
        if (!msg || msg._pushed || processedDocs.has(docId) || inFlight.has(docId)) return;
        inFlight.add(docId);
        processedDocs.add(docId);

        if (processedDocs.size > 2000) {
          const first = processedDocs.values().next().value;
          processedDocs.delete(first);
        }

        const targetUid = msg.to;
        const senderUid = msg.from;
        if (!targetUid || !senderUid) return;

        try {
          const targetData = await getCachedUser(targetUid);
          if (!targetData) return;

          let tokens = [];
          if (Array.isArray(targetData.fcmTokens) && targetData.fcmTokens.length > 0) {
            tokens = targetData.fcmTokens.filter(t => typeof t === "string" && t.length > 0);
          } else if (targetData.fcmToken) {
            tokens = [targetData.fcmToken];
          }

          if (!tokens.length) return;

          let senderName = "Nexa User";
          const senderData = await getCachedUser(senderUid);
          if (senderData && senderData.displayName) {
            senderName = senderData.displayName;
          }

          const bodyText = msg.text
            ? (msg.text.length > 100 ? msg.text.substring(0, 97) + "..." : msg.text)
            : (msg.image ? "📷 Photo" : msg.video ? "🎥 Video" : msg.audio ? "🎤 Voice note" : "New message");

          const payload = buildFCMPayload(
            senderName,
            bodyText,
            "/icon-192.png",
            { senderUid, docId, click_action: "/dashboard.html" },
            tokens
          );

          await sendAndCleanup(payload, tokens, `auto-push (msg: ${docId})`);
          db.collection("chats").doc(docId).update({ _pushed: true }).catch(() => {});
          console.log(`⚡ Instant Push sent to ${targetUid} for message ${docId}`);
        } catch (err) {
          console.error(`❌ Auto-push error for msg ${docId}:`, err.message);
        } finally {
          // Release the in-flight mark; `processedDocs` plus the doc's own
          // `_pushed:true` write keep it from being sent twice afterwards.
          inFlight.delete(docId);
        }
      });
    }, err => {
      console.error("❌ Auto-push listener error:", err.message);
    });
}

// ── User reports ────────────────────────────────────────────────────────────
/* Reports are emailed, not just stored. The old flow wrote to a Firestore
   `reports` collection that nothing read, so every report silently went
   nowhere. This route is auth'd (so a report is tied to a real account) and
   rate-limited (so one account can't spam the inbox). */
app.post("/api/send-report", requireUser, async (req, res) => {
  // 5 reports/hour per account is far more than a human needs.
  if (!take((req.authUid || "anon") + ":report", 5)) {
    return res.status(429).json({ success: false, error: "Too many reports — please wait a bit" });
  }

  const norm = reports.normalizeReport(req.body);
  if (!norm.ok) return res.status(400).json({ success: false, error: norm.error });

  const report = Object.assign({}, norm.value, { uid: req.authUid });
  const meta = { receivedAt: new Date().toUTCString() };
  const mail = reports.buildReportEmail(report, meta);

  // Without a key we cannot email. Say so loudly instead of pretending success,
  // so a missing Render env var is visible rather than silent.
  if (!process.env.RESEND_API_KEY) {
    console.error("❌ Report email skipped: RESEND_API_KEY is not set");
    return res.status(503).json({
      success: false,
      error: "Report email is not configured (RESEND_API_KEY missing)"
    });
  }

  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const out = await resend.emails.send({
      from: reports.sender(),
      to: reports.recipient(),
      subject: mail.subject,
      html: mail.html,
      text: mail.text
    });
    if (out && out.error) throw new Error(out.error.message || "Resend rejected the message");
    console.log(`📨 Report emailed to ${reports.recipient()} (from uid ${req.authUid})`);
    return res.json({ success: true, id: out && out.data ? out.data.id : null });
  } catch (err) {
    console.error("❌ Report email failed:", err && err.message);
    return res.status(502).json({ success: false, error: "Could not send the report email" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Nexa Backend running on port ${PORT}`);
  // Every 1:1 message is now pushed directly by the SENDER (app-main.js
  // notifyPeerOfMessage), so this global `chats` listener is redundant. It is
  // also the single biggest Firestore READ source: an unbounded live query over
  // every unread message, re-evaluated on every message change. Keep it OFF
  // unless explicitly re-enabled with ENABLE_CHATS_PUSH_LISTENER=true.
  if (String(process.env.ENABLE_CHATS_PUSH_LISTENER).toLowerCase() === "true") {
    startAutoPushListener();
  } else {
    console.log("ℹ️ Chats auto-push listener disabled (client-triggered push). "
      + "Set ENABLE_CHATS_PUSH_LISTENER=true to re-enable.");
  }

  // Keep the instance from idling. On hosts that spin free instances down
  // (e.g. Render), a slept process means the auto-push listener is gone and
  // server-side pushes silently stop until the next request wakes it. A light
  // self-ping keeps it resident. Set RENDER_EXTERNAL_URL (Render does this
  // automatically) or SELF_URL to enable.
  const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL;
  if (selfUrl) {
    const ping = () => fetch(selfUrl.replace(/\/$/, "") + "/api/health").catch(() => {});
    setInterval(ping, 10 * 60 * 1000);
    console.log(`💓 Keep-alive enabled -> ${selfUrl}`);
  } else {
    console.log("⚠️ No RENDER_EXTERNAL_URL/SELF_URL set; keep-alive disabled");
  }
});
