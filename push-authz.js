/* Who may be notified about what.
 *
 * The push API used to forward any title/body to any uid, so one account could
 * impersonate the app ("Your Nexa account is suspended") to a stranger. A push
 * must now correspond to something the sender could legitimately do in the app:
 *
 *   - a connection with that person (pending or accepted), i.e. they can
 *     message / request, and the app's own push kinds are all relationship
 *     events
 *   - a group the sender is actually in (for group / mention pushes)
 *   - a channel the sender administers, to someone who interacted with it
 *     (a commenter being replied to) — or that person is a subscriber
 *
 * Free-form pushes to arbitrary strangers are refused. This is decided here,
 * from Firestore, never from the request body: the client's recipient list is
 * only ever a filter, not a grant.
 */

const CONNECTION_EVENT_KINDS = new Set([
  "", "request", "accepted", "follow", "story", "reaction", "message",
]);

function connKey(a, b) {
  return [String(a), String(b)].sort().join("_");
}

async function hasConnection(db, a, b) {
  if (!a || !b || a === b) return false;
  try {
    const snap = await db.collection("connections").doc(connKey(a, b)).get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    const members = Array.isArray(d.members) ? d.members.map(String) : [];
    return members.includes(String(a)) && members.includes(String(b));
  } catch (e) {
    return false;
  }
}

/* The push kinds the client actually sends. An unknown kind is refused rather
   than allowed, so a future feature has to opt in here. */
function pushKind(data) {
  const d = data || {};
  if (String(d.isCall) === "true") return "call";
  if (String(d.isMention) === "true" || String(d.mentionAll) === "true") return "mention";
  if (String(d.isGroup) === "true") return "group";
  if (String(d.isStory) === "true") return "story";
  if (String(d.isConnect) === "true") return String(d.connectType || "request");
  if (String(d.isFollow) === "true") return "follow";
  return "";
}

/* A follow is asymmetric and needs no connection, so it cannot use the
   connection gate. The follow doc is the proof: the sender really did follow
   this person. The notification text is built by the server for this kind, so
   the proof cannot be borrowed to deliver attacker-written copy. */
async function hasFollow(db, sender, target) {
  if (!sender || !target || sender === target) return false;
  try {
    const snap = await db.collection("follows").doc(`${sender}__${target}`).get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    return (!d.follower || String(d.follower) === String(sender))
      && (!d.following || String(d.following) === String(target));
  } catch (e) {
    return false;
  }
}

async function groupMembership(db, groupId, uid) {
  try {
    const snap = await db.collection("groups").doc(String(groupId)).get();
    if (!snap.exists) return null;
    const d = snap.data() || {};
    const members = Array.isArray(d.memberUids) ? d.memberUids.map(String) : [];
    const isMember = members.includes(String(uid))
      || String(d.ownerUid) === String(uid)
      || String(d.createdBy) === String(uid);
    return isMember ? { members } : null;
  } catch (e) {
    return null;
  }
}

async function isChannelAdminOf(db, channelId, uid) {
  try {
    const snap = await db.collection("channels").doc(String(channelId)).get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    return String(d.ownerUid) === String(uid)
      || (Array.isArray(d.admins) && d.admins.map(String).includes(String(uid)));
  } catch (e) {
    return false;
  }
}

/* For a channel reply: the recipient must have taken part in that channel
   (commenter, or a follower). Stops an admin using a channel they own as a
   licence to push to anyone. */
async function channelParticipant(db, channelId, uid) {
  try {
    const sub = await db.collection("channels").doc(String(channelId))
      .collection("subscribers").doc(String(uid)).get();
    if (sub.exists) return true;
  } catch (e) { /* fall through */ }
  try {
    const snap = await db.collection("channels").doc(String(channelId)).get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    const subs = Array.isArray(d.subscriberUids) ? d.subscriberUids.map(String) : [];
    return subs.includes(String(uid));
  } catch (e) {
    return false;
  }
}

/* The single decision. Returns { ok, reason }. */
async function canNotify(db, senderUid, targetUid, data) {
  const sender = String(senderUid || "");
  const target = String(targetUid || "");
  if (!sender || !target) return { ok: false, reason: "missing uid" };
  if (sender === target) return { ok: false, reason: "self" };

  const kind = pushKind(data);
  const chatUid = data && data.chatUid ? String(data.chatUid) : "";

  if (kind === "group" || kind === "mention") {
    if (!chatUid) return { ok: false, reason: "group push without chatUid" };
    const mine = await groupMembership(db, chatUid, sender);
    if (!mine) return { ok: false, reason: "sender is not in that group" };
    // The recipient must be in the group too — being a member does not license
    // notifying arbitrary outsiders.
    return mine.members.includes(target)
      ? { ok: true, reason: "" }
      : { ok: false, reason: "recipient is not in that group" };
  }

  if (kind === "follow") {
    return (await hasFollow(db, sender, target))
      ? { ok: true, reason: "" }
      : { ok: false, reason: "no follow relationship" };
  }

  if (kind === "story" || kind === "call") {
    return (await hasConnection(db, sender, target))
      ? { ok: true, reason: "" }
      : { ok: false, reason: "no connection" };
  }

  if (!CONNECTION_EVENT_KINDS.has(kind)) {
    return { ok: false, reason: "unrecognised notification kind" };
  }

  // Messages, reactions and connection events all travel between connected
  // people, so this single read covers the common case.
  if (await hasConnection(db, sender, target)) return { ok: true, reason: "" };

  // A channel reply is the one push that crosses a non-connection: an admin
  // answering a commenter. It carries chatUid = channelId, so require both
  // that the sender administers that channel and that the recipient actually
  // took part in it — otherwise a channel would be a licence to push to anyone.
  if (chatUid && !data.isGroup && await isChannelAdminOf(db, chatUid, sender)) {
    if (await channelParticipant(db, chatUid, target)) return { ok: true, reason: "" };
    return { ok: false, reason: "recipient has no part in that channel" };
  }

  return { ok: false, reason: "no connection with recipient" };
}

module.exports = {
  canNotify, pushKind, connKey, hasConnection, hasFollow,
  groupMembership, isChannelAdminOf, channelParticipant,
};
