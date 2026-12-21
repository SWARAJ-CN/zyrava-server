import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "test",
  MONGO_URI: "mongodb://127.0.0.1/home-feed-test",
  JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
});
const { app } = await import("../src/app.js");
const { signAccessToken } = await import("../src/utils/tokens.js");
const { adminSession } = await import("./helpers/adminSession.js");
const { FeedAd, SharePrompt, FeedbackPrompt, ListenerFeedback } = await import("../src/models/HomeEngagement.js");
const { RegionalMix } = await import("../src/models/Visit.js");
const { User } = await import("../src/models/User.js");
const { Session } = await import("../src/models/Session.js");

async function start(t) {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port + "/api";
}

test("only signed-in listeners with no review in any round receive the prompt", async t => {
  const base = await start(t);
  const first = "000000000000000000000001", second = "000000000000000000000002";
  const old = { _id: randomUUID() + ":" + first, user: first, rating: 3 };
  const reviews = new Map([[first, old]]);
  const prompt = { round: randomUUID(), enabled: true };
  const share = { round: randomUUID(), enabled: true };
  t.mock.method(User, "findById", () => ({ select() { return this; }, lean: async () => ({ authVersion: 0 }) }));
  t.mock.method(Session, "exists", async () => true);
  t.mock.method(FeedAd, "findOne", () => ({ sort() { return this; }, lean: async () => null }));
  t.mock.method(SharePrompt, "findById", () => ({ lean: async () => share }));
  t.mock.method(FeedbackPrompt, "findById", () => ({ lean: async () => prompt }));
  t.mock.method(FeedbackPrompt, "exists", async filter => prompt.enabled && filter.round === prompt.round);
  t.mock.method(ListenerFeedback.collection, "findOne", async filter => reviews.get(String(filter.user)));
  t.mock.method(ListenerFeedback.collection, "updateOne", async (filter, update, options) => {
    const user = String(filter.user);
    assert.ok(options.upsert);
    assert.deepEqual(Object.keys(update), ["$setOnInsert"]);
    if (!reviews.has(user)) reviews.set(user, { user, ...update.$setOnInsert });
    return { acknowledged: true };
  });
  const csrf = await fetch(base + "/auth/csrf");
  const { csrfToken } = await csrf.json();
  const headers = user => ({
    "Content-Type": "application/json", Cookie: csrf.headers.get("set-cookie").split(";")[0],
    "X-CSRF-Token": csrfToken, Authorization: "Bearer " + signAccessToken({ _id: user }, first),
  });
  const feed = async user => (await fetch(base + "/home-feed", { headers: user ? headers(user) : {} })).json();
  const submit = (user, rating, round = prompt.round) => fetch(base + "/home-feed/feedback", {
    headers: headers(user), method: "POST", body: JSON.stringify({ round, rating }),
  });
  assert.equal((await feed()).round, null);
  assert.equal((await feed(first)).round, null);
  assert.equal((await feed(first)).share.round, share.round);
  assert.equal((await feed(second)).round, prompt.round);
  assert.equal((await submit(first, 5)).status, 204);
  assert.equal(reviews.get(first), old);
  const previous = prompt.round;
  prompt.enabled = false;
  assert.equal((await feed(second)).round, null);
  prompt.enabled = true;
  prompt.round = randomUUID();
  assert.equal((await feed(second)).round, prompt.round);
  assert.equal((await submit(second, 1, previous)).status, 409);
  assert.equal((await submit(second, 5)).status, 204);
  prompt.round = randomUUID();
  assert.equal((await feed(second)).round, null);
  assert.equal((await submit(second, 2)).status, 204);
  assert.equal(reviews.get(second)._id, second);
  assert.equal(reviews.get(second).rating, 5);
  assert.equal(reviews.size, 2);
});

test("the regional map counts only supported catalogue codes and is admin-only", async t => {
  const base = await start(t);
  const token = await adminSession(t);
  const write = t.mock.method(RegionalMix.collection, "updateOne", async () => ({ acknowledged: true }));
  const post = body => fetch(base + "/visits/regional-mix", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  for (const body of [{ code: "ZZ" }, { code: "worldwide" }, { code: "IN", lat: 10 }, { code: "IN-KL", user: "id" }]) {
    assert.equal((await post(body)).status, 422);
  }
  assert.equal((await post({ code: "IN-KL" })).status, 204);
  assert.equal(write.mock.callCount(), 1);
  const [filter, update] = write.mock.calls[0].arguments;
  const day = update.$setOnInsert.day;
  assert.equal(day.getUTCHours(), 0);
  assert.deepEqual(filter, { _id: day.toISOString().slice(0, 10) + ":IN-KL" });
  assert.deepEqual(update, { $setOnInsert: { code: "IN-KL", day }, $inc: { count: 1 } });
  assert.equal((await fetch(base + "/admin/audience")).status, 401);
  const db = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = db; delete mongoose.connection.readyState; });
  Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
  mongoose.connection.db = { collection: () => ({ countDocuments: async () => 0, aggregate: () => ({ toArray: async () => [] }) }) };
  t.mock.method(RegionalMix, "aggregate", async () => [{ _id: "IN-KL", count: 7 }, { _id: "FR", count: 3 }]);
  const res = await fetch(base + "/admin/audience", { headers: { Authorization: "Bearer " + token } });
  assert.equal(res.status, 200);
  const { regionalMixes } = await res.json();
  assert.deepEqual(regionalMixes.map(row => [row.name, row.count]), [["Kerala, India", 7], ["France", 3]]);
  assert.ok(regionalMixes.every(row => row.bounds.length === 4 && row.bounds.every(Number.isFinite)));
});
