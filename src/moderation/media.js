import "dotenv/config";
import { execFile } from "node:child_process";
import { existsSync, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { openMediaStream } from "../services/mediaTransport.js";
import { block, classifyText, ChatSafetyError } from "./policy.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.MODERATION_PYTHON || join(root, ".moderation-venv/bin/python");
const weights = join(root, ".moderation-cache/whisper-tiny/model.bin");
let worker;
let queue = Promise.resolve();
let lastCheck = null;

// Still photos use visual detection, OCR and QR, independent of speech.
export function missingScannerComponent(kind, available = existsSync) {
  if (!available(python)) return "scanner runtime";
  if (kind !== "image" && !available(weights)) return "speech model";
  return null;
}

export function mediaStatus() {
  if (missingScannerComponent("image") || lastCheck === false) return "unavailable";
  if (missingScannerComponent("audio")) return "images only";
  return lastCheck ? "ready" : "installed";
}

// Each pass owns one process and one reply. Wait for it to exit so the
// visual models and Whisper never compete for the same memory on small hosts.
function analyzePass(file, kind) {
  return new Promise((resolve, reject) => {
    const child = execFile(python, ["-I", "-u", join(root, "moderation/worker.py")], {
      cwd: root, timeout: 300000, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, HF_HUB_OFFLINE: "1", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1", MALLOC_ARENA_MAX: "2" },
    }, (error, stdout) => {
      if (worker === child) worker = null;
      if (error) {
        // Do not pass stderr, paths or extracted content through to logs.
        return reject(Object.assign(new Error("Scanner process failed"), {
          code: error.signal === "SIGKILL" ? "WORKER_KILLED" : "WORKER_EXIT",
        }));
      }
      try {
        const result = JSON.parse(stdout);
        if (result.ok !== true || result.kind !== kind || typeof result.hasAudio !== "boolean" ||
            !Array.isArray(result.text) || typeof result.explicit !== "boolean" ||
            ((kind === "audio" || kind === "soundtrack") && !result.hasAudio)) throw new Error();
        resolve(result);
      } catch {
        reject(Object.assign(new Error("Scanner could not analyze file"), { code: "WORKER_RESULT" }));
      }
    });
    worker = child;
    // execFile reports startup failures and broken pipes via its callback.
    child.stdin.on("error", () => child.kill());
    child.stdin.end(JSON.stringify({ file, kind }) + "\n");
  });
}

export async function analyze(file, kind) {
  const result = await analyzePass(file, kind);
  if (!result.explicit && kind !== "audio" && result.hasAudio) {
    const soundtrack = await analyzePass(file, "soundtrack");
    result.text = result.text.concat(soundtrack.text);
  }
  return result;
}

export function stopScanner() {
  worker?.kill();
}

async function download(url, path) {
  const response = await openMediaStream(url);
  await pipeline(response, async function* (stream) {
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 1500000000) throw new ChatSafetyError("scan_unavailable");
      yield chunk;
    }
  }, createWriteStream(path, { mode: 0o600, flags: "wx" }));
}

export async function enforceAnalysis(result, context) {
  if (result.explicit) await block(context, "explicit_media", "visual");
  let unavailable = false;
  for (const { text, signal } of result.text) {
    if (!["qr", "ocr", "speech"].includes(signal) || typeof text !== "string") throw new ChatSafetyError("scan_unavailable");
    const category = classifyText(text);
    if (category === "scan_unavailable") unavailable = true;
    else if (category) await block(context, category, signal);
  }
  if (unavailable) throw new ChatSafetyError("scan_unavailable");
}

async function scan(attachment, context) {
  const missing = missingScannerComponent(attachment.kind);
  if (missing) {
    console.warn("[moderation] Missing " + missing + ". Run npm run moderation:setup.");
    throw new ChatSafetyError("scan_unavailable");
  }
  let stage = "temporary storage";
  let dir;
  let result;
  try {
    dir = await mkdtemp(join(tmpdir(), "zyrava-check-"));
    const file = join(dir, "media");
    stage = "media download";
    await download(attachment.url, file);
    stage = "media analysis";
    result = await analyze(file, attachment.kind);
    lastCheck = true;
  } catch (error) {
    // Keep URLs, filenames, file contents and worker output out of logs.
    const code = /^(?:E[A-Z_]{2,24}|HTTP_\d{3}|ABORT_ERR|WORKER_KILLED|WORKER_EXIT|WORKER_RESULT)$/.test(error?.code) ? " (" + error.code + ")" : "";
    console.warn("[moderation] Safety check failed during " + stage + code + ".");
    lastCheck = false;
    throw new ChatSafetyError("scan_unavailable");
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  await enforceAnalysis(result, context);
  return { audioDuration: result.audioDuration };
}

// Serialize attachments to bound decoder and model memory across concurrent uploads.
export function scanAttachment(attachment, context) {
  const next = queue.then(() => scan(attachment, context));
  queue = next.catch(() => {});
  return next;
}
