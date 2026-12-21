import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import webpush from "web-push";
import { deliver, notifyOnline, TEST_BODY, validEndpoint, validKeys } from "../src/services/pushService.js";
import { PushDevice, PushIdentity } from "../src/models/PushDevice.js";
import { User } from "../src/models/User.js";
import { messageDelivered, requestReceived, requestResolved } from "../src/realtime/emit.js";
import { setIo } from "../src/realtime/rooms.js";

const keyPair = webpush.generateVAPIDKeys();
const device = {
  _id: "fixture", user: "listener", endpoint: "https://fcm.googleapis.com/fcm/send/fixture",
  keys: { p256dh: webpush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString("base64url") },
};

function captureNotices(t) {
  const events = [], pushes = [];
  setIo({ to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) });
  t.after(() => setIo(null));
  t.mock.method(PushIdentity, "findById", () => ({ lean: async () => keyPair }));
  t.mock.method(webpush, "sendNotification", async (_, data) => pushes.push(JSON.parse(data)));
  return { events, pushes };
}

test("only the designated account receives online notices on its socket and inactive devices", async t => {
  const { events, pushes } = captureNotices(t);
  const owner = { _id: "owner" };
  const lookup = t.mock.method(User, "exists", async filter =>
    filter.email === "swarajcn774@gmail.com" && filter.personalAccount.$ne === true ? owner : null);
  const devices = t.mock.method(PushDevice, "find", () => ({
    lean: () => ({ cursor: () => [{ ...device, user: owner._id }] }),
  }));
  const claim = t.mock.method(PushDevice, "updateOne", async () => ({ modifiedCount: 1 }));
  await notifyOnline(["visitor"]);
  await notifyOnline(["visitor"]);
  await notifyOnline([owner._id]);
  lookup.mock.mockImplementation(async () => null);
  await notifyOnline(["no-recipient"]);
  assert.deepEqual(events, [{
    room: "user:owner", event: "presence:notice", payload: { recipientId: owner._id, userId: "visitor" },
  }]);
  assert.deepEqual(pushes.map(item => item.kind), ["online"]);
  assert.equal(devices.mock.callCount(), 1);
  const query = devices.mock.calls[0].arguments[0];
  assert.equal(query.user, owner._id);
  assert.ok(query.lastActive.$lt instanceof Date);
  assert.equal(claim.mock.calls[0].arguments[0].user, owner._id);
});

test("only the recipient gets a named message preview or a new request, never a retry or resolution", async t => {
  const { events, pushes } = captureNotices(t);
  const devices = t.mock.method(PushDevice, "find", () => ({ lean: async () => [device] }));
  t.mock.method(User, "findOne", () => ({ select: () => ({ lean: async () => ({ _id: "sender", name: "Anu" }) }) }));
  await messageDelivered("sender", ["sender", "listener"], {
    id: "one", conversationId: "thread", text: "Listen to this!",
  }, "Anu");
  await requestReceived("listener", { _id: "invite" }, "sender", true);
  await requestReceived("listener", { _id: "invite" }, "sender", false);
  requestResolved("sender", "invite", true);
  requestResolved("sender", "other", false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.find(e => e.room === "user:listener" && e.event === "message:new").payload.senderName, "Anu");
  assert.deepEqual(devices.mock.calls.map(call => call.arguments[0].user), ["listener", "listener"]);
  assert.equal(events.filter(e => e.event === "request:received").length, 1);
  assert.deepEqual(events.filter(e => e.event === "request:resolved").map(e => e.payload.status), ["accepted", "declined"]);
  assert.deepEqual(pushes, [
    { kind: "message", title: "Anu", body: "Listen to this!", tag: "chat-thread" },
    { kind: "request", title: "Anu", body: "New chat request", tag: "request-invite" },
  ]);
});

test("message push previews are bounded and omit private media details", async t => {
  const { pushes } = captureNotices(t);
  t.mock.method(PushDevice, "find", () => ({ lean: async () => [device] }));
  for (const message of [
    { text: "🎵".repeat(200) },
    { text: "Curious kitten sticker\nhttps://ttstickers.pro/en/stickers/F0ABBEE2CA301897" },
    { text: "", attachment: { kind: "image", url: "sensitive" } },
    { text: "Private caption", attachment: { kind: "video" }, viewOnce: true },
  ]) await messageDelivered("sender", ["listener"], { conversationId: "thread", ...message }, "Anu");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pushes.map(p => p.body), ["🎵".repeat(120), "Sticker", "Sent a photo", "View-once message"]);
});

test("only browser push providers and valid subscription keys may be registered", () => {
  assert(validEndpoint(device.endpoint));
  assert(validKeys(device.keys));
  assert(!validKeys({ ...device.keys, p256dh: "a".repeat(87) }));
  for (const host of ["127.0.0.1", "example.com", "fcm.googleapis.com.example.com", "web.push.apple.com:8080"]) {
    assert.equal(validEndpoint("https://" + host + "/push"), false);
  }
});

test("admin test payload can be encrypted and signed for its recipient", async () => {
  const status = await deliver(device, { kind: "admin", body: TEST_BODY }, async (sub, content, options) => {
    assert.equal(JSON.parse(content).body, "this is the test notification from zyrava team");
    const request = webpush.generateRequestDetails(sub, content, options);
    assert.equal(request.headers["Content-Encoding"], "aes128gcm");
    assert(!request.body.includes(TEST_BODY));
  }, async () => keyPair);
  assert.equal(status, "accepted");
});

test("expired endpoints are removed, transient delivery errors preserve the device", async t => {
  const deleted = t.mock.method(PushDevice, "deleteOne", async () => ({}));
  for (const [statusCode, expected] of [[503, "failed"], [410, "expired"], [404, "expired"]]) {
    assert.equal(await deliver(device, {}, async () => { throw Object.assign(new Error(), { statusCode }); }, async () => keyPair), expected);
  }
  assert.equal(deleted.mock.callCount(), 2);
  assert.equal(deleted.mock.calls[0].arguments[0].user, device.user);
});
