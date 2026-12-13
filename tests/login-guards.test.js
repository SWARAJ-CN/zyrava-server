import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { MemoryStore } from "express-rate-limit";
import { signInLimiter } from "../src/middleware/rateLimit.js";
import { adminLoginSchema, loginSchema, registerSchema } from "../src/validators/auth.js";

const email = "listener@example.test";
const password = "Example 2026!";
const request = body => ({ body, query: {}, params: {} });

test("listener and admin login allow only the expected scalar fields", () => {
  for (const [schema, field] of [[loginSchema, "identifier"], [adminLoginSchema, "email"]]) {
    const body = { [field]: email, password };
    assert.ok(schema.safeParse(request(body)).success);
    for (const value of [null, false, 50, [], {}, "", "a".repeat(1025)]) {
      assert.equal(schema.safeParse(request({ ...body, [field]: value })).success, false);
      assert.equal(schema.safeParse(request({ ...body, password: value })).success, false);
    }
    assert.equal(schema.safeParse(request({ ...body, extra: true })).success, false);
    assert.equal(schema.safeParse({ ...request(body), query: { extra: true } }).success, false);
  }
  assert.equal(loginSchema.safeParse(request({ identifier: "not a phone", password })).success, false);
  assert.equal(loginSchema.safeParse(request({ identifier: email, password, remember: "yes" })).success, false);
});

test("identifier normalization preserves the exact password", () => {
  const read = identifier => loginSchema.parse(request({ identifier, password: "  spaces  " })).body;
  assert.equal(read("  Listener@Example.test ").identifier, email);
  assert.equal(read("+1 (202) 555-0153").identifier, "+12025550153");
  assert.equal(read(email).password, "  spaces  ");
});

test("registration limits new passwords by UTF-8 bytes", () => {
  const fits = "Aa12" + "🎵".repeat(17);
  assert.equal(Buffer.byteLength(fits), 72);
  assert.ok(registerSchema.safeParse(request({ email, password: fits })).success);
  assert.equal(registerSchema.safeParse(request({ email, password: fits + "a" })).success, false);
});

// Exercise the middleware in memory. Never submit credentials or start a server.
async function check(limiter, valid, status) {
  const req = { valid };
  const res = Object.assign(new EventEmitter(), {
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; },
  });
  await limiter(req, res, error => {
    if (error) throw error;
    res.status(status);
  });
  res.emit("finish");
  await new Promise(resolve => setImmediate(resolve));
  return res;
}

test("throttling groups normalized identifiers without retaining account details", async t => {
  const increment = t.mock.method(MemoryStore.prototype, "increment");
  const decrement = t.mock.method(MemoryStore.prototype, "decrement");
  const limiter = signInLimiter("identifier");
  const listener = identifier => loginSchema.parse(request({ identifier, password }));
  await check(limiter, listener(email), 200);
  await check(limiter, listener(" Listener@example.test "), 503);
  await check(limiter, listener(email), 401);
  assert.equal(decrement.mock.callCount(), 2);
  const keys = increment.mock.calls.map(call => call.arguments[0]);
  assert.equal(new Set(keys).size, 1);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  await check(limiter, listener("another@example.test"), 200);
  assert.notEqual(increment.mock.calls.at(-1).arguments[0], keys[0]);
});

test("a prefilled throttle returns a safe message before authentication", async t => {
  t.mock.method(MemoryStore.prototype, "increment", async () => ({ totalHits: 11 }));
  t.mock.method(MemoryStore.prototype, "decrement", async () => {});
  for (const field of ["identifier", "email"]) {
    const result = await check(signInLimiter(field), { body: { [field]: email } }, 200);
    assert.equal(result.statusCode, 429);
    assert.match(result.body.error, /wait/i);
    assert.ok(!result.body.error.includes(email));
  }
});
