import { spawn } from "node:child_process";
import { existsSync, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { block, classifyText, ChatSafetyError } from "./policy.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.MODERATION_PYTHON || join(root, ".moderation-venv/bin/python");
const weights = join(root, ".moderation-cache/whisper-tiny/model.bin");
let worker;
let active;
let idleTimer;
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

function start() {
  const child = spawn(python, ["-I", "-u", join(root, "moderation/worker.py")], {
    cwd: root, stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HF_HUB_OFFLINE: "1", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1" },
  });
  const lost = () => {
    if (worker !== child) return;
    worker = null;
    active?.reject(new ChatSafetyError("scan_unavailable"));
    active = null;
  };
  child.once("error", lost);
  child.once("exit", lost);
  child.stdin.on("error", lost);
  createInterface({ input: child.stdout }).on("line", line => {
    if (worker !== child || !active) return;
    try {
      const result = JSON.parse(line);
      if (result.ok !== true || !Array.isArray(result.text) || typeof result.explicit !== "boolean") throw new Error();
      active.resolve(result);
    } catch {
      active.reject(new ChatSafetyError("scan_unavailable"));
    }
    active = null;
    // Give memory back to small API hosts between bursts of attachments.
    idleTimer = setTimeout(() => {
      if (!active && worker === child) {
        worker = null;
        child.kill();
      }
    }, 120000);
    idleTimer.unref();
  });
  return child;
}

function analyze(file, kind) {
  clearTimeout(idleTimer);
  worker ??= start();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => worker?.kill("SIGKILL"), 300000);
    active = {
      resolve: result => { clearTimeout(timer); resolve(result); },
      reject: error => { clearTimeout(timer); reject(error); },
    };
    worker.stdin.write(JSON.stringify({ file, kind }) + "\n");
  });
}

export function stopScanner() {
  clearTimeout(idleTimer);
  worker?.kill();
}

async function download(url, path) {
  const source = new URL(url);
  if (source.protocol !== "https:" || source.hostname !== "res.cloudinary.com" || !source.pathname.includes("/authenticated/")) {
    throw new ChatSafetyError("scan_unavailable");
  }
  const response = await fetch(source, {
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(180000),
  });
  if (!response.ok || !response.body) throw new ChatSafetyError("scan_unavailable");
  await pipeline(response.body, async function* (stream) {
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
  } catch {
    // Keep URLs, filenames, file contents and worker output out of logs.
    console.warn("[moderation] Safety check failed during " + stage + ".");
    lastCheck = false;
    throw new ChatSafetyError("scan_unavailable");
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  await enforceAnalysis(result, context);
}

// One resident CPU worker. Keep model inference and decoding off the API event loop.
export function scanAttachment(attachment, context) {
  const next = queue.then(() => scan(attachment, context));
  queue = next.catch(() => {});
  return next;
}
