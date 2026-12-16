import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import mongoose from "mongoose";
import nodemailer from "nodemailer";

// Always use a new test database on loopback and a fake email transport. Do
// not load developer credentials, even when running the optional Mongo tests.
const port = process.env.TEST_MONGO_PORT;
const dbName = "welcome_" + randomUUID().replaceAll("-", "");
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "test",
  MONGO_URI: `mongodb://127.0.0.1:${Number(port) || 27017}/${dbName}`,
  JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(), ADMIN_JWT_SECRET: randomUUID(),
  ADMIN_EMAIL: "admin@example.test", ADMIN_PASSWORD: randomUUID(), ADMIN_WELCOME_EMAIL_AUTO: "true",
  SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", SMTP_USER: "hello@example.test",
  SMTP_PASSWORD: "test-only", ZYRAVA_API_URL: "https://api.example.test",
});
const { app } = await import("../src/app.js");
const { adminEnv } = await import("../src/admin/env.js");
const { connectDb, database, disconnectDb } = await import("../src/config/db.js");
const { AdminSession } = await import("../src/models/AdminSession.js");
const { login } = await import("../src/admin/services/authService.js");
const { dueForWelcome, sendDueWelcomeEmails, welcomeStatus, welcomeSettings } =
  await import("../src/admin/services/welcomeEmailService.js");
const { createWelcomeMailer, unsubscribeUser, validAddress } = await import("../src/admin/services/welcomeMail.js");
const { addSocket, removeSocket } = await import("../src/realtime/presence.js");
const { listUsers, deleteUser } = await import("../src/admin/services/usersService.js");
const day = 86400000;
const now = new Date();
const ago = (days) => new Date(+now - days * day);
const id = "0123456789abcdef01234567";
const to = "listener@example.test";

