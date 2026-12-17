import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { recognitionRoutes } from "../src/routes/musicRecognition.js";
import { recognizeVideo } from "../src/services/youtubeRecognition.js";
import { NoMatchesFoundError, ShazamNetworkError } from "shazamio-api";

const python = fileURLToPath(new URL("../.moderation-venv/bin/python", import.meta.url));
test("the image worker decodes still images and selects the OCR model", { skip: !existsSync(python) }, () => {
  const tests = fileURLToPath(new URL("../music-search/test_recognize.py", import.meta.url));
  execFileSync(python, ["-I", tests], { timeout: 10000 });
});

async function fixture(t, read, identify) {
  const app = express();
  app.use(recognitionRoutes(read, identify));
  app.use((err, req, res, next) => res.status(err.status ?? 500).end());
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  return (path, body = "clip") => fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body,
  });
}

test("recognition checks mode, language, and byte limits before starting a worker", async t => {
  const send = await fixture(t, () => { throw new Error("worker should not run"); });
  for (const [path, body, status] of [
    ["other", "data", 404], ["image?lang=../file", "data", 400],
    ["image?lang=xyz", "data", 400], ["speech?lang=mal", "data", 400],
    ["image", "", 400], ["music", Buffer.alloc(1024 * 1024 + 1), 413],
    ["youtube", "https://youtu.be/abcdefghijk", 400], ["youtube", "abcdefghij.", 400],
    ["youtube", Buffer.alloc(11, 0xc1), 400], ["youtube?lang=eng", "abcdefghijk", 400],
    ["image", Buffer.alloc(4 * 1024 * 1024 + 1), 413],
  ]) assert.equal((await send(path, body)).status, status);
});

test("YouTube only accepts a video ID and never exposes the audio samples", async t => {
  const bytes = Buffer.from('{"clips":["private"]}');
  const send = await fixture(t, (mode, language, input) => {
    assert.equal(mode, "youtube");
    assert.equal(input.toString(), "x-y_0123456");
    return bytes;
  }, async sample => {
    assert.equal(sample, bytes);
    return { title: "Hello", artist: "Lionel Richie" };
  });
  const response = await send("youtube", "x-y_0123456");
  assert.deepEqual(await response.json(), { title: "Hello", artist: "Lionel Richie" });
});

test("YouTube checks independent fingerprints and rejects conflicting recording IDs", async () => {
  const clips = ["YQ==", "Yg==", "Yw=="].map((wav, index) => ({ wav, start: index * 20 }));
  const sample = Buffer.from(JSON.stringify({ videoTitle: "Hello", clips }));
  const track = { title: "Hello", subtitle: "Adele", key: "1", isrc: "GB1234567",
    sections: [{ metadata: [{ title: "Album", text: "25" }] }] };
  const run = recognize => recognizeVideo(sample, new AbortController().signal, { recognize });
  const hit = { track, matches: [{}] };
  assert.deepEqual(await run(async clip => {
    if (clip.toString() === "b") throw new NoMatchesFoundError();
    return hit;
  }), { title: "Hello", artist: "Adele", album: "25", videoTitle: "Hello" });
  await assert.rejects(run(async clip => clip.toString() === "a" ? hit : {
    track: { ...track, isrc: "US7654321" }, matches: [{}],
  }), { status: 409 });
  // A sampled intro has a different top result, but the original fingerprint
  // continues at matching offsets. A third section must agree to resolve it.
  for (const offset of [40, 120]) {
    const lookup = run(async clip => ({
      track: clip.toString() === "a" ? { title: "Intro", subtitle: "Other", key: "2" } : track,
      matches: [{ id: "shared", offset: { a: 0, b: 20, c: offset }[clip.toString()] }],
    }));
    if (offset === 40) assert.equal((await lookup).artist, "Adele");
    else await assert.rejects(lookup, { status: 409 });
  }
  assert.equal(await run(async () => ({ track, matches: [] })), null);
  let calls = 0;
  assert.equal((await run(async () => {
    if (++calls <= 2) throw new ShazamNetworkError("unavailable", 503);
    return hit;
  })).artist, "Adele");
  assert.equal(calls, 3);
  await assert.rejects(run(async () => { throw new ShazamNetworkError("rate limit", 429); }), { status: 503 });
});

test("YouTube excerpt selection and the local model work offline", { skip: !existsSync(python) }, () => {
  const tests = fileURLToPath(new URL("../music-search/test_youtube.py", import.meta.url));
  execFileSync(python, ["-I", tests], { timeout: 10000 });
});

test("the server bounds simultaneous model loads and accepts another sample after processing", async t => {
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const done = new Promise(resolve => { finish = resolve; });
  const send = await fixture(t, async (mode, language, bytes) => {
    assert.equal(bytes.toString(), "clip");
    if (mode === "image") {
      assert.equal(language, "mal");
      start();
      await done;
      return Buffer.from('{"lines":[]}');
    }
    return Buffer.alloc(0);
  });
  const pending = send("image?lang=mal");
  await started;
  assert.equal((await send("speech")).status, 429);
  finish();
  assert.deepEqual(await (await pending).json(), { lines: [] });
  assert.equal((await send("music")).status, 204);
});
