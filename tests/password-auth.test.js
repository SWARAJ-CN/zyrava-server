import test from "node:test";
import assert from "node:assert/strict";
import { PushDevice } from "../src/models/PushDevice.js";
import bcrypt from "bcryptjs";
import express from "express";
// Old deployed mail settings must no longer change sign-in behavior.
process.env.EMAIL_OTP_ENABLED = "true";
process.env.EMAIL_PROVIDER = "unavailable-provider";
process.env.JWT_ACCESS_SECRET = "password-auth-test-access-secret";
process.env.JWT_REFRESH_SECRET = "password-auth-test-refresh-secret";
process.env.MONGO_URI = "mongodb://127.0.0.1/unused-test-db";
const { User } = await import("../src/models/User.js");
const { Session } = await import("../src/models/Session.js");
const auth = await import("../src/services/authService.js");
const { validateAccessSession } = await import("../src/middleware/auth.js");
const { signAccessToken, hashToken } = await import("../src/utils/tokens.js");
const { authRoutes } = await import("../src/routes/authRoutes.js");
const passwordHash = await bcrypt.hash("password123", 4);
const meta = { ip: "127.0.0.1", userAgent: "test" };
function fixture(t) {
  const users = [
    { _id: "111111111111111111111111", email: "listener@example.com", passwordHash, authVersion: 0 },
    { _id: "222222222222222222222222", phone: "+919876543210", passwordHash, authVersion: 0 },
  ];
  const sessions = [];
  const query = value => ({ select: () => query(value), lean: async () => value, then: (ok, fail) => Promise.resolve(value).then(ok, fail) });
  t.mock.method(User, "findOne", filter => query(users.find(user => Object.entries(filter).every(([key, value]) => user[key] === value))));
  t.mock.method(User, "findById", id => query(users.find(user => user._id === String(id))));
  t.mock.method(User, "exists", async filter => users.some(user => filter.$or.some(part => Object.entries(part).every(([key, value]) => user[key] === value))));
  t.mock.method(User, "create", async input => { const user = { ...input, _id: String(users.length + 1).padStart(24, "0"), authVersion: 0 }; users.push(user); return user; });
  t.mock.method(User, "updateOne", async (filter, update) => { Object.assign(users.find(user => user._id === filter._id), update.$set); return { modifiedCount: 1 }; });
  function active(filter) {
    return sessions.find(row =>
      (!filter._id || String(row._id) === String(filter._id)) &&
      (!filter.user || String(row.user) === String(filter.user)) &&
      (!filter.tokenHash || row.tokenHash === filter.tokenHash) &&
      (!filter.expiresAt || row.expiresAt > filter.expiresAt.$gt));
  }
  t.mock.method(Session, "exists", async filter => !!active(filter));
  t.mock.method(Session, "findOne", filter => query(active(filter)));
  t.mock.method(Session, "updateOne", async (filter, update) => {
    const row = active(filter);
    if (row) Object.assign(row, update.$set);
    return { matchedCount: row ? 1 : 0 };
  });
  t.mock.method(Session, "deleteOne", async filter => {
    const row = active(filter);
    if (row) sessions.splice(sessions.indexOf(row), 1);
    return { deletedCount: row ? 1 : 0 };
  });
  t.mock.method(PushDevice, "deleteMany", async () => ({}));
  t.mock.method(Session, "create", async value => { sessions.push(value); return value; });
  t.mock.method(Session, "findOneAndDelete", async filter => { const i = sessions.findIndex(session => session.tokenHash === filter.tokenHash); return i < 0 ? null : sessions.splice(i, 1)[0]; });
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Authentication must not call an external mail API"); });
  return { users, sessions, network };
}

test("email and phone login immediately issue sessions without email service access", async t => {
  const f = fixture(t);
  for (const identifier of ["LISTENER@example.com", "+91 98765 43210"]) {
    const result = await auth.loginAccount({ identifier, password: "password123", remember: true }, meta);
    assert.ok(result.accessToken);
    assert.ok(result.refreshToken);
    assert.equal(result.requiresOtp, undefined);
    assert.equal((await validateAccessSession(result.accessToken)).sub, result.user.id);
    assert.ok(result.expiresAt.getTime() > Date.now() + 29 * 86400000);
  }
  assert.equal(f.sessions.length, 2);
  assert.equal(f.network.mock.callCount(), 0);
});