async function startApi(t) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/api/admin`;
}

function inbox(t) {
  const messages = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(message) {
      messages.push(message);
      if (message.to === "reject@example.test") throw new Error("Private provider diagnostics");
      return { accepted: [message.to] };
    },
  }));
  return messages;
}

test("more than ten full days, one email per absence, and a fresh absence after returning", () => {
  assert.equal(dueForWelcome(ago(10), null, now), false);
  assert.equal(dueForWelcome(new Date(+ago(10) - 1), null, now), true);
  assert.equal(dueForWelcome(null, null, now), false);
  assert.equal(dueForWelcome(ago(100), { sentAt: ago(12) }, now), false);
  assert.equal(dueForWelcome(ago(12), { sentAt: ago(12) }, now), false);
  assert.equal(dueForWelcome(ago(12), { sentAt: ago(13) }, now), true);
  assert.equal(dueForWelcome(ago(3), { sentAt: ago(13) }, now), false);
  for (const field of ["unsubscribedAt", "leaseUntil", "retryAt"]) {
    assert.equal(dueForWelcome(ago(11), { [field]: ago(-1) }, now), false);
  }
  assert.equal(dueForWelcome(ago(11), { leaseUntil: ago(1), retryAt: ago(2) }, now), true);
});

test("manual status, invalid recipients and disabled configuration", async () => {
  for (const email of [undefined, "", "two@example.test,more@example.test", "user@example.test\nBcc: other@example.test"]) {
    assert.equal(validAddress(email), null);
    assert.equal(welcomeStatus({ email }, null, now).status, "no_email");
  }
  const user = { email: to };
  assert.equal(welcomeStatus(user, null, now).status, "ready");
  assert.equal(welcomeStatus(user, { sentAt: now }, now).status, "sent");
  assert.equal(welcomeStatus(user, { sentAt: ago(1) }, now).status, "ready");
  assert.equal(welcomeStatus(user, { failedAt: now }, now).status, "failed");
  assert.equal(welcomeStatus(user, { leaseUntil: ago(-1) }, now).status, "sending");
  assert.equal(welcomeStatus(user, { unsubscribedAt: now }, now).status, "unsubscribed");
  assert.equal(createWelcomeMailer({}), null);
  assert.equal(createWelcomeMailer({ SMTP_USER: to, SMTP_PASSWORD: "placeholder" }), null);
  assert.equal(welcomeSettings().automatic, true);
  adminEnv.welcomeEmailAuto = false;
  try {
    assert.equal(welcomeSettings().automatic, false);
    await sendDueWelcomeEmails();
  } finally {
    adminEnv.welcomeEmailAuto = true;
  }
});

test("preview, HTML, plain text, reply address, unsubscribe and provider failure", async t => {
  const messages = inbox(t);
  const deliver = createWelcomeMailer();
  await deliver({ id, to, deliveryId: "sample" });
  const [mail] = messages;
  assert.equal(mail.to, to);
  assert.equal(mail.messageId, "<sample@example.test>");
  assert.equal(mail.from, "ZYRAVA <hello@example.test>");
  assert.equal(mail.replyTo, "zyrava00@gmail.com");
  assert.equal(mail.subject, welcomeSettings().subject);
  assert.ok(mail.text.startsWith(welcomeSettings().text));
  for (const part of ["Hey there!", "Your music. Your vibe. Your ZYRAVA.", "explore the mixer", "https://zyrava.vercel.app", "feedback", "Music is better when you're here. ❤️"]) {
    assert.ok(mail.html.includes(part));
    assert.ok(mail.text.includes(part));
  }
  const link = mail.headers["List-Unsubscribe"].slice(1, -1);
  assert.ok(mail.html.includes(link) && mail.text.includes(link));
  const token = link.split("/").at(-1);
  assert.equal(unsubscribeUser(token), id);
  assert.equal(unsubscribeUser("f" + token.slice(1)), null);
  assert.equal(unsubscribeUser(token.slice(1)), null);
  await assert.rejects(deliver({ id, to: "reject@example.test", deliveryId: "failed" }), /Private provider/);
  assert.equal(messages.length, 2);
});

test("SMTP uses the existing credentials, requires TLS, and checks recipient acceptance", async t => {
  const calls = [];
  t.mock.method(nodemailer, "createTransport", options => ({
    sendMail: async message => {
      calls.push({ options, message });
      return { accepted: message.to === to ? [to] : [] };
    },
  }));
  for (const port of [465, 587]) {
    const deliver = createWelcomeMailer({
      SMTP_USER: "team@example.test", SMTP_PASSWORD: "fake", SMTP_HOST: "smtp.example.test", SMTP_PORT: String(port),
    });
    await deliver({ id, to, deliveryId: "smtp-test" });
    const { options, message } = calls.at(-1);
    assert.equal(options.secure, port === 465);
    assert.equal(options.requireTLS, port !== 465);
    assert.equal(message.from, "ZYRAVA <team@example.test>");
    assert.equal(message.replyTo, welcomeSettings().replyTo);
    assert.equal(message.to, to);
    assert.ok(message.text.startsWith(welcomeSettings().text));
    await assert.rejects(deliver({ id, to: "reject@example.test", deliveryId: "test" }), /not accepted/);
  }
});

test("only authenticated admins can send the fixed message for a user ID", async t => {
  let session;
  t.mock.method(AdminSession, "create", async row => { session = row; });
  t.mock.method(AdminSession, "findById", () => ({ lean: async () => session }));
  const base = await startApi(t);
  const { token } = await login({ email: adminEnv.email, password: adminEnv.password });
  const post = (key, body, auth = token) => fetch(`${base}/users/${key}/welcome-email`, {
    method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(auth && { Authorization: "Bearer " + auth }) },
  });
  const valid = { confirm: "SEND", expectedEmail: to };
  assert.equal((await post(id, valid, null)).status, 401);
  assert.equal((await post("malformed", valid)).status, 422);
  for (const input of [{}, { to }, { confirm: "NO" }, { text: "Other" }, { subject: "Other" }]) {
    const body = Object.keys(input).length ? { ...valid, ...input } : {};
    assert.equal((await post(id, body)).status, 422);
  }
  assert.equal((await fetch(base + "/welcome-back/unsubscribe/invalid", { method: "POST" })).status, 400);
});

test("MongoDB and Express coordinate background and manual delivery", {
  skip: !port && "Set TEST_MONGO_PORT to run against a local mongod",
}, async t => {
  assert.match(port, /^\d+$/);
  const messages = inbox(t);
  await connectDb();
  const db = database();
  assert.equal(db.databaseName, dbName);
  t.after(async () => { await db.dropDatabase(); await disconnectDb(); });
  const users = db.collection("users");
  const states = db.collection("admin_welcome_emails");
  const base = await startApi(t);
  const { token } = await login({ email: adminEnv.email, password: adminEnv.password });
  const manual = (user, expectedEmail = user.email) => fetch(`${base}/users/${user._id}/welcome-email`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ confirm: "SEND", expectedEmail }),
  });
  const account = (name, extra = {}) => ({
    _id: new mongoose.Types.ObjectId(), createdAt: ago(30), email: name + "@example.test", ...extra,
  });
  // Older recipients on later pages must still be processed.
  const ignored = Array.from({ length: 81 }, (_, i) => account("ignored" + i));
  await users.insertMany(ignored);
  await states.insertMany(ignored.map(({ _id }) => ({ _id, unsubscribedAt: ago(20) })));
  const inactive = account("absent", { lastLoginAt: ago(30) });
  delete inactive.createdAt;
  const unknown = account("unknown");
  delete unknown.createdAt;
  const listening = account("listening");
  const online = account("online");
  const current = account("current", { lastSeenAt: ago(1) });
  const phone = account("phone");
  delete phone.email;
  const fresh = account("fresh", { createdAt: ago(3) });
  const resumed = account("resumed", { lastLoginAt: ago(1) });
  const session = account("session");
  const chatting = account("chatting");
  const reject = account("reject", { lastLoginAt: ago(2) });
  const devices = account("device");
  const likes = account("likes");
  const lists = account("lists");
  const links = account("links");
  await users.insertMany([inactive, unknown, listening, current, phone, fresh, resumed, session,
    online, chatting, reject, devices, likes, lists, links]);
  await db.collection("pushdevices").insertOne({ _id: "test-device", user: devices._id, lastActive: ago(1) });
  await db.collection("liked_songs").insertOne({ user: likes._id, createdAt: ago(1) });
  await db.collection("playlists").insertOne({ user: lists._id, updatedAt: ago(1) });
  await db.collection("link_searches").insertOne({ user: links._id, createdAt: ago(1) });
  await db.collection("history_events").insertOne({ user: listening._id, at: ago(3), eid: "sample" });
  await db.collection("sessions").insertOne({ user: session._id, updatedAt: ago(1), expiresAt: ago(-1) });
  await db.collection("messages").insertOne({ from: chatting._id, createdAt: ago(4) });
  addSocket(online._id, "sample");
  t.after(() => removeSocket(online._id, "sample"));

  await Promise.all([sendDueWelcomeEmails(), sendDueWelcomeEmails()]);
  await sendDueWelcomeEmails();
  assert.deepEqual(messages.map(m => m.to), [inactive.email]);
  const { items } = await listUsers({ q: "listening" });
  assert.equal(+items[0].lastSeenAt, +ago(3));
  assert.equal(items[0].eventCount, 1);
  assert.equal("lease" in items[0].welcomeEmail, false);
  assert.equal((await manual(phone, to)).status, 422);
  assert.equal((await manual(current, to)).status, 409);
  assert.equal((await manual(account("removed"))).status, 404);
  assert.equal((await manual(inactive)).status, 409);
  assert.equal((await manual(ignored[0])).status, 409);
  const results = await Promise.all([manual(current), manual(current)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(messages.length, 2);
  const sent = await states.findOne({ _id: current._id });
  assert.equal(sent.source, "manual");
  assert.ok(sent.sentAt && !sent.lease && !sent.email);

  const rejected = await manual(reject);
  assert.equal(rejected.status, 502);
  assert.doesNotMatch(await rejected.text(), /Private provider/);
  const failed = await states.findOne({ _id: reject._id });
  assert.ok(!failed.sentAt && failed.failedAt && failed.retryAt && !failed.lease);

  // A manual send also covers the current absence. A new activity after it
  // starts a new period and allows just one further automatic send.
  await users.updateOne({ _id: current._id }, { $set: { lastSeenAt: ago(22) } });
  await states.updateOne({ _id: current._id }, { $set: { sentAt: ago(18) } });
  await sendDueWelcomeEmails();
  assert.equal(messages.length, 3);
  await users.updateOne({ _id: current._id }, { $set: { lastSeenAt: ago(12) } });
  await sendDueWelcomeEmails();
  assert.equal(messages.length, 4);
  assert.equal(messages.at(-1).to, current.email);
  assert.equal((await states.findOne({ _id: current._id })).source, "automatic");

  const url = base + "/welcome-back/unsubscribe/" + messages[1].headers["List-Unsubscribe"].slice(1, -1).split("/").at(-1);
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await states.findOne({ _id: current._id })).unsubscribedAt, null);
  for (let n = 0; n < 2; n++) assert.equal((await fetch(url, { method: "POST" })).status, 200);
  await states.updateOne({ _id: current._id }, { $set: { sentAt: ago(18) } });
  assert.equal((await manual(current)).status, 409);
  await sendDueWelcomeEmails();
  assert.equal(messages.length, 4);
  await deleteUser(String(current._id), "DELETE");
  assert.equal(await states.findOne({ _id: current._id }), null);
});
