import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Router, raw } from "express";
import rateLimit from "express-rate-limit";
import { AppError, asyncHandler } from "../utils/http.js";
import { readSessionIp } from "../utils/sessionIp.js";
import { recognizeVideo } from "../services/youtubeRecognition.js";

const root = new URL("../../", import.meta.url);
const python = process.env.MODERATION_PYTHON || fileURLToPath(new URL(".moderation-venv/bin/python", root));
const script = fileURLToPath(new URL("music-search/recognize.py", root));
const youtube = fileURLToPath(new URL("music-search/youtube.py", root));
const languages = JSON.parse(readFileSync(new URL("music-search/languages.json", root), "utf8"));

function readMedia(mode, language, data, signal) {
  return new Promise((resolve, reject) => {
    const args = mode === "youtube" ? ["-I", youtube] : ["-I", script, mode, language];
    // Leave room for catalogue lookups inside the web route's 48s budget.
    const timeout = mode === "image" ? 34000 : 20000;
    const started = Date.now();
    const child = execFile(python, args, {
      signal, timeout, killSignal: "SIGKILL", maxBuffer: mode === "youtube" ? 1600000 : 600000, encoding: "buffer",
      env: {
        PATH: process.env.PATH, HF_HUB_OFFLINE: "1", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1", MALLOC_ARENA_MAX: "2",
        ...(mode === "image" && { OMP_NUM_THREADS: "1", OMP_THREAD_LIMIT: "1", MALLOC_TRIM_THRESHOLD_: "131072" }),
      },
    }, (error, output) => {
      if (error) {
        if (error.code === 2) return reject(new AppError(422, "Could not read this sample."));
        const elapsed = Date.now() - started;
        const timedOut = error.killed && elapsed >= timeout;
        // Never log the upload, OCR text, or Python stderr.
        if (!signal.aborted) console.warn("[recognition] Worker failed", {
          mode, elapsed, code: error.code, signal: error.signal, timedOut,
        });
        return reject(new AppError(timedOut ? 504 : 503, "Could not read this sample."));
      }
      resolve(output);
    });
    child.stdin.on("error", () => {}); // execFile reports process failure.
    child.stdin.end(data);
  });
}

export function recognitionRoutes(read = readMedia, identify = recognizeVideo) {
  const router = Router();
  const limit = rateLimit({
    windowMs: 60000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false,
    keyGenerator: req => readSessionIp(req),
    message: { error: "Search is busy. Try again in a moment." },
  });
  // At most one model resident at a time on small account hosts.
  let busy = false;
  router.post("/:mode(image|artwork|music|speech|youtube)", limit,
    raw({ type: "application/octet-stream", limit: "4mb", inflate: false }),
    asyncHandler(async (req, res) => {
      const mode = req.params.mode;
      const language = req.query.lang ?? "";
      if (typeof language !== "string" || (language && (mode !== "image" || !Object.hasOwn(languages, language)))) {
        throw new AppError(400, "Invalid language.");
      }
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError(400, "Missing sample.");
      if (mode === "youtube" && (req.body.length !== 11 || !/^[a-zA-Z0-9_-]{11}$/.test(req.body.toString("latin1")))) {
        throw new AppError(400, "Invalid video ID.");
      }
      if ((mode === "music" || mode === "speech") && req.body.length > 1024 * 1024) throw new AppError(413, "Recording too large.");
      if (busy) throw new AppError(429, "Please try again in a moment.");
      const controller = new AbortController();
      res.on("close", () => { if (!res.writableEnded) controller.abort(); });
      busy = true;
      let result;
      try {
        result = await read(mode, language, req.body, controller.signal);
      } finally {
        busy = false;
      }
      if (controller.signal.aborted) return;
      if (!result.length) return res.status(204).end();
      if (mode === "youtube") {
        const recording = await identify(result, controller.signal);
        if (!recording) return res.status(204).end();
        return res.json(recording);
      }
      res.type(mode === "music" ? "audio/wav" : "application/json").send(result);
    }));
  return router;
}
