/* Admin authorization: the shared secret alone must NOT be enough.
 *
 * The admin routes ban, delete and edit ANY account. Before this they were
 * guarded only by `X-Admin-Secret`, so a leaked secret was a permanent
 * universal key with no identity behind it, and the comparison was a plain
 * `!==` (a timing oracle on the secret).
 *
 * Run: node admin-authz.test.js
 */
const Module = require("module");

process.env.PORT = "4577";
process.env.ADMIN_SECRET = "test-secret-value";
process.env.ADMIN_UIDS = "";
process.env.ADMIN_EMAIL = "neuro_stack@outlook.com";

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log("  \u2713 " + n)) : (fail++, console.log("  \u2717 " + n)); };

const adminStub = {
  apps: [{}],
  initializeApp: () => {},
  credential: { cert: () => ({}) },
  auth: () => ({
    verifyIdToken: async (t) => {
      if (t === "ADMIN_TOKEN") return { uid: "adminuid", email: "neuro_stack@outlook.com" };
      if (t === "ADMIN_MIXED_CASE") return { uid: "adminuid2", email: "Neuro_Stack@Outlook.com" };
      if (t === "USER_TOKEN") return { uid: "someuser", email: "someone@else.com" };
      if (t === "NOEMAIL_TOKEN") return { uid: "someuser2" };
      throw Object.assign(new Error("nope"), { code: "auth/argument-error" });
    },
    updateUser: async () => {},
    deleteUser: async () => {},
  }),
  firestore: Object.assign(
    () => ({
      collection: () => ({
        doc: () => ({
          update: async () => {}, set: async () => {}, delete: async () => {},
          get: async () => ({ exists: true, data: () => ({}) }),
        }),
        where: () => ({
          orderBy: () => ({ limit: () => ({ get: async () => ({ forEach: () => {} }) }) }),
          limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
        }),
      }),
    }),
    { FieldValue: { arrayUnion: (v) => v, arrayRemove: (v) => v, serverTimestamp: () => 1 } }
  ),
  messaging: () => ({ sendEachForMulticast: async () => ({ successCount: 0, failureCount: 0, responses: [] }) }),
};

const orig = Module._load;
Module._load = function (req) { return req === "firebase-admin" ? adminStub : orig.apply(this, arguments); };

require("./server.js");

setTimeout(async () => {
  const B = "http://127.0.0.1:4577";
  const post = (p, h = {}) =>
    fetch(B + p, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...h },
      body: JSON.stringify({ uid: "victim" }),
    }).then((r) => r.status);
  const S = { "X-Admin-Secret": "test-secret-value" };

  console.log("\n1) the secret alone is not enough");
  ok("no secret -> 403", (await post("/api/admin/ban-user", { Authorization: "Bearer ADMIN_TOKEN" })) === 403);
  ok("wrong secret -> 403", (await post("/api/admin/ban-user", { "X-Admin-Secret": "nope", Authorization: "Bearer ADMIN_TOKEN" })) === 403);
  ok("right secret, NO identity -> 401", (await post("/api/admin/ban-user", S)) === 401);
  ok("right secret + forged token -> 401", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer FORGED" })) === 401);
  ok("right secret + ordinary user -> 403", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer USER_TOKEN" })) === 403);
  ok("right secret + token with no email -> 403", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer NOEMAIL_TOKEN" })) === 403);

  console.log("\n2) a real admin identity is accepted");
  ok("secret + admin token -> 200", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer ADMIN_TOKEN" })) === 200);
  ok("email match is case-insensitive -> 200", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer ADMIN_MIXED_CASE" })) === 200);

  console.log("\n3) every admin route is guarded, not just ban-user");
  for (const route of ["/api/admin/edit-user", "/api/admin/delete-user"]) {
    ok(`${route} rejects an ordinary user`, (await post(route, { ...S, Authorization: "Bearer USER_TOKEN" })) === 403);
    ok(`${route} rejects no identity`, (await post(route, S)) === 401);
  }

  console.log("\n4) the limiter throttles FAILED attempts (it must run BEFORE auth)");
  // If rateLimitAdmin were registered after requireAdminSecret, a rejected
  // guess would return before the limiter ever ran, so the endpoint would stay
  // a free brute-force oracle. Drain the 30/min budget with bad secrets.
  let limited = false;
  for (let i = 0; i < 40; i++) {
    const st = await post("/api/admin/ban-user", { "X-Admin-Secret": "wrong-" + i, Authorization: "Bearer ADMIN_TOKEN" });
    if (st === 429) { limited = true; break; }
  }
  ok("repeated bad secrets eventually get 429", limited);

  console.log("\n4) security headers are present");
  const r = await fetch(B + "/api/health");
  ok("nosniff", r.headers.get("x-content-type-options") === "nosniff");
  ok("no framing", r.headers.get("x-frame-options") === "DENY");
  ok("HSTS", (r.headers.get("strict-transport-security") || "").includes("max-age"));

  console.log("\n" + (fail === 0 ? `\u2713 PASSED \u2014 ${pass} passed, 0 failed` : `\u2717 FAILED \u2014 ${pass} passed, ${fail} failed`));
  process.exit(fail === 0 ? 0 : 1);
}, 1500);
