import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import webpush from "web-push";
import { deliver, TEST_BODY, validEndpoint, validKeys } from "../src/services/pushService.js";
import { PushDevice } from "../src/models/PushDevice.js";

const keyPair = webpush.generateVAPIDKeys();
const device = {
  _id: "fixture", user: "listener", endpoint: "https://fcm.googleapis.com/fcm/send/fixture",
  keys: { p256dh: webpush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString("base64url") },
};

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
