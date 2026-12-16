import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import express from "express";

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "test", MONGO_URI: "mongodb://127.0.0.1/test-not-connected",
  JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
});
const { globalLimiter } = await import("../src/middleware/rateLimit.js");
const { signAccessToken } = await import("../src/utils/tokens.js");
const { addSocket, removeSocket } = await import("../src/realtime/presence.js");
const { presenceSnapshot, presenceChanged } = await import("../src/realtime/emit.js");
const { setIo } = await import("../src/realtime/rooms.js");
const { User } = await import("../src/models/User.js");
const { PushDevice } = await import("../src/models/PushDevice.js");
const { Conversation } = await import("../src/models/Conversation.js");
const { ChatRequest } = await import("../src/models/ChatRequest.js");
const { summary } = await import("../src/services/communityService.js");
const id = n => n.toString(16).padStart(24, "0");
const query = rows => ({ select() { return this; }, lean: async () => rows });

test("chat budgets follow the signed-in listener across tabs on a shared network", async t => {
  const app = express();
  app.use(globalLimiter);
  app.use((_req, res) => res.sendStatus(204));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const request = (token, path = "community/inbox") => fetch(
    "http://127.0.0.1:" + server.address().port + "/api/" + path,
    { headers: token ? { Authorization: "Bearer " + token } : {} },
  );
  const token = signAccessToken({ _id: id(1) }, id(10));
  for (let i = 0; i < 240; i++) assert.equal((await request(token)).status, 204);
  const secondTab = signAccessToken({ _id: id(1) }, id(11));
  assert.equal((await request(secondTab, "media/complete")).status, 429);
  assert.equal((await request(signAccessToken({ _id: id(2) }, id(20)))).status, 204);
  // Anonymous traffic and invalid credentials use the ordinary IP bucket.
  const anonymous = await request();
  const invalid = await request("invalid");
  assert.match(anonymous.headers.get("ratelimit"), /remaining=239\b/);
  assert.match(invalid.headers.get("ratelimit"), /remaining=238\b/);
});

test("1,100 simultaneous joins use one visibility read and one broadcast, with hidden listeners omitted", async t => {
  const ids = Array.from({ length: 1100 }, (_, i) => id(i + 1));
  const hidden = ids[0];
  const lookups = [];
  const bus = new EventEmitter();
  setIo(bus);
  t.after(() => {
    setIo(null);
    for (const key of ids) removeSocket(key, key);
  });
  t.mock.method(User, "find", filter => {
    if (!filter._id) return query([]);
    lookups.push(filter);
    return query(filter._id.$in.filter(key => key !== hidden).map(_id => ({ _id })));
  });
  const pushes = t.mock.method(PushDevice, "find", () => ({ lean: () => ({ cursor: () => [] }) }));
  const updates = t.mock.fn();
  bus.on("presence:update", updates);
  const at = new Date();
  const nextSnapshot = () => once(bus, "presence:init", { signal: AbortSignal.timeout(3000) });
  const arrival = nextSnapshot();
  const tab = { connected: true, emit: t.mock.fn() };
  for (const key of ids) {
    addSocket(key, key);
    presenceSnapshot(tab);
    presenceChanged(key, at);
  }
  const [initial] = await arrival;
  assert.deepEqual(initial.online, ids.slice(1));
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].hideFromChat.$ne, true);
  assert.equal(lookups[0].hidePublicProfile.$ne, true);
  assert.equal(tab.emit.mock.callCount(), 0);
  const gone = nextSnapshot();
  for (const key of ids) {
    removeSocket(key, key);
    presenceChanged(key, at);
  }
  const [offline] = await gone;
  assert.deepEqual(offline.online, []);
  assert.equal(offline.left[hidden], undefined);
  assert.equal(offline.left[ids[1]], at.toISOString());
  assert.equal(updates.mock.callCount(), 0);
  assert.equal(pushes.mock.callCount(), 1);
  const normal = once(bus, "presence:update", { signal: AbortSignal.timeout(3000) });
  presenceChanged(ids[1], at);
  assert.deepEqual((await normal)[0], { userId: ids[1], online: false, lastSeenAt: at.toISOString() });
});

test("simultaneous inboxes share public counts only, then refresh visibility on the next read", async t => {
  const user = id(11);
  addSocket(user, user);
  t.after(() => removeSocket(user, user));
  let visible = true;
  const reads = t.mock.method(User, "find", filter => query(filter._id && visible ? [{ _id: user }] : []));
  t.mock.method(Conversation, "find", () => query([]));
  t.mock.method(ChatRequest, "countDocuments", async filter => filter.to === user ? 5 : 0);
  const [mine, other] = await Promise.all([summary(user), summary(id(12))]);
  assert.deepEqual(mine, { online: 1, unread: 0, requests: 5 });
  assert.deepEqual(other, { online: 1, unread: 0, requests: 0 });
  assert.equal(reads.mock.callCount(), 2);
  visible = false;
  assert.equal((await summary(user)).online, 0);
});