test("new email and phone accounts sign in immediately; duplicate registrations stay rejected", async t => {
  const f = fixture(t);
  for (const contact of [{ email: "new@example.com" }, { phone: "+919999999999" }]) {
    const result = await auth.registerAccount({ ...contact, name: "New listener", password: "password123", remember: false }, meta);
    assert.ok(result.accessToken);
    assert.equal(result.requiresOtp, undefined);
    assert.equal(result.user.passwordHash, undefined);
    assert.ok(await bcrypt.compare("password123", f.users.at(-1).passwordHash));
    await assert.rejects(auth.registerAccount({ ...contact, password: "password123" }, meta), e => e.status === 409);
  }
  assert.equal(f.network.mock.callCount(), 0);
});

test("invalid passwords and unknown accounts still fail without creating sessions", async t => {
  const f = fixture(t);
  for (const input of [{ identifier: "listener@example.com", password: "wrong" }, { identifier: "unknown@example.com", password: "password123" }]) {
    await assert.rejects(auth.loginAccount(input, meta), e => e.status === 401);
  }
  assert.equal(f.sessions.length, 0);
  assert.equal(f.network.mock.callCount(), 0);
});

test("existing sessions rotate without OTP markers while revoked session versions remain invalid", async t => {
  const f = fixture(t);
  f.sessions.push({ _id: "000000000000000000000007", user: f.users[0]._id, tokenHash: hashToken("legacy-session"), expiresAt: new Date(Date.now() + 60000), remember: false });
  const result = await auth.rotateSession("legacy-session", meta);
  assert.ok(result.accessToken);
  await assert.rejects(auth.rotateSession("legacy-session", meta), e => e.status === 401);
  const access = result.accessToken;
  f.users[0].authVersion = 1;
  await assert.rejects(validateAccessSession(access), e => e.status === 401);
  await assert.rejects(auth.rotateSession(result.refreshToken, meta), e => e.status === 401);
});

