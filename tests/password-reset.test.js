import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import nodemailer from "nodemailer";

const port = process.env.TEST_MONGO_PORT;
const dbName = "reset_" + randomUUID().replaceAll("-", "");
const sender = "team@example.test";
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "test",
  MONGO_URI: "mongodb://127.0.0.1:" + (Number(port) || 27017) + "/" + dbName,
  JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(), ADMIN_JWT_SECRET: randomUUID(),
  ADMIN_EMAIL: "admin@example.test", ADMIN_PASSWORD: randomUUID(), ADMIN_WELCOME_EMAIL_AUTO: "false",
  SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", SMTP_USER: sender,
  SMTP_PASSWORD: "test-only", ADMIN_WELCOME_RELAY_SECRET: "", RENDER: "",
});
const { app } = await import("../src/app.js");
const { connectDb, database, disconnectDb } = await import("../src/config/db.js");
const { login } = await import("../src/admin/services/authService.js");
const { mailTransport } = await import("../src/services/mailTransport.js");
const { completeResetSchema, verifyResetSchema, requestResetSchema } = await import("../src/validators/auth.js");
const { requestPasswordReset, verifyResetEmailConnection } = await import("../src/services/passwordReset.js");

const email = "listener@example.test";
const original = "InitialPassword8";
const password = "NewPassword39";
const envelope = body => ({ body, params: {}, query: {} });
const requestId = "a".repeat(43);
const resetToken = "b".repeat(43);
const codeFrom = mail => mail.text.match(/^\d{6}$/m)?.[0];

test("reset has strict, separate inputs and uses the same password policy as registration", () => {
  assert.equal(requestResetSchema.parse(envelope({ email: "  LISTENER@example.test " })).body.email, email);
  assert(!requestResetSchema.safeParse(envelope({ email, subject: "other" })).success);
  assert(!requestResetSchema.safeParse(envelope({ email: "invalid" })).success);
  assert(verifyResetSchema.safeParse(envelope({ requestId, code: "001234" })).success);
  for (const code of [123456, "12345", "12 345", "1234567", "abcdef", null]) {
    assert(!verifyResetSchema.safeParse(envelope({ requestId, code })).success);
  }
  for (const weak of ["short1", "lettersOnly", "123456789", "👍".repeat(18) + "a1"]) {
    assert(!completeResetSchema.safeParse(envelope({ requestId, resetToken, password: weak })).success);
  }
  assert(!completeResetSchema.safeParse(envelope({ requestId, code: "123456", password })).success);
  assert(!completeResetSchema.safeParse(envelope({ requestId, resetToken, password, email })).success);
  assert(completeResetSchema.safeParse(envelope({ requestId, resetToken, password })).success);
});

test("password mail uses the existing relay with an independent signature and no unsubscribe headers", async t => {
  const secret = randomUUID();
  const deliveryId = randomUUID();
  const { deliver } = mailTransport({ ADMIN_WELCOME_RELAY_SECRET: secret }, "password-reset");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    assert.equal(url, "https://zyrava-admin.vercel.app/api/welcome-email");
    assert.equal(data.purpose, "password-reset");
    assert.equal(data.to, email);
    assert.equal(data.unsubscribe, undefined);
    assert.equal(init.headers["X-Zyrava-Purpose"], "password-reset");
    assert.equal(init.headers["X-Zyrava-Signature"], createHmac("sha256", secret)
      .update("zyrava-password-reset-v1\n").update(init.body).digest("hex"));
    return Response.json({ accepted: true, deliveryId, sender });
  });
  assert.deepEqual(await deliver({ to: email, deliveryId, mail: { text: "test", html: "<p>test</p>", subject: "test" } }), { sender });
});

test("the reset connection check signs the reset purpose without sending a code", async t => {
  const secret = randomUUID();
  process.env.ADMIN_WELCOME_RELAY_SECRET = secret;
  t.after(() => { process.env.ADMIN_WELCOME_RELAY_SECRET = ""; });
  const check = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://zyrava-admin.vercel.app/api/welcome-email");
    assert.equal(init.headers["X-Zyrava-Purpose"], "password-reset");
    assert.equal(init.headers["X-Zyrava-Signature"], createHmac("sha256", secret)
      .update("zyrava-password-reset-v1\n").update(init.body).digest("hex"));
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body).sort(), ["deliveryId", "issuedAt", "purpose", "verifyOnly"]);
    assert.equal(body.verifyOnly, true);
    assert.equal(body.purpose, "password-reset");
    return Response.json({ verified: true, deliveryId: body.deliveryId });
  });
  assert.deepEqual(await verifyResetEmailConnection(), { verified: true, channel: "relay" });
  assert.equal(check.mock.callCount(), 1);
});

