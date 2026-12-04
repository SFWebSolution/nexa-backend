/* Verifies the group access rules against the REAL Firestore emulator.
   The point is the pairing: outsiders must be denied, and every legitimate
   member path (including the legacy roster-doc fallback) must still work. */
const fs = require("fs");
const path = require("path");
const { initializeTestEnvironment, assertSucceeds, assertFails } =
  require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc, collection, getDocs, query, where } = require("firebase/firestore");

const RULES = fs.readFileSync("/workspace/project/Nexa/firestore.rules", "utf8");

let pass = 0, fail = 0;
const ok = async (name, fn) => {
  try { await fn(); pass++; console.log("  \u2713 " + name); }
  catch (e) { fail++; console.log("  \u2717 " + name + " \u2014 " + String(e && e.message || e).slice(0, 120)); }
};

(async () => {
  const env = await initializeTestEnvironment({
    projectId: "demo-nexa",
    firestore: { rules: RULES, host: "127.0.0.1", port: 8080 },
  });

  const G = "group1";
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "groups", G), {
      name: "Private Team", createdBy: "owner", ownerUid: "owner",
      memberUids: ["owner", "member"], membersCount: 2, createdAt: 1,
    });
    await setDoc(doc(db, "groups", G, "messages", "m1"), {
      text: "confidential plan", senderUid: "owner", createdAt: 2,
    });
    // A member missing from memberUids (legacy join) but present in the roster.
    await setDoc(doc(db, "groups", G, "members", "legacy"), {
      uid: "legacy", displayName: "Legacy", role: "member", joinedAt: 3,
    });
    await setDoc(doc(db, "groups", G, "members", "member"), {
      uid: "member", displayName: "Member", role: "member", joinedAt: 3,
    });
  });

  const as = (uid) => env.authenticatedContext(uid).firestore();
  const anon = () => env.unauthenticatedContext().firestore();

  console.log("\n1) group messages are private to the group");
  await ok("a member can read the messages", () =>
    assertSucceeds(getDoc(doc(as("member"), "groups", G, "messages", "m1"))));
  await ok("the owner can read the messages", () =>
    assertSucceeds(getDoc(doc(as("owner"), "groups", G, "messages", "m1"))));
  await ok("a signed-in STRANGER is denied", () =>
    assertFails(getDoc(doc(as("stranger"), "groups", G, "messages", "m1"))));
  await ok("a stranger cannot list the messages", () =>
    assertFails(getDocs(collection(as("stranger"), "groups", G, "messages"))));
  await ok("a legacy member still reads via the roster doc", () =>
    assertSucceeds(getDoc(doc(as("legacy"), "groups", G, "messages", "m1"))));
  await ok("signed out is denied", () =>
    assertFails(getDoc(doc(anon(), "groups", G, "messages", "m1"))));

  console.log("\n2) the member roster is not public");
  await ok("a member can read the roster", () =>
    assertSucceeds(getDoc(doc(as("member"), "groups", G, "members", "member"))));
  await ok("a stranger cannot read the roster", () =>
    assertFails(getDoc(doc(as("stranger"), "groups", G, "members", "member"))));

  console.log("\n2b) the join flow can still ask 'am I a member?'");
  await ok("a stranger may read their OWN (absent) roster doc", () =>
    assertSucceeds(getDoc(doc(as("stranger"), "groups", G, "members", "stranger"))));
  await ok("a stranger still cannot read someone else's roster doc", () =>
    assertFails(getDoc(doc(as("stranger"), "groups", G, "members", "member"))));

  console.log("\n3) joining still works");
  await ok("a new user may add their own roster doc", () =>
    assertSucceeds(setDoc(doc(as("joiner"), "groups", G, "members", "joiner"),
      { uid: "joiner", displayName: "J", role: "member", joinedAt: 9 })));
  await ok("a new user may append themselves to memberUids", () =>
    assertSucceeds(setDoc(doc(as("joiner"), "groups", G),
      { name: "Private Team", createdBy: "owner", ownerUid: "owner",
        memberUids: ["owner", "member", "joiner"], membersCount: 3, createdAt: 1 })));
  await ok("and can then read the messages", () =>
    assertSucceeds(getDoc(doc(as("joiner"), "groups", G, "messages", "m1"))));
  await ok("a stranger still cannot add someone ELSE", () =>
    assertFails(setDoc(doc(as("stranger"), "groups", G, "members", "victim"),
      { uid: "victim", displayName: "V", role: "member" })));

  console.log("\n4) sending still works for members");
  await ok("a member can post a message", () =>
    assertSucceeds(setDoc(doc(as("member"), "groups", G, "messages", "m2"),
      { text: "hi", senderUid: "member", createdAt: 4 })));
  await ok("a stranger cannot post", () =>
    assertFails(setDoc(doc(as("stranger"), "groups", G, "messages", "m3"),
      { text: "spam", senderUid: "stranger", createdAt: 5 })));
  await ok("a member cannot post AS someone else", () =>
    assertFails(setDoc(doc(as("member"), "groups", G, "messages", "m4"),
      { text: "spoof", senderUid: "owner", createdAt: 6 })));

  console.log("\n5) 1:1 chats stay private (unchanged)");
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "chats", "c1"), { from: "alice", to: "bob", text: "secret" });
  });
  await ok("the sender reads it", () => assertSucceeds(getDoc(doc(as("alice"), "chats", "c1"))));
  await ok("the recipient reads it", () => assertSucceeds(getDoc(doc(as("bob"), "chats", "c1"))));
  await ok("a third party cannot", () => assertFails(getDoc(doc(as("carol"), "chats", "c1"))));

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " \u2014 " + pass + " passed, " + fail + " failed");
  await env.cleanup();
  process.exit(fail === 0 ? 0 : 1);
})();
