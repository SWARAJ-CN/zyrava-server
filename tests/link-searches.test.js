import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";

// Use isolated, short-lived signing keys and mock only the database calls.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/dev/null",
  NODE_ENV: "test",
  MONGO_URI: "mongodb://127.0.0.1/link-search-test",
  JWT_ACCESS_SECRET: randomBytes(32).toString("hex"),
  JWT_REFRESH_SECRET: randomBytes(32).toString("hex"),
  ADMIN_JWT_SECRET: randomBytes(32).toString("hex"),
  ADMIN_EMAIL: "admin@example.test",
  ADMIN_PASSWORD: randomBytes(24).toString("hex"),
});
const { app } = await import("../src/app.js");
const { LinkSearch } = await import("../src/models/LinkSearch.js");
const { User } = await import("../src/models/User.js");
const { Session } = await import("../src/models/Session.js");
const { AdminSession } = await import("../src/models/AdminSession.js");
const { signAccessToken } = await import("../src/utils/tokens.js");
const { recordLinkSearchSchema } = await import("../src/validators/linkSearch.js");
const { clearAll } = await import("../src/services/historyService.js");
const { HistoryEvent } = await import("../src/models/historyEvent.js");
const { KnownSong } = await import("../src/models/knownSong.js");

const actor = "000000000000000000000001";
const session = "000000000000000000000002";
const record = {
  source: "youtube", url: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
  outcome: "identified", query: "Sample by Artist",
};

test("only normalized public track, video, reel and supported short links enter the history", () => {
  const valid = body => recordLinkSearchSchema.safeParse({ body, params: {}, query: {} }).success;
  for (const [source, url] of [
    ["youtube", record.url],
    ["instagram", "https://www.instagram.com/reel/Clip_123/"],
    ["instagram", "https://www.instagram.com/p/Code123/"],
    ["instagram", "https://www.instagram.com/reels/audio/123456/"],
    ["instagram", "https://www.instagram.com/share/reel/Code123/"],
    ["spotify", "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"],
    ["spotify", "https://spotify.link/Short123"],
  ]) {
    assert.ok(valid({ ...record, source, url }));
    assert.ok(valid({ source, url, outcome: "no_match" }));
    assert.ok(valid({ source, url, outcome: "unavailable" }));
  }
  for (const fields of [
    { source: "spotify" }, { url: record.url + "&si=tracking" }, { url: record.url + "#fragment" },
    { url: "https://example.org/song" }, { url: "not a link" }, { url: "javascript:alert(1)" },
    { source: "spotify", url: "https://open.spotify.com/playlist/123" },
    { user: actor }, { createdAt: new Date() }, { query: " " }, { query: "a".repeat(201) },
    { outcome: "no_match" }, { outcome: "other" },
  ]) assert.equal(valid({ ...record, ...fields }), false);
});

test("the API attributes completed searches to the session, with separate guest and admin access", async t => {
  const writes = [];
  t.mock.method(User, "findById", () => ({ select() { return this; }, lean: async () => ({ authVersion: 0 }) }));
  t.mock.method(Session, "exists", async () => true);
  t.mock.method(LinkSearch, "create", async row => writes.push(row));
  let adminSession;
  t.mock.method(AdminSession, "create", async row => { adminSession = row; });
  t.mock.method(AdminSession, "findById", () => ({ lean: async () => adminSession }));
  const aggregate = t.mock.method(LinkSearch, "aggregate", async () => [{
    items: [
      { ...record, _id: "matched", user: actor, listener: [{ _id: actor, name: "Listener", email: "music@example.test", passwordHash: "private" }] },
      { ...record, _id: "guest", user: null, listener: [] },
    ],
    counts: [{ total: 22, guests: 4, identified: 20 }],
  }]);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  const csrf = await fetch(base + "/auth/csrf");
  const { csrfToken } = await csrf.json();
  const headers = { "Content-Type": "application/json", Cookie: csrf.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": csrfToken };
  const listener = { ...headers, Authorization: "Bearer " + signAccessToken({ _id: actor }, session) };
  const post = (body, headers) => fetch(base + "/home-feed/link-searches", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await post(record, {})).status, 403);
  assert.equal((await post({ ...record, user: actor }, headers)).status, 422);
  assert.equal((await post(record, { ...headers, Authorization: "Bearer invalid" })).status, 401);
  assert.equal((await post(record, headers)).status, 204);
  assert.equal((await post(record, listener)).status, 204);
  assert.deepEqual(writes, [{ ...record, user: null }, { ...record, user: actor }]);

  const path = base + "/admin/link-searches";
  assert.equal((await fetch(path)).status, 401);
  assert.equal((await fetch(path, { headers: listener })).status, 401);
  assert.equal(aggregate.mock.callCount(), 0);
  const login = await fetch(base + "/admin/auth/login", {
    method: "POST", headers,
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  const admin = { Authorization: "Bearer " + (await login.json()).token };
  for (const invalid of ["?page=-1", "?limit=1000", "?source=other", "?outcome=maybe", "?extra=x"]) {
    assert.equal((await fetch(path + invalid, { headers: admin })).status, 422);
  }
  const response = await fetch(path + "?source=youtube&outcome=identified&q=A.*&page=2&limit=20", { headers: admin });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const data = await response.json();
  assert.equal(data.items[0].user.id, actor);
  assert.equal(data.items[0].url, record.url);
  assert.equal(data.items[1].guest, true);
  assert.equal(data.items[1].user, null);
  assert.equal(data.pages, 2);
  assert.ok(!JSON.stringify(data).includes("passwordHash"));
  const pipeline = aggregate.mock.calls[0].arguments[0];
  assert.equal(pipeline[0].$match.source, "youtube");
  assert.equal(pipeline[0].$match.outcome, "identified");
  assert.ok(!pipeline.find(s => s.$match?.$or).$match.$or[0].url.test("Artist"));
  assert.equal(pipeline.at(-1).$facet.items[0].$skip, 20);
});

test("clearing listening history also deletes only the current listener's link searches", async t => {
  for (const model of [HistoryEvent, KnownSong, LinkSearch]) {
    t.mock.method(model, "deleteMany", async () => ({ deletedCount: 1 }));
  }
  await clearAll(actor);
  assert.deepEqual(LinkSearch.deleteMany.mock.calls[0].arguments[0], { user: actor });
});
