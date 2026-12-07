/* A signed-in user can call the push routes in a loop, so one account can spam
   every user in the app (or drain the FCM quota). A small in-process sliding
   window is enough here: Render runs a single instance, and the goal is to stop
   abuse, not to meter precisely. Keyed per uid, per route family. */
const WINDOW_MS = 60 * 1000;
const hits = new Map();

function take(key, limit) {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  let arr = hits.get(key);
  if (!arr) { arr = []; hits.set(key, arr); }
  // Drop timestamps outside the window, then keep only what still counts.
  while (arr.length && arr[0] <= cutoff) arr.shift();
  if (arr.length >= limit) return false;
  arr.push(now);
  return true;
}

/* Sweep so an app with many users doesn't grow the map forever. */
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [k, arr] of hits) {
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (!arr.length) hits.delete(k);
  }
}, 5 * WINDOW_MS).unref();

/* Push sends: a normal user sends a handful of messages a minute, and group /
   story fan-outs are one request. 60/min is generous for a human and useless
   for a spammer. Token registration is separate and much looser. */
function rateLimitPush(req, res, next) {
  const key = (req.authUid || "anon") + ":push";
  if (!take(key, 60)) {
    return res.status(429).json({ success: false, error: "Too many notifications, slow down" });
  }
  next();
}

function rateLimitToken(req, res, next) {
  const key = (req.authUid || req.ip || "anon") + ":token";
  if (!take(key, 20)) {
    return res.status(429).json({ success: false, error: "Too many requests" });
  }
  next();
}

/* Admin routes ban/delete accounts. They are behind a secret AND a verified
   admin identity, but an unthrottled endpoint is still a brute-force oracle:
   every guess at the secret costs a request. 30/min per IP is far more than a
   human admin needs and useless for grinding a long secret. */
function rateLimitAdmin(req, res, next) {
  const key = (req.ip || "anon") + ":admin";
  if (!take(key, 30)) {
    return res.status(429).json({ success: false, error: "Too many admin requests" });
  }
  next();
}

// Test-only escape hatch: clears every bucket so a suite can exercise a route
// after deliberately exhausting the budget elsewhere.
function __resetForTests() {
  if (process.env.NODE_ENV === "production") return;
  hits.clear();
}

module.exports = { rateLimitPush, rateLimitToken, rateLimitAdmin, take, WINDOW_MS, __resetForTests };
