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
    // Account bootstrap: the test flips `__exists` to simulate "already set up".
    getUserByEmail: async () => {
      if (global.__adminAccountExists) return { uid: "existingadmin" };
      throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
    },
    createUser: async (opts) => {
      global.__createdWith = opts;
      global.__adminAccountExists = true;
      return { uid: "newadminuid" };
    },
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
  ok("no identity -> 401", (await post("/api/admin/ban-user", S)) === 401);
  ok("wrong secret + admin token -> 403", (await post("/api/admin/ban-user", { "X-Admin-Secret": "nope", Authorization: "Bearer ADMIN_TOKEN" })) === 403);
  ok("forged token -> 401", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer FORGED" })) === 401);
  ok("ordinary user -> 403", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer USER_TOKEN" })) === 403);
  ok("token with no email -> 403", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer NOEMAIL_TOKEN" })) === 403);

  console.log("\n2) a real admin identity is accepted");
  ok("secret + admin token -> 200", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer ADMIN_TOKEN" })) === 200);
  ok("email match is case-insensitive -> 200", (await post("/api/admin/ban-user", { ...S, Authorization: "Bearer ADMIN_MIXED_CASE" })) === 200);
  // The panel now signs in with email + password and sends NO secret, so the
  // token alone must be enough. This is the contract admin.html depends on.
  ok("admin token WITHOUT a secret -> 200", (await post("/api/admin/ban-user", { Authorization: "Bearer ADMIN_TOKEN" })) === 200);
  ok("ordinary user without a secret -> 403", (await post("/api/admin/ban-user", { Authorization: "Bearer USER_TOKEN" })) === 403);
  ok("no identity, no secret -> 401", (await post("/api/admin/ban-user", {})) === 401);

  console.log("\n3) every admin route is guarded, not just ban-user");
  for (const route of ["/api/admin/edit-user", "/api/admin/delete-user"]) {
    ok(`${route} rejects an ordinary user`, (await post(route, { ...S, Authorization: "Bearer USER_TOKEN" })) === 403);
    ok(`${route} rejects no identity`, (await post(route, S)) === 401);
    // Auth passed => NOT 401/403. The status may still be 4xx from per-route
    // validation (edit-user wants a displayName), which is the point: the
    // identity gate let it through without a secret.
    const st = await post(route, { Authorization: "Bearer ADMIN_TOKEN" });
    ok(`${route} accepts an admin token with no secret`, st !== 401 && st !== 403);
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

  console.log("\n5) admin account bootstrap is one-shot and secret-gated");
  {
    // Section 4 intentionally drained this IP's 30/min admin budget. Reset it so
    // these assertions test the route, not the throttle (the limiter itself is
    // proven above).
    require("./rate-limit").__resetForTests();

    const postJson = (p, body) => fetch(B + p, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const status = await fetch(B + "/api/admin/account-status").then(r => r.json());
    ok("status reports the account missing", status.success === true && status.exists === false);

    // No secret / wrong secret must never create an account.
    let r = await postJson("/api/admin/create-account", { email: "neuro_stack@outlook.com", password: "longenough123" });
    ok("no secret -> 403", r.status === 403);
    r = await postJson("/api/admin/create-account", { email: "neuro_stack@outlook.com", password: "longenough123", secret: "wrong" });
    ok("wrong secret -> 403", r.status === 403);
    ok("nothing was created by the rejected attempts", global.__createdWith === undefined);

    // Only the pinned admin email may be created.
    r = await postJson("/api/admin/create-account", { email: "attacker@evil.com", password: "longenough123", secret: "test-secret-value" });
    ok("a different email -> 400", r.status === 400);

    // Weak passwords are refused.
    r = await postJson("/api/admin/create-account", { email: "neuro_stack@outlook.com", password: "short", secret: "test-secret-value" });
    ok("a short password -> 400", r.status === 400);

    // The real thing.
    r = await postJson("/api/admin/create-account", { email: "neuro_stack@outlook.com", password: "longenough123", secret: "test-secret-value" });
    ok("valid request -> 200", r.status === 200);
    ok("created with the pinned email", global.__createdWith && global.__createdWith.email === "neuro_stack@outlook.com");
    ok("created account is email-verified", global.__createdWith && global.__createdWith.emailVerified === true);

    // One-shot: a second attempt must not reset the password.
    global.__createdWith = undefined;
    r = await postJson("/api/admin/create-account", { email: "neuro_stack@outlook.com", password: "attackerpassword", secret: "test-secret-value" });
    ok("second attempt -> 409", r.status === 409);
    ok("the existing account was NOT touched", global.__createdWith === undefined);

    const after = await fetch(B + "/api/admin/account-status").then(r => r.json());
    ok("status now reports the account present", after.exists === true);
  }

  console.log("\n6) security headers are present");
  const r = await fetch(B + "/api/health");
  ok("nosniff", r.headers.get("x-content-type-options") === "nosniff");
  ok("no framing", r.headers.get("x-frame-options") === "DENY");
  ok("HSTS", (r.headers.get("strict-transport-security") || "").includes("max-age"));

  console.log("\n" + (fail === 0 ? `\u2713 PASSED \u2014 ${pass} passed, 0 failed` : `\u2717 FAILED \u2014 ${pass} passed, ${fail} failed`));
  process.exit(fail === 0 ? 0 : 1);
}, 1500);
