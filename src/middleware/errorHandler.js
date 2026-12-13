import { ChatSafetyError } from "../moderation/policy.js";
import { AppError } from "../utils/http.js";

export function notFound(req, res) {
  res.status(404).json({ error: "Not found." });
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  res.set("Cache-Control", "no-store");
  if (error instanceof ChatSafetyError) {
    return res.status(error.status).json({ error: error.message, safety: error.category });
  }
  // Only intentional client errors have public copy. Never serialize an
  // exception, provider response or diagnostic details on service failures.
  if (error instanceof AppError && error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: error.message });
  }

  if (error?.code === 11000) {
    return res.status(409).json({ error: "An account with that email or phone already exists." });
  }

  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "We couldn’t read your request. Check your entries and try again." });
  }

  if (error?.type === "entity.too.large") {
    return res.status(413).json({ error: "This is too large to send. Try a smaller file or a shorter message." });
  }

  const status = error instanceof AppError && [502, 503, 504].includes(error.status)
    ? error.status : 500;
  if (status === 500) console.error("[zyrava] Request could not be completed.");
  const message = req.path?.startsWith("/api/customization/payments")
    ? "We couldn’t confirm your payment. Check your payment history before trying again."
    : "This service is temporarily unavailable. Please try again in a moment.";
  return res.status(status).json({ error: message });
}
