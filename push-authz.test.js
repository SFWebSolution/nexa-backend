/* Who may notify whom. Pure decision logic against a fake Firestore, so every
   relationship path is exercised without a live project. */
const { canNotify, pushKind, connKey } = require("./push-authz");

let pass = 0, fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log("  \u2713 " + n); } else { fail++; console.log("  \u2717 " + n + (e ? " \u2014 " + e : "")); } };

function fakeDb({ connections = [], groups = {}, channels = {}, follows = [] } = {}) {
  const followSet = new Set(follows);
  const connMap = new Map(connections.map(c => [c.id, c]));
  const docRef = (path) => ({
    get: async () => {
      const parts = path.split("/");
      if (parts[0] === "connections") {
        const c = connMap.get(parts[1]);
        return { exists: !!c, data: () => c };
      }
      if (parts[0] === "groups" && parts.length === 2) {
        const g = groups[parts[1]];
        return { exists: !!g, data: () => g };
      }
      if (parts[0] === "channels" && parts.length === 2) {
        const ch = channels[parts[1]];
        return { exists: !!ch, data: () => ch };
      }
      if (parts[0] === "follows") {
        return { exists: followSet.has(parts[1]), data: () => ({}) };
      }
      if (parts[0] === "channels" && parts[2] === "subscribers") {
        const ch = channels[parts[1]];
        const subs = (ch && ch.subscriberUids) || [];
        return { exists: subs.includes(parts[3]), data: () => ({}) };
      }
      return { exists: false, data: () => ({}) };
    },
  });
  return {
    collection: (name) => ({
      doc: (id) => docRef(`${name}/${id}`),
    }),
  };
}

const conn = (a, b) => ({ id: connKey(a, b), members: [a, b].sort(), status: "accepted" });

(async () => {
  console.log("\n1) strangers cannot be notified");
  {
    const db = fakeDb();
    for (const kind of [{}, { isConnect: true, connectType: "request" }, { isFollow: true }, { isStory: true }, { isCall: true }]) {
      const r = await canNotify(db, "attacker", "victim", kind);
      ok(`refused for ${JSON.stringify(kind)}`, r.ok === false, r.reason);
    }
  }

  console.log("\n2) a real connection permits the app's own push kinds");
  {
    const db = fakeDb({ connections: [conn("alice", "bob")] });
    ok("connect request", (await canNotify(db, "alice", "bob", { isConnect: true, connectType: "request" })).ok);
    ok("connect accepted", (await canNotify(db, "alice", "bob", { isConnect: true, connectType: "accepted" })).ok);
    // A follow is asymmetric, so it is proven by the follow doc, not by a
    // connection (covered in 2c).
    ok("a follow needs the follow doc, not just a connection",
      (await canNotify(db, "alice", "bob", { isFollow: true })).ok === false);
    ok("story", (await canNotify(db, "alice", "bob", { isStory: true })).ok);
    ok("plain message", (await canNotify(db, "alice", "bob", { chatUid: "alice" })).ok);
    ok("reaction", (await canNotify(db, "alice", "bob", {})).ok);
    ok("pending counts as a connection", (await canNotify(fakeDb({ connections: [{ ...conn("alice", "bob"), status: "pending" }] }), "alice", "bob", {})).ok);
  }

  console.log("\n2c) following needs no connection, only a real follow");
  {
    const db = fakeDb({ follows: ["alice__bob"] });
    ok("a real follow may notify", (await canNotify(db, "alice", "bob", { isFollow: true })).ok);
    ok("following someone else grants nothing",
      (await canNotify(db, "carol", "bob", { isFollow: true })).ok === false);
    ok("a follow cannot be used to reach a third party",
      (await canNotify(db, "alice", "carol", { isFollow: true })).ok === false);
  }

  console.log("\n3) a connection is not transitive");
  {
    const db = fakeDb({ connections: [conn("alice", "bob")] });
    ok("bob cannot notify carol", (await canNotify(db, "bob", "carol", {})).ok === false);
    ok("alice cannot notify carol", (await canNotify(db, "alice", "carol", {})).ok === false);
  }

  console.log("\n4) group pushes need real membership on BOTH sides");
  {
    const groups = { g1: { memberUids: ["alice", "bob", "carol"], ownerUid: "alice", createdBy: "alice" } };
    const db = fakeDb({ groups });
    ok("member -> member", (await canNotify(db, "alice", "bob", { isGroup: true, chatUid: "g1" })).ok);
    ok("mention -> member", (await canNotify(db, "bob", "carol", { isGroup: true, isMention: true, chatUid: "g1" })).ok);
    ok("non-member cannot use the group", (await canNotify(db, "dave", "bob", { isGroup: true, chatUid: "g1" })).ok === false);
    ok("member cannot notify an outsider via the group", (await canNotify(db, "alice", "dave", { isGroup: true, chatUid: "g1" })).ok === false);
    ok("group push without chatUid is refused", (await canNotify(db, "alice", "bob", { isGroup: true })).ok === false);
    ok("unknown group is refused", (await canNotify(db, "alice", "bob", { isGroup: true, chatUid: "nope" })).ok === false);
  }

  console.log("\n5) channel replies are bounded by real participation");
  {
    const channels = { c1: { ownerUid: "admin", admins: ["mod"], subscriberUids: ["fan"] } };
    const db = fakeDb({ channels });
    ok("admin -> subscriber", (await canNotify(db, "admin", "fan", { chatUid: "c1" })).ok);
    ok("mod -> subscriber", (await canNotify(db, "mod", "fan", { chatUid: "c1" })).ok);
    ok("admin -> non-participant refused", (await canNotify(db, "admin", "stranger", { chatUid: "c1" })).ok === false);
    ok("non-admin cannot use the channel", (await canNotify(db, "fan", "stranger", { chatUid: "c1" })).ok === false);
  }

  console.log("\n6) no self-notification, no unknown kinds");
  {
    const db = fakeDb({ connections: [conn("alice", "bob")] });
    ok("cannot notify yourself", (await canNotify(db, "alice", "alice", {})).ok === false);
    ok("missing target is refused", (await canNotify(db, "alice", "", {})).ok === false);
    // An unknown flag is treated as a plain message, so it grants nothing beyond
    // what a connection already allows — and nothing at all to a stranger.
    ok("an unknown flag needs a connection like any message",
      (await canNotify(db, "alice", "bob", { isSomethingNew: true })).ok === true);
    ok("an unknown flag is still refused between strangers",
      (await canNotify(fakeDb(), "alice", "stranger", { isSomethingNew: true })).ok === false);
    ok("pushKind maps the real flags", pushKind({ isGroup: true }) === "group" && pushKind({ isConnect: true }) === "request");
  }

  console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") + " \u2014 " + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
})();
