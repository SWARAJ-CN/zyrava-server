import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { env } from "../src/config/env.js";
import { User } from "../src/models/User.js";
import { Session } from "../src/models/Session.js";
import { loginAccount, loginSocialAccount } from "../src/services/authService.js";
import { verifySocialToken } from "../src/services/firebaseAuth.js";

const claims = { uid: "provider-user", email: "listener@example.com", email_verified: true, name: "Listener" };
const meta = { userAgent: "test", ip: "127.0.0.1" };
const input = { remember: true };

function accounts(t, initial = []) {
  const rows = initial;
  t.mock.method(User, "findOne", filter => {
    const row = rows.find(item => Object.entries(filter).every(([k,v]) => item[k] === v));
    return Object.assign(Promise.resolve(row), { select: async () => row });
  });
  t.mock.method(User, "create", async data => {
    const row = { _id: String(rows.length + 1), ...data };
    rows.push(row);
    return row;
  });
  t.mock.method(User, "findOneAndUpdate", async (filter, update) => {
    const row = rows.find(item => Object.entries(filter).every(([key, value]) =>
      value && typeof value === "object" && "$ne" in value ? item[key] !== value.$ne : (item[key] ?? null) === value
    ));
    return row ? Object.assign(row, update.$set) : null;
  });
  t.mock.method(User, "updateOne", async () => ({}));
  const sessions = t.mock.method(Session, "create", async () => ({}));
  return { rows, sessions };
}

test("first and returning social sign-ins use the same Zyrava account and session policy", async t => {
  const { rows, sessions } = accounts(t);
  const first = await loginSocialAccount(claims, input, meta);
  const returning = await loginSocialAccount({ ...claims, email: "changed@example.com" }, input, meta);
  assert.equal(first.user.id, returning.user.id);
  assert.equal(rows.length, 1);
  assert.equal(first.user.email, claims.email);
  assert.equal(first.user.firebaseUid, undefined);
  assert.equal(sessions.mock.calls[0].arguments[0].remember, true);
  assert.ok(first.accessToken && first.refreshToken);
  await assert.rejects(loginAccount({ identifier: claims.email, password: "zyrava-invalid-password" }, meta), {status:401});
});

test("Google photos become the profile photo for new and returning accounts", async t => {
  const { rows } = accounts(t);
  const picture = "https://lh3.googleusercontent.com/a/photo";
  const signIn = photo => loginSocialAccount({ ...claims, picture: photo }, input, meta);
  assert.equal((await signIn(picture)).user.avatarUrl, picture);
  rows[0].avatar = null; // Account created before provider photos were saved.
  assert.equal((await signIn(picture)).user.avatarUrl, picture);
  assert.equal((await signIn(picture + "2")).user.avatarUrl, picture + "2");

  rows[0].avatar = { id: "upload", url: "https://res.cloudinary.com/example/profile.jpg" };
  assert.equal((await signIn(picture)).user.avatarUrl, rows[0].avatar.url);
  assert.equal(rows[0].avatar.id, "upload");
  rows[0].avatar = null;
  rows[0].googlePhotoDisabled = true;
  assert.equal((await signIn(picture)).user.avatarUrl, null);
});

test("an unrelated picture URL is ignored on Google sign-in", async t => {
  accounts(t);
  const result = await loginSocialAccount({ ...claims, picture: "https://example.com/photo" }, input, meta);
  assert.equal(result.user.avatarUrl, null);
});

test("linking a password account needs its current password and preserves its ID", async t => {
  const { rows, sessions } = accounts(t, [{_id:"existing", email:claims.email, passwordHash:await bcrypt.hash("account-password", 4)}]);
  await assert.rejects(loginSocialAccount(claims, input, meta), {status:428});
  await assert.rejects(loginSocialAccount(claims, {...input, currentPassword:"wrong"}, meta), {status:401});
  assert.equal(sessions.mock.callCount(), 0);
  const linked = await loginSocialAccount(claims, {...input, currentPassword:"account-password"}, meta);
  assert.equal(linked.user.id, "existing");
  assert.equal(rows[0].firebaseUid, claims.uid);
  await assert.rejects(loginSocialAccount({...claims, uid:"other"}, input, meta), {status:409});
});

test("new social accounts can use a provider without a verified contact email", async t => {
  accounts(t);
  const result = await loginSocialAccount({...claims, email_verified:false}, input, meta);
  assert.equal(result.user.email, null);
  assert.ok(result.accessToken);
});

test("unverified tokens cannot start a Zyrava session", async () => {
  await assert.rejects(verifySocialToken("invalid-token"), error => [401,503].includes(error.status));
});

test("only Google is accepted as the sign-in provider", async t => {
  const previous = env.firebaseProjectId;
  env.firebaseProjectId = "zyrava-test";
  t.after(() => { env.firebaseProjectId = previous; });
  const app = getApps().some(app => app.name === "zyrava-social") ? getApp("zyrava-social")
    : initializeApp({projectId: env.firebaseProjectId}, "zyrava-social");
  const verify = t.mock.method(getAuth(app), "verifyIdToken", async () => ({...claims, firebase:{sign_in_provider:"google.com"}}));
  assert.equal((await verifySocialToken("test")).uid, claims.uid);
  for (const provider of ["microsoft.com", "facebook.com", "password"]) {
    verify.mock.mockImplementation(async () => ({...claims, firebase:{sign_in_provider:provider}}));
    await assert.rejects(verifySocialToken("test"), {status:401});
  }
});
