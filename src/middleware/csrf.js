import crypto from "node:crypto";
import { CSRF_COOKIE, setCsrfCookie } from "../utils/cookies.js";

/**
 * Double-submit CSRF: a random token lives in a readable cookie and must be
 * echoed in `X-CSRF-Token` on every state-changing request. Cross-site pages
 * can send the cookie but cannot read it, so they cannot produce the header.
 */
const validToken = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const sessionError = "We couldn’t confirm your session. Reload the page and try again.";

export function ensureCsrf(req, res) {
  const existing = req.cookies?.[CSRF_COOKIE];
  if (validToken(existing)) return existing;
  const token = crypto.randomBytes(32).toString("base64url");
  setCsrfCookie(res, token);
  return token;
}

export function issueCsrf(req, res) {
  const csrfToken = ensureCsrf(req, res);
  res.set("Accept-CH", "Sec-CH-UA-Model");
  res.set("Cache-Control", "no-store");
  res.json({ csrfToken });
}

export function verifyCsrf(req, res, next) {
  const cookie = req.cookies?.[CSRF_COOKIE];
  const header = req.get("x-csrf-token");

  if (!validToken(cookie) || !validToken(header)) {
    return res.status(403).json({ error: sessionError });
  }

  const cookieBuffer = Buffer.from(cookie);
  const headerBuffer = Buffer.from(header);
  if (
    cookieBuffer.length !== headerBuffer.length ||
    !crypto.timingSafeEqual(cookieBuffer, headerBuffer)
  ) {
    return res.status(403).json({ error: sessionError });
  }

  return next();
}
