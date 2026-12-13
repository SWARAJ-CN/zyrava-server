import test from "node:test";
import assert from "node:assert/strict";
import { ensureCsrf, verifyCsrf } from "../src/middleware/csrf.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { validate } from "../src/middleware/validate.js";
import { AppError } from "../src/utils/http.js";
import { CSRF_COOKIE } from "../src/utils/cookies.js";
import { z } from "zod";

function response() {
  return {
    set() { return this; },
    status(code) { this.code = code; return this; },
    json(data) { this.data = data; },
  };
}

test("session checks reject empty, malformed and mismatched tokens", () => {
  const issued = ensureCsrf({}, { cookie() {} });
  for (const [cookie, header] of [["", ""], ["short", "short"], ["!".repeat(43), "!".repeat(43)], [issued, "a".repeat(43)]]) {
    const res = response();
    verifyCsrf({ cookies: { [CSRF_COOKIE]: cookie }, get: () => header }, res, assert.fail);
    assert.equal(res.code, 403);
    assert.match(res.data.error, /Reload/);
  }
});

test("service failures never expose exception details or configuration names", () => {
  const res = response();
  const error = new AppError(503, "PRIVATE_TEST_KEY", { stack: "private" });
  errorHandler(error, {}, res, assert.fail);
  assert.equal(res.code, 503);
  assert.deepEqual(Object.keys(res.data), ["error"]);
  assert.match(res.data.error, /try again/i);
  assert.doesNotMatch(res.data.error, /PRIVATE_TEST_KEY/);
});

test("validation only returns known fields and public prompts", () => {
  const res = response();
  const schema = z.object({ body: z.object({ email: z.string().email("PRIVATE_TEST_KEY") }).strict() });
  validate(schema)({ body: { email: "invalid", PRIVATE_TEST_KEY: true } }, res, assert.fail);
  assert.equal(res.code, 422);
  assert.deepEqual(res.data.details, [{ path: "body.email", message: "Enter a valid email address." }]);
  assert.doesNotMatch(JSON.stringify(res.data), /PRIVATE_TEST_KEY/);
});