test("retired email verification and recovery endpoints no longer exist", async t => {
  const app = express(); app.use("/auth", authRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const path of ["/email/verify", "/email/resend", "/password/request", "/password/verify", "/password/reset"]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/auth${path}`, { method: "POST" });
    assert.equal(response.status, 404);
  }
});

test("profile reads return the saved avatar and legacy visibility defaults", async t => {
  const row = { _id: "111111111111111111111111", avatar: { url: "https://example.test/photo" } };
  t.mock.method(User, "findById", () => ({
    select(fields) {
      const selected = { _id: row._id };
      for (const key of fields.split(" ")) selected[key] = row[key];
      return { lean: async () => selected };
    },
  }));
  const profile = await auth.findUser(row._id);
  assert.equal(profile.avatarUrl, row.avatar.url);
  assert.equal(profile.hidePublicProfile, false);
  assert.equal(profile.hideFromChat, false);
});

test("email changes require the password and survive the next login", async t => {
  const { users } = fixture(t);
  const id = users[0]._id;
  const changes = { email: "changed@example.com", name: "New name", hideFromChat: true };
  await assert.rejects(auth.updateAccountSettings(id, { ...changes, currentPassword: "wrong" }), { status: 422 });
  assert.equal(users[0].name, undefined);
  const profile = await auth.updateAccountSettings(id, { ...changes, currentPassword: "password123" });
  assert.equal(profile.email, changes.email);
  assert.equal(profile.name, changes.name);
  assert.equal(profile.hideFromChat, true);
  assert.equal(users[0].currentPassword, undefined);
  const session = await auth.loginAccount({ identifier: changes.email, password: "password123" }, meta);
  assert.deepEqual(session.user, profile);
  await assert.rejects(auth.loginAccount({ identifier: "listener@example.com", password: "password123" }, meta), { status: 401 });
});

test("changing the reserved account’s email preserves its restrictions", async t => {
  const { users } = fixture(t);
  const { PERSONAL_ACCOUNT_EMAIL } = await import("../src/services/accountExperience.js");
  users[0].email = PERSONAL_ACCOUNT_EMAIL;
  const profile = await auth.updateAccountSettings(users[0]._id, { email: "new@example.com", currentPassword: "password123" });
  assert.equal(profile.experience, "brown-burgundy");
  await assert.rejects(auth.updateAccountSettings(users[1]._id, { email: PERSONAL_ACCOUNT_EMAIL, currentPassword: "password123" }), { status: 409 });
});

test("a device keeps its session ID across rotation and can be revoked independently", async t => {
  const f = fixture(t);
  const { revokeSessionDevice } = await import("../src/services/sessionDevices.js");
  const login = () => auth.loginAccount({ identifier: "listener@example.com", password: "password123" }, meta);
  const first = await login(), second = await login();
  const firstId = (await validateAccessSession(first.accessToken)).sid;
  const secondId = (await validateAccessSession(second.accessToken)).sid;
  assert.notEqual(firstId, secondId);
  const rotated = await auth.rotateSession(first.refreshToken, { ...meta, model: "Pixel 8" });
  assert.equal((await validateAccessSession(rotated.accessToken)).sid, firstId);
  assert.equal(f.sessions.length, 2);
  assert.equal(f.sessions[0].model, "Pixel 8");
  await revokeSessionDevice(f.users[1]._id, firstId);
  await validateAccessSession(rotated.accessToken);
  await revokeSessionDevice(f.users[0]._id, firstId);
  await assert.rejects(validateAccessSession(first.accessToken), { status: 401 });
  await assert.rejects(validateAccessSession(rotated.accessToken), { status: 401 });
  await assert.rejects(auth.rotateSession(rotated.refreshToken, meta), { status: 401 });
  await validateAccessSession(second.accessToken);
  assert.ok(await auth.rotateSession(second.refreshToken, meta));
});

test("device directory limits rows to the owner’s active sessions and presents safe context", async t => {
  const { listSessionDevices } = await import("../src/services/sessionDevices.js");
  const user = "111111111111111111111111";
  const id = "000000000000000000000010";
  const start = new Date("2026-01-01T00:00:00Z");
  t.mock.method(Session, "find", filter => {
    assert.equal(filter.user, user);
    assert.ok(filter.expiresAt.$gt instanceof Date);
    assert.deepEqual(filter.authVersion.$in, [0, null]);
    return {
      select(fields) {
        assert.equal(fields.includes("tokenHash"), false);
        return this;
      },
      sort() { return this; },
      async lean() { return [
        { _id: id, signedInAt: start, updatedAt: start, model: "Pixel 8", ip: "81.2.69.160",
          userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36" },
        { _id: "000000000000000000000011", createdAt: start, ip: "10.0.0.1" },
        { _id: "000000000000000000000012", createdAt: start, ip: "10.0.0.1",
          displayNetwork: { observedIp: "10.0.0.1", publicIp: "81.2.69.160" } },
        { _id: "000000000000000000000013", createdAt: start, ip: "10.0.0.2",
          displayNetwork: { observedIp: "10.0.0.1", publicIp: "81.2.69.160" } },
      ]; },
    };
  });
  const [current, legacy, mapped, changedNetwork] = await listSessionDevices(user, id, 0);
  assert.equal(current.current, true);
  assert.equal(current.model, "Pixel 8");
  assert.match(current.browser, /Chrome/);
  assert.match(current.location, /United Kingdom/);
  assert.equal(legacy.current, false);
  assert.equal(legacy.location, null);
  assert.equal(legacy.signedInAt, null);
  assert.equal(legacy.lastActiveAt, start);
  assert.equal(legacy.firstRecordedAt, start);
  assert.ok(Number.isFinite(current.coordinates.lat) && Number.isFinite(current.coordinates.lon));
  assert.deepEqual(mapped.coordinates, current.coordinates);
  assert.equal(mapped.ip, "81.2.69.160");
  assert.equal(changedNetwork.coordinates, null);
});
