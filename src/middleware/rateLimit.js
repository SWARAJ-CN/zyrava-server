import { createHmac, randomBytes } from "node:crypto";
import rateLimit from "express-rate-limit";
import { readSessionIp } from "../utils/sessionIp.js";
import { verifyAccessToken } from "../utils/tokens.js";
import { resetPolicy } from "../config/passwordReset.js";

const message = (error) => ({ error });

// A model request (including artwork verification or a rejected busy request)
// must never spend a listener's ordinary API allowance. Keep the network guard
// on this namespace in addition to the tighter recognition route limit.
function requestBudget(req) {
  const path = req.path.toLowerCase();
  if (/^\/api\/music\/recognize(?:\/|$)/.test(path)) return "recognition:" + readSessionIp(req);
  if (/^\/api\/appearance\/?$/.test(path)) return "appearance:" + readSessionIp(req);
  if (/^\/api\/visits\/regional-mix\/?$/.test(path)) return "regional-mix:" + readSessionIp(req);

  // Many listeners share a reverse proxy. Only a verified token selects
  // a per-account counter. Login, reset and other public guards stay IP based.
  const chat = /^\/api\/(media|community)(?:\/|$)/.test(path);
  if (chat || /^\/api\/(library|profile|customization|home-feed|push|auth\/devices)(?:\/|$)/.test(path)) {
    const header = req.get("authorization") ?? "";
    if (header.startsWith("Bearer ") && header.length < 2048) {
      try {
        const claims = verifyAccessToken(header.slice(7));
        if (claims.typ === "access" && /^[a-f0-9]{24}$/i.test(claims.sub)) {
          return (chat ? "chat:" : "listener:") + claims.sub;
        }
      } catch { /* Invalid credentials share the ordinary network limit. */ }
    }
  }
  return readSessionIp(req);
}

export const globalLimiter = rateLimit({
  keyGenerator: requestBudget,
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: message("Too many requests. Slow down for a moment."),
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: message("Too many sign-in attempts. Try again in a few minutes."),
});

// Apply after validation. Keep raw account identifiers out of the limiter
// and give the admin and listener routes independent counters.
export function signInLimiter(field) {
  const secret = randomBytes(32);
  return rateLimit({
    windowMs: 5 * 60 * 1000,
    limit: 10,
    standardHeaders: false, // Preserve the IP limiter's headers.
    legacyHeaders: false,
    keyGenerator: (req) => createHmac("sha256", secret).update(req.valid.body[field]).digest("hex"),
    skipSuccessfulRequests: true,
    // Only failed credentials consume the budget, never service errors.
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    message: message("Too many sign-in attempts. Please wait five minutes and try again."),
  });
}

export const refreshLimiter = rateLimit({
  keyGenerator: req => readSessionIp(req),
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: message("Too many session refreshes. Sign in again."),
});

// Separate from ordinary sign-in. Unknown and social-only addresses consume
// the same budget as password accounts, without storing an email in memory.
const resetKey = randomBytes(32);
const resetAddress = (req) => createHmac("sha256", resetKey).update(req.valid.body.email).digest("hex");
const resetLimiter = (keyGenerator, windowMs, limit) => rateLimit({
  keyGenerator, windowMs, limit, legacyHeaders: false, standardHeaders: "draft-7",
  message: message("Please wait before trying again."),
});
export const resetNetworkLimiter = resetLimiter(req => readSessionIp(req), 15 * 60_000, 40);
export const resetEmailLimiters = [
  resetLimiter(resetAddress, resetPolicy.resendSeconds * 1000, 1),
  resetLimiter(resetAddress, 60 * 60_000, resetPolicy.emailsPerHour),
];

/** Account creation is cheap to spam, so it gets its own hourly ceiling. */
export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: message("Too many accounts created from this network. Try later."),
});

/**
 * Listening history is written by the app as it plays, so the ceiling is per
 * account rather than per network: a shared family connection can still stream.
 */
const historyLimits = {
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => req.userId ?? req.ip,
};
export const historyLimiter = rateLimit({
  ...historyLimits,
  message: message("Too many history writes at once. The app will catch up."),
});
// A burst of link lookups should not consume the listening history budget.
export const linkSearchLimiter = rateLimit({
  ...historyLimits,
  message: message("Too many link searches. Please try again shortly."),
});

/**
 * Arrival is recorded once per page load, so a person never nears this. It
 * exists so an open redirect or a curious script cannot turn the endpoint into
 * a row factory.
 */
export const visitLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: message("Too many arrivals from here."),
});

/*
 * Community ceilings are per account, not per network: a shared connection
 * holds a whole family, and none of them should be punished for one member's
 * typing. Reads are generous because opening a thread costs several calls.
 */
const accountKey = (req) => req.userId ?? req.ip;

export const chatReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 90,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: accountKey,
  message: message("You are refreshing the community a lot. Give it a moment."),
});

export const chatSendLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 40,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: accountKey,
  message: message("Slow down — that is a lot of messages in a minute."),
});

/**
 * Asking strangers to chat is the one community action worth throttling hard:
 * it is how spam starts, and nobody genuinely sends many of these in a row.
 */
export const chatRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: accountKey,
  message: message("You have sent enough requests for now. Try again later."),
});
