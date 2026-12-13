import { createHmac, randomBytes } from "node:crypto";
import rateLimit from "express-rate-limit";

const message = (error) => ({ error });

/**
 * Free-tier sizing: the API only serves auth, so these ceilings are generous
 * for a person and hostile to a script. A single Render instance keeps the
 * store in memory; if you ever scale out, swap in a Redis store.
 */
export const globalLimiter = rateLimit({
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
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: message("Too many session refreshes. Sign in again."),
});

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
