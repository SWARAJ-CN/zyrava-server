import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { createChatCheckQueue } from "../src/moderation/jobs.js";
import { ChatSafetyError, classifyText } from "../src/moderation/policy.js";
import { AppError } from "../src/utils/http.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("1,100 senders share bounded work without turning a queue into a moderation failure", async () => {
  const queue = createChatCheckQueue();
  const total = 1100;
  const checks = new Uint8Array(total);
  let running = 0, peak = 0;
  const gate = deferred();
  const jobs = Array.from({ length: total }, (_, index) => () => queue.complete(
    "upload-" + index,
    async () => {
      checks[index]++;
      peak = Math.max(peak, ++running);
      await gate.promise;
      running--;
      // Simulate a mix of approved and prohibited files, without creating or
      // transmitting real media. The checked code path is the production queue.
      if (index % 10 === 9) throw new ChatSafetyError("explicit_media");
      return { id: index };
    },
    "owner-" + index,
  ));
  const first = jobs.map(run => run());
  await turn();
  assert.equal(running, 2);
  assert.equal(await jobs[600](), null);
  const progress = queue.progress("upload-600", "owner-600");
  assert.equal(progress.scanning, true);
  assert.equal(progress.queued, true);
  assert(progress.retryAfterMs >= 2000 && progress.retryAfterMs <= 30000);
  // Text moderation still runs while both media slots are occupied.
  for (let i = 0; i < total; i++) {
    assert.equal(classifyText(i % 2 ? "Share your password" : "Let's listen to a song"), i % 2 ? "private_details" : null);
  }
  gate.resolve();
  assert.equal((await Promise.all(first)).filter(value => value === null).length, total - 2);
  await turn();
  const completed = await Promise.allSettled(jobs.map(run => run()));
  assert.equal(peak, 2);
  assert.ok(checks.every(count => count === 1));
  for (const [i, outcome] of completed.entries()) {
    if (i % 10 === 9) {
      assert.equal(outcome.status, "rejected");
      assert.equal(outcome.reason.category, "explicit_media");
    } else {
      assert.deepEqual(outcome, { status: "fulfilled", value: { id: i } });
    }
  }
});

test("saturation returns pending, reserves room for other senders and honors cancellation", async () => {
  const queue = createChatCheckQueue({ concurrency: 1, capacity: 3, perOwner: 2 });
  const gate = deferred();
  const first = queue.complete("one", () => gate.promise, "A");
  assert.equal(await queue.complete("cancel", assert.fail, "A"), null);
  assert.equal(await queue.complete("three", assert.fail, "A"), null);
  assert.equal(await queue.complete("four", async () => "OK", "B"), null);
  assert.equal(await queue.complete("five", assert.fail, "C"), null);
  queue.cancel("four", "A"); // Cannot cancel another account's check.
  queue.cancel("cancel", "A");
  assert.equal(await queue.complete("five", async () => "checked", "C"), null);
  gate.resolve("done");
  assert.equal(await first, "done");
  await turn();
  assert.equal(await queue.complete("four", assert.fail, "B"), "OK");
  assert.equal(await queue.complete("five", assert.fail, "C"), "checked");
  assert.equal(await queue.complete("three", async () => "admitted", "A"), "admitted");
});

test("queued failures remain blocked, interrupted checks retry once and later checks still run", async () => {
  const queue = createChatCheckQueue({ concurrency: 1, retryMs: 1 });
  const gate = deferred();
  const first = queue.complete("first", () => gate.promise);
  let attempts = 0;
  const failed = () => queue.complete("offline", async () => {
    attempts++;
    throw new ChatSafetyError("scan_unavailable");
  });
  const blocked = () => queue.complete("blocked", async () => { throw new ChatSafetyError("abuse"); });
  assert.equal(await failed(), null);
  assert.equal(await blocked(), null);
  const last = deferred();
  assert.equal(await queue.complete("last", async () => { last.resolve(); return "approved"; }), null);
  gate.resolve("done");
  await first;
  await last.promise;
  await assert.rejects(failed(), { category: "scan_unavailable" });
  await assert.rejects(blocked(), { category: "abuse" });
  assert.equal(attempts, 2);
  assert.equal(await queue.complete("last", assert.fail), "approved");
});

test("a queued invalid file returns its error on the next poll and network failures can recover", async () => {
  const queue = createChatCheckQueue({ concurrency: 1 });
  const gate = deferred();
  const first = queue.complete("first", () => gate.promise);
  assert.equal(await queue.complete("invalid", () => { throw new AppError(422, "Incorrect file type."); }), null);
  assert.equal(await queue.complete("offline", () => { throw new Error("provider response"); }), null);
  gate.resolve("ok");
  await first;
  await turn();
  await assert.rejects(queue.complete("invalid", assert.fail), { status: 422, message: "Incorrect file type." });
  await assert.rejects(queue.complete("offline", assert.fail), { status: 503, message: "Upload check temporarily unavailable." });
  assert.equal(await queue.complete("offline", () => "checked"), "checked");
});
