import { createHash, ECDH } from "node:crypto";
import mongoose from "mongoose";
import webpush from "web-push";
import { PushDevice, PushIdentity, PushBroadcast } from "../models/PushDevice.js";
import { User } from "../models/User.js";
import { emitToUser } from "../realtime/rooms.js";
import { AppError } from "../utils/http.js";

const minute = 60_000;
const hour = 60 * minute;
const trusted = mongoose.trusted;
export const TEST_BODY = "this is the test notification from zyrava team";
const idleMessages = [
  "The queue is ready when you are — pick up where you left off.",
  "Your taste has moved on since this morning. Come hear what's next.",
  "Still there? Your last played track is waiting on deck.",
  "A new radio run is built from what you've been playing. Open ZYRAVA.",
];
const idFor = endpoint => createHash("sha256").update(endpoint).digest("hex");
let identityPromise;
async function readIdentity() {
  const existing = await PushIdentity.findById("vapid").lean();
  if (existing) return existing;
  // Mongo's unique _id preserves the same signing identity across restarts and replicas.
  return PushIdentity.findByIdAndUpdate("vapid", { $setOnInsert: webpush.generateVAPIDKeys() }, { upsert: true, returnDocument: "after" }).lean();
}
export function identity() {
  identityPromise ??= readIdentity().catch(error => { identityPromise = undefined; throw error; });
  return identityPromise;
}

export function validEndpoint(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash || u.pathname === "/") return false;
    return ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"].includes(u.hostname)
      || u.hostname.endsWith(".push.apple.com") || u.hostname.endsWith(".notify.windows.com")
      || u.hostname.endsWith(".push.services.mozilla.com");
  } catch { return false; }
}

export function validKeys(keys) {
  if (!/^[\w-]{22}$/.test(keys?.auth ?? "") || !/^[\w-]{87}$/.test(keys?.p256dh ?? "")) return false;
  try { return ECDH.convertKey(Buffer.from(keys.p256dh, "base64url"), "prime256v1").length === 65; }
  catch { return false; }
}

