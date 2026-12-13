import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mediaAgent, openMediaStream } from "../src/services/mediaTransport.js";

const source = "https://res.cloudinary.com/test/image/authenticated/s--fixture--/v1/zyrava/chat/photo";

test("the protected media downloader allows slow connection attempts and streams the whole file", async t => {
  const get = t.mock.method(https, "get", (url, options, receive) => {
    assert.equal(url.href, source);
    assert.equal(options.agent, mediaAgent);
    assert.ok(options.agent.options.autoSelectFamilyAttemptTimeout >= 3000);
    assert.ok(options.signal instanceof AbortSignal);
    const response = Readable.from(["first", "second"]);
    response.statusCode = 200;
    receive(response);
    return new EventEmitter();
  });
  const response = await openMediaStream(source);
  assert.deepEqual(await response.toArray(), ["first", "second"]);
  assert.equal(get.mock.callCount(), 1);
});

test("redirects, partial transfers and CDN errors are never accepted as completed files", async t => {
  for (const statusCode of [206, 302, 403, 503]) {
    const response = Object.assign(Readable.from(["incomplete"]), { statusCode });
    const get = t.mock.method(https, "get", (_url, _options, receive) => {
      receive(response);
      return new EventEmitter();
    });
    await assert.rejects(openMediaStream(source), { code: "HTTP_" + statusCode });
    assert.equal(response.destroyed, true);
    assert.equal(get.mock.callCount(), 1);
    get.mock.restore();
  }
});

test("untrusted or public media locations never trigger a download", async t => {
  const get = t.mock.method(https, "get", assert.fail);
  for (const url of [source.replace("https:", "http:"), source.replace("res.cloudinary.com", "example.org"),
    source.replace("/authenticated/", "/upload/")]) {
    await assert.rejects(openMediaStream(url), /Invalid delivery URL/);
  }
  assert.equal(get.mock.callCount(), 0);
});

test("connection errors propagate to the shared scan retry", async t => {
  t.mock.method(https, "get", () => {
    const request = new EventEmitter();
    queueMicrotask(() => request.emit("error", Object.assign(new Error(), { code: "ETIMEDOUT" })));
    return request;
  });
  await assert.rejects(openMediaStream(source), { code: "ETIMEDOUT" });
});
