/* Regression suite for notification safety and abuse limits. */
const Module = require("module");
let sent = [];
const adminStub = {
  apps: [{}], initializeApp: () => {}, credential: { cert: () => ({}) },
  auth: () => ({ verifyIdToken: async (t) => (t === "T" ? { uid: "alice" } : Promise.reject(Object.assign(new Error("x"), { code: "auth/argument-error" }))) }),
  firestore: Object.assign(() => ({
    collection: (name) => ({
      // Sender "sender" and target "victim" are connected, so these tests
      // exercise the notification-URL rules rather than the relationship gate.
      doc: () => ({ get: async () => ({
        exists: true,
        data: () => name === "connections"
          ? { members: ["alice", "victim"], status: "accepted" }
          : name === "users"
            ? { displayName: "Alice Real", fcmTokens: ["dev"] }
            : { fcmTokens: ["dev"] },
      }), set: async () => {}, update: async () => {} }),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
  }), { FieldValue: { arrayUnion: (v) => v, arrayRemove: (v) => v, serverTimestamp: () => 1 } }),
  messaging: () => ({ sendEachForMulticast: async (p) => { sent.push(p); return { successCount: 1, failureCount: 0, responses: [{ success: true }] }; } }),
};
const orig = Module._load;
Module._load = function (r) { if (r === "firebase-admin") return adminStub; return orig.apply(this, arguments); };
process.env.PORT = "4599";
require("./server.js");

let pass = 0, fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log("  \u2713 " + n); } else { fail++; console.log("  \u2717 " + n + (e ? " \u2014 " + e : "")); } };

setTimeout(async () => {
  const B = "http://127.0.0.1:4599";
  const auth = { Authorization: "Bearer T" };
  const push = (click_action) => fetch(B + "/api/send-notification", {
    method: "POST", headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ targetUid: "victim", title: "Nexa Security", body: "Tap to verify", data: { click_action } }),
  }).then(r => r.status);
  const lastAction = () => sent.length ? sent[sent.length - 1].data.click_action : undefined;

  const followPush = (title, body) => fetch(B + "/api/send-notification", {
    method: "POST", headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ targetUid: "victim", title, body, data: { isFollow: true } }),
  }).then(r => r.status);
  const lastTitle = () => sent.length ? sent[sent.length - 1].notification?.title || sent[sent.length - 1].data?.title : undefined;
  const lastBody = () => sent.length ? sent[sent.length - 1].notification?.body || sent[sent.length - 1].data?.body : undefined;

  console.log("\n0) a follow cannot smuggle its own wording");
  ok("a follow push is accepted when the follow exists", (await followPush("x", "y")) === 200);
  ok("the title is authored by the server",
    String(lastTitle()).includes("New follower") || String(lastBody()).includes("started following"),
    String(lastTitle()) + " / " + String(lastBody()));
  ok("attacker copy does not reach the recipient",
    !String(lastBody()).includes("suspended") && !String(lastTitle()).includes("suspended"));

  console.log("\n1) a notification tap cannot leave the app");
  ok("an absolute URL is dropped", (await push("https://evil.example/login")) === 200 && lastAction() === "/dashboard.html", String(lastAction()));
  ok("a protocol-relative URL is dropped", (await push("//evil.example/x")) === 200 && lastAction() === "/dashboard.html", String(lastAction()));
  ok("a javascript: URL is dropped", (await push("javascript:alert(1)")) === 200 && lastAction() === "/dashboard.html", String(lastAction()));
  ok("a backslash trick is dropped", (await push("/\\evil.example")) === 200 && lastAction() === "/dashboard.html", String(lastAction()));
  ok("a data: URL is dropped", (await push("data:text/html,<script>")) === 200 && lastAction() === "/dashboard.html", String(lastAction()));

  console.log("\n2) legitimate deep links still work");
  ok("an in-app path is preserved", (await push("/dashboard.html?video=abc")) === 200 && lastAction() === "/dashboard.html?video=abc", String(lastAction()));
  ok("a chat path is preserved", (await push("/join.html?joinGroup=xyz")) === 200 && lastAction() === "/join.html?joinGroup=xyz", String(lastAction()));

  console.log("\n3) one account cannot spam pushes");
  let codes = [];
  for (let i = 0; i < 70; i++) codes.push(await push("/dashboard.html"));
  const limited = codes.filter(c => c === 429).length;
  ok("a burst is rate limited", limited > 0, `429s: ${limited}`);
  ok("normal sends before the cap still succeed", codes.filter(c => c === 200).length >= 50, `200s: ${codes.filter(c => c === 200).length}`);

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " \u2014 " + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
}, 2500);