export async function registerDevice(user, { endpoint, keys }, sessionId = null) {
  if (!validEndpoint(endpoint) || !validKeys(keys)) throw new AppError(400, "Invalid push subscription.");
  const now = Date.now();
  const device = { _id: idFor(endpoint), "keys.auth": keys.auth, "keys.p256dh": keys.p256dh };
  if (user) device.$or = [{ user }, { user: null }];
  else device.user = null;
  try {
    await PushDevice.updateOne(device, { $set: {
      user, sessionId, endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth },
      lastActive: new Date(now), nextIdle: new Date(now + hour), idleCount: 0,
    } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    throw new AppError(409, "This subscription is already bound to another device or account.");
  }
}
export async function removeDevice(user, endpoint, keys) {
  const filter = { _id: idFor(endpoint), user };
  if (!user) filter["keys.auth"] = keys.auth;
  await PushDevice.deleteOne(filter);
}

// A push service's success means accepted for delivery, not displayed on a phone.
export async function deliver(device, payload, send = webpush.sendNotification.bind(webpush), vapid = identity) {
  const { publicKey, privateKey } = await vapid();
  try {
    await send({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(payload), {
      vapidDetails: { subject: process.env.VAPID_SUBJECT || "https://zyrava.vercel.app", publicKey, privateKey },
      TTL: payload.kind === "idle" || payload.kind === "online" ? 300 : 86400,
      timeout: 10000,
    });
    return "accepted";
  } catch (error) {
    if (error.statusCode === 404 || error.statusCode === 410) {
      await PushDevice.deleteOne({ _id: device._id, user: device.user, "keys.auth": device.keys.auth });
      return "expired";
    }
    return "failed";
  }
}

async function sendBatch(devices, payload) {
  return Promise.all(devices.map(device => deliver(device, payload)));
}

export async function notifyUser(user, payload) {
  const devices = await PushDevice.find({ user }).lean();
  await sendBatch(devices, { title: "ZYRAVA", ...payload });
}

const recentArrivals = new Map();
const ONLINE_NOTICE_EMAIL = "swarajcn774@gmail.com";
export async function notifyOnline(userIds) {
  const now = Date.now();
  for (const [id, at] of recentArrivals) if (now - at >= 15 * minute) recentArrivals.delete(id);
  const arrivals = userIds.filter(id => !recentArrivals.has(String(id)));
  if (!arrivals.length) return;
  for (const id of arrivals) recentArrivals.set(String(id), now);
  // Resolve the current owner once per batch. Both delivery paths use this
  // same account, even if its email has changed since a tab connected.
  const recipient = await User.exists({ email: ONLINE_NOTICE_EMAIL, personalAccount: trusted({ $ne: true }) });
  if (!recipient) return;
  const recipientId = String(recipient._id);
  if (userIds.some(id => String(id) === recipientId)) return;
  emitToUser(recipientId, "presence:notice", { recipientId, userId: String(arrivals[0]) });
  const query = { user: recipient._id, $or: [
    { lastPresence: null }, { lastPresence: trusted({ $lt: new Date(now - 2 * minute) }) },
  ], lastActive: trusted({ $lt: new Date(now - minute) }) };
  const payload = { kind: "online", title: "Someone’s online 👀", body: "Your next “hey” is waiting. Someone’s around for a little chit-chat 😄", tag: "zyrava-community-online" };
  for await (const device of PushDevice.find(query).lean().cursor()) {
    const claim = await PushDevice.updateOne({ ...query, _id: device._id }, { $set: { lastPresence: new Date(now) } });
    if (claim.modifiedCount) await deliver(device, payload);
  }
}

async function idleReminders() {
  const now = Date.now();
  for await (const device of PushDevice.find({ nextIdle: trusted({ $lte: new Date(now) }) }).lean().cursor()) {
    const gap = now - device.lastActive.getTime() < 2 * hour ? 20 * minute : hour;
    const claim = await PushDevice.updateOne({ _id: device._id, user: device.user, nextIdle: device.nextIdle }, {
      $set: { nextIdle: new Date(now + gap) }, $inc: { idleCount: 1 },
    });
    if (claim.modifiedCount) await deliver(device, { kind: "idle", title: "ZYRAVA", body: idleMessages[device.idleCount % idleMessages.length], tag: "zyrava-idle" });
  }
}

const broadcastId = "admin-test";
export async function startTestBroadcast() {
  const now = new Date();
  try {
    await PushBroadcast.findOneAndUpdate({ _id: broadcastId, running: trusted({ $ne: true }) }, { $set: {
      running: true, started: now, lease: new Date(0), cursor: "", accepted: 0, expired: 0, failed: 0,
    } }, { upsert: true });
  } catch (error) { if (error.code !== 11000) throw error; } // Another admin already started the same broadcast.
  void runBroadcast().catch(() => console.warn("[push] Broadcast will resume on the next tick."));
  return getTestBroadcast();
}
export async function getTestBroadcast() {
  return PushBroadcast.findById(broadcastId).select("started running accepted expired failed -_id").lean();
}
async function runBroadcast() {
  for (;;) {
    const lease = new Date(Date.now() + 60000);
    const job = await PushBroadcast.findOneAndUpdate({ _id: broadcastId, running: true, lease: trusted({ $lte: new Date() }) }, { $set: { lease } }, { returnDocument: "after" }).lean();
    if (!job) return;
    const devices = await PushDevice.find({ user: trusted({ $ne: null }), _id: trusted({ $gt: job.cursor }), createdAt: trusted({ $lte: job.started }) }).sort({ _id: 1 }).limit(16).lean();
    const results = await sendBatch(devices, { kind: "admin", title: "ZYRAVA", body: TEST_BODY, tag: "test-" + job.started.getTime() });
    const counts = { accepted: 0, expired: 0, failed: 0 };
    for (const result of results) counts[result]++;
    await PushBroadcast.updateOne({ _id: broadcastId, lease, started: job.started }, { $inc: counts, $set: {
      lease: new Date(0), cursor: devices.at(-1)?._id ?? job.cursor, running: devices.length === 16,
    } });
    if (devices.length < 16) return;
  }
}
export function startPushWorker() {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await Promise.all([runBroadcast(), idleReminders()]); }
    catch { console.warn("[push] Notification worker will retry."); }
    finally { busy = false; }
  };
  void tick();
  const timer = setInterval(tick, 30000);
  timer.unref();
  return () => clearInterval(timer);
}
