/* Security regression suite for the push API.
   These endpoints trusted a uid in the request body, so anyone could attach
   their own device to another account (and receive that person's messages) or
   push to any user. Every assertion below is one of those attacks. */
const Module = require("module");

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  \u2713 " + name); }
  else { fail++; console.log("  \u2717 " + name + (extra ? " \u2014 " + extra : "")); }
};

const VALID = { "TOKEN_ALICE": "alice" };
const adminStub = {
  apps: [{}],
  initializeApp: () => {},
  credential: { cert: () => ({}) },
  auth: () => ({
    verifyIdToken: async (t) => {
      if (VALID[t]) return { uid: VALID[t] };
      throw Object.assign(new Error("nope"), { code: "auth/argument-error" });
    },
  }),
  firestore: Object.assign(
    () => ({
      collection: (name) => ({
        doc: () => ({
          get: async () => ({
            exists: true,
            // alice and bob are connected, so the "real app still works"
            // assertions exercise the endpoint rather than the gate.
            data: () => name === "connections"
              ? { members: ["alice", "bob"], status: "accepted" }
              : { fcmTokens: ["tok"] },
          }),
          set: async () => {}, update: async () => {},
        }),
        where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
      }),
    }),
    { FieldValue: { arrayUnion: (v) => v, arrayRemove: (v) => v, serverTimestamp: () => 1 } }
  ),
  messaging: () => ({
    sendEachForMulticast: async () => ({ successCount: 1, failureCount: 0, responses: [{ success: true }] }),
  }),
};

const orig = Module._load;
Module._load = function (req) {
  if (req === "firebase-admin") return adminStub;
  return orig.apply(this, arguments);
};

process.env.PORT = "4571";
require("./server.js");

setTimeout(async () => {
  const B = "http://127.0.0.1:4571";
  const post = (p, body, h = {}) =>
    fetch(B + p, { method: "POST", headers: { "Content-Type": "application/json", ...h }, body: JSON.stringify(body) })
      .then((r) => r.status);
  const get = (p, h = {}) => fetch(B + p, { headers: h }).then((r) => r.status);
  const alice = { Authorization: "Bearer TOKEN_ALICE" };
  const forged = { Authorization: "Bearer FORGED" };

  console.log("\n1) anonymous callers are rejected");
  // save-token is now CLOSED by default too: the unauthenticated path let
  // anyone attach their own device to a victim's account and receive that
  // person's notification previews. Both the web app and the Android shell
  // now present an ID token.
  ok("save-token without auth is rejected",
    (await post("/api/save-token", { uid: "alice", token: "t" })) === 401);
  ok("send-notification needs auth", (await post("/api/send-notification", { targetUid: "bob", title: "x" })) === 401);
  ok("send-notification-bulk needs auth", (await post("/api/send-notification-bulk", { targetUids: ["b"], title: "x" })) === 401);
  ok("test-push needs auth", (await post("/api/test-push", { uid: "alice" })) === 401);
  ok("push-diagnostics needs auth", (await get("/api/push-diagnostics?uid=alice")) === 401);
  ok("delete-token needs auth", (await post("/api/delete-token", { uid: "alice", token: "t" })) === 401);

  console.log("\n2) a forged token is rejected");
  ok("send-notification rejects a forged token",
    (await post("/api/send-notification", { targetUid: "bob", title: "x" }, forged)) === 401);
  // A bad token must not be treated as "no token" and fall through to legacy.
  ok("save-token rejects a forged token rather than downgrading",
    (await post("/api/save-token", { uid: "alice", token: "t" }, forged)) === 401);

  console.log("\n3) a signed-in user cannot touch another account");
  ok("save-token cannot register a device on a victim",
    (await post("/api/save-token", { uid: "victim", token: "attacker" }, alice)) === 403);
  ok("delete-token cannot revoke a victim's device",
    (await post("/api/delete-token", { uid: "victim", token: "t" }, alice)) === 403);
  ok("test-push cannot probe a victim's devices",
    (await post("/api/test-push", { uid: "victim" }, alice)) === 403);
  ok("push-diagnostics cannot list a victim's devices",
    (await get("/api/push-diagnostics?uid=victim", alice)) === 403);

  console.log("\n4) the real app still works");
  ok("save-token works for your own uid",
    (await post("/api/save-token", { uid: "alice", token: "t" }, alice)) === 200);
  ok("delete-token works for your own uid",
    (await post("/api/delete-token", { uid: "alice", token: "t" }, alice)) === 200);
  ok("test-push works for your own uid",
    (await post("/api/test-push", { uid: "alice" }, alice)) === 200);
  ok("push-diagnostics works for your own uid",
    (await get("/api/push-diagnostics?uid=alice", alice)) === 200);
  ok("send-notification works for a signed-in sender",
    (await post("/api/send-notification", { targetUid: "bob", title: "hi" }, alice)) === 200);
  // The relationship gate: alice is connected to bob but NOT to "stranger".
  ok("send-notification refuses a stranger",
    (await post("/api/send-notification", { targetUid: "stranger", title: "hi" }, alice)) === 403);

  console.log("\n5) the unauthenticated by-token route is gone");
  ok("send-notification-by-token is removed",
    (await post("/api/send-notification-by-token", { token: "any", title: "x" })) === 404);

  console.log("\n6) CORS is an allow-list");
  const corsOf = async (origin) => {
    const r = await fetch(B + "/api/send-notification", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...alice },
      body: JSON.stringify({ targetUid: "bob", title: "x" }),
    });
    return r.headers.get("access-control-allow-origin");
  };
  ok("an unlisted origin gets no CORS grant", (await corsOf("https://evil.example")) === null);
  ok("the Nexa app origin is allowed",
    (await corsOf("https://nexa-qydr.onrender.com")) === "https://nexa-qydr.onrender.com");

  console.log("\n7) the legacy native save-token path is contained");
  // It exists only for the APK. It must not widen anything else, and it must
  // never let an unauthenticated caller reach another route.
  ok("legacy path cannot delete tokens",
    (await post("/api/delete-token", { uid: "alice", token: "t" })) === 401);
  ok("legacy path cannot send notifications",
    (await post("/api/send-notification", { targetUid: "bob", title: "x" })) === 401);
  ok("legacy path cannot read diagnostics",
    (await get("/api/push-diagnostics?uid=alice")) === 401);
  // A caller who DOES present a token is still held to their own uid.
  ok("legacy path still rejects another account when authenticated",
    (await post("/api/save-token", { uid: "victim", token: "t" }, alice)) === 403);

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " \u2014 " + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
}, 2500);