test("reset delivery identifies an old relay and never retries under a different signature or transport", async t => {
  const { deliver } = mailTransport({ ADMIN_WELCOME_RELAY_SECRET: randomUUID() }, "password-reset");
  t.mock.method(nodemailer, "createTransport", () => assert.fail("unexpected SMTP fallback"));
  for (const [response, issue] of [
    [Response.json({ issue: "relay_auth" }, { status: 401 }), "relay_outdated"],
    [Response.json({ issue: "relay_auth" }, { status: 401, headers: { "X-Zyrava-Mail-Version": "2" } }), "relay_auth"],
    [Response.json({ issue: "payload" }, { status: 400 }), "relay_payload"],
    [Response.json({ issue: "private diagnostics" }, { status: 502 }), "unconfirmed"],
    [Response.json({ verified: true, deliveryId: randomUUID() }), "unconfirmed"],
    [null, "relay_unavailable"],
  ]) {
    const call = t.mock.method(globalThis, "fetch", async () => {
      if (!response) throw new Error("private diagnostics");
      return response;
    });
    await assert.rejects(deliver({ deliveryId: randomUUID(), verifyOnly: true }), error =>
      error.status === 502 && error.issue === issue && !error.message.includes("private diagnostics"));
    assert.equal(call.mock.callCount(), 1);
    call.mock.restore();
  }
});

