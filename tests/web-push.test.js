import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import webpush from "web-push";
import { deliver, TEST_BODY, validEndpoint, validKeys } from "../src/services/pushService.js";
import { PushDevice, PushIdentity } from "../src/models/PushDevice.js";
import { messageDelivered, requestResolved } from "../src/realtime/emit.js";
import { setIo } from "../src/realtime/rooms.js";

const keyPair = webpush.generateVAPIDKeys();
const device = {
  _id: "fixture", user: "listener", endpoint: "https://fcm.googleapis.com/fcm/send/fixture",
  keys: { p256dh: webpush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString("base64url") },
};

test("only the recipient gets a named message alert, even before the thread loads", async t => {
  const events = [], pushes = [];
  setIo({ to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) });
  t.after(() => setIo(null));
  const devices = t.mock.method(PushDevice, "find", () => ({ lean: async () => [device] }));
  t.mock.method(PushIdentity, "findById", () => ({ lean: async () => keyPair }));
  t.mock.method(webpush, "sendNotification", async (_, data) => pushes.push(JSON.parse(data)));
  await messageDelivered("sender", ["sender", "listener"], {
    id: "one", conversationId: "thread", text: "Private preview",
  }, "Anu");
  requestResolved("listener", "invite", true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.find(e => e.room === "user:listener" && e.event === "message:new").payload.senderName, "Anu");
  assert.deepEqual(devices.mock.calls.map(call => call.arguments[0].user), ["listener", "listener"]);
  assert.deepEqual(pushes.find(p => p.kind === "message"), {
    kind: "message", title: "ZYRAVA", body: "Anu sent you a message.", tag: "chat-thread",
  });
  assert.equal(pushes.find(p => p.kind === "request").body, "Your chat request was accepted.");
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
