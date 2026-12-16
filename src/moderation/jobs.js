import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "../utils/http.js";
import { ChatSafetyError } from "./policy.js";

// A second job can fetch metadata while the first owns the single decoder in
// media.js. Waiting jobs only hold IDs and a callback, never bytes, request
// bodies or live HTTP responses. A client can resume by polling the same ID.
export function createChatCheckQueue({
  concurrency = 2, capacity = 2048, perOwner = 4,
  waitMs = 8000, retryMs = 1000, resultMs = 60_000,
} = {}) {
  const waiting = new Map();
  const running = new Map();
  const owners = new Map();
  const results = new Map();
  let nextTicket = 0;
  let started = 0;
  const keyFor = (id, owner) => owner + ":" + id;

  function release(owner) {
    const left = owners.get(owner) - 1;
    if (left) owners.set(owner, left);
    else owners.delete(owner);
  }

  async function check(finish) {
    try {
      return await finish();
    } catch (error) {
      // Only retry a scanner interruption. A policy rejection is final.
      if (!(error instanceof ChatSafetyError) || error.category !== "scan_unavailable") throw error;
      await delay(retryMs);
      return finish();
    }
  }

  function forget(key) {
    clearTimeout(results.get(key)?.timer);
    results.delete(key);
  }

  function settle(key, owner, outcome) {
    running.delete(key);
    release(owner);
    // A queued request has already returned 202. Keep its result (including
    // invalid files) until the next poll. Never retain a provider exception.
    if (outcome.error && !(outcome.error instanceof AppError)) {
      outcome.error = new AppError(503, "Upload check temporarily unavailable.");
    }
    if (results.size >= capacity) forget(results.keys().next().value);
    outcome.timer = setTimeout(() => results.delete(key), resultMs).unref();
    results.set(key, outcome);
    drain();
  }

  function drain() {
    while (waiting.size && running.size < concurrency) {
      const [key, job] = waiting.entries().next().value;
      waiting.delete(key);
      started = job.ticket;
      const task = Promise.resolve().then(() => check(job.finish));
      running.set(key, task);
      task.then(
        value => settle(key, job.owner, { value }),
        error => settle(key, job.owner, { error }),
      );
    }
  }

  async function complete(id, finish, owner = id) {
    const key = keyFor(id, owner);
    const cached = results.get(key);
    if (cached?.error) {
      // Let a later retry resume a transient service failure. Policy decisions
      // stay final, even when the scanner itself could not approve the file.
      if (cached.error.status >= 500 && !(cached.error instanceof ChatSafetyError)) forget(key);
      throw cached.error;
    }
    if (cached) return cached.value;
    if (waiting.has(key)) return null;
    if (!running.has(key)) {
      const count = owners.get(owner) ?? 0;
      // Return pending under pressure. The upload stays unclaimed and can
      // enter on a later poll without taking a slot away from another sender.
      if (count >= perOwner || waiting.size + running.size >= capacity) return null;
      owners.set(owner, count + 1);
      waiting.set(key, { owner, finish, ticket: ++nextTicket });
      drain();
    }
    const task = running.get(key);
    if (!task) return null;
    let timer;
    try {
      return await Promise.race([task, new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  function progress(id, owner = id) {
    const key = keyFor(id, owner);
    const queued = !running.has(key) && !results.has(key);
    const ahead = queued ? (waiting.get(key)?.ticket ?? nextTicket + 1) - started : 0;
    // Let a long queue drain between polls and spread out clients that joined
    // together. The web and PWA clients cap the interval at 30 seconds.
    const base = Math.min(25_000, 2000 + Math.max(0, ahead) * 400);
    return { scanning: true, queued, retryAfterMs: base + Math.floor(Math.random() * base * .2) };
  }

  function cancel(id, owner = id) {
    const key = keyFor(id, owner);
    if (waiting.delete(key)) release(owner);
    forget(key);
    // In-progress work must still pass the database's unused-upload check.
  }
  return { complete, progress, cancel };
}

export const {
  complete: completeChatCheck, progress: chatCheckProgress, cancel: cancelChatCheck,
} = createChatCheckQueue();
