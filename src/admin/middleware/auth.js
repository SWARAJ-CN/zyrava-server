import { getSession } from "../services/authService.js";
import { requireAdminConfigured } from "../env.js";

export const adminCookie = "zyrava_admin_session";
export const adminCookieOptions = {
  path: "/api/admin",
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict",
};

// Only the same-origin UI opts in to cookies. Keep this custom header out of
// the cross-origin header allowlist. Other API clients use explicit bearer auth.
export function usesAdminCookie(req) {
  const site = req.get("sec-fetch-site");
  return req.get("x-zyrava-admin") === "web" && (!site || site === "same-origin");
}

export function requireAdmin(req, res, next) {
  requireAdminConfigured();
  const token = usesAdminCookie(req)
    ? req.cookies?.[adminCookie]
    : /^Bearer ([^\s]+)$/.exec(req.get("authorization") ?? "")?.[1];

  if (!token) return res.status(401).json({ error: "Administrator sign-in required." });
  return getSession(token).then(session => {
    if (!session) {
      return res.status(401).json({ error: "Your admin session has expired. Sign in again." });
    }
    req.admin = { email: session.email };
    req.adminSession = session;
    return next();
  }, next);
}