test("forgot-password API, session revocation and admin audit", {
  skip: !port && "Set TEST_MONGO_PORT to run against a local mongod",
}, async t => {
  assert.match(port, /^\d+$/);
  const inbox = [];
  let checks = 0;
  let connectionError;
  t.mock.method(nodemailer, "createTransport", () => ({
    async verify() {
      checks++;
      if (connectionError) throw connectionError;
      return true;
    },
    async sendMail(mail) {
      if (mail.to === "failure@example.test") {
        throw Object.assign(new Error("private provider diagnostics"), { command: "RCPT TO", responseCode: 550 });
      }
      inbox.push(mail);
      return { accepted: [mail.to] };
    },
  }));
  await connectDb();
  const db = database();
  assert.equal(db.databaseName, dbName);
  t.after(async () => { await db.dropDatabase(); await disconnectDb(); });
  const requests = db.collection("password_reset_requests");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  const { csrfToken } = await (await fetch(base + "/auth/csrf")).json();
  const headers = { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, Cookie: "zyrava_csrf=" + csrfToken };
  const post = (route, body, extra) => fetch(base + "/auth/" + route, {
    method: "POST", body: JSON.stringify(body), headers: { ...headers, ...extra },
  });
  const reset = (step, body, extra) => post("forgot-password/" + step, body, extra);
  const register = async address => {
    const response = await post("register", { email: address, name: "Sam", password: original });
    assert.equal(response.status, 201);
    return { ...await response.json(), cookie: response.headers.get("set-cookie").split(";")[0] };
  };
  const issue = async address => {
    const response = await reset("request", { email: address });
    assert.equal(response.status, 202);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const data = await response.json();
    assert.deepEqual(Object.keys(data).sort(), ["expiresIn", "maxAttempts", "requestId", "retryAfter"]);
    assert.equal(data.maxAttempts, 5);
    assert.equal(data.expiresIn, 600);
    assert.equal(data.retryAfter, 60);
    return data.requestId;
  };
  const verify = (requestId, code) => reset("verify", { requestId, code });
  const { token: admin } = await login({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const history = (query = "", auth = admin) => fetch(base + "/admin/otp-requests" + query, {
    headers: auth ? { Authorization: "Bearer " + auth } : {},
  });
  const access = token => fetch(base + "/auth/me", { headers: { Authorization: "Bearer " + token } });
  const account = await register(email);
  const user = await db.collection("users").findOne({ email });

  await t.test("only admins can check reset delivery, with no mail sent or reset created", async () => {
    const check = (body = {}, auth = admin) => fetch(base + "/admin/otp-requests/check", {
      method: "POST", headers: { "Content-Type": "application/json", ...(auth && { Authorization: "Bearer " + auth }) },
      body: JSON.stringify(body),
    });
    assert.equal((await check({}, null)).status, 401);
    assert.equal((await check({}, account.accessToken)).status, 401);
    assert.equal((await check({ email })).status, 422);
    assert.equal(checks, 0);
    const result = await check();
    assert.match(result.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await result.json(), { verified: true, channel: "smtp" });
    connectionError = Object.assign(new Error("private provider diagnostics"), { code: "EAUTH" });
    const failure = await check();
    assert.equal(failure.status, 502);
    const detail = await failure.json();
    assert.equal(detail.mailIssue, "smtp_auth");
    assert.ok(!JSON.stringify(detail).includes("private provider diagnostics"));
    connectionError = undefined;
    const pass = process.env.SMTP_PASSWORD;
    try {
      process.env.SMTP_PASSWORD = "";
      const missing = await check();
      assert.equal(missing.status, 503);
      assert.equal((await missing.json()).mailIssue, "direct_password");
    } finally {
      process.env.SMTP_PASSWORD = pass;
    }
    assert.equal((await check()).status, 200);
    assert.equal((await check()).status, 429);
    assert.equal(checks, 3);
    assert.equal(inbox.length, 0);
    assert.equal(await requests.countDocuments(), 0);
  });

  await t.test("CSRF, empty accounts, Google-only accounts and cooldowns", async () => {
    for (const step of ["request", "verify", "complete"]) {
      assert.equal((await reset(step, {}, { Cookie: "" })).status, 403);
    }
    await db.collection("users").insertOne({ email: "google@example.test", firebaseUid: randomUUID() });
    const unknown = await issue("missing@example.test");
    await issue("google@example.test");
    assert.equal((await verify(unknown, "123456")).status, 422);
    assert.equal(inbox.length, 0);
    assert.equal(await requests.countDocuments(), 0);
    const limited = await reset("request", { email: "MISSING@example.test" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal((await history("", null)).status, 401);
    assert.equal((await history("", account.accessToken)).status, 401);
  });

  await t.test("a request issues one code, a single grant and only one password update", async () => {
    await db.collection("users").updateOne({ _id: user._id }, { $unset: { authVersion: 1 } });
    const id = await issue(email);
    const mail = inbox.at(-1);
    const code = codeFrom(mail);
    assert.match(code, /^\d{6}$/);
    assert.ok(mail.html.includes(code));
    assert.equal(mail.to, email);
    assert.equal(mail.headers, undefined);
    assert.match(mail.from, /team@example\.test/);
    assert.equal((await reset("request", { email })).status, 429);
    assert.equal(inbox.length, 1);
    const row = await requests.findOne({ email });
    assert.equal(row.delivery, "sent");
    assert.equal(row.codeHash.length, 64);
    assert.notEqual(id, row._id);
    assert(!Object.values(row).includes(code));
    assert.equal((await reset("complete", { requestId: id, resetToken, password })).status, 410);
    assert.equal((await verify(id, code === "000000" ? "111111" : "000000")).status, 422);
    const responses = await Promise.all([verify(id, code), verify(id, code)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 422]);
    const grant = await responses.find(response => response.ok).json();
    assert.equal(grant.expiresIn, 300);
    const body = { requestId: id, resetToken: grant.resetToken, password };
    const active = await requests.findOne({ email });
    assert.equal(active.attempts, 1);
    assert.equal(active.status, "verified");
    assert.equal(active.codeHash, undefined);
    assert.notEqual(active.grantHash, grant.resetToken);
    assert.equal((await reset("complete", { ...body, password: "weak" })).status, 422);
    assert.equal((await reset("complete", { ...body, requestId })).status, 410);
    assert.equal((await post("login", { identifier: email, password: code })).status, 401);
    assert.equal((await access(grant.resetToken)).status, 401);
    const audit = await history("?status=verified");
    assert.match(audit.headers.get("cache-control"), /no-store/);
    const data = await audit.json();
    const [item] = data.items;
    assert.equal(item.user.email, email);
    assert.equal(item.user.name, "Sam");
    assert.equal(item.sender, sender);
    assert.equal(item.deliveryChannel, "smtp");
    assert.equal(item.deliveryIssue, undefined);
    assert.equal(item.status, "verified");
    assert.ok(mail.text.includes(item.reference));
    for (const secret of [id, grant.resetToken, row.codeHash, active.grantHash, row._id, "passwordHash", "authVersion"]) {
      assert.ok(!JSON.stringify(data).includes(secret));
    }
    const attempts = await Promise.all([reset("complete", body), reset("complete", body)]);
    assert.deepEqual(attempts.map(response => response.status).sort(), [204, 410]);
    assert.equal((await access(account.accessToken)).status, 401);
    assert.equal((await post("refresh", {}, { Cookie: headers.Cookie + "; " + account.cookie })).status, 401);
    assert.equal(await db.collection("sessions").countDocuments({ user: user._id }), 0);
    assert.equal((await post("login", { identifier: email, password: original })).status, 401);
    const fresh = await post("login", { identifier: email, password, remember: true });
    assert.equal(fresh.status, 200);
    assert.equal((await access((await fresh.json()).accessToken)).status, 200);
    assert.equal((await requests.findOne({ email })).grantHash, undefined);
    assert.equal((await (await history("?q=Sam&status=success")).json()).success, 1);
  });

  await t.test("concurrent incorrect attempts close a code without changing the password", async () => {
    const email = "attempts@example.test";
    await register(email);
    const id = await issue(email);
    const code = codeFrom(inbox.at(-1));
    const bad = code === "000000" ? "111111" : "000000";
    await Promise.all(Array.from({ length: 7 }, async () => assert.equal((await verify(id, bad)).status, 422)));
    assert.equal((await verify(id, code)).status, 422);
    const row = await requests.findOne({ email });
    assert.equal(row.attempts, 5);
    assert.equal(row.status, "failed");
    assert.equal(row.failure, "attempts");
    assert.equal(row.codeHash, undefined);
    assert.equal((await post("login", { identifier: email, password: original })).status, 200);
  });

  await t.test("a resend retires the previous code, expired codes and grants cannot be used", async () => {
    const email = "expired@example.test";
    await register(email);
    const old = await issue(email);
    const oldCode = codeFrom(inbox.at(-1));
    await requests.updateOne({ email }, { $set: { createdAt: new Date(Date.now() - 61_000) } });
    const { requestId: latest } = await requestPasswordReset(email);
    assert.equal((await verify(old, oldCode)).status, 422);
    assert.equal((await requests.findOne({ email, status: "superseded" })).codeHash, undefined);
    const verified = await verify(latest, codeFrom(inbox.at(-1)));
    assert.equal(verified.status, 200);
    const { resetToken } = await verified.json();
    await requests.updateOne({ email, status: "verified" }, { $set: { expiresAt: new Date(0) } });
    assert.equal((await reset("complete", { requestId: latest, resetToken, password })).status, 410);
    await requests.updateOne({ email, status: "verified" }, { $set: { createdAt: new Date(Date.now() - 61_000) } });
    const { requestId: expired } = await requestPasswordReset(email);
    await requests.updateOne({ email, status: "pending" }, { $set: { expiresAt: new Date(0) } });
    assert.equal((await verify(expired, codeFrom(inbox.at(-1)))).status, 422);
    const page = await (await history("?status=expired&limit=1")).json();
    assert.equal(page.total, 2);
    assert.equal(page.pages, 2);
    assert.equal(page.items.length, 1);
  });

  await t.test("no account changes after the email address changes or mail fails", async () => {
    const email = "changed@example.test";
    await register(email);
    const id = await issue(email);
    const { resetToken } = await (await verify(id, codeFrom(inbox.at(-1)))).json();
    await db.collection("users").updateOne({ email }, { $set: { email: "updated@example.test" } });
    assert.equal((await reset("complete", { requestId: id, resetToken, password })).status, 410);
    await register("failure@example.test");
    await issue("failure@example.test");
    const data = await (await history("?status=failed")).json();
    assert.deepEqual(data.items.map(row => row.failure).sort(), ["account", "attempts", "delivery"]);
    const failed = data.items.find(row => row.failure === "delivery");
    assert.equal(failed.deliveryIssue, "smtp_recipient");
    assert.equal(failed.deliveryChannel, "smtp");
    const record = await requests.findOne({ email: "failure@example.test" });
    assert.equal(record.codeHash, undefined);
    assert(!JSON.stringify(record).includes("provider diagnostics"));
    assert(!JSON.stringify(data).includes("provider diagnostics"));
    await requests.updateOne({ _id: record._id }, { $set: { deliveryIssue: "private diagnostics", deliveryChannel: "unknown" } });
    const older = (await (await history("?q=failure")).json()).items[0];
    assert.equal(older.deliveryIssue, undefined);
    assert.equal(older.deliveryChannel, undefined);
    assert.equal((await history("?status=invalid")).status, 422);
  });
});
