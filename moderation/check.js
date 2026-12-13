import assert from "node:assert/strict";
import { join } from "node:path";
import { analyze } from "../src/moderation/media.js";

// Exercise the same Node → Python protocol as upload completion. The parent
// supplies a temporary directory of generated media, never any user files.
for (const [name, kind, audio] of [
  ["music.png", "image", false], ["media", "image", false], ["music.mp4", "video", false],
  ["clip.mkv", "video", true], ["silence.wav", "audio", true],
]) {
  const result = await analyze(join(process.argv[2], name), kind);
  assert.equal(result.explicit, false);
  assert.equal(result.hasAudio, audio);
  if (name === "silence.wav") assert.equal(result.audioDuration, 2);
  if (name === "music.png" || name === "clip.mkv") {
    assert.ok(result.text.some(line => line.signal === "ocr" && /music/i.test(line.text)));
  }
}
await assert.rejects(analyze(join(process.argv[2], "music.png"), "audio"), { code: "WORKER_RESULT" });
console.log("Node/Python checks passed for images, OCR, silent video, video with sound, audio and invalid input.");
