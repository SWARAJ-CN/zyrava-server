import mongoose from "mongoose";
import { Session } from "../models/Session.js";
import { User } from "../models/User.js";
import { AppError } from "../utils/http.js";
import { verifyAccessToken } from "../utils/tokens.js";

/** Bearer access token bound to one revocable login. */
export async function requireAuth(req, res, next) {
  const header = req.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ error: "Sign in required." });
  }

  try {
    const payload = await validateAccessSession(token);
    req.userId = payload.sub;
    req.sessionId = payload.sid;
    req.authVersion = payload.av ?? 0;
    return next();
  } catch (error) {
    if (error.status === 401 || ["TokenExpiredError", "JsonWebTokenError", "NotBeforeError"].includes(error.name)) {
      return res.status(401).json({ error: "Session expired." });
    }
    // A transient database failure is not evidence that the user signed out.
    return next(error);
  }
}

export async function validateAccessSession(token) {
  const payload = verifyAccessToken(token);
  // An older access token is renewed using its existing refresh cookie.
  if (payload.typ !== "access" || !mongoose.isObjectIdOrHexString(payload.sub) || !mongoose.isObjectIdOrHexString(payload.sid)) throw new AppError(401, "Session expired");
  const [user, active] = await Promise.all([
    User.findById(payload.sub).select("authVersion").lean(),
    Session.exists({ _id: payload.sid, user: payload.sub, expiresAt: mongoose.trusted({ $gt: new Date() }) }),
  ]);
  if (!active || !user || (payload.av ?? 0) !== (user.authVersion ?? 0)) throw new AppError(401, "Session expired");
  return payload;
}
